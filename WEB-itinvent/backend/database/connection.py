"""
Database connection management with dynamic database switching support.
"""
import contextvars
import os
import queue
import threading
import time
from contextlib import contextmanager
from typing import Callable, Generator, Optional

import pyodbc

from backend.config import config


# A1: scoped SQL Server statement timeout. Set only by AI entry points (tool
# registry, action-card confirms) so driver-level query deadlines apply to the
# AI path while UI/API consumers keep the pyodbc default (unlimited).
ai_sql_query_timeout: contextvars.ContextVar[Optional[float]] = contextvars.ContextVar(
    "ai_sql_query_timeout", default=None
)


# Absolute monotonic execution deadline for the same scoped AI tool call.  Unlike
# ai_sql_query_timeout it is recalculated at every checkout, so a slow COUNT plus
# a following SELECT cannot each receive the full original budget.
ai_sql_query_deadline: contextvars.ContextVar[Optional[float]] = contextvars.ContextVar(
    "ai_sql_query_deadline", default=None
)

# Trusted cooperative cancellation token for the same AI-scoped execution. When
# present, cursors created through this manager are registered so pyodbc/ODBC
# SQLCancel can be invoked from the watcher thread. Cancellation remains
# best-effort: a statement is never reported stopped before the worker finishes.
ai_sql_cancellation_event: contextvars.ContextVar[object | None] = contextvars.ContextVar(
    "ai_sql_cancellation_event", default=None
)


class _SqlCursorCancellationRegistration:
    """Tracks cursors belonging to one AI-scoped connection checkout."""

    def __init__(self, cancellation_event: object) -> None:
        self.cancellation_event = cancellation_event
        self.cancel_requested = self._event_is_set(cancellation_event)
        self._cursors: set[object] = set()
        self._lock = threading.Lock()

    @staticmethod
    def _event_is_set(event: object) -> bool:
        try:
            is_set = getattr(event, "is_set", None)
            return bool(is_set()) if callable(is_set) else bool(event)
        except Exception:
            return False

    def add_cursor(self, cursor: object) -> None:
        with self._lock:
            should_cancel = self.cancel_requested
            if not should_cancel:
                self._cursors.add(cursor)
        if should_cancel:
            self._cancel_cursor(cursor)

    @staticmethod
    def _cancel_cursor(cursor: object) -> None:
        try:
            cancel = getattr(cursor, "cancel", None)
            if callable(cancel):
                cancel()
        except Exception:
            # SQLCancel support is driver-dependent. Failure is deliberately not
            # treated as cancellation; the worker remains the source of truth.
            pass

    def cancel_if_requested(self) -> None:
        event = self.cancellation_event
        requested = self._event_is_set(event)
        if not requested:
            return
        with self._lock:
            self.cancel_requested = True
            cursors = list(self._cursors)
            # SQLCancel is a one-shot signal per cursor. New cursors created
            # after cancellation are cancelled synchronously in add_cursor().
            self._cursors.clear()
        for cursor in cursors:
            self._cancel_cursor(cursor)

    def clear(self) -> None:
        with self._lock:
            self._cursors.clear()


_SQL_CANCEL_LOCK = threading.Lock()
_SQL_CANCEL_REGISTRATIONS: set[_SqlCursorCancellationRegistration] = set()
_SQL_CANCEL_WATCHER: threading.Thread | None = None


def _sql_cancellation_watch_loop() -> None:
    while True:
        with _SQL_CANCEL_LOCK:
            registrations = list(_SQL_CANCEL_REGISTRATIONS)
        for registration in registrations:
            registration.cancel_if_requested()
        time.sleep(0.05)


def _register_sql_cancellation(registration: _SqlCursorCancellationRegistration) -> None:
    global _SQL_CANCEL_WATCHER
    with _SQL_CANCEL_LOCK:
        _SQL_CANCEL_REGISTRATIONS.add(registration)
        if _SQL_CANCEL_WATCHER is None or not _SQL_CANCEL_WATCHER.is_alive():
            _SQL_CANCEL_WATCHER = threading.Thread(
                target=_sql_cancellation_watch_loop,
                name="ai-sql-cancel-watch",
                daemon=True,
            )
            _SQL_CANCEL_WATCHER.start()


