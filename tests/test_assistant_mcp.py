"""T-07: assistant MCP gateway tests.

Covers the streamable-HTTP MCP endpoint exposed at /api/v1/assistant/mcp:

- initialize handshake (legacy protocol echo, capabilities)
- tools/list exposes only the permission-filtered READ starter set
- happy path: scenario-3 overdue-task search through a real sqlite-backed
  HubService with synthetic seeded data (same pattern as test_ai_tasks_acl)
- grant enforcement: missing/invalid/revoked grants are rejected
- ACT-classified tools never execute through MCP (T-08 error result)
- protocol edge cases: unknown method, notifications, content negotiation,
  server/discover era probe

No LLM calls, no external network: the endpoint delegates to the local
AiToolRegistry only.
"""
from __future__ import annotations

import importlib
import io
import json
import logging
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("ENVIRONMENT", "development")

import backend.api.deps as deps  # noqa: E402
import backend.assistant_gateway.mcp as assistant_mcp  # noqa: E402
from backend.assistant_gateway.grants import issue_assistant_grant  # noqa: E402
from backend.assistant_gateway.mcp import MCP_EXPOSED_TOOL_IDS, mcp_tool_name  # noqa: E402
from backend.assistant_gateway.mcp import router as assistant_mcp_router  # noqa: E402
from backend.assistant_gateway.router import router as assistant_router  # noqa: E402
from backend.services.auth_runtime_store_service import auth_runtime_store_service  # noqa: E402
from backend.services.authorization_service import authorization_service  # noqa: E402
from backend.services.session_service import session_service  # noqa: E402
from backend.services.trusted_device_service import trusted_device_service  # noqa: E402
from backend.services.user_service import user_service  # noqa: E402
from backend.utils.security import create_access_token  # noqa: E402

hub_service_module = importlib.import_module("backend.services.hub_service")
office_module = importlib.import_module("backend.ai_chat.tools.office")
user_service_module = importlib.import_module("backend.services.user_service")

MCP_PATH = "/api/v1/assistant/mcp"


def _jsonrpc(method: str, params=None, msg_id=1) -> dict:
    message = {"jsonrpc": "2.0", "id": msg_id, "method": method}
    if params is not None:
        message["params"] = params
    return message


def _mcp_headers(grant: str) -> dict[str, str]:
    # Same Accept the stock streamable-HTTP transport sends.
    return {
        "Authorization": f"Bearer {grant}",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }


def _raw_user(user_id: int, username: str, permissions: list[str], role: str = "viewer") -> dict:
    return {
        "id": user_id,
        "username": username,
        "email": None,
        "full_name": username.title(),
        "is_active": True,
        "role": role,
        "permissions": permissions,
        "use_custom_permissions": True,
        "custom_permissions": permissions,
        "auth_source": "local",
        "telegram_id": None,
        "assigned_database": None,
        "mailbox_email": None,
        "mailbox_login": None,
        "mail_profile_mode": "manual",
        "mail_signature_html": None,
        "mail_is_configured": False,
        "created_at": None,
        "updated_at": None,
        "mail_updated_at": None,
    }


