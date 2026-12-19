"""Поиск программы по парку: маршрут /computers/software/search на настоящей app-db (sqlite).

Агент присылает software_inventory, маршрут отдаёт установки по видимым пользователю компьютерам,
фильтрует по имени и по «версия ниже»; компьютер вне доступной базы в выдачу не попадает.
"""
from __future__ import annotations

import importlib.util
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

BACKEND_ROOT = Path(__file__).resolve().parents[1] / "WEB-itinvent"
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

MODULE_PATH = BACKEND_ROOT / "backend" / "api" / "v1" / "inventory.py"
SPEC = importlib.util.spec_from_file_location("inventory_software_search_module", MODULE_PATH)
inventory = importlib.util.module_from_spec(SPEC)
assert SPEC is not None and SPEC.loader is not None
SPEC.loader.exec_module(inventory)

from backend.appdb.db import app_session  # noqa: E402
from backend.appdb.inventory_store import AppInventoryStore  # noqa: E402
from backend.appdb.models import AppInventoryHost  # noqa: E402
from sqlalchemy import text  # noqa: E402

AGENT_KEY = "test-inventory-agent-key"
T0 = 1_710_000_500


@pytest.fixture
def app_env(temp_dir, monkeypatch):
    database_url = f"sqlite:///{(Path(temp_dir) / 'inventory_software.db').as_posix()}"
    monkeypatch.setenv("ITINV_AGENT_API_KEYS", AGENT_KEY)
    monkeypatch.setenv("ITINV_AGENT_API_KEY", "")
    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(inventory.time, "time", lambda: T0)
    monkeypatch.setattr(inventory, "ensure_user_permission", lambda *args, **kwargs: None)
    monkeypatch.setattr(inventory, "_get_database_name_map", lambda: {"DB1": "Main DB"})
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda current_user: ["DB1"])
    monkeypatch.setattr(inventory, "_resolve_network_link", lambda conn, mac_address, ip_list: None)
    monkeypatch.setattr(inventory, "_computers_records_cache", inventory.OrderedDict())
    monkeypatch.setattr(inventory, "_computers_flights", {})
    monkeypatch.setattr(inventory, "_computers_hot_keys", inventory.OrderedDict())
    monkeypatch.setattr(inventory, "_changes_index_cache", None)
    monkeypatch.setattr(inventory, "_network_lookup_index_cache", None)
    return {"url": database_url}


def _user():
    return inventory.User(id=1, username="tester", role="admin", permissions=["computers.read", "computers.read_all"])


def _receive(mac: str, hostname: str, programs: list[tuple[str, str]], *,
             timestamp: int = T0 - 60, collected_at: int = T0 - 30):
    payload = inventory.InventoryPayload(
        hostname=hostname,
        system_serial=f"SYS-{hostname}",
        mac_address=mac,
        current_user="CORP\\user",
        user_login="CORP\\user",
        user_full_name="User Name",
        ip_primary="10.10.1.11",
        ip_list=["10.10.1.11"],
        cpu_model="CPU1",
        ram_gb=16,
        logical_disks=[{"mountpoint": "C:\\", "total_gb": 100, "free_gb": 40, "percent": 60}],
        storage=[{"name": "SSD", "health_status": "Healthy", "size_gb": 256}],
        report_type="full_snapshot",
        timestamp=timestamp,
        software_inventory={
            "collected_at": collected_at,
            "items": [
                {"display_name": name, "display_version": version, "publisher": "Vendor", "install_date": "20260301"}
                for name, version in programs
            ],
        },
    )
    assert inventory.receive_inventory(payload, x_api_key=AGENT_KEY)["success"] is True


def _bind(env, mac: str, hostname: str, branch: str):
    store = AppInventoryStore(database_url=env["url"])
    assert store.bind_sql_context_row(
        mac_address=mac,
        hostname=hostname,
        db_id="DB1",
        context={"inv_no": f"INV-{hostname}", "branch_no": "101", "branch_name": branch, "model_name": "Dell"},
    )


def _search(**overrides):
    params = dict(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        q="reader",
        version_below=None,
        limit=200,
    )
    params.update(overrides)
    return inventory.search_computers_software(**params)


def _presence(**overrides):
    params = dict(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        q="reader",
        match="exact",
        limit=2000,
    )
    params.update(overrides)
    return inventory.get_computers_software_presence(**params)


