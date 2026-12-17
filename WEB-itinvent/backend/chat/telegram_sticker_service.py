"""Telegram sticker-pack import and sending for the built-in chat."""
from __future__ import annotations

import asyncio
import filecmp
import json
from io import BytesIO
import logging
import os
import re
import shutil
import time
from datetime import datetime, timezone
from ipaddress import ip_address
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, urlsplit, urlunsplit
from uuid import uuid4

import httpx
from PIL import Image
from sqlalchemy import and_, delete, func, insert, or_, select
from sqlalchemy.exc import IntegrityError

from backend.chat.db import chat_read_session, chat_write_session
from backend.chat.media_storage import copy_media, media_root, smb_enabled
from backend.chat.message_persistence import FileMessageCommittedError
from backend.chat.models import (
    ChatMember,
    ChatMessageAttachment,
    ChatSticker,
    ChatStickerPack,
    ChatUserFavoriteSticker,
    ChatUserRecentSticker,
    ChatUserRecentStickerState,
    ChatUserStickerPack,
)
from backend.chat.sticker_search import (
    MAX_SEARCH_OFFSET,
    installed_sticker_search_statement,
    matching_installed_emoji_tags,
    matching_installed_pack_ids,
)
from backend.services.hub_service import hub_service


# Bot API credentials are embedded in Telegram request URLs. httpx logs full
# request URLs at INFO, so keep those requests out of application logs.
logging.getLogger("httpx").setLevel(logging.WARNING)
logger = logging.getLogger(__name__)


_PACK_LINK_RE = re.compile(
    r"^(?:(?:https?://)?(?:t\.me|telegram\.me)/(?:addstickers|addemoji)/)?"
    r"([A-Za-z0-9_]{1,128})/?(?:\?.*)?$",
    re.IGNORECASE,
)
_LEGACY_MESSAGE_STICKER_RE = re.compile(
    r"^sticker-(?P<pack_short_name>[A-Za-z0-9_]{1,128})\.(?:tgs|webm|webp)$",
    re.IGNORECASE,
)
# ``send_sticker`` stores a per-message copy named
# ``sticker-{sticker_id}--{pack_short_name}{ext}``; that copy is what makes a
# received sticker "referenced" for the uniform access check below.
_MESSAGE_STICKER_REF_RE = re.compile(r"^sticker-(?P<sticker_id>.+?)--")
_MAX_STICKERS_PER_PACK = 200
_MAX_STICKER_BYTES = 5 * 1024 * 1024
_MAX_STICKER_PREVIEW_BYTES = 512 * 1024
_MAX_PACK_BYTES = 100 * 1024 * 1024
_RECENT_STICKERS_LIMIT = 50
# Bounded dedup window for ``op_batch_id``: a client only retries its current
# journal batch, so 100 recorded ids covers far more retries than any real
# flush sequence while keeping the state-row JSON small.
_OP_BATCH_HISTORY_LIMIT = 100
_PREVIEW_MAX_DIMENSION = 128
_PREVIEW_CACHE_MARKER = ".previews-v2"
_TELEGRAM_API_HOST = "api.telegram.org"
_DEFAULT_TELEGRAM_API_FALLBACK_IP = "149.154.167.220"
_TELEGRAM_API_FALLBACK_TTL_SECONDS = 10 * 60
# Packs preloaded for every HUB-IT user (approved list, verified via getStickerSet).
# Override with a comma-separated CHAT_DEFAULT_STICKER_PACKS env var.
_DEFAULT_STICKER_PACK_SHORT_NAMES: tuple[str, ...] = (
    "peach_goma",
    "HotCherry",
    "DonutTheDog",
    "fullduck",
    "X264WebmPack",
)


class TelegramStickerConfigurationError(RuntimeError):
    """Telegram Bot API is unavailable because its token is not configured."""


