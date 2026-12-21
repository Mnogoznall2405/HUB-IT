"""Read-only checks of registered My Files content. No repair or cache eviction.

SHA-256 is checked against the stored representation, not the decompressed source
or a pre-optimization original. Only byte-identical content can substantiate an ack.
"""
from __future__ import annotations

import hashlib
import stat
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy import and_, or_, select, text

from backend.appdb.db import app_session, ensure_app_database_configured
from backend.appdb.models import (
    AppMyFile,
    AppMyFileBlob,
    AppMyFileOfficeArtifactAck,
    AppMyFileVersion,
)
from backend.services.my_files_service import (
    STATUS_READY,
    STATUS_SCANNING,
    STORAGE_OPTIMIZED_MEDIA,
    STORAGE_STORED,
    STORAGE_ZSTD,
    MyFilesNotFoundError,
)


MAX_ROWS = 50_000
MAX_OBJECT_BYTES = 64 * 1024**2
HASH_BUDGET = 256 * 1024**2
MAX_EXAMPLES = 20


class ScanLimitExceeded(Exception):
    """Never report partial reference counts as confirmed discrepancies."""


def _snapshot(database_url):
    with app_session(database_url) as session:
        if session.get_bind().dialect.name == "postgresql":
            session.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
            session.execute(text("SET LOCAL statement_timeout = '15s'"))
        elif session.get_bind().dialect.name == "sqlite":
            session.connection().exec_driver_sql("BEGIN")

        def rows(query):
            result = session.execute(query.limit(MAX_ROWS + 1)).all()
            if len(result) > MAX_ROWS:
                raise ScanLimitExceeded
            return result

        files = rows(select(
            AppMyFile.id, AppMyFile.blob_id, AppMyFile.original_sha256, AppMyFile.original_size_bytes,
            AppMyFile.stored_size_bytes, AppMyFile.storage_mode, AppMyFile.deleted_at,
            AppMyFile.status, AppMyFile.office_session_key,
        ).where(or_(
            AppMyFile.status == STATUS_READY,
            # Security backfill temporarily marks an existing file as scanning.
            and_(AppMyFile.status == STATUS_SCANNING, AppMyFile.blob_id.is_not(None)),
        )))
        versions = rows(select(
            AppMyFileVersion.file_id, AppMyFileVersion.blob_id, AppMyFileVersion.original_sha256,
            AppMyFileVersion.original_size_bytes, AppMyFileVersion.office_changes_blob_id,
            AppMyFileVersion.office_changes_size_bytes,
        ))
        blobs = rows(select(
            AppMyFileBlob.id, AppMyFileBlob.storage_path, AppMyFileBlob.storage_mode,
            AppMyFileBlob.stored_size_bytes, AppMyFileBlob.stored_sha256,
            AppMyFileBlob.original_size_bytes, AppMyFileBlob.original_sha256, AppMyFileBlob.ref_count,
        ).order_by(AppMyFileBlob.id))
        acks = rows(select(
            AppMyFileOfficeArtifactAck.file_id, AppMyFileOfficeArtifactAck.content_sha256,
            AppMyFileOfficeArtifactAck.document_key,
        ))
    return files, versions, blobs, acks


def _probe(files, blob, remaining, stopped):
    charged = 0
    try:
        raw = Path(blob.storage_path)
        if raw.anchor and not raw.is_relative_to(files.storage_root):
            return "invalid_path", 0
        path = files._resolve_stored_path(blob.storage_path)
        before = path.stat()
        if not stat.S_ISREG(before.st_mode):
            return "not_file", 0
        if before.st_size != blob.stored_size_bytes:
            return "size_mismatch", 0
        if before.st_size > MAX_OBJECT_BYTES:
            return "size_only", 0
        if before.st_size > remaining:
            return "deferred", 0
        charged = before.st_size
        digest = hashlib.sha256()
        read = 0
        with path.open("rb") as stream:
            while read < before.st_size:
                if stopped():
                    raise InterruptedError
                chunk = stream.read(min(1024**2, before.st_size - read))
                if not chunk:
                    return "changing", charged
                read += len(chunk)
                digest.update(chunk)
        after = path.stat()
        if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino):
            return "changing", before.st_size
        return ("verified" if digest.hexdigest() == blob.stored_sha256 else "hash_mismatch"), before.st_size
    except InterruptedError:
        raise
    except FileNotFoundError:
        # A disconnected share is not evidence of thousands of deleted documents.
        try:
            files.storage_root.stat()
        except OSError:
            return "unavailable", charged
        return "missing", charged
    except (ValueError, MyFilesNotFoundError, RuntimeError) as exc:
        if isinstance(exc.__cause__, OSError):
            return "unavailable", charged
        return "invalid_path", charged
    except OSError:
        return "unavailable", charged


