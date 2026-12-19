"""Cold-page fast path parity for the default computers list (sqlite app-db boundary)."""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

BACKEND_ROOT = Path(__file__).resolve().parents[1] / "WEB-itinvent"
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

MODULE_PATH = Path(__file__).resolve().parents[1] / "WEB-itinvent" / "backend" / "api" / "v1" / "inventory.py"
SPEC = importlib.util.spec_from_file_location("inventory_fastpath_module", MODULE_PATH)
inventory = importlib.util.module_from_spec(SPEC)
assert SPEC is not None and SPEC.loader is not None
SPEC.loader.exec_module(inventory)

from backend.appdb.inventory_store import AppInventoryStore  # noqa: E402

TEST_ONLY_AGENT_CREDENTIAL = "test-only-agent-credential"
T0 = 1_710_000_500


@pytest.fixture(autouse=True)
def _configure_agent_key(monkeypatch):
    monkeypatch.setenv("ITINV_AGENT_API_KEYS", TEST_ONLY_AGENT_CREDENTIAL)
    monkeypatch.setenv("ITINV_AGENT_API_KEY", "")


def _user():
    return inventory.User(id=1, username="tester", role="admin", permissions=["computers.read", "computers.read_all"])


@pytest.fixture
def app_env(temp_dir, monkeypatch):
    database_url = f"sqlite:///{(Path(temp_dir) / 'inventory_fastpath.db').as_posix()}"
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


def _receive(mac: str, hostname: str, *, timestamp: int = T0 - 60, system_serial: str | None = None):
    payload = inventory.InventoryPayload(
        hostname=hostname,
        system_serial=system_serial or f"SYS-{mac}",
        mac_address=mac,
        current_user="CORP\\user",
        user_login="CORP\\user",
        user_full_name="User Name",
        ip_primary="10.10.1.11",
        ip_list=["10.10.1.11"],
        cpu_model="CPU1",
        ram_gb=16,
        logical_disks=[{"mountpoint": "C:\\", "total_gb": 100, "free_gb": 40, "percent": 60}],
        report_type="full_snapshot",
        timestamp=timestamp,
    )
    assert inventory.receive_inventory(payload, x_api_key=TEST_ONLY_AGENT_CREDENTIAL)["success"] is True


def _bind(env, mac: str, hostname: str, inv_no: str, db_id: str = "DB1"):
    store = AppInventoryStore(database_url=env["url"])
    assert store.bind_sql_context_row(
        mac_address=mac,
        hostname=hostname,
        db_id=db_id,
        context={"inv_no": inv_no, "branch_no": "101", "branch_name": "Tyumen", "model_name": "Dell"},
    )


def _search(**overrides):
    params = dict(
        request=None,
        response=None,
        current_user=_user(),
        db_id_selected="DB1",
        scope="selected",
        branch=None,
        status_filter=None,
        outlook_status=None,
        q=None,
        search_fields="",
        sort_by="hostname",
        sort_dir="asc",
        changed_only=False,
        include_hidden=False,
        hidden_only=False,
        hide_vm_172=False,
        limit=10,
        offset=0,
        include_summary=False,
        mobile_safe=False,
        view="",
    )
    params.update(overrides)
    return inventory.search_computers(**params)


def _clear_cache():
    inventory._computers_records_cache.clear()
    inventory._computers_flights.clear()
    inventory._computers_hot_keys.clear()


def test_cold_default_page_matches_legacy_and_decodes_only_page_plus_merge_aliases(app_env, monkeypatch):
    # 61 stored rows collapse to 60 visible cards: PC-00 has two NIC rows and must
    # still hydrate both aliases so the merge keeper/alias contract is unchanged.
    for index in range(60):
        mac = f"AA-BB-CC-DD-EE-{index:02X}"
        hostname = f"PC-{index:02d}"
        _receive(mac, hostname)
        _bind(app_env, mac, hostname, f"INV-{index:02d}")
    _receive("AA-BB-CC-DD-EE-F0", "PC-00", system_serial="SYS-AA-BB-CC-DD-EE-00")
    _bind(app_env, "AA-BB-CC-DD-EE-F0", "PC-00", "INV-00")
    _receive("AA-BB-CC-DD-EE-F1", "PC-010-unassigned")  # no SQL binding: unresolved visibility fallback must survive

    original_list_hosts = AppInventoryStore.list_hosts
    row_counts: list[int] = []

    def counting_list_hosts(self, *args, **kwargs):
        rows = original_list_hosts(self, *args, **kwargs)
        row_counts.append(len(rows))
        return rows

    monkeypatch.setattr(AppInventoryStore, "list_hosts", counting_list_hosts)
    scheduled: list[tuple] = []
    monkeypatch.setattr(
        inventory,
        "_schedule_computers_rebuild",
        lambda cache_key, version, build: scheduled.append((cache_key, version, build)),
    )
    original_fast = inventory._lightweight_unfiltered_hostname_page

    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", lambda **kwargs: None)
    _clear_cache()
    row_counts.clear()
    legacy = _search(limit=10, offset=10)
    legacy_rows = sum(row_counts)

    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", original_fast)
    _clear_cache()
    row_counts.clear()
    fast = _search(limit=10, offset=10)
    fast_rows = sum(row_counts)

    assert fast == legacy
    assert legacy_rows >= 60
    # ten page cards plus the one merge alias that intersects them at most, plus
    # the two merge-candidate payloads the identity-conflict guard must decode
    assert 0 < fast_rows <= 13
    assert fast_rows < legacy_rows // 3
    assert len(scheduled) == 1, "cold fast response must still warm the full base cache asynchronously"


