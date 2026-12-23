"""Durable, narrowly scoped requests for a fresh Inventory snapshot."""
from __future__ import annotations

import logging
import re
import time
import uuid

from sqlalchemy import text

from backend.appdb.db import app_session, apply_postgres_local_timeouts
from backend.appdb.inventory_control import read_control, update_control
from backend.appdb.inventory_store import _normalize_mac

logger = logging.getLogger(__name__)


def valid_agent_id(uid: object) -> bool:
    return isinstance(uid, str) and bool(re.fullmatch(r"[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}", uid))


def notify_refresh(database_url: str, uid: str) -> None:
    # Only a hint. The committed refresh and HTTP heartbeat work without the relay.
    if not valid_agent_id(uid):
        return
    try:
        with app_session(database_url) as session:
            if session.get_bind().dialect.name == "postgresql":
                apply_postgres_local_timeouts(session, lock_timeout_ms=500, statement_timeout_ms=1500)
                session.execute(text("SELECT pg_notify('hubit_inventory_refresh_v1', :uid)"), {"uid": uid})
    except Exception as exc:
        logger.warning("Inventory refresh notification unavailable: %s", type(exc).__name__)


class RefreshRateLimited(Exception):
    pass


def request_refresh(store, host: dict, user_id: int, now: int) -> dict:
    mac = _normalize_mac(host.get("mac_address"))
    hostname = str(host.get("hostname") or "").strip().casefold()

    def change(state: dict) -> dict:
        previous = state.get("refresh")
        if isinstance(previous, dict):
            requested = int(previous.get("requested_at") or 0)
            if previous.get("hostname") == hostname:
                unexpired = now < int(previous.get("expires_at") or 0)
                completed = previous.get("completed_at") or host.get("last_inventory_refresh_id") == previous.get("id")
                if now < requested + 120 or (unexpired and not completed):
                    return {key: previous[key] for key in ("id", "requested_at", "expires_at")}
            elif now < requested + 120:
                raise RefreshRateLimited()
        state["refresh"] = {
            "id": uuid.uuid4().hex,
            "hostname": hostname,
            "actor_id": user_id,
            "requested_at": now,
            "expires_at": now + 600,
        }
        return {key: state["refresh"][key] for key in ("id", "requested_at", "expires_at")}

    result = update_control(store.database_url, mac, change)
    logger.info("Inventory refresh requested user=%s mac=%s correlation=%s", user_id, mac, result["id"])
    return result


def _pending_token(refresh: object, hostname: object, now: int) -> str | None:
    if not isinstance(refresh, dict) or refresh.get("completed_at"):
        return None
    token = refresh.get("id")
    if (
        not isinstance(token, str) or not re.fullmatch(r"[0-9a-f]{32}", token)
        or int(refresh.get("expires_at") or 0) <= now
        or not refresh.get("hostname")
        or refresh["hostname"] != str(hostname or "").strip().casefold()
    ):
        return None
    return token


def pending_token(store, payload: dict) -> str | None:
    state = read_control(store.database_url, payload.get("mac_address"))
    return _pending_token(state.get("refresh"), payload.get("hostname"), int(time.time()))


def refresh_ack(store, payload: dict) -> dict:
    runtime = payload.get("agent_runtime")
    if payload.get("report_type") != "heartbeat" or not isinstance(runtime, dict) or runtime.get("inventory_refresh_supported") is not True:
        return {}
    token = pending_token(store, payload)
    return {"inventory_refresh_id": token} if token else {}


def record_offer(database_url: str, mac: str, hostname: str, token: str) -> None:
    # The HTTP response is not proof that the agent started collecting.
    def change(state: dict) -> None:
        now = int(time.time())
        refresh = state.get("refresh")
        if _pending_token(refresh, hostname, now) == token:
            refresh.setdefault("offered_at", now)

    try:
        update_control(database_url, mac, change)
    except Exception as exc:
        logger.warning("Inventory refresh progress unavailable: %s", type(exc).__name__)


def progress(store, host: dict, now: int) -> dict | None:
    try:
        state = read_control(store.database_url, host["mac_address"])
        refresh = state.get("refresh")
        if not isinstance(refresh, dict) or not refresh.get("hostname") or refresh["hostname"] != str(host.get("hostname") or "").strip().casefold():
            return None
        if not _pending_token(refresh, host["hostname"], now) and refresh.get("id") != host.get("last_inventory_refresh_id"):
            return None
        return {k: refresh.get(k) for k in ("id", "offered_at", "completed_at")}
    except Exception as exc:
        logger.warning("Inventory refresh progress read unavailable: %s", type(exc).__name__)
        return None


def complete_refresh(store, mac: str, token: str, hostname: str, now: int) -> None:
    def change(state: dict) -> None:
        refresh = state.get("refresh")
        if _pending_token(refresh, hostname, now) == token:
            refresh["completed_at"] = now

    update_control(store.database_url, mac, change)
