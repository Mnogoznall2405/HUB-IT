"""Construction project selection and visibility via the Hub HTTP boundary."""
import json
from pathlib import Path
from uuid import uuid4

import pytest

from test_hub_tasks import task_env  # noqa: F401


@pytest.fixture
def department_projects(task_env, monkeypatch, temp_dir):
    from sqlalchemy import event
    from backend.appdb.db import app_session, get_app_engine
    from backend.appdb.models import AppDepartment, AppDepartmentMembership
    from backend.services.department_service import department_service
    from backend.services.user_service import user_service

    url = f"sqlite:///{(Path(temp_dir) / 'departments.sqlite3').as_posix()}"
    engine = get_app_engine(url)
    AppDepartment.__table__.create(engine)
    AppDepartmentMembership.__table__.create(engine)
    monkeypatch.setattr(department_service, "_database_url", url)
    monkeypatch.setattr(department_service, "_use_app_database", True)
    with app_session(url) as session:
        for department, role in (("north", "member"), ("south", "manager")):
            session.add(AppDepartment(id=department, name=department))
            session.add(AppDepartmentMembership(user_id=4, department_id=department, role=role))
    monkeypatch.setattr(user_service, "_load_users", lambda: list(task_env["raw_users"].values()))
    monkeypatch.setattr(user_service, "_load_task_delegate_links", lambda: [
        {"owner_user_id": 6, "delegate_user_id": 4, "is_active": True},
        {"owner_user_id": 2, "delegate_user_id": 4, "is_active": False},
    ])
    reads = []

    def trace(conn, cursor, statement, params, context, many):
        if statement.lstrip().upper().startswith("SELECT") and "department_memberships" in statement:
            reads.append(1)

    event.listen(engine, "before_cursor_execute", trace)
    task_env["set_user"](4)
    try:
        yield {**task_env, "url": url, "reads": reads, "project": "bsbf:" + str(uuid4())}
    finally:
        event.remove(engine, "before_cursor_execute", trace)
        engine.dispose()


def _seed_department_tasks(env, rows):
    service = env["service"]
    with service._connect() as conn:
        conn.executemany(
            f"""INSERT INTO {service._TASKS_TABLE}
            (id, title, created_at, updated_at, project_id, department_id, visibility_scope,
             assignee_user_id, assignee_user_ids, observer_user_ids, created_by_user_id, controller_user_id)
            VALUES (?, ?, '2026-02-01', '2026-02-01', ?, ?, ?, ?, ?, ?, ?, ?)""",
            [
                (name, name, fields.get("project", env["project"]), fields.get("department", "north"),
                 fields.get("scope", "department"), fields.get("assignee", 2),
                 json.dumps(fields.get("assignees", [])), json.dumps(fields.get("observers", [])),
                 fields.get("creator", 1), fields.get("controller", 3))
                for name, fields in rows
            ],
        )
        conn.commit()


def _department_page(env, **options):
    response = env["client"].get("/hub/tasks", params={
        "scope": "department", "project_id": env["project"], "sort_by": "updated_at",
        "sort_dir": "desc", "limit": 200, **options,
    })
    assert response.status_code == 200, response.text
    return response.json()


def test_department_project_membership_sql_is_bounded_across_rows(department_projects):
    env = department_projects
    _seed_department_tasks(env, [(f"task-{i:04d}", {}) for i in range(520)])
    page = _department_page(env, offset=510)
    assert page["total"] == 520
    assert [row["id"] for row in page["items"]] == [f"task-{i:04d}" for i in reversed(range(10))]
    # Prefilter and policy for candidates and cards separately, plus directory enrichment.
    assert 0 < len(env["reads"]) <= 5


@pytest.mark.parametrize("sort_by", ["status", "due_at"])
def test_department_project_page_order_is_stable_across_equal_sort_keys(department_projects, sort_by):
    env = department_projects
    _seed_department_tasks(env, [(f"task-{i:04d}", {}) for i in range(520)])
    first = _department_page(env, sort_by=sort_by, offset=480, limit=20)
    last = _department_page(env, sort_by=sort_by, offset=500, limit=20)
    assert first["total"] == last["total"] == 520
    assert [row["id"] for row in first["items"] + last["items"]] == [
        f"task-{i:04d}" for i in reversed(range(40))
    ]


