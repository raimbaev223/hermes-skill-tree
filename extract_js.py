#!/usr/bin/env python3
"""Skill-tree graph extractor v1 — JS/TS-часть (tree-sitter).

Строит graph.json (схема skill-tree/graph-v1, см. extract.py) из JS/TS-сервисов
репозитория: модуль на файл, функции/классы/методы, рёбра import/call.

Особенности:
  - .js/.jsx → tree-sitter javascript; .ts → typescript; .tsx → tsx.
  - Относительные импорты ('./x', '../x') резолвятся по расширению
    (.ts/.tsx/.js/.jsx, /index.*) внутри своего сервиса; bare-спецификаторы
    (react, @nestjs/common) — external.
  - NestJS @Module({imports/controllers/providers}) — рёбра «связности»
    (kind=import, symbol=wiring.*): это реальная архитектура bot-сервиса.
  - JSX-использование импортированного компонента — рёбро call.
  - JSDoc /** ... */ над объявлением → docstring.

CLI: python3 extract_js.py <repo_path> [-o out.json] [--quiet]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

import tree_sitter_javascript as tsjs
import tree_sitter_typescript as tstypescript
from tree_sitter import Language, Parser

JS_LANG = Language(tsjs.language())
TS_LANG = Language(tstypescript.language_typescript())
TSX_LANG = Language(tstypescript.language_tsx())

EXTS = (".ts", ".tsx", ".js", ".jsx")
RESOLVE_EXTS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")

EXCLUDE_DIRS = {
    "node_modules", "dist", "build", ".git", "__pycache__", ".next", "out",
    "coverage", ".turbo", "test", "tests", "__tests__", "e2e",
}
EXCLUDE_FILE_PREFIXES = ("test_",)
EXCLUDE_FILE_NAMES = {"tests.js", "setupTests.js"}

MAX_DOCSTRING = 400


def _lang_for(path: Path):
    suffix = path.suffix
    if suffix == ".ts":
        return TS_LANG
    if suffix == ".tsx":
        return TSX_LANG
    return JS_LANG


def _excluded(rel: Path) -> bool:
    parts = rel.parts[:-1]
    if any(part in EXCLUDE_DIRS for part in parts):
        return True
    return rel.name in EXCLUDE_FILE_NAMES or rel.name.startswith(EXCLUDE_FILE_PREFIXES)


def find_js_services(repo: Path) -> dict[str, list[Path]]:
    """Сервисы верхнего уровня, содержащие js/ts файлы (исключения учтены).

    os.walk с prune — rglob залезал бы в node_modules.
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
                p = Path(dirpath, fn)
                if p.suffix in EXTS and not _excluded(p.relative_to(entry)):
                    files.append(p)
        if files:
            services[entry.name] = sorted(files)
    return services


def find_root(service_dir: Path) -> Path:
    src = service_dir / "src"
    return src if src.is_dir() else service_dir


def module_id_of(rel_to_root: Path) -> str:
    """pages/BoardPage.jsx -> 'pages.BoardPage'; index.ts -> 'pages.index'."""
    return ".".join([*rel_to_root.parts[:-1], rel_to_root.stem]).replace("/", ".")


def _text(node) -> str:
    try:
        return node.text.decode("utf-8", errors="replace")
    except Exception:
        return ""


def jsdoc_of(node, src: bytes) -> str | None:
    """JSDoc /** ... */ непосредственно перед объявлением."""
    sib = node.prev_sibling
    if sib is not None and sib.type == "comment":
        text = _text(sib)
        if text.startswith("/**"):
            body = text.strip("/*").strip()
            body = re.sub(r"^\s*\*\s?", "", body, flags=re.MULTILINE).strip()
            if body:
                return body[:MAX_DOCSTRING] + ("…" if len(body) > MAX_DOCSTRING else "")
    return None


