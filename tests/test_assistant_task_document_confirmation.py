"""Follow the assistant's approved file bytes through to the assignee's task API."""
from __future__ import annotations

import json

import pytest
from sqlalchemy import select

from test_assistant_mcp_act_draft import (
    MI_PERMS, TASK_DRAFT, _attach_client, _bundle_body, _bundle_pins, _mi_assert_success,
    _mi_call, _mi_client, _mi_meta, _portal_user, _task_args, act_runtime, mail_intent_runtime,
    saved_doc_runtime,
)
from test_hub_tasks import task_env  # noqa: F401

from backend.ai_chat import action_cards
from backend.ai_chat.tools import office
from backend.appdb.db import app_session
from backend.appdb.models import AppAiPendingAction, AppUser
from backend.assistant_gateway.mcp import mcp_tool_name


@pytest.mark.parametrize("target", ["task", "helpdesk"])
@pytest.mark.parametrize("case", [
    "valid", "plain", "missing_scope", "wrong_scope", "preview_hash", "lost_extra", "preview_only", "mixed_sources",
])
def test_confirmation_preserves_task_documents(mail_intent_runtime, task_env, monkeypatch, target, case):
    runtime = mail_intent_runtime
    service, hub = task_env["service"], task_env["client"]
    monkeypatch.setattr(service, "_create_task_notifications", lambda *a, **k: None)
    monkeypatch.setattr(service, "_publish_task_realtime", lambda **k: None)
    monkeypatch.setattr(action_cards, "hub_service", service)
    monkeypatch.setattr(office, "hub_service", service)
    project = hub.post("/hub/task-projects", json={"name": "Assistant test", "code": "assistant-test"}).json()
    monkeypatch.setenv("AI_HELPDESK_EMAIL", "")
    monkeypatch.setenv("AI_HELPDESK_PROJECT_ID", project["id"])
    monkeypatch.setenv("AI_HELPDESK_ASSIGNEE_USER_ID", "2")
    monkeypatch.setenv("AI_HELPDESK_CONTROLLER_USER_ID", "3")
    perms = [*MI_PERMS, "chat.read", "tasks.create", "tasks.read"]
    with app_session(runtime.saved.act.url) as db:
        db.get(AppUser, 99).custom_permissions_json = json.dumps(perms)
        for uid in (2, 3):
            if db.get(AppUser, uid) is None:
                db.add(AppUser(id=uid, username=f"user{uid}", role="viewer", is_active=True))

    tool = TASK_DRAFT if target == "task" else "helpdesk.request_draft"
    args = dict(_task_args(), assignee_user_id=2, controller_user_id=3, project_id=project["id"]) if target == "task" else {
        "title": "Проверка сканов", "description": "Сканы не отображаются в журнале регистрации.",
        "include_computer_info": False,
    }
    files = [] if case == "plain" else [("first.pdf", b"%PDF-1.4\nfirst\n%%EOF"), ("next.pdf", b"%PDF-1.4\nnext\n%%EOF")]
    if files:
        args.update(requires_attachment=True, required_attachment_count=len(files))
    with _mi_client() as client:
        _mi_assert_success(_mi_call(client, runtime, args, tool=mcp_tool_name(tool), meta=_mi_meta()))
    with app_session(runtime.saved.act.url) as db:
        aid = db.execute(select(AppAiPendingAction.id)).scalar_one()

    root = "/api/v1/chat/ai/actions"
    with _attach_client(_portal_user(perms=perms)) as portal:
        if files:
            attached = portal.post(f"{root}/desktop/{aid}/attach-document",
                                   json=_bundle_body(_bundle_pins(runtime, files)))
            assert attached.status_code == 200, attached.text
            aid = attached.json()["id"]
            for index, (_, data) in enumerate(files):
                assert portal.get(f"{root}/{aid}/mail-attachments/{index}").content == data

        if case not in ("valid", "plain"):
            # Simulate an incomplete card restored across different API/chat versions.
            with app_session(runtime.saved.act.url) as db:
                row = db.get(AppAiPendingAction, aid)
                payload, preview = json.loads(row.payload_json), json.loads(row.preview_json)
                if case == "missing_scope":
                    del payload["attachment_scope"]
                elif case == "wrong_scope":
                    payload["attachment_scope"] = "mcpact-0-t0123456789abcdef-"
                elif case == "preview_only":
                    for field in ("attachment_scope", "attachment_parent_id", "saved_document", "additional_documents"):
                        del payload[field]
                elif case == "mixed_sources":
                    payload["mail_document"] = dict(payload["saved_document"])
                elif case == "preview_hash":
                    preview["task"]["additional_documents"][0]["sha256"] = "0" * 64
                elif case == "lost_extra":
                    del payload["additional_documents"]
                row.payload_json = json.dumps(payload)
                row.preview_json = json.dumps(preview)
            assert portal.post(f"{root}/{aid}/confirm", json={}).status_code in (400, 409)
            with app_session(runtime.saved.act.url) as db:
                assert db.get(AppAiPendingAction, aid).status == "pending"
            with service._db_conn() as db:
                assert not db.execute(f"SELECT id FROM {service._TASKS_TABLE}").fetchall()
            return

        confirmations = [portal.post(f"{root}/{aid}/confirm", json={}) for _ in range(2)]
        for response in confirmations:
            assert response.status_code == 200 and response.json()["status"] == "confirmed", response.text
        task_id = confirmations[0].json()["result"]["task_id"]
        assert confirmations[1].json()["result"]["task_id"] == task_id

    task_env["set_user"](2)
    task_path = f"/hub/tasks/{task_id}"
    documents = hub.get(task_path).json()["attachments"]
    assert sorted(item["file_name"] for item in documents) == [name for name, _ in files]
    for item in documents:
        download = hub.get(f"{task_path}/attachments/{item['id']}/file")
        assert download.status_code == 200 and download.content == dict(files)[item["file_name"]]
    assert not runtime.saved.sends
