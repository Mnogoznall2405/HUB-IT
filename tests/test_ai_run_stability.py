"""A1: worker resilience — driver timeouts, bounded tool calls, liveness/watchdog.

Every scenario uses fakes/events — no real hangs, no external systems.
Unit-level tests are justified here: the failures they cover (thread hangs,
driver timeouts, watchdog false reaps) cannot be reproduced through the HTTP
boundary without real infrastructure stalls.
"""
from __future__ import annotations

import asyncio
import os
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pydantic
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

import conftest
from backend.ai_chat import service as service_module
from backend.ai_chat.tools import registry as registry_module
from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import AiToolExecutionContext
from backend.ai_chat.tools.registry import (
    AiToolRegistry,
    ai_tool_executor_stats,
    ai_tool_leaked_count,
)
from backend.appdb.models import (
    AppAiBot,
    AppAiBotConversation,
    AppAiBotRun,
    AppGlobalSetting,
    AppUser,
)


@pytest.fixture(autouse=True)
def _fresh_tool_executor():
    """P0-1: executor is module-global — isolate capacity accounting per test."""
    registry_module._reset_tool_executor_state_for_tests()
    yield
    registry_module._reset_tool_executor_state_for_tests()


# --------------------------------------------------------------------------
# SQL Server scoped statement timeout (connection.py)
# --------------------------------------------------------------------------


class _FakePooledConn:
    def __init__(self) -> None:
        self.timeout = 0
        self.commits = 0
        self.rollbacks = 0

    def commit(self) -> None:
        self.commits += 1

    def rollback(self) -> None:
        self.rollbacks += 1


class _StubPool:
    def __init__(self, conn: _FakePooledConn) -> None:
        self.conn = conn
        self.released: list[_FakePooledConn] = []
        self.discarded: list[_FakePooledConn] = []
        self.ping_timeout = None
        self.wait_timeout = None

    def acquire(self, *, ping_timeout=None, wait_timeout=None) -> _FakePooledConn:
        self.ping_timeout = ping_timeout
        self.wait_timeout = wait_timeout
        return self.conn

    def release(self, conn) -> None:
        self.released.append(conn)

    def discard(self, conn) -> None:
        self.discarded.append(conn)


def _manager_with_pool(pool: _StubPool, **overrides):
    from backend.database.connection import DatabaseConnectionManager

    mgr = DatabaseConnectionManager.__new__(DatabaseConnectionManager)
    mgr._pool = pool
    mgr._query_timeout = overrides.get("query_timeout")
    return mgr


def test_scoped_query_timeout_applied_and_restored_before_release():
    conn = _FakePooledConn()
    conn.timeout = 0
    pool = _StubPool(conn)
    mgr = _manager_with_pool(pool, query_timeout=45)
    with mgr.get_connection() as c:
        assert c.timeout == 45
    assert conn.timeout == 0  # restored — pooled conn must not leak the AI timeout
    assert pool.ping_timeout == 45  # P0: the AI timeout covers the idle ping too
    assert mgr._pool.released == [conn]
    assert mgr._pool.discarded == []


def test_contextvar_timeout_applies_only_inside_scope():
    from backend.database.connection import ai_sql_query_timeout, sql_query_timeout_scope

    conn = _FakePooledConn()
    mgr = _manager_with_pool(_StubPool(conn))
    with mgr.get_connection() as c:
        assert c.timeout == 0  # no scope -> driver default untouched
    token = ai_sql_query_timeout.set(33)
    try:
        with mgr.get_connection() as c:
            assert c.timeout == 33
    finally:
        ai_sql_query_timeout.reset(token)
    assert conn.timeout == 0
    with sql_query_timeout_scope(21):
        with mgr.get_connection() as c:
            assert c.timeout == 21
    assert conn.timeout == 0


def test_absolute_sql_deadline_shrinks_each_later_checkout(monkeypatch):
    from backend.database.connection import ai_sql_query_deadline, ai_sql_query_timeout

    conn = _FakePooledConn()
    pool = _StubPool(conn)
    mgr = _manager_with_pool(pool)
    monkeypatch.setattr(time, "monotonic", lambda: 1000.0)
    timeout_context = ai_sql_query_timeout.set(30)
    deadline_context = ai_sql_query_deadline.set(1010.0)
    try:
        with mgr.get_connection() as c:
            assert c.timeout == 10
        monkeypatch.setattr(time, "monotonic", lambda: 1009.6)
        with mgr.get_connection() as c:
            assert c.timeout == 1
        monkeypatch.setattr(time, "monotonic", lambda: 1010.1)
        with pytest.raises(TimeoutError, match="deadline exceeded"):
            with mgr.get_connection():
                pass
    finally:
        ai_sql_query_deadline.reset(deadline_context)
        ai_sql_query_timeout.reset(timeout_context)


def test_pool_wait_consumes_absolute_sql_deadline(monkeypatch):
    """Queue time before checkout must shrink, not reset, the driver timeout."""
    from backend.database.connection import ai_sql_query_deadline, ai_sql_query_timeout

    conn = _FakePooledConn()
    pool = _StubPool(conn)
    mgr = _manager_with_pool(pool)
    now = [1000.0]
    monkeypatch.setattr(time, "monotonic", lambda: now[0])

    original_acquire = pool.acquire

    def delayed_acquire(*, ping_timeout=None, wait_timeout=None):
        pool.wait_timeout = wait_timeout
        now[0] += 8.7
        return original_acquire(ping_timeout=ping_timeout, wait_timeout=wait_timeout)

    pool.acquire = delayed_acquire
    timeout_context = ai_sql_query_timeout.set(30)
    deadline_context = ai_sql_query_deadline.set(1010.0)
    try:
        with mgr.get_connection() as c:
            assert c.timeout == 2  # 1.3s remaining is ceil-rounded to 2s
        assert pool.wait_timeout == 10.0
    finally:
        ai_sql_query_deadline.reset(deadline_context)
        ai_sql_query_timeout.reset(timeout_context)


def test_pool_acquire_validation_and_connect_share_one_budget(monkeypatch):
    """Several stale idle connections must not multiply the acquisition deadline."""
    import queue as queue_module

    from backend.database.connection import _PyodbcConnectionPool

    now = [1000.0]
    monkeypatch.setattr(time, "monotonic", lambda: now[0])
    pool = _PyodbcConnectionPool("DRIVER=unit", pool_size=3, idle_ping_sec=1)
    pool._created = 3
    for idx in range(3):
        pool._pool.put_nowait((_FakePooledConn(), now[0] - 10.0))

    ping_budgets = []

    def slow_broken_ping(conn, *, ping_timeout=None):
        ping_budgets.append(ping_timeout)
        now[0] += 4.0
        raise RuntimeError("blackholed socket")

    monkeypatch.setattr(pool, "_ping", slow_broken_ping)
    with pytest.raises(queue_module.Empty):
        pool.acquire(wait_timeout=10)
    assert ping_budgets == [5.0, 5.0, 2.0]


def test_pool_fresh_idle_connection_does_not_pay_unneeded_ping_budget(monkeypatch):
    import queue as queue_module

    from backend.database.connection import _PyodbcConnectionPool

    now = [1000.0]
    monkeypatch.setattr(time, "monotonic", lambda: now[0])
    pool = _PyodbcConnectionPool("DRIVER=unit", pool_size=1, idle_ping_sec=30)
    conn = _FakePooledConn()
    pool._created = 1
    pool._pool.put_nowait((conn, now[0]))
    assert pool.acquire(wait_timeout=0.5) is conn

    stale = _FakePooledConn()
    pool._created = 1
    pool._pool.put_nowait((stale, now[0] - 60.0))
    with pytest.raises(queue_module.Empty):
        pool.acquire(wait_timeout=0.5)
    assert pool._pool.qsize() == 1  # budget exhaustion requeues rather than dropping a healthy conn
    assert pool._created == 1


def test_pool_connect_timeout_uses_remaining_acquisition_budget(monkeypatch):
    from backend.database.connection import _PyodbcConnectionPool

    now = [1000.0]
    monkeypatch.setattr(time, "monotonic", lambda: now[0])
    pool = _PyodbcConnectionPool("DRIVER=unit", pool_size=1, idle_ping_sec=0)
    conn = _FakePooledConn()
    connect_timeouts = []

    def fake_create_connection(*, timeout=30):
        connect_timeouts.append(timeout)
        return conn

    monkeypatch.setattr(pool, "_create_connection", fake_create_connection)
    assert pool.acquire(wait_timeout=7) is conn
    assert connect_timeouts == [7]


def test_sql_deadline_expired_while_pool_wait_is_controlled_timeout(monkeypatch):
    """A deadline-capped pool wait must not escape as an internal queue.Empty."""
    import queue

    from backend.database.connection import ai_sql_query_deadline

    conn = _FakePooledConn()
    pool = _StubPool(conn)
    mgr = _manager_with_pool(pool)

    def no_capacity_acquire(*, ping_timeout=None, wait_timeout=None):
        pool.wait_timeout = wait_timeout
        raise queue.Empty

    pool.acquire = no_capacity_acquire
    deadline_context = ai_sql_query_deadline.set(time.monotonic() + 0.25)
    try:
        with pytest.raises(TimeoutError, match="while waiting for connection checkout"):
            with mgr.get_connection():
                pass
    finally:
        ai_sql_query_deadline.reset(deadline_context)
    assert pool.wait_timeout is not None and pool.wait_timeout <= 0.25
    assert conn.commits == 0


