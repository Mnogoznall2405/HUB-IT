"""Transactional operator-owned Inventory control state."""
from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from typing import Any, Callable

from backend.appdb.db import app_session
from backend.appdb.inventory_store import _normalize_mac
from backend.appdb.models import AppInventoryHost, AppJsonDocument

_LOCKS = tuple(threading.Lock() for _ in range(64))


def update_control(database_url: str, mac: str, change: Callable[[dict], Any]) -> Any:
    key = _normalize_mac(mac)
    with _LOCKS[hash(key) % len(_LOCKS)]:
        with app_session(database_url) as session:
            host = session.get(AppInventoryHost, key, with_for_update=True)
            if host is None or host.hidden_at is not None:
                raise LookupError("Computer not found")
            name = f"inventory-control-{key}.json"
            row = session.get(AppJsonDocument, name, with_for_update=True)
            state = json.loads(row.payload_json) if row else {}
            if not isinstance(state, dict):
                raise ValueError("Invalid inventory control state")
            result = change(state)
            if row is None:
                row = AppJsonDocument(file_name=name, kind="dict")
                session.add(row)
            row.payload_json = json.dumps(state, ensure_ascii=False)
            row.updated_at = datetime.now(timezone.utc)
            return result


def read_control(database_url: str, mac: str) -> dict:
    with app_session(database_url) as session:
        row = session.get(AppJsonDocument, f"inventory-control-{_normalize_mac(mac)}.json")
        state = json.loads(row.payload_json) if row else {}
        return state if isinstance(state, dict) else {}
