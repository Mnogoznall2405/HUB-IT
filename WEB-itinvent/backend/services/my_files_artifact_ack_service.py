"""Acknowledgement ledger for ONLYOFFICE save artifacts.

A ``<document_key>_<N>`` cache entry on the Document Server is the sole surviving copy of user
edits until the portal finishes storing them. Rows in ``my_file_office_artifact_acks`` are
written only after the save transaction commits, so each ``(document_key, content_sha256)``
pair is proof that the exact bytes survived in portal storage. The cache janitor may delete a
save artifact only when both the key prefix and the byte-exact content hash match an acked
row; without a matching row the artifact is preserved forever.

The write path is idempotent and never raises into the save flow: a missing acknowledgement is
repaired by :func:`reconcile_artifact_acks`, which reconstructs the same ``(key, sha)`` pairs
from the committed version rows. Losing an ack is therefore a self-healing event, while a
false ack is impossible by construction (the row can only name bytes that were committed).

Operational invariant: an ack row asserts that its exact bytes live in blob storage *forever*.
If version/blob retention is ever introduced, it must delete the matching ack rows in the same
transaction that removes the bytes — otherwise a cache artifact could silently become the sole
copy again after having been acknowledged.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from backend.appdb.db import app_session
from backend.appdb.models import AppMyFile, AppMyFileBlob, AppMyFileOfficeArtifactAck, AppMyFileVersion

logger = logging.getLogger(__name__)


def _normalize(value: Any) -> str:
    return str(value or "").strip()


def record_artifact_ack(
    database_url: str,
    *,
    document_key: str,
    file_id: str,
    content_sha256: str,
    artifact_key: str = "",
) -> bool:
    """Journal that the artifact content is durably persisted. Idempotent; never raises.

    Returns True when the row exists after the call (written now or already present).
    """
    document_key = _normalize(document_key)
    file_id = _normalize(file_id)
    content_sha256 = _normalize(content_sha256).lower()
    if not document_key or not file_id or len(content_sha256) != 64:
        logger.warning(
            "office.artifact_ack_rejected key=%s file=%s sha_len=%s",
            document_key[:12], file_id[:12], len(content_sha256),
        )
        return False
    try:
        with app_session(database_url) as session:
            row = AppMyFileOfficeArtifactAck(
                document_key=document_key,
                file_id=file_id,
                content_sha256=content_sha256,
                artifact_key=_normalize(artifact_key)[:96],
                acked_at=datetime.now(timezone.utc),
            )
            session.add(row)
            try:
                session.flush()
            except IntegrityError:
                # Duplicate callback or reconciler overlap: the pair is already proven.
                session.rollback()
        return True
    except Exception:
        # A missing ack is self-healing (reconciler rebuilds it); the save itself already
        # committed and must never be failed by bookkeeping.
        logger.exception("office.artifact_ack_write_failed file_id=%s", file_id[:12])
        return False


def list_artifact_acks(database_url: str, *, limit: int = 50000, verify_storage: bool = True) -> list[dict[str, Any]]:
    """Manifest of acked artefacts for the janitor: key prefix + byte-exact content hash.

    An acknowledgement is only as good as the bytes behind it. Every emitted row is
    verified against CURRENT storage: a blob row with the acked hash must exist and
    its physical file must be present. Version deletion, blob garbage collection and
    database restores therefore revoke acknowledgements automatically - the manifest
    stops certifying them instead of letting a cache artifact die on stale proof.
    """
    with app_session(database_url) as session:
        rows = session.scalars(
            select(AppMyFileOfficeArtifactAck).order_by(AppMyFileOfficeArtifactAck.id.desc()).limit(limit)
        ).all()
        if not rows:
            return []
        live_shas: set[str] | None = None
        if verify_storage:
            shas = {_normalize(row.content_sha256).lower() for row in rows}
            shas.discard("")
            blob_rows = session.scalars(
                select(AppMyFileBlob).where(AppMyFileBlob.original_sha256.in_(sorted(shas)))
            ).all() if shas else []
            # The physical file is the final arbiter: the row can be a moment away
            # from post-commit deletion, and a restored backup can reference paths
            # the storage root no longer holds.
            from backend.services.my_files_service import my_files_service

            live_shas = set()
            for blob in blob_rows:
                try:
                    if my_files_service._resolve_stored_path(blob.storage_path).exists():
                        live_shas.add(_normalize(blob.original_sha256).lower())
                except Exception:
                    continue
        result = []
        for row in rows:
            sha = _normalize(row.content_sha256).lower()
            if live_shas is not None and sha not in live_shas:
                continue
            result.append(
                {
                    "document_key": _normalize(row.document_key),
                    "content_sha256": _normalize(row.content_sha256),
                    "artifact_key": _normalize(row.artifact_key),
                    "file_id": _normalize(row.file_id),
                    "acked_at": row.acked_at.isoformat() if row.acked_at else "",
                }
            )
        return result


def reconcile_artifact_acks(
    database_url: str,
    *,
    file_batch_size: int = 200,
    max_files: int = 2000,
) -> dict[str, int]:
    """Rebuild ack rows lost to a crash between the save commit and the ack write.

    Exact-linkage reconstruction - no Cartesian pairing. A version row documents that
    the save of session ``session_key`` RETIRED the row's content; it never holds the
    content of its own session. The final content of session K is exactly what was
    current when the next version-creating save retired it, or the file's current blob
    when no later save exists. Walking each file's ordered version chain therefore
    yields the only provable pairs:

        row[i].session_key  ->  row[i+1].original_sha256   (or the current blob hash)

    In-place merges inside one session create no rows, so nothing can interleave
    between two chain entries. Anything the chain cannot prove - pruned versions,
    unchanged-content saves, sessions that never produced one - is simply not
    reconstructed: the janitor preserves those artifacts, which is the documented
    fail-safe posture for unprovable history.

    Bounded and batched: keyset-pagination over file ids, one IN-query per batch for
    versions, files and existing acks, one transaction per batch for the inserts.
    ``max_files`` caps a single pass; the manifest endpoint invokes reconciliation
    repeatedly, so the remainder is picked up by later passes in idempotent order.
    """
    ensured = 0
    scanned = 0
    files_scanned = 0
    last_file_id = ""
    while files_scanned < max_files:
        with app_session(database_url) as session:
            file_ids = list(
                session.scalars(
                    select(AppMyFileVersion.file_id)
                    .where(AppMyFileVersion.session_key != "", AppMyFileVersion.file_id > last_file_id)
                    .group_by(AppMyFileVersion.file_id)
                    .order_by(AppMyFileVersion.file_id)
                    .limit(file_batch_size)
                ).all()
            )
            if not file_ids:
                break
            files_scanned += len(file_ids)
            last_file_id = file_ids[-1]
            versions = session.scalars(
                select(AppMyFileVersion)
                .where(AppMyFileVersion.file_id.in_(file_ids), AppMyFileVersion.session_key != "")
                .order_by(AppMyFileVersion.file_id, AppMyFileVersion.version_no)
            ).all()
            file_rows = {
                row.id: row
                for row in session.scalars(select(AppMyFile).where(AppMyFile.id.in_(file_ids))).all()
            }

            # Chain-walk per file: exact (session key, persisted content) pairs.
            candidates: dict[tuple[str, str], str] = {}  # (key, sha) -> file_id
            by_file: dict[str, list[AppMyFileVersion]] = {}
            for version in versions:
                by_file.setdefault(version.file_id, []).append(version)
            for file_id, rows in by_file.items():
                file_row = file_rows.get(file_id)
                current_sha = _normalize(getattr(file_row, "original_sha256", "")).lower() if file_row else ""
                for index, row in enumerate(rows):
                    key = _normalize(row.session_key)
                    if not key:
                        continue
                    if index + 1 < len(rows):
                        sha = _normalize(rows[index + 1].original_sha256).lower()
                    else:
                        sha = current_sha
                    if len(sha) != 64:
                        continue  # content unprovable -> never reconstructed
                    scanned += 1
                    candidates[(key, sha)] = file_id
            if not candidates:
                continue

            # One query for what already exists instead of per-pair transactions.
            keys = sorted({key for key, _sha in candidates})
            existing = set()
            existing_rows = session.scalars(
                select(AppMyFileOfficeArtifactAck).where(AppMyFileOfficeArtifactAck.document_key.in_(keys))
            ).all()
            for ack in existing_rows:
                existing.add((_normalize(ack.document_key), _normalize(ack.content_sha256).lower()))
            missing = [
                (key, sha, file_id)
                for (key, sha), file_id in sorted(candidates.items())
                if (key, sha) not in existing
            ]
            if not missing:
                continue
            try:
                now = datetime.now(timezone.utc)
                # Bulk executemany insert: ORM add() would emit one round trip per row
                # to fetch autoincrement ids the reconciler never needs.
                session.execute(
                    AppMyFileOfficeArtifactAck.__table__.insert(),
                    [
                        {
                            "document_key": key,
                            "file_id": file_id,
                            "content_sha256": sha,
                            "artifact_key": "",
                            "acked_at": now,
                        }
                        for key, sha, file_id in missing
                    ],
                )
                session.flush()
                ensured += len(missing)
            except IntegrityError:
                # A concurrent writer (live callback or another reconcile) inserted some
                # of the pairs first. Everything is idempotent: the next pass heals it.
                session.rollback()
    return {"scanned": scanned, "ensured": ensured, "files_scanned": files_scanned}
