"""Single-device pilot. A signal asks for a regular heartbeat, never a snapshot."""
from __future__ import annotations

import asyncio
import logging
import re
from contextlib import asynccontextmanager

from fastapi import WebSocket, WebSocketDisconnect
from sqlalchemy.engine import make_url

try:
    import psycopg
except ImportError:  # pragma: no cover - PostgreSQL deployments provide psycopg.
    psycopg = None

from backend import inventory_runtime
from backend.services import inventory_refresh

logger = logging.getLogger(__name__)
_busy = False


@asynccontextmanager
async def _subscribe(database_url: str):
    if psycopg is None:
        raise RuntimeError("PostgreSQL driver is unavailable")
    url = make_url(database_url)
    if url.get_backend_name() != "postgresql":
        raise RuntimeError("PostgreSQL required for Inventory notifications")
    dsn = url.set(drivername="postgresql").render_as_string(hide_password=False)
    async with await psycopg.AsyncConnection.connect(
        dsn,
        autocommit=True,
        connect_timeout=3,
        application_name="inventory-refresh-pilot",
    ) as conn:
        await conn.execute("LISTEN hubit_inventory_refresh_v1")

        async def wait():
            hit = False
            async for _ in conn.notifies(timeout=30, stop_after=1):
                hit = True
            return hit

        yield wait


def _checked_store(lookup, key, claim):
    uid = inventory_refresh.pilot_id()
    runtime = claim["agent_runtime"]
    if not uid or uid != runtime["inventory_agent_id"]:
        return None
    bound = lookup(key)
    if not bound or not inventory_runtime._bound_identity_matches(bound, claim["hostname"]):
        return None
    store = inventory_runtime._get_inventory_app_store()
    host = store.get_host(claim["mac_address"]) if store else None
    identity = (host or {}).get("inventory_identity") or {}
    if (not host or host.get("is_hidden") or host.get("hidden_at") is not None
            or str(host.get("hostname") or "").casefold() != claim["hostname"].casefold()
            or identity.get("id") != uid
            or identity.get("hardware_hash") != runtime["inventory_hardware_hash"]):
        return None
    try:
        store.check_identity(claim)
    except inventory_runtime.IdentityConflict:
        return None
    return store


async def _close(websocket: WebSocket, code: int) -> None:
    try:
        await asyncio.wait_for(websocket.close(code=code), 2)
    except (RuntimeError, OSError, WebSocketDisconnect, asyncio.TimeoutError):
        pass


async def _deliver(ws, store, claim, key, lookup, close):
    # LISTEN before catch-up: commits during connection setup cannot be missed.
    async with _subscribe(store.database_url) as wait:
        last = None
        signalled = True
        while True:
            current = await asyncio.to_thread(_checked_store, lookup, key, claim)
            if current is None or current.database_url != store.database_url:
                await close(1008)
                return
            pending = await asyncio.to_thread(inventory_refresh.pending_token, current, claim)
            if pending and pending != last:
                await asyncio.wait_for(ws.send_text("inventory.refresh"), 2)
                last = pending
            elif not signalled:
                await asyncio.wait_for(ws.send_text("inventory.keepalive"), 2)
            signalled = await wait()


async def serve(ws: WebSocket, lookup, shared_keys) -> None:
    global _busy
    key = ws.headers.get("x-api-key", "").strip()
    uid = ws.headers.get("x-inventory-id", "")
    name = ws.headers.get("x-inventory-host", "")
    mac = ws.headers.get("x-inventory-mac", "")
    hardware = ws.headers.get("x-inventory-hardware", "")
    if (_busy or not uid or uid != inventory_refresh.pilot_id() or not key or key in shared_keys
            or "origin" in ws.headers or ws.url.query or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,255}", name)
            or not re.fullmatch(r"(?:[0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2}", mac)
            or not re.fullmatch(r"[0-9a-f]{64}", hardware)):
        await _close(ws, 1008)
        return
    claim = {
        "report_type": "heartbeat",
        "hostname": name,
        "mac_address": mac,
        "agent_runtime": {"inventory_agent_id": uid, "inventory_hardware_hash": hardware},
    }
    try:
        store = await asyncio.to_thread(_checked_store, lookup, key, claim)
    except Exception:
        store = None
    if store is None or _busy:
        await _close(ws, 1008)
        return
    _busy = True
    close_sent = False

    async def close_once(code: int) -> None:
        nonlocal close_sent
        if close_sent:
            return
        close_sent = True
        await _close(ws, code)

    try:
        await asyncio.wait_for(ws.accept(), 3)
        reader = asyncio.create_task(ws.receive())
        sender = asyncio.create_task(_deliver(ws, store, claim, key, lookup, close_once))
        try:
            done, _ = await asyncio.wait((reader, sender), return_when=asyncio.FIRST_COMPLETED)
            if sender in done:
                await sender
            elif reader.result()["type"] != "websocket.disconnect":
                sender.cancel()
                await asyncio.gather(sender, return_exceptions=True)
                await close_once(1008)
        finally:
            for task in (reader, sender):
                task.cancel()
            await asyncio.gather(reader, sender, return_exceptions=True)
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.warning("Inventory refresh socket unavailable: %s", type(exc).__name__)
        await close_once(1011)
    finally:
        _busy = False
