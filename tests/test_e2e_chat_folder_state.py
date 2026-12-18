"""Folder badges and personal settings through the isolated chat router."""
from __future__ import annotations

import asyncio
import importlib
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from test_e2e_chat_flow import chat, chat_env  # noqa: F401
from test_e2e_chat_groups import _create_group, chat_service_module
from test_chat_realtime_membership import _FakeSocket, realtime_module


@pytest.fixture
def folder_group(chat_env):
    client, set_user, drain = chat_env
    cid = _create_group(client)
    drain()
    sent = client.post(f"/chat/conversations/{cid}/messages", json={"body": "@all review"})
    assert sent.status_code == 200, sent.text
    drain()
    set_user(2)
    folder = client.post("/chat/folders", json={"name": "Work"}).json()["item"]
    url = f"/chat/folders/{folder['id']}"
    added = client.post(f"{url}/conversations/{cid}").json()["item"]
    assert added["unread_count"] == 1
    return cid, url


@pytest.mark.parametrize("flag", ["is_muted", "is_archived", "is_pinned"])
def test_settings_are_visible_on_immediate_reopen(chat_env, folder_group, flag, monkeypatch):
    client, _, _ = chat_env
    cid, _ = folder_group
    url = f"/chat/conversations/{cid}"
    # Start with a cold reader, not the sender's soft cache from group creation.
    monkeypatch.setattr(chat, "chat_service", chat_service_module.ChatService())

    def snapshot():
        summary = client.get("/chat/unread-summary").json()
        detail = client.get(url).json()
        row = next(item for item in client.get("/chat/conversations").json()["items"] if item["id"] == cid)
        return summary["messages_unread_total"], summary["mentions_unread_total"], detail[flag], row[flag]

    assert snapshot() == (1, 1, False, False)
    assert client.patch(f"{url}/settings", json={flag: True}).json()[flag]
    expected = 1 if flag == "is_pinned" else 0
    assert snapshot() == (expected, expected, True, True)
    assert client.patch(f"{url}/settings", json={flag: False}).status_code == 200
    assert snapshot() == (1, 1, False, False)


@pytest.mark.parametrize("flag", ["is_muted", "is_archived"])
def test_folder_badges_respect_personal_settings_without_forgetting_membership(chat_env, folder_group, flag):
    client, _, _ = chat_env
    cid, url = folder_group
    settings = f"/chat/conversations/{cid}/settings"
    assert client.patch(settings, json={flag: True}).status_code == 200
    payload = client.get("/chat/folders").json()
    counts = payload["folder_unread_counts"]
    assert counts["groups"] == 0
    assert counts["archived"] == int(flag == "is_archived")
    items = [
        payload["items"][0],
        client.get(url).json(),
        client.patch(url, json={"name": "Team"}).json()["item"],
        client.post(f"{url}/conversations/{cid}").json()["item"],
        client.put(f"{url}/conversations", json={"conversation_ids": [cid, cid]}).json()["item"],
    ]
    assert all(item["conversation_ids"] == [cid] for item in items)
    assert [item["unread_count"] for item in items] == [0] * len(items)
    assert client.patch(settings, json={flag: False}).status_code == 200
    assert client.get(url).json()["unread_count"] == 1


@pytest.mark.parametrize("leave", [False, True])
def test_folder_tracks_active_group_members_across_readers(chat_env, folder_group, leave):
    client, set_user, drain = chat_env
    cid, url = folder_group
    group = f"/chat/conversations/{cid}"
    other = chat_service_module.ChatService()
    assert other.list_chat_folders(current_user_id=2)["items"][0]["conversation_ids"] == [cid]
    assert cid in {row["id"] for row in client.get("/chat/conversations").json()["items"]}
    if leave:
        assert client.post(f"{group}/leave").status_code == 200
    else:
        set_user(1)
        assert client.delete(f"{group}/members/2").status_code == 200
        set_user(2)
    drain()
    assert cid not in {row["id"] for row in client.get("/chat/conversations").json()["items"]}
    payload = client.get("/chat/folders").json()
    folder = client.get(url).json()
    assert payload["conversation_ids_by_folder"][folder["id"]] == []
    renamed = client.patch(url, json={"name": "Other"}).json()["item"]
    for item in (folder, payload["items"][0], renamed, other.list_chat_folders(current_user_id=2)["items"][0]):
        assert (item["conversation_count"], item["conversation_ids"], item["unread_count"]) == (0, [], 0)
    set_user(1)
    assert client.post(f"{group}/members", json={"member_user_ids": [2]}).status_code == 200
    drain()
    set_user(2)
    assert cid in {row["id"] for row in client.get("/chat/conversations").json()["items"]}
    assert client.get(url).json()["conversation_ids"] == [cid]
    assert client.get(group).json()["unread_mention_count"] == 0