def test_sql_deadline_expired_during_pool_checkout_prevents_execution(monkeypatch):
    from backend.database.connection import ai_sql_query_deadline

    conn = _FakePooledConn()
    pool = _StubPool(conn)
    mgr = _manager_with_pool(pool)
    now = [1000.0]
    monkeypatch.setattr(time, "monotonic", lambda: now[0])
    original_acquire = pool.acquire

    def expired_acquire(*, ping_timeout=None, wait_timeout=None):
        now[0] += 10.1
        return original_acquire(ping_timeout=ping_timeout, wait_timeout=wait_timeout)

    pool.acquire = expired_acquire
    deadline_context = ai_sql_query_deadline.set(1010.0)
    try:
        with pytest.raises(TimeoutError, match="after connection checkout"):
            with mgr.get_connection():
                pass
    finally:
        ai_sql_query_deadline.reset(deadline_context)
    assert conn.commits == 0


def test_sql_cancellation_event_cancels_active_cursor_and_discards_connection():
    """pyodbc SQLCancel is wired as best-effort driver cancellation.

    This must remain unit-level: reproducing a cross-thread ODBC cancel requires
    a real hung SQL Server statement, while the safety-critical contract here is
    the registration/discard lifecycle.
    """
    from backend.database.connection import ai_sql_cancellation_event

    class _FakeCursor:
        def __init__(self) -> None:
            self.cancel_calls = 0

        def cancel(self) -> None:
            self.cancel_calls += 1

    class _ConnWithCursor(_FakePooledConn):
        def __init__(self) -> None:
            super().__init__()
            self.created_cursor = _FakeCursor()

        def cursor(self):
            return self.created_cursor

    conn = _ConnWithCursor()
    pool = _StubPool(conn)
    mgr = _manager_with_pool(pool)
    cancellation_event = threading.Event()
    context_handle = ai_sql_cancellation_event.set(cancellation_event)
    try:
        from backend.database.connection import SqlExecutionCancelledError

        with pytest.raises(SqlExecutionCancelledError, match="cancelled before commit"):
            with mgr.get_connection() as proxied:
                assert proxied is not conn
                cursor = proxied.cursor()
                cancellation_event.set()
                deadline = time.monotonic() + 2.0
                while cursor.cancel_calls == 0 and time.monotonic() < deadline:
                    time.sleep(0.01)
                assert cursor.cancel_calls >= 1
    finally:
        ai_sql_cancellation_event.reset(context_handle)
    assert pool.discarded == [conn]
    assert pool.released == []


def test_sql_checkout_after_cancellation_never_creates_cursor():
    from backend.database.connection import ai_sql_cancellation_event

    class _FakeCursor:
        pass

    class _ConnWithCursor(_FakePooledConn):
        def cursor(self):
            self.created_cursor = _FakeCursor()
            return self.created_cursor

    conn = _ConnWithCursor()
    pool = _StubPool(conn)
    mgr = _manager_with_pool(pool)
    cancellation_event = threading.Event()
    cancellation_event.set()
    context_handle = ai_sql_cancellation_event.set(cancellation_event)
    try:
        from backend.database.connection import SqlExecutionCancelledError

        with pytest.raises(SqlExecutionCancelledError, match="cancelled before connection use"):
            with mgr.get_connection() as proxied:
                proxied.cursor()
    finally:
        ai_sql_cancellation_event.reset(context_handle)
    assert not hasattr(conn, "created_cursor")
    assert pool.discarded == [conn]


def test_sql_cursor_after_cancellation_is_refused_before_driver_statement():
    from backend.database.connection import ai_sql_cancellation_event

    class _ConnWithCursor(_FakePooledConn):
        def cursor(self):
            self.cursor_created = True
            raise AssertionError("cursor must not be created after cancellation")

    conn = _ConnWithCursor()
    pool = _StubPool(conn)
    mgr = _manager_with_pool(pool)
    cancellation_event = threading.Event()
    context_handle = ai_sql_cancellation_event.set(cancellation_event)
    try:
        from backend.database.connection import SqlExecutionCancelledError

        with pytest.raises(SqlExecutionCancelledError, match="cancelled before cursor start"):
            with mgr.get_connection() as proxied:
                cancellation_event.set()
                proxied.cursor()
    finally:
        ai_sql_cancellation_event.reset(context_handle)
    assert not hasattr(conn, "cursor_created")
    assert pool.discarded == [conn]


def test_registry_scopes_sql_cancellation_event_for_tool_execution():
    from backend.database.connection import ai_sql_cancellation_event

    observed = []

    class _ProbeTool(AiTool):
        tool_id = "a1.test.sql-cancel-probe"
        input_model = _NoArgs

        def execute(self, *, context, args) -> AiToolResult:
            observed.append(ai_sql_cancellation_event.get())
            return AiToolResult(tool_id=self.tool_id, ok=True, data={"seen": True})

    registry = _make_registry(_ProbeTool())
    context = _tool_context(["a1.test.sql-cancel-probe"])
    cancellation_event = threading.Event()
    context.cancellation_event = cancellation_event
    result, _audit = registry.execute_bounded(tool_id="a1.test.sql-cancel-probe", raw_args={}, context=context)

    assert result.ok is True
    assert len(observed) == 1
    linked_event = observed[0]
    assert linked_event is not None
    assert linked_event is not cancellation_event
    assert not linked_event.is_set()
    cancellation_event.set()
    assert linked_event.is_set()
    assert ai_sql_cancellation_event.get() is None


def test_read_tool_timeout_sets_only_linked_sql_cancellation():
    """Timeout asks this invocation's driver to stop without poisoning siblings."""
    from backend.database.connection import ai_sql_cancellation_event

    gate = threading.Event()
    observed = []

    class _SlowReadProbeTool(AiTool):
        tool_id = "itinvent.computers.search"  # classified as read-only
        input_model = _NoArgs
        timeout_sec = 0.05

        def execute(self, *, context, args) -> AiToolResult:
            observed.append(ai_sql_cancellation_event.get())
            gate.wait(timeout=5.0)
            return AiToolResult(tool_id=self.tool_id, ok=True, data={"late": True})

    registry = _make_registry(_SlowReadProbeTool())
    context = _tool_context(["itinvent.computers.search"])
    parent_event = threading.Event()
    context.cancellation_event = parent_event

    result, _audit = registry.execute_bounded(
        tool_id="itinvent.computers.search",
        raw_args={},
        context=context,
    )

    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_timeout"
    assert len(observed) == 1
    linked_event = observed[0]
    assert linked_event is not None
    assert linked_event is not parent_event
    assert linked_event.is_set()
    assert not parent_event.is_set()
    gate.set()


def test_driver_error_after_cancellation_returns_controlled_cancelled_result():
    class _DriverCancelledTool(AiTool):
        tool_id = "a1.test.driver-cancelled"
        input_model = _NoArgs

        def execute(self, *, context, args) -> AiToolResult:
            context.cancellation_event.set()
            raise RuntimeError("driver operation cancelled")

    registry = _make_registry(_DriverCancelledTool())
    context = _tool_context(["a1.test.driver-cancelled"])
    context.cancellation_event = threading.Event()
    result, _audit = registry.execute_bounded(tool_id="a1.test.driver-cancelled", raw_args={}, context=context)

    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_cancelled"
    assert "завершилось без нормального результата" in result.data["diagnostic"]["message"]


def test_sql_connection_without_cancellation_event_is_not_proxied():
    conn = _FakePooledConn()
    pool = _StubPool(conn)
    mgr = _manager_with_pool(pool)
    with mgr.get_connection() as checked_out:
        assert checked_out is conn
    assert pool.released == [conn]
    assert pool.discarded == []


def test_timeout_restore_failure_discards_connection():
    class _BadRestore(_FakePooledConn):
        _calls = 0

        def __init__(self) -> None:
            self._stored = 0
            self.commits = 0
            self.rollbacks = 0

        @property
        def timeout(self):
            return self._stored

        @timeout.setter
        def timeout(self, value):
            _BadRestore._calls += 1
            if _BadRestore._calls > 1:  # first set is the AI timeout; second is restore
                raise RuntimeError("driver gone")
            self._stored = value

    conn = _BadRestore()
    mgr = _manager_with_pool(_StubPool(conn), query_timeout=45)
    with mgr.get_connection():
        pass
    assert mgr._pool.discarded == [conn]
    assert mgr._pool.released == []


def test_sql_timeout_unreadable_fails_closed_before_execute():
    """P0-2: driver cannot even READ conn.timeout → abort before any SQL,
    connection discarded (never returned to the pool in an unknown state)."""
    from backend.database.connection import SqlStatementTimeoutUnsupportedError

    class _NoTimeout(_FakePooledConn):
        def __init__(self) -> None:
            self.commits = 0
            self.rollbacks = 0

        @property
        def timeout(self):
            raise RuntimeError("driver has no timeout")

        @timeout.setter
        def timeout(self, value):
            raise RuntimeError("driver has no timeout")

    conn = _NoTimeout()
    mgr = _manager_with_pool(_StubPool(conn), query_timeout=45)
    with pytest.raises(SqlStatementTimeoutUnsupportedError):
        with mgr.get_connection():
            pytest.fail("SQL must never execute without a verified timeout")
    assert mgr._pool.discarded == [conn]
    assert mgr._pool.released == []


def test_sql_timeout_unsettable_fails_closed():
    from backend.database.connection import SqlStatementTimeoutUnsupportedError

    class _ReadOnlyTimeout(_FakePooledConn):
        def __init__(self) -> None:
            self._stored = 0
            self.commits = 0
            self.rollbacks = 0

        @property
        def timeout(self):
            return self._stored

        @timeout.setter
        def timeout(self, value):
            raise RuntimeError("timeout read-only")

    conn = _ReadOnlyTimeout()
    mgr = _manager_with_pool(_StubPool(conn), query_timeout=45)
    with pytest.raises(SqlStatementTimeoutUnsupportedError):
        with mgr.get_connection():
            pytest.fail("SQL must never execute without a verified timeout")
    assert mgr._pool.discarded == [conn]


