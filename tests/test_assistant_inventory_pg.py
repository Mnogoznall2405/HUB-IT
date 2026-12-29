"""MCP boundary against a disposable PostgreSQL inventory. No external DSN."""
from uuid import uuid4
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import text

from test_assistant_mcp import _call, _grant, _jsonrpc, mcp_runtime
from test_equipment_pg_reads import engine
from backend.ai_chat.tools import context
from backend.services import database_catalog, it_object_branch_scope


@pytest.fixture
def access(mcp_runtime, engine, monkeypatch):
    from backend.ai_chat import inventory_scope
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
    monkeypatch.setattr(inventory_scope, "_engine", lambda **kw: engine)
    databases = lambda: [{"id": name, "name": name} for name in ("A", "B")]
    monkeypatch.setattr(database_catalog, "get_all_db_configs", databases)
    monkeypatch.setattr(context, "get_all_db_configs", databases)
    monkeypatch.setattr(it_object_branch_scope, "branch_scope", lambda user, db: frozenset({1}))
    mcp_runtime.raw_user.update(assigned_database="A", custom_permissions=["chat.ai.sandbox", "database.read"])
    grant = _grant(mcp_runtime)

    def invoke(tool, **args):
        response = _call(mcp_runtime, grant, _jsonrpc("tools/call", {
            "name": "hub_" + tool.replace(".", "_"), "arguments": args,
        }, msg_id=uuid4().hex))
        assert response.status_code == 200
        body = response.json()
        if "error" in body:
            assert body["error"]["code"] in {-32602, -32601}, body["error"]["code"]
            return {"isError": True, "error": body["error"]}
        return body["result"]

    return invoke


def test_search_respects_database_branch_and_live_permissions(access, mcp_runtime):
    for name in ("itinvent.equipment.search", "itinvent.equipment.search_universal"):
        result = access(name, query="AB-")
        assert not result.get("isError"), result["_meta"].get("hub/diagnostic")
        assert "AB-17" in str(result) and "AB-18" not in str(result)
        denied = access(name, query="XYZ", database_id="B")
        assert denied["isError"] and "Петров" not in str(denied)
    mcp_runtime.raw_user["custom_permissions"] = ["chat.ai.sandbox"]
    assert access("itinvent.equipment.search", query="AB-17")["isError"]


def test_catalog_isolation_and_scope_revocation(access, mcp_runtime, monkeypatch):
    equipment = "itinvent.equipment.get_card"
    assert "AB-17" in str(access(equipment, inv_no="123"))
    mcp_runtime.raw_user["assigned_database"] = "B"
    result = access(equipment, inv_no="123")
    assert "XYZ" in str(result) and "AB-17" not in str(result)
    monkeypatch.setattr(it_object_branch_scope, "branch_scope", lambda user, db: frozenset())
    assert "XYZ" not in str(access(equipment, inv_no="123"))
    monkeypatch.setattr(database_catalog, "get_all_db_configs", lambda: [])
    assert access(equipment, inv_no="123")["isError"]


def test_restricted_identity_cannot_fall_back_to_visible_namesake(access, engine, monkeypatch):
    from backend.ai_chat import inventory_scope, self_identity
    from backend.models.auth import User

    with engine.begin() as conn:
        conn.execute(text("INSERT INTO pilot_import.owners VALUES ('A',500,'Другой','Склад','hidden@example.org','Другой')"))
    with inventory_scope.action_scope(User(id=51, username="employee", assigned_database="A")):
        owner, _ = self_identity._match_owner(
            emails=("a@example.org", "hidden@example.org"), full_name="Иванова", database_id="A")
        assert owner is None
        owner, _ = self_identity._match_owner(
            emails=("hidden@example.org",), full_name="Иванова", database_id="A")
        assert owner is None


def test_invalid_admin_allowlist_and_parallel_isolation(access, monkeypatch):
    from backend.ai_chat import inventory_scope, inventory_queries
    from backend.ai_chat.tools.context import AiToolExecutionContext, AI_TOOL_MULTI_DB_MODE_ADMIN

    def read(db, allowed):
        ctx = AiToolExecutionContext(
            bot_id="ai", bot_title="assistant", conversation_id="c", run_id="r", user_id=82,
            user_payload={"id": 82, "role": "admin", "username": "admin"}, effective_database_id=db,
            enabled_tools=[], tool_settings={"multi_db_mode": AI_TOOL_MULTI_DB_MODE_ADMIN,
                                             "allowed_databases": allowed})
        with inventory_scope.tool_scope(ctx):
            return inventory_queries.get_equipment_by_inv("123", db)["serial_no"]

    with pytest.raises(PermissionError):
        read("B", ["deleted"])
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda db: read(db, [db]), ["A", "B"] * 10))
    assert results == ["AB-17", "XYZ"] * 10
    with pytest.raises(PermissionError):
        inventory_queries.get_equipment_by_inv("123", "A")


