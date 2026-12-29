"""Private, opt-in archival of independently verified server OpenCode outputs."""
from __future__ import annotations

import hashlib
import logging
import os
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

from sqlalchemy import and_, or_, select, text

from backend.appdb.db import app_session, get_app_engine
from backend.appdb.models import AppMyFile, AppMyFileCollaborator, AppMyFileSelectionShare
from backend.models.auth import User
from backend.services.authorization_service import PERM_MY_FILES_READ, PERM_MY_FILES_WRITE
from backend.services.my_files_service import (
    MAX_FILE_SIZE_BYTES, STATUS_PROCESSING, STATUS_QUEUED, STATUS_READY, STATUS_SCANNING,
    MyFilesNotFoundError, my_files_service,
)
from .background_turn import _FILE
from .history import WorkFile

logger = logging.getLogger(__name__)
_MAX_BYTES = min(MAX_FILE_SIZE_BYTES, 8 * 1024 * 1024)
_LOCKS = [threading.Lock() for _ in range(64)]


@contextmanager
def _archive_guard(url: str, user_id: int):
    # Serialize repeat deliveries without holding a transaction while writing bytes.
    # SQLite on the isolated stand runs in one process. Shared PostgreSQL uses
    # a separate session lock, distinct from My Files' own quota lock.
    engine = get_app_engine(url)
    with _LOCKS[user_id % len(_LOCKS)]:
        if engine.dialect.name != "postgresql":
            yield True
            return
        key = my_files_service._advisory_lock_key(f"assistant-archive:{user_id}")
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            args = {"key": key}
            acquired = conn.scalar(text("SELECT pg_try_advisory_lock(:key)"), args)
            try:
                yield acquired
            finally:
                if acquired and not conn.invalidated:
                    try:
                        conn.execute(text("SELECT pg_advisory_unlock(:key)"), args)
                    except Exception:
                        conn.invalidate()
                        raise


class CopyBusy(Exception):
    """No mutation has happened, another server is reserving a copy."""


def _existing(url: str, user_id: int, file: WorkFile, marker: str, days: int) -> dict | None:
    # Live copies must cover the attachment window. Allow an hour for an
    # earlier reservation/scan without extending the employee's retention.
    now = datetime.now(timezone.utc)
    minimum = now + timedelta(days=min(7, days), hours=-1)
    f = AppMyFile
    candidates = select(f.id, f.blob_id, f.status, f.retention_days).where(
        f.owner_user_id == user_id, f.folder_id.is_(None), f.deleted_at.is_(None),
        f.original_size_bytes == file.size, f.original_file_name == file.name,
        f.expires_at >= minimum, f.office_session_key == "",
        f.share_token_hash.is_(None), f.share_token.is_(None), f.share_token_enc.is_(None),
        ~select(AppMyFileCollaborator.file_id).where(AppMyFileCollaborator.file_id == f.id).exists(),
        ~select(AppMyFileSelectionShare.token_hash).where(
            AppMyFileSelectionShare.expires_at > now,
            AppMyFileSelectionShare.members_json.contains(f.id),
        ).exists(),
        or_(
            and_(f.status == STATUS_READY, f.original_sha256 == file.sha256,
                 f.blob_id.is_not(None), f.security_scan_status == "clean"),
            # Only the assistant writes this marker, after hashing the actual
            # upload. Returning a pending id cannot make its bytes readable.
            and_(f.status.in_([STATUS_QUEUED, STATUS_PROCESSING, STATUS_SCANNING]),
                 f.security_scan_status.in_(["pending", "scanning", "clean"]),
                 f.spool_path.contains(marker)),
        ),
    ).order_by((f.status == STATUS_READY).desc(), f.expires_at.desc())
    with app_session(url) as db:
        rows = db.execute(candidates.limit(4)).all()
    for row in rows:
        if row.status == STATUS_READY:
            service = my_files_service
            try:
                payload = service.get_download(file_id=row.id, user_id=user_id, owner_only=True)
                if (payload.file_name != file.name or payload.blob_id != row.blob_id
                        or payload.download_size_bytes != file.size):
                    continue
                data = service.read_bounded_download(payload, limit=_MAX_BYTES)
            except (MyFilesNotFoundError, OSError, ValueError):
                continue
            if len(data) != file.size or hashlib.sha256(data).hexdigest() != file.sha256:
                continue
            # No transaction during file I/O. Recheck the same revision and
            # eligibility after the read. The attach and confirm steps repin it.
            with app_session(url) as db:
                if db.execute(candidates.where(f.id == row.id)).first() != row:
                    continue
        return dict(id=row.id, status=row.status, retention_days=row.retention_days)
    return None


def _enqueue(user: User, file: WorkFile, data: bytes, days: int, marker: str, meta=None) -> str:
    service = my_files_service
    spool = service.new_spool_path(file.name)
    spool = spool.with_name(marker + spool.name)
    reservation = service.reserve_upload(
        actor=user, original_file_name=file.name, mime_type=None, spool_path=spool,
        expected_size_bytes=file.size, retention_days=days, exclusive=True, meta=meta,
    )
    file_id = reservation["id"]
    try:
        with spool.open("xb") as target:
            target.write(data)
        return service.complete_upload(
            file_id=file_id, user_id=user.id, actual_size_bytes=file.size, actor=user, meta=meta,
        )["id"]
    except Exception:
        # Only the upload API may release a reservation or its spool payload.
        service.abort_upload(file_id=file_id, user_id=user.id, actor=user, meta=meta)
        raise


def assistant_copy(user: User, file: WorkFile, data: bytes | None, *, days: int = 7, meta=None) -> dict | None:
    """Atomic find-or-reserve shared by the private archive and the card picker."""
    if (not user or not user.is_active or user.id <= 0
            or not {PERM_MY_FILES_READ, PERM_MY_FILES_WRITE}.issubset(user.permissions or ())):
        raise PermissionError
    if (not _FILE.fullmatch(file.name) or file.size > _MAX_BYTES
            or data is not None and (len(data) != file.size or hashlib.sha256(data).hexdigest() != file.sha256)):
        raise ValueError("Invalid assistant document")
    url = my_files_service._database_url_or_raise()
    marker = f"oc-{file.sha256}-"
    with _archive_guard(url, user.id) as acquired:
        if not acquired:
            raise CopyBusy
        match = _existing(url, user.id, file, marker, days)
        if match or data is None:
            return match
        key = _enqueue(user, file, data, days, marker, meta)
        return dict(id=key, status=STATUS_QUEUED, retention_days=days)


def save_result(user: User, name: str, data: bytes, sha256: str) -> str | None:
    """Return a private file id, possibly still queued. Run off the event loop.

    Call only after checking the broker receipt and revalidating the grant.
    The ordinary My Files worker and download ACL remain the readiness gate.
    """
    days = os.getenv("HUB_SHARED_OPENCODE_FILE_DAYS", "")
    if days not in {"1", "3", "7", "10", "30"} or not user or not user.is_active or user.id <= 0:
        return None
    if not {PERM_MY_FILES_READ, PERM_MY_FILES_WRITE}.issubset(user.permissions):
        return None
    if not isinstance(data, bytes) or not 0 < len(data) <= _MAX_BYTES:
        return None
    try:
        file = WorkFile(name=name, sha256=sha256, size=len(data))
        return assistant_copy(user, file, data, days=int(days))["id"]
    except Exception as exc:
        # Archive errors must not expose paths, file contents or SQL to the turn.
        logger.warning("assistant_archive_unavailable user_id=%s error_type=%s", user.id, type(exc).__name__)
    return None
