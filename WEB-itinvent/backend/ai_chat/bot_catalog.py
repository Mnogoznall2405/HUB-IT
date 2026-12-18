"""Public bot catalog, independent of the AI execution runtime and tool registry."""
from __future__ import annotations

import json
import threading
import time
from typing import Any, Callable

from sqlalchemy import select

from backend.ai_chat.openrouter_client import openrouter_client
from backend.appdb.db import app_session, apply_postgres_local_timeouts, run_with_transient_lock_retry
from backend.appdb.models import AppAiBot, AppAiBotConversation
from backend.services.user_service import user_service


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def _json_loads(value: object, fallback):
    try:
        parsed = json.loads(str(value or ""))
    except Exception:
        return fallback
    return parsed if isinstance(parsed, type(fallback)) else fallback


def _is_itinvent_tool_id(tool_id: object) -> bool:
    return _normalize_text(tool_id).startswith("itinvent.")


def bot_tool_ids(bot: AppAiBot) -> list[str]:
    return _json_loads(getattr(bot, "enabled_tools_json", "[]"), [])


def serialize_bot_summary(
    bot: AppAiBot,
    *,
    configured: bool,
    conversation_id: str | None = None,
    conversation_ids: list[str] | None = None,
    enabled_tools: list[str],
) -> dict[str, Any]:
    return {
        "id": bot.id,
        "slug": _normalize_text(bot.slug),
        "title": _normalize_text(bot.title),
        "description": _normalize_text(bot.description),
        "conversation_id": _normalize_text(conversation_id) or None,
        "conversation_ids": [
            normalized_id
            for item in list(conversation_ids or [])
            if (normalized_id := _normalize_text(item))
        ],
        "surface": _normalize_text(getattr(bot, "surface", None)) or "corporate",
        "placement": _normalize_text(getattr(bot, "placement", None)) or "pinned",
        "sort_order": int(getattr(bot, "sort_order", 100) or 0),
        "allow_file_input": bool(bot.allow_file_input),
        "allow_generated_artifacts": bool(bot.allow_generated_artifacts),
        "allow_kb_document_delivery": bool(getattr(bot, "allow_kb_document_delivery", False)),
        "is_enabled": bool(bot.is_enabled),
        "configured": bool(configured),
        # Prefix membership doesn't require loading tools or deduplicating their IDs.
        "live_data_enabled": any(_is_itinvent_tool_id(tool_id) for tool_id in enabled_tools),
    }


class AiBotCatalog:
    def __init__(self) -> None:
        self._cache: dict[int, tuple[float, dict[str, Any]]] = {}
        self._ttl_sec = 20.0
        self._lock = threading.Lock()

    def invalidate(self, user_id: int | None = None) -> None:
        with self._lock:
            if user_id is None:
                self._cache.clear()
            else:
                self._cache.pop(int(user_id), None)

    def list_bots(
        self,
        *,
        current_user_id: int | None,
        get_user: Callable[[int], dict | None],
        get_status: Callable[[], dict[str, Any]],
    ) -> dict[str, Any]:
        cache_key = int(current_user_id or 0)
        now = time.monotonic()
        with self._lock:
            cached = self._cache.get(cache_key)
            if cached and now - cached[0] < self._ttl_sec:
                return cached[1]

        def _load_rows() -> tuple[list[AppAiBot], dict[str, list[str]]]:
            with app_session() as session:
                apply_postgres_local_timeouts(session, lock_timeout_ms=1500, statement_timeout_ms=5000)
                user_payload = get_user(int(current_user_id)) if current_user_id else None
                rows = list(
                    session.execute(
                        select(AppAiBot)
                        .where(
                            AppAiBot.is_enabled.is_(True),
                            AppAiBot.placement != "hidden",
                            AppAiBot.surface != "general",
                        )
                        .order_by(AppAiBot.sort_order.asc(), AppAiBot.title.asc())
                    ).scalars()
                )
                if not user_payload:
                    rows = []
                else:
                    from backend.ai_chat.access import can_use_bot

                    rows = [item for item in rows if can_use_bot(session, item, int(current_user_id))]
                conversation_ids_by_bot: dict[str, list[str]] = {}
                if current_user_id and rows:
                    mappings = list(
                        session.execute(
                            select(AppAiBotConversation).where(
                                AppAiBotConversation.user_id == int(current_user_id),
                                AppAiBotConversation.bot_id.in_([item.id for item in rows]),
                            ).order_by(AppAiBotConversation.updated_at.desc())
                        ).scalars()
                    )
                    for mapping in mappings:
                        mapped_bot_id = _normalize_text(mapping.bot_id)
                        mapped_conversation_id = _normalize_text(mapping.conversation_id)
                        if not mapped_bot_id or not mapped_conversation_id:
                            continue
                        conversation_ids_by_bot.setdefault(mapped_bot_id, []).append(mapped_conversation_id)
                return rows, conversation_ids_by_bot

        rows, conversation_ids_by_bot = run_with_transient_lock_retry(_load_rows)
        status = get_status()
        result = {
            "items": [
                serialize_bot_summary(
                    item,
                    configured=status["configured"],
                    enabled_tools=bot_tool_ids(item),
                    conversation_id=(conversation_ids_by_bot.get(item.id) or [None])[0],
                    conversation_ids=conversation_ids_by_bot.get(item.id, []),
                )
                for item in rows
            ],
            "configured": bool(status["configured"]),
        }
        with self._lock:
            self._cache[cache_key] = (now, result)
            while len(self._cache) > 512:
                oldest = min(self._cache, key=lambda key: self._cache[key][0])
                self._cache.pop(oldest, None)
        return result


shared_catalog = AiBotCatalog()


def list_bots(*, current_user_id: int) -> dict[str, Any]:
    return shared_catalog.list_bots(
        current_user_id=current_user_id,
        get_user=user_service.get_by_id,
        get_status=openrouter_client.get_status,
    )
