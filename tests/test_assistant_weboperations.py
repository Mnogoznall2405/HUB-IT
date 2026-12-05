from __future__ import annotations

import os
import runpy
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Barrier

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from alembic.migration import MigrationContext
from alembic.operations import Operations

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("ENVIRONMENT", "development")

from backend.appdb.db import app_session, get_app_engine, initialize_app_schema  # noqa: E402
from backend.appdb.models import AppAssistantWebOperation  # noqa: E402
from backend.api.deps import get_current_admin_user  # noqa: E402
from backend.api.v1.settings import router as settings_router  # noqa: E402
from backend.config import config  # noqa: E402
from backend.services.user_service import user_service  # noqa: E402
from backend.assistant_gateway.weboperations import (  # noqa: E402
    WebOperationConflict,
    WebQuotaExceeded,
    authorize_operation,
    complete_operation,
    usage_statistics,
)

REVISION = WEB_ROOT / "backend" / "alembic" / "versions" / "20261204_0188_assistant_web_operations.py"


def _database_url(tmp_path):
    return f"sqlite+pysqlite:///{(tmp_path / 'assistant-web-operations.db').as_posix()}"


def _kwargs(database_url, **overrides):
    value = {
        "user_id": 42,
        "tool": "websearch",
        "idempotency_key": "operation-key",
        "target_sha256": "a" * 64,
        "host": None,
        "target_chars": 11,
        "per_user_hourly_limit": 2,
        "global_hourly_limit": 10,
        "per_user_monthly_limit": 10,
        "global_monthly_limit": 20,
        "monthly_budget_usd": 1.0,
        "estimated_cost_usd": 0.007,
        "database_url": database_url,
    }
    value.update(overrides)
    return value


@pytest.fixture
def database_url(tmp_path):
    url = _database_url(tmp_path)
    initialize_app_schema(url, force=True)
    return url


def test_authorize_is_durable_idempotent_and_completion_is_single_transition(database_url):
    first = authorize_operation(**_kwargs(database_url))
    replay = authorize_operation(**_kwargs(database_url))

    assert replay.operation_id == first.operation_id
    assert replay.replayed is True
    with app_session(database_url) as session:
        count = session.query(AppAssistantWebOperation).count()
    assert count == 1

    assert complete_operation(first.operation_id, outcome="ok", response_status=200, database_url=database_url) is True
    assert complete_operation(first.operation_id, outcome="error", response_status=500, database_url=database_url) is False

    stats = usage_statistics(database_url=database_url)
    assert stats["monthly_operations"] == 1
    assert stats["estimated_cost_usd"] == pytest.approx(0.007)
    assert stats["users"][0]["user_id"] == 42


def test_idempotency_conflict_and_quota_fail_closed(database_url):
    authorize_operation(**_kwargs(database_url))
    with pytest.raises(WebOperationConflict):
        authorize_operation(**_kwargs(database_url, target_sha256="b" * 64))

    authorize_operation(**_kwargs(database_url, idempotency_key="second"))
    with pytest.raises(WebQuotaExceeded) as excinfo:
        authorize_operation(**_kwargs(database_url, idempotency_key="third"))
    assert excinfo.value.scope == "user_hourly"

    with app_session(database_url) as session:
        count = session.query(AppAssistantWebOperation).count()
    assert count == 2


def test_monthly_budget_uses_estimate_not_provider_billing(database_url):
    authorize_operation(**_kwargs(database_url, monthly_budget_usd=0.007))
    with pytest.raises(WebQuotaExceeded) as excinfo:
        authorize_operation(**_kwargs(database_url, idempotency_key="over-budget", monthly_budget_usd=0.007))
    assert excinfo.value.scope == "monthly_budget"

    with pytest.raises(WebQuotaExceeded) as zero_budget:
        authorize_operation(**_kwargs(database_url, idempotency_key="zero-budget", monthly_budget_usd=0.0))
    assert zero_budget.value.scope == "monthly_budget"


def test_exact_decimal_budget_allows_two_price_points_at_boundary(database_url):
    authorize_operation(**_kwargs(database_url, monthly_budget_usd=0.3, estimated_cost_usd=0.1))
    authorize_operation(**_kwargs(
        database_url, idempotency_key="second", monthly_budget_usd=0.3, estimated_cost_usd=0.2
    ))
    with pytest.raises(WebQuotaExceeded) as excinfo:
        authorize_operation(**_kwargs(
            database_url, idempotency_key="third", per_user_hourly_limit=3, monthly_budget_usd=0.3
        ))
    assert excinfo.value.scope == "monthly_budget"