def test_software_search_finds_installs_across_computers_and_filters_old_versions(app_env):
    _receive("AA-BB-CC-DD-EE-01", "PC-01", [("Adobe Reader", "23.8.1"), ("7-Zip", "23.01")])
    _receive("AA-BB-CC-DD-EE-02", "PC-02", [("Adobe Reader", "24.2.0")])
    _receive("AA-BB-CC-DD-EE-03", "PC-03", [("Notepad++", "8.6")])
    _bind(app_env, "AA-BB-CC-DD-EE-01", "PC-01", "Tyumen")
    _bind(app_env, "AA-BB-CC-DD-EE-02", "PC-02", "Moscow")
    _bind(app_env, "AA-BB-CC-DD-EE-03", "PC-03", "Tyumen")

    found = _search()
    assert [(row["hostname"], row["version"]) for row in found["items"]] == [("PC-01", "23.8.1"), ("PC-02", "24.2.0")]
    assert found["items"][0]["branch_name"] == "Tyumen"
    assert found["total"] == 2
    assert found["computers_checked"] == 3
    assert found["computers_with_software"] == 3

    outdated = _search(version_below="24.0")
    assert [row["hostname"] for row in outdated["items"]] == ["PC-01"]

    limited = _search(limit=1)
    assert limited["total"] == 2 and limited["truncated"] is True and len(limited["items"]) == 1


def test_software_projection_supports_hostname_only_host_key(app_env):
    store = AppInventoryStore(database_url=app_env["url"])
    assert store.upsert_host(
        {
            "hostname": "nomac-pc",
            "mac_address": "",
            "user_login": "CORP\\user",
            "report_type": "full_snapshot",
            "timestamp": T0 - 60,
            "last_seen_at": T0 - 60,
            "software_inventory": {
                "collected_at": T0 - 30,
                "items": [{"display_name": "Adobe Reader", "display_version": "24.2.0"}],
            },
        }
    )

    found = _search()
    presence = _presence(q="adobe reader")

    assert [(row["hostname"], row["mac_address"]) for row in found["items"]] == [("nomac-pc", "nomac-pc")]
    row = next(item for item in presence["items"] if item["hostname"] == "nomac-pc")
    assert row["installed"] is True
    assert row["mac_address"] == "nomac-pc"


def test_sql_bound_visibility_does_not_decode_host_payloads(app_env, monkeypatch):
    _receive("AA-BB-CC-DD-EE-01", "PC-01", [("Adobe Reader", "23.8.1")])
    _bind(app_env, "AA-BB-CC-DD-EE-01", "PC-01", "Tyumen")

    calls = []
    original_list_hosts = AppInventoryStore.list_hosts

    def spy_list_hosts(self, *args, **kwargs):
        calls.append((args, kwargs))
        return original_list_hosts(self, *args, **kwargs)

    monkeypatch.setattr(AppInventoryStore, "list_hosts", spy_list_hosts)
    found = _search()

    assert found["total"] == 1
    assert calls == []


def test_multi_nic_duplicate_merge_stays_lightweight_and_keeps_newest_host(app_env, monkeypatch):
    store = AppInventoryStore(database_url=app_env["url"])
    for mac, version, seen in (("AA-BB-CC-DD-EE-21", "23.8.1", T0 - 300), ("AA-BB-CC-DD-EE-22", "24.2.0", T0 - 30)):
        assert store.upsert_host({
            "hostname": "PC-MULTINIC",
            "system_serial": "SYS-PC-MULTINIC",
            "mac_address": mac,
            "user_login": "CORP\\user",
            "report_type": "full_snapshot",
            "timestamp": seen,
            "last_seen_at": seen,
            "software_inventory": {"collected_at": seen, "items": [{"display_name": "Adobe Reader", "display_version": version}]},
        })
        assert store.bind_sql_context_row(
            mac_address=mac,
            hostname="PC-MULTINIC",
            db_id="DB1",
            context={"inv_no": "INV-MULTINIC", "branch_no": "101", "branch_name": "Tyumen", "model_name": "Dell"},
        )
    calls = []
    original_list_hosts = AppInventoryStore.list_hosts

    def spy_list_hosts(self, *args, **kwargs):
        calls.append((args, kwargs))
        return original_list_hosts(self, *args, **kwargs)

    monkeypatch.setattr(AppInventoryStore, "list_hosts", spy_list_hosts)

    found = _search()

    assert [(row["mac_address"], row["version"]) for row in found["items"]] == [("AABBCCDDEE22", "24.2.0")]
    assert found["computers_checked"] == 1
    assert calls == []


