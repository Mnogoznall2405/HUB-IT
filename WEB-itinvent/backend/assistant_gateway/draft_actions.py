"""Conversation binding for MCP-initiated action drafts.

Draft tools create persistent pending actions (Action Cards) that the
employee confirms in the trusted HUB portal.  A pending action is bound to
the ai-chat conversation it was drafted in; cards render inside that
conversation in the portal chat UI.  Desktop/IDE MCP sessions have no
natural ai-chat conversation of their own — their execution context carries
a synthetic ``mcp-<jti>`` id — so a draft created with that id would be
invisible to the employee and unconfirmable in practice.

This module resolves (lazily creating on first use) the employee's
canonical conversation with the main corporate assistant bot — the same
conversation the web assistant chat uses — and binds MCP-initiated drafts
to it.  After a draft tool succeeds, the card is published as a bot message
into that conversation following the exact delivery pattern of the web
assistant pipeline (dedupe-keyed send, action attach, realtime side
effects), so the employee sees it in real time, reviews the real
parameters, edits them if needed and confirms or rejects in the trusted
host.  The MCP pathway itself can never confirm anything: confirmation
requires a portal session.
"""
from __future__ import annotations

import threading
import time

# Draft tools exposed through the MCP gateway.  A draft tool does NOT
# execute anything: it validates input against live data, resolves
# selectors and persists a pending action card.  Execution requires the
# employee's explicit in-portal confirmation, where permissions, ownership
# and the exact frozen payload are re-verified.  Exposure here is therefore
# an exact-id allowlist of the least-irreversible families first; extending
# it is a deliberate per-family decision (mail/chat/itinvent need their own
# review of resolution quality and payload editing support).
MCP_DRAFT_TOOL_IDS: frozenset[str] = frozenset(
    {
        "office.action.task_create_draft",
        "office.action.task_comment_draft",
        "office.action.task_status_draft",
        "office.action.mail_send_draft",
        "office.action.mail_reply_draft",
        "office.action.mail_forward_draft",
        "chat.action.message_send_draft",
        "office.action.task_update_draft",
        # IT Invent inventory mutations — exposed after the RBAC lifecycle
        # review: creation filtered by PERM_DATABASE_WRITE per MCP call,
        # confirmation portal-only for the initiator, execution re-checks the
        # same permission as the confirming user, and the portal UI gates the
        # identical operations behind the identical permission (parity, not
        # weakening).  Equipment/employee selectors are resolved from live
        # IT Invent data at draft time and frozen into the payload.
        "itinvent.action.transfer_draft",
        "itinvent.action.status_change_draft",
        "itinvent.action.location_change_draft",
        "itinvent.action.consumable_consume_draft",
        "itinvent.action.consumable_qty_draft",
        "itinvent.action.cartridge_replacement_draft",
        "itinvent.action.battery_replacement_draft",
        "itinvent.action.component_replacement_draft",
        "itinvent.action.pc_cleaning_draft",
    }
)

_CACHE_TTL_SECONDS = 60.0
_cache_lock = threading.Lock()
_conversation_cache: dict[int, tuple[float, str]] = {}


def resolve_mcp_draft_conversation_id(user_id: int) -> str:
    """Return the employee's canonical assistant conversation id.

    Get-or-create semantics follow the web assistant chat exactly
    (``open_bot_conversation``): reuse the newest non-archived conversation
    with the default corporate assistant bot, or create one on first use.
    Results are cached briefly per user: draft creation is rare compared to
    reads, and the conversation id is stable for the lifetime of the cache
    entry.  A cache miss beyond the TTL simply re-resolves — correctness
    never depends on the cache.
    """
    uid = int(user_id)
    now = time.monotonic()
    with _cache_lock:
        hit = _conversation_cache.get(uid)
        if hit is not None and now - hit[0] < _CACHE_TTL_SECONDS:
            return hit[1]

    from backend.ai_chat.service import ai_chat_service

    bot = ai_chat_service.ensure_default_bot()
    bot_id = str(bot.get("id") or "").strip()
    if not bot_id:
        raise LookupError("Default assistant bot is not configured")
    summary = ai_chat_service.open_bot_conversation(bot_id=bot_id, current_user_id=uid)
    conversation_id = str(summary.get("id") or summary.get("conversation_id") or "").strip()
    if not conversation_id:
        raise LookupError("Assistant conversation resolution returned no id")
    with _cache_lock:
        _conversation_cache[uid] = (time.monotonic(), conversation_id)
    return conversation_id


