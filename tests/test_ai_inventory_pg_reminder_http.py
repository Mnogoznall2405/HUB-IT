"""Follow the assistant task's upload link through the portal with real, isolated stores."""
from io import BytesIO
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pypdf import PdfWriter
from sqlalchemy import text

from test_ai_inventory_pg_task_delivery import ACTOR, confirm, engine, hub, pg, prepare, task_count, write_cluster
from backend.ai_chat import inventory_scope
from backend.api import deps
from backend.api.v1 import database, equipment, hub as hub_routes
from backend.services import act_upload_service


@pytest.mark.parametrize("acknowledged", [True, False])
def test_signed_upload_closes_only_the_verified_task(pg, hub, monkeypatch, acknowledged):
    def forbidden(*args, **kwargs):
        pytest.fail("No network or legacy inventory access in this test")

    monkeypatch.setattr(hub_routes, "hub_service", hub)
    monkeypatch.setattr(hub_routes.task_email_service, "deadline_soon_hours", lambda: 24)
    monkeypatch.setattr(act_upload_service, "_call_openrouter_act_parser", forbidden)
    monkeypatch.setattr(equipment.transfer_act_reminder_service, "get_reminder", lambda **kwargs: None)
    for name in ("get_db", "create_uploaded_act_draft", "get_uploaded_act_draft_owner_id", "commit_uploaded_act_draft"):
        monkeypatch.setattr(equipment, name, forbidden)
    monkeypatch.setattr(database, "get_all_db_configs", lambda: [{"id": "A"}, {"id": "B"}])
    monkeypatch.setattr(database, "_get_persisted_user_database", forbidden)
    monkeypatch.setattr(inventory_scope.database_catalog, "get_all_db_configs", database.get_all_db_configs)
    _, result = confirm(prepare(pg), str(uuid4()))
    key = result["upload_reminder_task_id"]
    user = ACTOR.model_copy(update={"role": "operator", "use_custom_permissions": True,
                                    "permissions": [equipment.PERM_DATABASE_READ, equipment.PERM_DATABASE_WRITE, hub_routes.PERM_TASKS_READ],
                                    "custom_permissions": [equipment.PERM_DATABASE_READ, equipment.PERM_DATABASE_WRITE, hub_routes.PERM_TASKS_READ]})
    app = FastAPI()
    app.include_router(hub_routes.router, prefix="/hub")
    app.include_router(equipment.router, prefix="/equipment")
    app.dependency_overrides[deps.get_current_active_user] = lambda: actor
    actor = user
    with TestClient(app) as client:
        details = "/hub/tasks/" + key
        task = client.get(details)
        assert task.status_code == 200 and task.json()["integration_kind"] == "transfer_act_upload"
        integration = task.json()["integration_payload"]
        assert integration["pending_groups_total"] == 1
        assert not task.json()["capabilities"]["can_submit"]
        listed = client.get("/hub/tasks").json()["items"]
        assert next(row for row in listed if row["id"] == key)["integration_payload"] == integration
        link = urlsplit(integration["upload_url"])
        query = parse_qs(link.query)
        assert link.path == "/database" and query["upload_act"] == ["1"]
        assert query["source_task_id"] == [key] and query["db_id"] == ["A"]
        reminder = query["reminder_id"][0]
        client.headers["X-Database-ID"] = query["db_id"][0]
        path = "/equipment/transfer/reminders/" + reminder
        initial = client.get(path)
        assert initial.status_code == 200 and initial.json()["status"] == "pending"
        assert initial.json()["task_id"] == key
        pdf = PdfWriter()
        pdf.add_blank_page(width=600 + int(acknowledged), height=800)
        content = BytesIO()
        pdf.write(content)
        files = {"file": ("signed.pdf", content.getvalue(), "application/pdf")}
        parse = "/equipment/acts/upload/parse?manual_mode=true"
        parsed = client.post(parse, files=files)
        assert parsed.status_code == 200
        draft = parsed.json()["draft_id"]
        draft_path = "/equipment/acts/upload/draft/" + draft
        assert client.get(draft_path).json()["draft_id"] == draft
        commit = "/equipment/acts/upload/commit"
        data = dict(draft_id=draft, from_employee="Иванова", to_employee="Получатель", equipment_inv_nos=["123"],
                    reminder_id=reminder, source_task_id=key)

        actor = user.model_copy(update={"id": user.id + 1})
        assert client.get(path).status_code == client.get(draft_path).status_code == 404
        assert client.post(commit, json=data).status_code == 404
        actor = user.model_copy(update={"assigned_database": "B"})
        assert client.get(path).status_code == client.get(draft_path).status_code == 404
        actor = user.model_copy(update={"permissions": [equipment.PERM_DATABASE_READ, hub_routes.PERM_TASKS_READ],
                                        "custom_permissions": [equipment.PERM_DATABASE_READ, hub_routes.PERM_TASKS_READ]})
        assert client.get(details).json()["integration_payload"] is None
        assert client.get(path).status_code == client.get(draft_path).status_code == 403
        assert client.post(parse, files=files).status_code == client.post(commit, json=data).status_code == 403
        actor = user
        with monkeypatch.context() as scoped:
            scoped.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
            assert client.post(parse, files=files).status_code == client.post(commit, json=data).status_code == 403
        with monkeypatch.context() as scoped:
            scoped.setattr(inventory_scope, "_branches", lambda user, db: frozenset({2}))
            assert client.get(details).json()["integration_payload"] is None
            assert client.get(path).status_code == client.post(commit, json=data).status_code == 404
        assert client.post(commit, json={**data, "source_task_id": str(uuid4())}).status_code == 404
        assert client.get(path).json()["status"] == "pending"
        assert hub.get_task(key, user_id=ACTOR.id)["status"] == "in_progress"

        if not acknowledged:
            # Simulate a lost creation receipt: the task exists, but its identity is not yet confirmed.
            with pg.engine.begin() as conn:
                updated = conn.execute(text("""
                    UPDATE pilot_ops.task_events SET state='unknown'
                    WHERE db_id=:db AND actor=:actor AND task_id=:key AND action='create'
                """), dict(db=pg.db_id, actor=user.id, key=key))
                assert updated.rowcount == 1
        saved = client.post(commit, json=data)
        assert saved.status_code == 200 and saved.json()["reminder_status"] == ("completed" if acknowledged else "error")
        assert saved.json()["reminder_task_id"] == key
        assert bool(saved.json().get("reminder_warning")) is not acknowledged
        assert client.post(commit, json=data).json() == saved.json()
        assert client.get(path).json()["completed_groups_total"] == 1
        after = client.get(details).json()
        if acknowledged:
            assert after["integration_payload"]["pending_groups_total"] == 0
            assert after["integration_payload"]["completed_groups_total"] == 1
        else:
            assert after["integration_payload"] is None
        assert task_count(hub) == 1
        assert hub.get_task(key, user_id=ACTOR.id)["status"] == ("done" if acknowledged else "in_progress")

        sent = []

        async def local_receiver(**message):
            sent.append(message)
            return acknowledged

        monkeypatch.setattr(equipment, "send_binary_file_email", local_receiver)
        monkeypatch.setattr(equipment.queries, "get_equipment_act_file", forbidden)
        email = "/equipment/acts/upload/email"
        letter = dict(doc_no=saved.json()["doc_no"], mode="auto", from_employee="Иванова", to_employee="Получатель")
        assert client.post(email, json={**letter, "to_employee": "Иванова"}).status_code == 409
        actor = user.model_copy(update={"id": user.id + 1})
        assert client.post(email, json=letter).status_code == 404
        actor = user
        selected = dict(doc_no=letter["doc_no"], mode="selected", owner_nos=[888])
        with pg.engine.begin() as conn:
            conn.execute(text("""INSERT INTO pilot_import.owners(db_id,owner_no,owner_display_name,owner_email)
                                 SELECT 'A',888,'Другой','other@example.org' WHERE NOT EXISTS (
                                     SELECT 1 FROM pilot_import.owners WHERE db_id='A' AND owner_no=888)"""))
        assert client.post(email, json=selected).status_code == 403
        with monkeypatch.context() as scoped:
            scoped.setattr(inventory_scope, "_branches", lambda user, db: frozenset({2}))
            assert client.post(email, json=letter).status_code == 404
        with monkeypatch.context() as scoped:
            scoped.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
            assert client.post(email, json=letter).status_code == 403
        assert not sent
        delivery = client.post(email, json=letter)
        assert delivery.status_code == 200
        assert delivery.json()["success_count"] == int(acknowledged)
        assert delivery.json()["failed_count"] == 1 + int(not acknowledged)
        assert delivery.json()["recipients"][1]["status"] == "missing_email"
        assert len(sent) == 1 and sent[0]["recipient_email"] == "a@example.org"
        stored = pg._rows("""SELECT file_data FROM pilot_import.files
                             WHERE db_id=:db AND file_no=:number AND item_id=:doc""",
                          number=saved.json()["file_no"], doc=letter["doc_no"])[0]
        assert sent[0]["file_bytes"] == bytes(stored["file_data"])
        manual = client.post(email, json={**selected, "owner_nos": [1, 1]})
        assert manual.status_code == 200 and len(manual.json()["recipients"]) == 1
        assert len(sent) == 2 and sent[1]["recipient_email"] == "a@example.org"
        with pg.engine.begin() as conn:
            conn.execute(text("UPDATE pilot_import.files SET file_data=:pdf WHERE db_id='A' AND file_no=:number"),
                         dict(pdf=bytes(stored["file_data"]) + b"\n%changed", number=saved.json()["file_no"]))
        assert client.post(email, json=letter).status_code == 409
        assert len(sent) == 2

        # A manually typed name must not authorize delivery outside the visible branches.
        pdf.add_blank_page(width=511, height=800)
        plain = BytesIO()
        pdf.write(plain)
        draft = client.post(parse, files={"file": ("plain.pdf", plain.getvalue(), "application/pdf")})
        assert draft.status_code == 200
        manual_data = dict(draft_id=draft.json()["draft_id"], from_employee="Другой",
                           to_employee="Получатель", equipment_inv_nos=["123"])
        registered = client.post(commit, json=manual_data)
        assert registered.status_code == 200
        doc = registered.json()["doc_no"]
        assert client.post(email, json={**letter, "doc_no": doc, "from_employee": "Другой"}).status_code == 403
        assert client.post(email, json={**selected, "doc_no": doc}).status_code == 403
        assert len(sent) == 2