def _unregister_sql_cancellation(registration: _SqlCursorCancellationRegistration) -> None:
    with _SQL_CANCEL_LOCK:
        _SQL_CANCEL_REGISTRATIONS.discard(registration)


class _CancellableSqlConnectionProxy:
    """Small delegation wrapper that registers every cursor for SQLCancel."""

    def __init__(self, connection, registration: _SqlCursorCancellationRegistration) -> None:
        object.__setattr__(self, "_connection", connection)
        object.__setattr__(self, "_cancellation_registration", registration)

    def cursor(self, *args, **kwargs):
        self._cancellation_registration.cancel_if_requested()
        if self._cancellation_registration.cancel_requested:
            raise SqlExecutionCancelledError("AI SQL execution cancelled before cursor start")
        cursor = self._connection.cursor(*args, **kwargs)
        self._cancellation_registration.add_cursor(cursor)
        return cursor

    def __getattr__(self, name: str):
        return getattr(self._connection, name)

    def __setattr__(self, name: str, value) -> None:
        setattr(self._connection, name, value)

    @property
    def raw_connection(self):
        return self._connection


@contextmanager
def sql_query_timeout_scope(seconds: Optional[float]) -> Generator[None, None, None]:
    """Apply the scoped statement timeout for the duration of the block."""
    if seconds is None:
        yield
        return
    token = ai_sql_query_timeout.set(seconds)
    try:
        yield
    finally:
        ai_sql_query_timeout.reset(token)


class SqlExecutionCancelledError(RuntimeError):
    """AI-scoped SQL execution ended after a trusted cancellation request."""


class SqlStatementTimeoutUnsupportedError(RuntimeError):
    """A1 (P0-2): raised BEFORE any SQL runs when an AI-scoped statement
    timeout was requested but the driver refused it — fail closed instead
    of executing unbounded."""


def get_database_config(db_id: Optional[str] = None) -> dict:
    """
    Get database configuration by ID.
    If db_id is None, returns default configuration from config.

    Args:
        db_id: Database ID (e.g., "ITINVENT", "MSK-ITINVENT", "OBJ-ITINVENT", "SPB-ITINVENT")

    Returns:
        Dictionary with host, database, username, password, driver
    """
    if not db_id or db_id == config.database.database:
        return {
            "host": config.database.host,
            "database": config.database.database,
            "username": config.database.username,
            "password": config.database.password,
            "driver": config.database.driver,
            "encrypt": config.database.encrypt,
            "trust_server_certificate": config.database.trust_server_certificate,
        }

    # Get config for specific database from environment
    env_prefix = f"DB_{db_id}_"
    trust_raw = str(os.getenv(f"{env_prefix}TRUST_SERVER_CERTIFICATE", "") or "").strip().lower()
    trust_server_certificate = config.database.trust_server_certificate
    if trust_raw:
        trust_server_certificate = trust_raw in {"1", "true", "yes", "on"}
    db_config = {
        "host": os.getenv(f"{env_prefix}HOST", config.database.host),
        "database": os.getenv(f"{env_prefix}DATABASE", db_id),
        "username": os.getenv(f"{env_prefix}USERNAME", "ROUser"),
        "password": os.getenv(f"{env_prefix}PASSWORD", ""),
        "driver": config.database.driver,
        "encrypt": str(os.getenv(f"{env_prefix}ENCRYPT", config.database.encrypt) or "yes").strip() or "yes",
        "trust_server_certificate": trust_server_certificate,
    }
    config.validate_sql_server_tls(
        encrypt=db_config["encrypt"],
        trust_server_certificate=db_config["trust_server_certificate"],
        encrypt_var=f"{env_prefix}ENCRYPT",
        trust_var=f"{env_prefix}TRUST_SERVER_CERTIFICATE",
    )
    return db_config


