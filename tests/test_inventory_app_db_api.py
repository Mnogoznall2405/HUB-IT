from __future__ import annotations
import importlib.util
from pathlib import Path
import sys

import pytest

BACKEND_ROOT = Path(__file__).resolve().parents[1] / "WEB-itinvent"
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))


MODULE_PATH = Path(__file__).resolve().parents[1] / "WEB-itinvent" / "backend" / "api" / "v1" / "inventory.py"
SPEC = importlib.util.spec_from_file_location("inventory_app_db_module", MODULE_PATH)
inventory = importlib.util.module_from_spec(SPEC)
assert SPEC is not None and SPEC.loader is not None
SPEC.loader.exec_module(inventory)

from backend.services import inventory_binding  # noqa: E402

TEST_AGENT_API_KEY = "test-inventory-agent-key"


@pytest.fixture(autouse=True)
def _configure_agent_key(monkeypatch):
    monkeypatch.setenv("ITINV_AGENT_API_KEYS", TEST_AGENT_API_KEY)
    monkeypatch.setenv("ITINV_AGENT_API_KEY", "")


def test_inventory_api_has_no_shared_default_key(monkeypatch):
    monkeypatch.setenv("ITINV_AGENT_API_KEYS", "")
    monkeypatch.setenv("ITINV_AGENT_API_KEY", "")

    assert inventory._load_agent_api_keys() == []
    assert inventory._is_valid_agent_api_key(TEST_AGENT_API_KEY) is False


def _sqlite_url(temp_dir: str) -> str:
    return f"sqlite:///{(Path(temp_dir) / 'inventory_app.db').as_posix()}"


def _user():
    return inventory.User(
        id=1,
        username="tester",
        role="admin",
        permissions=["computers.read", "computers.read_all"],
    )


