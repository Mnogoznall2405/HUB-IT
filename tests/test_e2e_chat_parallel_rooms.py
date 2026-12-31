"""Three concurrent direct chats sharing one router, delivery worker and SQLite DB."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from typing import NamedTuple

from fastapi import Header

from test_e2e_chat_flow import _public_user, chat, chat_env, chat_service_module, deps  # noqa: F401


class Room(NamedTuple):
    sender: int
    peer: int
    outsider: int
    emoji: str
    cursor: int


def _ok(response):
    assert response.status_code == 200, (response.request.url, response.text)
    return response.json()


def test_parallel_rooms_keep_messages_files_reactions_and_reads_separate(chat_env, tmp_path, monkeypatch):
    client, _, drain = chat_env
    monkeypatch.setattr(chat.chat_service, "_attachments_root", tmp_path / "attachments")

    # chat_env's mutable set_user is for sequential tests. Bind the actor per request.
    def actor(x_actor: int = Header()):
        return _public_user(chat_service_module.user_service.get_by_id(x_actor))

    monkeypatch.setitem(client.app.dependency_overrides, deps.get_current_active_user, actor)

    def post(uid, path, **kwargs):
        return _ok(client.post(path, headers={"X-Actor": str(uid)}, **kwargs))

    def get(uid, path):
        return _ok(client.get(path, headers={"X-Actor": str(uid)}))

    # Each user sends in one room, receives in another and cannot see the third.
    rooms = {}
    for room in (Room(1, 2, 3, "👍", 0), Room(2, 3, 1, "🔥", 1), Room(3, 1, 2, "🎉", 2)):
        cid = post(room.sender, "/chat/conversations/direct", json={"peer_user_id": room.peer})["id"]
        rooms[cid] = room
    assert len(rooms) == 3
    drain()

    def parallel(action):
        start = Barrier(len(rooms), timeout=10)

        def run(cid):
            start.wait()
            return action(cid, f"/chat/conversations/{cid}")

        with ThreadPoolExecutor(max_workers=len(rooms)) as pool:
            results = dict(zip(rooms, pool.map(run, rooms)))
        # Only the coordinator drains the shared post-ACK queue, between waves.
        drain()
        return results

    def send(cid, base):
        sender, peer, _, emoji, cursor = rooms[cid]
        url = f"{base}/messages"
        first = {"body": f"begin-{sender}", "client_message_id": "begin"}
        mid = post(sender, url, json=first)["id"]
        assert post(sender, url, json=first)["id"] == mid
        # One reader opens the thread while the other rooms are still sending.
        if cursor == 2:
            post(peer, f"{base}/read", json={"message_id": mid})
        post(peer, f"{url}/{mid}/reactions", json={"emoji": emoji})
        payload = f"room-{sender}\r\n".encode() * 16
        files = {"files": ("same.txt", payload, "text/plain")}
        upload = post(sender, f"{url}/files", data={"client_message_id": "file"}, files=files)
        retry = post(sender, f"{url}/files", data={"client_message_id": "file"}, files=files)
        assert retry["id"] == upload["id"]
        last = post(sender, url, json={"body": f"end-{sender}", "client_message_id": "end"})
        return [mid, upload["id"], last["id"]], payload

    sent = parallel(send)
    assert len({mid for ids, _ in sent.values() for mid in ids}) == 9

    def check_unread(cid, expected):
        room = rooms[cid]
        base = f"/chat/conversations/{cid}"
        assert get(room.sender, base)["unread_count"] == 0
        assert get(room.peer, base)["unread_count"] == expected
        summary = get(room.peer, "/chat/unread-summary")
        assert summary["messages_unread_total"] == expected
        assert summary["conversations_unread"] == int(expected > 0)

    for cid, room in rooms.items():
        check_unread(cid, 2 if room.cursor == 2 else 3)

    def mark_read(cid, base):
        room = rooms[cid]
        ids, _ = sent[cid]
        # Different cursors leave 2, 1 and 0 unread messages respectively.
        post(room.peer, f"{base}/read", json={"message_id": ids[room.cursor]})

    parallel(mark_read)
    for cid, (sender, peer, outsider, emoji, cursor) in rooms.items():
        check_unread(cid, 2 - cursor)
        ids, payload = sent[cid]
        url = f"/chat/conversations/{cid}/messages"
        page = get(peer, url)
        assert page["viewer_last_read_message_id"] == ids[cursor]
        rows = page["items"]
        assert [row["id"] for row in rows] == ids
        assert [row["conversation_seq"] for row in rows] == [1, 2, 3]
        assert all(row["conversation_id"] == cid and row["sender"]["id"] == sender for row in rows)
        first, upload, last = rows
        assert (first["body"], last["body"]) == (f"begin-{sender}", f"end-{sender}")
        assert first["reactions"] == [{"emoji": emoji, "user_ids": [peer], "count": 1}]
        assert upload["reactions"] == last["reactions"] == []
        assert first["attachments"] == last["attachments"] == []
        attachment, = upload["attachments"]
        path = attachment["download_url"].removeprefix("/api/v1")
        download = client.get(path, headers={"X-Actor": str(peer)})
        assert download.status_code == 200 and download.content == payload
        for route in (url, path):
            assert client.get(route, headers={"X-Actor": str(outsider)}).status_code in (403, 404)

    def finish(cid, base):
        ids, _ = sent[cid]
        for mid in (ids[-1], ids[0]):  # a stale receipt must not rewind the cursor
            post(rooms[cid].peer, f"{base}/read", json={"message_id": mid})

    parallel(finish)
    for cid, room in rooms.items():
        check_unread(cid, 0)
        page = get(room.peer, f"/chat/conversations/{cid}/messages")
        assert page["viewer_last_read_message_id"] == sent[cid][0][-1]