def test_sql_timeout_silently_ignored_fails_closed():
    """Driver accepts the set but reports a different value → fail closed."""
    from backend.database.connection import SqlStatementTimeoutUnsupportedError

    class _LyingTimeout(_FakePooledConn):
        @property
        def timeout(self):
            return 999  # driver claims a different value than what was set

        @timeout.setter
        def timeout(self, value):
            pass

    conn = _LyingTimeout()
    mgr = _manager_with_pool(_StubPool(conn), query_timeout=45)
    with pytest.raises(SqlStatementTimeoutUnsupportedError):
        with mgr.get_connection():
            pytest.fail("SQL must never execute without a verified timeout")
    assert mgr._pool.discarded == [conn]


def test_sql_timeout_restore_verify_mismatch_discards_connection():
    """Restore set succeeds but read-back differs → unknown state → discard."""
    class _RestoreMismatch(_FakePooledConn):
        _sets = 0

        def __init__(self) -> None:
            self.commits = 0
            self.rollbacks = 0

        @property
        def timeout(self):
            return 45 if _RestoreMismatch._sets < 2 else 777

        @timeout.setter
        def timeout(self, value):
            _RestoreMismatch._sets += 1

    conn = _RestoreMismatch()
    mgr = _manager_with_pool(_StubPool(conn), query_timeout=45)
    with mgr.get_connection():
        pass
    assert mgr._pool.discarded == [conn]
    assert mgr._pool.released == []


def test_next_request_gets_healthy_connection_after_discard():
    """A broken conn is discarded; the following request gets a fresh one."""
    from backend.database.connection import SqlStatementTimeoutUnsupportedError

    class _QueuePool(_StubPool):
        def __init__(self, conns) -> None:
            self.conns = list(conns)
            self.released = []
            self.discarded = []

        def acquire(self, *, ping_timeout=None, wait_timeout=None):
            return self.conns.pop(0)

    class _NoTimeout(_FakePooledConn):
        def __init__(self) -> None:
            self.commits = 0
            self.rollbacks = 0

        @property
        def timeout(self):
            raise RuntimeError("dead")

        @timeout.setter
        def timeout(self, value):
            raise RuntimeError("dead")

    bad, good = _NoTimeout(), _FakePooledConn()
    mgr = _manager_with_pool(_QueuePool([bad, good]), query_timeout=30)
    with pytest.raises(SqlStatementTimeoutUnsupportedError):
        with mgr.get_connection():
            pass
    with mgr.get_connection() as conn:
        assert conn is good
        assert conn.timeout == 30
    assert mgr._pool.released == [good]
    assert good.timeout == 0


def test_non_ai_path_never_touches_timeout_attribute():
    """P0-2: without a requested timeout the driver attribute is untouched —
    proves UI/API behavior is unchanged even for drivers lacking it."""

    class _BareConn:
        def __init__(self) -> None:
            self.commits = 0

        def commit(self):
            self.commits += 1

        def rollback(self):
            pass

    conn = _BareConn()  # no .timeout attribute at all
    mgr = _manager_with_pool(_StubPool(conn))
    with mgr.get_connection() as c:
        assert c is conn
    assert conn.commits == 1
    assert mgr._pool.released == [conn]


# --- P0 (cycle 3): idle-ping must run under the AI-scoped timeout ---


class _FakePyodbcConn:
    """pyodbc-like conn whose ping records the timeout in effect at execute."""

    def __init__(self) -> None:
        self.timeout = 0
        self.ping_timeout_seen = None
        self.cursor_calls = 0
        self.closed = False

    def cursor(self):
        conn = self

        class _Cur:
            def execute(self, _sql):
                conn.cursor_calls += 1
                conn.ping_timeout_seen = conn.timeout
                return self

            def close(self):
                pass

        return _Cur()

    def close(self):
        self.closed = True


def _pool_with(conn, *, idle_ping_sec: float = 0.0):
    """Real pool, pool slot pre-filled with a conn released 100s ago (=> ping)."""
    from backend.database.connection import _PyodbcConnectionPool

    pool = _PyodbcConnectionPool("cs", pool_size=1, idle_ping_sec=idle_ping_sec)
    pool._created = 1
    pool._pool.put_nowait((conn, time.monotonic() - 100))
    return pool


def test_idle_ping_runs_under_ai_timeout():
    from backend.database.connection import SqlStatementTimeoutUnsupportedError  # noqa: F401

    conn = _FakePyodbcConn()
    pool = _pool_with(conn)
    got = pool.acquire(ping_timeout=30)
    assert got is conn
    assert conn.cursor_calls == 1
    assert conn.ping_timeout_seen == 30  # a hung ping IS bounded by the driver now
    assert conn.timeout == 0  # restored before the conn is handed out


def test_idle_ping_without_override_is_bounded_and_restored():
    conn = _FakePyodbcConn()
    pool = _pool_with(conn)
    pool.acquire()  # non-AI path: validation is still bounded independently of query timeout
    assert conn.cursor_calls == 1
    assert conn.ping_timeout_seen == 5
    assert conn.timeout == 0  # caller-visible driver default is restored before handout


def test_idle_ping_timeout_refusal_fails_closed():
    from backend.database.connection import SqlStatementTimeoutUnsupportedError

    class _Refusing(_FakePyodbcConn):
        def __init__(self) -> None:
            self._stored = 0
            self.cursor_calls = 0
            self.closed = False
            self.ping_timeout_seen = None

        @property
        def timeout(self):
            return self._stored

        @timeout.setter
        def timeout(self, value):
            raise RuntimeError("driver refuses")

    conn = _Refusing()
    pool = _pool_with(conn)
    with pytest.raises(SqlStatementTimeoutUnsupportedError):
        pool.acquire(ping_timeout=30)
    assert conn.closed is True  # abandoned — never handed out, never repooled
    assert conn.cursor_calls == 0  # ping never ran unbounded


def test_idle_ping_broken_conn_recovers_with_fresh_connection(monkeypatch):
    class _DeadConn:
        timeout = 0

        def cursor(self):
            raise RuntimeError("link dead")

        def close(self):
            pass

    dead = _DeadConn()
    pool = _pool_with(dead)
    healthy = _FakePyodbcConn()
    monkeypatch.setattr(pool, "_create_connection", lambda **kwargs: healthy)
    got = pool.acquire(ping_timeout=30)
    assert got is healthy  # ping failure dropped the conn; next request is fine


def test_get_db_accepts_optional_query_timeout(monkeypatch):
    from backend.database import connection as conn_module

    captured = {}
    monkeypatch.setattr(conn_module, "_get_connection_pool", lambda cs: _StubPool(_FakePooledConn()))
    mgr = conn_module.get_db("TEST-DB", query_timeout=15)
    assert mgr._query_timeout == 15
    mgr_default = conn_module.get_db("TEST-DB")
    assert mgr_default._query_timeout is None


# --------------------------------------------------------------------------
# LDAP driver timeouts (ldap_security.py)
# --------------------------------------------------------------------------


def test_ldap_factory_passes_connect_and_receive_timeouts(monkeypatch):
    from backend.services import ldap_security

    servers, connections = [], []

    class _FakeServer:
        def __init__(self, *args, **kwargs):
            self.kwargs = kwargs
            servers.append(self)

    class _FakeConnection:
        def __init__(self, server, *args, **kwargs):
            self.server = server
            self.kwargs = kwargs
            connections.append(self)

    monkeypatch.setattr(ldap_security, "Server", _FakeServer)
    monkeypatch.setattr(ldap_security, "Connection", _FakeConnection)
    monkeypatch.setenv("LDAP_SECURITY", "none")
    monkeypatch.setenv("LDAP_CONNECT_TIMEOUT", "7")
    monkeypatch.setenv("LDAP_RECEIVE_TIMEOUT", "44")

    conn = ldap_security.open_ldap_connection("dc.example", user="u", password="p")
    assert servers[0].kwargs["connect_timeout"] == 7.0
    assert connections[0].kwargs["receive_timeout"] == 44.0
    assert conn.kwargs["auto_bind"] is True

    monkeypatch.delenv("LDAP_CONNECT_TIMEOUT", raising=False)
    monkeypatch.delenv("LDAP_RECEIVE_TIMEOUT", raising=False)
    ldap_security.open_ldap_connection("dc.example")
    assert servers[-1].kwargs["connect_timeout"] == 10.0  # defaults
    assert connections[-1].kwargs["receive_timeout"] == 30.0


# --------------------------------------------------------------------------
# Bounded tool execution (registry.execute_bounded)
# --------------------------------------------------------------------------


def _tool_context(tool_ids) -> AiToolExecutionContext:
    return AiToolExecutionContext(
        bot_id="bot",
        bot_title="Bot",
        conversation_id="conv",
        run_id="run-1",
        user_id=2,
        user_payload={"role": "admin"},
        effective_database_id="ITINVENT",
        enabled_tools=list(tool_ids),
        tool_settings={"max_tool_calls_per_round": 5, "max_tool_rounds": 6},
    )


class _NoArgs(pydantic.BaseModel):
    pass


class _HangingTool(AiTool):
    tool_id = "a1.test.hang"
    description = "hangs"
    input_model = _NoArgs
    timeout_sec = 0.05

    def __init__(self, delay: float = 2.0, gate: threading.Event | None = None) -> None:
        self._delay = delay
        self._gate = gate
        self.started = threading.Event()

    def execute(self, *, context, args) -> AiToolResult:
        self.started.set()
        if self._gate is not None:
            self._gate.wait(timeout=self._delay)
        else:
            time.sleep(self._delay)
        return AiToolResult(tool_id=self.tool_id, ok=True, data={"done": True})


