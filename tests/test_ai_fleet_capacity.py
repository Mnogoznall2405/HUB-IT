"""Boundary arithmetic and incomplete telemetry that a representative HTTP fixture misses."""
from backend.ai_chat.fleet_capacity import capacity_totals, volume_usage


def test_reserve_on_enlarged_volumes_not_initial_capacity():
    volumes = volume_usage({"logical_disks": [
        {"device": "C:", "total_gb": 100, "free_gb": 2},
        {"device": "D:", "total_gb": 250, "free_gb": 50},
        {"device": "E:", "total_gb": 127.99, "free_gb": 25.59},
        {"device": "F:", "total_gb": 64, "free_gb": 0},
    ]}, fresh=True)
    # D: is at the target. E: needs only 0.008 GiB released, never round it down.
    assert [(v["volume"], v["cleanup_gb"], v["expand_gb"]) for v in volumes] == [
        ("C:", 18, 23), ("D:", 0, 0), ("E:", 0.01, 1), ("F:", 12.8, 16),
    ]
    totals = capacity_totals([{"volumes": volumes, "status": "fresh"}])
    assert totals["below_reserve_pc"] == 1 and totals["below_reserve_volumes"] == 3
    assert totals["expand_gb"] == 40


def test_invalid_duplicate_skipped_and_stale_volumes_are_not_purchase_demand():
    disk = {"device": "C:", "total_gb": 100, "free_gb": 2}
    host = {"logical_disks": [disk, {**disk, "device": "c:\\"},
                             {"device": "D:", "total_gb": 100, "free_gb": 101},
                             {"device": "E:", "total_gb": 100, "free_gb": float("nan")},
                             {"device": "F:", "total_gb": 100, "free_gb": False}]}
    stale = volume_usage(host, fresh=False)
    assert len(stale) == 1 and stale[0]["expand_gb"] is None and stale[0]["cleanup_gb"] is None
    assert volume_usage({**host, "last_full_collection": {"collector_skipped": {"logical_disks": "timeout"}}},
                        fresh=True) == []
    host["logical_disks"].append({**disk, "free_gb": 45})
    assert volume_usage(host, fresh=True) == []
    totals = capacity_totals([{"volumes": stale, "status": "stale"}, {"volumes": [], "status": "fresh"}])
    assert totals["unassessed_pc"] == 2 and totals["expand_gb"] is None and totals["used_gb"] is None