def test_replace_folder_validates_the_whole_selection_before_applying_it(chat_env, folder_group):
    client, set_user, drain = chat_env
    cid, url = folder_group
    set_user(1)
    other = client.post("/chat/conversations/direct", json={"peer_user_id": 3}).json()["id"]
    second = _create_group(client)
    drain()
    set_user(2)
    for invalid, code in ((other, 403), ("unknown-group", 404)):
        result = client.put(f"{url}/conversations", json={"conversation_ids": [second, invalid]})
        assert result.status_code == code, result.text
        assert client.get(url).json()["conversation_ids"] == [cid]
    updated = client.put(f"{url}/conversations", json={"conversation_ids": [second, cid, second]})
    assert updated.json()["item"]["conversation_ids"] == [second, cid]
    assert client.put(f"{url}/conversations", json={"conversation_ids": []}).json()["item"]["conversation_ids"] == []


def test_two_windows_replacing_the_same_folder_never_merge_their_selections(chat_env, folder_group):
    client, set_user, drain = chat_env
    cid, url = folder_group
    set_user(1)
    other = _create_group(client)
    drain()
    set_user(2)
    endpoint = f"{url}/conversations"
    ready = threading.Barrier(2)

    def replace(conversation_id):
        ready.wait(timeout=5)
        return client.put(endpoint, json={"conversation_ids": [conversation_id]})

    with ThreadPoolExecutor(max_workers=2) as pool:
        for _ in range(4):
            assert client.put(endpoint, json={"conversation_ids": []}).status_code == 200
            responses = list(pool.map(replace, [cid, other]))
            assert [result.status_code for result in responses] == [200, 200]
            assert client.get(url).json()["conversation_ids"] in ([cid], [other])


@pytest.mark.parametrize("shared", [False, True])
@pytest.mark.parametrize("change", ["settings", "removed"])
def test_relayed_group_changes_refresh_the_other_nodes_sidebar(chat_env, folder_group, monkeypatch, change, shared):
    client, set_user, drain = chat_env
    cid, _ = folder_group
    other = chat_service_module.ChatService()
    source = realtime_module.ChatRealtimeManager()
    target = realtime_module.ChatRealtimeManager()
    frames = []
    if shared:
        redis = importlib.import_module("backend.chat.chat_read_cache_redis").chat_read_cache_redis
        entries = {}
        monkeypatch.setattr(redis, "supports_bucket", lambda bucket: bucket in {"conversations", "unread_summary"})
        monkeypatch.setattr(redis, "get", entries.get)
        monkeypatch.setattr(redis, "set", lambda key, value, ttl: entries.update({key: value}))
        monkeypatch.setattr(redis, "delete_keys", lambda keys: [entries.pop(key, None) for key in keys])
    monkeypatch.setattr(chat, "chat_realtime", source)
    monkeypatch.setattr(source, "_realtime_transport", "postgres")
    monkeypatch.setattr(source, "_distribution_publish_enabled", lambda: True)
    monkeypatch.setattr(source, "_schedule_transport_publish", lambda frame, **kwargs: frames.append(frame))

    def rows(limit):
        return {row["id"]: row for row in other.list_conversations(current_user_id=2, limit=limit)["items"]}

    for size in (20, 50):
        assert rows(size)[cid]["unread_count"] == 1
    assert other.get_unread_summary(current_user_id=2)["mentions_unread_total"] == 1
    if shared:
        assert entries
    if change == "settings":
        assert client.patch(f"/chat/conversations/{cid}/settings", json={"is_muted": True}).status_code == 200
    else:
        set_user(1)
        assert client.delete(f"/chat/conversations/{cid}/members/2").status_code == 200
    drain()
    monkeypatch.setattr(chat_service_module, "chat_service", other)

    async def relay():
        conn, _ = await target.connect(_FakeSocket(), user_id=2, track_presence=False)
        try:
            target.subscribe_conversation(conn, cid)
            relevant = [frame for frame in frames if 2 in frame["target_user_ids"]]
            assert relevant
            for frame in reversed(relevant):
                await target.handle_distributed_event(frame)
                await target.handle_distributed_event(frame)
            assert (2 in target.conversation_room_user_ids(conversation_id=cid)) == (change == "settings")
        finally:
            target.disconnect(conn)

    asyncio.run(relay())
    for size in (20, 50):
        if change == "settings":
            assert rows(size)[cid]["is_muted"]
        else:
            assert cid not in rows(size)
    assert other.get_unread_summary(current_user_id=2)["mentions_unread_total"] == 0
