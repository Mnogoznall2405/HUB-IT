from __future__ import annotations

import json
import sqlite3
from contextlib import closing
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional


class InventoryQueueStore:
    def __init__(self, *, db_path: Path, recover_interrupted: bool = False) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = self._connect()
        self._stats_cache: tuple = (0.0, {})
        self._stats_cache_ttl_sec = 8.0
        self._initialize()
        if recover_interrupted:
            self.recover_interrupted()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=30, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    def _initialize(self) -> None:
        with self._lock, self._conn as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS inventory_ingest_queue (
                    id TEXT PRIMARY KEY,
                    created_at INTEGER NOT NULL,
                    dedupe_key TEXT NOT NULL UNIQUE,
                    payload_json TEXT NOT NULL,
                    status TEXT NOT NULL,
                    attempt_count INTEGER NOT NULL DEFAULT 0,
                    next_attempt_at INTEGER NOT NULL,
                    last_error TEXT NOT NULL DEFAULT '',
                    processed_at INTEGER NULL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_inventory_ingest_queue_status_next_attempt ON inventory_ingest_queue(status, next_attempt_at, created_at)"
            )
            columns = {str(row["name"] or "") for row in conn.execute("PRAGMA table_info(inventory_ingest_queue)").fetchall()}
            if "claim_owner" not in columns:
                conn.execute("ALTER TABLE inventory_ingest_queue ADD COLUMN claim_owner TEXT NOT NULL DEFAULT ''")
            if "claim_expires_at" not in columns:
                conn.execute("ALTER TABLE inventory_ingest_queue ADD COLUMN claim_expires_at INTEGER NOT NULL DEFAULT 0")
            conn.commit()

    def recover_interrupted(self) -> int:
        """Requeue only expired processing leases left by a crashed worker/process.

        Legacy rows have a zero expiry and are recovered at startup. Rows owned by
        another live worker are never reset blindly: duplicate/orphan processes must
        not turn a healthy in-flight ingest into a duplicate.
        """
        now_ts = int(time.time())
        with self._lock, self._conn as conn:
            cursor = conn.execute(
                """
                UPDATE inventory_ingest_queue
                SET status = 'queued', claim_owner = '', claim_expires_at = 0
                WHERE status = 'processing' AND claim_expires_at <= ?
                """,
                (now_ts,),
            )
            conn.commit()
            self._invalidate_stats_cache()
            return int(cursor.rowcount or 0)

    def recover_owner(self, claim_owner: str) -> int:
        """Requeue rows of a worker known to be dead in this process."""
        owner = str(claim_owner or "")
        if not owner:
            return 0
        with self._lock, self._conn as conn:
            cursor = conn.execute(
                """
                UPDATE inventory_ingest_queue
                SET status = 'queued', claim_owner = '', claim_expires_at = 0
                WHERE status = 'processing' AND claim_owner = ?
                """,
                (owner,),
            )
            conn.commit()
            self._invalidate_stats_cache()
            return int(cursor.rowcount or 0)

    def _invalidate_stats_cache(self) -> None:
        self._stats_cache = (0.0, {})

    def enqueue(self, payload: Dict[str, Any], dedupe_key: str) -> Dict[str, Any]:
        now_ts = int(time.time())
        queue_id = str(uuid.uuid4())
        payload_json = json.dumps(payload, ensure_ascii=False)
        with self._lock, self._conn as conn:
            try:
                conn.execute(
                    """
                    INSERT INTO inventory_ingest_queue (
                        id, created_at, dedupe_key, payload_json, status,
                        attempt_count, next_attempt_at, last_error, processed_at
                    ) VALUES (?, ?, ?, ?, 'queued', 0, ?, '', NULL)
                    """,
                    (queue_id, now_ts, dedupe_key, payload_json, now_ts),
                )
                conn.commit()
                self._invalidate_stats_cache()
                return {
                    "id": queue_id,
                    "created_at": now_ts,
                    "dedupe_key": dedupe_key,
                    "status": "queued",
                    "duplicate": False,
                }
            except sqlite3.IntegrityError:
                row = conn.execute(
                    "SELECT id, created_at, dedupe_key, status FROM inventory_ingest_queue WHERE dedupe_key = ?",
                    (dedupe_key,),
                ).fetchone()
                return {
                    "id": str((row or {})["id"]) if row is not None else "",
                    "created_at": int((row or {})["created_at"]) if row is not None else now_ts,
                    "dedupe_key": dedupe_key,
                    "status": str((row or {})["status"]) if row is not None else "queued",
                    "duplicate": True,
                }

    CLAIM_LEASE_SECONDS = 900

    def claim_next_batch(self, *, limit: int, owner_id: str = "", lease_seconds: int | None = None) -> List[Dict[str, Any]]:
        now_ts = int(time.time())
        owner = str(owner_id or f"store:{id(self)}")
        lease_expires_at = now_ts + max(30, int(lease_seconds or self.CLAIM_LEASE_SECONDS))
        with self._lock, self._conn as conn:
            rows = conn.execute(
                """
                SELECT id, created_at, dedupe_key, payload_json, status, attempt_count, next_attempt_at, last_error, processed_at
                FROM inventory_ingest_queue
                WHERE status = 'queued' AND next_attempt_at <= ?
                ORDER BY created_at ASC
                LIMIT ?
                """,
                (now_ts, int(limit)),
            ).fetchall()
            if not rows:
                return []
            claimed_rows = []
            for row in rows:
                # Conditional compare-and-set: even if two processes selected the
                # same candidate before either commit, only one can transition it.
                cursor = conn.execute(
                    """
                    UPDATE inventory_ingest_queue
                    SET status = 'processing', claim_owner = ?, claim_expires_at = ?
                    WHERE id = ? AND status = 'queued'
                    """,
                    (owner, lease_expires_at, str(row["id"])),
                )
                if int(cursor.rowcount or 0) == 1:
                    claimed_rows.append(row)
            conn.commit()
            if claimed_rows:
                self._invalidate_stats_cache()
            rows = claimed_rows

        claimed: List[Dict[str, Any]] = []
        for row in rows:
            payload = {}
            try:
                decoded = json.loads(str(row["payload_json"] or "{}"))
                if isinstance(decoded, dict):
                    payload = decoded
            except Exception:
                payload = {}
            claimed.append(
                {
                    "id": str(row["id"]),
                    "created_at": int(row["created_at"] or 0),
                    "dedupe_key": str(row["dedupe_key"] or ""),
                    "payload": payload,
                    "status": str(row["status"] or ""),
                    "attempt_count": int(row["attempt_count"] or 0),
                    "next_attempt_at": int(row["next_attempt_at"] or 0),
                    "last_error": str(row["last_error"] or ""),
                    "processed_at": int(row["processed_at"] or 0) if row["processed_at"] is not None else None,
                    "claim_owner": owner,
                }
            )
        return claimed

    def renew_claim(self, queue_id: str, *, claim_owner: str, lease_seconds: int | None = None) -> bool:
        expires_at = int(time.time()) + max(30, int(lease_seconds or self.CLAIM_LEASE_SECONDS))
        with self._lock, self._conn as conn:
            cursor = conn.execute(
                """
                UPDATE inventory_ingest_queue
                SET claim_expires_at = ?
                WHERE id = ? AND status = 'processing' AND claim_owner = ?
                """,
                (expires_at, queue_id, str(claim_owner or "")),
            )
            conn.commit()
            return int(cursor.rowcount or 0) == 1

    def mark_done(self, queue_id: str, *, processed_at: Optional[int] = None, claim_owner: str = "") -> bool:
        processed_ts = int(processed_at or time.time())
        owner_clause = " AND claim_owner = ?" if claim_owner else ""
        params = (processed_ts, queue_id, str(claim_owner)) if claim_owner else (processed_ts, queue_id)
        with self._lock, self._conn as conn:
            cursor = conn.execute(
                "UPDATE inventory_ingest_queue SET status = 'done', processed_at = ?, last_error = '', claim_owner = '', claim_expires_at = 0 WHERE id = ?"
                + owner_clause,
                params,
            )
            conn.commit()
        self._invalidate_stats_cache()
        return int(cursor.rowcount or 0) == 1

    def mark_retry(self, queue_id: str, *, error_text: str, next_attempt_at: int, attempt_count: int, claim_owner: str = "") -> bool:
        owner_clause = " AND claim_owner = ?" if claim_owner else ""
        params = (
            (int(attempt_count), int(next_attempt_at), str(error_text or "")[:4000], queue_id, str(claim_owner))
            if claim_owner
            else (int(attempt_count), int(next_attempt_at), str(error_text or "")[:4000], queue_id)
        )
        with self._lock, self._conn as conn:
            cursor = conn.execute(
                """
                UPDATE inventory_ingest_queue
                SET status = 'queued', attempt_count = ?, next_attempt_at = ?, last_error = ?, processed_at = NULL,
                    claim_owner = '', claim_expires_at = 0
                WHERE id = ?
                """
                + owner_clause,
                params,
            )
            conn.commit()
        self._invalidate_stats_cache()
        return int(cursor.rowcount or 0) == 1

    def mark_dead(self, queue_id: str, *, error_text: str, processed_at: Optional[int], attempt_count: int, claim_owner: str = "") -> bool:
        processed_ts = int(processed_at or time.time())
        owner_clause = " AND claim_owner = ?" if claim_owner else ""
        params = (
            (int(attempt_count), processed_ts, str(error_text or "")[:4000], queue_id, str(claim_owner))
            if claim_owner
            else (int(attempt_count), processed_ts, str(error_text or "")[:4000], queue_id)
        )
        with self._lock, self._conn as conn:
            cursor = conn.execute(
                """
                UPDATE inventory_ingest_queue
                SET status = 'dead', attempt_count = ?, processed_at = ?, last_error = ?,
                    claim_owner = '', claim_expires_at = 0
                WHERE id = ?
                """
                + owner_clause,
                params,
            )
            conn.commit()
        self._invalidate_stats_cache()
        return int(cursor.rowcount or 0) == 1

    def cleanup_retention(self, *, done_retention_days: int, dead_retention_days: int) -> Dict[str, int]:
        now_ts = int(time.time())
        done_cutoff = now_ts - max(1, int(done_retention_days)) * 24 * 60 * 60
        dead_cutoff = now_ts - max(1, int(dead_retention_days)) * 24 * 60 * 60
        counts = {'done_removed': 0, 'dead_removed': 0}
        # Scan bounded pages on a separate WAL reader. A full status-index scan
        # under the shared writer lock stalls all incoming reports.
        with closing(sqlite3.connect(self.db_path.resolve().as_uri() + '?mode=ro', uri=True, timeout=2)) as reader:
            upper = reader.execute('SELECT MAX(rowid) FROM inventory_ingest_queue').fetchone()[0]
            cursor = 0
            while upper is not None and cursor < upper:
                page = reader.execute(
                    'SELECT rowid, status, COALESCE(processed_at, created_at) FROM inventory_ingest_queue '
                    'WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT 128', (cursor, upper)
                ).fetchall()
                if not page:
                    break
                cursor = page[-1][0]
                for status, cutoff in (('done', done_cutoff), ('dead', dead_cutoff)):
                    ids = [rowid for rowid, state, stamp in page if state == status and stamp < cutoff]
                    if not ids:
                        continue
                    slots = ','.join('?' for _ in ids)
                    # A lease, retry or completion may have changed after the read.
                    with self._lock, self._conn as conn:
                        deleted = conn.execute(
                            f'DELETE FROM inventory_ingest_queue NOT INDEXED WHERE rowid IN ({slots}) '
                            'AND status = ? AND COALESCE(processed_at, created_at) < ?',
                            (*ids, status, cutoff),
                        ).rowcount
                    counts[status + '_removed'] += deleted
        return counts

    def vacuum(self) -> Dict[str, int]:
        with self._lock:
            # In WAL mode recent pages can still live only in the sidecar. Measure
            # the materialized database on both sides of VACUUM, otherwise a small
            # queue can be reported as growing from 4 KiB to its real schema size.
            with self._conn as conn:
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            before_bytes = int(self.db_path.stat().st_size) if self.db_path.exists() else 0
            with self._conn as conn:
                conn.execute("VACUUM")
            with self._conn as conn:
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        after_bytes = int(self.db_path.stat().st_size) if self.db_path.exists() else 0
        return {"before_bytes": before_bytes, "after_bytes": after_bytes, "saved_bytes": max(0, before_bytes - after_bytes)}

    def queue_stats(self, *, use_cache: bool = True) -> Dict[str, Any]:
        if use_cache:
            cached_at, cached_stats = self._stats_cache
            if cached_stats and (time.monotonic() - cached_at) < self._stats_cache_ttl_sec:
                return dict(cached_stats)

        now_ts = int(time.time())
        with self._connect() as conn:
            active_count = int(
                conn.execute(
                    "SELECT COUNT(1) FROM inventory_ingest_queue WHERE status IN ('queued', 'processing')"
                ).fetchone()[0]
            )
            oldest_row = conn.execute(
                """
                SELECT created_at
                FROM inventory_ingest_queue
                WHERE status IN ('queued', 'processing')
                ORDER BY created_at ASC
                LIMIT 1
                """
            ).fetchone()
            dead_count = int(
                conn.execute(
                    "SELECT COUNT(1) FROM inventory_ingest_queue WHERE status = 'dead'"
                ).fetchone()[0]
            )
        oldest_created_at = int(oldest_row["created_at"]) if oldest_row is not None else None
        oldest_age = max(0, now_ts - oldest_created_at) if oldest_created_at is not None else None
        stats = {
            "queue_depth": active_count,
            "dead_letter_count": dead_count,
            "oldest_queued_age_sec": oldest_age,
        }
        self._stats_cache = (time.monotonic(), dict(stats))
        return stats
