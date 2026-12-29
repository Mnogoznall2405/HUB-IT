"""Add descriptive work progress and a server-only continuation binding.

Revision ID: 20261229_0194
Revises: 20261229_0193

Both columns are nullable. Existing transcripts require no backfill.
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = "20261229_0194"
down_revision = "20261229_0193"
branch_labels = None
depends_on = None


def _app_scope() -> bool:
    cfg = getattr(op.get_context(), "config", None)
    attrs = getattr(cfg, "attributes", None) or {}
    return str(attrs.get("itinvent_scope", "all")).strip().lower() != "chat"


def _table() -> tuple[str | None, set[str]]:
    bind = op.get_bind()
    schema = "app" if bind.dialect.name == "postgresql" else None
    columns = sa.inspect(bind).get_columns("assistant_turns", schema=schema)
    return schema, {column["name"] for column in columns}


def upgrade() -> None:
    if not _app_scope():
        return
    schema, names = _table()
    for column in (
        sa.Column("work_state_json", sa.Text(), nullable=True),
        sa.Column("resume_card_id", sa.String(length=64), nullable=True),
    ):
        if column.name not in names:
            op.add_column("assistant_turns", column, schema=schema)


def downgrade() -> None:
    if not _app_scope():
        return
    schema, names = _table()
    for name in ("resume_card_id", "work_state_json"):
        if name in names:
            op.drop_column("assistant_turns", name, schema=schema)
