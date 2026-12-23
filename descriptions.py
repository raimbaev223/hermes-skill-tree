#!/usr/bin/env python3
"""LLM-описания функций для skill-tree (t8).

Кэш по хэшу ТЕЛА функции: повторный запуск не тратит токены на неизменённые
функции. Описание — короткая фраза «что делает» на языке документации кода.

Хранение: <plugin>/.data/descriptions.json
    {
      "by_hash": { "<sha256>": {"text": str, "lang": str, "model": str} },
      "by_func": { "<func_id>": "<sha256>" }
    }

LLM-доступ: ctx.llm перехватывается в register(ctx) и кладётся в process-wide
модуль-мост `skill_tree_llm` (атрибут .llm). Dashboard-API и register() работают
в одном процессе при любой изоляции (in_process/host), поэтому мост общий.
Если мост пуст (плагин ещё не зарегистрирован) — описания мягко отсутствуют.
"""

from __future__ import annotations

import asyncio
import ast
import hashlib
import json
import re
import sys
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent
DATA_DIR = PLUGIN_ROOT / ".data"
CACHE_FILE = DATA_DIR / "descriptions.json"
BRIDGE_NAME = "skill_tree_llm"

# Язык описаний по умолчанию — русский (язык документации forge-кода).
DEFAULT_LANG = "ru"

SYSTEM_PROMPT = {
    "ru": ("Ты объясняешь код. По сигнатуре и телу функции напиши ОДНУ короткую фразу "
           "(до 12 слов) на русском: что она делает. Без вводных слов, без «эта функция», "
           "сразу к сути. Только фраза, без кавычек и пояснений."),
    "en": ("You explain code. Given a function's signature and body, write ONE short phrase "
           "(max 12 words) in English: what it does. No preamble, start straight with the verb. "
           "Only the phrase, no quotes or explanations."),
}


# ---------------------------------------------------------------- bridge

def bind_llm(ctx) -> None:
    """Вызывается из register(ctx): кладёт ctx.llm в process-wide мост."""
    import types
    mod = sys.modules.get(BRIDGE_NAME)
    if mod is None:
        mod = types.ModuleType(BRIDGE_NAME)
        sys.modules[BRIDGE_NAME] = mod
    mod.llm = getattr(ctx, "llm", None)
    mod.ctx = ctx


def get_llm():
    mod = sys.modules.get(BRIDGE_NAME)
    return getattr(mod, "llm", None) if mod else None


# ---------------------------------------------------------------- cache

