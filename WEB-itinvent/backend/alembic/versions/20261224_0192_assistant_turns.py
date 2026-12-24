"""Add the shared-OpenCode transcript turns table.

Revision ID: 20261224_0192
Revises: 20261210_0191

``app.assistant_turns`` stores the ordered visible turns of the hybrid OpenCode
runtime per HUB session. New turns only: the table is written as the shared
conversation advances and never backfilled from legacy private local history.
Rows are keyed by owning user, and (user, session, position) plus
(user, session, reply_id) are unique so reservation/completion races are
arbitrated by the database rather than by the client.
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = "20261224_0192"
down_revision = "20261210_0191"
branch_labels = None
depends_on = None


def _scope() -> str:
    cfg = getattr(op.get_context(), "config", None)
    attrs = getattr(cfg, "attributes", None) or {}
    return str(attrs.get("itinvent_scope", "all") or "all").strip().lower()


def _schema() -> str | None:
    return "app" if op.get_bind().dialect.name == "postgresql" else None


def _has_table(schema: str | None, table: str) -> bool:
    return bool(sa.inspect(op.get_bind()).has_table(table, schema=schema))


def _index_names(schema: str | None, table: str) -> set[str]:
    if not _has_table(schema, table):
        return set()
    return {str(item.get("name")) for item in sa.inspect(op.get_bind()).get_indexes(table, schema=schema)}


def upgrade() -> None:
    if _scope() == "chat":
        return
    schema = _schema()

    if not _has_table(schema, "assistant_turns"):
        op.create_table(
            "assistant_turns",
            sa.Column("user_id", sa.Integer(), nullable=False),
            sa.Column("session_id", sa.String(length=30), nullable=False),
            sa.Column("input_id", sa.String(length=64), nullable=False),
            sa.Column("position", sa.Integer(), nullable=False),
            sa.Column("created_ms", sa.BigInteger(), nullable=False),
            sa.Column("prompt", sa.Text(), nullable=False),
            sa.Column("reply_id", sa.String(length=64), nullable=True),
            sa.Column("reply", sa.Text(), nullable=True),
            sa.Column("completed_ms", sa.BigInteger(), nullable=True),
            sa.PrimaryKeyConstraint("user_id", "session_id", "input_id"),
            sa.UniqueConstraint("user_id", "session_id", "position", name="uq_app_assistant_turn_position"),
            sa.UniqueConstraint("user_id", "session_id", "reply_id", name="uq_app_assistant_turn_reply"),
            schema=schema,
        )

    indexes = _index_names(schema, "assistant_turns")
    if "ix_app_assistant_turn_recent" not in indexes:
        op.create_index(
            "ix_app_assistant_turn_recent",
            "assistant_turns",
            ["user_id", "created_ms"],
            schema=schema,
        )


def downgrade() -> None:
    if _scope() == "chat":
        return
    schema = _schema()
    indexes = _index_names(schema, "assistant_turns")
    if "ix_app_assistant_turn_recent" in indexes:
        op.drop_index("ix_app_assistant_turn_recent", table_name="assistant_turns", schema=schema)
    if _has_table(schema, "assistant_turns"):
        op.drop_table("assistant_turns", schema=schema)
