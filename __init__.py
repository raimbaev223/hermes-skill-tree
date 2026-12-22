"""Project Tree plugin — проект как дерево (PoE-style).

Пакет не регистрирует инструментов и хуков: вся функциональность — dashboard
API (dashboard/plugin_api.py: /graph, /health), который desktop-панель
дергает через ctx.rest. register() — no-op, но обязателен для пакетной
загрузки ядром.
"""


def register(ctx):  # noqa: ARG001
    """Привязка ctx.llm для LLM-описаний (t8). Остальная функциональность — dashboard-API."""
    try:
        from . import descriptions
        descriptions.bind_llm(ctx)
    except Exception:  # noqa: BLE001 — плагин должен жить и без LLM-моста
        pass


__all__ = ["register"]