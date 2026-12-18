import gzip
import hashlib
import shutil
import sys
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.chat.media_storage import ChatMediaUnavailable
from backend.chat.upload_session_completion import UploadSessionCompletionMaterializer


@contextmanager
def _workspace_tempdir():
    base_dir = Path.cwd() / ".tmp_test_chat_upload_session_completion"
    base_dir.mkdir(parents=True, exist_ok=True)
    path = base_dir / f"case-{uuid4().hex}"
    path.mkdir(parents=True, exist_ok=False)
    try:
        yield path
    finally:
        shutil.rmtree(path, ignore_errors=True)


def _decode_payload(
    *,
    source_stream,
    target_path: Path,
    transfer_encoding: str,
    expected_original_size: int | None,
    total_size: int,
):
    raw_payload = source_stream.read()
    payload = gzip.decompress(raw_payload) if transfer_encoding == "gzip" else raw_payload
    if expected_original_size is not None and len(payload) != expected_original_size:
        raise ValueError("decoded size mismatch")
    target_path.write_bytes(payload)
    return len(payload), payload[:32], total_size + len(payload)


def _materializer(root: Path, *, decode_payload=_decode_payload) -> UploadSessionCompletionMaterializer:
    return UploadSessionCompletionMaterializer(
        attachments_root=lambda: root / "attachments",
        part_path=lambda session_id, file_id: root / "sessions" / session_id / f"{file_id}.part",
        normalize_transfer_encoding=lambda value: str(value or "identity").strip().lower() or "identity",
        write_decoded_transfer_payload=decode_payload,
        probe_image_dimensions=lambda probe_bytes, mime_type: (7, 9) if mime_type == "image/png" else (None, None),
    )


def _manifest(*, payload_size: int, original_size: int, transfer_encoding: str = "identity") -> dict:
    return {
        "session_id": "session-1",
        "conversation_id": "conversation-1",
        "files": [
            {
                "file_id": "file-1",
                "attachment_id": "attachment-1",
                "file_name": "photo.png",
                "mime_type": "image/png",
                "size": payload_size,
                "original_size": original_size,
                "transfer_encoding": transfer_encoding,
                "storage_name": "attachment-1_photo.png",
                "chunk_count": 1,
                "received_bytes": payload_size,
                "received_chunks": [0],
            }
        ],
    }


def test_completion_materializer_decodes_parts_and_keeps_files_on_success():
    with _workspace_tempdir() as root:
        payload = b"\x89PNG decoded"
        compressed = gzip.compress(payload)
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(compressed)

        materializer = _materializer(root)
        with materializer.materialize(
            _manifest(
                payload_size=len(compressed),
                original_size=len(payload),
                transfer_encoding="gzip",
            )
        ) as prepared:
            assert len(prepared) == 1
            prepared_file = prepared[0]
            assert prepared_file["attachment_id"] == "attachment-1"
            assert prepared_file["file_name"] == "photo.png"
            assert prepared_file["file_size"] == len(payload)
            assert prepared_file["width"] == 7
            assert prepared_file["height"] == 9
            assert prepared_file["path"].read_bytes() == payload

        assert prepared_file["path"].exists()
        assert not part_path.exists()


def test_completion_materializer_preserves_voice_metadata():
    with _workspace_tempdir() as root:
        payload = b"webm voice"
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(payload)

        manifest = _manifest(payload_size=len(payload), original_size=len(payload))
        manifest["files"][0].update({
            "file_name": "voice_1.webm",
            "mime_type": "audio/webm",
            "media_kind": "audio",
            "duration_seconds": 5,
            "storage_name": "attachment-1_voice_1.webm",
        })

        materializer = _materializer(root)
        with materializer.materialize(manifest) as prepared:
            prepared_file = prepared[0]
            assert prepared_file["file_name"] == "voice_1.webm"
            assert prepared_file["mime_type"] == "audio/webm"
            assert prepared_file["media_kind"] == "audio"
            assert prepared_file["duration_seconds"] == 5
            assert prepared_file["width"] is None
            assert prepared_file["height"] is None
            assert prepared_file["path"].read_bytes() == payload