def publish_mcp_draft_card(
    *,
    conversation_id: str,
    run_id: str,
    user_id: int,
) -> str | None:
    """Publish the draft card of this run into the conversation as a bot message.

    Mirrors the web assistant result delivery: a dedupe-keyed bot message is
    sent first, then orphan pending actions of the run are attached to it,
    then realtime side effects are enqueued so open portal clients render the
    card immediately.  The dedupe key ``ai-run:<run_id>`` makes a retried
    publish idempotent — the chat persistence layer returns the existing
    message instead of duplicating it.

    Returns the message id, or None when nothing was attachable.  Failures
    propagate to the caller: an invisible draft must never be reported as a
    cleanly published one.
    """
    from backend.ai_chat.action_cards import attach_run_actions_to_message
    from backend.ai_chat.service import ai_chat_service
    from backend.appdb.db import app_session
    from backend.appdb.models import AppAiBotConversation, AppAiBot, AppAiPendingAction
    from backend.chat.service import chat_service
    from sqlalchemy import select

    normalized_conversation_id = str(conversation_id or "").strip()
    normalized_run_id = str(run_id or "").strip()
    if not normalized_conversation_id or not normalized_run_id:
        return None

    with app_session() as session:
        actions = list(
            session.execute(
                select(AppAiPendingAction).where(
                    AppAiPendingAction.run_id == normalized_run_id,
                    AppAiPendingAction.message_id.is_(None),
                )
            ).scalars()
        )
        if not actions:
            return None
        mapping = session.execute(
            select(AppAiBotConversation).where(
                AppAiBotConversation.conversation_id == normalized_conversation_id,
                AppAiBotConversation.user_id == int(user_id),
            )
        ).scalar_one_or_none()
        if mapping is None:
            raise LookupError("Assistant conversation mapping is missing for draft publish")
        bot = session.get(AppAiBot, mapping.bot_id)
        bot_user_id = int(getattr(bot, "bot_user_id", 0) or 0) if bot is not None else 0
        if not bot_user_id:
            raise LookupError("Assistant bot user is missing for draft publish")
        titles = []
        for row in actions[:3]:
            try:
                import json as _json

                preview = _json.loads(row.preview_json or "{}") or {}
            except Exception:
                preview = {}
            title = str(preview.get("title") or "").strip()
            if title:
                titles.append(title)

    if titles:
        body = "Подготовлен черновик: " + "; ".join(titles) + ". Проверьте параметры и подтвердите или отклоните действие в карточке."
    else:
        body = "Подготовлен черновик действия. Проверьте параметры и подтвердите или отклоните его в карточке."

    message = chat_service.send_message(
        current_user_id=bot_user_id,
        conversation_id=normalized_conversation_id,
        body=body,
        client_message_id=f"ai-run:{normalized_run_id}",
        defer_push_notifications=True,
    )
    message_id = str(message.get("id") or "").strip()
    if not message_id:
        raise LookupError("Draft card message publish returned no id")
    attach_run_actions_to_message(run_id=normalized_run_id, message_id=message_id)
    ai_chat_service._enqueue_message_side_effects_after_send(
        conversation_id=normalized_conversation_id,
        message_id=message_id,
    )
    return message_id


def reset_mcp_draft_conversation_cache() -> None:
    """Test hook: drop cached bindings."""
    with _cache_lock:
        _conversation_cache.clear()
