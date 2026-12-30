"""Inventory fleet diagnostics and refresh through isolated HTTP and SQLite."""
from __future__ import annotations

import asyncio
import dataclasses
import json
import queue
import secrets
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend import inventory_runtime
from backend.ai_chat.tools import computers
from backend.ai_chat.tools.context import AiToolExecutionContext
from backend.api import deps
from backend.api.v1 import inventory
from backend.appdb.inventory_control import read_control, update_control
from backend.appdb import agent_api_keys, inventory_assignment
from backend.appdb.db import get_app_engine
from backend.appdb.inventory_store import AppInventoryStore
from backend.config import config
from backend.main import app
from backend.models.auth import User
from backend.services import inventory_refresh, inventory_tasks
from inventory_server import app as queue_app
from inventory_server import refresh_socket
from inventory_server.database import InventoryQueueStore
from inventory_server.worker import InventoryWorker

API = "/api/v1/inventory"


@pytest.fixture
def fleet(prebuilt_app_db, tmp_path, monkeypatch):
    url = f"sqlite:///{prebuilt_app_db.as_posix()}"
    key = secrets.token_urlsafe(24)
    monkeypatch.setenv("ITINV_AGENT_API_KEYS", key)
    monkeypatch.setenv("ITINV_AGENT_API_KEY", "")
    monkeypatch.setenv("INVENTORY_AGENT_API_KEYS", "")
    monkeypatch.setenv("IT_OBJECTS_DB_ID", "DB1")
    monkeypatch.setattr(config.app_db, "database_url", url)
    monkeypatch.setattr(inventory, "_get_database_name_map", lambda: {"DB1": "Visible", "DB2": "Other"})
    monkeypatch.setattr(inventory, "_get_available_db_ids", lambda: ["DB1", "DB2"])
    monkeypatch.setattr(inventory.user_db_selection_service, "get_assigned_database", lambda _: None)
    monkeypatch.setattr(inventory.it_object_branch_scope, "owned_branch_nos_any", lambda _: False)
    monkeypatch.setattr(inventory, "_open_network_lookup_connection", lambda: None)
    monkeypatch.setattr(inventory, "_resolve_network_link", lambda conn, mac_address, ip_list: None)
    monkeypatch.setattr(inventory, "_enrich_monitors_with_inventory", lambda rows, *args, **kwargs: rows)
    permissions = ["computers.read", "computers.manage"]
    user = User(id=7, username="fleet-tester", role="viewer", is_active=True,
                use_custom_permissions=True, custom_permissions=permissions, permissions=permissions)
    monkeypatch.setitem(app.dependency_overrides, deps.get_current_user, lambda: user)
    monkeypatch.setitem(app.dependency_overrides, deps.get_current_database_id, lambda: "DB1")
    store = AppInventoryStore(database_url=url)
    client = TestClient(app, base_url="https://testserver")
    headers = {"X-API-Key": key}
    now = int(time.time())

    def add(number, db, *, software=None, serial="MONITOR-A1", supported=True, branch="Fixture", version="1.4.31"):
        mac = f"AA-BB-CC-00-00-{number:02X}"
        host = f"FLEET-{number}"
        report = {
            "hostname": host, "mac_address": mac, "timestamp": now - 120,
            "report_type": "full_snapshot", "monitors": [{"serial_number": serial}],
            "agent_runtime": {"agent_version": version, "inventory_refresh_supported": supported},
            "hardware_passport": {"board": "Fixture board", "battery_health_percent": 55},
            "ops_health": {"system_drive_free_gb": 3, "system_drive_percent": 99},
            "ram_used_percent": 70, "resource_history": [{"at": 1, "ram_pct": 100}],
            "last_inventory_refresh_id": "f" * 32,
        }
        if software is not None:
            report["software_inventory"] = software
        response = client.post(API, json=report, headers=headers)
        assert response.status_code == 200 and response.json()["success"]
        assert store.bind_sql_context_row(mac_address=mac, hostname=host, db_id=db, context={
            "inv_no": f"INV-{number}", "branch_no": "101", "branch_name": branch,
        })
        return mac, host

    yield SimpleNamespace(url=url, key=key, headers=headers, now=now, store=store, client=client,
                          user=user, permissions=permissions, add=add, tmp_path=tmp_path, monkeypatch=monkeypatch)
    client.close()


def test_account_policy_report_visibility_filters_and_lifecycle(fleet):
    mac, host = fleet.add(1, "DB1")
    other, hidden = fleet.add(2, "DB2")
    fleet.add(3, "DB1")
    report = {
        "hostname": host, "mac_address": mac, "timestamp": fleet.now - 60, "report_type": "full_snapshot",
        "windows_accounts": {"partial": True, "items": [
            {"name": "policy-fixture", "kind": "local", "enabled": True, "direct_admin": True,
             "password_required": False, "password_expires": False,
             "password_last_set": fleet.now - 181 * 86400, "unexpected": "not-for-storage"},
            {"name": "ORG\\profile", "kind": "domain"},
        ]},
    }
    for payload in [report, dict(report, hostname=hidden, mac_address=other)]:
        assert fleet.client.post(API, json=payload, headers=fleet.headers).status_code == 200
    detail = f"{API}/computers/{mac}"
    assert "not-for-storage" not in json.dumps(fleet.store.get_host(mac))
    heartbeat = dict(report, timestamp=fleet.now - 40, report_type="heartbeat", windows_accounts={"items": []})
    assert fleet.client.post(API, json=heartbeat, headers=fleet.headers).status_code == 200
    accounts = fleet.client.get(detail, params={"section": "security"}).json()["windows_accounts"]
    assert accounts["partial"] and accounts["items"][0]["password_required"] is False
    assert accounts["items"][1].get("password_required") is None
    native = {"mobile_safe": True, "include_windows_accounts": True}
    plain = fleet.client.get(detail, params={"section": "security", "mobile_safe": True}).json()
    assert "windows_accounts" not in plain and "windows_accounts_skipped" not in plain
    opted = fleet.client.get(detail, params={"section": "security", **native}).json()
    assert opted["windows_accounts"]["items"][0]["name"] == "policy-fixture"
    assert opted["windows_accounts"]["items"][0]["password_required"] is False
    assert "not-for-storage" not in json.dumps(opted)
    assert "agent_runtime" not in opted
    assert fleet.client.get(detail, params=native).json()["windows_accounts"] == opted["windows_accounts"]
    assert "windows_accounts" not in fleet.client.get(detail, params={"section": "files", **native}).json()
    listing = fleet.client.get(f"{API}/computers/search", params={**workspace_params(quick="account_optional"), "mobile_safe": True}).json()
    assert listing["total"] == 1 and listing["items"][0]["hostname"] == host
    assert "windows_accounts" not in json.dumps(listing)
    assert "windows_accounts" not in fleet.client.get(detail, params={"section": "files"}).json()
    assert fleet.client.get(f"{API}/computers/{other}", params={"section": "security"}).status_code == 404
    summary = f"{API}/computers/summary"
    search = f"{API}/computers/search"
    counts = fleet.client.get(summary, params=workspace_params()).json()["counts"]
    for key in ("account_optional", "account_admin_optional", "account_old", "account_never_expires"):
        assert counts[key] == 1
        result = fleet.client.get(search, params=workspace_params(quick=key)).json()
        assert result["total"] == 1 and result["items"][0]["hostname"] == host
        assert "policy-fixture" not in json.dumps(result)
    fleet.user.permissions = fleet.user.custom_permissions = ["computers.read"]
    for section in ("full", "security"):
        assert "windows_accounts" not in fleet.client.get(detail, params={"section": section}).json()
    assert "windows_accounts" not in fleet.client.get(detail, params={"section": "security", **native}).json()
    assert "windows_accounts" not in fleet.client.get(detail, params=native).json()
    assert "account_optional" not in fleet.client.get(summary, params=workspace_params()).json()["counts"]
    assert fleet.client.get(search, params=workspace_params(quick="account_optional")).status_code == 403
    fleet.user.permissions = fleet.user.custom_permissions = ["computers.read", "computers.manage"]
    report["timestamp"] = fleet.now - 20
    report["windows_accounts"]["items"][0]["enabled"] = False
    assert fleet.client.post(API, json=report, headers=fleet.headers).status_code == 200
    assert not any(k.startswith("account_") for k in fleet.client.get(summary, params=workspace_params()).json()["counts"])
    report.pop("windows_accounts")
    report["timestamp"] = fleet.now
    assert fleet.client.post(API, json=report, headers=fleet.headers).status_code == 200
    assert "windows_accounts" not in fleet.client.get(detail).json()