def _first_string(node):
    """Первая строковая literal-значение внутри узла (import source, аргументы).

    Узел может сам быть строкой ('string'/'template_string') — тогда снимаем
    кавычки; иначе ищем строку среди детей (string_fragment — содержимое без
    кавычек, берём как есть).
    """
    if node is None:
        return None
    if node.type in ("string", "template_string"):
        t = _text(node)
        if len(t) >= 2 and t[0] in "\"'`":
            return t[1:-1]
        return t or None
    for child in node.children:
        if child.type == "string_fragment":
            t = _text(child)
            return t if t else None
        if child.type in ("string", "template_string"):
            t = _text(child)
            if len(t) >= 2 and t[0] in "\"'`":
                return t[1:-1]
    return None


class FileParse:
    def __init__(self, path: Path, service: str, dotted: str, rel_path: str):
        self.path = path
        self.service = service
        self.dotted = dotted
        self.rel_path = rel_path
        self.mod_id = f"{service}:{dotted}"
        self.nodes: list[dict] = []
        self.imports: list[dict] = []  # {source, names, type_only}
        self.wiring: list[tuple[str, str]] = []  # (role, identifier)
        self.jsx_uses: list[str] = []
        self.endpoints: list[dict] = []  # {method, path, handler, docstring}
        self.controller_base: str | None = None  # @Controller('x') текущего класса
        self.symbols: dict[str, str] = {}  # local name -> node id
        self.error = None

    # --- endpoints (NestJS + Express) ---

    _NEST_METHODS = {
        "Get": "GET", "Post": "POST", "Put": "PUT", "Delete": "DELETE",
        "Patch": "PATCH", "All": "ALL", "Options": "OPTIONS", "Head": "HEAD",
    }
    _EXPRESS_METHODS = {"get", "post", "put", "patch", "delete", "all", "options", "head"}
    _ROUTER_OBJECTS = {"router", "app", "api", "r", "route", "server"}

    def _first_arg_string(self, dec_node):
        """Первая строковая literal внутри декоратора/вызова (@Get(':id'))."""
        for child in getattr(dec_node, "children", []) or []:
            if child.type == "call_expression":
                args = child.child_by_field_name("arguments")
                if args is not None and args.named_children:
                    return _first_string(args.named_children[0]) or ""
        return ""

    def _class_decorators(self, class_node):
        """Декораторы класса: дети class_declaration + ПРЕДЫДУЩИЕ сиблинги.

        tree-sitter кладёт `@Controller('x')` рядом с классом внутри
        export_statement (до слова export), а не внутрь class_declaration.
        """
        decs = [c for c in class_node.children if c.type == "decorator"]
        # перед классом могут стоять: декоратор, ключевое слово export/declare,
        # комментарии — в любом порядке (tree-sitter: export_statement =
        # [decorator, export, class_declaration]).
        skip = {"comment", "export", "declare", "abstract"}
        sib = class_node.prev_sibling
        while sib is not None:
            if sib.type == "decorator":
                decs.insert(0, sib)
            elif sib.type not in skip:
                break
            sib = sib.prev_sibling
        return decs

    def _controller_base(self, dec_node) -> str:
        """@Controller('users') / @Controller({path: 'users'}) / @Controller()."""
        text = _text(dec_node)
        m = re.match(r"@Controller\b", text)
        if not m:
            return ""
        call = None
        for child in dec_node.children:
            if child.type == "call_expression":
                call = child
                break
        if call is None:
            return ""
        args = call.child_by_field_name("arguments")
        if args is None:
            return ""
        # объект-opts: ищем pair с key path/basePath
        for child in args.named_children:
            if child.type == "object":
                for pair in child.named_children:
                    if pair.type == "pair":
                        key = pair.child_by_field_name("key")
                        val = pair.child_by_field_name("value")
                        if key is not None and val is not None \
                                and _text(key).strip("'\"") in ("path", "basePath"):
                            return (_first_string(val) or "").strip("/")
        return (_first_string(args.named_children[0]) if args.named_children else "") or ""

    def _join_paths(self, *parts) -> str:
        full = "/".join(p.strip("/") for p in parts if p and p.strip("/"))
        return "/" + full if full else "/"

    def _nest_route(self, dec_node, method_name: str, doc):
        """@Get('sub') на методе класса -> endpoint с учётом @Controller base."""
        m = re.match(r"@(\w+)", _text(dec_node))
        if not m:
            return None
        http_method = self._NEST_METHODS.get(m.group(1))
        if not http_method:
            return None
        sub = self._first_arg_string(dec_node)
        path = self._join_paths(self.controller_base or "", sub or "")
        return {"method": http_method, "path": path,
                "handler": method_name, "docstring": doc}

    def _express_route(self, prop_l: str, args_node):
        """router.get('/x', handler) -> endpoint."""
        if args_node is None or not args_node.named_children:
            return None
        path = _first_string(args_node.named_children[0])
        if path is None:
            return None
        handler = ""
        if len(args_node.named_children) > 1:
            h = args_node.named_children[1]
            if h.type == "identifier":
                handler = _text(h)
        return {"method": prop_l.upper(), "path": self._join_paths("", path),
                "handler": handler, "docstring": None}

    def parse(self) -> bool:
        try:
            src = self.path.read_bytes()
        except OSError as exc:
            self.error = f"{self.rel_path}: {exc}"
            return False
        parser = Parser(_lang_for(self.path))
        try:
            tree = parser.parse(src)
        except Exception as exc:  # noqa: BLE001
            self.error = f"{self.rel_path}: parse crash: {exc}"
            return False
        if tree.root_node.has_error:
            # ошибки tree-sitter допустимы для JSX/декораторов — считаем, но помечаем
            self.has_errors = True
        else:
            self.has_errors = False
        self._walk(tree.root_node, src, None)
        return True

    def _add_func(self, node, src: bytes, name: str, parent_id: str | None, kind_name: str):
        nid = f"{self.mod_id}.{name}"
        self.nodes.append({
            "id": nid, "kind": "function", "service": self.service,
            "name": name, "parent": parent_id or self.mod_id,
            "docstring": jsdoc_of(node, src), "signature": None,
        })
        if parent_id is None:
            self.symbols[name] = nid
        return nid

    def _walk(self, node, src: bytes, parent_id: str | None, pending: list | None = None):
        for child in node.children:
            t = child.type

            if t in ("function_declaration", "generator_function_declaration"):
                name = self._decl_name(child)
                if name:
                    nid = self._add_func(child, src, name, parent_id, t)
                    body = child.child_by_field_name("body")
                    if body is not None:
                        self._walk(body, src, nid)

            elif t in ("lexical_declaration", "variable_declaration"):
                self._vars(child, src, parent_id)

            elif t == "method_definition":
                name_node = child.child_by_field_name("name")
                if name_node is not None and parent_id is not None:
                    name = _text(name_node)
                    doc = jsdoc_of(child, src)
                    nid = f"{parent_id}.{name}"
                    self.nodes.append({
                        "id": nid, "kind": "function", "service": self.service,
                        "name": name, "parent": parent_id,
                        "docstring": doc, "signature": None,
                    })
                    # NestJS: декораторы-сиблинги перед методом -> endpoints
                    if pending and self.controller_base is not None:
                        for dec in pending:
                            ep = self._nest_route(dec, name, doc)
                            if ep:
                                self.endpoints.append(ep)
                    if pending:
                        pending.clear()
                    body = child.child_by_field_name("body")
                    if body is not None:
                        self._walk(body, src, nid)
                continue

            elif t == "class_declaration":
                saved_base = self.controller_base
                for dec in self._class_decorators(child):
                    self._decorator(dec, src)
                    if re.match(r"@Controller\b", _text(dec)):
                        self.controller_base = self._controller_base(dec)
                name = self._decl_name(child)
                if name:
                    nid = f"{self.mod_id}.{name}"
                    self.nodes.append({
                        "id": nid, "kind": "class", "service": self.service,
                        "name": name, "parent": parent_id or self.mod_id,
                        "docstring": jsdoc_of(child, src),
                    })
                    if parent_id is None:
                        self.symbols[name] = nid
                    body = child.child_by_field_name("body")
                    if body is not None:
                        self._walk(body, src, nid, pending=[])
                self.controller_base = saved_base
                continue

            elif t == "import_statement":
                self._import(child, src)
                continue

            elif t == "decorator":
                if pending is not None:
                    pending.append(child)
                self._decorator(child, src)
                continue

            elif t in ("jsx_element", "jsx_self_closing_element"):
                name = self._jsx_name(child)
                if name:
                    self.jsx_uses.append(name)
                # рекурсивно в детей для вложенных элементов
                self._walk(child, src, parent_id, pending)
                continue

            elif t in ("expression_statement", "export_statement", "ambient_declaration",
                       "internal_module", "decorated_statement", "public_field_definition"):
                # public_field_definition с arrow-значением — метод-функция
                if t == "public_field_definition":
                    self._field(child, src, parent_id)
                self._walk(child, src, parent_id, pending)
                continue

            # вызовы require() и Express-роуты
            elif t == "call_expression":
                fn = child.child_by_field_name("function")
                if fn is not None:
                    if _text(fn) == "require":
                        args = child.child_by_field_name("arguments")
                        if args is not None and args.named_children:
                            s = _first_string(args.named_children[0])
                            if s:
                                self.imports.append({"source": s, "names": (), "type_only": False})
                    elif fn.type == "member_expression":
                        # Express: router.get('/x', handler) / app.post(...)
                        obj = fn.child_by_field_name("object")
                        prop = fn.child_by_field_name("property")
                        if obj is not None and obj.type == "identifier" \
                                and prop is not None and _text(obj) in self._ROUTER_OBJECTS:
                            prop_l = _text(prop).lower()
                            if prop_l in self._EXPRESS_METHODS:
                                ep = self._express_route(
                                    prop_l, child.child_by_field_name("arguments"))
                                if ep:
                                    self.endpoints.append(ep)
                self._walk(child, src, parent_id, pending)
                continue

            else:
                self._walk(child, src, parent_id, pending)

    # --- helpers ---

    def _decl_name(self, node):
        name_node = node.child_by_field_name("name")
        if name_node is not None:
            return _text(name_node)
        return None

    def _vars(self, node, src: bytes, parent_id: str | None):
        for decl in node.named_children:
            if decl.type != "variable_declarator":
                continue
            name_node = decl.child_by_field_name("name")
            value = decl.child_by_field_name("value")
            if name_node is None or value is None:
                continue
            name = _text(name_node)
            if value.type in ("arrow_function", "function_expression",
                              "function", "generator_function"):
                nid = self._add_func(value, src, name, parent_id, "arrow")
                body = value.child_by_field_name("body")
                if body is not None:
                    self._walk(body, src, nid)
            elif value.type == "call_expression":
                fn = value.child_by_field_name("function")
                self.symbols.setdefault(name, f"__call__:{self.mod_id}.{name}:{_text(fn) if fn else '?'}")

    def _field(self, node, src: bytes, parent_id: str | None):
        name_node = node.child_by_field_name("property")
        value = node.child_by_field_name("value")
        if name_node is None or value is None:
            return
        if value.type in ("arrow_function", "function_expression"):
            name = _text(name_node)
            full = f"{parent_id.split('.')[-1] if parent_id else ''}.{name}" if parent_id else name
            nid = f"{self.mod_id}.{full}"
            self.nodes.append({
                "id": nid, "kind": "function", "service": self.service,
                "name": full, "parent": parent_id or self.mod_id,
                "docstring": jsdoc_of(node, src), "signature": None,
            })

    def _import(self, node, src: bytes):
        source = None
        names: list[str] = []
        type_only = False
        for child in node.children:
            if child.type == "string":
                source = _text(child).strip("\"'`")
            elif child.type == "import_clause":
                for clause in child.named_children:
                    if clause.type == "identifier":
                        names.append(_text(clause))
                    elif clause.type == "named_imports":
                        for spec in clause.named_children:
                            if spec.type == "import_specifier":
                                names.append(_text(spec))
                    elif clause.type == "namespace_import":
                        names.append("*")
            elif child.type == "type" or _text(child) == "type":
                type_only = True
        # `import type {...}` — type_only определяется по наличию слова type
        if not type_only and _text(node).startswith("import type"):
            type_only = True
        if source:
            self.imports.append({"source": source, "names": tuple(names),
                                 "type_only": type_only})

    def _decorator(self, node, src: bytes):
        """@Module({imports: [...], controllers: [...], providers: [...]})"""
        text = _text(node)
        if not text.startswith("@Module"):
            return
        # ищем object с массивами
        for obj in node.children:
            self._collect_wiring_arrays(obj)

    def _collect_wiring_arrays(self, node):
        if node is None:
            return
        if node.type == "pair":
            key = node.child_by_field_name("key")
            value = node.child_by_field_name("value")
            if key is not None and value is not None and _text(key) in (
                    "imports", "controllers", "providers", "exports"):
                role = _text(key)
                for ident in value.named_children:
                    self._collect_identifiers(ident, role)
            return
        for child in node.children:
            self._collect_wiring_arrays(child)

    def _collect_identifiers(self, node, role: str):
        if node is None:
            return
        if node.type in ("identifier", "expression_statement"):
            self.wiring.append((role, _text(node)))
        elif node.type == "member_expression":
            self.wiring.append((role, _text(node)))
        for child in node.children:
            if child.type in ("identifier", "member_expression", "array"):
                self._collect_identifiers(child, role)

    def _jsx_name(self, node):
        for child in node.children:
            if child.type == "identifier":
                return _text(child)
        return None


