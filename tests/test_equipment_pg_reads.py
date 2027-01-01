"""HTTP tests against a private, freshly initialized PostgreSQL, never an existing DSN."""
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
from tempfile import NamedTemporaryFile, gettempdir

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import URL, create_engine, text
from sqlalchemy.exc import OperationalError

from backend.api import deps
from backend.api.v1 import database
from backend.api.v1 import equipment
from backend.models.auth import User


@pytest.fixture(scope="module")
def engine(tmp_path_factory, request):
    binary_dir = os.getenv("EQUIPMENT_TEST_PG_BIN")
    if not binary_dir:
        pytest.skip("set EQUIPMENT_TEST_PG_BIN to a local PostgreSQL 16 bin directory")
    bin_dir = Path(binary_dir).absolute()
    if os.name == "nt":
        # Windows initdb drops the Administrators SID. Inherit the user's own
        # permissions from TEMP instead of pytest's administrator-only directory.
        root = Path(gettempdir()) / ("equipment_pg_" + secrets.token_hex(8))
        root.mkdir()
        def cleanup():
            path = root.resolve()
            if (path.parent == Path(gettempdir()).resolve() and path.name == root.name
                    and not (path / "data" / "postmaster.pid").exists()):
                shutil.rmtree(path)

        request.addfinalizer(cleanup)
    else:
        root = tmp_path_factory.mktemp("equipment_pg")
    data = root / "data"
    password = secrets.token_urlsafe(32)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]

    def run(program, *args):
        exe = program + (".exe" if os.name == "nt" else "")
        subprocess.run([str(bin_dir / exe), "-D", str(data), *args], check=True, cwd=root,
                       stdout=subprocess.DEVNULL, timeout=60)

    with NamedTemporaryFile(dir=root, delete_on_close=False) as pw:
        pw.write((password + "\n").encode())
        pw.close()
        run("initdb", "-U", "fixture", "-E", "UTF8", "--auth=scram-sha-256",
            "--pwfile=" + pw.name, "--locale=Russian_Russia.1251" if os.name == "nt" else "--locale=C.UTF-8")
    run("pg_ctl", "-l", str(root / "server.log"), "-o",
        f"-p {port} -h 127.0.0.1 -c unix_socket_directories= -c shared_buffers=16MB", "-w", "start")
    try:
        db = create_engine(URL.create("postgresql+psycopg", username="fixture", password=password,
                                     host="127.0.0.1", port=port, database="postgres"), hide_parameters=True)
        try:
            with db.begin() as conn:
                for statement in FIXTURE.split(";"):
                    if statement.strip():
                        conn.execute(text(statement))
            yield db
        finally:
            db.dispose()
    finally:
        run("pg_ctl", "-m", "fast", "-w", "stop")


