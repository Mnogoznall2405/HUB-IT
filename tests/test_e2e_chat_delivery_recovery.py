"""Chat delivery recovery and enqueue commit/wake guarantees."""
from __future__ import annotations

import asyncio
import importlib
import json
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select

from test_e2e_chat_flow import _public_user, _raw_user, chat_env  # noqa: F401


chat_api = importlib.import_module("backend.api.v1.chat")
chat_db = importlib.import_module("backend.chat.db")
models = importlib.import_module("backend.chat.models")
outbox = importlib.import_module("backend.chat.event_outbox_service")
realtime = importlib.import_module("backend.chat.realtime")
side_effects = importlib.import_module("backend.chat.realtime_side_effects")
ws_commands = importlib.import_module("backend.chat.ws_commands")


@pytest.fixture
def lost_post_send_tasks(chat_env, monkeypatch):
    monkeypatch.setattr(chat_api, "_schedule_chat_message_side_effects", lambda **kwargs: None)
    monkeypatch.setattr(chat_api, "_schedule_ai_run_for_message", lambda **kwargs: None)
    profile = importlib.import_module("backend.chat.latency_profile")
    monkeypatch.setattr(profile, "event_outbox_poll_enabled", lambda: True)
    monkeypatch.setenv("CHAT_EVENT_OUTBOX_ENABLED", "1")
    return chat_env


def _restart_delivery_worker(monkeypatch):
    later = datetime.now(timezone.utc) + timedelta(minutes=10)
    monkeypatch.setattr(outbox, "_utc_now", lambda: later)
    worker = outbox.ChatEventOutboxService()
    result = asyncio.run(worker.poll_once())
    assert result["failed"] == 0
    return worker


def test_ws_committed_sends_cannot_overtake_at_publication(lost_post_send_tasks, monkeypatch):
    client, _, _ = lost_post_send_tasks
    room = client.post("/chat/conversations/direct", json={"peer_user_id": 2}).json()["id"]
    author = _public_user(_raw_user(1, "alice", "Alice Sender", "operator"))
    writer = realtime.ChatRealtimeManager()
    peer = realtime.ChatRealtimeConnection(id="peer", user_id=2, websocket=object(), inbox_subscribed=True)
    writer._connections[peer.id] = peer
    writer._user_connection_ids[2] = {peer.id}
    monkeypatch.setattr(chat_api, "chat_realtime", writer)
    monkeypatch.setattr(side_effects, "chat_realtime", writer)
    monkeypatch.setattr(writer, "_realtime_transport", "postgres")
    monkeypatch.setattr(writer, "_distribution_publish_enabled", lambda: True)
    relayed = []
    monkeypatch.setattr(writer, "_schedule_transport_publish", lambda frame, **kw: relayed.append(frame))
    write = chat_api._run_chat_write_call_with_meta
    first_committed = asyncio.Event()
    second_committed = asyncio.Event()

    async def delayed(*args, **kwargs):
        result = await write(*args, **kwargs)
        if kwargs["body"] == "first":
            first_committed.set()
            await second_committed.wait()
        else:
            second_committed.set()
        return result

    async def ack(*args, **kwargs):
        pass

    monkeypatch.setattr(chat_api, "_run_chat_write_call_with_meta", delayed)
    monkeypatch.setattr(writer, "send_command_ok", ack)

    async def send(key):
        if key == "second":
            await first_committed.wait()
        await ws_commands.dispatch_chat_ws_command(
            current_user=author, connection_id=key, message_type="chat.send_message",
            conversation_id=room, request_id=key, payload={"body": key, "client_message_id": key},
        )

    async def scenario():
        await asyncio.wait_for(asyncio.gather(send("first"), send("second")), timeout=10)

    asyncio.run(scenario())
    frames = [json.loads(peer.outbound_queue.get_nowait()[0]) for _ in range(2)]
    assert [f["payload"]["conversation_seq"] for f in frames] == [1, 2]
    assert [f["payload"]["conversation_seq"] for f in relayed if 2 in f["target_user_ids"]] == [1, 2]


