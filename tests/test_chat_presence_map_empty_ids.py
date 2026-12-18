from __future__ import annotations

import asyncio
import sys
import threading
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.chat import chat_presence_service as presence_module  # noqa: E402
from backend.chat.chat_presence_service import ChatPresenceService  # noqa: E402


def _make_presence_service() -> ChatPresenceService:
    # Fake host with only what _get_presence_map touches: no DB, Redis or network.
    host = SimpleNamespace(
        _cache_lock=threading.RLock(),
        _presence_cache=OrderedDict(),
        _PRESENCE_CACHE_TTL_SEC=15,
        _build_presence_payload=lambda **kwargs: {
            "is_online": bool(kwargs["is_online"]),
            "last_seen_at": kwargs["last_seen_at"],
        },
    )
    return ChatPresenceService(host)  # type: ignore[arg-type]


def test_presence_map_empty_ids_never_scans_all_sessions(monkeypatch):
    # Regression guard E2E would miss: an empty id list silently triggered a full
    # session-table scan (a perf cliff, with identical user-visible output).
    calls = []

    # Record instead of raising: the service swallows exceptions from session_service.
    def _forbidden(*args, **kwargs):
        calls.append((args, kwargs))
        return []

    monkeypatch.setattr(presence_module.session_service, "list_sessions", _forbidden)
    monkeypatch.setattr(presence_module.session_service, "list_sessions_by_user_ids", _forbidden)
    service = _make_presence_service()

    assert service._get_presence_map(user_ids=[]) == {}
    assert service._get_presence_map(user_ids=None) == {}
    assert service._get_presence_map(user_ids={0, -5}) == {}
    assert calls == []
    assert service._service._presence_cache == {}


def test_presence_map_with_ids_uses_targeted_lookup(monkeypatch):
    calls = []

    def _by_ids(user_ids, active_only=False):
        calls.append(sorted(user_ids))
        return [
            {
                "user_id": 7,
                "status": "active",
                "last_seen_at": (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat(),
            }
        ]

    monkeypatch.setattr(presence_module.session_service, "list_sessions_by_user_ids", _by_ids)
    monkeypatch.setattr(
        presence_module.session_service,
        "list_sessions",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("global scan not expected")),
    )
    service = _make_presence_service()

    result = service._get_presence_map(user_ids=[7, 0])

    assert calls == [[7]]
    assert result[7]["is_online"] is True


def test_presence_refresh_only_reads_changed_members_and_rejects_stale_fill(monkeypatch):
    from backend.chat import realtime
    from backend.chat.service import ChatService

    presence = _make_presence_service()
    host = presence._service
    calls = []
    now = datetime.now(timezone.utc)
    monkeypatch.setattr(presence_module, "_utc_now", lambda: now)
    monkeypatch.setattr(realtime, "get_chat_presence_snapshot", lambda ids: {})
    monkeypatch.setattr(realtime, "get_chat_socket_last_seen", lambda uid: None)

    def sessions(user_ids, active_only=False):
        calls.append(sorted(user_ids))
        if len(calls) == 2:
            # The user disconnects while their old session query is in flight.
            ChatService.invalidate_presence_cache(host, user_id=7)
        return [
            {"user_id": uid, "status": "active" if len(calls) < 3 else "terminated",
             "last_seen_at": now.isoformat()}
            for uid in user_ids if uid != 9
        ]

    monkeypatch.setattr(presence_module.session_service, "list_sessions_by_user_ids", sessions)
    first = presence._get_presence_map(user_ids=[7, 8, 9])
    assert set(first) == {7, 8}
    first[8]["is_online"] = False
    ChatService.invalidate_presence_cache(host, user_id=7)
    presence._get_presence_map(user_ids=[7, 8, 9])
    assert calls == [[7, 8, 9], [7, 9]]
    now += timedelta(seconds=5)
    result = presence._get_presence_map(user_ids=[7, 8])
    assert calls[-1] == [7] and not result[7]["is_online"] and result[8]["is_online"]
    now += timedelta(seconds=10)
    assert set(presence._get_presence_map(user_ids=[7, 8, 9])) == {7, 8}
    assert calls == [[7, 8, 9], [7, 9], [7], [8, 9]]


def test_remote_presence_invalidates_even_before_any_local_watch(monkeypatch):
    from backend.chat import realtime
    from backend.chat.service import chat_service

    monkeypatch.setattr(chat_service, "_presence_cache", OrderedDict())
    monkeypatch.setattr(realtime, "get_chat_presence_snapshot", lambda ids: {})
    monkeypatch.setattr(realtime, "get_chat_socket_last_seen", lambda uid: None)
    sessions = [{"user_id": 7, "status": "terminated", "last_seen_at": datetime.now(timezone.utc).isoformat()}]
    monkeypatch.setattr(presence_module.session_service, "list_sessions_by_user_ids", lambda *a, **kw: sessions)
    assert not chat_service._get_presence_map(user_ids=[7])[7]["is_online"]
    sessions[0]["status"] = "active"
    asyncio.run(realtime.ChatRealtimeManager().handle_distributed_event({
        "distribution": "presence_watch", "event_type": "chat.presence.updated", "watched_user_id": 7,
    }))
    assert chat_service.get_presence(user_id=7)["is_online"]


def test_cached_group_and_direct_activity_never_impersonate_a_member(monkeypatch):
    service = _make_presence_service()
    now = datetime.now(timezone.utc)
    old = now - timedelta(days=2)
    offline = {"is_online": False, "last_seen_at": old}
    monkeypatch.setattr(service, "_get_presence_map", lambda **kwargs: {7: offline})
    group, direct = service.refresh_presence_on_conversation_items([
        {"last_message_at": now.isoformat(), "member_preview": [{"user": {"id": 7}}]},
        {"updated_at": now.isoformat(), "direct_peer": {"id": 7}},
    ])
    assert group["member_preview"][0]["user"]["presence"] == offline
    assert direct["direct_peer"]["presence"] == offline


def test_last_socket_beats_older_session_but_not_another_live_device(monkeypatch):
    from backend.chat import realtime

    now = datetime.now(timezone.utc)
    closed = now - timedelta(seconds=5)
    monkeypatch.setattr(presence_module, "_utc_now", lambda: now)
    monkeypatch.setattr(realtime, "get_chat_socket_last_seen", lambda uid: closed)
    monkeypatch.setattr(realtime, "get_chat_presence_snapshot", lambda ids: {8: now})
    sessions = [{"user_id": uid, "last_seen_at": (now - timedelta(seconds=age)).isoformat(), "status": "active"}
                for uid, age in [(7, 15), (8, 15), (10, 1)]]
    monkeypatch.setattr(presence_module.session_service, "list_sessions_by_user_ids", lambda *a, **kw: sessions)
    result = _make_presence_service()._get_presence_map(user_ids=[7, 8, 9, 10])
    assert result[7] == result[9] == {"is_online": False, "last_seen_at": closed}
    assert result[8] == {"is_online": True, "last_seen_at": now}
    assert result[10]["is_online"]
