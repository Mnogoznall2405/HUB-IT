"""Project engineers and handover status for 1C construction projects."""
from alembic import op
import sqlalchemy as sa


revision = "20261231_0198"
down_revision = "20261230_0197"
branch_labels = None
depends_on = None

ROLES = "construction_direction_role_assignments"
GROUPS = "construction_object_1c_groups"
CHECK = "ck_app_construction_direction_role_key"


def _scope():
    return op.get_context().config.attributes.get("itinvent_scope", "all")


def _change(adding):
    if _scope() == "chat":
        return
    bind = op.get_bind()
    schema = "app" if bind.dialect.name == "postgresql" else None
    if schema:
        bind.exec_driver_sql("SET LOCAL lock_timeout = '3s'")
        bind.exec_driver_sql("SET LOCAL statement_timeout = '15s'")
    if adding:
        op.add_column(GROUPS, sa.Column("handed_over", sa.Boolean(), nullable=False,
                                        server_default=sa.false()), schema=schema)
    else:
        roles = sa.table(ROLES, sa.column("role_key"), schema=schema)
        groups = sa.table(GROUPS, sa.column("handed_over"), schema=schema)
        if (bind.scalar(sa.select(1).select_from(roles).where(roles.c.role_key == "chief_project_engineer").limit(1))
                or bind.scalar(sa.select(1).select_from(groups).where(groups.c.handed_over.is_(True)).limit(1))):
            raise RuntimeError("Cannot drop chief_project_engineer history or handover data")
        op.drop_column(GROUPS, "handed_over", schema=schema)
    with op.batch_alter_table(ROLES, schema=schema) as batch:
        batch.drop_constraint(CHECK, type_="check")
        allowed = "'site_manager', 'chief_project_engineer'" if adding else "'site_manager'"
        batch.create_check_constraint(CHECK, f"role_key IN ({allowed})")


def upgrade():
    _change(True)


def downgrade():
    _change(False)
