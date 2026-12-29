"""Mutation scenarios on a disposable PostgreSQL cluster, never a configured application DB."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from sqlalchemy import event, text

from test_equipment_pg_reads import client, engine
from backend.api.v1 import equipment
from scripts.itinvent_pilot import write_schema


CREATE = dict(serial_no="TEST-001", employee_name="Иванова", employee_no=1, type_no=1,
              model_no=1, status_no=1, branch_no="1", loc_no="2", description="Тест")


@pytest.fixture(scope="module", autouse=True)
def write_cluster(engine):
    @event.listens_for(engine, "handle_error")
    def report_error(context):
        error = context.original_exception
        print(type(error).__name__, getattr(error, "sqlstate", None),
              getattr(getattr(error, "diag", None), "statement_position", None))

    with engine.begin() as conn:
        conn.execute(text("SET LOCAL search_path=pilot_import"))
        conn.execute(text("ALTER TABLE items ADD COLUMN comp_no int DEFAULT 0"))
        conn.execute(text("ALTER TABLE owners ADD COLUMN owner_fname text, ADD COLUMN owner_mname text"))
        extras = [("inv_no_buh", "text"), ("suppl_no", "int"), ("service_suppl_no", "int"),
                  ("invent_date", "timestamp"), ("cost", "float"), ("discard_date", "timestamp"), ("hw_id", "int")]
        for name, datatype in extras:
            conn.execute(text(f"ALTER TABLE items ADD COLUMN {name} {datatype}"))
        for name, datatype in extras + [("ci_type", "int"), ("qty", "int")]:
            conn.execute(text(f"ALTER TABLE ci_history ADD COLUMN {name}_old {datatype}, "
                              f"ADD COLUMN {name}_new {datatype}"))
        conn.execute(text("ALTER TABLE ci_history ADD COLUMN comp_no_new int NOT NULL DEFAULT 0, "
                          "ADD COLUMN comp_no_old int"))
        conn.execute(text("UPDATE files SET create_date=now(), create_user='other' WHERE file_no=11"))
        conn.execute(text("INSERT INTO status VALUES ('A', 8, 'Списано')"))
        conn.execute(text("CREATE UNIQUE INDEX ix_inv ON items(db_id,ci_type,inv_no)"))
        conn.execute(text("CREATE UNIQUE INDEX ix_hist ON ci_history(db_id,hist_id)"))
        for table in ("comments", "dev_service", "fields_values", "invent_list", "jobs_list", "moves_list", "tasks_list"):
            conn.execute(text(f"CREATE TABLE {table} (db_id text, item_id int)"))
        conn.execute(text("CREATE TABLE cartriges_replaces (db_id text, item_id int, cartrige_item_id int)"))
        write_schema.upgrade(conn)
        write_schema.downgrade(conn)
        write_schema.upgrade(conn)


@pytest.fixture
def writable(client, engine):
    client.app.state.equipment_write_engine = engine
    return client


def create(http, serial, **extra):
    result = http.post("/equipment/create", json={**CREATE, "serial_no": serial, **extra})
    assert result.status_code == 200, result.text
    return result.json()["inv_no"]


def test_preview_never_falls_through_to_legacy(client, engine, monkeypatch):
    assert client.post("/equipment/create", json=CREATE).status_code == 403
    assert client.patch("/equipment/123", json={"part_no": "bad"}).status_code == 403
    assert client.delete("/equipment/123").status_code == 403
    assert client.get("/equipment/transfer/act-jobs/no-job").status_code == 404

    def unexpected(*args, **kwargs):
        pytest.fail("preview touched a live file or reminder service")

    monkeypatch.setattr(equipment, "get_transfer_file", unexpected)
    monkeypatch.setattr(equipment.transfer_act_reminder_service, "get_reminder", unexpected)
    for writer in (None, engine):
        client.app.state.equipment_write_engine = writer
        forbidden = 403 if writer is None else 404
        for path in ("transfer/to-db/B/files/1", "transfer/reminders/test-id"):
            assert client.get("/equipment/" + path).status_code == forbidden
        for path, data in (
            ("photos/ocr/run", {}),
            ("transfer/email", {"act_ids": ["unknown"], "mode": "old"}),
            ("acts/upload/email", {"doc_no": 1, "mode": "selected", "owner_nos": [1]}),
        ):
            assert client.post("/equipment/" + path, json=data).status_code == (403 if writer is None else 409)
    client.app.state.equipment_write_engine = object()
    assert client.post("/equipment/create", json=CREATE).status_code == 503


def test_card_creation_replay_patch_and_history(writable):
    body = {**CREATE, "employee_no": None, "employee_name": "Семёнов Петр",
            "model_no": None, "model_name": "Дельта", "mac_address": "001122334455"}
    headers = {"Idempotency-Key": "card-create-1"}
    first = writable.post("/equipment/create", json=body, headers=headers)
    assert first.status_code == 200, first.text
    row = first.json()
    assert row["created_model"] and row["created_owner"]
    assert writable.post("/equipment/create", json=body, headers=headers).json() == row
    assert writable.post("/equipment/create", json=CREATE, headers=headers).status_code == 409
    url = "/equipment/" + row["inv_no"]
    card = writable.get(url).json()
    assert (card["employee_name"], card["model_name"], card["mac_address"]) == (
        "Семёнов Петр", "Дельта", "00:11:22:33:44:55")
    edits = {"status_no": 8, "serial_no": "NEW-001", "part_no": "PN"}
    headers = {"Idempotency-Key": "card-edit-1"}
    updated = writable.patch(url, json=edits, headers=headers)
    assert updated.status_code == 200, updated.text
    assert writable.patch(url, json=edits, headers=headers).json() == updated.json()
    assert updated.json()["status"] == "Списано" and updated.json()["data_version"] > 0
    assert writable.patch(url, json={"status_no": 8}).status_code == 200
    events = writable.get(url + "/history").json()["history"]
    assert len(events) == 2
    assert (events[0]["old_status_no"], events[0]["new_status_no"], events[0]["old_serial_no"],
            events[0]["new_serial_no"], events[0]["ch_user"]) == (1, 8, "TEST-001", "NEW-001", "reader")
    assert writable.get("/equipment/123", headers={"X-Database-ID": "B"}).json()["serial_no"] == "XYZ"


def test_invalid_updates_and_forbidden_moves_are_atomic(writable, monkeypatch, engine):
    async def scoped(*args):
        return frozenset({1})
    monkeypatch.setattr(equipment, "_branch_scope", scoped)
    assert writable.patch("/equipment/124", json={"empl_no": 1}).status_code == 404
    assert writable.patch("/equipment/123", json={"branch_no": 2}).status_code == 403
    assert writable.patch("/equipment/123", json={"branch_no": None}).status_code == 400
    assert writable.patch("/equipment/123", json={"type_no": 9}).status_code == 400
    assert writable.patch("/equipment/123", json={"model_no": 99}).status_code == 400
    assert writable.patch("/equipment/123", json={"serial_no": "ab-18"}).status_code == 409
    invalid = {**CREATE, "employee_name": "Новый Владелец", "employee_no": None, "status_no": 999}
    assert writable.post("/equipment/create", json=invalid).status_code == 400
    with engine.connect() as conn:
        assert not conn.scalar(text("SELECT count(*) FROM pilot_import.owners WHERE owner_lname='Новый'"))
    assert writable.get("/equipment/123/history").json()["total"] == 2


def test_concurrent_duplicate_and_distinct_creates(writable):
    gate = Barrier(4)

    def send(serial):
        gate.wait(timeout=10)
        return writable.post("/equipment/create", json={**CREATE, "serial_no": serial})

    with ThreadPoolExecutor(max_workers=4) as pool:
        responses = list(pool.map(send, ("PAR-1", "par-1", "PAR-2", "PAR-3")))
    assert sorted(r.status_code for r in responses) == [200, 200, 200, 409]
    assert len({r.json()["inv_no"] for r in responses if r.is_success}) == 3


def test_batch_move_replay_and_rollback(writable):
    inv = create(writable, "MOVE")
    move = dict(inv_nos=[inv, "998812"], branch_no=2, loc_no=3, operation_id="move-1234")
    url = "/equipment/transfer/location"
    assert writable.post(url, json=move).status_code == 404
    assert writable.get("/equipment/" + inv).json()["branch_no"] == 1
    move["inv_nos"] = [inv, inv]
    first = writable.post(url, json=move)
    assert first.status_code == 200, first.text
    assert first.json()["success_count"] == 1
    assert writable.post(url, json=move).json() == first.json()
    assert writable.post(url, json={**move, "loc_no": 2}).status_code == 409
    card = writable.get("/equipment/" + inv).json()
    assert (card["branch_no"], card["loc_no"], card["empl_no"]) == (2, 3, 1)
    assert writable.get("/equipment/" + inv + "/history").json()["total"] == 2


def test_conflicting_card_edits(writable):
    url = "/equipment/" + create(writable, "LOCKED")
    rev = writable.get(url).json()["revision"]
    inv = url.rsplit("/", 1)[-1]
    batch = writable.post("/equipment/by-inv-nos", json={"inv_nos": [inv]}).json()
    assert batch["equipment"][0]["revision"] == rev
    grouped = writable.get("/equipment/all-grouped").json()["grouped"]
    row = next(r for branch in grouped.values() for room in branch.values() for r in room
               if int(r["INV_NO"]) == int(inv))
    assert row["revision"] == rev
    gate = Barrier(2)

    def edit(value):
        gate.wait(timeout=10)
        return writable.patch(url, json={"part_no": value}, headers={"If-Match": f'"{rev}"'})

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(edit, ["PN-A", "PN-B"]))
    assert sorted(result.status_code for result in results) == [200, 412]
    assert writable.delete(url + "?with_history=true", headers={"If-Match": f'"{rev}"'}).status_code == 412
    assert writable.get(url).json()["part_no"] == next(r for r in results if r.is_success).json()["part_no"]
    assert writable.get(url + "/history").json()["total"] == 2


def test_stock_retries_conflicts_and_qr_card(writable):
    added = writable.post("/equipment/consumables/create", json={
        "branch_no": 1, "loc_no": 2, "type_no": 1, "model_name": "Картридж", "qty": 5,
    })
    assert added.status_code == 200, added.text
    item = added.json()["item_id"]
    url = f"/equipment/consumables/{item}"
    assert writable.get(url).json()["qty"] == 5
    assert writable.get("/equipment/consumables/lookup?model_name=Картридж").json()[0]["id"] == item
    assert writable.get("/equipment/consumables-grouped").json()["total"] >= 2
    body = {"item_id": item, "qty": 3, "operation_id": "stock-123"}
    consume = "/equipment/consumables/consume"
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(lambda _: writable.post(consume, json=body), range(2)))
    assert responses[0].json() == responses[1].json()
    assert responses[0].json()["qty_new"] == 2
    insufficient = writable.post(consume, json={**body, "operation_id": "stock-124"})
    assert insufficient.status_code == 409
    assert insufficient.headers["X-Consumable-Outcome"] == "rejected"
    conflict = writable.post(consume, json={**body, "qty": 1})
    assert conflict.status_code == 409
    assert "X-Consumable-Outcome" not in conflict.headers
    assert writable.get(url).json()["qty"] == 2
    inv = create(writable, "WORK-0001")
    work = dict(serial_number="WORK-0001", component_type="ram", component_model="DIMM", branch="Центр",
                location="Зал", inv_no=inv, db_name="A")
    request = dict(item_id=item, qty=1, operation_id="work-stock-1", work=dict(kind="component", payload=work))
    work["db_name"] = "B"
    rejected = writable.post(consume, json=request)
    assert rejected.status_code == 409
    assert rejected.headers["X-Consumable-Outcome"] == "rejected"
    invalid = writable.post(consume, json={**request, "work": {"kind": "cartridge", "payload": {
        "printer_model": "QA PC 123", "cartridge_color": "black", "branch": "Центр",
        "location": "Зал", "inv_no": inv}}})
    assert invalid.status_code == 400
    assert invalid.headers["X-Consumable-Outcome"] == "rejected"
    assert writable.get(url).json()["qty"] == 2
    work["db_name"] = "A"
    first = writable.post(consume, json=request)
    assert first.is_success, first.text
    assert first.json()["work_status"] == "recorded"
    assert writable.post(consume, json=request).json() == first.json()
    assert "Замена" in writable.get("/equipment/" + inv).json()["DESCRIPTION"]
    assert writable.patch("/equipment/consumables/qty", json={"item_id": item, "qty": 0}).json()["qty_old"] == 1
    assert not writable.get("/equipment/consumables/lookup?model_name=Картридж").json()
    assert writable.get("/equipment/consumables/1").status_code == 404


class _IsolatedTasks:
    def __init__(self):
        self.created = []
        self.closed = []

    def ensure_transfer_act_reminder_task_project(self):
        return {"id": "test-project"}

    def create_task(self, **params):
        self.created.append(params)
        return {"id": params["inventory_task_id"], "title": params["title"]}

    def complete_task_direct(self, **params):
        self.closed.append(params["task_id"])
        return {"id": params["task_id"], "status": "completed"}


def test_reviewed_transfer_requires_current_controller_and_never_resends_unknown_task(writable, engine):
    from backend.database import queries
    from backend.database.equipment_pg_context import bind
    from backend.database.equipment_pg_reads import PostgresEquipmentReads
    from backend.models.auth import User
    from backend.services import equipment_transfer_execution_service as commands

    class Disconnected(_IsolatedTasks):
        def create_task(self, **params):
            super().create_task(**params)
            raise TimeoutError("Lost acknowledgement")

    tasks = Disconnected()
    inv = create(writable, "CONTROLLER-2")
    operator = User(id=1, username="reviewer", role="admin", is_active=True)
    controller = {"id": 12, "name": "Проверяющий"}
    pg = PostgresEquipmentReads(engine, "A", None, True, tasks=tasks, task_controller=controller)
    with bind(pg, operator):
        args = dict(inv_nos=[inv], operation_id="controller-task-01", new_employee_no=1, new_employee="Иванова",
                    expected_items={inv: queries.equipment_change_snapshot(queries.get_equipment_by_inv(inv))},
                    expected_owner=queries.transfer_owner_snapshot(queries.get_owner_by_no(1)),
                    expected_controller={"id": 13, "name": "Другой"}, expected_location={})
        with pytest.raises(commands.EquipmentTransferExecutionError) as err:
            commands.execute_equipment_transfer(payload=args, current_user=operator, db_id="A")
        assert err.value.status_code == 409 and not tasks.created
        args["expected_controller"] = controller
        for attempt in range(2):
            result = commands.execute_equipment_transfer(payload=args, current_user=operator, db_id="A")
            assert result["success_count"] == 1
            assert not result["upload_reminder_created"] and result["upload_reminder_warning"]
        assert len(tasks.created) == 1


def test_owner_transfer_generates_isolated_download_and_no_duplicate_history(writable):
    from io import BytesIO
    from pypdf import PdfReader

    tasks = _IsolatedTasks()
    writable.app.state.equipment_tasks = tasks
    writable.app.state.equipment_task_controller = {"id": 4, "name": "Контролёр"}
    inv = create(writable, "OWNER-SN")
    body = dict(new_employee="Тестов Получатель", inv_nos=[inv], operation_id="owner-123")
    first = writable.post("/equipment/transfer", json=body)
    assert first.status_code == 200, first.text
    assert writable.post("/equipment/transfer", json=body).json() == first.json()
    card = writable.get("/equipment/" + inv).json()
    assert card["employee_name"] == body["new_employee"]
    assert writable.get("/equipment/" + inv + "/history").json()["total"] == 2
    rows = writable.get(f"/equipment/employee/{card['empl_no']}/items").json()["equipment"]
    assert [row["inv_no"] for row in rows] == [inv]
    job = "/equipment/transfer/act-jobs/" + first.json()["job_id"]
    assert writable.get(job).json() == first.json()
    reminder = "/equipment/transfer/reminders/" + first.json()["upload_reminder_id"]
    assert writable.get(reminder).json()["pending_groups"][0]["inv_nos"] == [inv]
    assert writable.get(reminder).json()["controller_user_id"] == 4
    assert len(tasks.created) == 1
    assert tasks.created[0]["inventory_task_id"] == first.json()["upload_reminder_task_id"]
    assert writable.get(reminder, headers={"X-Database-ID": "B"}).status_code == 404
    assert writable.get(job, headers={"X-Database-ID": "B"}).status_code == 404
    act = first.json()["acts"][0]
    download = "/equipment/transfer/act/" + act["act_id"]
    response = writable.get(download)
    assert response.status_code == 200
    assert act["file_type"] == "pdf" and response.headers["content-type"] == "application/pdf"
    doc = PdfReader(BytesIO(response.content))
    assert "OWNER-SN" in "".join(page.extract_text() for page in doc.pages).replace("\n", "")
    assert writable.get(download).content == response.content
    sent = []

    async def capture_mail(**message):
        sent.append(message)
        return True

    writable.app.state.equipment_mail_sender = capture_mail
    email = dict(act_ids=[act["act_id"]], mode="old")
    assert writable.post("/equipment/transfer/email", json=email).json()["success_count"] == 1
    assert sent[0]["recipient_email"] == "a@example.org" and sent[0]["file_bytes"] == response.content
    assert writable.post("/equipment/transfer/email", json=email, headers={"X-Database-ID": "B"}).status_code == 404
    assert len(sent) == 1
    assert writable.get(download, headers={"X-Database-ID": "B"}).status_code == 404
    assert writable.post("/equipment/transfer/act-only", json={
        "issuer_employee": "Тест", "inv_nos": [inv]}).json()["acts"][0]["new_employee"] == body["new_employee"]
    assert writable.get("/equipment/" + inv + "/history").json()["total"] == 2


def test_cross_catalog_archive_replay_receipt_and_failed_batch(writable, engine, monkeypatch):
    from backend.services import equipment_pg_service

    src = create(writable, "CROSS-401")
    second = create(writable, "CROSS-402")
    url = "/equipment/transfer/to-db"
    tasks = _IsolatedTasks()
    data = dict(inv_nos=[src, second], target_db="B", target_owner_no=1, target_branch_no=1,
                target_loc_no=1, operation_id="cross-catalog-1", task_assignee_user_ids=[2, 3])
    assert writable.post(url, json=data).status_code == 409
    writable.app.state.equipment_tasks = tasks
    # Same numeric type key, different name. Never substitute the other type.
    assert writable.post(url, json=data).status_code == 409
    assert writable.get("/equipment/" + src).status_code == 200
    with engine.begin() as conn:
        conn.execute(text("UPDATE pilot_import.items SET cost=2300, inv_no_buh='00712' WHERE db_id='A' AND inv_no=:n"),
                     {"n": float(src)})
        conn.execute(text("INSERT INTO pilot_import.ci_types VALUES ('B',1,21,'ПК')"))
        conn.execute(text("INSERT INTO pilot_import.status VALUES ('B',2,'В работе')"))
        conn.execute(text("INSERT INTO pilot_import.loc_branch VALUES ('B',1,1)"))

    def fail_pdf(*args):
        raise equipment_pg_service.EquipmentError(503, "Тест")

    with monkeypatch.context() as patch:
        patch.setattr(equipment_pg_service, "render_pdf", fail_pdf)
        assert writable.post(url, json=data).status_code == 503
    assert writable.get("/equipment/" + src).is_success
    assert writable.post(url, json={**data, "inv_nos": [src, "999888"]}).status_code == 404
    response = writable.post(url, json=data)
    assert response.status_code == 200, response.text
    report = response.json()
    assert report["summary"]["ok"] == 2 and not report["replayed"]
    assert writable.post(url, json=data).json()["replayed"]
    assert report["task"]["id"] == tasks.created[0]["inventory_task_id"]
    assert tasks.created[0]["assignee_user_ids"] == [2, 3] and len(tasks.created) == 1
    assert writable.post(url, json={**data, "inv_nos": [src]}).status_code == 409
    assert writable.get("/equipment/" + src).status_code == 404
    headers = {"X-Database-ID": "B"}
    target_url = "/equipment/" + str(report["items"][0]["inv_no_new"])
    target = writable.get(target_url, headers=headers).json()
    assert (target["serial_no"], target["employee_name"], target["type_name"]) == ("CROSS-401", "Петров", "ПК")
    events = writable.get(target_url + "/history", headers=headers).json()["history"]
    assert any(e.get("ch_comment") == "Создание карточки" for e in events)
    assert writable.delete(target_url + "?force=true", headers=headers).status_code == 409
    with engine.connect() as conn:
        assert tuple(conn.execute(text("SELECT cost, inv_no_buh FROM pilot_import.items "
                                       "WHERE db_id='B' AND serial_no='CROSS-401'")).one()) == (2300, "00712")
    with engine.connect() as conn:
        assert conn.execute(text("""SELECT count(*) FROM pilot_import.item_records
            WHERE db_id='A' AND archive_target='B' AND serial_no LIKE 'CROSS-40%'""")).scalar() == 2
    path = url + "/B/files/" + str(report["acts"][0]["file_no"])
    pdf = writable.get(path)
    assert pdf.content.startswith(b"%PDF-")
    assert writable.get(path, headers=headers).status_code == 404
    sent = []

    async def capture_mail(**message):
        sent.append(message)
        return True

    writable.app.state.equipment_mail_sender = capture_mail
    assert writable.post(path + "/email", json={"recipient_email": "a@example.org"}).json()["sent"]
    assert sent[0]["file_bytes"] == pdf.content


def test_photo_provenance_rotation_review_and_catalog_isolation(writable):
    from io import BytesIO
    from PIL import Image
    from backend.api import deps
    from backend.models.auth import User

    image = BytesIO()
    Image.new("RGB", (11, 19), "red").save(image, format="PNG")
    inv = create(writable, "PHOTO-1")
    item = writable.get("/equipment/" + inv).json()["id"]
    url = f"/equipment/{item}/photos"
    files = {"file": ("pic.png", image.getvalue(), "image/png")}
    headers = {"Idempotency-Key": "photo-upload"}
    upload = writable.post(url, files=files, headers=headers)
    assert upload.status_code == 200, upload.text
    assert writable.post(url, files=files, headers=headers).json() == upload.json()
    number = upload.json()["file_no"]
    photo = f"{url}/{number}"
    assert writable.post(photo + "/verify").status_code == 403
    listing = writable.get(url).json()
    assert len(listing["photos"]) == 1 and listing["photos"][0]["is_own"]
    assert writable.get(photo + "/content", headers={"X-Database-ID": "B"}).status_code == 404
    assert writable.post(photo + "/rotate", json={"degrees": 90}).status_code == 200
    assert Image.open(BytesIO(writable.get(photo + "/content").content)).size == (19, 11)

    def recognize(jpeg):
        assert Image.open(BytesIO(jpeg)).size == (19, 11)
        return '{"photo_type":"label","serials":["PHOTO-1"]}', {}

    writable.app.state.equipment_photo_recognizer = recognize
    ocr = "/equipment/photos/ocr/"
    assert writable.post(ocr + "run", json={"limit": 10}).json()["started"]
    summary = writable.get(ocr + "summary").json()
    assert summary["analyzed"] >= 1 and summary["items_confirmed"] >= 1, summary
    assert writable.get(ocr + "summary", headers={"X-Database-ID": "B"}).json()["analyzed"] == 0
    writable.app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=2, username="reviewer", role="admin", is_active=True)
    assert writable.post(photo + "/reject", json={"reason": "Блик"}).json()["rejected"]
    assert writable.patch(photo + "/reject", json={"reason": "Тень"}).json()["reject_reason"] == "Тень"
    assert writable.post(photo + "/verify").json()["verified"]
    result = writable.get(url).json()["photos"][0]
    assert result["verified"] and not result["rejected"] and result["verified_by"] == "reviewer"
    assert writable.delete(photo + "/verify").json()["changed"]
    assert not writable.get(url).json()["photos"][0]["verified"]
    assert writable.get(url).json()["serial_confirmed_by_photo"]
    assert writable.patch("/equipment/" + inv, json={"serial_no": "COMPLETELY-DIFFERENT"}).is_success
    assert not writable.get(url).json()["serial_confirmed_by_photo"]


def test_reviewed_status_and_location_never_overwrite_a_newer_card(writable, engine):
    from backend.database import queries
    from backend.database.equipment_pg_context import bind
    from backend.database.equipment_pg_reads import PostgresEquipmentReads
    from backend.services import equipment_transfer_execution_service as commands
    from backend.models.auth import User

    inv = create(writable, "REVIEW-100")
    actor = User(id=1, username="reviewer", role="admin", is_active=True)
    with bind(PostgresEquipmentReads(engine, "A", None, True), actor):
        expected = {inv: queries.equipment_change_snapshot(queries.get_equipment_by_inv(inv))}
        status = dict(inv_nos=[inv], new_status_no=8, new_status="Списано", expected_items=expected)
        move = dict(inv_nos=[inv], branch_no=1, loc_no=2, new_branch="Центр", new_location="Зал",
                    expected_items=expected)
        submit = commands.execute_equipment_status_change
        result = submit(payload=status, current_user=actor, db_id="A", operation_id="review-001")
        assert result["success_count"] == 1
        assert submit(payload=status, current_user=actor, db_id="A", operation_id="review-001") == result
        with pytest.raises(commands.EquipmentTransferExecutionError) as error:
            commands.execute_equipment_location_transfer(payload=move, db_id="A", current_user=actor,
                                                         operation_id="review-002")
        assert error.value.status_code == 409
        assert queries.get_equipment_by_inv(inv)["status_no"] == 8
        assert len(queries.get_equipment_history_by_inv(inv)["history"]) == 2


def test_workspace_and_flat_device_list_stay_in_bound_branch(writable, engine, monkeypatch):
    from backend.api.v1 import discovery
    from backend.database import equipment_db
    from backend.database.equipment_pg_context import bind
    from backend.database.equipment_pg_reads import PostgresEquipmentReads

    writable.app.include_router(discovery.router, prefix="/discovery")
    monkeypatch.setattr(discovery, "get_client_ip", lambda request: "192.0.2.19")
    monkeypatch.setattr(discovery, "get_db", lambda *_: pytest.fail("legacy discovery access"))
    inv = create(writable, "WORKSPACE-19", ip_address="192.0.2.19")
    with bind(PostgresEquipmentReads(engine, "A", frozenset({1}))):
        url = "/discovery/identify-workspace"
        response = writable.get(url, headers={"X-Database-ID": "A"})
        assert response.status_code == 200, response.text
        assert response.json()["owner_info"]["owner_name"] == "Иванова"
        assert int(response.json()["pc_info"]["inv_no"]) == int(inv)
        # Discovery follows the server-side selection, even with a competing header.
        assert writable.get(url, headers={"X-Database-ID": "B"}).json() == response.json()
        from backend.api.v1 import database
        with monkeypatch.context() as patch:
            patch.setattr(database, "get_user_database", lambda *_: "B")
            assert writable.get(url, headers={"X-Database-ID": "A"}).status_code == 403
        rows = equipment_db.get_all_equipment_flat(db_id="A", limit=5000)
        assert all(r["branch_no"] == 1 for r in rows)
        assert any(r["SERIAL_NO"] == "WORKSPACE-19" and r["manufacturer"] == "Производитель" for r in rows)
    with bind(PostgresEquipmentReads(engine, "A", frozenset({2}))):
        assert not writable.get(url, headers={"X-Database-ID": "A"}).json()["success"]


def test_inventory_lookup_uses_bound_catalog_only(writable, engine, monkeypatch):
    from backend.api.v1 import inventory
    from backend.database.equipment_pg_context import bind
    from backend.database.equipment_pg_reads import PostgresEquipmentReads
    from backend.services import inventory_binding

    from fastapi import Depends
    from backend.database.equipment_pg_context import current

    writable.app.include_router(inventory.router, prefix="/inventory",
                                dependencies=[Depends(equipment.postgres_catalog_scope)])
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda _: ["A"])
    monkeypatch.setattr(inventory, "_load_inventory_snapshot", lambda: {
        "test": {"hostname": "testpc", "monitors": [{"serial_number": "AB17"}]}})
    monkeypatch.setattr(inventory, "_enrich_status", lambda row, now: row)
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", lambda *_: frozenset({1}))
    url = "/inventory/computers/inv-lookup"
    params = {"db_id": "A", "inv_nos": "123,124"}
    result = writable.get(url, params=params, headers={"X-Database-ID": "B"})
    assert result.status_code == 200, result.text
    assert result.json()["items"]["123"]["kind"] == "monitor"
    assert "124" not in result.json()["items"]
    assert current() is None
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda _: ["A", "B"])
    assert writable.get(url, params={"db_id": "B", "inv_nos": "123"}).status_code == 403
    with monkeypatch.context() as patch:
        patch.delattr(writable.app.state, "equipment_read_engine")
        assert writable.get(url, params=params).status_code == 503
    with bind(PostgresEquipmentReads(engine, "A", frozenset({1}))):
        assert "124" not in {row["inv_no"] for row in inventory_binding.pull_card_snapshot("A")}
        with pytest.raises(PermissionError):
            inventory_binding.pull_card_snapshot("B")


def test_warehouse_part_no_projection_conflict_and_rollback(writable, engine):
    from backend.database import queries
    from backend.database.equipment_pg_context import bind
    from backend.database.equipment_pg_reads import PostgresEquipmentReads
    from backend.models.auth import User

    inv = create(writable, "WAREHOUSE-1", part_no="—")
    pg = PostgresEquipmentReads(engine, "A", frozenset({1}), writable=True)
    actor = User(id=1, username="reviewer", role="admin", is_active=True)
    gate = Barrier(2)

    def apply(code):
        with bind(pg, actor):
            gate.wait(timeout=10)
            return queries.update_equipment_part_no_if_current(inv, part_no=code, expected_part_no="—", db_id="A")

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(apply, ["CODE-1", "CODE-2"]))
    assert sorted(results) == [False, True]
    winner = "CODE-1" if results[0] else "CODE-2"
    with bind(pg, actor):
        assert queries.get_equipment_by_inv(inv)["part_no"] == winner
        assert queries.get_owner_by_no(1)["OWNER_DISPLAY_NAME"] == "Иванова"
        assert queries.get_equipment_items_by_serials(["HOUSE1"], include_suffix=True)[0]["inv_no"] == inv
        assert queries.count_equipment_by_owners_and_part_nos([1], [winner]) == {(1, winner.lower()): 1}
        assert queries.count_all_owners_by_hub_query(part_no=winner)[0]["hub_count"] == 1
        assert queries.count_equipment_by_owners_hub_query([1, 2], part_no=winner) == {1: 1, 2: 0}
        assert queries.match_nomenclature_to_hub_query(part_nos=[winner])["exact"][0]["inv_no"] == inv
        assert queries.list_hub_items_by_part_no(winner)[0]["inv_no"] == inv
        page = queries.get_hub_items_by_usable_part_no_page()
        assert any(row["part_no"] == winner for row in page["items"])
        assert queries.list_hub_equipment_by_part_no_status(status="linked", q=winner)["total"] == 1
        before = queries.count_hub_part_no_coverage()
        assert queries.update_equipment_part_no_if_current(inv, part_no="нет в 1С", expected_part_no=winner)
        after = queries.count_hub_part_no_coverage()
        assert after["not_in_1c_count"] == before["not_in_1c_count"] + 1
        assert after["linked_count"] == before["linked_count"] - 1
        assert not queries.update_equipment_part_no_if_current(inv, part_no="—", expected_part_no=winner)
        assert queries.get_equipment_history_by_inv(inv)["item_id"] is not None
    with bind(pg):
        with pytest.raises(PermissionError):
            queries.update_equipment_fields(inv, {"part_no": "test"})


def test_recent_documents_cards_and_manual_one_c_marks(writable, monkeypatch):
    for path, key, value in (("recent-cards", "inv_no", "123"), ("acts/recent", "doc_no", 21)):
        url = "/equipment/" + path
        assert writable.post(url + "/touch", json={key: value}).status_code == 200
        assert writable.get(url).json()["items"][0][key] == value
        assert writable.get(url, headers={"X-Database-ID": "B"}).json()["total"] == 0
        assert writable.delete(f"{url}/{value}").status_code == 200
        assert writable.get(url).json()["total"] == 0
    url = "/equipment/123/one-c-mark"
    assert writable.put(url, json={"kind": "mismatch"}).status_code == 400
    assert writable.put(url, json={"kind": "ok"}).status_code == 200
    marks = writable.get("/equipment/one-c-marks").json()["marks"]
    assert marks["123"]["marked_by"] == "reader"
    assert not writable.get("/equipment/one-c-marks", headers={"X-Database-ID": "B"}).json()["marks"]

    async def scoped(*args):
        return frozenset({2})
    monkeypatch.setattr(equipment, "_branch_scope", scoped)
    assert not writable.get("/equipment/one-c-marks").json()["marks"]
    assert writable.delete(url).status_code == 404
    assert writable.post("/equipment/recent-cards/touch", json={"inv_no": "123"}).status_code == 404
    async def allowed(*args):
        return frozenset({1})
    monkeypatch.setattr(equipment, "_branch_scope", allowed)
    assert writable.delete(url).json()["removed"]


def test_resumable_photo_scope_retry_and_abort(writable):
    from hashlib import sha256
    from io import BytesIO
    from tempfile import TemporaryDirectory
    from PIL import Image

    with TemporaryDirectory() as root:
        writable.app.state.equipment_chunk_root = root
        raw = BytesIO()
        Image.new("RGB", (410, 410), "blue").save(raw, format="BMP")
        data = raw.getvalue()
        body = {"client_id": "chunk-test-0001", "file_name": "upload.bmp", "size": len(data),
                "sha256": sha256(data).hexdigest()}
        url = "/equipment/1/photo-uploads"
        session = writable.post(url, json=body).json()
        base = "/equipment/photo-uploads/" + session["upload_id"]
        assert writable.get(base, headers={"X-Database-ID": "B"}).status_code == 404
        assert writable.post(base + "/complete").status_code == 409
        length = session["chunk_size"]
        for i in reversed(range(session["total_chunks"])):
            assert writable.put(f"{base}/chunks/{i}", content=data[i*length:(i+1)*length]).is_success
        assert writable.get(base).json()["received"] == [0, 1]
        first = writable.post(base + "/complete")
        assert first.status_code == 200, first.text
        assert writable.post(base + "/complete").json() == first.json()
        assert writable.post(url, json=body).json()["file_no"] == first.json()["file_no"]
        pending = writable.post(url, json={**body, "client_id": "chunk-test-0002"}).json()
        other = "/equipment/photo-uploads/" + pending["upload_id"]
        assert writable.delete(other).is_success
        assert writable.get(other).status_code == 404
        file_no = first.json()["file_no"]
        assert writable.delete(f"/equipment/1/photos/{file_no}").is_success
        assert writable.get(f"/equipment/1/photos/{file_no}/content").status_code == 404
        assert writable.post(url, json=body).json()["status"] == "uploading"
        again = writable.post("/equipment/1/photos", files={"file": ("upload.bmp", data, "image/bmp")})
        assert again.json()["file_no"] > file_no


def test_quality_counts_pagination_export_and_photo_queue(writable, monkeypatch):
    async def scoped(*args):
        return frozenset({1})

    monkeypatch.setattr(equipment, "_branch_scope", scoped)
    inv = create(writable, "ТЕСТ-SERIAL", part_no="-", ip_address="10.99.0.1")
    url = "/equipment/quality/"
    result = writable.get(url + "summary")
    assert result.status_code == 200, result.text
    rules = {r["rule"]: r for r in result.json()["rules"]}
    assert rules["serial_cyrillic"]["count"] >= 1
    assert rules["dismissed_owner"]["status"] == "unknown"
    for rule in ("serial_cyrillic", "no_part_no", "ip_no_mac", "no_photo"):
        params = dict(rule=rule, q="ТЕСТ-SERIAL", limit=1)
        issues = writable.get(url + "issues", params=params).json()
        assert issues["total"] == 1 and issues["items"][0]["inv_no"] == inv
        csv = writable.get(url + "issues/export", params=params)
        assert csv.is_success and "ТЕСТ-SERIAL" in csv.content.decode("utf-8-sig")
    assert writable.get(url + "issues?rule=no_photo&q=AB-18").json()["total"] == 0
    assert writable.get(url + "issues?rule=invalid").status_code == 404
    assert writable.get("/equipment/photos/ocr/summary").json()["enabled"] is False
    assert writable.post("/equipment/1/photos/11/reject", json={"reason": "Проверка"}).is_success
    assert writable.get("/equipment/photos/review/summary").json()["rejected"] >= 1
    review = writable.get("/equipment/photos/review?status=rejected&q=AB-17").json()
    assert review["items"][0]["reject_reason"] == "Проверка"
    assert writable.get("/equipment/photos/review?status=rejected&q=AB-18").json()["total"] == 0


def test_delete_blocks_dependencies_and_never_recycles_keys(writable, engine):
    inv = create(writable, "TEST-DELETE")
    uri = "/equipment/" + inv
    item = writable.get(uri).json()["id"]
    assert writable.delete(uri).status_code == 409
    assert writable.delete("/equipment/123?with_history=true").status_code == 409  # photos
    with engine.begin() as conn:
        conn.execute(text("INSERT INTO pilot_import.moves_list VALUES ('A',:id)"), {"id": item})
    assert writable.delete(uri + "?with_history=true").status_code == 409
    assert writable.get(uri).is_success
    other = create(writable, "TEST-DELETE-2")
    other_url = "/equipment/" + other
    deleted = writable.delete(other_url + "?with_history=true")
    assert deleted.status_code == 200 and deleted.json()["history_deleted"] == 1
    assert writable.get(other_url).status_code == 404
    assert int(create(writable, "TEST-DELETE-3")) > int(other)
    stock = writable.post("/equipment/consumables/create", json={
        "branch_no": 1, "loc_no": 2, "type_no": 1, "model_no": 1, "qty": 1}).json()
    path = "/equipment/consumables/" + str(stock["item_id"])
    assert writable.delete(path).status_code == 200
    assert writable.get(path).status_code == 404
    assert writable.get("/equipment/123", headers={"X-Database-ID": "B"}).json()["serial_no"] == "XYZ"


def test_uploaded_act_is_atomic_scoped_and_superseded_only_when_all_items_move(writable):
    from io import BytesIO
    from pypdf import PdfWriter

    tasks = _IsolatedTasks()
    writable.app.state.equipment_tasks = tasks
    writable.app.state.equipment_task_controller = {"id": 4, "name": "Контролёр"}
    first = create(writable, "ACT-1")
    second = create(writable, "ACT-2")

    def draft(width):
        doc = PdfWriter()
        doc.add_blank_page(width=width, height=800)
        data = BytesIO()
        doc.write(data)
        response = writable.post("/equipment/acts/upload/parse?manual_mode=true",
                                 files={"file": ("signed.pdf", data.getvalue(), "application/pdf")})
        assert response.status_code == 200, response.text
        return response.json()["draft_id"]

    transfer = writable.post("/equipment/transfer", json={"inv_nos": [first, second],
                              "new_employee": "Иванова", "new_employee_no": 1}).json()
    reminder = transfer["upload_reminder_id"]
    key = draft(580)
    draft_url = "/equipment/acts/upload/draft/" + key
    assert writable.get(draft_url).status_code == 200
    assert writable.get(draft_url, headers={"X-Database-ID": "B"}).status_code == 404
    body = dict(draft_id=key, from_employee="Иванова", to_employee="Иванова", equipment_inv_nos=[first, second])
    url = "/equipment/acts/upload/commit"
    body.update(reminder_id=reminder, source_task_id=transfer["upload_reminder_task_id"])
    assert writable.post(url, json={**body, "equipment_inv_nos": [first]}).status_code == 409
    assert writable.post(url, json={**body, "equipment_inv_nos": [first, "900001"]}).status_code == 404
    assert writable.get(f"/equipment/{first}/acts").json()["total"] == 0
    response = writable.post(url, json=body)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["linked_inv_nos"] == [first, second]
    assert writable.post(url, json=body).json() == result
    assert writable.get("/equipment/transfer/reminders/" + reminder).json()["completed_groups_total"] == 1
    assert tasks.closed == [transfer["upload_reminder_task_id"]]
    body.pop("reminder_id")
    body.pop("source_task_id")
    sent = []

    async def capture_mail(**message):
        sent.append(message)
        return True

    writable.app.state.equipment_mail_sender = capture_mail
    mail = writable.post("/equipment/acts/upload/email", json={
        "doc_no": result["doc_no"], "mode": "selected", "owner_nos": [1, 1, 99999]})
    assert mail.json()["success_count"] == mail.json()["failed_count"] == 1
    assert len(sent) == 1 and sent[0]["file_bytes"].startswith(b"%PDF-")
    assert writable.post(url, json={**body, "draft_id": draft(580)}).status_code == 409
    download = f"/equipment/acts/{result['doc_no']}/file"
    assert writable.get(download).content.startswith(b"%PDF-")
    assert writable.post(url, json={**body, "draft_id": draft(590), "equipment_inv_nos": [first]}).is_success
    assert "аннулир" not in writable.get(f"/equipment/{second}/acts").json()["acts"][0]["add_info"].lower()
    assert writable.post(url, json={**body, "draft_id": draft(600), "equipment_inv_nos": [second]}).is_success
    linked = writable.get(f"/equipment/{second}/acts").json()["acts"]
    assert "аннулир" in next(a for a in linked if a["doc_no"] == result["doc_no"])["add_info"].lower()