def test_all_accounts_policy_history_is_bounded_private_and_replaced_by_legacy_snapshot(fleet):
    mac, host = fleet.add(1, "DB1")
    at = fleet.now - 300
    report = {
        "hostname": host, "mac_address": mac, "timestamp": fleet.now - 90, "report_type": "full_snapshot",
        "windows_accounts": {
            "policy": {"min_length": 0, "complexity": True, "auto_logon": True, "domain_joined": False,
                       "security_log": "read", "laps_log": "unavailable", "raw_event": "not-for-storage",
                       "password_changes": [{"at": at, "fields": ["MinPasswordLength"]}]},
            "items": [
                {"name": "person", "kind": "local", "enabled": True, "locked": True, "password_required": True,
                 "last_logon_at": at, "account_changes": [at], "may_change_password": False, "sid": "not-for-storage"},
                {"name": "disabled", "kind": "local", "enabled": False, "password_required": False},
                {"name": "ORG\\person", "kind": "domain", "profile_used_at": at},
            ],
        },
    }
    detail = f"{API}/computers/{mac}"
    search = f"{API}/computers/search"
    assert fleet.client.post(API, json=report, headers=fleet.headers).status_code == 200
    assert "not-for-storage" not in json.dumps(fleet.store.get_host(mac))
    heartbeat = dict(report, timestamp=fleet.now - 80, report_type="heartbeat", windows_accounts={"items": []})
    assert fleet.client.post(API, json=heartbeat, headers=fleet.headers).status_code == 200
    data = fleet.client.get(detail, params={"section": "security"}).json()["windows_accounts"]
    assert data["policy"]["min_length"] == 0 and data["policy"]["password_changes"][0]["at"] == at
    assert len(data["items"]) == 3 and data["items"][2]["profile_used_at"] == at
    assert data["items"][0]["account_changes"] == [at] and data["items"][0]["may_change_password"] is False
    filters = ("account_locked", "account_auto_logon", "account_no_date")
    for key in filters:
        assert fleet.client.get(search, params=workspace_params(quick=key)).json()["total"] == 1
    assert fleet.client.get(search, params=workspace_params(quick="account_optional")).json()["total"] == 0
    fleet.user.permissions = fleet.user.custom_permissions = ["computers.read"]
    assert "windows_accounts" not in fleet.client.get(detail, params={"section": "security"}).json()
    for key in filters:
        assert fleet.client.get(search, params=workspace_params(quick=key)).status_code == 403
    fleet.user.permissions = fleet.user.custom_permissions = ["computers.read", "computers.manage"]
    policy = report["windows_accounts"]["policy"]
    for invalid in ({"min_length": True}, {"password_changes": [{"at": at, "fields": ["raw"]}]},
                    {"password_changes": policy["password_changes"] * 11}):
        bad = dict(report, windows_accounts={"items": [], "policy": invalid})
        assert fleet.client.post(API, json=bad, headers=fleet.headers).status_code == 422
    legacy = dict(report, timestamp=fleet.now - 20, windows_accounts={"items": [
        {"name": "person", "kind": "local", "enabled": True, "password_required": True, "password_last_set": at},
    ]})
    assert fleet.client.post(API, json=legacy, headers=fleet.headers).status_code == 200
    assert not fleet.client.get(detail, params={"section": "security"}).json()["windows_accounts"].get("policy")
    for key in filters:
        assert fleet.client.get(search, params=workspace_params(quick=key)).json()["total"] == 0


def test_rollout_planning_uses_visible_branches_and_reports_truncation(fleet):
    fleet.add(1, "DB1", version="1.4.26", branch="North")
    fleet.add(2, "DB2", version="1.4.26", branch="Hidden")
    fleet.add(3, "DB1", version="1.4.29", branch="South")
    fleet.add(4, "DB1", version="1.4.31", branch="North")
    fleet.add(5, "DB1", version="1.4.30", branch="North")
    url = f"{API}/computers/fleet/health"
    plan = fleet.client.get(url).json()["rollout"]
    assert plan["channels"] == {"migration": 1, "upgrade": 2, "current": 1}
    assert {(row["hostname"], row["branch_name"]) for row in plan["items"]} == {("FLEET-1", "North"), ("FLEET-3", "South"), ("FLEET-5", "North")}
    assert all("disk" in row["holds"] for row in plan["items"])
    short = fleet.client.get(url, params={"limit": 1}).json()["rollout"]
    assert short["total"] == 3 and short["truncated"] and len(short["items"]) == 1


def test_inventory_identity_cannot_claim_another_mac(fleet):
    identity = "0123456789ab4cde8f0123456789abcd"
    report = {
        "hostname": "IDENTITY-PC",
        "mac_address": "AA-BB-CC-00-00-01",
        "system_serial": "SERIAL-123",
        "timestamp": fleet.now - 50,
        "report_type": "full_snapshot",
        "agent_runtime": {
            "inventory_agent_id": identity,
            "inventory_hardware_hash": "a" * 64,
            "observed_mac_address": "AA-BB-CC-00-00-01",
        },
    }
    assert fleet.client.post(API, json=report, headers=fleet.headers).status_code == 200
    conflict = {**report, "mac_address": "AA-BB-CC-00-00-02", "timestamp": fleet.now - 49}
    assert fleet.client.post(API, json=conflict, headers=fleet.headers).status_code == 409
    assert fleet.store.get_host("AA-BB-CC-00-00-02") is None


def test_identity_adoption_nic_change_rename_and_conflicts(fleet):
    mac = "AA-BB-CC-00-00-31"
    uid = "0123456789ab4cde8f0123456789abcd"
    runtime = {"inventory_agent_id": uid, "inventory_hardware_hash": "a" * 64,
               "observed_mac_address": mac}
    legacy = {"hostname": "IDENTITY-PC", "mac_address": mac, "system_serial": "SERIAL-123",
              "agent_runtime": {"agent_version": "1.4.26"},
              "report_type": "full_snapshot", "timestamp": fleet.now - 50}
    assert fleet.client.post(API, headers=fleet.headers, json=legacy).status_code == 200
    missing_serial = {**legacy, "timestamp": fleet.now - 49, "system_serial": "Unknown", "agent_runtime": runtime}
    assert fleet.client.post(API, headers=fleet.headers, json=missing_serial).status_code == 409
    enrolled = {**legacy, "timestamp": fleet.now - 48, "agent_runtime": runtime}
    assert fleet.client.post(API, headers=fleet.headers, json=enrolled).status_code == 200
    heartbeat = {"hostname": "IDENTITY-PC", "mac_address": mac, "report_type": "heartbeat",
                 "timestamp": fleet.now - 47, "agent_runtime": {**runtime, "observed_mac_address": "02-11-22-33-44-55"}}
    assert fleet.client.post(API, headers=fleet.headers, json=heartbeat).status_code == 200
    host = AppInventoryStore(database_url=fleet.url).get_host(mac)
    assert host["inventory_identity"]["id"] == uid
    assert host["agent_runtime"]["observed_mac_address"] == "02-11-22-33-44-55"
    renamed = {**enrolled, "hostname": "IDENTITY-RENAMED", "timestamp": fleet.now - 40}
    assert fleet.client.post(API, headers=fleet.headers, json=renamed).status_code == 200
    retry = fleet.client.post(API, headers=fleet.headers, json=renamed)
    assert retry.status_code == 200 and retry.json()["stale_ignored"]
    host = AppInventoryStore(database_url=fleet.url).get_host(mac)
    assert host["inventory_identity"]["renames"] == [{"from": "IDENTITY-PC", "to": "IDENTITY-RENAMED", "at": fleet.now - 40}]
    stale = {**enrolled, "timestamp": fleet.now - 41}
    assert fleet.client.post(API, headers=fleet.headers, json=stale).json()["stale_ignored"]
    base = {**renamed, "timestamp": fleet.now - 30}
    conflicts = [
        {**base, "agent_runtime": {**runtime, "inventory_agent_id": "11111111111141118111111111111111"}},
        {**base, "agent_runtime": {**runtime, "inventory_hardware_hash": "b" * 64}},
        {**base, "system_serial": "OTHER-456"},
        {**base, "agent_runtime": {}},
        {**base, "agent_runtime": {**runtime, "inventory_agent_id": "bad"}},
        {**base, "agent_runtime": {**runtime, "observed_mac_address": {"mac": mac}}},
        {**base, "mac_address": "AA-BB-CC-00- 00-31"},
    ]
    for conflict in conflicts:
        assert fleet.client.post(API, headers=fleet.headers, json=conflict).status_code == 409
    host = AppInventoryStore(database_url=fleet.url).get_host(mac)
    assert host["hostname"] == "IDENTITY-RENAMED" and host["inventory_identity"]["id"] == uid
    assert len(host["inventory_identity"]["renames"]) == 1


def test_identity_rename_requires_hardware_or_matching_known_serial(fleet):
    report = {"hostname": "UNKNOWN-HARDWARE", "mac_address": "AA-BB-CC-00-00-32",
              "system_serial": "123456789", "report_type": "full_snapshot", "timestamp": fleet.now - 40,
              "agent_runtime": {"inventory_agent_id": "11111111111141118111111111111111"}}
    assert fleet.client.post(API, headers=fleet.headers, json=report).status_code == 200
    renamed = {**report, "hostname": "RENAMED", "timestamp": fleet.now - 39}
    assert fleet.client.post(API, headers=fleet.headers, json=renamed).status_code == 409
    assert fleet.store.get_host(report["mac_address"])["hostname"] == "UNKNOWN-HARDWARE"
    known = {**report, "hostname": "KNOWN-HARDWARE", "mac_address": "AA-BB-CC-00-00-33",
             "system_serial": "SERIAL-789",
             "agent_runtime": {"inventory_agent_id": "22222222222242228222222222222222"}}
    assert fleet.client.post(API, headers=fleet.headers, json=known).status_code == 200
    assert fleet.client.post(API, headers=fleet.headers, json={**known, "hostname": "RENAMED", "timestamp": fleet.now - 38}).status_code == 200


