from __future__ import annotations

import asyncio
import json
import logging
import re
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional

if sys.platform.startswith("win") and hasattr(asyncio, "WindowsSelectorEventLoopPolicy"):
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

project_root = Path(__file__).resolve().parent.parent
web_root = project_root / "WEB-itinvent"
if web_root.exists() and str(web_root) not in sys.path:
    sys.path.insert(0, str(web_root))
probe_root = project_root / "telegram_uia_probe"
if probe_root.exists() and str(probe_root) not in sys.path:
    sys.path.insert(0, str(probe_root))

from fastapi import FastAPI, BackgroundTasks, Header, HTTPException, Request, WebSocket, status
from fastapi.responses import HTMLResponse, JSONResponse, Response

from backend import inventory_runtime
from backend.appdb import agent_api_keys
from backend.appdb.db import get_app_engine
from backend.utils.upload_limits import read_json_body_limited

from . import refresh_socket
from .config import config
from .database import InventoryQueueStore
from .egress_store import EgressEventStore
from .worker import InventoryWorker

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("inventory-server")

store = InventoryQueueStore(db_path=config.db_path, recover_interrupted=True)


def _get_egress_store():
    """Prefer PostgreSQL via WEB appdb; SQLite only as last-resort fallback."""
    try:
        from backend.services.fs_egress_store_service import get_egress_store

        return get_egress_store()
    except Exception:
        pass
    import os as _os

    override = str(_os.getenv("FS_EGRESS_DB_PATH", "") or "").strip()
    if override:
        path = Path(override)
    else:
        path = Path(
            _os.getenv("FS_EGRESS_DATA_DIR", str(project_root / "data" / "fs_egress"))
        ) / "fs_egress.db"
    return EgressEventStore(db_path=path)


stop_event = threading.Event()
worker = InventoryWorker(store=store, config=config, stop_event=stop_event)
worker_lock = threading.RLock()


def _create_worker() -> InventoryWorker:
    return InventoryWorker(store=store, config=config, stop_event=stop_event)


def _extract_telegram_egress(
    chats: List[Dict[str, Any]],
    *,
    windows_user: str,
    computer_name: str,
) -> List[Dict[str, Any]]:
    try:
        from telegram_probe.sync import extract_outgoing_file_left
    except Exception:
        return []
    events: List[Dict[str, Any]] = []
    for chat in chats:
        events.extend(
            extract_outgoing_file_left(
                chat.get("messages") or [],
                chat_name=str(chat.get("chat_name") or ""),
                windows_user=windows_user,
                computer_name=computer_name,
                chat_id=str(chat.get("chat_id") or ""),
            )
        )
    return events


def ensure_worker_alive() -> InventoryWorker:
    global worker
    with worker_lock:
        if worker.is_alive():
            return worker
        stop_event.clear()
        current_worker = worker
        if isinstance(current_worker, threading.Thread) and current_worker.ident is not None:
            recovered = store.recover_owner(getattr(current_worker, "owner_id", ""))
            if recovered:
                logger.warning("Inventory queue recovered %s rows from dead worker thread", recovered)
            current_worker = _create_worker()
            worker = current_worker
        try:
            current_worker.start()
        except RuntimeError:
            current_worker = _create_worker()
            worker = current_worker
            current_worker.start()
        return current_worker


def _key_fingerprint(value: Optional[str]) -> str:
    return inventory_runtime._api_key_fingerprint(value)


def _agent_name_for_key(x_api_key: Optional[str]) -> str:
    """The computer a per-agent key is bound to; ``""`` for ring/invalid keys."""
    token = str(x_api_key or "").strip()
    if not token:
        return ""
    for name, bound_key in config.agent_api_keys.items():
        if bound_key == token:
            return name
    # DB store (app.agent_api_keys): auto-enrolled bindings beyond the env map.
    try:
        from backend.appdb import agent_api_keys
        from backend.appdb.db import get_app_engine, is_app_database_configured

        if is_app_database_configured():
            return agent_api_keys.lookup_name_by_key(get_app_engine(), token)
    except Exception:
        pass
    return ""


def _check_agent_key(x_api_key: Optional[str]) -> None:
    """Reject an unknown key: a shared-ring key or a bound per-agent key."""
    token = str(x_api_key or "").strip()
    if not token or (token not in set(config.api_keys) and not _agent_name_for_key(token)):
        logger.warning("Inventory ingest rejected unknown key fingerprint=%s", _key_fingerprint(token))
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid API key",
        )


