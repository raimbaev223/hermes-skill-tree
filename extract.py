#!/usr/bin/env python3
"""Skill-tree graph extractor v1 — Python-часть (stdlib ast).

Строит graph.json из репозитория: сервисы → модули → классы/функции/методы,
рёбра import/call. Детерминированный вывод (сортировка) для стабильных хэшей.

Схема v1:
  node: {id, kind: service|module|class|function, service, name, path?,
         parent?, docstring?, signature?}
  edge: {from, to, kind: import|call, symbol?}
  meta: {project, root, generated_at, stats, parse_errors, unresolved}

CLI: python3 extract.py <repo_path> [-o out.json] [--max-unresolved N]
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

EXCLUDE_DIRS = {
    "venv", ".venv", "node_modules", "__pycache__", ".git", "dist", "build",
    ".atlas", ".pytest_cache", ".mypy_cache", ".ruff_cache", "alembic",
    "tests", "test", "static", "media", ".eggs", "site-packages",
}
EXCLUDE_FILE_PREFIXES = ("test_",)
EXCLUDE_FILE_NAMES = {"tests.py", "conftest.py", "setup.py"}

MAX_DOCSTRING = 400


def _excluded(rel: Path) -> bool:
    return any(part in EXCLUDE_DIRS for part in rel.parts[:-1]) or \
        rel.name in EXCLUDE_FILE_NAMES or \
        rel.name.startswith(EXCLUDE_FILE_PREFIXES)


def find_python_files(repo: Path) -> dict[str, list[Path]]:
    """Сервисы верхнего уровня, содержащие .py (исключения учтены).

    os.walk с prune исключаемых каталогов — rglob залезал бы в venv/node_modules.
    """
    services: dict[str, list[Path]] = {}
    for entry in sorted(repo.iterdir()):
        if not entry.is_dir() or entry.name in EXCLUDE_DIRS or entry.name.startswith("."):
            continue
        files: list[Path] = []
        for dirpath, dirnames, filenames in os.walk(entry):
            dirnames[:] = [d for d in dirnames
                           if d not in EXCLUDE_DIRS and not d.startswith(".")]
            for fn in filenames:
                if not fn.endswith(".py"):
                    continue
                p = Path(dirpath, fn)
                if not _excluded(p.relative_to(entry)):
                    files.append(p)
        if files:
            services[entry.name] = sorted(files)
    return services


def find_root(service_dir: Path, files: list[Path]) -> Path:
    """Корень импортов: manage.py-каталог, иначе каталог сервиса.

    forge-agent: `from core.forge_api import ...` — корень = forge-agent/.
    forge-api: `from app.core... import ...` — корень = forge-api/.
    forge-monitoring/monitoring-web: manage.py в monitoring-web → его.
    """
    manage = service_dir / "manage.py"
    if manage.exists():
        return service_dir
    nested = list(service_dir.glob("*/manage.py"))
    if len(nested) == 1:
        return nested[0].parent
    return service_dir


def module_dotted(rel_to_root: Path) -> str:
    """app/core/db.py -> 'app.core.db'; __init__.py -> имя пакета."""
    if rel_to_root.name == "__init__.py":
        return ".".join(rel_to_root.parts[:-1])
    return ".".join([*rel_to_root.parts[:-1], rel_to_root.stem])


def _docstring(node: ast.AST) -> str | None:
    doc = ast.get_docstring(node)
    if not doc:
        return None
    doc = doc.strip()
    return doc[:MAX_DOCSTRING] + ("…" if len(doc) > MAX_DOCSTRING else "")


# ---------------------------------------------------------------- endpoints

# Декораторы FastAPI/APIRouter/Flask-подобные, из которых рождается HTTP-ручка.
ROUTE_DECORATOR_METHODS = {
    "get", "post", "put", "patch", "delete", "head", "options", "trace",
    "websocket", "api_route", "route",
}


def _join_path(prefix: str, path: str) -> str:
    """prefix + path со схлопыванием слэшей; всегда начинается с '/'."""
    prefix = (prefix or "").strip()
    path = (path or "").strip()
    if prefix and not prefix.startswith("/"):
        prefix = "/" + prefix
    if path and not path.startswith("/"):
        path = "/" + path
    full = f"{prefix}{path}" or "/"
    while "//" in full:
        full = full.replace("//", "/")
    return full or "/"


def _router_prefixes(tree: ast.AST) -> dict[str, str]:
    """Имя переменной -> prefix из `X = APIRouter(prefix=...)` в том же файле."""
    prefixes: dict[str, str] = {}
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Assign) and len(node.targets) == 1
                and isinstance(node.targets[0], ast.Name)
                and isinstance(node.value, ast.Call)):
            continue
        try:
            fname = ast.unparse(node.value.func)
        except Exception:
            continue
        if not fname.endswith(("APIRouter", "Router", "Blueprint")):
            continue
        for kw in node.value.keywords:
            if (kw.arg == "prefix" and isinstance(kw.value, ast.Constant)
                    and isinstance(kw.value.value, str)):
                prefixes[node.targets[0].id] = kw.value.value
    return prefixes


def scan_endpoints(tree: ast.AST) -> list[dict]:
    """HTTP-ручки модуля: @router.<m>(path) / @app.<m>(path) с учётом prefix.

    Возвращает [{method, path, handler, docstring}] — детерминированно,
    без LLM. Для route/api_route с methods=[...] — по ручке на метод.
    """
    prefixes = _router_prefixes(tree)
    endpoints: list[dict] = []
    seen: set[tuple] = set()
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for dec in node.decorator_list:
            if not isinstance(dec, ast.Call):
                continue
            f = dec.func
            if not isinstance(f, ast.Attribute) or not isinstance(f.value, ast.Name):
                continue
            attr = f.attr.lower()
            if attr not in ROUTE_DECORATOR_METHODS:
                continue
            # путь: первый позиционный строковый аргумент или path="..."
            path = None
            for a in dec.args:
                if isinstance(a, ast.Constant) and isinstance(a.value, str):
                    path = a.value
                    break
            if path is None:
                for kw in dec.keywords:
                    if kw.arg == "path" and isinstance(kw.value, ast.Constant) \
                            and isinstance(kw.value.value, str):
                        path = kw.value.value
                        break
            if path is None:
                continue
            methods = [attr.upper()]
            if attr in ("route", "api_route"):
                for kw in dec.keywords:
                    if kw.arg == "methods" and isinstance(kw.value, (ast.List, ast.Tuple)):
                        meths = [e.value for e in kw.value.elts
                                 if isinstance(e, ast.Constant) and isinstance(e.value, str)]
                        if meths:
                            methods = [m.upper() for m in meths]
                            break
            full = _join_path(prefixes.get(f.value.id, ""), path)
            key = (tuple(methods), full, node.name)
            if key in seen:
                continue
            seen.add(key)
            doc = _docstring(node)
            for m in methods:
                endpoints.append({
                    "method": m, "path": full,
                    "handler": node.name, "docstring": doc,
                })
    endpoints.sort(key=lambda e: (e["path"], e["method"], e["handler"]))
    return endpoints


def _signature(node: ast.AST) -> str | None:
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        args = [a.arg for a in node.args.args if a.arg not in ("self", "cls")]
        ret = ""
        if node.returns is not None:
            try:
                ret = " -> " + ast.unparse(node.returns)
            except Exception:
                ret = ""
        return f"({', '.join(args)}){ret}"
    return None


def parse_file(path: Path, service: str, dotted: str, rel_path: str) -> dict | None:
    """Разбирает один файл; возвращает узлы/импорты/вызовы или None при ошибке."""
    try:
        tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"))
    except (SyntaxError, ValueError, OSError) as exc:
        return {"error": f"{rel_path}: {exc}"}

    mod_id = f"{service}:{dotted}"
    is_package = path.name == "__init__.py"
    mod_node = {
        "id": mod_id, "kind": "module", "service": service,
        "name": dotted.split(".")[-1], "path": rel_path,
        "is_package": is_package,
    }
    # детерминированный парсинг HTTP-ручек (t: endpoints) — без LLM
    endpoints = scan_endpoints(tree)
    if endpoints:
        mod_node["endpoints"] = endpoints
    nodes = [mod_node]
    imports: list[tuple[int, str, tuple[str, ...], str | None]] = []  # (level, module, names, src)
    calls: set[str] = set()
    symbols: dict[str, str] = {}  # top-level symbol -> node id
    instances: dict[str, dict] = {}  # кандидаты instance-узлов (id -> node)

    def add_body(body: list[ast.stmt], parent_id: str | None, prefix: str = ""):
        for stmt in body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                nid = f"{mod_id}.{prefix}{stmt.name}"
                nodes.append({
                    "id": nid, "kind": "function", "service": service,
                    "name": f"{prefix}{stmt.name}", "parent": parent_id or mod_id,
                    "docstring": _docstring(stmt), "signature": _signature(stmt),
                })
                if parent_id is None:
                    symbols[stmt.name] = nid
                # вложенные классы/функции
                add_body(stmt.body, nid, prefix=f"{stmt.name}.")
            elif isinstance(stmt, ast.ClassDef):
                nid = f"{mod_id}.{prefix}{stmt.name}"
                nodes.append({
                    "id": nid, "kind": "class", "service": service,
                    "name": f"{prefix}{stmt.name}", "parent": parent_id or mod_id,
                    "docstring": _docstring(stmt),
                })
                if parent_id is None:
                    symbols[stmt.name] = nid
                add_body(stmt.body, nid, prefix=f"{stmt.name}.")
            elif isinstance(stmt, ast.Assign):
                # Base = declarative_base(), router = APIRouter() — значимые объекты модуля
                if len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name) \
                        and isinstance(stmt.value, ast.Call):
                    try:
                        vname = ast.unparse(stmt.value.func)
                    except Exception:
                        vname = "?"
                    nid = f"{mod_id}.{stmt.targets[0].id}"
                    instances[nid] = {
                        "id": nid, "kind": "instance", "service": service,
                        "name": stmt.targets[0].id, "parent": parent_id or mod_id,
                        "docstring": None, "signature": None, "instance_of": vname,
                    }
                    if parent_id is None:
                        symbols[stmt.targets[0].id] = nid
            elif isinstance(stmt, ast.Import):
                for alias in stmt.names:
                    imports.append((0, alias.name, (), alias.asname))
            elif isinstance(stmt, ast.ImportFrom):
                mod = stmt.module or ""
                names = tuple(a.name for a in stmt.names)
                imports.append((stmt.level or 0, mod, names, None))

    add_body(tree.body, None)

    # вызовы: имена и attribute-цепочки верхнего уровня
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            f = node.func
            if isinstance(f, ast.Name):
                calls.add(f.id)
            elif isinstance(f, ast.Attribute):
                parts = []
                cur = f
                while isinstance(cur, ast.Attribute):
                    parts.append(cur.attr)
                    cur = cur.value
                if isinstance(cur, ast.Name):
                    parts.append(cur.id)
                    calls.add(".".join(reversed(parts)))

    return {"nodes": nodes, "imports": imports, "calls": sorted(calls),
            "symbols": symbols, "is_package": is_package, "instances": instances}


class Registry:
    """Реестр модулей/символов для резолва импортов."""

    def __init__(self):
        self.by_service: dict[str, dict[str, dict]] = {}  # service -> dotted -> info
        self.symbols_by_service: dict[str, dict[str, dict[str, str]]] = {}  # service -> dotted -> sym->id

    def add(self, service: str, dotted: str, info: dict, symbols: dict[str, str]):
        self.by_service.setdefault(service, {})[dotted] = info
        self.symbols_by_service.setdefault(service, {})[dotted] = symbols

    def top_names(self) -> set[str]:
        names = set()
        for mods in self.by_service.values():
            for m in mods:
                names.add(m.split(".")[0])
        return names

    def resolve_module(self, dotted: str, from_service: str) -> str | None:
        """Точное совпадение сначала в своём сервисе, затем уникальное по суффиксу."""
        own = self.by_service.get(from_service, {})
        if dotted in own:
            return f"{from_service}:{dotted}"
        candidates = []
        for svc, mods in self.by_service.items():
            if dotted in mods:
                candidates.append(f"{svc}:{dotted}")
            else:
                suffix = "." + dotted
                for m in mods:
                    if m.endswith(suffix):
                        candidates.append(f"{svc}:{m}")
                        break
        uniq = sorted(set(candidates))
        return uniq[0] if len(uniq) == 1 else None


def resolve_imports(parsed: dict, service: str, dotted: str, registry: Registry) -> tuple[list[dict], int, int]:
    """Импорт-рёбра + (internal_unresolved, external_unresolved)."""
    edges = []
    unresolved_internal = 0
    unresolved_external = 0
    top_names = registry.top_names()
    own_symbols = registry.symbols_by_service.get(service, {}).get(dotted, {})
    mod_id = f"{service}:{dotted}"
    pkg_parts = dotted.split(".")

    seen = set()
    for level, mod, names, _alias in parsed["imports"]:
        if level > 0:
            # __package__ модуля: сам модуль, если это пакет, иначе родитель
            pkg = dotted if parsed.get("is_package") else ".".join(pkg_parts[:-1])
            pkg_depth = len(pkg.split(".")) if pkg else 0
            up = level - 1
            base = ".".join(pkg.split(".")[: pkg_depth - up]) if pkg_depth - up > 0 else ""
            target_mod = f"{base}.{mod}" if base and mod else (mod or base)
        else:
            target_mod = mod
        if not target_mod:
            continue

        resolved_mod = registry.resolve_module(target_mod, service)
        if resolved_mod and resolved_mod != mod_id and (mod_id, resolved_mod) not in seen:
            seen.add((mod_id, resolved_mod))
            edges.append({"from": mod_id, "to": resolved_mod, "kind": "import"})
        elif not resolved_mod:
            if target_mod.split(".")[0] in top_names:
                unresolved_internal += 1
            else:
                unresolved_external += 1

        # from X import Y — Y может быть символом (класс/функция) или подмодулем
        for name in names:
            if resolved_mod:
                mod_service, mod_dotted = resolved_mod.split(":", 1)
                sym = registry.symbols_by_service.get(mod_service, {}).get(mod_dotted, {}).get(name)
                if sym and sym != mod_id and (mod_id, sym) not in seen:
                    seen.add((mod_id, sym))
                    edges.append({"from": mod_id, "to": sym, "kind": "import", "symbol": name})
                else:
                    sub = registry.resolve_module(f"{target_mod}.{name}", service)
                    if sub and sub != mod_id and (mod_id, sub) not in seen:
                        seen.add((mod_id, sub))
                        edges.append({"from": mod_id, "to": sub, "kind": "import"})
                    elif not sub:
                        unresolved_internal += 1
            else:
                unresolved_external += 1
    return edges, unresolved_internal, unresolved_external


def build_graph(repo: Path) -> dict:
    repo = repo.resolve()
    services = find_python_files(repo)
    registry = Registry()

    # pass 1: разбор файлов, регистрация модулей
    parsed_by_mod: dict[tuple[str, str], dict] = {}
    nodes: list[dict] = []
    instance_pool: dict[str, dict] = {}
    parse_errors: list[str] = []

    for service, files in services.items():
        root = find_root(repo / service, files)
        rel_root = root.relative_to(repo)
        for f in sorted(files):
            rel = f.relative_to(repo)
            try:
                rel_to_root = f.relative_to(root)
            except ValueError:
                continue  # файл вне корня импортов (например tests рядом)
            dotted = module_dotted(rel_to_root)
            parsed = parse_file(f, service, dotted, str(rel))
            if parsed is None:
                continue
            if "error" in parsed:
                parse_errors.append(parsed["error"])
                continue
            parsed_by_mod[(service, dotted)] = parsed
            nodes.extend(parsed["nodes"])
            instance_pool.update(parsed.get("instances", {}))
            registry.add(service, dotted, {"path": str(rel)}, parsed["symbols"])

    # pass 1.5: реэкспорты в пакетах (__init__.py): from X import Y -> символ пакета
    for (service, dotted), parsed in sorted(parsed_by_mod.items()):
        if not parsed.get("is_package"):
            continue
        pkg_symbols = registry.symbols_by_service.setdefault(service, {}).setdefault(dotted, {})
        for level, mod, names, _alias in parsed["imports"]:
            if level > 0 or not mod:
                continue
            resolved = registry.resolve_module(mod, service)
            if not resolved:
                continue
            ms, md = resolved.split(":", 1)
            for name in names:
                if name in pkg_symbols:
                    continue
                sym = registry.symbols_by_service.get(ms, {}).get(md, {}).get(name)
                if sym:
                    pkg_symbols[name] = sym

    # pass 2: рёбра
    edges: list[dict] = []
    unresolved_internal = 0
    unresolved_external = 0
    for (service, dotted), parsed in sorted(parsed_by_mod.items()):
        imp_edges, ui, ue = resolve_imports(parsed, service, dotted, registry)
        edges.extend(imp_edges)
        unresolved_internal += ui
        unresolved_external += ue

        # call-рёбра best-effort: имя вызова резолвится через импорты модуля
        own_symbols = registry.symbols_by_service.get(service, {}).get(dotted, {})
        imported_syms: dict[str, str] = {}
        for _lvl, mod, names, alias in parsed["imports"]:
            resolved = registry.resolve_module(mod, service) if mod else None
            for name in names:
                if resolved:
                    ms, md = resolved.split(":", 1)
                    sym = registry.symbols_by_service.get(ms, {}).get(md, {}).get(name)
                    if sym:
                        imported_syms[alias or name] = sym
        mod_id = f"{service}:{dotted}"
        for call in parsed["calls"]:
            base = call.split(".")[0]
            target = imported_syms.get(base) or own_symbols.get(base)
            if target and target != mod_id:
                edges.append({"from": mod_id, "to": target, "kind": "call"})

    # instance-узлы: только те, на которые есть ссылки (рёбра или реэкспорты)
    referenced = {e["to"] for e in edges}
    for syms in registry.symbols_by_service.values():
        for m in syms.values():
            referenced.update(m.values())
    for iid, inode in instance_pool.items():
        if iid in referenced:
            nodes.append(inode)

    # узлы сервисов + дедуп рёбер
    service_nodes = [
        {"id": f"svc:{s}", "kind": "service", "service": s,
         "name": s, "path": f"{repo.name}/{s}/"}
        for s in sorted(services)
    ]
    all_nodes = service_nodes + nodes
    # защита от коллизий id (одинаковые имена в разных контекстах)
    seen_ids: set[str] = set()
    unique_nodes = []
    for n in all_nodes:
        if n["id"] in seen_ids:
            continue
        seen_ids.add(n["id"])
        unique_nodes.append(n)
    all_nodes = unique_nodes
    seen_edges = set()
    dedup_edges = []
    for e in edges:
        key = (e["from"], e["to"], e["kind"])
        if key not in seen_edges:
            seen_edges.add(key)
            dedup_edges.append(e)
    dedup_edges.sort(key=lambda e: (e["from"], e["to"], e["kind"]))
    all_nodes.sort(key=lambda n: (n["kind"] != "service", n["service"], n["id"]))

    stats = {"services": len(services), "nodes": len(all_nodes), "edges": len(dedup_edges)}
    for kind in ("module", "class", "function", "instance"):
        stats[kind] = sum(1 for n in all_nodes if n["kind"] == kind)
    stats["edges_by_kind"] = {}
    for e in dedup_edges:
        stats["edges_by_kind"][e["kind"]] = stats["edges_by_kind"].get(e["kind"], 0) + 1
    per_service = {}
    for s in services:
        per_service[s] = {
            "modules": sum(1 for n in all_nodes if n["kind"] == "module" and n["service"] == s),
            "classes": sum(1 for n in all_nodes if n["kind"] == "class" and n["service"] == s),
            "functions": sum(1 for n in all_nodes if n["kind"] == "function" and n["service"] == s),
        }
    stats["per_service"] = per_service

    return {
        "meta": {
            "schema": "skill-tree/graph-v1",
            "language": "python",
            "project": repo.name,
            "root": str(repo),
            "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "stats": stats,
            "parse_errors": parse_errors,
            "unresolved_internal": unresolved_internal,
            "unresolved_external": unresolved_external,
        },
        "nodes": all_nodes,
        "edges": dedup_edges,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("repo", type=Path)
    ap.add_argument("-o", "--output", type=Path, default=None)
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()

    graph = build_graph(args.repo)
    text = json.dumps(graph, ensure_ascii=False, indent=1)
    if args.output:
        args.output.write_text(text, encoding="utf-8")
    if not args.quiet:
        stats = graph["meta"]["stats"]
        print(json.dumps(stats, ensure_ascii=False, indent=1))
        if graph["meta"]["parse_errors"]:
            print(f"parse_errors: {len(graph['meta']['parse_errors'])}", file=sys.stderr)
            for e in graph["meta"]["parse_errors"][:5]:
                print(f"  {e}", file=sys.stderr)
        m = graph["meta"]
        print(f"unresolved internal: {m['unresolved_internal']}, external (stdlib/third-party): {m['unresolved_external']}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())