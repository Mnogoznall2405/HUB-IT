"""Read-side thread/message queries extracted from ChatService."""
from __future__ import annotations

from typing import TYPE_CHECKING, Any, Optional

from sqlalchemy import Integer, and_, any_, func, literal, or_, select
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import aliased

from backend.chat.chat_formatting import _display_user_name, _iso, _strip_markdown_preview, _truncate_text
from backend.chat.chat_read_cache_redis import chat_read_cache_redis
from backend.chat.db import chat_read_session as chat_session
from backend.chat.folder_unread import conversation_search_title
from backend.chat.models import (
    ChatConversation,
    ChatConversationUserState,
    ChatMember,
    ChatMessage,
    ChatMessageAttachment,
    ChatMessageRead,
    ChatMessageReaction,
    ChatPollVote,
)
from backend.chat.utils import normalize_text as _normalize_text

# Message types offered by the in-conversation search filter ("link": a body with http(s)://).
SEARCH_KINDS = ("image", "video", "file", "audio", "link")


def _user_filter(session, column, ids):
    if session.get_bind().dialect.name == "postgresql":
        return column == any_(literal(ids, ARRAY(Integer)))
    return column.in_(ids)


def _parse_search_moment(value: Optional[str]):
    """An ISO date or date-time of a search filter as an aware UTC datetime (None when absent)."""
    from datetime import datetime, timezone

    text = _normalize_text(value)
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("Некорректная дата в фильтре поиска") from exc
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)

if TYPE_CHECKING:
    from backend.chat.service import ChatService


