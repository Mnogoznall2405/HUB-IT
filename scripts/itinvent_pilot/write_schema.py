"""Alembic operations for a disposable writable copy only. Never run from a request."""
from alembic.migration import MigrationContext
from alembic.operations import Operations
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB


def upgrade(conn):
    create(Operations(MigrationContext.configure(conn)))


def create(op):
    """Emit the same Alembic operations online and in the reviewed offline script."""
    op.execute(sa.schema.CreateSchema("pilot_ops"))
    # Keep historical IDs and all children intact. Active readers see only current cards.
    op.rename_table("items", "item_records", schema="pilot_import")
    op.add_column("item_records", sa.Column("archive_target", sa.Text), schema="pilot_import")
    op.add_column("item_records", sa.Column("archive_item", sa.Integer), schema="pilot_import")
    op.execute(sa.text("""CREATE VIEW pilot_import.items AS
        SELECT r.*, r.xmin::text AS row_revision FROM pilot_import.item_records r
        WHERE archive_target IS NULL WITH LOCAL CHECK OPTION"""))
    # Reuse the application tables in a separate namespace, without opening the app DB.
    from backend.appdb.models import (
        AppEquipmentOneCMark, AppEquipmentPhotoCheck, AppEquipmentPhotoOcr,
        AppEquipmentRecentAct, AppEquipmentRecentCard,
    )

    for model in (AppEquipmentPhotoCheck, AppEquipmentPhotoOcr, AppEquipmentRecentCard,
                  AppEquipmentRecentAct, AppEquipmentOneCMark):
        table = model.__table__.to_metadata(sa.MetaData(), schema="pilot_ops")
        op.execute(sa.schema.CreateTable(table))
    op.create_table(
        "operations",
        sa.Column("version", sa.BigInteger, primary_key=True),
        sa.Column("db_id", sa.Text, nullable=False),
        sa.Column("actor", sa.BigInteger, nullable=False),
        sa.Column("request_id", sa.Text),
        sa.Column("digest", sa.Text, nullable=False),
        sa.Column("result", JSONB, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("db_id", "actor", "request_id"),
        schema="pilot_ops",
    )
    op.create_index("ix_operations_version", "operations", ["db_id", "version"], schema="pilot_ops")
    op.create_table(
        "task_events",
        sa.Column("task_id", sa.Text, primary_key=True),
        sa.Column("action", sa.Text, primary_key=True),
        sa.Column("db_id", sa.Text, nullable=False),
        sa.Column("actor", sa.BigInteger, nullable=False),
        sa.Column("payload", JSONB, nullable=False),
        sa.Column("state", sa.Text, nullable=False),
        sa.Column("changed", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        schema="pilot_ops",
    )
    op.create_table(
        "reminders",
        sa.Column("id", sa.Text, primary_key=True),
        sa.Column("db_id", sa.Text, nullable=False),
        sa.Column("actor", sa.BigInteger, nullable=False),
        sa.Column("task_id", sa.Text, nullable=False, unique=True),
        sa.Column("details", JSONB, nullable=False),
        schema="pilot_ops",
    )
    op.create_table(
        "ocr_runs",
        sa.Column("db_id", sa.Text, primary_key=True),
        sa.Column("run_id", sa.Text, nullable=False),
        sa.Column("expires", sa.DateTime(timezone=True), nullable=False),
        sa.Column("state", JSONB, nullable=False),
        schema="pilot_ops",
    )
    op.create_table(
        "drafts",
        sa.Column("id", sa.Text, primary_key=True),
        sa.Column("db_id", sa.Text, nullable=False),
        sa.Column("actor", sa.BigInteger, nullable=False),
        sa.Column("details", JSONB, nullable=False),
        sa.Column("pdf", sa.LargeBinary, nullable=False),
        sa.Column("digest", sa.Text, nullable=False),
        sa.Column("doc_no", sa.Integer),
        sa.Column("expires", sa.DateTime(timezone=True), nullable=False),
        schema="pilot_ops",
    )
    op.create_index("ix_draft_digest", "drafts", ["db_id", "digest"], schema="pilot_ops")
    op.create_table(
        "works",
        sa.Column("db_id", sa.Text, primary_key=True),
        sa.Column("actor", sa.BigInteger, primary_key=True),
        sa.Column("operation_id", sa.Text, primary_key=True),
        sa.Column("journal", sa.Text, nullable=False),
        sa.Column("record", JSONB, nullable=False),
        schema="pilot_ops",
    )
    op.create_table(
        "retired_ids",
        sa.Column("db_id", sa.Text, primary_key=True),
        sa.Column("category", sa.Text, primary_key=True),
        sa.Column("number", sa.Integer, primary_key=True),
        sa.Column("inv_no", sa.Float),
        sa.Column("history_max", sa.Integer),
        sa.Column("actor", sa.BigInteger, nullable=False),
        sa.Column("removed_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        schema="pilot_ops",
    )
    op.create_table(
        "acts",
        sa.Column("id", sa.Text, primary_key=True),
        sa.Column("db_id", sa.Text, nullable=False),
        sa.Column("actor", sa.BigInteger, nullable=False),
        sa.Column("details", JSONB, nullable=False),
        sa.Column("pdf", sa.LargeBinary),
        sa.Column("created_at", sa.DateTime, nullable=False, server_default=sa.func.localtimestamp()),
        schema="pilot_ops",
    )


def downgrade(conn):
    op = Operations(MigrationContext.configure(conn))
    if conn.scalar(sa.text("SELECT EXISTS(SELECT 1 FROM pilot_import.item_records WHERE archive_target IS NOT NULL)")):
        raise RuntimeError("Cannot expose archived cards as active. Restore the original disposable copy.")
    op.execute(sa.text("DROP VIEW pilot_import.items"))
    op.drop_column("item_records", "archive_item", schema="pilot_import")
    op.drop_column("item_records", "archive_target", schema="pilot_import")
    op.rename_table("item_records", "items", schema="pilot_import")
    op.drop_table("equipment_one_c_marks", schema="pilot_ops")
    op.drop_table("equipment_recent_cards", schema="pilot_ops")
    op.drop_table("equipment_recent_acts", schema="pilot_ops")
    op.drop_table("equipment_photo_ocr", schema="pilot_ops")
    op.drop_table("equipment_photo_checks", schema="pilot_ops")
    op.drop_table("task_events", schema="pilot_ops")
    op.drop_table("reminders", schema="pilot_ops")
    op.drop_table("ocr_runs", schema="pilot_ops")
    op.drop_table("acts", schema="pilot_ops")
    op.drop_table("works", schema="pilot_ops")
    op.drop_table("drafts", schema="pilot_ops")
    op.drop_table("retired_ids", schema="pilot_ops")
    op.drop_table("operations", schema="pilot_ops")
    op.execute(sa.schema.DropSchema("pilot_ops"))
