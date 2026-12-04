"""Durable authoritative quota and audit operations for assistant web tools."""
from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import ROUND_CEILING, Decimal

from sqlalchemy import case, func, select, text, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from backend.appdb.db import app_session, apply_postgres_local_timeouts, is_transient_lock_error, run_with_transient_lock_retry
from backend.appdb.models import AppAssistantWebOperation, AppAssistantWebQuotaKey

logger = logging.getLogger(__name__)

GLOBAL_QUOTA_USER_ID = 0
STATUS_AUTHORIZED = "authorized"
TERMINAL_STATUSES = {"succeeded", "failed", "cancelled", "response_too_large"}
_COST_PRECISION = Decimal("0.000001")


class WebOperationsUnavailable(RuntimeError):
    """Authoritative quota/audit storage is unavailable."""


class WebOperationConflict(RuntimeError):
    """The idempotency key was replayed with different target metadata."""


@dataclass(slots=True)
class WebQuotaExceeded(RuntimeError):
    scope: str
    retry_after_seconds: int = 3600

    def __str__(self) -> str:
        return f"assistant web quota exceeded: {self.scope}"


@dataclass(slots=True)
class AuthorizedWebOperation:
    operation_id: str
    replayed: bool = False


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _month_start(now: datetime) -> datetime:
    return now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _lock_keys(session, keys: list[tuple[int, str]]) -> None:
    for user_id, scope in sorted(keys):
        lock = (
            select(AppAssistantWebQuotaKey)
            .where(
                AppAssistantWebQuotaKey.user_id == user_id,
                AppAssistantWebQuotaKey.quota_scope == scope,
            )
            .with_for_update()
        )
        if session.scalar(lock) is not None:
            continue
        try:
            with session.begin_nested():
                session.add(AppAssistantWebQuotaKey(user_id=user_id, quota_scope=scope, updated_at=_utcnow()))
                session.flush()
        except IntegrityError:
            # A concurrent first admission created the lock key.
            session.execute(lock).scalar_one()


def _quota_usage(session, *, user_id: int, tool: str, hour_start: datetime, month_start: datetime):
    """Read all admission counters in one scan of the narrowest monthly/hourly range."""
    since = min(hour_start, month_start)
    user_match = AppAssistantWebOperation.user_id == user_id
    hour_match = AppAssistantWebOperation.authorized_at >= hour_start
    month_match = AppAssistantWebOperation.authorized_at >= month_start
    counted = case((month_match, AppAssistantWebOperation.estimated_cost_usd), else_=0)
    row = session.execute(
        select(
            func.coalesce(func.sum(case((user_match & hour_match, 1), else_=0)), 0),
            func.coalesce(func.sum(case((hour_match, 1), else_=0)), 0),
            func.coalesce(func.sum(case((user_match & month_match, 1), else_=0)), 0),
            func.coalesce(func.sum(case((month_match, 1), else_=0)), 0),
            func.coalesce(func.sum(counted), 0),
        ).where(
            AppAssistantWebOperation.tool == tool,
            AppAssistantWebOperation.authorized_at >= since,
        )
    ).one()
    return int(row[0] or 0), int(row[1] or 0), int(row[2] or 0), int(row[3] or 0), Decimal(row[4] or 0)


def _prepare_durable_write(session) -> None:
    apply_postgres_local_timeouts(session, lock_timeout_ms=2000, statement_timeout_ms=5000)
    if session.get_bind().dialect.name == "postgresql":
        # This transaction is authoritative even on workers that relax commits for telemetry.
        session.execute(text("SET LOCAL synchronous_commit = on"))