def test_multi_nic_equal_last_seen_tie_is_deterministic_without_payload_decode(app_env, monkeypatch):
    store = AppInventoryStore(database_url=app_env["url"])
    for mac, version in (("AA-BB-CC-DD-EE-22", "24.2.0"), ("AA-BB-CC-DD-EE-21", "23.8.1")):
        assert store.upsert_host({
            "hostname": "PC-MULTINIC-TIE",
            "system_serial": "SYS-PC-MULTINIC-TIE",
            "mac_address": mac,
            "user_login": "CORP\\user",
            "report_type": "full_snapshot",
            "timestamp": T0 - 30,
            "last_seen_at": T0 - 30,
            "software_inventory": {"collected_at": T0 - 30, "items": [{"display_name": "Adobe Reader", "display_version": version}]},
        })
        assert store.bind_sql_context_row(
            mac_address=mac,
            hostname="PC-MULTINIC-TIE",
            db_id="DB1",
            context={"inv_no": "INV-MULTINIC-TIE", "branch_no": "101", "branch_name": "Tyumen", "model_name": "Dell"},
        )
    calls = []
    original_list_hosts = AppInventoryStore.list_hosts

    def spy_list_hosts(self, *args, **kwargs):
        calls.append((args, kwargs))
        return original_list_hosts(self, *args, **kwargs)

    monkeypatch.setattr(AppInventoryStore, "list_hosts", spy_list_hosts)

    found = _search()

    # Legacy merge receives rows ORDER BY mac_address ASC and max() keeps the first
    # row on a complete tie, so the lexicographically smaller canonical MAC wins.
    assert [(row["mac_address"], row["version"]) for row in found["items"]] == [("AABBCCDDEE21", "23.8.1")]
    assert found["computers_checked"] == 1
    assert calls == []


def test_software_visibility_hides_host_bound_only_to_another_accessible_database(app_env, monkeypatch):
    _receive("AA-BB-CC-DD-EE-01", "PC-CURRENT", [("Adobe Reader", "23.8.1")])
    _receive("AA-BB-CC-DD-EE-02", "PC-FOREIGN", [("Adobe Reader", "23.8.1")])
    _bind(app_env, "AA-BB-CC-DD-EE-01", "PC-CURRENT", "Tyumen")
    store = AppInventoryStore(database_url=app_env["url"])
    assert store.bind_sql_context_row(
        mac_address="AA-BB-CC-DD-EE-02",
        hostname="PC-FOREIGN",
        db_id="DB2",
        context={"inv_no": "INV-FOREIGN", "branch_no": "202", "branch_name": "Foreign", "model_name": "Dell"},
    )
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda current_user: ["DB1", "DB2"])
    monkeypatch.setattr(inventory, "_can_read_all_databases", lambda current_user: False)

    found = _search()

    assert [row["hostname"] for row in found["items"]] == ["PC-CURRENT"]
    assert found["computers_checked"] == 1


def test_presence_touch_does_not_invalidate_software_projection(app_env):
    _receive("AA-BB-CC-DD-EE-09", "PC-TOUCH", [("Adobe Reader", "24.2.0")])
    store = AppInventoryStore(database_url=app_env["url"])

    assert store.touch_host_presence(
        "AA-BB-CC-DD-EE-09",
        last_seen_at=T0,
        report_type="heartbeat",
        hostname="PC-TOUCH",
    )
    projection = store.software_projection({"AABBCCDDEE09"}, "adobe reader", exact=False)

    assert projection["hosts"][0]["software_indexed"] is True
    assert [row["display_name"] for row in projection["items"]] == ["Adobe Reader"]


def test_software_projection_escapes_like_wildcards_and_legacy_fallback_keeps_parity(app_env):
    _receive(
        "AA-BB-CC-DD-EE-01",
        "PC-01",
        [("100%_Tool", "1.0"), ("100X Tool", "2.0"), (r"C:\Tooling", "3.0")],
    )
    _bind(app_env, "AA-BB-CC-DD-EE-01", "PC-01", "Tyumen")

    indexed = _search(q="100%_")
    assert [(row["program"], row["version"]) for row in indexed["items"]] == [("100%_Tool", "1.0")]
    assert [row["program"] for row in _search(q=r"c:\t")["items"]] == [r"C:\Tooling"]

    with app_session(app_env["url"]) as session:
        session.execute(text("UPDATE inventory_hosts SET software_indexed_at = NULL"))

    fallback = _search(q="100%_")
    assert fallback["items"] == indexed["items"]
    assert fallback["total"] == indexed["total"]
    assert fallback["computers_with_software"] == indexed["computers_with_software"]


