"""Mutations must agree across live events, reopened threads and search."""
from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from test_e2e_chat_flow import chat, chat_env, chat_service_module  # noqa: F401
from test_e2e_chat_groups import _create_group


def _ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def _poll(client, drain):
    base = f"/chat/conversations/{_create_group(client)}"
    created = _ok(client.post(f"{base}/messages", json={
        "body": json.dumps({"question": "When?", "options": ["Monday", "Tuesday"], "anonymous": True}),
        "kind": "poll", "client_message_id": "poll-matrix",
    }))
    drain()
    return base, created["id"]


def test_anonymous_poll_events_keep_each_viewers_own_choice(chat_env, monkeypatch):  # noqa: F811
    client, set_user, drain = chat_env
    base, mid = _poll(client, drain)
    events = []

    async def record(*, event_type, payload, user_id=None, user_ids=None, **kwargs):
        if event_type == "chat.message.updated" and payload["id"] == mid:
            for uid in user_ids or [user_id]:
                events.append((uid, payload))

    monkeypatch.setattr(chat.chat_realtime, "publish_user_event", record)
    monkeypatch.setattr(chat.chat_realtime, "publish_user_events", record)
    for voter, index, choices in [
        (2, 0, [None, 0, None]),
        (3, 1, [None, 0, 1]),
        (1, 1, [1, 0, 1]),
        (2, 1, [1, 1, 1]),
        (3, 1, [1, 1, None]),
    ]:
        events.clear()
        set_user(voter)
        ack = _ok(client.post(f"{base}/messages/{mid}/poll-vote", json={"option_index": index}))
        assert ack["poll"]["my_option_index"] == choices[voter - 1]
        drain()
        assert sorted(uid for uid, _ in events) == [1, 2, 3]
        for uid, message in events:
            assert message["is_own"] == (uid == 1)
            assert message["poll"] == {**ack["poll"], "my_option_index": choices[uid - 1]}, uid


@pytest.mark.parametrize("kind", ["poll", "text"])
def test_message_update_keeps_existing_reactions_for_sender_and_peer(chat_env, monkeypatch, kind):  # noqa: F811
    client, set_user, drain = chat_env
    if kind == "poll":
        base, mid = _poll(client, drain)
    else:
        base = f"/chat/conversations/{_create_group(client)}"
        mid = _ok(client.post(f"{base}/messages", json={"body": "Before"}))["id"]
        drain()
    url = f"{base}/messages/{mid}"
    set_user(2)
    reactions = _ok(client.post(f"{url}/reactions", json={"emoji": "\U0001f44d"}))["reactions"]
    updates = {}

    async def record(*, event_type, payload, user_id=None, user_ids=None, **kwargs):
        if event_type == "chat.message.updated" and payload["id"] == mid:
            for uid in user_ids or [user_id]:
                updates[uid] = payload["reactions"]

    monkeypatch.setattr(chat.chat_realtime, "publish_user_event", record)
    monkeypatch.setattr(chat.chat_realtime, "publish_user_events", record)
    set_user(1)
    if kind == "poll":
        _ok(client.post(f"{url}/poll-vote", json={"option_index": 1}))
    else:
        edited = _ok(client.patch(url, json={"body": "After"}))
        assert edited["reactions"] == reactions
    drain()
    assert updates == {uid: reactions for uid in (1, 2, 3)}


@pytest.mark.parametrize("route", ["messages", "thread-bootstrap?lightweight=0", "thread-bootstrap?lightweight=1"])
def test_reopening_poll_after_vote_and_close_keeps_live_state(chat_env, route):  # noqa: F811
    client, set_user, drain = chat_env
    base, mid = _poll(client, drain)

    def reopen(uid):
        set_user(uid)
        rows = _ok(client.get(f"{base}/{route}"))["items"]
        return next(row["poll"] for row in rows if row["id"] == mid)

    assert [reopen(uid)["total_voters"] for uid in (1, 2, 3)] == [0, 0, 0]
    set_user(2)
    vote = _ok(client.post(f"{base}/messages/{mid}/poll-vote", json={"option_index": 1}))
    drain()
    for uid in (1, 2, 3):
        assert reopen(uid) == {**vote["poll"], "my_option_index": 1 if uid == 2 else None}
    assert client.post(f"{base}/messages/{mid}/poll-close").status_code == 403
    set_user(1)
    _ok(client.post(f"{base}/messages/{mid}/poll-close"))
    drain()
    for uid in (1, 2, 3):
        assert reopen(uid) == {**vote["poll"], "closed": True, "my_option_index": 1 if uid == 2 else None}


@pytest.mark.parametrize("route", ["messages", "thread-bootstrap?lightweight=0"])
def test_reopening_thread_after_reaction_toggle_matches_hydration(chat_env, route):  # noqa: F811
    client, set_user, drain = chat_env
    base = f"/chat/conversations/{_create_group(client)}"
    mid = _ok(client.post(f"{base}/messages", json={"body": "Lunch"}))["id"]
    drain()

    def reopen():
        rows = _ok(client.get(f"{base}/{route}"))["items"]
        return next(row["reactions"] for row in rows if row["id"] == mid)

    assert reopen() == []
    emoji = "\U0001f44d"
    for expected in ([{"emoji": emoji, "count": 1, "user_ids": [2]}], []):
        set_user(2)
        result = _ok(client.post(f"{base}/messages/{mid}/reactions", json={"emoji": emoji}))
        assert result["reactions"] == expected
        set_user(1)
        hydrated = _ok(client.get(f"{base}/messages/hydrate", params={"message_ids": mid}))
        assert hydrated["items"][0]["reactions"] == expected
        assert reopen() == expected