def _authorize_once(
    *,
    user_id: int,
    tool: str,
    idempotency_key: str,
    target_sha256: str,
    host: str | None,
    target_chars: int,
    per_user_hourly_limit: int,
    global_hourly_limit: int,
    per_user_monthly_limit: int,
    global_monthly_limit: int,
    monthly_budget_usd: float,
    estimated_cost_usd: float,
    database_url: str | None = None,
) -> AuthorizedWebOperation:
    if user_id <= 0 or tool not in {"websearch", "webfetch"}:
        raise ValueError("invalid assistant web operation scope")
    if not (1 <= len(idempotency_key) <= 80) or len(target_sha256) != 64:
        raise ValueError("invalid assistant web operation evidence")

    try:
        with app_session(database_url) as session:
            _prepare_durable_write(session)
            # Lock before the idempotency lookup: concurrent retries of the last available
            # slot must observe the same operation, not a quota denial or a duplicate insert.
            _lock_keys(session, [(user_id, tool), (GLOBAL_QUOTA_USER_ID, tool)])
            now = _utcnow()
            hour_start = now - timedelta(hours=1)
            month_start = _month_start(now)
            existing = session.scalar(
                select(AppAssistantWebOperation).where(
                    AppAssistantWebOperation.user_id == user_id,
                    AppAssistantWebOperation.tool == tool,
                    AppAssistantWebOperation.idempotency_key == idempotency_key,
                )
            )
            if existing is not None:
                if existing.target_sha256 != target_sha256 or (existing.host or None) != (host or None):
                    raise WebOperationConflict("assistant web operation idempotency conflict")
                if existing.status != STATUS_AUTHORIZED or _as_utc(existing.authorize_expires_at) <= now:
                    raise WebOperationConflict("assistant web operation authorization is no longer valid")
                return AuthorizedWebOperation(existing.id, replayed=True)

            user_hour_count, global_hour_count, user_month_count, global_month_count, month_cost = _quota_usage(
                session, user_id=user_id, tool=tool, hour_start=hour_start, month_start=month_start,
            )
            if user_hour_count >= per_user_hourly_limit:
                raise WebQuotaExceeded("user_hourly")
            if global_hour_count >= global_hourly_limit:
                raise WebQuotaExceeded("global_hourly")
            if user_month_count >= per_user_monthly_limit:
                raise WebQuotaExceeded("user_monthly", retry_after_seconds=86400)
            if global_month_count >= global_monthly_limit:
                raise WebQuotaExceeded("global_monthly", retry_after_seconds=86400)
            estimated_cost = Decimal(0)
            if tool == "websearch":
                estimated_cost = Decimal(str(estimated_cost_usd)).quantize(_COST_PRECISION, rounding=ROUND_CEILING)
                budget = Decimal(str(monthly_budget_usd))
                if budget <= 0 or month_cost + estimated_cost > budget:
                    raise WebQuotaExceeded("monthly_budget", retry_after_seconds=86400)

            operation_id = uuid.uuid4().hex
            session.add(
                AppAssistantWebOperation(
                    id=operation_id,
                    user_id=user_id,
                    tool=tool,
                    idempotency_key=idempotency_key,
                    target_sha256=target_sha256,
                    host=host,
                    target_chars=target_chars,
                    status=STATUS_AUTHORIZED,
                    estimated_cost_usd=estimated_cost,
                    authorized_at=now,
                    authorize_expires_at=now + timedelta(seconds=180),
                    created_at=now,
                    updated_at=now,
                )
            )
        return AuthorizedWebOperation(operation_id)
    except (WebQuotaExceeded, WebOperationConflict):
        raise
    except IntegrityError as exc:
        raise WebOperationConflict("assistant web operation idempotency conflict") from exc
    except SQLAlchemyError as exc:
        if is_transient_lock_error(exc):
            raise
        logger.warning("assistant web operation store unavailable: %s", type(exc).__name__)
        raise WebOperationsUnavailable("assistant web operation store unavailable") from exc


def authorize_operation(**kwargs) -> AuthorizedWebOperation:
    """Authorize one durable web operation, retrying only transient lock contention."""
    try:
        return run_with_transient_lock_retry(lambda: _authorize_once(**kwargs))
    except Exception as exc:
        if is_transient_lock_error(exc):
            raise WebOperationsUnavailable("assistant web quota store is locked") from exc
        raise


def _complete_operation_once(
    operation_id: str,
    *,
    outcome: str,
    response_status: int | None = None,
    response_bytes: int | None = None,
    error_code: str | None = None,
    expected_user_id: int | None = None,
    expected_tool: str | None = None,
    expected_target_sha256: str | None = None,
    expected_host: str | None = None,
    database_url: str | None = None,
) -> bool:
    """Record the terminal outcome once; duplicate deliveries are harmless no-ops."""
    if outcome not in {"ok", "error", "cancelled", "response_too_large", "provider_rejected", "provider_error"}:
        raise ValueError("invalid assistant web outcome")
    now = _utcnow()
    terminal = {
        "ok": "succeeded",
        "cancelled": "cancelled",
        "response_too_large": "response_too_large",
    }.get(outcome, "failed")
    conditions = [
        AppAssistantWebOperation.id == operation_id,
        AppAssistantWebOperation.status == STATUS_AUTHORIZED,
    ]
    if expected_user_id is not None:
        conditions.append(AppAssistantWebOperation.user_id == int(expected_user_id))
    if expected_tool is not None:
        conditions.append(AppAssistantWebOperation.tool == expected_tool)
    if expected_target_sha256 is not None:
        conditions.append(AppAssistantWebOperation.target_sha256 == expected_target_sha256)
    if expected_host is not None:
        conditions.append(AppAssistantWebOperation.host == expected_host)
    try:
        with app_session(database_url) as session:
            _prepare_durable_write(session)
            result = session.execute(
                update(AppAssistantWebOperation)
                .where(*conditions)
                .values(
                    status=terminal,
                    outcome=outcome,
                    response_status=response_status,
                    response_bytes=response_bytes,
                    error_code=error_code,
                    completed_at=now,
                    updated_at=now,
                )
            )
            return bool(result.rowcount)
    except SQLAlchemyError as exc:
        if is_transient_lock_error(exc):
            raise
        logger.warning("assistant web outcome write failed operation_id=%s: %s", operation_id, type(exc).__name__)
        raise WebOperationsUnavailable("assistant web operation store unavailable") from exc