@pytest.fixture
def mcp_runtime(monkeypatch, temp_dir):
    """Grant-auth runtime plus a real sqlite HubService seeded with one overdue task."""
    monkeypatch.setenv("TASK_DISCUSSION_CHAT_ENABLED", "0")
    monkeypatch.setenv("CHAT_MODULE_ENABLED", "0")
    monkeypatch.setenv("TASK_EMAIL_AUTODISPATCH_ENABLED", "0")
    task_discussion_module = importlib.import_module("backend.chat.task_discussion")
    monkeypatch.setattr(task_discussion_module, "is_task_discussion_chat_enabled", lambda: False)

    grant_user = _raw_user(42, "mcp-user", ["chat.ai.sandbox"])
    admin = _raw_user(5, "mcp-admin", ["chat.ai.sandbox", "tasks.read", "tasks.manage_all", "tasks.review"], role="admin")
    outsider = _raw_user(7, "mcp-outsider", ["chat.ai.sandbox"])
    raw_users = {42: grant_user, 5: admin, 7: outsider}

    state = {"session_active": True}
    session_id = "mcp-auth-session"
    access_token = create_access_token(
        {"sub": grant_user["username"], "user_id": grant_user["id"], "session_id": session_id}
    )

    monkeypatch.setattr(auth_runtime_store_service, "is_jti_revoked", lambda jti: False)
    monkeypatch.setattr(
        user_service,
        "get_by_id",
        lambda user_id: dict(raw_users[int(user_id)]) if int(user_id) in raw_users else None,
    )
    monkeypatch.setattr(
        user_service,
        "get_by_username",
        lambda username: next((dict(u) for u in raw_users.values() if u["username"] == str(username)), None),
    )
    monkeypatch.setattr(user_service, "list_users", lambda: [dict(u) for u in raw_users.values()])
    monkeypatch.setattr(
        session_service,
        "is_session_active_for_user",
        lambda sid, user_id: bool(state["session_active"]) and sid == session_id and int(user_id) == grant_user["id"],
    )
    monkeypatch.setattr(session_service, "is_session_active", lambda sid: bool(state["session_active"]))
    monkeypatch.setattr(session_service, "touch_session_nowait", lambda sid: None)
    monkeypatch.setattr(
        trusted_device_service,
        "is_token_device_valid",
        lambda *, user_id, token_device_id: True,
    )
    monkeypatch.setattr(deps, "with_owner_permissions", lambda permissions, user_id: list(permissions))

    # Real sqlite-backed HubService (same seeding pattern as test_ai_tasks_acl).
    store = SimpleNamespace(
        db_path=str(Path(temp_dir) / "mcp_tasks.db"),
        data_dir=str(Path(temp_dir) / "data"),
    )
    Path(store.data_dir).mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(hub_service_module, "get_local_store", lambda: store)
    monkeypatch.setattr(hub_service_module, "is_app_database_configured", lambda: False)

    service = hub_service_module.HubService()
    monkeypatch.setattr(hub_service_module, "hub_service", service)
    monkeypatch.setattr(office_module, "hub_service", service)
    monkeypatch.setattr(service, "_schedule_task_email_outbox_dispatch", lambda: None)

    project = service.create_task_project(name="MCP-проект", code="MCP-T")
    overdue_due = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
    future_due = (datetime.now(timezone.utc) + timedelta(days=3)).isoformat()
    overdue_task = service.create_task(
        title="Просроченная задача MCP",
        description="Синтетическая просроченная задача сотрудника 42.",
        assignee_user_id=42,
        controller_user_id=5,
        due_at=overdue_due,
        project_id=project["id"],
        actor=admin,
        initial_status="new",
    )
    future_task = service.create_task(
        title="Будущая задача MCP",
        description="Синтетическая задача сотрудника 42 со сроком в будущем.",
        assignee_user_id=42,
        controller_user_id=5,
        due_at=future_due,
        project_id=project["id"],
        actor=admin,
        initial_status="new",
    )
    foreign_task = service.create_task(
        title="Чужая просроченная задача MCP",
        description="Просроченная, но принадлежит другому сотруднику.",
        assignee_user_id=7,
        controller_user_id=5,
        due_at=overdue_due,
        project_id=project["id"],
        actor=admin,
        initial_status="new",
    )

    app = FastAPI()
    app.include_router(assistant_router, prefix="/api/v1/assistant")
    app.include_router(assistant_mcp_router, prefix="/api/v1/assistant")

    return SimpleNamespace(
        app=app,
        client=TestClient(app),
        raw_user=grant_user,
        raw_users=raw_users,
        state=state,
        session_id=session_id,
        access_token=access_token,
        overdue_task_id=str(overdue_task["id"]),
        future_task_id=str(future_task["id"]),
        foreign_task_id=str(foreign_task["id"]),
    )


def _grant(runtime) -> str:
    response = runtime.client.post(
        "/api/v1/assistant/grant",
        json={"binding_id": "mcp-test-binding"},
        headers={"Authorization": f"Bearer {runtime.access_token}"},
    )
    assert response.status_code == 200
    return response.json()["grant"]