class ChatThreadReadStore:
    def __init__(self, service: "ChatService") -> None:
        self._service = service

    @staticmethod
    def poll_votes(session, message_ids: list[str]) -> dict[str, dict[int, int]]:
        votes: dict[str, dict[int, int]] = {}
        if message_ids:
            for mid, uid, index in session.execute(
                select(ChatPollVote.message_id, ChatPollVote.user_id, ChatPollVote.option_index)
                .where(ChatPollVote.message_id.in_(message_ids))
            ):
                votes.setdefault(mid, {})[int(uid)] = int(index)
        return votes

    @staticmethod
    def reactions_for_messages(session, message_ids: list[str]) -> dict[str, list[dict]]:
        grouped: dict[str, dict[str, list[int]]] = {}
        if message_ids:
            for mid, emoji, uid in session.execute(
                select(ChatMessageReaction.message_id, ChatMessageReaction.emoji, ChatMessageReaction.user_id)
                .where(ChatMessageReaction.message_id.in_(message_ids))
            ):
                grouped.setdefault(mid, {}).setdefault(emoji, []).append(int(uid))
        return {
            mid: [{"emoji": emoji, "user_ids": ids, "count": len(ids)} for emoji, ids in by_emoji.items()]
            for mid, by_emoji in grouped.items()
        }

    def _refresh_cached_thread(self, session, cached, conversation_id, user_id, *, lightweight, bootstrap):
        # A different worker may have changed votes, closed a poll or toggled a
        # reaction. Keep the cached rows immutable and read only live fields.
        self._service._require_membership(
            session=session, conversation_id=conversation_id, current_user_id=user_id,
        )
        items = cached["items"]
        ids = [item["id"] for item in items if not item.get("is_deleted")]
        shared = self._service._cache.shared_thread_writers
        poll_ids = [
            item["id"] for item in items if item.get("kind") == "poll" and not item.get("is_deleted")
        ] if shared else []
        bodies = {}
        if poll_ids:
            bodies = dict(session.execute(
                select(ChatMessage.id, ChatMessage.body).where(
                    ChatMessage.conversation_id == conversation_id, ChatMessage.id.in_(poll_ids),
                    ChatMessage.is_deleted.is_(False),
                )
            ).all())
            if len(bodies) != len(poll_ids):
                return None  # The cached poll was deleted; reload the window.
        votes = self.poll_votes(session, poll_ids)
        reactions = self.reactions_for_messages(session, ids) if shared and not lightweight else None
        cards = self._service._batch_action_cards_for_messages(session=session, message_ids=ids) if bootstrap else {}
        refreshed = []
        for item in items:
            mid = item["id"]
            row = dict(item)
            if bootstrap:
                row["action_card"] = cards.get(mid)
            if reactions is not None:
                row["reactions"] = reactions.get(mid, [])
            if mid in bodies:
                row["body"] = bodies[mid]
                row["poll"] = self._service._build_poll_payload(
                    message_id=mid, current_user_id=user_id, body=bodies[mid], votes_by_user=votes.get(mid, {}),
                )
            refreshed.append(row)
        return {**cached, "items": refreshed}

    def get_message(
        self,
        *,
        current_user_id: int,
        message_id: str,
    ) -> dict:
        normalized_message_id = _normalize_text(message_id)
        if not normalized_message_id:
            raise ValueError("message_id is required")

        with chat_session() as session:
            message = session.get(ChatMessage, normalized_message_id)
            if message is None:
                raise LookupError("Message not found")
            conversation = self._service._require_membership(
                session=session,
                conversation_id=message.conversation_id,
                current_user_id=int(current_user_id),
            )
            members = list(
                session.execute(
                    select(ChatMember).where(
                        ChatMember.conversation_id == conversation.id,
                        ChatMember.left_at.is_(None),
                    )
                ).scalars()
            )
            member_ids = [int(item.user_id) for item in members if int(item.user_id) > 0]
            states = list(
                session.execute(
                    select(ChatConversationUserState).where(
                        ChatConversationUserState.conversation_id == conversation.id,
                        ChatConversationUserState.user_id.in_(member_ids),
                    )
                ).scalars()
            ) if member_ids else []
            read_rows = list(
                session.execute(
                    select(ChatMessageRead).where(
                        ChatMessageRead.conversation_id == conversation.id,
                        ChatMessageRead.message_id == message.id,
                        ChatMessageRead.user_id.in_(member_ids),
                    )
                ).scalars()
            ) if member_ids else []
            attachments_by_message = self._service._list_attachments_by_message(
                session=session,
                message_ids=[message.id],
            )
            reads_by_message_id: dict[str, list[ChatMessageRead]] = {}
            for item in read_rows:
                reads_by_message_id.setdefault(item.message_id, []).append(item)
            participant_ids = {int(item) for item in member_ids if int(item) > 0}
            presence_map = self._service._get_presence_map(user_ids=participant_ids)
            users_by_id = self._service._get_users_map(presence_map=presence_map, user_ids=participant_ids)
            reply_previews = self._service._build_reply_previews(
                session=session,
                reply_to_message_ids=[getattr(message, "reply_to_message_id", None)],
                users_by_id=users_by_id,
            )
            forward_previews = self._service._build_forward_previews(
                session=session,
                forward_from_message_ids=[getattr(message, "forward_from_message_id", None)],
                users_by_id=users_by_id,
            )
            return self._service._serialize_message(
                conversation_kind=conversation.kind,
                message=message,
                current_user_id=int(current_user_id),
                users_by_id=users_by_id,
                member_ids=member_ids,
                states_by_user_id={int(item.user_id): item for item in states},
                reads_by_message_id=reads_by_message_id,
                reply_previews=reply_previews,
                forward_previews=forward_previews,
                attachments=attachments_by_message.get(message.id, []),
            )

    def get_messages_for_users(
        self,
        *,
        message_id: str,
        user_ids: list[int],
    ) -> dict[int, dict]:
        """Get the same message serialized for multiple users (batch optimization)."""
        normalized_message_id = _normalize_text(message_id)
        if not normalized_message_id:
            raise ValueError("message_id is required")
        if not user_ids:
            return {}

        results: dict[int, dict] = {}

        with chat_session() as session:
            message = session.get(ChatMessage, normalized_message_id)
            if message is None:
                raise LookupError("Message not found")

            # Get conversation and verify all users are members
            conversation = session.execute(
                select(ChatConversation).where(ChatConversation.id == message.conversation_id)
            ).scalar_one_or_none()
            if conversation is None:
                raise LookupError("Conversation not found")

            members = session.execute(
                select(ChatMember.user_id).where(
                    ChatMember.conversation_id == conversation.id,
                    _user_filter(session, ChatMember.user_id, [int(uid) for uid in user_ids]),
                    ChatMember.left_at.is_(None),
                )
            ).scalars()
            valid_member_ids = sorted({int(uid) for uid in members if int(uid) > 0})
            if not valid_member_ids:
                return {}

            attachments_by_message = self._service._list_attachments_by_message(
                session=session,
                message_ids=[message.id],
            )
            payload_user_ids = self._service._collect_message_payload_user_ids(
                session=session,
                message=message,
                current_user_id=int(getattr(message, "sender_user_id", 0) or 0),
            )
            users_by_id = None
            reply_previews = {}
            forward_previews = {}
            if message.reply_to_message_id or message.forward_from_message_id:
                presence_map = self._service._get_presence_map(user_ids=payload_user_ids)
                users_by_id = self._service._get_users_map(presence_map=presence_map, user_ids=payload_user_ids)
                reply_previews = self._service._build_reply_previews(
                    session=session, reply_to_message_ids=[message.reply_to_message_id], users_by_id=users_by_id,
                )
                forward_previews = self._service._build_forward_previews(
                    session=session, forward_from_message_ids=[message.forward_from_message_id], users_by_id=users_by_id,
                )
            attachments = attachments_by_message.get(message.id, [])

            sender_user_id = int(getattr(message, "sender_user_id", 0) or 0)
            has_sender_view = sender_user_id in valid_member_ids
            recipient_view_user_ids = [
                int(user_id)
                for user_id in valid_member_ids
                if int(user_id) != sender_user_id
            ]
            votes = self.poll_votes(session, [message.id]) if message.kind == "poll" and not message.is_deleted else {}
            # An update replaces the complete row, including its reactions.
            # New text sends must not pay for an extra lookup.
            reactions = {}
            if not message.is_deleted and (message.kind == "poll" or message.edited_at is not None):
                reactions = self.reactions_for_messages(session, [message.id])

            if has_sender_view:
                # A cursor without a timestamp cannot contribute a receipt.
                # Exact per-message reads are independent and still checked below.
                states = session.execute(
                    select(
                        ChatConversationUserState.user_id,
                        ChatConversationUserState.last_read_seq,
                        ChatConversationUserState.last_read_at,
                    ).where(
                        ChatConversationUserState.conversation_id == conversation.id,
                        _user_filter(session, ChatConversationUserState.user_id, valid_member_ids),
                        ChatConversationUserState.last_read_at.is_not(None),
                    )
                ).all()
                read_rows = list(
                    session.execute(
                        select(ChatMessageRead).where(
                            ChatMessageRead.conversation_id == conversation.id,
                            ChatMessageRead.message_id == message.id,
                            _user_filter(session, ChatMessageRead.user_id, valid_member_ids),
                        )
                    ).scalars()
                )
                reads_by_message_id: dict[str, list[ChatMessageRead]] = {}
                for item in read_rows:
                    reads_by_message_id.setdefault(item.message_id, []).append(item)
        # Release the chat connection before directory and action-card I/O.
        # One card snapshot per fan-out, never cached across calls.
        if users_by_id is None:
            presence_map = self._service._get_presence_map(user_ids=payload_user_ids)
            users_by_id = self._service._get_users_map(presence_map=presence_map, user_ids=payload_user_ids)
        card = None if message.is_deleted else self._service._get_message_action_card(message_id=message.id)
        action_cards = {message.id: card} if card else {}
        if has_sender_view:
            sender_payload = self._service._serialize_message(
                conversation_kind=conversation.kind,
                message=message,
                current_user_id=sender_user_id,
                users_by_id=users_by_id,
                member_ids=valid_member_ids,
                states_by_user_id={int(item.user_id): item for item in states},
                reads_by_message_id=reads_by_message_id,
                reply_previews=reply_previews,
                forward_previews=forward_previews,
                attachments=attachments,
                poll_votes_by_message_id=votes,
                reactions_by_message_id=reactions,
                action_cards_by_message_id=action_cards,
            )
            results[sender_user_id] = sender_payload

        if recipient_view_user_ids:
            recipient_payload = self._service._serialize_message(
                conversation_kind=conversation.kind,
                message=message,
                current_user_id=int(recipient_view_user_ids[0]),
                users_by_id=users_by_id,
                member_ids=valid_member_ids,
                states_by_user_id={},
                reads_by_message_id={},
                reply_previews=reply_previews,
                forward_previews=forward_previews,
                attachments=attachments,
                poll_votes_by_message_id=votes,
                reactions_by_message_id=reactions,
                action_cards_by_message_id=action_cards,
            )
            # The publisher batches identical objects. Share only between
            # recipients with the same choice, never the author's receipts.
            poll = recipient_payload.get("poll")
            choices = votes.get(message.id, {})
            views = {}
            for user_id in recipient_view_user_ids:
                if not poll:
                    results[user_id] = recipient_payload
                    continue
                choice = choices.get(user_id)
                if choice not in views:
                    views[choice] = {**recipient_payload, "poll": {**poll, "my_option_index": choice}}
                results[user_id] = views[choice]

        return results

    def get_messages(
        self,
        *,
        current_user_id: int,
        conversation_id: str,
        before_message_id: Optional[str] = None,
        after_message_id: Optional[str] = None,
        limit: int = 100,
    ) -> dict:
        normalized_conversation_id = _normalize_text(conversation_id)
        normalized_before = _normalize_text(before_message_id)
        normalized_after = _normalize_text(after_message_id)
        if normalized_before and normalized_after:
            raise ValueError("before_message_id and after_message_id cannot be used together")
        page_size = max(1, min(int(limit), 200))
        latest_cache_extra = f"{normalized_conversation_id}|{page_size}"
        cache = self._service._cache
        revision = cache.thread_revision

        if normalized_conversation_id and not normalized_before and not normalized_after:
            cached = self._service._cache_get(
                user_id=int(current_user_id),
                bucket="thread_latest",
                extra=latest_cache_extra,
            )
            if cached is not None and cache.shared_thread_writers:
                with chat_session() as session:
                    cached = self._refresh_cached_thread(
                        session, cached, normalized_conversation_id, int(current_user_id),
                        lightweight=False, bootstrap=False,
                    )
            if cached is not None:
                self._service._set_request_meta(
                    route="messages",
                    cache_hit=True,
                    conversation_id=normalized_conversation_id,
                    limit=page_size,
                    direction="latest",
                    before_message_id=None,
                    after_message_id=None,
                    cursor_invalid=bool((cached or {}).get("cursor_invalid")),
                    items_count=len(list((cached or {}).get("items") or [])),
                )
                return cached

        # Fill-after-invalidate guard: capture the epoch before the DB read;
        # _cache_set drops the value if a cross-node invalidation landed mid-read.
        latest_epoch = (
            self._service._conversation_cache_epoch(normalized_conversation_id)
            if normalized_conversation_id and not normalized_before and not normalized_after
            else None
        )
        latest_redis_epoch = (
            chat_read_cache_redis.get_conversation_epoch(normalized_conversation_id)
            if latest_epoch is not None
            else 0
        )
        with chat_session() as session:
            conversation = self._service._require_membership(
                session=session,
                conversation_id=normalized_conversation_id,
                current_user_id=int(current_user_id),
            )
            anchor = None
            direction = "latest"
            query = None
            if normalized_before:
                direction = "before"
                anchor = session.get(ChatMessage, normalized_before)
                if anchor is None or anchor.conversation_id != conversation.id:
                    payload = self._service._serialize_thread_messages_payload(
                        session=session,
                        conversation=conversation,
                        current_user_id=int(current_user_id),
                        messages=[],
                        has_older=False,
                        has_newer=False,
                    )
                    payload["cursor_invalid"] = True
                    self._service._set_request_meta(
                        route="messages",
                        cache_hit=False,
                        conversation_id=conversation.id,
                        limit=page_size,
                        direction=direction,
                        before_message_id=normalized_before or None,
                        after_message_id=None,
                        cursor_invalid=True,
                        items_count=0,
                    )
                    return payload
                query = (
                    select(ChatMessage)
                    .where(ChatMessage.conversation_id == conversation.id)
                    .order_by(*self._service._message_order_desc())
                    .limit(page_size + 1)
                )
                query = query.where(self._service._message_before_anchor_condition(anchor=anchor))
            elif normalized_after:
                direction = "after"
                anchor = session.get(ChatMessage, normalized_after)
                if anchor is None or anchor.conversation_id != conversation.id:
                    payload = self._service._serialize_thread_messages_payload(
                        session=session,
                        conversation=conversation,
                        current_user_id=int(current_user_id),
                        messages=[],
                        has_older=False,
                        has_newer=False,
                    )
                    payload["cursor_invalid"] = True
                    self._service._set_request_meta(
                        route="messages",
                        cache_hit=False,
                        conversation_id=conversation.id,
                        limit=page_size,
                        direction=direction,
                        before_message_id=None,
                        after_message_id=normalized_after or None,
                        cursor_invalid=True,
                        items_count=0,
                    )
                    return payload
                query = (
                    select(ChatMessage)
                    .where(ChatMessage.conversation_id == conversation.id)
                    .order_by(*self._service._message_order_asc())
                    .limit(page_size + 1)
                )
                query = query.where(self._service._message_after_anchor_condition(anchor=anchor))
            else:
                query = (
                    select(ChatMessage)
                    .where(ChatMessage.conversation_id == conversation.id)
                    .order_by(*self._service._message_order_desc())
                    .limit(page_size + 1)
                )

            raw_messages = list(session.execute(query).scalars())
            if direction == "after":
                messages = raw_messages[:page_size]
            else:
                messages = list(reversed(raw_messages[:page_size]))

            has_older = False
            has_newer = False
            if direction == "latest":
                has_older = len(raw_messages) > page_size
            elif direction == "before":
                has_older = len(raw_messages) > page_size
                has_newer = bool(anchor) or self._service._has_message_after(
                    session=session,
                    conversation_id=conversation.id,
                    anchor=messages[-1] if messages else None,
                )
            else:
                has_newer = len(raw_messages) > page_size
                has_older = bool(anchor) or self._service._has_message_before(
                    session=session,
                    conversation_id=conversation.id,
                    anchor=messages[0] if messages else None,
                )

            if messages:
                if not has_older:
                    has_older = self._service._has_message_before(
                        session=session,
                        conversation_id=conversation.id,
                        anchor=messages[0],
                    )
                if not has_newer:
                    has_newer = self._service._has_message_after(
                        session=session,
                        conversation_id=conversation.id,
                        anchor=messages[-1],
                    )

            payload = self._service._serialize_thread_messages_payload(
                session=session,
                conversation=conversation,
                current_user_id=int(current_user_id),
                messages=messages,
                has_older=has_older,
                has_newer=has_newer,
            )
            if direction == "latest":
                cache._cache_set(
                    thread_revision=revision,
                    user_id=int(current_user_id),
                    bucket="thread_latest",
                    extra=latest_cache_extra,
                    value=payload,
                    epoch_check=(
                        (normalized_conversation_id, int(latest_epoch))
                        if latest_epoch is not None
                        else None
                    ),
                    redis_epoch_check=(
                        (normalized_conversation_id, int(latest_redis_epoch))
                        if latest_epoch is not None
                        else None
                    ),
                )
            self._service._set_request_meta(
                route="messages",
                cache_hit=False,
                conversation_id=conversation.id,
                limit=page_size,
                direction=direction,
                before_message_id=normalized_before or None,
                after_message_id=normalized_after or None,
                cursor_invalid=bool(payload.get("cursor_invalid")),
                items_count=len(payload["items"]),
            )
            return payload

    def get_thread_bootstrap(
        self,
        *,
        current_user_id: int,
        conversation_id: str,
        focus_message_id: Optional[str] = None,
        limit: int = 40,
        lightweight: bool = True,
    ) -> dict[str, Any]:
        normalized_conversation_id = _normalize_text(conversation_id)
        normalized_focus_message_id = _normalize_text(focus_message_id)
        page_size = max(1, min(int(limit), 100))
        lightweight_flag = "1" if bool(lightweight) else "0"
        cache = self._service._cache
        revision = cache.thread_revision
        bootstrap_cache_extra = (
            f"{normalized_conversation_id}|{page_size}|lw:{lightweight_flag}|focus:{normalized_focus_message_id}"
            if normalized_focus_message_id
            else f"{normalized_conversation_id}|{page_size}|lw:{lightweight_flag}"
        )
        cached = self._service._cache_get(
            user_id=int(current_user_id),
            bucket="thread_bootstrap",
            extra=bootstrap_cache_extra,
        )
        if cached is not None:
            with chat_session() as session:
                cached = self._refresh_cached_thread(
                    session, cached, normalized_conversation_id, int(current_user_id),
                    lightweight=lightweight, bootstrap=True,
                )
        if cached is not None:
            self._service._set_request_meta(
                route="thread_bootstrap",
                cache_hit=True,
                conversation_id=normalized_conversation_id,
                limit=page_size,
                items_count=len(list((cached or {}).get("items") or [])),
                initial_anchor_mode=_normalize_text((cached or {}).get("initial_anchor_mode")) or "bottom",
            )
            return cached

        # Fill-after-invalidate guard: see get_messages (latest path).
        bootstrap_epoch = self._service._conversation_cache_epoch(normalized_conversation_id)
        bootstrap_redis_epoch = chat_read_cache_redis.get_conversation_epoch(normalized_conversation_id)
        with chat_session() as session:
            conversation = self._service._require_membership(
                session=session,
                conversation_id=normalized_conversation_id,
                current_user_id=int(current_user_id),
            )
            initial_anchor_mode = "bottom"
            initial_anchor_message_id = None
            messages: list[ChatMessage] = []
            has_older = False
            has_newer = False

            focus_anchor = (
                session.get(ChatMessage, normalized_focus_message_id)
                if normalized_focus_message_id
                else None
            )
            anchor_message = (
                focus_anchor
                if focus_anchor is not None and focus_anchor.conversation_id == conversation.id
                else None
            )
            anchor_is_first_unread = False
            if anchor_message is None and not normalized_focus_message_id:
                # R14: without an explicit focus, open on the viewer's first unread
                # message; falls back to bottom when nothing is unread.
                viewer_state_row = session.execute(
                    select(ChatConversationUserState).where(
                        ChatConversationUserState.conversation_id == conversation.id,
                        ChatConversationUserState.user_id == int(current_user_id),
                    )
                ).scalar_one_or_none()
                viewer_unread_count = int(getattr(viewer_state_row, "unread_count", 0) or 0)
                viewer_last_read_seq = int(getattr(viewer_state_row, "last_read_seq", 0) or 0)
                # R24: the first_unread anchor requires a real unread backlog and
                # a known read boundary; a member added to an old conversation
                # has neither and must land at the bottom.
                viewer_read_boundary_known = viewer_last_read_seq > 0 or bool(
                    _normalize_text(getattr(viewer_state_row, "last_read_message_id", None))
                )
                first_unread = (
                    self._service._find_first_unread_message(
                        session=session,
                        conversation_id=conversation.id,
                        current_user_id=int(current_user_id),
                        viewer_last_read_message_id=getattr(viewer_state_row, "last_read_message_id", None),
                        viewer_last_read_seq=viewer_last_read_seq,
                    )
                    if viewer_unread_count > 0 and viewer_read_boundary_known
                    else None
                )
                if first_unread is not None:
                    anchor_message = first_unread
                    anchor_is_first_unread = True
            if anchor_message is not None:
                initial_anchor_mode = "first_unread" if anchor_is_first_unread else "message"
                initial_anchor_message_id = anchor_message.id
                older_limit = min(max(0, page_size - 1), max(0, (page_size - 1) // 2))
                newer_limit = max(1, page_size - older_limit)
                older_raw = list(
                    session.execute(
                        select(ChatMessage)
                        .where(
                            ChatMessage.conversation_id == conversation.id,
                            self._service._message_before_anchor_condition(anchor=anchor_message),
                        )
                        .order_by(*self._service._message_order_desc())
                        .limit(older_limit + 1)
                    ).scalars()
                )
                anchor_seq = int(getattr(anchor_message, "conversation_seq", 0) or 0)
                # Positive sequences are unique per conversation. A single range can
                # start at the anchor instead of scanning from the first message.
                at_or_after = (
                    ChatMessage.conversation_seq >= anchor_seq
                    if anchor_seq > 0
                    else or_(
                        ChatMessage.id == anchor_message.id,
                        self._service._message_after_anchor_condition(anchor=anchor_message),
                    )
                )
                newer_raw = list(
                    session.execute(
                        select(ChatMessage)
                        .where(
                            ChatMessage.conversation_id == conversation.id,
                            at_or_after,
                        )
                        .order_by(*self._service._message_order_asc())
                        .limit(newer_limit + 1)
                    ).scalars()
                )
                older_messages = list(reversed(older_raw[:older_limit]))
                newer_messages = newer_raw[:newer_limit]
                messages = [*older_messages, *newer_messages]
                has_older = bool(len(older_raw) > older_limit or (
                    messages and self._service._has_message_before(
                        session=session,
                        conversation_id=conversation.id,
                        anchor=messages[0],
                    )
                ))
                has_newer = bool(len(newer_raw) > newer_limit or (
                    messages and self._service._has_message_after(
                        session=session,
                        conversation_id=conversation.id,
                        anchor=messages[-1],
                    )
                ))
            else:
                latest_raw = list(
                    session.execute(
                        select(ChatMessage)
                        .where(ChatMessage.conversation_id == conversation.id)
                        .order_by(*self._service._message_order_desc())
                        .limit(page_size + 1)
                    ).scalars()
                )
                messages = list(reversed(latest_raw[:page_size]))
                has_older = len(latest_raw) > page_size
                has_newer = False

            payload = self._service._serialize_thread_messages_payload(
                session=session,
                conversation=conversation,
                current_user_id=int(current_user_id),
                messages=messages,
                has_older=has_older,
                has_newer=has_newer,
                lightweight=bool(lightweight),
            )
            payload["initial_anchor_mode"] = initial_anchor_mode
            payload["initial_anchor_message_id"] = initial_anchor_message_id
            payload["pinned_message_id"] = _normalize_text(getattr(conversation, "pinned_message_id", None)) or None
            payload["pinned_messages"] = self._service._serialize_pinned_message_previews(
                session,
                conversation,
            )
            payload["pinned_message"] = payload["pinned_messages"][0] if payload["pinned_messages"] else None
            cache._cache_set(
                thread_revision=revision,
                user_id=int(current_user_id),
                bucket="thread_bootstrap",
                extra=bootstrap_cache_extra,
                value=payload,
                epoch_check=(normalized_conversation_id, int(bootstrap_epoch)),
                redis_epoch_check=(normalized_conversation_id, int(bootstrap_redis_epoch)),
            )
            self._service._set_request_meta(
                route="thread_bootstrap",
                cache_hit=False,
                conversation_id=conversation.id,
                limit=page_size,
                items_count=len(payload["items"]),
                initial_anchor_mode=initial_anchor_mode,
            )
            return payload

    @staticmethod
    def _thread_receipt_data(
        session, conversation_id: str, current_user_id: int, messages: list[ChatMessage], *, include_viewer: bool = False,
    ):
        # Only authors see receipts. A full page still needs the viewer's read cursor
        # even when every message on that page belongs to somebody else.
        own_ids = [message.id for message in messages if message.sender_user_id == current_user_id]
        if not own_ids and not include_viewer:
            return [], {}, {}
        # Keep active members without a cursor. Only the viewer cursor is
        # needed for an incoming-only page, even in a very large group.
        state = ChatConversationUserState
        conditions = [
            state.conversation_id == ChatMember.conversation_id,
            state.user_id == ChatMember.user_id,
        ]
        if not own_ids:
            conditions.append(state.user_id == current_user_id)
        rows = session.execute(
            select(ChatMember.user_id, state)
            .select_from(ChatMember)
            .outerjoin(state, and_(*conditions))
            .where(
                ChatMember.conversation_id == conversation_id,
                ChatMember.left_at.is_(None),
                ChatMember.user_id > 0,
            )
        )
        member_ids = []
        states_by_user_id = {}
        for uid, cursor in rows:
            member_ids.append(uid)
            if cursor is not None:
                states_by_user_id[uid] = cursor
        reads_by_message_id = {}
        if own_ids and member_ids:
            # A page can have thousands of exact receipts. No identity-map entries
            # are needed for these read-only message/user/time triples.
            reads = session.execute(
                select(ChatMessageRead.message_id, ChatMessageRead.user_id, ChatMessageRead.read_at).where(
                    ChatMessageRead.conversation_id == conversation_id,
                    ChatMessageRead.message_id.in_(own_ids),
                    ChatMessageRead.user_id.in_(member_ids),
                )
            )
            for item in reads:
                reads_by_message_id.setdefault(item.message_id, []).append(item)
        return member_ids, states_by_user_id, reads_by_message_id

    def hydrate_thread_messages(
        self,
        *,
        current_user_id: int,
        conversation_id: str,
        message_ids: list[str],
    ) -> dict[str, Any]:
        normalized_conversation_id = _normalize_text(conversation_id)
        normalized_ids = [
            _normalize_text(item)
            for item in list(message_ids or [])
            if _normalize_text(item)
        ]
        normalized_ids = list(dict.fromkeys(normalized_ids))[:50]
        if not normalized_conversation_id or not normalized_ids:
            return {"items": []}

        with chat_session() as session:
            conversation = self._service._require_membership(
                session=session,
                conversation_id=normalized_conversation_id,
                current_user_id=int(current_user_id),
            )
            # Bound the inner lookup by unique primary keys. Otherwise a reusable
            # PostgreSQL plan can scan the entire thread for a handful of ids.
            candidates = select(
                ChatMessage.id, ChatMessage.conversation_id, ChatMessage.sender_user_id,
                ChatMessage.is_deleted, ChatMessage.created_at, ChatMessage.conversation_seq,
            ).where(ChatMessage.id.in_(normalized_ids)).limit(len(normalized_ids)).subquery()
            candidate = aliased(ChatMessage, candidates)
            messages = list(session.scalars(
                select(candidate).where(candidate.conversation_id == conversation.id)
            ))
            if not messages:
                self._service._set_request_meta(
                    route="thread_hydrate",
                    cache_hit=False,
                    conversation_id=conversation.id,
                    items_count=0,
                )
                return {"items": []}

            member_ids, states_by_user_id, reads_by_message_id = self._thread_receipt_data(
                session, conversation.id, int(current_user_id), messages,
            )
            reader_user_ids = [user_id for user_id in member_ids if user_id != int(current_user_id)]

            reactions_by_message_id = self.reactions_for_messages(session, [item.id for item in messages])

            action_cards = self._service._batch_action_cards_for_messages(
                session=session, message_ids=[item.id for item in messages if not item.is_deleted],
            )
            items: list[dict[str, Any]] = []
            for message in messages:
                is_own = int(message.sender_user_id) == int(current_user_id)
                read_by_count = 0
                if is_own:
                    read_by_count = len(self._service._build_message_read_receipts(
                        message=message,
                        reader_user_ids=reader_user_ids,
                        states_by_user_id=states_by_user_id,
                        reads_by_user_id={item.user_id: item for item in reads_by_message_id.get(message.id, [])},
                    ))
                action_card = None if message.is_deleted else action_cards.get(message.id)
                items.append(
                    {
                        "message_id": message.id,
                        "read_by_count": read_by_count,
                        "delivery_status": (
                            ("read" if read_by_count > 0 else "sent") if is_own else None
                        ),
                        "reactions": list(reactions_by_message_id.get(message.id, [])),
                        "action_card": action_card,
                        # Navigation hint for card-less push links, never an authorization signal.
                        "is_ai_run_reply": (
                            conversation.kind == "ai" and not is_own and not message.is_deleted
                            and action_card is None and (message.client_message_id or "").startswith("ai-run:")
                        ),
                    }
                )

            self._service._set_request_meta(
                route="thread_hydrate",
                cache_hit=False,
                conversation_id=conversation.id,
                items_count=len(items),
            )
            return {"items": items}

    def _search_match(self, conversation_id: str, text: str, attachment_kind: str):
        attachment = select(1).where(ChatMessageAttachment.message_id == ChatMessage.id)
        if attachment_kind:
            attachment = self._service._apply_attachment_kind_filter(query=attachment, kind=attachment_kind)
            if not text:
                return attachment.exists()
        body_matches = func.lower(ChatMessage.body).contains(text)
        if attachment_kind:
            # A caption matches the whole album; a filename must match the same file as the kind.
            body_matches = and_(body_matches, attachment.exists())
        # Keep filename lookup independent of the body, so PostgreSQL can hash it once.
        names = attachment.where(
            ChatMessageAttachment.conversation_id == conversation_id,
            func.lower(ChatMessageAttachment.file_name).contains(text),
        )
        return or_(body_matches, names.exists())

    def search_messages(
        self,
        *,
        current_user_id: int,
        conversation_id: str,
        q: str,
        limit: int = 20,
        before_message_id: Optional[str] = None,
        sender_user_id: Optional[int] = None,
        created_from: Optional[str] = None,
        created_to: Optional[str] = None,
        kind: Optional[str] = None,
    ) -> dict:
        normalized_conversation_id = _normalize_text(conversation_id)
        normalized_query = _normalize_text(q).lower()
        normalized_before = _normalize_text(before_message_id)
        page_size = max(1, min(int(limit), 100))
        normalized_kind = _normalize_text(kind).lower()
        if normalized_kind and normalized_kind not in SEARCH_KINDS:
            raise ValueError("Недопустимый тип сообщений для поиска")
        sender_filter = int(sender_user_id) if sender_user_id else 0
        from_dt = _parse_search_moment(created_from)
        to_dt = _parse_search_moment(created_to)
        has_filters = bool(sender_filter or from_dt or to_dt or normalized_kind)
        # Filters alone (a person, a period, a type) are a search too: no text is required then.
        if not normalized_query and not has_filters:
            return {"items": [], "has_more": False}

        with chat_session() as session:
            conversation = self._service._require_membership(
                session=session,
                conversation_id=normalized_conversation_id,
                current_user_id=int(current_user_id),
            )
            anchor_message = None
            if normalized_before:
                anchor = session.get(ChatMessage, normalized_before)
                if anchor and anchor.conversation_id == conversation.id:
                    anchor_message = anchor

            search_query = select(ChatMessage).where(
                ChatMessage.conversation_id == conversation.id,
                ChatMessage.is_deleted.is_(False),
            )
            attachment_kind = normalized_kind if normalized_kind != "link" else ""
            if normalized_query or attachment_kind:
                search_query = search_query.where(self._search_match(conversation.id, normalized_query, attachment_kind))
            if sender_filter:
                search_query = search_query.where(ChatMessage.sender_user_id == sender_filter)
            if from_dt is not None:
                search_query = search_query.where(ChatMessage.created_at >= from_dt)
            if to_dt is not None:
                search_query = search_query.where(ChatMessage.created_at <= to_dt)
            if normalized_kind == "link":
                lowered_body = func.lower(ChatMessage.body)
                search_query = search_query.where(
                    or_(lowered_body.contains("http://"), lowered_body.contains("https://"))
                )
            total_count = None
            if not normalized_before:
                count_query = search_query.with_only_columns(func.count(ChatMessage.id.distinct()))
                total_count = session.execute(count_query).scalar_one()

            search_query = (
                search_query
                .order_by(*self._service._message_order_desc())
                .limit(page_size + 1)
            )
            if anchor_message is not None:
                search_query = search_query.where(
                    self._service._message_before_anchor_condition(anchor=anchor_message)
                )
            matched_messages = list(session.execute(search_query).scalars())
            has_more = len(matched_messages) > page_size
            matched_messages = matched_messages[:page_size]
            self._service._set_request_meta(
                route="search",
                cache_hit=False,
                conversation_id=conversation.id,
                limit=page_size,
                before_message_id=normalized_before or None,
                items_count=len(matched_messages),
                query=normalized_query or None,
            )
            if not matched_messages:
                return {"items": [], "has_more": False, "total_count": total_count}

            member_ids = list(session.scalars(
                select(ChatMember.user_id).where(
                    ChatMember.conversation_id == conversation.id,
                    ChatMember.left_at.is_(None),
                    ChatMember.user_id > 0,
                )
            ))
            # Receipts need the full membership, but only matching senders need profiles.
            # An empty filter means "all users" to _get_users_map, so skip it explicitly.
            sender_ids = set(member_ids).intersection(item.sender_user_id for item in matched_messages)
            users_by_id = {}
            if sender_ids:
                presence_map = self._service._get_presence_map(user_ids=sender_ids)
                users_by_id = self._service._get_users_map(presence_map=presence_map, user_ids=sender_ids)
            states = session.scalars(
                select(ChatConversationUserState).where(
                    ChatConversationUserState.conversation_id == conversation.id,
                    ChatConversationUserState.user_id.in_(member_ids),
                )
            )
            states_by_user_id = {int(item.user_id): item for item in states}
            matched_message_ids = [item.id for item in matched_messages]
            all_attachments_by_message = self._service._list_attachments_by_message(
                session=session,
                message_ids=matched_message_ids,
            )

            all_reads_by_message_id: dict[str, list[ChatMessageRead]] = {}
            if member_ids:
                read_rows = list(
                    session.execute(
                        select(ChatMessageRead).where(
                            ChatMessageRead.conversation_id == conversation.id,
                            ChatMessageRead.message_id.in_(matched_message_ids),
                            ChatMessageRead.user_id.in_(member_ids),
                        )
                    ).scalars()
                )
                for item in read_rows:
                    all_reads_by_message_id.setdefault(item.message_id, []).append(item)

            all_reply_previews = self._service._build_reply_previews(
                session=session,
                reply_to_message_ids=[
                    _normalize_text(getattr(item, "reply_to_message_id", None))
                    for item in matched_messages
                ],
                users_by_id=users_by_id,
            )
            all_forward_previews = self._service._build_forward_previews(
                session=session,
                forward_from_message_ids=[
                    _normalize_text(getattr(item, "forward_from_message_id", None))
                    for item in matched_messages
                ],
                users_by_id=users_by_id,
            )
            action_cards_by_message_id = self._service._batch_action_cards_for_messages(
                session=session,
                message_ids=matched_message_ids,
            )
            payload = {
                "items": [
                    self._service._serialize_message(
                        conversation_kind=conversation.kind,
                        message=item,
                        current_user_id=int(current_user_id),
                        users_by_id=users_by_id,
                        member_ids=member_ids,
                        states_by_user_id=states_by_user_id,
                        reads_by_message_id=all_reads_by_message_id,
                        reply_previews=all_reply_previews,
                        forward_previews=all_forward_previews,
                        attachments=all_attachments_by_message.get(item.id, []),
                        action_cards_by_message_id=action_cards_by_message_id,
                    )
                    for item in matched_messages
                ],
                "has_more": has_more,
                "total_count": total_count,
            }
            return payload

    def list_message_days(
        self,
        *,
        current_user_id: int,
        conversation_id: str,
        tz_offset_minutes: int = 0,
    ) -> dict:
        """Distinct local days (YYYY-MM-DD) that have at least one visible message.

        The day boundary depends on the viewer's timezone, so timestamps are shifted by
        ``tz_offset_minutes`` (minutes to add to UTC) inside the database query.
        """
        normalized_conversation_id = _normalize_text(conversation_id)
        offset = max(-840, min(840, int(tz_offset_minutes or 0)))

        with chat_session() as session:
            conversation = self._service._require_membership(
                session=session,
                conversation_id=normalized_conversation_id,
                current_user_id=int(current_user_id),
            )
            bind = session.get_bind()
            dialect = str(getattr(getattr(bind, "dialect", None), "name", "") or "")
            if dialect == "sqlite":
                modifier = f"{'+' if offset >= 0 else '-'}{abs(offset)} minutes"
                day_expr = func.date(ChatMessage.created_at, modifier)
            elif dialect.startswith("postgres"):
                utc_naive = ChatMessage.created_at.op("AT TIME ZONE")("UTC")
                day_expr = func.date(utc_naive + func.make_interval(0, 0, 0, 0, 0, offset))
            else:
                day_expr = func.date(ChatMessage.created_at)
            rows = session.execute(
                select(day_expr)
                .where(
                    ChatMessage.conversation_id == conversation.id,
                    ChatMessage.is_deleted.is_(False),
                )
                .group_by(day_expr)
            ).scalars().all()
            days = sorted({str(item)[:10] for item in rows if item})
            self._service._set_request_meta(
                route="message_days",
                cache_hit=False,
                conversation_id=conversation.id,
                items_count=len(days),
            )
            return {"days": days}

    def list_media_calendar(
        self,
        *,
        current_user_id: int,
        conversation_id: str,
        month: str,
        tz_offset_minutes: int = 0,
    ) -> dict:
        """First image/video attachment per viewer-local day of one month.

        Mirrors Telegram Desktop's search calendar (``messages.getSearchResultsCalendar``):
        day cells show a circular thumbnail of the first media shared that day, so the
        response carries one attachment reference per day. ``month`` is ``YYYY-MM``;
        ``min_date``/``max_date`` bound the navigation range (first/last visible message
        in the conversation, viewer-local).
        """
        from datetime import datetime, timedelta, timezone

        normalized_conversation_id = _normalize_text(conversation_id)
        offset = max(-840, min(840, int(tz_offset_minutes or 0)))
        try:
            year, month_number = (int(part) for part in _normalize_text(month).split("-"))
            if not 1 <= month_number <= 12:
                raise ValueError
        except (TypeError, ValueError):
            raise ValueError("media calendar month must be YYYY-MM") from None

        shift = timedelta(minutes=offset)

        def local_day(value) -> str:
            if value is None:
                return ""
            if getattr(value, "tzinfo", None) is None:
                value = value.replace(tzinfo=timezone.utc)
            return (value.astimezone(timezone.utc) + shift).date().isoformat()

        month_prefix = f"{year:04d}-{month_number:02d}-"
        with chat_session() as session:
            conversation = self._service._require_membership(
                session=session,
                conversation_id=normalized_conversation_id,
                current_user_id=int(current_user_id),
            )
            # Все вложения диалога за нужное окно читаются разом и раскладываются
            # по локальным дням в Python — окно расширено на сутки в обе стороны,
            # чтобы не зависеть от диалекта БД в tz-арифметике, а строк в месяце немного.
            month_start = datetime(year, month_number, 1, tzinfo=timezone.utc)
            if month_number == 12:
                month_end = datetime(year + 1, 1, 1, tzinfo=timezone.utc)
            else:
                month_end = datetime(year, month_number + 1, 1, tzinfo=timezone.utc)
            window_start = month_start - timedelta(days=1) - shift
            window_end = month_end + timedelta(days=1) - shift
            rows = session.execute(
                select(
                    ChatMessageAttachment.id,
                    ChatMessageAttachment.message_id,
                    ChatMessageAttachment.media_kind,
                    ChatMessage.created_at,
                )
                .join(ChatMessage, ChatMessage.id == ChatMessageAttachment.message_id)
                .where(
                    ChatMessage.conversation_id == conversation.id,
                    ChatMessage.is_deleted.is_(False),
                    or_(
                        ChatMessageAttachment.media_kind.in_(("image", "video")),
                        # Untagged uploads (media_kind NULL/''): infer from the mime type,
                        # stickers stay excluded because they are tagged explicitly.
                        and_(
                            func.coalesce(ChatMessageAttachment.media_kind, "") == "",
                            or_(
                                ChatMessageAttachment.mime_type.like("image/%"),
                                ChatMessageAttachment.mime_type.like("video/%"),
                            ),
                        ),
                    ),
                    ChatMessage.created_at >= window_start,
                    ChatMessage.created_at < window_end,
                )
                .order_by(ChatMessage.created_at.asc(), ChatMessage.conversation_seq.asc())
            ).all()
            days_map: dict[str, dict] = {}
            for attachment_id, message_id, media_kind, created_at in rows:
                day = local_day(created_at)
                if not day.startswith(month_prefix) or day in days_map:
                    continue
                days_map[day] = {
                    "day": day,
                    "message_id": str(message_id),
                    "attachment_id": str(attachment_id),
                    "media_kind": str(media_kind or ""),
                }
            boundary_rows = session.execute(
                select(ChatMessage.created_at)
                .where(
                    ChatMessage.conversation_id == conversation.id,
                    ChatMessage.is_deleted.is_(False),
                )
                .order_by(ChatMessage.created_at.asc(), ChatMessage.conversation_seq.asc())
            ).scalars().all()
            today_local = (datetime.now(timezone.utc) + shift).date().isoformat()
            min_date = local_day(boundary_rows[0]) if boundary_rows else today_local
            max_date = local_day(boundary_rows[-1]) if boundary_rows else today_local
            days = [days_map[key] for key in sorted(days_map)]
            self._service._set_request_meta(
                route="media_calendar",
                cache_hit=False,
                conversation_id=conversation.id,
                items_count=len(days),
            )
            return {"days": days, "min_date": min_date, "max_date": max_date}

    def search_messages_global(
        self,
        *,
        current_user_id: int,
        q: str,
        limit: int = 20,
    ) -> dict[str, Any]:
        normalized_query = _normalize_text(q).lower()
        page_size = max(1, min(int(limit), 50))
        if not normalized_query:
            return {"items": [], "has_more": False}

        user_id = int(current_user_id)
        with chat_session() as session:
            # Keep permission checks in both branches so the body index can be used
            # independently of filename matches. Deduplicate only narrow position rows.
            visible = (
                select(ChatMessage.id, ChatMessage.conversation_seq, ChatMessage.created_at)
                .join(
                    ChatMember,
                    and_(
                        ChatMember.conversation_id == ChatMessage.conversation_id,
                        ChatMember.user_id == user_id,
                        ChatMember.left_at.is_(None),
                    ),
                )
                .join(
                    ChatConversation,
                    ChatConversation.id == ChatMessage.conversation_id,
                )
                .where(
                    ChatConversation.is_archived.is_(False),
                    ChatMessage.is_deleted.is_(False),
                )
            )
            matches = visible.where(func.lower(ChatMessage.body).contains(normalized_query)).union(
                visible.join(ChatMessageAttachment, ChatMessageAttachment.message_id == ChatMessage.id)
                .where(func.lower(ChatMessageAttachment.file_name).contains(normalized_query))
            ).subquery()
            page = (
                select(matches.c.id)
                .order_by(matches.c.conversation_seq.desc(), matches.c.created_at.desc(), matches.c.id.desc())
                .limit(page_size + 1)
            )
            search_query = (
                select(ChatMessage, ChatConversation)
                .join(ChatConversation, ChatConversation.id == ChatMessage.conversation_id)
                .where(ChatMessage.id.in_(page))
                .order_by(*self._service._message_order_desc())
            )
            rows = list(session.execute(search_query).all())
            has_more = len(rows) > page_size
            rows = rows[:page_size]
            sender_ids = {
                int(getattr(message, "sender_user_id", 0) or 0)
                for message, _conversation in rows
                if int(getattr(message, "sender_user_id", 0) or 0) > 0
            }
            users_by_id = self._service._get_users_map(presence_map={}, user_ids=sender_ids) if sender_ids else {}
            items = []
            for message, conversation in rows:
                sender = users_by_id.get(int(getattr(message, "sender_user_id", 0) or 0))
                preview = _truncate_text(_strip_markdown_preview(getattr(message, "body", None)), 160)
                if not preview:
                    preview = "Сообщение"
                items.append(
                    {
                        "conversation_id": conversation.id,
                        "conversation_title": conversation_search_title(conversation),
                        "conversation_kind": _normalize_text(getattr(conversation, "kind", None)) or "group",
                        "message_id": message.id,
                        "created_at": _iso(getattr(message, "created_at", None)) or "",
                        "sender_name": _display_user_name(sender),
                        "preview": preview,
                    }
                )
            self._service._set_request_meta(
                route="search_global",
                cache_hit=False,
                limit=page_size,
                items_count=len(items),
                query=normalized_query or None,
            )
            return {"items": items, "has_more": has_more}

    def get_message_reads(self, *, current_user_id: int, message_id: str) -> dict:
        normalized_message_id = _normalize_text(message_id)
        if not normalized_message_id:
            raise ValueError("message_id is required")

        with chat_session() as session:
            message = session.get(ChatMessage, normalized_message_id)
            if message is None:
                raise LookupError("Message not found")

            conversation = self._service._require_membership(
                session=session,
                conversation_id=message.conversation_id,
                current_user_id=int(current_user_id),
            )
            if int(message.sender_user_id) != int(current_user_id):
                raise PermissionError("Read receipts are available only for your own messages")

            members = list(
                session.execute(
                    select(ChatMember).where(
                        ChatMember.conversation_id == conversation.id,
                        ChatMember.left_at.is_(None),
                    )
                ).scalars()
            )
            member_ids = [
                int(item.user_id)
                for item in members
                if int(item.user_id) > 0 and int(item.user_id) != int(current_user_id)
            ]
            states = list(
                session.execute(
                    select(ChatConversationUserState).where(
                        ChatConversationUserState.conversation_id == conversation.id,
                        ChatConversationUserState.user_id.in_(member_ids),
                    )
                ).scalars()
            ) if member_ids else []
            read_rows = list(
                session.execute(
                    select(ChatMessageRead).where(
                        ChatMessageRead.conversation_id == conversation.id,
                        ChatMessageRead.message_id == message.id,
                        ChatMessageRead.user_id.in_(member_ids),
                    )
                ).scalars()
            ) if member_ids else []

            states_by_user_id = {int(item.user_id): item for item in states}
            reads_by_user_id = {int(item.user_id): item for item in read_rows}
            presence_map = self._service._get_presence_map(user_ids=member_ids)
            users_by_id = self._service._get_users_map(presence_map=presence_map, user_ids=member_ids)

            receipts = self._service._build_message_read_receipts(
                message=message,
                reader_user_ids=member_ids,
                states_by_user_id=states_by_user_id,
                reads_by_user_id=reads_by_user_id,
            )
            items = []
            for receipt in receipts:
                user_payload = users_by_id.get(int(receipt["user_id"]))
                if user_payload is None:
                    continue
                items.append(
                    {
                        "user": user_payload,
                        "read_at": _iso(receipt["read_at"]) or "",
                    }
                )
            items.sort(key=lambda item: item.get("read_at") or "", reverse=True)
            return {"items": items}

    def get_message_read_delta(self, *, conversation_id: str, message_id: str) -> dict:
        normalized_conversation_id = _normalize_text(conversation_id)
        normalized_message_id = _normalize_text(message_id)
        if not normalized_conversation_id:
            raise ValueError("conversation_id is required")
        if not normalized_message_id:
            raise ValueError("message_id is required")

        with chat_session() as session:
            conversation = session.get(ChatConversation, normalized_conversation_id)
            if conversation is None:
                raise LookupError("Conversation not found")
            message = session.get(ChatMessage, normalized_message_id)
            if message is None or message.conversation_id != conversation.id:
                raise LookupError("Message not found")
            member_user_ids = self._service._conversation_member_ids(session, conversation.id)
            states = list(
                session.execute(
                    select(ChatConversationUserState).where(
                        ChatConversationUserState.conversation_id == conversation.id,
                        ChatConversationUserState.user_id.in_(member_user_ids),
                    )
                ).scalars()
            ) if member_user_ids else []
            read_rows = list(
                session.execute(
                    select(ChatMessageRead).where(
                        ChatMessageRead.conversation_id == conversation.id,
                        ChatMessageRead.message_id == message.id,
                        ChatMessageRead.user_id.in_(member_user_ids),
                    )
                ).scalars()
            ) if member_user_ids else []
            read_receipts = self._service._build_message_read_receipts(
                message=message,
                reader_user_ids=[
                    int(user_id)
                    for user_id in member_user_ids
                    if int(user_id) > 0 and int(user_id) != int(message.sender_user_id)
                ],
                states_by_user_id={int(item.user_id): item for item in states},
                reads_by_user_id={
                    int(item.user_id): item
                    for item in read_rows
                    if int(item.user_id) != int(message.sender_user_id)
                },
            )
        read_by_count = len(read_receipts)
        return {
            "conversation_id": message.conversation_id,
            "message_id": message.id,
            "read_by_count": read_by_count,
            "delivery_status": "read" if read_by_count > 0 else "sent",
        }

    def _serialize_thread_messages_payload(
        self,
        *,
        session,
        conversation: ChatConversation,
        current_user_id: int,
        messages: list[ChatMessage],
        has_older: bool,
        has_newer: bool,
        lightweight: bool = False,
    ) -> dict[str, Any]:
        votes = self.poll_votes(session, [item.id for item in messages if item.kind == "poll" and not item.is_deleted])
        # Empty pages need only the viewer cursor, not the full member list.
        if lightweight or not messages:
            svc = self._service
            viewer_state = session.execute(
                select(ChatConversationUserState).where(
                    ChatConversationUserState.conversation_id == conversation.id,
                    ChatConversationUserState.user_id == int(current_user_id),
                )
            ).scalar_one_or_none()
            message_ids = [item.id for item in messages]
            # Confirmation cards are part of the result, not optional decoration.
            # Batch them even in the fast path; presence/read receipts may hydrate later.
            action_cards = svc._batch_action_cards_for_messages(session=session, message_ids=message_ids)
            attachments_by_message = svc._list_attachments_by_message(
                session=session,
                message_ids=message_ids,
            ) if message_ids else {}
            sender_ids = {int(item.sender_user_id) for item in messages}
            # An empty filter would read the entire directory.
            users_by_id = svc._get_users_map(presence_map={}, user_ids=sender_ids) if sender_ids else {}
            reply_previews = svc._build_reply_previews(
                session=session,
                reply_to_message_ids=[
                    _normalize_text(getattr(item, "reply_to_message_id", None))
                    for item in messages
                ],
                users_by_id=users_by_id,
            )
            forward_previews = svc._build_forward_previews(
                session=session,
                forward_from_message_ids=[
                    _normalize_text(getattr(item, "forward_from_message_id", None))
                    for item in messages
                ],
                users_by_id=users_by_id,
            )
            return {
                "items": [
                    svc._serialize_message(
                        conversation_kind=conversation.kind,
                        message=item,
                        current_user_id=int(current_user_id),
                        users_by_id=users_by_id,
                        member_ids=[],
                        states_by_user_id={},
                        reads_by_message_id={},
                        reply_previews=reply_previews,
                        forward_previews=forward_previews,
                        attachments=attachments_by_message.get(item.id, []),
                        action_cards_by_message_id=action_cards,
                        poll_votes_by_message_id=votes,
                    )
                    for item in messages
                ],
                "has_more": bool(has_older),
                "has_older": bool(has_older),
                "has_newer": bool(has_newer),
                "cursor_invalid": False,
                "older_cursor_message_id": messages[0].id if messages and has_older else None,
                "newer_cursor_message_id": messages[-1].id if messages and has_newer else None,
                "viewer_last_read_message_id": _normalize_text(getattr(viewer_state, "last_read_message_id", None)) or None,
                "viewer_last_read_at": _iso(getattr(viewer_state, "last_read_at", None)),
            }

        member_ids, states_by_user_id, reads_by_message_id = self._thread_receipt_data(
            session, conversation.id, int(current_user_id), messages, include_viewer=True,
        )
        attachments_by_message = self._service._list_attachments_by_message(
            session=session,
            message_ids=[item.id for item in messages],
        )
        viewer_state = states_by_user_id.get(int(current_user_id))
        sender_ids = set(member_ids).intersection(message.sender_user_id for message in messages)
        users_by_id = {}
        if sender_ids:
            presence_map = self._service._get_presence_map(user_ids=sender_ids)
            users_by_id = self._service._get_users_map(presence_map=presence_map, user_ids=sender_ids)
        reply_previews = self._service._build_reply_previews(
            session=session,
            reply_to_message_ids=[
                _normalize_text(getattr(item, "reply_to_message_id", None))
                for item in messages
            ],
            users_by_id=users_by_id,
        )
        forward_previews = self._service._build_forward_previews(
            session=session,
            forward_from_message_ids=[
                _normalize_text(getattr(item, "forward_from_message_id", None))
                for item in messages
            ],
            users_by_id=users_by_id,
        )

        message_ids = [item.id for item in messages]
        reactions_by_message_id = self.reactions_for_messages(session, message_ids)
        action_cards_by_message_id = self._service._batch_action_cards_for_messages(
            session=session,
            message_ids=message_ids,
        )
        return {
            "items": [
                self._service._serialize_message(
                    conversation_kind=conversation.kind,
                    message=item,
                    current_user_id=int(current_user_id),
                    users_by_id=users_by_id,
                    member_ids=member_ids,
                    states_by_user_id=states_by_user_id,
                    reads_by_message_id=reads_by_message_id,
                    reply_previews=reply_previews,
                    forward_previews=forward_previews,
                    attachments=attachments_by_message.get(item.id, []),
                    reactions_by_message_id=reactions_by_message_id,
                    action_cards_by_message_id=action_cards_by_message_id,
                    poll_votes_by_message_id=votes,
                )
                for item in messages
            ],
            "has_more": bool(has_older),
            "has_older": bool(has_older),
            "has_newer": bool(has_newer),
            "cursor_invalid": False,
            "older_cursor_message_id": messages[0].id if messages and has_older else None,
            "newer_cursor_message_id": messages[-1].id if messages and has_newer else None,
            "viewer_last_read_message_id": _normalize_text(getattr(viewer_state, "last_read_message_id", None)) or None,
            "viewer_last_read_at": _iso(getattr(viewer_state, "last_read_at", None)),
        }