def build_connection_string(db_config: dict) -> str:
    """Build ODBC connection string from database config."""
    return (
        f"DRIVER={db_config['driver']};"
        f"SERVER={db_config['host']};"
        f"DATABASE={db_config['database']};"
        f"UID={db_config['username']};"
        f"PWD={db_config['password']};"
        f"Encrypt={str(db_config.get('encrypt') or 'yes').strip() or 'yes'};"
        f"TrustServerCertificate={'yes' if db_config.get('trust_server_certificate') else 'no'};"
        "autocommit=True;"
    )


def configure_pyodbc_encoding(conn: pyodbc.Connection) -> None:
    """
    Configure pyodbc string codecs for SQL Server (ITINVENT legacy).

    - VARCHAR/CHAR: Windows-1251 (Cyrillic in legacy ITINVENT schemas).
    - NVARCHAR/NCHAR: UTF-16-LE (SQL Server wide-character wire format).
      Using UTF-8 for SQL_WCHAR causes UnicodeDecodeError on fetch (e.g. 0xE3/0xC4).
    Override via env when a database uses another charset.
    """
    sql_char_encoding = os.getenv("SQL_CHAR_ENCODING", "cp1251")
    sql_wchar_encoding = os.getenv("SQL_WCHAR_ENCODING", "utf-16-le")

    conn.setdecoding(pyodbc.SQL_CHAR, encoding=sql_char_encoding)
    conn.setdecoding(pyodbc.SQL_WCHAR, encoding=sql_wchar_encoding)
    conn.setencoding(encoding=sql_wchar_encoding)
    conn.setencoding(encoding=sql_char_encoding, ctype=pyodbc.SQL_CHAR)


def _env_pool_size(default: int = 10) -> int:
    raw = str(os.getenv("SQL_SERVER_POOL_SIZE", str(default)) or "").strip()
    try:
        return max(1, min(32, int(raw)))
    except (TypeError, ValueError):
        return default


def _env_pool_idle_ping_sec(default: float = 30.0) -> float:
    """Seconds a pooled connection may sit idle before it needs a SELECT 1 ping."""
    raw = str(os.getenv("SQL_SERVER_POOL_IDLE_PING_SEC", str(default)) or "").strip()
    try:
        return max(0.0, min(600.0, float(raw)))
    except (TypeError, ValueError):
        return default


