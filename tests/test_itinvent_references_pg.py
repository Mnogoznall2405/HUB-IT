"""Exercise the reference admin HTTP contract against disposable PostgreSQL only."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, Header
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from backend.api import deps
from backend.api.v1 import itinvent_references
from backend.services import itinvent_reference_service
from scripts.itinvent_pilot import write_schema
from test_equipment_pg_reads import engine


@pytest.fixture(scope="module")
def prepared(engine):
    with engine.begin() as conn:
        conn.execute(text("SET LOCAL search_path=pilot_import"))
        conn.execute(text("ALTER TABLE ci_types ADD COLUMN vendor_no int"))
        conn.execute(text("ALTER TABLE items ADD COLUMN comp_no int DEFAULT 0"))
        conn.execute(text("ALTER TABLE ci_history ADD COLUMN comp_no_old int, ADD COLUMN comp_no_new int"))
        for side in ("old", "new"):
            for name, sql_type in (("ci_type", "int"), ("qty", "float"), ("inv_no_buh", "text"),
                                   ("suppl_no", "int"), ("service_suppl_no", "int"), ("invent_date", "timestamp"),
                                   ("cost", "float"), ("discard_date", "timestamp"), ("hw_id", "int")):
                conn.execute(text(f"ALTER TABLE ci_history ADD COLUMN {name}_{side} {sql_type}"))
        for table in ("invent", "jobs", "lans", "orders", "schedules", "tasks", "loc_tree_group"):
            conn.execute(text(f"CREATE TABLE {table}(db_id text, branch_no int, loc_no int, type_no int)"))
        write_schema.upgrade(conn)
        conn.execute(text("INSERT INTO vendors VALUES ('A',0,'Нулевой'),('A',5,'  ПРОИЗВОДИТЕЛЬ ')"))
        conn.execute(text("CREATE ROLE hubit_inventory_write NOLOGIN"))
        conn.execute(text("GRANT hubit_inventory_write TO fixture"))
        conn.execute(text("GRANT USAGE ON SCHEMA pilot_import, pilot_ops TO hubit_inventory_write"))
        conn.execute(text("GRANT SELECT ON ALL TABLES IN SCHEMA pilot_import TO hubit_inventory_write"))
        conn.execute(text("GRANT SELECT, INSERT ON pilot_ops.operations TO hubit_inventory_write"))
        conn.execute(text("GRANT USAGE ON ALL SEQUENCES IN SCHEMA pilot_ops TO hubit_inventory_write"))
        conn.execute(text("GRANT INSERT ON pilot_import.ci_models, pilot_import.ci_history TO hubit_inventory_write"))
        conn.execute(text("GRANT SELECT, INSERT ON pilot_ops.retired_ids TO hubit_inventory_write"))
        conn.execute(text("GRANT UPDATE ON pilot_import.items TO hubit_inventory_write"))
        grants = (Path(__file__).parents[1] / "scripts/itinvent_pilot/reference_grants.sql").read_text()
        for statement in grants.split(";"):
            if statement.strip():
                conn.execute(text(statement))
    restricted = create_engine(engine.url, connect_args={"options": "-c role=hubit_inventory_write"})
    try:
        yield restricted
    finally:
        restricted.dispose()


@pytest.fixture
def http(prepared, monkeypatch):
    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    monkeypatch.setattr(itinvent_reference_service, "invalidate_equipment_cache", lambda *a: None)
    app = FastAPI()
    app.include_router(itinvent_references.router)
    app.state.equipment_read_engine = app.state.equipment_write_engine = prepared
    app.dependency_overrides[deps.get_current_active_user] = lambda: SimpleNamespace(
        id=19, username="qa", role="admin", is_active=True)
    app.dependency_overrides[deps.get_request_scoped_database_id] = lambda catalog=Header("A"): catalog
    with TestClient(app, raise_server_exceptions=True) as client:
        yield client


def test_catalog_usage_and_isolation(http):
    rows = http.get("/vendors").json()["items"]
    vendor = next(r for r in rows if r["id"] == 1)
    assert vendor["card_count"] == 3 and vendor["usage_total"] == 2
    assert {r["id"] for r in rows if r["duplicate"]} == {1, 5}
    assert http.get("/vendors/0/usage").json()["total"] == 0
    assert http.get("/vendors", headers={"catalog": "B"}).json()["items"][0]["card_count"] == 1
    assert http.get("/models?ci_type=4").json()["items"][0]["card_count"] == 1
    assert http.get("/locations?branch_no=1").json()["items"][0]["name"] == "Зал"
    assert http.get("/types?ci_type=10").status_code == 400
    assert http.delete("/models/1").status_code == 409
    assert http.delete("/vendors/1").status_code == 409
    assert http.delete("/branches/1").status_code == 409
    assert http.delete("/statuses/1").status_code == 409
    assert http.patch("/models/1", json={"type_no": 2}).status_code == 409
    assert http.get("/branches/1/usage").json()["total"] > 2
    assert http.get("/types", headers={"catalog": "B"}).json()["items"][0]["name"] == "Телефон"
    del http.app.state.equipment_write_engine
    assert http.post("/vendors", json={"name": "Запрет"}).status_code == 403
    assert http.get("/vendors").status_code == 200


def test_admin_workflow_and_conflicts(http):
    created = {}
    for kind in ("vendors", "types", "models", "branches", "locations", "statuses"):
        data = {"name": "Новое " + kind}
        if kind == "models":
            data.update(type_no=created["types"], vendor_no=created["vendors"])
        if kind == "locations":
            data.update(branch_nos=[created["branches"]])
        result = http.post("/" + kind, json=data)
        assert result.status_code == 201, result.text
        number = created[kind] = result.json()["id"]
        path = f"/{kind}/{number}"
        assert http.post("/" + kind, json=data).status_code == 409
        assert http.get(path + "/usage", headers={"catalog": "B"}).status_code == 404
        revision = result.json()["revision"]
        headers = {"If-Match": revision}
        assert http.patch(path, json={"name": "Правка " + kind}, headers=headers).status_code == 200
        assert http.delete(path, headers=headers).status_code == 412
    for kind in ("types", "vendors", "branches"):
        assert http.delete(f"/{kind}/{created[kind]}").status_code == 409
    for kind in ("locations", "branches", "models", "types", "vendors", "statuses"):
        path = f"/{kind}/{created[kind]}"
        assert http.delete(path).status_code == 200
        assert http.get(path + "/usage").status_code == 404
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda name: http.post("/vendors", json={"name": name}).status_code,
                                [" Конкурент ", "КОНКУРЕНТ"]))
    assert sorted(results) == [201, 409]
    assert len(http.get("/vendors?q=конкурент").json()["items"]) == 1


@pytest.mark.parametrize("ci", [1, 4])
def test_model_merge_preserves_card_identity_links_history_and_replay(http, engine, ci):
    source, target = 100 + ci, 200 + ci
    item = 700 + ci
    path = "/models/merge/"
    pair = {"ci_type": ci, "source_id": source, "target_id": target}
    with engine.begin() as conn:
        conn.execute(text("""INSERT INTO pilot_import.ci_models
            (db_id,model_no,ci_type,type_no,model_name,vendor_no) VALUES
            ('A',:s,:ci,1,'Alpha',1),('A',:t,:ci,1,' ALPHA ',0),('B',:s,:ci,1,'Alpha',1)"""),
                     dict(s=source, t=target, ci=ci))
        conn.execute(text("""INSERT INTO pilot_import.item_records
            (db_id,id,inv_no,ci_type,type_no,model_no,empl_no,branch_no,loc_no,qty,archive_target)
            VALUES ('A',:item,:item,:ci,1,:s,1,1,2,7,NULL),('B',:item,:item,:ci,1,:s,1,1,2,7,NULL),
                   ('A',:item+100,:item+100,:ci,1,:s,1,1,2,3,'B')"""), dict(item=item, ci=ci, s=source))
        conn.execute(text("""INSERT INTO pilot_import.ci_history
            (db_id,hist_id,item_id,ci_type_new,model_no_new,ch_comment)
            VALUES ('A',:item,:item,:ci,:s,'original')"""), dict(item=item, ci=ci, s=source))
        conn.execute(text("INSERT INTO pilot_import.docs_list VALUES ('A',21,:item,:ci)"), dict(item=item, ci=ci))
    preview = http.post(path + "preview", json=pair)
    assert preview.status_code == 200, preview.text
    plan = preview.json()
    assert plan["move_count"] == 1 and plan["vendor_change"]
    assert plan["source"]["history_count"] == 1 and plan["source"]["archive_count"] == 1
    assert plan["cards"][0]["id"] == item and plan["cards"][0]["qty"] == 7
    request = dict(pair, preview_token=plan["preview_token"], confirm=True)
    assert http.post(path + "confirm", json=request).status_code == 409
    request["accept_vendor_change"] = True
    assert http.post(path + "confirm", json=dict(request, confirm=False)).status_code == 400
    assert http.post(path + "preview", json=dict(pair, target_id=source)).status_code == 400
    assert http.post(path + "preview", json=dict(pair, target_id=1)).status_code == 409
    with engine.begin() as conn:
        conn.execute(text("UPDATE pilot_import.items SET descr='edited' WHERE db_id='A' AND id=:i"), {"i": item})
    assert http.post(path + "confirm", json=request).status_code == 409
    request["preview_token"] = http.post(path + "preview", json=pair).json()["preview_token"]
    with ThreadPoolExecutor(2) as pool:
        attempts = list(pool.map(lambda _: http.post(path + "confirm", json=request), range(2)))
    assert all(r.status_code == 200 and r.json()["moved"] == 1 for r in attempts)
    assert http.post(path + "preview", json=pair).status_code == 404
    assert http.patch(f"/models/{source}?ci_type={ci}", json={"name": "retired"}).status_code == 404
    active = http.get(f"/models?ci_type={ci}&q=Alpha").json()["items"]
    assert [(r["id"], r["card_count"], r["duplicate"]) for r in active] == [(target, 1, False)]
    with engine.connect() as conn:
        assert tuple(conn.execute(text("""SELECT model_no,empl_no,branch_no,loc_no,qty,descr
            FROM pilot_import.items WHERE db_id='A' AND id=:i"""), {"i": item}).one()) == (target, 1, 1, 2, 7, "edited")
        assert conn.scalar(text("""SELECT count(*) FROM pilot_import.item_records
            WHERE model_no=:s AND (db_id='B' OR archive_target IS NOT NULL)"""), {"s": source}) == 2
        assert conn.scalar(text("SELECT count(*) FROM pilot_import.docs_list WHERE db_id='A' AND item_id=:i"),
                           {"i": item}) == 1
        history = conn.execute(text("""SELECT h.model_no_old,h.model_no_new,m.model_name FROM pilot_import.ci_history h
            JOIN pilot_import.ci_models m ON m.db_id=h.db_id AND m.ci_type=h.ci_type_new AND m.model_no=h.model_no_new
            WHERE h.db_id='A' AND h.item_id=:i ORDER BY hist_id"""), {"i": item}).all()
        assert history == [(None, source, "Alpha"), (source, target, " ALPHA ")]


def test_merge_requires_write_permission_as_well_as_management(http):
    http.app.dependency_overrides[deps.get_current_active_user] = lambda: SimpleNamespace(
        id=19, username="qa", role="operator", is_active=True,
        use_custom_permissions=True, custom_permissions=["database.references.manage"])
    pair = {"ci_type": 1, "source_id": 1, "target_id": 2}
    assert http.post("/models/merge/preview", json=pair).status_code == 403
    assert http.post("/models/merge/confirm", json=dict(pair, confirm=True, preview_token="a" * 64)).status_code == 403
