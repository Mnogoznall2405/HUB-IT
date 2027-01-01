"""The same owner, code and warehouse ref may exist on both sides of the migration."""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from test_equipment_pg_reads import engine  # noqa: F401 - isolated PostgreSQL fixture

from backend.api import deps
from backend.api.v1 import warehouse_1c as api
from backend.database import queries
from backend.models.auth import User
from backend.services.warehouse_1c_service import warehouse_1c_service as legacy


@pytest.fixture
def stock_com():
    class Array(list):
        Добавить = list.append

    class Ref(str):
        def УникальныйИдентификатор(self):
            return str(self)

    class Query:
        def __init__(self):
            self.parameters = {}

        def SetParameter(self, key, value):
            self.parameters[key] = value

        def Execute(self):
            queries.append(self)
            batch = next(connection.results)
            self.rows = iter(batch(self) if callable(batch) else batch)
            return self

        def Select(self):
            return self

        def Next(self):
            row = next(self.rows, None)
            if row is None:
                return False
            vars(self).update(row)
            return True

    connection = SimpleNamespace(
        NewObject=lambda kind, *args: {"Массив": Array, "Query": Query, "УникальныйИдентификатор": Ref}[kind](*args),
        Справочники=SimpleNamespace(Склады=SimpleNamespace(ПолучитьСсылку=Ref)),
        String=str,
    )
    queries = []
    item, store = Ref("кабель медный"), Ref("00000000-0000-0000-0000-000000000033")
    lots = [dict(Номенклатура=item, Склад=store, КодНоменклатуры="001", КоличествоОстаток=qty,
                 СтоимостьБухОстаток=0, СтоимостьОстаток=0, Характеристика=None, Серия=None,
                 СерийныйНомер=None, ДокументПартии=None, СтатусПартии=None, ВидСебестоимости=None,
                 НомерТН=None, ДатаТН=None, НомерСчФ=None, ДатаСчФ=None) for qty in (3, 5)]
    stock = [dict(Товар=item, Склад=store, Характеристика=None, Серия=None, Факт=8, Резерв=2)]
    return SimpleNamespace(connection=connection, queries=queries, Ref=Ref, item=item, store=store, lots=lots, stock=stock)


@pytest.mark.parametrize("by_ref,limit", [(True, 200), (False, 200), (True, 1)])
def test_bsbf_employee_balances_keep_serials_without_reading_reserves(monkeypatch, stock_com, by_ref, limit):
    from backend.services import employment_status_service, warehouse_1c_process_dispatcher as dispatcher
    from backend.services.warehouse_1c_bsbf import BsbfInventoryService, bsbf_service

    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=1, username="reviewer", role="admin", is_active=True
    )
    employee = "Иванов Иван Иванович"
    warehouse = {"name": employee, "ref": stock_com.store}
    for row in [*stock_com.lots, *stock_com.stock]:
        row["Характеристика"] = stock_com.Ref("variant")
    stock_com.lots[0]["СерийныйНомер"] = "SN-001"

    async def pooled(read, *args, **kwargs):
        return read(stock_com.connection, *args, **kwargs)

    def bridge(operation, payload, *, timeout):
        stock_com.connection.results = iter([stock_com.lots, stock_com.stock])
        return dispatcher.dispatch_bsbf(operation, payload)

    monkeypatch.setattr(employment_status_service, "resolve_employment_status", lambda name: {})
    monkeypatch.setattr(dispatcher, "_bsbf_service", bsbf_service)
    monkeypatch.setattr(bsbf_service, "_process_bridge_enabled", False)
    monkeypatch.setattr(bsbf_service, "_run_pooled", pooled)
    monkeypatch.setattr("backend.services.warehouse_1c_service._Warehouse1CConnectionPool",
                        lambda *args: SimpleNamespace(shutdown=lambda size: None))
    service = BsbfInventoryService(enable_process_bridge=True)
    service._project_warehouses[33] = (float("inf"), [warehouse])
    app.dependency_overrides[api._inventory_service] = lambda: service
    try:
        monkeypatch.setattr(service._process_bridge, "call", bridge)
        with TestClient(app) as client:
            who = {"warehouse_ref": warehouse["ref"]} if by_ref else {"employee_name": employee}
            response = client.get("/employee-warehouse", params={**who, "branch_no": 33, "limit": limit})
            assert response.status_code == 200
            payload = response.json()
            assert payload["warehouse"] == warehouse and payload["source_base"] == "bsbf"
            assert payload["balances"][0]["series_number"] == "SN-001"
            assert payload["balances"][0]["characteristic_ref"] == "variant"
            meta = payload["balances_meta"]
            assert meta["returned"] == min(limit, 2) and meta["truncated"] == (limit == 1)
            assert meta["as_of"] and "aggregates" not in meta
            balance_query, = stock_com.queries
            assert balance_query.parameters == {"Склад": stock_com.store}
            assert f"ПЕРВЫЕ {limit + 1}" in balance_query.Text

            # The normal warehouse view still needs physical stock and reserves.
            response = client.get("/balances", params={"warehouse_ref": warehouse["ref"], "include_meta": True})
            result = response.json()
            assert result["items"][:limit] == payload["balances"]
            assert result["aggregates"][0]["qty_available"] == 6
    finally:
        service.shutdown()