def test_cancelled_ws_publication_cannot_unblock_a_later_send_early():
    from backend.chat.ws_publication import PublicationTurn

    async def scenario():
        first, middle, last = [PublicationTurn("room") for _ in range(3)]
        for turn in (first, middle, last):
            await asyncio.to_thread(turn.reserve)
        try:
            await first.wait()
            waiting = asyncio.create_task(last.wait())
            await asyncio.sleep(0)
            middle.close()
            await asyncio.sleep(0)
            assert not waiting.done()
            other = PublicationTurn("unrelated")
            try:
                await asyncio.wait_for(other.wait(), 1)
            finally:
                other.close()
            first.close()
            await asyncio.wait_for(waiting, 1)
        finally:
            for turn in (first, middle, last):
                turn.close()
        await asyncio.to_thread(middle.reserve)
        retry = PublicationTurn("room")
        try:
            await asyncio.wait_for(retry.wait(), 1)
        finally:
            retry.close()

    asyncio.run(scenario())


def test_http_send_updates_authors_open_socket_once_on_retry(chat_env, monkeypatch):
    client, _, drain = chat_env
    room = client.post("/chat/conversations/direct", json={"peer_user_id": 2}).json()["id"]
    manager = realtime.ChatRealtimeManager()
    tab = realtime.ChatRealtimeConnection(id="author", user_id=1, websocket=object(), conversation_ids={room})
    manager._connections[tab.id] = tab
    manager._user_connection_ids[1] = {tab.id}
    monkeypatch.setattr(side_effects, "chat_realtime", manager)
    monkeypatch.setattr(chat_api, "chat_realtime", manager)
    path = f"/chat/conversations/{room}/messages"
    request = {"body": "from HTTP", "client_message_id": "http-retry"}
    sent = client.post(path, json=request)
    assert sent.status_code == 200, sent.text
    drain()
    repeated = client.post(path, json=request)
    assert repeated.json()["id"] == sent.json()["id"]
    drain()
    created = []
    while not tab.outbound_queue.empty():
        body, key, *_ = tab.outbound_queue.get_nowait()
        event = json.loads(body or tab.coalesce_latest[key])
        if event["type"] == "chat.message.created":
            created.append(event["payload"])
    message, = created
    assert message["id"] == sent.json()["id"] and message["is_own"] is True
    assert message["client_message_id"] == request["client_message_id"]


@pytest.mark.parametrize("remote_tab", [False, True])
def test_ws_send_reaches_other_author_tabs_before_enrichment(lost_post_send_tasks, monkeypatch, remote_tab):
    client, _, _ = lost_post_send_tasks
    room = client.post("/chat/conversations/direct", json={"peer_user_id": 2}).json()["id"]
    author = _public_user(_raw_user(1, "alice", "Alice Sender", "operator"))
    writer = realtime.ChatRealtimeManager()
    reader = realtime.ChatRealtimeManager() if remote_tab else writer
    monkeypatch.setattr(chat_api, "chat_realtime", writer)
    monkeypatch.setattr(side_effects, "chat_realtime", writer)
    frames, acknowledgments = [], []
    if remote_tab:
        monkeypatch.setattr(writer, "_realtime_transport", "postgres")
        monkeypatch.setattr(writer, "_distribution_publish_enabled", lambda: True)
        monkeypatch.setattr(writer, "_schedule_transport_publish", lambda frame, **kw: frames.append(frame))

    async def control(envelope):
        acknowledgments.append(envelope)

    def tab(manager, name, uid, in_room):
        conn = realtime.ChatRealtimeConnection(
            id=name, user_id=uid, websocket=SimpleNamespace(send_json=control),
            inbox_subscribed=not in_room, conversation_ids={room} if in_room else set(),
        )
        manager._connections[name] = conn
        manager._user_connection_ids.setdefault(uid, set()).add(name)
        return conn

    origin = tab(writer, "origin", 1, True)
    second = tab(reader, "thread", 1, True)
    sidebar = tab(reader, "sidebar", 1, False)
    peer = tab(reader, "peer", 2, True)
    outsider = tab(reader, "other", 3, False)

    async def send():
        for key in ("first", "second"):
            await ws_commands.dispatch_chat_ws_command(
                current_user=author, connection_id=origin.id, message_type="chat.send_message",
                conversation_id=room, request_id=key, payload={"body": key, "client_message_id": key},
            )
        for frame in frames:
            await reader.handle_distributed_event(frame)
            await reader.handle_distributed_event(frame)

    asyncio.run(send())
    assert [(a["type"], a["request_id"]) for a in acknowledgments] == [
        ("chat.command.ok", "first"), ("chat.command.ok", "second"),
    ]
    ids = [a["payload"]["message_id"] for a in acknowledgments]
    assert origin.outbound_queue.empty() and outsider.outbound_queue.empty()
    for conn in (peer, second, sidebar):
        assert conn.outbound_queue.qsize() == 2, conn.id
        events = [json.loads(conn.outbound_queue.get_nowait()[0]) for _ in ids]
        assert [e["payload"]["id"] for e in events] == ids
        for event in events:
            assert event["type"] == "chat.message.created" and event["conversation_id"] == room
            payload = event["payload"]
            assert payload["is_own"] is (conn.user_id == 1)
            assert payload["delivery_status"] == ("sent" if conn.user_id == 1 else None)
            assert payload["read_by_count"] == 0