def test_inventory_changes_summary_uses_index_rows_and_bounded_event_decode(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    store = inventory.AppInventoryStore(database_url=database_url)
    now_ts = 1_800_000_000
    for idx in range(5):
        store.append_change_event({
            "event_id": f"event-{idx}",
            "detected_at": now_ts - idx,
            "mac_address": "AA-BB-CC-DD-EE-01",
            "hostname": "PC-01",
            "change_types": ["monitors"],
            "diff": {"monitors": {"before": ["old"], "after": ["new"]}},
            "before_signature": {"large": "x" * 500},
            "after_signature": {"large": "y" * 500},
            "report_type": "full_snapshot",
        })
    monkeypatch.setattr(inventory, "_get_inventory_app_store", lambda: store)
    calls = []
    original = inventory.AppInventoryStore.list_change_events

    def spy_list_change_events(self, *args, **kwargs):
        calls.append(kwargs)
        return original(self, *args, **kwargs)

    monkeypatch.setattr(inventory.AppInventoryStore, "list_change_events", spy_list_change_events)

    result = inventory._build_inventory_changes_summary(now_ts)

    assert result["totals"]["changed_24h"] == 1
    assert len(result["latest_events"]) == 5
    assert result["latest_events"][0]["event_id"] == "event-0"
    assert "before_signature" in result["latest_events"][0]
    assert calls, "latest page must be loaded through the bounded full-row query"
    assert all(call.get("event_ids") for call in calls)
    assert sum(len(call["event_ids"]) for call in calls) == 5


def test_inventory_changes_summary_scoped_filter_uses_exact_hostname_host_keys(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    store = inventory.AppInventoryStore(database_url=database_url)
    now_ts = 1_800_000_000
    rows = [
        ("visible-mac", "AA-BB-CC-DD-EE-01", "PC-01"),
        ("hidden-mac", "AA-BB-CC-DD-EE-02", "PC-02"),
        ("visible-host", "", "nomac-pc"),
    ]
    for event_id, mac, hostname in rows:
        store.append_change_event({
            "event_id": event_id,
            "detected_at": now_ts,
            "mac_address": mac,
            "hostname": hostname,
            "change_types": ["monitors"],
            "diff": {},
            "before_signature": {},
            "after_signature": {},
            "report_type": "full_snapshot",
        })
    monkeypatch.setattr(inventory, "_get_inventory_app_store", lambda: store)

    result = inventory._build_inventory_changes_summary(
        now_ts,
        allowed_host_keys={"AABBCCDDEE01", "nomac-pc"},
    )

    assert result["totals"]["changed_24h"] == 2
    assert {row["event_id"] for row in result["latest_events"]} == {"visible-mac", "visible-host"}


def test_inventory_changes_endpoint_applies_database_visibility_without_read_all(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    store = inventory.AppInventoryStore(database_url=database_url)
    now_ts = 1_800_000_000
    for event_id, mac in (
        ("visible", "AA-BB-CC-DD-EE-01"),
        ("foreign", "AA-BB-CC-DD-EE-02"),
    ):
        store.append_change_event({
            "event_id": event_id,
            "detected_at": now_ts,
            "mac_address": mac,
            "hostname": event_id.upper(),
            "change_types": ["monitors"],
            "diff": {},
            "before_signature": {},
            "after_signature": {},
            "report_type": "full_snapshot",
        })
    monkeypatch.setattr(inventory, "_get_inventory_app_store", lambda: store)
    monkeypatch.setattr(inventory.it_object_branch_scope, "computer_scope", lambda current_user: None)
    monkeypatch.setattr(inventory, "_can_read_all_databases", lambda current_user: False)
    monkeypatch.setattr(
        inventory,
        "_software_visibility_records",
        lambda **kwargs: {"AABBCCDDEE01": {"mac_address": "AABBCCDDEE01"}},
    )
    limited_user = inventory.User(
        id=2,
        username="limited",
        role="viewer",
        permissions=["computers.read"],
    )

    result = inventory.get_inventory_changes(
        limit=10,
        current_user=limited_user,
        db_id_selected="DB1",
    )

    assert result["totals"]["changed_24h"] == 1
    assert [row["event_id"] for row in result["latest_events"]] == ["visible"]


def test_inventory_endpoints_support_app_db_backend(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)

    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(inventory, "get_local_store", lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("local_store should not be used")))
    monkeypatch.setattr(inventory.time, "time", lambda: 1_710_000_500)
    monkeypatch.setattr(inventory, "ensure_user_permission", lambda *args, **kwargs: None)
    monkeypatch.setattr(inventory, "_get_database_name_map", lambda: {"DB1": "РћСЃРЅРѕРІРЅР°СЏ Р‘Р”"})
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda current_user: ["DB1"])
    monkeypatch.setattr(
        inventory,
        "_resolve_sql_context",
        lambda mac_address, hostname, db_id: {
            "branch_no": "101",
            "branch_name": "РўСЋРјРµРЅСЊ",
            "location_name": "РљР°Р±РёРЅРµС‚ 12",
            "employee_name": "РџРµС‚СЂРѕРІ Рђ.Рђ.",
            "inv_no": "101795",
            "model_name": "Dell OptiPlex 7090",
            "ip_address": "10.10.1.11",
        },
    )
    monkeypatch.setattr(inventory, "_resolve_network_link", lambda conn, mac_address, ip_list: None)

    first_payload = inventory.InventoryPayload(
        hostname="PC-01",
        system_serial="SYS-1",
        mac_address="AA-BB-CC-DD-EE-01",
        current_user="CORP\\petrov",
        user_login="CORP\\petrov",
        user_full_name="РџРµС‚СЂРѕРІ Рђ.Рђ.",
        ip_primary="10.10.1.11",
        ip_list=["10.10.1.11"],
        cpu_model="CPU1",
        ram_gb=16,
        monitors=[{"serial_number": "MON-1"}],
        storage=[{"serial_number": "SSD-1"}],
        logical_disks=[{"mountpoint": "C:\\"}],
        report_type="full_snapshot",
        timestamp=1_710_000_000,
    )
    second_payload = inventory.InventoryPayload(
        hostname="PC-01",
        system_serial="SYS-1",
        mac_address="AA-BB-CC-DD-EE-01",
        current_user="CORP\\petrov",
        user_login="CORP\\petrov",
        user_full_name="РџРµС‚СЂРѕРІ Рђ.Рђ.",
        ip_primary="10.10.1.11",
        ip_list=["10.10.1.11"],
        cpu_model="CPU1",
        ram_gb=16,
        monitors=[{"serial_number": "MON-2"}],
        storage=[{"serial_number": "SSD-1"}],
        logical_disks=[{"mountpoint": "C:\\"}],
        report_type="full_snapshot",
        timestamp=1_710_000_120,
    )

    assert inventory.receive_inventory(first_payload, x_api_key=TEST_AGENT_API_KEY)["success"] is True
    assert inventory.receive_inventory(second_payload, x_api_key=TEST_AGENT_API_KEY)["success"] is True

    changes = inventory.get_inventory_changes(limit=10)
    assert changes["totals"]["changed_24h"] == 1
    assert changes["latest_events"][0]["mac_address"] == "AA-BB-CC-DD-EE-01"
    assert "before_signature" in changes["latest_events"][0]
    assert "after_signature" in changes["latest_events"][0]

    # Список только читает привязки: карточку ITINVENT связывает фоновый цикл, а не запрос списка.
    card = {
        "inv_no": "101795",
        "mac_address": "AA-BB-CC-DD-EE-01",
        "network_name": "PC-01",
        "domain_name": "",
        "ip_address": "10.10.1.11",
        "model_name": "Dell OptiPlex 7090",
        "branch_no": "101",
        "branch_name": "РўСЋРјРµРЅСЊ",
        "location_name": "РљР°Р±РёРЅРµС‚ 12",
        "employee_name": "РџРµС‚СЂРѕРІ Рђ.Рђ.",
        "type_name": "системный блок",
    }
    binding_stats = inventory_binding.run_binding_cycle(
        inventory.AppInventoryStore(database_url=database_url),
        db_ids=["DB1"],
        pull=lambda db_id: [card],
    )
    assert binding_stats["bound_mac"] == 1

    computers = inventory.get_computers(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q=None,
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
    )
    assert len(computers) == 1
    assert computers[0]["hostname"] == "PC-01"
    assert computers[0]["branch_name"] == "РўСЋРјРµРЅСЊ"
    assert computers[0]["inventory_inv_no"] == "101795"
    assert computers[0]["inventory_model_name"] == "Dell OptiPlex 7090"
    assert computers[0]["has_hardware_changes"] is True

    cached_context = inventory.AppInventoryStore(database_url=database_url).get_sql_context(
        mac_address="AA-BB-CC-DD-EE-01",
        hostname="PC-01",
        db_id="DB1",
    )
    assert cached_context["inv_no"] == "101795"
    assert cached_context["model_name"] == "Dell OptiPlex 7090"
    batch_contexts = inventory.AppInventoryStore(database_url=database_url).list_sql_contexts(
        hosts=[{"mac_address": "AA-BB-CC-DD-EE-01", "hostname": "PC-01"}],
        db_ids=["DB1"],
    )
    assert batch_contexts[("AABBCCDDEE01", "pc-01", "DB1")]["inv_no"] == "101795"
    assert batch_contexts[("AABBCCDDEE01", "", "DB1")]["model_name"] == "Dell OptiPlex 7090"


def test_inventory_delete_computer_removes_host_and_related_rows(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)

    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(inventory, "get_local_store", lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("local_store should not be used")))
    monkeypatch.setattr(inventory.time, "time", lambda: 1_710_000_500)
    monkeypatch.setattr(inventory, "ensure_user_permission", lambda *args, **kwargs: None)
    monkeypatch.setattr(inventory, "_get_database_name_map", lambda: {"DB1": "Main"})
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda current_user: ["DB1"])
    monkeypatch.setattr(inventory, "_resolve_network_link", lambda conn, mac_address, ip_list: None)

    first = inventory.InventoryPayload(
        hostname="PC-01",
        system_serial="SYS-1",
        mac_address="AA-BB-CC-DD-EE-01",
        user_login="CORP\\petrov",
        report_type="full_snapshot",
        timestamp=1_710_000_000,
    )
    second = inventory.InventoryPayload(
        hostname="PC-01",
        system_serial="SYS-1",
        mac_address="AA-BB-CC-DD-EE-01",
        user_login="CORP\\petrov",
        ram_gb=32,
        report_type="full_snapshot",
        timestamp=1_710_000_120,
    )
    assert inventory.receive_inventory(first, x_api_key=TEST_AGENT_API_KEY)["success"] is True
    assert inventory.receive_inventory(second, x_api_key=TEST_AGENT_API_KEY)["success"] is True

    app_store = inventory.AppInventoryStore(database_url=database_url)
    assert len(app_store.list_change_events()) == 1

    result = inventory.delete_computer(mac_address="AA-BB-CC-DD-EE-01", current_user=_user())
    assert result["ok"] is True
    assert result["deleted"] is True

    assert app_store.list_hosts() == []
    assert app_store.list_change_events() == []
    computers = inventory.get_computers(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q=None,
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
    )
    assert computers == []

    try:
        inventory.delete_computer(mac_address="AA-BB-CC-DD-EE-01", current_user=_user())
        assert False, "expected 404"
    except inventory.HTTPException as exc:
        assert exc.status_code == 404


