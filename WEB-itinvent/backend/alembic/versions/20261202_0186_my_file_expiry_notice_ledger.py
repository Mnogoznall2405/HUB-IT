"""Add the persistent ledger for My Files expiry notifications.

The pair ``(file_id, expires_at)`` is the idempotency key: extending a file
changes its expiry instant and therefore creates a new notification version.
Rows already inside their class-specific warning window when the migration runs
are imported as ``baseline`` so the first worker pass does not produce a mass
notification wave: one-day files use two hours, longer-retention files use 24.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from alembic import op
import sqlalchemy as sa


revision = "20261202_0186"
down_revision = "20261127_0185"
branch_labels = None
depends_on = None


_TABLE = "my_file_expiry_notices"


def _scope() -> str:
    cfg = getattr(op.get_context(), "config", None)
    attrs = getattr(cfg, "attributes", None) or {}
    return str(attrs.get("itinvent_scope", "all") or "all").strip().lower()


def _schema() -> str | None:
    return "app" if op.get_bind().dialect.name == "postgresql" else None


def _has_table(schema: str | None, table_name: str) -> bool:
    return bool(sa.inspect(op.get_bind()).has_table(table_name, schema=schema))



def _qualified(schema: str | None, table_name: str) -> str:
    return f"{schema}.{table_name}" if schema else table_name


def _baseline_insert(schema: str | None) -> None:
    # ``my_files`` always exists in the real app graph. The guard keeps this
    # revision independently testable and harmless on partially built dev DBs.
    if not _has_table(schema, "my_files"):
        return
    now = datetime.now(timezone.utc)
    short_cutoff = now + timedelta(hours=2)
    long_cutoff = now + timedelta(hours=24)
    target = _qualified(schema, _TABLE)
    source = _qualified(schema, "my_files")
    is_postgres = op.get_bind().dialect.name == "postgresql"
    insert_verb = "INSERT" if is_postgres else "INSERT OR IGNORE"
    conflict_suffix = "ON CONFLICT DO NOTHING" if is_postgres else ""
    statement = sa.text(
        f"""
        {insert_verb} INTO {target}
            (file_id, expires_at, owner_user_id, status, notify_after,
             notification_id, claimed_at, sent_at, created_at, updated_at)
        SELECT id, expires_at, owner_user_id, 'baseline', :now,
               NULL, :now, NULL, :now, :now
        FROM {source}
        WHERE owner_user_id > 0
          AND retention_days > 0
          AND deleted_at IS NULL
          AND status = 'ready'
          AND expires_at > :now
          AND (
              (retention_days = 1 AND expires_at <= :short_cutoff)
              OR (retention_days != 1 AND expires_at <= :long_cutoff)
          )
        {conflict_suffix}
        """
    ).bindparams(
        sa.bindparam("now", type_=sa.DateTime(timezone=True)),
        sa.bindparam("short_cutoff", type_=sa.DateTime(timezone=True)),
        sa.bindparam("long_cutoff", type_=sa.DateTime(timezone=True)),
    )
    op.get_bind().execute(statement, {"now": now, "short_cutoff": short_cutoff, "long_cutoff": long_cutoff})


def _create_index_if_not_exists(
    schema: str | None,
    name: str,
    columns: list[str],
    *,
    where: str | None = None,
) -> None:
    """Create a ledger index idempotently on both supported dialects."""
    qualified_table = f'"{schema}"."{_TABLE}"' if schema else f'"{_TABLE}"'
    column_sql = ", ".join(f'"{column}"' for column in columns)
    where_sql = f" WHERE {where}" if where else ""
    op.execute(sa.text(f'CREATE INDEX IF NOT EXISTS "{name}" ON {qualified_table} ({column_sql}){where_sql}'))


def upgrade() -> None:
    # My Files is an app-scope domain; chat-only databases treat interleaved
    # app revisions as revision-only no-ops.
    if _scope() == "chat":
        return
    schema = _schema()
    if not _has_table(schema, _TABLE):
        op.create_table(
            _TABLE,
            sa.Column("file_id", sa.String(64), nullable=False),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("owner_user_id", sa.Integer(), nullable=False),
            sa.Column("status", sa.String(16), nullable=False, server_default="pending"),
            sa.Column("notify_after", sa.DateTime(timezone=True), nullable=False),
            sa.Column("notification_id", sa.Text(), nullable=True),
            sa.Column("claimed_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
            sa.Column("sent_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
            sa.PrimaryKeyConstraint("file_id", "expires_at", name="pk_my_file_expiry_notices"),
            schema=schema,
        )
    # ``IF NOT EXISTS`` makes a partially applied dev database convergent without
    # dialect-specific DDL branches. SQLite supports the same partial-index WHERE
    # syntax as PostgreSQL, so the pending hot path is covered in both backends.
    _create_index_if_not_exists(
        schema,
        "ix_my_file_expiry_notices_pending",
        ["owner_user_id", "notify_after"],
        where="status = 'pending'",
    )
    _create_index_if_not_exists(
        schema,
        "ix_my_file_expiry_notices_due_scan",
        ["notify_after", "owner_user_id", "expires_at"],
        where="status = 'pending'",
    )
    _create_index_if_not_exists(
        schema,
        "ix_my_file_expiry_notices_terminal_cleanup",
        ["status", "created_at"],
    )
    _create_index_if_not_exists(
        schema,
        "ix_my_file_expiry_notices_owner_sent",
        ["owner_user_id", "sent_at"],
    )
    _baseline_insert(schema)


def downgrade() -> None:
    if _scope() == "chat":
        return
    schema = _schema()
    if _has_table(schema, _TABLE):
        op.drop_table(_TABLE, schema=schema)