def build_graph(repo: Path) -> dict:
    repo = repo.resolve()
    services = find_js_services(repo)

    parsed: dict[tuple[str, str], FileParse] = {}
    # map (service, file path str) -> FileParse для резолва по путям
    by_path: dict[tuple[str, str], FileParse] = {}
    roots: dict[str, Path] = {}
    parse_errors: list[str] = []

    for service, files in services.items():
        root = find_root(repo / service)
        roots[service] = root
        for f in sorted(files):
            try:
                rel_to_root = f.relative_to(root)
            except ValueError:
                continue
            dotted = module_id_of(rel_to_root)
            fp = FileParse(f, service, dotted, str(f.relative_to(repo)))
            if fp.parse():
                if fp.error:
                    parse_errors.append(fp.error)
                parsed[(service, dotted)] = fp
                by_path[(service, str(f))] = fp

    # резолв импортов
    def resolve_spec(fp: FileParse, spec: str):
        """Возвращает (resolved_dotted|None, kind) kind: internal|external."""
        if not spec.startswith("."):
            return None, "external"
        # ассеты (css, картинки, шрифты) — не модули графа
        asset_exts = (".css", ".scss", ".sass", ".less", ".svg", ".png", ".jpg",
                      ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf",
                      ".mp3", ".mp4", ".json")
        if spec.lower().endswith(asset_exts):
            return None, "asset"
        service = fp.service
        root = roots[service]
        importer_file = Path(fp.rel_path)
        base = (repo / importer_file).parent
        target = (base / spec).resolve()
        candidates = []
        if target.suffix in EXTS:
            candidates.append(target)
        for ext in RESOLVE_EXTS:
            candidates.append(Path(str(target) + ext))
        for ext in RESOLVE_EXTS:
            candidates.append(target / f"index{ext}")
        for cand in candidates:
            try:
                rel = cand.relative_to(root)
            except ValueError:
                continue
            cand_dotted = module_id_of(rel)
            if (service, cand_dotted) in parsed:
                return cand_dotted, "internal"
        # файл существует, но исключён из графа (tests и т.п.)
        return None, "internal-excluded"

    nodes: list[dict] = []
    edges: list[dict] = []
    unresolved_internal = 0
    unresolved_external = 0
    seen_edges: set[tuple] = set()

    for key in sorted(parsed):
        service, dotted = key
        fp = parsed[key]
        mod_node = {
            "id": fp.mod_id, "kind": "module", "service": service,
            "name": dotted.split(".")[-1], "path": fp.rel_path,
            "is_package": False,
        }
        # детерминированный парсинг NestJS/Express-ручек — без LLM
        if fp.endpoints:
            fp.endpoints.sort(key=lambda e: (e["path"], e["method"], e["handler"]))
            mod_node["endpoints"] = fp.endpoints
        nodes.append(mod_node)
        nodes.extend(fp.nodes)

        # import-map файла: local name -> модуль-источник (dotted)
        import_map: dict[str, tuple[str, str]] = {}  # name -> (spec_source, resolved|None)
        for imp in fp.imports:
            resolved, kind = resolve_spec(fp, imp["source"])
            if kind == "internal" and resolved:
                target_id = f"{service}:{resolved}"
                ekey = (fp.mod_id, target_id, "import", "")
                if ekey not in seen_edges and target_id != fp.mod_id:
                    seen_edges.add(ekey)
                    edges.append({"from": fp.mod_id, "to": target_id, "kind": "import"})
                for name in imp["names"]:
                    if name and name != "*":
                        import_map[name] = (imp["source"], resolved)
            elif kind == "external":
                unresolved_external += 1
            elif kind == "asset":
                pass  # css/картинки — вне графа
            else:
                unresolved_internal += 1

        # wiring-рёбра (@Module imports/controllers/providers)
        for role, ident in fp.wiring:
            base_name = ident.split(".")[0]
            if base_name in import_map:
                _spec, resolved = import_map[base_name]
                target_id = f"{service}:{resolved}"
                ekey = (fp.mod_id, target_id, "import", f"wiring.{role}")
                if ekey not in seen_edges and target_id != fp.mod_id:
                    seen_edges.add(ekey)
                    edges.append({"from": fp.mod_id, "to": target_id,
                                  "kind": "import", "symbol": f"wiring.{role}"})

        # JSX-использование компонентов
        for use in set(fp.jsx_uses):
            if use in import_map:
                _spec, resolved = import_map[use]
                target_id = f"{service}:{resolved}"
                ekey = (fp.mod_id, target_id, "call", use)
                if ekey not in seen_edges and target_id != fp.mod_id:
                    seen_edges.add(ekey)
                    edges.append({"from": fp.mod_id, "to": target_id,
                                  "kind": "call", "symbol": use})

    # узлы сервисов
    service_nodes = [
        {"id": f"svc:{s}", "kind": "service", "service": s,
         "name": s, "path": f"{repo.name}/{s}/"}
        for s in sorted(services)
    ]

    all_nodes = service_nodes + nodes
    seen_ids: set[str] = set()
    unique_nodes = []
    for n in all_nodes:
        if n["id"] in seen_ids:
            continue
        seen_ids.add(n["id"])
        unique_nodes.append(n)
    all_nodes = unique_nodes

    edges.sort(key=lambda e: (e["from"], e["to"], e["kind"]))
    all_nodes.sort(key=lambda n: (n["kind"] != "service", n["service"], n["id"]))

    stats = {"services": len(services), "nodes": len(all_nodes), "edges": len(edges)}
    for kind in ("module", "class", "function"):
        stats[kind] = sum(1 for n in all_nodes if n["kind"] == kind)
    stats["edges_by_kind"] = {}
    for e in edges:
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
            "language": "js_ts",
            "project": repo.name,
            "root": str(repo),
            "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "stats": stats,
            "parse_errors": parse_errors,
            "unresolved_internal": unresolved_internal,
            "unresolved_external": unresolved_external,
        },
        "nodes": all_nodes,
        "edges": edges,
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
        print(json.dumps(graph["meta"]["stats"], ensure_ascii=False, indent=1))
        m = graph["meta"]
        print(f"unresolved internal: {m['unresolved_internal']}, "
              f"external: {m['unresolved_external']}", file=sys.stderr)
        if m["parse_errors"]:
            print(f"parse_errors: {len(m['parse_errors'])}", file=sys.stderr)
            for e in m["parse_errors"][:5]:
                print(f"  {e}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())