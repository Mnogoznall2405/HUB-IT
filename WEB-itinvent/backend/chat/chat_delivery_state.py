"""Shared delivery-state helpers for chat messages and read receipts."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import Integer, and_, any_, case, func, literal, or_, select, update
from sqlalchemy.dialects.postgresql import ARRAY, insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from backend.chat.models import (
    ChatConversation,
    ChatConversationUserState,
    ChatMessage,
    ChatMessageMention,
    ChatMessageRead,
)
from backend.chat.utils import normalize_text as _normalize_text

CHAT_MESSAGE_DELIVERY_STATE_EVENT = "chat.message.delivery_state"


def get_or_create_conversation_state(
    *,
    session,
    conversation_id: str,
    current_user_id: int,
) -> ChatConversationUserState:
    state = session.execute(
        select(ChatConversationUserState).where(
            ChatConversationUserState.conversation_id == conversation_id,
            ChatConversationUserState.user_id == int(current_user_id),
        )
    ).scalar_one_or_none()
    if state is None:
        state = ChatConversationUserState(
            conversation_id=conversation_id,
            user_id=int(current_user_id),
        )
        session.add(state)
    return state


def mark_sender_message_seen(
    *,
    session,
    conversation_id: str,
    current_user_id: int,
    message_id: str,
    conversation_seq: int,
    seen_at: datetime,
) -> None:
    state = get_or_create_conversation_state(
        session=session,
        conversation_id=conversation_id,
        current_user_id=int(current_user_id),
    )
    state.last_read_message_id = _normalize_text(message_id)
    state.last_read_seq = max(0, int(conversation_seq or 0))
    state.last_read_at = seen_at
    state.unread_count = 0
    state.unread_mention_count = 0
    state.opened_at = seen_at
    state.updated_at = seen_at


def advance_conversation_read_state(
    *,
    session,
    conversation_id: str,
    current_user_id: int,
    message_id: str,
    target_seq: int,
    read_at: datetime,
    opened_at: datetime,
) -> bool:
    """Advance one viewer's read cursor without allowing concurrent regression."""
    normalized_target_seq = max(0, int(target_seq or 0))
    current_seq = func.coalesce(ChatConversationUserState.last_read_seq, 0)
    latest_seq = func.coalesce(
        select(ChatConversation.last_message_seq)
        .where(ChatConversation.id == conversation_id)
        .scalar_subquery(),
        normalized_target_seq,
    )
    unread_count = case(
        (latest_seq > normalized_target_seq, latest_seq - normalized_target_seq),
        else_=0,
    )
    unread_mention_count = (
        select(func.count(ChatMessageMention.id))
        .join(ChatMessage, ChatMessage.id == ChatMessageMention.message_id)
        .where(
            ChatMessageMention.conversation_id == conversation_id,
            ChatMessageMention.user_id == int(current_user_id),
            ChatMessage.conversation_seq > normalized_target_seq,
            ChatMessage.is_deleted.is_(False),
        )
        .scalar_subquery()
    )
    result = session.execute(
        update(ChatConversationUserState)
        .where(
            ChatConversationUserState.conversation_id == conversation_id,
            ChatConversationUserState.user_id == int(current_user_id),
            or_(
                current_seq < normalized_target_seq,
                and_(
                    current_seq == normalized_target_seq,
                    or_(
                        ChatConversationUserState.last_read_message_id.is_(None),
                        ChatConversationUserState.last_read_message_id != message_id,
                    ),
                ),
            ),
        )
        .values(
            last_read_message_id=message_id,
            last_read_seq=normalized_target_seq,
            last_read_at=read_at,
            unread_count=unread_count,
            unread_mention_count=unread_mention_count,
            opened_at=opened_at,
            updated_at=opened_at,
        )
        .execution_options(synchronize_session=False)
    )
    return int(getattr(result, "rowcount", 0) or 0) > 0


def insert_message_read_receipt_once(
    *,
    session,
    conversation_id: str,
    current_user_id: int,
    message_id: str,
    read_at: datetime,
) -> bool:
    """Insert an idempotent per-message receipt on SQLite and PostgreSQL."""
    bind = session.get_bind()
    dialect_name = str(getattr(getattr(bind, "dialect", None), "name", "") or "").lower()
    insert_fn = pg_insert if dialect_name == "postgresql" else sqlite_insert
    statement = insert_fn(ChatMessageRead).values(
        conversation_id=conversation_id,
        user_id=int(current_user_id),
        message_id=message_id,
        read_at=read_at,
    )
    if dialect_name == "postgresql":
        statement = statement.on_conflict_do_nothing(
            constraint="uq_chat_message_reads_conversation_user_message"
        )
    else:
        statement = statement.on_conflict_do_nothing(
            index_elements=["conversation_id", "user_id", "message_id"]
        )
    result = session.execute(statement)
    return int(getattr(result, "rowcount", 0) or 0) > 0