def _check_agent_identity(x_api_key: Optional[str], agent_id: Optional[str]) -> None:
    """A key bound via ``INVENTORY_AGENT_API_KEYS`` may only act for its own computer."""
    bound = _agent_name_for_key(x_api_key)
    if bound and not inventory_runtime._bound_identity_matches(bound, agent_id):
        logger.warning(
            "Inventory ingest rejected key bound to computer=%s used for computer_name=%s",
            bound,
            str(agent_id or "").strip(),
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid API key",
        )


def _scope_computer_name(x_api_key: Optional[str], computer_name: str) -> str:
    """A bound key may only read its own computer's data; empty scope resolves to it."""
    bound = _agent_name_for_key(x_api_key)
    if not bound:
        return computer_name
    requested = str(computer_name or "").strip()
    if requested and not inventory_runtime._bound_identity_matches(bound, requested):
        raise HTTPException(status_code=403, detail="API key is bound to another computer")
    return requested or bound


def _reject_probe_readback(api_key_candidate: Optional[str]) -> None:
    """Agent ingest keys are write-only for DLP/probe data.

    Probe readback is available through the authenticated portal API, where user
    permissions and audit apply. Shared fleet ingest keys must not become
    fleet-wide readers when one agent endpoint is compromised.
    """
    _check_agent_key(api_key_candidate)
    raise HTTPException(status_code=403, detail="Probe readback requires the authenticated portal API")


def _check_agent_inventory_binding(x_api_key: Optional[str], mac_address: Optional[str]) -> None:
    """A bound key must not overwrite a host card owned by another computer.

    Identity is bound on ``hostname`` while inventory cards are keyed by
    ``mac_address``: hostname checks alone let a stolen key rewrite a foreign
    card. The target card's recorded owner hostname must match the bound
    identity (unregistered cards pass — a machine changing NIC/MAC is allowed).
    """
    bound = _agent_name_for_key(x_api_key)
    if not bound:
        return
    mac = str(mac_address or "").strip()
    if not mac:
        return
    try:
        host = inventory_runtime._get_inventory_host(mac)
    except Exception:
        host = None
    owner = str((host or {}).get("hostname") or "").strip()
    if owner and not inventory_runtime._bound_identity_matches(bound, owner):
        logger.warning(
            "Inventory ingest rejected key bound to computer=%s writing mac=%s owned by %s",
            bound,
            mac,
            owner,
        )
        raise HTTPException(status_code=403, detail="API key is bound to another computer")


@asynccontextmanager
async def lifespan(application: FastAPI):
    ensure_worker_alive()
    relay = refresh_socket.RefreshRelay(config.limit_concurrency)
    application.state.refresh_relay = relay
    try:
        yield
    finally:
        await relay.stop()
        stop_event.set()
        with worker_lock:
            current_worker = worker
        if current_worker.is_alive():
            current_worker.join(timeout=5)


app = FastAPI(title="Inventory Ingest Server", lifespan=lifespan)

_ready_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="inventory-ready")
_READY_STATS_TIMEOUT_SEC = 10.0


@app.get("/health")
async def health() -> dict:
    return {
        "status": "ok" if worker.is_alive() else "degraded",
        "worker_alive": worker.is_alive(),
    }


@app.get("/health/ready")
async def health_ready() -> dict:
    try:
        stats = await asyncio.wait_for(
            asyncio.get_running_loop().run_in_executor(_ready_executor, store.queue_stats),
            timeout=_READY_STATS_TIMEOUT_SEC,
        )
    except asyncio.TimeoutError:
        return {
            "status": "degraded",
            "queue_depth": None,
            "oldest_queued_age_sec": None,
            "dead_letter_count": None,
            "worker_alive": worker.is_alive(),
            "last_successful_flush_at": worker.last_successful_flush_at,
            "stats_timed_out": True,
        }
    return {
        "status": "ok" if worker.is_alive() else "degraded",
        "queue_depth": stats["queue_depth"],
        "oldest_queued_age_sec": stats["oldest_queued_age_sec"],
        "dead_letter_count": stats["dead_letter_count"],
        "worker_alive": worker.is_alive(),
        "last_successful_flush_at": worker.last_successful_flush_at,
    }


def _socket_owner(key: str) -> str:
    if not key or key in config.api_keys:
        return ""
    owners = [name for name, value in config.agent_api_keys.items() if value == key]
    if owners:
        return owners[0] if len(owners) == 1 else ""
    return agent_api_keys.inventory_socket_owner(get_app_engine(), key)