def test_queue_rejects_cloned_identity_before_enqueue_and_worker_rechecks(fleet):
    uid = "0123456789ab4cde8f0123456789abcd"
    report = {"hostname": "IDENTITY-PC", "mac_address": "AA-BB-CC-00-00-41",
              "system_serial": "SERIAL-123", "report_type": "full_snapshot", "timestamp": fleet.now - 20,
              "agent_runtime": {"inventory_agent_id": uid, "inventory_hardware_hash": "a" * 64}}
    assert fleet.client.post(API, headers=fleet.headers, json=report).status_code == 200
    conflict = {**report, "mac_address": "AA-BB-CC-00-00-42", "timestamp": fleet.now - 19}
    queue = InventoryQueueStore(db_path=fleet.tmp_path / "identity-queue.sqlite3")
    fleet.monkeypatch.setattr(queue_app, "store", queue)
    fleet.monkeypatch.setattr(queue_app, "config", dataclasses.replace(queue_app.config, api_keys=(fleet.key,)))
    fleet.monkeypatch.setattr(queue_app, "ensure_worker_alive", lambda: None)
    client = TestClient(queue_app.app, base_url="https://testserver")
    try:
        response = client.post(API, headers=fleet.headers, json=conflict)
        assert response.status_code == 409 and "inventory_refresh_id" not in response.json()
        lost_id = {**report, "report_type": "heartbeat", "timestamp": fleet.now - 18,
                   "agent_runtime": {"agent_version": "1.4.30", "inventory_refresh_supported": True}}
        response = client.post(API, headers=fleet.headers, json=lost_id)
        assert response.status_code == 409 and "inventory_refresh_id" not in response.json()
        assert queue.queue_stats()["queue_depth"] == 0
        legacy = {**report, "hostname": "LEGACY-PC", "mac_address": "AA-BB-CC-00-00-43",
                  "agent_runtime": {"agent_version": "1.4.30"}, "timestamp": fleet.now - 17}
        response = client.post(API, headers=fleet.headers, json=legacy)
        assert response.status_code == 200 and response.json()["queued"]
    finally:
        client.close()
    worker = InventoryWorker(store=queue, config=queue_app.config, stop_event=threading.Event())
    worker._handle_item(queue.claim_next_batch(limit=1)[0])
    assert queue.queue_stats()["queue_depth"] == 0
    assert fleet.store.get_host(legacy["mac_address"])["hostname"] == "LEGACY-PC"
    queue.enqueue(conflict, inventory_runtime.build_inventory_dedupe_key(conflict))
    worker._handle_item(queue.claim_next_batch(limit=1)[0])
    assert queue.queue_stats()["dead_letter_count"] == 1
    assert fleet.store.get_host(conflict["mac_address"]) is None
    assert "inventory_refresh_id" not in inventory_runtime.inventory_refresh_ack(lost_id)


def test_legacy_queue_survives_precheck_outage_without_refresh_ack(fleet):
    queue = InventoryQueueStore(db_path=fleet.tmp_path / "outage-queue.sqlite3")
    fleet.monkeypatch.setattr(queue_app, "store", queue)
    fleet.monkeypatch.setattr(queue_app, "config", dataclasses.replace(queue_app.config, api_keys=(fleet.key,)))
    fleet.monkeypatch.setattr(queue_app, "ensure_worker_alive", lambda: None)

    def unavailable():
        raise RuntimeError("fixture database outage")

    fleet.monkeypatch.setattr(inventory_runtime, "_get_inventory_app_store", unavailable)
    fleet.monkeypatch.setattr(inventory_runtime, "inventory_refresh_ack", lambda _: {"inventory_refresh_id": "fixture"})
    report = {"hostname": "LEGACY-PC", "mac_address": "AA-BB-CC-00-00-44",
              "report_type": "heartbeat", "timestamp": fleet.now - 10,
              "agent_runtime": {"agent_version": "1.4.30", "inventory_refresh_supported": True}}
    client = TestClient(queue_app.app, base_url="https://testserver")
    try:
        response = client.post(API, headers=fleet.headers, json=report)
    finally:
        client.close()
    assert response.status_code == 200 and response.json()["queued"]
    assert "inventory_refresh_id" not in response.json()
    assert queue.queue_stats()["queue_depth"] == 1


def test_claimed_identity_does_not_weaken_key_binding(fleet):
    report = {"hostname": "IDENTITY-PC", "mac_address": "AA-BB-CC-00-00-51",
              "report_type": "full_snapshot", "timestamp": fleet.now - 10,
              "agent_runtime": {"inventory_agent_id": "0123456789ab4cde8f0123456789abcd"}}
    seed = {**report, "hostname": "OTHER-PC", "agent_runtime": {}, "timestamp": fleet.now - 20}
    assert fleet.client.post(API, headers=fleet.headers, json=seed).status_code == 200
    bound_key = secrets.token_urlsafe(24)
    fleet.monkeypatch.setenv("INVENTORY_AGENT_API_KEYS", f"IDENTITY-PC={bound_key}")
    bound_headers = {"X-API-Key": bound_key}
    assert fleet.client.post(API, headers=bound_headers, json=report).status_code == 403
    assert fleet.client.post(API, headers=bound_headers, json={**report, "hostname": "OTHER-PC"}).status_code == 401
    assert fleet.client.post(API, headers={"X-API-Key": "invalid-fixture-key"}, json=report).status_code == 401


def test_inventory_fleet_diagnostics_scope_history_and_compliance(fleet):
    installed = {"collected_at": fleet.now - 50, "items": [{"display_name": "Writer", "display_version": "2.0"}],
                 "portable": {"items": [{"display_name": "Writer", "display_version": "4.0"}]}}
    portable_only = {"collected_at": fleet.now - 50, "items": [],
                     "portable": {"items": [{"display_name": "Writer", "display_version": "4.0"}]}}
    mac, _ = fleet.add(1, "DB1", software=installed)
    fleet.add(2, "DB2", software={"items": [{"display_name": "Writer", "display_version": "9.0"}]})
    fleet.add(3, "DB1", software=portable_only)
    fleet.add(4, "DB1", serial="MONITOR-B2", version="1.4.26")
    fleet.add(5, "DB1", serial="MONITOR-C3",
              software={"items": [{"display_name": "Writer", "display_version": "unknown"}]})
    detail = fleet.client.get(f"{API}/computers/{mac}").json()
    assert detail["hardware_passport"]["board"] == "Fixture board"
    assert {row["code"] for row in detail["diagnostics"]["issues"]} >= {"disk_critical", "battery_wear"}
    assert "last_inventory_refresh_id" not in detail
    assert all(point["at"] != 1 for point in detail["resource_history"])
    assert "it_object_ref" not in detail
    fleet.permissions.append("it_objects.read")
    fleet.user.permissions.append("it_objects.read")
    fleet.user.custom_permissions.append("it_objects.read")
    assert fleet.client.get(f"{API}/computers/{mac}").json()["it_object_ref"] == "DB1:101"
    mobile = fleet.client.get(f"{API}/computers/{mac}", params={"mobile_safe": "true"}).json()
    assert "hardware_passport" not in mobile and "diagnostics" not in mobile and "it_object_ref" not in mobile
    listing = fleet.client.get(f"{API}/computers").json()
    assert listing and all("resource_history" not in row for row in listing)

    result = fleet.client.get(f"{API}/computers/fleet/health").json()
    assert result["computers_total"] == 4
    assert result["issue_counts"]["monitor_shared"] == 2
    assert result["issue_counts"]["disk_critical"] == 4
    assert "disk_critical" in result["issue_catalog"]
    assert {row["hostname"] for row in result["problems"] if "old_version" in row["issues"]} == {"FLEET-4"}
    assert all("no_egress" not in row["issues"] for row in result["problems"])
    compliance = fleet.client.get(f"{API}/computers/software/compliance", params={"q": "Writer", "minimum": "3.0"}).json()
    assert compliance["total"] == 4
    assert compliance["counts"] == {"outdated": 1, "missing": 1, "unknown": 1, "unverified": 1}
    by_host = {row["hostname"]: row for row in compliance["items"]}
    assert by_host["FLEET-1"]["portable"] is True and by_host["FLEET-3"]["portable"] is True
    assert fleet.client.get(f"{API}/computers/software/compliance", params={"q": "Writer", "minimum": "3.0", "branch": "Fix"}).json()["total"] == 0
    assert fleet.client.get(f"{API}/computers/software/compliance", params={"q": " ", "minimum": "3"}).status_code == 400
    assert fleet.client.get(f"{API}/computers/software/compliance", params={"q": "Writer", "minimum": ">=3"}).status_code == 422

    context = AiToolExecutionContext(
        bot_id="fixture", bot_title="fixture", conversation_id="fixture", run_id="fixture", user_id=7,
        user_payload={"id": 7, "username": "fleet-tester", "role": "viewer", "use_custom_permissions": True,
                      "custom_permissions": ["computers.read"], "permissions": ["computers.read"]},
        effective_database_id="DB1", enabled_tools=[], tool_settings={"multi_db_mode": "single", "allowed_databases": []},
    )
    result = computers.ComputersGetTool().execute(context=context, args=computers.ComputersGetArgs(mac_address=mac))
    assert result.ok and "disk_critical" in {item["code"] for item in result.data["diagnostics"]["issues"]}
    assert not computers.ComputersGetTool().execute(
        context=context, args=computers.ComputersGetArgs(mac_address="AA-BB-CC-00-00-02")
    ).ok