def increment_unread_counters_for_recipients(
    *,
    session,
    conversation_id: str,
    sender_user_id: int,
    member_user_ids: list[int],
    seen_at: datetime,
) -> None:
    recipient_user_ids = sorted({
        int(member_user_id)
        for member_user_id in list(member_user_ids or [])
        if int(member_user_id) > 0 and int(member_user_id) != int(sender_user_id)
    })
    if not recipient_user_ids:
        return

    normalized_conversation_id = _normalize_text(conversation_id)
    existing_states = list(
        session.execute(
            select(ChatConversationUserState).where(
                ChatConversationUserState.conversation_id == normalized_conversation_id,
                ChatConversationUserState.user_id.in_(recipient_user_ids),
            )
        ).scalars()
    )
    existing_user_ids = {
        int(state.user_id)
        for state in existing_states
        if int(state.user_id or 0) > 0
    }
    if existing_user_ids:
        session.execute(
            update(ChatConversationUserState)
            .where(
                ChatConversationUserState.conversation_id == normalized_conversation_id,
                ChatConversationUserState.user_id.in_(sorted(existing_user_ids)),
            )
            .values(
                unread_count=ChatConversationUserState.unread_count + 1,
                updated_at=seen_at,
            )
        )

    for member_user_id in recipient_user_ids:
        if member_user_id in existing_user_ids:
            continue
        session.add(
            ChatConversationUserState(
                conversation_id=normalized_conversation_id,
                user_id=member_user_id,
                unread_count=1,
                updated_at=seen_at,
            )
        )


def _insert_message_mentions(
    *,
    session,
    conversation_id: str,
    message_id: str,
    user_ids,
) -> int:
    """Idempotent per-message mention rows on SQLite and PostgreSQL."""
    normalized_conversation_id = _normalize_text(conversation_id)
    normalized_message_id = _normalize_text(message_id)
    unique_user_ids = sorted({
        int(user_id)
        for user_id in list(user_ids or [])
        if int(user_id or 0) > 0
    })
    if not normalized_conversation_id or not normalized_message_id or not unique_user_ids:
        return 0
    bind = session.get_bind()
    dialect_name = str(getattr(getattr(bind, "dialect", None), "name", "") or "").lower()
    insert_fn = pg_insert if dialect_name == "postgresql" else sqlite_insert
    statement = insert_fn(ChatMessageMention).values([
        {
            "message_id": normalized_message_id,
            "conversation_id": normalized_conversation_id,
            "user_id": int(user_id),
        }
        for user_id in unique_user_ids
    ])
    if dialect_name == "postgresql":
        statement = statement.on_conflict_do_nothing(
            constraint="uq_chat_message_mentions_message_user"
        )
    else:
        statement = statement.on_conflict_do_nothing(
            index_elements=["message_id", "user_id"]
        )
    result = session.execute(statement)
    return int(getattr(result, "rowcount", 0) or 0)


def _unread_mention_count_subquery(*, conversation_id: str):
    """Correlated count of a state row's unread mentions (absolute, not delta)."""
    return (
        select(func.count(ChatMessageMention.id))
        .join(ChatMessage, ChatMessage.id == ChatMessageMention.message_id)
        .where(
            ChatMessageMention.conversation_id == _normalize_text(conversation_id),
            ChatMessageMention.user_id == ChatConversationUserState.user_id,
            ChatMessage.conversation_seq > func.coalesce(ChatConversationUserState.last_read_seq, 0),
            ChatMessage.is_deleted.is_(False),
        )
        .scalar_subquery()
    )


def apply_message_mentions(
    *,
    session,
    conversation_id: str,
    message_id: str,
    mentioned_user_ids,
    seen_at: datetime | None = None,
) -> int:
    """Persist mention rows and recount unread_mention_count for mentioned members.

    Only mentioned users are touched — other members' counters do not change
    with this message. Safe to re-run (insert is ON CONFLICT DO NOTHING and the
    recount is absolute).
    """
    normalized_conversation_id = _normalize_text(conversation_id)
    normalized_message_id = _normalize_text(message_id)
    mentioned = sorted({
        int(user_id)
        for user_id in list(mentioned_user_ids or [])
        if int(user_id or 0) > 0
    })
    if not normalized_conversation_id or not normalized_message_id or not mentioned:
        return 0
    # Chat sessions run with autoflush=False — flush pending state/message
    # mutations (e.g. is_deleted) so the correlated recount sees them.
    session.flush()
    _insert_message_mentions(
        session=session,
        conversation_id=normalized_conversation_id,
        message_id=normalized_message_id,
        user_ids=mentioned,
    )
    result = session.execute(
        update(ChatConversationUserState)
        .where(
            ChatConversationUserState.conversation_id == normalized_conversation_id,
            ChatConversationUserState.user_id.in_(mentioned),
        )
        .values(
            unread_mention_count=_unread_mention_count_subquery(
                conversation_id=normalized_conversation_id,
            ),
            updated_at=seen_at or datetime.now(timezone.utc),
        )
    )
    return int(getattr(result, "rowcount", 0) or 0)


