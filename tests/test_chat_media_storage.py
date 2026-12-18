"""Focused chat media storage and publish semantics tests."""
from __future__ import annotations

import gzip
import sys
import threading
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

import backend.chat.media_storage as media_storage
from backend.chat.media_storage import ChatMediaUnavailable, copy_media, media_root, smb_chat_root
from backend.chat.media_variant_cache import MediaVariantCache
from backend.chat.telegram_sticker_service import TelegramStickerService
from backend.chat.upload_session_completion import UploadSessionCompletionMaterializer


@pytest.fixture(autouse=True)
def reset_media_readiness():
    media_storage.reset_media_readiness_for_tests()
    yield
    media_storage.reset_media_readiness_for_tests()


def test_media_root_local_default_is_unchanged(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("CHAT_MEDIA_STORAGE", raising=False)

    assert media_root(tmp_path, "attachments") == tmp_path / "chat_message_attachments"
    assert media_root(tmp_path, "stickers") == tmp_path / "chat_sticker_packs"
    assert media_root(tmp_path, "previews") == tmp_path / "chat_attachment_previews"


def test_media_root_rejects_unknown_mode_without_local_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CHAT_MEDIA_STORAGE", "invalid")

    with pytest.raises(ChatMediaUnavailable):
        media_root(tmp_path, "attachments")
    assert not (tmp_path / "chat_message_attachments").exists()


def test_smb_chat_root_validates_sibling_layout_before_marker(monkeypatch: pytest.MonkeyPatch):
    unc = "\\\\server\\hubshare"
    calls: list[str] = []
    monkeypatch.setenv("CHAT_MEDIA_STORAGE", "smb")
    monkeypatch.setenv("MY_FILES_STORAGE_DIR", "\\\\server\\hubshare\\users")
    monkeypatch.setattr(media_storage.hubit_storage, "storage_unc", lambda: unc)
    monkeypatch.setattr(media_storage.hubit_storage, "is_configured", lambda: True)
    monkeypatch.setattr(media_storage.hubit_storage, "ensure_connected", lambda path: calls.append(str(path)) or "\\\\server\\hubshare")

    root = smb_chat_root()

    assert str(root).replace("/", "\\").endswith("\\hubshare\\chat")
    assert calls == [str(root)]
    assert "users" not in [part.lower() for part in root.parts]


@pytest.mark.parametrize(
    ("unc", "users"),
    [
        ("\\\\server\\users", "\\\\server\\users"),
        ("\\\\server\\hubshare\\users", "\\\\server\\hubshare\\users"),
        ("\\\\?\\server\\hubshare", "\\\\server\\hubshare\\users"),
    ],
)
def test_smb_chat_root_rejects_users_device_and_overlap(
    unc: str,
    users: str,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("CHAT_MEDIA_STORAGE", "smb")
    monkeypatch.setenv("MY_FILES_STORAGE_DIR", users)
    monkeypatch.setattr(media_storage.hubit_storage, "storage_unc", lambda: unc)
    monkeypatch.setattr(media_storage.hubit_storage, "is_configured", lambda: True)
    monkeypatch.setattr(
        media_storage.hubit_storage,
        "ensure_connected",
        lambda _path: pytest.fail("network connection must not be attempted"),
    )

    with pytest.raises(ChatMediaUnavailable):
        smb_chat_root()


@pytest.mark.parametrize(
    "users",
    [
        "relative\\users",
        "\\\\server\\hubshare",
        "\\\\server\\hubshare\\users\\..\\chat",
        "\\\\?\\server\\hubshare\\users",
    ],
)
def test_smb_chat_root_rejects_invalid_my_files_path(users: str, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CHAT_MEDIA_STORAGE", "smb")
    monkeypatch.setenv("MY_FILES_STORAGE_DIR", users)
    monkeypatch.setattr(media_storage.hubit_storage, "storage_unc", lambda: "\\\\server\\hubshare")
    monkeypatch.setattr(media_storage.hubit_storage, "is_configured", lambda: True)
    monkeypatch.setattr(
        media_storage.hubit_storage,
        "ensure_connected",
        lambda _path: pytest.fail("network connection must not be attempted"),
    )

    with pytest.raises(ChatMediaUnavailable):
        smb_chat_root()


def test_smb_media_root_requires_marker_and_does_not_write_local(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    remote = tmp_path / "remote-chat"
    remote.mkdir()
    monkeypatch.setenv("CHAT_MEDIA_STORAGE", "smb")
    monkeypatch.setattr(media_storage, "smb_chat_root", lambda: remote)

    with pytest.raises(ChatMediaUnavailable):
        media_root(tmp_path / "local-data", "attachments")
    assert not (tmp_path / "local-data" / "chat_message_attachments").exists()

    (remote / ".chat-media-v1").write_bytes(b"ready")
    with pytest.raises(ChatMediaUnavailable):
        media_root(tmp_path / "local-data", "attachments")
    for area in ("attachments", "stickers", "previews"):
        (remote / area).mkdir()
    assert media_root(tmp_path / "local-data", "attachments") == remote / "attachments"
    assert media_root(tmp_path / "local-data", "stickers") == remote / "stickers"
    assert media_root(tmp_path / "local-data", "previews") == remote / "previews"


def test_copy_media_never_replaces_existing_destination(tmp_path: Path):
    source = tmp_path / "source.bin"
    target_dir = tmp_path / "target"
    target = target_dir / "file.bin"
    source.write_bytes(b"new")
    target_dir.mkdir()
    target.write_bytes(b"old")

    with pytest.raises(FileExistsError):
        copy_media(source, target)

    assert target.read_bytes() == b"old"
    assert not list(target_dir.glob("*.part"))


def test_copy_media_publishes_complete_file(tmp_path: Path):
    source = tmp_path / "source.bin"
    target = tmp_path / "target" / "file.bin"
    payload = b"media" * 1000
    source.write_bytes(payload)

    copy_media(source, target)

    assert target.read_bytes() == payload
    assert not list(target.parent.glob("*.part"))


def _completion_materializer(root: Path) -> UploadSessionCompletionMaterializer:
    def decode_payload(*, source_stream, target_path: Path, transfer_encoding: str, expected_original_size: int | None, total_size: int):
        raw = source_stream.read()
        payload = gzip.decompress(raw) if transfer_encoding == "gzip" else raw
        if expected_original_size is not None and len(payload) != expected_original_size:
            raise ValueError("decoded size mismatch")
        target_path.write_bytes(payload)
        return len(payload), payload[:32], total_size + len(payload)

    return UploadSessionCompletionMaterializer(
        attachments_root=lambda: root / "attachments",
        part_path=lambda session_id, file_id: root / "sessions" / session_id / f"{file_id}.part",
        normalize_transfer_encoding=lambda value: str(value or "identity"),
        write_decoded_transfer_payload=decode_payload,
        probe_image_dimensions=lambda _bytes, _mime: (None, None),
    )


def _completion_manifest() -> dict:
    return {
        "session_id": "session-1",
        "conversation_id": "conversation-1",
        "files": [
            {
                "file_id": "file-1",
                "attachment_id": "attachment-1",
                "file_name": "voice.webm",
                "mime_type": "audio/webm",
                "media_kind": "audio",
                "size": 4,
                "original_size": 4,
                "transfer_encoding": "identity",
                "storage_name": "attachment-1_voice.webm",
                "chunk_count": 1,
                "received_bytes": 4,
                "received_chunks": [0],
            }
        ],
    }


def test_interrupted_session_publish_preserves_chunk_and_exposes_no_partial(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    part = tmp_path / "sessions" / "session-1" / "file-1.part"
    part.parent.mkdir(parents=True)
    part.write_bytes(b"data")
    monkeypatch.setattr(
        "backend.chat.upload_session_completion.publish_staged_media",
        lambda _staging, _target: (_ for _ in ()).throw(OSError("network lost")),
    )

    with pytest.raises(OSError, match="network lost"):
        with _completion_materializer(tmp_path).materialize(_completion_manifest()):
            pass

    assert part.read_bytes() == b"data"
    conversation_dir = tmp_path / "attachments" / "conversation-1"
    assert not (conversation_dir / "attachment-1_voice.webm").exists()
    assert not list(conversation_dir.glob("*.part"))


def test_uncommitted_collision_gets_fresh_uuid_and_preserves_original_file_name(tmp_path: Path):
    part = tmp_path / "sessions" / "session-1" / "file-1.part"
    part.parent.mkdir(parents=True)
    part.write_bytes(b"data")
    orphaned = tmp_path / "attachments" / "conversation-1" / "attachment-1_voice.webm"
    orphaned.parent.mkdir(parents=True)
    orphaned.write_bytes(b"old")

    with _completion_materializer(tmp_path).materialize(_completion_manifest()) as prepared:
        item = prepared[0]
        assert item["storage_name"] != "attachment-1_voice.webm"
        assert item["storage_name"].endswith("_voice.webm")
        assert item["path"].read_bytes() == b"data"

    assert orphaned.read_bytes() == b"old"
    assert not part.exists()


def test_zero_sized_or_missing_sticker_file_fails_pack_availability(tmp_path: Path):
    service = TelegramStickerService(storage_root=tmp_path, token_getter=lambda: "token")
    pack_dir = tmp_path / "pack-1"
    pack_dir.mkdir()
    (pack_dir / "zero.webp").write_bytes(b"")
    (pack_dir / "unrelated.txt").write_bytes(b"unrelated")

    assert not service._pack_files_available(pack_id="pack-1", storage_names=[])
    assert not service._pack_files_available(pack_id="pack-1", storage_names=["zero.webp"])
    assert not service._pack_files_available(pack_id="pack-1", storage_names=["missing.webp"])
    (pack_dir / "zero.webp").write_bytes(b"sticker")
    assert service._pack_files_available(pack_id="pack-1", storage_names=["zero.webp"])


def test_image_variant_is_served_after_authorization_without_opening_original(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import backend.chat.service as service_module

    variant = tmp_path / "attachments" / "conversation-1" / ".variants" / "attachment-1-preview.png"
    variant.parent.mkdir(parents=True)
    variant.write_bytes(b"png")
    attachment = SimpleNamespace(
        id="attachment-1",
        message_id="message-1",
        media_kind="image",
        mime_type="image/png",
        storage_name="original.png",
        file_name="original.png",
        file_size=10,
    )
    message = SimpleNamespace(id="message-1", conversation_id="conversation-1", is_deleted=False)
    session = SimpleNamespace(get=Mock(side_effect=lambda model, key: attachment if key == "attachment-1" else message))

    @contextmanager
    def fake_session():
        yield session

    service = object.__new__(service_module.ChatService)
    service._ensure_available = lambda: None
    service._require_membership = lambda **_kwargs: SimpleNamespace(id="conversation-1")
    service._resolve_attachment_variant_path = lambda **_kwargs: variant
    service._resolve_attachment_path = lambda **_kwargs: pytest.fail("original must not be opened before variant hit")
    monkeypatch.setattr(service_module, "chat_session", fake_session)

    result = service.get_attachment_for_download(
        current_user_id=7,
        message_id="message-1",
        attachment_id="attachment-1",
        variant="preview",
    )

    assert result["path"] == str(variant)
    assert result["mime_type"] == "image/png"


def test_denied_member_does_not_access_variant_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import backend.chat.service as service_module

    variant_accessed = False
    attachment = SimpleNamespace(
        id="attachment-1",
        message_id="message-1",
        media_kind="image",
        mime_type="image/png",
        storage_name="original.png",
        file_name="original.png",
        file_size=10,
    )
    message = SimpleNamespace(id="message-1", conversation_id="conversation-1", is_deleted=False)
    session = SimpleNamespace(get=Mock(side_effect=lambda model, key: attachment if key == "attachment-1" else message))

    @contextmanager
    def fake_session():
        yield session

    def deny_membership(**_kwargs):
        raise PermissionError("Chat access denied")

    def resolve_variant_forbidden(**_kwargs):
        nonlocal variant_accessed
        variant_accessed = True
        return tmp_path / "variant.png"

    service = object.__new__(service_module.ChatService)
    service._ensure_available = lambda: None
    service._require_membership = deny_membership
    service._resolve_attachment_variant_path = resolve_variant_forbidden
    monkeypatch.setattr(service_module, "chat_session", fake_session)

    with pytest.raises(PermissionError, match="Chat access denied"):
        service.get_attachment_for_download(
            current_user_id=7,
            message_id="message-1",
            attachment_id="attachment-1",
            variant="preview",
        )
    assert not variant_accessed


def test_media_unavailable_maps_to_503_but_permission_stays_403(monkeypatch: pytest.MonkeyPatch):
    from backend.api.v1.chat._common import _raise_chat_http_error

    with pytest.raises(HTTPException) as media_error:
        _raise_chat_http_error(ChatMediaUnavailable())
    assert media_error.value.status_code == 503
    assert media_error.value.headers["Retry-After"] == "3"

    monkeypatch.setenv("CHAT_MEDIA_STORAGE", "smb")
    with pytest.raises(HTTPException) as permission_error:
        _raise_chat_http_error(PermissionError("Chat access denied"))
    assert permission_error.value.status_code == 403

    monkeypatch.setattr(media_storage.hubit_storage, "storage_unc", lambda: "\\\\server\\hubshare")
    monkeypatch.setattr(media_storage.hubit_storage, "is_configured", lambda: True)
    monkeypatch.setenv("MY_FILES_STORAGE_DIR", "\\\\server\\hubshare\\users")
    filesystem_error = PermissionError(13, "denied", "\\\\server\\hubshare\\chat\\attachments\\file.bin")
    with pytest.raises(HTTPException) as filesystem_media_error:
        _raise_chat_http_error(filesystem_error)
    assert filesystem_media_error.value.status_code == 503
    assert filesystem_media_error.value.detail == "Chat media storage unavailable"

    with pytest.raises(TimeoutError):
        _raise_chat_http_error(TimeoutError("unrelated timeout"))


def test_smb_inline_variant_cache_preserves_authorization_and_expires(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import backend.chat.service as service_module

    variant = tmp_path / "attachments" / "conversation-1" / ".variants" / "attachment-1-preview.png"
    variant.parent.mkdir(parents=True)
    variant.write_bytes(b"png bytes")
    attachment = SimpleNamespace(
        id="attachment-1", message_id="message-1", media_kind="image", mime_type="image/png",
        storage_name="original.png", file_name="original.png", file_size=100,
    )
    message = SimpleNamespace(id="message-1", conversation_id="conversation-1", is_deleted=False)
    session = SimpleNamespace(get=Mock(side_effect=lambda model, key: attachment if key == "attachment-1" else message))

    @contextmanager
    def fake_session():
        yield session

    now = [100.0]
    membership_calls = []
    variant_lookups = []
    allowed = {"value": True}
    service = object.__new__(service_module.ChatService)
    service._ensure_available = lambda: None
    service._attachments_root_override = tmp_path / "attachments"
    service._variant_cache = MediaVariantCache(ttl=30.0, clock=lambda: now[0])

    def membership(**_kwargs):
        membership_calls.append(1)
        if not allowed["value"]:
            raise PermissionError("Chat access denied")
        return SimpleNamespace(id="conversation-1")

    service._require_membership = membership
    service._resolve_attachment_variant_path = lambda **kwargs: variant_lookups.append(kwargs) or variant
    service._resolve_attachment_path = lambda **_kwargs: pytest.fail("original must not be opened for cached variant")
    monkeypatch.setattr(service_module, "chat_session", fake_session)
    monkeypatch.setenv("CHAT_MEDIA_STORAGE", "smb")
    monkeypatch.setenv("CHAT_MEDIA_VARIANT_CACHE_ENABLED", "1")

    kwargs = dict(current_user_id=7, message_id="message-1", attachment_id="attachment-1", variant="preview", inline_variant=True)
    first = service.get_attachment_for_download(**kwargs)
    second = service.get_attachment_for_download(**kwargs)

    assert first["content"] == b"png bytes"
    assert second["content"] == b"png bytes"
    assert len(variant_lookups) == 1
    assert len(membership_calls) == 2

    allowed["value"] = False
    with pytest.raises(PermissionError, match="Chat access denied"):
        service.get_attachment_for_download(**kwargs)
    assert len(variant_lookups) == 1

    allowed["value"] = True
    now[0] += 31.0
    third = service.get_attachment_for_download(**kwargs)
    assert third["content"] == b"png bytes"
    assert len(variant_lookups) == 2
    assert len(membership_calls) == 4


def test_media_variant_cache_ttl_oversize_eviction_and_missing_entries():
    now = [0.0]
    cache = MediaVariantCache(max_bytes=10, ttl=5.0, clock=lambda: now[0])
    loads = {"small": 0, "oversize": 0, "missing": 0}

    def small_load():
        loads["small"] += 1
        return {"content": b"123456", "mime_type": "image/png"}

    assert cache.get_or_load("small", small_load)["content"] == b"123456"
    assert cache.get_or_load("small", small_load)["content"] == b"123456"
    assert loads["small"] == 1
    now[0] = 6.0
    cache.get_or_load("small", small_load)
    assert loads["small"] == 2

    def oversize_load():
        loads["oversize"] += 1
        return {"content": b"12345678901", "mime_type": "image/png"}

    cache.get_or_load("oversize", oversize_load)
    cache.get_or_load("oversize", oversize_load)
    assert loads["oversize"] == 2

    def missing_load():
        loads["missing"] += 1
        return None

    assert cache.get_or_load("missing", missing_load) is None
    assert cache.get_or_load("missing", missing_load) is None
    assert loads["missing"] == 2

    evicting = MediaVariantCache(max_bytes=10, ttl=60.0, clock=lambda: 0.0)
    evicting.get_or_load("first", lambda: {"content": b"123456"})
    evicting.get_or_load("second", lambda: {"content": b"abcdef"})
    first_loads = []
    evicting.get_or_load("first", lambda: first_loads.append(1) or {"content": b"123456"})
    assert first_loads == [1]


def test_media_variant_cache_parallel_loader_coalesces():
    cache = MediaVariantCache()
    release = threading.Event()
    loads = []

    def load():
        loads.append(1)
        release.wait(5)
        return {"content": b"image", "mime_type": "image/png"}

    results = []
    threads = [threading.Thread(target=lambda: results.append(cache.get_or_load("same", load))) for _ in range(4)]
    for thread in threads:
        thread.start()
    release.set()
    for thread in threads:
        thread.join(5)

    assert len(loads) == 1
    assert len(results) == 4
    assert all(item["content"] == b"image" for item in results)

def _playback_download_service(monkeypatch: pytest.MonkeyPatch, variant_path: Path):
    import backend.chat.service as service_module

    attachment = SimpleNamespace(
        id="attachment-1",
        message_id="message-1",
        media_kind="video",
        mime_type="video/mp4",
        storage_name="original.mp4",
        file_name="original.mp4",
        file_size=10,
    )
    message = SimpleNamespace(id="message-1", conversation_id="conversation-1", is_deleted=False)
    session = SimpleNamespace(get=Mock(side_effect=lambda model, key: attachment if key == "attachment-1" else message))

    @contextmanager
    def fake_session():
        yield session

    service = object.__new__(service_module.ChatService)
    service._ensure_available = lambda: None
    service._require_membership = lambda **_kwargs: SimpleNamespace(id="conversation-1")
    service._resolve_attachment_variant_path = lambda **_kwargs: variant_path
    service._resolve_attachment_path = lambda **_kwargs: pytest.fail("playback variants must never fall back to the original URL")
    monkeypatch.setattr(service_module, "chat_session", fake_session)
    return service


def test_authorized_existing_video_playback_variant_is_served(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    variant = tmp_path / "attachment-1-play720.mp4"
    variant.write_bytes(b"mp4")
    service = _playback_download_service(monkeypatch, variant)

    result = service.get_attachment_for_download(
        current_user_id=7,
        message_id="message-1",
        attachment_id="attachment-1",
        variant="play720",
    )

    assert result["path"] == str(variant)
    assert result["mime_type"] == "video/mp4"
    assert result["file_name"] == variant.name


def test_missing_video_playback_variant_does_not_fall_back_to_original(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    service = _playback_download_service(monkeypatch, tmp_path / "missing-play720.mp4")

    with pytest.raises(LookupError, match="Attachment variant not found"):
        service.get_attachment_for_download(
            current_user_id=7,
            message_id="message-1",
            attachment_id="attachment-1",
            variant="play720",
        )