@pytest.fixture
def inventory(monkeypatch):
    from backend.services.warehouse_1c_bsbf import bsbf_service

    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=1, username="reviewer", role="admin", is_active=True
    )
    app.dependency_overrides[deps.get_current_database_id] = lambda: "OBJ-ITINVENT"
    monkeypatch.setattr(legacy, "_employee_compare_cache", {})
    monkeypatch.setattr(legacy, "_employee_compare_snapshot_store", None)
    for service, qty in [(legacy, 1), (bsbf_service, 3)]:
        async def balances(*, warehouse_refs, limit, value=qty):
            return {"items": [{"warehouse_ref": "same", "nomenclature_code": "X",
                               "qty_balance": value}], "status": "ok"}

        async def employee(*, value=qty, **kwargs):
            return {"status": "matched", "warehouse": {"ref": "same"}, "balances": [value]}

        monkeypatch.setattr(service, "get_employee_warehouse", employee)
        monkeypatch.setattr(service, "get_balances_for_warehouses", balances)
        monkeypatch.setattr(service, "_list_warehouse_catalog_entries",
                            lambda: ([{"ref": "same", "name": "Иванов Иван Иванович"}], {}))
    async def ready():
        pass
    monkeypatch.setattr(bsbf_service, "ensure_warehouses", ready)
    monkeypatch.setattr(queries, "list_owners_compact", lambda db: [
        {"owner_no": 5, "owner_display_name": "Иванов Иван Иванович"}])
    monkeypatch.setattr(queries, "get_owner_part_no_counts", lambda db: [
        {"owner_no": 5, "branch_no": b, "part_no": "X", "item_count": n}
        for b, n in [(10, 2), (29, 1), (28, 2)]])
    return app, bsbf_service


def test_inventory_warehouse_uses_catalog_and_number(inventory):
    app, _ = inventory
    with TestClient(app) as client:
        for branch in [10, 25, 29, 33, 39, 40]:
            response = client.get("/employee-warehouse", params={"employee_name": "Иванов", "branch_no": branch})
            assert response.json()["balances"] == [3]
        assert client.get("/employee-warehouse?branch_no=28").json()["balances"] == [1]
        app.dependency_overrides[deps.get_current_database_id] = lambda: "ITINVENT"
        assert client.get("/employee-warehouse?branch_no=10").json()["balances"] == [1]


def test_mixed_owner_summary_keeps_two_independent_counts(inventory):
    payload = asyncio.run(legacy.get_employee_compare_summary("OBJ-ITINVENT"))
    item, = payload["items"]
    assert item["status"] == "unknown"
    assert item["by_source"]["bsbf"]["part_quantities"]["x"] == {"hub_count": 3, "qty_1c": 3}
    assert item["by_source"]["buh20"]["part_quantities"]["x"] == {"hub_count": 2, "qty_1c": 1}


