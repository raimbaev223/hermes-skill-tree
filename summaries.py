#!/usr/bin/env python3
"""Саммари модулей для карточки узла skill-tree (structured LLM + кэш).

Кэш: <plugin>/.cache/summaries.json
    {
      "by_hash": {"<sha256>": {"summary": str, "endpoints_explained": [...],
                               "provider": str|null, "model": str|null,
                               "generated_at": iso}},
      "by_node": {"<module_id>": "<sha256>"}
    }

Ключ: хэш дайджеста модуля (сигнатуры + endpoints + начало кода) + provider + model.
Смена модели даёт новые записи; старые не теряются.

describe_module() вызывается при клике на модуль (POST /describe):
- summary: 2–3 простых предложения о бизнес-задаче модуля (для не-технаря)
- endpoints_explained: к каждой детерминированно найденной ручке — описание
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent
CACHE_FILE = PLUGIN_ROOT / ".cache" / "summaries.json"

SOURCE_HEAD = 3000      # символов кода модуля в дайджесте
MAX_ENDPOINTS = 40

SYSTEM_PROMPT = (
    "Ты объясняешь модули кодовой базы человеку без технического бэкграунда. "
    "Верни JSON строго по схеме: "
    "summary — 2–3 простых предложения на русском о том, какую бизнес-задачу "
    "решает этот модуль в продукте (понятно продакт-менеджеру или новичку, "
    "без технических деталей и имён классов); "
    "endpoints_explained — для каждой найденной HTTP-ручки короткое описание "
    "(одно предложение на русском, что делает ручка, опираясь на имя хэндлера, "
    "путь и код функции). Если ручек нет — пустой список."
)

SUMMARY_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "endpoints_explained": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "method": {"type": "string"},
                    "path": {"type": "string"},
                    "description": {"type": "string"},
                },
                "required": ["method", "path", "description"],
            },
        },
    },
    "required": ["summary", "endpoints_explained"],
}


# ---------------------------------------------------------------- cache

def _load() -> dict:
    try:
        data = json.loads(CACHE_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {"by_hash": data.get("by_hash", {}), "by_node": data.get("by_node", {})}
    except (OSError, ValueError):
        pass
    return {"by_hash": {}, "by_node": {}}


def _save(cache: dict) -> None:
    CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = CACHE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(cache, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(CACHE_FILE)


def cache_key(digest: str, provider: str | None, model: str | None, hint: str = "") -> str:
    raw = f"{digest}|{provider or ''}|{model or ''}"
    if hint:
        raw += "|hint:" + hint_tag(hint)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def hint_tag(hint: str) -> str:
    """Короткий отпечаток уточняющего промпта — часть ключа кэша."""
    return hashlib.sha256(hint.encode("utf-8")).hexdigest()[:16]


def with_hint(instructions: str, hint: str) -> str:
    """Добавляет уточнение пользователя к системной инструкции (если оно задано)."""
    if not hint:
        return instructions
    return (instructions
            + "\n\nДополнительное уточнение от пользователя (учитывай при формулировке, "
              "не выдумывай фактов):\n" + hint)


# ---------------------------------------------------------------- digest

def module_digest(node: dict, children_by_parent: dict, source_head: str) -> str:
    parts = [node.get("id", ""), node.get("path", "")]
    kids = children_by_parent.get(node.get("id"), [])
    kid_strs = []
    for k in kids[:40]:
        doc = (k.get("docstring") or "").strip().split("\n")[0][:60]
        kid_strs.append(k.get("name", "?") + (f" — {doc}" if doc else ""))
    if kids:
        parts.append("children: " + "; ".join(kid_strs))
    eps = (node.get("endpoints") or [])[:MAX_ENDPOINTS]
    if eps:
        parts.append("endpoints:\n" + "\n".join(
            f"- {e.get('method')} {e.get('path')} (handler: {e.get('handler') or '?'}"
            + (f"; doc: {e['docstring'][:80]}" if e.get("docstring") else "") + ")"
            for e in eps))
    if source_head:
        parts.append("source:\n" + source_head)
    return "\n\n".join(parts)


# ---------------------------------------------------------------- attach

def _digest_index(by_hash: dict) -> dict[str, tuple[str, dict]]:
    idx: dict[str, tuple[str, dict]] = {}
    for key, entry in by_hash.items():
        if not isinstance(entry, dict) or not entry.get("summary"):
            continue
        d = entry.get("digest")
        if not d:
            continue
        cur = idx.get(d)
        if cur is None or (entry.get("generated_at") or "") >= (cur[1].get("generated_at") or ""):
            idx[d] = (key, entry)
    return idx


def attach(graph: dict, repo: Path | None = None) -> int:
    """Подставляет кэшированные summary/endpoints_explained в module-узлы.

    С repo проверяет актуальность: запись используется только если её digest
    совпадает с текущим содержимым модуля (правка файла → старое саммари не висит).
    """
    cache = _load()
    by_hash, by_node = cache["by_hash"], cache["by_node"]
    kids = children_map(graph)
    digest_idx = _digest_index(by_hash) if repo is not None else {}
    count = 0
    dirty = False
    for node in graph.get("nodes", []):
        if node.get("kind") != "module":
            continue
        entry = None
        if repo is not None:
            rel = node.get("path") or ""
            source_head = ""
            if rel:
                try:
                    source_head = (repo / rel).read_text(
                        encoding="utf-8", errors="replace")[:SOURCE_HEAD]
                except OSError:
                    source_head = ""
            digest = module_digest(node, kids, source_head)
            key = by_node.get(node["id"])
            entry = by_hash.get(key) if key else None
            if entry and entry.get("digest") not in (None, digest):
                entry = None
            if entry is None:
                alt = digest_idx.get(digest)
                if alt is not None:
                    key, entry = alt
                    by_node[node["id"]] = key
                    dirty = True
            if entry is not None and entry.get("digest") is None:
                entry["digest"] = digest
                dirty = True
        else:
            key = by_node.get(node["id"])
            entry = by_hash.get(key) if key else None
        if not entry:
            continue
        if entry.get("summary"):
            node["summary"] = entry["summary"]
        if entry.get("endpoints_explained"):
            node["endpoints_explained"] = entry["endpoints_explained"]
        count += 1
    if dirty:
        try:
            _save(cache)
        except OSError:
            pass
    return count


def children_map(graph: dict) -> dict[str, list]:
    m: dict[str, list] = {}
    for n in graph.get("nodes", []):
        p = n.get("parent")
        if p and n.get("kind") in ("function", "class"):
            m.setdefault(p, []).append(n)
    return m


# ---------------------------------------------------------------- generation

async def describe_module(llm, node: dict, repo: Path, children_by_parent: dict,
                          provider: str | None = None,
                          model: str | None = None, hint: str = "") -> dict:
    """Structured-саммари модуля. Кэш по дайджесту; при попадании LLM не дёргается.

    Возвращает {"summary": str, "endpoints_explained": [...], "cached": bool}.
    PluginLlmTrustError пробрасывается наверх (API-слой решают про fallback).
    """
    cache = _load()
    source_head = ""
    rel = node.get("path") or ""
    if rel:
        try:
            source_head = (repo / rel).read_text(
                encoding="utf-8", errors="replace")[:SOURCE_HEAD]
        except OSError:
            source_head = ""
    digest = module_digest(node, children_by_parent, source_head)
    key = cache_key(digest, provider, model, hint)
    entry = cache["by_hash"].get(key)
    if entry:
        return {
            "summary": entry.get("summary", ""),
            "endpoints_explained": entry.get("endpoints_explained", []),
            "cached": True,
        }

    result = await llm.acomplete_structured(
        instructions=with_hint(SYSTEM_PROMPT, hint),
        input=[{"type": "text", "text": digest}],
        json_schema=SUMMARY_SCHEMA,
        schema_name="skill-tree.module_summary",
        purpose="skill-tree.module_summary",
        temperature=0.2,
        max_tokens=1400,
        timeout=25,
        provider=provider,
        model=model,
    )
    parsed = getattr(result, "parsed", None) or {}
    summary = (parsed.get("summary") or "").strip() if isinstance(parsed, dict) else ""
    eps = parsed.get("endpoints_explained") if isinstance(parsed, dict) else None
    if not isinstance(eps, list):
        eps = []
    eps = [e for e in eps if isinstance(e, dict)
           and e.get("method") and e.get("path") and e.get("description")]

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    cache["by_hash"][key] = {
        "summary": summary, "endpoints_explained": eps, "digest": digest,
        "provider": provider, "model": model, "generated_at": now,
    }
    cache["by_node"][node["id"]] = key
    _save(cache)
    return {"summary": summary, "endpoints_explained": eps, "cached": False}