class _QuickTool(AiTool):
    tool_id = "a1.test.quick"
    input_model = _NoArgs

    def execute(self, *, context, args) -> AiToolResult:
        return AiToolResult(tool_id=self.tool_id, ok=True, data={"answer": 42})


def _make_registry(*tools: AiTool) -> AiToolRegistry:
    registry = AiToolRegistry()
    for tool in tools:
        registry.register(tool)
    return registry


def test_bounded_tool_call_returns_controlled_timeout_error():
    registry = _make_registry(_HangingTool(delay=2.0))
    context = _tool_context(["a1.test.hang"])
    before = ai_tool_leaked_count()
    started = time.perf_counter()
    result, audit_row = registry.execute_bounded(
        tool_id="a1.test.hang", raw_args={}, context=context
    )
    elapsed = time.perf_counter() - started
    assert elapsed < 1.5  # run was freed quickly; the abandoned thread finishes later
    assert result.ok is False
    assert "таймаут" in (result.error or "").lower() or "timeout" in (result.error or "").lower()
    assert result.data["diagnostic"]["error_code"] == "tool_timeout"
    assert audit_row["status"] == "error"
    assert audit_row["tool_id"] == "a1.test.hang"
    assert ai_tool_leaked_count() == before + 1


def test_executor_still_serves_calls_after_a_timeout():
    """The scenario from the task: hung calls must not starve new work."""
    registry = _make_registry(_HangingTool(delay=2.0), _QuickTool())
    context = _tool_context(["a1.test.hang", "a1.test.quick"])
    started = time.perf_counter()
    result, _ = registry.execute_bounded(tool_id="a1.test.hang", raw_args={}, context=context)
    assert result.ok is False
    quick, quick_audit = registry.execute_bounded(tool_id="a1.test.quick", raw_args={}, context=context)
    assert time.perf_counter() - started < 1.5
    assert quick.ok is True and quick.data == {"answer": 42}
    assert quick_audit["status"] == "ok"


def test_concurrent_hung_tools_do_not_block_independent_call():
    """4 hung tools (the PM2 concurrency scenario) + a 5th plain request."""
    hanging = [_HangingTool(delay=3.0) for _ in range(4)]
    hanging_ids = [f"a1.test.hang{i}" for i in range(4)]
    for tool, tool_id in zip(hanging, hanging_ids):
        tool.tool_id = tool_id  # AiTool attr is an instance-override ok
    quick = _QuickTool()
    registry = _make_registry(*hanging, quick)
    context = _tool_context(hanging_ids + ["a1.test.quick"])

    started = time.perf_counter()
    errors: list[BaseException] = []
    results: list[tuple] = []

    def call(tool_id: str) -> None:
        try:
            results.append(
                registry.execute_bounded(tool_id=tool_id, raw_args={}, context=context)
            )
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=call, args=(tid,), daemon=True) for tid in hanging_ids]
    for thread in threads:
        thread.start()
    quick_thread = threading.Thread(target=call, args=("a1.test.quick",), daemon=True)
    quick_thread.start()
    for thread in [*threads, quick_thread]:
        thread.join(timeout=10)

    assert not errors
    assert time.perf_counter() - started < 2.0
    ok_map = {tool_id: ok for (tool_id, ok) in [(r.tool_id, r.ok) for r, _a in results]}
    assert ok_map["a1.test.quick"] is True
    for tid in hanging_ids:
        assert ok_map[tid] is False  # controlled timeout, not a hang


def _saturating_tool(tool_id: str, gate: threading.Event, timeout_sec: float = 30.0):
    tool = _HangingTool(delay=60.0, gate=gate)
    tool.tool_id = tool_id
    tool.timeout_sec = timeout_sec
    return tool


def _wait_for(predicate, timeout: float = 5.0, step: float = 0.01) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(step)
    return predicate()


def test_executor_saturation_rejects_and_recovers(monkeypatch):
    """P0-1: workers+pending slots filled with blocked tools → the next call is
    rejected (distinct error, NEVER started), then capacity fully recovers."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "4")
    monkeypatch.setenv("AI_TOOL_EXECUTOR_MAX_PENDING", "2")
    gate = threading.Event()
    tools = [_saturating_tool(f"a1.test.sat{i}", gate) for i in range(6)]
    quick = _QuickTool()
    registry = _make_registry(*tools, quick)
    context = _tool_context([t.tool_id for t in tools] + ["a1.test.quick"])

    errors: list[BaseException] = []

    def call(tool_id: str) -> None:
        try:
            registry.execute_bounded(tool_id=tool_id, raw_args={}, context=context)
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=call, args=(t.tool_id,), daemon=True) for t in tools]
    for thread in threads:
        thread.start()
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 6)
    stats = ai_tool_executor_stats()
    assert stats["capacity"] == 6 and stats["submitted_total"] == 6

    # 7th call — rejected synchronously, never queued, never ran.
    rejected = _saturating_tool("a1.test.sat6", gate)
    registry.register(rejected)
    context.enabled_tools.append("a1.test.sat6")
    result, audit = registry.execute_bounded(tool_id="a1.test.sat6", raw_args={}, context=context)
    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_capacity_exceeded"
    assert "не выполнялся" in result.data["diagnostic"]["message"]
    assert not rejected.started.is_set()  # guaranteed: task never started
    assert ai_tool_executor_stats()["rejected_total"] == 1
    # repeats still rejected — counter grows, queue does not
    registry.execute_bounded(tool_id="a1.test.sat6", raw_args={}, context=context)
    stats = ai_tool_executor_stats()
    assert stats["rejected_total"] == 2 and stats["in_flight"] == 6
    assert stats["degraded"] is True

    # Release — everything drains, capacity returns to zero, new calls work.
    gate.set()
    for thread in threads:
        thread.join(timeout=15)
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 0)
    ok, _ = registry.execute_bounded(tool_id="a1.test.quick", raw_args={}, context=context)
    assert ok.ok is True and ok.data == {"answer": 42}


def test_executor_counters_are_exact_when_blocked_calls_finish_concurrently(monkeypatch):
    """All occupied slots finishing in the same scheduling window must release exactly once."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "2")
    monkeypatch.setenv("AI_TOOL_EXECUTOR_MAX_PENDING", "4")
    gate = threading.Event()
    tool = _saturating_tool("a1.test.concurrent-finish", gate, timeout_sec=30.0)
    registry = _make_registry(tool)
    context = _tool_context(["a1.test.concurrent-finish"])
    outcomes = []
    errors = []

    def call():
        try:
            outcomes.append(registry.execute_bounded(tool_id="a1.test.concurrent-finish", raw_args={}, context=context)[0])
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=call, daemon=True) for _ in range(6)]
    for thread in threads:
        thread.start()
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 6)

    gate.set()
    for thread in threads:
        thread.join(timeout=10)

    assert not errors
    assert len(outcomes) == 6
    assert all(result.ok is True for result in outcomes)
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 0)
    stats = ai_tool_executor_stats()
    assert stats["submitted_total"] == 6
    assert stats["rejected_total"] == 0
    assert stats["leaked_now"] == 0


def test_leaked_gauge_returns_to_zero_when_abandoned_thread_finishes(monkeypatch):
    """P1-1: leaked_now is a GAUGE — it drops when the leaked thread really ends."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "2")
    gate = threading.Event()
    tool = _saturating_tool("a1.test.leak", gate, timeout_sec=0.05)
    registry = _make_registry(tool)
    context = _tool_context(["a1.test.leak"])
    result, _ = registry.execute_bounded(tool_id="a1.test.leak", raw_args={}, context=context)
    assert result.data["diagnostic"]["error_code"] == "tool_timeout"
    stats = ai_tool_executor_stats()
    assert stats["leaked_now"] == 1 and stats["leaked_total"] == 1
    assert stats["in_flight"] == 1  # accounting capacity still held by the live thread
    gate.set()
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 0)
    stats = ai_tool_executor_stats()
    assert stats["leaked_now"] == 0  # released on ACTUAL completion, not on timeout
    assert stats["leaked_total"] == 1  # cumulative evidence is kept


def test_queued_timeout_is_reported_as_never_started_not_unknown(monkeypatch):
    """P0-1: a call that timed out while still QUEUED was cancelled before it
    ran — the result must say it never executed, not 'outcome unknown'."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    monkeypatch.setenv("AI_TOOL_EXECUTOR_MAX_PENDING", "8")
    gate = threading.Event()
    blocker = _saturating_tool("a1.test.blocker", gate)
    queued = _saturating_tool("a1.test.queued", gate, timeout_sec=0.05)
    registry = _make_registry(blocker, queued)
    context = _tool_context(["a1.test.blocker", "a1.test.queued"])
    errors: list[BaseException] = []
    holder = threading.Thread(
        target=lambda: registry.execute_bounded(
            tool_id="a1.test.blocker", raw_args={}, context=context
        ),
        daemon=True,
    )
    holder.start()
    assert blocker.started.wait(2.0)
    result, _ = registry.execute_bounded(tool_id="a1.test.queued", raw_args={}, context=context)
    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_queue_timeout"
    assert "не выполнялась" in result.data["diagnostic"]["message"]
    assert not queued.started.is_set()  # it really never ran
    stats = ai_tool_executor_stats()
    assert stats["leaked_now"] == 0 and stats["queue_timeout_total"] == 1
    gate.set()
    holder.join(timeout=15)
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 0)


