"""Task confirmations through the chat HTTP route and real SQLite Hub writes."""
import pytest
from sqlalchemy import text
from sqlalchemy.exc import OperationalError

from backend.ai_chat import action_cards
from backend.api import deps
from backend.appdb.db import app_session
from backend.appdb.models import AppAiPendingAction, AppUser
from backend.services import hub_service, user_service
from test_ai_chat_runtime import _make_user
from test_e2e_ai_draft_reliability import PERMISSIONS, agent


@pytest.fixture
def task_hub(agent, monkeypatch, tmp_path):
    monkeypatch.setenv("HUB_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("TASK_EMAIL_AUTODISPATCH_ENABLED", "0")
    monkeypatch.setattr(hub_service, "user_service", user_service.user_service)
    agent.client.app.dependency_overrides[deps.get_current_user] = lambda: _make_user(
        permissions=[*PERMISSIONS, "tasks.create", "tasks.read"]
    )
    with app_session(agent.url) as db:
        db.add(AppUser(id=850, username="reviewer", full_name="Reviewer", role="admin", is_active=True))
    hub = hub_service.HubService(database_url=agent.url)
    monkeypatch.setattr(action_cards, "hub_service", hub)
    monkeypatch.setattr(hub, "_schedule_hub_push_jobs", lambda jobs: 0)
    monkeypatch.setattr(hub, "_publish_task_realtime", lambda **kw: None)
    monkeypatch.setattr(hub, "_schedule_task_email_outbox_dispatch", lambda: None)
    monkeypatch.setattr(hub, "_task_delegate_user_ids", lambda uid: [])
    project_id = hub.create_task_project(name="IT Support")["id"]
    monkeypatch.delenv("AI_HELPDESK_EMAIL", raising=False)
    monkeypatch.setenv("AI_HELPDESK_PROJECT_ID", project_id)
    monkeypatch.setenv("AI_HELPDESK_ASSIGNEE_USER_ID", "848")
    monkeypatch.setenv("AI_HELPDESK_CONTROLLER_USER_ID", "850")
    return hub, project_id


def _draft(project_id, helpdesk=False):
    common = dict(conversation_id="agent-conv", run_id="check", requester_user_id=99)
    payload = {"title": "Проверить принтер", "description": "Замятие бумаги в кабинете 214"}
    if helpdesk:
        return action_cards.build_helpdesk_request_draft(**common, payload=payload)
    return action_cards.build_office_task_draft(
        **common, action_type="office.task.create",
        payload={**payload, "project_id": project_id, "assignee_user_id": 848, "controller_user_id": 850},
    )


def _tasks(agent):
    with app_session(agent.url) as db:
        return db.execute(text("SELECT id, assignee_user_id FROM hub_tasks")).all()


def test_confirm_task_rejects_changed_assignee_before_claim(agent, task_hub):
    _, project_id = task_hub
    card = _draft(project_id)
    path = f"/api/v1/chat/ai/actions/{card['id']}/confirm"
    assert agent.client.post(path, json={"assignee_user_id": 99}).status_code == 400
    assert not _tasks(agent)
    with app_session(agent.url) as db:
        row = db.get(AppAiPendingAction, card["id"])
        assert row.status == "pending" and row.executed_by_user_id is None

    result = agent.client.post(path, json={}).json()
    assert result["status"] == "confirmed"
    assert _tasks(agent) == [(result["result"]["task_id"], 848)]


@pytest.mark.parametrize("helpdesk, error", [
    (False, TimeoutError("ack lost")),
    (True, ConnectionResetError("ack lost")),
    (False, OperationalError(None, None, Exception("ack lost"), connection_invalidated=True)),
])
def test_lost_task_ack_after_commit_warns_and_never_replays(agent, task_hub, monkeypatch, helpdesk, error):
    hub, project_id = task_hub
    card = _draft(project_id, helpdesk)
    path = f"/api/v1/chat/ai/actions/{card['id']}/confirm"

    # Hub commits the task before resolving notification recipients.
    def lost_ack(uid):
        raise error

    with monkeypatch.context() as fault:
        fault.setattr(hub, "_task_delegate_user_ids", lost_ack)
        first = agent.client.post(path, json={}).json()
    task, = _tasks(agent)
    assert task.assignee_user_id == 848
    assert first["status"] == "failed"
    assert first["result"]["outcome"] == "unknown"
    assert first["error_text"] == first["result"]["message"]
    warning = first["error_text"].lower()
    assert "проверьте" in warning and "не повторяйте" in warning and "ack lost" not in warning

    replay = agent.client.post(path, json={}).json()
    assert replay["status"] == "failed" and replay["result"] == first["result"]
    assert _tasks(agent) == [task]
