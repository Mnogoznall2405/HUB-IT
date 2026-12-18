"""Materialize completed upload-session files into chat attachments."""
from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator
from uuid import uuid4

from backend.chat.media_storage import ensure_media_space, publish_staged_media, smb_enabled, staged_media_path
from backend.chat.message_persistence import FileMessageCommittedError
from backend.chat.upload_session_transfer import UploadSessionIntegrityReader, validate_upload_session_file_complete
from backend.chat.utils import normalize_text as _normalize_text


def _duration_seconds_or_none(value: object) -> int | None:
    text = _normalize_text(value)
    if not text:
        return None
    try:
        return int(float(text))
    except (TypeError, ValueError):
        return None


class UploadSessionCompletionMaterializer:
    """Owns filesystem materialization for completed upload-session files."""

    def __init__(
        self,
        *,
        attachments_root: Callable[[], Path],
        part_path: Callable[[str, str], Path],
        normalize_transfer_encoding: Callable[[object], str],
        write_decoded_transfer_payload: Callable[..., tuple[int, bytes, int]],
        probe_image_dimensions: Callable[[bytes, str], tuple[int | None, int | None]],
    ) -> None:
        self._attachments_root = attachments_root
        self._part_path = part_path
        self._normalize_transfer_encoding = normalize_transfer_encoding
        self._write_decoded_transfer_payload = write_decoded_transfer_payload
        self._probe_image_dimensions = probe_image_dimensions

    @contextmanager
    def materialize(self, manifest: dict[str, Any]) -> Iterator[list[dict[str, Any]]]:
        prepared = self._materialize(manifest)
        committed = False
        try:
            yield prepared
            committed = True
        except FileMessageCommittedError:
            # Message rows are committed and own the materialized files; only the response failed.
            committed = True
            raise
        finally:
            if not committed:
                self.cleanup_prepared_files(prepared)
            else:
                # Keep source chunks until message persistence commits so a
                # transient database failure can retry completion without upload.
                session_id = _normalize_text(manifest.get("session_id"))
                for item in list(manifest.get("files") or []):
                    if not isinstance(item, dict):
                        continue
                    file_id = _normalize_text(item.get("file_id"))
                    if not file_id:
                        continue
                    try:
                        self._part_path(session_id, file_id).unlink(missing_ok=True)
                    except OSError:
                        # A committed message must not become a failed response
                        # because optional chunk cleanup failed; TTL cleanup retries.
                        pass

    @staticmethod
    def cleanup_prepared_files(prepared: list[dict[str, Any]]) -> None:
        for item in list(prepared or []):
            path = item.get("path") if isinstance(item, dict) else None
            if not isinstance(path, Path):
                continue
            try:
                path.unlink(missing_ok=True)
            except Exception:
                pass

    def _materialize(self, manifest: dict[str, Any]) -> list[dict[str, Any]]:
        session_id = _normalize_text(manifest.get("session_id"))
        conversation_id = _normalize_text(manifest.get("conversation_id"))
        if not session_id:
            raise ValueError("session_id is required")
        if not conversation_id:
            raise ValueError("conversation_id is required")

        conversation_dir = self._attachments_root() / conversation_id
        if smb_enabled():
            ensure_media_space(
                conversation_dir.parent,
                sum(
                    int(item.get("original_size") or item.get("size") or 0)
                    for item in manifest.get("files", [])
                    if isinstance(item, dict)
                ),
            )
        conversation_dir.mkdir(parents=True, exist_ok=True)
        prepared: list[dict[str, Any]] = []
        moved_paths: list[Path] = []
        total_decoded_size = 0
        try:
            for file_payload in list(manifest.get("files") or []):
                if not isinstance(file_payload, dict):
                    continue
                validate_upload_session_file_complete(file_payload)
                expected_size = int(file_payload.get("size", 0) or 0)
                original_size = int(file_payload.get("original_size", 0) or 0)
                transfer_encoding = self._normalize_transfer_encoding(file_payload.get("transfer_encoding"))
                file_id = _normalize_text(file_payload.get("file_id"))
                if not file_id:
                    raise ValueError("Upload session file is missing file_id")

                part_path = self._part_path(session_id, file_id)
                if not part_path.exists() or not part_path.is_file():
                    raise ValueError("Upload session file is missing")
                if int(part_path.stat().st_size) != expected_size:
                    raise ValueError("Upload session file size mismatch")

                storage_name = _normalize_text(file_payload.get("storage_name"))
                if not storage_name or Path(storage_name).name != storage_name or storage_name in {".", ".."}:
                    raise ValueError("Upload session file has invalid storage_name")
                final_path = conversation_dir / storage_name
                if final_path.exists():
                    original_name = storage_name.split("_", 1)[1] if "_" in storage_name else storage_name
                    storage_name = f"{uuid4()}_{original_name}"
                    final_path = conversation_dir / storage_name

                staged_path = staged_media_path(final_path)
                try:
                    integrity_reader = None
                    with part_path.open("rb") as part_source:
                        source = part_source
                        if "chunk_sha256" in file_payload:
                            digests = file_payload.get("chunk_sha256")
                            if not isinstance(digests, list):
                                raise ValueError("Invalid upload session checksums")
                            integrity_reader = UploadSessionIntegrityReader(
                                part_source,
                                expected_size=expected_size,
                                chunk_size_bytes=int(manifest.get("chunk_size_bytes") or expected_size or 1),
                                digests=digests,
                            )
                            source = integrity_reader
                        file_size, probe_bytes, total_decoded_size = self._write_decoded_transfer_payload(
                            source_stream=source,
                            target_path=staged_path,
                            transfer_encoding=transfer_encoding,
                            expected_original_size=original_size,
                            total_size=total_decoded_size,
                        )
                    if integrity_reader is not None:
                        integrity_reader.verify_complete()
                    if not staged_path.is_file() or int(staged_path.stat().st_size) != int(file_size):
                        raise OSError("Upload session staged file size mismatch")
                    publish_staged_media(staged_path, final_path)
                except Exception:
                    staged_path.unlink(missing_ok=True)
                    raise

                mime_type = _normalize_text(file_payload.get("mime_type"))
                media_kind = _normalize_text(file_payload.get("media_kind")).lower() or None
                width, height = self._probe_image_dimensions(probe_bytes, mime_type)
                moved_paths.append(final_path)

                # Compress video if applicable
                if (mime_type or "").lower().startswith("video/") and media_kind != "file" and not smb_enabled():
                    try:
                        from backend.chat.video_compress import compress_video, probe_video_info
                        compressed_path = final_path.with_suffix(".compressed.mp4")
                        result = compress_video(final_path, compressed_path)
                        if result and result.exists():
                            final_path.unlink(missing_ok=True)
                            result.rename(final_path)
                            file_size = final_path.stat().st_size
                            mime_type = "video/mp4"
                        info = probe_video_info(final_path)
                        if info.get("width") and info.get("height"):
                            width = info["width"]
                            height = info["height"]
                    except Exception:
                        pass

                prepared.append(
                    {
                        "attachment_id": _normalize_text(file_payload.get("attachment_id") or file_payload.get("file_id")),
                        "file_name": _normalize_text(file_payload.get("file_name")),
                        "mime_type": mime_type,
                        "media_kind": media_kind,
                        "file_size": file_size,
                        "width": width,
                        "height": height,
                        "duration_seconds": _duration_seconds_or_none(file_payload.get("duration_seconds")),
                        "storage_name": storage_name,
                        "path": final_path,
                    }
                )
            return prepared
        except Exception:
            self.cleanup_prepared_files([{"path": path} for path in moved_paths])
            raise
