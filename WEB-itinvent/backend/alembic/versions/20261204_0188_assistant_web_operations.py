"""Add durable assistant web quota and audit operations.

Revision ID: 20261204_0188
Revises: 20261127_0185

The revision number intentionally skips 0186/0187 because those numbers are used by the
parallel PR #126 migration chain. The exact down_revision must be reconciled by the
integrator if PR #126 lands first; in this branch the chain remains linear from 0185.
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = "20261204_0188"
down_revision = "20261127_0185"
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

    if not _has_table(schema, "assistant_web_quota_keys"):
        op.create_table(
            "assistant_web_quota_keys",
            sa.Column("user_id", sa.Integer(), nullable=False),
            sa.Column("quota_scope", sa.String(length=24), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.PrimaryKeyConstraint("user_id", "quota_scope"),
            schema=schema,
        )

    if not _has_table(schema, "assistant_web_operations"):
        op.create_table(
            "assistant_web_operations",
            sa.Column("id", sa.String(length=64), nullable=False),
            sa.Column("user_id", sa.Integer(), nullable=False),
            sa.Column("tool", sa.String(length=16), nullable=False),
            sa.Column("idempotency_key", sa.String(length=80), nullable=False),
            sa.Column("target_sha256", sa.String(length=64), nullable=False),
            sa.Column("host", sa.String(length=253), nullable=True),
            sa.Column("target_chars", sa.Integer(), nullable=False),
            sa.Column("status", sa.String(length=24), nullable=False),
            sa.Column("outcome", sa.String(length=32), nullable=True),
            sa.Column("error_code", sa.String(length=64), nullable=True),
            sa.Column("response_status", sa.Integer(), nullable=True),
            sa.Column("response_bytes", sa.Integer(), nullable=True),
            sa.Column("estimated_cost_usd", sa.Numeric(12, 6), nullable=False),
            sa.Column("authorized_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("authorize_expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.CheckConstraint("tool IN ('websearch', 'webfetch')", name="ck_app_assistant_web_operation_tool"),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("user_id", "tool", "idempotency_key", name="uq_app_assistant_web_operation_key"),
            schema=schema,
        )

    indexes = _index_names(schema, "assistant_web_operations")
    if "ix_app_assistant_web_operations_quota" not in indexes:
        op.create_index(
            "ix_app_assistant_web_operations_quota",
            "assistant_web_operations",
            ["user_id", "tool", "authorized_at"],
            schema=schema,
        )
    if "ix_app_assistant_web_operations_global_quota" not in indexes:
        op.create_index(
            "ix_app_assistant_web_operations_global_quota",
            "assistant_web_operations",
            ["tool", "authorized_at"],
            schema=schema,
        )
    if "ix_app_assistant_web_operations_authorized" not in indexes:
        op.create_index(
            "ix_app_assistant_web_operations_authorized",
            "assistant_web_operations",
            ["authorized_at"],
            schema=schema,
        )
    if "ix_app_assistant_web_operations_created" not in indexes:
        op.create_index(
            "ix_app_assistant_web_operations_created",
            "assistant_web_operations",
            ["created_at"],
            schema=schema,
        )
    if "ix_app_assistant_web_operations_user_created" not in indexes:
        op.create_index(
            "ix_app_assistant_web_operations_user_created",
            "assistant_web_operations",
            ["user_id", "created_at"],
            schema=schema,
        )


def downgrade() -> None:
    if _scope() == "chat":
        return
    schema = _schema()
    indexes = _index_names(schema, "assistant_web_operations")
    for name in (
        "ix_app_assistant_web_operations_user_created",
        "ix_app_assistant_web_operations_created",
        "ix_app_assistant_web_operations_authorized",
        "ix_app_assistant_web_operations_global_quota",
        "ix_app_assistant_web_operations_quota",
    ):
        if name in indexes:
            op.drop_index(name, table_name="assistant_web_operations", schema=schema)
    if _has_table(schema, "assistant_web_operations"):
        op.drop_table("assistant_web_operations", schema=schema)
    if _has_table(schema, "assistant_web_quota_keys"):
        op.drop_table("assistant_web_quota_keys", schema=schema)