def test_inventory_refresh_acl_capabilities_and_hidden_hosts(fleet):
    mac, _ = fleet.add(1, "DB1")
    other, _ = fleet.add(2, "DB2")
    old, _ = fleet.add(3, "DB1", supported=False)
    hidden, _ = fleet.add(4, "DB1")
    fleet.store.set_host_hidden(hidden, hidden=True)
    assert fleet.client.post(f"{API}/computers/{other}/refresh").status_code == 404
    assert fleet.client.post(f"{API}/computers/{hidden}/refresh").status_code == 404
    assert fleet.client.post(f"{API}/computers/{old}/refresh").status_code == 409
    fleet.user.permissions = ["computers.read"]
    fleet.user.custom_permissions = ["computers.read"]
    assert fleet.client.post(f"{API}/computers/{mac}/refresh").status_code == 403
    assert fleet.client.get(f"{API}/computers/{mac}", params={"refresh_progress": True}).status_code == 403
    fleet.user.permissions = ["computers.manage"]
    fleet.user.custom_permissions = ["computers.manage"]
    assert fleet.client.post(f"{API}/computers/{mac}/refresh").status_code == 403
    assert fleet.client.get(f"{API}/computers/software/compliance", params={"q": "Writer", "minimum": "3"}).status_code == 403
    fleet.user.permissions = ["computers.read", "computers.manage"]
    fleet.user.custom_permissions = ["computers.read", "computers.manage"]
    fleet.monkeypatch.setattr(inventory, "_get_inventory_app_store", lambda: None)
    assert fleet.client.post(f"{API}/computers/{mac}/refresh").status_code == 503


def test_inventory_shared_monitors_do_not_include_other_databases(fleet):
    fleet.add(1, "DB1")
    fleet.add(2, "DB2")
    result = fleet.client.get(f"{API}/computers/fleet/health").json()
    assert result["computers_total"] == 1
    assert result["issue_counts"]["monitor_shared"] == 0


def test_inventory_refresh_ack_queue_completion_and_expiry(fleet):
    mac, name = fleet.add(1, "DB1")
    url = f"{API}/computers/{mac}/refresh"
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(lambda _: fleet.client.post(url), range(2)))
    assert [response.status_code for response in responses] == [202, 202]
    token = responses[0].json()["id"]
    assert responses[1].json()["id"] == token
    assert len(token) == 32 and token == token.lower()
    heartbeat = {"hostname": name, "mac_address": mac, "report_type": "heartbeat", "timestamp": fleet.now,
                 "agent_runtime": {"inventory_refresh_supported": True, "agent_version": "1.4.30"}}
    assert fleet.client.post(API, headers=fleet.headers, json=heartbeat).json()["inventory_refresh_id"] == token
    unsupported = {**heartbeat, "agent_runtime": {"agent_version": "1.4.28"}}
    assert "inventory_refresh_id" not in fleet.client.post(API, headers=fleet.headers, json=unsupported).json()
    wrong = {**heartbeat, "hostname": "OTHER", "timestamp": fleet.now + 1}
    assert "inventory_refresh_id" not in fleet.client.post(API, headers=fleet.headers, json=wrong).json()
    wrong_host = {**heartbeat, "mac_address": "AA-BB-CC-00-00-99"}
    assert "inventory_refresh_id" not in fleet.client.post(API, headers=fleet.headers, json=wrong_host).json()

    queue = InventoryQueueStore(db_path=fleet.tmp_path / "queue.sqlite3")
    fleet.monkeypatch.setattr(queue_app, "store", queue)
    fleet.monkeypatch.setattr(queue_app, "config", dataclasses.replace(queue_app.config, api_keys=(fleet.key,)))
    fleet.monkeypatch.setattr(queue_app, "ensure_worker_alive", lambda: None)
    queued_client = TestClient(queue_app.app, base_url="https://testserver")
    queued = queued_client.post(API, headers=fleet.headers, json=heartbeat)
    assert queued.status_code == 200 and queued.json()["queued"]
    assert queued.json()["inventory_refresh_id"] == token
    assert not read_control(fleet.url, mac)["refresh"].get("completed_at")

    wrong_name = {**heartbeat, "hostname": "OTHER", "report_type": "full_snapshot", "timestamp": fleet.now + 2,
                  "agent_runtime": {"inventory_refresh_supported": True, "inventory_refresh_id": token}}
    assert fleet.client.post(API, headers=fleet.headers, json=wrong_name).json()["success"]
    assert "last_inventory_refresh_id" not in fleet.store.get_host(mac)
    stale = {**heartbeat, "report_type": "full_snapshot", "timestamp": fleet.now + 2,
             "agent_runtime": {"inventory_refresh_supported": True, "inventory_refresh_id": "a" * 32}}
    assert fleet.client.post(API, headers=fleet.headers, json=stale).json()["success"]
    assert "last_inventory_refresh_id" not in fleet.store.get_host(mac)
    assert "inventory_refresh_id" in fleet.client.post(API, headers=fleet.headers, json={**heartbeat, "timestamp": fleet.now + 3}).json()
    ready = {**stale, "timestamp": fleet.now + 4,
             "agent_runtime": {"inventory_refresh_supported": True, "inventory_refresh_id": token}}
    assert fleet.client.post(API, headers=fleet.headers, json=ready).json()["success"]
    assert fleet.store.get_host(mac)["last_inventory_refresh_id"] == token
    assert read_control(fleet.url, mac)["refresh"]["completed_at"]
    assert fleet.client.post(API, headers=fleet.headers, json={**stale, "timestamp": fleet.now + 5}).json()["success"]
    assert fleet.store.get_host(mac)["last_inventory_refresh_id"] == token
    after = {**heartbeat, "timestamp": fleet.now + 5}
    assert "inventory_refresh_id" not in fleet.client.post(API, headers=fleet.headers, json=after).json()
    assert fleet.store.get_host(mac)["last_inventory_refresh_id"] == token
    assert fleet.client.post(url).json()["id"] == token

    def age(state):
        state["refresh"]["requested_at"] = fleet.now - 121
    update_control(fleet.url, mac, age)
    new_token = fleet.client.post(url).json()["id"]
    assert new_token != token
    original_pending = inventory_refresh.pending_token
    def expire_after_check(store, payload):
        pending = original_pending(store, payload)
        update_control(fleet.url, mac, lambda state: state["refresh"].update(expires_at=fleet.now - 1))
        return pending
    fleet.monkeypatch.setattr(inventory_refresh, "pending_token", expire_after_check)
    racing = {**ready, "timestamp": fleet.now + 6,
              "agent_runtime": {"inventory_refresh_supported": True, "inventory_refresh_id": new_token}}
    assert fleet.client.post(API, headers=fleet.headers, json=racing).json()["success"]
    assert fleet.store.get_host(mac)["last_inventory_refresh_id"] == token
    fleet.monkeypatch.setattr(inventory_refresh, "pending_token", original_pending)
    def expire(state):
        state["refresh"]["expires_at"] = fleet.now - 1
    update_control(fleet.url, mac, expire)
    expired = {**ready, "timestamp": fleet.now + 7,
               "agent_runtime": {"inventory_refresh_supported": True, "inventory_refresh_id": new_token}}
    assert fleet.client.post(API, headers=fleet.headers, json=expired).json()["success"]
    assert fleet.store.get_host(mac)["last_inventory_refresh_id"] == token
    assert not read_control(fleet.url, mac)["refresh"].get("completed_at")
    fleet.monkeypatch.setattr(inventory_refresh, "time", SimpleNamespace(time=lambda: fleet.now + 601))
    assert "inventory_refresh_id" not in queued_client.post(API, headers=fleet.headers, json=heartbeat).json()
    fleet.monkeypatch.setattr(inventory_refresh, "read_control", lambda *args: (_ for _ in ()).throw(RuntimeError("fixture")))
    ack = queued_client.post(API, headers=fleet.headers, json=heartbeat).json()
    assert ack["success"] and "inventory_refresh_id" not in ack
    failed_control = {**ready, "timestamp": fleet.now + 8,
                      "agent_runtime": {"inventory_refresh_supported": True, "inventory_refresh_id": new_token}}
    assert fleet.client.post(API, headers=fleet.headers, json=failed_control).json()["success"]
    assert fleet.store.get_host(mac)["last_inventory_refresh_id"] == token
    queued_client.close()


def test_inventory_refresh_heartbeat_cannot_initialize_passport(fleet):
    mac = "AA-BB-CC-00-00-98"
    report = {"hostname": "HEARTBEAT-ONLY", "mac_address": mac, "report_type": "heartbeat",
              "timestamp": fleet.now, "hardware_passport": {"board": "forged"},
              "last_full_snapshot_at": fleet.now, "software_inventory": {"items": []}}
    assert fleet.client.post(API, headers=fleet.headers, json=report).json()["success"]
    stored = fleet.store.get_host(mac)
    assert stored.get("last_full_snapshot_at") is None
    assert "software_inventory" not in stored
    assert "hardware_passport" not in stored