FIXTURE = """
CREATE SCHEMA pilot_import;
SET LOCAL search_path=pilot_import;
CREATE TABLE items (
 db_id text, id int, inv_no double precision, ci_type int, type_no int, model_no int,
 status_no int, empl_no int, branch_no int, loc_no int, serial_no text, hw_serial_no text,
 part_no text, qty double precision DEFAULT 1, descr text DEFAULT 'Тест', ip_address text,
 mac_address text, netbios_name text, domain_name text, create_date timestamp,
 ch_date timestamp, ch_user text
);
CREATE TABLE branches (db_id text, branch_no int, branch_name text);
CREATE TABLE locations (db_id text, loc_no int, descr text);
CREATE TABLE loc_branch (db_id text, branch_no int, loc_no int);
CREATE TABLE owners (db_id text, owner_no int, owner_display_name text, owner_dept text, owner_email text);
CREATE TABLE ci_types (db_id text, ci_type int, type_no int, type_name text);
CREATE TABLE ci_models (db_id text, ci_type int, type_no int, model_no int, model_name text, vendor_no int);
CREATE TABLE vendors (db_id text, vendor_no int, vendor_name text);
CREATE TABLE status (db_id text, status_no int, descr text);
INSERT INTO branches VALUES ('A',1,'Центр'),('A',2,'Центр'),('B',1,'Север');
INSERT INTO locations VALUES ('A',1,'Кабинет'),('A',2,'Зал'),('A',3,'Склад'),('B',1,'Север');
INSERT INTO loc_branch VALUES ('A',1,2),('B',1,3);
INSERT INTO owners VALUES ('A',1,'Иванова','Учёт','a@example.org'),('B',1,'Петров','Север',NULL);
INSERT INTO ci_types VALUES ('A',1,1,'ПК'),('A',4,1,'Материалы'),('B',1,1,'Телефон');
INSERT INTO ci_models VALUES ('A',1,1,1,'Сфера',1),('A',4,1,1,'Бумага',1),('B',1,1,1,'Модель Б',1);
INSERT INTO vendors VALUES ('A',1,'Производитель'),('B',1,'Север');
INSERT INTO status VALUES ('A',1,'В работе'),('B',1,'Резерв');
INSERT INTO items (db_id,id,inv_no,ci_type,type_no,model_no,status_no,empl_no,branch_no,loc_no,
                   serial_no,hw_serial_no,part_no) VALUES
 ('A',1,123,1,1,1,1,1,1,1,'AB-17','HW42','PN1'),
 ('A',2,124,1,1,1,1,1,2,3,'AB-18',NULL,'PN2'),
 ('A',3,123,4,1,1,1,1,1,1,'AB-hidden',NULL,NULL),
 ('A',4,125,1,2,99,NULL,1,1,NULL,'LOST',NULL,NULL),
 ('B',1,123,1,1,1,1,1,1,1,'XYZ',NULL,NULL);
ALTER TABLE owners ADD COLUMN owner_lname text;
UPDATE owners SET owner_lname=owner_display_name;
CREATE TABLE ci_history (
 db_id text, hist_id int, item_id int, ch_date timestamp, ch_user text, ch_comment text,
 empl_no_old int, empl_no_new int, branch_no_old int, branch_no_new int, loc_no_old int, loc_no_new int,
 status_no_old int, status_no_new int, serial_no_old text, serial_no_new text, inv_no_old float, inv_no_new float,
 type_no_old int, type_no_new int, model_no_old int, model_no_new int
);
INSERT INTO ci_history VALUES
 ('A',1,1,'2026-03-01','user','Акт №21',9,1,2,1,2,1,1,1,'before','after',121,123,1,1,1,1),
 ('A',2,1,'2026-03-02','user','Правка',1,1,1,1,1,1,1,1,'after','AB-17',123,123,1,1,1,1),
 ('B',1,1,'2026-03-03','test','Чужая база',2,1,2,1,1,1,1,1,'B','XYZ',100,123,1,1,1,1);
INSERT INTO ci_history (db_id,hist_id,item_id,ch_date,empl_no_old,empl_no_new)
 VALUES ('A',3,4,'2026-03-04',9,1);
CREATE TABLE docs (
 db_id text, doc_no int, doc_number text, doc_date timestamp, type_no int, branch_no int, loc_no int,
 empl_no int, addinfo text, create_date timestamp, comp_no int, suppl_no int, doc_summ float,
 create_user_name text, ch_date timestamp, ch_user text
);
INSERT INTO docs (db_id,doc_no,doc_number,doc_date,type_no,branch_no,loc_no,empl_no,addinfo,create_date) VALUES
 ('A',21,'Акт 21','2026-02-01',6,1,1,NULL,NULL,'2026-02-01'),
 ('A',22,'Акт 22 аннулирован','2026-03-02',6,1,1,1,NULL,'2026-03-02'),
 ('A',1,'Акт без файла','2026-03-03',6,1,1,1,NULL,'2026-03-03'),
 ('A',23,'345','2026-03-04',6,2,3,1,NULL,'2026-03-04'),
 ('A',24,'Акт 24','2026-03-05',6,1,1,9,'Передача: склад → Иванова','2026-03-05'),
 ('B',21,'Акт другой','2026-03-03',6,1,1,1,NULL,'2026-03-03');
INSERT INTO ci_types VALUES ('A',10,6,'Передача'),('B',10,6,'Документ');
CREATE TABLE docs_list (db_id text, doc_no int, item_id int, ci_type int);
INSERT INTO docs_list VALUES ('A',21,1,1),('A',22,1,1),('A',1,1,1),('A',23,2,1),('A',24,4,1),
 ('A',24,2,4),('B',21,1,1);
CREATE TABLE files (
 db_id text, file_no int, ci_type int, item_id int, file_type int, file_name text, file_data bytea,
 file_small_image_data bytea, create_date timestamp, create_user text, file_size float, file_descr text
);
INSERT INTO files (db_id,file_no,ci_type,item_id,file_type,file_name,file_data,file_small_image_data) VALUES
 ('A',11,1,1,0,'фото.jpg',decode('ffd8ff01','hex'),decode('ffd8ff02','hex')),
 ('A',12,1,2,0,'other.jpg',decode('ffd8ff03','hex'),NULL),
 ('A',13,10,21,1,'акт.pdf',convert_to('%PDF-21','UTF8'),NULL),
 ('A',14,10,22,1,'annul.pdf',convert_to('%PDF-22','UTF8'),NULL),
 ('A',15,10,23,1,'Акт 345.pdf',convert_to('%PDF-23','UTF8'),NULL),
 ('A',16,10,24,1,'current.pdf',convert_to('%PDF-24','UTF8'),NULL),
 ('B',11,1,1,0,'b.jpg',decode('ffd8ff04','hex'),NULL),
 ('B',13,10,21,1,'b.pdf',convert_to('%PDF-B','UTF8'),NULL)
"""


