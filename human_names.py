#!/usr/bin/env python3
"""Человеческие имена узлов графа skill-tree (пакетная LLM-генерация + кэш).

Кэш: <plugin>/.cache/human_names.json
    {
      "by_hash": {"<sha256>": {"human_name": str, "provider": str|null,
                               "model": str|null, "generated_at": iso}},
      "by_node": {"<node_id>": "<sha256>"}
    }

Ключ по хэшу: id + дайджест сигнатур/докстрингов/эндпоинтов модуля +
provider + model. Смена провайдера/модели даёт новые записи — старые не теряются.

role_badge вычисляется ДЕТЕРМИНИРОВАННО (без LLM):
    api     — у модуля есть endpoints
    entry   — точка входа/конфиг (main/app/cli/config/... и shallow index)
    core    — высокое число входящих import/call-рёбер
    regular — остальные

attach(graph) подставляет human_name + role_badge в узлы; при холодном кэше
fallback-имя = очищенное имя файла (фронт догенерирует через POST /names).
"""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent
CACHE_FILE = PLUGIN_ROOT / ".cache" / "human_names.json"

BATCH_SIZE = 30          # модулей на один LLM-запрос
CORE_IN_DEGREE = 6       # порог «ядро» по входящим рёбрам
MAX_NAME = 60

# Точки входа/конфиги по stem файла (без расширения).
ENTRY_STEMS = {
    "main", "app", "__main__", "cli", "manage", "wsgi", "asgi",
    "bootstrap", "config", "settings",
}
ENTRY_DEPTH_INDEX = 2    # index.* считается entry только не глубже 2 сегментов

SYSTEM_PROMPT = (
    "Ты переименовываешь модули кодовой базы в понятные человеку названия. "
    "Для каждого модуля верни human_name — короткое понятное название на русском "
    "(2–4 слова, без технического жаргона), отражающее бизнес-суть и назначение "
    "модуля, а не буквально его путь. "
    "Примеры: app.modules.finance -> «Финансы и платежи», "
    "common.interfaces.deep-link-handler -> «Обработка диплинков», "
    "app.modules.chat.router -> «Чат с ИИ-ассистентом». "
    "Не добавляй пояснений, только название. Верни JSON строго по схеме."
)

NAMES_SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "human_name": {"type": "string"},
                },
                "required": ["id", "human_name"],
            },
        },
    },
    "required": ["items"],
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


# ---------------------------------------------------------------- role badge

def role_badge(node: dict, in_degree: int) -> str:
    if node.get("endpoints"):
        return "api"
    path = node.get("path") or ""
    stem = Path(path).stem if path else (node.get("name") or "")
    stem = stem.replace("-", "_").lower()
    depth = len(Path(path).parts) if path else 99
    if stem in ENTRY_STEMS or (stem == "index" and depth <= ENTRY_DEPTH_INDEX):
        return "entry"
    if in_degree >= CORE_IN_DEGREE:
        return "core"
    return "regular"


GENERIC_STEMS = {
    "router", "main", "index", "urls", "views", "handlers", "controller",
    "controllers", "api", "core", "utils", "helpers", "models", "schemas",
    "services", "tasks", "events", "routes", "deps", "middleware",
}

_ACRONYMS = {
    "api": "API", "http": "HTTP", "https": "HTTPS", "url": "URL", "uri": "URI",
    "id": "ID", "uuid": "UUID", "ai": "AI", "llm": "LLM", "ui": "UI",
    "ux": "UX", "js": "JS", "ts": "TS", "ws": "WS", "css": "CSS",
    "html": "HTML", "json": "JSON", "yaml": "YAML", "sql": "SQL", "db": "DB",
    "cli": "CLI", "sdk": "SDK", "jwt": "JWT", "oauth": "OAuth", "tg": "TG",
    "vk": "VK", "pdf": "PDF", "csv": "CSV", "sms": "SMS", "mcp": "MCP",
}


def _prettify(segment: str) -> str:
    """deep-link-handler -> «Deep Link Handler»; forge_api -> «Forge API»."""
    words = [w for w in re.split(r"[-_\s]+", (segment or "").strip()) if w]
    out: list[str] = []
    for w in words:
        parts = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", w).split()
        for p in parts:
            low = p.lower()
            if low in _ACRONYMS:
                out.append(_ACRONYMS[low])
            elif p.isupper() and 1 < len(p) <= 5:
                out.append(p)
            else:
                out.append(p[:1].upper() + p[1:])
    return " ".join(out).strip()


