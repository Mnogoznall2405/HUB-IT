from __future__ import annotations

import importlib
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

appdb_module = importlib.import_module("backend.appdb.db")
connection_module = importlib.import_module("backend.database.connection")


class _FakeQueue:
    def __init__(self, size: int) -> None:
        self._size = size

    def qsize(self) -> int:
        return self._size


class _FakePyodbcPool:
    def __init__(self, *, capacity: int, created: int, idle: int) -> None:
        self._pool_size = capacity
        self._created = created
        self._pool = _FakeQueue(idle)


class _FakeSqlAlchemyPool:
    def __init__(self, *, size: int, checked_in: int, checked_out: int, overflow: int) -> None:
        self._size = size
        self._checked_in = checked_in
        self._checked_out = checked_out
        self._overflow = overflow

    def size(self) -> int:
        return self._size

    def checkedin(self) -> int:
        return self._checked_in

    def checkedout(self) -> int:
        return self._checked_out

    def overflow(self) -> int:
        return self._overflow


class _FakeEngine:
    def __init__(self, pool) -> None:
        self.pool = pool


def test_sqlserver_pool_metrics_are_aggregated_without_connection_strings(monkeypatch):
    monkeypatch.setattr(
        connection_module,
        "_POOLS",
        {
            "secret-a": _FakePyodbcPool(capacity=10, created=5, idle=2),
            "secret-b": _FakePyodbcPool(capacity=10, created=3, idle=3),
        },
    )

    metrics = connection_module.sql_server_pool_metrics()

    assert metrics == {"pools": 2, "capacity": 20, "created": 8, "idle": 5, "in_use": 3}
    assert "secret" not in str(metrics)


def test_appdb_pool_metrics_are_aggregated_without_database_urls(monkeypatch):
    monkeypatch.setattr(
        appdb_module,
        "_engines",
        {
            "postgresql://secret-a": _FakeEngine(_FakeSqlAlchemyPool(size=5, checked_in=3, checked_out=2, overflow=1)),
            "postgresql://secret-b": _FakeEngine(_FakeSqlAlchemyPool(size=5, checked_in=5, checked_out=0, overflow=0)),
        },
    )

    metrics = appdb_module.app_database_pool_metrics()

    assert metrics == {"engines": 2, "size": 10, "checked_in": 8, "checked_out": 2, "overflow": 1}
    assert "secret" not in str(metrics)

def test_appdb_event_metrics_count_sqlite_checkout_without_pool_introspection(monkeypatch):
    engine = appdb_module._build_engine("sqlite:///:memory:")
    monkeypatch.setattr(appdb_module, "_engines", {"sqlite:///:memory:": engine})

    with engine.connect():
        metrics = appdb_module.app_database_pool_metrics()
        assert metrics["checked_out"] == 1
        assert metrics["size"] == 1
        assert metrics["checked_in"] == 0

    metrics = appdb_module.app_database_pool_metrics()
    assert metrics["checked_out"] == 0
    assert metrics["size"] == 1
    assert metrics["checked_in"] == 1

