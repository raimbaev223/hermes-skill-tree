"""Dashboard API плагина skill-tree: REST /graph, /names, /describe, /models, /health.

Монтируется гейтвеем на /api/plugins/skill-tree — desktop-плагин ходит сюда
через ctx.rest('/graph', ...) / ctx.rest('/describe', ...).
"""

from __future__ import annotations

import asyncio
import importlib.util
import sys
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query, WebSocket


_LOADED_MODULES: dict[str, tuple[tuple[int, int], object]] = {}


def _load_sibling_module(loader_name: str, filename: str, parent_dir: Path | None = None):
    """Загрузка модуля по пути с пере-загрузкой при изменении файла на диске.

    sys.modules сам по себе навсегда замораживает первую версию модуля;
    после правки human_names.py/summaries.py/descriptions.py гейтвей
    продолжал бы отдавать старый код до рестарта.
    """
    path = (parent_dir or Path(__file__).resolve().parents[1]) / filename
    try:
        st = path.resolve().stat()
        sig = (st.st_mtime_ns, st.st_size)
    except OSError:
        cached = sys.modules.get(loader_name)
        if cached is not None:
            return cached
        raise ImportError(f"cannot load {filename} from {path}")
    hit = _LOADED_MODULES.get(loader_name)
    cached = sys.modules.get(loader_name)
    if hit is not None and hit[0] == sig and cached is hit[1]:
        return cached
    spec = importlib.util.spec_from_file_location(loader_name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {filename} from {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[loader_name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(loader_name, None)
        raise
    _LOADED_MODULES[loader_name] = (sig, module)
    return module


def _load_descriptions():
    return _load_sibling_module("skill_tree_descriptions", "descriptions.py")


def _load_graph_store():
    return _load_sibling_module("skill_tree_graph_store", "graph_store.py",
                                parent_dir=Path(__file__).resolve().parent)


def _load_human_names():
    return _load_sibling_module("skill_tree_human_names", "human_names.py")


def _load_summaries():
    return _load_sibling_module("skill_tree_summaries", "summaries.py")


router = APIRouter()


def _llm():
    """ctx.llm из process-wide моста (bind_llm в register(ctx)); None — нет моста."""
    try:
        return _load_descriptions().get_llm()
    except Exception:  # noqa: BLE001
        return None


async def _with_trust_fallback(factory, provider, model):
    """factory(provider, model) -> coroutine.

    PluginLlmTrustError (запрет override провайдера/модели в trust-gate) —
    повторяем вызов с активной моделью пользователя и возвращаем warning.
    Возвращает (result, warning, effective_provider, effective_model).
    """
    if provider or model:
        try:
            return await factory(provider, model), None, provider, model
        except PermissionError as exc:  # PluginLlmTrustError — подкласс
            return await factory(None, None), (
                f"Override провайдера/модели не разрешён ({exc}); "
                "использую активную модель."
            ), None, None
    return await factory(None, None), None, None, None


@router.get("/health")
def health():
    return {"ok": True, "plugin": "skill-tree"}


@router.get("/models")
def models():
    """Провайдеры/модели для селектора: инвентарь гейтвея (тот же процесс).

    Формат: {providers: [{id, label, models, is_current}], current: {provider, model}}
    """
    payload = None
    try:
        from hermes_cli.inventory import build_model_options_payload, load_picker_context
        payload = build_model_options_payload(
            load_picker_context(), include_unconfigured=False, refresh=False)
    except Exception:  # noqa: BLE001 — инвентарь может упасть; есть фолбэк
        payload = None

    providers: list[dict] = []
    current = None
    if payload:
        for row in payload.get("providers", []):
            mods = row.get("models") or []
            if not mods and not row.get("is_current"):
                continue
            providers.append({
                "id": row.get("slug"),
                "label": row.get("name") or row.get("slug"),
                "models": mods,
                "is_current": bool(row.get("is_current")),
            })
        current = {"provider": payload.get("provider"), "model": payload.get("model")}
    if not providers:
        try:
            from hermes_cli.config import load_config_readonly
            cfg = load_config_readonly() or {}
            m = cfg.get("model") or {}
            if isinstance(m, str):
                m = {"default": m}
            prov = m.get("provider")
            mod = m.get("default") or m.get("model")
            if prov or mod:
                providers = [{"id": prov, "label": prov or "default",
                              "models": [mod] if mod else [], "is_current": True}]
                current = {"provider": prov, "model": mod}
        except Exception:  # noqa: BLE001
            pass
    return {"providers": providers, "current": current}


@router.get("/graph")
def graph(path: str = Query(..., description="Абсолютный путь к репозиторию"),
          force: bool = Query(False, description="Принудительный перескан")):
    store = _load_graph_store()
    try:
        data = store.get_graph(Path(path), force=force)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"scan failed: {exc}")
    # кэшированные LLM-слои — в узлы (описания функций t8, human_name, summary).
    # Все три — только из кэша: граф открывается мгновенно, генерация — отдельно.
    try:
        _load_descriptions().attach(data)
    except Exception:  # noqa: BLE001 — описания не должны ронять граф
        pass
    try:
        names_info = _load_human_names().attach(data)
        data.setdefault("meta", {})["names"] = names_info
    except Exception:  # noqa: BLE001
        pass
    try:
        _load_summaries().attach(data, repo=Path(path))
    except Exception:  # noqa: BLE001
        pass
    # meta.cache + размер — чтобы клиент видел стоимость ответа
    data.setdefault("meta", {})["http"] = {
        "nodes": len(data.get("nodes", [])),
        "edges": len(data.get("edges", [])),
    }
    return data


@router.get("/watch")
def watch(path: str = Query(..., description="Абсолютный путь к репозиторию")):
    """Дешёвый отпечаток репозитория: меняется при правке любого файла/коммите.

    Фронт опрашивает его раз в несколько секунд; при расхождении с key
    из /graph meta — перезапрашивает граф (polling-fallback для WS).
    """
    store = _load_graph_store()
    try:
        return {"key": store.compute_cache_key(Path(path))}
    except FileNotFoundError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"watch failed: {exc}")


@router.websocket("/events")
async def events(ws: WebSocket):
    """WS-акселератор: шлёт graph_changed, когда меняется отпечаток последнего
    запрошенного репозитория. На OAuth-remote/host-изоляции может не работать —
    фронт всё равно опрашивает /watch (polling-fallback обязателен).
    """
    await ws.accept()
    store = _load_graph_store()
    last_key = None
    try:
        while True:
            repo = store.last_repo()
            if repo is not None:
                try:
                    key = await asyncio.to_thread(store.compute_cache_key, repo)
                except Exception:  # noqa: BLE001
                    key = None
                if key:
                    if last_key is not None and key != last_key:
                        await ws.send_json({"type": "graph_changed", "key": key})
                    last_key = key
            await asyncio.sleep(2.0)
    except Exception:  # noqa: BLE001 — disconnect/close — тихо выходим
        pass


@router.post("/names")
async def names(body: dict):
    """Пакетная LLM-генерация human_name для модулей без актуального кэша.

    Тело: {"path": "<repo>", "limit"?: N, "provider"?: str, "model"?: str}
    Ответ: {"names": {id: {human_name, role_badge}}, "generated": N,
            "cached": M, "missing": K, "trust_warning"?: str}
    """
    path_str = body.get("path")
    if not path_str:
        raise HTTPException(status_code=400, detail="path required")
    store = _load_graph_store()
    try:
        graph = store.get_graph(Path(path_str))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    hn = _load_human_names()
    info = hn.attach(graph)  # подписи+бейджи из кэша (любая модель) — для ответа

    llm = _llm()
    provider = body.get("provider")
    model = body.get("model")
    limit = body.get("limit")
    warning = None
    generated = 0
    # при trust-fallback считаем прогресс по фактически использованной модели
    eff_provider, eff_model = provider, model
    if llm is not None:
        # generate_names сам фильтрует по ключу (digest+provider+model):
        # смена модели даёт новые записи, всё остальное — из кэша без LLM-вызовов.
        def factory(p, m):
            return hn.generate_names(llm, graph, provider=p, model=m, limit=limit)
        try:
            out, warning, eff_provider, eff_model = await _with_trust_fallback(
                factory, provider, model)
            generated = out.get("generated", 0)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=f"names generation failed: {exc}")
        hn.attach(graph)  # обновить подписи из свежего кэша
    info = hn.attach(graph)
    missing = hn.missing_count(graph, eff_provider, eff_model)
    resp = {
        "names": hn.names_for(graph),
        "generated": generated,
        "cached": max(0, info["total"] - missing),
        "missing": missing,
        "provider": eff_provider,
        "model": eff_model,
    }
    if warning:
        resp["trust_warning"] = warning
    return resp


