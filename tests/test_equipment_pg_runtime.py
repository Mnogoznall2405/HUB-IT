"""Start the equipment API against the private local write fixture with restricted roles."""
import pytest
from sqlalchemy import text

from backend.api.v1 import equipment
from test_equipment_pg_writes import CREATE, create, engine, write_cluster


def test_equipment_startup_modes_and_write_isolation(engine, monkeypatch):
    import secrets
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api import deps
    from backend.api.v1 import database
    from backend.database import connection
    from backend.database.equipment_runtime import equipment_lifespan
    from backend.models.auth import User
    from backend.services import database_catalog

    from unittest.mock import AsyncMock
    from backend.api.v1 import discovery, inventory, mfu, json_operations, warehouse_1c
    from backend.services import ad_sync_service as ad

    app = FastAPI(lifespan=equipment_lifespan)
    app.include_router(warehouse_1c.router, prefix="/warehouse")
    app.include_router(json_operations.router, prefix="/json")
    monkeypatch.setattr(json_operations.WorksManager, "get_pc_cleanings", lambda *a, **kw: [])
    app.include_router(mfu.router, prefix="/mfu")
    monkeypatch.setattr(mfu.mfu_runtime_monitor, "register_devices", AsyncMock())
    monkeypatch.setattr(mfu.mfu_runtime_monitor, "get_snapshot", AsyncMock(return_value={}))
    monkeypatch.setattr(mfu, "_build_mfu_events_index", lambda **kwargs: {})
    monkeypatch.setattr(mfu, "_get_cached_mfu_devices_payload", lambda key: None)
    app.include_router(discovery.router, prefix="/discovery")
    app.include_router(inventory.router, prefix="/inventory")
    monkeypatch.setattr(discovery, "get_client_ip", lambda request: "192.0.2.27")
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda _: ["A", "B"])
    monkeypatch.setattr(inventory, "_load_inventory_snapshot", lambda: {
        "test": {"hostname": "testpc", "monitors": [{"serial_number": "AB17"}]}})
    monkeypatch.setattr(inventory, "_enrich_status", lambda row, now: row)
    app.include_router(equipment.router, prefix="/equipment")
    app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=1, username="qa", role="admin", is_active=True)
    monkeypatch.setattr(database_catalog, "_DB_CATALOG", [{"id": name} for name in ("A", "B")])
    monkeypatch.setattr(database, "get_user_database", lambda *_: "A")
    monkeypatch.setenv("AVAILABLE_DATABASES", "A,B")
    monkeypatch.delenv("HUBIT_EQUIPMENT_BACKEND", raising=False)
    monkeypatch.delenv("HUBIT_EQUIPMENT_DATABASE_URL", raising=False)
    with TestClient(app):
        assert not hasattr(app.state, "equipment_read_engine")

    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    with pytest.raises(RuntimeError, match="оборудования"):
        with TestClient(app):
            pytest.fail("missing URL accepted")
    def refuse_pool(*args, **kwargs):
        pytest.fail("unexpected legacy checkout")

    monkeypatch.setattr(connection.db_manager._pool, "acquire", refuse_pool)
    monkeypatch.setattr(equipment.queries, "get_db", refuse_pool)
    monkeypatch.setattr(equipment, "get_db", refuse_pool)
    monkeypatch.setattr(discovery, "get_db", refuse_pool)
    with pytest.raises(RuntimeError, match="SQL Server"):
        with connection.db_manager.get_connection():
            pytest.fail("legacy pool allowed")

    password = secrets.token_urlsafe(32)
    with engine.begin() as conn:
        conn.execute(text("""ALTER TABLE pilot_import.owners ADD COLUMN owner_login text,
            ADD COLUMN owner_position text, ADD COLUMN owner_phone text, ADD COLUMN owner_dismiss int"""))
        conn.execute(text("UPDATE pilot_import.owners SET owner_login='Qa'"))
        conn.execute(text("""INSERT INTO pilot_import.owners(db_id,owner_no,owner_login)
            VALUES ('A',2,'Dup'),('A',3,'dup ')"""))
        conn.execute(text("CREATE ROLE hubit_inventory_read NOLOGIN"))
        conn.execute(text("CREATE ROLE hubit_inventory_write NOLOGIN"))
        conn.execute(text("SELECT set_config('qa.random', :value, true)"), {"value": password})
        conn.execute(text("""DO $$ BEGIN EXECUTE format(
            'CREATE ROLE qa_api LOGIN NOINHERIT PASSWORD %L',current_setting('qa.random')); END $$"""))
        conn.execute(text("GRANT hubit_inventory_read,hubit_inventory_write TO qa_api"))
        conn.execute(text("GRANT USAGE ON SCHEMA pilot_import TO hubit_inventory_read,hubit_inventory_write"))
        conn.execute(text("GRANT SELECT ON ALL TABLES IN SCHEMA pilot_import TO hubit_inventory_read"))
        conn.execute(text("GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA pilot_import "
                          "TO hubit_inventory_write"))
        conn.execute(text("GRANT USAGE ON SCHEMA pilot_ops TO hubit_inventory_write"))
        conn.execute(text("GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA pilot_ops "
                          "TO hubit_inventory_write"))
        conn.execute(text("GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA pilot_ops TO hubit_inventory_write"))

    url = engine.url.set(username="qa_api", password=password)
    monkeypatch.setenv("HUBIT_EQUIPMENT_DATABASE_URL", url.render_as_string(hide_password=False))
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql-readonly")
    with monkeypatch.context() as cfg:
        cfg.setattr(database_catalog, "_DB_CATALOG", [{"id": "missing"}])
        cfg.setenv("AVAILABLE_DATABASES", "missing")
        with pytest.raises(RuntimeError, match="оборудования"):
            with TestClient(app):
                pytest.fail("missing inventory catalog accepted")
    with TestClient(app) as http:
        assert http.get("/equipment/123").status_code == 200
        assert http.post("/equipment/create", json=CREATE).status_code == 403
    assert not hasattr(app.state, "equipment_read_engine")
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    with TestClient(app) as http:
        latest = http.get("/equipment/acts/latest").json()["acts"]
        assert latest and all(act["db_id"] == "A" for act in latest)
        from io import BytesIO
        from pypdf import PdfWriter
        from backend.services import act_upload_service
        pdf = PdfWriter()
        pdf.add_blank_page(width=440, height=610)
        out = BytesIO()
        pdf.write(out)
        with monkeypatch.context() as parser:
            def extract(**kwargs):
                return {"from_employee": "Sender", "to_employee": "Receiver",
                        "equipment_inv_nos": ["123", "9999999"]}, []
            parser.setattr(act_upload_service, "_call_openrouter_act_parser", extract)
            upload = {"file": ("scan.pdf", out.getvalue(), "application/pdf")}
            url = "/equipment/acts/upload/parse"
            data = http.post(url, files=upload).json()
            assert data["equipment_inv_nos"] == ["123"] and data["to_employee"] == "Receiver"
            assert data["resolved_items"][0]["item_id"] == 1
            parser.setattr(act_upload_service, "_call_openrouter_act_parser", refuse_pool)
            manual = http.post(url + "?manual_mode=true", files=upload).json()
            assert manual["equipment_inv_nos"] == [] and not manual["to_employee"]
        assert http.get("/equipment/123/acts").json()["acts"][0]["db_id"] == "A"
        picked = next(act for act in latest if act["doc_no"] == 21)
        with monkeypatch.context() as switched:
            switched.setattr(database, "get_user_database", lambda *_: "B")
            source = picked["db_id"]
            file = http.get("/equipment/acts/21/file", params={"db_id": source})
            assert file.status_code == 200 and file.content == b"%PDF-21"
            assert http.get("/equipment/acts/21/file", params={"db_id": "missing"}).status_code == 404
            touch = http.post("/equipment/acts/recent/touch", json={"doc_no": 21, "snapshot": picked})
            assert touch.status_code == 200 and touch.json()["db_id"] == "A"
        from backend.services import ad_users_service
        with monkeypatch.context() as directory:
            directory.setattr(ad_users_service, "_load_custom_branch_mappings", lambda: {"other": 1})
            directory.setattr(ad_users_service, "_BRANCH_CATALOG", "A")
            context = ad_users_service._load_branch_mapping_context()
            assert context["branch_map"]["qa"]["branch_no"] == 2
            assert context["all_branches"] == {1: "Центр", 2: "Центр"}
            assert context["custom_branches"] == {"other": 1}
        match = "/warehouse/nomenclature/match-to-hub"
        params = {"nomenclature_code": "PN1"}
        found = http.get(match, params=params)
        assert found.status_code == 200 and found.json()["matched_count"] == 1
        assert found.json()["exact"][0]["hub_db_id"] == "A"
        with monkeypatch.context() as allowed:
            allowed.setenv("WAREHOUSE_1C_RECONCILE_ALLOWED_DB_IDS", "B")
            aggregate = http.get(match, params={**params, "scope": "all"})
            assert aggregate.status_code == 200
            assert [row["id"] for row in aggregate.json()["databases"]] == ["B"]
            assert aggregate.json()["matched_count"] == 0
            allowed.setenv("WAREHOUSE_1C_RECONCILE_ALLOWED_DB_IDS", "A,B")
            both = http.get(match, params={**params, "scope": "all"}).json()
            assert len(both["databases"]) == 2 and both["matched_count"] == 1
        report = "/json/works/cleaning/statistics"
        assert http.get(report).json()["totals"]["total_pc"] == 2
        assert http.get(report, params={"db_name": "B"}).json()["totals"]["total_pc"] == 0
        assert http.get(report, params={"db_name": "unknown"}).status_code == 403
        async def first_branch_only(*args):
            return frozenset({1})
        with monkeypatch.context() as branch:
            branch.setattr(equipment, "_branch_scope", first_branch_only)
            remaining = http.get(report + "/remaining", params={"branch": "Центр"}).json()
            assert remaining["remaining_pc"] == 1
            assert len(remaining["remaining_pcs"]) == 1
        devices = http.get("/mfu/devices")
        assert devices.status_code == 200 and devices.json()["meta"]["raw_rows_count"] > 0
        assert http.get("/mfu/pages/monthly", params={"device_key": "B|1"}).status_code == 403
        users = [{"login": "qa", "display_name": "QA", "lname": ""},
                 {"login": "new", "display_name": "New"}, {"login": "dup", "display_name": "Wrong"}]
        assert ad.sync_users_to_db(users, "A", True) == {"added": 1, "updated": 1, "errors": 0, "ambiguous": 1}
        assert ad.sync_users_to_db(users, "A", True)["updated"] == 0
        with engine.connect() as conn:
            assert conn.execute(text("""SELECT db_id,owner_no,owner_display_name,owner_lname,owner_email
                FROM pilot_import.owners WHERE owner_no=1 ORDER BY db_id""")).all() == [
                    ("A", 1, "QA", "Иванова", "a@example.org"), ("B", 1, "Петров", "Петров", None)]
            assert conn.scalar(text("SELECT count(*) FROM pilot_import.owners WHERE owner_login='new'")) == 1
            assert not conn.scalar(text("SELECT count(*) FROM pilot_import.owners WHERE owner_display_name='Wrong'"))
        inv = create(http, "RUNTIME-TEST", ip_address="192.0.2.27")
        workspace = http.get("/discovery/identify-workspace")
        assert workspace.status_code == 200 and workspace.json()["success"]
        lookup = "/inventory/computers/inv-lookup"
        result = http.get(lookup, params={"inv_nos": "123"})
        assert result.status_code == 200 and result.json()["items"]["123"]["kind"] == "monitor"
        assert http.get(lookup, params={"inv_nos": "123", "db_id": "B"}).status_code == 403
        with monkeypatch.context() as denied:
            denied.setattr(inventory, "_get_accessible_db_ids", lambda _: ["B"])
            assert http.get(lookup, params={"inv_nos": "123"}).status_code == 403
        assert http.get("/equipment/" + str(inv)).json()["serial_no"] == "RUNTIME-TEST"
        _verify_runtime_mail(http, monkeypatch)
        _verify_bot_inventory(http, engine, monkeypatch)
    assert not hasattr(app.state, "equipment_write_engine")
    # ASGI server with disabled lifespan must never fall back to SQL Server.
    http = TestClient(app)
    try:
        assert http.post("/equipment/create", json=CREATE).status_code == 503
    finally:
        http.close()
    with engine.begin() as conn:
        conn.execute(text("CREATE SCHEMA legacy_source"))
        conn.execute(text("GRANT USAGE ON SCHEMA legacy_source TO hubit_inventory_write"))
    with pytest.raises(RuntimeError, match="оборудования"):
        with TestClient(app):
            pytest.fail("access to raw source accepted")
    assert not hasattr(app.state, "equipment_read_engine")