def test_inventory_heartbeat_deferred_updates_presence_without_full_rewrite(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)

    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(inventory, "get_local_store", lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("local_store should not be used")))

    first_payload = inventory.InventoryPayload(
        hostname="PC-02",
        system_serial="SYS-2",
        mac_address="AA-BB-CC-DD-EE-02",
        current_user="CORP\\ivanov",
        user_login="CORP\\ivanov",
        user_full_name="Иванов И.И.",
        ip_primary="10.10.1.22",
        ip_list=["10.10.1.22"],
        report_type="heartbeat",
        timestamp=1_710_000_000,
        health={"cpu_load_percent": 11},
    )
    deferred_payload = inventory.InventoryPayload(
        hostname="PC-02",
        system_serial="SYS-2",
        mac_address="AA-BB-CC-DD-EE-02",
        current_user="CORP\\ivanov",
        user_login="CORP\\ivanov",
        user_full_name="Иванов И.И.",
        ip_primary="10.10.1.22",
        ip_list=["10.10.1.22"],
        report_type="heartbeat",
        timestamp=1_710_000_200,
        health={"cpu_load_percent": 33},
    )

    first_result = inventory.receive_inventory(first_payload, x_api_key=TEST_AGENT_API_KEY)
    deferred_result = inventory.receive_inventory(deferred_payload, x_api_key=TEST_AGENT_API_KEY)
    host = inventory._get_inventory_host("AA-BB-CC-DD-EE-02")

    assert first_result["success"] is True
    assert first_result["deferred"] is False
    assert deferred_result == {
        "success": True,
        "deferred": True,
        "message": "Inventory heartbeat deferred",
        "retry_after_sec": 400,
    }
    assert host is not None
    assert host["timestamp"] == 1_710_000_000
    assert host["last_seen_at"] == 1_710_000_200
    assert host["report_type"] == "heartbeat"


