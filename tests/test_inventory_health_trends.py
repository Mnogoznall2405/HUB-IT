from backend.services.inventory_health import DAY, HOUR, diagnostics, incident_states, observe, shared_monitors, software_status
from backend.services.inventory_incidents import advance, configure, delivered, public_rule
from backend.services.inventory_rollout import planning_report


NOW = DAY * 21_000


def test_consumption_needs_sustained_decline_and_sufficient_recent_days():
    def forecast(values, age=0):
        history = [{"at": NOW - (len(values) - i - 1 + age) * DAY, "free_gb": v} for i, v in enumerate(values)]
        return diagnostics({"resource_history": history, "ops_health": {"system_drive_free_gb": values[-1]}}, NOW)

    assert forecast([18, 17, 16, 15, 14, 13, 12])["disk_forecast"] == {
        "days_left": 12, "gb_per_day": 1, "days_observed": 7,
    }
    assert forecast([17, 16, 15, 14, 13, 12])["disk_forecast"] is None
    assert forecast([18, 18, 18, 12, 12, 12, 12])["disk_forecast"] is None
    assert forecast([18, 17, 16, 15, 14, 13, 25])["disk_forecast"] is None
    assert forecast([18, 17, 16, 15, 14, 13, 12], age=3)["disk_forecast"] is None


def test_distinct_measurements_confirm_pressure_not_heartbeat_replays():
    report = {"ops_health": {"system_drive_free_gb": 8, "system_drive_percent": 97.8}, "ram_used_percent": 94}
    host = dict(report)
    for t in [NOW - 2 * HOUR, NOW - 2 * HOUR + 90, NOW - HOUR]:
        host["resource_history"] = observe(host, report, t)
    assert len(host["resource_history"]) == 2
    assert not incident_states(host, NOW)
    assert not any(item["confirmed"] for item in diagnostics(host, NOW)["issues"])
    host["resource_history"] = observe(host, report, NOW)
    assert incident_states(host, NOW) == {"ram": True, "disk": True}
    assert incident_states({**host, "ops_health": {}, "ram_used_percent": None}, NOW) == {}
    assert incident_states(host, NOW + DAY) == {}
    normal = {"ops_health": {"system_drive_free_gb": 20, "system_drive_percent": 70}, "ram_used_percent": 75}
    history = []
    for i in range(3):
        history = observe({"resource_history": history}, normal, NOW - (2 - i) * HOUR)
    assert incident_states({**normal, "resource_history": history}, NOW) == {"ram": False, "disk": False}
    assert {item["code"] for item in diagnostics(host, NOW)["issues"] if item["confirmed"]} == {
        "disk_low", "ram_pressure",
    }
    assert not diagnostics({**host, "ram_used_percent": 22, "ops_health": {}}, NOW)["issues"]
    assert not any(item["confirmed"] for item in diagnostics(host, NOW + DAY)["issues"])
    assert not diagnostics({"storage": [{"temperature": 255}], "ram_used_percent": "NaN"}, NOW)["issues"]


def test_duplicate_monitor_only_across_distinct_recent_cards():
    a = {"mac_address": "a", "last_full_snapshot_at": NOW, "monitors": [{"serial_number": "AB-123"}]}
    b = {**a, "mac_address": "b", "monitors": [{"serial_number": "ab123"}]}
    assert shared_monitors([a, a], NOW) == set()
    assert shared_monitors([a, b], NOW) == {"a", "b"}
    assert shared_monitors([a, {**b, "last_full_snapshot_at": NOW - DAY - 1}], NOW) == set()


def test_numeric_version_policy_is_conservative_with_portable_and_unparseable_versions():
    def check(*versions):
        items = [{"display_name": "Writer", "display_version": v} for v in versions]
        return software_status({"items": items, "portable": {"items": [{"display_name": "Writer"}]}}, "writer", "2.10")

    assert check("2.9") == {"status": "outdated", "installed_version": "2.9", "portable": True}
    assert check("2.9", "2.10.0")["status"] == "compliant"
    assert check("2.9", "2.10-rc1")["status"] == "unverified"
    assert check()["status"] == "missing"
    assert software_status({}, "Writer", "2.10")["status"] == "unknown"


def test_incident_retries_reuse_the_task_id_and_late_ack_cannot_close_next_episode():
    state = {}
    configure(state, enabled=True, actor_id=1, assignment={"owner_id": 3}, now=NOW)
    rev = state["automation"]["revision"]

    def submit(at, active):
        return advance(state, revision=rev, timestamp=NOW + at, signals={"disk": active})

    assert not submit(-1, True)
    [(code, task_id)] = submit(0, True)
    assert submit(1, True) == [(code, task_id)]
    delivered(state, code, task_id)
    assert not submit(2, True)
    assert not submit(1, False)
    assert not submit(3, True)
    assert not submit(4, False)
    assert public_rule(state)["incidents"][0]["recovered_at"] == NOW + 4
    [(code, new_id)] = submit(5, True)
    assert new_id != task_id
    delivered(state, code, task_id)
    assert submit(6, True) == [(code, new_id)]
    configure(state, enabled=False, actor_id=1, assignment=None, now=NOW + 7)
    assert not submit(8, True)


def test_rollout_splits_legacy_and_upgrade_without_approving_ambiguous_or_incomplete_machines():
    def host(index, version):
        return {
            "hostname": f"PC-{index}", "mac_address": f"AA:BB:CC:DD:EE:{index:02X}",
            "last_seen_at": NOW - 120, "last_full_snapshot_at": NOW - HOUR,
            "ops_health": {"system_drive_free_gb": 8},
            "agent_runtime": {"agent_version": version, "inventory_queue_depth": 0,
                              "inventory_dead_letter_depth": 0, "scan_dead_letter_depth": 0,
                              "scan_outbox_depth": 0, "sidecars": {"scan": {"alive": True}}},
        }

    versions = ["1.4.26", "1.4.28", "1.4.29", "1.4.31", "1.4.27", "1.4.26", "1.4.26", "1.4.26", "1.4.30"]
    rows = [host(i, version) for i, version in enumerate(versions)]
    rows[2]["agent_runtime"]["scan_outbox_depth"] = 1
    rows[5]["agent_runtime"].pop("inventory_dead_letter_depth")
    rows[6]["hostname"] = "pc-7.example"
    report = planning_report(rows, NOW, 720, 20)
    assert report["channels"] == {"migration": 4, "upgrade": 3, "current": 1, "unsupported": 1}
    assert report["hold_counts"] == {"ambiguous": 2, "queues": 1, "unknown": 1, "unsupported": 1}
    assert report["needs_preflight"] == 3
    assert {item["hostname"] for item in report["items"] if not item["holds"]} == {"PC-0", "PC-1", "PC-8"}
    assert report["total"] == 8


def test_rollout_holds_merged_visible_record():
    host = {"hostname": "PC-A", "mac_address": "AA-BB-CC-DD-EE-11",
            "agent_runtime": {"agent_version": "1.4.30"}}
    report = planning_report([host], NOW, 720, 20, visible={"AABBCCDDEE11": {"merged_hosts_count": 2}})
    assert "identity" in report["items"][0]["holds"]
