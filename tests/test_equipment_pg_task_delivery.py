"""Equipment lifecycle with a real, local Hub task store and disposable PostgreSQL."""
from io import BytesIO

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pypdf import PdfWriter

from backend.api import deps
from backend.api.v1 import database, equipment
from backend.database import equipment_runtime
from backend.models.auth import User
from test_equipment_pg_writes import create, engine, write_cluster
from test_transfer_act_reminder_service import _build_services


@pytest.mark.parametrize("from_task", [True, False])
def test_transfer_task_from_startup_until_signed_upload(engine, monkeypatch, tmp_path, from_task):
    module, reminders, hub, service, actor = _build_services(tmp_path, monkeypatch)
    monkeypatch.setattr(module, "hub_service", hub)
    monkeypatch.setattr(reminders, "transfer_act_reminder_service", service)
    monkeypatch.setattr(reminders.app_settings_service, "resolve_transfer_act_reminder_controller",
                        lambda: {"resolved_controller": {"id": 20, "username": "reviewer"}})
    monkeypatch.setattr(equipment_runtime, "_open_engine", lambda writable: engine)
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    monkeypatch.setattr(database, "get_user_database", lambda *_: "A")
    monkeypatch.setattr(database, "get_all_db_configs", lambda: [{"id": "A"}])
    app = FastAPI(lifespan=equipment_runtime.equipment_lifespan)
    app.include_router(equipment.router, prefix="/equipment")
    app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=actor.id, username=actor.username, role="admin", is_active=True)
    with TestClient(app) as http:
        inv = create(http, f"TASK-PG-{from_task}")
        payload = dict(inv_nos=[inv], new_employee="Иванова", new_employee_no=1, operation_id=f"transfer-task-{from_task}")
        transfer = http.post("/equipment/transfer", json=payload)
        assert transfer.status_code == 200, transfer.text
        result = transfer.json()
        assert result["upload_reminder_created"] and not result.get("upload_reminder_warning")
        task_id = result["upload_reminder_task_id"]
        assert http.post("/equipment/transfer", json=payload).json() == result
        task = hub.get_task(task_id, user_id=actor.id)
        assert (task["assignee_user_id"], task["controller_user_id"], task["status"]) == (10, 20, "in_progress")
        detail = service.enrich_task(task)
        assert detail["integration_kind"] == "transfer_act_upload"
        assert detail["integration_payload"]["pending_groups"][0]["inv_nos"] == [inv]
        listed = service.enrich_tasks([task, {"id": "other"}])
        assert listed[1]["integration_kind"] is None
        link = listed[0]["integration_payload"]["upload_url"]
        assert result["upload_reminder_id"] in link and task_id in link and "db_id=A" in link
        doc = PdfWriter()
        doc.add_blank_page(width=580 if from_task else 590, height=800)
        buf = BytesIO()
        doc.write(buf)
        draft = http.post("/equipment/acts/upload/parse?manual_mode=true",
                          files={"file": ("signed.pdf", buf.getvalue(), "application/pdf")}).json()
        body = dict(draft_id=draft["draft_id"], from_employee="Иванова", to_employee="Иванова",
                    equipment_inv_nos=[inv], reminder_id=result["upload_reminder_id"], source_task_id=task_id)
        if not from_task:
            body.pop("reminder_id")
            body.pop("source_task_id")
        saved = http.post("/equipment/acts/upload/commit", json=body)
        assert saved.status_code == 200, saved.text
        assert not saved.json().get("reminder_warning")
        assert hub.get_task(task_id, user_id=actor.id)["status"] == "done"
        assert service.enrich_task(task)["integration_payload"]["pending_groups_total"] == 0
