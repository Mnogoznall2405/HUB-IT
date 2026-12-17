"""System-folder unread totals for Chat inbox tabs."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import and_, case, or_, select
from sqlalchemy.orm import Session

from backend.chat.models import ChatConversation, ChatConversationUserState, ChatFolderConversation, ChatMember

SYSTEM_FOLDER_UNREAD_KEYS = ("personal", "groups", "tasks", "archived", "ai")


def empty_system_folder_unread_counts() -> dict[str, int]:
    return {key: 0 for key in SYSTEM_FOLDER_UNREAD_KEYS}


def add_system_folder_unread(
    counts: dict[str, int],
    *,
    kind: object,
    task_id: object = None,
    is_archived: bool = False,
    unread_count: object = 0,
) -> dict[str, int]:
    unread = max(0, int(unread_count or 0))
    if unread <= 0:
        return counts
    normalized_kind = str(kind or "").strip()
    if normalized_kind == "ai":
        if not is_archived:
            counts["ai"] = int(counts.get("ai") or 0) + unread
        return counts
    if is_archived:
        counts["archived"] = int(counts.get("archived") or 0) + unread
        return counts
    normalized_task_id = str(task_id or "").strip()
    if normalized_kind in {"direct", "notes"}:
        counts["personal"] = int(counts.get("personal") or 0) + unread
    if normalized_kind == "group":
        counts["groups"] = int(counts.get("groups") or 0) + unread
    if normalized_kind == "task" or normalized_task_id:
        counts["tasks"] = int(counts.get("tasks") or 0) + unread
    return counts


def _unmuted():
    return or_(
        ChatConversationUserState.is_muted.is_(False),
        ChatConversationUserState.muted_until <= datetime.now(timezone.utc),
    )


def custom_folder_rows(session: Session, *, user_id: int, folder_id: str | None = None):
    """Keep personal assignments, but only expose chats with current membership."""
    link = ChatFolderConversation
    state = ChatConversationUserState
    contributes = and_(_unmuted(), state.is_archived.is_(False), ChatConversation.kind != "ai")
    query = (
        select(link.folder_id, link.conversation_id, case((contributes, state.unread_count), else_=0))
        .select_from(link)
        .join(ChatMember, and_(ChatMember.conversation_id == link.conversation_id, ChatMember.user_id == link.user_id))
        .join(ChatConversation, ChatConversation.id == link.conversation_id)
        .outerjoin(state, and_(state.conversation_id == link.conversation_id, state.user_id == link.user_id))
        .where(link.user_id == user_id, ChatMember.left_at.is_(None), ChatConversation.is_archived.is_(False))
        .order_by(link.conversation_id)
    )
    if folder_id is not None:
        query = query.where(link.folder_id == folder_id)
    return session.execute(query)


def compute_system_folder_unread_counts(session: Session, *, user_id: int) -> dict[str, int]:
    counts = empty_system_folder_unread_counts()
    rows = session.execute(
        select(
            ChatConversation.kind,
            ChatConversation.task_id,
            ChatConversationUserState.is_archived,
            ChatConversationUserState.unread_count,
        )
        .select_from(ChatMember)
        .join(ChatConversation, ChatConversation.id == ChatMember.conversation_id)
        .join(
            ChatConversationUserState,
            and_(
                ChatConversationUserState.conversation_id == ChatConversation.id,
                ChatConversationUserState.user_id == int(user_id),
            ),
        )
        .where(
            ChatMember.user_id == int(user_id),
            ChatMember.left_at.is_(None),
            ChatConversation.is_archived.is_(False),
            ChatConversationUserState.unread_count > 0,
            _unmuted(),
        )
    ).all()
    for kind, task_id, is_archived, unread_count in rows:
        add_system_folder_unread(
            counts,
            kind=kind,
            task_id=task_id,
            is_archived=bool(is_archived),
            unread_count=unread_count,
        )
    return counts


def conversation_search_title(conversation: Any) -> str:
    title = str(getattr(conversation, "title", "") or "").strip()
    if title:
        return title
    kind = str(getattr(conversation, "kind", "") or "").strip()
    return {
        "direct": "Личный чат",
        "group": "Беседа",
        "task": "Задача",
        "ai": "AI",
        "notes": "Заметки",
    }.get(kind, "Диалог")