def test_branch_lookup_failure_returns_no_inventory(access, monkeypatch):
    monkeypatch.setattr(it_object_branch_scope, "_objects_db_id", lambda: "A")
    monkeypatch.setattr(it_object_branch_scope, "branch_scope", lambda user, db: None)
    monkeypatch.setattr("backend.appdb.db.is_app_database_configured", lambda: False)
    result = access("itinvent.equipment.search", query="AB-17")
    assert result["isError"] and "Иванова" not in str(result)


def test_works_history_checks_current_equipment_and_original_branch(access, engine):
    import json
    from datetime import datetime
    from backend.json_db.works import WorksManager
    from test_assistant_mcp import _tool_payload

    with engine.begin() as conn:
        conn.execute(text("CREATE SCHEMA pilot_ops"))
        conn.execute(text("CREATE TABLE pilot_ops.works (db_id text, journal text, record jsonb)"))
        for item, name in [(1, "Центр"), (2, "Центр"), (1, "Юг"), (None, "Центр")]:
            record = {"db_name": "A", "branch": name, "timestamp": datetime.now().isoformat(),
                      "additional_data": {"equipment_id": item}}
            conn.execute(text("INSERT INTO pilot_ops.works VALUES ('A',:journal,cast(:record AS jsonb))"),
                         {"journal": WorksManager.BATTERY_FILE, "record": json.dumps(record)})

    def battery_count():
        result = access("itinvent.works.statistics", kind="battery")
        assert not result.get("isError"), result.get("_meta")
        return _tool_payload(result)["data"]["totals"]["total_operations"]

    ambiguous = access("itinvent.works.statistics", kind="battery")
    assert ambiguous["isError"] and "нет данных" in str(ambiguous)
    with engine.begin() as conn:
        conn.execute(text("UPDATE pilot_import.branches SET branch_name='Юг' WHERE db_id='A' AND branch_no=2"))
    assert battery_count() == 1


def test_printer_beyond_legacy_limit_and_hidden_ip(access, engine, mcp_runtime, monkeypatch):
    from backend.ai_chat.tools import mfu
    from test_assistant_mcp import _tool_payload

    mcp_runtime.raw_user["custom_permissions"].append("mfu.read")
    monkeypatch.setattr(mfu, "_persisted_ping_states", lambda: {})
    with engine.begin() as conn:
        conn.execute(text("""INSERT INTO pilot_import.items(db_id,id,inv_no,ci_type,type_no,model_no,branch_no)
            SELECT 'A',n,n,1,1,1,1 FROM generate_series(10000,15000) n"""))
        conn.execute(text("INSERT INTO pilot_import.ci_types VALUES ('A',1,5,'Принтер')"))
        conn.execute(text("""INSERT INTO pilot_import.items(db_id,id,inv_no,ci_type,type_no,branch_no,ip_address)
            VALUES ('A',20000,20000,1,5,1,'192.0.2.1'),('A',20001,20001,1,5,2,'192.0.2.2')"""))
    result = access("mfu.devices.list")
    assert _tool_payload(result)["data"]["total"] == 1
    assert "192.0.2.1" in str(result) and "192.0.2.2" not in str(result)
    assert access("mfu.device.status", ip_address="192.0.2.2")["isError"]


def test_stale_branch_cache_cannot_authorize_read(access, monkeypatch):
    from contextlib import contextmanager
    from types import SimpleNamespace

    @contextmanager
    def changed_assignment():
        yield SimpleNamespace(execute=lambda statement: [("A:2", None)])

    monkeypatch.setattr(it_object_branch_scope, "_objects_db_id", lambda: "A")
    monkeypatch.setattr("backend.appdb.db.is_app_database_configured", lambda: True)
    monkeypatch.setattr("backend.appdb.db.app_session", changed_assignment)
    result = access("itinvent.equipment.search", query="AB-17")
    assert result["isError"] and "Иванова" not in str(result)


def test_exact_model_and_branch_are_filtered_before_paging(access, engine, monkeypatch):
    from test_assistant_mcp import _tool_payload
    monkeypatch.setattr(it_object_branch_scope, "branch_scope", lambda user, db: frozenset({1, 3}))
    with engine.begin() as conn:
        conn.execute(text("INSERT INTO pilot_import.branches VALUES ('A',3,'Запад')"))
        conn.execute(text("INSERT INTO pilot_import.ci_models VALUES ('A',1,1,7,'Орбита плюс',1),('A',1,1,8,'Орбита',1)"))
        conn.execute(text("""INSERT INTO pilot_import.items(db_id,id,inv_no,ci_type,type_no,model_no,branch_no,serial_no)
            VALUES ('A',9,9,1,1,8,1,'FIRST-88'),('A',10,10,1,1,8,3,'WEST-88'),('A',11,11,1,1,7,1,'OTHER-88'),('A',12,400,1,1,8,1,'SECOND')"""))

    def page(number, model="ОрБита"):
        res = access("itinvent.equipment.list_by_branch", branch_name="Центр", model_name=model, offset=number - 1, limit=1)
        assert not res.get("isError"), res.get("_meta")
        return _tool_payload(res)["data"]

    first, last = page(1), page(2)
    assert first["total"] == 2 and first["next_offset"] == 1
    assert "FIRST-88" in str(first) and "SECOND" in str(last)
    assert last["next_offset"] is None and not last["truncated"]
    assert page(1, "%")["total"] == 0
    assert page(3)["items"] == []


