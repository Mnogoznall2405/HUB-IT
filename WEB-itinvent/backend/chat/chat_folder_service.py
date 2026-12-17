"""Chat folder CRUD."""
from __future__ import annotations

from typing import TYPE_CHECKING, Any, Optional
from uuid import uuid4

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.chat.chat_formatting import _utc_now
from backend.chat.db import chat_session
from backend.chat.folder_mutations import (
    normalize_folder_conversation_ids,
    require_folder_memberships,
    require_owned_chat_folder,
    serialize_chat_folder,
)
from backend.chat.folder_unread import compute_system_folder_unread_counts, custom_folder_rows
from backend.chat.models import ChatFolder, ChatFolderConversation
from backend.chat.utils import normalize_text as _normalize_text

if TYPE_CHECKING:
    from backend.chat.service import ChatService


def _folder_payload(session: Session, folder: ChatFolder, *, order: list[str] | None = None) -> dict[str, Any]:
    unread = {
        cid: max(0, int(count or 0))
        for _, cid, count in custom_folder_rows(session, user_id=folder.user_id, folder_id=folder.id)
    }
    ids = list(unread) if order is None else [cid for cid in order if cid in unread]
    return serialize_chat_folder(folder, conversation_ids=ids, unread_count=sum(unread.values()))


