"""Exercise the actual assistant read tools on a disposable two-catalog snapshot."""
import asyncio

import pytest
from sqlalchemy import text

from test_equipment_pg_reads import engine
from backend.ai_chat import inventory_scope
from backend.ai_chat.tools import context as tool_context, itinvent as tools
from backend.database import connection
from backend.services import database_catalog


# conftest stubs this resolver globally to avoid legacy SQL. Exercise it inside
# our real PostgreSQL scope, with the legacy connection explicitly blocked.
_exact_lookup = tools._find_exact_owner_match


@pytest.fixture(scope="module", autouse=True)
def inventory_fixture(engine):
    with engine.begin() as conn:
        conn.execute(text("SET LOCAL search_path=pilot_import"))
        conn.execute(text("ALTER TABLE owners ADD COLUMN owner_login text"))
        conn.execute(text("UPDATE owners SET owner_login='assistant_a', owner_email='same@one.test' WHERE db_id='A'"))
        conn.execute(text("""
            INSERT INTO owners (db_id,owner_no,owner_display_name,owner_dept,owner_email,owner_login)
            VALUES ('A',2,'Другой сотрудник','Другой отдел','same@two.test','assistant_b')
        """))
        conn.execute(text("UPDATE items SET netbios_name='PC-7' WHERE db_id='A' AND id=1"))
        conn.execute(text("INSERT INTO vendors VALUES ('A',2,'Чужой бренд')"))
        conn.execute(text("INSERT INTO ci_models VALUES ('A',1,1,2,'Чужая модель',2)"))
        conn.execute(text("UPDATE items SET model_no=2, empl_no=2 WHERE db_id='A' AND id=2"))
        conn.execute(text("INSERT INTO docs_list VALUES ('A',23,1,1)"))


@pytest.fixture
def call(engine, monkeypatch):
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
    monkeypatch.setattr(tools, "_find_exact_owner_match", _exact_lookup)
    monkeypatch.setattr(connection, "get_db", lambda *a, **k: pytest.fail("unexpected legacy SQL"))
    configs = [{"id": name, "name": name} for name in ("A", "B")]
    monkeypatch.setattr(database_catalog, "get_all_db_configs", lambda: configs)
    monkeypatch.setattr(tool_context, "get_all_db_configs", lambda: configs)
    monkeypatch.setattr(inventory_scope, "_engine", lambda **kwargs: engine)
    scopes = {"A": frozenset({1}), "B": frozenset()}
    monkeypatch.setattr(inventory_scope.it_object_branch_scope, "branch_scope", lambda user, db_id: scopes[db_id])

    def invoke(tool, *, branches=frozenset({1}), targets=("A", "B"), other=frozenset(), viewer=False, computers=False, **params):
        scopes.update(A=branches, B=other)
        ctx = tool_context.AiToolExecutionContext(
            bot_id="test", bot_title="Test", conversation_id="c", run_id="run", user_id=1,
            user_payload={"id": 1, "username": "fixture", "role": "viewer" if viewer else "admin",
                          "assigned_database": "A" if viewer else None, "use_custom_permissions": viewer,
                          "custom_permissions": ["database.read"] + (["computers.read"] if computers else [])},
            effective_database_id="A", enabled_tools=[tool.tool_id, tools.WAREHOUSE_TOOL_BALANCES_SEARCH],
            tool_settings={"multi_db_mode": "admin_multi_db", "allowed_databases": list(targets)},
        )
        result, _ = tools.ai_tool_registry.execute(tool_id=tool.tool_id, context=ctx, raw_args=params)
        return result

    return invoke


def test_directory_uses_only_visible_items_and_the_correct_catalog(call):
    models = call(tools.EquipmentModelsSearchTool, query="ПК")
    assert models.ok and models.data["total"] == 1
    assert models.data["items"] == [
        {"model_no": 1, "model_name": "Сфера", "type_name": "ПК", "vendor_name": "Производитель"}
    ]
    assert call(tools.EquipmentModelsSearchTool, query="Чужой").data["items"] == []
    vendors = call(tools.DirectoryVendorsTool, query="итель")
    assert vendors.data["items"] == [{"vendor_no": 1, "vendor_name": "Производитель"}]
    assert call(tools.DirectoryVendorsTool, query="бренд").data["total"] == 0
    assert call(tools.DirectoryVendorsTool, branches=None).data["total"] == 2


