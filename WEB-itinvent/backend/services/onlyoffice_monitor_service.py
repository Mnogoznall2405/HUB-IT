"""ONLYOFFICE Document Server infrastructure monitoring — portal side.

The DS host probe (`scripts/onlyoffice/oo_ds_monitor.py`) pushes one metrics payload
every probe cycle. This service persists the payloads, evaluates alert state
transitions (a probe evaluates thresholds too, but the portal is the authoritative
alerting boundary — it also sees probe *silence*, which the probe cannot report
about itself), and delivers notifications through the existing e-mail alerting
channel (SMTP_* env vars, same pattern as the portal export alerts).

Design rules:
- ingestion is cheap and never blocks the probe: validate, persist, enqueue evaluation;
- alerts fire on transitions only (ok->warning/critical, and recovery), never per-probe spam;
- probe silence is itself an alert — a dead probe means blind monitoring, which is
  how the 2026-12-09 disk-full incident went unnoticed until users were affected;
- everything is best-effort: monitoring must never break the portal.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_DATA_DIR = Path(__file__).resolve().parents[3] / "data"
_STATE_FILE = _DATA_DIR / "onlyoffice_monitor_state.json"
_HISTORY_FILE = _DATA_DIR / "onlyoffice_monitor_history.jsonl"
_HISTORY_MAX_LINES = 2000

_LEVELS = ("ok", "warning", "critical")


def _normalize_text(value: Any) -> str:
    return str(value or "").strip()


def monitor_token() -> str:
    return _normalize_text(os.getenv("ONLYOFFICE_MONITOR_TOKEN"))


def ingest_enabled() -> bool:
    return bool(monitor_token())


def silence_after_sec() -> int:
    try:
        return max(600, int(os.getenv("ONLYOFFICE_MONITOR_SILENCE_SEC", "2400") or 2400))
    except ValueError:
        return 2400


def _alert_recipients() -> str:
    return _normalize_text(os.getenv("ONLYOFFICE_ALERT_EMAIL")) or _normalize_text(os.getenv("PORTAL_EXPORT_ALERT_EMAIL"))


def send_email_alert(subject: str, body: str) -> bool:
    """Best-effort e-mail alert via SMTP_* env vars; never raises."""
    recipients = _alert_recipients()
    server = _normalize_text(os.getenv("SMTP_SERVER"))
    if not recipients or not server:
        logger.warning("ONLYOFFICE monitor alert skipped (no recipients/SMTP_SERVER): %s", subject)
        return False
    try:
        import smtplib
        from email.message import EmailMessage

        message = EmailMessage()
        message["Subject"] = subject
        message["From"] = _normalize_text(os.getenv("SMTP_FROM_EMAIL")) or _normalize_text(os.getenv("SMTP_USERNAME"))
        message["To"] = recipients
        message.set_content(body)
        port = int(_normalize_text(os.getenv("SMTP_PORT")) or 587)
        use_tls = _normalize_text(os.getenv("SMTP_USE_TLS")).lower() in ("1", "true", "yes", "on")
        username = _normalize_text(os.getenv("SMTP_USERNAME"))
        with smtplib.SMTP(server, port, timeout=30) as smtp:
            if use_tls:
                smtp.starttls()
            if username:
                smtp.login(username, os.getenv("SMTP_PASSWORD") or "")
            smtp.send_message(message)
        return True
    except Exception:
        logger.exception("ONLYOFFICE monitor: failed to send alert email")
        return False


class OnlyOfficeMonitorService:
    """Thread-safe persistence + alert state machine for DS probe payloads."""

    def __init__(self) -> None:
        self._lock = threading.Lock()

    def _load_state(self) -> dict[str, Any]:
        try:
            return json.loads(_STATE_FILE.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}

    def _save_state(self, state: dict[str, Any]) -> None:
        try:
            _STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
            tmp = _STATE_FILE.with_suffix(".tmp")
            tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, _STATE_FILE)
        except OSError:
            logger.exception("ONLYOFFICE monitor: failed to persist state")

    def ingest(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Persist one probe payload and evaluate alert transitions. Returns a summary."""
        if not isinstance(payload, dict) or not payload.get("probe_ts"):
            raise ValueError("invalid probe payload")
        now = time.time()
        with self._lock:
            state = self._load_state()
            levels: dict[str, str] = state.get("levels", {})
            fired: list[dict[str, Any]] = []

            reported = payload.get("alerts") if isinstance(payload.get("alerts"), list) else []
            current: dict[str, dict[str, Any]] = {}
            for item in reported:
                if isinstance(item, dict) and item.get("metric") and item.get("level") in ("warning", "critical"):
                    current[str(item["metric"])] = item

            # Transition detection: fire on appearance/escalation, resolve on disappearance.
            for metric, item in current.items():
                prev = levels.get(metric, "ok")
                level = str(item["level"])
                if _LEVELS.index(level) > _LEVELS.index(prev):
                    fired.append({"kind": "trigger", "metric": metric, "level": level, "message": item.get("message", "")})
                levels[metric] = level
            for metric, prev in list(levels.items()):
                if metric not in current and prev != "ok":
                    fired.append({"kind": "resolve", "metric": metric, "level": "ok", "message": ""})
                    levels[metric] = "ok"

            was_silent = bool(state.get("silent"))
            state["levels"] = levels
            state["last_payload"] = payload
            state["last_ingest_ts"] = now
            state["silent"] = False  # a live probe just reported
            self._save_state(state)
            self._append_history(payload)

        for event in fired:
            self._dispatch(event, payload)
        if was_silent:
            # The probe recovered from a silence episode — close it out loud.
            send_email_alert(
                "[HUB-IT] ONLYOFFICE monitoring probe recovered",
                "The Document Server monitoring probe is reporting again.",
            )
        return {"stored": True, "transitions": len(fired)}

    def check_silence(self) -> bool:
        """Fire (once per episode) when the probe stops reporting. Returns True when silent."""
        now = time.time()
        with self._lock:
            state = self._load_state()
            last = float(state.get("last_ingest_ts") or 0)
            if not last:
                return False  # never ingested — nothing deployed yet, not an incident
            silent = (now - last) > silence_after_sec()
            was = bool(state.get("silent"))
            if silent and not was:
                state["silent"] = True
                self._save_state(state)
            elif not silent and was:
                state["silent"] = False
                self._save_state(state)
        if silent and not was:
            send_email_alert(
                "[HUB-IT] ONLYOFFICE monitoring probe is silent",
                f"No metrics received from the Document Server probe for more than "
                f"{silence_after_sec() // 60} minutes (last contact: "
                f"{datetime.fromtimestamp(last, timezone.utc).isoformat(timespec='seconds')}).\n\n"
                "Monitoring is blind: disk exhaustion — the cause of the 2026-12-09 incident — "
                "would go unnoticed. Check the cron job and probe on the DS host.",
            )
        elif not silent and was:
            send_email_alert(
                "[HUB-IT] ONLYOFFICE monitoring probe recovered",
                "The Document Server monitoring probe is reporting again.",
            )
        return silent

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            state = self._load_state()
        payload = state.get("last_payload") or {}
        last = float(state.get("last_ingest_ts") or 0)
        return {
            "configured": ingest_enabled(),
            "last_ingest_ts": last or None,
            "silent": bool(state.get("silent")) or (bool(last) and (time.time() - last) > silence_after_sec()),
            "levels": state.get("levels", {}),
            "metrics": payload,
        }

    def _append_history(self, payload: dict[str, Any]) -> None:
        try:
            _HISTORY_FILE.parent.mkdir(parents=True, exist_ok=True)
            with _HISTORY_FILE.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps({"ingested": time.time(), "payload": payload}, ensure_ascii=False) + "\n")
            if _HISTORY_FILE.stat().st_size > 20 * 1024 * 1024:
                lines = _HISTORY_FILE.read_text(encoding="utf-8").splitlines()[-_HISTORY_MAX_LINES // 2:]
                _HISTORY_FILE.write_text("\n".join(lines) + "\n", encoding="utf-8")
        except OSError:
            logger.exception("ONLYOFFICE monitor: failed to append history")

    def _dispatch(self, event: dict[str, Any], payload: dict[str, Any]) -> None:
        host = payload.get("host", "ds")
        if event["kind"] == "trigger":
            subject = f"[HUB-IT] ONLYOFFICE {event['level']}: {event['metric']} on {host}"
            body = (
                f"Metric: {event['metric']}\nLevel: {event['level']}\nDetail: {event['message']}\n\n"
                f"Snapshot: {json.dumps(payload, ensure_ascii=False)[:1500]}\n\n"
                "Runbook: documentation/technical/ONLYOFFICE_CACHE_OPERATIONS.md"
            )
        else:
            subject = f"[HUB-IT] ONLYOFFICE recovered: {event['metric']} on {host}"
            body = f"Metric {event['metric']} returned to normal."
        send_email_alert(subject, body)


onlyoffice_monitor_service = OnlyOfficeMonitorService()
