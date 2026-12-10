"""ONLYOFFICE monitor: alert state machine, silence detection, ingest endpoint auth."""
from __future__ import annotations

import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api.v1 import onlyoffice_monitor as monitor_api
from backend.services import onlyoffice_monitor_service as mon
from backend.services.onlyoffice_monitor_service import OnlyOfficeMonitorService


@pytest.fixture()
def service(tmp_path, monkeypatch):
    monkeypatch.setattr(mon, "_STATE_FILE", tmp_path / "state.json")
    monkeypatch.setattr(mon, "_HISTORY_FILE", tmp_path / "history.jsonl")
    return OnlyOfficeMonitorService()


def payload(alerts=(), host="ds-01"):
    return {
        "probe_ts": "2026-12-09T13:00:00+00:00",
        "host": host,
        "disk": {"used_pct": 50.0, "free_gb": 20.0, "inode_used_pct": 5.0},
        "cache": {"entries": 10, "total_mb": 100.0, "growth_mb_per_h": 1.0, "composition": {}},
        "forgotten": {"entries": 0, "total_mb": 0.0},
        "errors": {"conversion": 0, "callback": 0},
        "janitor": {"status_present": True, "age_hours": 1.0, "errors": 0},
        "alerts": list(alerts),
    }


@pytest.fixture()
def sent(monkeypatch):
    out = []
    monkeypatch.setattr(mon, "send_email_alert", lambda subject, body: out.append(subject) or True)
    return out


def test_new_warning_fires_once(service, sent):
    alert = {"metric": "disk_usage_pct", "level": "warning", "value": 75.0, "message": "disk_usage_pct=75%"}
    service.ingest(payload(alerts=[alert]))
    assert len(sent) == 1 and "warning" in sent[0]
    service.ingest(payload(alerts=[alert]))  # same state again — no repeat
    assert len(sent) == 1


def test_escalation_and_resolution_fire(service, sent):
    warn = {"metric": "disk_usage_pct", "level": "warning", "value": 75.0, "message": "w"}
    crit = {"metric": "disk_usage_pct", "level": "critical", "value": 90.0, "message": "c"}
    service.ingest(payload(alerts=[warn]))
    assert len(sent) == 1
    service.ingest(payload(alerts=[crit]))  # escalation fires
    assert len(sent) == 2 and "critical" in sent[1]
    service.ingest(payload(alerts=[]))  # recovery fires
    assert len(sent) == 3 and "recovered" in sent[2]


def test_deescalation_does_not_fire(service, sent):
    crit = {"metric": "cache_total_mb", "level": "critical", "value": 31000.0, "message": "c"}
    warn = {"metric": "cache_total_mb", "level": "warning", "value": 21000.0, "message": "w"}
    service.ingest(payload(alerts=[crit]))
    assert len(sent) == 1
    service.ingest(payload(alerts=[warn]))  # critical -> warning is not a new alarm
    assert len(sent) == 1


def test_independent_metrics_tracked_separately(service, sent):
    a = {"metric": "disk_usage_pct", "level": "warning", "value": 75.0, "message": "x"}
    b = {"metric": "forgotten_count", "level": "critical", "value": 150.0, "message": "y"}
    service.ingest(payload(alerts=[a, b]))
    assert len(sent) == 2
    service.ingest(payload(alerts=[b]))  # disk resolves, forgotten persists
    assert len(sent) == 3 and "recovered" in sent[2]


def test_silence_never_ingested_is_not_an_incident(service, sent):
    assert service.check_silence() is False
    assert sent == []


def test_silence_fires_once_then_recovers(service, sent, monkeypatch):
    service.ingest(payload())
    # fresh ingest — not silent
    assert service.check_silence() is False
    # rewind the ingest timestamp beyond the silence window
    state = service._load_state()
    state["last_ingest_ts"] = time.time() - mon.silence_after_sec() - 10
    service._save_state(state)
    assert service.check_silence() is True
    assert len(sent) == 1 and "silent" in sent[0]
    service.check_silence()  # same episode — no repeat
    assert len(sent) == 1
    # probe recovers
    service.ingest(payload())
    service.check_silence()
    assert len(sent) == 2 and "recovered" in sent[1]


# --- internal bell channel: SMTP-independent delivery -------------------------

@pytest.fixture()
def internal(monkeypatch):
    """Capture internal bell notifications; two admins on the portal."""
    monkeypatch.setattr(mon, "_admin_recipient_ids", lambda: [7, 9])
    out = []

    class FakeHub:
        @staticmethod
        def create_user_notification(**kwargs):
            out.append(kwargs)
            return "nid"

    import backend.services.hub_service as hub_mod
    monkeypatch.setattr(hub_mod, "hub_service", FakeHub())
    return out


def test_internal_alert_reaches_every_admin(service, sent, internal):
    alert = {"metric": "disk_usage_pct", "level": "warning", "value": 75.0, "message": "m"}
    service.ingest(payload(alerts=[alert]))
    # one episode x two admins, independent of the e-mail channel
    assert len(internal) == 2
    recipients = sorted(n["recipient_user_id"] for n in internal)
    assert recipients == [7, 9]
    assert all(n["event_type"] == "onlyoffice.monitor.alert" for n in internal)
    assert all(n["entity_type"] == "onlyoffice_monitor" for n in internal)
    assert all(n["entity_id"] == "disk_usage_pct" for n in internal)
    assert all("warning" in n["title"] for n in internal)