def test_software_projection_is_replaced_when_a_new_snapshot_arrives(app_env):
    mac = "AA-BB-CC-DD-EE-01"
    _receive(mac, "PC-01", [("Adobe Reader", "23.8.1")])
    _bind(app_env, mac, "PC-01", "Tyumen")
    assert _search()["total"] == 1

    _receive(mac, "PC-01", [("Notepad++", "8.6")], timestamp=T0 - 20, collected_at=T0 - 10)
    assert _search()["total"] == 0
    assert _search(q="notepad")["total"] == 1


def test_unchanged_software_snapshot_does_not_rewrite_projection_rows(app_env):
    mac = "AA-BB-CC-DD-EE-01"
    _receive(mac, "PC-01", [("Adobe Reader", "23.8.1"), ("7-Zip", "23.01")])
    _bind(app_env, mac, "PC-01", "Tyumen")
    with app_session(app_env["url"]) as session:
        before = session.execute(
            text("SELECT id, updated_at FROM inventory_software_items ORDER BY id")
        ).all()

    _receive(mac, "PC-01", [("Adobe Reader", "23.8.1"), ("7-Zip", "23.01")], timestamp=T0 - 20, collected_at=T0 - 10)

    with app_session(app_env["url"]) as session:
        after = session.execute(
            text("SELECT id, updated_at FROM inventory_software_items ORDER BY id")
        ).all()
    assert after == before


def test_unchanged_profile_outlook_projections_are_not_rewritten(app_env):
    def receive(size_bytes: int):
        payload = inventory.InventoryPayload(
            hostname="PC-PROFILE",
            system_serial="SYS-PC-PROFILE",
            mac_address="AA-BB-CC-DD-EE-30",
            current_user="CORP\\user",
            user_login="CORP\\user",
            report_type="full_snapshot",
            timestamp=T0 - 60,
            user_profile_sizes={
                "profiles": [{
                    "user_name": "user",
                    "profile_path": "C:\\Users\\user",
                    "total_size_bytes": size_bytes,
                    "files_count": 10,
                    "dirs_count": 3,
                    "errors_count": 0,
                    "partial": False,
                }]
            },
            outlook={"active_store": {"path": "C:\\Mail\\user.ost", "type": "ost", "size_bytes": size_bytes, "last_modified_at": T0 - 30}},
        )
        assert inventory.receive_inventory(payload, x_api_key=AGENT_KEY)["success"] is True

    receive(1000)
    with app_session(app_env["url"]) as session:
        before_profiles = session.execute(text("SELECT id, updated_at FROM inventory_user_profiles ORDER BY id")).all()
        before_outlook = session.execute(text("SELECT id, updated_at FROM inventory_outlook_files ORDER BY id")).all()
    assert before_profiles and before_outlook

    receive(1000)

    with app_session(app_env["url"]) as session:
        after_profiles = session.execute(text("SELECT id, updated_at FROM inventory_user_profiles ORDER BY id")).all()
        after_outlook = session.execute(text("SELECT id, updated_at FROM inventory_outlook_files ORDER BY id")).all()
    assert after_profiles == before_profiles
    assert after_outlook == before_outlook

    receive(2000)
    with app_session(app_env["url"]) as session:
        changed_profiles = session.execute(text("SELECT id, updated_at FROM inventory_user_profiles ORDER BY id")).all()
        changed_outlook = session.execute(text("SELECT id, updated_at FROM inventory_outlook_files ORDER BY id")).all()
    assert changed_profiles != before_profiles
    assert changed_outlook != before_outlook


def test_computer_detail_carries_software_list_for_the_card(app_env):
    _receive("AA-BB-CC-DD-EE-01", "PC-01", [("Adobe Reader", "23.8.1"), ("7-Zip", "23.01")])
    _bind(app_env, "AA-BB-CC-DD-EE-01", "PC-01", "Tyumen")

    detail = inventory.get_computer_detail(
        mac_address="AA-BB-CC-DD-EE-01",
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        mobile_safe=False,
        section="full",
    )
    software = detail["software_inventory"]
    assert {(row["display_name"], row["display_version"]) for row in software["items"]} == {
        ("Adobe Reader", "23.8.1"),
        ("7-Zip", "23.01"),
    }


