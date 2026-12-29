"""MCP must not promote a 1C initiator-name match to verified ownership."""
from itertools import count
from types import SimpleNamespace
from unittest.mock import AsyncMock

from backend.ai_chat.tools import warehouse
from backend.assistant_gateway.grants import shared_action_grant, verify_assistant_grant
from test_assistant_mcp import _call, _grant, _jsonrpc, _tool_payload, mcp_runtime


def test_name_matches_require_full_request_read_and_do_not_accept_another_identity(mcp_runtime, monkeypatch):
    runtime = mcp_runtime
    runtime.raw_user["full_name"] = "Иванов  Иван Иванович"
    request = AsyncMock(return_value={
        "items": [
            {"request_ref": "r1", "request_number": "17-ИТ", "initiator_name": "ИВАНОВ Иван  Иванович",
             "responsible_name": "private", "stage": {"label": "Закупка"}, "comment": "private"},
            {"request_ref": "r2", "request_number": "18-ИТ", "initiator_name": "Иванов Иван Иванович"},
            {"request_ref": "r3", "request_number": "19-ИТ", "initiator_name": "Иванов Иван Иванович мл."},
        ],
        "cache": {"age_seconds": 200, "ttl_seconds": 60, "last_success_at": "2026-12-01T10:00:00Z",
                  "last_error": "private"},
        "snapshot_changed": True,
    })
    monkeypatch.setattr(warehouse, "_warehouse_service", lambda: SimpleNamespace(get_it_requests=request))
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    base = ["chat.ai.sandbox", "chat.ai.use", "chat.read"]
    runtime.raw_user["custom_permissions"] = base
    native = _grant(runtime)
    grant = shared_action_grant(verify_assistant_grant(native))
    tool = "hub_me_it_requests"

    def tools(token=grant):
        return {entry["name"] for entry in _call(runtime, token, _jsonrpc("tools/list")).json()["result"]["tools"]}

    ids = count(100)

    def call(**args):
        params = {"name": tool, "arguments": args, "_meta": {"ai.opencode/sessionID": "ses_" + "a" * 26}}
        return _call(runtime, grant, _jsonrpc("tools/call", params, msg_id=next(ids))).json()

    assert tool not in tools()
    runtime.raw_user["custom_permissions"] = base + ["warehouse_1c.it_requests.read"]
    assert tool not in tools(native)
    assert tool in tools()
    assert call(initiator_name="Другой Сотрудник")["error"]["code"] == -32602
    request.assert_not_awaited()
    response = call()
    assert "result" in response, response.get("error")
    result = response["result"]
    data = _tool_payload(result)["data"]
    assert data["identity_verified"] is False and "ФИО" in data["notice"] and "тёзки" in data["notice"]
    assert data["as_of"] == "2026-12-01T10:00:00Z" and data["stale"] and data["truncated"]
    assert [row["number"] for row in data["items"]] == ["17-ИТ", "18-ИТ"]
    assert "private" not in str(result) and "19-ИТ" not in str(result)
    request.assert_awaited_once_with(view="all", search="Иванов Иван Иванович", limit=50)
    request.side_effect = RuntimeError("private")
    failed = call()["result"]
    assert failed.get("isError") and "private" not in str(failed)
    runtime.raw_user["custom_permissions"] = base
    denied = call()
    assert denied.get("error") or denied["result"]["isError"]
    assert request.await_count == 2


def test_direct_tool_call_without_access_never_contacts_1c(monkeypatch):
    # A direct registry invocation bypasses the MCP tool-list and arguments gate.
    request = AsyncMock()
    monkeypatch.setattr(warehouse, "_warehouse_service", lambda: SimpleNamespace(get_it_requests=request))
    context = SimpleNamespace(user_payload={"role": "viewer", "use_custom_permissions": True,
                                            "custom_permissions": ["chat.ai.use"]})
    result = warehouse.MyItRequestsTool().execute(context=context, args=warehouse._NoArgs())
    assert not result.ok and "доступа" in result.error
    request.assert_not_awaited()
