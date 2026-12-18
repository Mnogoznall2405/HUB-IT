from __future__ import annotations

import asyncio
import importlib
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import select


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

chat_db_module = importlib.import_module("backend.chat.db")
chat_models_module = importlib.import_module("backend.chat.models")
chat_push_outbox_service_module = importlib.import_module("backend.chat.push_outbox_service")
chat_push_service_module = importlib.import_module("backend.chat.push_service")
chat_service_module = importlib.import_module("backend.chat.service")
hub_service_module = importlib.import_module("backend.services.hub_service")


def _raw_user(user_id: int, username: str, full_name: str, role: str, *, active: bool = True) -> dict:
    return {
        "id": user_id,
        "username": username,
        "full_name": full_name,
        "role": role,
        "is_active": active,
        "use_custom_permissions": False,
        "custom_permissions": [],
        "permissions": [],
    }


@pytest.fixture
def chat_outbox_env(temp_dir, monkeypatch):
    raw_users = {
        1: _raw_user(1, "author", "Task Author", "operator"),
        2: _raw_user(2, "assignee", "Task Assignee", "operator"),
    }
    users = list(raw_users.values())
    users_by_id = dict(raw_users)
    store = SimpleNamespace(
        db_path=str(Path(temp_dir) / "hub.sqlite3"),
        data_dir=str(Path(temp_dir) / "hub-data"),
    )
    Path(store.data_dir).mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(hub_service_module, "get_local_store", lambda: store)
    monkeypatch.setattr(hub_service_module, "is_app_database_configured", lambda: False)
    monkeypatch.setattr(hub_service_module.user_service, "list_users", lambda: list(users))
    monkeypatch.setattr(hub_service_module.user_service, "get_by_id", lambda user_id: users_by_id.get(int(user_id)))
    monkeypatch.setattr(chat_service_module.user_service, "list_users", lambda: list(users))
    monkeypatch.setattr(chat_service_module.user_service, "get_by_id", lambda user_id: users_by_id.get(int(user_id)))
    # The fixture directory reuses IDs already cached during application startup.
    monkeypatch.setattr(chat_service_module.user_service, "_identity_cache_by_id", {})
    monkeypatch.setattr(chat_service_module.user_service, "_identity_cache_by_username", {})
    monkeypatch.setattr(
        chat_service_module.user_service,
        "get_users_map_by_ids",
        lambda user_ids: {int(user_id): users_by_id.get(int(user_id)) for user_id in list(user_ids or [])},
    )
    monkeypatch.setattr(chat_service_module.user_service, "to_public_user", lambda raw: dict(raw))

    hub_service = hub_service_module.HubService()
    monkeypatch.setattr(chat_service_module, "hub_service", hub_service)

    chat_db_module._engine = None
    chat_db_module._session_factory = None
    monkeypatch.setattr(chat_db_module.config.chat, "enabled", True, raising=False)
    monkeypatch.setattr(chat_db_module.config.chat, "database_url", f"sqlite:///{Path(temp_dir) / 'chat.sqlite3'}", raising=False)
    monkeypatch.setattr(chat_db_module.config.chat, "pool_size", 5, raising=False)
    monkeypatch.setattr(chat_db_module.config.chat, "max_overflow", 10, raising=False)

    service = chat_service_module.ChatService()
    conversation = service.create_direct_conversation(current_user_id=1, peer_user_id=2)
    worker = chat_push_outbox_service_module.ChatPushOutboxService()

    yield {
        "service": service,
        "conversation": conversation,
        "worker": worker,
    }

    chat_db_module._engine = None
    chat_db_module._session_factory = None


def _flush_deferred_chat_notifications(service, message: dict) -> dict | None:
    """Lean-ACK path only plans notifications; flush like after-send sidefx."""
    deferred = dict(message.get("_deferred_chat_notifications") or {})
    if not deferred:
        return None
    return service._create_chat_notifications(
        sender_user_id=int(deferred.get("sender_user_id") or 0),
        conversation_id=str(deferred.get("conversation_id") or ""),
        message_id=str(deferred.get("message_id") or ""),
        event_type=str(deferred.get("event_type") or "chat.message_received"),
        title=str(deferred.get("title") or "Новое сообщение в чате"),
        body=str(deferred.get("body") or ""),
        defer_push_notifications=True,
        mentioned_user_ids=list(deferred.get("mentioned_user_ids") or []),
    )


def _get_outbox_job(message_id: str):
    with chat_db_module.chat_session() as session:
        job = session.execute(
            select(chat_models_module.ChatPushOutbox).where(
                chat_models_module.ChatPushOutbox.message_id == message_id,
            )
        ).scalar_one()
    if job.next_attempt_at is not None and job.next_attempt_at.tzinfo is None:
        job.next_attempt_at = job.next_attempt_at.replace(tzinfo=timezone.utc)
    if job.updated_at is not None and job.updated_at.tzinfo is None:
        job.updated_at = job.updated_at.replace(tzinfo=timezone.utc)
    return job


