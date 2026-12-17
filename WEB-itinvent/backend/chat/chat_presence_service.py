"""Presence and user map helpers."""
from __future__ import annotations

from typing import TYPE_CHECKING, Any, Optional

from sqlalchemy import and_, func, or_, select

from backend.chat.db import chat_session
from backend.chat.models import (
    ChatConversation,
    ChatConversationUserState,
    ChatMember,
    ChatMessage,
    ChatMessageAttachment,
    ChatMessageRead,
    ChatMessageReaction,
)
from datetime import timedelta

from backend.chat.chat_constants import CHAT_MEMBER_PREVIEW_LIMIT, CHAT_PRESENCE_ONLINE_WINDOW
from backend.chat.chat_formatting import _iso, _parse_dt, _utc_now
from backend.chat.utils import normalize_text as _normalize_text
from backend.services.session_service import session_service
from backend.services.user_service import user_service
from backend.services.zup_user_profile_service import zup_user_profile_service

if TYPE_CHECKING:
    from backend.chat.service import ChatService


_PRESENCE_CACHE_MAX_USERS = 8192


class ChatPresenceService:
    def __init__(self, service: "ChatService", *, work_profile_resolver: Any = None) -> None:
        self._service = service
        self._work_profile_resolver = work_profile_resolver or zup_user_profile_service

    def get_presence(self, *, user_id: int) -> dict:
        normalized_user_id = int(user_id or 0)
        if normalized_user_id <= 0:
            return self._service._build_presence_payload(is_online=False, last_seen_at=None)
        return self._service._get_presence_map(user_ids=[normalized_user_id]).get(
            normalized_user_id,
            self._service._build_presence_payload(is_online=False, last_seen_at=None),
        )

    def refresh_presence_on_conversation_items(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Recompute embedded presence on cached conversation rows (status_text goes stale fast)."""
        rows = [dict(item) for item in list(items or []) if isinstance(item, dict)]
        if not rows:
            return rows
        user_ids: set[int] = set()
        for item in rows:
            peer = item.get("direct_peer") if isinstance(item.get("direct_peer"), dict) else {}
            peer_id = int(peer.get("id") or 0)
            if peer_id > 0:
                user_ids.add(peer_id)
            for member in list(item.get("member_preview") or []):
                if not isinstance(member, dict):
                    continue
                user = member.get("user") if isinstance(member.get("user"), dict) else member
                uid = int((user or {}).get("id") or 0)
                if uid > 0:
                    user_ids.add(uid)
        presence_map = self._get_presence_map(user_ids=user_ids) if user_ids else {}

        def _presence(user_id: int) -> dict[str, Any]:
            # Conversation updates and scheduled messages are not evidence of a visit.
            return dict(presence_map.get(user_id) or self._service._build_presence_payload(
                is_online=False, last_seen_at=None,
            ))

        refreshed: list[dict[str, Any]] = []
        for item in rows:
            next_item = dict(item)
            peer = next_item.get("direct_peer") if isinstance(next_item.get("direct_peer"), dict) else None
            if peer is not None:
                peer_id = int(peer.get("id") or 0)
                if peer_id > 0:
                    next_item["direct_peer"] = {
                        **peer,
                        "presence": _presence(peer_id),
                    }
            preview = list(next_item.get("member_preview") or [])
            if preview:
                next_preview = []
                for member in preview:
                    if not isinstance(member, dict):
                        next_preview.append(member)
                        continue
                    user = member.get("user") if isinstance(member.get("user"), dict) else None
                    if user is None:
                        next_preview.append(member)
                        continue
                    uid = int(user.get("id") or 0)
                    next_preview.append({
                        **member,
                        "user": {
                            **user,
                            "presence": _presence(uid),
                        },
                    })
                next_item["member_preview"] = next_preview
            refreshed.append(next_item)
        return refreshed

    def _get_presence_map(self, *, user_ids: Optional[list[int] | set[int] | tuple[int, ...]] = None) -> dict[int, dict]:
        normalized_ids = sorted({int(item) for item in list(user_ids or []) if int(item) > 0})
        if not normalized_ids:
            # An empty id list means "nobody", never "everyone": do not scan all sessions or touch the cache.
            return {}
        now = _utc_now()
        cached = {}
        normalized_user_ids = set()
        # An expired marker is unique to this lookup. Invalidation or a newer
        # read replaces it, so a late query cannot resurrect an old status.
        loading = (now, {})
        with self._service._cache_lock:
            cache = self._service._presence_cache
            for uid in normalized_ids:
                entry = cache.get(uid)
                if entry is not None and entry[0] > now and entry[1]:
                    cached[uid] = entry[1].copy()
                else:
                    normalized_user_ids.add(uid)
                    cache.pop(uid, None)
                    cache[uid] = loading
            while len(cache) > _PRESENCE_CACHE_MAX_USERS:
                cache.popitem(last=False)
        if not normalized_user_ids:
            return cached
        result: dict[int, dict] = {}
        cacheable = True
        try:
            sessions = session_service.list_sessions_by_user_ids(normalized_user_ids, active_only=False)
        except Exception:
            cacheable = False
            sessions = []
        try:
            from backend.chat.realtime import get_chat_presence_snapshot, get_chat_socket_last_seen

            presence_snapshot = dict(get_chat_presence_snapshot(normalized_user_ids or None) or {})
        except Exception:
            cacheable = False
            presence_snapshot = {}
            get_chat_socket_last_seen = lambda _user_id: None  # type: ignore[assignment]
        connected_user_ids = {int(user_id) for user_id in presence_snapshot.keys() if int(user_id) > 0}

        for item in list(sessions or []):
            user_id = int(item.get("user_id", 0) or 0)
            if user_id <= 0:
                continue
            if normalized_user_ids and user_id not in normalized_user_ids:
                continue
            last_seen_at = _parse_dt(item.get("last_seen_at"))
            is_session_online = str(item.get("status") or "").strip().lower() == "active"
            current = result.get(user_id)
            if current is None:
                result[user_id] = {
                    "is_online": bool(
                        user_id in connected_user_ids
                        or (is_session_online and last_seen_at and (now - last_seen_at) <= CHAT_PRESENCE_ONLINE_WINDOW)
                    ),
                    "last_seen_at": max(filter(None, [last_seen_at, presence_snapshot.get(user_id)]), default=None),
                }
                continue

            current_last_seen = current.get("last_seen_at")
            if last_seen_at and (current_last_seen is None or last_seen_at > current_last_seen):
                current["last_seen_at"] = last_seen_at
            snapshot_last_seen = presence_snapshot.get(user_id)
            if snapshot_last_seen and (current.get("last_seen_at") is None or snapshot_last_seen > current.get("last_seen_at")):
                current["last_seen_at"] = snapshot_last_seen
            if user_id in connected_user_ids or (is_session_online and last_seen_at and (now - last_seen_at) <= CHAT_PRESENCE_ONLINE_WINDOW):
                current["is_online"] = True

        if normalized_user_ids:
            connected_user_ids = {int(item) for item in connected_user_ids if int(item) in normalized_user_ids}

        for user_id in connected_user_ids:
            result.setdefault(
                int(user_id),
                {
                    "is_online": True,
                    "last_seen_at": presence_snapshot.get(int(user_id)) or get_chat_socket_last_seen(int(user_id)),
                },
            )

        for user_id in normalized_user_ids:
            socket_last_seen = get_chat_socket_last_seen(user_id)
            if socket_last_seen is None:
                continue
            payload = result.setdefault(user_id, {"is_online": False, "last_seen_at": None})
            current_last_seen = payload.get("last_seen_at")
            if current_last_seen is None or socket_last_seen >= current_last_seen:
                payload["last_seen_at"] = socket_last_seen
                # A recent login must not resurrect a closed chat connection.
                payload["is_online"] = user_id in connected_user_ids

        presence_result = {
            user_id: self._service._build_presence_payload(
                is_online=bool(payload.get("is_online")),
                last_seen_at=payload.get("last_seen_at"),
                now=now,
            )
            for user_id, payload in result.items()
        }
        expires_at = now + timedelta(seconds=self._service._PRESENCE_CACHE_TTL_SEC)
        with self._service._cache_lock:
            for uid in normalized_user_ids:
                if cache.get(uid) is loading:
                    # A missing session is not a durable offline observation.
                    if cacheable and uid in presence_result:
                        cache[uid] = (expires_at, presence_result[uid].copy())
                    else:
                        cache.pop(uid)
        cached.update(presence_result)
        return cached

    def _build_presence_payload(
        self,
        *,
        is_online: bool,
        last_seen_at: Optional[datetime],
        now: Optional[datetime] = None,
    ) -> dict:
        now = now or _utc_now()
        if is_online:
            return {
                "is_online": True,
                "last_seen_at": _iso(last_seen_at),
                "status_text": "В сети",
            }

        if last_seen_at is None:
            return {
                "is_online": False,
                "last_seen_at": None,
                "status_text": "Не в сети",
            }

        delta_seconds = max(0, int((now - last_seen_at).total_seconds()))
        if delta_seconds < 60:
            status_text = "Был(а) только что"
        elif delta_seconds < 60 * 60:
            minutes = max(1, delta_seconds // 60)
            status_text = f"Был(а) {minutes} мин назад"
        else:
            local_dt = last_seen_at.astimezone()
            local_now = now.astimezone()
            if local_dt.date() == local_now.date():
                status_text = f"Сегодня в {local_dt.strftime('%H:%M')}"
            elif local_dt.date() == (local_now.date() - timedelta(days=1)):
                status_text = f"Вчера в {local_dt.strftime('%H:%M')}"
            else:
                status_text = local_dt.strftime("%d.%m.%Y %H:%M")
        return {
            "is_online": False,
            "last_seen_at": _iso(last_seen_at),
            "status_text": status_text,
        }

    def _build_message_read_receipts(
        self,
        *,
        message: ChatMessage,
        reader_user_ids: list[int],
        states_by_user_id: dict[int, ChatConversationUserState],
        reads_by_user_id: dict[int, ChatMessageRead],
    ) -> list[dict]:
        items = []
        for user_id in list(reader_user_ids or []):
            read_at = None
            exact_read = reads_by_user_id.get(int(user_id))
            if exact_read is not None and exact_read.read_at is not None:
                read_at = exact_read.read_at
            else:
                state = states_by_user_id.get(int(user_id))
                last_read_seq = int(getattr(state, "last_read_seq", 0) or 0)
                message_seq = int(getattr(message, "conversation_seq", 0) or 0)
                if last_read_seq > 0 and message_seq > 0 and last_read_seq >= message_seq:
                    read_at = getattr(state, "last_read_at", None)
                if read_at is not None:
                    items.append({"user_id": int(user_id), "read_at": read_at})
                    continue
                last_read_at = getattr(state, "last_read_at", None)
                if last_read_at is not None and last_read_at >= message.created_at:
                    read_at = last_read_at
            if read_at is None:
                continue
            items.append({"user_id": int(user_id), "read_at": read_at})
        items.sort(key=lambda item: item["read_at"])
        return items

    def _get_users_map(
        self,
        *,
        presence_map: Optional[dict[int, dict]] = None,
        user_ids: Optional[list[int] | set[int] | tuple[int, ...]] = None,
    ) -> dict[int, dict]:
        return {
            user_id: self._service._serialize_user(item, presence_map=presence_map)
            for user_id, item in self._load_directory_users(user_ids).items()
        }

    def get_group_summary_users(
        self, *, member_ids: list[int], presence_map: dict[int, dict], sender_id: int,
    ) -> dict[int, dict]:
        """Only the preview and last sender need profiles; other members contribute presence."""
        if not member_ids:
            return {}
        directory = self._load_directory_users(member_ids)
        users = {}
        # Match summarize_members order, skipping missing directory entries, not missing sessions.
        for uid in member_ids:
            item = directory.get(uid)
            if item is None:
                continue
            if len(users) < CHAT_MEMBER_PREVIEW_LIMIT or uid == sender_id:
                users[uid] = self._service._serialize_user(item, presence_map=presence_map)
            else:
                users[uid] = {"presence": presence_map.get(uid)}
        return users

    def _load_directory_users(
        self, user_ids: Optional[list[int] | set[int] | tuple[int, ...]],
    ) -> dict[int, dict]:
        normalized_user_ids = {
            int(item)
            for item in list(user_ids or [])
            if int(item) > 0
        }
        cache_key_extra = ",".join(str(i) for i in sorted(normalized_user_ids)) if normalized_user_ids else "__all__"
        cached_users = self._service._cache_get(user_id=0, bucket="users_map", extra=cache_key_extra)
        if cached_users is not None:
            return cached_users
        raw_users: dict[int, dict] = {}
        source_users = (
            user_service.get_users_map_by_ids(normalized_user_ids).values()
            if normalized_user_ids
            else user_service.list_users()
        )
        for item in source_users:
            user_id = int(item.get("id", 0) or 0)
            if user_id <= 0:
                continue
            if normalized_user_ids and user_id not in normalized_user_ids:
                continue
            raw_users[user_id] = dict(item)
        self._service._cache_set(user_id=0, bucket="users_map", extra=cache_key_extra, value=raw_users, ttl_sec=self._service._USERS_CACHE_TTL_SEC)
        return raw_users

    def _serialize_user(self, item: dict, *, presence_map: Optional[dict[int, dict]] = None) -> dict:
        user_id = int(item.get("id", 0) or 0)
        work_profile = self._work_profile_resolver.resolve_user(item) or {}
        department = _normalize_text(work_profile.get("department")) or _normalize_text(item.get("department"))
        job_title = _normalize_text(work_profile.get("job_title")) or _normalize_text(item.get("job_title"))
        city = _normalize_text(work_profile.get("city"))
        corporate_email = _normalize_text(work_profile.get("corporate_email"))
        corporate_phone = _normalize_text(work_profile.get("corporate_phone"))
        work_profile_source = "zup" if work_profile else ("hub" if department or job_title else None)
        return {
            "id": user_id,
            "username": _normalize_text(item.get("username")),
            "full_name": _normalize_text(item.get("full_name")) or None,
            "department": department or None,
            "job_title": job_title or None,
            "city": city or None,
            "corporate_email": corporate_email or None,
            "corporate_phone": corporate_phone or None,
            "work_profile_source": work_profile_source,
            "work_profile_updated_at": _normalize_text(work_profile.get("updated_at")) or None,
            "role": _normalize_text(item.get("role")) or "viewer",
            "is_active": bool(item.get("is_active", True)),
            "avatar_url": (_normalize_text(item.get("avatar_url")) or None),
            "presence": dict((presence_map or {}).get(user_id) or self._service._build_presence_payload(is_online=False, last_seen_at=None)),
        }

    def _mask_database_url(self, value: str) -> str:
        text = _normalize_text(value)
        if not text:
            return ""
        if "@" not in text:
            return text
        prefix, suffix = text.rsplit("@", 1)
        if "://" in prefix:
            scheme, remainder = prefix.split("://", 1)
            if ":" in remainder:
                user_part, _password = remainder.split(":", 1)
                return f"{scheme}://{user_part}:***@{suffix}"
        return f"***@{suffix}"