@router.post("/describe")
async def describe(body: dict):
    """LLM-саммари модуля: summary + endpoints_explained (+ кэш описаний функций).

    Тело: {"path": "<repo>", "module_id": "<service>:<dotted>",
           "lang"?: "ru"|"en", "provider"?: str, "model"?: str,
           "include_descriptions"?: bool}
    Ответ: {"summary", "endpoints_explained", "generated", "cached",
            "descriptions": {func_id: text}, "trust_warning"?: str}

    Описания функций по умолчанию НЕ генерируются здесь (это десятки LLM-вызовов
    и карточка «зависала»): возвращаются только закэшированные. Генерация —
    отдельной ручкой POST /descriptions.
    """
    path_str = body.get("path")
    module_id = body.get("module_id")
    if not path_str or not module_id:
        raise HTTPException(status_code=400, detail="path and module_id required")
    store = _load_graph_store()
    descriptions = _load_descriptions()
    try:
        graph = store.get_graph(Path(path_str))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    node = next((n for n in graph.get("nodes", []) if n.get("id") == module_id), None)
    if node is None:
        raise HTTPException(status_code=404, detail=f"node not found: {module_id}")
    lang = body.get("lang") or "ru"
    provider = body.get("provider")
    model = body.get("model")

    out: dict = {"descriptions": {}, "summary": "", "endpoints_explained": [],
                 "generated": False, "cached": False}
    warning = None
    llm = _llm()

    # 1) structured-саммари модуля (summary + endpoints_explained)
    if node.get("kind") == "module" and llm is not None:
        summaries = _load_summaries()
        kids: dict[str, list] = {}
        for n in graph.get("nodes", []):
            p = n.get("parent")
            if p and n.get("kind") in ("function", "class"):
                kids.setdefault(p, []).append(n)

        def factory(p, m):
            return summaries.describe_module(
                llm, node, Path(path_str), kids, provider=p, model=m)
        try:
            res, warning, eff_provider, eff_model = await _with_trust_fallback(
                factory, provider, model)
            out["summary"] = res.get("summary", "")
            out["endpoints_explained"] = res.get("endpoints_explained", [])
            out["generated"] = not res.get("cached", False)
            out["cached"] = res.get("cached", False)
            out["provider"] = eff_provider
            out["model"] = eff_model
        except Exception as exc:  # noqa: BLE001
            # саммари не должно ронять описания функций
            out["summary"] = node.get("summary", "")
            out["endpoints_explained"] = node.get("endpoints_explained", [])
            out["error"] = str(exc)
    else:
        out["summary"] = node.get("summary", "")
        out["endpoints_explained"] = node.get("endpoints_explained", [])
        out["cached"] = bool(node.get("summary"))

    # 2) описания функций: только из кэша (быстро), генерация — POST /descriptions
    if node.get("kind") == "module":
        try:
            service, dotted = module_id.split(":", 1)
            out["descriptions"] = descriptions.cached_for_module(
                Path(path_str), node.get("path", ""), service, dotted)
        except Exception:  # noqa: BLE001
            pass

    if warning:
        out["trust_warning"] = warning
    return out


