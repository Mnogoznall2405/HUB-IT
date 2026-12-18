"""Chat media storage location and safe network publish helpers."""
from __future__ import annotations

import os
import shutil
import stat
import threading
import time
from pathlib import Path, PureWindowsPath
from uuid import uuid4

from backend.services import hubit_storage


class ChatMediaUnavailable(RuntimeError):
    def __init__(self):
        super().__init__("Chat media storage unavailable")


_READY_TTL_SEC = 10.0
_READY_MAX_KEYS = 8
_READY_LOCK = threading.Lock()
_READY_AT_BY_ROOT: dict[str, float] = {}
_MEDIA_AREAS = ("attachments", "stickers", "previews")


def smb_enabled() -> bool:
    return os.getenv("CHAT_MEDIA_STORAGE", "local").strip().lower() == "smb"


def _validated_remote_chat() -> PureWindowsPath:
    unc = hubit_storage.storage_unc()
    base = PureWindowsPath(unc)
    unc_text = str(unc or "").replace("/", "\\")
    share_name = str(base.drive or "").rstrip("\\").split("\\")[-1].lower()
    invalid = (
        not hubit_storage.is_configured()
        or not unc_text.startswith("\\\\")
        or unc_text.startswith(("\\\\?\\", "\\\\.\\"))
        or not base.is_absolute()
        or ".." in base.parts
        or any(":" in part or part in {"", ".", ".."} for part in base.parts[1:])
        or base.name.lower() == "users"
        or share_name == "users"
    )
    if invalid:
        raise ChatMediaUnavailable()
    remote = base / "chat"
    users_raw = os.getenv("MY_FILES_STORAGE_DIR", "").strip() or str(base / "users")
    users_text = users_raw.replace("/", "\\")
    users = PureWindowsPath(users_raw)
    users_invalid = (
        not users.is_absolute()
        or users_text.startswith(("\\\\?\\", "\\\\.\\"))
        or ".." in users.parts
        or any(":" in part or part in {"", ".", ".."} for part in users.parts[1:])
    )
    if users_invalid or remote.is_relative_to(users) or users.is_relative_to(remote):
        raise ChatMediaUnavailable()
    return remote


def smb_chat_root() -> Path:
    """Validate SMB configuration and connect, without checking migration readiness."""
    try:
        remote = _validated_remote_chat()
        hubit_storage.ensure_connected(str(remote))
        return Path(str(remote))
    except (OSError, hubit_storage.HubitStorageError) as exc:
        raise ChatMediaUnavailable() from exc


def is_smb_media_os_error(exc: BaseException) -> bool:
    """True only for path-bearing OS errors underneath the configured chat share."""
    if not smb_enabled() or not isinstance(exc, OSError):
        return False
    if isinstance(exc, PermissionError) and exc.errno is None:
        return False
    try:
        remote_text = str(_validated_remote_chat()).replace("/", "\\").rstrip("\\").casefold()
    except ChatMediaUnavailable:
        return False
    for value in (getattr(exc, "filename", None), getattr(exc, "filename2", None)):
        if not value:
            continue
        text = str(value).replace("/", "\\").rstrip("\\").casefold()
        if text == remote_text or text.startswith(remote_text + "\\"):
            return True
    return False


def _has_reparse_point(st: os.stat_result) -> bool:
    attributes = int(getattr(st, "st_file_attributes", 0) or 0)
    return bool(attributes & int(getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0) or 0))


def _require_plain_directory(path: Path) -> None:
    st = path.lstat()
    if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode) or _has_reparse_point(st):
        raise ChatMediaUnavailable()


def _require_plain_file(path: Path) -> None:
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode) or _has_reparse_point(st):
        raise ChatMediaUnavailable()


def _ready_root(root: Path) -> None:
    key = str(root).casefold()
    now = time.monotonic()
    with _READY_LOCK:
        ready_at = _READY_AT_BY_ROOT.get(key)
        if ready_at is not None and now - ready_at < _READY_TTL_SEC:
            return
    _require_plain_directory(root)
    _require_plain_file(root / ".chat-media-v1")
    for area in _MEDIA_AREAS:
        _require_plain_directory(root / area)
    with _READY_LOCK:
        if len(_READY_AT_BY_ROOT) >= _READY_MAX_KEYS:
            _READY_AT_BY_ROOT.clear()
        _READY_AT_BY_ROOT[key] = now


def reset_media_readiness_for_tests() -> None:
    with _READY_LOCK:
        _READY_AT_BY_ROOT.clear()


def media_root(data_dir: str | Path, area: str) -> Path:
    folders = {
        "attachments": "chat_message_attachments",
        "stickers": "chat_sticker_packs",
        "previews": "chat_attachment_previews",
    }
    local = Path(data_dir) / folders[area]
    mode = os.getenv("CHAT_MEDIA_STORAGE", "local").strip().lower()
    if mode == "local":
        return local
    if mode != "smb":
        raise ChatMediaUnavailable()
    try:
        root = smb_chat_root()
        _ready_root(root)
        return root / area
    except (OSError, hubit_storage.HubitStorageError) as exc:
        raise ChatMediaUnavailable() from exc


def ensure_media_space(root: Path, required_bytes: int) -> None:
    """Reject known insufficient capacity before accepting upload data."""
    try:
        hubit_storage.ensure_free_space(required_bytes, path=root)
    except (hubit_storage.HubitStorageError, OSError) as exc:
        raise ChatMediaUnavailable() from exc


def staged_media_path(target_path: str | Path) -> Path:
    """Return a short private unique staging path beside the final target."""
    target = Path(target_path)
    return target.with_name(f".u{uuid4().hex[:12]}.part")


def copy_media(source_path: str | Path, target_path: str | Path) -> Path:
    """Copy through private same-directory staging and publish without replacing a final file."""
    source = Path(source_path)
    target = Path(target_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = staged_media_path(target)
    try:
        expected_size = source.stat().st_size
        with source.open("rb") as src, staging.open("xb") as dst:
            shutil.copyfileobj(src, dst, length=1024 * 1024)
            dst.flush()
            os.fsync(dst.fileno())
        if staging.stat().st_size != expected_size:
            raise OSError("Chat media copy size mismatch")
        return publish_staged_media(staging, target)
    except FileExistsError:
        try:
            staging.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    except OSError as exc:
        try:
            staging.unlink(missing_ok=True)
        except OSError:
            pass
        if smb_enabled():
            raise ChatMediaUnavailable() from exc
        raise
    except Exception:
        try:
            staging.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def publish_staged_media(staging_path: str | Path, target_path: str | Path) -> Path:
    """Publish an already written same-directory staged file without clobbering."""
    staging = Path(staging_path)
    target = Path(target_path)
    try:
        if os.name == "nt":
            os.rename(staging, target)
        else:
            os.link(staging, target)
            try:
                staging.unlink(missing_ok=True)
            except OSError:
                pass
        return target
    except FileExistsError:
        try:
            staging.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    except OSError as exc:
        try:
            staging.unlink(missing_ok=True)
        except OSError:
            pass
        if smb_enabled():
            raise ChatMediaUnavailable() from exc
        raise
    except Exception:
        try:
            staging.unlink(missing_ok=True)
        except OSError:
            pass
        raise
