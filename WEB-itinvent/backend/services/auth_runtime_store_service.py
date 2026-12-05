from __future__ import annotations

import hashlib
import json
import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from sqlalchemy import delete, or_, select, text, tuple_, update
from sqlalchemy.exc import IntegrityError

from backend.appdb.db import app_session, initialize_app_schema, is_app_database_configured
from backend.appdb.models import AppAuthRuntimeItem
from backend.config import config
from backend.services.auth_short_cache import AllowCache, SingleFlight

logger = logging.getLogger(__name__)


class AuthRuntimeConfigurationError(RuntimeError):
    """Raised when auth runtime state storage is unsafe for the current environment."""


def _utc_ts() -> float:
    return time.time()


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _coerce_datetime(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _json_dict(raw: str | None) -> dict[str, Any]:
    try:
        parsed = json.loads(str(raw or "{}"))
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


class AuthRuntimeStoreService:
    """Short-lived auth/runtime state in app DB with memory fallback for dev/test."""

    _PREFIX = "itinvent:auth"

    def __init__(self, *, database_url: str | None = None) -> None:
        self._lock = threading.RLock()
        self._jti_not_revoked = AllowCache()
        self._jti_flight = SingleFlight()
        self._memory: dict[str, tuple[float | None, str]] = {}
        self._redis_client = None  # Kept for old tests/monkeypatches; Redis is no longer used.
        self._database_url = str(database_url or "").strip() or None
        self._use_app_db = bool(self._database_url) or is_app_database_configured()
        self._backend = "memory"
        self._initialize_backend()

    def _initialize_backend(self) -> None:
        if self._use_app_db:
            try:
                initialize_app_schema(self._database_url)
                self._backend = "app_db"
                return
            except Exception as exc:  # pragma: no cover - depends on deployment DB
                if config.app.is_production:
                    raise AuthRuntimeConfigurationError(
                        "Auth runtime store requires a reachable APP_DATABASE_URL in production"
                    ) from exc
                logger.warning(
                    "Auth runtime store: APP_DATABASE_URL unavailable, using in-memory fallback for dev/test only: %s",
                    exc,
                )
                self._backend = "memory"
                return
        if config.app.is_production:
            raise AuthRuntimeConfigurationError(
                "Auth runtime store requires APP_DATABASE_URL in production"
            )
        logger.warning(
            "Auth runtime store: APP_DATABASE_URL is not configured, using in-memory fallback for dev/test only"
        )
        self._backend = "memory"

    @property
    def backend_name(self) -> str:
        return self._backend

    def _use_database_backend(self) -> bool:
        return bool(self._use_app_db and self._backend == "app_db")

    @staticmethod
    def _normalize_namespace(namespace: str) -> str:
        normalized = str(namespace or "").strip().lower() or "default"
        if len(normalized) <= 64:
            return normalized
        return "h:" + hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:62]

    @staticmethod
    def _normalize_key(key: str) -> str:
        normalized = str(key or "").strip()
        if len(normalized) <= 512:
            return normalized
        return "h:" + hashlib.sha256(normalized.encode("utf-8")).hexdigest()

    def _full_key(self, namespace: str, key: str) -> str:
        return f"{self._PREFIX}:{self._normalize_namespace(namespace)}:{self._normalize_key(key)}"

    @staticmethod
    def _expires_at(ttl_seconds: Optional[int]) -> datetime | None:
        ttl = int(ttl_seconds or 0)
        if ttl <= 0:
            return None
        return _utc_now() + timedelta(seconds=ttl)

    @staticmethod
    def _is_expired(expires_at: datetime | None, *, now: datetime | None = None) -> bool:
        normalized = _coerce_datetime(expires_at)
        return normalized is not None and normalized <= (now or _utc_now())

    def _prune_memory_locked(self) -> None:
        now = _utc_ts()
        expired = [
            key
            for key, (expires_at, _value) in self._memory.items()
            if expires_at is not None and expires_at <= now
        ]
        for key in expired:
            self._memory.pop(key, None)

    def _set_text_memory(self, full_key: str, value: str, ttl_seconds: Optional[int]) -> None:
        expires_at = None
        ttl = int(ttl_seconds or 0)
        if ttl > 0:
            expires_at = _utc_ts() + ttl
        with self._lock:
            self._prune_memory_locked()
            self._memory[full_key] = (expires_at, str(value or ""))

    def _get_text_memory(self, full_key: str) -> Optional[str]:
        with self._lock:
            self._prune_memory_locked()
            payload = self._memory.get(full_key)
            if not payload:
                return None
            return str(payload[1] or "")

    def _get_many_text_memory(self, full_keys: dict[str, str]) -> set[str]:
        """Return original keys whose normalized full keys exist in memory."""
        found: set[str] = set()
        with self._lock:
            self._prune_memory_locked()
            for original_key, full_key in full_keys.items():
                if full_key in self._memory:
                    found.add(original_key)
        return found

    def _delete_text_memory(self, full_key: str) -> None:
        with self._lock:
            self._memory.pop(full_key, None)

    def _set_text_db(self, namespace: str, key: str, value: str, ttl_seconds: Optional[int]) -> None:
        normalized_namespace = self._normalize_namespace(namespace)
        normalized_key = self._normalize_key(key)
        expires_at = self._expires_at(ttl_seconds)
        now = _utc_now()
        try:
            with app_session(self._database_url) as session:
                row = session.get(
                    AppAuthRuntimeItem,
                    {"namespace": normalized_namespace, "item_key": normalized_key},
                )
                if row is None:
                    row = AppAuthRuntimeItem(
                        namespace=normalized_namespace,
                        item_key=normalized_key,
                        value_text=str(value or ""),
                        expires_at=expires_at,
                        created_at=now,
                        updated_at=now,
                    )
                    session.add(row)
                    return
                row.value_text = str(value or "")
                row.expires_at = expires_at
                row.updated_at = now
        except IntegrityError:
            with app_session(self._database_url) as session:
                row = session.get(
                    AppAuthRuntimeItem,
                    {"namespace": normalized_namespace, "item_key": normalized_key},
                )
                if row is None:
                    raise
                row.value_text = str(value or "")
                row.expires_at = expires_at
                row.updated_at = now

    def _get_text_db(self, namespace: str, key: str) -> Optional[str]:
        normalized_namespace = self._normalize_namespace(namespace)
        normalized_key = self._normalize_key(key)
        with app_session(self._database_url) as session:
            row = session.get(
                AppAuthRuntimeItem,
                {"namespace": normalized_namespace, "item_key": normalized_key},
            )
            if row is None:
                return None
            if self._is_expired(row.expires_at):
                # Never delete in a read path. A concurrent renewal can commit
                # between SELECT and DELETE, and an unconditional PK delete would
                # remove the renewed live lease. cleanup_expired() performs the
                # atomic expires_at<=now cleanup instead.
                return None
            return str(row.value_text or "")

    def _get_many_text_db(self, namespace: str, keys: list[str]) -> set[str]:
        """Return unexpired keys present in DB, using bounded IN batches."""
        normalized_namespace = self._normalize_namespace(namespace)
        normalized_to_original = {
            self._normalize_key(key): str(key)
            for key in keys
        }
        found: set[str] = set()
        now = _utc_now()
        normalized_keys = list(normalized_to_original)
        with app_session(self._database_url) as session:
            for start in range(0, len(normalized_keys), 500):
                chunk = normalized_keys[start:start + 500]
                if not chunk:
                    continue
                rows = session.execute(
                    select(
                        AppAuthRuntimeItem.item_key,
                        AppAuthRuntimeItem.expires_at,
                    ).where(
                        AppAuthRuntimeItem.namespace == normalized_namespace,
                        AppAuthRuntimeItem.item_key.in_(chunk),
                    )
                ).all()
                for item_key, expires_at in rows:
                    if self._is_expired(expires_at, now=now):
                        # Same renewal race as get_text(): read paths must not
                        # delete by PK. Expired rows are reclaimed only by the
                        # atomic conditional cleanup_expired() statement.
                        continue
                    original = normalized_to_original.get(str(item_key))
                    if original is not None:
                        found.add(original)
        return found

    def _delete_text_db(self, namespace: str, key: str) -> None:
        normalized_namespace = self._normalize_namespace(namespace)
        normalized_key = self._normalize_key(key)
        with app_session(self._database_url) as session:
            session.execute(
                delete(AppAuthRuntimeItem).where(
                    AppAuthRuntimeItem.namespace == normalized_namespace,
                    AppAuthRuntimeItem.item_key == normalized_key,
                )
            )

    def _pop_text_db(self, namespace: str, key: str) -> Optional[str]:
        normalized_namespace = self._normalize_namespace(namespace)
        normalized_key = self._normalize_key(key)
        with app_session(self._database_url) as session:
            row = session.scalars(
                select(AppAuthRuntimeItem)
                .where(
                    AppAuthRuntimeItem.namespace == normalized_namespace,
                    AppAuthRuntimeItem.item_key == normalized_key,
                )
                .with_for_update()
            ).first()
            if row is None:
                return None
            if self._is_expired(row.expires_at):
                session.delete(row)
                return None
            value = str(row.value_text or "")
            session.delete(row)
            return value

    def _acquire_text_if_vacant_db(self, namespace: str, key: str, value: str, ttl_seconds: Optional[int]) -> bool:
        normalized_namespace = self._normalize_namespace(namespace)
        normalized_key = self._normalize_key(key)
        expires_at = self._expires_at(ttl_seconds)
        serialized = str(value or "")
        now = _utc_now()
        for _attempt in range(3):
            try:
                with app_session(self._database_url) as session:
                    row = session.scalars(
                        select(AppAuthRuntimeItem)
                        .where(
                            AppAuthRuntimeItem.namespace == normalized_namespace,
                            AppAuthRuntimeItem.item_key == normalized_key,
                        )
                        .with_for_update()
                    ).first()
                    if row is not None and not self._is_expired(row.expires_at, now=now):
                        return False
                    if row is not None:
                        result = session.execute(
                            update(AppAuthRuntimeItem)
                            .where(
                                AppAuthRuntimeItem.namespace == normalized_namespace,
                                AppAuthRuntimeItem.item_key == normalized_key,
                                AppAuthRuntimeItem.expires_at.is_not(None),
                                AppAuthRuntimeItem.expires_at <= now,
                            )
                            .values(value_text=serialized, expires_at=expires_at, updated_at=now),
                            execution_options={"synchronize_session": False},
                        )
                        return int(getattr(result, "rowcount", 0) or 0) == 1
                    session.add(
                        AppAuthRuntimeItem(
                            namespace=normalized_namespace,
                            item_key=normalized_key,
                            value_text=serialized,
                            expires_at=expires_at,
                            created_at=now,
                            updated_at=now,
                        )
                    )
                    session.flush()
                    return True
            except IntegrityError:
                # A concurrent insert won the unique-key race. Re-read in a new
                # transaction so exactly one acquirer observes success.
                continue
        return False

    def _compare_and_delete_text_db(self, namespace: str, key: str, expected_value: str) -> bool:
        normalized_namespace = self._normalize_namespace(namespace)
        normalized_key = self._normalize_key(key)
        with app_session(self._database_url) as session:
            result = session.execute(
                delete(AppAuthRuntimeItem).where(
                    AppAuthRuntimeItem.namespace == normalized_namespace,
                    AppAuthRuntimeItem.item_key == normalized_key,
                    AppAuthRuntimeItem.value_text == str(expected_value or ""),
                )
            )
            return int(getattr(result, "rowcount", 0) or 0) == 1

    def _compare_and_update_text_db(
        self,
        namespace: str,
        key: str,
        expected_value: str,
        new_value: str,
        ttl_seconds: Optional[int],
    ) -> bool:
        normalized_namespace = self._normalize_namespace(namespace)
        normalized_key = self._normalize_key(key)
        now = _utc_now()
        with app_session(self._database_url) as session:
            result = session.execute(
                update(AppAuthRuntimeItem)
                .where(
                    AppAuthRuntimeItem.namespace == normalized_namespace,
                    AppAuthRuntimeItem.item_key == normalized_key,
                    AppAuthRuntimeItem.value_text == str(expected_value or ""),
                    or_(
                        AppAuthRuntimeItem.expires_at.is_(None),
                        AppAuthRuntimeItem.expires_at > now,
                    ),
                )
                .values(
                    value_text=str(new_value or ""),
                    expires_at=self._expires_at(ttl_seconds),
                    updated_at=now,
                )
            )
            return int(getattr(result, "rowcount", 0) or 0) == 1

    def acquire_text_if_vacant(self, namespace: str, key: str, value: str, ttl_seconds: Optional[int]) -> bool:
        """Atomically acquire a runtime item if it is absent or expired.

        This is the lease primitive required for multi-worker MCP invocation and
        concurrency ownership; unlike set_text it never overwrites a live owner.
        """
        if self._use_database_backend():
            return self._acquire_text_if_vacant_db(namespace, key, value, ttl_seconds)
        full_key = self._full_key(namespace, key)
        expires_at = None
        ttl = int(ttl_seconds or 0)
        if ttl > 0:
            expires_at = _utc_ts() + ttl
        with self._lock:
            self._prune_memory_locked()
            if full_key in self._memory:
                return False
            self._memory[full_key] = (expires_at, str(value or ""))
            return True

    def compare_and_delete_text(self, namespace: str, key: str, expected_value: str) -> bool:
        """Delete only if the current value exactly matches the caller's fencing token."""
        if self._use_database_backend():
            return self._compare_and_delete_text_db(namespace, key, expected_value)
        full_key = self._full_key(namespace, key)
        with self._lock:
            self._prune_memory_locked()
            payload = self._memory.get(full_key)
            if not payload or str(payload[1] or "") != str(expected_value or ""):
                return False
            self._memory.pop(full_key, None)
            return True

    def compare_and_update_text(
        self,
        namespace: str,
        key: str,
        expected_value: str,
        new_value: str,
        ttl_seconds: Optional[int],
    ) -> bool:
        """Refresh/replace a live item only for the exact current fencing token."""
        if self._use_database_backend():
            return self._compare_and_update_text_db(namespace, key, expected_value, new_value, ttl_seconds)
        full_key = self._full_key(namespace, key)
        expires_at = None
        ttl = int(ttl_seconds or 0)
        if ttl > 0:
            expires_at = _utc_ts() + ttl
        with self._lock:
            self._prune_memory_locked()
            payload = self._memory.get(full_key)
            if not payload or str(payload[1] or "") != str(expected_value or ""):
                return False
            self._memory[full_key] = (expires_at, str(new_value or ""))
            return True

    def set_text(self, namespace: str, key: str, value: str, ttl_seconds: Optional[int] = None) -> None:
        if self._use_database_backend():
            self._set_text_db(namespace, key, value, ttl_seconds)
            return
        self._set_text_memory(self._full_key(namespace, key), value, ttl_seconds)

    def get_text(self, namespace: str, key: str) -> Optional[str]:
        if self._use_database_backend():
            return self._get_text_db(namespace, key)
        return self._get_text_memory(self._full_key(namespace, key))

    def get_many_text(self, namespace: str, keys: list[str]) -> set[str]:
        """Return the input keys present and unexpired, batched for DB backends."""
        unique_keys = []
        seen = set()
        for key in keys:
            normalized = str(key or "")
            if normalized and normalized not in seen:
                seen.add(normalized)
                unique_keys.append(normalized)
        if not unique_keys:
            return set()
        if self._use_database_backend():
            return self._get_many_text_db(namespace, unique_keys)
        full_keys = {
            key: self._full_key(namespace, key)
            for key in unique_keys
        }
        return self._get_many_text_memory(full_keys)

    def delete(self, namespace: str, key: str) -> None:
        if self._use_database_backend():
            self._delete_text_db(namespace, key)
            return
        self._delete_text_memory(self._full_key(namespace, key))

    def pop_text(self, namespace: str, key: str) -> Optional[str]:
        if self._use_database_backend():
            return self._pop_text_db(namespace, key)
        full_key = self._full_key(namespace, key)
        with self._lock:
            self._prune_memory_locked()
            payload = self._memory.pop(full_key, None)
            if not payload:
                return None
            return str(payload[1] or "")

    def consume_once(self, namespace: str, key: str) -> Optional[str]:
        return self.pop_text(namespace, key)

    def set_json(self, namespace: str, key: str, payload: Any, ttl_seconds: Optional[int] = None) -> None:
        self.set_text(namespace, key, json.dumps(payload, ensure_ascii=False), ttl_seconds=ttl_seconds)

    def get_json(self, namespace: str, key: str) -> Any:
        raw = self.get_text(namespace, key)
        if raw is None:
            return None
        try:
            return json.loads(raw)
        except Exception:
            return None

    def pop_json(self, namespace: str, key: str) -> Any:
        raw = self.consume_once(namespace, key)
        if raw is None:
            return None
        try:
            return json.loads(raw)
        except Exception:
            return None

    def increment_counter(
        self,
        namespace: str,
        key: str,
        *,
        window_seconds: int,
        amount: int = 1,
    ) -> dict[str, Any]:
        window = max(1, int(window_seconds or 1))
        increment = max(1, int(amount or 1))
        if self._use_database_backend():
            return self._increment_counter_db(namespace, key, window_seconds=window, amount=increment)
        return self._increment_counter_memory(namespace, key, window_seconds=window, amount=increment)

    def _increment_counter_memory(
        self,
        namespace: str,
        key: str,
        *,
        window_seconds: int,
        amount: int,
    ) -> dict[str, Any]:
        full_key = self._full_key(namespace, key)
        now_ts = int(_utc_ts())
        expires_ts = now_ts + int(window_seconds)
        with self._lock:
            self._prune_memory_locked()
            stored = self._memory.get(full_key)
            payload = _json_dict(stored[1] if stored else None)
            window_started_at = int(payload.get("window_started_at", 0) or 0)
            if not stored or window_started_at + int(window_seconds) <= now_ts:
                window_started_at = now_ts
                count = amount
            else:
                count = int(payload.get("count", 0) or 0) + amount
            updated = {"count": count, "window_started_at": window_started_at}
            self._memory[full_key] = (
                float(window_started_at + int(window_seconds)),
                json.dumps(updated, ensure_ascii=False),
            )
        return {"count": count, "window_started_at": window_started_at, "expires_at": expires_ts}

    def _increment_counter_postgres(
        self,
        namespace: str,
        key: str,
        *,
        window_seconds: int,
        amount: int,
        relax_commit: bool = False,
    ) -> Optional[dict[str, Any]]:
        """One atomic upsert round trip instead of SELECT ... FOR UPDATE + UPDATE.

        Same window semantics as the portable path below. Returns None when the backend is not
        PostgreSQL or the stored value is unreadable, so the caller falls back to the portable path.
        """
        now = _utc_now()
        now_ts = int(now.timestamp())
        expires_at = now + timedelta(seconds=window_seconds)
        fresh = json.dumps({"count": amount, "window_started_at": now_ts}, ensure_ascii=False)
        table = AppAuthRuntimeItem.__table__
        statement = text(
            f"""
            INSERT INTO {table.schema}.{table.name}
                (namespace, item_key, value_text, expires_at, created_at, updated_at)
            VALUES (:namespace, :item_key, :fresh, :expires_at, :now, :now)
            ON CONFLICT (namespace, item_key) DO UPDATE SET
                value_text = CASE
                    WHEN ({table.name}.expires_at IS NOT NULL AND {table.name}.expires_at <= :now)
                        OR COALESCE(({table.name}.value_text::jsonb ->> 'window_started_at')::bigint, 0) + :window <= :now_ts
                    THEN :fresh
                    ELSE jsonb_build_object(
                        'count', COALESCE(({table.name}.value_text::jsonb ->> 'count')::bigint, 0) + :amount,
                        'window_started_at', ({table.name}.value_text::jsonb ->> 'window_started_at')::bigint
                    )::text
                END,
                expires_at = :expires_at,
                updated_at = :now
            RETURNING value_text
            """
        )
        try:
            with app_session(self._database_url, relax_commit=relax_commit) as session:
                bind = session.get_bind()
                if getattr(getattr(bind, "dialect", None), "name", "") != "postgresql":
                    return None
                stored = session.execute(
                    statement,
                    {
                        "namespace": namespace,
                        "item_key": key,
                        "fresh": fresh,
                        "expires_at": expires_at,
                        "now": now,
                        "now_ts": now_ts,
                        "window": window_seconds,
                        "amount": amount,
                    },
                ).scalar_one()
        except Exception:
            logger.debug("Atomic rate-limit counter failed, using portable path", exc_info=True)
            return None
        payload = _json_dict(stored)
        return {
            "count": int(payload.get("count", 0) or 0),
            "window_started_at": int(payload.get("window_started_at", 0) or 0),
            "expires_at": int(expires_at.timestamp()),
        }

    def _increment_counter_db(
        self,
        namespace: str,
        key: str,
        *,
        window_seconds: int,
        amount: int,
    ) -> dict[str, Any]:
        normalized_namespace = self._normalize_namespace(namespace)
        normalized_key = self._normalize_key(key)
        # Request-throttling counters are telemetry-class: losing an increment on
        # crash softens the throttle for seconds. replay/lockout counters stay durable.
        relax_commit = normalized_namespace == "rate_limit"
        atomic = self._increment_counter_postgres(
            normalized_namespace, normalized_key, window_seconds=window_seconds, amount=amount,
            relax_commit=relax_commit,
        )
        if atomic is not None:
            return atomic
        for attempt in range(2):
            now = _utc_now()
            now_ts = int(now.timestamp())
            expires_at = now + timedelta(seconds=window_seconds)
            try:
                with app_session(self._database_url, relax_commit=relax_commit) as session:
                    row = session.scalars(
                        select(AppAuthRuntimeItem)
                        .where(
                            AppAuthRuntimeItem.namespace == normalized_namespace,
                            AppAuthRuntimeItem.item_key == normalized_key,
                        )
                        .with_for_update()
                    ).first()
                    expired_existing = bool(row is not None and self._is_expired(row.expires_at, now=now))
                    payload = {} if expired_existing else _json_dict(row.value_text if row is not None else None)
                    window_started_at = int(payload.get("window_started_at", 0) or 0)
                    if row is None or expired_existing or window_started_at + window_seconds <= now_ts:
                        window_started_at = now_ts
                        count = amount
                    else:
                        count = int(payload.get("count", 0) or 0) + amount
                    updated = {"count": count, "window_started_at": window_started_at}
                    if row is None:
                        session.add(
                            AppAuthRuntimeItem(
                                namespace=normalized_namespace,
                                item_key=normalized_key,
                                value_text=json.dumps(updated, ensure_ascii=False),
                                expires_at=expires_at,
                                created_at=now,
                                updated_at=now,
                            )
                        )
                    else:
                        row.value_text = json.dumps(updated, ensure_ascii=False)
                        row.expires_at = expires_at
                        row.updated_at = now
                    return {
                        "count": count,
                        "window_started_at": window_started_at,
                        "expires_at": int(expires_at.timestamp()),
                    }
            except IntegrityError:
                if attempt == 1:
                    raise
        raise RuntimeError("Failed to increment auth runtime counter")

    def cleanup_expired(self, batch_size: int | None = None) -> int:
        if self._use_database_backend():
            now = _utc_now()
            with app_session(self._database_url) as session:
                filters = [
                    AppAuthRuntimeItem.expires_at.is_not(None),
                    AppAuthRuntimeItem.expires_at <= now,
                ]
                if batch_size is not None:
                    rows = session.execute(
                        select(AppAuthRuntimeItem.namespace, AppAuthRuntimeItem.item_key)
                        .where(*filters)
                        .order_by(AppAuthRuntimeItem.expires_at)
                        .limit(max(1, int(batch_size)))
                    ).all()
                    if not rows:
                        return 0
                    result = session.execute(
                        delete(AppAuthRuntimeItem).where(
                            tuple_(AppAuthRuntimeItem.namespace, AppAuthRuntimeItem.item_key).in_(rows)
                        )
                    )
                    return int(result.rowcount or 0)
                result = session.execute(delete(AppAuthRuntimeItem).where(*filters))
                return int(result.rowcount or 0)
        with self._lock:
            before = len(self._memory)
            self._prune_memory_locked()
            return before - len(self._memory)

    def revoke_jti(self, jti: str, ttl_seconds: int) -> None:
        normalized = str(jti or "").strip()
        if not normalized:
            return
        # Write the tombstone before invalidating the local allow cache. In the
        # reverse order a concurrent miss can observe the pre-revocation state
        # in the gap and then re-cache "allowed" after forget() has run.
        self.set_text("revoked_jti", normalized, "1", ttl_seconds=max(1, int(ttl_seconds or 1)))
        self._jti_not_revoked.forget(normalized)

    def is_jti_revoked(self, jti: str | None, *, use_cache: bool = True) -> bool:
        normalized = str(jti or "").strip()
        if not normalized:
            return False
        # Hot path of every authenticated request: only "not revoked" is remembered, briefly.
        # Long-running privileged flows (assistant LLM/MCP grants) pass use_cache=False:
        # their per-request cost is dominated by upstream work measured in seconds, so a
        # fresh store read is noise, and cross-process revocation must not lag behind the
        # per-process positive allow-cache window.
        if use_cache and self._jti_not_revoked.is_allowed(normalized):
            return False
        generation = self._jti_not_revoked.generation
        revoked = self._jti_flight.do(
            (normalized, generation),
            lambda: self.get_text("revoked_jti", normalized) is not None,
        )
        if not revoked and generation == self._jti_not_revoked.generation:
            self._jti_not_revoked.remember(normalized)
        return revoked

    def save_refresh_token(self, jti: str, payload: dict[str, Any], ttl_seconds: int) -> None:
        self.set_json("refresh", jti, payload, ttl_seconds=max(1, int(ttl_seconds or 1)))

    def consume_refresh_token(self, jti: str) -> dict[str, Any] | None:
        payload = self.pop_json("refresh", jti)
        if isinstance(payload, dict):
            return payload
        return None

    def complete_refresh_rotation(
        self,
        old_jti: str,
        replacement: dict[str, Any],
        *,
        grace_ttl_seconds: int,
        revoke_ttl_seconds: int,
    ) -> dict[str, Any] | None:
        """Commit one replacement, or return the concurrent winner's pair.

        Token preparation happens before this short transaction. A failed
        preparation/commit leaves the old refresh usable; no polling or lease
        is needed because consumption and publication commit together.
        """
        payload = {key: replacement[key] for key in (
            "access_token", "refresh_token", "access_ttl_seconds",
            "refresh_ttl_seconds", "user", "session_id",
        )}
        self._jti_not_revoked.forget(str(old_jti or "").strip())
        entries = [
            ("refresh", replacement["_refresh_jti"], json.dumps(replacement["_refresh_state"]),
             int(replacement["refresh_ttl_seconds"])),
            ("refresh_grace", old_jti, json.dumps(payload), int(grace_ttl_seconds)),
            ("revoked_jti", old_jti, "1", int(revoke_ttl_seconds)),
        ]
        if self._use_database_backend():
            with app_session(self._database_url) as session:
                now = _utc_now()
                # DELETE ... RETURNING also serializes competing writers on
                # SQLite tests; SELECT FOR UPDATE alone would not do so.
                consumed = session.execute(
                    delete(AppAuthRuntimeItem).where(
                        AppAuthRuntimeItem.namespace == "refresh",
                        AppAuthRuntimeItem.item_key == old_jti,
                        AppAuthRuntimeItem.expires_at > now,
                    ).returning(AppAuthRuntimeItem.value_text)
                ).scalar_one_or_none()
                if consumed is None:
                    winner = session.get(AppAuthRuntimeItem, {
                        "namespace": "refresh_grace", "item_key": old_jti,
                    })
                    if winner is not None and not self._is_expired(winner.expires_at, now=now):
                        return _json_dict(winner.value_text)
                    return None
                for namespace, key, value, ttl in entries:
                    session.add(AppAuthRuntimeItem(
                        namespace=namespace, item_key=key, value_text=value,
                        expires_at=now + timedelta(seconds=max(1, ttl)),
                        created_at=now, updated_at=now,
                    ))
            return payload
        with self._lock:
            self._prune_memory_locked()
            old_key = self._full_key("refresh", old_jti)
            if old_key not in self._memory:
                return self.get_refresh_rotation_grace(old_jti)
            now_ts = _utc_ts()
            self._memory.pop(old_key)
            for namespace, key, value, ttl in entries:
                self._memory[self._full_key(namespace, key)] = (now_ts + max(1, ttl), value)
            return payload

    def save_refresh_rotation_grace(self, old_jti: str, payload: dict[str, Any], ttl_seconds: int) -> None:
        """Store newly issued tokens so a parallel refresh with old_jti can reuse them."""
        normalized = str(old_jti or "").strip()
        if not normalized or not isinstance(payload, dict):
            return
        self.set_json(
            "refresh_grace",
            normalized,
            payload,
            ttl_seconds=max(1, int(ttl_seconds or 1)),
        )

    def get_refresh_rotation_grace(self, old_jti: str) -> dict[str, Any] | None:
        normalized = str(old_jti or "").strip()
        if not normalized:
            return None
        payload = self.get_json("refresh_grace", normalized)
        return payload if isinstance(payload, dict) else None

    def wait_refresh_rotation_grace(
        self,
        old_jti: str,
        *,
        attempts: int = 6,
        sleep_seconds: float = 0.05,
    ) -> dict[str, Any] | None:
        """Briefly poll grace store for in-flight parallel refresh winners."""
        for index in range(max(1, int(attempts))):
            payload = self.get_refresh_rotation_grace(old_jti)
            if payload:
                return payload
            if index + 1 < max(1, int(attempts)):
                time.sleep(max(0.0, float(sleep_seconds)))
        return None

    def note_refresh_rotation_grace_hit(self, old_jti: str, *, ttl_seconds: int) -> int:
        """Count serves of the rotation-grace payload of one rotated jti.

        M-6: the first serve inside the grace window covers the legitimate
        parallel-refresh race; a repeat means the rotated token was replayed
        and the caller must treat the token family as compromised.
        """
        normalized = str(old_jti or "").strip()
        if not normalized:
            return 0
        counter = self.increment_counter(
            "refresh_grace_hits",
            normalized,
            window_seconds=max(1, int(ttl_seconds or 1)),
        )
        return int(counter.get("count", 0) or 0)

    def save_login_challenge(self, challenge_id: str, payload: dict[str, Any], ttl_seconds: int) -> None:
        self.set_json("login_challenge", challenge_id, payload, ttl_seconds=max(1, int(ttl_seconds or 1)))

    def get_login_challenge(self, challenge_id: str) -> dict[str, Any] | None:
        payload = self.get_json("login_challenge", challenge_id)
        return payload if isinstance(payload, dict) else None

    def consume_login_challenge(self, challenge_id: str) -> dict[str, Any] | None:
        payload = self.pop_json("login_challenge", challenge_id)
        return payload if isinstance(payload, dict) else None

    def delete_login_challenge(self, challenge_id: str) -> None:
        self.delete("login_challenge", challenge_id)

    def save_webauthn_challenge(self, challenge_id: str, payload: dict[str, Any], ttl_seconds: int) -> None:
        self.set_json("webauthn_challenge", challenge_id, payload, ttl_seconds=max(1, int(ttl_seconds or 1)))

    def pop_webauthn_challenge(self, challenge_id: str) -> dict[str, Any] | None:
        payload = self.pop_json("webauthn_challenge", challenge_id)
        return payload if isinstance(payload, dict) else None

    def get_webauthn_challenge(self, challenge_id: str) -> dict[str, Any] | None:
        payload = self.get_json("webauthn_challenge", challenge_id)
        return payload if isinstance(payload, dict) else None


auth_runtime_store_service = AuthRuntimeStoreService()
