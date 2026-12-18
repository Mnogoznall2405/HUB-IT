"""Offline storage cutover checks, including failures invisible to the chat HTTP API."""
from pathlib import Path

import pytest

from scripts import migrate_chat_media as migration


def make_tree(data: Path) -> None:
    files = {
        "chat_message_attachments/group/voice.webm": b"voice",
        "chat_message_attachments/group/photo.png": b"image",
        "chat_message_attachments/group/clip.mp4": b"video",
        "chat_message_attachments/group/.variants/clip-poster.png": b"poster",
        "chat_sticker_packs/pack/.previews-v2": b"ready",
        "chat_sticker_packs/pack/item.preview": b"preview",
        "chat_sticker_packs/pack/item.webp": b"sticker",
        "chat_upload_sessions/session/upload.part": b"unfinished",
        "my_files/private/file": b"private",
    }
    for key, payload in files.items():
        path = data / key
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(payload)


def test_cutover_and_rollback_retain_voice_and_exclude_non_chat_data(tmp_path):
    data, remote = tmp_path / "data", tmp_path / "share/chat"
    remote.parent.mkdir()
    make_tree(data)
    result = migration.migrate(data, remote, apply=True, seal=False, reverse=False)
    assert result["copied"] == 7
    assert not (remote / migration.MARKER).exists()
    assert not (remote.parent / "users").exists()
    assert {p.name for p in remote.iterdir()} == {"attachments", "stickers", "previews"}
    sealed = migration.migrate(data, remote, apply=True, seal=True, reverse=False)
    assert sealed["matched"] == 7
    assert sealed["manifest_sha256"] == result["manifest_sha256"]
    assert (remote / migration.MARKER).is_file()
    assert (remote / "attachments/group/voice.webm").read_bytes() == b"voice"
    assert (remote / "stickers/pack/.previews-v2").read_bytes() == b"ready"
    (remote / "attachments/group/next.ogg").write_bytes(b"later")
    restored = migration.migrate(data, remote, apply=True, seal=False, reverse=True)
    assert restored["copied"] == 1
    assert (data / "chat_message_attachments/group/next.ogg").read_bytes() == b"later"


def test_interrupted_copy_and_hash_conflict_do_not_mark_storage_ready(tmp_path, monkeypatch):
    data, remote = tmp_path / "data", tmp_path / "chat"
    make_tree(data)

    def disconnect(_fd):
        raise OSError("disconnected")

    with monkeypatch.context() as patch:
        patch.setattr(migration.os, "fsync", disconnect)
        with pytest.raises(OSError, match="disconnected"):
            migration.migrate(data, remote, apply=True, seal=True, reverse=False)
    assert not any(p.is_file() for p in remote.rglob("*"))
    migration.migrate(data, remote, apply=True, seal=False, reverse=False)
    target = remote / "attachments/group/voice.webm"
    target.write_bytes(b"other")
    with pytest.raises(ValueError, match="SHA-256"):
        migration.migrate(data, remote, apply=True, seal=True, reverse=False)
    assert not (remote / migration.MARKER).exists()
    assert target.read_bytes() == b"other"
    assert (data / "chat_message_attachments/group/voice.webm").read_bytes() == b"voice"
