"""Initial voice schema tables.

Revision ID: 20260926_0001
Revises:
Create Date: 2026-09-26
"""

from __future__ import annotations

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

from voice_server.db import VOICE_SCHEMA

revision: str = "20260926_0001"
down_revision: Union[str, Sequence[str], None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = "voice_jobs"
_INITIAL_COLUMNS = {
    "id",
    "kind",
    "status",
    "base_filename",
    "original_filename",
    "stored_path",
    "file_size",
    "settings",
    "speaker_map",
    "enroll",
    "parent_job_id",
    "result",
    "stage",
    "progress",
    "error",
    "log_tail",
    "cancel_requested",
    "created_by",
    "created_at",
    "started_at",
    "finished_at",
    "updated_at",
}


def _index_names(inspector, table_name: str) -> set[str]:
    return {
        str(item.get("name") or "")
        for item in inspector.get_indexes(table_name, schema=VOICE_SCHEMA)
    }


def upgrade() -> None:
    bind = op.get_bind()
    bind.exec_driver_sql(f"CREATE SCHEMA IF NOT EXISTS {VOICE_SCHEMA}")
    inspector = sa.inspect(bind)
    if not inspector.has_table(_TABLE, schema=VOICE_SCHEMA):
        op.create_table(
            _TABLE,
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("kind", sa.String(16), nullable=False),
            sa.Column("status", sa.String(16), nullable=False),
            sa.Column("base_filename", sa.String(512), nullable=True),
            sa.Column("original_filename", sa.String(1024), nullable=True),
            sa.Column("stored_path", sa.Text(), nullable=True),
            sa.Column("file_size", sa.BigInteger(), nullable=True),
            sa.Column("settings", sa.JSON(), nullable=True),
            sa.Column("speaker_map", sa.JSON(), nullable=True),
            sa.Column("enroll", sa.JSON(), nullable=True),
            sa.Column("parent_job_id", sa.String(36), nullable=True),
            sa.Column("result", sa.JSON(), nullable=True),
            sa.Column("stage", sa.String(64), nullable=True),
            sa.Column("progress", sa.Integer(), nullable=False),
            sa.Column("error", sa.Text(), nullable=True),
            sa.Column("log_tail", sa.Text(), nullable=True),
            sa.Column("cancel_requested", sa.Boolean(), nullable=False),
            sa.Column("created_by", sa.String(256), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            schema=VOICE_SCHEMA,
        )

    inspector = sa.inspect(bind)
    columns = {str(item.get("name") or "") for item in inspector.get_columns(_TABLE, schema=VOICE_SCHEMA)}
    missing = sorted(_INITIAL_COLUMNS - columns)
    if missing:
        raise RuntimeError(
            "Existing voice.voice_jobs predates the migration baseline and is missing columns: "
            + ", ".join(missing)
        )
    existing_indexes = _index_names(inspector, _TABLE)
    for name, columns in (
        ("ix_voice_jobs_base_filename", ["base_filename"]),
        ("ix_voice_jobs_status", ["status"]),
        ("ix_voice_jobs_created_at", ["created_at"]),
    ):
        if name not in existing_indexes:
            op.create_index(name, _TABLE, columns, schema=VOICE_SCHEMA)


def downgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    if inspector.has_table(_TABLE, schema=VOICE_SCHEMA):
        op.drop_table(_TABLE, schema=VOICE_SCHEMA)
