"""Dispatch chat notification side effects."""
from __future__ import annotations

from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from datetime import datetime
import time
from typing import Any, Iterator

from sqlalchemy import Boolean, Integer, Text, func, literal, select
from sqlalchemy.dialects.postgresql import ARRAY, insert as pg_insert

from backend.chat.models import ChatPushOutbox
from backend.chat.utils import normalize_text as _normalize_text


@dataclass
class ChatNotificationDispatchResult:
    hub_created: bool = False
    push_created: bool = False
    hub_notifications_ms: float = 0.0
    push_notifications_ms: float = 0.0


class ChatNotificationDispatcher:
    """Owns notification transport side effects for chat messages."""

    def __init__(self, *, hub_service: Any, push_service: Any) -> None:
        self._hub_service = hub_service
        self._push_service = push_service

    @contextmanager
    def open_hub_connection(self) -> Iterator[Any | None]:
        with ExitStack() as exit_stack:
            hub_conn = None
            hub_lock = getattr(self._hub_service, "_lock", None)
            hub_connect = getattr(self._hub_service, "_connect", None)
            # APP DB already serializes writes via its own pool/transactions.
            # Holding hub_service._lock across a 50-recipient fan-out stampedes chat sends
            # and hub HTTP (tasks/dashboard) under load.
            use_app_db = bool(getattr(self._hub_service, "_use_app_db", False))
            if hub_lock is not None and not use_app_db:
                exit_stack.enter_context(hub_lock)
            if callable(hub_connect):
                try:
                    hub_conn = exit_stack.enter_context(hub_connect())
                except Exception:
                    hub_conn = None
            yield hub_conn

    def upsert_push_outbox_job(
        self,
        *,
        session,
        recipient_user_id: int,
        conversation_id: str,
        message_id: str,
        channel: str,
        title: str,
        body: str,
        now: datetime,
        is_mention: bool = False,
    ) -> bool:
        normalized_channel = _normalize_text(channel) or "chat"
        existing = session.execute(
            select(ChatPushOutbox).where(
                ChatPushOutbox.message_id == _normalize_text(message_id),
                ChatPushOutbox.recipient_user_id == int(recipient_user_id),
                ChatPushOutbox.channel == normalized_channel,
            )
        ).scalar_one_or_none()
        if existing is not None:
            return False
        session.add(
            ChatPushOutbox(
                message_id=_normalize_text(message_id),
                conversation_id=_normalize_text(conversation_id),
                recipient_user_id=int(recipient_user_id),
                channel=normalized_channel,
                is_mention=bool(is_mention),
                title=_normalize_text(title) or "Новое сообщение в чате",
                body=_normalize_text(body) or "Откройте чат, чтобы посмотреть сообщение.",
                status="queued",
                attempt_count=0,
                next_attempt_at=now,
                last_error=None,
                created_at=now,
                updated_at=now,
            )
        )
        return True

    def upsert_push_outbox_jobs_batch(
        self,
        *,
        session,
        conversation_id: str,
        message_id: str,
        channel: str,
        jobs: list[dict[str, Any]],
        now: datetime,
    ) -> int:
        """Queue one push per recipient, preserving the first payload on retries."""
        normalized_channel = _normalize_text(channel) or "chat"
        normalized_message_id = _normalize_text(message_id)
        normalized_conversation_id = _normalize_text(conversation_id)
        if not normalized_message_id or not jobs:
            return 0
        recipients = {}
        for job in jobs:
            user_id = int(job.get("recipient_user_id") or 0)
            if user_id > 0 and user_id not in recipients:
                recipients[user_id] = (
                    bool(job.get("is_mention")),
                    _normalize_text(job.get("title")) or "Новое сообщение в чате",
                    _normalize_text(job.get("body")) or "Откройте чат, чтобы посмотреть сообщение.",
                )
        recipient_ids = sorted(recipients)
        if not recipient_ids:
            return 0
        if session.get_bind().dialect.name == "postgresql":
            # Keep shared fields scalar. Send only the per-recipient columns as arrays
            # in a stable order, including when two workers replay the same intent.
            mentions, titles, bodies = zip(*(recipients[uid] for uid in recipient_ids))
            batch = func.unnest(
                literal(recipient_ids, ARRAY(Integer)),
                literal(mentions, ARRAY(Boolean)),
                literal(titles, ARRAY(Text)),
                literal(bodies, ARRAY(Text)),
            ).table_valued("uid", "mention", "title", "body").render_derived()
            statement = pg_insert(ChatPushOutbox.__table__).from_select(
                ["message_id", "conversation_id", "channel", "recipient_user_id", "is_mention",
                 "title", "body", "status", "attempt_count", "next_attempt_at", "created_at", "updated_at"],
                select(literal(normalized_message_id), literal(normalized_conversation_id),
                       literal(normalized_channel), batch.c.uid, batch.c.mention, batch.c.title, batch.c.body,
                       literal("queued"), literal(0), literal(now), literal(now), literal(now)),
            ).on_conflict_do_nothing(index_elements=["message_id", "recipient_user_id", "channel"])
            # INSERT ... SELECT can report rowcount=-1; count only inserted rows.
            inserted = statement.returning(literal(1)).cte("inserted")
            return session.execute(select(func.count()).select_from(inserted)).scalar_one()

        existing_ids = set(
            session.execute(
                select(ChatPushOutbox.recipient_user_id).where(
                    ChatPushOutbox.message_id == normalized_message_id,
                    ChatPushOutbox.channel == normalized_channel,
                    ChatPushOutbox.recipient_user_id.in_(recipient_ids),
                )
            ).scalars()
        )
        existing_ids = {int(item) for item in existing_ids if int(item) > 0}
        created = 0
        for recipient_user_id, (is_mention, title, body) in recipients.items():
            if recipient_user_id in existing_ids:
                continue
            session.add(
                ChatPushOutbox(
                    message_id=normalized_message_id,
                    conversation_id=normalized_conversation_id,
                    recipient_user_id=recipient_user_id,
                    channel=normalized_channel,
                    is_mention=is_mention,
                    title=title,
                    body=body,
                    status="queued",
                    attempt_count=0,
                    next_attempt_at=now,
                    last_error=None,
                    created_at=now,
                    updated_at=now,
                )
            )
            created += 1
        return created

    def dispatch(
        self,
        *,
        session,
        hub_conn: Any | None,
        recipient_user_id: int,
        conversation_id: str,
        message_id: str,
        event_type: str,
        title: str,
        body: str,
        defer_push_notifications: bool,
        outbox_now: datetime,
    ) -> ChatNotificationDispatchResult:
        result = ChatNotificationDispatchResult()
        notification_started_at = time.perf_counter()
        try:
            self._hub_service._create_notification(
                recipient_user_id=int(recipient_user_id),
                event_type=_normalize_text(event_type),
                title=title,
                body=body,
                entity_type="chat",
                entity_id=_normalize_text(conversation_id),
                conn=hub_conn,
            )
            result.hub_notifications_ms = (time.perf_counter() - notification_started_at) * 1000.0
            result.hub_created = True
        except Exception:
            return result

        if defer_push_notifications:
            result.push_created = self.upsert_push_outbox_job(
                session=session,
                recipient_user_id=int(recipient_user_id),
                conversation_id=conversation_id,
                message_id=message_id,
                channel="chat",
                title=title,
                body=body,
                is_mention=_normalize_text(event_type) == "chat.mention",
                now=outbox_now,
            )
            return result

        push_started_at = time.perf_counter()
        try:
            self._push_service.send_chat_message_notification(
                recipient_user_id=int(recipient_user_id),
                conversation_id=conversation_id,
                message_id=message_id,
                title=title,
                body=body,
            )
            result.push_notifications_ms = (time.perf_counter() - push_started_at) * 1000.0
            result.push_created = True
        except Exception:
            return result
        return result