@pytest.fixture
def client(engine, monkeypatch):
    app = FastAPI()
    app.include_router(equipment.router, prefix="/equipment")
    app.state.equipment_read_engine = engine
    app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=1, username="reader", role="admin", is_active=True)
    monkeypatch.setattr(database, "get_all_db_configs", lambda: [{"id": s} for s in ("A", "B", "missing")])
    monkeypatch.setattr(database, "get_user_database", lambda *_: "A")

    def forbidden(*args, **kwargs):
        pytest.fail("unexpected legacy SQL Server or live version lookup")

    monkeypatch.setattr(equipment.queries, "get_db", forbidden)
    monkeypatch.setattr(equipment, "get_db", forbidden)
    monkeypatch.setattr(equipment.equipment_photo_check_service, "list_states", forbidden)
    monkeypatch.setattr(equipment.equipment_photo_ocr_service, "describe_item_photos", forbidden)
    monkeypatch.setattr(equipment, "get_equipment_data_version", forbidden)
    with TestClient(app) as http:
        yield http


def test_catalog_isolation_card_and_batch(client):
    a = client.get("/equipment/123").json()
    assert (a["serial_no"], a["model_name"], a["employee_name"], a["DESCRIPTION"]) == (
        "AB-17", "Сфера", "Иванова", "Тест")
    b = client.get("/equipment/123", headers={"X-Database-ID": "B"}).json()
    assert (b["serial_no"], b["location"], b["status"]) == ("XYZ", "Север", "Резерв")
    assert client.get("/equipment/125").json()["model_name"] is None
    assert client.get("/equipment/123", headers={"X-Database-ID": "missing"}).status_code == 404
    assert client.get("/equipment/abc").status_code == 404
    rows = client.post("/equipment/by-inv-nos", json={"inv_nos": ["124", "№00123.0", "7"]}).json()
    assert [row["item_id"] for row in rows["equipment"]] == [2, 1]
    assert rows["not_found"] == ["7"]


def test_fixed_catalog_assignment_wins_over_the_header(client):
    user = User(id=3, username="operator", role="operator", is_active=True,
                assigned_database="A", use_custom_permissions=True,
                permissions=["database.read"], custom_permissions=["database.read"])
    client.app.dependency_overrides[deps.get_current_active_user] = lambda: user
    headers = {"X-Database-ID": "B"}
    assert client.get("/equipment/123", headers=headers).json()["serial_no"] == "AB-17"
    assert client.get("/equipment/search/serial?q=XYZ", headers=headers).json()["found"] is False
    user.assigned_database = "not-configured"
    assert client.get("/equipment/123", headers=headers).status_code == 409


def test_real_search_filters_counts_and_pagination(client):
    def search(**kwargs):
        return client.get("/equipment/search/universal", params=kwargs).json()

    result = search(q="сФеРа", field="model", page=2, limit=1)
    assert (result["pages"], result["total"], result["equipment"][0]["id"]) == (2, 2, 2)
    assert search(q="абв' OR 1=1 --")["total"] == 0
    assert search(q="Сфера", field="employee")["total"] == 0
    assert search(q="учёт", field="employee", type_no=1)["total"] == 2
    assert search(q="12", field="inv_no", page=7, limit=1)["total"] == 3
    assert search(q="42", type_no=2)["total"] == 0
    assert search(type_no=2)["equipment"][0]["serial_no"] == "LOST"
    for term in ("hw42", "pn1", "00123"):
        res = client.get("/equipment/search/serial", params={"q": term}).json()
        assert [x["inv_no"] for x in res["equipment"]] == ["123"]
    assert client.get("/equipment/search/employee?q=иван").json()["employees"][0]["equipment_count"] == 3


