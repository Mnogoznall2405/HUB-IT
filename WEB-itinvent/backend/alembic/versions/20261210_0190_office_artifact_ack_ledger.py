"""Add the acknowledgement ledger for ONLYOFFICE save artifacts.

A ``<document_key>_<N>`` cache entry on the Document Server is the sole surviving copy of
user edits until the portal finishes storing them. A row here is written only after the
save transaction commits, so ``(document_key, content_sha256)`` is proof that the exact
bytes survived in portal storage. The cache janitor may delete a save artifact only when
both the key prefix and the byte-exact content hash match an acked row.
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = "20261210_0190"
down_revision = "20261205_0189"
branch_labels = None
depends_on = None


_TABLE = "my_file_office_artifact_acks"


def _scope() -> str:
    cfg = getattr(op.get_context(), "config", None)
    attrs = getattr(cfg, "attributes", None) or {}
    return str(attrs.get("itinvent_scope", "all") or "all").strip().lower()


def _schema() -> str | None:
    return "app" if op.get_bind().dialect.name == "postgresql" else None


def _has_table(schema: str | None, table_name: str) -> bool:
    return bool(sa.inspect(op.get_bind()).has_table(table_name, schema=schema))


def _create_index_if_not_exists(schema: str | None, name: str, columns: list[str]) -> None:
    qualified_table = f'"{schema}"."{_TABLE}"' if schema else f'"{_TABLE}"'
    column_sql = ", ".join(f'"{column}"' for column in columns)
    op.execute(sa.text(f'CREATE INDEX IF NOT EXISTS "{name}" ON {qualified_table} ({column_sql})'))


def upgrade() -> None:
    # My Files is an app-scope domain; chat-only databases treat interleaved
    # app revisions as revision-only no-ops.
    if _scope() == "chat":
        return
    schema = _schema()
    if not _has_table(schema, _TABLE):
        op.create_table(
            _TABLE,
            sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
            sa.Column("document_key", sa.String(64), nullable=False),
            sa.Column("file_id", sa.String(64), nullable=False),
            sa.Column("content_sha256", sa.String(64), nullable=False),
            sa.Column("artifact_key", sa.String(96), nullable=False, server_default=""),
            sa.Column("acked_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
            sa.UniqueConstraint("document_key", "content_sha256", name="uq_app_office_artifact_ack_key_sha"),
            schema=schema,
        )
    _create_index_if_not_exists(schema, "ix_app_office_artifact_ack_sha", ["content_sha256"])
    _create_index_if_not_exists(schema, "ix_app_office_artifact_ack_file", ["file_id"])


def downgrade() -> None:
    if _scope() == "chat":
        return
    schema = _schema()
    if _has_table(schema, _TABLE):
        op.drop_table(_TABLE, schema=schema)
