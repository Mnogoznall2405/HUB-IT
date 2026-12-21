"""Background integrity scan driver: persists only the latest summary and rotation cursor.

The scanner itself lives in ``my_files_integrity`` and is read-only; this module owns the
hourly cadence, the stop-event contract and the single ``json_documents`` row the admin
endpoint reads. A GET never starts a scan here or anywhere else.
"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timezone

from backend.appdb.db import app_session
from backend.appdb.models import AppJsonDocument
from backend.services.my_files_integrity import ScanLimitExceeded, scan_integrity
from backend.services.my_files_retention import save_option

logger = logging.getLogger("backend.services.my_files_integrity_monitor")

REPORT_KEY = "my_files.integrity.latest.json"


def read_report(session) -> dict:
    row = session.get(AppJsonDocument, REPORT_KEY)
    return json.loads(row.payload_json) if row else {}


def run_integrity_once(files, stop_event) -> None:
    database_url = files._database_url_or_raise()
    with app_session(database_url) as session:
        cursor = read_report(session).get("cursor", "")
    try:
        report, cursor = scan_integrity(files, cursor=cursor, stopped=stop_event.is_set)
    except InterruptedError:
        if stop_event.is_set():
            return
        raise
    except Exception as exc:
        logger.warning("my_files.integrity_scan_failed type=%s", type(exc).__name__)
        report = {
            "state": "limit" if isinstance(exc, ScanLimitExceeded) else "failed",
            "checked_at": datetime.now(timezone.utc).isoformat(),
        }
    if not stop_event.is_set():
        with app_session(database_url) as session:
            save_option(session, REPORT_KEY, {"cursor": cursor, "report": report})


def run_integrity_loop(files, stop_event) -> None:
    while not stop_event.is_set():
        try:
            run_integrity_once(files, stop_event)
        except Exception as exc:
            logger.warning("my_files.integrity_cycle_failed type=%s", type(exc).__name__)
        stop_event.wait(3600)
