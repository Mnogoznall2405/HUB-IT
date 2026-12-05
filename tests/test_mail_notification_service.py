from __future__ import annotations

import asyncio
import importlib
import logging
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

notification_module = importlib.import_module("backend.services.mail_notification_service")


@pytest.fixture(autouse=True)
def isolate_shared_snapshot_store(monkeypatch):
    def read_notification_feeds(*, user_ids):
        return {}

    def persist_notification_results(**_kwargs):
        return None

    def persist_notification_checkpoints(**_kwargs):
        return None

    monkeypatch.setattr(
        notification_module.mail_runtime_snapshot_service,
        "read_notification_feeds",
        read_notification_feeds,
    )
    monkeypatch.setattr(
        notification_module.mail_runtime_snapshot_service,
        "persist_notification_results",
        persist_notification_results,
    )
    monkeypatch.setattr(
        notification_module.mail_runtime_snapshot_service,
        "persist_notification_checkpoints",
        persist_notification_checkpoints,
    )


def _candidate(user_id: int, *, session_id: str | None = None) -> dict:
    payload = {
        "user": {
            "id": user_id,
            "role": "viewer",
            "is_active": True,
            "use_custom_permissions": False,
            "custom_permissions": [],
            "auth_source": "local",
        },
        "session_context": {},
    }
    if session_id:
        payload["session_context"] = {"session_id": session_id}
    return payload


def _feed(message_id: str, unread_count: int, *, subject: str = "Subject", sender: str = "Sender") -> dict:
    return {
        "total_unread": unread_count,
        "items": [
            {
                "id": message_id,
                "received_at": f"2026-04-16T21:57:{unread_count:02d}Z",
                "subject": subject,
                "sender": sender,
                "body_preview": f"preview-{message_id}",
                "mailbox_id": "mbox-1",
                "mailbox_label": "Primary",
                "mailbox_email": "mail@example.com",
                "folder": "inbox",
            }
        ],
    }


def test_should_emit_when_latest_message_changes_without_unread_growth():
    service = notification_module.MailNotificationService()

    assert service._should_emit(
        previous=notification_module.MailNotificationSnapshot(
            unread_count=2,
            last_message_id="msg-1",
            last_received_at="2026-06-09T08:00:00Z",
        ),
        current=notification_module.MailNotificationSnapshot(
            unread_count=2,
            last_message_id="msg-2",
            last_received_at="2026-06-09T08:01:00Z",
        ),
    )


def test_snapshot_ttl_exceeds_poll_interval_by_default(monkeypatch):
    service = notification_module.MailNotificationService()
    monkeypatch.setenv("MAIL_NOTIFICATION_POLL_INTERVAL_SEC", "90")
    monkeypatch.delenv("MAIL_NOTIFICATION_SNAPSHOT_TTL_SEC", raising=False)

    assert service.poll_interval_sec == 90
    assert service.snapshot_ttl_sec == 180
    assert service.snapshot_ttl_sec > service.poll_interval_sec


def test_snapshot_ttl_env_override_respects_minimum_slack(monkeypatch):
    service = notification_module.MailNotificationService()
    monkeypatch.setenv("MAIL_NOTIFICATION_POLL_INTERVAL_SEC", "90")
    monkeypatch.setenv("MAIL_NOTIFICATION_SNAPSHOT_TTL_SEC", "100")

    assert service.snapshot_ttl_sec == 120


