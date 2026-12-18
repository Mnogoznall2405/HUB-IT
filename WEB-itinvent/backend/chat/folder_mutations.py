"""Folder mutation helpers used by ChatService."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional

from sqlalchemy import and_, select, update
from sqlalchemy.orm import Session

from backend.chat.models import ChatConversation, ChatFolder, ChatMember
from backend.chat.utils import normalize_text as _normalize_text


def _iso(value: Optional[datetime]) -> Optional[str]:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def normalize_folder_conversation_ids(conversation_ids: list[str]) -> list[str]:
    normalized: list[str] = []
    seen: set[str] = set()
    for raw in conversation_ids or []:
        conversation_id = _normalize_text(raw)
        if not conversation_id or conversation_id in seen:
            continue
        seen.add(conversation_id)
        normalized.append(conversation_id)
    if len(normalized) > 200:
        raise ValueError("Folder cannot contain more than 200 chats")
    return normalized


def require_owned_chat_folder(
    session: Session, *, user_id: int, folder_id: str, for_write: bool = False,
) -> ChatFolder:
    normalized_folder_id = _normalize_text(folder_id)
    if not normalized_folder_id:
        raise ValueError("folder_id is required")
    owned = (ChatFolder.id == normalized_folder_id, ChatFolder.user_id == user_id)
    query = select(ChatFolder).where(*owned)
    if for_write:
        # Serialize the read/modify/write of the entire selection, even when empty.
        if session.get_bind().dialect.name == "sqlite":
            session.execute(update(ChatFolder).where(*owned).values(updated_at=ChatFolder.updated_at))
        else:
            query = query.with_for_update()
    folder = session.execute(query).scalar_one_or_none()
    if folder is None:
        raise LookupError("Folder not found")
    return folder


def require_folder_memberships(
    session: Session,
    *,
    user_id: int,
    conversation_ids: list[str],
) -> None:
    if not conversation_ids:
        return
    # Same checks and first-error order as _require_membership, in one round trip.
    members = dict(session.execute(
        select(ChatConversation.id, ChatMember.user_id)
        .outerjoin(ChatMember, and_(
            ChatMember.conversation_id == ChatConversation.id,
            ChatMember.user_id == user_id,
            ChatMember.left_at.is_(None),
        ))
        .where(ChatConversation.id.in_(conversation_ids), ChatConversation.is_archived.is_(False))
    ).all())
    for conversation_id in conversation_ids:
        if conversation_id not in members:
            raise LookupError("Conversation not found")
        if members[conversation_id] is None:
            raise PermissionError("Conversation access denied")


def serialize_chat_folder(
    folder: ChatFolder,
    *,
    conversation_ids: Optional[list[str]] = None,
    conversation_count: Optional[int] = None,
    unread_count: int = 0,
) -> dict[str, Any]:
    resolved_conversation_ids = list(conversation_ids or [])
    return {
        "id": str(folder.id),
        "name": str(folder.name),
        "sort_order": int(folder.sort_order or 0),
        "conversation_count": int(
            conversation_count if conversation_count is not None else len(resolved_conversation_ids)
        ),
        "unread_count": int(unread_count or 0),
        "conversation_ids": resolved_conversation_ids,
        "created_at": _iso(folder.created_at),
        "updated_at": _iso(folder.updated_at),
    }