def test_reclaimed_push_waiting_for_a_worker_slot_must_not_dispatch(chat_outbox_env, monkeypatch):
    worker = chat_outbox_env["worker"]
    service = chat_outbox_env["service"]
    message = service.send_message(
        current_user_id=1, conversation_id=chat_outbox_env["conversation"]["id"],
        body="delayed", defer_push_notifications=True,
    )
    _flush_deferred_chat_notifications(service, message)
    calls = []

    def deliver(**kwargs):
        calls.append(kwargs["message_id"])
        return SimpleNamespace(sent=1, failed=0, disabled=0)

    monkeypatch.setattr(chat_push_service_module.chat_push_service, "send_chat_message_notification", deliver)
    monkeypatch.setattr(chat_push_outbox_service_module.notification_preferences_service, "is_enabled", lambda **kw: True)
    old, = worker.claim_jobs()
    with chat_db_module.chat_session() as session:
        session.get(chat_models_module.ChatPushOutbox, old.id).updated_at = (
            datetime.now(timezone.utc) - timedelta(seconds=worker.processing_timeout_sec + 1)
        )
    assert worker.recover_stale_jobs() == 1
    current, = worker.claim_jobs()
    assert current.id == old.id and current.attempt_count == old.attempt_count + 1
    assert worker.process_job(old) == "superseded"
    assert calls == []
    assert worker.process_job(current) == "sent"
    assert calls == [message["id"]]
    assert _get_outbox_job(message["id"]).status == "sent"


@pytest.mark.parametrize("change", ["deleted", "left", "policy_error"])
def test_queued_push_rechecks_access_before_delivery(chat_outbox_env, monkeypatch, change):
    worker = chat_outbox_env["worker"]
    room = chat_outbox_env["conversation"]["id"]
    created = chat_outbox_env["service"].send_message(
        current_user_id=1, conversation_id=room, body="queued", defer_push_notifications=True,
    )
    _flush_deferred_chat_notifications(chat_outbox_env["service"], created)
    with chat_db_module.chat_session() as session:
        if change == "deleted":
            session.get(chat_models_module.ChatMessage, created["id"]).is_deleted = True
        if change == "left":
            member = session.scalar(select(chat_models_module.ChatMember).filter_by(conversation_id=room, user_id=2))
            member.left_at = datetime.now(timezone.utc)
    if change == "policy_error":
        def unavailable(**kwargs):
            raise RuntimeError("preferences temporarily unavailable")

        monkeypatch.setattr(chat_push_outbox_service_module.notification_preferences_service, "is_enabled", unavailable)
    monkeypatch.setattr(type(chat_push_service_module.chat_push_service), "enabled", property(lambda self: True))
    monkeypatch.setattr(chat_push_service_module.chat_push_service, "send_chat_message_notification",
                        lambda **kwargs: pytest.fail("push attempted after eligibility changed"))
    result = asyncio.run(worker.poll_once())
    job = _get_outbox_job(created["id"])
    assert job.status == ("queued" if change == "policy_error" else "suppressed")
    assert result["requeued"] == int(job.status == "queued")
    assert result["suppressed"] == int(job.status == "suppressed")


def test_chat_push_outbox_worker_marks_job_sent_after_success(chat_outbox_env, monkeypatch):
    service = chat_outbox_env["service"]
    conversation = chat_outbox_env["conversation"]
    worker = chat_outbox_env["worker"]

    monkeypatch.setattr(type(chat_push_service_module.chat_push_service), "enabled", property(lambda self: True))
    monkeypatch.setattr(
        chat_push_service_module.chat_push_service,
        "send_chat_message_notification",
        lambda **kwargs: chat_push_service_module.ChatPushSendResult(sent=1),
    )

    created = service.send_message(
        current_user_id=1,
        conversation_id=conversation["id"],
        body="Queued push",
        defer_push_notifications=True,
    )
    _flush_deferred_chat_notifications(service, created)

    result = asyncio.run(worker.poll_once())
    job = _get_outbox_job(created["id"])

    assert result["claimed"] == 1
    assert result["sent"] == 1
    assert job.status == "sent"
    assert int(job.attempt_count or 0) == 1


