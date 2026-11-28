"""Validate and canonicalize the final voice schema.

The voice service historically bootstrapped tables with runtime create_all. This
revision is a forward gate for both fresh migrations and databases that already
carry a stamped voice.alembic_version: reaching this head must mean one exact,
runtime-compatible schema rather than merely a successful revision chain.

Revision ID: 20261005_0008
Revises: 20261004_0007
Create Date: 2026-10-05
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op

from voice_server.migration_shape import (
    VOICE_INDEX_CONTRACT,
    bigint,
    boolean,
    float_column,
    integer,
    json_column,
    string,
    text,
    timestamp,
    validate_defaults,
    validate_index,
    validate_unique_contracts,
    validate_table_shape,
)

revision = "20261005_0008"
down_revision = "20261004_0007"
branch_labels = None
depends_on = None

_SCHEMA = "voice"
_INDEXES = VOICE_INDEX_CONTRACT
_ALLOWED_UNIQUE = {
    "voice_jobs": (),
    "share_links": (),
    "voice_assignment_statuses": (("base_filename", "item_key"),),
    "label_projects": (),
    "glossary_terms": (("term_key",),),
}
_EXPECTED_DEFAULTS = {
    "voice_jobs": {"created_at": "now()", "updated_at": "now()"},
    "share_links": {"created_at": "now()"},
    "voice_assignment_statuses": {"status": "'pending'", "created_at": "now()", "updated_at": "now()"},
    "label_projects": {"status": "'queued'", "version": "0", "created_at": "now()", "updated_at": "now()"},
    "glossary_terms": {
        "kind": "'other'",
        "status": "'candidate'",
        "core": "false",
        "occurrences": "1",
        "created_at": "now()",
        "updated_at": "now()",
    },
}


def _set_default(table: str, column: str, default_sql: str) -> None:
    op.execute(
        sa.text(
            f"ALTER TABLE {_SCHEMA}.{table} ALTER COLUMN {column} SET DEFAULT {default_sql}"
        )
    )


def _canonicalize_indexes(inspector) -> None:
    """Normalize the schema-qualified auto-name produced by legacy create_all."""
    correct = "ix_voice_jobs_base_filename"
    legacy = "ix_voice_voice_jobs_base_filename"
    indexes = inspector.get_indexes("voice_jobs", schema=_SCHEMA)
    by_name = {str(item.get("name") or ""): item for item in indexes}
    legacy_index = by_name.get(legacy)
    if legacy_index is None:
        return
    legacy_columns = [str(item) for item in (legacy_index.get("column_names") or [])]
    legacy_matches = legacy_columns == ["base_filename"] and not bool(legacy_index.get("unique"))
    if correct not in by_name and legacy_matches:
        op.execute(sa.text(f"ALTER INDEX {_SCHEMA}.{legacy} RENAME TO {correct}"))
    elif correct in by_name and legacy_matches:
        op.execute(sa.text(f"DROP INDEX {_SCHEMA}.{legacy}"))


def _ensure_indexes(inspector) -> None:
    """Create missing contract indexes; wrong same-named indexes are left for validation to reject."""
    for table, name, columns, unique in _INDEXES:
        existing = {str(item.get("name") or "") for item in inspector.get_indexes(table, schema=_SCHEMA)}
        if name not in existing:
            op.create_index(name, table, columns, unique=unique, schema=_SCHEMA)


def _canonicalize_defaults() -> None:
    timestamp_defaults = {
        "voice_jobs": ("created_at", "updated_at"),
        "share_links": ("created_at",),
        "voice_assignment_statuses": ("created_at", "updated_at"),
        "label_projects": ("created_at", "updated_at"),
        "glossary_terms": ("created_at", "updated_at"),
    }
    for table, columns in timestamp_defaults.items():
        for column in columns:
            _set_default(table, column, "now()")
    _set_default("voice_assignment_statuses", "status", "'pending'")
    _set_default("label_projects", "status", "'queued'")
    _set_default("label_projects", "version", "0")
    _set_default("glossary_terms", "kind", "'other'")
    _set_default("glossary_terms", "status", "'candidate'")
    _set_default("glossary_terms", "core", "false")
    _set_default("glossary_terms", "occurrences", "1")


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())

    validate_table_shape(
        inspector,
        schema=_SCHEMA,
        table="voice_jobs",
        primary_key=["id"],
        columns={
            "id": string(36, False),
            "kind": string(16, False),
            "status": string(16, False),
            "base_filename": string(512, True),
            "original_filename": string(1024, True),
            "stored_path": text(),
            "file_size": bigint(),
            "settings": json_column(),
            "speaker_map": json_column(),
            "enroll": json_column(),
            "parent_job_id": string(36, True),
            "result": json_column(),
            "stage": string(64, True),
            "progress": integer(False),
            "error": text(),
            "log_tail": text(),
            "cancel_requested": boolean(False),
            "archive_path": text(),
            "archive_at": timestamp(),
            "created_by": string(256, True),
            "created_at": timestamp(False),
            "started_at": timestamp(),
            "finished_at": timestamp(),
            "updated_at": timestamp(False),
        },
    )
    validate_table_shape(
        inspector,
        schema=_SCHEMA,
        table="share_links",
        primary_key=["token"],
        columns={
            "token": string(64, False),
            "base_filename": string(512, False),
            "created_by": string(256, True),
            "created_at": timestamp(False),
            "expires_at": timestamp(False),
        },
    )
    validate_table_shape(
        inspector,
        schema=_SCHEMA,
        table="voice_assignment_statuses",
        primary_key=["id"],
        columns={
            "id": string(36, False),
            "base_filename": string(512, False),
            "num": string(16, False),
            "item_key": string(64, True),
            "task_id": string(64, True),
            "status": string(16, False),
            "comment": text(),
            "marked_by": string(256, True),
            "created_at": timestamp(False),
            "updated_at": timestamp(False),
        },
    )
    validate_table_shape(
        inspector,
        schema=_SCHEMA,
        table="label_projects",
        primary_key=["id"],
        columns={
            "id": string(36, False),
            "title": string(512, False),
            "original_filename": string(1024, True),
            "media_path": text(),
            "audio_path": text(),
            "duration": float_column(),
            "status": string(16, False),
            "job_id": string(36, True),
            "aux_job_id": string(36, True),
            "settings": json_column(),
            "variants": json_column(),
            "auto_segments": json_column(),
            "segments": json_column(),
            "speakers": json_column(),
            "version": integer(False),
            "error": text(),
            "created_by": string(256, True),
            "updated_by": string(256, True),
            "edited_at": timestamp(),
            "created_at": timestamp(False),
            "updated_at": timestamp(False),
        },
    )
    validate_table_shape(
        inspector,
        schema=_SCHEMA,
        table="glossary_terms",
        primary_key=["id"],
        columns={
            "id": string(36, False),
            "term": string(120, False),
            "term_key": string(120, False),
            "kind": string(16, False),
            "expansion": text(),
            "aliases": json_column(),
            "status": string(16, False),
            "core": boolean(False),
            "occurrences": integer(False),
            "first_base": string(512, True),
            "last_base": string(512, True),
            "evidence": text(),
            "created_by": string(256, True),
            "updated_by": string(256, True),
            "created_at": timestamp(False),
            "updated_at": timestamp(False),
        },
    )

    _canonicalize_defaults()

    inspector = sa.inspect(op.get_bind())
    _canonicalize_indexes(inspector)
    inspector = sa.inspect(op.get_bind())
    _ensure_indexes(inspector)
    inspector = sa.inspect(op.get_bind())
    for table, name, columns, unique in _INDEXES:
        validate_index(inspector, schema=_SCHEMA, table=table, name=name, columns=columns, unique=unique)
    for table, allowed in _ALLOWED_UNIQUE.items():
        validate_unique_contracts(inspector, schema=_SCHEMA, table=table, allowed=allowed)
    for table, expected_defaults in _EXPECTED_DEFAULTS.items():
        validate_defaults(inspector, schema=_SCHEMA, table=table, expected=expected_defaults)


def downgrade() -> None:
    # Validation/default canonicalization is non-destructive and remains valid at 0007.
    pass