def test_second_worker_refreshes_poll_and_reactions_without_waiting_for_a_frame(chat_env, monkeypatch):  # noqa: F811
    client, set_user, drain = chat_env
    base, mid = _poll(client, drain)
    # Separate service instances share the fixture DB but neither memory nor a relay.
    monkeypatch.setenv("CHAT_REALTIME_TRANSPORT", "postgres")
    reader, writer = chat_service_module.ChatService(), chat_service_module.ChatService()
    url = f"{base}/messages/{mid}"
    routes = ["messages", "thread-bootstrap?lightweight=0", f"thread-bootstrap?lightweight=1&focus_message_id={mid}"]

    def read(route):
        rows = _ok(client.get(f"{base}/{route}"))["items"]
        return next(row for row in rows if row["id"] == mid)

    set_user(2)
    monkeypatch.setattr(chat, "chat_service", reader)
    for route in routes:
        assert read(route)["poll"]["total_voters"] == 0
    monkeypatch.setattr(chat, "chat_service", writer)
    _ok(client.post(f"{url}/poll-vote", json={"option_index": 0}))
    drain()
    reaction = _ok(client.post(f"{url}/reactions", json={"emoji": "\U0001f44d"}))
    set_user(1)
    _ok(client.post(f"{url}/poll-close"))
    drain()
    monkeypatch.setattr(chat, "chat_service", reader)
    set_user(2)
    for route in routes:
        row = read(route)
        assert row["poll"]["closed"] and json.loads(row["body"])["closed"]
        assert row["poll"]["my_option_index"] == 0 and row["poll"]["total_voters"] == 1
        if "lightweight=1" not in route:
            assert row["reactions"] == reaction["reactions"]


def test_history_started_before_a_vote_does_not_poison_the_next_open(chat_env, monkeypatch):  # noqa: F811
    client, set_user, drain = chat_env
    base, mid = _poll(client, drain)
    set_user(2)
    entered, resume = Event(), Event()
    serialize = chat.chat_service._serialize_thread_messages_payload

    def pause_after_read(**kwargs):
        result = serialize(**kwargs)
        if not entered.is_set():
            entered.set()
            assert resume.wait(timeout=10)
        return result

    monkeypatch.setattr(chat.chat_service, "_serialize_thread_messages_payload", pause_after_read)
    url = f"{base}/messages?limit=23"
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(client.get, url)
        try:
            assert entered.wait(timeout=10)
            _ok(client.post(f"{base}/messages/{mid}/poll-vote", json={"option_index": 1}))
        finally:
            resume.set()
        _ok(first.result(timeout=10))
    drain()
    rows = _ok(client.get(url))["items"]
    assert next(row for row in rows if row["id"] == mid)["poll"]["my_option_index"] == 1


def test_late_edit_cannot_restore_a_deleted_pin_or_search_result(chat_env, monkeypatch):  # noqa: F811
    client, set_user, drain = chat_env
    base = f"/chat/conversations/{_create_group(client)}"
    mid = _ok(client.post(f"{base}/messages", json={"body": "beforematrix"}))["id"]
    drain()
    url = f"{base}/messages/{mid}"
    _ok(client.put(f"{base}/pinned-messages/{mid}"))
    set_user(2)
    assert client.patch(url, json={"body": "foreign"}).status_code == 403
    assert _ok(client.get(f"{base}/thread-bootstrap"))["pinned_message"]["preview"] == "beforematrix"
    set_user(1)
    _ok(client.patch(url, json={"body": "aftermatrix"}))
    drain()
    set_user(2)
    assert _ok(client.get(f"{base}/thread-bootstrap"))["pinned_message"]["preview"] == "aftermatrix"
    assert not _ok(client.get(f"{base}/messages/search", params={"q": "beforematrix"}))["items"]
    assert _ok(client.get(f"{base}/messages/search", params={"q": "aftermatrix"}))["items"][0]["id"] == mid
    set_user(1)
    edit = chat.chat_service.edit_message
    entered, resume = Event(), Event()

    def delay_edit(**kwargs):
        entered.set()
        assert resume.wait(timeout=10)
        return edit(**kwargs)

    monkeypatch.setattr(chat.chat_service, "edit_message", delay_edit)
    with ThreadPoolExecutor(max_workers=1) as pool:
        late = pool.submit(client.patch, url, json={"body": "latematrix"})
        try:
            assert entered.wait(timeout=10)
            assert _ok(client.delete(url))["is_deleted"]
        finally:
            resume.set()
        assert late.result(timeout=10).status_code in (400, 422)
    drain()
    set_user(2)
    opened = _ok(client.get(f"{base}/thread-bootstrap"))
    assert not opened["pinned_messages"]
    assert next(item for item in opened["items"] if item["id"] == mid)["is_deleted"]
    for query in ("aftermatrix", "latematrix"):
        assert not _ok(client.get("/chat/messages/search", params={"q": query}))["items"]