def test_chat_push_outbox_worker_delivers_deferred_mention_when_thread_muted_and_archived(chat_outbox_env, monkeypatch):
    service = chat_outbox_env["service"]
    conversation = chat_outbox_env["conversation"]
    worker = chat_outbox_env["worker"]
    push_calls = []

    monkeypatch.setattr(type(chat_push_service_module.chat_push_service), "enabled", property(lambda self: True))

    def _send_push(**kwargs):
        push_calls.append(kwargs)
        return chat_push_service_module.ChatPushSendResult(sent=1)

    monkeypatch.setattr(chat_push_service_module.chat_push_service, "send_chat_message_notification", _send_push)

    with chat_db_module.chat_session() as session:
        state = session.execute(
            select(chat_models_module.ChatConversationUserState).where(
                chat_models_module.ChatConversationUserState.conversation_id == conversation["id"],
                chat_models_module.ChatConversationUserState.user_id == 2,
            )
        ).scalar_one()
        state.is_muted = True
        state.is_archived = True

    created = service.send_message(
        current_user_id=1,
        conversation_id=conversation["id"],
        body="@assignee please check this",
        defer_push_notifications=True,
    )
    _flush_deferred_chat_notifications(service, created)

    result = asyncio.run(worker.poll_once())
    job = _get_outbox_job(created["id"])

    assert bool(job.is_mention) is True
    assert result["claimed"] == 1
    assert result["sent"] == 1
    assert job.status == "sent"
    assert push_calls and push_calls[0]["message_id"] == created["id"]


def test_chat_push_outbox_worker_suppresses_ai_chat_when_chat_ai_disabled(chat_outbox_env, monkeypatch, tmp_path):
    from backend.services.notification_preferences_service import NotificationPreferencesService

    conversation = chat_outbox_env["conversation"]
    worker = chat_outbox_env["worker"]

    monkeypatch.setattr(type(chat_push_service_module.chat_push_service), "enabled", property(lambda self: True))
    send_calls = []
    monkeypatch.setattr(
        chat_push_service_module.chat_push_service,
        "send_chat_message_notification",
        lambda **kwargs: send_calls.append(kwargs) or chat_push_service_module.ChatPushSendResult(sent=1),
    )

    now = datetime.now(timezone.utc)
    with chat_db_module.chat_session() as session:
        session.get(chat_models_module.ChatConversation, conversation["id"]).kind = "ai"
        session.add(
            chat_models_module.ChatMessage(
                id="msg-ai-1",
                conversation_id=conversation["id"],
                sender_user_id=1,
                kind="text",
                body_format="plain",
                body="AI reply",
                conversation_seq=1,
                created_at=now,
            )
        )
        session.add(
            chat_models_module.ChatPushOutbox(
                message_id="msg-ai-1",
                conversation_id=conversation["id"],
                recipient_user_id=2,
                channel="chat",
                title="ИИ-агент",
                body="AI reply",
                status="queued",
                attempt_count=0,
                next_attempt_at=now,
                created_at=now,
                updated_at=now,
            )
        )

    prefs_disabled = NotificationPreferencesService(Path(tmp_path) / "prefs_disabled.json")
    prefs_disabled.update_preferences(user_id=2, patch={"chat_ai": False})
    monkeypatch.setattr(
        chat_push_outbox_service_module,
        "notification_preferences_service",
        prefs_disabled,
    )

    result = asyncio.run(worker.poll_once())
    job = _get_outbox_job("msg-ai-1")

    assert result["claimed"] == 1
    assert job.status == "suppressed"
    assert "chat_ai_notifications_disabled" in str(job.last_error or "")
    assert send_calls == []


def test_chat_push_outbox_worker_marks_job_no_subscriptions_without_retry(chat_outbox_env, monkeypatch):
    service = chat_outbox_env["service"]
    conversation = chat_outbox_env["conversation"]
    worker = chat_outbox_env["worker"]

    monkeypatch.setattr(type(chat_push_service_module.chat_push_service), "enabled", property(lambda self: True))
    monkeypatch.setattr(
        chat_push_service_module.chat_push_service,
        "send_chat_message_notification",
        lambda **kwargs: chat_push_service_module.ChatPushSendResult(),
    )

    created = service.send_message(
        current_user_id=1,
        conversation_id=conversation["id"],
        body="Queued push",
        defer_push_notifications=True,
    )
    _flush_deferred_chat_notifications(service, created)

    result = asyncio.run(worker.poll_once())
    job = _get_outbox_job(created["id"])

    assert result["claimed"] == 1
    assert result["no_subscriptions"] == 1
    assert job.status == "no_subscriptions"
    assert int(job.attempt_count or 0) == 1


def test_chat_push_outbox_worker_marks_desktop_active_skip_as_suppressed(chat_outbox_env, monkeypatch):
    service = chat_outbox_env["service"]
    conversation = chat_outbox_env["conversation"]
    worker = chat_outbox_env["worker"]

    monkeypatch.setattr(type(chat_push_service_module.chat_push_service), "enabled", property(lambda self: True))
    monkeypatch.setattr(
        chat_push_service_module.chat_push_service,
        "send_chat_message_notification",
        lambda **kwargs: chat_push_service_module.ChatPushSendResult(
            suppressed=1,
            suppressed_reason="desktop_active",
        ),
    )

    created = service.send_message(
        current_user_id=1,
        conversation_id=conversation["id"],
        body="Desktop is open",
        defer_push_notifications=True,
    )
    _flush_deferred_chat_notifications(service, created)

    result = asyncio.run(worker.poll_once())
    job = _get_outbox_job(created["id"])

    assert job.status == "suppressed"
    assert job.last_error == "suppressed: desktop_active"
    assert result["suppressed"] == 1
    assert result["requeued"] == 0