def test_department_project_permissions_do_not_follow_personal_access_or_survive_demotion(department_projects):
    from sqlalchemy import update
    from backend.appdb.db import app_session
    from backend.appdb.models import AppDepartmentMembership

    env = department_projects
    restricted = {"scope": "department_managers"}
    _seed_department_tasks(env, [
        ("z-owner", {**restricted, "creator": 4}),
        ("y-denied", restricted),
        ("x-observer", {**restricted, "observers": [4]}),
        ("w-coassignee", {**restricted, "assignees": [2, 4]}),
        ("v-delegate", {**restricted, "assignees": [2, 6]}),
        ("u-controller", {**restricted, "controller": 4}),
        ("t-denied", restricted),
        ("s-managed", {**restricted, "department": "south"}),
        ("r-member", {}),
        ("q-private", {"scope": "private"}),
        ("p-foreign", {"department": "other"}),
        ("o-project", {"project": "bsbf:" + str(uuid4())}),
    ])
    first = _department_page(env)
    expected = ["z-owner", "x-observer", "w-coassignee", "v-delegate", "u-controller", "s-managed", "r-member"]
    assert [task["id"] for task in first["items"]] == expected
    with app_session(env["url"]) as session:
        session.execute(update(AppDepartmentMembership).where(
            AppDepartmentMembership.user_id == 4, AppDepartmentMembership.department_id == "south",
        ).values(role="member"))
    second = _department_page(env)
    assert [task["id"] for task in second["items"]] == [name for name in expected if name != "s-managed"]
    assert second["total"] == len(expected) - 1


def test_department_project_no_visible_tasks_skips_directory_on_repeated_get(department_projects, monkeypatch):
    from backend.services.user_service import user_service

    env = department_projects
    _seed_department_tasks(env, [(str(i), {"scope": "department_managers"}) for i in range(20)])
    list_users = user_service.list_users
    loads = []

    def trace_directory():
        loads.append(1)
        return list_users()

    monkeypatch.setattr(user_service, "list_users", trace_directory)
    for _ in range(2):
        env["reads"].clear()
        page = _department_page(env)
        assert page["total"] == 0 and page["items"] == []
        assert 0 < len(env["reads"]) <= 2
    assert not loads


def test_department_project_page_rechecks_revoked_access_before_card_query(department_projects, monkeypatch):
    from sqlalchemy import delete, update
    from backend.appdb.db import app_session
    from backend.appdb.models import AppDepartmentMembership
    from backend.services.user_service import user_service

    env = department_projects
    _seed_department_tasks(env, [
        ("managed", {"scope": "department_managers", "department": "south"}),
        ("member", {}),
        ("global", {"scope": "global"}),
        ("delegated", {"scope": "private", "assignee": 6}),
        ("kept", {"scope": "private", "creator": 4}),
    ])
    original = user_service.get_delegate_user_ids
    revoked = False

    def revoke_after_delegate_decision(owner):
        nonlocal revoked
        delegates = original(owner)
        if owner == 6 and 4 in delegates and not revoked:
            with app_session(env["url"]) as session:
                session.execute(delete(AppDepartmentMembership).where(
                    AppDepartmentMembership.user_id == 4, AppDepartmentMembership.department_id == "north",
                ))
                session.execute(update(AppDepartmentMembership).where(
                    AppDepartmentMembership.user_id == 4, AppDepartmentMembership.department_id == "south",
                ).values(role="member"))
            monkeypatch.setattr(user_service, "_load_task_delegate_links", lambda: [])
            revoked = True
        return delegates

    monkeypatch.setattr(user_service, "get_delegate_user_ids", revoke_after_delegate_decision)
    page = _department_page(env)
    assert revoked
    assert [task["id"] for task in page["items"]] == ["kept"]
    assert page["total"] == 1