def test_bsbf_outage_does_not_inherit_legacy_matches(inventory, monkeypatch):
    _, bsbf = inventory
    async def offline():
        raise api.Warehouse1CQueryError("offline")
    monkeypatch.setattr(bsbf, "ensure_warehouses", offline)
    payload = asyncio.run(legacy.get_employee_compare_summary("OBJ-ITINVENT"))
    item, = payload["items"]
    assert item["by_source"]["buh20"]["status"] == "diff"
    assert item["by_source"]["bsbf"]["status"] == "unknown"


def test_bsbf_inventory_reads_do_not_use_the_legacy_directory(monkeypatch):
    from backend.services import employment_status_service
    from backend.services.warehouse_1c_bsbf import bsbf_service

    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=1, username="reviewer", role="admin", is_active=True
    )
    app.dependency_overrides[deps.get_current_database_id] = lambda: "OBJ-ITINVENT"
    monkeypatch.setattr(employment_status_service, "resolve_employment_status", lambda name: {})
    monkeypatch.setattr(bsbf_service, "_warehouses_cache", [])
    monkeypatch.setattr(bsbf_service, "_warehouse_until", 0)
    monkeypatch.setattr(bsbf_service, "_project_warehouses", {})
    monkeypatch.setattr(legacy, "_warehouses_cache", [("legacy", "Другой склад", "другой склад")])
    reads = []

    async def read(operation, payload, **kwargs):
        reads.append(operation)
        if operation == "inventory_warehouses":
            if payload.get("branch") == 29:
                return [["other", "Иванов Иван Иванович", "иванов иван иванович"]]
            assert payload.get("branch") == 33
            return [["same", "Иванов Иван Иванович", "иванов иван иванович"]]
        if operation == "balances":
            assert payload["warehouse_ref"] == "same"
            return {"items": [{"nomenclature_code": "X", "qty_balance": 3}], "status": "ok"}
        if operation == "inventory_codes":
            assert set(payload["codes"]) == {"X", "Y"}
            return ["X"]
        raise AssertionError(operation)

    monkeypatch.setattr(bsbf_service, "_run_process_bridge", read)
    with TestClient(app) as client:
        who = client.get("/employee-warehouse", params={
            "employee_name": "Иванов Иван Иванович", "branch_no": 33, "load_balances": False,
        }).json()
        assert who["source_base"] == "bsbf" and who["warehouse"]["ref"] == "same"
        balances = client.get("/employee-warehouse?branch_no=33&warehouse_ref=same").json()
        assert balances["balances"][0]["qty_balance"] == 3
        assert client.get("/employee-warehouse?branch_no=33&warehouse_ref=legacy").status_code == 400
        checks = client.post("/part-no-check?branch_no=33", json={"codes": ["X+", "X", "Y++"]})
        assert checks.json() == {"available": True, "missing": ["Y++"]}
        assert reads == ["inventory_warehouses", "balances", "inventory_codes"]
        assert client.get("/employee-warehouse?branch_no=29&warehouse_ref=same").status_code == 400


def test_preview_isolated_by_source(inventory, monkeypatch):
    from backend.services.document_preview_job_service import document_preview_job_service as jobs

    keys = []

    def capture(*, scope, source_payload, preview_url, **kwargs):
        keys.append(jobs._resource_key(scope, jobs._normalized_payload(scope, source_payload)))
        return {"status": "ready", "preview_url": preview_url}

    monkeypatch.setattr(jobs, "get_state", capture)
    with TestClient(inventory[0]) as client:
        for branch in [10, 29, 28]:
            result = client.get("/movements/files/same/preview", params={"registrar_ref": "same", "branch_no": branch})
            assert result.status_code == 200
            assert f"branch_no={branch}" in result.json()["preview_url"]
    assert keys[0] == keys[1] != keys[2]