def test_completion_materializer_keeps_original_video_when_sent_as_file(monkeypatch):
    from backend.chat import video_compress

    compress_calls: list[tuple[Path, Path]] = []

    def fake_compress(source_path: Path, output_path: Path):
        compress_calls.append((source_path, output_path))
        return None

    monkeypatch.setattr(video_compress, "compress_video", fake_compress)

    with _workspace_tempdir() as root:
        payload = b"original video payload"
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(payload)

        manifest = _manifest(payload_size=len(payload), original_size=len(payload))
        manifest["files"][0].update({
            "file_name": "clip.mp4",
            "mime_type": "video/mp4",
            "media_kind": "file",
            "storage_name": "attachment-1_clip.mp4",
        })

        materializer = _materializer(root)
        with materializer.materialize(manifest) as prepared:
            prepared_file = prepared[0]
            assert prepared_file["media_kind"] == "file"
            assert prepared_file["mime_type"] == "video/mp4"
            assert prepared_file["path"].read_bytes() == payload

        assert compress_calls == []


def test_completion_materializer_keeps_video_compression_for_media(monkeypatch):
    from backend.chat import video_compress

    compress_calls: list[tuple[Path, Path]] = []

    def fake_compress(source_path: Path, output_path: Path):
        compress_calls.append((source_path, output_path))
        return None

    monkeypatch.setattr(video_compress, "compress_video", fake_compress)
    monkeypatch.setattr(video_compress, "probe_video_info", lambda _path: {})

    with _workspace_tempdir() as root:
        payload = b"video media payload"
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(payload)

        manifest = _manifest(payload_size=len(payload), original_size=len(payload))
        manifest["files"][0].update({
            "file_name": "clip.mp4",
            "mime_type": "video/mp4",
            "media_kind": "video",
            "storage_name": "attachment-1_clip.mp4",
        })

        materializer = _materializer(root)
        with materializer.materialize(manifest):
            pass

        assert len(compress_calls) == 1


def test_completion_materializer_removes_materialized_files_when_caller_fails():
    with _workspace_tempdir() as root:
        payload = b"plain payload"
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(payload)

        materializer = _materializer(root)
        with pytest.raises(RuntimeError, match="message creation failed"):
            with materializer.materialize(_manifest(payload_size=len(payload), original_size=len(payload))) as prepared:
                final_path = prepared[0]["path"]
                assert final_path.exists()
                raise RuntimeError("message creation failed")

        assert not final_path.exists()
        assert part_path.read_bytes() == payload
        with materializer.materialize(_manifest(payload_size=len(payload), original_size=len(payload))) as retried:
            assert retried[0]["path"].read_bytes() == payload
        assert not part_path.exists()


def test_completion_materializer_removes_partial_final_file_when_decode_fails():
    with _workspace_tempdir() as root:
        payload = b"plain payload"
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(payload)

        def failing_decode(*, source_stream, target_path, **_kwargs):
            target_path.write_bytes(source_stream.read()[:5])
            raise ValueError("decode failed")

        materializer = _materializer(root, decode_payload=failing_decode)
        final_path = root / "attachments" / "conversation-1" / "attachment-1_photo.png"

        with pytest.raises(ValueError, match="decode failed"):
            with materializer.materialize(_manifest(payload_size=len(payload), original_size=len(payload))):
                pass

        assert not final_path.exists()
        assert part_path.exists()


def _add_chunk_integrity(manifest: dict, payload: bytes, chunk_size: int) -> None:
    chunks = [payload[index:index + chunk_size] for index in range(0, len(payload), chunk_size)]
    file_payload = manifest["files"][0]
    file_payload["chunk_count"] = len(chunks)
    file_payload["received_chunks"] = list(range(len(chunks)))
    file_payload["chunk_sha256"] = [hashlib.sha256(chunk).hexdigest() for chunk in chunks]
    manifest["chunk_size_bytes"] = chunk_size


