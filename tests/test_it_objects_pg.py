"""The object catalog and memberships must survive the PostgreSQL cutover."""
from test_equipment_pg_reads import engine
from test_it_objects import ADMIN, OWNER, COLLEAGUE, BASE, _as, _assign_owner, client, service, app


def test_postgres_objects_sections(client, service, engine, monkeypatch):
    from backend.api.v1 import inventory
    from backend.database import queries
    from backend.services import it_objects_service

    monkeypatch.setenv("HUBIT_EQUIPMENT_BACKEND", "postgresql")
    monkeypatch.setenv("IT_OBJECTS_DB_ID", "A")
    monkeypatch.setattr(app.state, "equipment_read_engine", engine, raising=False)
    monkeypatch.setattr(service, "_branch_reader", it_objects_service._read_branches)
    monkeypatch.setattr(service, "_source_db_id", "A")
    headers = {**_as(OWNER), "X-Database-ID": "B"}
    listed = client.get(BASE, headers=_as(ADMIN))
    assert listed.status_code == 200
    assert {item["object_ref"] for item in listed.json()["items"]} == {"A:1", "A:2"}
    assert _assign_owner(client, "A:1").status_code == 200
    assert [row["object_ref"] for row in client.get(BASE, headers=headers).json()["items"]] == ["A:1"]

    path = f"{BASE}/A:1/inventory"
    assert client.get(path, headers=_as(COLLEAGUE)).status_code == 403
    assert client.get(f"{BASE}/A:2/inventory", headers=headers).status_code == 403
    pages = [client.get(path, headers=headers, params={"page": i, "limit": 1}).json() for i in (1, 2, 3)]
    assert all((p["total"], p["pages"], p["limit"], p["database_id"]) == (2, 2, 1, "A") for p in pages)
    assert [r["serial_no"] for p in pages for r in p["items"]] == ["LOST", "AB-17"]
    assert not pages[-1]["items"]
    assert "employee_email" not in pages[1]["items"][0]

    def computers(**kwargs):
        return [dict(database_id="A", branch_no=row["branch_no"], assignment_source="sql",
                     hostname=f"pc-{row['item_id']}") for row in queries.list_pc_cards_for_binding(kwargs["db_id_selected"])]

    monkeypatch.setattr(inventory, "_collect_scoped_computer_records", computers)
    path = f"{BASE}/A:1/computers"
    assert client.get(path, headers=_as(COLLEAGUE)).status_code == 403
    result = client.get(path, headers=headers)
    assert result.status_code == 200
    assert {row["hostname"] for row in result.json()["items"]} == {"pc-1", "pc-4"}
    assert client.get(path + "/00:11:22:33:44:55", headers=headers).status_code == 404
