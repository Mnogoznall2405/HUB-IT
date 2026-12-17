"""Chat attachment payloads, paths and media variants."""
from __future__ import annotations

import gzip
import io
import logging
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import quote
from uuid import uuid4

from PIL import Image, ImageDraw, ImageOps, UnidentifiedImageError
from sqlalchemy import and_, or_

from backend.chat.media_storage import smb_enabled, staged_media_path
from backend.chat.models import ChatMessageAttachment
from backend.chat.utils import normalize_text as _normalize_text


_VARIANT_MAX_DIMENSIONS = {
    "thumb": 320,
    "preview": 1280,
}

# Stored gzip attachments must inflate to a bounded size: a crafted member
# (e.g. gigabytes of zeroes) would otherwise exhaust RAM during repair.
_GZIP_REPAIR_MAX_BYTES = 256 * 1024 * 1024


def _gunzip_limited(file_path: Path, max_bytes: int) -> bytes:
    out = io.BytesIO()
    with gzip.GzipFile(filename=str(file_path), mode="rb") as source:
        while True:
            chunk = source.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
            if out.tell() > max_bytes:
                raise ValueError("gzipped attachment exceeds repair size limit")
    return out.getvalue()

_STICKER_ATTACHMENT_NAME = re.compile(
    r"^sticker-(?P<sticker_id>[0-9a-fA-F-]{36})--(?P<pack_short_name>[^.]+)\.[^.]+$",
)
_LEGACY_STICKER_ATTACHMENT_NAME = re.compile(
    r"^sticker-(?P<pack_short_name>[A-Za-z0-9_]{1,128})\.(?:tgs|webm|webp)$",
    re.IGNORECASE,
)



def _iso(value: Optional[datetime]) -> Optional[str]:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