def test_employee_pages_preserve_directory_and_count_only_visible_equipment(client, engine, monkeypatch):
    with engine.begin() as conn:
        conn.execute(text("""
            INSERT INTO pilot_import.owners (db_id,owner_no,owner_display_name,owner_dept) VALUES
                ('C',3,'Иванова','Монтаж'), ('C',2,'Иванова','Монтаж'),
                ('C',1,NULL,'Монтаж'), ('C',4,'Петров','Монтаж')
        """))
        conn.execute(text("""
            INSERT INTO pilot_import.items (db_id,id,inv_no,ci_type,empl_no,branch_no) VALUES
                ('C',1,11,1,1,1), ('C',2,NULL,1,1,1), ('C',3,13,4,1,1),
                ('C',4,14,1,2,2), ('C',5,15,1,3,1), ('C',6,16,1,3,1)
        """))
    monkeypatch.setattr(database, "get_all_db_configs", lambda: [{"id": db} for db in ("A", "B", "C")])

    def search(page, q="мОнТаЖ"):
        response = client.get("/equipment/search/employee", headers={"X-Database-ID": "C"},
                              params={"q": q, "limit": 2, "page": page})
        assert response.status_code == 200
        data = response.json()
        return (data["total"], data["pages"], data["page"],
                [(item["owner_no"], item["name"], item["equipment_count"]) for item in data["employees"]])

    assert search(1) == (4, 2, 1, [(1, "", 1), (2, "Иванова", 1)])
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", lambda *_: frozenset({1}))
    assert search(1) == (4, 2, 1, [(1, "", 1), (2, "Иванова", 0)])
    assert search(2) == (4, 2, 2, [(3, "Иванова", 2), (4, "Петров", 0)])
    assert search(3) == (4, 2, 3, [])
    assert search(10**19) == (4, 2, 10**19, [])
    assert search(1, "Нет совпадений") == (0, 0, 1, [])
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", lambda *_: frozenset())
    assert search(1, "иван") == (2, 1, 1, [(2, "Иванова", 0), (3, "Иванова", 0)])

    # Owner 1 also exists in A and B. An exact duplicate in C repeats only C's visible item.
    with engine.begin() as conn:
        conn.execute(text("""
            INSERT INTO pilot_import.owners (db_id,owner_no,owner_display_name,owner_dept)
            VALUES ('C',1,NULL,'Монтаж')
        """))
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", lambda *_: frozenset({1}))
    assert search(1) == (4, 2, 1, [(1, "", 2), (2, "Иванова", 0)])
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", lambda *_: frozenset({2}))
    assert search(1) == (4, 2, 1, [(1, "", 0), (2, "Иванова", 1)])


def test_directories_and_legacy_field_names(client):
    assert client.get("/equipment/branches").json()[0]["name"] == "Центр"
    assert client.get("/equipment/branches-list").json()[0]["BRANCH_NAME"] == "Центр"
    rooms = client.get("/equipment/locations?branch_no=1&only_branch=true").json()
    assert {room["loc_no"] for room in rooms} == {1, 2}
    assert client.get("/equipment/locations/1").json()[0]["loc_no"] == 1
    assert client.get("/equipment/types?ci_type=1").json() == [{"TYPE_NO": 1, "CI_TYPE": 1, "TYPE_NAME": "ПК"}]
    raw = client.get("/equipment/types-raw").json()
    assert raw["count"] == 3 and {t["CI_TYPE"] for t in raw["types"]} == {1, 4, 10}
    assert client.get("/equipment/models?type_no=1&ci_type=4").json()["models"][0]["model_name"] == "Бумага"
    assert client.get("/equipment/statuses").json()[0]["status_name"] == "В работе"
    assert client.get("/equipment/owners/search?q=иван").json()["owners"][0]["OWNER_NO"] == 1
    assert client.get("/equipment/owners/departments").json()["departments"] == ["Учёт"]