def _receive_with_usb(mac: str, hostname: str, usb_items: list[dict]):
    payload = inventory.InventoryPayload(
        hostname=hostname,
        system_serial=f"SYS-{hostname}",
        mac_address=mac,
        current_user="CORP\\user",
        user_login="CORP\\user",
        user_full_name="User Name",
        ip_primary="10.10.1.11",
        ip_list=["10.10.1.11"],
        cpu_model="CPU1",
        ram_gb=16,
        logical_disks=[{"mountpoint": "C:\\", "total_gb": 100, "free_gb": 40, "percent": 60}],
        storage=[{"name": "SSD", "health_status": "Healthy", "size_gb": 256}],
        report_type="full_snapshot",
        timestamp=T0 - 60,
        usb_devices={"collected_at": T0 - 30, "items": usb_items},
    )
    assert inventory.receive_inventory(payload, x_api_key=AGENT_KEY)["success"] is True


def _usb_search(**overrides):
    params = dict(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        q="sandisk",
        present_only=False,
        limit=200,
    )
    params.update(overrides)
    return inventory.search_computers_usb(**params)


def test_list_hosts_exact_key_resolution_does_not_mix_mac_and_hostname_collision(app_env):
    store = AppInventoryStore(database_url=app_env["url"])
    assert store.upsert_host({
        "hostname": "PC-REAL-MAC",
        "mac_address": "AA-BB-CC-DD-EE-FF",
        "report_type": "full_snapshot",
        "timestamp": T0 - 60,
        "last_seen_at": T0 - 60,
    })
    assert store.upsert_host({
        "hostname": "aabbccddeeff",
        "mac_address": "",
        "report_type": "full_snapshot",
        "timestamp": T0 - 60,
        "last_seen_at": T0 - 60,
    })

    mac_rows = store.list_hosts({"AABBCCDDEEFF"})
    hostname_rows = store.list_hosts({"aabbccddeeff"})

    assert [row["host_key"] for row in mac_rows] == ["AABBCCDDEEFF"]
    assert [row["host_key"] for row in hostname_rows] == ["aabbccddeeff"]


def test_heartbeat_does_not_mask_external_payload_write_staleness(app_env):
    store = AppInventoryStore(database_url=app_env["url"])
    host_key = "AABBCCDDEE31"
    assert store.upsert_host({
        "hostname": "PC-EXTERNAL",
        "mac_address": "AA-BB-CC-DD-EE-31",
        "report_type": "full_snapshot",
        "timestamp": T0 - 60,
        "last_seen_at": T0 - 60,
        "software_inventory": {"collected_at": T0 - 30, "items": [{"display_name": "Old Program", "display_version": "1.0"}]},
    })

    # Simulate a mixed-version/external writer: payload changes, projection metadata does not.
    with app_session(app_env["url"]) as session:
        row = session.get(AppInventoryHost, host_key)
        payload = json.loads(row.payload_json)
        payload["software_inventory"] = {"collected_at": T0, "items": [{"display_name": "New Program", "display_version": "2.0"}]}
        row.payload_json = json.dumps(payload, ensure_ascii=False)
        row.updated_at = datetime.now(timezone.utc) + timedelta(minutes=1)

    assert store.touch_host_presence(host_key, last_seen_at=T0, report_type="heartbeat", hostname="PC-EXTERNAL")
    projection = store.software_projection({host_key}, "new program", exact=False)

    assert projection["hosts"][0]["software_indexed"] is False
    assert [row["display_name"] for row in projection["items"]] == ["New Program"]