def test_branch_filters_counts_analytics_and_employee_identity_before_matching(call):
    branch = call(tools.EquipmentListByBranchTool, branch_name="Центр", limit=1)
    assert branch.ok and branch.data["total"] == 2 and branch.data["truncated"]
    assert branch.data["items"][0]["inv_no"] == "123"
    assert call(tools.EquipmentListByBranchTool, branch_name="Цен").data["total"] == 0
    rollup = call(tools.AnalyticsSummaryTool, group_by="vendor")
    assert rollup.data["source_total"] == 2 and rollup.data["source_rows"] == 2
    assert {row["key"] for row in rollup.data["rows"]} == {"Производитель", "Unspecified"}
    assert call(tools.AnalyticsSummaryTool, group_by="model", query="Чужая").data["rows"] == []
    stock = call(tools.AnalyticsSummaryTool, scope="consumables", group_by="model")
    assert stock.data["rows"] == [{"key": "Бумага", "count": 1, "qty_total": 1}]
    assert call(tools.AnalyticsSummaryTool, scope="consumables", branches=frozenset({2})).data["source_total"] == 0


@pytest.mark.parametrize(("name", "match"), [
    ("ASSISTANT_A", "login"), ("SAME@ONE.TEST", "email"),
])
def test_exact_owner_matches_only_in_the_authorized_branch(call, name, match):
    result = call(tools.UserByNameTool, name=name)
    assert result.ok and result.data["match_type"] == match
    assert tools._row_value(result.data["exact_match"], "owner_no") == 1
    assert call(tools.UserByNameTool, name="assistant_b").data["exact_match"] is None
    assert call(tools.UserByNameTool, name="same", branches=None).data["ambiguous"]


def test_hidden_namesake_and_one_fuzzy_match_are_not_verified_identities(call):
    partial = call(tools.UserByNameTool, name="same")
    assert partial.data["ambiguous"] and partial.data["exact_match"] is None
    assert "two.test" not in str(partial.data)
    for query in ("same", "Иван"):
        result = call(tools.UserFullContextTool, query=query, viewer=True)
        assert result.data["status"] == "ambiguous" and result.data["employee"] is None
        assert "two.test" not in str(result.data) and not result.data["equipment"]


def test_viewer_does_not_inherit_other_domains_from_an_employee_match(call, monkeypatch):
    from backend.services import ad_users_service, inventory_read

    monkeypatch.setattr(ad_users_service, "get_ad_user_logon_history", lambda *_: pytest.fail("unexpected AD access"))

    monkeypatch.setattr(inventory_read, "get_inventory_app_store", lambda: pytest.fail("unscoped sessions lookup"))
    result = call(tools.UserFullContextTool, query="assistant_a", viewer=True)
    assert result.ok and result.data["employee"]["owner_no"] == 1
    assert {row["serial_no"] for row in result.data["equipment"]} == {"AB-17", "LOST"}
    assert result.data["section_access"]["computer_sessions"] == "forbidden"
    assert result.data["active_sessions"] is None and result.data["ad"] is None


def test_documents_and_history_do_not_expose_other_branch_or_catalog(call):
    history = call(tools.EquipmentHistoryTool, inv_no="123")
    acts = call(tools.EquipmentActsTool, inv_no="123")
    assert [row["hist_id"] for row in history.data["items"]] == [2]
    assert [row["doc_no"] for row in acts.data["items"]] == [1, 22, 21]
    assert all(row["db_id"] == "A" for row in acts.data["items"])
    for tool in (tools.EquipmentHistoryTool, tools.EquipmentActsTool):
        blocked = call(tool, inv_no="124")
        assert blocked.data["item_id"] is None and not blocked.data["items"]
    assert call(tools.EquipmentHistoryTool, inv_no="123", branches=None).data["total"] == 2