@app.get("/api/v1/inventory", include_in_schema=False)
def migration_readiness(
    x_api_key: Optional[str] = Header(None),
    x_inventory_host: str = Header(""),
    x_inventory_mac: str = Header(""),
    x_migration_task: str = Header(""),
) -> JSONResponse:
    # A read-only probe before MSI commit. Only Scan can authorize the actual task.
    key = (x_api_key or "").strip()
    if not key or key in config.api_keys or key in config.agent_api_keys.values():
        raise HTTPException(401, "Individual Inventory key required")
    owner = agent_api_keys.inventory_socket_owner(get_app_engine(), key)
    if not owner:
        raise HTTPException(401, "Individual Inventory key required")
    # Scan reports uppercase MACs without separators. Use Inventory's wire form for the lookup and reply.
    if re.fullmatch(r"[0-9A-F]{12}", x_inventory_mac):
        x_inventory_mac = "-".join(x_inventory_mac[i:i + 2] for i in range(0, 12, 2))
    if (owner != x_inventory_host or not re.fullmatch(r"[0-9a-f]{32}", x_migration_task)
            or not re.fullmatch(r"[0-9A-F][02468ACE](?:-[0-9A-F]{2}){5}", x_inventory_mac)
            or x_inventory_mac == "00-00-00-00-00-00"):
        raise HTTPException(409, "Inventory migration mismatch")
    if not worker.is_alive():
        raise HTTPException(503, "Inventory unavailable")
    card = inventory_runtime._get_inventory_host(x_inventory_mac)
    if not card or card.get("is_hidden") or str(card.get("hostname") or "").lower() != owner:
        raise HTTPException(409, "Inventory migration mismatch")
    return JSONResponse({"agent_id": owner, "task_id": x_migration_task, "inventory_mac": x_inventory_mac},
                        headers={"Cache-Control": "private, no-store"})


@app.websocket("/api/v1/inventory")
async def inventory_refresh_socket(websocket: WebSocket) -> None:
    await refresh_socket.serve(websocket, _socket_owner, websocket.app.state.refresh_relay)


@app.post("/api/v1/inventory")
def receive_inventory(
    payload: inventory_runtime.InventoryPayload,
    x_api_key: Optional[str] = Header(None),
    background_tasks: BackgroundTasks = None,
) -> dict:
    _check_agent_key(x_api_key)
    _check_agent_identity(x_api_key, payload.hostname)
    _check_agent_inventory_binding(x_api_key, payload.mac_address)
    payload_dict = inventory_runtime._model_dump(payload)
    try:
        dedupe_key = inventory_runtime.build_inventory_dedupe_key(payload_dict)
        identity_checked = inventory_runtime.check_inventory_identity(payload_dict)
    except inventory_runtime.IdentityConflict as exc:
        raise HTTPException(status_code=409, detail="Inventory identity conflict") from exc
    ensure_worker_alive()
    queued = store.enqueue(payload_dict, dedupe_key)
    duplicate = bool(queued.get("duplicate"))
    return {
        "success": True,
        "queued": True,
        "duplicate": duplicate,
        "message": "Inventory accepted" if not duplicate else "Inventory already queued",
        "retry_after_sec": 0,
        "queue_id": queued.get("id"),
        **(inventory_runtime.inventory_refresh_ack(payload_dict, background_tasks) if identity_checked else {}),
    }


def _ingest_fs_egress_events(events: List[Dict[str, Any]]) -> int:
    return _get_egress_store().ingest_file_left(events)


@app.post("/api/v1/inventory/fs-egress")
async def receive_fs_egress(request: Request, x_api_key: Optional[str] = Header(None)) -> dict:
    _check_agent_key(x_api_key)
    body = await read_json_body_limited(request)
    events = body.get("events") if isinstance(body, dict) else None
    if not isinstance(events, list):
        raise HTTPException(status_code=400, detail="events list required")
    bound = _agent_name_for_key(x_api_key)
    if bound:
        names = {str(e.get("computer_name") or "").strip() for e in events if isinstance(e, dict)}
        if not names or not all(
            inventory_runtime._bound_identity_matches(bound, name) for name in names
        ):
            raise HTTPException(status_code=403, detail="API key is bound to another computer")
    inserted = await asyncio.to_thread(_ingest_fs_egress_events, events)
    return {"success": True, "inserted": inserted}


