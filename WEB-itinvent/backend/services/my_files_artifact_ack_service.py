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


def list_artifact_acks(database_url: str, *, limit: int = 50000) -> list[dict[str, Any]]:
    """Manifest of acked artefacts for the janitor: key prefix + byte-exact content hash."""
    with app_session(database_url) as session:
        rows = session.scalars(
            select(AppMyFileOfficeArtifactAck).order_by(AppMyFileOfficeArtifactAck.id.desc()).limit(limit)
        ).all()
        return [
            {
                "document_key": _normalize(row.document_key),
                "content_sha256": _normalize(row.content_sha256),
                "artifact_key": _normalize(row.artifact_key),
                "file_id": _normalize(row.file_id),
                "acked_at": row.acked_at.isoformat() if row.acked_at else "",
            }
            for row in rows
        ]


def reconcile_artifact_acks(database_url: str, *, batch_limit: int = 5000) -> dict[str, int]:
    """Rebuild ack rows lost to a crash between the save commit and the ack write.

    The save flow stores the edited content as the file's current blob and records the
    editing session key on the version rows it creates (and on ``office_session_key`` for
    in-flight sessions). For every such key the current blob hash is exactly the pair the
    post-commit write would have journaled, so re-inserting it is sound. Rows that already
    exist are skipped by the idempotent write.
    """
    written = 0
    scanned = 0
    pairs: list[tuple[str, str, str]] = []
    with app_session(database_url) as session:
        # Keys of completed sessions that produced versions, plus the in-flight session key.
        version_rows = session.scalars(
            select(AppMyFileVersion).where(AppMyFileVersion.session_key != "").limit(batch_limit)
        ).all()
        file_ids = {row.file_id for row in version_rows}
        open_rows = session.scalars(
            select(AppMyFile).where(AppMyFile.office_session_key != "").limit(batch_limit)
        ).all()
        file_ids.update(row.id for row in open_rows)
        for file_id in sorted(file_ids):
            file_row = session.get(AppMyFile, file_id)
            if file_row is None:
                continue
            # Every hash provably durably persisted for this file: the current content plus
            # each retired version's content. The content written by session K is the current
            # blob when K is the latest session and otherwise lives in the version row that the
            # next session's save retired — both are in this set. The janitor's byte-exact hash
            # verification makes an over-broad pairing harmless (a mismatch never deletes), so
            # pairing each key with the whole set is sound and backfills historical artifacts.
            persisted_shas: set[str] = set()
            current_sha = _normalize(file_row.original_sha256).lower()
            if len(current_sha) == 64:
                persisted_shas.add(current_sha)
            for version in version_rows:
                if version.file_id != file_id:
                    continue
                version_sha = _normalize(version.original_sha256).lower()
                if len(version_sha) == 64:
                    persisted_shas.add(version_sha)
            keys = {
                _normalize(v.session_key)
                for v in version_rows
                if v.file_id == file_id and _normalize(v.session_key)
            }
            open_key = _normalize(getattr(file_row, "office_session_key", ""))
            if open_key:
                keys.add(open_key)
            for key in sorted(keys):
                for sha in sorted(persisted_shas):
                    scanned += 1
                    pairs.append((key, file_id, sha))
    for key, file_id, sha in pairs:
        # record_artifact_ack opens its own short transaction per pair: a single failure
        # cannot roll back the rest of the reconciliation batch.
        if record_artifact_ack(database_url, document_key=key, file_id=file_id, content_sha256=sha):
            written += 1
    return {"scanned": scanned, "ensured": written}