def fallback_name(node: dict) -> str:
    """Читаемое interim-имя: deep-link-handler -> «Deep Link Handler».

    Generic-сегменты (router/main/index/...) пропускаем на уровень выше:
    app.modules.finance.router -> «Finance», а не «Router».
    """
    dotted = node.get("id", "").split(":", 1)[-1]
    parts = [p for p in dotted.split(".") if p]
    stem = parts[-1] if parts else ""
    if stem.lower() in GENERIC_STEMS and len(parts) >= 2:
        stem = parts[-2]
    pretty = _prettify(stem)
    return pretty[:MAX_NAME] if pretty else dotted


def _disambiguated_name(node: dict, base: str) -> str:
    """Уточнить совпавшее fallback-имя контекстом: Finance · Router."""
    dotted = node.get("id", "").split(":", 1)[-1]
    parts = [p for p in dotted.split(".") if p]
    if not parts:
        return base
    for seg in (parts[-1], parts[-2] if len(parts) >= 2 else ""):
        if not seg:
            continue
        cand = _prettify(seg)
        if cand and cand.lower() != base.lower():
            return f"{base} · {cand}"[:MAX_NAME]
    return " / ".join(_prettify(p) for p in parts[-2:])[:MAX_NAME] or base


# ---------------------------------------------------------------- digest

def module_digest(node: dict, children_by_parent: dict) -> str:
    """Дайджест для LLM и кэша: id + дети + эндпоинты (детерминированно)."""
    parts = [node.get("id", ""), node.get("path", "")]
    if node.get("is_package"):
        parts.append("package")
    kids = children_by_parent.get(node.get("id"), [])
    kid_strs = []
    for k in kids[:40]:
        doc = (k.get("docstring") or "").strip().split("\n")[0][:60]
        sig = k.get("signature") or ""
        kid_strs.append(f"{k.get('name', '?')}({sig.strip('()')[:40]})"
                        + (f" — {doc}" if doc else ""))
    if kids:
        parts.append("children: " + "; ".join(kid_strs))
    eps = node.get("endpoints") or []
    if eps:
        parts.append("endpoints: " + "; ".join(
            f"{e.get('method')} {e.get('path')}" for e in eps[:30]))
    return "\n".join(parts)


# ---------------------------------------------------------------- attach

def _digest_index(by_hash: dict) -> dict[str, tuple[str, dict]]:
    """digest -> (key, запись), самая свежая запись побеждает."""
    idx: dict[str, tuple[str, dict]] = {}
    for key, entry in by_hash.items():
        if not isinstance(entry, dict) or not entry.get("human_name"):
            continue
        d = entry.get("digest")
        if not d:
            continue
        cur = idx.get(d)
        if cur is None or (entry.get("generated_at") or "") >= (cur[1].get("generated_at") or ""):
            idx[d] = (key, entry)
    return idx


def attach(graph: dict) -> dict:
    """Подставляет human_name + role_badge в module-узлы. Возвращает счётчики.

    Запись из кэша используется только если её digest совпадает с текущим
    содержимым модуля (иначе после правки файла висело бы устаревшее имя).
    При совпадении digest с записью другой модели/провайдера by_node чинится.
    """
    cache = _load()
    by_hash, by_node = cache["by_hash"], cache["by_node"]
    kids = children_map(graph)
    digest_idx = _digest_index(by_hash)

    in_degree: dict[str, int] = {}
    for e in graph.get("edges", []):
        if e.get("kind") in ("import", "call") and e.get("from") != e.get("to"):
            in_degree[e["to"]] = in_degree.get(e["to"], 0) + 1

    total = 0
    missing = 0
    dirty = False
    fallback_nodes: list[dict] = []
    for node in graph.get("nodes", []):
        if node.get("kind") != "module":
            continue
        total += 1
        node["role_badge"] = role_badge(node, in_degree.get(node["id"], 0))
        digest = module_digest(node, kids)
        key = by_node.get(node["id"])
        entry = by_hash.get(key) if key else None
        valid = bool(entry and entry.get("human_name")
                     and entry.get("digest") in (None, digest))
        if not valid:
            alt = digest_idx.get(digest)
            if alt is not None:
                key, entry = alt
                by_node[node["id"]] = key
                dirty = True
                valid = True
        if valid:
            node["human_name"] = entry["human_name"]
            if entry.get("digest") is None:
                entry["digest"] = digest
                dirty = True
        else:
            node["human_name"] = fallback_name(node)
            missing += 1
            fallback_nodes.append(node)

    # дубли fallback-имён в одном сервисе разводим контекстом пути
    by_service: dict[tuple[str, str], list[dict]] = {}
    for node in fallback_nodes:
        by_service.setdefault((node.get("service", ""), node.get("human_name", "")), []).append(node)
    for (_, base), group in by_service.items():
        if len(group) < 2:
            continue
        for node in group:
            node["human_name"] = _disambiguated_name(node, base)

    if dirty:
        try:
            _save(cache)
        except OSError:
            pass
    return {"total": total, "missing": missing}


