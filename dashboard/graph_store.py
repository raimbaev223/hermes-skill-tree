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


def compute_cache_key(repo: Path) -> str:
    extract = _load_sibling("skill_tree_extract", "extract.py")
    extract_js = _load_sibling("skill_tree_extract_js", "extract_js.py")
    fp = _files_fingerprint(repo, extract, extract_js)
    ef = _extractors_fingerprint()
    head = _git_head(repo)
    return hashlib.sha256(f"{head}|{fp}|{ef}".encode()).hexdigest()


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