def test_inventory_heartbeat_after_defer_window_persists_full_write(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)

    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(inventory, "get_local_store", lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("local_store should not be used")))

    first_payload = inventory.InventoryPayload(
        hostname="PC-03",
        system_serial="SYS-3",
        mac_address="AA-BB-CC-DD-EE-03",
        current_user="CORP\\sidorov",
        user_login="CORP\\sidorov",
        user_full_name="Сидоров С.С.",
        ip_primary="10.10.1.33",
        ip_list=["10.10.1.33"],
        report_type="heartbeat",
        timestamp=1_710_000_000,
        health={"cpu_load_percent": 9},
    )
    second_payload = inventory.InventoryPayload(
        hostname="PC-03",
        system_serial="SYS-3",
        mac_address="AA-BB-CC-DD-EE-03",
        current_user="CORP\\sidorov",
        user_login="CORP\\sidorov",
        user_full_name="Сидоров С.С.",
        ip_primary="10.10.1.44",
        ip_list=["10.10.1.44"],
        report_type="heartbeat",
        timestamp=1_710_000_700,
        health={"cpu_load_percent": 19},
    )

    inventory.receive_inventory(first_payload, x_api_key=TEST_AGENT_API_KEY)
    second_result = inventory.receive_inventory(second_payload, x_api_key=TEST_AGENT_API_KEY)
    host = inventory._get_inventory_host("AA-BB-CC-DD-EE-03")

    assert second_result["success"] is True
    assert second_result["deferred"] is False
    assert second_result["retry_after_sec"] == 0
    assert host is not None
    assert host["timestamp"] == 1_710_000_700
    assert host["last_seen_at"] == 1_710_000_700
    assert host["ip_primary"] == "10.10.1.44"


