"""Track bounded, server-only continuation checks on existing assistant turns.

Revision ID: 20261229_0195
Revises: 20261229_0194
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = "20261229_0195"
down_revision = "20261229_0194"
branch_labels = None
depends_on = None

_INDEX = "ix_app_assistant_turn_due"


def _app_scope() -> bool:
    cfg = getattr(op.get_context(), "config", None)
    attrs = getattr(cfg, "attributes", None) or {}
    return str(attrs.get("itinvent_scope", "all")).strip().lower() != "chat"


def _table():
    bind = op.get_bind()
    schema = "app" if bind.dialect.name == "postgresql" else None
    inspector = sa.inspect(bind)
    columns = inspector.get_columns("assistant_turns", schema=schema)
    indexes = inspector.get_indexes("assistant_turns", schema=schema)
    return schema, {column["name"] for column in columns}, {index["name"] for index in indexes}


def upgrade() -> None:
    if not _app_scope():
        return
    schema, names, indexes = _table()
    for column in (
        sa.Column("server_binding_json", sa.Text(), nullable=True),
        sa.Column("next_check_ms", sa.BigInteger(), nullable=True),
        sa.Column("observed_until_ms", sa.BigInteger(), nullable=True),
    ):
        if column.name not in names:
            op.add_column("assistant_turns", column, schema=schema)
    if _INDEX not in indexes:
        predicate = sa.text("next_check_ms IS NOT NULL")
        op.create_index(_INDEX, "assistant_turns", ["next_check_ms"], schema=schema,
                        postgresql_where=predicate, sqlite_where=predicate)


def downgrade() -> None:
    if not _app_scope():
        return
    schema, names, indexes = _table()
    if _INDEX in indexes:
        op.drop_index(_INDEX, table_name="assistant_turns", schema=schema)
    for name in ("observed_until_ms", "next_check_ms", "server_binding_json"):
        if name in names:
            op.drop_column("assistant_turns", name, schema=schema)
