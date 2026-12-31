"""Allow one site manager across all projects of a construction site."""
from alembic import op
import sqlalchemy as sa


revision = "20261230_0197"
down_revision = "20261229_0196"
branch_labels = None
depends_on = None

TABLE = "construction_object_role_assignments"
OLD = "ck_app_construction_object_role_key_v2"
NEW = "ck_app_construction_object_role_key_v3"
ROLES = "'project_lead', 'pto_manager', 'umto_coordinator', 'chief_project_engineer'"


def _scope():
    return op.get_context().config.attributes.get("itinvent_scope", "all")


def _replace(*, adding: bool):
    if _scope() == "chat":
        return
    bind = op.get_bind()
    schema = "app" if bind.dialect.name == "postgresql" else None
    if schema:
        bind.exec_driver_sql("SET LOCAL lock_timeout = '3s'")
        bind.exec_driver_sql("SET LOCAL statement_timeout = '15s'")
    if not adding:
        roles = sa.table(TABLE, sa.column("role_key"), schema=schema)
        if bind.scalar(sa.select(1).select_from(roles).where(roles.c.role_key == "site_manager").limit(1)):
            raise RuntimeError("Cannot remove site_manager while assignments or history exist")
    old, new = (OLD, NEW) if adding else (NEW, OLD)
    allowed = ROLES + (", 'site_manager'" if adding else "")
    with op.batch_alter_table(TABLE, schema=schema) as batch:
        batch.drop_constraint(old, type_="check")
        batch.create_check_constraint(new, f"role_key IN ({allowed})")


def upgrade():
    _replace(adding=True)


def downgrade():
    _replace(adding=False)