def test_cancelled_queued_tool_is_rechecked_at_worker_start(monkeypatch):
    """A cancellation already visible at worker start must prevent service execution."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    monkeypatch.setenv("AI_TOOL_EXECUTOR_MAX_PENDING", "8")
    gate = threading.Event()
    blocker = _saturating_tool("a1.test.blocker", gate)
    queued = _saturating_tool("a1.test.prestart-cancel", gate, timeout_sec=5.0)
    registry = _make_registry(blocker, queued)
    context = _tool_context(["a1.test.blocker", "a1.test.prestart-cancel"])
    parent_cancellation = threading.Event()
    context.cancellation_event = parent_cancellation

    blocker_holder = threading.Thread(
        target=lambda: registry.execute_bounded(tool_id="a1.test.blocker", raw_args={}, context=context),
        daemon=True,
    )
    blocker_holder.start()
    assert blocker.started.wait(2.0)

    queued_holder = {}

    def run_queued() -> None:
        queued_holder["result"] = registry.execute_bounded(
            tool_id="a1.test.prestart-cancel", raw_args={}, context=context
        )

    queued_thread = threading.Thread(target=run_queued, daemon=True)
    queued_thread.start()
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 2)
    parent_cancellation.set()
    gate.set()
    queued_thread.join(timeout=3.0)
    blocker_holder.join(timeout=3.0)

    assert not queued_thread.is_alive()
    result, _audit = queued_holder["result"]
    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_cancelled"
    assert "не выполнялась" in result.data["diagnostic"]["message"]
    assert not queued.started.is_set()
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 0)


async def test_execute_bounded_async_keeps_event_loop_responsive():
    """Async waiter must await the existing ai-tool future without blocking the loop."""
    slow = _HangingTool(delay=0.15)
    slow.timeout_sec = 2.0
    registry = _make_registry(slow)
    context = _tool_context(["a1.test.hang"])

    heartbeats = 0

    async def heartbeat() -> None:
        nonlocal heartbeats
        while not task.done():
            heartbeats += 1
            await asyncio.sleep(0.02)

    task = asyncio.create_task(
        registry.execute_bounded_async(tool_id="a1.test.hang", raw_args={}, context=context)
    )
    beat = asyncio.create_task(heartbeat())
    result, _audit = await task
    await beat
    assert result.ok is True and result.data == {"done": True}
    assert heartbeats >= 2  # a blocked loop would not run the heartbeat at all


async def test_execute_bounded_async_queued_timeout_preserves_never_started_contract(monkeypatch):
    """The async waiter must share the same queued-cancellation accounting."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    monkeypatch.setenv("AI_TOOL_EXECUTOR_MAX_PENDING", "8")
    gate = threading.Event()
    blocker = _saturating_tool("a1.test.blocker", gate)
    queued = _saturating_tool("a1.test.queued", gate, timeout_sec=0.05)
    registry = _make_registry(blocker, queued)
    context = _tool_context(["a1.test.blocker", "a1.test.queued"])

    blocker_task = asyncio.create_task(
        registry.execute_bounded_async(tool_id="a1.test.blocker", raw_args={}, context=context)
    )
    while not blocker.started.is_set():
        await asyncio.sleep(0.01)

    result, _audit = await registry.execute_bounded_async(
        tool_id="a1.test.queued", raw_args={}, context=context
    )
    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_queue_timeout"
    assert not queued.started.is_set()
    assert ai_tool_executor_stats()["queue_timeout_total"] == 1

    gate.set()
    blocker_result, _ = await blocker_task
    assert blocker_result.ok is True
    assert ai_tool_executor_stats()["in_flight"] == 0


def test_timeout_finish_race_does_not_count_abandoned_leak(monkeypatch):
    """A natural finish during timeout reclassification is not a leaked execution."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    registry = _make_registry(_QuickTool())
    context = _tool_context(["a1.test.quick"])
    expected = (AiToolResult(tool_id="a1.test.quick", ok=True, data={"answer": 42}), {})

    from concurrent.futures import Future

    class _FinishDuringCancelFuture(Future):
        def cancel(self):
            self.set_result(expected)
            return False

    before = ai_tool_executor_stats()
    result = registry._future_timeout_result(
        future=_FinishDuringCancelFuture(),
        state={"leaked": False, "gen": registry_module._generation},
        timeout_sec=1.0,
        normalized_tool_id="a1.test.quick",
        context=context,
    )

    assert result == expected
    after = ai_tool_executor_stats()
    assert after["leaked_total"] == before["leaked_total"]


def test_timeout_cancel_race_is_reported_as_never_started_queue_timeout(monkeypatch):
    """An externally cancelled queued future must not surface as internal CancelledError."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    registry = _make_registry(_QuickTool())
    context = _tool_context(["a1.test.quick"])

    from concurrent.futures import Future

    future = Future()
    assert future.cancel()
    before = ai_tool_executor_stats()
    result, _meta = registry._future_timeout_result(
        future=future,
        state={"leaked": False, "gen": registry_module._generation},
        timeout_sec=1.0,
        normalized_tool_id="a1.test.quick",
        context=context,
    )

    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_queue_timeout"
    assert "не выполнялась" in result.data["diagnostic"]["message"]
    after = ai_tool_executor_stats()
    assert after["leaked_total"] == before["leaked_total"]


async def test_execute_bounded_async_completion_callback_tracks_abandoned_future(monkeypatch):
    """Timeout of the waiter must not be treated as completion of the worker."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    gate = threading.Event()
    tool = _saturating_tool("a1.test.completion", gate, timeout_sec=30.0)
    registry = _make_registry(tool)
    context = _tool_context(["a1.test.completion"])
    completions: list[str] = []

    result, _ = await registry.execute_bounded_async(
        tool_id="a1.test.completion",
        raw_args={},
        context=context,
        max_wait_sec=0.05,
        completion_callback=lambda: completions.append("done"),
    )

    assert result.data["diagnostic"]["error_code"] == "tool_timeout"
    assert completions == []  # the abandoned worker is still running
    gate.set()
    assert _wait_for(lambda: completions == ["done"])
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 0)


async def test_execute_bounded_async_caller_cancellation_cancels_queued_future(monkeypatch):
    """Explicit cancellation prevents queued work from starting, without claiming a running task stopped."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    monkeypatch.setenv("AI_TOOL_EXECUTOR_MAX_PENDING", "8")
    gate = threading.Event()
    blocker = _saturating_tool("a1.test.blocker", gate)
    queued = _saturating_tool("a1.test.queued-cancel", gate)
    registry = _make_registry(blocker, queued)
    context = _tool_context(["a1.test.blocker", "a1.test.queued-cancel"])

    blocker_task = asyncio.create_task(
        registry.execute_bounded_async(tool_id="a1.test.blocker", raw_args={}, context=context)
    )
    while not blocker.started.is_set():
        await asyncio.sleep(0.01)
    queued_task = asyncio.create_task(
        registry.execute_bounded_async(tool_id="a1.test.queued-cancel", raw_args={}, context=context)
    )
    await asyncio.sleep(0.03)
    queued_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await queued_task

    gate.set()
    blocker_result, _ = await blocker_task
    assert blocker_result.ok is True
    assert not queued.started.is_set()
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 0)


