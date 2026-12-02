"""voice_jobs: warm-storage archive markers.

Revision ID: 20260927_0003
Revises: 20260927_0002
Create Date: 2026-09-27
"""
from alembic import op
import sqlalchemy as sa


revision = "20260927_0003"
down_revision = "20260927_0002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    columns = {item["name"] for item in inspector.get_columns("voice_jobs", schema="voice")}
    if "archive_path" not in columns:
        op.add_column(
            "voice_jobs", sa.Column("archive_path", sa.Text(), nullable=True), schema="voice"
        )
    if "archive_at" not in columns:
        op.add_column(
            "voice_jobs",
            sa.Column("archive_at", sa.DateTime(timezone=True), nullable=True),
            schema="voice",
        )
    inspector = sa.inspect(op.get_bind())
    indexes = {str(item.get("name") or "") for item in inspector.get_indexes("voice_jobs", schema="voice")}
    if "ix_voice_jobs_archive_at" not in indexes:
        op.create_index(
            "ix_voice_jobs_archive_at", "voice_jobs", ["archive_at"], schema="voice"
        )


def downgrade() -> None:
    inspector = sa.inspect(op.get_bind())
    columns = {item["name"] for item in inspector.get_columns("voice_jobs", schema="voice")}
    if "archive_at" in columns:
        op.drop_column("voice_jobs", "archive_at", schema="voice")
    if "archive_path" in columns:
        op.drop_column("voice_jobs", "archive_path", schema="voice")
