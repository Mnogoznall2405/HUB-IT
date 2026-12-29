"""Lost acknowledgements and retries cross two independent databases; exercise both real stores."""
from concurrent.futures import ThreadPoolExecutor
from importlib import import_module
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import text

from test_equipment_pg_reads import engine
from test_equipment_pg_writes import write_cluster
from test_ai_inventory_pg_actions import pg, item
from backend.ai_chat import action_cards as cards, inventory_actions as actions, inventory_scope
from backend.database import queries
from backend.database.equipment_pg_writes import EquipmentError, execute
from backend.models.auth import User
from backend.services import equipment_pg_followup as followup, equipment_pg_tasks as tasks
from backend.services import equipment_pg_service as service


ACTOR = User(id=700001, username="stand.actor", full_name="Тестовый исполнитель", assigned_database="A")
CONTROLLER = {"id": 700002, "name": "Тестовый контролёр"}


@pytest.fixture
def hub(pg, tmp_path, monkeypatch):
    module = import_module("backend.services.hub_service")
    monkeypatch.setenv("HUB_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("TASK_EMAIL_AUTODISPATCH_ENABLED", "0")
    monkeypatch.setenv("TASK_EMAIL_NOTIFICATIONS_ENABLED", "0")
    monkeypatch.setenv("TASK_DISCUSSION_CHAT_ENABLED", "0")
    monkeypatch.setenv("CHAT_MODULE_ENABLED", "0")
    users = {ACTOR.id: ACTOR.model_dump(),
             CONTROLLER["id"]: dict(id=CONTROLLER["id"], username="stand.controller",
                                    full_name=CONTROLLER["name"], role="admin", is_active=True)}
    monkeypatch.setattr(module.user_service, "get_by_id", lambda uid: users.get(int(uid)))
    monkeypatch.setattr(module.user_service, "list_users", lambda: list(users.values()))
    local = module.HubService(database_url=f"sqlite:///{(tmp_path / 'hub.sqlite3').as_posix()}")
    monkeypatch.setattr(module, "hub_service", local)
    monkeypatch.setattr(local, "_task_delegate_user_ids", lambda *args: [])
    monkeypatch.setattr(local, "_create_task_notifications", lambda *args, **kwargs: None)
    monkeypatch.setattr(local, "_publish_task_realtime", lambda *args, **kwargs: None)
    monkeypatch.setattr(local, "_schedule_task_email_outbox_dispatch", lambda: None)
    monkeypatch.setattr(inventory_scope, "_engine", lambda *, writable: pg.engine)
    monkeypatch.setattr(inventory_scope, "_branches", lambda user, db: pg.scope)
    monkeypatch.setattr(inventory_scope.database_catalog, "get_all_db_configs", lambda: [{"id": "A"}])
    monkeypatch.setattr(cards, "transfer_controller", lambda: dict(CONTROLLER))
    monkeypatch.setattr(service, "render_pdf", lambda *args: b"%PDF-stand")
    with pg.engine.begin() as conn:
        conn.execute(text("""INSERT INTO pilot_import.owners(db_id,owner_no,owner_display_name,owner_dept)
                             SELECT 'A',7,'Получатель','ИТ' WHERE NOT EXISTS (
                               SELECT 1 FROM pilot_import.owners WHERE db_id='A' AND owner_no=7)"""))
        conn.execute(text("UPDATE pilot_import.items SET empl_no=7 WHERE db_id='A' AND id=4"))
    return local


def prepare(pg):
    with inventory_scope.action_scope(ACTOR):
        expected = {"123": queries.equipment_change_snapshot(item(pg))}
        controller, location = actions.reviewed_destination("A", None, None, expected)
        owner = pg._rows("SELECT * FROM pilot_import.owners WHERE db_id=:db AND owner_no=7")[0]
        return actions.pin_backend(dict(inv_nos=["123"], expected_items=expected, expected_controller=controller,
                                       expected_location=location, expected_owner=queries.transfer_owner_snapshot(owner),
                                       new_employee_no=7, new_employee="Получатель"))


def confirm(data, action):
    with inventory_scope.action_scope(ACTOR):
        bound = actions.write_catalog("A", data, action)
        return bound, actions.execute(bound, ACTOR, cards.ACTION_TRANSFER, data)


def task_count(hub):
    with hub._db_conn(write=False) as conn:
        return conn.execute(f"SELECT count(*) FROM {hub._TASKS_TABLE}").fetchone()[0]


@pytest.mark.parametrize("lost_ack", [False, True])
def test_actual_hub_task_created_once_and_completed_on_signed_act(pg, hub, lost_ack, monkeypatch):
    data = prepare(pg)
    action = str(uuid4())
    original = hub.create_task
    calls = []

    def interrupted(**kwargs):
        calls.append(kwargs["inventory_task_id"])
        result = original(**kwargs)
        if lost_ack:
            raise TimeoutError("Lost acknowledgement")
        return result

    monkeypatch.setattr(hub, "create_task", interrupted)
    bound, first = confirm(data, action)
    assert first["upload_reminder_created"], first.get("upload_reminder_warning")
    key = first["upload_reminder_task_id"]
    assert confirm(data, action)[1]["upload_reminder_created"]
    assert calls == [key] and task_count(hub) == 1
    task = hub.get_task(key, user_id=ACTOR.id)
    assert task["controller_user_id"] == CONTROLLER["id"]
    assert task["assignee_user_id"] == ACTOR.id and task["status"] == "in_progress"
    reminder = followup.reminder(bound, ACTOR, first["upload_reminder_id"])
    assert reminder["upload_url"] in task["description"]
    signed = dict(reminder_id=reminder["reminder_id"], source_task_id=key, from_employee="Иванова")
    execute(bound, ACTOR, "signed", dict(signed, operation_id=str(uuid4())),
            lambda tx: followup.complete(tx, signed, 500, [123], "Получатель"))
    assert tasks.deliver(bound, ACTOR, key, "complete")
    assert tasks.deliver(bound, ACTOR, key, "complete")
    assert hub.get_task(key, user_id=ACTOR.id)["status"] == "done"


def test_reassigned_controller_blocks_the_reviewed_transfer(pg, hub, monkeypatch):
    data = prepare(pg)
    monkeypatch.setattr(cards, "transfer_controller", lambda: {"id": 700003, "name": "Другой"})
    with pytest.raises(ValueError, match="Контрол"):
        confirm(data, str(uuid4()))
    assert item(pg)["empl_no"] == 1 and task_count(hub) == 0


def test_no_controller_explicitly_reports_missing_task(pg, hub, monkeypatch):
    monkeypatch.setattr(cards, "transfer_controller", lambda: {"id": 0, "name": ""})
    _, result = confirm(prepare(pg), str(uuid4()))
    assert result["success"] and not result["upload_reminder_created"]
    assert "контрол" in result["upload_reminder_warning"].lower()
    assert task_count(hub) == 0


def test_pdf_failure_keeps_the_committed_transfer_task(pg, hub, monkeypatch):
    def fail(*args):
        raise EquipmentError(503, "PDF unavailable")

    monkeypatch.setattr(service, "render_pdf", fail)
    _, result = confirm(prepare(pg), str(uuid4()))
    assert result["success"] and result["job_status"] == "failed"
    assert result["upload_reminder_created"] and task_count(hub) == 1


def test_unverified_creation_never_reissues_the_task(pg, hub, monkeypatch):
    calls = []

    def fail(**kwargs):
        calls.append(kwargs["inventory_task_id"])
        raise TimeoutError("private diagnostic")

    monkeypatch.setattr(hub, "create_task", fail)
    data, action = prepare(pg), str(uuid4())
    for _ in range(2):
        _, result = confirm(data, action)
        assert result["success"] and not result["upload_reminder_created"]
        assert "private" not in result["upload_reminder_warning"]
    assert len(calls) == 1 and task_count(hub) == 0


def test_parallel_confirmation_and_later_job_read_share_one_task(pg, hub, monkeypatch):
    action, data = str(uuid4()), prepare(pg)
    barrier = Barrier(2)
    original = hub.create_task
    calls = []

    def counted(**kwargs):
        calls.append(kwargs["inventory_task_id"])
        return original(**kwargs)

    def transfer(_):
        barrier.wait(5)
        return confirm(data, action)[1]

    monkeypatch.setattr(hub, "create_task", counted)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(transfer, range(2))
    key = first["upload_reminder_task_id"]
    assert calls == [key] and second["upload_reminder_task_id"] == key
    assert service.job(pg, ACTOR, first["job_id"])["upload_reminder_created"]
    assert task_count(hub) == 1


def test_replay_can_reconcile_a_committed_task_after_temporary_read_failure(pg, hub, monkeypatch):
    original = hub.create_task
    action, data = str(uuid4()), prepare(pg)
    calls = []

    def disconnected(**kwargs):
        calls.append(kwargs["inventory_task_id"])
        original(**kwargs)
        raise TimeoutError

    monkeypatch.setattr(hub, "create_task", disconnected)
    with monkeypatch.context() as transient:
        transient.setattr(hub, "get_task", lambda *args, **kwargs: None)
        first = confirm(data, action)[1]
    assert not first["upload_reminder_created"]
    assert confirm(data, action)[1]["upload_reminder_created"]
    assert calls == [first["upload_reminder_task_id"]] and task_count(hub) == 1