def test_multi_catalog_metadata_and_sources_share_authority(call):
    restricted = call(tools.DatabaseCurrentTool)
    assert restricted.data["multi_db_targets"] == ["A"]
    assert call(tools.EquipmentSearchMultiDbTool, query="123").sources == [{"database_id": "A"}]
    current = call(tools.DatabaseCurrentTool, targets=("A",), other=None)
    assert current.data["multi_db_targets"] == ["A"]
    assert [item["id"] for item in current.data["available_databases"]] == ["A"]
    result = call(tools.EquipmentSearchMultiDbTool, query="123", targets=("A",), other=None)
    assert result.data["total"] == 1 and result.sources == [{"database_id": "A"}]
    both = call(tools.EquipmentSearchMultiDbTool, query="123", other=frozenset({1}))
    assert {row["serial_no"] for row in both.data["items"]} == {"AB-17", "XYZ"}
    assert not call(tools.EquipmentHistoryTool, inv_no="123", database_id="B", targets=("A",), other=None).ok

def test_scoped_host_lookup_never_guesses_an_employee_or_catalog(call, monkeypatch):
    from backend.ai_chat.tools import computers
    from backend.services import ad_users_service, inventory_read

    def unexpected(*args, **kwargs):
        pytest.fail("unscoped host or AD lookup")

    monkeypatch.setattr(ad_users_service, "get_ad_user_logon_history", unexpected)
    monkeypatch.setattr(inventory_read, "get_inventory_host", unexpected)
    monkeypatch.setattr(inventory_read, "get_inventory_app_store", unexpected)
    checks = []

    def search(*, context, query, fields, limit):
        checks.append((context.effective_database_id, query, fields))
        return {"items": [
            {"database_id": "B", "hostname": "PC-7", "user_login": "assistant_a", "ip_primary": "outside"},
            {"database_id": "A", "hostname": "PC-72", "user_login": "assistant_ax", "ip_primary": "similar"},
            {"database_id": "A", "hostname": "PC-7", "user_login": "assistant_a", "ip_primary": "inside"},
        ]}

    monkeypatch.setattr(computers, "search_computers", search)
    result = call(tools.UserFullContextTool, query="assistant_a", viewer=True, computers=True, branches=None)
    assert result.ok and result.data["equipment"][0]["ip_address"] == "inside"
    assert [row["hostname"] for row in result.data["active_sessions"]] == ["PC-7"]
    assert "outside" not in str(result.data) and "similar" not in str(result.data)
    assert checks == [("A", "PC-7", "identity"), ("A", "assistant_a", "user")]


@pytest.mark.parametrize("in_loop", [True, False])
def test_comparison_binds_inventory_in_worker_and_skips_shared_cache(call, monkeypatch, in_loop):
    from backend.ai_chat.tools.warehouse import _warehouse_service

    service = _warehouse_service()

    def unexpected(*args, **kwargs):
        pytest.fail("must not use a shared comparison cache or live 1C")

    monkeypatch.setattr(service, "get_employee_compare_summary", unexpected)
    monkeypatch.setattr(service, "_list_warehouse_catalog_entries", lambda: ([], {}))
    monkeypatch.setattr(service, "get_balances_for_warehouses", unexpected)
    monkeypatch.setattr(service, "lookup_nomenclature_codes", lambda *args: {})

    def compare(branches):
        result = call(tools.EmployeeListEquipmentTool, owner_no=1, compare_1c=True, branches=branches)
        assert result.ok
        return result.data["comparison_1c"]

    async def inside_loop():
        return compare(None)

    assert compare(frozenset({1}))["status"] == "forbidden"
    summary = asyncio.run(inside_loop()) if in_loop else compare(None)
    assert summary["counts"]["hub_items"] == 2 and summary["employee_name"] == "Иванова"