def test_inventory_app_db_indexes_profiles_and_outlook_files_for_fielded_search(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)

    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(inventory, "get_local_store", lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("local_store should not be used")))
    monkeypatch.setattr(inventory.time, "time", lambda: 1_710_000_500)
    monkeypatch.setattr(inventory, "ensure_user_permission", lambda *args, **kwargs: None)
    monkeypatch.setattr(inventory, "_get_database_name_map", lambda: {"DB1": "Main DB"})
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda current_user: ["DB1"])
    monkeypatch.setattr(
        inventory,
        "_resolve_sql_context",
        lambda mac_address, hostname, db_id: {
            "branch_no": "101",
            "branch_name": "Tyumen",
            "location_name": "Office 12",
            "employee_name": "Petrov A.A.",
            "ip_address": "10.10.1.11",
        },
    )
    monkeypatch.setattr(inventory, "_resolve_network_link", lambda conn, mac_address, ip_list: None)

    full_payload = inventory.InventoryPayload(
        hostname="PC-PROFILE-01",
        system_serial="SYS-P1",
        mac_address="AA-BB-CC-DD-EE-71",
        current_user="CORP\\active_user",
        user_login="CORP\\active_user",
        user_full_name="Active User",
        ip_primary="10.10.1.71",
        ip_list=["10.10.1.71"],
        report_type="full_snapshot",
        timestamp=1_710_000_000,
        user_profile_sizes={
            "profiles": [
                {
                    "user_name": "old.account",
                    "profile_path": r"C:\Users\old.account",
                    "total_size_bytes": 1234,
                    "files_count": 12,
                    "dirs_count": 3,
                    "partial": True,
                }
            ]
        },
        outlook={
            "source": "system_scan",
            "confidence": "high",
            "active_store": {
                "path": r"C:\Users\active_user\AppData\Local\Microsoft\Outlook\active.ost",
                "type": "ost",
                "size_bytes": 2048,
                "last_modified_at": 1_710_000_010,
            },
            "archives": [
                {
                    "path": r"D:\Mail\archive-2023.pst",
                    "type": "pst",
                    "size_bytes": 4096,
                    "last_modified_at": 1_710_000_020,
                }
            ],
            "total_outlook_size_bytes": 6144,
        },
    )
    heartbeat_payload = inventory.InventoryPayload(
        hostname="PC-PROFILE-01",
        system_serial="SYS-P1",
        mac_address="AA-BB-CC-DD-EE-71",
        current_user="CORP\\active_user",
        user_login="CORP\\active_user",
        user_full_name="Active User",
        ip_primary="10.10.1.71",
        ip_list=["10.10.1.71"],
        report_type="heartbeat",
        timestamp=1_710_000_200,
    )

    assert inventory.receive_inventory(full_payload, x_api_key=TEST_AGENT_API_KEY)["success"] is True
    assert inventory.receive_inventory(heartbeat_payload, x_api_key=TEST_AGENT_API_KEY)["success"] is True

    by_profile = inventory.search_computers(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q="old.account",
        search_fields="profiles",
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
        limit=50,
        offset=0,
        include_summary=True,
    )
    by_outlook = inventory.search_computers(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q="archive-2023.pst",
        search_fields="outlook",
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
        limit=50,
        offset=0,
        include_summary=True,
    )
    profile_does_not_match_identity = inventory.search_computers(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q="old.account",
        search_fields="identity",
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
        limit=50,
        offset=0,
        include_summary=True,
    )
    hostname_does_not_match_profiles = inventory.search_computers(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q="PC-PROFILE-01",
        search_fields="profiles",
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
        limit=50,
        offset=0,
        include_summary=True,
    )

    assert [row["hostname"] for row in by_profile["items"]] == ["PC-PROFILE-01"]
    assert by_profile["items"][0]["user_profile_sizes"]["profiles"][0]["user_name"] == "old.account"
    assert [row["hostname"] for row in by_outlook["items"]] == ["PC-PROFILE-01"]
    assert profile_does_not_match_identity["items"] == []
    assert hostname_does_not_match_profiles["items"] == []


