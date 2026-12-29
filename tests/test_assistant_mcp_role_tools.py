from itertools import count

from backend.ai_chat.tools import context, itinvent
from backend.assistant_gateway.grants import shared_action_grant, verify_assistant_grant
from test_assistant_mcp import _call, _grant, _jsonrpc, _tool_payload, mcp_runtime


def test_v4_discovery_and_tool_calls_follow_current_rights_and_server_catalog(mcp_runtime, monkeypatch):
    from backend.assistant_gateway import mcp

    monkeypatch.setattr(mcp, "MCP_TOOLS_LIST_RATE_LIMIT_PER_MINUTE", 30)
    runtime = mcp_runtime
    from backend.services.app_settings_service import app_settings_service
    from types import SimpleNamespace
    monkeypatch.setattr(mcp, "build_request_network_context",
                        lambda request: SimpleNamespace(client_ip="192.0.2.66", network_zone="lab", via_forwarded_header=False))
    monkeypatch.setattr(app_settings_service, "is_admin_login_ip_allowed", lambda ip: ip == "192.0.2.66")
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    monkeypatch.delenv("MCP_ACT_DRAFT_TOOL_IDS", raising=False)
    base = ["chat.ai.sandbox", "chat.ai.use", "chat.read"]
    runtime.raw_user["custom_permissions"] = base
    native = _grant(runtime)
    grant = shared_action_grant(verify_assistant_grant(native))
    ids = count(100)
    multi = "hub_itinvent_equipment_search_multi_db"
    dismissed = "hub_itinvent_audit_dismissed_with_equipment"
    unlock = "hub_ad_action_unlock_draft"
    wol = "hub_network_action_wol_draft"
    seen = []

    def tools(token=grant):
        reply = _call(runtime, token, _jsonrpc("tools/list", msg_id=next(ids))).json()
        assert "result" in reply, reply.get("error")
        return {entry["name"]: entry for entry in reply["result"]["tools"]}

    def call(tool, **args):
        params = {"name": tool, "arguments": args, "_meta": {"ai.opencode/sessionID": "ses_" + "a" * 26}}
        return _call(runtime, grant, _jsonrpc("tools/call", params, msg_id=next(ids))).json()

    def denied(reply):
        assert reply.get("error") or reply["result"]["isError"]

    monkeypatch.setattr(context, "get_available_database_options", lambda: [{"id": "north"}, {"id": "south"}])
    monkeypatch.setattr(itinvent, "get_available_database_options", context.get_available_database_options)
    monkeypatch.setattr(context, "get_available_database_ids", lambda: {"north", "south"})
    monkeypatch.setattr("backend.database.equipment_pg_context.equipment_backend", lambda: "postgresql-readonly")
    monkeypatch.setattr(itinvent, "equipment_backend", lambda: "sqlserver")
    monkeypatch.setattr(itinvent.queries, "search_equipment_by_serial",
                        lambda query, db: seen.append((query, db)) or [{"INV_NO": "123", "SERIAL_NO": query}])
    assert not {multi, dismissed, unlock, wol}.intersection(tools())
    runtime.raw_user["custom_permissions"] = base + ["database.read"]
    assert not {multi, dismissed}.intersection(tools())
    denied(call(multi, query="LAB6617"))
    runtime.raw_user["custom_permissions"] += ["address_book.dismissed.read", "networks.write", "ad_users.manage"]
    catalog = tools()
    assert catalog[dismissed]["_meta"]["hub/discoverRead"] == 1
    assert multi not in catalog and unlock in catalog
    assert set(catalog[wol]["inputSchema"]["properties"]) == {"identifier"}
    assert not {multi, dismissed, unlock, wol}.intersection(tools(native))
    denied(call(wol, identifier="LABPC66", broadcast_ip="192.0.2.1"))
    denied(call(wol, mac_address="00:00:00:00:00:01"))
    monkeypatch.setenv("MCP_ACT_DRAFT_TOOL_IDS", "helpdesk.request_draft")
    assert not {unlock, wol}.intersection(tools())
    monkeypatch.setenv("MCP_SHARED_IT_DRAFT_TOOL_IDS", "network.action.wol_draft,ad.action.unlock_draft")
    assert {unlock, wol}.issubset(tools())
    assert not {unlock, wol}.intersection(tools(native))
    monkeypatch.setenv("MCP_ACT_DRAFT_TOOL_IDS", "none")
    assert not {unlock, wol}.intersection(tools())
    denied(call(unlock, login="lab66"))
    runtime.raw_user["role"] = "admin"
    assert tools()[multi]["_meta"]["hub/discoverRead"] == 1
    denied(call(multi, query="LAB6617", database_id="other"))
    assert not seen
    result = call(multi, query="LAB6617")["result"]
    assert not result.get("isError"), result
    assert seen == [("LAB6617", "north"), ("LAB6617", "south")]
    data = _tool_payload(result)["data"]
    assert data["databases_checked"] == 2 and data["searched_databases"] == ["north", "south"]
    assert not data["partial_scope"]
    monkeypatch.setattr(context, "AI_TOOL_MULTI_DB_MAX_TARGETS", 1)
    limited = _tool_payload(call(multi, query="LAB6617")["result"])["data"]
    assert limited["partial_scope"] and limited["searched_databases"] == ["north"]
    runtime.raw_user["custom_permissions"] = base
    assert not {multi, dismissed}.intersection(tools())
    denied(call(multi, query="LAB6617"))
    assert seen == [("LAB6617", "north"), ("LAB6617", "south"), ("LAB6617", "north")]