def test_internal_recovery_and_escalation_event_types(service, sent, internal):
    warn = {"metric": "cache_total_mb", "level": "warning", "value": 1.0, "message": "w"}
    crit = {"metric": "cache_total_mb", "level": "critical", "value": 2.0, "message": "c"}
    service.ingest(payload(alerts=[warn]))
    service.ingest(payload(alerts=[crit]))
    service.ingest(payload(alerts=[]))
    types = [n["event_type"] for n in internal]
    # trigger x2 admins, escalation x2 admins, recovery x2 admins
    assert types.count("onlyoffice.monitor.alert") == 4
    assert types.count("onlyoffice.monitor.recovery") == 2


def test_no_same_day_suppression_for_a_new_episode(service, sent, internal):
    """The transition machine is the dedup, not the calendar: a second genuine
    episode the same day must reach the admins - suppressing it would hide exactly
    the repeat incidents operations needs to see."""
    alert = {"metric": "disk_usage_pct", "level": "warning", "value": 75.0, "message": "m"}
    service.ingest(payload(alerts=[alert]))
    service.ingest(payload(alerts=[]))  # recovered
    service.ingest(payload(alerts=[alert]))  # NEW episode same day
    triggers = [n for n in internal if n["event_type"] == "onlyoffice.monitor.alert"]
    assert len(triggers) == 4  # 2 episodes x 2 admins


def test_email_failure_does_not_suppress_internal(service, internal, monkeypatch):
    monkeypatch.setattr(mon, "send_email_alert", lambda subject, body: False)
    alert = {"metric": "disk_usage_pct", "level": "critical", "value": 90.0, "message": "m"}
    service.ingest(payload(alerts=[alert]))
    assert len(internal) == 2


def test_internal_failure_does_not_suppress_email(service, sent, monkeypatch):
    monkeypatch.setattr(mon, "_admin_recipient_ids", lambda: [7])

    class BrokenHub:
        @staticmethod
        def create_user_notification(**kwargs):
            raise RuntimeError("db down")

    import backend.services.hub_service as hub_mod
    monkeypatch.setattr(hub_mod, "hub_service", BrokenHub())
    alert = {"metric": "disk_usage_pct", "level": "warning", "value": 75.0, "message": "m"}
    service.ingest(payload(alerts=[alert]))
    assert len(sent) == 1  # e-mail channel still fires


def test_zero_admins_does_not_crash(service, sent, monkeypatch):
    monkeypatch.setattr(mon, "_admin_recipient_ids", lambda: [])
    alert = {"metric": "disk_usage_pct", "level": "warning", "value": 75.0, "message": "m"}
    service.ingest(payload(alerts=[alert]))
    assert len(sent) == 1


def test_silence_carries_internal_event_types(service, sent, internal):
    service.ingest(payload())
    state = service._load_state()
    state["last_ingest_ts"] = time.time() - mon.silence_after_sec() - 10
    service._save_state(state)
    assert service.check_silence() is True
    silence_notes = [n for n in internal if n["event_type"] == "onlyoffice.monitor.silence"]
    assert len(silence_notes) == 2  # two admins
    assert all(n["entity_id"] == "probe" for n in silence_notes)
    # probe recovers: the all-clear is delivered internally too
    service.ingest(payload())
    service.check_silence()
    assert any(n["event_type"] == "onlyoffice.monitor.probe_recovery" for n in internal)


def test_invalid_payload_rejected(service):
    with pytest.raises(ValueError):
        service.ingest({"host": "ds-01"})  # missing probe_ts


# --- ingest endpoint auth ---

@pytest.fixture()
def client(monkeypatch, tmp_path):
    monkeypatch.setattr(mon, "_STATE_FILE", tmp_path / "state.json")
    monkeypatch.setattr(mon, "_HISTORY_FILE", tmp_path / "history.jsonl")
    monkeypatch.setenv("ONLYOFFICE_MONITOR_TOKEN", "test-secret")
    app = FastAPI()
    app.include_router(monitor_api.router, prefix="/api/v1/onlyoffice-monitor")
    return TestClient(app)


def test_ingest_rejects_wrong_token(client):
    response = client.post("/api/v1/onlyoffice-monitor/ingest", json=payload(),
                           headers={"Authorization": "Bearer wrong"})
    assert response.status_code == 403


def test_ingest_rejects_missing_token(client):
    response = client.post("/api/v1/onlyoffice-monitor/ingest", json=payload())
    assert response.status_code == 403


def test_ingest_accepts_correct_token(client):
    response = client.post("/api/v1/onlyoffice-monitor/ingest", json=payload(),
                           headers={"Authorization": "Bearer test-secret"})
    assert response.status_code == 200
    assert response.json()["stored"] is True


def test_ingest_disabled_accepts_and_drops(client, monkeypatch):
    monkeypatch.delenv("ONLYOFFICE_MONITOR_TOKEN")
    response = client.post("/api/v1/onlyoffice-monitor/ingest", json=payload())
    assert response.status_code == 200
    assert response.json()["stored"] is False
