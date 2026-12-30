"""Tests for inventory ops_health and rare software inventory scheduling."""

from __future__ import annotations

import json
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace

import pytest

import agent as inventory_agent


@pytest.mark.parametrize(("first", "second", "expected"), [
    (None, None, []),
    ([], [""], []),
    (None, [r"\??\C:\Windows\example.dll", ""], ["pending_file_rename"]),
    (["a", ""], ["b", "c"], ["pending_file_rename"]),
    (PermissionError(), None, ["pending_file_rename_unknown"]),
    (["a", ""], PermissionError(), ["pending_file_rename_unknown"]),
    (None, "not a multi-string", ["pending_file_rename_unknown"]),
])
def test_pending_rename_checks_both_windows_queues(monkeypatch, first, second, expected):
    queues = {"PendingFileRenameOperations": first, "PendingFileRenameOperations2": second}

    def read_value(key, name):
        value = queues[name]
        if value is None:
            raise FileNotFoundError
        if isinstance(value, Exception):
            raise value
        return value, 7 if isinstance(value, list) else 1

    monkeypatch.setattr(inventory_agent, "_reg_key_exists", lambda *_: False)
    monkeypatch.setattr(inventory_agent, "winreg", SimpleNamespace(
        HKEY_LOCAL_MACHINE="machine", REG_MULTI_SZ=7,
        OpenKey=lambda *_: nullcontext(), QueryValueEx=read_value,
    ))
    assert inventory_agent.get_pending_reboot_info() == {
        "pending_reboot": bool(expected), "pending_reboot_reasons": expected,
    }