def _verify_runtime_mail(http, monkeypatch):
    from backend.services.transfer_service import task_email_service

    captured = []
    with monkeypatch.context() as isolated:
        isolated.setattr(task_email_service, "send_outgoing_email",
                         lambda **message: captured.append(message) or True)
        url = "/equipment/acts/upload/email"
        payload = {"doc_no": 21, "mode": "selected", "owner_nos": [1, 1, 9999]}
        sent = http.post(url, json=payload)
        assert sent.status_code == 200 and sent.json()["success_count"] == 1
        assert sent.json()["failed_count"] == 1
        assert len(captured) == 1 and captured[0]["recipient_email"] == "a@example.org"
        assert captured[0]["attachments"][0][1] == b"%PDF-21"
        isolated.setattr(task_email_service, "send_outgoing_email", lambda **message: False)
        assert http.post(url, json=payload).json()["success_count"] == 0


def _verify_bot_inventory(http, engine, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from bot import local_json_store, postgres_inventory
    monkeypatch.setattr(local_json_store, "load_json_data", lambda *args, **kwargs: {})
    from bot.database_manager import DatabaseManager

    monkeypatch.setenv("HUBIT_BOT_EQUIPMENT_PAUSED", "0")
    monkeypatch.setattr(postgres_inventory, "_pool", None)
    manager = DatabaseManager.__new__(DatabaseManager)
    manager.databases = {}
    manager.user_selected_db = {1: "A", 2: "B"}
    manager.user_assigned_db = {}
    manager._load_database_configs()
    a, b = [manager.create_database_connection(i) for i in (1, 2)]
    try:
        assert a.find_by_serial_number("ab-17")["ID"] == 1
        assert b.find_by_inventory_number("123")["SERIAL_NO"] == "XYZ"
        assert a.find_by_inventory_number("00123")["SERIAL_NO"] == "AB-17"
        assert a.get_owner_email("QA") == "a@example.org"
        assert a.find_by_employee("QA", strict=True)[0]["EMPLOYEE_NAME"] == "QA"
        assert a.search_equipment("PN1")[0]["ID"] == 1
        assert "Кабинет" in a.locations("", "Центр")
        with engine.begin() as conn:
            conn.execute(text("INSERT INTO pilot_import.locations VALUES ('A',901,'Зал')"))
            conn.execute(text("INSERT INTO pilot_import.loc_branch VALUES ('A',2,901)"))
        assert a.get_loc_no_by_descr("Зал", 1) == 2
        assert a.get_loc_no_by_descr("зал", 2) == 901
        with pytest.raises(ValueError):
            a.get_loc_no_by_descr("Зал")
        with engine.begin() as conn:
            conn.execute(text("INSERT INTO pilot_import.loc_branch VALUES ('A',1,901)"))
        with pytest.raises(ValueError):
            a.get_loc_no_by_descr("Зал", 1)
        assert "ПК" in a.get_equipment_types() and a.get_equipment_by_type("ПК")
        assert a.get_equipment_statistics()["total_items"] == len(a.export_rows())
        assert a.resolve_transfer_item_by_serial("HW42")["item_id"] == 1
        owner = a.create_owner("Тест Передачи")
        assert owner == a.create_owner("Тест Передачи")
        op = dict(item_id=1, new_employee_id=owner, new_employee_name="Тест Передачи",
                  new_branch_no=2, new_loc_no=3, operation_id="qa-bot-move")
        with ThreadPoolExecutor(2) as pool:
            moves = list(pool.map(lambda _: a.transfer_equipment_by_id_with_history(**op), range(2)))
        assert all(m["success"] for m in moves)
        assert sorted(m["replayed"] for m in moves) == [False, True]
        assert moves[0]["hist_id"] == moves[1]["hist_id"]
        assert http.get("/equipment/123").json()["employee_name"] == "Тест Передачи"
        assert not a.transfer_equipment_by_id_with_history(**{**op, "new_branch_no": 1})["success"]
        note = a.find_by_inventory_number("123")["DESCRIPTION"] or ""
        with ThreadPoolExecutor(2) as pool:
            saved = list(pool.map(lambda x: a.update_description(1, note, x), ["note-a", "note-b"]))
        assert sorted(saved) == [False, True]
        assert b.find_by_inventory_number("123")["DESCRIPTION"] not in ("note-a", "note-b")
        with engine.connect() as conn:
            assert conn.scalar(text("SELECT count(*) FROM pilot_import.ci_history "
                                    "WHERE ch_comment LIKE '%[operation_id=qa-bot-move]%'")) == 1
        monkeypatch.setenv("HUBIT_BOT_EQUIPMENT_PAUSED", "1")
        with pytest.raises(RuntimeError, match="приостановлены"):
            a.find_by_inventory_number("123")
    finally:
        if postgres_inventory._pool is not None:
            postgres_inventory._pool.dispose()
