"""Add pg_trgm indexes for AI KB retrieval candidate prefilter.

Revision ID: 20261128_0186
Revises: 20261127_0185
Create Date: 2026-11-28 00:00:00.000000

The Python scorer remains authoritative. These PostgreSQL trigram indexes only
make the SQL candidate prefilter selective for substring queries over title,
content and metadata_json. They can occupy significant disk space on large KB
corpora; apply during the normal explicit release migration window after
checking pg_trgm privileges and free space.
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = "20261128_0186"
down_revision = "20261127_0185"
branch_labels = None
depends_on = None


TABLE_NAME = "ai_kb_chunks"
INDEXES = {
    "ix_app_ai_kb_chunks_title_trgm": "lower(title)",
    "ix_app_ai_kb_chunks_content_trgm": "lower(content)",
    "ix_app_ai_kb_chunks_metadata_trgm": "lower(metadata_json)",
}


def _scope() -> str:
    return str(op.get_context().config.attributes.get("itinvent_scope", "all") or "all").strip().lower()


def _has_table(schema: str | None, table_name: str) -> bool:
    return sa.inspect(op.get_bind()).has_table(table_name, schema=schema)


def _index_names(schema: str | None, table_name: str) -> set[str]:
    if not _has_table(schema, table_name):
        return set()
    return {
        str(item.get("name") or "").strip()
        for item in sa.inspect(op.get_bind()).get_indexes(table_name, schema=schema)
    }


def upgrade() -> None:
    if _scope() == "chat":
        return
    if op.get_bind().dialect.name != "postgresql":
        return
    schema = "app"
    if not _has_table(schema, TABLE_NAME):
        return
    existing = {name.lower() for name in _index_names(schema, TABLE_NAME)}
    if not all(name.lower() in existing for name in INDEXES):
        op.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")
    for name, expression in INDEXES.items():
        if name.lower() in existing:
            continue
        op.execute(
            f"CREATE INDEX {name} ON app.{TABLE_NAME} "
            f"USING gin ({expression} gin_trgm_ops)"
        )


def downgrade() -> None:
    if _scope() == "chat":
        return
    if op.get_bind().dialect.name != "postgresql":
        return
    for name in reversed(list(INDEXES)):
        op.execute(f"DROP INDEX IF EXISTS app.{name}")