def test_restricted_user_foreign_db_visibility_matches_legacy(app_env, monkeypatch):
    _receive("AA-BB-CC-DD-EE-10", "PC-own")
    _bind(app_env, "AA-BB-CC-DD-EE-10", "PC-own", "INV-own", "DB1")
    _receive("AA-BB-CC-DD-EE-11", "PC-foreign")
    _bind(app_env, "AA-BB-CC-DD-EE-11", "PC-foreign", "INV-foreign", "DB2")
    restricted = inventory.User(id=2, username="restricted", role="viewer", permissions=["computers.read"])

    def enforce_permission(user, permission):
        if permission not in set(getattr(user, "permissions", []) or []):
            raise inventory.HTTPException(status_code=403, detail="denied")

    monkeypatch.setattr(inventory, "ensure_user_permission", enforce_permission)
    monkeypatch.setattr(inventory, "_get_accessible_db_ids", lambda current_user: ["DB1", "DB2"])
    scheduled = []
    monkeypatch.setattr(inventory, "_schedule_computers_rebuild", lambda key, version, build: scheduled.append(1))
    original_fast = inventory._lightweight_unfiltered_hostname_page
    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", lambda **kwargs: None)
    _clear_cache()
    legacy = _search(current_user=restricted, limit=10)

    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", original_fast)
    _clear_cache()
    fast = _search(current_user=restricted, limit=10)

    assert fast == legacy
    assert [row["hostname"] for row in fast["items"]] == ["PC-own"]


def test_filtered_or_nondefault_sort_requests_do_not_use_fast_path(app_env, monkeypatch):
    _receive("AA-BB-CC-DD-EE-01", "PC-01")
    _bind(app_env, "AA-BB-CC-DD-EE-01", "PC-01", "INV-01")
    calls: list[dict] = []
    original = inventory._lightweight_unfiltered_hostname_page

    def spy(**kwargs):
        calls.append(kwargs)
        return original(**kwargs)

    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", spy)
    _search(q="PC")
    _search(sort_by="last_seen", q=None)
    _search(branch="Tyumen", q=None, sort_by="hostname")
    assert calls == []

def test_include_summary_uses_legacy_full_summary_not_fast_page(app_env, monkeypatch):
    for index in range(12):
        mac = f"AA-BB-CC-DD-EE-{index:02X}"
        hostname = f"PC-{index:02d}"
        _receive(mac, hostname)
        _bind(app_env, mac, hostname, f"INV-{index:02d}")
    calls = []
    original_fast = inventory._lightweight_unfiltered_hostname_page

    def disabled_fast(**kwargs):
        calls.append(kwargs)
        return None

    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", disabled_fast)
    _clear_cache()
    legacy = _search(limit=5, include_summary=True)

    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", original_fast)
    spy_calls = []

    def spy_fast(**kwargs):
        spy_calls.append(kwargs)
        return original_fast(**kwargs)

    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", spy_fast)
    _clear_cache()
    fast = _search(limit=5, include_summary=True)

    assert fast == legacy
    assert fast["total"] == 12
    assert fast["summary"]["total"] == 12
    assert spy_calls == [], "summary requests must not use page-only fast path"


def test_zero_host_inventory_returns_empty_page_not_crash(app_env):
    _clear_cache()
    result = _search(limit=10, offset=0)
    assert result["items"] == []
    assert result["total"] == 0


def test_warm_cache_hit_does_not_scan_fleet_for_fastpath_guard(app_env, monkeypatch):
    _receive("AA-BB-CC-DD-EE-01", "PC-01")
    _bind(app_env, "AA-BB-CC-DD-EE-01", "PC-01", "INV-01")
    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", lambda **kwargs: None)
    _clear_cache()
    cold = _search(limit=10)
    assert cold["total"] == 1

    original_fast = inventory._lightweight_unfiltered_hostname_page
    monkeypatch.setattr(inventory, "_lightweight_unfiltered_hostname_page", original_fast)
    plan_calls = []
    original_plan = inventory._software_visibility_plan

    def spy_plan(**kwargs):
        plan_calls.append(kwargs)
        return original_plan(**kwargs)

    monkeypatch.setattr(inventory, "_software_visibility_plan", spy_plan)
    warm = _search(limit=10)
    assert warm == cold
    assert plan_calls == [], "warm cache must be rejected before lightweight fleet/context scan"


def test_hostname_key_colliding_with_canonical_mac_falls_back_to_legacy(app_env):
    store = AppInventoryStore(database_url=app_env["url"])
    assert store.upsert_host({
        "hostname": "aabbccddeeff",
        "mac_address": "",
        "last_seen_at": T0 - 30,
        "report_type": "full_snapshot",
    })
    _receive("AA-BB-CC-DD-EE-FF", "PC-real-mac")
    plan = inventory._software_visibility_plan(current_user=_user(), db_id_selected="DB1", scope="selected")
    assert plan is None, "ambiguous exact-key collision must use the exact legacy enrichment path"