def test_project_serial_priority_across_owners_and_code_fallback(inventory, monkeypatch):
    app, service = inventory
    name = "Иванов Иван Иванович"
    monkeypatch.setattr(queries, "list_owners_compact", lambda db: [
        {"owner_no": 5, "owner_display_name": name},
        {"owner_no": 6, "owner_display_name": "Петров Пётр Петрович"}])
    cards = [(5, " sn-1 ", "OLD"), (5, "SN-2", "X+"), (5, "", "Y++"), (5, "DUP", "Z"),
             (6, "DUP", "Z"), (5, "N-1", ""), (5, "TWO", "T"), (5, "", "NEW"),
             (5, "S3", "NOSERIAL"), (5, "REPEAT", "A"), (5, "FREE", "A"), (None, "FREE", "A"),
             (5, "SN+", "A+B + ")]
    monkeypatch.setattr(queries, "get_owner_part_no_counts", lambda db: [
        {"owner_no": owner, "branch_no": 10, "part_no": code, "item_count": 1,
         "cards": [{"id": i, "serial": sn}]} for i, (owner, sn, code) in enumerate(cards)])

    async def project(branch, codes):
        assert branch == 10
        assert {"A+B", "X", "Y"} <= set(codes) and not any(c.endswith("+") for c in codes)
        return [{"warehouse_ref": "wh", "warehouse_name": name, "series_number": sn,
                 "nomenclature_code": code, "qty_balance": qty}
                for sn, code, qty in [("SN-1", "NEW", 1), ("OTHER", "X", 1), ("", "Y", 1),
                                      ("DUP", "Z", 1), ("FREE", "A", 1), ("TWO", "T", 2), ("", "NOSERIAL", 1),
                                      ("REPEAT", "A", 1), ("REPEAT", "A", 1), ("SN+", "A+B", 1)]] + [
            {"warehouse_ref": "away", "warehouse_name": "Склад объекта", "series_number": "N-1",
             "nomenclature_code": "W", "qty_balance": 1}]

    async def directory(branch):
        return [{"ref": "wh", "name": name}]

    monkeypatch.setattr(service, "project_warehouses", directory)
    monkeypatch.setattr(service, "project_balances", project)
    with TestClient(app) as client:
        response = client.get("/employee-compare-summary")
        assert response.status_code == 200
        owners = {r["owner_no"]: r for r in response.json()["items"]}
        result = owners[5]["item_results"]
        assert result["0"]["status"] == "match" and result["0"]["code_changed"]
        assert result["0"]["code_1c"] == "NEW"
        assert result["1"]["reason"] == "serial_conflict"
        assert result["2"]["status"] == "match" and result["2"]["method"] == "code"
        assert result["3"]["reason"] == owners[6]["item_results"]["4"]["reason"] == "duplicate"
        assert result["5"]["method"] == "serial" and not result["5"]["owner_match"]
        assert result["6"]["reason"] == result["9"]["reason"] == "duplicate"
        assert result["10"]["reason"] == "duplicate"
        assert result["12"]["method"] == "serial" and not result["12"]["code_changed"]
        assert result["12"]["part_no"] == "A+B +"  # Snapshot still identifies the original card.
        assert set(owners) == {5, 6}
        assert result["7"]["status"] != "match"
        assert result["8"]["status"] == "match" and result["8"]["method"] == "code"