class _PyodbcConnectionPool:
    """Pool of (conn, released_at) entries — SELECT 1 only for idle connections."""

    def __init__(self, connection_string: str, *, pool_size: int, idle_ping_sec: float = 30.0) -> None:
        self._connection_string = connection_string
        self._pool_size = max(1, int(pool_size))
        self._idle_ping_sec = max(0.0, float(idle_ping_sec))
        self._pool: queue.Queue[tuple[pyodbc.Connection, float]] = queue.Queue(maxsize=self._pool_size)
        self._created = 0
        self._lock = threading.Lock()

    def _create_connection(self, *, timeout: int = 30) -> pyodbc.Connection:
        conn = pyodbc.connect(self._connection_string, timeout=max(1, int(timeout)))
        conn.autocommit = False
        configure_pyodbc_encoding(conn)
        return conn

    def _abandon(self, conn: pyodbc.Connection) -> None:
        """Close + drop a conn from pool accounting (broken or unverifiable)."""
        try:
            conn.close()
        except Exception:
            pass
        with self._lock:
            self._created = max(0, self._created - 1)

    def _ping(self, conn: pyodbc.Connection, *, ping_timeout: Optional[float]) -> None:
        """Bounded SELECT 1 health check.

        Validation of a pooled idle connection must never become an unbounded
        blocking statement merely because the caller is outside the AI path.
        The driver timeout covers the ping itself — fail closed on refusal,
        verify the restore, never run an unbounded statement.
        """
        effective_timeout = 5.0 if ping_timeout is None else float(ping_timeout)
        try:
            prev_timeout = conn.timeout
            conn.timeout = max(1, int(effective_timeout + 0.999))
            if conn.timeout != max(1, int(effective_timeout + 0.999)):
                raise RuntimeError("driver ignored statement timeout")
        except Exception as exc:
            self._abandon(conn)
            raise SqlStatementTimeoutUnsupportedError(
                "SQL driver rejected the ping timeout — соединение выброшено, "
                "запрос не выполнялся."
            ) from exc
        try:
            cursor = conn.cursor()
            try:
                cursor.execute("SELECT 1")
            finally:
                cursor.close()
        finally:
            try:
                conn.timeout = prev_timeout
                if conn.timeout != prev_timeout:
                    raise RuntimeError("ping timeout restore not reflected")
            except Exception:
                # Conn state unknown — let acquire's generic handler abandon
                # it and continue with the next pooled connection.
                raise

    def _validate_idle_connection(
        self,
        conn: pyodbc.Connection,
        released_at: float,
        *,
        ping_timeout: Optional[float] = None,
        ping_timeout_factory: Optional[Callable[[], float]] = None,
    ) -> None:
        """Validate a pooled idle connection before handing it to a caller."""
        if time.monotonic() - released_at > self._idle_ping_sec:
            effective_timeout = ping_timeout_factory() if ping_timeout_factory is not None else ping_timeout
            self._ping(conn, ping_timeout=effective_timeout)

    def _requeue_idle_entry(self, conn: pyodbc.Connection, released_at: float) -> None:
        try:
            self._pool.put_nowait((conn, released_at))
        except queue.Full:
            self._abandon(conn)

    def _try_create_connection(self, *, connect_timeout: int = 30) -> pyodbc.Connection | None:
        should_create = False
        with self._lock:
            if self._created < self._pool_size:
                self._created += 1
                should_create = True
        if not should_create:
            return None
        try:
            return self._create_connection(timeout=connect_timeout)
        except Exception:
            with self._lock:
                self._created = max(0, self._created - 1)
            raise

    @staticmethod
    def _driver_budget_seconds(deadline: float) -> int:
        """Whole driver seconds guaranteed not to exceed the remaining budget.

        pyodbc statement/login timeouts are integer seconds. Starting another
        non-interruptible driver operation with less than one second left would
        already violate the acquisition budget, so fail the acquire instead.
        """
        remaining = deadline - time.monotonic()
        whole_seconds = int(remaining)
        if whole_seconds < 1:
            raise queue.Empty
        return whole_seconds

    def _budgeted_ping_timeout(self, ping_timeout: Optional[float], deadline: float) -> float:
        driver_budget = self._driver_budget_seconds(deadline)
        base_timeout = 5.0 if ping_timeout is None else float(ping_timeout)
        return min(base_timeout, float(driver_budget))

    def acquire(self, *, ping_timeout: Optional[float] = None, wait_timeout: Optional[float] = None) -> pyodbc.Connection:
        # ``wait_timeout`` is the total acquisition budget, not merely queue wait:
        # stale-idle validation, replacement connect and queue wait all share it.
        wait_budget = 30.0 if wait_timeout is None else max(0.0, min(30.0, float(wait_timeout)))
        deadline = time.monotonic() + wait_budget
        while True:
            # Drain all immediately available idle entries, not just the first.
            # A broken head-of-queue connection must not hide healthy entries or
            # turn into a false pool wait. Every validation consumes the shared
            # acquisition deadline instead of restarting a full ping budget.
            while True:
                try:
                    conn, released_at = self._pool.get_nowait()
                except queue.Empty:
                    break
                try:
                    self._validate_idle_connection(
                        conn,
                        released_at,
                        ping_timeout_factory=lambda: self._budgeted_ping_timeout(ping_timeout, deadline),
                    )
                    return conn
                except queue.Empty:
                    self._requeue_idle_entry(conn, released_at)
                    raise
                except SqlStatementTimeoutUnsupportedError:
                    raise  # fail-closed: do NOT fall through to another connection
                except Exception:
                    self._abandon(conn)

            conn = self._try_create_connection(connect_timeout=self._driver_budget_seconds(deadline))
            if conn is not None:
                return conn

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise queue.Empty
            try:
                conn, released_at = self._pool.get(timeout=remaining)
            except queue.Empty:
                raise
            try:
                # Connections obtained through the blocking path are idle pool
                # entries too; validate them before use instead of trusting them blindly.
                self._validate_idle_connection(
                    conn,
                    released_at,
                    ping_timeout_factory=lambda: self._budgeted_ping_timeout(ping_timeout, deadline),
                )
                return conn
            except queue.Empty:
                self._requeue_idle_entry(conn, released_at)
                raise
            except SqlStatementTimeoutUnsupportedError:
                raise
            except Exception:
                self._abandon(conn)
                # Loop back: capacity may now permit a replacement connection,
                # and other healthy idle entries may still be present.

    def discard(self, conn: pyodbc.Connection) -> None:
        """Drop a connection that is not known to be usable (failed rollback/disconnect)."""
        try:
            conn.close()
        except Exception:
            pass
        with self._lock:
            self._created = max(0, self._created - 1)

    def release(self, conn: pyodbc.Connection) -> None:
        try:
            self._pool.put_nowait((conn, time.monotonic()))
        except queue.Full:
            try:
                conn.close()
            except Exception:
                pass
            with self._lock:
                self._created = max(0, self._created - 1)


