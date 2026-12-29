"""Keep a transactional record of HUB task deadline changes."""
from datetime import datetime, timezone

import sqlalchemy as sa
from alembic import op

revision = "20261229_0193"
down_revision = "20261224_0192"
branch_labels = None
depends_on = None


def upgrade():
    if op.get_context().config.attributes.get("itinvent_scope") == "chat":
        return
    schema = "app" if op.get_bind().dialect.name == "postgresql" else None
    log = op.create_table(
        "hub_task_deadline_log",
        sa.Column("id", sa.Text, primary_key=True),
        sa.Column("task_id", sa.Text, nullable=True),
        sa.Column("previous_due", sa.Text),
        sa.Column("next_due", sa.Text),
        sa.Column("actor_id", sa.Integer),
        sa.Column("actor_name", sa.Text),
        sa.Column("reason", sa.Text),
        sa.Column("changed_at", sa.Text, nullable=False),
        sa.CheckConstraint("(task_id IS NOT NULL AND actor_id IS NOT NULL) OR id = 'coverage'"),
        schema=schema,
    )
    op.create_index("idx_hub_deadline_task_date", log.name, ["task_id", "changed_at"], schema=schema)
    # A boundary, never a synthetic event for an existing task.
    op.bulk_insert(log, [{"id": "coverage", "changed_at": datetime.now(timezone.utc).isoformat()}])


def downgrade():
    if op.get_context().config.attributes.get("itinvent_scope") != "chat":
        schema = "app" if op.get_bind().dialect.name == "postgresql" else None
        op.drop_table("hub_task_deadline_log", schema=schema)
