"""Add ``dedupe_key`` to ``app.ai_pending_actions`` for idempotent draft creation.

MCP ACT contract blocker 3: draft creation is non-idempotent — a timeout/retry of the
same draft tool call inserts a second card for the same business action, and confirming
both would double-execute. ``dedupe_key`` is server-computed at creation time from
(action_type, database_id, canonical payload); a partial unique index over live statuses
('pending', 'executing') makes concurrent duplicates impossible at the database level.
Terminal states free the key, so a confirmed/cancelled/expired action can be drafted
again. Pre-existing rows keep ``dedupe_key`` NULL and opt out of dedupe.

The partial index is expressed in the ORM ``__table_args__`` as well, so dev/test
databases built through ``create_all`` carry the same enforcement; this migration aligns
Alembic-built (production-shape) databases.
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = "20261210_0191"
down_revision = "20261210_0190"
branch_labels = None
depends_on = None


_TABLE = "ai_pending_actions"
_INDEX = "uq_app_ai_pending_actions_dedupe_active"
_WHERE = "status IN ('pending','executing') AND dedupe_key IS NOT NULL"


def _scope() -> str:
    cfg = getattr(op.get_context(), "config", None)
    attrs = getattr(cfg, "attributes", None) or {}
    return str(attrs.get("itinvent_scope", "all") or "all").strip().lower()


def _schema() -> str | None:
    return "app" if op.get_bind().dialect.name == "postgresql" else None


def _has_column(schema: str | None, table: str, column: str) -> bool:
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table(table, schema=schema):
        return False
    return any(item.get("name") == column for item in inspector.get_columns(table, schema=schema))


def upgrade() -> None:
    # Pending actions belong to the app scope; chat-only databases treat interleaved
    # app revisions as revision-only no-ops.
    if _scope() == "chat":
        return
    schema = _schema()
    if not _has_column(schema, _TABLE, "dedupe_key"):
        with op.batch_alter_table(_TABLE, schema=schema) as batch:
            batch.add_column(sa.Column("dedupe_key", sa.String(128), nullable=True))
    qualified_table = f'"{schema}"."{_TABLE}"' if schema else f'"{_TABLE}"'
    op.execute(
        sa.text(
            f'CREATE UNIQUE INDEX IF NOT EXISTS "{_INDEX}" ON {qualified_table} '
            f'("conversation_id", "requester_user_id", "dedupe_key") WHERE {_WHERE}'
        )
    )


def downgrade() -> None:
    if _scope() == "chat":
        return
    schema = _schema()
    qualified_index = f'"{schema}"."{_INDEX}"' if schema else f'"{_INDEX}"'
    op.execute(sa.text(f"DROP INDEX IF EXISTS {qualified_index}"))
    if _has_column(schema, _TABLE, "dedupe_key"):
        with op.batch_alter_table(_TABLE, schema=schema) as batch:
            batch.drop_column("dedupe_key")