def test_scope_precedes_counts_and_closes_card_access(client, monkeypatch):
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", lambda *_: frozenset({1}))
    assert client.get("/equipment/124").status_code == 404
    batch = client.post("/equipment/by-inv-nos", json={"inv_nos": ["124"]}).json()
    assert batch["not_found"] == ["124"]
    assert client.get("/equipment/search/universal?q=AB&limit=1").json()["total"] == 1
    assert client.get("/equipment/database?limit=1").json()["total"] == 2
    grouped = client.get("/equipment/all-grouped", params={"branch": "Центр"}).json()
    assert grouped["total"] == 2
    assert grouped["grouped"]["Центр"]["Кабинет"][0]["ID"] == 1
    assert len(client.get("/equipment/branches").json()) == 1
    rooms = client.get("/equipment/locations")
    assert rooms.headers["Cache-Control"] == "private, no-store"
    assert {room["loc_no"] for room in rooms.json()} == {1, 2}
    assert client.get("/equipment/locations?branch_no=2&only_branch=true").json() == []
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", lambda *_: frozenset())
    assert client.get("/equipment/search/serial?q=AB").json()["equipment"] == []
    assert client.get("/equipment/all-grouped").json()["total"] == 0


def test_snapshot_outage_never_retries_legacy_or_returns_an_empty_page(client, engine, monkeypatch):
    def offline():
        raise OperationalError("private diagnostic", {}, RuntimeError("offline"))

    monkeypatch.setattr(engine, "begin", offline)
    for path in ("123", "search/universal?q=test", "branches", "types-raw"):
        response = client.get("/equipment/" + path)
        assert response.status_code == 503
        assert "private diagnostic" not in response.text


def test_reader_is_server_only_and_legacy_remains_default(monkeypatch):
    app = FastAPI()
    app.include_router(equipment.router, prefix="/equipment")
    app.dependency_overrides[deps.get_current_active_user] = lambda: User(
        id=1, username="reader", role="admin", is_active=True)
    app.dependency_overrides[deps.get_request_scoped_database_id] = lambda: "A"
    monkeypatch.setattr(equipment.queries, "get_equipment_by_inv",
                        lambda inv, db: {"inv_no": inv, "model_name": "legacy-" + db})
    with TestClient(app) as http:
        response = http.get("/equipment/123?pg=true", headers={"X-Equipment-Backend": "postgres"})
        assert response.json()["model_name"] == "legacy-A"
        params = app.openapi()["paths"]["/equipment/{inv_no}"]["get"]["parameters"]
        assert all(param["name"] != "pg" for param in params)


def test_history_keeps_event_values_and_catalog(client):
    history = client.get("/equipment/123/history").json()
    assert [r["hist_id"] for r in history["history"]] == [2, 1]
    row = history["history"][1]
    assert (row["old_location_name"], row["new_location_name"], row["new_employee_name"]) == (
        "Зал", "Кабинет", "Иванова")
    events = client.get("/equipment/employee/9/history", params={
        "direction": "outgoing", "date_to": "2026-03-01", "q": "before"}).json()
    assert events["total"] == 1
    assert events["history"][0]["inv_no"] == 121
    assert events["history"][0]["current_inv_no"] == 123
    assert client.get("/equipment/employee/9/history?q=%25").json()["total"] == 0
    assert client.get("/equipment/404/history").status_code == 404


def test_linked_documents_and_current_act_use_different_rules(client):
    acts = client.get("/equipment/123/acts").json()
    assert [r["doc_no"] for r in acts["acts"]] == [1, 22, 21]
    assert acts["current_act"]["doc_no"] == 1
    assert acts["acts"][0]["type_name"] == "Передача"
    assert not acts["acts"][0]["has_file"]
    assert client.get("/equipment/acts/1/file").status_code == 404
    assert client.get("/equipment/acts/search?q=345").json()["acts"][0]["doc_no"] == 23
    assert client.get("/equipment/acts/latest?limit=1").json()["acts"][0]["doc_no"] == 24
    assert client.get("/equipment/acts/search?q=иван").json()["total"] == 2
    items = client.post("/equipment/current-acts", json={"item_ids": [1, 2, 4]}).json()["items"]
    assert [r["doc_no"] for r in items] == [21, None, 24]
    assert items[0]["photo_count"] == 1
    assert items[0]["photo_verified_count"] is None