def test_build_ops_health_low_disk_and_system_drive(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SystemDrive", "C:")
    monkeypatch.setattr(inventory_agent, "PROGRAM_DATA_AGENT_ROOT", tmp_path / "Agent")
    monkeypatch.setattr(inventory_agent, "LEGACY_PROGRAM_DATA_ROOT", tmp_path / "IT-Invent")
    monkeypatch.setattr(inventory_agent, "_load_reboot_reminder_state", lambda: {"last_sent_at": 123})
    monkeypatch.setattr(
        inventory_agent,
        "get_pending_reboot_info",
        lambda: {"pending_reboot": True, "pending_reboot_reasons": ["cbs_reboot_pending"]},
    )

    health = inventory_agent.build_ops_health(
        [
            {
                "device": "C:",
                "mountpoint": "C:\\",
                "free_gb": 2.5,
                "percent": 90.0,
            }
        ]
    )
    assert health["low_disk"] is True
    assert health["system_drive_free_gb"] == 2.5
    assert health["pending_reboot"] is True
    assert health["pending_reboot_reasons"] == ["cbs_reboot_pending"]
    assert health["last_reboot_reminder_at"] == 123
    assert health["agent_task_name"] == "HUB-IT Agent"
    assert health["legacy_itinvent_present"] is False


def test_software_inventory_due_respects_interval(monkeypatch, tmp_path: Path):
    state_path = tmp_path / "software_inventory_state.json"
    monkeypatch.setattr(inventory_agent, "_software_inventory_state_path", lambda: state_path)
    monkeypatch.setenv("ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS", "24")

    assert inventory_agent._software_inventory_due(1_000_000) is True
    state_path.write_text(json.dumps({"collected_at": 1_000_000 - 100}), encoding="utf-8")
    assert inventory_agent._software_inventory_due(1_000_000) is True
    state_path.write_text(
        json.dumps({
            "collected_at": 1_000_000 - 100,
            "filter_version": inventory_agent.SOFTWARE_INVENTORY_FILTER_VERSION,
        }),
        encoding="utf-8",
    )
    assert inventory_agent._software_inventory_due(1_000_000) is False
    assert inventory_agent._software_inventory_due(1_000_000 + 24 * 3600) is True

    monkeypatch.setenv("ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS", "0")
    assert inventory_agent._software_inventory_due(1_000_000 + 10**9) is False


def test_software_inventory_excludes_system_entries_and_keeps_user_apps(monkeypatch, tmp_path):
    uninstall = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
    sid = "S-1-5-21-42-42-42-1001"
    entries = {
        ("machine", uninstall): {
            "hidden": {"DisplayName": "Python Test Suite", "SystemComponent": 1},
            "child": {"DisplayName": "Office shared components", "ParentKeyName": "office"},
            "update": {"DisplayName": "GDR for SQL Server", "ReleaseType": "Безопасность"},
            "driver": {"DisplayName": "NVIDIA Graphics Driver 555.11"},
            "runtime": {"DisplayName": "Microsoft Visual C++ 2015-2022 Redistributable (x64)"},
            "office": {"DisplayName": "Microsoft 365 Apps", "Publisher": "Microsoft Corporation"},
        },
        ("users", f"{sid}\\{uninstall}"): {
            "teams": {"DisplayName": "Microsoft Teams", "SystemComponent": 0},
            "driver_utility": {"DisplayName": "Intel Driver & Support Assistant"},
        },
    }

    def open_key(root, path):
        if (root, path) in entries:
            return nullcontext(entries[root, path])
        base, _, child = path.rpartition("\\")
        return nullcontext(entries[root, base][child])

    monkeypatch.setattr(
        inventory_agent,
        "winreg",
        SimpleNamespace(
            HKEY_LOCAL_MACHINE="machine",
            HKEY_USERS="users",
            OpenKey=open_key,
            QueryInfoKey=lambda key: (len(key),),
            EnumKey=lambda key, index: list(key)[index],
            QueryValueEx=lambda key, name: (key[name], None),
        ),
    )
    monkeypatch.setattr(inventory_agent, "_enumerate_hku_user_sids", lambda: [sid])
    monkeypatch.setenv("ITINV_SOFTWARE_STORE_APPS_ENABLED", "1")
    monkeypatch.setenv("ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS", "24")
    monkeypatch.setattr(inventory_agent, "_powershell_json", lambda *args, **kwargs: [
        {"Name": "Microsoft.StorePurchaseApp", "Version": "1"},
        {"Name": "Microsoft.XboxGameOverlay", "Version": "1"},
        {"Name": "Microsoft.WindowsAppRuntime.1.8", "Version": "1"},
        {"Name": "Microsoft.WindowsCalculator", "Version": "1"},
        {"Name": "Contoso.WorkApp", "Version": "1"},
    ])
    state = tmp_path / "software_inventory_state.json"
    monkeypatch.setattr(inventory_agent, "_software_inventory_state_path", lambda: state)

    snapshot = inventory_agent.collect_software_inventory()

    assert {item["display_name"]: item["scope"] for item in snapshot["items"]} == {
        "Microsoft 365 Apps": "machine",
        "Microsoft Teams": "user",
        "Intel Driver & Support Assistant": "user",
        "Microsoft.WindowsCalculator": "store",
        "Contoso.WorkApp": "store",
    }
    assert snapshot["count"] == 5
    assert inventory_agent._software_inventory_due(snapshot["collected_at"]) is False


def test_failed_dead_letter_write_keeps_the_pending_inventory_report(monkeypatch, tmp_path: Path):
    """DINV-01: the only unacknowledged report must survive a failing dead-letter write."""
    pending_dir = tmp_path / "queue" / "pending"
    dead_dir = tmp_path / "queue" / "dead"
    pending_dir.mkdir(parents=True)
    dead_dir.mkdir(parents=True)
    monkeypatch.setattr(inventory_agent, "get_inventory_queue_dead_dir", lambda: dead_dir)
    report = pending_dir / "0000000001_report.json"
    report.write_text(json.dumps({"id": "r1", "payload": {"mac": "AA"}}), encoding="utf-8")
    original = report.read_bytes()

    real_write = inventory_agent._inventory_queue_write

    def disk_full(path, payload):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(inventory_agent, "_inventory_queue_write", disk_full)
    assert inventory_agent._inventory_queue_move_to_dead(report, {"id": "r1"}, "QUEUE_MAX_AGE") is False
    assert report.read_bytes() == original

    monkeypatch.setattr(inventory_agent, "_inventory_queue_write", real_write)
    assert inventory_agent._inventory_queue_move_to_dead(report, {"id": "r1"}, "QUEUE_MAX_AGE") is True
    assert not report.exists()
    assert len(list(dead_dir.glob("*.json"))) == 1


def test_inventory_post_requires_the_server_ack_before_the_report_is_dropped(monkeypatch):
    """DINV-02: HTTP 200 from a proxy page or an error JSON is not an acknowledgement."""
    class Reply:
        status_code = 200

        def __init__(self, body):
            self._body = body

        def raise_for_status(self):
            return None

        def json(self):
            if isinstance(self._body, Exception):
                raise self._body
            return self._body

    config = SimpleNamespace(server_url="https://hub.test/api/v1/inventory", api_key="k", timeout=1, ca_bundle=None)
    monkeypatch.setattr(inventory_agent.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(inventory_agent, "_requests_verify_arg", lambda _config: True)

    for body in (ValueError("<html>proxy</html>"), {"success": False}, ["not", "an", "object"]):
        monkeypatch.setattr(inventory_agent.requests, "post", lambda *a, _body=body, **k: Reply(_body))
        assert inventory_agent._post_payload({"mac": "AA"}, config) is False
    monkeypatch.setattr(inventory_agent.requests, "post", lambda *a, **k: Reply({"success": True, "inserted": 1}))
    assert inventory_agent._post_payload({"mac": "AA"}, config) is True