def _load() -> dict:
    try:
        data = json.loads(CACHE_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {"by_hash": data.get("by_hash", {}), "by_func": data.get("by_func", {})}
    except (OSError, ValueError):
        pass
    return {"by_hash": {}, "by_func": {}}


def _save(cache: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp = CACHE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(cache, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(CACHE_FILE)


def src_key(source: str, hint: str = "") -> str:
    """Хэш нормализованного тела функции (+ отпечаток уточнения, если оно задано)."""
    norm = re.sub(r"\s+", " ", (source or "").strip())
    if hint:
        norm += "|hint:" + hashlib.sha256(hint.encode("utf-8")).hexdigest()[:16]
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()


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


# ---------------------------------------------------------------- source extraction

_PY_DOC = ast.get_docstring


def _python_function_sources(path: Path):
    """yield (qualified_name, parent_or_None, source, has_docstring)."""
    try:
        tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"))
    except (SyntaxError, ValueError, OSError):
        return
    source_text = path.read_text(encoding="utf-8", errors="replace")

    def walk(body, prefix):
        for stmt in body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                qname = f"{prefix}{stmt.name}"
                seg = ast.get_source_segment(source_text, stmt) or ""
                yield qname, (prefix.rstrip(".") or None), seg, bool(_PY_DOC(stmt))
                yield from walk(stmt.body, f"{qname}.")
            elif isinstance(stmt, ast.ClassDef):
                qname = f"{prefix}{stmt.name}"
                yield from walk(stmt.body, f"{qname}.")

    yield from walk(tree.body, "")


def _js_function_sources(path: Path):
    """yield (qualified_name, parent_or_None, source, has_docstring) через tree-sitter."""
    try:
        import tree_sitter_javascript as tsjs
        import tree_sitter_typescript as tstypescript
        from tree_sitter import Language, Parser
    except ImportError:
        return
    suffix = path.suffix
    if suffix == ".ts":
        lang = Language(tstypescript.language_typescript())
    elif suffix == ".tsx":
        lang = Language(tstypescript.language_tsx())
    else:
        lang = Language(tsjs.language())
    try:
        tree = Parser(lang).parse(path.read_bytes())
    except Exception:  # noqa: BLE001
        return

    src = path.read_text(encoding="utf-8", errors="replace")
    has_jsdoc = re.compile(r"/\*\*")

    def node_src(node) -> str:
        return src[node.start_byte:node.end_byte]

    def has_doc(node) -> bool:
        prev = node.prev_sibling
        return bool(prev and prev.type == "comment" and has_jsdoc.search(node_src(prev)))

    def walk(node, prefix):
        for child in node.children:
            t = child.type
            if t in ("function_declaration", "generator_function_declaration"):
                name = child.child_by_field_name("name")
                if name is not None:
                    qn = f"{prefix}{src[name.start_byte:name.end_byte]}"
                    yield qn, (prefix.rstrip(".") or None), node_src(child), has_doc(child)
            elif t == "class_declaration":
                name = child.child_by_field_name("name")
                cname = src[name.start_byte:name.end_byte] if name is not None else ""
                body = child.child_by_field_name("body")
                if body is not None:
                    yield from walk(body, f"{prefix}{cname}.")
            elif t == "method_definition":
                name = child.child_by_field_name("name")
                if name is not None:
                    qn = f"{prefix}{src[name.start_byte:name.end_byte]}"
                    yield qn, (prefix.rstrip(".") or None), node_src(child), has_doc(child)
            elif t in ("lexical_declaration", "variable_declaration"):
                # const LoginPage = () => ... (React-компоненты)
                for decl in child.named_children:
                    if decl.type != "variable_declarator":
                        continue
                    name_node = decl.child_by_field_name("name")
                    value = decl.child_by_field_name("value")
                    if (name_node is not None and value is not None
                            and value.type in ("arrow_function", "function_expression")):
                        qn = f"{prefix}{src[name_node.start_byte:name_node.end_byte]}"
                        yield qn, (prefix.rstrip(".") or None), node_src(value), has_doc(child)
            elif t == "public_field_definition":
                # класс-поле со стрелкой: handle = () => ...
                name_node = child.child_by_field_name("property")
                value = child.child_by_field_name("value")
                if (name_node is not None and value is not None
                        and value.type in ("arrow_function", "function_expression")):
                    qn = f"{prefix}{src[name_node.start_byte:name_node.end_byte]}"
                    yield qn, (prefix.rstrip(".") or None), node_src(value), has_doc(child)
            else:
                yield from walk(child, prefix)

    yield from walk(tree.root_node, "")


def function_sources(repo: Path, rel_path: str):
    """Источники функций файла по расширению."""
    path = repo / rel_path
    if path.suffix == ".py":
        yield from _python_function_sources(path)
    elif path.suffix in (".ts", ".tsx", ".js", ".jsx"):
        yield from _js_function_sources(path)


# ---------------------------------------------------------------- LLM describe

async def _describe_one(llm, name: str, source: str, lang: str, sem: asyncio.Semaphore,
                        provider: str | None = None, model: str | None = None, hint: str = "") -> str | None:
    async with sem:
        snippet = source[:2500]
        try:
            result = await llm.acomplete(
                messages=[
                    {"role": "system", "content": with_hint(SYSTEM_PROMPT.get(lang, SYSTEM_PROMPT["en"]), hint)},
                    {"role": "user", "content": f"Функция/метод `{name}`:\n\n```\n{snippet}\n```"},
                ],
                max_tokens=64,
                temperature=0.2,
                timeout=20,
                provider=provider,
                model=model,
                purpose="skill-tree.describe",
            )
            text = (result.text or "").strip().strip('"').strip()
            # одна фраза — обрезаем до первой строки
            text = text.split("\n")[0].strip()
            return text[:200] or None
        except PermissionError:
            raise  # trust-gate — решение о fallback принимает API-слой
        except Exception:  # noqa: BLE001 — LLM может отказать/упасть; не роняем плагин
            return None


def cached_for_module(repo: Path, rel_path: str, service: str, dotted: str) -> dict[str, str]:
    """Закэшированные описания функций модуля без обращения к LLM."""
    cache = _load()
    out: dict[str, str] = {}
    for qname, _parent, _source, has_doc in function_sources(repo, rel_path):
        if has_doc:
            continue
        func_id = f"{service}:{dotted}.{qname}" if qname else f"{service}:{dotted}"
        key = cache["by_func"].get(func_id)
        entry = cache["by_hash"].get(key) if key else None
        if entry and entry.get("text"):
            out[func_id] = entry["text"]
    return out


async def describe_module(repo: Path, rel_path: str, service: str, dotted: str,
                          lang: str = DEFAULT_LANG, concurrency: int = 4,
                          provider: str | None = None, model: str | None = None, hint: str = "") -> dict[str, str]:
    """Описания для функций файла без docstring. Возвращает {func_id: text}.

    Кэш по хэшу тела: неизменённые функции не дёргают LLM повторно.
    """
    llm = get_llm()
    cache = _load()
    out: dict[str, str] = {}
    to_generate: list[tuple[str, str, str]] = []  # (func_id, name, source)

    for qname, parent, source, has_doc in function_sources(repo, rel_path):
        if has_doc or not source.strip():
            continue  # есть docstring — описание не нужно
        func_id = f"{service}:{dotted}.{qname}" if qname else f"{service}:{dotted}"
        key = src_key(source, hint)
        # уже в кэше?
        entry = cache["by_hash"].get(key)
        if entry:
            out[func_id] = entry["text"]
            cache["by_func"][func_id] = key
            continue
        if llm is None:
            continue  # мост пуст — LLM недоступен
        to_generate.append((func_id, qname, source))

    if llm is not None and to_generate:
        sem = asyncio.Semaphore(concurrency)
        coros = []
        meta = []
        for func_id, name, source in to_generate:
            coros.append(_describe_one(llm, name, source, lang, sem, provider=provider, model=model, hint=hint))
            meta.append((func_id, src_key(source, hint)))
        results = await asyncio.gather(*coros, return_exceptions=True)
        for res in results:
            if isinstance(res, PermissionError):
                raise res  # trust-gate — отдаём наверх для fallback
        for (func_id, key), res in zip(meta, results):
            if isinstance(res, Exception) or not res:
                continue
            cache["by_hash"][key] = {"text": res, "lang": lang}
            cache["by_func"][func_id] = key
            out[func_id] = res

    _save(cache)
    return out


def attach(graph: dict) -> int:
    """Подставляет кэшированные описания в узлы graph.json. Возвращает число описаний."""
    cache = _load()
    by_func = cache["by_func"]
    by_hash = cache["by_hash"]
    count = 0
    for node in graph.get("nodes", []):
        if node.get("kind") not in ("function", "class"):
            continue
        if node.get("docstring"):
            continue  # уже есть своё описание
        key = by_func.get(node["id"])
        if key:
            entry = by_hash.get(key)
            if entry:
                node["description"] = entry["text"]
                count += 1
    return count