def test_inventory_computers_uses_overlay_last_seen_after_deferred_heartbeat(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)

    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(inventory, "get_local_store", lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("local_store should not be used")))
    monkeypatch.setattr(inventory.time, "time", lambda: 1_710_000_500)
    monkeypatch.setattr(inventory, "ensure_user_permission", lambda *args, **kwargs: None)
    monkeypatch.setattr(inventory, "_get_database_name_map", lambda: {"DB1": "Основная БД"})
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda current_user: ["DB1"])
    monkeypatch.setattr(
        inventory,
        "_resolve_sql_context",
        lambda mac_address, hostname, db_id: {
            "branch_no": "101",
            "branch_name": "Тюмень",
            "location_name": "Кабинет 12",
            "employee_name": "Иванов И.И.",
            "ip_address": "10.10.1.22",
        },
    )
    monkeypatch.setattr(inventory, "_resolve_network_link", lambda conn, mac_address, ip_list: None)

    first_payload = inventory.InventoryPayload(
        hostname="PC-04",
        system_serial="SYS-4",
        mac_address="AA-BB-CC-DD-EE-04",
        current_user="CORP\\ivanov",
        user_login="CORP\\ivanov",
        user_full_name="Иванов И.И.",
        ip_primary="10.10.1.22",
        ip_list=["10.10.1.22"],
        report_type="heartbeat",
        timestamp=1_710_000_000,
        health={"cpu_load_percent": 11},
    )
    deferred_payload = inventory.InventoryPayload(
        hostname="PC-04",
        system_serial="SYS-4",
        mac_address="AA-BB-CC-DD-EE-04",
        current_user="CORP\\ivanov",
        user_login="CORP\\ivanov",
        user_full_name="Иванов И.И.",
        ip_primary="10.10.1.22",
        ip_list=["10.10.1.22"],
        report_type="heartbeat",
        timestamp=1_710_000_200,
        health={"cpu_load_percent": 15},
    )

    inventory.receive_inventory(first_payload, x_api_key=TEST_AGENT_API_KEY)
    inventory.receive_inventory(deferred_payload, x_api_key=TEST_AGENT_API_KEY)

    computers = inventory.get_computers(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q=None,
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
    )

    assert len(computers) == 1
    assert computers[0]["hostname"] == "PC-04"
    assert computers[0]["last_seen_at"] == 1_710_000_200
    assert computers[0]["status"] == "online"