class ChatFolderService:
    def __init__(self, service: "ChatService") -> None:
        self._service = service

    def list_chat_folders(self, *, current_user_id: int) -> dict[str, Any]:
        
        user_id = int(current_user_id)
        with chat_session() as session:
            folders = list(
                session.execute(
                    select(ChatFolder)
                    .where(ChatFolder.user_id == user_id)
                    .order_by(ChatFolder.sort_order.asc(), ChatFolder.name.asc(), ChatFolder.created_at.asc())
                ).scalars()
            )
            conversation_ids_by_folder = {folder.id: [] for folder in folders}
            unread = {folder.id: 0 for folder in folders}
            if folders:
                for fid, cid, count in custom_folder_rows(session, user_id=user_id):
                    if fid in conversation_ids_by_folder:
                        conversation_ids_by_folder[fid].append(cid)
                        unread[fid] += max(0, int(count or 0))
            items = [
                serialize_chat_folder(
                    folder, conversation_ids=conversation_ids_by_folder[folder.id], unread_count=unread[folder.id],
                )
                for folder in folders
            ]
            payload = {
                "items": items,
                "conversation_ids_by_folder": conversation_ids_by_folder,
                "folder_unread_counts": compute_system_folder_unread_counts(session, user_id=user_id),
            }
        return payload

    def create_chat_folder(self, *, current_user_id: int, name: str) -> dict[str, Any]:
        
        user_id = int(current_user_id)
        normalized_name = _normalize_text(name)
        if len(normalized_name) < 1:
            raise ValueError("Folder name is required")
        if len(normalized_name) > 64:
            raise ValueError("Folder name is too long")
        now = _utc_now()
        with chat_session() as session:
            existing_count = int(
                session.execute(
                    select(func.count()).select_from(ChatFolder).where(ChatFolder.user_id == user_id)
                ).scalar_one()
                or 0
            )
            if existing_count >= 50:
                raise ValueError("Folder limit reached")
            folder = ChatFolder(
                id=str(uuid4()),
                user_id=user_id,
                name=normalized_name,
                sort_order=existing_count,
                created_at=now,
                updated_at=now,
            )
            session.add(folder)
            session.flush()
            payload = serialize_chat_folder(folder)
        return payload

    def update_chat_folder(
        self,
        *,
        current_user_id: int,
        folder_id: str,
        name: Optional[str] = None,
        sort_order: Optional[int] = None,
    ) -> dict[str, Any]:
        
        user_id = int(current_user_id)
        with chat_session() as session:
            folder = require_owned_chat_folder(session, user_id=user_id, folder_id=folder_id, for_write=True)
            if name is not None:
                normalized_name = _normalize_text(name)
                if len(normalized_name) < 1:
                    raise ValueError("Folder name is required")
                if len(normalized_name) > 64:
                    raise ValueError("Folder name is too long")
                folder.name = normalized_name
            if sort_order is not None:
                folder.sort_order = int(sort_order)
            folder.updated_at = _utc_now()
            session.flush()
            payload = _folder_payload(session, folder)
        return payload

    def delete_chat_folder(self, *, current_user_id: int, folder_id: str) -> dict[str, Any]:
        
        user_id = int(current_user_id)
        with chat_session() as session:
            folder = require_owned_chat_folder(session, user_id=user_id, folder_id=folder_id, for_write=True)
            session.delete(folder)
            session.flush()
        return {"ok": True, "id": _normalize_text(folder_id)}

    def get_chat_folder(self, *, current_user_id: int, folder_id: str) -> dict[str, Any]:
        
        user_id = int(current_user_id)
        with chat_session() as session:
            folder = require_owned_chat_folder(session, user_id=user_id, folder_id=folder_id)
            return _folder_payload(session, folder)

    def set_chat_folder_conversations(
        self,
        *,
        current_user_id: int,
        folder_id: str,
        conversation_ids: list[str],
    ) -> dict[str, Any]:
        
        user_id = int(current_user_id)
        normalized_ids = normalize_folder_conversation_ids(conversation_ids)
        with chat_session() as session:
            folder = require_owned_chat_folder(session, user_id=user_id, folder_id=folder_id, for_write=True)
            require_folder_memberships(session, user_id=user_id, conversation_ids=normalized_ids)
            existing_rows = list(
                session.execute(
                    select(ChatFolderConversation).where(
                        ChatFolderConversation.folder_id == folder.id,
                        ChatFolderConversation.user_id == user_id,
                    )
                ).scalars()
            )
            existing_ids = {row.conversation_id for row in existing_rows}
            target_ids = set(normalized_ids)
            for row in existing_rows:
                if row.conversation_id not in target_ids:
                    session.delete(row)
            now = _utc_now()
            for conversation_id in normalized_ids:
                if conversation_id in existing_ids:
                    continue
                session.add(
                    ChatFolderConversation(
                        folder_id=folder.id,
                        conversation_id=conversation_id,
                        user_id=user_id,
                        added_at=now,
                    )
                )
            folder.updated_at = now
            session.flush()
            payload = _folder_payload(session, folder, order=normalized_ids)
        return payload

    def add_chat_folder_conversation(
        self,
        *,
        current_user_id: int,
        folder_id: str,
        conversation_id: str,
    ) -> dict[str, Any]:
        
        user_id = int(current_user_id)
        normalized_conversation_id = _normalize_text(conversation_id)
        if not normalized_conversation_id:
            raise ValueError("conversation_id is required")
        with chat_session() as session:
            folder = require_owned_chat_folder(session, user_id=user_id, folder_id=folder_id, for_write=True)
            self._service._require_membership(session=session, conversation_id=normalized_conversation_id, current_user_id=user_id)
            existing = session.execute(
                select(ChatFolderConversation).where(
                    ChatFolderConversation.folder_id == folder.id,
                    ChatFolderConversation.conversation_id == normalized_conversation_id,
                )
            ).scalar_one_or_none()
            if existing is None:
                session.add(
                    ChatFolderConversation(
                        folder_id=folder.id,
                        conversation_id=normalized_conversation_id,
                        user_id=user_id,
                        added_at=_utc_now(),
                    )
                )
            folder.updated_at = _utc_now()
            session.flush()
            payload = _folder_payload(session, folder)
        return payload

    def remove_chat_folder_conversation(
        self,
        *,
        current_user_id: int,
        folder_id: str,
        conversation_id: str,
    ) -> dict[str, Any]:
        
        user_id = int(current_user_id)
        normalized_conversation_id = _normalize_text(conversation_id)
        if not normalized_conversation_id:
            raise ValueError("conversation_id is required")
        with chat_session() as session:
            folder = require_owned_chat_folder(session, user_id=user_id, folder_id=folder_id, for_write=True)
            row = session.execute(
                select(ChatFolderConversation).where(
                    ChatFolderConversation.folder_id == folder.id,
                    ChatFolderConversation.conversation_id == normalized_conversation_id,
                    ChatFolderConversation.user_id == user_id,
                )
            ).scalar_one_or_none()
            if row is not None:
                session.delete(row)
            folder.updated_at = _utc_now()
            session.flush()
            payload = _folder_payload(session, folder)
        return payload