def test_wire_size_reduction_never_skips_branch_equipment(access, engine):
    from test_assistant_mcp import _tool_payload
    with engine.begin() as conn:
        conn.execute(text("INSERT INTO pilot_import.ci_models VALUES ('A',1,1,55,'Телефон',1)"))
        conn.execute(text("""INSERT INTO pilot_import.items(db_id,id,inv_no,ci_type,type_no,model_no,branch_no,serial_no)
            SELECT 'A',n,n,1,1,55,1,'SN-'||n FROM generate_series(40000,40100) n"""))
    seen = []
    offset = 0
    while offset is not None:
        res = access("itinvent.equipment.list_by_branch", branch_name="Центр", model_name="Телефон",
                     offset=offset, limit=250)
        assert not res.get("isError")
        data = _tool_payload(res)["data"]
        assert data["total"] == 101 and data["items"]
        seen.extend(x["inv_no"] for x in data["items"])
        if offset == 0:
            assert data["truncated"] and len(seen) < 101
        offset = data["next_offset"]
        assert offset is None or offset == len(seen)
        assert len(seen) <= 101
    assert seen == [str(n) for n in range(40000, 40101)]


def test_v4_search_serial_uses_pg_and_rechecks_scopes(access, mcp_runtime, monkeypatch):
    from types import SimpleNamespace
    from backend.assistant_gateway import mcp
    from backend.assistant_gateway.grants import shared_action_grant, verify_assistant_grant
    from backend.services.app_settings_service import app_settings_service
    from test_assistant_mcp import _tool_payload

    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setattr(mcp, "build_request_network_context",
                        lambda request: SimpleNamespace(client_ip="192.0.2.66", network_zone="lab", via_forwarded_header=False))
    monkeypatch.setattr(app_settings_service, "is_admin_login_ip_allowed", lambda ip: ip == "192.0.2.66")
    mcp_runtime.raw_user.update(assigned_database=None,
                                custom_permissions=["chat.ai.sandbox", "chat.ai.use", "chat.read", "database.read"])
    token = shared_action_grant(verify_assistant_grant(_grant(mcp_runtime)))
    mcp_runtime.raw_user["role"] = "admin"

    def search():
        result = _call(mcp_runtime, token, _jsonrpc("tools/call", {
            "name": "hub_itinvent_equipment_search_multi_db", "arguments": {"query": "XYZ"},
            "_meta": {"ai.opencode/sessionID": "ses_" + "a" * 26},
        }, msg_id=uuid4().hex)).json()["result"]
        assert not result.get("isError"), result
        return _tool_payload(result)["data"]

    data = search()
    assert data["searched_databases"] == ["A", "B"] and not data["partial_scope"]
    assert data["items"][0]["source"]["database_id"] == "B"
    monkeypatch.setattr(it_object_branch_scope, "branch_scope", lambda user, db: frozenset({1}) if db == "A" else frozenset())
    limited = search()
    assert limited["searched_databases"] == ["A"] and limited["partial_scope"]
    assert not limited["items"]


def test_wake_identity_is_exact_unique_and_branch_scoped(access, engine, monkeypatch):
    from backend.ai_chat import inventory_scope
    from backend.ai_chat.inventory_details import wake_target
    from backend.models.auth import User

    with engine.begin() as conn:
        conn.execute(text("UPDATE pilot_import.items SET netbios_name='PC66' WHERE db_id='A' AND id IN (1, 2)"))
    try:
        with inventory_scope.action_scope(User(id=51, username="employee", assigned_database="A")):
            assert wake_target("A", "pc66")["id"] == 1
            assert wake_target("A", "123")["id"] == 1
            assert wake_target("A", "pc66.invalid") is None
            assert wake_target("A", "124") is None
            monkeypatch.setattr(it_object_branch_scope, "branch_scope", lambda user, db: frozenset({1, 2}))
            assert wake_target("A", "pc66") is None
    finally:
        with engine.begin() as conn:
            conn.execute(text("UPDATE pilot_import.items SET netbios_name=NULL WHERE db_id='A' AND id IN (1, 2)"))
