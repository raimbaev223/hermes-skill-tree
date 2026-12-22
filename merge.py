#!/usr/bin/env python3
"""Мерж graph-v1 графов из разных экстракторов (Python ast + JS/TS tree-sitter).

ID узлов уже квалифицированы именем сервиса ("<service>:<dotted>"), поэтому
конфликтов не возникает; дедуп на всякий случай по id / (from, to, kind, symbol).
"""

from __future__ import annotations

from datetime import datetime, timezone


def merge_graphs(graphs: list[dict]) -> dict:
    graphs = [g for g in graphs if g and g.get("nodes")]
    if not graphs:
        raise ValueError("merge_graphs: пустой список графов")
    if len(graphs) == 1:
        return graphs[0]

    nodes: list[dict] = []
    seen_nodes: set[str] = set()
    edges: list[dict] = []
    seen_edges: set[tuple] = set()
    parse_errors: list[str] = []
    unresolved_internal = 0
    unresolved_external = 0
    languages: list[str] = []

    for g in graphs:
        meta = g.get("meta", {})
        if meta.get("language") and meta["language"] not in languages:
            languages.append(meta["language"])
        parse_errors.extend(meta.get("parse_errors", []))
        unresolved_internal += meta.get("unresolved_internal", 0)
        unresolved_external += meta.get("unresolved_external", 0)
        for n in g["nodes"]:
            if n["id"] not in seen_nodes:
                seen_nodes.add(n["id"])
                nodes.append(n)
        for e in g["edges"]:
            key = (e["from"], e["to"], e["kind"], e.get("symbol", ""))
            if key not in seen_edges:
                seen_edges.add(key)
                edges.append(e)

    nodes.sort(key=lambda n: (n["kind"] != "service", n["service"], n["id"]))
    edges.sort(key=lambda e: (e["from"], e["to"], e["kind"], e.get("symbol", "")))

    stats: dict = {"services": sum(1 for n in nodes if n["kind"] == "service")}
    for kind in ("module", "class", "function", "instance"):
        stats[kind] = sum(1 for n in nodes if n["kind"] == kind)
    stats["nodes"] = len(nodes)
    stats["edges"] = len(edges)
    stats["edges_by_kind"] = {}
    for e in edges:
        stats["edges_by_kind"][e["kind"]] = stats["edges_by_kind"].get(e["kind"], 0) + 1
    per_service: dict[str, dict] = {}
    for n in nodes:
        if n["kind"] == "service":
            continue
        d = per_service.setdefault(n["service"], {"module": 0, "class": 0, "function": 0})
        if n["kind"] in d:
            d[n["kind"]] += 1
    stats["per_service"] = {
        s: {"modules": d["module"], "classes": d["class"], "functions": d["function"]}
        for s, d in sorted(per_service.items())
    }

    base = graphs[0].get("meta", {})
    return {
        "meta": {
            "schema": "skill-tree/graph-v1",
            "project": base.get("project", ""),
            "root": base.get("root", ""),
            "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "languages": languages or [base.get("language", "unknown")],
            "stats": stats,
            "parse_errors": parse_errors,
            "unresolved_internal": unresolved_internal,
            "unresolved_external": unresolved_external,
        },
        "nodes": nodes,
        "edges": edges,
    }