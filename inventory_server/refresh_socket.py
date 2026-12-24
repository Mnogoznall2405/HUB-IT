"""Addressed hints for a regular heartbeat. HTTP and durable state remain authoritative."""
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
_KEEPALIVE = 30
_SEND_TIMEOUT = 2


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
        application_name="inventory-refresh",
    ) as conn:
        await conn.execute("LISTEN hubit_inventory_refresh_v1")

        yield conn.notifies()


class RefreshRelay:
    """One LISTEN connection per Inventory event loop, one coalescing hint per agent."""

    def __init__(self, concurrency: int):
        # Leave at least a quarter of uvicorn's connection budget for HTTP ingestion.
        self.capacity = min(300, max(0, concurrency * 3 // 4))
        self.clients: dict[str, asyncio.Event] = {}
        self._checks = asyncio.Semaphore(4)
        self._listener = None
        self._url = None

    async def check(self, lookup, key, claim):
        async with self._checks:
            return await asyncio.to_thread(_checked_store, lookup, key, claim)

    def register(self, uid, url):
        if uid in self.clients or len(self.clients) >= self.capacity or self._url not in (None, url):
            return None
        signal = self.clients[uid] = asyncio.Event()
        if self._listener is None:
            self._url = url
            self._listener = asyncio.create_task(self._listen(url))
        return signal

    async def stop(self):
        task, self._listener = self._listener, None
        self._url = None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def _listen(self, url):
        delay = 1
        while True:
            try:
                async with _subscribe(url) as notifications:
                    # Re-read durable requests after LISTEN, including commits during a reconnect.
                    for signal in self.clients.values():
                        signal.set()
                    async for notice in notifications:
                        delay = 1
                        signal = self.clients.get(notice.payload)
                        if signal is not None:
                            signal.set()
            except Exception as exc:
                logger.warning("Inventory notification listener unavailable: %s", type(exc).__name__)
            await asyncio.sleep(delay)
            delay = min(30, delay * 2)


def _checked_store(lookup, key, claim):
    runtime = claim["agent_runtime"]
    uid = runtime["inventory_agent_id"]
    bound = lookup(key)
    if not bound or not inventory_runtime._bound_identity_matches(bound, claim["hostname"]):
        return None
    store = inventory_runtime._get_inventory_app_store()
    try:
        host = store.check_identity(claim) if store else None
    except inventory_runtime.IdentityConflict:
        return None
    identity = (host or {}).get("inventory_identity") or {}
    if (not host or host.get("is_hidden") or host.get("hidden_at") is not None
            or str(host.get("hostname") or "").casefold() != claim["hostname"].casefold()
            or identity.get("id") != uid
            or identity.get("hardware_hash") != runtime["inventory_hardware_hash"]):
        return None
    return store.database_url, inventory_refresh.pending_token(store, claim)


async def _close(websocket: WebSocket, code: int) -> None:
    try:
        await asyncio.wait_for(websocket.close(code=code), 2)
    except (RuntimeError, OSError, WebSocketDisconnect, asyncio.TimeoutError):
        pass


async def _deliver(ws, relay, signal, url, claim, key, lookup, close):
    last = None
    deadline = asyncio.get_running_loop().time() + _KEEPALIVE
    while True:
        signal.clear()
        current = await relay.check(lookup, key, claim)
        if current is None or current[0] != url:
            await close(1008)
            return
        pending = current[1]
        loop = asyncio.get_running_loop()
        if pending and pending != last:
            await asyncio.wait_for(ws.send_text("inventory.refresh"), _SEND_TIMEOUT)
            last = pending
            deadline = loop.time() + _KEEPALIVE
        elif loop.time() >= deadline:
            await asyncio.wait_for(ws.send_text("inventory.keepalive"), _SEND_TIMEOUT)
            deadline = loop.time() + _KEEPALIVE
        try:
            await asyncio.wait_for(signal.wait(), max(0, deadline - loop.time()))
        except asyncio.TimeoutError:
            pass


async def serve(ws: WebSocket, lookup, relay: RefreshRelay) -> None:
    key = ws.headers.get("x-api-key", "").strip()
    uid = ws.headers.get("x-inventory-id", "")
    name = ws.headers.get("x-inventory-host", "")
    mac = ws.headers.get("x-inventory-mac", "")
    hardware = ws.headers.get("x-inventory-hardware", "")
    if (not inventory_refresh.valid_agent_id(uid) or not key or len(key) > 1024
            or "origin" in ws.headers or ws.url.query or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,255}", name)
            or not re.fullmatch(r"(?:[0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2}", mac)
            or not re.fullmatch(r"[0-9a-f]{64}", hardware)):
        await _close(ws, 1008)
        return
    if len(relay.clients) >= relay.capacity or uid in relay.clients:
        await _close(ws, 1013)
        return
    claim = {
        "report_type": "heartbeat",
        "hostname": name,
        "mac_address": mac,
        "agent_runtime": {"inventory_agent_id": uid, "inventory_hardware_hash": hardware},
    }
    try:
        checked = await asyncio.wait_for(relay.check(lookup, key, claim), 5)
    except Exception:
        checked = None
    if checked is None:
        await _close(ws, 1008)
        return
    url = checked[0]
    signal = relay.register(uid, url)
    if signal is None:
        await _close(ws, 1013)
        return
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
        sender = asyncio.create_task(_deliver(ws, relay, signal, url, claim, key, lookup, close_once))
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
        relay.clients.pop(uid, None)
        if not relay.clients:
            await relay.stop()