def scan_integrity(files, *, cursor="", budget=HASH_BUDGET, stopped=lambda: False):
    """One inventory pass, rotating the checksum budget. Never hold a transaction during I/O."""
    # This diagnostic must never initialize or migrate a database.
    database_url = ensure_app_database_configured(files._database_url)
    started = datetime.now(timezone.utc)
    snapshot = _snapshot(database_url)
    current, versions, blobs, acks = snapshot
    by_id = {b.id: b for b in blobs}
    references = Counter()
    retained = defaultdict(set)
    example_file = {}
    issues = Counter()
    examples = []

    def issue(code, file_id=None):
        issues[code] += 1
        if len(examples) < MAX_EXAMPLES:
            examples.append({"code": code, "file_id": file_id})

    def reference(file_id, blob_id, size, sha=None):
        references[blob_id] += 1
        example_file.setdefault(blob_id, file_id)
        blob = by_id.get(blob_id)
        if blob is None:
            issue("missing_record", file_id)
        elif size != blob.original_size_bytes or (sha is not None and sha != blob.original_sha256):
            issue("metadata_mismatch", file_id)
        return blob

    open_keys = {row.office_session_key for row in current if row.office_session_key}
    ready = [row for row in current if row.status == STATUS_READY]
    for row in current:
        retained[row.id, row.original_sha256].add(row.blob_id)
        blob = reference(row.id, row.blob_id, row.original_size_bytes, row.original_sha256)
        if blob and (row.stored_size_bytes != blob.stored_size_bytes or row.storage_mode != blob.storage_mode):
            issue("storage_metadata", row.id)
    archives = 0
    for row in versions:
        retained[row.file_id, row.original_sha256].add(row.blob_id)
        reference(row.file_id, row.blob_id, row.original_size_bytes, row.original_sha256)
        # office_result_blob_id describes a transition; it owns no additional reference.
        if row.office_changes_blob_id:
            archives += 1
            reference(row.file_id, row.office_changes_blob_id, row.office_changes_size_bytes)
        elif row.office_changes_size_bytes:
            issue("missing_record", row.file_id)

    results = {}
    remaining = budget
    start = next((i for i, blob in enumerate(blobs) if blob.id >= cursor), 0)
    next_cursor = ""
    for blob in blobs[start:] + blobs[:start]:
        if stopped():
            raise InterruptedError
        file_id = example_file.get(blob.id)
        if references[blob.id] != blob.ref_count or not references[blob.id]:
            issue("references", file_id)
        if len(blob.original_sha256) != 64 or len(blob.stored_sha256) != 64:
            issue("metadata_mismatch", file_id)
        result, used = _probe(files, blob, remaining, stopped)
        remaining -= used
        if blob.storage_mode not in (STORAGE_STORED, STORAGE_ZSTD, STORAGE_OPTIMIZED_MEDIA):
            issue("unknown_mode", file_id)
        if blob.storage_mode == STORAGE_STORED and (
            blob.original_sha256 != blob.stored_sha256 or blob.original_size_bytes != blob.stored_size_bytes
        ):
            issue("original_mismatch", file_id)
        if result == "deferred" and not next_cursor:
            # Resume at the first deferred object, even when smaller objects fitted later.
            next_cursor = blob.id
        if result not in {"verified", "deferred", "size_only"}:
            issue(result, file_id)
        results[blob.id] = result

    ack_counts = Counter()
    for ack in acks:
        ids = retained.get((ack.file_id, ack.content_sha256))
        if ack.document_key in open_keys:
            ack_counts["open_session"] += 1
        elif not ids:
            ack_counts["outside_history"] += 1
        elif any(
            results.get(i) == "verified" and by_id[i].storage_mode == STORAGE_STORED
            and by_id[i].original_sha256 == by_id[i].stored_sha256 == ack.content_sha256
            and by_id[i].original_size_bytes == by_id[i].stored_size_bytes
            for i in ids
        ):
            ack_counts["verified"] += 1
        elif any(results.get(i) in ("size_only", "deferred", "verified") for i in ids):
            ack_counts["unchecked"] += 1
        else:
            ack_counts["unverified"] += 1

    # Reconcile against a second short snapshot. A concurrent save or purge can
    # legitimately retire the path we just examined; don't publish a false alarm.
    if issues or ack_counts["unverified"]:
        latest = _snapshot(database_url)
        if any(Counter(first) != Counter(second) for first, second in zip(snapshot, latest)):
            return {"state": "changed", "checked_at": started.isoformat()}, cursor
    counts = Counter(results.values())
    return {
        "state": "complete", "checked_at": started.isoformat(),
        "ready": len(ready), "trash": sum(row.deleted_at is not None for row in ready),
        "versions": len(versions), "archives": archives, "objects": len(blobs),
        "verified": counts["verified"], "size_only": counts["size_only"], "deferred": counts["deferred"],
        "hash_budget_used": budget - remaining, "issues": dict(issues), "examples": examples,
        "acknowledgements": dict(ack_counts),
    }, next_cursor
