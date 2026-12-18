"""Список компьютеров: строки одного ПК (разные MAC) сливаются в одну; ошибки привязки не прячутся."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[1] / "WEB-itinvent"
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

MODULE_PATH = BACKEND_ROOT / "backend" / "api" / "v1" / "inventory.py"
SPEC = importlib.util.spec_from_file_location("inventory_merge_card_hosts_module", MODULE_PATH)
inventory = importlib.util.module_from_spec(SPEC)
assert SPEC is not None and SPEC.loader is not None
SPEC.loader.exec_module(inventory)


def _row(mac, hostname, inv="100885", db="ITINVENT", seen=100, hidden=False):
    return {
        "mac_address": mac,
        "hostname": hostname,
        "inventory_inv_no": inv,
        "database_id": db,
        "last_seen_at": seen,
        "is_hidden": hidden,
    }


def test_same_card_and_hostname_merge_into_freshest_row():
    rows = [
        _row("AA0000000001", "TMN-ENG-0040", seen=10),
        _row("AA0000000002", "tmn-eng-0040", seen=50),
        _row("AA0000000003", "TMN-ENG-0040", seen=30),
    ]
    merged = inventory._merge_records_of_same_card(rows)
    assert [item["mac_address"] for item in merged] == ["AA0000000002"]
    assert merged[0]["merged_hosts_count"] == 3
    assert sorted(merged[0]["alias_macs"]) == ["AA0000000001", "AA0000000003"]


def test_different_hostnames_on_one_card_stay_separate():
    rows = [_row("AA0000000001", "TMN-LAW-0015", inv="101849"), _row("AA0000000002", "TMN-LAW-0047", inv="101849")]
    assert len(inventory._merge_records_of_same_card(rows)) == 2


def test_conflicting_system_serials_are_not_hidden_by_card_merge():
    rows = [
        {**_row("AA0000000001", "PC-1"), "system_serial": "BOARD-123"},
        {**_row("AA0000000002", "PC-1"), "system_serial": "BOARD-456"},
    ]
    result = inventory._merge_records_of_same_card(rows)
    assert {item["mac_address"] for item in result} == {"AA0000000001", "AA0000000002"}
    assert all(item["identity_conflict"] for item in result)
    assert all("identity_conflict" not in item for item in rows)


def test_distinct_registered_identities_or_hardware_stay_separate():
    rows = [
        {**_row("AA0000000001", "PC-1"), "inventory_identity": {"id": "id-1", "hardware_hash": "a" * 64}},
        {**_row("AA0000000002", "PC-1"), "inventory_identity": {"id": "id-2", "hardware_hash": "b" * 64}},
    ]
    result = inventory._merge_records_of_same_card(rows)
    assert len(result) == 2 and all(row["identity_conflict"] for row in result)


def test_unbound_other_card_and_hidden_rows_are_not_merged():
    rows = [
        _row("AA0000000001", "PC-1", inv=""),
        _row("AA0000000002", "PC-1", inv=""),
        _row("AA0000000003", "PC-2", inv="1", db="ITINVENT"),
        _row("AA0000000004", "PC-2", inv="1", db="SPB-ITINVENT"),
        _row("AA0000000005", "PC-3", inv="2"),
        _row("AA0000000006", "PC-3", inv="2", hidden=True),
    ]
    assert len(inventory._merge_records_of_same_card(rows)) == 6

def _unbound_pair():
    return [
        dict(
            _row(mac, "PC-SAME", inv="", db="", seen=i + 1),
            system_serial="BIOS-0832",
            network={"devices": [{"mac_address": "00-11-22-33-44-55", "physical": True, "virtual": False}]},
        )
        for i, mac in enumerate(("AA0000000001", "AA0000000002"))
    ]


def test_unbound_same_serial_and_physical_adapter_selects_latest_with_alias():
    rows = _unbound_pair()
    report = inventory._merge_records_of_same_card(rows)
    assert [row["mac_address"] for row in report] == ["AA0000000002"]
    assert report[0]["alias_macs"] == ["AA0000000001"]
    assert report[0]["merged_hosts_count"] == 2


def test_unbound_weak_or_cross_scope_matches_never_collapse():
    for change in (
        {"system_serial": "Unknown"},
        {"system_serial": "OTHER-0123"},
        {"network": {}},
        {"branch_name": "Different"},
        {"database_id": "OTHER"},
        {"is_hidden": True},
        {"last_seen_at": 1},
        {"inventory_identity": {"id": "stable"}},
        {"network": {"devices": [{"mac_address": "00-11-22-33-44-55", "virtual": True}]}},
        {"network": {"devices": [{"mac_address": "00-11-22-33-44-56", "virtual": False}]}},
    ):
        rows = _unbound_pair()
        rows[1].update(change)
        assert len(inventory._merge_records_of_same_card(rows)) == 2, change