def test_inventory_equal_timestamp_race_preserves_passport_token_and_history(fleet):
    mac, name = fleet.add(1, "DB1")
    original = fleet.store.get_host(mac)
    at = (fleet.now // 3600 + 3) * 3600
    update_control(fleet.url, mac, lambda state: state.update(refresh={
        "id": "b" * 32, "hostname": name.casefold(), "expires_at": fleet.now + 600,
    }))
    fresh = {**original, "timestamp": at, "report_type": "full_snapshot", "last_inventory_refresh_id": "b" * 32,
             "agent_runtime": {"inventory_refresh_id": "b" * 32},
             "hardware_passport": {"board": "new"},
             "last_full_snapshot_at": at, "software_inventory": {"items": [{"display_name": "Writer"}]},
             "resource_history": [{"at": at - hour * 3600, "ram_pct": 40} for hour in range(1, 201)]}
    concurrent = {**original, "timestamp": at, "report_type": "heartbeat",
                  "resource_history": [{"at": at - 3599, "ram_pct": 60}, {"at": at, "ram_pct": 50}]}
    assert fleet.store.upsert_host(fresh)
    assert fleet.store.upsert_host(concurrent)
    stored = fleet.store.get_host(mac)
    assert stored["hardware_passport"] == {"board": "new"}
    assert stored["last_full_snapshot_at"] == at
    assert stored["software_inventory"] == fresh["software_inventory"]
    assert stored["last_inventory_refresh_id"] == "b" * 32
    history = stored["resource_history"]
    assert len(history) == 192
    assert len({point["at"] // 3600 for point in history}) == 192
    assert {at - 3599, at} <= {point["at"] for point in history}
    assert at - 3600 not in {point["at"] for point in history}
    assert fleet.store.upsert_host({**concurrent, "timestamp": at + 1})
    stored = fleet.store.get_host(mac)
    assert stored["hardware_passport"] == {"board": "new"}
    assert stored["last_full_snapshot_at"] == at
    assert stored["software_inventory"] == fresh["software_inventory"]
    assert fleet.store.upsert_host({**original, "timestamp": at + 2, "report_type": "full_snapshot"})
    assert fleet.store.get_host(mac)["last_inventory_refresh_id"] == "b" * 32
    assert fleet.store.upsert_host({**concurrent, "timestamp": at + 9 * 86400, "resource_history": []})
    assert fleet.store.get_host(mac)["resource_history"] == []


@pytest.fixture
def automation(fleet):
    mac, name = fleet.add(1, "DB1")
    assignment = {"ref": "DB1:101", "owner_id": 42, "hostname": name,
                  "inventory_number": "INV-1", "branch_ref": "DB1:101"}
    current = {"assignment": assignment}
    fleet.monkeypatch.setattr(inventory_assignment, "resolve_assignment",
                              lambda url, mac_arg, db: current["assignment"])
    fleet.monkeypatch.setattr(inventory_tasks, "_reload_active_user", lambda user_id: fleet.user)
    real_schedule = inventory_tasks._schedule_delivery
    fleet.monkeypatch.setattr(inventory_tasks, "_schedule_delivery", inventory_tasks._deliver)
    path = fleet.tmp_path / "fake-hub.sqlite3"
    with sqlite3.connect(path) as conn:
        conn.execute("CREATE TABLE tasks (id TEXT PRIMARY KEY, payload TEXT NOT NULL)")

    class FakeHub:
        calls = 0
        fail_after_commit = False
        barrier = None
        create_barrier = None
        entered = None
        release = None

        def get_task(self, task_id, *, user_id, is_admin):
            assert user_id == fleet.user.id and is_admin
            with sqlite3.connect(path) as conn:
                row = conn.execute("SELECT payload FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                if self.barrier is not None:
                    self.barrier.wait(timeout=10)
                raise LookupError()
            return json.loads(row[0])

        def create_task(self, **kwargs):
            self.calls += 1
            if self.entered is not None:
                self.entered.set()
                assert self.release.wait(timeout=10)
            if self.create_barrier is not None:
                self.create_barrier.wait(timeout=10)
            task = {"id": kwargs["inventory_task_id"], **kwargs}
            with sqlite3.connect(path) as conn:
                conn.execute("INSERT INTO tasks (id, payload) VALUES (?, ?)", (task["id"], json.dumps(task)))
            if self.fail_after_commit:
                self.fail_after_commit = False
                raise RuntimeError("simulated post-commit uncertainty")
            return task

        def all_tasks(self):
            with sqlite3.connect(path) as conn:
                return [json.loads(row[0]) for row in conn.execute("SELECT payload FROM tasks")]

    hub = FakeHub()
    def fake_hub(url):
        assert url == fleet.url
        return hub
    fleet.monkeypatch.setattr(inventory_tasks, "_hub", fake_hub)
    clock = {"now": int(time.time()) + 20}
    fleet.monkeypatch.setattr(inventory_runtime, "time", SimpleNamespace(time=lambda: clock["now"]))
    fleet.monkeypatch.setattr(inventory_tasks, "time", SimpleNamespace(time=lambda: clock["now"]))

    def seed():
        at = clock["now"]
        host = fleet.store.get_host(mac)
        points = [{"at": at - 7200, "free_gb": 3, "used_pct": 99, "ram_pct": 70},
                  {"at": at - 3600, "free_gb": 3, "used_pct": 99, "ram_pct": 70},
                  {"at": at - 1, "free_gb": 3, "used_pct": 99, "ram_pct": 70}]
        assert fleet.store.upsert_host({**host, "timestamp": at - 1, "resource_history": points})

    def send(*, telemetry=True, normal=False):
        report = {"hostname": name, "mac_address": mac, "timestamp": clock["now"], "report_type": "full_snapshot"}
        if telemetry:
            report.update(
                storage=[{"name": "fixture"}],
                ops_health={"system_drive_free_gb": 40 if normal else 3,
                            "system_drive_percent": 60 if normal else 99},
                ram_used_percent=70,
            )
        response = fleet.client.post(API, headers=fleet.headers, json=report)
        assert response.status_code == 200 and response.json()["success"]
        return response

    return SimpleNamespace(fleet=fleet, mac=mac, name=name, assignment=assignment, current=current,
                           hub=hub, clock=clock, seed=seed, send=send,
                           real_schedule=real_schedule,
                           url=f"{API}/computers/{mac}/automation")


def test_inventory_automation_acl_assignment_and_validation(automation):
    case = automation
    fleet = case.fleet
    assert fleet.client.get(case.url).status_code == 403
    assert fleet.client.put(case.url, json={"enabled": True}).status_code == 403
    fleet.user.role = "admin"
    initial = fleet.client.get(case.url).json()
    assert initial == {"enabled": False, "incidents": [], "available": True}
    assert fleet.client.put(case.url, json={"enabled": "true"}).status_code == 422
    assert fleet.client.put(case.url, json={"enabled": True, "actor_id": 999}).status_code == 422
    case.current["assignment"] = None
    assert fleet.client.put(case.url, json={"enabled": True}).status_code == 409
    assert fleet.client.put(case.url, json={"enabled": False}).status_code == 200
    other, other_name = fleet.add(2, "DB2")
    case.current["assignment"] = {**case.assignment, "hostname": other_name}
    other_url = f"{API}/computers/{other}/automation"
    # Test an accessible PC outside the objects database without granting read_all.
    with fleet.monkeypatch.context() as selected:
        selected.setitem(app.dependency_overrides, deps.get_current_database_id, lambda: "DB2")
        assert fleet.client.get(f"{API}/computers/{other}").status_code == 200
        assert fleet.client.put(other_url, json={"enabled": True}).status_code == 409
    assert not read_control(fleet.url, other).get("automation")
    hidden, _ = fleet.add(3, "DB1")
    fleet.store.set_host_hidden(hidden, hidden=True)
    assert fleet.client.get(f"{API}/computers/{hidden}/automation").status_code == 404
    assert fleet.client.put(f"{API}/computers/{hidden}/automation", json={"enabled": False}).status_code == 404
    case.current["assignment"] = case.assignment
    assert fleet.client.put(case.url, json={"enabled": True}).json()["enabled"] is True
    assert fleet.client.get(case.url).json() == {"enabled": True, "incidents": [], "available": True}
    case.current["assignment"] = {**case.assignment, "owner_id": 99}
    changed = fleet.client.get(case.url).json()
    assert changed["enabled"] and changed["available"] and changed["needs_review"]
    case.current["assignment"] = None
    assert fleet.client.put(case.url, json={"enabled": False}).json()["enabled"] is False
    fleet.monkeypatch.setattr(inventory_tasks, "process_full", lambda *args: (_ for _ in ()).throw(RuntimeError("fixture")))
    case.send()


def test_inventory_automation_delivery_replay_missing_data_and_recovery(automation):
    case = automation
    case.fleet.user.role = "admin"
    case.seed()
    case.send()
    assert case.hub.all_tasks() == []
    assert read_control(case.fleet.url, case.mac) == {}
    assert case.fleet.client.put(case.url, json={"enabled": True}).status_code == 200
    case.clock["now"] += 1
    case.send(telemetry=False)
    assert case.hub.all_tasks() == []
    case.clock["now"] += 1
    case.send()
    case.send()
    case.send()
    tasks = case.hub.all_tasks()
    assert len(tasks) == 1 and case.hub.calls == 1
    task = tasks[0]
    assert task["title"] == "Проверить системный диск — FLEET-1"
    assert task["assignee_user_id"] == 42 and task["actor"]["id"] == case.fleet.user.id
    assert task["priority"] == "high" and task["visibility_scope"] == "private"
    assert "DB1:101" in task["description"] and "INV-1" in task["description"]
    assert "ГиБ: 3" in task["description"] and "диска, %: 99" in task["description"]
    assert case.fleet.client.get(case.url).json()["incidents"][0]["recovered_at"] is None
    for _ in range(3):
        case.clock["now"] += 3600
        case.send(normal=True)
    incidents = case.fleet.client.get(case.url).json()["incidents"]
    assert len(incidents) == 1 and incidents[0]["recovered_at"]
    assert len(case.hub.all_tasks()) == 1


def test_inventory_automation_changed_owner_and_uncertain_delivery(automation):
    case = automation
    case.fleet.user.role = "admin"
    case.seed()
    assert case.fleet.client.put(case.url, json={"enabled": True}).status_code == 200
    case.current["assignment"] = {**case.assignment, "owner_id": 99}
    case.send()
    assert not case.hub.all_tasks()
    assert case.fleet.client.get(case.url).json()["needs_review"]
    case.current["assignment"] = case.assignment
    case.clock["now"] += 1
    case.hub.fail_after_commit = True
    case.send()
    case.send()
    assert len(case.hub.all_tasks()) == 1 and case.hub.calls == 1
    assert len(case.fleet.client.get(case.url).json()["incidents"]) == 1


def test_inventory_automation_concurrent_delivery_and_revocation(automation):
    case = automation
    case.fleet.user.role = "admin"
    case.seed()
    scheduled = []
    case.fleet.monkeypatch.setattr(inventory_tasks, "_schedule_delivery", lambda *args: scheduled.append(args))
    assert case.fleet.client.put(case.url, json={"enabled": True}).status_code == 200
    case.send()
    assert len(scheduled) == 1
    assert case.fleet.client.put(case.url, json={"enabled": False}).status_code == 200
    inventory_tasks._deliver(*scheduled.pop())
    assert case.hub.all_tasks() == []
    assert case.fleet.client.put(case.url, json={"enabled": True}).status_code == 200
    case.clock["now"] += 1
    case.send()
    args = scheduled.pop()
    case.fleet.user.role = "viewer"
    inventory_tasks._deliver(*args)
    assert case.hub.all_tasks() == []
    case.fleet.user.role = "admin"
    case.hub.barrier = threading.Barrier(2)
    case.hub.create_barrier = threading.Barrier(2)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [pool.submit(inventory_tasks._deliver, *args) for _ in range(2)]
        for result in results:
            result.result(timeout=20)
    assert len(case.hub.all_tasks()) == 1 and case.hub.calls == 2
    assert len(case.fleet.client.get(case.url).json()["incidents"]) == 1


def test_inventory_automation_ack_does_not_wait_for_task_notifications(automation):
    case = automation
    case.fleet.user.role = "admin"
    case.seed()
    assert case.fleet.client.put(case.url, json={"enabled": True}).status_code == 200
    case.hub.entered = threading.Event()
    case.hub.release = threading.Event()
    completed = threading.Event()
    original_deliver = inventory_tasks._deliver
    def deliver(*args):
        try:
            original_deliver(*args)
        finally:
            completed.set()
    case.fleet.monkeypatch.setattr(inventory_tasks, "_deliver", deliver)
    case.fleet.monkeypatch.setattr(inventory_tasks, "_schedule_delivery", case.real_schedule)
    try:
        case.send()
        assert case.hub.entered.wait(timeout=10)
        assert case.hub.all_tasks() == []
    finally:
        case.hub.release.set()
    assert completed.wait(timeout=10)
    assert len(case.hub.all_tasks()) == 1

@pytest.fixture
def relay_bus(fleet):
    engine = get_app_engine(fleet.url)
    assert engine.dialect.name == "sqlite"
    with engine.begin() as conn:
        conn.exec_driver_sql("CREATE TABLE agent_api_keys "
                             "(agent_id TEXT PRIMARY KEY, scan_key_sha256 TEXT, inv_key_sha256 TEXT)")
    fleet.monkeypatch.setattr(queue_app, "get_app_engine", lambda: engine)
    messages = queue.SimpleQueue()
    connections = []
    ready = threading.Event()

    @asynccontextmanager
    async def subscribe(url):
        connections.append(url)

        async def stream():
            ready.set()
            while True:
                try:
                    uid = messages.get_nowait()
                except queue.Empty:
                    await asyncio.sleep(0.01)
                    continue
                if uid is None:
                    raise ConnectionError
                yield SimpleNamespace(payload=uid)

        yield stream()

    fleet.monkeypatch.setattr(refresh_socket, "_subscribe", subscribe)
    fleet.monkeypatch.setattr(queue_app, "ensure_worker_alive", lambda: None)
    fleet.monkeypatch.setattr(queue_app, "stop_event", threading.Event())
    return SimpleNamespace(ready=ready, send=messages.put, connections=connections, engine=engine)


@pytest.mark.timeout(30)
def test_socket_operator_to_matching_full_snapshot(fleet, relay_bus):
    mac, name = fleet.add(10, "DB1")
    other, _ = fleet.add(11, "DB1")
    uid = "0123456789ab4cde8f0123456789abcd"
    runtime = {
        "inventory_agent_id": uid,
        "inventory_hardware_hash": "a" * 64,
        "inventory_refresh_supported": True,
        "agent_version": "1.4.33",
    }
    report = {
        "hostname": name,
        "mac_address": mac,
        "system_serial": "PILOT-9000",
        "report_type": "full_snapshot",
        "timestamp": fleet.now - 30,
        "agent_runtime": runtime,
    }
    assert fleet.client.post(API, headers=fleet.headers, json=report).status_code == 200
    key = secrets.token_hex(24)
    fleet.monkeypatch.setattr(
        queue_app,
        "config",
        dataclasses.replace(queue_app.config, api_keys=(fleet.key,), agent_api_keys={name: key}),
    )
    headers = {
        "X-API-Key": key,
        "X-Inventory-Id": uid,
        "X-Inventory-Hardware": "a" * 64,
        "X-Inventory-Host": name,
        "X-Inventory-Mac": mac,
    }
    notified = []

    def notify(url, target):
        # The request must already be durable in a different session before the wake-up.
        assert target == uid
        notified.append(read_control(url, mac)["refresh"]["id"])
        relay_bus.send(target)

    fleet.monkeypatch.setattr(inventory_refresh, "notify_refresh", notify)
    url = f"{API}/computers/{mac}"
    queue = InventoryQueueStore(db_path=fleet.tmp_path / "socket-queue.sqlite3")
    fleet.monkeypatch.setattr(queue_app, "store", queue)
    worker = InventoryWorker(store=queue, config=queue_app.config, stop_event=threading.Event())
    with TestClient(queue_app.app, base_url="https://testserver") as agent:
        with agent.websocket_connect(API, headers=headers) as ws:
            assert relay_bus.ready.wait(4)
            assert fleet.client.post(f"{API}/computers/{other}/refresh").status_code == 202
            assert not notified
            result = fleet.client.post(f"{url}/refresh")
            assert result.status_code == 202
            token = result.json()["id"]

            def progress():
                return fleet.client.get(url, params={"refresh_progress": True}).json()["diagnostics"]["refresh_progress"]
            assert progress() == {"id": token, "offered_at": None, "completed_at": None}
            assert "refresh_progress" not in fleet.client.get(url).json()["diagnostics"]
            assert notified == [token]
            assert ws.receive_text() == "inventory.refresh"
            assert not read_control(fleet.url, mac)["refresh"].get("completed_at")
            heartbeat = {**report, "report_type": "heartbeat", "timestamp": fleet.now - 10}
            ack = agent.post(API, headers={"X-API-Key": key}, json=heartbeat)
            assert ack.json()["inventory_refresh_id"] == token
            offered = progress(); assert offered["id"] == token and offered["offered_at"] and not offered["completed_at"]
            worker._handle_item(queue.claim_next_batch(limit=1)[0])
            assert fleet.client.get(url).json().get("last_inventory_refresh_id") is None
            full = {
                **report,
                "timestamp": fleet.now,
                "agent_runtime": {**runtime, "inventory_refresh_id": token},
            }
            assert agent.post(API, headers={"X-API-Key": key}, json=full).json()["queued"]
            assert progress() == offered
            assert fleet.client.get(url).json().get("last_inventory_refresh_id") is None
            worker._handle_item(queue.claim_next_batch(limit=1)[0])
            assert fleet.client.get(url).json()["last_inventory_refresh_id"] == token
            assert read_control(fleet.url, mac)["refresh"]["completed_at"]
            assert progress()["completed_at"] >= offered["offered_at"]


@pytest.mark.timeout(30)
def test_fleet_sockets_target_only_owner_recheck_key_and_recover_missed_requests(fleet, relay_bus):
    bindings = {}
    agents = []
    for number, suffix in enumerate("abc", 1):
        mac, name = fleet.add(number, "DB1")
        uid = "0123456789ab4cde8f0123456789abc" + suffix
        key = bindings[name] = secrets.token_hex(24)
        runtime = {"inventory_agent_id": uid, "inventory_hardware_hash": suffix * 64,
                   "inventory_refresh_supported": True, "agent_version": "1.4.46"}
        report = {"hostname": name, "mac_address": mac, "system_serial": f"FLEET-SERIAL-{number}",
                  "report_type": "full_snapshot", "timestamp": fleet.now - 40, "agent_runtime": runtime}
        assert fleet.client.post(API, headers=fleet.headers, json=report).status_code == 200
        headers = {"X-API-Key": key, "X-Inventory-Id": uid, "X-Inventory-Hardware": suffix * 64,
                   "X-Inventory-Host": name, "X-Inventory-Mac": mac}
        agents.append(SimpleNamespace(uid=uid, mac=mac, name=name, headers=headers, report=report))
    a, b, c = agents
    fleet.monkeypatch.setattr(queue_app, "config", dataclasses.replace(
        queue_app.config, api_keys=(fleet.key,), agent_api_keys=bindings, limit_concurrency=3))
    fleet.monkeypatch.setattr(inventory_refresh, "notify_refresh", lambda url, uid: relay_bus.send(uid))
    fleet.monkeypatch.setattr(refresh_socket, "_KEEPALIVE", 1.5)
    fleet.monkeypatch.setenv("ITINV_INVENTORY_WS_PILOT_ID", c.uid)
    with TestClient(queue_app.app) as client:
        async def wait_released(uid):
            # TestClient cancels the ASGI task on context exit. Assert real disconnect
            # cleanup before that cancellation can race the next connection.
            async with asyncio.timeout(3):
                while uid in client.app.state.refresh_relay.clients:
                    await asyncio.sleep(0.01)

        def rejected(headers):
            with pytest.raises(WebSocketDisconnect):
                with client.websocket_connect(API, headers=headers):
                    pytest.fail("unauthorized WebSocket accepted")

        for name, value in (("X-API-Key", fleet.key), ("X-API-Key", bindings[b.name]),
                            ("X-Inventory-Host", b.name), ("X-Inventory-Mac", b.mac),
                            ("X-Inventory-Id", b.uid), ("X-Inventory-Hardware", "0" * 64),
                            ("Origin", "https://example.invalid")):
            rejected({**a.headers, name: value})
        with client.websocket_connect(API, headers=a.headers) as first:
            assert relay_bus.ready.wait(3)
            rejected(a.headers)
            with client.websocket_connect(API, headers=b.headers) as second:
                rejected(c.headers)  # HTTP reserve at the configured limit
                assert fleet.client.post(f"{API}/computers/{a.mac}/refresh").status_code == 202
                assert first.receive_text() == "inventory.refresh"
                relay_bus.send(a.uid)
                assert second.receive_text() == "inventory.keepalive"
                assert first.receive_text() == "inventory.keepalive"
                assert relay_bus.connections == [fleet.url]
                # No NOTIFY: the listener's reconnect catch-up must see the committed request.
                relay_bus.send(None)
                inventory_refresh.request_refresh(fleet.store, b.report, 7, fleet.now)
                assert second.receive_text() == "inventory.refresh"
                assert len(relay_bus.connections) == 2
                bindings.pop(b.name)
                relay_bus.send(b.uid)
                assert second.receive()["code"] == 1008
                client.portal.call(wait_released, b.uid)
            with client.websocket_connect(API, headers=c.headers) as third:
                third.send_text("inventory.refresh")
                assert third.receive()["code"] == 1008
                client.portal.call(wait_released, c.uid)
            first.close()
            client.portal.call(wait_released, a.uid)
        with client.websocket_connect(API, headers=a.headers) as restored:
            assert restored.receive_text() == "inventory.refresh"
            restored.close()
            client.portal.call(wait_released, a.uid)
        assert not client.app.state.refresh_relay.clients


@pytest.mark.timeout(20)
def test_socket_requires_live_inventory_binding_even_if_shared_lookup_cached(fleet, relay_bus):
    mac, name = fleet.add(1, "DB1")
    uid = "0123456789ab4cde8f0123456789abcd"
    inventory_key, scan_key = secrets.token_hex(24), secrets.token_hex(24)
    engine = relay_bus.engine
    with engine.begin() as conn:
        conn.exec_driver_sql("INSERT INTO agent_api_keys (agent_id, scan_key_sha256, inv_key_sha256) VALUES (?,?,?)",
                             (name, agent_api_keys.key_sha256(scan_key), agent_api_keys.key_sha256(inventory_key)))
    assert agent_api_keys.lookup_name_by_key(engine, inventory_key) == name
    fleet.monkeypatch.setattr(queue_app, "config", dataclasses.replace(
        queue_app.config, api_keys=(fleet.key,), agent_api_keys={}))
    report = {"hostname": name, "mac_address": mac, "report_type": "full_snapshot", "timestamp": fleet.now - 40,
              "system_serial": "FLEET-SERIAL-1", "agent_runtime": {"inventory_agent_id": uid,
              "inventory_hardware_hash": "a" * 64, "inventory_refresh_supported": True}}
    assert fleet.client.post(API, headers=fleet.headers, json=report).status_code == 200
    headers = {"X-API-Key": inventory_key, "X-Inventory-Id": uid, "X-Inventory-Hardware": "a" * 64,
               "X-Inventory-Host": name, "X-Inventory-Mac": mac}
    with TestClient(queue_app.app) as client:
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect(API, headers={**headers, "X-API-Key": scan_key}):
                pytest.fail("Scan key accepted")
        with client.websocket_connect(API, headers=headers) as ws:
            assert relay_bus.ready.wait(3)
            with engine.begin() as conn:
                conn.exec_driver_sql("UPDATE agent_api_keys SET inv_key_sha256=? WHERE agent_id=?",
                                     (agent_api_keys.key_sha256(secrets.token_hex(24)), name))
            inventory_refresh.request_refresh(fleet.store, report, 7, fleet.now)
            relay_bus.send(uid)
            assert ws.receive()["code"] == 1008


@pytest.mark.timeout(20)
def test_socket_slow_writer_releases_slot_and_http_can_still_offer_request(fleet, relay_bus):
    mac, name = fleet.add(9, "DB1")
    uid = "0123456789ab4cde8f0123456789abcd"
    key = secrets.token_hex(24)
    queue_store = InventoryQueueStore(db_path=fleet.tmp_path / "slow-socket.sqlite3")
    fleet.monkeypatch.setattr(queue_app, "store", queue_store)
    fleet.monkeypatch.setattr(queue_app, "config", dataclasses.replace(
        queue_app.config, api_keys=(fleet.key,), agent_api_keys={name: key}))
    report = {"hostname": name, "mac_address": mac, "report_type": "full_snapshot", "timestamp": fleet.now - 40,
              "system_serial": "FLEET-SERIAL-9", "agent_runtime": {"inventory_agent_id": uid,
              "inventory_hardware_hash": "a" * 64, "inventory_refresh_supported": True}}
    assert fleet.client.post(API, headers=fleet.headers, json=report).status_code == 200
    pending = inventory_refresh.request_refresh(fleet.store, report, 7, fleet.now)
    headers = {"X-API-Key": key, "X-Inventory-Id": uid, "X-Inventory-Hardware": "a" * 64,
               "X-Inventory-Host": name, "X-Inventory-Mac": mac}

    async def blocked(ws, text):
        await asyncio.Event().wait()

    fleet.monkeypatch.setattr(refresh_socket.WebSocket, "send_text", blocked)
    fleet.monkeypatch.setattr(refresh_socket, "_SEND_TIMEOUT", 0.05)
    with TestClient(queue_app.app) as client:
        with client.websocket_connect(API, headers=headers) as ws:
            assert ws.receive()["code"] == 1011
        assert not client.app.state.refresh_relay.clients
        heartbeat = dict(report, timestamp=fleet.now, report_type="heartbeat")
        ack = client.post(API, headers={"X-API-Key": key}, json=heartbeat)
        assert ack.json()["inventory_refresh_id"] == pending["id"]
        assert not read_control(fleet.url, mac)["refresh"].get("completed_at")




def post_workspace_host(fleet, number, db, *, room='', branch='Fixture', agent_version='1.4.20', desktop_version='0.1.40', observed=None, collected_delta=120, extra_software=None):
    mac = f"AA-BB-CC-00-10-{number:02X}"
    host = f"WORKSPACE-{number}"
    now = int(time.time())
    items = [{"display_name": "HUB Desktop", "display_version": desktop_version, "scope": "machine"}]
    for name in extra_software or []:
        items.append({"display_name": name, "display_version": "1.0", "scope": "machine"})
    runtime = {
        "agent_version": agent_version,
        "inventory_refresh_supported": True,
        "inventory_ws_connected": True,
    }
    if observed is not None:
        runtime["hub_desktop"] = observed
    report = {
        "hostname": host,
        "mac_address": mac,
        "timestamp": now - 120,
        "report_type": "full_snapshot",
        "system_serial": f"SERIAL-{number}",
        "agent_runtime": runtime,
        "os_info": {"caption": "Windows 11 Pro"},
        "security": {"defender": {"realtime": True}},
        "ops_health": {"system_drive_free_gb": 30, "system_drive_percent": 70},
        "software_inventory": {"collected_at": now - collected_delta, "items": items},
        "user_profile_sizes": {"total_size_bytes": 1024, "items": [{"path": "C:/Users/private"}]},
        "resource_history": [{"at": now - 10, "ram_pct": 20}],
        "hardware_passport": {"board": "Fixture"},
        "network": {"active_ipv4": ["10.0.0.10"]},
        "monitors": [],
        "usb_devices": {"items": []},
    }
    response = fleet.client.post(API, json=report, headers=fleet.headers)
    assert response.status_code == 200 and response.json()["success"]
    assert fleet.store.bind_sql_context_row(mac_address=mac, hostname=host, db_id=db, context={
        "inv_no": f"WINV-{number}", "branch_no": "101", "branch_name": branch, "location_name": room,
    })
    return mac, host


def workspace_params(**overrides):
    params = {
        "view": "workspace",
        "desktop_target": "0.1.50",
        "agent_target": "1.4.35",
        "desktop_published": 0,
    }
    params.update(overrides)
    return params


def test_workspace_visibility_filters_facts_summary_and_analytics(fleet):
    now = int(time.time())
    fresh_observation = {"checked_at": now - 20, "state": "installed", "version": "0.1.49"}
    post_workspace_host(fleet, 1, "DB1", room="101", branch="North", agent_version="1.4.20", observed=fresh_observation, extra_software=["Writer"])
    post_workspace_host(fleet, 2, "DB1", room="102", branch="South", agent_version="1.4.35", desktop_version="0.1.50", collected_delta=900, extra_software=["Reader"])
    post_workspace_host(fleet, 3, "DB2", room="101", branch="Hidden", extra_software=["OutOfScopeSecret"])

    response = fleet.client.get(f"{API}/computers/search", params=workspace_params(limit=1))
    assert response.status_code == 200
    payload = response.json()
    assert payload["total"] == 2
    assert len(payload["items"]) == 1
    assert {item["hostname"] for item in payload["items"]} == {"WORKSPACE-1"}
    item = payload["items"][0]
    assert item["desktop_version"] == "0.1.49"
    assert item["desktop_state"] == "installed"
    assert item["desktop_source"] == "agent"
    assert {"desktop_update", "agent_update", "updates"}.issubset(set(item["flags"]))
    assert "software_inventory" not in item and "user_profile_sizes" not in item and "security" not in item

    response = fleet.client.get(f"{API}/computers/search", params=workspace_params(room="101", version_q="1.4.20"))
    assert [item["hostname"] for item in response.json()["items"]] == ["WORKSPACE-1"]
    response = fleet.client.get(f"{API}/computers/search", params=workspace_params(quick="desktop_update"))
    assert [item["hostname"] for item in response.json()["items"]] == ["WORKSPACE-1"]
    assert fleet.client.get(f"{API}/computers/search", params=workspace_params(scope="all")).status_code == 403

    summary = fleet.client.get(f"{API}/computers/summary", params=workspace_params(quick="desktop_update", analytics=True))
    assert summary.status_code == 200
    data = summary.json()
    assert data["total"] == 2
    assert data["counts"]["desktop_update"] == 1
    assert data["counts"]["agent_update"] == 1
    assert data["rooms"] == {"North": {"101": 1}, "South": {"102": 1}}
    assert data["versions"] == {"1.4.20": 1, "1.4.35": 1}
    assert data["windows"] == {"Windows 11 Pro": 2}
    assert data["desktop_versions"] == {"0.1.49": 1, "0.1.50": 1}
    names = {item["name"]: item["count"] for item in data["software"]}
    assert names["Writer"] == 1 and names["Reader"] == 1
    assert "OutOfScopeSecret" not in names

    without_analytics = fleet.client.get(f"{API}/computers/summary", params=workspace_params()).json()
    assert without_analytics["software"] == []


def test_workspace_desktop_evidence_unknown_blank_and_hidden(fleet):
    now = int(time.time())
    post_workspace_host(fleet, 11, "DB1", desktop_version="", collected_delta=100)
    response = fleet.client.get(f"{API}/computers/search", params=workspace_params())
    assert response.status_code == 200
    item = next(row for row in response.json()["items"] if row["hostname"] == "WORKSPACE-11")
    assert item["desktop_state"] == "unknown"
    assert "desktop_missing" not in item["flags"] and "desktop_update" not in item["flags"]

    mac, _ = post_workspace_host(fleet, 12, "DB1", observed={"checked_at": now - 10, "state": "not_registered", "version": None})
    fleet.store.set_host_hidden(mac, hidden=True, hidden_at=now)
    hidden = fleet.client.get(f"{API}/computers/search", params=workspace_params())
    assert "WORKSPACE-12" not in {row["hostname"] for row in hidden.json()["items"]}


def test_computer_detail_sections_are_scoped_and_default_is_unchanged(fleet):
    now = int(time.time())
    observed = {"checked_at": now - 20, "state": "installed", "version": "0.1.49"}
    mac, _ = post_workspace_host(fleet, 21, "DB1", observed=observed, extra_software=["Writer"])
    detail = f"{API}/computers/{mac}"

    full = fleet.client.get(detail)
    assert full.status_code == 200
    assert "software_inventory" in full.json() and "security" in full.json()

    overview = fleet.client.get(detail, params={"section": "overview"})
    assert overview.status_code == 200
    data = overview.json()
    for key in ("software_inventory", "security", "resource_history", "hardware_passport", "usb_devices", "monitors", "user_profile_sizes", "outlook", "network"):
        assert key not in data
    assert data["mac_address"] == mac
    assert data["diagnostics"]
    assert data["desktop_observation"]["version"] == "0.1.49"
    assert data["desktop_observation"]["source"] == "agent"

    software = fleet.client.get(detail, params={"section": "software"})
    assert software.status_code == 200
    assert [item["display_name"] for item in software.json()["software_inventory"]["items"]] == ["HUB Desktop", "Writer"]
    assert "security" not in software.json() and "user_profile_sizes" not in software.json()

    system = fleet.client.get(detail, params={"section": "system"})
    assert system.status_code == 200
    assert "network" in system.json() and "hardware_passport" in system.json()
    assert fleet.client.get(detail, params={"section": "invalid"}).status_code == 422


def test_workspace_hyphenated_mac_identity_search_matches_canonical(fleet):
    mac, host = post_workspace_host(fleet, 31, "DB1")
    for query in (mac, mac.replace("-", ""), mac.lower()):
        response = fleet.client.get(f"{API}/computers/search", params=workspace_params(q=query, search_fields="identity"))
        assert response.status_code == 200
        names = {item["hostname"] for item in response.json()["items"]}
        assert host in names, query
    summary = fleet.client.get(f"{API}/computers/summary", params=workspace_params(q=mac, search_fields="identity"))
    assert summary.status_code == 200
    assert summary.json()["total"] == 1


def test_workspace_etag_conditional_cache_and_changed_report(fleet):
    mac, host = post_workspace_host(fleet, 32, "DB1", extra_software=["Writer"])
    params = workspace_params()
    first = fleet.client.get(f"{API}/computers/search", params=params)
    assert first.status_code == 200
    tag = first.headers.get("etag")
    assert tag and tag.startswith('W/"workspace-')
    assert first.headers.get("cache-control") == "private, no-cache"

    cached = fleet.client.get(f"{API}/computers/search", params=params, headers={"If-None-Match": tag})
    assert cached.status_code == 304
    assert cached.headers.get("etag") == tag

    other = fleet.client.get(f"{API}/computers/search", params=workspace_params(room="101"), headers={"If-None-Match": tag})
    assert other.status_code == 200
    assert other.headers.get("etag") != tag or not other.headers.get("etag")

    again = fleet.client.get(f"{API}/computers/search", params=params)
    assert again.status_code == 200
    assert again.headers.get("etag") == tag
    assert again.content == first.content

    # Изменённый отчёт того же хоста: содержимое и валидатор меняются, тело свежее.
    now = int(time.time())
    report = {
        "hostname": host,
        "mac_address": mac,
        "timestamp": now - 30,
        "report_type": "full_snapshot",
        "system_serial": "SERIAL-32",
        "agent_runtime": {"agent_version": "1.4.35", "inventory_refresh_supported": True},
        "software_inventory": {"collected_at": now - 30, "items": [
            {"display_name": "HUB Desktop", "display_version": "0.1.50", "scope": "machine"},
            {"display_name": "Writer", "display_version": "2.0", "scope": "machine"},
        ]},
    }
    assert fleet.client.post(API, json=report, headers=fleet.headers).json()["success"]
    changed = fleet.client.get(f"{API}/computers/search", params=params, headers={"If-None-Match": tag})
    assert changed.status_code == 200
    assert changed.headers.get("etag") != tag
    item = next(row for row in changed.json()["items"] if row["hostname"] == host)
    assert item["desktop_version"] == "0.1.50"
    assert item["agent_version"] == "1.4.35"


def test_computer_detail_section_does_not_cross_database_visibility(fleet):
    mac, _ = post_workspace_host(fleet, 22, "DB2")
    response = fleet.client.get(f"{API}/computers/{mac}", params={"section": "overview"})
    assert response.status_code == 404
