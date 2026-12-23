"""Сканирование репозитория + кэш графа для плагина skill-tree.

Кэш-ключ: git HEAD (если есть) + хэш (path, mtime_ns, size) всех учтённых
файлов + хэш кода самих экстракторов. Любое изменение → пересканирование.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import subprocess
import sys
import time
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
CACHE_DIR = PLUGIN_ROOT / ".cache"
CACHE_FILE = CACHE_DIR / "graph.json"
KEY_FILE = CACHE_DIR / "cache-key.json"

# Последний репозиторий, который запрашивали (для WS-наблюдателя).
_LAST_REPO: "Path | None" = None

# Кэш загруженных соседних модулей: имя -> ((mtime_ns, size), модуль).
# Нужен, чтобы правка экстрактора/хелпера подхватывалась без рестарта гейтвея:
# голый sys.modules навсегда замораживал старую версию кода.
_LOADED: dict[str, tuple[tuple[int, int], object]] = {}


def last_repo():
    return _LAST_REPO


def _load_sibling(name: str, filename: str):
    """Загрузка соседнего модуля по пути; пере-загрузка при изменении файла."""
    path = (PLUGIN_ROOT / filename).resolve()
    try:
        st = path.stat()
        sig = (st.st_mtime_ns, st.st_size)
    except OSError as exc:
        raise ImportError(f"cannot stat {filename} from {path}") from exc
    hit = _LOADED.get(name)
    cached = sys.modules.get(name)
    if hit is not None and hit[0] == sig and cached is hit[1]:
        return cached
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {filename} from {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(name, None)
        raise
    _LOADED[name] = (sig, module)
    return module


def _git_head(repo: Path) -> str:
    try:
        out = subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "HEAD"],
            capture_output=True, text=True, timeout=5,
        )
        if out.returncode == 0:
            return out.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return "no-git"


def _files_fingerprint(repo: Path, extract, extract_js) -> str:
    """Хэш (path, mtime_ns, size) всех файлов, попадающих в граф."""
    h = hashlib.sha256()
    py_files = []
    for service, files in extract.find_python_files(repo).items():
        py_files.extend(files)
    js_files = []
    for service, files in extract_js.find_js_services(repo).items():
        js_files.extend(files)
    for f in sorted(set(py_files + js_files)):
        try:
            st = f.stat()
            h.update(f"{f.relative_to(repo)}:{st.st_mtime_ns}:{st.st_size}\n".encode())
        except OSError:
            h.update(f"{f.relative_to(repo)}:missing\n".encode())
    return h.hexdigest()


def _extractors_fingerprint() -> str:
    """Отпечаток кода экстракторов + конфига HTTP-связей.

    Конфиг входит в ключ кэша: правка .data/http-links.yaml должна
    перестраивать граф, иначе новые связи не появятся до смены кода/репо.
    """
    h = hashlib.sha256()
    for name in ("extract.py", "extract_js.py", "merge.py", "http_links.py"):
        p = PLUGIN_ROOT / name
        if p.exists():
            st = p.stat()
            h.update(f"{name}:{st.st_mtime_ns}:{st.st_size}\n".encode())
    links = PLUGIN_ROOT / ".data" / "http-links.yaml"
    if links.exists():
        st = links.stat()
        h.update(f"http-links.yaml:{st.st_mtime_ns}:{st.st_size}\n".encode())
    return h.hexdigest()


def _git_state(repo: Path) -> str | None:
    """Дешёвый отпечаток git-репозитория: HEAD + `status --porcelain`.

    Полный обход всех файлов (`_files_fingerprint`) на большом репо занимает
    секунды, а `/watch` опрашивается каждые 5 с — приложение заметно тормозит.
    Для git-репозитория достаточно индекса: чистый статус ⇒ содержимое = HEAD.
    """
    try:
        head = subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "HEAD"],
            capture_output=True, text=True, timeout=5,
        )
        if head.returncode != 0:
            return None
        status = subprocess.run(
            ["git", "-C", str(repo), "status", "--porcelain", "--untracked-files=normal"],
            capture_output=True, text=True, timeout=10,
        )
        if status.returncode != 0:
            return None
        return f"{head.stdout.strip()}|{status.stdout}"
    except (OSError, subprocess.SubprocessError):
        return None


_KEY_MEMO: dict[str, tuple[float, str]] = {}
_KEY_TTL = 3.0


def compute_cache_key(repo: Path) -> str:
    now = time.monotonic()
    hit = _KEY_MEMO.get(str(repo))
    if hit is not None and now - hit[0] < _KEY_TTL:
        return hit[1]
    ef = _extractors_fingerprint()
    git_state = _git_state(repo)
    if git_state is not None:
        key = hashlib.sha256(f"{git_state}|{ef}".encode()).hexdigest()
    else:
        extract = _load_sibling("skill_tree_extract", "extract.py")
        extract_js = _load_sibling("skill_tree_extract_js", "extract_js.py")
        fp = _files_fingerprint(repo, extract, extract_js)
        key = hashlib.sha256(f"{fp}|{ef}".encode()).hexdigest()
    _KEY_MEMO[str(repo)] = (now, key)
    return key


def build_graph(repo: Path) -> dict:
    """Полное сканирование: Python + JS/TS → мерж."""
    extract = _load_sibling("skill_tree_extract", "extract.py")
    extract_js = _load_sibling("skill_tree_extract_js", "extract_js.py")
    merge = _load_sibling("skill_tree_merge", "merge.py")
    graphs = []
    py = extract.build_graph(repo)
    if py["meta"]["stats"].get("nodes"):
        graphs.append(py)
    try:
        js = extract_js.build_graph(repo)
        if js["meta"]["stats"].get("nodes"):
            graphs.append(js)
    except ImportError:
        # tree-sitter недоступен — отдаём хотя бы Python-часть
        pass
    if len(graphs) == 1:
        graph = graphs[0]
    else:
        graph = merge.merge_graphs(graphs)
    # t10: кросс-сервисные HTTP-связи (конфиг-слой)
    try:
        http_links = _load_sibling("skill_tree_http_links", "http_links.py")
        added = http_links.attach_http_edges(graph)
        if added:
            _refresh_edge_stats(graph)
    except Exception:  # noqa: BLE001 — конфиг-слой не должен ронять граф
        pass
    return graph


def _refresh_edge_stats(graph: dict) -> None:
    """Пересчитать статистику рёбер после добавления http-связей."""
    edges = graph.get("edges", [])
    stats = graph.setdefault("meta", {}).setdefault("stats", {})
    stats["edges"] = len(edges)
    by_kind: dict[str, int] = {}
    for e in edges:
        kind = e.get("kind") or "other"
        by_kind[kind] = by_kind.get(kind, 0) + 1
    stats["edges_by_kind"] = by_kind


def _read_cache() -> tuple[str, dict] | None:
    try:
        key = json.loads(KEY_FILE.read_text())["key"]
        graph = json.loads(CACHE_FILE.read_text())
        return key, graph
    except (OSError, ValueError, KeyError):
        return None


def get_graph(repo: Path, force: bool = False) -> dict:
    """Граф репозитория из кэша или пересканированный."""
    global _LAST_REPO
    repo = repo.expanduser().resolve()
    if not repo.is_dir():
        raise FileNotFoundError(f"not a directory: {repo}")
    _LAST_REPO = repo
    key = compute_cache_key(repo)
    if not force:
        cached = _read_cache()
        if cached and cached[0] == key:
            graph = cached[1]
            graph["meta"]["cache"] = "hit"
            graph["meta"]["key"] = key
            return graph
    graph = build_graph(repo)
    graph["meta"]["key"] = key
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = CACHE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(graph, ensure_ascii=False), encoding="utf-8")
    tmp.replace(CACHE_FILE)
    KEY_FILE.write_text(json.dumps({"key": key, "repo": str(repo)}), encoding="utf-8")
    graph["meta"]["cache"] = "miss"
    return graph


# ---------------------------------------------------------------- scope: выбор каталогов

def _normalize_scope(include) -> list[str]:
    """Пути каталогов относительно корня репо: без пробелов, './' и крайних '/'.

    Если выбраны и родитель, и его потомок — остаётся родитель (он уже покрывает потомка).
    """
    if not include:
        return []
    paths: list[str] = []
    for raw in include:
        p = str(raw or "").strip().replace("\\", "/").strip("/")
        while p.startswith("./"):
            p = p[2:]
        if p and p not in paths:
            paths.append(p)
    paths.sort(key=len)
    kept: list[str] = []
    for p in paths:
        if any(p == k or p.startswith(k + "/") for k in kept):
            continue
        kept.append(p)
    return kept


def scope_graph(graph: dict, include) -> dict:
    """Срез полного графа по выбранным каталогам.

    Модуль входит в срез, если его `path` лежит внутри выбранного каталога; функции,
    классы и инстансы — если входит их модуль; сервис — если в нём остался модуль;
    рёбра — если оба конца остались. Без выбора граф возвращается как есть.
    """
    paths = _normalize_scope(include)
    if not paths:
        return graph

    def inside(rel: str) -> bool:
        return any(rel == p or rel.startswith(p + "/") for p in paths)

    nodes = graph.get("nodes", [])
    mod_keep = {n["id"] for n in nodes if n.get("kind") == "module" and inside(n.get("path") or "")}
    keep = set(mod_keep)
    changed = True
    while changed:  # функции/классы/методы модулей среза
        changed = False
        for n in nodes:
            nid = n["id"]
            if nid in keep or n.get("kind") in ("module", "service"):
                continue
            if n.get("parent") in keep:
                keep.add(nid)
                changed = True
    services = {n.get("service") for n in nodes if n["id"] in mod_keep}
    for n in nodes:
        if n.get("kind") == "service" and n.get("service") in services:
            keep.add(n["id"])
    new_nodes = [n for n in nodes if n["id"] in keep]
    new_edges = [e for e in graph.get("edges", []) if e.get("from") in keep and e.get("to") in keep]
    edges_by_kind: dict[str, int] = {}
    for e in new_edges:
        k = e.get("kind") or "other"
        edges_by_kind[k] = edges_by_kind.get(k, 0) + 1
    nodes_by_kind: dict[str, int] = {}
    for n in new_nodes:
        k = n.get("kind") or "other"
        nodes_by_kind[k] = nodes_by_kind.get(k, 0) + 1
    out = dict(graph)
    out["nodes"] = new_nodes
    out["edges"] = new_edges
    meta = dict(graph.get("meta") or {})
    stats = dict(meta.get("stats") or {})
    stats.update({
        "nodes": len(new_nodes),
        "edges": len(new_edges),
        "services": len(services),
        "module": nodes_by_kind.get("module", 0),
        "function": nodes_by_kind.get("function", 0),
        "class": nodes_by_kind.get("class", 0),
        "instance": nodes_by_kind.get("instance", 0),
        "edges_by_kind": edges_by_kind,
    })
    meta["stats"] = stats
    meta["scope"] = paths
    out["meta"] = meta
    return out


def scan_dirs(repo: Path) -> dict:
    """Каталоги репозитория для выбора сборки: число .py и js/ts-файлов (два уровня).

    Исключённые (node_modules, venv, dist…) и скрытые каталоги пропускаются так же,
    как при сканировании. Каталоги без исходников не показываются.
    """
    import os

    extract = _load_sibling("skill_tree_extract", "extract.py")
    extract_js = _load_sibling("skill_tree_extract_js", "extract_js.py")
    excluded = set(getattr(extract, "EXCLUDE_DIRS", ())) | set(getattr(extract_js, "EXCLUDE_DIRS", ()))
    js_exts = set(getattr(extract_js, "EXTS", {".js", ".jsx", ".ts", ".tsx"}))
    repo = repo.expanduser().resolve()
    if not repo.is_dir():
        raise FileNotFoundError(f"not a directory: {repo}")

    max_depth = 6
    counts: dict[str, list[int]] = {}
    # обход со переходом по симлинкам (в монорепо каталоги часто ссылки) и защитой от циклов
    # ключ дедупликации — реальный путь: inode на btrfs не уникален между сабволюмами
    seen: set[str] = set()
    stack: list[Path] = [repo]
    while stack:
        cur = stack.pop()
        try:
            real = str(cur.resolve())
        except OSError:
            continue
        if real in seen:
            continue
        seen.add(real)
        rel_parts = cur.relative_to(repo).parts
        try:
            entries = list(os.scandir(cur))
        except OSError:
            continue
        for entry in entries:
            try:
                is_dir = entry.is_dir(follow_symlinks=True)
                is_file = not is_dir and entry.is_file(follow_symlinks=True)
            except OSError:
                continue
            if is_dir:
                if entry.name.startswith(".") or entry.name in excluded:
                    continue
                # обход идёт вглубь целиком, ограничение касается только дерева в UI
                stack.append(Path(entry.path))
                continue
            if not is_file:
                continue
            suffix = Path(entry.name).suffix
            if suffix == ".py":
                kind = 0
            elif suffix in js_exts:
                kind = 1
            else:
                continue
            # счёт идёт в каждый уровень вложенности: выбор любой подпапки работает
            for depth in range(1, min(len(rel_parts), max_depth) + 1):
                counts.setdefault("/".join(rel_parts[:depth]), [0, 0])[kind] += 1

    nodes: dict[str, dict] = {}
    for path, (py, js) in counts.items():
        nodes[path] = {
            "path": path, "name": path.split("/")[-1],
            "py": py, "js": js, "total": py + js, "children": [],
        }
    tops = []
    for path in sorted(counts, key=lambda x: (x.count("/"), x)):
        node = nodes[path]
        parent = path.rsplit("/", 1)[0] if "/" in path else None
        if parent and parent in nodes:
            nodes[parent]["children"].append(node)
        else:
            tops.append(node)
    for node in nodes.values():
        node["children"].sort(key=lambda c: (-c["total"], c["name"]))
    tops.sort(key=lambda c: (-c["total"], c["name"]))
    return {"root": str(repo), "dirs": tops}
