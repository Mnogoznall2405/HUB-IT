"""Recovery and API scenarios using only the disposable PostgreSQL fixture."""
from datetime import datetime, timezone
import json
from uuid import uuid4

import pytest
from sqlalchemy import text

from scripts.itinvent_pilot import recover_inventory as recovery
from test_equipment_pg_writes import client, create, engine, writable, write_cluster


def test_restore_historical_task_and_pdf_once(writable, engine, monkeypatch):
    rid, task, act = (str(uuid4()) for _ in range(3))
    group = dict(id="old", inv_nos=["1"], equipment_count=1, old_employee_name="Test", generated_act_id=act)
    details = dict(db_id="A", reminder_id=rid, task_id=task, assignee_user_id=1, controller_user_id=2,
                   created_by_user_id=1, new_employee_name="Test2", status="pending", upload_url="/database",
                   pending_groups=[group], pending_groups_total=1, completed_groups=[], branches=[1])
    plan = {key: [] for key in recovery.TABLES}
    now = datetime.now(timezone.utc)
    plan.update(
        reminders=[dict(id=rid, db_id="A", actor=1, task_id=task, details=json.dumps(details))],
        task_events=[dict(task_id=task, action="create", actor=1, db_id="A", payload="{}", state="done")],
        acts=[dict(id=act, db_id="A", actor=1, pdf=b"%PDF-original", created_at=now,
                   details=json.dumps(dict(items=[dict(inv_no="1", branch_no=1)], historical=True)))],
        equipment_photo_ocr=[dict(db_id="A", item_id=1, file_no=9999, file_created_at="before",
                                  photo_type="general", serials_json="[]", model="saved",
                                  tokens_in=1, tokens_out=1, analyzed_at=now)],
    )
    receipts = []
    with pytest.raises(ValueError):
        recovery.apply_plan(engine, plan, approved_digest="changed")
    digest = recovery.signature(plan)
    recovery.apply_plan(engine, plan, approved_digest=digest, save_receipt=receipts.append)
    assert receipts[0]["acts"][0]["id"] == act
    assert not any(recovery.apply_plan(engine, plan, approved_digest=digest).values())
    path = "/equipment/transfer/reminders/" + rid
    file_path = "/equipment/transfer/act/" + act
    assert writable.get(path).json()["pending_groups"][0]["generated_act_id"] == act
    assert writable.get(file_path).content == b"%PDF-original"
    assert writable.get(file_path, headers={"X-Database-ID": "B"}).status_code == 404
    with engine.begin() as conn:
        assert conn.scalar(text("SELECT state FROM pilot_ops.task_events WHERE task_id=:task"),
                           dict(task=task)) == "done"
        conn.execute(text("UPDATE pilot_ops.acts SET pdf=NULL WHERE id=:act"), dict(act=act))
    assert writable.get(file_path).status_code == 404


def test_work_history_note_and_photo_session_after_startup(engine, monkeypatch, tmp_path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api import deps
    from backend.api.v1 import database, equipment, json_operations
    from backend.database import equipment_runtime
    from backend.json_db.manager import JSONDataManager
    from backend.json_db.works import WorksManager
    from backend.models.auth import User
    from backend.services import database_catalog, equipment_photo_upload_service

    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    monkeypatch.setattr(equipment_runtime, "_open_engine", lambda writable: engine)
    monkeypatch.setattr(equipment_photo_upload_service, "_root", lambda: tmp_path / "chunks")
    monkeypatch.setattr(database, "get_user_database", lambda *_: "A")
    for module in (database, database_catalog):
        monkeypatch.setattr(module, "get_all_db_configs", lambda: [{"id": "A"}])
    monkeypatch.setattr(json_operations, "WorksManager",
                        lambda: WorksManager(JSONDataManager(data_dir=tmp_path / "journal")))
    app = FastAPI(lifespan=equipment_runtime.equipment_lifespan)
    app.include_router(equipment.router, prefix="/equipment")
    app.include_router(json_operations.router, prefix="/json")
    app.dependency_overrides[deps.get_request_scoped_database_id] = lambda: "A"
    app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=1, role="admin", username="tester", is_active=True)
    with TestClient(app) as http:
        serial = "RECOVERY-0123"
        inv = create(http, serial)
        card = "/equipment/" + inv
        before = http.get(card).json()
        item = http.post("/equipment/consumables/create", json=dict(
            branch_no=1, loc_no=2, type_no=1, model_name="Memory", qty=5)).json()["item_id"]
        common = dict(serial_number=serial, branch="Центр", location="Зал", inv_no=inv, db_name="A")
        work = dict(kind="component", payload=dict(common, component_type="ram", component_model="DIMM"))
        body = dict(item_id=item, qty=1, operation_id="restore-work-1", work=work)
        for _ in range(2):
            assert http.post("/equipment/consumables/consume", json=body).json()["work_status"] == "recorded"
        query = dict(db_name="A", serial_number=serial)
        assert len(http.get("/json/works/component", params=query).json()) == 1
        cleaning = dict(common, employee="Test", equipment_id=before["id"])
        assert http.post("/json/works/cleaning", json=cleaning).status_code == 201
        assert http.post("/json/works/cleaning", json=dict(cleaning, equipment_id=99999)).status_code == 409
        assert len(http.get("/json/works/cleaning", params=query).json()) == 1
        assert http.get(card).json()["revision"] != before["revision"]
        photo = dict(client_id="chunk-test-0001", file_name="test.bmp", size=500000, sha256="a"*64)
        session = http.post(f"/equipment/{before['id']}/photo-uploads", json=photo)
        assert session.json()["upload_id"]
        assert http.get("/equipment/photos/ocr/summary").json()["enabled"] is False
