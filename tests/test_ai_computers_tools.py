"""Regression tests for inventory-agent computer AI tools."""
from __future__ import annotations

import importlib
import os
import sys
from pathlib import Path

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))
os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("ENVIRONMENT", "development")

computers_module = importlib.import_module("backend.ai_chat.tools.computers")
context_module = importlib.import_module("backend.ai_chat.tools.context")


def _ctx():
    return context_module.AiToolExecutionContext(
        bot_id="bot", bot_title="Bot", conversation_id="conv", run_id="run", user_id=5,
        user_payload={"id": 5, "role": "admin", "username": "admin"},
        effective_database_id="ITINVENT", enabled_tools=[], tool_settings={},
    )


def test_computers_search_uses_enriched_page_without_per_host_reload(monkeypatch):
    item = {
        "mac_address": "AA:BB:CC:00:00:01",
        "hostname": "WS-001",
        "status": "online",
        "last_seen_at": 1_700_000_000,
        "user_login": "ivanov",
        "uptime_seconds": 86400,
        "outlook": {"status": "warning", "total_outlook_size_bytes": 48 * 1024**3},
        "user_profile_sizes": {"profiles_count": 2, "total_size_bytes": 4 * 1024**3},
        "ops_health": {"pending_reboot": True, "pending_reboot_reasons": ["Windows Update"], "low_disk": False},
        "logical_disks": [],
        "storage": [],
    }
    monkeypatch.setattr(
        computers_module,
        "search_computers",
        lambda **kwargs: {"items": [item], "total": 1},
    )

    def _forbidden_load(_mac):
        raise AssertionError("per-host N+1 reload")

    monkeypatch.setattr(computers_module, "load_host", _forbidden_load)

    result = computers_module.ComputersSearchTool().execute(
        context=_ctx(),
        args=computers_module.ComputersSearchArgs(query="WS-001", field="identity"),
    )

    assert result.ok is True
    row = result.data["items"][0]
    assert row["health"]["pending_reboot"] is True
    assert row["health"]["pending_reboot_reasons"] == ["Windows Update"]


def test_computers_search_detail_still_loads_full_host(monkeypatch):
    monkeypatch.setattr(
        computers_module,
        "search_computers",
        lambda **kwargs: {"items": [{"mac_address": "AA:BB", "hostname": "WS-001"}], "total": 1},
    )
    calls = []

    def _load(mac):
        calls.append(mac)
        return {"mac_address": mac, "hostname": "WS-001", "outlook": {"active_stores": []}, "user_profile_sizes": {"profiles": []}}

    monkeypatch.setattr(computers_module, "load_host", _load)

    result = computers_module.ComputersSearchTool().execute(
        context=_ctx(),
        args=computers_module.ComputersSearchArgs(query="pst", field="outlook"),
    )

    assert result.ok is True
    assert calls == ["AA:BB"]

def test_computers_get_requires_identifier_in_schema():
    with pytest.raises(Exception):
        computers_module.ComputersGetArgs()


def test_identity_search_normalizes_formatted_mac(monkeypatch):
    captured = {}

    def _search(**kwargs):
        captured.update(kwargs)
        return {"items": [], "total": 0}

    monkeypatch.setattr(computers_module, "search_computers", _search)
    result = computers_module.ComputersSearchTool().execute(
        context=_ctx(),
        args=computers_module.ComputersSearchArgs(query="90-2E-16-6A-7E-C2", field="identity"),
    )
    assert result.ok is True
    assert captured["query"] == "902E166A7EC2"
