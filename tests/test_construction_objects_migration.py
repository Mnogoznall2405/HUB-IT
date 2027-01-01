from __future__ import annotations

import runpy
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations


ROOT = Path(__file__).resolve().parents[1]
REVISION_OBJECTS = (
    ROOT
    / "WEB-itinvent"
    / "backend"
    / "alembic"
    / "versions"
    / "20260901_0106_construction_objects.py"
)
REVISION_DIRECTION = (
    ROOT
    / "WEB-itinvent"
    / "backend"
    / "alembic"
    / "versions"
    / "20260907_0107_construction_direction_roles.py"
)


def _run_revision(path: Path, operations: Operations, *, name: str) -> None:
    namespace = runpy.run_path(str(path))
    operation = namespace[name]
    operation.__globals__["op"] = operations
    operation.__globals__["_scope"] = lambda: "app"
    operation()


def test_construction_objects_migration_up_and_down():
    engine = sa.create_engine("sqlite+pysqlite:///:memory:", future=True)

    with engine.begin() as connection:
        operations = Operations(MigrationContext.configure(connection))
        _run_revision(REVISION_OBJECTS, operations, name="upgrade")
        inspector = sa.inspect(connection)
        assert inspector.has_table("construction_objects")
        assert inspector.has_table("construction_object_1c_groups")
        assert inspector.has_table("construction_object_role_assignments")
        group_unique = {item["name"] for item in inspector.get_unique_constraints("construction_object_1c_groups")}
        assert "uq_app_construction_object_1c_group_ref" in group_unique
        role_indexes = {item["name"]: item for item in inspector.get_indexes("construction_object_role_assignments")}
        assert role_indexes["uq_app_construction_object_active_role"]["unique"] == 1

        _run_revision(REVISION_OBJECTS, operations, name="downgrade")
        inspector = sa.inspect(connection)
        assert not inspector.has_table("construction_object_role_assignments")
        assert not inspector.has_table("construction_object_1c_groups")
        assert not inspector.has_table("construction_objects")


def test_construction_direction_roles_migration_up_and_down():
    engine = sa.create_engine("sqlite+pysqlite:///:memory:", future=True)

    with engine.begin() as connection:
        operations = Operations(MigrationContext.configure(connection))
        _run_revision(REVISION_OBJECTS, operations, name="upgrade")
        _run_revision(REVISION_DIRECTION, operations, name="upgrade")

        inspector = sa.inspect(connection)
        assert inspector.has_table("construction_direction_role_assignments")
        indexes = {item["name"]: item for item in inspector.get_indexes("construction_direction_role_assignments")}
        assert indexes["uq_app_construction_direction_active_role"]["unique"] == 1

        _run_revision(REVISION_DIRECTION, operations, name="downgrade")
        inspector = sa.inspect(connection)
        assert not inspector.has_table("construction_direction_role_assignments")
        assert inspector.has_table("construction_object_role_assignments")


def test_site_manager_migration_preserves_history_and_active_uniqueness():
    import pytest

    revision = REVISION_DIRECTION.with_name("20261230_0197_construction_site_manager.py")
    engine = sa.create_engine("sqlite+pysqlite:///:memory:")
    with engine.begin() as conn:
        operations = Operations(MigrationContext.configure(conn))
        for path in (REVISION_OBJECTS, REVISION_DIRECTION):
            _run_revision(path, operations, name="upgrade")
        table = sa.Table("construction_object_role_assignments", sa.MetaData(), autoload_with=conn)

        def assign(role):
            conn.execute(table.insert().values(
                role_key=role, object_id="bsbf-10", employee_code="E1",
                employee_name="Тест", assigned_by_user_id=1,
            ))

        assign("chief_project_engineer")
        _run_revision(revision, operations, name="upgrade")
        _run_revision(revision, operations, name="downgrade")
        assert conn.scalar(sa.select(table.c.role_key)) == "chief_project_engineer"
        with pytest.raises(sa.exc.IntegrityError):
            assign("site_manager")
        _run_revision(revision, operations, name="upgrade")
        assign("site_manager")
        with pytest.raises(sa.exc.IntegrityError):
            assign("site_manager")
        with pytest.raises(RuntimeError, match="site_manager"):
            _run_revision(revision, operations, name="downgrade")
        assert conn.scalar(sa.select(sa.func.count()).select_from(table)) == 2


def test_project_engineer_upgrade_preserves_site_roles_and_guards_downgrade():
    import pytest
    revision = REVISION_DIRECTION.with_name("20261231_0198_construction_project_engineer.py")
    with sa.create_engine("sqlite+pysqlite:///:memory:").begin() as conn:
        operations = Operations(MigrationContext.configure(conn))
        for path in (REVISION_OBJECTS, REVISION_DIRECTION, revision):
            _run_revision(path, operations, name="upgrade")
        _run_revision(revision, operations, name="downgrade")
        _run_revision(revision, operations, name="upgrade")
        roles = sa.Table("construction_direction_role_assignments", sa.MetaData(), autoload_with=conn)
        assignment = dict(role_key="chief_project_engineer", object_id="site", employee_code="E1",
                          employee_name="Тест", assigned_by_user_id=1)
        for ref in ("a", "b"):
            conn.execute(roles.insert().values(group_ref=ref, **assignment))
        with pytest.raises(sa.exc.IntegrityError):
            conn.execute(roles.insert().values(group_ref="a", **assignment))
        with pytest.raises(RuntimeError, match="chief_project_engineer"):
            _run_revision(revision, operations, name="downgrade")