def _call(runtime, grant: str, message: dict):
    return runtime.client.post(MCP_PATH, json=message, headers=_mcp_headers(grant))


# ---------------------------------------------------------------------------
# initialize / handshake
# ---------------------------------------------------------------------------


def test_initialize_echoes_legacy_protocol_version(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(mcp_runtime, grant, _jsonrpc("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "opencode", "version": "2.4.2"}}))

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/json")
    body = response.json()
    assert body["id"] == 1
    assert body["jsonrpc"] == "2.0"
    result = body["result"]
    assert result["protocolVersion"] == "2025-11-25"
    assert result["capabilities"] == {"tools": {"listChanged": False}}
    assert result["serverInfo"]["name"] == "hub-assistant"
    # Stateless server: no session id may be minted, so stock clients never
    # attempt session-scoped traffic.
    assert "mcp-session-id" not in response.headers


def test_initialize_without_legacy_version_falls_back(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    for requested in ("2026-07-28", "", "garbage"):
        response = _call(
            mcp_runtime,
            grant,
            _jsonrpc("initialize", {"protocolVersion": requested} if requested else {}),
        )
        assert response.status_code == 200
        assert response.json()["result"]["protocolVersion"] == "2025-06-18"


def test_ping_returns_empty_result(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(mcp_runtime, grant, _jsonrpc("ping"))
    assert response.status_code == 200
    assert response.json()["result"] == {}


# ---------------------------------------------------------------------------
# tools/list
# ---------------------------------------------------------------------------


def test_tools_list_returns_exposed_read_starter_set(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(mcp_runtime, grant, _jsonrpc("tools/list"))

    assert response.status_code == 200
    tools = response.json()["result"]["tools"]
    names = [tool["name"] for tool in tools]
    expected = [mcp_tool_name(tool_id) for tool_id in MCP_EXPOSED_TOOL_IDS]
    assert names == expected
    for tool in tools:
        assert isinstance(tool["inputSchema"], dict)
        assert tool["inputSchema"]["type"] == "object"
        assert tool["description"]
        assert tool["annotations"]["readOnlyHint"] is True
        assert tool["annotations"]["destructiveHint"] is False
    search_tool = next(tool for tool in tools if tool["name"] == "hub_office_tasks_search")
    # The stock client relies on nested properties surviving as sent.
    assert "due_state" in search_tool["inputSchema"]["properties"]
    assert "q" in search_tool["inputSchema"]["properties"]


def test_tools_list_never_contains_act_drafts(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(mcp_runtime, grant, _jsonrpc("tools/list"))
    names = [tool["name"] for tool in response.json()["result"]["tools"]]
    assert not any("action" in name for name in names)


def test_tools_list_filtering_follows_permissions(mcp_runtime, monkeypatch) -> None:
    """Same endpoint, different permission evaluation -> different tool set.

    The portal unions the viewer baseline into every user, so the difference
    is demonstrated by denying tasks.read in the permission service itself —
    the real evaluation point used by user_can_use_tool per call.
    """
    original_has_permission = authorization_service.has_permission

    def deny_tasks_read(role, permission, **kwargs):
        if str(permission or "").strip() == "tasks.read":
            return False
        return original_has_permission(role, permission, **kwargs)

    monkeypatch.setattr(authorization_service, "has_permission", deny_tasks_read)

    grant = _grant(mcp_runtime)
    response = _call(mcp_runtime, grant, _jsonrpc("tools/list"))

    assert response.status_code == 200
    names = [tool["name"] for tool in response.json()["result"]["tools"]]
    assert "hub_office_tasks_search" not in names
    assert "hub_office_tasks_get" not in names
    assert "hub_office_workday_summary" not in names
    # announcements.read is unaffected: those tools stay visible.
    assert "hub_office_announcements_list" in names


# ---------------------------------------------------------------------------
# tools/call happy path — scenario 3: overdue tasks
# ---------------------------------------------------------------------------


def test_tools_call_overdue_tasks_happy_path(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(
        mcp_runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_office_tasks_search", "arguments": {"due_state": "overdue", "limit": 20}}),
    )

    assert response.status_code == 200
    body = response.json()
    assert "error" not in body
    result = body["result"]
    assert result.get("isError") is not True
    content = result["content"]
    assert content and content[0]["type"] == "text"
    payload = json.loads(content[0]["text"])
    assert payload["ok"] is True
    titles = [item.get("title") for item in payload["data"]["items"]]
    assert "Просроченная задача MCP" in titles
    # The future task is not overdue; the foreign overdue task is not visible
    # to user 42 (participant-scoped ACL parity with GET /tasks).
    assert "Будущая задача MCP" not in titles
    assert "Чужая просроченная задача MCP" not in titles


def test_tools_call_result_includes_structured_content(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(
        mcp_runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_office_tasks_search", "arguments": {"due_state": "overdue"}}),
    )
    result = response.json()["result"]
    assert isinstance(result.get("structuredContent"), dict)
    assert result["structuredContent"]["ok"] is True


def test_tool_audit_records_reach_bridged_uvicorn_stream(mcp_runtime, monkeypatch) -> None:
    """Regression for uvicorn configs that share one stream handler.

    The access-noise filter must not raise that shared handler above INFO, and
    the application bridge must attach both assistant audit loggers. The actual
    MCP boundary executes one registry tool so both audit records are emitted.
    """
    import backend.main as backend_main

    monkeypatch.setattr(backend_main, "SUPPRESS_NOISY_ACCESS_LOGS", True)
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    uvicorn_names = ("uvicorn", "uvicorn.error", "uvicorn.access")
    audit_names = (
        "backend.assistant_gateway.router",
        "backend.assistant_gateway.mcp",
        "backend.ai_chat.tools.registry",
    )
    names = uvicorn_names + audit_names
    saved = {}
    for name in names:
        item = logging.getLogger(name)
        saved[name] = (item.handlers[:], item.level, item.propagate, item.disabled, item.filters[:])

    try:
        for name in uvicorn_names:
            item = logging.getLogger(name)
            item.handlers = [handler]
            item.setLevel(logging.INFO)
            item.propagate = False
            item.disabled = False
            item.filters = []
        for name in audit_names:
            item = logging.getLogger(name)
            item.handlers = []
            item.setLevel(logging.NOTSET)
            item.propagate = True
            item.disabled = False
            item.filters = []

        backend_main._install_uvicorn_access_noise_filter()
        backend_main._install_application_logger_bridge()
        assert handler.level == logging.NOTSET

        grant = _grant(mcp_runtime)
        response = _call(
            mcp_runtime,
            grant,
            _jsonrpc("tools/call", {"name": "hub_office_tasks_search", "arguments": {"due_state": "overdue"}}),
        )
        assert response.status_code == 200
        assert response.json()["result"].get("isError") is not True

        output = stream.getvalue()
        assert "assistant_mcp_call" in output
        assert "method=tools/call" in output
        assert "ai_tool_call" in output
    finally:
        for name, (handlers, level, propagate, disabled, filters) in saved.items():
            item = logging.getLogger(name)
            item.handlers = handlers
            item.setLevel(level)
            item.propagate = propagate
            item.disabled = disabled
            item.filters = filters
        handler.close()


def test_tools_call_tasks_get_own_task(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(
        mcp_runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_office_tasks_get", "arguments": {"task_id": mcp_runtime.overdue_task_id}}),
    )
    assert response.status_code == 200
    payload = json.loads(response.json()["result"]["content"][0]["text"])
    assert payload["ok"] is True
    assert payload["data"]["task"]["title"] == "Просроченная задача MCP"


def test_tools_call_foreign_task_by_id_is_denied(mcp_runtime) -> None:
    """ACL parity with GET /tasks through the MCP surface: a participant-scoped
    user must not read another employee's task even when the id is known."""
    grant = _grant(mcp_runtime)
    response = _call(
        mcp_runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_office_tasks_get", "arguments": {"task_id": mcp_runtime.foreign_task_id}}),
    )
    assert response.status_code == 200
    result = response.json()["result"]
    assert result["isError"] is True
    assert "Чужая просроченная задача MCP" not in response.text


# ---------------------------------------------------------------------------
# ACT enforcement (T-08)
# ---------------------------------------------------------------------------


def test_act_classified_tool_is_not_executed_and_returns_t08_error(mcp_runtime) -> None:
    """Even a fully permissioned admin cannot execute ACT drafts through MCP."""
    mcp_runtime.raw_user["custom_permissions"] = ["chat.ai.sandbox", "tasks.create", "tasks.write"]
    grant = _grant(mcp_runtime)

    response = _call(
        mcp_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {
                "name": "hub_office_action_task_create_draft",
                "arguments": {"title": "must not be created", "description": "x"},
            },
        ),
    )

    assert response.status_code == 200
    body = response.json()
    assert "error" not in body  # tool-level failure, not a protocol error
    result = body["result"]
    assert result["isError"] is True
    text = result["content"][0]["text"]
    assert "T-08" in text
    # Proof of non-execution: no such task exists in the seeded service.
    search = _call(
        mcp_runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_office_tasks_search", "arguments": {"q": "must not be created"}}),
    )
    payload = json.loads(search.json()["result"]["content"][0]["text"])
    titles = [item.get("title") for item in payload["data"]["items"]]
    assert "must not be created" not in titles


def test_itinvent_act_tool_also_blocked(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(
        mcp_runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_itinvent_action_transfer_draft", "arguments": {}}),
    )
    result = response.json()["result"]
    assert result["isError"] is True
    assert "T-08" in result["content"][0]["text"]


# ---------------------------------------------------------------------------
# authn/authz enforcement
# ---------------------------------------------------------------------------


def test_tools_call_without_grant_is_rejected(mcp_runtime) -> None:
    response = mcp_runtime.client.post(
        MCP_PATH,
        json=_jsonrpc("tools/list"),
        headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
    )
    assert response.status_code == 401


def test_invalid_grant_is_rejected(mcp_runtime) -> None:
    response = mcp_runtime.client.post(
        MCP_PATH,
        json=_jsonrpc("tools/list"),
        headers=_mcp_headers("hubag1.invalid.invalid"),
    )
    assert response.status_code == 401


def test_expired_grant_is_rejected(mcp_runtime) -> None:
    expired, _ = issue_assistant_grant(
        user_id=mcp_runtime.raw_user["id"],
        session_id=mcp_runtime.session_id,
        now=datetime.now(timezone.utc) - timedelta(hours=2),
    )
    response = mcp_runtime.client.post(
        MCP_PATH,
        json=_jsonrpc("tools/list"),
        headers=_mcp_headers(expired),
    )
    assert response.status_code == 401


def test_revoked_session_invalidates_grant_per_call(mcp_runtime) -> None:
    """Per-call revalidation: killing the portal session kills MCP access."""
    grant = _grant(mcp_runtime)
    first = _call(mcp_runtime, grant, _jsonrpc("tools/list"))
    assert first.status_code == 200

    mcp_runtime.state["session_active"] = False
    second = _call(mcp_runtime, grant, _jsonrpc("tools/list"))
    assert second.status_code == 401


def test_revoked_sandbox_permission_invalidates_grant_per_call(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    mcp_runtime.raw_user["custom_permissions"] = []
    response = _call(mcp_runtime, grant, _jsonrpc("tools/list"))
    assert response.status_code == 403


# ---------------------------------------------------------------------------
# protocol edge cases
# ---------------------------------------------------------------------------


def test_unknown_method_returns_jsonrpc_method_not_found(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(mcp_runtime, grant, _jsonrpc("resources/list"))
    assert response.status_code == 200
    body = response.json()
    assert body["error"]["code"] == -32601


def test_server_discover_probe_gets_jsonrpc_error_fast(mcp_runtime) -> None:
    """The stock client's era probe must classify this server as legacy in one
    round trip — any JSON-RPC error does that, avoiding the 5s probe timeout."""
    grant = _grant(mcp_runtime)
    response = _call(mcp_runtime, grant, _jsonrpc("server/discover", {"serverInfo": {"name": "opencode"}}))
    assert response.status_code == 200
    assert response.json()["error"]["code"] == -32601


def test_unknown_tool_returns_invalid_params(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(mcp_runtime, grant, _jsonrpc("tools/call", {"name": "hub_nonexistent_tool", "arguments": {}}))
    assert response.status_code == 200
    assert response.json()["error"]["code"] == -32602


def test_read_tool_not_in_allowlist_is_unknown(mcp_runtime) -> None:
    """kb.articles.search is a read tool, but not in the starter subset: the
    MCP surface must not expose it."""
    grant = _grant(mcp_runtime)
    response = _call(mcp_runtime, grant, _jsonrpc("tools/call", {"name": "hub_kb_articles_search", "arguments": {"q": "x"}}))
    assert response.status_code == 200
    assert response.json()["error"]["code"] == -32602


def test_invalid_arguments_return_invalid_params(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = _call(
        mcp_runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_office_tasks_search", "arguments": {"limit": 99999}}),
    )
    # limit is capped at 50 by the args model — validation rejects 99999.
    assert response.status_code == 200
    body = response.json()
    assert body["error"]["code"] == -32602


def test_notification_only_post_returns_202_empty(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    notification = {"jsonrpc": "2.0", "method": "notifications/initialized"}
    response = mcp_runtime.client.post(MCP_PATH, json=notification, headers=_mcp_headers(grant))
    assert response.status_code == 202
    assert not response.content


def test_unknown_notification_is_accepted_and_ignored(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    notification = {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 1}}
    response = mcp_runtime.client.post(MCP_PATH, json=notification, headers=_mcp_headers(grant))
    assert response.status_code == 202


def test_get_stream_returns_405_after_auth(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = mcp_runtime.client.get(MCP_PATH, headers={"Authorization": f"Bearer {grant}", "Accept": "text/event-stream"})
    assert response.status_code == 405


def test_get_without_grant_is_401_not_405(mcp_runtime) -> None:
    response = mcp_runtime.client.get(MCP_PATH, headers={"Accept": "text/event-stream"})
    assert response.status_code == 401


def test_delete_returns_405_after_auth(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = mcp_runtime.client.delete(MCP_PATH, headers={"Authorization": f"Bearer {grant}"})
    assert response.status_code == 405


def test_batch_messages_are_processed(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    batch = [
        _jsonrpc("initialize", {"protocolVersion": "2025-06-18"}, msg_id="a"),
        _jsonrpc("ping", msg_id="b"),
    ]
    response = mcp_runtime.client.post(MCP_PATH, json=batch, headers=_mcp_headers(grant))
    assert response.status_code == 200
    results = response.json()
    assert isinstance(results, list)
    by_id = {item["id"]: item for item in results}
    assert by_id["a"]["result"]["protocolVersion"] == "2025-06-18"
    assert by_id["b"]["result"] == {}


def test_batch_at_message_cap_is_processed(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    batch = [_jsonrpc("ping", msg_id=index) for index in range(assistant_mcp.MCP_MAX_BATCH_MESSAGES)]
    response = mcp_runtime.client.post(MCP_PATH, json=batch, headers=_mcp_headers(grant))
    assert response.status_code == 200
    results = response.json()
    assert isinstance(results, list)
    assert len(results) == assistant_mcp.MCP_MAX_BATCH_MESSAGES
    assert all(item["result"] == {} for item in results)


def test_batch_over_message_cap_is_rejected_before_tool_execution(mcp_runtime, monkeypatch) -> None:
    calls = []

    def fake_execute_tool_call(**kwargs):
        calls.append(kwargs["tool_id"])
        return {"content": [{"type": "text", "text": "{\"ok\":true}"}], "isError": False}

    monkeypatch.setattr(assistant_mcp, "_execute_tool_call", fake_execute_tool_call)
    grant = _grant(mcp_runtime)
    batch = [
        _jsonrpc(
            "tools/call",
            {"name": "hub_office_tasks_search", "arguments": {"limit": 1}},
            msg_id=index,
        )
        for index in range(assistant_mcp.MCP_MAX_BATCH_MESSAGES + 1)
    ]

    response = mcp_runtime.client.post(MCP_PATH, json=batch, headers=_mcp_headers(grant))

    assert response.status_code == 400
    body = response.json()
    assert body["error"]["code"] == -32600
    assert str(assistant_mcp.MCP_MAX_BATCH_MESSAGES) in body["error"]["message"]
    assert calls == []


def test_batch_of_notifications_only_returns_202(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    batch = [
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 1}},
    ]
    response = mcp_runtime.client.post(MCP_PATH, json=batch, headers=_mcp_headers(grant))
    assert response.status_code == 202


def test_batch_aggregate_tool_output_limit_stops_further_tool_execution(mcp_runtime, monkeypatch) -> None:
    monkeypatch.setattr(assistant_mcp, "MCP_MAX_TOOL_OUTPUT_BYTES", 500)
    calls = []
    large_text = "x" * 300

    def fake_execute_tool_call(**kwargs):
        calls.append(kwargs["tool_id"])
        return {"content": [{"type": "text", "text": large_text}], "isError": False}

    monkeypatch.setattr(assistant_mcp, "_execute_tool_call", fake_execute_tool_call)
    grant = _grant(mcp_runtime)
    batch = [
        _jsonrpc(
            "tools/call",
            {"name": "hub_office_tasks_search", "arguments": {"limit": 1}},
            msg_id=f"call-{index}",
        )
        for index in range(3)
    ]

    response = mcp_runtime.client.post(MCP_PATH, json=batch, headers=_mcp_headers(grant))

    assert response.status_code == 200
    results = response.json()
    assert isinstance(results, list)
    by_id = {item["id"]: item for item in results}
    assert by_id["call-0"]["result"]["content"][0]["text"] == large_text
    assert by_id["call-1"]["error"]["code"] == -32000
    assert by_id["call-2"]["error"]["code"] == -32000
    assert "Tool output limit exceeded" in by_id["call-1"]["error"]["message"]
    # The second call is the one that reveals the aggregate overflow; the third
    # must never reach the registry.
    assert len(calls) == 2


def test_single_oversized_tool_output_returns_jsonrpc_error(mcp_runtime, monkeypatch) -> None:
    monkeypatch.setattr(assistant_mcp, "MCP_MAX_TOOL_OUTPUT_BYTES", 500)
    calls = []

    def fake_execute_tool_call(**kwargs):
        calls.append(kwargs["tool_id"])
        return {"content": [{"type": "text", "text": "x" * 450}], "isError": False}

    monkeypatch.setattr(assistant_mcp, "_execute_tool_call", fake_execute_tool_call)
    grant = _grant(mcp_runtime)
    response = _call(
        mcp_runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_office_tasks_search", "arguments": {"limit": 1}}),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["error"]["code"] == -32000
    assert "Tool output limit exceeded" in body["error"]["message"]
    assert "x" * 450 not in response.text
    assert len(calls) == 1


def test_malformed_json_returns_parse_error(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    response = mcp_runtime.client.post(
        MCP_PATH,
        content=b"{not json",
        headers={**_mcp_headers(grant)},
    )
    assert response.status_code == 400
    assert response.json()["error"]["code"] == -32700


def test_sse_only_client_gets_event_stream_framing(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    headers = {
        "Authorization": f"Bearer {grant}",
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
    }
    response = mcp_runtime.client.post(MCP_PATH, json=_jsonrpc("ping"), headers=headers)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    body = response.text
    assert body.startswith("event: message\n")
    assert "data: " in body
    data_line = next(line for line in body.splitlines() if line.startswith("data: "))
    payload = json.loads(data_line[len("data: "):])
    assert payload["result"] == {}


def test_oversized_message_is_rejected(mcp_runtime) -> None:
    grant = _grant(mcp_runtime)
    big_arguments = {"q": "x" * (300 * 1024)}
    response = _call(
        mcp_runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_office_tasks_search", "arguments": big_arguments}),
    )
    assert response.status_code == 413


def test_mcp_routes_hidden_from_openapi() -> None:
    app = FastAPI()
    app.include_router(assistant_mcp_router, prefix="/api/v1/assistant")
    paths = set(app.openapi()["paths"])
    assert "/api/v1/assistant/mcp" not in paths
