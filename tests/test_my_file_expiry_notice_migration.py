"""SQLite migration checks for the My Files expiry notification ledger."""
from __future__ import annotations

import runpy
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

REVISION_PATH = (
    Path(__file__).resolve().parents[1]
    / "WEB-itinvent/backend/alembic/versions/20261202_0186_my_file_expiry_notice_ledger.py"
)
RETENTION_DEFAULT_REVISION_PATH = (
    Path(__file__).resolve().parents[1]
    / "WEB-itinvent/backend/alembic/versions/20261202_0187_my_files_retention_drop_default.py"
)


def _migration(connection, scope: str = "app"):
    namespace = runpy.run_path(str(REVISION_PATH))
    operations = Operations(MigrationContext.configure(connection))
    namespace["upgrade"].__globals__["op"] = operations
    namespace["downgrade"].__globals__["op"] = operations
    namespace["upgrade"].__globals__["_scope"] = lambda: scope
    return namespace


def _create_my_files(connection) -> sa.Table:
    metadata = sa.MetaData()
    table = sa.Table(
        "my_files",
        metadata,
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("owner_user_id", sa.Integer(), nullable=False),
        sa.Column("retention_days", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(32), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
    )
    metadata.create_all(connection)
    return table


def test_upgrade_is_repeatable_imports_baseline_and_downgrades_cleanly():
    engine = sa.create_engine("sqlite:///:memory:")
    now = datetime.now(timezone.utc).replace(microsecond=0)
    with engine.begin() as connection:
        source = _create_my_files(connection)
        connection.execute(
            sa.insert(source),
            [
                {
                    "id": "due",
                    "owner_user_id": 7,
                    "retention_days": 7,
                    "status": "ready",
                    "expires_at": now + timedelta(hours=12),
                    "deleted_at": None,
                },
                {
                    "id": "due-one-day-outside-window",
                    "owner_user_id": 7,
                    "retention_days": 1,
                    "status": "ready",
                    "expires_at": now + timedelta(hours=12),
                    "deleted_at": None,
                },
                {
                    "id": "critical-one-day",
                    "owner_user_id": 7,
                    "retention_days": 1,
                    "status": "ready",
                    "expires_at": now + timedelta(hours=1),
                    "deleted_at": None,
                },
                {
                    "id": "far",
                    "owner_user_id": 7,
                    "retention_days": 7,
                    "status": "ready",
                    "expires_at": now + timedelta(days=2),
                    "deleted_at": None,
                },
                {
                    "id": "deleted",
                    "owner_user_id": 7,
                    "retention_days": 7,
                    "status": "ready",
                    "expires_at": now + timedelta(hours=12),
                    "deleted_at": now,
                },
                {
                    "id": "expired",
                    "owner_user_id": 7,
                    "retention_days": 7,
                    "status": "ready",
                    "expires_at": now - timedelta(seconds=1),
                    "deleted_at": None,
                },
            ],
        )
        namespace = _migration(connection)

        namespace["upgrade"]()
        namespace["upgrade"]()

        inspector = sa.inspect(connection)
        assert inspector.has_table("my_file_expiry_notices")
        columns = {column["name"] for column in inspector.get_columns("my_file_expiry_notices")}
        assert columns == {
            "file_id",
            "expires_at",
            "owner_user_id",
            "status",
            "notify_after",
            "notification_id",
            "claimed_at",
            "sent_at",
            "created_at",
            "updated_at",
        }
        assert set(inspector.get_pk_constraint("my_file_expiry_notices")["constrained_columns"]) == {
            "file_id",
            "expires_at",
        }
        index_names = {item["name"] for item in inspector.get_indexes("my_file_expiry_notices")}
        assert "ix_my_file_expiry_notices_pending" in index_names
        assert "ix_my_file_expiry_notices_due_scan" in index_names
        assert "ix_my_file_expiry_notices_terminal_cleanup" in index_names
        assert "ix_my_file_expiry_notices_owner_sent" in index_names

        rows = connection.execute(
            sa.text("SELECT file_id, status FROM my_file_expiry_notices ORDER BY file_id")
        ).all()
        # Baseline mirrors the scanner windows rather than using a flat 24h cutoff:
        # a one-day file 12h out is still future warnable inventory and must not be
        # hidden, while one already inside its 2h window is baselined to avoid the
        # first-run wave. Longer retention uses the 24h window.
        assert rows == [("critical-one-day", "baseline"), ("due", "baseline")]

        namespace["downgrade"]()
        namespace["downgrade"]()
        assert not sa.inspect(connection).has_table("my_file_expiry_notices")


def test_chat_scope_is_a_revision_only_noop():
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        _create_my_files(connection)
        _migration(connection, scope="chat")["upgrade"]()
        assert not sa.inspect(connection).has_table("my_file_expiry_notices")


def test_revision_is_registered_on_top_of_0185():
    namespace = runpy.run_path(str(REVISION_PATH))
    assert namespace["revision"] == "20261202_0186"
    assert namespace["down_revision"] == "20261127_0185"


def test_retention_default_revision_postgres_contract_and_chat_noop():
    namespace = runpy.run_path(str(RETENTION_DEFAULT_REVISION_PATH))
    assert namespace["revision"] == "20261202_0187"
    assert namespace["down_revision"] == "20261202_0186"

    class FakeBind:
        class dialect:
            name = "postgresql"

    class FakeOperations:
        def __init__(self):
            self.alter_calls = []

        def get_bind(self):
            return FakeBind()

        def alter_column(self, *args, **kwargs):
            self.alter_calls.append((args, kwargs))

    fake_op = FakeOperations()
    namespace["upgrade"].__globals__["op"] = fake_op
    namespace["downgrade"].__globals__["op"] = fake_op
    namespace["upgrade"].__globals__["_scope"] = lambda: "app"
    namespace["downgrade"].__globals__["_scope"] = lambda: "app"

    namespace["upgrade"]()
    assert fake_op.alter_calls == [
        (("my_files", "retention_days"), {"schema": "app", "server_default": None})
    ]
    fake_op.alter_calls.clear()
    namespace["downgrade"]()
    assert fake_op.alter_calls == [
        (("my_files", "retention_days"), {"schema": "app", "server_default": "1"})
    ]

    fake_op.alter_calls.clear()
    namespace["upgrade"].__globals__["_scope"] = lambda: "chat"
    namespace["upgrade"]()
    assert fake_op.alter_calls == []


def test_retention_default_revision_sqlite_upgrade_and_downgrade_are_safe_noops():
    namespace = runpy.run_path(str(RETENTION_DEFAULT_REVISION_PATH))
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        operations = Operations(MigrationContext.configure(connection))
        namespace["upgrade"].__globals__["op"] = operations
        namespace["downgrade"].__globals__["op"] = operations
        namespace["upgrade"].__globals__["_scope"] = lambda: "app"
        namespace["downgrade"].__globals__["_scope"] = lambda: "app"

        # SQLite cannot alter column defaults in place; both directions must be
        # revision-only no-ops rather than destructive table rewrites.
        namespace["upgrade"]()
        namespace["downgrade"]()