@pytest.mark.parametrize(
    "kind,body,mentions",
    [("text", "hello @bob", [2]), ("contact", '{"name":"Offline contact"}', [])],
)
def test_acknowledged_send_recovers_after_worker_outage(lost_post_send_tasks, monkeypatch, kind, body, mentions):
    client, set_user, _drain = lost_post_send_tasks
    created = client.post("/chat/conversations/direct", json={"peer_user_id": 2})
    assert created.status_code == 200, created.text
    conversation_id = created.json()["id"]
    sent = client.post(
        f"/chat/conversations/{conversation_id}/messages",
        json={"kind": kind, "body": body, "client_message_id": "offline-send"},
    )
    assert sent.status_code == 200, sent.text
    message_id = sent.json()["id"]
    with chat_db.chat_session() as session:
        jobs = list(session.scalars(select(models.ChatEventOutbox).where(
            models.ChatEventOutbox.message_id == message_id,
            models.ChatEventOutbox.event_type == "chat.message.delivery_state",
        )))
    assert len(jobs) == 1, "ACK has no durable delivery-state intent"
    frames = []

    async def observe_inbox(**frame):
        if frame.get("user_id") == 2:
            frames.append(frame)

    # The recovering node has no local sockets; the recipient is on another node.
    monkeypatch.setattr(chat_api.chat_realtime, "_realtime_transport", "postgres")
    monkeypatch.setattr(chat_api.chat_realtime, "publish_inbox_event", observe_inbox)
    _restart_delivery_worker(monkeypatch)
    update, = [f for f in frames if f["event_type"] == "chat.conversation.updated"]
    assert update["conversation_id"] == conversation_id
    conversation = update["payload"]["conversation"]
    assert (conversation["unread_count"], conversation["unread_mention_count"]) == (1, len(mentions))
    badge, = [f for f in frames if f["event_type"] == "chat.unread.summary"]
    assert badge.get("conversation_id") is None
    assert badge["payload"]["messages_unread_total"] == 1
    assert badge["payload"]["mentions_unread_total"] == len(mentions)
    with chat_db.chat_session() as session:
        state = session.scalar(select(models.ChatConversationUserState).where(
            models.ChatConversationUserState.conversation_id == conversation_id,
            models.ChatConversationUserState.user_id == 2,
        ))
        mention_ids = list(session.scalars(select(models.ChatMessageMention.user_id).where(
            models.ChatMessageMention.message_id == message_id,
        )))
    assert state.unread_count == 1
    assert state.unread_mention_count == len(mentions)
    assert mention_ids == mentions
    retry = client.post(
        f"/chat/conversations/{conversation_id}/messages",
        json={"kind": kind, "body": body, "client_message_id": "offline-send"},
    )
    assert retry.status_code == 200, retry.text
    assert retry.json()["id"] == message_id
    set_user(2)
    history = client.get(f"/chat/conversations/{conversation_id}/messages")
    assert history.status_code == 200, history.text
    assert [item["id"] for item in history.json()["items"]] == [message_id]