def apply_new_message_delivery_state(
    *,
    session,
    conversation,
    message: ChatMessage,
    sender_user_id: int,
    member_user_ids: list[int],
    seen_at: datetime,
    mentioned_user_ids=None,
) -> None:
    """Legacy full delivery-state apply (kept for file/forward/system paths)."""
    conversation.last_message_id = message.id
    conversation.last_message_seq = int(message.conversation_seq or 0)
    conversation.last_message_at = seen_at
    conversation.updated_at = seen_at
    mark_sender_message_seen(
        session=session,
        conversation_id=conversation.id,
        current_user_id=int(sender_user_id),
        message_id=message.id,
        conversation_seq=int(message.conversation_seq or 0),
        seen_at=seen_at,
    )
    increment_unread_counters_for_recipients(
        session=session,
        conversation_id=conversation.id,
        sender_user_id=int(sender_user_id),
        member_user_ids=member_user_ids,
        seen_at=seen_at,
    )
    if mentioned_user_ids:
        # Flush pending recipient states so the correlated recount sees them.
        session.flush()
        apply_message_mentions(
            session=session,
            conversation_id=conversation.id,
            message_id=message.id,
            mentioned_user_ids=mentioned_user_ids,
            seen_at=seen_at,
        )


def build_delivery_state_outbox_job(
    *,
    conversation_id: str,
    message_id: str,
    sender_user_id: int,
    member_user_ids: list[int],
    conversation_seq: int,
    seen_at: datetime,
    mentioned_user_ids=None,
) -> dict[str, Any]:
    normalized_message_id = _normalize_text(message_id)
    return {
        "event_type": CHAT_MESSAGE_DELIVERY_STATE_EVENT,
        "target_scope": "system",
        "target_user_id": int(sender_user_id),
        "conversation_id": _normalize_text(conversation_id),
        "message_id": normalized_message_id,
        "payload": {
            "sender_user_id": int(sender_user_id),
            "member_user_ids": [int(item) for item in list(member_user_ids or []) if int(item) > 0],
            "conversation_seq": int(conversation_seq),
            "seen_at": seen_at.isoformat() if hasattr(seen_at, "isoformat") else str(seen_at),
            "mentioned_user_ids": [
                int(item) for item in list(mentioned_user_ids or []) if int(item or 0) > 0
            ],
        },
        "dedupe_key": f"delivery_state:{normalized_message_id}",
    }