def test_postgresql_concurrent_admissions_and_terminal_transition():
    url = os.getenv("ASSISTANT_WEB_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Requires a fresh, migrated loopback PostgreSQL test database")
    target = make_url(url)
    assert target.get_backend_name() == "postgresql"
    assert target.host in {"127.0.0.1", "::1"} and target.database.endswith("_test")
    assert usage_statistics(database_url=url)["monthly_operations"] == 0, "Use an empty ledger"

    def race(fn, count):
        gate = Barrier(count, timeout=10)

        def run(index):
            gate.wait()
            return fn(index)

        with ThreadPoolExecutor(max_workers=count) as pool:
            return list(pool.map(run, range(count)))

    # Concurrent retry after a lost HTTP response must return the same record even
    # if the first caller used the last available slot.
    replay_results = race(lambda _: authorize_operation(**_kwargs(
        url, tool="webfetch", per_user_hourly_limit=1, global_hourly_limit=1
    )), 4)
    assert len({result.operation_id for result in replay_results}) == 1
    assert sum(not result.replayed for result in replay_results) == 1

    def admit(index):
        try:
            return authorize_operation(**_kwargs(
                url, user_id=50 + index % 2, idempotency_key=f"search-{index}", per_user_hourly_limit=1,
                global_hourly_limit=3, monthly_budget_usd=0.014,
            )).operation_id
        except WebQuotaExceeded as exc:
            assert exc.scope == "user_hourly"
            return None

    search_ids = [result for result in race(admit, 8) if result]
    assert len(search_ids) == 2
    with pytest.raises(WebQuotaExceeded) as budget:
        authorize_operation(**_kwargs(url, user_id=52, global_hourly_limit=3, monthly_budget_usd=0.014))
    assert budget.value.scope == "monthly_budget"
    authorize_operation(**_kwargs(url, user_id=52, global_hourly_limit=3))
    with pytest.raises(WebQuotaExceeded) as global_limit:
        authorize_operation(**_kwargs(url, user_id=53, global_hourly_limit=3))
    assert global_limit.value.scope == "global_hourly"

    operation = replay_results[0].operation_id
    results = race(lambda _: complete_operation(operation, outcome="cancelled", database_url=url), 3)
    assert results.count(True) == 1
    get_app_engine(url).dispose()
    stats = usage_statistics(database_url=url)
    assert stats["monthly_operations"] == 4
    assert stats["cancelled_operations"] == 1
    assert stats["estimated_cost_usd"] == pytest.approx(0.021)
    assert {item["user_id"] for item in stats["users"]} == {42, 50, 51, 52}


def test_terminal_or_expired_authorization_replay_is_rejected(database_url):
    first = authorize_operation(**_kwargs(database_url))
    assert complete_operation(first.operation_id, outcome="ok", database_url=database_url) is True
    with pytest.raises(WebOperationConflict):
        authorize_operation(**_kwargs(database_url))

    second = authorize_operation(**_kwargs(database_url, idempotency_key="expiring"))
    with app_session(database_url) as session:
        row = session.get(AppAssistantWebOperation, second.operation_id)
        row.authorize_expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
    with pytest.raises(WebOperationConflict):
        authorize_operation(**_kwargs(database_url, idempotency_key="expiring"))


def test_admin_usage_endpoint_returns_secret_free_aggregates(database_url, monkeypatch):
    monkeypatch.setattr(config.app_db, "database_url", database_url, raising=False)
    monkeypatch.setattr(user_service, "list_users", lambda: [{"id": 42, "username": "assistant-user", "full_name": "Assistant User"}])
    first = authorize_operation(**_kwargs(database_url))
    assert complete_operation(first.operation_id, outcome="provider_error", response_status=502, database_url=database_url) is True

    app = FastAPI()
    app.include_router(settings_router, prefix="/api/v1/settings")
    app.dependency_overrides[get_current_admin_user] = lambda: object()
    response = TestClient(app).get("/api/v1/settings/app/assistant-web/usage")

    assert response.status_code == 200
    payload = response.json()
    assert payload["monthly_operations"] == 1
    assert payload["provider_errors"] == 1
    assert payload["failed_operations"] == 1
    assert payload["estimated_cost_usd"] == pytest.approx(0.007)
    assert payload["users"] == [
        {
            "user_id": 42,
            "username": "assistant-user",
            "full_name": "Assistant User",
            "tool": "websearch",
            "operations": 1,
            "estimated_cost_usd": pytest.approx(0.007),
            "provider_errors": 1,
            "succeeded": 0,
            "failed": 1,
            "cancelled": 0,
            "response_too_large": 0,
        }
    ]
    serialized = str(payload).lower()
    assert "target" not in serialized
    assert "operation-key" not in serialized


def test_migration_upgrade_and_downgrade_on_sqlite():
    namespace = runpy.run_path(str(REVISION))
    engine = create_engine("sqlite+pysqlite:///:memory:", future=True)
    with engine.begin() as connection:
        operations = Operations(MigrationContext.configure(connection))
        for name in ("upgrade", "downgrade"):
            namespace[name].__globals__["op"] = operations
        namespace["_scope"] = lambda: "app"
        namespace["upgrade"]()
        tables = set(connection.exec_driver_sql("SELECT name FROM sqlite_master WHERE type='table'").scalars())
        assert {"assistant_web_operations", "assistant_web_quota_keys"} <= tables
        indexes = set(connection.exec_driver_sql("SELECT name FROM sqlite_master WHERE type='index'").scalars())
        assert "ix_app_assistant_web_operations_authorized" in indexes
        namespace["downgrade"]()
        tables = set(connection.exec_driver_sql("SELECT name FROM sqlite_master WHERE type='table'").scalars())
        assert "assistant_web_operations" not in tables
        assert "assistant_web_quota_keys" not in tables