def test_completion_checksum_mismatch_cleans_staging_and_retry_succeeds():
    with _workspace_tempdir() as root:
        payload = b"abcdef"
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(b"abcXef")
        manifest = _manifest(payload_size=len(payload), original_size=len(payload))
        _add_chunk_integrity(manifest, payload, 3)
        final_path = root / "attachments" / "conversation-1" / "attachment-1_photo.png"

        with pytest.raises(ValueError, match="chunk checksum mismatch"):
            with _materializer(root).materialize(manifest):
                pass

        assert not final_path.exists()
        assert part_path.read_bytes() == b"abcXef"
        assert not list((root / "attachments" / "conversation-1").glob(".u*.part"))

        part_path.write_bytes(payload)
        with _materializer(root).materialize(manifest) as prepared:
            assert prepared[0]["path"].read_bytes() == payload
        assert not part_path.exists()


def test_completion_checksum_verifies_gzip_across_split_reads():
    with _workspace_tempdir() as root:
        payload = b"gzip payload across chunks" * 8
        compressed = gzip.compress(payload)
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(compressed)
        manifest = _manifest(
            payload_size=len(compressed),
            original_size=len(payload),
            transfer_encoding="gzip",
        )
        _add_chunk_integrity(manifest, compressed, 7)

        def split_decode(*, source_stream, target_path: Path, transfer_encoding: str, expected_original_size: int | None, total_size: int):
            reader = gzip.GzipFile(fileobj=source_stream, mode="rb") if transfer_encoding == "gzip" else source_stream
            decoded = bytearray()
            while True:
                piece = reader.read(2)
                if not piece:
                    break
                decoded.extend(piece)
            if transfer_encoding == "gzip":
                reader.close()
            if expected_original_size is not None and len(decoded) != expected_original_size:
                raise ValueError("decoded size mismatch")
            target_path.write_bytes(bytes(decoded))
            return len(decoded), bytes(decoded[:32]), total_size + len(decoded)

        with _materializer(root, decode_payload=split_decode).materialize(manifest) as prepared:
            assert prepared[0]["path"].read_bytes() == payload


def test_completion_smb_capacity_error_happens_before_materializing(monkeypatch):
    monkeypatch.setenv("CHAT_MEDIA_STORAGE", "smb")
    calls = []

    def failing_capacity(root, required_bytes):
        calls.append((root, required_bytes))
        raise ChatMediaUnavailable()

    monkeypatch.setattr("backend.chat.upload_session_completion.ensure_media_space", failing_capacity)
    with _workspace_tempdir() as root:
        payload = b"capacity payload"
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(payload)
        manifest = _manifest(payload_size=len(payload), original_size=len(payload))
        final_path = root / "attachments" / "conversation-1" / "attachment-1_photo.png"

        with pytest.raises(ChatMediaUnavailable):
            with _materializer(root).materialize(manifest):
                pass

        assert calls == [(root / "attachments", len(payload))]
        assert not (root / "attachments" / "conversation-1").exists()
        assert part_path.read_bytes() == payload
        assert not final_path.exists()
        assert not list((root / "attachments" / "conversation-1").glob(".u*.part"))

def test_upload_session_completion_rejects_non_list_checksum_manifest():
    with _workspace_tempdir() as root:
        payload = b"hello"
        part_path = root / "sessions" / "session-1" / "file-1.part"
        part_path.parent.mkdir(parents=True)
        part_path.write_bytes(payload)
        manifest = _manifest(payload_size=len(payload), original_size=len(payload))
        manifest["files"][0]["chunk_sha256"] = "not-a-list"

        with pytest.raises(ValueError, match="Invalid upload session checksums"):
            with _materializer(root).materialize(manifest):
                pass

        target = root / "attachments" / "conversation-1" / "attachment-1_photo.png"
        assert not target.exists()
        assert list((root / "attachments").glob("**/*.u*.part")) == []