def test_usb_search_finds_the_same_flash_drive_on_different_computers(app_env):
    flash = {"kind": "storage", "vendor": "SanDisk", "product": "Ultra", "friendly_name": "SanDisk Ultra USB Device",
             "serial": "4C530001", "has_unique_serial": True, "present": False, "last_connected_at": T0 - 500}
    _receive_with_usb("AA-BB-CC-DD-EE-01", "PC-01", [flash])
    _receive_with_usb("AA-BB-CC-DD-EE-02", "PC-02", [{**flash, "present": True, "last_connected_at": T0 - 10}])
    _receive_with_usb("AA-BB-CC-DD-EE-03", "PC-03", [{"kind": "storage", "vendor": "Kingston", "serial": "KK1"}])
    for mac, host in (("AA-BB-CC-DD-EE-01", "PC-01"), ("AA-BB-CC-DD-EE-02", "PC-02"), ("AA-BB-CC-DD-EE-03", "PC-03")):
        _bind(app_env, mac, host, "Tyumen")

    by_serial = _usb_search(q="4C530001")
    assert [row["hostname"] for row in by_serial["items"]] == ["PC-02", "PC-01"]
    assert by_serial["computers_with_usb_data"] == 3

    assert [row["hostname"] for row in _usb_search(present_only=True)["items"]] == ["PC-02"]
    assert _usb_search(q="kingston")["total"] == 1


def _receive_no_software(mac: str, hostname: str):
    payload = inventory.InventoryPayload(
        hostname=hostname,
        system_serial=f"SYS-{hostname}",
        mac_address=mac,
        current_user="CORP\\user",
        user_login="CORP\\user",
        user_full_name="User Name",
        ip_primary="10.10.1.11",
        ip_list=["10.10.1.11"],
        cpu_model="CPU1",
        ram_gb=16,
        logical_disks=[{"mountpoint": "C:\\", "total_gb": 100, "free_gb": 40, "percent": 60}],
        storage=[{"name": "SSD", "health_status": "Healthy", "size_gb": 256}],
        report_type="full_snapshot",
        timestamp=T0 - 60,
    )
    assert inventory.receive_inventory(payload, x_api_key=AGENT_KEY)["success"] is True


def _presence(**overrides):
    params = dict(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        q="HUB Desktop",
        match="exact",
        limit=2000,
    )
    params.update(overrides)
    return inventory.get_computers_software_presence(**params)


def test_software_presence_covers_every_visible_host_and_separates_missing_from_no_data(app_env):
    _receive("AA-BB-CC-DD-EE-01", "PC-01", [("HUB Desktop", "0.1.50"), ("7-Zip", "23.01")])
    _receive("AA-BB-CC-DD-EE-02", "PC-02", [("HUB Desktop", "0.1.44"), ("HUB Desktop Updater", "1.0")])
    _receive("AA-BB-CC-DD-EE-03", "PC-03", [("Notepad++", "8.6")])
    _receive_no_software("AA-BB-CC-DD-EE-04", "PC-04")
    for index, host in enumerate(("PC-01", "PC-02", "PC-03", "PC-04"), start=1):
        _bind(app_env, f"AA-BB-CC-DD-EE-0{index}", host, "Tyumen")

    result = _presence()
    by_host = {row["hostname"]: row for row in result["items"]}
    assert result["total"] == 4 and result["computers_installed"] == 2
    assert by_host["PC-01"]["installed_version"] == "0.1.50"
    # Exact match ignores "HUB Desktop Updater".
    assert by_host["PC-02"]["installed_version"] == "0.1.44"
    assert by_host["PC-03"]["installed_version"] is None
    assert by_host["PC-03"]["has_software_inventory"] is True
    # No software inventory at all → "нет данных", not "не установлен".
    assert by_host["PC-04"]["installed_version"] is None
    assert by_host["PC-04"]["has_software_inventory"] is False
    assert result["computers_with_software"] == 3

    contains = _presence(match="contains")
    assert {row["hostname"] for row in contains["items"] if row["installed_version"]} == {"PC-01", "PC-02"}

    with pytest.raises(Exception) as bad_match:
        _presence(match="regex")
    assert getattr(bad_match.value, "status_code", None) == 400


def _receive_with_runtime(mac: str, hostname: str, runtime: dict | None, timestamp: int):
    payload = inventory.InventoryPayload(
        hostname=hostname,
        system_serial=f"SYS-{hostname}",
        mac_address=mac,
        current_user="CORP\\user",
        user_login="CORP\\user",
        user_full_name="User Name",
        ip_primary="10.10.1.11",
        ip_list=["10.10.1.11"],
        cpu_model="CPU1",
        ram_gb=16,
        logical_disks=[{"mountpoint": "C:\\", "total_gb": 100, "free_gb": 40, "percent": 60}],
        storage=[{"name": "SSD", "health_status": "Healthy", "size_gb": 256}],
        report_type="full_snapshot",
        timestamp=timestamp,
        last_seen_at=timestamp,
        agent_runtime=runtime,
    )
    assert inventory.receive_inventory(payload, x_api_key=AGENT_KEY)["success"] is True