def apply_message_delivery_state_after_commit(
    *,
    session,
    conversation_id: str,
    message_id: str,
    sender_user_id: int,
    member_user_ids: list[int],
    conversation_seq: int,
    seen_at: datetime,
    mentioned_user_ids=None,
) -> dict[str, int]:
    """Idempotent unread/sender-seen apply outside the conversation row lock.

    Unread is recomputed from (last_message_seq - last_read_seq), so outbox
    retries do not double-increment counters.
    """
    normalized_conversation_id = _normalize_text(conversation_id)
    normalized_message_id = _normalize_text(message_id)
    # An older outbox job may run after a newer send or an explicit read.
    postgres = session.get_bind().dialect.name == "postgresql"
    if postgres:
        # Match the delivery worker's room lock without blocking sequence allocation.
        session.execute(select(func.pg_advisory_xact_lock(func.hashtextextended(
            "hubit:delivery:" + normalized_conversation_id, 0,
        ))))
    # A queued delivery may outlive its room. KEY SHARE protects the FK until commit
    # without conflicting with ordinary last_message_seq updates.
    conversation = session.get(ChatConversation, normalized_conversation_id,
                               with_for_update={"read": True, "key_share": True} if postgres else None)
    if conversation is None:
        return {"recipients_updated": 0, "tip_seq": 0, "room_gone": 1}
    insert_fn = pg_insert if postgres else sqlite_insert
    session.execute(
        insert_fn(ChatConversationUserState).values(
            conversation_id=normalized_conversation_id, user_id=int(sender_user_id), updated_at=seen_at,
        ).on_conflict_do_nothing(index_elements=["conversation_id", "user_id"])
    )
    advance_conversation_read_state(
        session=session,
        conversation_id=normalized_conversation_id,
        current_user_id=int(sender_user_id),
        message_id=normalized_message_id,
        target_seq=int(conversation_seq),
        read_at=seen_at,
        opened_at=seen_at,
    )
    tip_seq = int(getattr(conversation, "last_message_seq", 0) or conversation_seq or 0)
    recipient_user_ids = sorted({
        int(member_user_id)
        for member_user_id in list(member_user_ids or [])
        if int(member_user_id) > 0 and int(member_user_id) != int(sender_user_id)
    })
    if not recipient_user_ids:
        return {"recipients_updated": 0, "tip_seq": tip_seq}

    mentioned_user_id_set = sorted({
        int(user_id)
        for user_id in list(mentioned_user_ids or [])
        if int(user_id or 0) > 0 and int(user_id) != int(sender_user_id)
    })
    if mentioned_user_id_set:
        _insert_message_mentions(
            session=session,
            conversation_id=normalized_conversation_id,
            message_id=normalized_message_id,
            user_ids=mentioned_user_id_set,
        )

    state = ChatConversationUserState
    match_user = (
        state.user_id == any_(literal(recipient_user_ids, ARRAY(Integer)))
        if postgres else state.user_id.in_(recipient_user_ids)
    )
    recipients = (state.conversation_id == normalized_conversation_id, match_user)
    unread_expr = tip_seq - func.coalesce(state.last_read_seq, 0)
    unread = case((unread_expr > 0, unread_expr), else_=0)
    statement = update(state).where(*recipients).values(unread_count=unread, updated_at=seen_at)
    if session.get_bind().dialect.update_returning:
        # Several jobs can observe the same tip. Avoid rewriting every unchanged
        # recipient; only probe for missing rows when RETURNING is incomplete.
        changed = statement.where(state.unread_count != unread).returning(state.user_id)
        existing_user_ids = set(session.execute(changed).scalars())
        if len(existing_user_ids) < len(recipient_user_ids):
            existing_user_ids.update(session.execute(select(state.user_id).where(*recipients)).scalars())
        updated = len(existing_user_ids)
    else:
        existing_user_ids = set(
            session.execute(select(state.user_id).where(*recipients)).scalars()
        )
        result = session.execute(statement)
        updated = int(getattr(result, "rowcount", 0) or 0)

    # Absolute recount for mentioned members only — unread_mention_count does
    # not change for recipients this message does not mention.
    mentioned_existing = [user_id for user_id in mentioned_user_id_set if user_id in existing_user_ids]
    if mentioned_existing:
        session.execute(
            update(ChatConversationUserState)
            .where(
                ChatConversationUserState.conversation_id == normalized_conversation_id,
                ChatConversationUserState.user_id.in_(mentioned_existing),
            )
            .values(
                unread_mention_count=_unread_mention_count_subquery(
                    conversation_id=normalized_conversation_id,
                ),
                updated_at=seen_at,
            )
        )

    missing = [user_id for user_id in recipient_user_ids if user_id not in existing_user_ids]
    for member_user_id in missing:
        session.add(
            ChatConversationUserState(
                conversation_id=normalized_conversation_id,
                user_id=int(member_user_id),
                unread_count=max(0, int(tip_seq)),
                unread_mention_count=1 if int(member_user_id) in mentioned_user_id_set else 0,
                updated_at=seen_at,
            )
        )
        updated += 1
    return {"recipients_updated": updated, "tip_seq": tip_seq}


def find_existing_client_message(
    *,
    session,
    conversation_id: str,
    current_user_id: int,
    client_message_id: str,
) -> ChatMessage | None:
    normalized_client_message_id = _normalize_text(client_message_id)
    if not normalized_client_message_id:
        return None
    return session.execute(
        select(ChatMessage).where(
            ChatMessage.conversation_id == _normalize_text(conversation_id),
            ChatMessage.sender_user_id == int(current_user_id),
            ChatMessage.client_message_id == normalized_client_message_id,
        )
    ).scalar_one_or_none()


# Backward-compatible aliases for legacy private names.
_get_or_create_conversation_state = get_or_create_conversation_state
_mark_sender_message_seen = mark_sender_message_seen
_increment_unread_counters_for_recipients = increment_unread_counters_for_recipients
_apply_new_message_delivery_state = apply_new_message_delivery_state
_find_existing_client_message = find_existing_client_message