async def test_execute_bounded_async_bound_future_cancellation_returns_never_started(monkeypatch):
    """A cancellation controller bound to the real future can free queued work promptly."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    monkeypatch.setenv("AI_TOOL_EXECUTOR_MAX_PENDING", "8")
    gate = threading.Event()
    blocker = _saturating_tool("a1.test.blocker", gate)
    queued = _saturating_tool("a1.test.bound-cancel", gate)
    registry = _make_registry(blocker, queued)
    context = _tool_context(["a1.test.blocker", "a1.test.bound-cancel"])

    blocker_task = asyncio.create_task(
        registry.execute_bounded_async(tool_id="a1.test.blocker", raw_args={}, context=context)
    )
    while not blocker.started.is_set():
        await asyncio.sleep(0.01)
    bound_futures = []
    queued_task = asyncio.create_task(
        registry.execute_bounded_async(
            tool_id="a1.test.bound-cancel",
            raw_args={},
            context=context,
            cancellation_handle_callback=bound_futures.append,
        )
    )
    deadline = time.monotonic() + 2.0
    while not bound_futures and time.monotonic() < deadline:
        await asyncio.sleep(0.01)
    assert bound_futures
    assert bound_futures[0].cancel()

    result, _audit = await asyncio.wait_for(queued_task, timeout=2.0)
    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_cancelled"
    assert "не выполнялась" in result.data["diagnostic"]["message"]
    assert not queued.started.is_set()

    gate.set()
    blocker_result, _ = await blocker_task
    assert blocker_result.ok is True
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 0)


async def test_execute_bounded_async_completion_callback_fires_for_immediate_rejection(monkeypatch):
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    monkeypatch.setenv("AI_TOOL_EXECUTOR_MAX_PENDING", "0")
    gate = threading.Event()
    blocker = _saturating_tool("a1.test.blocker", gate)
    quick = _QuickTool()
    registry = _make_registry(blocker, quick)
    context = _tool_context(["a1.test.blocker", "a1.test.quick"])
    blocker_task = asyncio.create_task(
        registry.execute_bounded_async(tool_id="a1.test.blocker", raw_args={}, context=context)
    )
    while not blocker.started.is_set():
        await asyncio.sleep(0.01)
    completions: list[str] = []

    result, _ = await registry.execute_bounded_async(
        tool_id="a1.test.quick",
        raw_args={},
        context=context,
        completion_callback=lambda: completions.append("done"),
    )

    assert result.data["diagnostic"]["error_code"] == "tool_capacity_exceeded"
    assert completions == ["done"]
    gate.set()
    await blocker_task


def test_rejected_calls_do_not_accumulate_under_repeated_saturation(monkeypatch):
    """P0-1: repeated submits at full capacity must not grow queue/memory —
    every excess call is rejected immediately."""
    monkeypatch.setenv("AI_TOOL_EXECUTOR_WORKERS", "1")
    monkeypatch.setenv("AI_TOOL_EXECUTOR_MAX_PENDING", "0")
    gate = threading.Event()
    blocker = _saturating_tool("a1.test.blocker", gate)
    registry = _make_registry(blocker, _QuickTool())
    context = _tool_context(["a1.test.blocker", "a1.test.quick"])
    holder = threading.Thread(
        target=lambda: registry.execute_bounded(
            tool_id="a1.test.blocker", raw_args={}, context=context
        ),
        daemon=True,
    )
    holder.start()
    assert blocker.started.wait(2.0)
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 1)
    for _ in range(10):
        result, _ = registry.execute_bounded(
            tool_id="a1.test.quick", raw_args={}, context=context
        )
        assert result.data["diagnostic"]["error_code"] == "tool_capacity_exceeded"
    stats = ai_tool_executor_stats()
    assert stats["rejected_total"] == 10
    assert stats["in_flight"] == 1  # nothing queued — no unbounded growth
    gate.set()
    holder.join(timeout=15)


def test_unknown_tool_still_raises_validation_not_timeout():
    registry = _make_registry(_QuickTool())
    context = _tool_context(["a1.test.quick"])
    with pytest.raises(Exception):
        registry.execute_bounded(tool_id="a1.test.missing", raw_args={}, context=context)


def test_tool_call_timeout_integration_in_execute_tool_calls(monkeypatch):
    """Through the service path: a timed-out tool becomes an error payload,
    the run continues — and AiRunDeadlineExceeded would propagate instead."""
    svc = service_module.AiChatService()
    hanging = _HangingTool(delay=2.0)
    registry = _make_registry(hanging, _QuickTool())
    monkeypatch.setattr(service_module, "ai_tool_registry", registry)
    context = _tool_context(["a1.test.hang", "a1.test.quick"])
    started = time.perf_counter()
    results, traces = svc._execute_tool_calls(
        tool_calls=[{"tool_id": "a1.test.hang", "args": {}}],
        tool_context=context,
    )
    assert time.perf_counter() - started < 1.5
    assert len(results) == 1
    assert results[0]["ok"] is False
    assert results[0]["error"]
    assert traces[0]["status"] == "error"
    # run kept working — a second call answers immediately
    results2, _ = svc._execute_tool_calls(
        tool_calls=[{"tool_id": "a1.test.quick", "args": {}}],
        tool_context=context,
    )
    assert results2[0]["ok"] is True


# --------------------------------------------------------------------------
# Run heartbeat, deadline, cancel CAS, watchdog (service.py)
# --------------------------------------------------------------------------


@pytest.fixture
def database(tmp_path, monkeypatch):
    conftest.copy_app_metadata_schema(tmp_path / "stability.db")
    engine = create_engine(
        f"sqlite:///{tmp_path / 'stability.db'}",
        execution_options={"schema_translate_map": {"app": None, "system": None}},
    )

    @contextmanager
    def session():
        with Session(engine, expire_on_commit=False) as db:
            with db.begin():
                yield db

    monkeypatch.setattr(service_module, "app_session", session)
    svc = service_module.AiChatService()
    published = []
    monkeypatch.setattr(svc, "_publish_status_event", lambda **kwargs: published.append(kwargs))

    now = datetime.now(timezone.utc)
    with session() as db:
        db.add_all([
            AppUser(id=2, username="owner", role="admin"),
            AppAiBot(id="agent", slug="corp-assistant", title="Assistant"),
            AppAiBotConversation(bot_id="agent", user_id=2, conversation_id="conv"),
        ])
    yield session, svc, published, now
    engine.dispose()


def _add_run(session, *, run_id, status, updated_at, started_at=None, created_at=None):
    now = datetime.now(timezone.utc)
    with session() as db:
        db.add(AppAiBotRun(
            id=run_id,
            bot_id="agent",
            conversation_id="conv",
            user_id=2,
            trigger_message_id=f"m-{run_id}",
            status=status,
            started_at=started_at,
            created_at=created_at or now,
            updated_at=updated_at,
        ))


def test_checkpoint_heartbeat_refreshes_updated_at(database, monkeypatch):
    session, svc, _published, now = database
    old = now - timedelta(minutes=20)
    _add_run(session, run_id="r-live", status="running", updated_at=old,
             started_at=now - timedelta(seconds=30), created_at=old)
    monkeypatch.setenv("AI_RUN_TIMEOUT_SEC", "900")
    svc._raise_if_run_cancelled("r-live")
    with session() as db:
        run = db.get(AppAiBotRun, "r-live")
        assert service_module._as_utc(run.updated_at) > old + timedelta(minutes=19)


def test_run_deadline_raises_at_checkpoint(database, monkeypatch):
    session, svc, _published, now = database
    _add_run(session, run_id="r-old", status="running",
             updated_at=now - timedelta(seconds=5),
             started_at=now - timedelta(hours=2), created_at=now - timedelta(hours=2))
    monkeypatch.setenv("AI_RUN_TIMEOUT_SEC", "60")
    with pytest.raises(service_module.AiRunDeadlineExceeded):
        svc._raise_if_run_cancelled("r-old")


def test_cancelled_run_still_raises_cancelled_not_deadline(database, monkeypatch):
    session, svc, _published, now = database
    _add_run(session, run_id="r-cancelled", status="cancelled",
             updated_at=now, started_at=now - timedelta(hours=2))
    monkeypatch.setenv("AI_RUN_TIMEOUT_SEC", "60")
    with pytest.raises(service_module.AiRunCancelled):
        svc._raise_if_run_cancelled("r-cancelled")


def test_watchdog_queued_never_reaped_age_is_diagnostic_only(database, monkeypatch):
    """P0 (cycle 4): queued rows are NEVER reaped — a live claim loop may
    legitimately hold backlog older than any threshold. Age surfaces only as
    a diagnostic warning; running rows still reap normally."""
    session, svc, _published, now = database
    mid = now - timedelta(minutes=20)  # >stale_after(60s), <queued_stale(1800s)
    ancient = now - timedelta(hours=2)
    _add_run(session, run_id="q-backlog", status="queued", updated_at=mid, created_at=mid)
    _add_run(session, run_id="q-old", status="queued", updated_at=ancient, created_at=ancient)
    _add_run(session, run_id="r-stale", status="running", updated_at=mid,
             started_at=mid, created_at=mid)
    monkeypatch.setenv("AI_RUN_WATCHDOG_QUEUED_STALE_SEC", "1800")
    svc.worker_heartbeat()  # live claim loop with a big old backlog
    result = svc.reap_stale_runs(stale_after_sec=60)
    assert result["reaped_run_ids"] == ["r-stale"]
    assert result["stale_queued_run_ids"] == ["q-old"]  # diagnostic, not a reap
    assert result["skipped_queued"] == 1
    with session() as db:
        # Both queued rows stay claimable — fresh heartbeat + age ≠ loss.
        assert db.get(AppAiBotRun, "q-backlog").status == "queued"
        assert db.get(AppAiBotRun, "q-old").status == "queued"
        assert db.get(AppAiBotRun, "r-stale").status == "failed"


def test_watchdog_second_run_is_idempotent(database, monkeypatch):
    session, svc, published, now = database
    ancient = now - timedelta(hours=3)
    _add_run(session, run_id="r-old", status="running", updated_at=ancient,
             started_at=ancient, created_at=ancient)
    monkeypatch.setenv("AI_RUN_WATCHDOG_QUEUED_STALE_SEC", "1800")
    first = svc.reap_stale_runs(stale_after_sec=60)
    second = svc.reap_stale_runs(stale_after_sec=60)
    assert first["reaped_run_ids"] == ["r-old"]
    assert second["reaped_run_ids"] == []
    assert len(published) == 1


def test_watchdog_preserves_queued_backlog_without_worker_heartbeat(database, monkeypatch):
    """No heartbeat (wedged/missing claim loop): queued rows stay queued —
    and now they stay queued in EVERY case since queued is never reaped."""
    session, svc, _published, now = database
    ancient = now - timedelta(hours=2)
    _add_run(session, run_id="q-old", status="queued", updated_at=ancient, created_at=ancient)
    _add_run(session, run_id="r-old", status="running", updated_at=ancient,
             started_at=ancient, created_at=ancient)
    result = svc.reap_stale_runs(stale_after_sec=60)
    assert result["worker_alive"] is False
    assert result["skipped_queued"] == 1
    assert result["reaped_run_ids"] == ["r-old"]
    with session() as db:
        assert db.get(AppAiBotRun, "q-old").status == "queued"
        assert db.get(AppAiBotRun, "r-old").status == "failed"


def test_watchdog_queued_survives_fresh_heartbeat_and_gets_processed(database, monkeypatch):
    """P0 required case (cycle 4): live worker, fresh heartbeat, large queue,
    queued row older than the threshold — it stays `queued` and remains
    claimable by the normal claim query (status == 'queued')."""
    session, svc, _published, now = database
    ancient = now - timedelta(hours=2)
    _add_run(session, run_id="q-old", status="queued", updated_at=ancient, created_at=ancient)
    svc.worker_heartbeat()
    result = svc.reap_stale_runs(stale_after_sec=60)
    assert result["worker_alive"] is True
    assert result["reaped_run_ids"] == []
    with session() as db:
        run = db.get(AppAiBotRun, "q-old")
        assert run.status == "queued"
        # The row is still picked up by the claim predicate — a live worker
        # processes it normally on its next claim.
        claimable = db.execute(
            select(AppAiBotRun.id).where(
                AppAiBotRun.status == "queued",
                AppAiBotRun.id == "q-old",
            )
        ).scalar_one_or_none()
        assert claimable == "q-old"


def test_watchdog_stale_heartbeat_is_conservative(database, monkeypatch):
    """A heartbeat older than the freshness window is reported as not-alive —
    diagnostic only; queued rows are untouched regardless."""
    session, svc, _published, now = database
    ancient = now - timedelta(hours=2)
    _add_run(session, run_id="q-old", status="queued", updated_at=ancient, created_at=ancient)
    svc.worker_heartbeat()
    with session() as db:
        row = db.get(AppGlobalSetting, svc._WORKER_HEARTBEAT_KEY)
        row.updated_at = now - timedelta(minutes=30)
    result = svc.reap_stale_runs(stale_after_sec=60)
    assert result["worker_alive"] is False
    assert result["skipped_queued"] == 1
    with session() as db:
        assert db.get(AppAiBotRun, "q-old").status == "queued"


def test_cancel_active_run_does_not_overwrite_completed(database):
    session, svc, _published, now = database
    _add_run(session, run_id="r-done", status="completed", updated_at=now,
             started_at=now - timedelta(seconds=5), created_at=now - timedelta(seconds=10))
    result = svc.cancel_active_run(conversation_id="conv", current_user_id=2)
    assert result.get("status") != "cancelled" or result.get("run_id") is None
    with session() as db:
        assert db.get(AppAiBotRun, "r-done").status == "completed"


def test_cancel_active_run_marks_queued_cancelled(database):
    session, svc, published, now = database
    _add_run(session, run_id="r-queued", status="queued", updated_at=now, created_at=now)
    result = svc.cancel_active_run(conversation_id="conv", current_user_id=2)
    assert result["status"] == "cancelled"
    with session() as db:
        run = db.get(AppAiBotRun, "r-queued")
        assert run.status == "cancelled"
        assert run.completed_at is not None
    assert any(event.get("status") == "cancelled" for event in published)


# --------------------------------------------------------------------------
# Secondary bounds: singleflight, warehouse coroutine, voice/docs, env knobs
# --------------------------------------------------------------------------


def test_singleflight_waiter_falls_back_when_leader_hangs(monkeypatch):
    from backend.services.mail_runtime_cache import SingleflightGroup
    from backend.ai_chat import timeouts as timeouts_module

    monkeypatch.setattr(timeouts_module, "mail_singleflight_wait_sec", lambda: 0.1)
    gate = threading.Event()
    group = SingleflightGroup()

    leader_done: list[str] = []
    def slow_producer():
        gate.wait(timeout=5)
        leader_done.append("leader")
        return "leader-result"

    leader_thread = threading.Thread(
        target=lambda: group.run(key="k", producer=slow_producer), daemon=True
    )
    leader_thread.start()
    time.sleep(0.05)  # let the leader register its call
    result = group.run(key="k", producer=lambda: "own-result")
    assert result == "own-result"  # bounded wait -> own producer, not a hang
    gate.set()
    leader_thread.join(timeout=5)


def test_singleflight_consistent_result_when_leader_wins_race(monkeypatch):
    """P2 (cycle 4): leader finishes AFTER the fallback started. The fallback
    must not overwrite the leader's published result — every caller observes
    the same value, no waiter is woken by a result that is then replaced."""
    from backend.services.mail_runtime_cache import SingleflightGroup
    from backend.ai_chat import timeouts as timeouts_module

    monkeypatch.setattr(timeouts_module, "mail_singleflight_wait_sec", lambda: 0.15)
    leader_gate = threading.Event()
    fallback_gate = threading.Event()
    group = SingleflightGroup()
    produced: list[str] = []

    def leader_producer():
        produced.append("leader")
        leader_gate.wait(timeout=15)
        return "leader-result"

    leader_out: list = []
    leader = threading.Thread(
        target=lambda: leader_out.append(group.run(key="k", producer=leader_producer)),
        daemon=True,
    )
    leader.start()
    time.sleep(0.05)

    def fallback_producer():
        produced.append("fallback")
        fallback_gate.wait(timeout=15)
        return "fallback-result"

    follower_out: list = []
    follower = threading.Thread(
        target=lambda: follower_out.append(group.run(key="k", producer=fallback_producer)),
        daemon=True,
    )
    follower.start()
    # Fallback claims the slot and blocks inside its producer.
    assert _wait_for(lambda: "fallback" in produced)
    # Leader finishes now — it publishes "leader-result" and wakes waiters.
    leader_gate.set()
    leader.join(timeout=10)
    # Fallback's producer returns afterwards — it must NOT overwrite.
    fallback_gate.set()
    follower.join(timeout=10)

    assert produced == ["leader", "fallback"]  # both producers ran (read-only)
    assert leader_out == ["leader-result"]
    assert follower_out == ["leader-result"]  # consistent shared result
    # Next request starts a fresh call normally.
    assert group.run(key="k", producer=lambda: "fresh") == "fresh"


def test_warehouse_coroutine_has_bounded_wait(monkeypatch):
    from backend.ai_chat.tools import warehouse
    from backend.ai_chat import timeouts as timeouts_module

    monkeypatch.setattr(timeouts_module, "ai_warehouse_call_timeout_sec", lambda: 0.2)

    async def _sleep():
        await asyncio.sleep(3)
        return "done"

    started = time.perf_counter()
    with pytest.raises(TimeoutError):
        warehouse.run_coroutine(_sleep())
    assert time.perf_counter() - started < 2.0


def test_voice_scan_caps_files_and_bytes(tmp_path, monkeypatch):
    from backend.ai_chat.tools import voice

    output = tmp_path / "output"
    output.mkdir()
    for index in range(15):
        (output / f"r{index:02d}_report.json").write_text(
            '{"summary": "meeting %d notes"}' % index, encoding="utf-8"
        )
    big = output / "big_report.json"
    big.write_text('{"summary": "' + "x" * 70000 + '"}', encoding="utf-8")
    monkeypatch.setenv("VOICEVIDEO_ROOT", str(tmp_path))
    monkeypatch.setenv("AI_VOICE_REPORT_MAX_FILES", "10")
    monkeypatch.setenv("AI_VOICE_REPORT_MAX_BYTES", "65536")
    files = list(voice._iter_report_files(tmp_path))
    assert len(files) == 10  # capped scan
    assert voice._load_report(big) is None  # oversized report skipped
    small = output / "r00_report.json"
    assert voice._load_report(small) is not None


def test_document_extract_bytes_cap(tmp_path, monkeypatch):
    from backend.ai_chat import document_extractors

    monkeypatch.setenv("AI_DOC_EXTRACT_MAX_BYTES", "1048576")  # 1MB minimum clamp
    big = tmp_path / "huge.bin"
    big.write_bytes(b"x" * (1048576 + 1))
    with pytest.raises(ValueError, match="слишком большой"):
        document_extractors._read_bytes(big)
    small = tmp_path / "ok.txt"
    small.write_bytes(b"hello")
    assert document_extractors._read_bytes(small) == b"hello"


def test_timeout_env_knobs(monkeypatch):
    from backend.ai_chat import timeouts

    monkeypatch.delenv("AI_TOOL_WALL_TIMEOUT_SEC", raising=False)
    assert timeouts.ai_tool_wall_timeout_sec() == 120.0
    monkeypatch.setenv("AI_TOOL_WALL_TIMEOUT_SEC", "999999")
    assert timeouts.ai_tool_wall_timeout_sec() == 1800.0  # clamped
    monkeypatch.setenv("AI_TOOL_WALL_TIMEOUT_SEC", "abc")
    assert timeouts.ai_tool_wall_timeout_sec() == 120.0  # invalid -> default
    monkeypatch.setenv("AI_RUN_WATCHDOG_QUEUED_STALE_SEC", "100")
    assert timeouts.watchdog_queued_stale_sec() >= timeouts.watchdog_stale_sec()


# --------------------------------------------------------------------------
# P1 (cycle 3): submit() failure releases reserved capacity exactly once
# --------------------------------------------------------------------------


def test_submit_runtime_error_releases_capacity_and_recovers(monkeypatch):
    """Executor.submit raising (shut-down / wedged executor / thread spawn
    failure are all surfaced the same way) must return tool_submit_failed,
    release the reservation exactly once and never go negative."""
    class _BrokenExecutor:
        def submit(self, *_a, **_k):
            raise RuntimeError("executor wedged")

    registry = _make_registry(_QuickTool())
    context = _tool_context(["a1.test.quick"])
    monkeypatch.setattr(registry_module, "_tool_executor", lambda: _BrokenExecutor())

    before = ai_tool_executor_stats()["in_flight"]
    result, _ = registry.execute_bounded(
        tool_id="a1.test.quick", raw_args={}, context=context
    )
    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_submit_failed"
    assert "не выполнялся" in result.data["diagnostic"]["message"]
    stats = ai_tool_executor_stats()
    assert stats["in_flight"] == before  # released, not negative, not double-released
    assert stats["leaked_now"] == 0

    monkeypatch.undo()
    result2, _ = registry.execute_bounded(
        tool_id="a1.test.quick", raw_args={}, context=context
    )
    assert result2.ok is True  # executor recovered


def test_submit_failure_between_reserve_and_callback_is_safe(monkeypatch):
    """submit() succeeds but add_done_callback raises (failure between
    reservation and callback registration): the future is cancelled and the
    reservation released — done callback never attached, no double-release."""
    from concurrent.futures import Future

    class _FutureNoCallback(Future):
        def add_done_callback(self, _fn):
            raise RuntimeError("callback registration failed")

    class _HalfBrokenExecutor:
        def __init__(self):
            self.last_future = None

        def submit(self, fn, *a, **k):
            self.last_future = _FutureNoCallback()
            return self.last_future

    broken = _HalfBrokenExecutor()
    registry = _make_registry(_QuickTool())
    context = _tool_context(["a1.test.quick"])
    monkeypatch.setattr(registry_module, "_tool_executor", lambda: broken)

    result, _ = registry.execute_bounded(
        tool_id="a1.test.quick", raw_args={}, context=context
    )
    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_submit_failed"
    assert broken.last_future.cancelled()  # never ran
    stats = ai_tool_executor_stats()
    assert stats["in_flight"] == 0
    assert stats["leaked_now"] == 0


def test_callback_failure_on_running_future_keeps_capacity_until_done(monkeypatch):
    """P1 (cycle 4): submit() ok + add_done_callback raises while the task is
    already RUNNING (cancel() -> False). The call must NOT be reported as
    'never ran' and capacity must be held until actual completion — a monitor
    thread performs the release the missing callback would have done."""
    gate = threading.Event()

    class _RunningFuture:
        def __init__(self):
            self._done = threading.Event()
            self._value = None

        def cancel(self):
            return False  # already running — cannot be un-queued

        def done(self):
            return self._done.is_set()

        def result(self, timeout=None):
            assert self._done.wait(timeout)
            return self._value

        def add_done_callback(self, _fn):
            raise RuntimeError("callback registry wedged")

        def finish(self, value):
            self._value = value
            self._done.set()

    future = _RunningFuture()

    class _Executor:
        def submit(self, fn, *a, **k):
            return future

    monkeypatch.setattr(registry_module, "_tool_executor", lambda: _Executor())
    registry = _make_registry(_QuickTool())
    context = _tool_context(["a1.test.quick"])

    outcome: list = []
    caller = threading.Thread(
        target=lambda: outcome.append(
            registry.execute_bounded(
                tool_id="a1.test.quick", raw_args={}, context=context
            )[0]
        ),
        daemon=True,
    )
    caller.start()
    time.sleep(0.05)
    # Task "running": capacity still held — not freed early by the failed
    # callback registration.
    assert ai_tool_executor_stats()["in_flight"] == 1
    finish_result = (AiToolResult(tool_id="a1.test.quick", ok=True, data={"answer": 42}), {})
    future.finish(finish_result)
    caller.join(timeout=5)
    assert outcome[0].ok is True  # real result delivered, not "never ran"
    assert _wait_for(lambda: ai_tool_executor_stats()["in_flight"] == 0)
    stats = ai_tool_executor_stats()
    assert stats["leaked_now"] == 0


def test_callback_failure_monitor_spawn_failure_holds_capacity_as_leaked(monkeypatch):
    """P1 (cycle 4): cancel()=False AND even the done-monitor cannot start —
    capacity is held (marked leaked), outcome reported unknown, never
    'never ran'."""

    class _RunningFuture:
        def cancel(self):
            return False

        def done(self):
            return False

        def result(self, timeout=None):
            raise TimeoutError

        def add_done_callback(self, _fn):
            raise RuntimeError("wedged")

    future = _RunningFuture()

    class _Executor:
        def submit(self, fn, *a, **k):
            return future

    monkeypatch.setattr(registry_module, "_tool_executor", lambda: _Executor())
    monkeypatch.setattr(
        registry_module.threading,
        "Thread",
        lambda *a, **k: (_ for _ in ()).throw(RuntimeError("no threads left")),
    )
    registry = _make_registry(_QuickTool())
    context = _tool_context(["a1.test.quick"])
    result, _ = registry.execute_bounded(
        tool_id="a1.test.quick", raw_args={}, context=context
    )
    assert result.ok is False
    assert result.data["diagnostic"]["error_code"] == "tool_submit_incomplete"
    assert "неизвестен" in result.data["diagnostic"]["message"]
    assert "не выполнялся" not in result.data["diagnostic"]["message"]
    stats = ai_tool_executor_stats()
    assert stats["in_flight"] == 1  # held — the task may still be running
    assert stats["leaked_now"] == 1


def test_shut_down_executor_rejects_without_negative_counters(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    pool = ThreadPoolExecutor(max_workers=1)
    pool.shutdown(wait=False)
    monkeypatch.setattr(registry_module, "_tool_executor", lambda: pool)

    registry = _make_registry(_QuickTool())
    context = _tool_context(["a1.test.quick"])
    for _ in range(3):
        result, _ = registry.execute_bounded(
            tool_id="a1.test.quick", raw_args={}, context=context
        )
        assert result.ok is False
        assert result.data["diagnostic"]["error_code"] == "tool_submit_failed"
    stats = ai_tool_executor_stats()
    assert stats["in_flight"] == 0  # repeated failures never go negative


# --------------------------------------------------------------------------
# P1 (cycle 3): singleflight — bounded fallback, not follower fan-out
# --------------------------------------------------------------------------


def test_singleflight_many_waiters_one_fallback_producer(monkeypatch):
    """Leader hangs; 10 followers time out. At most ONE may claim the fallback
    slot — the rest wait on the fallback's event, then fail fast or share its
    result. No 10x producer fan-out."""
    from backend.services.mail_runtime_cache import SingleflightGroup
    from backend.ai_chat import timeouts as timeouts_module

    monkeypatch.setattr(timeouts_module, "mail_singleflight_wait_sec", lambda: 0.2)
    gate = threading.Event()
    group = SingleflightGroup()
    produced: list[str] = []

    def leader_producer():
        produced.append("leader")
        gate.wait(timeout=30)
        return "leader-result"

    leader = threading.Thread(
        target=lambda: group.run(key="k", producer=leader_producer), daemon=True
    )
    leader.start()
    time.sleep(0.05)

    def follower_producer(index):
        def _produce():
            produced.append(f"follower-{index}")
            return f"fallback-{index}"
        return _produce

    results: list = []
    errors: list = []

    def follower(index):
        try:
            results.append(group.run(key="k", producer=follower_producer(index)))
        except Exception as exc:
            errors.append(exc)

    followers = [
        threading.Thread(target=follower, args=(i,), daemon=True) for i in range(10)
    ]
    for thread in followers:
        thread.start()
    deadline = time.monotonic() + 15
    for thread in followers:
        thread.join(timeout=max(0.1, deadline - time.monotonic()))

    assert produced.count("leader") == 1
    fallback_calls = [name for name in produced if name.startswith("follower-")]
    assert len(fallback_calls) <= 1  # bounded fallback — no fan-out
    assert results or errors  # every follower resolved one way or the other

    gate.set()
    leader.join(timeout=10)
    time.sleep(0.05)
    # After the leader finishes, a brand-new request is a fresh leader.
    assert group.run(key="k", producer=lambda: "fresh") == "fresh"


def test_singleflight_fallback_hang_fails_fast_not_unbounded(monkeypatch):
    """If the fallback producer also hangs, remaining waiters fail fast with
    MailSingleflightTimeoutError instead of waiting forever."""
    from backend.services.mail_runtime_cache import (
        MailSingleflightTimeoutError,
        SingleflightGroup,
    )
    from backend.ai_chat import timeouts as timeouts_module

    monkeypatch.setattr(timeouts_module, "mail_singleflight_wait_sec", lambda: 0.15)
    gate = threading.Event()
    group = SingleflightGroup()

    def hung_producer():
        gate.wait(timeout=30)
        return "never"

    errors: list = []
    results: list = []

    def run():
        try:
            results.append(group.run(key="k", producer=hung_producer))
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=run, daemon=True) for _ in range(5)]
    for thread in threads:
        thread.start()
    deadline = time.monotonic() + 15
    for thread in threads:
        thread.join(timeout=max(0.1, deadline - time.monotonic()))

    # The hung leader itself is still blocked on the gate; the other 4 either
    # became the fallback (also blocked on the gate) or failed fast.
    timed_out = [e for e in errors if isinstance(e, MailSingleflightTimeoutError)]
    assert len(timed_out) >= 3
    gate.set()
    for thread in threads:
        thread.join(timeout=10)


# --------------------------------------------------------------------------
# P2 (cycle 3): voice scan bounds filesystem operations, not just output
# --------------------------------------------------------------------------


def test_voice_scan_bounds_entries_inspected(tmp_path, monkeypatch):
    from backend.ai_chat.tools import voice

    output = tmp_path / "output"
    output.mkdir()
    (output / "sub").mkdir()
    for index in range(30):
        (output / "sub" / f"r{index:02d}_report.json").write_text(
            '{"summary": "x"}', encoding="utf-8"
        )
    for index in range(30):
        (output / f"top{index:02d}_report.json").write_text(
            '{"summary": "x"}', encoding="utf-8"
        )
    monkeypatch.setenv("AI_VOICE_SCAN_MAX_ENTRIES", "100")  # min clamp
    monkeypatch.setenv("AI_VOICE_REPORT_MAX_FILES", "300")
    files = list(voice._iter_report_files(tmp_path))
    # Entry budget stops the walk — never all 61 entries.
    assert 0 < len(files) < 61


def test_voice_scan_heap_keeps_newest_within_budget(tmp_path, monkeypatch):
    from backend.ai_chat.tools import voice

    output = tmp_path / "output"
    output.mkdir()
    newest_name = None
    for index in range(20):
        path = output / f"r{index:02d}_report.json"
        path.write_text('{"summary": "x"}', encoding="utf-8")
        stamp = time.time() - (20 - index) * 60
        os.utime(path, (stamp, stamp))  # oldest first, newest last
        newest_name = path.name
    monkeypatch.setenv("AI_VOICE_REPORT_MAX_FILES", "10")  # min clamp is 10
    monkeypatch.setenv("AI_VOICE_SCAN_MAX_ENTRIES", "5000")
    files = list(voice._iter_report_files(tmp_path))
    assert len(files) == 10
    assert files[0].name == newest_name  # newest-first ordering preserved