def complete_operation(operation_id: str, **kwargs) -> bool:
    """Record a terminal outcome, retrying only transient lock contention."""
    try:
        return run_with_transient_lock_retry(lambda: _complete_operation_once(operation_id, **kwargs))
    except Exception as exc:
        if is_transient_lock_error(exc):
            raise WebOperationsUnavailable("assistant web operation store is locked") from exc
        raise


def get_operation_evidence(
    operation_id: str,
    *,
    user_id: int,
    tool: str,
    database_url: str | None = None,
) -> tuple[str, str, str | None] | None:
    """Return ``(status, target_sha256, host)`` for one owner-scoped operation."""
    try:
        with app_session(database_url) as session:
            row = session.execute(
                select(AppAssistantWebOperation.status, AppAssistantWebOperation.target_sha256, AppAssistantWebOperation.host)
                .where(
                    AppAssistantWebOperation.id == operation_id,
                    AppAssistantWebOperation.user_id == int(user_id),
                    AppAssistantWebOperation.tool == tool,
                )
            ).first()
    except SQLAlchemyError as exc:
        raise WebOperationsUnavailable("assistant web operation store unavailable") from exc
    if row is None:
        return None
    return str(row[0]), str(row[1]), row[2]


def usage_statistics(*, database_url: str | None = None) -> dict:
    """Aggregate secret-free usage/cost statistics for administrative observability."""
    now = _utcnow()
    hour_start = now - timedelta(hours=1)
    month_start = _month_start(now)
    with app_session(database_url) as session:
        rows = session.execute(
            select(
                AppAssistantWebOperation.user_id,
                AppAssistantWebOperation.tool,
                func.count().label("operations"),
                func.sum(AppAssistantWebOperation.estimated_cost_usd).label("estimated_cost_usd"),
                func.sum(case((AppAssistantWebOperation.outcome.in_(["provider_rejected", "provider_error"]), 1), else_=0)).label("provider_errors"),
                func.sum(case((AppAssistantWebOperation.status == "succeeded", 1), else_=0)).label("succeeded"),
                func.sum(case((AppAssistantWebOperation.status == "failed", 1), else_=0)).label("failed"),
                func.sum(case((AppAssistantWebOperation.status == "cancelled", 1), else_=0)).label("cancelled"),
                func.sum(case((AppAssistantWebOperation.status == "response_too_large", 1), else_=0)).label("response_too_large"),
            )
            .where(AppAssistantWebOperation.authorized_at >= month_start)
            .group_by(AppAssistantWebOperation.user_id, AppAssistantWebOperation.tool)
        ).all()
        hourly = int(session.scalar(select(func.count()).select_from(AppAssistantWebOperation).where(AppAssistantWebOperation.authorized_at >= hour_start)) or 0)
    users = []
    total_cost = 0.0
    provider_errors = 0
    operations = 0
    succeeded = 0
    failed = 0
    cancelled = 0
    response_too_large = 0
    for user_id, tool, count, cost, errors, ok_count, failed_count, cancelled_count, too_large_count in rows:
        count = int(count or 0)
        cost_value = float(cost or 0)
        error_value = int(errors or 0)
        ok_value = int(ok_count or 0)
        failed_value = int(failed_count or 0)
        cancelled_value = int(cancelled_count or 0)
        too_large_value = int(too_large_count or 0)
        operations += count
        total_cost += cost_value
        provider_errors += error_value
        succeeded += ok_value
        failed += failed_value
        cancelled += cancelled_value
        response_too_large += too_large_value
        users.append({
            "user_id": int(user_id),
            "tool": tool,
            "operations": count,
            "estimated_cost_usd": cost_value,
            "provider_errors": error_value,
            "succeeded": ok_value,
            "failed": failed_value,
            "cancelled": cancelled_value,
            "response_too_large": too_large_value,
        })
    return {
        "monthly_operations": operations,
        "hourly_operations": hourly,
        "estimated_cost_usd": total_cost,
        "provider_errors": provider_errors,
        "succeeded_operations": succeeded,
        "failed_operations": failed,
        "cancelled_operations": cancelled,
        "response_too_large_operations": response_too_large,
        "users": sorted(users, key=lambda item: (item["user_id"], item["tool"])),
    }