@pytest.mark.parametrize("immediate", [False, True], ids=["poller", "after_ack"])
@pytest.mark.parametrize("failure", ["build", "relay"])
def test_inbox_failure_is_recovered_without_another_send(lost_post_send_tasks, monkeypatch, immediate, failure):
    client, _, _drain = lost_post_send_tasks
    common = importlib.import_module("backend.api.v1.chat._common")
    effects = importlib.import_module("backend.chat.realtime_side_effects")
    room = client.post("/chat/conversations/direct", json={"peer_user_id": 2}).json()["id"]
    sent = client.post(f"/chat/conversations/{room}/messages", json={
        "body": "lost badge @bob", "client_message_id": "recover-badge",
    })
    assert sent.status_code == 200
    mid = sent.json()["id"]
    frames = []
    broken = True
    get_summaries = effects._get_unread_summaries

    async def summaries(users):
        if broken and failure == "build":
            raise RuntimeError("interrupted after unread commit")
        return await get_summaries(users)

    async def relay(frame, *, durable):
        if broken and failure == "relay" and frame["event_type"] == "chat.unread.summary":
            return False
        if 2 in frame["target_user_ids"]:
            frames.append(frame)
        return True

    monkeypatch.setattr(effects, "_get_unread_summaries", summaries)
    monkeypatch.setattr(chat_api.chat_realtime, "_realtime_transport", "postgres")
    monkeypatch.setattr(chat_api.chat_realtime, "_transport_bus",
                        SimpleNamespace(configured=True, started=True, publish=relay))
    monkeypatch.setenv("CHAT_POSTGRES_PUBLISH_ATTEMPTS", "1")
    monkeypatch.setenv("CHAT_INBOX_META_AFTER_SEND_ENABLED", "1")
    if immediate:
        asyncio.run(common._apply_delivery_state_after_send(message_id=mid))
    else:
        asyncio.run(outbox.ChatEventOutboxService().poll_once())
    with chat_db.chat_session() as session:
        state = session.scalar(select(models.ChatConversationUserState).filter_by(conversation_id=room, user_id=2))
        assert (state.unread_count, state.unread_mention_count) == (1, 1)
        job = session.scalar(select(models.ChatEventOutbox).filter_by(message_id=mid))
        assert job.status == "queued", "no recoverable intent remains for the missing badge"
    broken = False
    frames.clear()
    _restart_delivery_worker(monkeypatch)
    update, = [f for f in frames if f["event_type"] == "chat.conversation.updated"]
    summary, = [f for f in frames if f["event_type"] == "chat.unread.summary"]
    assert update["payload"]["conversation"]["unread_count"] == 1
    assert summary["payload"]["messages_unread_total"] == summary["payload"]["mentions_unread_total"] == 1
    with chat_db.chat_session() as session:
        assert session.scalar(select(models.ChatEventOutbox).filter_by(message_id=mid)).status == "delivered"
        assert list(session.scalars(select(models.ChatMessageMention.user_id).filter_by(message_id=mid))) == [2]
        push, = session.scalars(select(models.ChatPushOutbox).filter_by(message_id=mid))
        assert (push.recipient_user_id, push.is_mention, push.status) == (2, True, "queued")


@pytest.mark.parametrize("change", ["left", "muted", "deleted", "preferences", "none"])
def test_recovered_push_uses_current_policy_and_original_audience(lost_post_send_tasks, monkeypatch, change):
    client, _, _drain = lost_post_send_tasks
    room = client.post("/chat/conversations/group", json={"title": "Crash", "member_user_ids": [2]}).json()["id"]
    path = f"/chat/conversations/{room}/messages"
    request = {"body": "saved before crash", "client_message_id": "four-retries"}
    mid = client.post(path, json=request).json()["id"]
    for _ in range(4):
        assert client.post(path, json=request).json()["id"] == mid
    preferences = importlib.import_module("backend.services.notification_preferences_service")
    monkeypatch.setattr(preferences.notification_preferences_service, "enabled_user_ids",
                        lambda *, user_ids, channel: set() if change == "preferences" else set(user_ids))
    with chat_db.chat_session() as session:
        session.add(models.ChatMember(conversation_id=room, user_id=3, member_role="member"))
        if change == "left":
            member = session.scalar(select(models.ChatMember).filter_by(conversation_id=room, user_id=2))
            member.left_at = datetime.now(timezone.utc)
        if change == "muted":
            state = session.scalar(select(models.ChatConversationUserState).filter_by(conversation_id=room, user_id=2))
            if state is None:
                state = models.ChatConversationUserState(conversation_id=room, user_id=2)
                session.add(state)
            state.is_muted = True
        if change == "deleted":
            session.get(models.ChatMessage, mid).is_deleted = True
    _restart_delivery_worker(monkeypatch)
    with chat_db.chat_session() as session:
        assert session.scalar(select(models.ChatEventOutbox).filter_by(message_id=mid)).status == "delivered"
        users = list(session.scalars(select(models.ChatPushOutbox.recipient_user_id).filter_by(message_id=mid)))
        assert users == ([2] if change == "none" else [])