def test_department_project_page_drops_restricted_or_moved_tasks_during_read(department_projects, monkeypatch):
    from importlib import import_module

    env = department_projects
    service = env["service"]
    _seed_department_tasks(env, [(name, {}) for name in ("private", "moved", "restricted", "kept")])
    hub = import_module("backend.services.hub_service")
    original = hub.can_view_task
    changed = False

    # Commit after the candidate query and before the card query on a second SQLite connection.
    def change_after_check(*args, **kwargs):
        nonlocal changed
        allowed = original(*args, **kwargs)
        if allowed and not changed:
            with service._connect() as conn:
                conn.executemany(
                    f"UPDATE {service._TASKS_TABLE} SET visibility_scope = ? WHERE id = ?",
                    [("private", "private"), ("department_managers", "restricted")],
                )
                conn.execute(f"UPDATE {service._TASKS_TABLE} SET project_id = ? WHERE id = ?",
                             ("bsbf:" + str(uuid4()), "moved"))
                conn.commit()
            changed = True
        return allowed

    monkeypatch.setattr(hub, "can_view_task", change_after_check)
    page = _department_page(env)
    assert changed
    assert [task["id"] for task in page["items"]] == ["kept"]
    assert page["total"] == 1


def test_project_binding_and_scoped_tasks(task_env, monkeypatch):
    from backend.services import construction_bsbf

    client = task_env["client"]
    select = task_env["set_user"]
    ref, other = str(uuid4()), str(uuid4())
    groups = [{"group_ref": key, "group_name": name} for key, name in (
        (ref, 'Проект "Теплосети"'), (other, "Теплосети 2 этап"))]
    monkeypatch.setattr(construction_bsbf, "current_sites", lambda *, projects_only: {
        "bsbf-10": {"name": "Вологда", "source_groups": groups},
    })
    endpoint = "/hub/task-projects?construction_only=true"
    select(1)
    assert client.get(endpoint).status_code == 403
    task_env["raw_users"][1]["custom_permissions"].append("construction.read")
    select(1)
    first, second = client.get(endpoint).json()["items"]
    assert first["site_name"] == "Вологда"
    assert first["name"] == "Вологда · Теплосети"
    assert first["id"] != second["id"]
    existing = client.get("/hub/task-projects").json()["items"]
    assert first["id"] not in [p["id"] for p in existing]
    body = {"title": "Проверка проекта", "assignee_user_ids": [2], "controller_user_id": 3,
            "project_id": first["id"]}
    assert client.post("/hub/tasks", json={**body, "project_id": "bsbf:" + str(uuid4())}).status_code == 400
    result = client.post("/hub/tasks", json=body)
    assert result.status_code == 200, result.text
    task_id = result.json()["items"][0]["id"]
    assert client.post("/hub/tasks", json={**body, "assignment_mode": "separate",
                                            "assignee_user_ids": [2, 4], "project_id": second["id"]}).is_success
    assert client.get("/hub/tasks").json()["total"] == 3
    assert client.get("/hub/tasks", params={"project_id": first["id"]}).json()["total"] == 1
    page = client.get("/hub/tasks", params={"project_id": [first["id"], second["id"]], "limit": 1}).json()
    assert page["total"] == 3 and len(page["items"]) == 1
    assert client.patch("/hub/task-projects/" + first["id"], json={"name": "Иное"}).status_code == 400
    assert client.post("/hub/task-objects", json={"project_id": first["id"], "name": "Обход"}).status_code == 400
    select(8)
    assert client.post("/hub/tasks", json=body).status_code == 403
    select(4)
    assert first["id"] not in [p["id"] for p in client.get("/hub/task-projects").json()["items"]]
    assert client.get("/hub/tasks", params={"scope": "department", "project_id": first["id"]}).json()["total"] == 0
    select(1)
    assert client.patch("/hub/tasks/" + str(task_id), json={"project_id": second["id"]}).is_success
    assert client.get("/hub/tasks", params={"project_id": first["id"]}).json()["total"] == 0
    assert client.get("/hub/tasks", params={"project_id": second["id"]}).json()["total"] == 3


