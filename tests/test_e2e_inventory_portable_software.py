"""Portable versions survive ingest and heartbeat, but are not installations for deployment."""
import secrets
import time

from fastapi.testclient import TestClient

from backend.api import deps
from backend.api.v1 import inventory
from backend.appdb.inventory_store import AppInventoryStore
from backend.config import config
from backend.main import app
from backend.models.auth import User


def test_portable_versions_in_computer_detail_and_scoped_search(prebuilt_app_db, monkeypatch):
    url = f"sqlite:///{prebuilt_app_db.as_posix()}"
    key = secrets.token_urlsafe(24)
    monkeypatch.setenv("ITINV_AGENT_API_KEYS", key)
    monkeypatch.setattr(config.app_db, "database_url", url)
    monkeypatch.setattr(inventory, "_get_database_name_map", lambda: {"DB1": "Visible", "DB2": "Other"})
    monkeypatch.setattr(inventory, "_get_available_db_ids", lambda: ["DB1", "DB2"])
    monkeypatch.setattr(inventory.user_db_selection_service, "get_assigned_database", lambda _: None)
    monkeypatch.setattr(inventory.it_object_branch_scope, "owned_branch_nos_any", lambda _: False)
    monkeypatch.setattr(inventory, "_resolve_network_link", lambda conn, mac_address, ip_list: None)
    api = "/api/v1/inventory"
    headers = {"X-API-Key": key}
    client = TestClient(app, base_url="https://testserver")
    assert client.get(api + "/computers/software/search", params={"q": "Writer"}).status_code in (401, 403)
    monkeypatch.setitem(app.dependency_overrides, deps.get_current_user, lambda: User(
        id=7, username="portable-tester", role="viewer", is_active=True, permissions=["computers.read"]))
    monkeypatch.setitem(app.dependency_overrides, deps.get_current_database_id, lambda: "DB1")
    store = AppInventoryStore(database_url=url)
    now = int(time.time()) - 1000
    for suffix, db in [(1, "DB1"), (2, "DB2")]:
        identity = {"hostname": f"FIXTURE-{suffix}", "mac_address": f"AA-BB-CC-00-00-0{suffix}"}
        payload = {**identity, "timestamp": now, "software_inventory": {
            "collected_at": now, "items": [{"display_name": "Writer", "display_version": "2.0"}],
            "portable": {"truncated": False, "items": [
                {"display_name": "Writer", "display_version": "3.2", "publisher": "Fixture"},
                {"display_name": "Writer Beta", "display_version": "", "publisher": "Fixture"},
            ]}}}
        assert client.post(api, headers=headers, json=payload).json()["success"]
        assert store.bind_sql_context_row(**identity, db_id=db, context={
            "inv_no": f"INV-{suffix}", "branch_no": "101", "branch_name": "Fixture"})
        assert client.post(api, headers=headers, json={
            **identity, "timestamp": now + 900, "report_type": "heartbeat"}).json()["success"]

    detail = client.get(api + "/computers/AA-BB-CC-00-00-01").json()
    assert detail["software_inventory"]["portable"]["items"][0]["display_version"] == "3.2"
    found = client.get(api + "/computers/software/search", params={"q": "Writer"}).json()["items"]
    assert {r["hostname"] for r in found} == {"FIXTURE-1"}
    assert {(r["version"], r["scope"]) for r in found} == {("2.0", ""), ("3.2", "portable"), ("", "portable")}
    older = client.get(api + "/computers/software/search", params={"q": "Writer", "version_below": "3.0"}).json()
    assert [r["version"] for r in older["items"]] == ["2.0"]
    presence = client.get(api + "/computers/software/presence", params={"q": "Writer"}).json()
    assert [r["installed_version"] for r in presence["items"]] == ["2.0"]