@router.post("/descriptions")
async def generate_descriptions(body: dict):
    """Генерация LLM-описаний функций модуля (кэш по хэшу тела).

    Тело: {"path": "<repo>", "module_id": "<service>:<dotted>", "lang"?: "ru"|"en"}
    Ответ: {"descriptions": {func_id: text}}
    """
    path_str = body.get("path")
    module_id = body.get("module_id")
    if not path_str or not module_id:
        raise HTTPException(status_code=400, detail="path and module_id required")
    store = _load_graph_store()
    descriptions = _load_descriptions()
    try:
        graph = store.get_graph(Path(path_str))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    node = next((n for n in graph.get("nodes", []) if n.get("id") == module_id), None)
    if node is None or node.get("kind") != "module":
        raise HTTPException(status_code=404, detail=f"module not found: {module_id}")
    lang = body.get("lang") or "ru"
    provider = body.get("provider")
    model = body.get("model")
    llm = _llm()
    if llm is None:
        raise HTTPException(status_code=503, detail="LLM bridge unavailable")
    try:
        service, dotted = module_id.split(":", 1)

        def factory(p, m):
            return descriptions.describe_module(
                Path(path_str), node.get("path", ""), service, dotted,
                lang=lang, provider=p, model=m)
        res, warning, eff_provider, eff_model = await _with_trust_fallback(factory, provider, model)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"descriptions failed: {exc}")
    out = {"descriptions": res, "provider": eff_provider, "model": eff_model}
    if warning:
        out["trust_warning"] = warning
    return out