_POOLS: dict[str, _PyodbcConnectionPool] = {}
_POOLS_LOCK = threading.Lock()


def sql_server_pool_metrics() -> dict[str, int]:
    """Aggregate pyodbc pool occupancy without exposing connection strings.

    Counts are approximate point-in-time values by design; they are operational
    telemetry, not synchronization primitives. ``created`` includes both idle
    pooled handles and checked-out in-use connections.
    """
    with _POOLS_LOCK:
        pools = list(_POOLS.values())
    capacity = 0
    created = 0
    idle = 0
    for pool in pools:
        capacity += int(getattr(pool, "_pool_size", 0) or 0)
        created += int(getattr(pool, "_created", 0) or 0)
        queue_obj = getattr(pool, "_pool", None)
        try:
            idle += int(queue_obj.qsize()) if queue_obj is not None else 0
        except Exception:
            pass
    return {
        "pools": len(pools),
        "capacity": capacity,
        "created": created,
        "idle": idle,
        "in_use": max(0, created - idle),
    }


def _get_connection_pool(connection_string: str) -> _PyodbcConnectionPool:
    with _POOLS_LOCK:
        pool = _POOLS.get(connection_string)
        if pool is None:
            pool = _PyodbcConnectionPool(
                connection_string,
                pool_size=_env_pool_size(),
                idle_ping_sec=_env_pool_idle_ping_sec(),
            )
            _POOLS[connection_string] = pool
        return pool