def test_chat_push_outbox_worker_retries_transient_failures_and_then_marks_terminal_failed(chat_outbox_env, monkeypatch):
    service = chat_outbox_env["service"]
    conversation = chat_outbox_env["conversation"]
    worker = chat_outbox_env["worker"]

    monkeypatch.setenv("CHAT_PUSH_OUTBOX_MAX_ATTEMPTS", "2")
    monkeypatch.setenv("CHAT_PUSH_OUTBOX_RETRY_BASE_SEC", "5")
    monkeypatch.setattr(type(chat_push_service_module.chat_push_service), "enabled", property(lambda self: True))
    monkeypatch.setattr(
        chat_push_service_module.chat_push_service,
        "send_chat_message_notification",
        lambda **kwargs: chat_push_service_module.ChatPushSendResult(failed=1),
    )

    created = service.send_message(
        current_user_id=1,
        conversation_id=conversation["id"],
        body="Queued push",
        defer_push_notifications=True,
    )
    _flush_deferred_chat_notifications(service, created)

    first_result = asyncio.run(worker.poll_once())
    first_job = _get_outbox_job(created["id"])

    assert first_result["claimed"] == 1
    assert first_result["requeued"] == 1
    assert first_result["suppressed"] == 0
    assert first_job.status == "queued"
    assert int(first_job.attempt_count or 0) == 1
    assert first_job.next_attempt_at > datetime.now(timezone.utc)

    with chat_db_module.chat_session() as session:
        job = session.get(chat_models_module.ChatPushOutbox, int(first_job.id))
        job.next_attempt_at = datetime.now(timezone.utc) - timedelta(seconds=1)
        job.updated_at = datetime.now(timezone.utc)

    second_result = asyncio.run(worker.poll_once())
    second_job = _get_outbox_job(created["id"])

    assert second_result["claimed"] == 1
    assert second_result["failed"] == 1
    assert second_job.status == "failed"
    assert int(second_job.attempt_count or 0) == 2


@pytest.mark.asyncio
async def test_chat_push_outbox_wait_propagates_worker_failure(monkeypatch):
    worker = chat_push_outbox_service_module.ChatPushOutboxService()
    monkeypatch.setenv("CHAT_PUSH_OUTBOX_ENABLED", "1")

    async def _fail_loop() -> None:
        raise RuntimeError("worker loop failed")

    monkeypatch.setattr(worker, "_run_loop", _fail_loop)

    await worker.start()
    with pytest.raises(RuntimeError, match="worker loop failed"):
        await worker.wait_until_stopped()

    await worker.stop()


@pytest.mark.asyncio
async def test_chat_service_start_starts_push_outbox_worker(monkeypatch):
    push_started = []
    push_stopped = []

    class _PushOutboxService:
        async def start(self) -> None:
            push_started.append(True)

        async def stop(self) -> None:
            push_stopped.append(True)

        @staticmethod
        def get_backlog_snapshot():
            return {"queued": 0, "ready": 0, "processing": 0, "failed": 0, "oldest_queued_age_sec": 0.0}

    class _EventOutboxService:
        async def start(self) -> None:
            return None

        async def stop(self) -> None:
            return None

        @staticmethod
        def get_backlog_snapshot():
            return {
                "queued": 0,
                "processing": 0,
                "failed": 0,
                "oldest_queued_age_sec": 0.0,
                "dispatcher_active": 0,
                "avg_job_ms": 0.0,
            }

    monkeypatch.setitem(
        sys.modules,
        "backend.chat.push_outbox_service",
        type("_PushOutboxModule", (), {"chat_push_outbox_service": _PushOutboxService()})(),
    )
    monkeypatch.setitem(
        sys.modules,
        "backend.chat.event_outbox_service",
        type("_EventOutboxModule", (), {"chat_event_outbox_service": _EventOutboxService()})(),
    )
    monkeypatch.setattr(chat_service_module.ChatService, "cleanup_expired_upload_sessions", lambda self, force=True: None)

    async def _noop_upload_cleanup_loop(self):
        return

    monkeypatch.setattr(chat_service_module.ChatService, "_run_upload_session_cleanup_loop", _noop_upload_cleanup_loop)

    service = chat_service_module.ChatService()
    await service.start()
    await service.stop()

    assert push_started == [True]
    assert push_stopped == [True]