def test_inventory_partial_sql_context_cache_keeps_unassigned_hosts_visible(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)

    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(inventory, "get_local_store", lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("local_store should not be used")))
    monkeypatch.setattr(inventory.time, "time", lambda: 1_710_000_500)
    monkeypatch.setattr(inventory, "ensure_user_permission", lambda *args, **kwargs: None)
    monkeypatch.setattr(inventory, "_get_database_name_map", lambda: {"DB1": "Main DB", "DB2": "Other DB"})
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda current_user: ["DB1", "DB2"])
    monkeypatch.setattr(inventory, "_open_network_lookup_connection", lambda: None)

    for suffix in ("81", "82"):
        payload = inventory.InventoryPayload(
            hostname=f"PC-{suffix}",
            mac_address=f"AA-BB-CC-DD-EE-{suffix}",
            ip_primary=f"10.10.1.{int(suffix)}",
            ip_list=[f"10.10.1.{int(suffix)}"],
            report_type="heartbeat",
            timestamp=1_710_000_000,
        )
        assert inventory.receive_inventory(payload, x_api_key=TEST_AGENT_API_KEY)["success"] is True

    inventory.AppInventoryStore(database_url=database_url).upsert_sql_context(
        mac_address="AA-BB-CC-DD-EE-81",
        hostname="PC-81",
        db_id="DB1",
        context={
            "branch_name": "Tyumen",
            "inv_no": "INV-81",
            "model_name": "Model 81",
        },
    )

    resolver_calls = []
    monkeypatch.setattr(
        inventory,
        "_resolve_sql_context",
        lambda mac_address, hostname, db_id: resolver_calls.append((mac_address, hostname, db_id)),
    )

    computers = inventory.get_computers(
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q=None,
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
    )

    assert [row["hostname"] for row in computers] == ["PC-81", "PC-82"]
    assert computers[0]["is_unassigned"] is False
    assert computers[1]["is_unassigned"] is True
    assert computers[1]["database_name"] == "Без привязки"
    assert resolver_calls == []

    detail = inventory.get_computer_detail(
        "AA-BB-CC-DD-EE-82",
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        section="full",
    )
    assert detail["hostname"] == "PC-82"
    assert detail["is_unassigned"] is True
    assert detail["database_name"] == "Без привязки"
    assert resolver_calls == []


def test_inventory_network_scope_maps_velg_subnet_without_sql_context(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)

    monkeypatch.setattr(inventory, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(inventory, "get_local_store", lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("local_store should not be used")))
    monkeypatch.setattr(inventory.time, "time", lambda: 1_710_000_500)
    monkeypatch.setattr(inventory, "ensure_user_permission", lambda *args, **kwargs: None)
    monkeypatch.setattr(inventory, "_get_database_name_map", lambda: {"ITINVENT": "ITINVENT"})
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda current_user: ["ITINVENT"])
    monkeypatch.setattr(inventory, "_open_network_lookup_connection", lambda: None)
    monkeypatch.setattr(inventory, "_resolve_sql_context", lambda *args, **kwargs: None)

    payload = inventory.InventoryPayload(
        hostname="velg-acc-0099",
        mac_address="AA-BB-CC-DD-EE-99",
        ip_primary="10.105.6.99",
        ip_list=["10.105.6.99"],
        report_type="heartbeat",
        timestamp=1_710_000_000,
    )
    assert inventory.receive_inventory(payload, x_api_key=TEST_AGENT_API_KEY)["success"] is True

    computers = inventory.get_computers(
        current_user=_user(),
        db_id_selected="ITINVENT",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q=None,
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
    )

    assert len(computers) == 1
    assert computers[0]["database_id"] == "ITINVENT"
    assert computers[0]["branch_name"] == "г.Тюмень, Велижанский тракт 6"
    assert computers[0]["assignment_source"] == "network_scope"
    assert computers[0]["is_unassigned"] is False