@app.get("/api/v1/inventory/fs-egress")
def list_fs_egress(
    computer_name: str = "",
    channel: str = "",
    limit: int = 100,
    offset: int = 0,
    x_api_key: Optional[str] = Header(None),
) -> dict:
    _reject_probe_readback(x_api_key)
    computer_name = _scope_computer_name(x_api_key, computer_name)
    items = _get_egress_store().list_file_left(
        computer_name=computer_name,
        channel=channel,
        limit=limit,
        offset=offset,
    )
    return {"success": True, "items": items, "total": len(items)}


def _process_telegram_probe_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        from backend.services import fs_egress_store_service as web_store

        result = web_store.ingest_telegram_payload(payload)
        return {"success": True, **result}
    except Exception as exc:
        logger.warning("WEB telegram ingest failed, using local store: %s", exc)
    egress_store = _get_egress_store()
    computer_name = str(payload.get("computer_name") or "").strip() or "unknown"
    windows_user = str(payload.get("windows_user") or "").strip()
    chats = payload.get("chats") if isinstance(payload.get("chats"), list) else []
    chat_count = egress_store.upsert_telegram_chats(
        computer_name=computer_name,
        windows_user=windows_user,
        chats=chats,
    )
    egress_events = _extract_telegram_egress(
        chats, windows_user=windows_user, computer_name=computer_name
    )
    if egress_events:
        egress_store.ingest_file_left(egress_events)
    report_html = payload.get("report_html")
    if isinstance(report_html, str) and report_html.strip():
        egress_store.save_report(
            computer_name=computer_name,
            windows_user=windows_user,
            html=report_html,
        )
    media_items = payload.get("media") if isinstance(payload.get("media"), list) else []
    media_count = 0
    for item in media_items:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or f"media_{media_count}")
        b64 = item.get("content_base64")
        if not b64:
            continue
        import base64

        try:
            raw = base64.b64decode(b64)
        except Exception:
            continue
        egress_store.save_media(
            computer_name=computer_name,
            file_name=name,
            content=raw,
            content_type=str(item.get("content_type") or "application/octet-stream"),
        )
        media_count += 1
    return {
        "success": True,
        "chats": chat_count,
        "media": media_count,
        "egress": len(egress_events),
    }


@app.post("/api/v1/inventory/telegram-probe")
async def receive_telegram_probe(request: Request, x_api_key: Optional[str] = Header(None)) -> dict:
    _check_agent_key(x_api_key)
    payload = await read_json_body_limited(request)
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="JSON object required")
    _check_agent_identity(x_api_key, payload.get("computer_name"))
    return await asyncio.to_thread(_process_telegram_probe_payload, payload)


@app.get("/api/v1/inventory/telegram-probe")
def list_telegram_probe(
    computer_name: str = "",
    limit: int = 100,
    x_api_key: Optional[str] = Header(None),
) -> dict:
    _reject_probe_readback(x_api_key)
    computer_name = _scope_computer_name(x_api_key, computer_name)
    return {
        "success": True,
        "chats": _get_egress_store().list_telegram_chats(computer_name=computer_name, limit=limit),
    }


@app.get("/api/v1/inventory/telegram-probe/report")
def telegram_probe_report(computer_name: str, x_api_key: Optional[str] = Header(None)):
    _reject_probe_readback(x_api_key)
    computer_name = _scope_computer_name(x_api_key, computer_name)
    row = _get_egress_store().get_report(computer_name)
    if not row:
        raise HTTPException(status_code=404, detail="report not found")
    return HTMLResponse(content=row.get("html") or "")


def _process_browser_probe_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        from backend.services import fs_egress_store_service as web_store

        result = web_store.ingest_browser_payload(payload)
        return {"success": True, **result}
    except Exception as exc:
        logger.warning("WEB browser ingest failed, using local store: %s", exc)
    egress_store = _get_egress_store()
    computer_name = str(payload.get("computer_name") or "").strip() or "unknown"
    windows_user = str(payload.get("windows_user") or "").strip()
    visits = payload.get("visits") if isinstance(payload.get("visits"), list) else []
    focus_events = (
        payload.get("focus_events") if isinstance(payload.get("focus_events"), list) else []
    )
    visit_count = egress_store.ingest_browser_visits(
        computer_name=computer_name,
        windows_user=windows_user,
        visits=visits,
        focus_events=focus_events,
    )
    media_items = payload.get("media") if isinstance(payload.get("media"), list) else []
    media_count = 0
    for item in media_items:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or f"browser_{media_count}")
        b64 = item.get("content_base64")
        if not b64:
            continue
        import base64

        try:
            raw = base64.b64decode(b64)
        except Exception:
            continue
        egress_store.save_browser_media(
            computer_name=computer_name,
            file_name=name,
            content=raw,
            content_type=str(item.get("content_type") or "image/png"),
        )
        media_count += 1
    return {
        "success": True,
        "visits": visit_count,
        "media": media_count,
        "computer_name": computer_name,
    }