class ChatAttachmentMedia:
    def __init__(self, *, attachments_root: Callable[[], Path], logger: logging.Logger | None = None) -> None:
        self._attachments_root = attachments_root
        self._logger = logger or logging.getLogger("backend.chat.attachment_media")

    @staticmethod
    def build_variant_url(*, message_id: str, attachment_id: str, variant: str) -> str:
        return (
            f"/api/v1/chat/messages/{message_id}/attachments/{attachment_id}/file"
            f"?inline=1&variant={variant}"
        )

    @staticmethod
    def build_file_url(*, message_id: str, attachment_id: str, inline: bool = False) -> str:
        url = f"/api/v1/chat/messages/{message_id}/attachments/{attachment_id}/file"
        return f"{url}?inline=1" if inline else url

    def build_variant_urls(self, attachment: ChatMessageAttachment) -> dict[str, str]:
        mime_type = _normalize_text(getattr(attachment, "mime_type", None)).lower()
        message_id = _normalize_text(getattr(attachment, "message_id", None))
        attachment_id = _normalize_text(getattr(attachment, "id", None))
        if not message_id or not attachment_id:
            return {}
        if mime_type.startswith("image/"):
            return {
                "thumb": self.build_variant_url(
                    message_id=message_id,
                    attachment_id=attachment_id,
                    variant="thumb",
                ),
                "preview": self.build_variant_url(
                    message_id=message_id,
                    attachment_id=attachment_id,
                    variant="preview",
                ),
            }
        if mime_type.startswith("video/"):
            urls = {
                "poster": self.build_variant_url(
                    message_id=message_id,
                    attachment_id=attachment_id,
                    variant="poster",
                ),
            }
            from backend.chat import video_compress

            height = video_compress.playback_height()
            media_kind = _normalize_text(getattr(attachment, "media_kind", None)).lower()
            if (
                height is not None
                and smb_enabled()
                and int(getattr(attachment, "file_size", 0) or 0) >= video_compress.PLAYBACK_MIN_BYTES
                and media_kind not in {"file", "sticker"}
            ):
                urls["playback"] = self.build_variant_url(
                    message_id=message_id,
                    attachment_id=attachment_id,
                    variant=f"play{height}",
                )
            return urls
        return {}

    @staticmethod
    def build_sticker_preview_url(attachment: ChatMessageAttachment) -> str | None:
        if _normalize_text(getattr(attachment, "media_kind", None)).lower() != "sticker":
            return None
        match = _STICKER_ATTACHMENT_NAME.fullmatch(
            Path(_normalize_text(getattr(attachment, "file_name", None))).name,
        )
        if match is not None:
            pack_name = quote(match.group("pack_short_name"), safe="")
            sticker_id = quote(match.group("sticker_id"), safe="")
            return (
                f"/api/v1/chat/sticker-packs/preview/{pack_name}"
                f"/stickers/{sticker_id}/preview"
            )
        if _LEGACY_STICKER_ATTACHMENT_NAME.fullmatch(
            Path(_normalize_text(getattr(attachment, "file_name", None))).name,
        ) is None:
            return None
        message_id = quote(_normalize_text(getattr(attachment, "message_id", None)), safe="")
        attachment_id = quote(_normalize_text(getattr(attachment, "id", None)), safe="")
        if not message_id or not attachment_id:
            return None
        return (
            f"/api/v1/chat/messages/{message_id}/attachments/{attachment_id}/file"
            "?inline=1&variant=preview"
        )

    def resolve_variant_path(self, *, conversation_id: str, attachment_id: str, variant: str) -> Path:
        root = self._attachments_root().resolve()
        variants_dir = (root / _normalize_text(conversation_id) / ".variants").resolve()
        normalized_variant = _normalize_text(variant)
        suffix = ".mp4" if normalized_variant in {"play720", "play1080"} else ".png"
        file_path = (variants_dir / f"{Path(_normalize_text(attachment_id)).name}-{normalized_variant}{suffix}").resolve()
        try:
            file_path.relative_to(root)
        except ValueError as exc:
            raise ValueError("Invalid attachment variant path") from exc
        return file_path

    def ensure_image_variant(
        self,
        *,
        conversation_id: str,
        attachment: ChatMessageAttachment,
        source_path: Path,
        variant: str,
    ) -> dict[str, str]:
        max_dimension = int(_VARIANT_MAX_DIMENSIONS.get(variant, _VARIANT_MAX_DIMENSIONS["preview"]))
        variant_path = self.resolve_variant_path(
            conversation_id=conversation_id,
            attachment_id=attachment.id,
            variant=variant,
        )
        if variant_path.exists() and variant_path.is_file():
            self._logger.info("chat.media_variant attachment_id=%s variant=%s hit=1", attachment.id, variant)
            return {
                "path": str(variant_path),
                "file_name": variant_path.name,
                "mime_type": "image/png",
            }

        temp_path = staged_media_path(variant_path)
        try:
            variant_path.parent.mkdir(parents=True, exist_ok=True)
            with Image.open(source_path) as image:
                image = ImageOps.exif_transpose(image)
                resample = getattr(Image, "Resampling", Image).LANCZOS
                image.thumbnail((max_dimension, max_dimension), resample)
                if image.mode not in {"RGB", "RGBA"}:
                    image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
                image.save(temp_path, format="PNG", compress_level=2)
            temp_path.replace(variant_path)
            self._logger.info("chat.media_variant attachment_id=%s variant=%s hit=0 created", attachment.id, variant)
            return {
                "path": str(variant_path),
                "file_name": variant_path.name,
                "mime_type": "image/png",
            }
        except Exception as exc:
            self._logger.error(
                "chat.media_variant_error attachment_id=%s variant=%s conversation_id=%s error=%s",
                attachment.id,
                variant,
                conversation_id,
                str(exc),
                exc_info=True,
            )
            try:
                temp_path.unlink(missing_ok=True)
            except Exception:
                pass
            raise

    def ensure_video_poster_variant(
        self,
        *,
        conversation_id: str,
        attachment: ChatMessageAttachment,
        source_path: Path | None = None,
    ) -> dict[str, str]:
        variant = "poster"
        variant_path = self.resolve_variant_path(
            conversation_id=conversation_id,
            attachment_id=attachment.id,
            variant=variant,
        )
        if variant_path.exists() and variant_path.is_file():
            self._logger.info("chat.media_variant attachment_id=%s variant=%s hit=1", attachment.id, variant)
            return {
                "path": str(variant_path),
                "file_name": variant_path.name,
                "mime_type": "image/jpeg",
            }

        variant_path.parent.mkdir(parents=True, exist_ok=True)
        video_path = source_path
        if video_path is None:
            video_path = (
                self._attachments_root().resolve()
                / _normalize_text(conversation_id)
                / _normalize_text(attachment.storage_name)
            )

        staging_path = staged_media_path(variant_path).with_suffix(".jpg")
        extracted = False
        try:
            if video_path and video_path.exists() and video_path.is_file():
                # Try ffmpeg first (better quality, faster)
                try:
                    from backend.chat.video_compress import extract_poster_frame
                    poster_result = extract_poster_frame(video_path, staging_path)
                    if poster_result and poster_result.exists() and poster_result.stat().st_size > 0:
                        staging_path.replace(variant_path)
                        extracted = True
                        self._logger.info(
                            "chat.media_variant attachment_id=%s variant=%s hit=0 extracted via ffmpeg",
                            attachment.id, variant,
                        )
                except Exception as exc:
                    self._logger.warning(
                        "chat.video_poster_ffmpeg_error attachment_id=%s error=%s",
                        attachment.id, str(exc),
                    )

                # Fallback to cv2
                if not extracted:
                    try:
                        import cv2
                        cap = cv2.VideoCapture(str(video_path))
                        try:
                            if cap.isOpened():
                                ret, frame = cap.read()
                                if ret and frame is not None:
                                    frame_h, frame_w = frame.shape[:2]
                                    max_dim = 720
                                    if max(frame_w, frame_h) > max_dim:
                                        scale = max_dim / max(frame_w, frame_h)
                                        new_w = int(frame_w * scale)
                                        new_h = int(frame_h * scale)
                                        frame = cv2.resize(frame, (new_w, new_h), interpolation=cv2.INTER_AREA)
                                    if cv2.imwrite(str(staging_path), frame, [cv2.IMWRITE_JPEG_QUALITY, 85]) and staging_path.stat().st_size > 0:
                                        staging_path.replace(variant_path)
                                        extracted = True
                                        self._logger.info(
                                            "chat.media_variant attachment_id=%s variant=%s hit=0 extracted via cv2 %dx%d",
                                            attachment.id, variant, frame_w, frame_h,
                                        )
                        finally:
                            cap.release()
                    except Exception as exc:
                        self._logger.warning(
                            "chat.video_poster_cv2_error attachment_id=%s error=%s",
                            attachment.id, str(exc),
                        )

            if not extracted:
                try:
                    width = int(getattr(attachment, "width", 0) or 0)
                except (TypeError, ValueError):
                    width = 0
                try:
                    height = int(getattr(attachment, "height", 0) or 0)
                except (TypeError, ValueError):
                    height = 0
                if width <= 0:
                    width = 720
                if height <= 0:
                    height = int(round(width * 9 / 16))
                scale = min(1.0, 720 / max(width, height))
                width, height = max(1, round(width * scale)), max(1, round(height * scale))
                canvas = Image.new("RGB", (width, height), "#0f172a")
                draw = ImageDraw.Draw(canvas)
                triangle_size = max(1, min(width, height) // 6)
                cx, cy = width // 2, height // 2
                draw.polygon(
                    [(cx - triangle_size // 3, cy - triangle_size // 2),
                     (cx - triangle_size // 3, cy + triangle_size // 2),
                     (cx + triangle_size // 2, cy)],
                    fill="#e2e8f0",
                )
                canvas.save(staging_path, format="JPEG", quality=85)
                staging_path.replace(variant_path)
                self._logger.info("chat.media_variant attachment_id=%s variant=%s hit=0 fallback", attachment.id, variant)
        except Exception:
            try:
                staging_path.unlink(missing_ok=True)
            except Exception:
                pass
            raise

        return {
            "path": str(variant_path),
            "file_name": variant_path.name,
            "mime_type": "image/jpeg",
        }

    def to_payload(self, attachment: ChatMessageAttachment) -> dict:
        kind = self.get_kind(attachment.mime_type, getattr(attachment, "media_kind", None))
        message_id = _normalize_text(getattr(attachment, "message_id", None))
        attachment_id = _normalize_text(getattr(attachment, "id", None))
        return {
            "id": attachment.id,
            "kind": kind,
            "file_name": attachment.file_name,
            "mime_type": _normalize_text(attachment.mime_type) or None,
            "media_kind": _normalize_text(getattr(attachment, "media_kind", None)) or None,
            "file_size": int(attachment.file_size or 0),
            "width": int(attachment.width) if attachment.width is not None else None,
            "height": int(attachment.height) if attachment.height is not None else None,
            "duration_seconds": int(attachment.duration_seconds) if getattr(attachment, "duration_seconds", None) is not None else None,
            "original_url": self.build_file_url(message_id=message_id, attachment_id=attachment_id, inline=True) if message_id and attachment_id else None,
            "download_url": self.build_file_url(message_id=message_id, attachment_id=attachment_id) if message_id and attachment_id else None,
            "variant_urls": self.build_variant_urls(attachment),
            "preview_url": self.build_sticker_preview_url(attachment),
            "created_at": _iso(attachment.created_at) or "",
        }

    @staticmethod
    def get_kind(mime_type: object, media_kind: object = None) -> str:
        normalized_media_kind = _normalize_text(media_kind).lower()
        if normalized_media_kind in {"image", "video", "audio", "file", "sticker"}:
            return normalized_media_kind
        normalized_mime_type = _normalize_text(mime_type).lower()
        if normalized_mime_type.startswith("image/"):
            return "image"
        if normalized_mime_type.startswith("video/"):
            return "video"
        if normalized_mime_type.startswith("audio/"):
            return "audio"
        return "file"

    @staticmethod
    def normalize_kind_filter(value: object) -> str:
        normalized = _normalize_text(value).lower()
        if normalized in {"image", "video", "file", "audio"}:
            return normalized
        raise ValueError("Attachment kind must be one of: image, video, file, audio")

    @staticmethod
    def apply_kind_filter(*, query, kind: str):
        # A sticker may have an image MIME type, but it isn't shared media.
        query = query.where(or_(ChatMessageAttachment.media_kind.is_(None), ChatMessageAttachment.media_kind != "sticker"))
        if kind == "image":
            return query.where(or_(ChatMessageAttachment.media_kind == "image", ChatMessageAttachment.mime_type.like("image/%")))
        if kind == "video":
            return query.where(or_(ChatMessageAttachment.media_kind == "video", ChatMessageAttachment.mime_type.like("video/%")))
        if kind == "audio":
            return query.where(or_(ChatMessageAttachment.media_kind == "audio", ChatMessageAttachment.mime_type.like("audio/%")))
        return query.where(
            or_(
                ChatMessageAttachment.media_kind == "file",
                and_(
                    or_(ChatMessageAttachment.media_kind.is_(None), ChatMessageAttachment.media_kind.notin_(["image", "video", "audio"])),
                    or_(
                        ChatMessageAttachment.mime_type.is_(None),
                        and_(
                            ChatMessageAttachment.mime_type.not_like("image/%"),
                            ChatMessageAttachment.mime_type.not_like("video/%"),
                            ChatMessageAttachment.mime_type.not_like("audio/%"),
                        ),
                    ),
                ),
            )
        )

    def conversation_to_payload(self, attachment: ChatMessageAttachment, *, kind: Optional[str] = None) -> dict:
        resolved_kind = kind or self.get_kind(attachment.mime_type, getattr(attachment, "media_kind", None))
        message_id = _normalize_text(getattr(attachment, "message_id", None))
        attachment_id = _normalize_text(getattr(attachment, "id", None))
        return {
            "id": attachment.id,
            "message_id": attachment.message_id,
            "kind": resolved_kind,
            "file_name": attachment.file_name,
            "mime_type": _normalize_text(attachment.mime_type) or None,
            "media_kind": _normalize_text(getattr(attachment, "media_kind", None)) or None,
            "file_size": int(attachment.file_size or 0),
            "width": int(attachment.width) if attachment.width is not None else None,
            "height": int(attachment.height) if attachment.height is not None else None,
            "duration_seconds": int(attachment.duration_seconds) if getattr(attachment, "duration_seconds", None) is not None else None,
            "original_url": self.build_file_url(message_id=message_id, attachment_id=attachment_id, inline=True) if message_id and attachment_id else None,
            "download_url": self.build_file_url(message_id=message_id, attachment_id=attachment_id) if message_id and attachment_id else None,
            "variant_urls": self.build_variant_urls(attachment),
            "preview_url": self.build_sticker_preview_url(attachment),
            "created_at": _iso(attachment.created_at) or "",
        }

    def resolve_path(self, *, conversation_id: str, storage_name: str) -> Path:
        root = self._attachments_root().resolve()
        file_path = (root / _normalize_text(conversation_id) / Path(_normalize_text(storage_name)).name).resolve()
        try:
            file_path.relative_to(root)
        except ValueError as exc:
            raise ValueError("Invalid attachment path") from exc
        return file_path

    def repair_gzipped_image_if_needed(
        self,
        *,
        session,
        conversation_id: str,
        attachment: ChatMessageAttachment,
        file_path: Path,
    ) -> Path:
        mime_type = _normalize_text(getattr(attachment, "mime_type", None)).lower()
        if not mime_type.startswith("image/"):
            return file_path
        if not file_path.exists() or not file_path.is_file():
            return file_path

        try:
            with file_path.open("rb") as source:
                header = source.read(3)
        except OSError:
            return file_path

        if header != b"\x1f\x8b\x08":
            return file_path

        temp_path = file_path.with_name(f"{file_path.name}.{uuid4().hex}.repair")
        try:
            decoded_payload = _gunzip_limited(file_path, _GZIP_REPAIR_MAX_BYTES)
            with Image.open(io.BytesIO(decoded_payload)) as image:
                validated_image = ImageOps.exif_transpose(image)
                try:
                    validated_image.load()
                    width = int(validated_image.size[0])
                    height = int(validated_image.size[1])
                finally:
                    if validated_image is not image:
                        validated_image.close()

            with temp_path.open("wb") as target:
                target.write(decoded_payload)
            temp_path.replace(file_path)

            attachment.file_size = len(decoded_payload)
            attachment.width = width if width > 0 else None
            attachment.height = height if height > 0 else None
            session.add(attachment)
            self._logger.warning(
                "chat.attachment_storage_repaired attachment_id=%s conversation_id=%s bytes=%d width=%s height=%s",
                attachment.id,
                conversation_id,
                len(decoded_payload),
                attachment.width,
                attachment.height,
            )
        except (OSError, EOFError, gzip.BadGzipFile, UnidentifiedImageError, ValueError):
            self._logger.exception(
                "chat.attachment_storage_repair_failed attachment_id=%s conversation_id=%s",
                getattr(attachment, "id", ""),
                conversation_id,
            )
            try:
                temp_path.unlink(missing_ok=True)
            except Exception:
                pass
        return file_path