# ---------------------------------------------------------------- generation

def children_map(graph: dict) -> dict:
    m: dict[str, list] = {}
    for n in graph.get("nodes", []):
        p = n.get("parent")
        if p and n.get("kind") in ("function", "class"):
            m.setdefault(p, []).append(n)
    return m


async def generate_names(llm, graph: dict, provider: str | None = None,
                         model: str | None = None, batch: int = BATCH_SIZE,
                         limit: int | None = None, hint: str = "") -> dict:
    """Догенерирует human_name для модулей без актуальной записи кэша.

    Батчами по `batch` модулей на один structured-запрос. При PluginLlmTrustError
    (запрет override провайдера/модели) пробрасывает исключение наверх — API-слой
    решает, повторять ли вызов без override.
    """
    cache = _load()
    by_hash, by_node = cache["by_hash"], cache["by_node"]
    kids = children_map(graph)

    targets: list[dict] = []
    cached_count = 0
    dirty = False
    for node in graph.get("nodes", []):
        if node.get("kind") != "module":
            continue
        digest = module_digest(node, kids)
        key = cache_key(digest, provider, model, hint)
        if key in by_hash:
            cached_count += 1
            if by_node.get(node["id"]) != key:
                by_node[node["id"]] = key
                dirty = True
            continue
        targets.append({"node": node, "digest": digest, "key": key})

    if dirty:
        _save(cache)

    if limit is not None and limit > 0:
        targets = targets[:limit]

    generated = 0
    failed_batches = 0
    for i in range(0, len(targets), batch):
        chunk = targets[i:i + batch]
        lines = []
        for t in chunk:
            n = t["node"]
            lines.append(f"- id: {n['id']}\n{module_digest(n, kids)}")
        user_msg = "Модули для переименования:\n\n" + "\n\n".join(lines)
        try:
            result = await llm.acomplete_structured(
                instructions=with_hint(SYSTEM_PROMPT, hint),
                input=[{"type": "text", "text": user_msg}],
                json_schema=NAMES_SCHEMA,
                schema_name="skill-tree.human_names",
                purpose="skill-tree.human_names",
                temperature=0.2,
                max_tokens=1600,
                timeout=25,
                provider=provider,
                model=model,
            )
        except PermissionError:
            raise  # trust-gate — решение о fallback принимает API-слой
        except Exception:  # noqa: BLE001 — первый сбой батча = провайдер недоступен,
            failed_batches += 1  # не жжём остальные батчи и время пользователя
            break
        parsed = getattr(result, "parsed", None) or {}
        items = parsed.get("items") if isinstance(parsed, dict) else None
        # сопоставление по id (LLM может вернуть items в другом порядке)
        by_id = {}
        for item in items or []:
            if isinstance(item, dict) and item.get("id"):
                by_id[item["id"]] = item
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        for t in chunk:
            item = by_id.get(t["node"]["id"])
            if not item:
                continue
            name = (item.get("human_name") or "").strip()
            if not name or len(name) > MAX_NAME:
                continue
            by_hash[t["key"]] = {
                "human_name": name, "digest": t["digest"],
                "provider": provider, "model": model,
                "generated_at": now,
            }
            by_node[t["node"]["id"]] = t["key"]
            generated += 1
        _save(cache)

    return {"generated": generated, "cached": cached_count,
            "failed_batches": failed_batches}


def missing_count(graph: dict, provider: str | None = None,
                  model: str | None = None, hint: str = "") -> int:
    """Сколько модулей не имеют записи кэша для данного provider/model."""
    cache = _load()
    by_hash = cache["by_hash"]
    kids = children_map(graph)
    n = 0
    for node in graph.get("nodes", []):
        if node.get("kind") != "module":
            continue
        if cache_key(module_digest(node, kids), provider, model, hint) not in by_hash:
            n += 1
    return n


def names_for(graph: dict) -> dict:
    """{node_id: {human_name, role_badge}} из текущего кэша (для ответа API)."""
    out = {}
    for node in graph.get("nodes", []):
        if node.get("kind") != "module":
            continue
        out[node["id"]] = {
            "human_name": node.get("human_name") or fallback_name(node),
            "role_badge": node.get("role_badge") or "regular",
        }
    return out