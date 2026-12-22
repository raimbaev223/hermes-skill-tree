#!/usr/bin/env python3
"""Кросс-сервисные HTTP-связи (t10).

Статический анализ не видит вызовы сервисов по HTTP (forge-bot → forge-api,
forge-front → forge-api и т.д.) — они живут в env-переменных и прокси.
Слой конфигурации: <plugin>/.data/http-links.yaml (создаётся с дефолтами
для forge-app, правится вручную). Каждая связь: {from, to, via}.

Рёбра попадают в граф как kind="http" между service-узлами (svc:<name>).
"""

from __future__ import annotations

from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent
LINKS_FILE = PLUGIN_ROOT / ".data" / "http-links.yaml"

DEFAULT_LINKS = """# Кросс-сервисные HTTP-связи (t10). Статический анализ их не видит:
# вызовы идут через env-переменные и прокси. from/to — имена сервисов как в графе.
links:
  - from: forge-front
    to: forge-api
    via: "HTTP /api/v1 · Vite proxy :8001"
  - from: forge-bot
    to: forge-api
    via: "HTTP FORGE_INTERNAL_API_BASE_URL"
  - from: forge-bot
    to: forge-agent
    via: "HTTP FORGE_AGENT_BASE_URL"
  - from: forge-agent
    to: forge-api
    via: "HTTP FORGE_API_BASE_URL"
"""


def _parse_yaml(text: str) -> list[dict]:
    try:
        import yaml  # type: ignore
        data = yaml.safe_load(text) or {}
        return list(data.get("links") or [])
    except ImportError:
        # минимальный фолбэк без PyYAML: строки «- from: X» блоком
        links: list[dict] = []
        cur: dict = {}
        for raw in text.splitlines():
            line = raw.strip()
            if line.startswith("#") or not line:
                continue
            if line.startswith("- "):
                if cur:
                    links.append(cur)
                cur = {}
                line = line[2:]
            if ":" in line:
                k, _, v = line.partition(":")
                v = v.strip().strip('"').strip("'")
                if k.strip() in ("from", "to", "via"):
                    cur[k.strip()] = v
        if cur:
            links.append(cur)
        return links
    except Exception:  # noqa: BLE001
        return []


def load_links() -> list[dict]:
    """Связи из yaml; файл создаётся с дефолтами при первом обращении."""
    try:
        if not LINKS_FILE.exists():
            LINKS_FILE.parent.mkdir(parents=True, exist_ok=True)
            LINKS_FILE.write_text(DEFAULT_LINKS, encoding="utf-8")
        return [l for l in _parse_yaml(LINKS_FILE.read_text(encoding="utf-8"))
                if l.get("from") and l.get("to")]
    except OSError:
        return []


def attach_http_edges(graph: dict) -> int:
    """Добавляет http-рёбра между service-узлами. Возвращает число добавленных."""
    services = {n["id"] for n in graph.get("nodes", []) if n.get("kind") == "service"}
    edges = graph.setdefault("edges", [])
    existing = {(e["from"], e["to"], e["kind"]) for e in edges}
    added = 0
    for link in load_links():
        src = f"svc:{link['from']}"
        dst = f"svc:{link['to']}"
        if src not in services or dst not in services:
            continue
        key = (src, dst, "http")
        if key in existing:
            continue
        edges.append({"from": src, "to": dst, "kind": "http", "via": link.get("via", "HTTP")})
        existing.add(key)
        added += 1
    return added