@pytest.mark.asyncio
async def test_poll_once_persists_snapshots_with_snapshot_ttl(monkeypatch):
    service = notification_module.MailNotificationService()
    persist_kwargs = {}

    def _candidates():
        return [_candidate(11, session_id="sess-11")]

    def _feed_sync(*, user_id: int, session_id: str | None):
        return _feed("msg-11", 1)

    def _persist(*, results, ttl_seconds):
        persist_kwargs["results"] = results
        persist_kwargs["ttl_seconds"] = ttl_seconds

    async def _fake_to_thread(func, /, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setenv("MAIL_NOTIFICATION_POLL_INTERVAL_SEC", "90")
    monkeypatch.delenv("MAIL_NOTIFICATION_SNAPSHOT_TTL_SEC", raising=False)
    monkeypatch.setattr(service, "_iter_candidate_users", _candidates)
    monkeypatch.setattr(service, "_list_notification_feed_sync", _feed_sync)
    monkeypatch.setattr(
        notification_module.mail_runtime_snapshot_service,
        "persist_notification_results",
        _persist,
    )
    monkeypatch.setattr(notification_module.asyncio, "to_thread", _fake_to_thread)

    await service.poll_once()

    assert persist_kwargs["ttl_seconds"] == service.snapshot_ttl_sec
    assert persist_kwargs["ttl_seconds"] == 180


@pytest.mark.asyncio
async def test_poll_once_offloads_candidate_discovery_and_first_snapshot_does_not_notify(monkeypatch, caplog):
    service = notification_module.MailNotificationService()
    thread_calls = []
    send_calls = []

    def _candidates():
        return [_candidate(1, session_id="sess-1")]

    def _feed_sync(*, user_id: int, session_id: str | None):
        assert user_id == 1
        assert session_id == "sess-1"
        return _feed("msg-1", 1)

    def _send_sync(**kwargs):
        send_calls.append(kwargs)

    async def _fake_to_thread(func, /, *args, **kwargs):
        thread_calls.append(getattr(func, "__name__", repr(func)))
        return func(*args, **kwargs)

    monkeypatch.setattr(service, "_iter_candidate_users", _candidates)
    monkeypatch.setattr(service, "_list_notification_feed_sync", _feed_sync)
    monkeypatch.setattr(service, "_send_notification_sync", _send_sync)
    monkeypatch.setattr(notification_module.asyncio, "to_thread", _fake_to_thread)
    caplog.set_level(logging.INFO)

    await service.poll_once()

    assert thread_calls[:2] == ["_candidates", "_feed_sync"]
    assert thread_calls.count("persist_notification_results") == 1
    assert send_calls == []
    assert service._snapshots[1].last_message_id == "msg-1"
    assert "candidate_count=1" in caplog.text
    assert "fetched_count=1" in caplog.text
    assert "notified_count=0" in caplog.text


@pytest.mark.asyncio
async def test_poll_once_emits_notification_on_unread_increase_and_offloads_push(monkeypatch):
    service = notification_module.MailNotificationService()
    thread_calls = []
    send_calls = []
    realtime_calls = []
    feeds = iter([_feed("msg-1", 1), _feed("msg-2", 2, subject="New subject")])

    def _candidates():
        return [_candidate(2, session_id="sess-2")]

    def _feed_sync(*, user_id: int, session_id: str | None):
        assert user_id == 2
        assert session_id == "sess-2"
        return next(feeds)

    def _send_sync(**kwargs):
        send_calls.append(kwargs)
        return SimpleNamespace(sent=1, failed=0, disabled=0)

    async def _fake_to_thread(func, /, *args, **kwargs):
        thread_calls.append(getattr(func, "__name__", repr(func)))
        return func(*args, **kwargs)

    monkeypatch.setattr(service, "_iter_candidate_users", _candidates)
    monkeypatch.setattr(service, "_list_notification_feed_sync", _feed_sync)
    monkeypatch.setattr(service, "_send_notification_sync", _send_sync)
    monkeypatch.setattr(
        notification_module.hub_realtime_publisher,
        "publish_user_event",
        lambda **kwargs: realtime_calls.append(kwargs) or True,
    )
    monkeypatch.setattr(notification_module.asyncio, "to_thread", _fake_to_thread)

    await service.poll_once()
    await service.poll_once()

    assert send_calls and len(send_calls) == 1
    assert send_calls[0]["recipient_user_id"] == 2
    assert send_calls[0]["title"] == "New subject"
    assert send_calls[0]["tag"] == "mail:msg-2"
    assert send_calls[0]["route"].endswith("message=msg-2&mailbox_id=mbox-1")
    assert thread_calls.count("_send_sync") == 1
    assert realtime_calls == [{
        "recipient_user_id": 2,
        "event_type": "mail.message.received",
        "event_id": realtime_calls[0]["event_id"],
        "payload": {
            "message_id": "msg-2",
            "mailbox_id": "mbox-1",
            "folder": "inbox",
            "received_at": "2026-04-16T21:57:02Z",
            "unread_count": 2,
        },
    }]
    assert realtime_calls[0]["event_id"].startswith("mail-received:2:")


@pytest.mark.asyncio
async def test_poll_once_retries_same_mail_when_push_delivery_fully_fails(monkeypatch):
    service = notification_module.MailNotificationService()
    send_calls = []
    feeds = iter([
        _feed("msg-1", 1),
        _feed("msg-2", 2, subject="Retry subject"),
        _feed("msg-2", 2, subject="Retry subject"),
    ])

    def _candidates():
        return [_candidate(7, session_id="sess-7")]

    def _feed_sync(*, user_id: int, session_id: str | None):
        assert user_id == 7
        assert session_id == "sess-7"
        return next(feeds)

    def _send_sync(**kwargs):
        send_calls.append(kwargs)
        return SimpleNamespace(sent=0, failed=1, disabled=0)

    async def _fake_to_thread(func, /, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setattr(service, "_iter_candidate_users", _candidates)
    monkeypatch.setattr(service, "_list_notification_feed_sync", _feed_sync)
    monkeypatch.setattr(service, "_send_notification_sync", _send_sync)
    monkeypatch.setattr(notification_module.asyncio, "to_thread", _fake_to_thread)

    await service.poll_once()
    await service.poll_once()
    await service.poll_once()

    assert [item["tag"] for item in send_calls] == ["mail:msg-2", "mail:msg-2"]
    assert service._snapshots[7].last_message_id == "msg-1"


@pytest.mark.asyncio
async def test_poll_once_retries_when_no_push_subscription_received_the_mail(monkeypatch):
    service = notification_module.MailNotificationService()
    send_calls = []
    checkpoint_writes = []
    feeds = iter([
        _feed("msg-1", 1),
        _feed("msg-2", 2, subject="Waiting for subscription"),
        _feed("msg-2", 2, subject="Waiting for subscription"),
    ])

    monkeypatch.setattr(service, "_iter_candidate_users", lambda: [_candidate(9)])
    monkeypatch.setattr(
        service,
        "_list_notification_feed_sync",
        lambda **_kwargs: next(feeds),
    )

    def _send_sync(**kwargs):
        send_calls.append(kwargs)
        return SimpleNamespace(sent=0, failed=0, disabled=0)

    async def _fake_to_thread(func, /, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setattr(service, "_send_notification_sync", _send_sync)
    monkeypatch.setattr(
        notification_module.mail_runtime_snapshot_service,
        "persist_notification_checkpoints",
        lambda *, feeds_by_user_id: checkpoint_writes.append(dict(feeds_by_user_id)),
    )
    monkeypatch.setattr(notification_module.asyncio, "to_thread", _fake_to_thread)

    await service.poll_once()
    await service.poll_once()
    await service.poll_once()

    assert [item["tag"] for item in send_calls] == ["mail:msg-2", "mail:msg-2"]
    assert service._snapshots[9].last_message_id == "msg-1"
    assert [feed[9]["items"][0]["id"] for feed in checkpoint_writes] == ["msg-1"]


def test_should_emit_when_newest_message_was_read_before_poll():
    service = notification_module.MailNotificationService()

    assert service._should_emit(
        previous=notification_module.MailNotificationSnapshot(
            unread_count=0,
            last_message_id="msg-1",
            last_received_at="2026-07-23T05:20:00Z",
        ),
        current=notification_module.MailNotificationSnapshot(
            unread_count=0,
            last_message_id="msg-2",
            last_received_at="2026-07-23T05:24:01Z",
        ),
    )


def test_should_not_emit_old_read_mail_when_upgrading_empty_legacy_checkpoint():
    service = notification_module.MailNotificationService()

    assert not service._should_emit(
        previous=notification_module.MailNotificationSnapshot(
            unread_count=0,
            last_message_id="",
            last_received_at="",
        ),
        current=notification_module.MailNotificationSnapshot(
            unread_count=0,
            last_message_id="existing-read-message",
            last_received_at="2026-07-23T05:24:01Z",
        ),
    )


def test_should_not_emit_when_reading_latest_reveals_an_older_message():
    service = notification_module.MailNotificationService()

    assert not service._should_emit(
        previous=notification_module.MailNotificationSnapshot(
            unread_count=2,
            last_message_id="newest-message",
            last_received_at="2026-07-23T05:24:01Z",
        ),
        current=notification_module.MailNotificationSnapshot(
            unread_count=1,
            last_message_id="older-message",
            last_received_at="2026-07-23T05:20:00Z",
        ),
    )


def test_should_emit_when_newer_message_arrives_with_older_wall_clock_tz():
    """Cross-tz regression: '08:00+00:00' is newer than '10:00+03:00' in UTC
    even though the wall-clock string sorts earlier."""
    service = notification_module.MailNotificationService()

    assert service._should_emit(
        previous=notification_module.MailNotificationSnapshot(
            unread_count=0,
            last_message_id="msg-1",
            last_received_at="2026-07-23T10:00:00+03:00",
        ),
        current=notification_module.MailNotificationSnapshot(
            unread_count=0,
            last_message_id="msg-2",
            last_received_at="2026-07-23T08:00:00+00:00",
        ),
    )


def test_should_not_emit_when_older_message_arrives_with_newer_wall_clock_tz():
    service = notification_module.MailNotificationService()

    assert not service._should_emit(
        previous=notification_module.MailNotificationSnapshot(
            unread_count=0,
            last_message_id="msg-1",
            last_received_at="2026-07-23T08:30:00+00:00",
        ),
        current=notification_module.MailNotificationSnapshot(
            unread_count=0,
            last_message_id="msg-2",
            last_received_at="2026-07-23T10:00:00+03:00",
        ),
    )


def test_worker_notification_feed_includes_read_messages(monkeypatch):
    service = notification_module.MailNotificationService()
    calls = []

    def _list_notification_feed(**kwargs):
        calls.append(kwargs)
        return {"total_unread": 0, "items": []}

    monkeypatch.setattr(notification_module.mail_service, "list_notification_feed", _list_notification_feed)

    assert service._list_notification_feed_sync(user_id=38, session_id=None) == {
        "total_unread": 0,
        "items": [],
    }
    assert len(calls) == 1
    assert {k: calls[0][k] for k in ("user_id", "limit", "unread_only")} == {
        "user_id": 38,
        "limit": 5,
        "unread_only": False,
    }


@pytest.mark.asyncio
async def test_poll_once_restores_persisted_baseline_after_worker_restart(monkeypatch):
    service = notification_module.MailNotificationService()
    send_calls = []

    monkeypatch.setattr(service, "_iter_candidate_users", lambda: [_candidate(12)])
    monkeypatch.setattr(
        service,
        "_list_notification_feed_sync",
        lambda **_kwargs: _feed("msg-2", 2, subject="Arrived while worker restarted"),
    )
    monkeypatch.setattr(
        notification_module.mail_runtime_snapshot_service,
        "read_notification_feeds",
        lambda *, user_ids: {12: _feed("msg-1", 1)},
        raising=False,
    )
    monkeypatch.setattr(
        service,
        "_send_notification_sync",
        lambda **kwargs: send_calls.append(kwargs) or SimpleNamespace(sent=1, failed=0, disabled=0),
    )

    async def _fake_to_thread(func, /, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setattr(notification_module.asyncio, "to_thread", _fake_to_thread)

    await service.poll_once()

    assert [item["tag"] for item in send_calls] == ["mail:msg-2"]



@pytest.mark.asyncio
async def test_poll_once_limits_concurrency_and_isolates_user_failures(monkeypatch, caplog):
    service = notification_module.MailNotificationService()
    thread_calls = []
    send_calls = []
    active = 0
    max_active = 0

    def _candidates():
        return [_candidate(1), _candidate(2), _candidate(3), _candidate(4), _candidate(5)]

    def _feed_sync(*, user_id: int, session_id: str | None):
        if user_id == 3:
            raise notification_module.MailServiceError("boom")
        return _feed(f"msg-{user_id}", 1)

    def _send_sync(**kwargs):
        send_calls.append(kwargs)

    async def _fake_to_thread(func, /, *args, **kwargs):
        nonlocal active, max_active
        name = getattr(func, "__name__", repr(func))
        thread_calls.append(name)
        if name == "_feed_sync":
            active += 1
            max_active = max(max_active, active)
            try:
                await asyncio.sleep(0.01)
                return func(*args, **kwargs)
            finally:
                active -= 1
        return func(*args, **kwargs)

    monkeypatch.setenv("MAIL_NOTIFICATION_MAX_CONCURRENCY", "2")
    monkeypatch.setattr(service, "_iter_candidate_users", _candidates)
    monkeypatch.setattr(service, "_list_notification_feed_sync", _feed_sync)
    monkeypatch.setattr(service, "_send_notification_sync", _send_sync)
    monkeypatch.setattr(notification_module.asyncio, "to_thread", _fake_to_thread)
    caplog.set_level(logging.INFO)

    await service.poll_once()

    assert max_active == 2
    assert service._snapshots.keys() == {1, 2, 4, 5}
    assert 3 not in service._snapshots
    assert send_calls == []
    assert "error_count=1" in caplog.text
    assert thread_calls.count("_feed_sync") == 5


def _ldap_user(user_id: int) -> dict:
    return {
        "id": user_id,
        "role": "viewer",
        "is_active": True,
        "use_custom_permissions": False,
        "custom_permissions": [],
        "auth_source": "ldap",
    }


def _patch_candidate_sources(monkeypatch, *, users, mailboxes_by_user, contexts_by_user=None):
    contexts = contexts_by_user or {}
    monkeypatch.setattr(
        notification_module.session_service,
        "list_sessions",
        lambda active_only=True: [{"session_id": f"sess-{u['id']}", "user_id": u["id"]} for u in users],
    )
    monkeypatch.setattr(notification_module.user_service, "list_users", lambda: users)
    monkeypatch.setattr(
        notification_module.authorization_service, "has_permission", lambda *_a, **_k: True
    )
    monkeypatch.setattr(
        notification_module.notification_preferences_service, "is_enabled", lambda **_k: True
    )
    monkeypatch.setattr(
        notification_module.mail_service,
        "list_user_mailboxes",
        lambda *, user_id, include_inactive=False: mailboxes_by_user[user_id],
    )
    monkeypatch.setattr(
        notification_module.session_auth_context_service,
        "get_latest_active_context_for_user",
        lambda user_id, active_session_ids=None: contexts.get(user_id),
    )
    monkeypatch.setattr(
        notification_module.MailNotificationService,
        "_active_push_subscription_user_ids",
        lambda self: set(),
    )


def test_ldap_user_with_saved_password_is_polled_without_session_context(monkeypatch):
    saved = [{"mail_is_configured": True, "mail_auth_mode": "manual"}]
    ad_session_only = [{"mail_is_configured": True, "mail_auth_mode": "ad_auto"}]
    _patch_candidate_sources(
        monkeypatch,
        users=[_ldap_user(1), _ldap_user(2), _ldap_user(3)],
        mailboxes_by_user={1: saved, 2: ad_session_only, 3: ad_session_only},
        contexts_by_user={3: {"session_id": "sess-3"}},
    )

    candidates = notification_module.MailNotificationService()._iter_candidate_users()

    by_user = {item["user"]["id"]: item["session_context"] for item in candidates}
    assert by_user == {1: None, 3: {"session_id": "sess-3"}}


def test_candidates_rotate_so_every_user_is_served_when_over_batch_size(monkeypatch):
    saved = [{"mail_is_configured": True, "mail_auth_mode": "manual"}]
    users = [_ldap_user(i) for i in range(1, 6)]
    _patch_candidate_sources(
        monkeypatch, users=users, mailboxes_by_user={u["id"]: saved for u in users}
    )
    monkeypatch.setenv("MAIL_NOTIFICATION_BATCH_SIZE", "2")
    service = notification_module.MailNotificationService()

    served = [
        [item["user"]["id"] for item in service._iter_candidate_users()] for _ in range(4)
    ]

    assert served == [[1, 2], [3, 4], [5, 1], [2, 3]]


def test_rejected_mailbox_is_suspended_until_cooldown_or_credentials_change(monkeypatch):
    service = notification_module.MailNotificationService()
    calls: list[dict] = []
    fingerprint = {"value": "old"}

    def _list_feed(*, user_id, limit, unread_only, skip_mailbox_ids=None, auth_failed_mailbox_ids=None):
        calls.append({"skip": set(skip_mailbox_ids or ())})
        if "stale" not in (skip_mailbox_ids or ()):
            auth_failed_mailbox_ids.append("stale")
        return {"items": [], "total_unread": 0}

    monkeypatch.setattr(notification_module.mail_service, "list_notification_feed", _list_feed)
    monkeypatch.setattr(
        notification_module.mail_service,
        "mailbox_credential_fingerprint",
        lambda *, user_id, mailbox_id: fingerprint["value"],
    )
    monkeypatch.setenv("MAIL_NOTIFICATION_AUTH_FAILURE_COOLDOWN_SEC", "3600")

    service._list_notification_feed_sync(user_id=7, session_id=None)
    service._list_notification_feed_sync(user_id=7, session_id=None)
    assert [c["skip"] for c in calls] == [set(), {"stale"}]

    # The user saved a new password: the mailbox is tried again.
    fingerprint["value"] = "new"
    service._list_notification_feed_sync(user_id=7, session_id=None)
    assert calls[-1]["skip"] == set()
    assert (7, "stale") in service._auth_suspensions  # rejected again with the new one

    # Cooldown elapsed: tried again even with unchanged credentials.
    resume_at, saved_fingerprint = service._auth_suspensions[(7, "stale")]
    service._auth_suspensions[(7, "stale")] = (0.0, saved_fingerprint)
    service._list_notification_feed_sync(user_id=7, session_id=None)
    assert calls[-1]["skip"] == set()


def test_notification_feed_does_not_touch_skipped_mailboxes_and_reports_auth_failures(monkeypatch):
    mail_module = importlib.import_module("backend.services.mail_service")
    listed: list[str] = []
    unread_calls: list[str] = []

    class _FakeMailService(mail_module.MailService):
        def __init__(self):
            pass

        def _cache_get(self, **_kwargs):
            return None

        def _cache_set(self, **_kwargs):
            pytest.fail("incomplete payload must not be cached")

        def _cached_unread_count(self, **_kwargs):
            return None

        def _list_user_mailboxes_rows(self, **_kwargs):
            return [{"id": "ok"}, {"id": "bad"}, {"id": "skipped"}]

        def list_messages(self, *, mailbox_id, **_kwargs):
            listed.append(mailbox_id)
            if mailbox_id == "bad":
                raise mail_module.MailServiceError("Invalid credentials", code="MAIL_AUTH_INVALID")
            return {"items": [{"id": "m1", "received_at": "2026-10-13T10:00:00Z"}]}

        def _get_mailbox_unread_count(self, *, user_id: int, mailbox_id: str) -> int:
            unread_calls.append(mailbox_id)
            return 4

        def _serialize_mailbox_entry(self, **_kwargs):
            return {"label": "L", "mailbox_email": "e@x"}

    monkeypatch.setattr(mail_module.user_service, "get_by_id", lambda _uid: {})
    failed: list[str] = []

    payload = mail_module.MailService.list_notification_feed(
        _FakeMailService(),
        user_id=5,
        limit=5,
        unread_only=False,
        skip_mailbox_ids={"skipped"},
        auth_failed_mailbox_ids=failed,
    )

    assert set(listed) == {"ok", "bad"}
    assert "skipped" not in listed
    assert failed == ["bad"]
    # The explicit skip and the mailbox whose listing failed are both excluded
    # before unread counting; only the readable mailbox is queried.
    assert unread_calls == ["ok"]
    assert payload["total_unread"] == 4
    assert [item["mailbox_id"] for item in payload["items"]] == ["ok"]
    assert payload["partial"] is True
    assert set(payload["incomplete_mailboxes"]) == {"skipped", "bad"}


class _FanoutProbeMailService:
    """Small MailService double for fan-out races/deadlines.

    These are concurrency properties of the concrete service orchestration; an
    HTTP boundary test cannot deterministically observe them without a live
    multi-mailbox Exchange fixture.
    """

    def __init__(self, *, rows, list_delay=0.0, unread_delay=0.0, slow_listing=None, slow_unread=None):
        import threading

        self._rows = list(rows)
        self._list_delay = float(list_delay)
        self._unread_delay = float(unread_delay)
        self._slow_listing = dict(slow_listing or {})
        self._slow_unread = dict(slow_unread or {})
        self.active = 0
        self.max_active = 0
        self.listed: list[str] = []
        self.unread_calls: list[str] = []
        self.session_ids: list[str | None] = []
        self.cache_writes: list[str] = []
        self._lock = threading.Lock()

    def _set_request_metric(self, *_args, **_kwargs):
        return None

    def _cache_get(self, **_kwargs):
        return None

    def _cache_set(self, *, bucket, value, **_kwargs):
        self.cache_writes.append(bucket)
        return value

    def _cached_unread_count(self, **_kwargs):
        return None

    def _list_user_mailboxes_rows(self, **_kwargs):
        return list(self._rows)

    def _serialize_mailbox_entry(self, *, mailbox_row, **_kwargs):
        return {"label": mailbox_row["id"], "mailbox_email": f"{mailbox_row['id']}@example.test"}

    def _enter_io(self):
        with self._lock:
            self.active += 1
            self.max_active = max(self.max_active, self.active)

    def _leave_io(self):
        with self._lock:
            self.active -= 1

    def list_messages(self, *, mailbox_id, **_kwargs):
        import time

        from backend.services.request_auth_context_service import get_request_session_id

        self._enter_io()
        try:
            with self._lock:
                self.listed.append(mailbox_id)
                self.session_ids.append(get_request_session_id())
            time.sleep(self._slow_listing.get(mailbox_id, self._list_delay))
            return {
                "items": [
                    {
                        "id": f"msg-{mailbox_id}",
                        "received_at": "2026-10-13T10:00:00Z",
                        "subject": mailbox_id,
                    }
                ]
            }
        finally:
            self._leave_io()

    def _get_mailbox_unread_count(self, *, user_id: int, mailbox_id: str) -> int:
        import time

        self._enter_io()
        try:
            with self._lock:
                self.unread_calls.append(mailbox_id)
            time.sleep(self._slow_unread.get(mailbox_id, self._unread_delay))
            return 1
        finally:
            self._leave_io()


def _probe_mail_service(mail_module, probe, *, wall_timeout=1.0, mailbox_timeout=0.5):
    class _ProbeService(mail_module.MailService):
        def __init__(self):
            pass

        @property
        def mailbox_fanout_workers(self):
            return 3

        @property
        def mailbox_fanout_wall_timeout_sec(self):
            return wall_timeout

        @property
        def mailbox_fanout_mailbox_timeout_sec(self):
            return mailbox_timeout

        def _set_request_metric(self, *args, **kwargs):
            return probe._set_request_metric(*args, **kwargs)

        def _cache_get(self, **kwargs):
            return probe._cache_get(**kwargs)

        def _cache_set(self, **kwargs):
            return probe._cache_set(**kwargs)

        def _cached_unread_count(self, **kwargs):
            return probe._cached_unread_count(**kwargs)

        def _list_user_mailboxes_rows(self, **kwargs):
            return probe._list_user_mailboxes_rows(**kwargs)

        def _serialize_mailbox_entry(self, **kwargs):
            return probe._serialize_mailbox_entry(**kwargs)

        def list_messages(self, **kwargs):
            return probe.list_messages(**kwargs)

        def _get_mailbox_unread_count(self, **kwargs):
            return probe._get_mailbox_unread_count(**kwargs)

    return _ProbeService()


def test_notification_feed_fans_out_mailboxes_bounded_and_copies_auth_context(monkeypatch):
    mail_module = importlib.import_module("backend.services.mail_service")
    from backend.services.request_auth_context_service import pop_request_session_id, push_request_session_id

    rows = [{"id": f"mbox-{index}"} for index in range(4)]
    probe = _FanoutProbeMailService(rows=rows, list_delay=0.04, unread_delay=0.02)
    service = _probe_mail_service(mail_module, probe)
    monkeypatch.setattr(mail_module.user_service, "get_by_id", lambda _uid: {})
    session_marker = push_request_session_id("sess-fanout")
    try:
        payload = mail_module.MailService.list_notification_feed(
            service,
            user_id=7,
            limit=10,
            unread_only=True,
        )
    finally:
        pop_request_session_id(session_marker)

    assert len(payload["items"]) == 4
    assert payload["total_unread"] == 4
    assert set(payload) == {"items", "total_unread", "limit"}
    assert probe.max_active > 1, "mailboxes did not overlap"
    assert probe.max_active <= 3, "mailbox fan-out exceeded its bound"
    assert probe.session_ids == ["sess-fanout"] * 4


def test_notification_feed_per_mailbox_deadline_returns_truthful_partial(monkeypatch):
    import time

    mail_module = importlib.import_module("backend.services.mail_service")

    rows = [{"id": "fast"}, {"id": "slow"}]
    probe = _FanoutProbeMailService(
        rows=rows,
        list_delay=0.005,
        unread_delay=0.001,
        slow_listing={"slow": 0.25},
    )
    service = _probe_mail_service(mail_module, probe, wall_timeout=0.30, mailbox_timeout=0.06)
    monkeypatch.setattr(mail_module.user_service, "get_by_id", lambda _uid: {})

    started = time.perf_counter()
    payload = mail_module.MailService.list_notification_feed(
        service,
        user_id=7,
        limit=10,
        unread_only=True,
    )
    duration = time.perf_counter() - started

    assert duration < 0.20
    assert [item["mailbox_id"] for item in payload["items"]] == ["fast"]
    assert payload["total_unread"] == 1
    assert payload["partial"] is True
    assert payload["deadline_exceeded"] is True
    assert payload["incomplete_mailboxes"] == ["slow"]
    assert probe.unread_calls == ["fast"]
    assert "notification_feed" not in probe.cache_writes


def test_notification_feed_wall_deadline_does_not_start_queued_mailboxes(monkeypatch):
    import time

    mail_module = importlib.import_module("backend.services.mail_service")
    rows = [{"id": f"queued-{index}"} for index in range(4)]
    probe = _FanoutProbeMailService(
        rows=rows,
        list_delay=0.001,
        unread_delay=0.001,
        slow_listing={"queued-0": 0.25, "queued-1": 0.25, "queued-2": 0.25},
    )
    service = _probe_mail_service(mail_module, probe, wall_timeout=0.12, mailbox_timeout=0.08)
    monkeypatch.setattr(mail_module.user_service, "get_by_id", lambda _uid: {})

    started = time.perf_counter()
    payload = mail_module.MailService.list_notification_feed(
        service,
        user_id=7,
        limit=10,
        unread_only=True,
    )
    duration = time.perf_counter() - started

    assert duration < 0.24
    assert payload["items"] == []
    assert payload["partial"] is True
    assert payload["deadline_exceeded"] is True
    assert payload["incomplete_mailboxes"] == [f"queued-{index}" for index in range(4)]
    # The first three occupy the bounded worker slots; the fourth must not be
    # started after the wall deadline just because a worker later unblocks.
    assert set(probe.listed) == {"queued-0", "queued-1", "queued-2"}
    assert probe.unread_calls == []


def test_notification_feed_unread_deadline_is_partial_and_not_cached(monkeypatch):
    import time

    mail_module = importlib.import_module("backend.services.mail_service")

    rows = [{"id": "count-fast"}, {"id": "count-slow"}]
    probe = _FanoutProbeMailService(
        rows=rows,
        list_delay=0.002,
        unread_delay=0.001,
        slow_unread={"count-slow": 0.20},
    )
    service = _probe_mail_service(mail_module, probe, wall_timeout=0.30, mailbox_timeout=0.05)
    monkeypatch.setattr(mail_module.user_service, "get_by_id", lambda _uid: {})

    started = time.perf_counter()
    payload = mail_module.MailService.list_notification_feed(
        service,
        user_id=7,
        limit=10,
        unread_only=True,
    )
    duration = time.perf_counter() - started

    assert duration < 0.18
    assert len(payload["items"]) == 2
    assert payload["total_unread"] == 1
    assert payload["partial"] is True
    assert payload["deadline_exceeded"] is True
    assert payload["incomplete_mailboxes"] == ["count-slow"]
    assert "notification_feed" not in probe.cache_writes