class DatabaseConnectionManager:
    """Manager for SQL Server database connections with dynamic switching."""

    def __init__(self, db_id: Optional[str] = None, *, query_timeout: Optional[float] = None):
        """
        Initialize database manager.

        Args:
            db_id: Database ID to use (None for default)
            query_timeout: Optional pyodbc statement timeout (seconds) applied
                to every connection checkout from this manager. The previous
                value is restored before the connection returns to the pool.
        """
        self._pool_size = _env_pool_size()
        self._db_id = db_id
        self._query_timeout = query_timeout
        self._db_config = get_database_config(db_id)
        self._connection_string = build_connection_string(self._db_config)
        self._pool = _get_connection_pool(self._connection_string)

    def get_current_database(self) -> str:
        """Get current database ID."""
        return self._db_id or self._db_config["database"]

    @contextmanager
    def get_connection(self) -> Generator[pyodbc.Connection, None, None]:
        """
        Get a database connection from the pool.

        Usage:
            with db_manager.get_connection() as conn:
                cursor = conn.cursor()
                cursor.execute("SELECT * FROM ITEMS")
        """
        from backend.database.equipment_pg_context import ensure_legacy_allowed

        ensure_legacy_allowed()
        conn = None
        broken = False
        prev_timeout: Optional[float] = None
        configured_timeout = getattr(self, "_query_timeout", None)
        if configured_timeout is None:
            configured_timeout = ai_sql_query_timeout.get()
        timeout_override = configured_timeout
        sql_deadline = ai_sql_query_deadline.get()
        checkout_wait_timeout = None
        if sql_deadline is not None:
            remaining = float(sql_deadline) - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("AI SQL execution deadline exceeded before connection checkout")
            checkout_wait_timeout = remaining
            deadline_timeout = max(1, int(remaining + 0.999))
            timeout_override = deadline_timeout if timeout_override is None else min(float(timeout_override), deadline_timeout)
        cancellation_registration = None
        cancellation_event = ai_sql_cancellation_event.get()
        try:
            # P0 (cycle 3): the AI-scoped timeout covers the idle SELECT 1
            # ping inside acquire — it must not run unbounded either.
            try:
                conn = self._pool.acquire(ping_timeout=timeout_override, wait_timeout=checkout_wait_timeout)
            except queue.Empty as exc:
                if sql_deadline is not None:
                    raise TimeoutError("AI SQL execution deadline exceeded while waiting for connection checkout") from exc
                raise
            if sql_deadline is not None:
                # Pool queue time consumes the same absolute budget as SQL execution.
                # Recompute after checkout; otherwise a 4.5s queue wait can still
                # receive a fresh 5s driver timeout and overrun the server deadline.
                remaining = float(sql_deadline) - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("AI SQL execution deadline exceeded after connection checkout")
                deadline_timeout = max(1, int(remaining + 0.999))
                timeout_override = deadline_timeout if configured_timeout is None else min(float(configured_timeout), deadline_timeout)
            if timeout_override is not None:
                # A1/P0-2 fail-closed: when a timeout was requested we must be
                # sure the driver actually accepted it — abort before any SQL
                # runs and discard the connection instead of executing
                # unbounded. Non-AI callers (timeout_override is None) are
                # untouched: they never reach this branch.
                try:
                    prev_timeout = conn.timeout
                    conn.timeout = int(timeout_override)
                    if conn.timeout != int(timeout_override):
                        raise RuntimeError("driver ignored statement timeout")
                except Exception as exc:
                    broken = True
                    raise SqlStatementTimeoutUnsupportedError(
                        "SQL driver rejected the statement timeout "
                        f"({timeout_override}s) — запрос отменён до выполнения."
                    ) from exc
            if cancellation_event is not None:
                cancellation_registration = _SqlCursorCancellationRegistration(cancellation_event)
                _register_sql_cancellation(cancellation_registration)
                cancellation_registration.cancel_if_requested()
                if cancellation_registration.cancel_requested:
                    raise SqlExecutionCancelledError("AI SQL execution cancelled before connection use")
                yield _CancellableSqlConnectionProxy(conn, cancellation_registration)
                # Close the race between the last service statement and checkout:
                # once cancellation is observed, never commit a partially consumed
                # multi-statement transaction merely because SQLCancel was a no-op.
                cancellation_registration.cancel_if_requested()
                if cancellation_registration.cancel_requested:
                    raise SqlExecutionCancelledError("AI SQL execution cancelled before commit")
            else:
                yield conn
            conn.commit()
        except Exception:
            if conn:
                try:
                    conn.rollback()
                except Exception:
                    # A connection that cannot roll back is in an unknown state: never pool it,
                    # and keep the original error as the cause the caller sees (DOPS-02).
                    broken = True
            raise
        finally:
            if cancellation_registration is not None:
                _unregister_sql_cancellation(cancellation_registration)
                if cancellation_registration.cancel_requested:
                    # A cancelled statement may leave the connection in a driver-
                    # specific state. Do not pool it for an unrelated employee.
                    broken = True
                cancellation_registration.clear()
            if conn:
                if prev_timeout is not None:
                    try:
                        conn.timeout = prev_timeout
                        if conn.timeout != prev_timeout:
                            raise RuntimeError("timeout restore not reflected")
                    except Exception:
                        # The connection is in an unknown state — never return
                        # it to the pool carrying a mutated timeout.
                        broken = True
                if broken:
                    self._pool.discard(conn)
                else:
                    self._pool.release(conn)

    def test_connection(self) -> bool:
        """Test if database connection is working."""
        try:
            with self.get_connection() as conn:
                cursor = conn.cursor()
                cursor.execute("SELECT 1")
                return True
        except Exception as e:
            print(f"Database connection error: {e}")
            return False

    def execute_query(self, query: str, params: Optional[tuple] = None) -> list[dict]:
        """
        Execute a SELECT query and return results as list of dicts.

        Args:
            query: SQL query with ? placeholders
            params: Tuple of parameters for query

        Returns:
            List of dictionaries with column names as keys
        """
        with self.get_connection() as conn:
            cursor = conn.cursor()
            cursor.execute(query, params or ())

            # Get column names from cursor.description
            columns = [column[0] for column in cursor.description] if cursor.description else []

            # Convert rows to dictionaries
            results = []
            for row in cursor:
                results.append(dict(zip(columns, row)))

            return results

    def execute_update(self, query: str, params: Optional[tuple] = None) -> int:
        """
        Execute an INSERT/UPDATE/DELETE query.

        Args:
            query: SQL query with ? placeholders
            params: Tuple of parameters for query

        Returns:
            Number of affected rows
        """
        with self.get_connection() as conn:
            cursor = conn.cursor()
            cursor.execute(query, params or ())
            return cursor.rowcount


