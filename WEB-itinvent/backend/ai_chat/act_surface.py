"""Portal-visible conversation surface for MCP-initiated action drafts (ACT phase 1).

The MCP ACT contract blocker 1: ``AppAiPendingAction`` requires a real
``conversation_id``/``run_id``; a synthetic MCP conversation would produce orphan cards
the user can never see or confirm. This module materializes every MCP-initiated draft in
the user's real main-assistant conversation: the same surface service creates (or
reuses) the conversation, posts the bot message carrying the draft summary and attaches
the pending-action card to that message, so the portal confirmation flow works
unchanged — portal-only confirm, no MCP confirm.

Ordering contract: the caller verifies the surface (conversation + bot user) *before*
creating the draft; materialization happens after creation. If materialization fails,
the caller cancels the orphaned draft best-effort — the card expiry backstop bounds the
residual risk. Retried materialization is idempotent: dedupe returns the same card with
the same run_id, and the chat layer dedupes the stable ``client_message_id``.
"""
from __future__ import annotations

import logging
from typing import Any

from backend.ai_chat.action_cards import attach_run_actions_to_message
from backend.appdb.db import app_session
from backend.appdb.models import AppAiBot, AppAiPendingAction

logger = logging.getLogger(__name__)


def _normalize_text(value: Any) -> str:
    return str(value or "").strip()


def ensure_act_surface(*, user_id: int) -> dict[str, Any]:
    """Find-or-create the user's main-assistant conversation and ensure the bot user.

    Returns {"conversation_id", "bot_user_id", "bot_id"}. Raises LookupError/
    PermissionError when the user cannot use the assistant — in that case no draft
    may be created because no visible surface would exist for it.
    """
    from backend.ai_chat.service import ai_chat_service

    bot = ai_chat_service.ensure_default_bot()
    bot_id = _normalize_text(bot.get("id"))
    if not bot_id:
        raise LookupError("AI assistant surface is unavailable")
    summary = ai_chat_service.open_bot_conversation(bot_id=bot_id, current_user_id=int(user_id))
    conversation_id = _normalize_text(summary.get("id"))
    if not conversation_id:
        raise LookupError("AI assistant surface is unavailable")
    with app_session() as session:
        bot_row = session.get(AppAiBot, bot_id)
        if bot_row is None:
            raise LookupError("AI assistant surface is unavailable")
        bot_user_id = int(ai_chat_service._ensure_bot_user(session=session, bot=bot_row) or 0)
        if bot_user_id <= 0:
            raise LookupError("AI assistant surface is unavailable")
    return {"conversation_id": conversation_id, "bot_user_id": bot_user_id, "bot_id": bot_id}


def materialize_draft_card_message(
    *,
    bot_user_id: int,
    conversation_id: str,
    action_id: str,
    body: str,
) -> str:
    """Post the bot message for a freshly created draft and attach the card to it.

    Idempotent across retries: the pending action row carries the run_id the card was
    created with, and the stable ``client_message_id`` dedupes a repeated send in the
    chat layer. Returns the message id.
    """
    from backend.ai_chat.service import ai_chat_service
    from backend.chat.service import chat_service

    with app_session() as session:
        row = session.get(AppAiPendingAction, _normalize_text(action_id))
        if row is None:
            raise LookupError("Pending action not found")
        run_id = _normalize_text(row.run_id)
        existing_message_id = _normalize_text(row.message_id)
    if existing_message_id:
        return existing_message_id
    message = chat_service.send_message(
        current_user_id=int(bot_user_id),
        conversation_id=_normalize_text(conversation_id),
        body=_normalize_text(body) or "Подготовлен черновик действия. Проверьте карточку и подтвердите выполнение.",
        client_message_id=f"mcp-act:{run_id}",
        defer_push_notifications=True,
    )
    message_id = _normalize_text(message.get("id"))
    if not message_id:
        raise LookupError("Surface message was not created")
    attach_run_actions_to_message(run_id=run_id, message_id=message_id)
    ai_chat_service._enqueue_message_side_effects_after_send(
        conversation_id=_normalize_text(conversation_id),
        message_id=message_id,
    )
    return message_id


def cancel_orphaned_draft(*, action_id: str, reason: str) -> None:
    """Best-effort cancellation when materialization failed after creation.

    A card that cannot be shown must not remain confirmable-invisible; cancelling keeps
    the audit trail (the row stays, with the reason in error_text) and the expiry
    backstop covers any failure of even this compensating write.
    """
    from datetime import datetime, timezone

    try:
        with app_session() as session:
            row = session.get(AppAiPendingAction, _normalize_text(action_id))
            if row is None or row.status != "pending" or row.message_id:
                return
            row.status = "cancelled"
            row.error_text = f"surface materialization failed: {_normalize_text(reason)[:300]}"
            row.updated_at = datetime.now(timezone.utc)
    except Exception:
        logger.exception("act_surface_cancel_orphan_failed action_id=%s", _normalize_text(action_id)[:64])