def test_delivery_intent_failure_rolls_back_message_and_sequence(lost_post_send_tasks):
    client, _set_user, _drain = lost_post_send_tasks
    created = client.post("/chat/conversations/direct", json={"peer_user_id": 2})
    assert created.status_code == 200, created.text
    conversation_id = created.json()["id"]
    engine = chat_db.get_chat_write_engine()

    def fail_outbox_insert(connection, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("INSERT") and "chat_event_outbox" in statement:
            raise RuntimeError("Isolated durable intent insert failure")

    event.listen(engine, "before_cursor_execute", fail_outbox_insert)
    try:
        failed = TestClient(client.app, raise_server_exceptions=False).post(
            f"/chat/conversations/{conversation_id}/messages",
            json={"body": "must roll back", "client_message_id": "retry-intent"},
        )
    finally:
        event.remove(engine, "before_cursor_execute", fail_outbox_insert)
    assert failed.status_code == 500, failed.text
    with chat_db.chat_session() as session:
        assert session.get(models.ChatConversation, conversation_id).last_message_seq == 0
        assert not list(session.scalars(select(models.ChatMessage).where(
            models.ChatMessage.conversation_id == conversation_id,
        )))
        assert not list(session.scalars(select(models.ChatEventOutbox).where(
            models.ChatEventOutbox.conversation_id == conversation_id,
        )))
    retried = client.post(
        f"/chat/conversations/{conversation_id}/messages",
        json={"body": "must roll back", "client_message_id": "retry-intent"},
    )
    assert retried.status_code == 200, retried.text
    with chat_db.chat_session() as session:
        assert session.get(models.ChatMessage, retried.json()["id"]).conversation_seq == 1
        assert len(list(session.scalars(select(models.ChatEventOutbox).where(
            models.ChatEventOutbox.message_id == retried.json()["id"],
        )))) == 1


@pytest.mark.parametrize("sender_role", ["member", "moderator"])
def test_recovered_everyone_mention_uses_send_time_permission(lost_post_send_tasks, monkeypatch, sender_role):
    client, set_user, _drain = lost_post_send_tasks
    created = client.post(
        "/chat/conversations/group", json={"title": "Recovery permission", "member_user_ids": [2, 3]},
    )
    assert created.status_code == 200, created.text
    conversation_id = created.json()["id"]
    role_url = f"/chat/conversations/{conversation_id}/members/2/role"
    if sender_role == "moderator":
        assert client.patch(role_url, json={"member_role": "moderator"}).status_code == 200
    set_user(2)
    sent = client.post(
        f"/chat/conversations/{conversation_id}/messages",
        json={"body": "hello @all", "client_message_id": "everyone-offline"},
    )
    assert sent.status_code == 200, sent.text
    set_user(1)
    changed_role = "moderator" if sender_role == "member" else "member"
    assert client.patch(role_url, json={"member_role": changed_role}).status_code == 200
    _restart_delivery_worker(monkeypatch)
    with chat_db.chat_session() as session:
        mention_ids = list(session.scalars(select(models.ChatMessageMention.user_id).where(
            models.ChatMessageMention.message_id == sent.json()["id"],
        ).order_by(models.ChatMessageMention.user_id)))
    assert mention_ids == ([1, 3] if sender_role == "moderator" else [])


@pytest.mark.parametrize("retry_same_id", [False, True])
def test_parallel_sends_commit_one_intent_per_message(lost_post_send_tasks, retry_same_id):
    client, _set_user, _drain = lost_post_send_tasks
    created = client.post("/chat/conversations/direct", json={"peer_user_id": 2})
    assert created.status_code == 200, created.text
    conversation_id = created.json()["id"]

    def send(index):
        return client.post(
            f"/chat/conversations/{conversation_id}/messages",
            json={"body": "parallel send", "client_message_id": "same-id" if retry_same_id else f"send-{index}"},
        )

    with ThreadPoolExecutor(max_workers=4) as executor:
        responses = list(executor.map(send, range(8)))
    assert all(r.status_code == 200 for r in responses), [r.status_code for r in responses]
    ids = {r.json()["id"] for r in responses}
    assert len(ids) == (1 if retry_same_id else 8)
    with chat_db.chat_session() as session:
        messages = list(session.scalars(select(models.ChatMessage).where(
            models.ChatMessage.conversation_id == conversation_id,
        ).order_by(models.ChatMessage.conversation_seq)))
        jobs = list(session.scalars(select(models.ChatEventOutbox).where(
            models.ChatEventOutbox.conversation_id == conversation_id,
        )))
        conversation = session.get(models.ChatConversation, conversation_id)
    assert {m.id for m in messages} == {j.message_id for j in jobs} == ids
    assert len(jobs) == len(ids)
    assert [m.conversation_seq for m in messages] == list(range(1, len(ids) + 1))
    assert conversation.last_message_seq == len(ids)


@pytest.mark.parametrize("deduplicated", [True, False])
def test_committed_enqueue_wakes_idle_dispatcher_and_reports_actual_inserts(lost_post_send_tasks, deduplicated):
    client, _set_user, _drain = lost_post_send_tasks
    created = client.post("/chat/conversations/direct", json={"peer_user_id": 2})
    assert created.status_code == 200, created.text
    conversation_id = created.json()["id"]
    sent = client.post(
        f"/chat/conversations/{conversation_id}/messages",
        json={"body": "enqueue wake probe", "client_message_id": "enqueue-wake"},
    )
    assert sent.status_code == 200, sent.text
    message_id = sent.json()["id"]
    job = {
        "event_type": "chat.message.metadata.refresh",
        "target_scope": "system", "target_user_id": 1,
        "conversation_id": conversation_id, "message_id": message_id, "payload": {},
        "dedupe_key": f"metadata-wake:{message_id}" if deduplicated else None,
    }
    worker = outbox.ChatEventOutboxService()

    async def check():
        worker._loop = asyncio.get_running_loop()
        worker._wake = asyncio.Event()
        worker._stop_event = asyncio.Event()
        waiter = asyncio.create_task(worker._wait_for_wake_or_stop(30))
        await asyncio.sleep(0)
        try:
            inserted = await asyncio.to_thread(worker.enqueue_events, [job])
            with chat_db.chat_session() as session:
                rows = list(session.scalars(select(models.ChatEventOutbox).where(
                    models.ChatEventOutbox.message_id == message_id,
                    models.ChatEventOutbox.event_type == job["event_type"],
                )))
            assert len(rows) == 1, "Enqueue did not commit its row"
            try:
                stopped = await asyncio.wait_for(waiter, timeout=2)
                awoken = not stopped
            except TimeoutError:
                awoken = False
            assert inserted == 1 and awoken, f"Committed row: inserted={inserted}, dispatcher_awoken={awoken}"

            worker._wake.clear()
            repeated = await asyncio.to_thread(worker.enqueue_events, [job])
            await asyncio.sleep(0)
            assert repeated == (0 if deduplicated else 1)
            assert worker._wake.is_set() is (not deduplicated)
        finally:
            if not waiter.done():
                waiter.cancel()
                await asyncio.gather(waiter, return_exceptions=True)
            worker._loop = None

    asyncio.run(check())
    with chat_db.chat_session() as session:
        rows = list(session.scalars(select(models.ChatEventOutbox).where(
            models.ChatEventOutbox.message_id == message_id,
            models.ChatEventOutbox.event_type == job["event_type"],
        )))
    assert len(rows) == (1 if deduplicated else 2)


def test_failed_enqueue_batch_neither_commits_nor_wakes_dispatcher(lost_post_send_tasks):
    client, _set_user, _drain = lost_post_send_tasks
    created = client.post("/chat/conversations/direct", json={"peer_user_id": 2})
    assert created.status_code == 200, created.text
    conversation_id = created.json()["id"]
    jobs = [{
        "event_type": "chat.message.metadata.refresh", "target_scope": "system",
        "target_user_id": 1, "conversation_id": conversation_id, "payload": {},
        "dedupe_key": f"rollback-wake:{index}",
    } for index in range(2)]
    worker = outbox.ChatEventOutboxService()
    inserts = []

    def fail_second_insert(connection, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("INSERT") and "chat_event_outbox" in statement:
            inserts.append(statement)
            if len(inserts) == 2:
                raise RuntimeError("Isolated second enqueue failure")

    async def check():
        worker._loop = asyncio.get_running_loop()
        worker._wake = asyncio.Event()
        engine = chat_db.get_chat_write_engine()
        event.listen(engine, "before_cursor_execute", fail_second_insert)
        try:
            with pytest.raises(RuntimeError, match="Isolated second enqueue failure"):
                await asyncio.to_thread(worker.enqueue_events, jobs)
            await asyncio.sleep(0)
            assert not worker._wake.is_set()
        finally:
            event.remove(engine, "before_cursor_execute", fail_second_insert)
            worker._loop = None

    asyncio.run(check())
    assert len(inserts) == 2
    with chat_db.chat_session() as session:
        assert not list(session.scalars(select(models.ChatEventOutbox).where(
            models.ChatEventOutbox.conversation_id == conversation_id,
        )))