# Global default connection manager instance
db_manager = DatabaseConnectionManager()


def get_db(db_id: Optional[str] = None, *, query_timeout: Optional[float] = None) -> DatabaseConnectionManager:
    """
    Dependency function for FastAPI to get database manager.

    Args:
        db_id: Database ID to use (None for default)
        query_timeout: Optional pyodbc statement timeout (seconds) for every
            checkout of the returned manager

    Returns:
        DatabaseConnectionManager instance
    """
    from backend.database.equipment_pg_context import ensure_legacy_allowed

    ensure_legacy_allowed()
    return DatabaseConnectionManager(db_id, query_timeout=query_timeout)


# User database selection (in-memory for session)
_user_databases: dict[str, str] = {}


def _build_user_key(user_id: Optional[int] = None, username: Optional[str] = None) -> Optional[str]:
    """
    Build a stable key for user-scoped storage.

    Priority:
    1. Non-zero numeric user_id
    2. Username (lowercase)
    """
    if user_id not in (None, 0):
        return f"id:{int(user_id)}"
    if username:
        normalized = str(username).strip().lower()
        if normalized:
            return f"user:{normalized}"
    return None


def set_user_database(user_id: Optional[int], db_id: str, username: Optional[str] = None) -> None:
    """Set selected database for a user (by id or username)."""
    key = _build_user_key(user_id, username)
    if not key:
        return
    _user_databases[key] = db_id


def get_user_database(user_id: Optional[int], username: Optional[str] = None) -> Optional[str]:
    """Get selected database for a user (by id or username)."""
    # Try strict id key first, then username key fallback.
    id_key = _build_user_key(user_id, None)
    if id_key and id_key in _user_databases:
        return _user_databases[id_key]

    user_key = _build_user_key(None, username)
    if user_key and user_key in _user_databases:
        return _user_databases[user_key]

    return None


def clear_user_database(user_id: Optional[int], username: Optional[str] = None) -> None:
    """Clear database selection for a user."""
    id_key = _build_user_key(user_id, None)
    user_key = _build_user_key(None, username)
    if id_key:
        _user_databases.pop(id_key, None)
    if user_key:
        _user_databases.pop(user_key, None)
