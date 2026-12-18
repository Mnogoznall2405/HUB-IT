"""Retries must preserve the downloadable bytes, not only the progress counters."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, wait
from threading import Event

import pytest

from test_e2e_chat_flow import chat, chat_env, chat_service_module  # noqa: F401


@pytest.fixture
def uploads(chat_env, tmp_path, monkeypatch):  # noqa: F811
    client, set_user, drain = chat_env
    monkeypatch.setattr(chat_service_module, "_CHAT_UPLOAD_SESSION_CHUNK_BYTES", 8)
    other = chat_service_module.ChatService()
    for service in (chat.chat_service, other):
        service._attachments_root = tmp_path / "attachments"
        service._upload_sessions_root = tmp_path / "sessions"
    cid = client.post("/chat/conversations/direct", json={"peer_user_id": 2}).json()["id"]
    return client, set_user, drain, cid, other


def _start(client, cid, parts):
    response = client.post(f"/chat/conversations/{cid}/upload-sessions", json={
        "client_message_id": "upload-recovery",
        "files": [
            {"file_name": name, "mime_type": "text/plain", "size": len(data), "original_size": len(data)}
            for name, data in parts.items()
        ],
    })
    assert response.status_code == 200, response.text
    session = response.json()
    return session["session_id"], [item["file_id"] for item in session["files"]]


def _put(client, sid, fid, payload, index=0):
    return client.put(f"/chat/upload-sessions/{sid}/files/{fid}/chunks/{index}",
                      params={"offset": 8 * index}, content=payload)


def _verify(uploads, sid, parts):
    client, set_user, drain, cid, _ = uploads
    url = f"/chat/upload-sessions/{sid}/complete"
    result = client.post(url)
    assert result.status_code == 200, result.text
    message = result.json()
    assert client.post(url).json()["id"] == message["id"]
    drain()
    set_user(2)
    rows = client.get(f"/chat/conversations/{cid}/messages").json()["items"]
    assert [row["id"] for row in rows] == [message["id"]]
    assert len(message["attachments"]) == len(parts)
    for item in message["attachments"]:
        download = client.get(item["download_url"].removeprefix("/api/v1"))
        assert download.status_code == 200, download.text
        assert download.content == parts[item["file_name"]]


@pytest.mark.parametrize("stage", ["chunk", "complete"])
def test_retry_after_manifest_write_failure_on_another_worker(uploads, monkeypatch, stage):
    client, _, _, cid, other = uploads
    parts = {"sample.txt": b"abcdefghijk"}
    sid, (fid,) = _start(client, cid, parts)
    assert _put(client, sid, fid, b"abcdefgh").status_code == 200

    def fail(manifest):
        raise OSError("interrupted manifest update")

    if stage == "complete":
        assert _put(client, sid, fid, b"ijk", 1).status_code == 200
    monkeypatch.setattr(other, "_write_upload_session_manifest", fail)
    with pytest.raises(OSError, match="interrupted manifest"):
        if stage == "chunk":
            other.upload_session_chunk(current_user_id=1, session_id=sid, file_id=fid,
                                       chunk_index=1, offset=8, payload=b"ijk")
        else:
            other.complete_upload_session(current_user_id=1, session_id=sid)
    if stage == "chunk":
        assert _put(client, sid, fid, b"ijk", 1).status_code == 200
    _verify(uploads, sid, parts)


def test_conflicting_retry_does_not_confirm_different_bytes(uploads):
    client, _, _, cid, _ = uploads
    parts = {"first.txt": b"first"}
    sid, (fid,) = _start(client, cid, parts)
    assert _put(client, sid, fid, b"first").status_code == 200
    assert _put(client, sid, fid, b"other").status_code == 400
    assert _put(client, sid, fid, b"first").json()["already_present"]
    _verify(uploads, sid, parts)


@pytest.mark.parametrize("action", ["repeat", "other_file", "cancel", "complete"])
def test_independent_workers_share_one_upload_session(uploads, monkeypatch, action):
    client, _, _, cid, other = uploads
    parts = {"first.txt": b"first"}
    if action == "other_file":
        parts["second.txt"] = b"second"
    sid, ids = _start(client, cid, parts)
    url = f"/chat/upload-sessions/{sid}"
    if action == "complete":
        assert _put(client, sid, ids[0], b"first").status_code == 200
    loaded, release, started = Event(), Event(), Event()
    target, method = (other._file_message_persistence, "persist_file_message") if action == "complete" else (
        other, "_load_upload_session_manifest"
    )
    original = getattr(target, method)

    def delay(*args, **kwargs):
        # Pause a chunk after reading its progress or a completion after preparing its files.
        if action != "complete":
            snapshot = original(*args, **kwargs)
        loaded.set()
        assert release.wait(10)
        return original(*args, **kwargs) if action == "complete" else snapshot

    def competing_request():
        started.set()
        if action == "cancel":
            return client.delete(url)
        if action == "complete":
            return client.post(f"{url}/complete")
        return _put(client, sid, ids[-1], list(parts.values())[-1])

    monkeypatch.setattr(target, method, delay)
    with ThreadPoolExecutor(max_workers=2) as pool:
        if action == "complete":
            first = pool.submit(other.complete_upload_session, current_user_id=1, session_id=sid)
        else:
            first = pool.submit(other.upload_session_chunk, current_user_id=1, session_id=sid,
                                file_id=ids[0], chunk_index=0, offset=0, payload=b"first")
        try:
            assert loaded.wait(10)
            second = pool.submit(competing_request)
            assert started.wait(10)
            # Allow the competitor to finish if it is not waiting for the session.
            wait([second], timeout=0.5)
        finally:
            release.set()
    response = second.result()
    assert response.status_code == 200, response.text
    result = first.result()
    if action == "cancel":
        assert client.get(url).status_code == 404
        assert not other._upload_session_dir(sid).exists()
        return
    if action == "repeat":
        assert sorted([result["already_present"], response.json()["already_present"]]) == [False, True]
    if action == "complete":
        assert result["id"] == response.json()["id"]
    _verify(uploads, sid, parts)