def test_warm_task_projects_skip_headers_and_recover_after_outage(task_env, monkeypatch):
    import asyncio
    import threading
    from backend.services import construction_bsbf as source, construction_task_projects as tasks
    from backend.services.warehouse_1c_construction import ConstructionSnapshotStore

    class Selection:
        def __init__(self, rows):
            self.rows = iter(rows)

        def Next(self):
            row = next(self.rows, None)
            if row is None:
                return False
            self.__dict__.update(row)
            return True

    ref, ambiguous = str(uuid4()), str(uuid4())
    statements = []

    def query(connection, sql, params):
        statements.append(sql)
        if "Справочник.Склады" in sql:
            return Selection([dict(КодС="child", Род="С00005795", ИмяС="Участок")])
        assert "РАЗЛИЧНЫЕ" in sql and "СсылкаЗаявки" not in sql and not params
        return Selection([
            dict(Проект1=ref, ИмяПроекта="Автопарк", Род="child"),
            dict(Проект1=ref, ИмяПроекта="Автопарк", Род=""),
            dict(Проект1=ambiguous, ИмяПроекта="Общий", Род="child"),
            dict(Проект1=ambiguous, ИмяПроекта="Общий", Род="С00004777"),
        ])

    available = False
    reading, resume = threading.Event(), threading.Event()

    def bridge(operation, payload, **kwargs):
        if not available:
            raise RuntimeError("offline")
        reading.set()
        assert resume.wait(5)
        return source.read_bsbf(None, payload)

    monkeypatch.setattr(source.bsbf_service, "_run_process_bridge_sync", bridge)
    monkeypatch.setattr(source, "_execute_rows", query)
    monkeypatch.setattr(source, "_ref_uuid", lambda c, value: value)
    updated = {"items": [{"kind": "project", "object_ref": "bsbf-10", "name": "Вологда",
                          "source_groups": [{"group_ref": ref, "group_name": "Новый проект"}]}]}
    monkeypatch.setattr(source, "portfolio", ConstructionSnapshotStore(loader=lambda _: updated))
    monkeypatch.setattr(source, "task_catalog", ConstructionSnapshotStore(loader=source._load_task_catalog))
    task_env["raw_users"][1]["custom_permissions"].append("construction.read")
    task_env["set_user"](1)
    client = task_env["client"]
    endpoint = "/hub/task-projects?construction_only=true"
    asyncio.run(tasks.warm_task_projects())
    assert client.get(endpoint).status_code == 503
    assert client.get("/hub/task-projects").is_success
    available = True

    async def open_while_warming():
        warming = asyncio.create_task(tasks.warm_task_projects())
        assert await asyncio.to_thread(reading.wait, 5)
        request = asyncio.create_task(asyncio.to_thread(client.get, endpoint))
        try:
            # Let the HTTP request enter the directory while the COM read is pending.
            await asyncio.sleep(0.1)
            assert not request.done()
        finally:
            resume.set()
        await warming
        assert (await request).is_success

    asyncio.run(open_while_warming())
    assert len(statements) == 2
    for _ in range(2):
        project, = client.get(endpoint).json()["items"]
        assert project["id"] == "bsbf:" + ref and project["site_name"] == "Вологда"
    assert len(statements) == 2

    # A full construction refresh must supersede the earlier compact directory immediately.
    source.current_sites()
    assert client.get(endpoint).json()["items"][0]["name"] == "Вологда · Новый проект"
    assert len(statements) == 2


def test_task_projects_keep_latest_portfolio_during_outage(task_env, monkeypatch):
    from backend.services import construction_bsbf as source
    from backend.services.warehouse_1c_construction import ConstructionSnapshotStore
    from backend.services.warehouse_1c_service import Warehouse1CQueryError

    ref = str(uuid4())
    now = 0

    def catalog(title):
        return {"items": [{"kind": "project", "object_ref": "bsbf-10", "name": "Вологда",
                           "source_groups": [{"group_ref": ref, "group_name": title}]}]}

    def compact(_):
        if now in (5, 10):
            raise Warehouse1CQueryError("offline")
        return catalog("Первый этап" if now == 0 else "Третий этап")

    monkeypatch.setattr(source, "portfolio", ConstructionSnapshotStore(
        loader=lambda _: catalog("Второй этап"), ttl_seconds=2, clock=lambda: now))
    monkeypatch.setattr(source, "task_catalog", ConstructionSnapshotStore(
        loader=compact, ttl_seconds=2, clock=lambda: now))
    task_env["raw_users"][1]["custom_permissions"].append("construction.read")
    task_env["set_user"](1)

    def title():
        item, = task_env["client"].get("/hub/task-projects?construction_only=true").json()["items"]
        return item["name"]

    assert title() == "Вологда · Первый этап"
    now = 1
    source.current_sites()
    assert title() == "Вологда · Второй этап"
    now = 5
    assert title() == "Вологда · Второй этап"
    now = 6
    assert title() == "Вологда · Третий этап"
    now = 10
    assert title() == "Вологда · Третий этап"