class TelegramStickerImportError(ValueError):
    """Telegram rejected the pack or returned an invalid sticker payload."""


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _applied_op_batch_ids(state) -> list[str]:
    """Parse the dedup history stored on the recents state row.

    Tolerant to absent/corrupt payloads: anything unreadable degrades to an
    empty list (the incoming batch then simply applies — the same behaviour
    as a request without ``op_batch_id``).
    """
    try:
        raw = json.loads(getattr(state, "applied_op_batch_ids", None) or "[]")
    except (TypeError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    return [value for value in (str(item or "").strip() for item in raw) if value]


def parse_telegram_sticker_pack_name(value: object) -> str:
    normalized = str(value or "").strip()
    match = _PACK_LINK_RE.fullmatch(normalized)
    if match is None:
        raise TelegramStickerImportError(
            "Укажите ссылку вида https://t.me/addstickers/PackName"
        )
    return match.group(1)


def default_sticker_pack_short_names() -> tuple[str, ...]:
    raw = str(os.getenv("CHAT_DEFAULT_STICKER_PACKS", "") or "").strip()
    if not raw:
        return _DEFAULT_STICKER_PACK_SHORT_NAMES
    names = tuple(
        name for name in (item.strip() for item in raw.split(",")) if name
    )
    return names or _DEFAULT_STICKER_PACK_SHORT_NAMES


def _sticker_format(payload: dict[str, Any]) -> tuple[str, str, str]:
    if bool(payload.get("is_animated")):
        return "animated", "application/x-tgsticker", ".tgs"
    if bool(payload.get("is_video")):
        return "video", "video/webm", ".webm"
    return "static", "image/webp", ".webp"


class TelegramStickerService:
    def __init__(
        self,
        *,
        storage_root: Path | None = None,
        token_getter: Callable[[], str] | None = None,
    ) -> None:
        self._storage_root_override = Path(storage_root) if storage_root is not None else None
        self._storage_data_dir = Path(hub_service.data_dir)
        if self._storage_root_override is not None:
            self._storage_root_override.mkdir(parents=True, exist_ok=True)
        elif not smb_enabled():
            media_root(self._storage_data_dir, "stickers").mkdir(parents=True, exist_ok=True)
        self._token_getter = token_getter or (lambda: str(os.getenv("TELEGRAM_BOT_TOKEN", "") or "").strip())
        self._import_locks: dict[str, asyncio.Lock] = {}
        self._telegram_fallback_until = 0.0
        # pack_id -> (pack dir mtime in ns, names of ``*.preview`` files inside).
        # Validated by the directory mtime on every lookup — see _pack_preview_names.
        self._pack_preview_snapshot_cache: dict[str, tuple[int, frozenset[str]]] = {}

    @property
    def _storage_root(self) -> Path:
        if self._storage_root_override is not None:
            return Path(self._storage_root_override)
        return media_root(self._storage_data_dir, "stickers")

    @_storage_root.setter
    def _storage_root(self, value: str | Path | None) -> None:
        self._storage_root_override = Path(value) if value is not None else None
        if self._storage_root_override is not None:
            self._storage_root_override.mkdir(parents=True, exist_ok=True)

    def _token(self) -> str:
        token = str(self._token_getter() or "").strip()
        if not token:
            raise TelegramStickerConfigurationError(
                "TELEGRAM_BOT_TOKEN не настроен — импорт наборов Telegram недоступен"
            )
        return token

    def _pack_file_url(self, sticker_id: str) -> str:
        return f"/api/v1/chat/stickers/{quote(str(sticker_id), safe='')}/file"

    def _pack_preview_url(self, sticker_id: str) -> str:
        return f"/api/v1/chat/stickers/{quote(str(sticker_id), safe='')}/preview"

    def _shared_pack_file_url(self, short_name: str, sticker_id: str) -> str:
        encoded_pack = quote(str(short_name), safe="")
        encoded_sticker = quote(str(sticker_id), safe="")
        return f"/api/v1/chat/sticker-packs/preview/{encoded_pack}/stickers/{encoded_sticker}/file"

    def _shared_pack_preview_url(self, short_name: str, sticker_id: str) -> str:
        encoded_pack = quote(str(short_name), safe="")
        encoded_sticker = quote(str(sticker_id), safe="")
        return f"/api/v1/chat/sticker-packs/preview/{encoded_pack}/stickers/{encoded_sticker}/preview"

    @staticmethod
    def _preview_storage_name(sticker_id: str) -> str:
        return f"{Path(str(sticker_id)).name}.preview"

    @staticmethod
    def _optimize_preview_bytes(content: bytes) -> bytes:
        try:
            with Image.open(BytesIO(content)) as image:
                image.thumbnail(
                    (_PREVIEW_MAX_DIMENSION, _PREVIEW_MAX_DIMENSION),
                    Image.Resampling.LANCZOS,
                )
                if image.mode not in {"RGB", "RGBA"}:
                    image = image.convert("RGBA" if "transparency" in image.info else "RGB")
                output = BytesIO()
                image.save(output, format="WEBP", quality=76, method=4)
                optimized = output.getvalue()
                return optimized or content
        except (OSError, ValueError, Image.DecompressionBombError):
            return content

    def _preview_path(self, *, pack_id: str, sticker_id: str) -> Path:
        return self._storage_root / Path(str(pack_id)).name / self._preview_storage_name(sticker_id)

    def _pack_preview_names(self, pack_id: str) -> frozenset[str]:
        """Names of the ``*.preview`` files present in the pack directory.

        Serializing the picker used to run one ``is_file`` stat per sticker per
        request (packs × stickers syscalls on every ``list_packs``). A pack
        directory is immutable between imports — a re-import stages a fresh
        directory and swaps it in by rename, manual cleanup adds/removes entries
        — and every such change updates the directory mtime, so the snapshot is
        cached and validated by a single directory ``stat`` per lookup; a full
        rescan happens only after the directory actually changed. Callers
        serialize many stickers of one pack at a time and are expected to
        memoize the result per request (one directory stat per pack per
        request, not per sticker). Even a stale snapshot cannot corrupt
        anything: the serving path re-checks the file and falls back to the
        original sticker bytes, and clients fall back to ``file_url`` whenever
        ``preview_url`` is null.
        """
        pack_dir = self._storage_root / Path(str(pack_id)).name
        try:
            dir_mtime_ns = pack_dir.stat().st_mtime_ns
        except OSError:
            return frozenset()
        cache_key = str(pack_id)
        cached = self._pack_preview_snapshot_cache.get(cache_key)
        if cached is not None and cached[0] == dir_mtime_ns:
            return cached[1]
        # The stat runs before the scan on purpose: a concurrent mutation
        # during the scan changes the mtime, so the next lookup detects the
        # mismatch and rescans — a mis-keyed snapshot can never stick.
        try:
            with os.scandir(pack_dir) as entries:
                names = frozenset(
                    entry.name
                    for entry in entries
                    if entry.name.endswith(".preview")
                )
        except OSError:
            return frozenset()
        self._pack_preview_snapshot_cache[cache_key] = (dir_mtime_ns, names)
        return names

    def _telegram_fallback_ip(self) -> str:
        value = str(
            os.getenv("TELEGRAM_BOT_API_FALLBACK_IP", _DEFAULT_TELEGRAM_API_FALLBACK_IP)
            or ""
        ).strip()
        if not value:
            return ""
        try:
            return str(ip_address(value))
        except ValueError:
            return ""

    async def _get_with_dns_fallback(
        self,
        client: httpx.AsyncClient,
        url: str,
        *,
        params: dict[str, str] | None = None,
    ) -> httpx.Response:
        fallback_ip = self._telegram_fallback_ip()
        if fallback_ip and time.monotonic() < self._telegram_fallback_until:
            return await self._get_via_telegram_fallback(
                client,
                url,
                fallback_ip=fallback_ip,
                params=params,
            )
        try:
            return await client.get(url, params=params)
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            if not fallback_ip:
                raise
            self._telegram_fallback_until = (
                time.monotonic() + _TELEGRAM_API_FALLBACK_TTL_SECONDS
            )
            logger.warning(
                "Telegram Bot API direct DNS connection failed; enabling TLS fallback for %ss error_type=%s",
                _TELEGRAM_API_FALLBACK_TTL_SECONDS,
                type(exc).__name__,
            )
            try:
                return await self._get_via_telegram_fallback(
                    client,
                    url,
                    fallback_ip=fallback_ip,
                    params=params,
                )
            except httpx.HTTPError:
                self._telegram_fallback_until = 0.0
                raise

    async def _get_via_telegram_fallback(
        self,
        client: httpx.AsyncClient,
        url: str,
        *,
        fallback_ip: str,
        params: dict[str, str] | None = None,
    ) -> httpx.Response:
        parsed = urlsplit(url)
        if parsed.hostname != _TELEGRAM_API_HOST:
            raise httpx.ConnectError("Telegram fallback rejected a non-Telegram host")
        fallback_host = f"[{fallback_ip}]" if ":" in fallback_ip else fallback_ip
        fallback_url = urlunsplit(
            (parsed.scheme, fallback_host, parsed.path, parsed.query, parsed.fragment)
        )
        return await client.get(
                fallback_url,
                params=params,
                headers={"Host": _TELEGRAM_API_HOST},
                extensions={"sni_hostname": _TELEGRAM_API_HOST},
            )

    def _serialize_packs(self, *, current_user_id: int) -> dict[str, Any]:
        with chat_read_session() as session:
            packs = list(
                session.execute(
                    select(ChatStickerPack)
                    .join(ChatUserStickerPack, ChatUserStickerPack.pack_id == ChatStickerPack.id)
                    .where(ChatUserStickerPack.user_id == int(current_user_id))
                    .order_by(ChatUserStickerPack.position.asc(), ChatUserStickerPack.added_at.asc())
                ).scalars()
            )
            pack_ids = [item.id for item in packs]
            stickers_by_pack: dict[str, list[dict[str, Any]]] = {pack_id: [] for pack_id in pack_ids}
            if pack_ids:
                stickers = list(
                    session.execute(
                        select(ChatSticker)
                        .where(ChatSticker.pack_id.in_(pack_ids))
                        .order_by(ChatSticker.pack_id.asc(), ChatSticker.sort_order.asc())
                    ).scalars()
                )
                # One preview snapshot lookup per pack per request — not one
                # filesystem stat per sticker (see _pack_preview_names).
                previews_by_pack: dict[str, frozenset[str]] = {}
                for sticker in stickers:
                    preview_names = previews_by_pack.get(sticker.pack_id)
                    if preview_names is None:
                        preview_names = self._pack_preview_names(sticker.pack_id)
                        previews_by_pack[sticker.pack_id] = preview_names
                    stickers_by_pack.setdefault(sticker.pack_id, []).append(
                        {
                            "id": sticker.id,
                            "emoji": sticker.emoji or "",
                            "format": sticker.format,
                            "mime_type": sticker.mime_type,
                            "file_size": int(sticker.file_size or 0),
                            "width": int(sticker.width) if sticker.width is not None else None,
                            "height": int(sticker.height) if sticker.height is not None else None,
                            "file_url": self._pack_file_url(sticker.id),
                            "preview_url": (
                                self._pack_preview_url(sticker.id)
                                if self._preview_storage_name(sticker.id) in preview_names
                                else None
                            ),
                        }
                    )
            return {
                "items": [
                    {
                        "id": pack.id,
                        "short_name": pack.short_name,
                        "title": pack.title,
                        "sticker_type": pack.sticker_type,
                        "is_added": True,
                        "stickers": stickers_by_pack.get(pack.id, []),
                    }
                    for pack in packs
                ]
            }

    def _ensure_default_packs(self, *, current_user_id: int) -> None:
        short_names = [name.lower() for name in default_sticker_pack_short_names()]
        if not short_names:
            return
        with chat_read_session() as session:
            rows = session.execute(
                select(ChatStickerPack.id, ChatUserStickerPack.id)
                .outerjoin(
                    ChatUserStickerPack,
                    and_(
                        ChatUserStickerPack.pack_id == ChatStickerPack.id,
                        ChatUserStickerPack.user_id == int(current_user_id),
                    ),
                )
                .where(func.lower(ChatStickerPack.short_name).in_(short_names))
            ).all()
        missing_pack_ids = [pack_id for pack_id, membership_id in rows if membership_id is None]
        if not missing_pack_ids:
            return
        with chat_write_session() as session:
            for pack_id in missing_pack_ids:
                pack = session.execute(
                    select(ChatStickerPack).where(ChatStickerPack.id == pack_id)
                ).scalar_one_or_none()
                if pack is None:
                    continue
                storage_names = list(
                    session.execute(
                        select(ChatSticker.storage_name).where(ChatSticker.pack_id == pack.id)
                    ).scalars()
                )
                if not self._pack_files_available(pack_id=pack.id, storage_names=storage_names):
                    continue
                if not self._pack_preview_cache_available(pack_id=pack.id):
                    continue
                installed = session.execute(
                    select(ChatUserStickerPack).where(
                        ChatUserStickerPack.user_id == int(current_user_id),
                        ChatUserStickerPack.pack_id == pack.id,
                    )
                ).scalar_one_or_none()
                if installed is None:
                    session.add(
                        ChatUserStickerPack(
                            user_id=int(current_user_id),
                            pack_id=pack.id,
                            added_at=utcnow(),
                        )
                    )

    def list_packs(self, *, current_user_id: int) -> dict[str, Any]:
        self._ensure_default_packs(current_user_id=int(current_user_id))
        return self._serialize_packs(current_user_id=int(current_user_id))

    def preview_pack(self, *, current_user_id: int, short_name: str) -> dict[str, Any]:
        normalized_short_name = parse_telegram_sticker_pack_name(short_name)
        with chat_read_session() as session:
            pack = session.execute(
                select(ChatStickerPack).where(ChatStickerPack.short_name == normalized_short_name)
            ).scalar_one_or_none()
            if pack is None:
                raise LookupError("Набор стикеров не найден")
            stickers = list(
                session.execute(
                    select(ChatSticker)
                    .where(ChatSticker.pack_id == pack.id)
                    .order_by(ChatSticker.sort_order.asc())
                ).scalars()
            )
            installed = session.execute(
                select(ChatUserStickerPack).where(
                    ChatUserStickerPack.user_id == int(current_user_id),
                    ChatUserStickerPack.pack_id == pack.id,
                )
            ).scalar_one_or_none()

        preview_names = self._pack_preview_names(pack.id)
        return {
            "id": pack.id,
            "short_name": pack.short_name,
            "title": pack.title,
            "sticker_type": pack.sticker_type,
            "is_added": installed is not None,
            "stickers": [
                {
                    "id": sticker.id,
                    "emoji": sticker.emoji or "",
                    "format": sticker.format,
                    "mime_type": sticker.mime_type,
                    "file_size": int(sticker.file_size or 0),
                    "width": int(sticker.width) if sticker.width is not None else None,
                    "height": int(sticker.height) if sticker.height is not None else None,
                    "file_url": self._shared_pack_file_url(pack.short_name, sticker.id),
                    "preview_url": (
                        self._shared_pack_preview_url(pack.short_name, sticker.id)
                        if self._preview_storage_name(sticker.id) in preview_names
                        else None
                    ),
                }
                for sticker in stickers
            ],
        }

    def _pack_files_available(self, *, pack_id: str, storage_names: list[str]) -> bool:
        if not storage_names:
            return False
        pack_dir = self._storage_root / str(pack_id)
        try:
            pending = {Path(storage_name).name for storage_name in storage_names}
            if not pending:
                return False
            with os.scandir(pack_dir) as entries:
                for entry in entries:
                    if entry.name in pending and entry.is_file(follow_symlinks=False) and entry.stat(follow_symlinks=False).st_size > 0:
                        pending.remove(entry.name)
                        if not pending:
                            return True
            return False
        except OSError:
            return False

    def _pack_preview_cache_available(self, *, pack_id: str) -> bool:
        marker = self._storage_root / Path(str(pack_id)).name / _PREVIEW_CACHE_MARKER
        try:
            return marker.is_file() and marker.stat().st_size > 0
        except OSError:
            return False

    def _add_cached_pack(self, *, current_user_id: int, short_name: str) -> bool:
        with chat_write_session() as session:
            pack = session.execute(
                select(ChatStickerPack).where(ChatStickerPack.short_name == short_name)
            ).scalar_one_or_none()
            if pack is None:
                return False
            storage_names = list(
                session.execute(
                    select(ChatSticker.storage_name).where(ChatSticker.pack_id == pack.id)
                ).scalars()
            )
            if not self._pack_files_available(pack_id=pack.id, storage_names=storage_names):
                return False
            if not self._pack_preview_cache_available(pack_id=pack.id):
                return False
            installed = session.execute(
                select(ChatUserStickerPack).where(
                    ChatUserStickerPack.user_id == int(current_user_id),
                    ChatUserStickerPack.pack_id == pack.id,
                )
            ).scalar_one_or_none()
            if installed is None:
                session.add(
                    ChatUserStickerPack(
                        user_id=int(current_user_id),
                        pack_id=pack.id,
                        added_at=utcnow(),
                    )
                )
            return True

    async def _telegram_json(
        self,
        client: httpx.AsyncClient,
        *,
        token: str,
        method: str,
        params: dict[str, str],
    ) -> Any:
        try:
            response = await self._get_with_dns_fallback(
                client,
                f"https://{_TELEGRAM_API_HOST}/bot{token}/{method}",
                params=params,
            )
        except httpx.HTTPError as exc:
            raise TelegramStickerImportError("Не удалось связаться с Telegram") from exc
        try:
            payload = response.json()
        except ValueError as exc:
            raise TelegramStickerImportError("Telegram вернул некорректный ответ") from exc
        if response.status_code != 200 or not bool(payload.get("ok")):
            description = str(payload.get("description") or "Telegram не нашёл этот набор").strip()
            raise TelegramStickerImportError(description[:240])
        return payload.get("result")

    async def _download_telegram_file(
        self,
        client: httpx.AsyncClient,
        *,
        token: str,
        file_id: str,
        max_bytes: int,
        file_label: str,
    ) -> bytes:
        file_meta = await self._telegram_json(
            client,
            token=token,
            method="getFile",
            params={"file_id": file_id},
        )
        file_path = str((file_meta or {}).get("file_path") or "").strip()
        if not file_path:
            raise TelegramStickerImportError(f"Telegram не вернул файл: {file_label}")
        try:
            response = await self._get_with_dns_fallback(
                client,
                f"https://{_TELEGRAM_API_HOST}/file/bot{token}/{quote(file_path, safe='/')}",
            )
        except httpx.HTTPError as exc:
            raise TelegramStickerImportError(f"Не удалось скачать {file_label} из Telegram") from exc
        if response.status_code != 200:
            raise TelegramStickerImportError(f"Telegram не разрешил скачать {file_label}")
        content = bytes(response.content or b"")
        if not content:
            raise TelegramStickerImportError(f"Telegram вернул пустой файл: {file_label}")
        if len(content) > max_bytes:
            raise TelegramStickerImportError(f"Файл превышает допустимый размер: {file_label}")
        return content

    async def _download_sticker(
        self,
        client: httpx.AsyncClient,
        *,
        token: str,
        sticker_payload: dict[str, Any],
        index: int,
        target_dir: Path,
        semaphore: asyncio.Semaphore,
    ) -> dict[str, Any]:
        async with semaphore:
            file_id = str(sticker_payload.get("file_id") or "").strip()
            file_unique_id = str(sticker_payload.get("file_unique_id") or "").strip()
            if not file_id or not file_unique_id:
                raise TelegramStickerImportError("В наборе найден стикер без идентификатора файла")
            content = await self._download_telegram_file(
                client,
                token=token,
                file_id=file_id,
                max_bytes=_MAX_STICKER_BYTES,
                file_label="стикер",
            )

            sticker_id = str(uuid4())
            sticker_format, mime_type, extension = _sticker_format(sticker_payload)
            storage_name = f"{sticker_id}{extension}"
            await asyncio.to_thread((target_dir / storage_name).write_bytes, content)

            thumbnail = sticker_payload.get("thumbnail") or {}
            thumbnail_file_id = str(thumbnail.get("file_id") or "").strip()
            if thumbnail_file_id:
                try:
                    preview_content = await self._download_telegram_file(
                        client,
                        token=token,
                        file_id=thumbnail_file_id,
                        max_bytes=_MAX_STICKER_PREVIEW_BYTES,
                        file_label="превью стикера",
                    )
                except TelegramStickerImportError:
                    preview_content = b""
                if preview_content:
                    preview_content = await asyncio.to_thread(
                        self._optimize_preview_bytes,
                        preview_content,
                    )
                    preview_path = target_dir / self._preview_storage_name(sticker_id)
                    await asyncio.to_thread(preview_path.write_bytes, preview_content)
            return {
                "id": sticker_id,
                "telegram_file_id": file_id,
                "telegram_file_unique_id": file_unique_id,
                "emoji": str(sticker_payload.get("emoji") or "").strip()[:64],
                "format": sticker_format,
                "mime_type": mime_type,
                "storage_name": storage_name,
                "file_size": len(content),
                "width": int(sticker_payload.get("width")) if sticker_payload.get("width") is not None else None,
                "height": int(sticker_payload.get("height")) if sticker_payload.get("height") is not None else None,
                "sort_order": int(index),
            }

    def _persist_imported_pack(
        self,
        *,
        current_user_id: int,
        pack_id: str,
        short_name: str,
        title: str,
        sticker_type: str,
        stickers: list[dict[str, Any]],
        staged_dir: Path,
    ) -> str:
        now = utcnow()
        target_dir: Path | None = None
        backup_dir: Path | None = None
        try:
            with chat_write_session() as session:
                existing = session.execute(
                    select(ChatStickerPack)
                    .where(ChatStickerPack.short_name == short_name)
                    .with_for_update()
                ).scalar_one_or_none()
                target_pack_id = existing.id if existing is not None else pack_id
                target_dir = self._storage_root / target_pack_id
                backup_dir = self._storage_root / f".backup-{target_pack_id}-{uuid4()}"
                if target_dir.exists():
                    target_dir.replace(backup_dir)
                staged_dir.replace(target_dir)

                if existing is None:
                    existing = ChatStickerPack(
                        id=target_pack_id,
                        short_name=short_name,
                        title=title[:255] or short_name,
                        sticker_type=sticker_type[:32] or "regular",
                        created_at=now,
                        updated_at=now,
                    )
                    session.add(existing)
                    # The chat session uses autoflush=False. Persist the parent
                    # before inserting stickers that reference it.
                    session.flush()
                else:
                    existing.title = title[:255] or short_name
                    existing.sticker_type = sticker_type[:32] or "regular"
                    existing.updated_at = now
                    for cached_sticker in session.execute(
                        select(ChatSticker).where(ChatSticker.pack_id == target_pack_id)
                    ).scalars():
                        session.delete(cached_sticker)
                    session.flush()

                for item in stickers:
                    session.add(
                        ChatSticker(
                            id=item["id"],
                            pack_id=target_pack_id,
                            telegram_file_id=item["telegram_file_id"],
                            telegram_file_unique_id=item["telegram_file_unique_id"],
                            emoji=item["emoji"],
                            format=item["format"],
                            mime_type=item["mime_type"],
                            storage_name=item["storage_name"],
                            file_size=int(item["file_size"]),
                            width=item.get("width"),
                            height=item.get("height"),
                            sort_order=int(item["sort_order"]),
                            created_at=now,
                        )
                    )
                installed = session.execute(
                    select(ChatUserStickerPack).where(
                        ChatUserStickerPack.user_id == int(current_user_id),
                        ChatUserStickerPack.pack_id == target_pack_id,
                    )
                ).scalar_one_or_none()
                if installed is None:
                    session.add(
                        ChatUserStickerPack(
                            user_id=int(current_user_id),
                            pack_id=target_pack_id,
                            added_at=now,
                        )
                    )
            if backup_dir.exists():
                shutil.rmtree(backup_dir, True)
            return target_pack_id
        except Exception:
            if target_dir is not None and target_dir.exists():
                shutil.rmtree(target_dir, True)
            if backup_dir is not None and backup_dir.exists() and target_dir is not None:
                backup_dir.replace(target_dir)
            raise

    async def import_pack(self, *, current_user_id: int, source: object) -> dict[str, Any]:
        short_name = parse_telegram_sticker_pack_name(source)
        lock = self._import_locks.setdefault(short_name.lower(), asyncio.Lock())
        async with lock:
            if await asyncio.to_thread(
                self._add_cached_pack,
                current_user_id=int(current_user_id),
                short_name=short_name,
            ):
                return await asyncio.to_thread(self._serialize_packs, current_user_id=int(current_user_id))

            token = self._token()
            timeout = httpx.Timeout(connect=8.0, read=30.0, write=15.0, pool=8.0)
            async with httpx.AsyncClient(
                timeout=timeout,
                follow_redirects=False,
            ) as client:
                pack_payload = await self._telegram_json(
                    client,
                    token=token,
                    method="getStickerSet",
                    params={"name": short_name},
                )
                telegram_stickers = list((pack_payload or {}).get("stickers") or [])[:_MAX_STICKERS_PER_PACK]
                if not telegram_stickers:
                    raise TelegramStickerImportError("В наборе Telegram нет доступных стикеров")

                pack_id = str(uuid4())
                temp_dir = self._storage_root / f".import-{pack_id}"
                await asyncio.to_thread(temp_dir.mkdir, parents=True, exist_ok=False)
                try:
                    semaphore = asyncio.Semaphore(6)
                    stickers = await asyncio.gather(*[
                        self._download_sticker(
                            client,
                            token=token,
                            sticker_payload=item,
                            index=index,
                            target_dir=temp_dir,
                            semaphore=semaphore,
                        )
                        for index, item in enumerate(telegram_stickers)
                    ])
                    await asyncio.to_thread(
                        (temp_dir / _PREVIEW_CACHE_MARKER).write_text,
                        "ready",
                        encoding="ascii",
                    )
                    if sum(int(item["file_size"]) for item in stickers) > _MAX_PACK_BYTES:
                        raise TelegramStickerImportError("Набор стикеров превышает допустимый размер")
                    try:
                        await asyncio.to_thread(
                            self._persist_imported_pack,
                            current_user_id=int(current_user_id),
                            pack_id=pack_id,
                            short_name=str((pack_payload or {}).get("name") or short_name).strip() or short_name,
                            title=str((pack_payload or {}).get("title") or short_name).strip() or short_name,
                            sticker_type=str((pack_payload or {}).get("sticker_type") or "regular").strip() or "regular",
                            stickers=stickers,
                            staged_dir=temp_dir,
                        )
                    except IntegrityError:
                        recovered = await asyncio.to_thread(
                            self._add_cached_pack,
                            current_user_id=int(current_user_id),
                            short_name=short_name,
                        )
                        if not recovered:
                            raise
                except Exception:
                    await asyncio.to_thread(shutil.rmtree, temp_dir, True)
                    raise
            return await asyncio.to_thread(self._serialize_packs, current_user_id=int(current_user_id))

    def remove_pack(self, *, current_user_id: int, pack_id: str) -> dict[str, Any]:
        normalized_pack_id = str(pack_id or "").strip()
        with chat_write_session() as session:
            installed = session.execute(
                select(ChatUserStickerPack).where(
                    ChatUserStickerPack.user_id == int(current_user_id),
                    ChatUserStickerPack.pack_id == normalized_pack_id,
                )
            ).scalar_one_or_none()
            if installed is None:
                raise LookupError("Набор стикеров не найден")
            # R23: default packs are shared baseline; without a dismissal flag the
            # next list_packs would silently reinstall them, so removal is refused.
            pack_short_name = session.execute(
                select(ChatStickerPack.short_name).where(ChatStickerPack.id == normalized_pack_id)
            ).scalar_one_or_none()
            default_short_names = {name.lower() for name in default_sticker_pack_short_names()}
            if pack_short_name is not None and str(pack_short_name).lower() in default_short_names:
                raise ValueError("Стандартный набор стикеров нельзя удалить")
            session.delete(installed)
        return {"ok": True}

    def _serialize_sticker(
        self,
        sticker: ChatSticker,
        pack: ChatStickerPack,
        *,
        preview_names: frozenset[str],
    ) -> dict[str, Any]:
        """Sticker dict for flat lists (favorites/recents); same shape as pack stickers
        plus ``pack_short_name`` so clients can label the source pack."""
        return {
            "id": sticker.id,
            "emoji": sticker.emoji or "",
            "format": sticker.format,
            "mime_type": sticker.mime_type,
            "file_size": int(sticker.file_size or 0),
            "width": int(sticker.width) if sticker.width is not None else None,
            "height": int(sticker.height) if sticker.height is not None else None,
            "pack_short_name": pack.short_name,
            "file_url": self._pack_file_url(sticker.id),
            "preview_url": (
                self._pack_preview_url(sticker.id)
                if self._preview_storage_name(sticker.id) in preview_names
                else None
            ),
        }

    def _serialize_sticker_list(self, rows) -> dict[str, Any]:
        # One preview snapshot lookup per pack per request — not one
        # filesystem stat per sticker (see _pack_preview_names).
        previews_by_pack: dict[str, frozenset[str]] = {}
        items = []
        for sticker, pack in rows:
            preview_names = previews_by_pack.get(sticker.pack_id)
            if preview_names is None:
                preview_names = self._pack_preview_names(sticker.pack_id)
                previews_by_pack[sticker.pack_id] = preview_names
            items.append(self._serialize_sticker(sticker, pack, preview_names=preview_names))
        return {"items": items}

    def search_installed_stickers(
        self, *, current_user_id: int, query: str, limit: int, offset: int,
    ) -> dict[str, Any]:
        with chat_read_session() as session:
            pack_ids = matching_installed_pack_ids(session, user_id=current_user_id, query=query)
            matching_tags = matching_installed_emoji_tags(session, user_id=current_user_id, query=query)
            rows = session.execute(installed_sticker_search_statement(
                user_id=current_user_id, query=query, matching_pack_ids=pack_ids, matching_tags=matching_tags,
                limit=limit, offset=offset,
            )).all()
        page = rows[:limit]
        titles = {pack.short_name: pack.title for _, pack in page}
        payload = self._serialize_sticker_list(page)
        for item in payload["items"]:
            item["pack_title"] = titles[item["pack_short_name"]]
        next_offset = offset + limit
        payload["next_offset"] = next_offset if len(rows) > limit and next_offset <= MAX_SEARCH_OFFSET else None
        return payload

    def list_favorite_stickers(self, *, current_user_id: int) -> dict[str, Any]:
        """Favorites reference the sticker, not pack membership: they survive
        ``remove_pack`` and still resolve because shared pack files are kept."""
        with chat_read_session() as session:
            rows = session.execute(
                select(ChatSticker, ChatStickerPack)
                .join(
                    ChatUserFavoriteSticker,
                    ChatUserFavoriteSticker.sticker_id == ChatSticker.id,
                )
                .join(ChatStickerPack, ChatStickerPack.id == ChatSticker.pack_id)
                .where(ChatUserFavoriteSticker.user_id == int(current_user_id))
                .order_by(
                    ChatUserFavoriteSticker.added_at.desc(),
                    ChatUserFavoriteSticker.id.desc(),
                )
            ).all()
            return self._serialize_sticker_list(rows)

    # ------------------------------------------------------------------
    # Uniform sticker entitlement (one policy for every code path: favorites
    # PUT/GET, recents PUT/GET, sticker file serving, preview serving, send).
    #
    # A user may reference a sticker when ANY of these legs holds:
    #   1. INSTALLED — the sticker's pack is installed for the user
    #      (``chat_user_sticker_packs`` row);
    #   2. FAVORITED — the sticker is already one of the user's favorites.
    #      A favorite is a user-attached entitlement: it survives pack
    #      uninstall and keeps metadata/file access (Telegram parity);
    #   3. RECEIVED — a copy of the sticker was sent into a conversation the
    #      user is an active member of (``send_sticker`` stores message
    #      copies named ``sticker-{sticker_id}--{pack_short_name}``).
    #
    # Everything else is "not found": bulk writes drop inaccessible ids
    # silently (same as unknown ids — never persisted, never echoed back),
    # single-sticker lookups answer LookupError/404. Sticker bytes themselves
    # are already reachable via the pack preview endpoints, so this policy
    # limits picker noise and unsolicited references, not raw bytes.
    # ------------------------------------------------------------------

    def _member_conversation_sticker_ids(self, session, *, user_id: int, sticker_ids) -> set[str]:
        """Leg 3: subset of ``sticker_ids`` whose message copy sits in a
        conversation where ``user_id`` is an active member."""
        wanted = {str(value).strip() for value in sticker_ids or [] if str(value or "").strip()}
        if not wanted:
            return set()
        patterns = [f"sticker-{sticker_id}--%" for sticker_id in wanted]
        file_names = session.execute(
            select(ChatMessageAttachment.file_name)
            .join(
                ChatMember,
                and_(
                    ChatMember.conversation_id == ChatMessageAttachment.conversation_id,
                    ChatMember.user_id == int(user_id),
                    ChatMember.left_at.is_(None),
                ),
            )
            # media_kind фильтр обязателен: имя файла обычного upload
            # контролируется пользователем, без фильтра crafted-имя
            # sticker-<id>--x.png подделывало бы leg-3 entitlement.
            .where(
                ChatMessageAttachment.media_kind == "sticker",
                or_(*(ChatMessageAttachment.file_name.like(pattern) for pattern in patterns)),
            )
            .distinct()
        ).scalars()
        # Extract the real sticker id from each matched file name and keep only
        # requested ids: a LIKE wildcard in user input cannot widen the grant.
        found: set[str] = set()
        for file_name in file_names:
            match = _MESSAGE_STICKER_REF_RE.match(str(file_name or ""))
            if match is None:
                continue
            sticker_id = str(match.group("sticker_id") or "").strip()
            if sticker_id in wanted:
                found.add(sticker_id)
        return found

    def _accessible_sticker_ids(self, session, *, user_id: int, sticker_ids) -> set[str]:
        """Subset of ``sticker_ids`` the user may reference under the uniform
        entitlement (installed pack OR own favorite OR member-conversation
        copy). Short-circuits per leg so picker traffic usually runs 1 query."""
        wanted = {str(value).strip() for value in sticker_ids or [] if str(value or "").strip()}
        if not wanted:
            return set()
        accessible: set[str] = set()
        # Leg 1 — installed pack.
        accessible.update(
            session.execute(
                select(ChatSticker.id)
                .join(ChatUserStickerPack, ChatUserStickerPack.pack_id == ChatSticker.pack_id)
                .where(
                    ChatUserStickerPack.user_id == int(user_id),
                    ChatSticker.id.in_(wanted),
                )
            ).scalars()
        )
        remaining = wanted - accessible
        if remaining:
            # Leg 2 — already favorited by the user.
            accessible.update(
                session.execute(
                    select(ChatUserFavoriteSticker.sticker_id).where(
                        ChatUserFavoriteSticker.user_id == int(user_id),
                        ChatUserFavoriteSticker.sticker_id.in_(remaining),
                    )
                ).scalars()
            )
            remaining = wanted - accessible
        if remaining:
            # Leg 3 — received copy in a member conversation.
            accessible.update(
                self._member_conversation_sticker_ids(
                    session,
                    user_id=int(user_id),
                    sticker_ids=remaining,
                )
            )
        return accessible & wanted

    def _user_can_reference_sticker(self, session, *, user_id: int, sticker_id: str) -> bool:
        """Uniform entitlement for one sticker — see the policy block above."""
        normalized = str(sticker_id or "").strip()
        if not normalized:
            return False
        return normalized in self._accessible_sticker_ids(
            session,
            user_id=int(user_id),
            sticker_ids=[normalized],
        )

    def add_favorite_sticker(self, *, current_user_id: int, sticker_id: str) -> dict[str, Any]:
        normalized_sticker_id = str(sticker_id or "").strip()
        try:
            with chat_write_session() as session:
                row = session.execute(
                    select(ChatSticker, ChatStickerPack)
                    .join(ChatStickerPack, ChatStickerPack.id == ChatSticker.pack_id)
                    .where(ChatSticker.id == normalized_sticker_id)
                ).first()
                if row is None or not self._user_can_reference_sticker(
                    session,
                    user_id=int(current_user_id),
                    sticker_id=row[0].id,
                ):
                    raise LookupError("Стикер не найден")
                sticker, _pack = row
                existing = session.execute(
                    select(ChatUserFavoriteSticker).where(
                        ChatUserFavoriteSticker.user_id == int(current_user_id),
                        ChatUserFavoriteSticker.sticker_id == sticker.id,
                    )
                ).scalar_one_or_none()
                if existing is None:
                    session.add(
                        ChatUserFavoriteSticker(
                            user_id=int(current_user_id),
                            sticker_id=sticker.id,
                            added_at=utcnow(),
                        )
                    )
        except IntegrityError:
            # A parallel request won the race; the unique constraint kept one row.
            pass
        return self.list_favorite_stickers(current_user_id=int(current_user_id))

    def remove_favorite_sticker(self, *, current_user_id: int, sticker_id: str) -> dict[str, Any]:
        normalized_sticker_id = str(sticker_id or "").strip()
        with chat_write_session() as session:
            existing = session.execute(
                select(ChatUserFavoriteSticker).where(
                    ChatUserFavoriteSticker.user_id == int(current_user_id),
                    ChatUserFavoriteSticker.sticker_id == normalized_sticker_id,
                )
            ).scalar_one_or_none()
            if existing is not None:
                session.delete(existing)
        return self.list_favorite_stickers(current_user_id=int(current_user_id))

    def list_recent_stickers(self, *, current_user_id: int) -> dict[str, Any]:
        """Return ``{"items", "version"}``.

        ``version`` is the per-user sync counter from
        ``chat_user_recent_sticker_state`` (0 when the user never synced).

        Entries the user can no longer reference (pack uninstalled AND not
        favorited AND no member-conversation copy) are filtered out — unlike
        favorites, a recents row is not an entitlement, so a dead entry must
        not leak metadata or file URLs. The rows stay in the table: if access
        is regained (reinstall/favorite/receive) they reappear in place.
        """
        with chat_read_session() as session:
            rows = session.execute(
                select(ChatSticker, ChatStickerPack)
                .join(
                    ChatUserRecentSticker,
                    ChatUserRecentSticker.sticker_id == ChatSticker.id,
                )
                .join(ChatStickerPack, ChatStickerPack.id == ChatSticker.pack_id)
                .where(ChatUserRecentSticker.user_id == int(current_user_id))
                .order_by(
                    ChatUserRecentSticker.position.asc(),
                    ChatUserRecentSticker.id.asc(),
                )
            ).all()
            accessible_ids = self._accessible_sticker_ids(
                session,
                user_id=int(current_user_id),
                sticker_ids=[sticker.id for sticker, _pack in rows],
            )
            version = session.execute(
                select(ChatUserRecentStickerState.version).where(
                    ChatUserRecentStickerState.user_id == int(current_user_id)
                )
            ).scalar_one_or_none()
            # One preview snapshot lookup per pack per request — not one
            # filesystem stat per sticker (see _pack_preview_names).
            previews_by_pack: dict[str, frozenset[str]] = {}
            items = []
            for sticker, pack in rows:
                if sticker.id not in accessible_ids:
                    continue
                preview_names = previews_by_pack.get(sticker.pack_id)
                if preview_names is None:
                    preview_names = self._pack_preview_names(sticker.pack_id)
                    previews_by_pack[sticker.pack_id] = preview_names
                items.append(self._serialize_sticker(sticker, pack, preview_names=preview_names))
            return {
                "items": items,
                "version": int(version or 0),
            }

    def replace_recent_stickers(
        self,
        *,
        current_user_id: int,
        sticker_ids=None,
        base_version=None,
        clear: bool = False,
        ops=None,
        op_batch_id=None,
    ) -> dict[str, Any]:
        """Versioned op-based sync of the recents rail.

        Contract (see also ``ChatUserRecentStickerState``):

        * ``ops`` — ordered delta ops ``{op, sticker_id}`` applied
          sequentially over the CURRENT server rail: ``bump`` moves the id to
          the front, ``remove`` deletes it, ``clear`` truncates the rail.
          Ops are idempotent and commute under the per-user row lock, so a
          stale ``base_version`` never rejects them — and because a delta
          only names stickers the device actually acted on, a stale list can
          no longer resurrect entries another device cleared or removed
          (a ``bump`` of a cleared id is legitimate: the device genuinely
          re-sent it).
        * ``op_batch_id`` — optional per-batch idempotency key. A client
          flush keeps one id across retries; when the response is lost after
          the write committed, the retry carries the SAME batch id and the
          server answers with the current ``{items, version}`` WITHOUT
          reapplying the delta — a re-sent ``bump`` can no longer resurrect
          what another device removed while the response was in flight, and
          a re-sent ``clear`` cannot wipe ids added since. Applied ids are
          recorded (bounded history, ``_OP_BATCH_HISTORY_LIMIT``)
          atomically under the same ``FOR UPDATE`` row lock on the first
          successful apply — a history rather than a single last id because
          the replayed batch is not necessarily the most recent write:
          another device's batch may have committed in between. Requests
          without it (older clients) apply normally and leave the recorded
          ids untouched.
        * ``clear=True`` — with ``ops``: an implicit leading ``clear`` op;
          without ``ops`` (legacy list push): the rail is replaced by exactly
          ``sticker_ids`` (``[]`` empties it).
        * ``sticker_ids`` (legacy "bump-head" merge, used by the version-0
          local migration) — the client's ordered ids become the FRONT of the
          list; server entries absent from the payload are KEPT appended in
          their current order, then the result is truncated to
          ``_RECENT_STICKERS_LIMIT``. Ignored when ``ops`` is non-empty;
          an empty legacy payload without ``clear`` is a no-op for content.
        * ``base_version`` is advisory: a mismatch does not reject the write
          — the server still applies the ops/merge and bumps ``version``.
          Clients may send the last seen ``version`` to detect that another
          device synced in between and reconcile from the response.
        * Every successful PUT bumps ``version`` by exactly 1; the per-user
          state row is created lazily and locked ``FOR UPDATE`` for the
          duration of the write so concurrent PUTs serialize. An idempotent
          batch replay does NOT bump ``version``.
        * Sticker ids the user cannot reference under the uniform entitlement
          are silently dropped, same as unknown ids.
        """
        deduped: list[str] = []
        seen: set[str] = set()
        for raw in list(sticker_ids or []):
            value = str(raw or "").strip()
            if not value or value in seen:
                continue
            seen.add(value)
            deduped.append(value)
            if len(deduped) >= _RECENT_STICKERS_LIMIT:
                break
        normalized_ops: list[tuple[str, str | None]] = []
        for entry in list(ops or []):
            kind = str((entry or {}).get("op") or "").strip()
            sticker_id = str((entry or {}).get("sticker_id") or "").strip()
            if kind == "clear":
                normalized_ops.append(("clear", None))
            elif kind in ("bump", "remove") and sticker_id:
                normalized_ops.append((kind, sticker_id))
        has_ops = bool(normalized_ops)
        normalized_batch_id = str(op_batch_id or "").strip() or None
        now = utcnow()
        with chat_write_session() as session:
            # Lock the per-user state row for the whole read-merge-write cycle:
            # concurrent PUTs then apply one after another instead of both
            # reading the same base list.
            def _state_for_update():
                return session.execute(
                    select(ChatUserRecentStickerState)
                    .where(ChatUserRecentStickerState.user_id == int(current_user_id))
                    .with_for_update()
                ).scalar_one_or_none()

            state = _state_for_update()
            if state is None:
                try:
                    # Core INSERT (no ORM pending object): if a concurrent
                    # first-PUT wins the PK race, the savepoint rollback leaves
                    # nothing to re-raise at commit.
                    with session.begin_nested():
                        session.execute(
                            insert(ChatUserRecentStickerState).values(
                                user_id=int(current_user_id),
                                version=0,
                                updated_at=now,
                            )
                        )
                except IntegrityError:
                    pass
                # Re-read under FOR UPDATE either way: our own row, or the
                # competitor's once its transaction commits.
                state = _state_for_update()
            # Idempotent replay: the SAME batch already committed (its response
            # was lost on the wire). Reapplying its ops would resurrect what a
            # later write has legitimately changed — return the current state
            # untouched instead. The check sits under the FOR UPDATE lock, so
            # a replay racing the original commit sees the recorded id, never
            # a half-applied batch.
            batch_replay = bool(
                normalized_batch_id
                and state is not None
                and normalized_batch_id in _applied_op_batch_ids(state)
            )
            if batch_replay:
                logger.debug(
                    "chat recents op batch replay user_id=%s batch_id=%s — returning current state",
                    int(current_user_id),
                    normalized_batch_id,
                )
            else:
                if base_version is not None and state is not None and int(base_version) != int(state.version or 0):
                    logger.debug(
                        "chat recents base_version mismatch user_id=%s base=%s current=%s — merging anyway",
                        int(current_user_id),
                        base_version,
                        int(state.version or 0),
                    )
                bump_ids = [sid for kind, sid in normalized_ops if kind == "bump"]
                accessible_ids = self._accessible_sticker_ids(
                    session,
                    user_id=int(current_user_id),
                    sticker_ids=deduped + bump_ids,
                )
                if has_ops:
                    existing_rows = list(
                        session.execute(
                            select(ChatUserRecentSticker)
                            .where(ChatUserRecentSticker.user_id == int(current_user_id))
                            .order_by(
                                ChatUserRecentSticker.position.asc(),
                                ChatUserRecentSticker.id.asc(),
                            )
                        ).scalars()
                    )
                    rail = [row.sticker_id for row in existing_rows]
                    if clear:
                        # The flag is an implicit leading clear op — the explicit
                        # ops then replay in order on top of the emptied rail.
                        rail = []
                    for kind, sticker_id in normalized_ops:
                        if kind == "clear":
                            rail = []
                        elif kind == "remove":
                            rail = [item for item in rail if item != sticker_id]
                        elif sticker_id in accessible_ids:
                            rail = [sticker_id] + [item for item in rail if item != sticker_id]
                    merged_ids = rail
                else:
                    client_front = [value for value in deduped if value in accessible_ids]
                    if clear:
                        merged_ids = client_front
                    else:
                        existing_rows = list(
                            session.execute(
                                select(ChatUserRecentSticker)
                                .where(ChatUserRecentSticker.user_id == int(current_user_id))
                                .order_by(
                                    ChatUserRecentSticker.position.asc(),
                                    ChatUserRecentSticker.id.asc(),
                                )
                            ).scalars()
                        )
                        front_set = set(client_front)
                        merged_ids = client_front + [
                            row.sticker_id for row in existing_rows if row.sticker_id not in front_set
                        ]
                merged_ids = merged_ids[:_RECENT_STICKERS_LIMIT]
                # Bulk delete now: the chat session defers ORM deletes to flush time,
                # so session.delete() would insert the new rows before removing the old
                # ones and trip the (user_id, sticker_id) unique constraint.
                session.execute(
                    delete(ChatUserRecentSticker).where(
                        ChatUserRecentSticker.user_id == int(current_user_id)
                    )
                )
                for position, sticker_id in enumerate(merged_ids):
                    session.add(
                        ChatUserRecentSticker(
                            user_id=int(current_user_id),
                            sticker_id=sticker_id,
                            position=position,
                            updated_at=now,
                        )
                    )
                if state is not None:
                    state.version = int(state.version or 0) + 1
                    state.updated_at = now
                    if normalized_batch_id:
                        applied = _applied_op_batch_ids(state)
                        applied.append(normalized_batch_id)
                        state.applied_op_batch_ids = json.dumps(
                            applied[-_OP_BATCH_HISTORY_LIMIT:]
                        )
        return self.list_recent_stickers(current_user_id=int(current_user_id))

    def reorder_sticker_packs(self, *, current_user_id: int, pack_ids) -> dict[str, Any]:
        """Set picker order: listed packs first in the given order, the rest keep
        their relative order after. Unknown (not installed) pack ids are rejected."""
        deduped: list[str] = []
        seen: set[str] = set()
        for raw in list(pack_ids or []):
            value = str(raw or "").strip()
            if not value or value in seen:
                continue
            seen.add(value)
            deduped.append(value)
        with chat_write_session() as session:
            installed = list(
                session.execute(
                    select(ChatUserStickerPack)
                    .where(ChatUserStickerPack.user_id == int(current_user_id))
                    .order_by(
                        ChatUserStickerPack.position.asc(),
                        ChatUserStickerPack.added_at.asc(),
                    )
                ).scalars()
            )
            installed_by_pack_id = {row.pack_id: row for row in installed}
            unknown = [pack_id for pack_id in deduped if pack_id not in installed_by_pack_id]
            if unknown:
                raise ValueError("Набор стикеров не найден")
            ordered = [installed_by_pack_id[pack_id] for pack_id in deduped]
            ordered.extend(row for row in installed if row.pack_id not in seen)
            for position, row in enumerate(ordered):
                row.position = position
        return self._serialize_packs(current_user_id=int(current_user_id))

    def _resolve_sticker_file_payload(self, payload: dict[str, Any]) -> dict[str, Any]:
        root = self._storage_root.resolve()
        path = (
            root
            / Path(str(payload["pack_id"])).name
            / Path(str(payload["storage_name"])).name
        ).resolve()
        try:
            path.relative_to(root)
        except ValueError as exc:
            raise ValueError("Некорректный путь стикера") from exc
        if not path.exists() or not path.is_file():
            raise LookupError("Файл стикера не найден")
        return {**payload, "path": str(path)}

    def _accessible_sticker(self, session, *, user_id: int, sticker_id: str):
        """(sticker, pack) under the uniform entitlement — installed pack OR
        user's favorite OR a copy in a member conversation; ``None`` otherwise.

        The first query resolves legs 1–2 in one shot (the common picker case);
        leg 3 runs only on a miss."""
        normalized_sticker_id = str(sticker_id or "").strip()
        row = session.execute(
            select(ChatSticker, ChatStickerPack)
            .join(ChatStickerPack, ChatStickerPack.id == ChatSticker.pack_id)
            .outerjoin(
                ChatUserStickerPack,
                and_(
                    ChatUserStickerPack.pack_id == ChatStickerPack.id,
                    ChatUserStickerPack.user_id == int(user_id),
                ),
            )
            .outerjoin(
                ChatUserFavoriteSticker,
                and_(
                    ChatUserFavoriteSticker.sticker_id == ChatSticker.id,
                    ChatUserFavoriteSticker.user_id == int(user_id),
                ),
            )
            .where(
                ChatSticker.id == normalized_sticker_id,
                or_(
                    ChatUserStickerPack.id.is_not(None),
                    ChatUserFavoriteSticker.id.is_not(None),
                ),
            )
        ).first()
        if row is not None:
            return row
        if not self._member_conversation_sticker_ids(
            session,
            user_id=int(user_id),
            sticker_ids=[normalized_sticker_id],
        ):
            return None
        return session.execute(
            select(ChatSticker, ChatStickerPack)
            .join(ChatStickerPack, ChatStickerPack.id == ChatSticker.pack_id)
            .where(ChatSticker.id == normalized_sticker_id)
        ).first()

    def get_sticker_file(self, *, current_user_id: int, sticker_id: str) -> dict[str, Any]:
        with chat_read_session() as session:
            row = self._accessible_sticker(
                session,
                user_id=int(current_user_id),
                sticker_id=sticker_id,
            )
            if row is None:
                raise LookupError("Стикер не найден")
            sticker, pack = row
            payload = {
                "pack_id": pack.id,
                "storage_name": sticker.storage_name,
                "mime_type": sticker.mime_type,
                "file_name": sticker.storage_name,
            }
        return self._resolve_sticker_file_payload(payload)

    def get_pack_sticker_file(self, *, short_name: str, sticker_id: str) -> dict[str, Any]:
        normalized_short_name = parse_telegram_sticker_pack_name(short_name)
        normalized_sticker_id = str(sticker_id or "").strip()
        with chat_read_session() as session:
            row = session.execute(
                select(ChatSticker, ChatStickerPack)
                .join(ChatStickerPack, ChatStickerPack.id == ChatSticker.pack_id)
                .where(
                    ChatSticker.id == normalized_sticker_id,
                    ChatStickerPack.short_name == normalized_short_name,
                )
            ).first()
            if row is None:
                raise LookupError("Стикер не найден")
            sticker, pack = row
            payload = {
                "pack_id": pack.id,
                "storage_name": sticker.storage_name,
                "mime_type": sticker.mime_type,
                "file_name": sticker.storage_name,
            }
        return self._resolve_sticker_file_payload(payload)

    @staticmethod
    def _preview_mime_type(path: Path) -> str:
        try:
            with path.open("rb") as stream:
                header = stream.read(12)
        except OSError:
            return "application/octet-stream"
        if header.startswith(b"\xff\xd8\xff"):
            return "image/jpeg"
        if header.startswith(b"\x89PNG\r\n\x1a\n"):
            return "image/png"
        if header[:4] == b"RIFF" and header[8:12] == b"WEBP":
            return "image/webp"
        return "application/octet-stream"

    def find_legacy_message_attachment_preview(
        self,
        *,
        session,
        source_path: Path,
        file_name: str,
        mime_type: str,
        file_size: int,
    ) -> dict[str, Any] | None:
        match = _LEGACY_MESSAGE_STICKER_RE.fullmatch(Path(str(file_name or "")).name)
        if match is None or not source_path.is_file():
            return None
        statement = (
            select(ChatSticker, ChatStickerPack)
            .join(ChatStickerPack, ChatStickerPack.id == ChatSticker.pack_id)
            .where(ChatStickerPack.short_name == match.group("pack_short_name"))
        )
        normalized_mime = str(mime_type or "").strip().lower()
        if normalized_mime:
            statement = statement.where(ChatSticker.mime_type == normalized_mime)
        expected_size = max(0, int(file_size or 0))
        if expected_size:
            statement = statement.where(ChatSticker.file_size == expected_size)
        for sticker, pack in session.execute(statement).all():
            original_path = self._storage_root / Path(pack.id).name / Path(sticker.storage_name).name
            preview_path = self._preview_path(pack_id=pack.id, sticker_id=sticker.id)
            try:
                if (
                    original_path.is_file()
                    and preview_path.is_file()
                    and filecmp.cmp(source_path, original_path, shallow=False)
                ):
                    return {
                        "path": str(preview_path),
                        "file_name": preview_path.name,
                        "mime_type": self._preview_mime_type(preview_path),
                    }
            except OSError:
                continue
        return None

    def get_sticker_preview(self, *, current_user_id: int, sticker_id: str) -> dict[str, Any]:
        original = self.get_sticker_file(
            current_user_id=int(current_user_id),
            sticker_id=sticker_id,
        )
        original_path = Path(original["path"])
        preview_path = original_path.parent / self._preview_storage_name(sticker_id)
        if not preview_path.is_file():
            return original
        return {
            **original,
            "path": str(preview_path),
            "file_name": preview_path.name,
            "mime_type": self._preview_mime_type(preview_path),
        }

    def get_pack_sticker_preview(self, *, short_name: str, sticker_id: str) -> dict[str, Any]:
        original = self.get_pack_sticker_file(
            short_name=short_name,
            sticker_id=sticker_id,
        )
        original_path = Path(original["path"])
        preview_path = original_path.parent / self._preview_storage_name(sticker_id)
        if not preview_path.is_file():
            return original
        return {
            **original,
            "path": str(preview_path),
            "file_name": preview_path.name,
            "mime_type": self._preview_mime_type(preview_path),
        }

    def send_sticker(
        self,
        *,
        chat_service,
        current_user_id: int,
        conversation_id: str,
        sticker_id: str,
        client_message_id: str | None = None,
        reply_to_message_id: str | None = None,
        defer_push_notifications: bool = False,
    ) -> dict[str, Any]:
        chat_service._ensure_available()
        with chat_read_session() as session:
            conversation = chat_service._require_membership(
                session=session,
                conversation_id=conversation_id,
                current_user_id=int(current_user_id),
            )
            from backend.chat.chat_group_settings import enforce_group_posting_policy

            enforce_group_posting_policy(session, conversation, int(current_user_id))
            row = self._accessible_sticker(
                session,
                user_id=int(current_user_id),
                sticker_id=sticker_id,
            )
            if row is None:
                raise LookupError("Стикер не найден в ваших наборах")
            sticker, pack = row
            normalized_conversation_id = conversation.id
            sticker_snapshot = {
                "id": sticker.id,
                "pack_id": pack.id,
                "pack_short_name": pack.short_name,
                "emoji": sticker.emoji or "",
                "mime_type": sticker.mime_type,
                "storage_name": sticker.storage_name,
                "file_size": int(sticker.file_size or 0),
                "width": sticker.width,
                "height": sticker.height,
            }

        source_root = self._storage_root.resolve()
        source_path = (
            source_root
            / sticker_snapshot["pack_id"]
            / Path(sticker_snapshot["storage_name"]).name
        ).resolve()
        try:
            source_path.relative_to(source_root)
        except ValueError as exc:
            raise ValueError("Некорректный путь стикера") from exc
        if not source_path.exists() or not source_path.is_file():
            raise LookupError("Файл стикера не найден")

        attachment_id = str(uuid4())
        extension = source_path.suffix.lower() or ".bin"
        file_name = (
            f"sticker-{sticker_snapshot['id']}--"
            f"{sticker_snapshot['pack_short_name']}{extension}"
        )
        storage_name = f"{attachment_id}_{file_name}"
        conversation_dir = chat_service._attachments_root / normalized_conversation_id
        conversation_dir.mkdir(parents=True, exist_ok=True)
        target_path = (conversation_dir / storage_name).resolve()
        try:
            target_path.relative_to(chat_service._attachments_root.resolve())
        except ValueError as exc:
            raise ValueError("Некорректный путь вложения") from exc
        copy_media(source_path, target_path)
        prepared = [{
            "attachment_id": attachment_id,
            "storage_name": storage_name,
            "file_name": file_name,
            "mime_type": sticker_snapshot["mime_type"],
            "media_kind": "sticker",
            "file_size": sticker_snapshot["file_size"],
            "width": sticker_snapshot["width"],
            "height": sticker_snapshot["height"],
            "duration_seconds": None,
            "sticker_emoji": sticker_snapshot["emoji"],
            "path": target_path,
        }]
        try:
            persisted = chat_service._file_message_persistence.persist_file_message(
                current_user_id=int(current_user_id),
                conversation_id=normalized_conversation_id,
                body="",
                prepared=prepared,
                client_message_id=client_message_id,
                reply_to_message_id=reply_to_message_id,
            )
            chat_service._set_request_meta(conversation_kind=persisted.conversation_kind)
        except FileMessageCommittedError:
            # The committed message owns the sticker copy; deleting it would
            # leave the committed attachment dead (DCHAT-05).
            raise
        except Exception:
            target_path.unlink(missing_ok=True)
            raise
        if persisted.dedup_hit:
            # The deterministic message already owns its sticker copy; drop
            # this retry's duplicate file.
            target_path.unlink(missing_ok=True)
            return persisted.payload
        chat_service._postprocess_file_message(
            current_user_id=int(current_user_id),
            payload=persisted.payload,
            prepared=prepared,
            body="",
            defer_push_notifications=defer_push_notifications,
        )
        return persisted.payload


telegram_sticker_service = TelegramStickerService()