def test_mixed_owner_pg_branch_access_and_detail(engine, monkeypatch):
    from sqlalchemy import text
    from backend.api.v1 import database, equipment
    from backend.services.warehouse_1c_bsbf import bsbf_service
    from backend.services import employment_status_service
    from backend.services.one_c_reconcile_registry_service import one_c_reconcile_registry_service

    catalog = "OBJ-ITINVENT"
    app = FastAPI()
    app.include_router(api.router)
    app.state.equipment_read_engine = engine
    app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=1, username="reviewer", role="admin", is_active=True
    )
    app.dependency_overrides[deps.get_current_database_id] = lambda: catalog
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    monkeypatch.setattr(database, "get_all_db_configs", lambda: [{"id": catalog}])
    monkeypatch.setattr(legacy, "_employee_compare_cache", {})
    monkeypatch.setattr(legacy, "_employee_compare_snapshot_store", None)
    monkeypatch.setattr(employment_status_service, "resolve_employment_status_batch", lambda names: {})
    monkeypatch.setattr(one_c_reconcile_registry_service, "get_active_owner_links", lambda **kw: {})
    owner = "Иванов Иван Иванович"
    with engine.begin() as conn:
        conn.execute(text("""INSERT INTO pilot_import.owners(db_id,owner_no,owner_display_name)
                            VALUES (:db,5,:owner),(:db,6,'Петров Пётр Петрович')"""), {"db": catalog, "owner": owner})
        conn.execute(text("""INSERT INTO pilot_import.items(db_id,id,ci_type,empl_no,branch_no,part_no,serial_no)
                            VALUES (:db,:id,1,:owner,:branch,'ABC',:sn)"""),
                     [{"db": catalog, "id": i, "sn": "ONE" if i in (0, 1) else "", "owner": 6 if i == 5 else 5, "branch": branch}
                      for i, branch in enumerate([10, 29, 10, 28, 28, 28])])

    async def ready():
        pass

    async def detail(**kwargs):
        return {"items": [{"warehouse_ref": "same", "warehouse_name": owner,
                           "nomenclature_ref": "nom", "nomenclature_code": "ABC",
                           "qty_balance": 3}], "status": "ok"}

    async def project(branch, codes):
        return [{"warehouse_ref": "same", "warehouse_name": owner, "series_number": "ONE",
                 "nomenclature_code": "ABC" if branch == 10 else "NEW", "qty_balance": 1},
                {"warehouse_ref": "same", "warehouse_name": owner, "series_number": "",
                 "nomenclature_code": "ABC", "qty_balance": 1}]

    async def directory(branch):
        return [{"ref": "same", "name": owner}]

    monkeypatch.setattr(bsbf_service, "project_warehouses", directory)
    monkeypatch.setattr(bsbf_service, "project_balances", project)
    monkeypatch.setattr(bsbf_service, "ensure_warehouses", ready)
    for service in (legacy, bsbf_service):
        monkeypatch.setattr(service, "get_balances", detail)
        monkeypatch.setattr(service, "get_balances_for_warehouses", detail)
        monkeypatch.setattr(service, "_list_warehouse_catalog_entries",
                            lambda: ([{"ref": "same", "name": owner},
                                      {"ref": "other", "name": "Петров Пётр Петрович"}], {}))

    with TestClient(app) as client:
        for branch, count in [(10, 3), (28, 2)]:
            response = client.get("/balances-with-hub", params={
                "branch_no": branch, "nomenclature_ref": "nom", "part_no": "ABC",
            })
            assert response.status_code == 200
            row = next(r for r in response.json()["items"] if r.get("warehouse_ref") == "same")
            assert row["hub_count"] == count

        all_items = client.get("/employee-compare-summary").json()["items"]
        assert {i["owner_no"] for i in all_items} == {5, 6}

        projects = next(i for i in all_items if i["owner_no"] == 5)["by_source"]["bsbf"]["by_branch"]
        assert projects["29"]["item_results"]["1"]["code_changed"]
        assert not projects["10"]["item_results"]["0"]["code_changed"]

        async def restricted(*args):
            return frozenset({10})

        monkeypatch.setattr(equipment, "_branch_scope", restricted)
        assert client.get("/employee-warehouse?branch_no=29&employee_name=test").status_code == 403
        visible, = client.get("/employee-compare-summary").json()["items"]
        assert visible["owner_no"] == 5 and visible["source_base"] == "bsbf"
        assert set(visible["item_results"]) == {"0", "2"}
        assert visible["item_results"]["0"]["method"] == "serial"
        assert visible["item_results"]["2"]["method"] == "code"