def test_binary_files_are_bound_to_catalog_item_and_kind(client):
    url = "/equipment/acts/21/file"
    pdf = client.get(url)
    assert pdf.content == b"%PDF-21" and pdf.headers["content-type"] == "application/pdf"
    assert pdf.headers["x-content-type-options"] == "nosniff"
    assert client.get(url + "?item_id=2").status_code == 404
    assert client.get(url + "?inv_no=124").status_code == 404
    assert client.get(url + "?inv_no=123&item_id=1").content == b"%PDF-21"
    assert client.get(url + "?db_id=B").content == b"%PDF-B"
    assert client.get(url + "?db_id=unknown").status_code == 404
    meta = client.get("/equipment/acts/21/inspect?inv_no=123")
    assert meta.json()["tables"][0]["rows_found"] == 1 and "%PDF-" not in meta.text
    assert meta.json()["item_id"] == 1 and meta.json()["candidate_item_ids"] == [1]
    assert meta.json()["tables"][0]["rows"][0]["fields"][1]["length"] == len(pdf.content)
    data = client.get("/equipment/1/photos").json()
    assert [p["file_no"] for p in data["photos"]] == [11]
    assert not data["verification_available"] and not data["ocr_available"]
    photo = "/equipment/1/photos/11/content"
    assert client.get(photo).content == bytes.fromhex("ffd8ff01")
    assert client.get(photo + "?thumb=true").content == bytes.fromhex("ffd8ff02")
    assert client.get(photo + "?thumb=true", headers={"X-Database-ID": "B"}).content == bytes.fromhex("ffd8ff04")
    assert client.get("/equipment/1/photos/12/content").status_code == 404
    assert client.get("/equipment/1/photos/13/content").status_code == 404


def test_document_scope_covers_direct_access_and_lists(client, monkeypatch):
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", lambda *_: frozenset({1}))
    for path in ["124/acts", "124/history", "acts/23/file", "acts/23/inspect", "2/photos", "2/photos/12/content"]:
        assert client.get("/equipment/" + path).status_code == 404
    assert client.get("/equipment/acts/search?q=345").json()["total"] == 0
    rows = client.post("/equipment/current-acts", json={"item_ids": [2, 1]}).json()["items"]
    assert [r["item_id"] for r in rows] == [1]
    monkeypatch.setattr(equipment.it_object_branch_scope, "branch_scope", lambda *_: frozenset())
    assert client.get("/equipment/acts/latest").json()["acts"] == []
    assert client.get("/equipment/acts/21/file").status_code == 404


def test_inventory_binding_catalog_and_branch(engine):
    from backend.database.equipment_pg_integrations import InventoryQueries
    from backend.database.equipment_pg_reads import PostgresEquipmentReads
    from backend.services.inventory_binding import build_card_index

    def cards(db_id):
        pg = PostgresEquipmentReads(engine, db_id, frozenset({1}))
        return InventoryQueries(pg, None).list_pc_cards_for_binding()

    a, b = cards("A"), cards("B")
    assert {(row["inv_no"], row["type_name"], row["branch_name"]) for row in a} == {
        ("123", "ПК", "Центр"), ("125", None, "Центр")
    }
    assert [(row["inv_no"], row["type_name"], row["branch_name"]) for row in b] == [
        ("123", "Телефон", "Север")
    ]
    assert len(a) == 2  # the duplicate type number in another CI class must not join
    for rows in (a, b):
        for row in rows:
            row["network_name"] = "PC-SHARED"
    assert build_card_index("A", a).by_hostname == {"PC-SHARED": ["123"]}
    assert build_card_index("B", b).by_hostname == {}


def test_directory_and_search_respect_catalog_on_colliding_ids(client):
    # Room 3 belongs to branch 1 only in B. In A it is used by branch 2
    # without an explicit loc_branch entry.
    def rooms(branch, catalog):
        result = client.get("/equipment/locations", params={"branch_no": branch, "only_branch": True},
                            headers={"X-Database-ID": catalog})
        assert result.status_code == 200
        return {r["loc_no"] for r in result.json()}

    assert rooms(2, "A") == {3}
    assert rooms(1, "B") == {1}
    for catalog, serial, excluded in (("A", "AB-17", "XYZ"), ("B", "XYZ", "AB-17")):
        result = client.get("/equipment/search/universal", params={"q": "123", "field": "inv_no"},
                            headers={"X-Database-ID": catalog}).json()
        assert result["total"] == 1
        assert [row["serial_no"] for row in result["equipment"]] == [serial]
        assert client.get("/equipment/search/serial", params={"q": excluded},
                          headers={"X-Database-ID": catalog}).json()["equipment"] == []