@app.post("/api/v1/inventory/browser-probe")
async def receive_browser_probe(request: Request, x_api_key: Optional[str] = Header(None)) -> dict:
    _check_agent_key(x_api_key)
    payload = await read_json_body_limited(request)
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="JSON object required")
    _check_agent_identity(x_api_key, payload.get("computer_name"))
    return await asyncio.to_thread(_process_browser_probe_payload, payload)


@app.get("/api/v1/inventory/browser-probe")
def list_browser_probe(
    computer_name: str = "",
    category: str = "",
    limit: int = 100,
    offset: int = 0,
    x_api_key: Optional[str] = Header(None),
) -> dict:
    _reject_probe_readback(x_api_key)
    computer_name = _scope_computer_name(x_api_key, computer_name)
    items = _get_egress_store().list_browser_visits(
        computer_name=computer_name,
        category=category,
        limit=limit,
        offset=offset,
    )
    return {"success": True, "items": items, "total": len(items)}


def _process_max_probe_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        from backend.services import fs_egress_store_service as web_store

        result = web_store.ingest_max_payload(payload)
        return {"success": True, **result}
    except Exception as exc:
        logger.warning("WEB max ingest failed, using local store: %s", exc)
    egress_store = _get_egress_store()
    computer_name = str(payload.get("computer_name") or "").strip() or "unknown"
    windows_user = str(payload.get("windows_user") or "").strip()
    chats = payload.get("chats") if isinstance(payload.get("chats"), list) else []
    chat_count = egress_store.upsert_max_chats(
        computer_name=computer_name,
        windows_user=windows_user,
        chats=chats,
    )
    media_items = payload.get("media") if isinstance(payload.get("media"), list) else []
    media_count = 0
    for item in media_items:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or f"max_{media_count}")
        b64 = item.get("content_base64")
        if not b64:
            continue
        import base64

        try:
            raw = base64.b64decode(b64)
        except Exception:
            continue
        egress_store.save_max_media(
            computer_name=computer_name,
            file_name=name.replace("\\", "/").split("/")[-1],
            content=raw,
            content_type=str(item.get("content_type") or "image/png"),
        )
        media_count += 1
    return {
        "success": True,
        "chats": chat_count,
        "media": media_count,
        "computer_name": computer_name,
    }


@app.post("/api/v1/inventory/max-probe")
async def receive_max_probe(request: Request, x_api_key: Optional[str] = Header(None)) -> dict:
    _check_agent_key(x_api_key)
    payload = await read_json_body_limited(request)
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="JSON object required")
    _check_agent_identity(x_api_key, payload.get("computer_name"))
    return await asyncio.to_thread(_process_max_probe_payload, payload)


@app.get("/api/v1/inventory/max-probe")
def list_max_probe(
    computer_name: str = "",
    limit: int = 100,
    x_api_key: Optional[str] = Header(None),
) -> dict:
    _reject_probe_readback(x_api_key)
    computer_name = _scope_computer_name(x_api_key, computer_name)
    return {
        "success": True,
        "chats": _get_egress_store().list_max_chats(computer_name=computer_name, limit=limit),
    }


@app.get("/api/v1/inventory/max-probe/media/{computer_name}/{file_name}")
def max_probe_media(computer_name: str, file_name: str, x_api_key: Optional[str] = Header(None)):
    _reject_probe_readback(x_api_key)
    computer_name = _scope_computer_name(x_api_key, computer_name)
    safe_name = str(file_name or "").replace("\\", "/").split("/")[-1].strip()
    if not computer_name.strip() or not safe_name or ".." in safe_name:
        raise HTTPException(status_code=400, detail="invalid media path")
    row = _get_egress_store().get_max_media(computer_name=computer_name.strip(), file_name=safe_name)
    if not row or not row.get("content"):
        raise HTTPException(status_code=404, detail="media not found")
    return Response(
        content=row["content"],
        media_type=str(row.get("content_type") or "application/octet-stream"),
        headers={"Cache-Control": "private, max-age=3600"},
    )
