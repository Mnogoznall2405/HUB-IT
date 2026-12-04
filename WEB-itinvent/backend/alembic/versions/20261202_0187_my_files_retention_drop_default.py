"""Drop the database default for ``app.my_files.retention_days``.

Retention is an explicit user/product decision. PostgreSQL databases created by
the original schema carry ``DEFAULT 1``, which can silently classify a file as
one-day retention when an insert path forgets the value. SQLite has no practical
``ALTER COLUMN ... DROP DEFAULT`` support; it is dev-only and the application no
longer relies on implicit retention, so the SQLite branch is deliberately a
revision-only no-op.
"""
from __future__ import annotations

from alembic import op


revision = "20261202_0187"
down_revision = "20261202_0186"
branch_labels = None
depends_on = None


def _scope() -> str:
    cfg = getattr(op.get_context(), "config", None)
    attrs = getattr(cfg, "attributes", None) or {}
    return str(attrs.get("itinvent_scope", "all") or "all").strip().lower()


def upgrade() -> None:
    # My Files belongs to the app scope; chat-only databases treat interleaved
    # app revisions as revision-only no-ops.
    if _scope() == "chat":
        return
    if op.get_bind().dialect.name != "postgresql":
        # SQLite cannot alter a column default in place. Dev databases are rebuilt
        # or already tolerate the no-default application model; do not rewrite the table.
        return
    op.alter_column("my_files", "retention_days", schema="app", server_default=None)


def downgrade() -> None:
    if _scope() == "chat":
        return
    if op.get_bind().dialect.name != "postgresql":
        # Symmetric SQLite no-op: there is no in-place default to restore.
        return
    op.alter_column("my_files", "retention_days", schema="app", server_default="1")