def test_fleet_health_flags_silent_old_and_broken_agents(app_env):
    healthy = {
        "agent_version": "1.4.14",
        "sidecars": {"fs_egress": {"enabled": True, "alive": True, "pending": 0, "dead_letter": 0}, "scan": {"alive": True}},
    }
    broken = {
        "agent_version": "1.4.14",
        "sidecars": {"fs_egress": {"enabled": True, "alive": False, "pending": 0, "dead_letter": 40}, "scan": {"alive": True}},
    }
    _receive_with_runtime("AA-BB-CC-DD-EE-01", "PC-OK", healthy, T0 - 60)
    _receive_with_runtime("AA-BB-CC-DD-EE-02", "PC-BROKEN", broken, T0 - 120)
    _receive_with_runtime("AA-BB-CC-DD-EE-03", "PC-OLD", {"agent_version": "1.4.11"}, T0 - 90)
    _receive_with_runtime("AA-BB-CC-DD-EE-04", "PC-SILENT", healthy, T0 - 20 * 86400)
    for index, host in enumerate(("PC-OK", "PC-BROKEN", "PC-OLD", "PC-SILENT"), start=1):
        _bind(app_env, f"AA-BB-CC-DD-EE-0{index}", host, "Tyumen")

    result = inventory.get_fleet_health(current_user=_user(), db_id_selected="DB1", scope="selected", limit=500)

    assert result["computers_total"] == 4
    assert result["latest_version"] == "1.4.14"
    assert result["age_buckets"]["silent"] == 1 and result["age_buckets"]["online"] == 3
    issues = {row["hostname"]: set(row["issues"]) for row in result["problems"]}
    assert "PC-OK" not in issues
    assert issues["PC-BROKEN"] == {"fs_dead", "dead_letter"}
    assert issues["PC-OLD"] == {"old_version", "no_egress"}
    assert issues["PC-SILENT"] == {"silent"}
    assert result["sidecars"]["dead_letter_total"] == 40
    assert [row["hostname"] for row in result["problems"]][0] == "PC-SILENT"

def test_heartbeat_preserves_the_software_projection_without_rewrite(app_env):
    # Agents ship software collections only inside full snapshots; heartbeats
    # never carry them. A heartbeat must therefore leave the projection exactly
    # as the last full snapshot built it: same rows, no rewrite, still searchable.
    mac = "AA-BB-CC-DD-EE-01"
    _receive(mac, "PC-01", [("Adobe Reader", "23.8.1")])
    _bind(app_env, mac, "PC-01", "Tyumen")
    with app_session(app_env["url"]) as session:
        before = session.execute(
            text("SELECT id, updated_at FROM inventory_software_items ORDER BY id")
        ).all()

    store = AppInventoryStore(database_url=app_env["url"])
    heartbeat_payload = {
        "mac_address": mac,
        "hostname": "PC-01",
        "report_type": "heartbeat",
        "timestamp": T0,
    }
    assert store.upsert_host(heartbeat_payload) is True

    with app_session(app_env["url"]) as session:
        after = session.execute(
            text("SELECT id, updated_at FROM inventory_software_items ORDER BY id")
        ).all()
    assert after == before
    assert _search()["total"] == 1


def test_presence_counts_unversioned_install_and_empty_inventory_is_known(app_env):
    _receive("AA-BB-CC-DD-EE-01", "PC-01", [("Adobe Reader", "")])
    _receive("AA-BB-CC-DD-EE-02", "PC-02", [])
    _bind(app_env, "AA-BB-CC-DD-EE-01", "PC-01", "Tyumen")
    _bind(app_env, "AA-BB-CC-DD-EE-02", "PC-02", "Moscow")

    presence = _presence(q="adobe reader")
    rows = {row["hostname"]: row for row in presence["items"]}
    assert rows["PC-01"]["installed"] is True
    assert rows["PC-01"]["installed_version"] is None
    assert rows["PC-02"]["installed"] is False
    assert rows["PC-02"]["has_software_inventory"] is True
    assert presence["computers_installed"] == 1
    assert presence["computers_with_software"] == 2
