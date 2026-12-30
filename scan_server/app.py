from __future__ import annotations

import asyncio
import json
import os
import logging
import re
import hashlib
import sqlite3
import socket
import sys
import threading
import time
import uuid
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional
from urllib.error import HTTPError, URLError
from urllib.request import Request as UrlRequest, urlopen

from fastapi import Cookie, Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import ClientDisconnect
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from agent_version import SCAN_ANALYSIS_VERSION, SCAN_OCR_PAGE_LIMIT, SCAN_TEXT_PAGE_LIMIT

from . import auto_update, computer_updates, fleet_update, pilot_update
from .agent_package import package_payload, resolve_agent_package
from .install_packages import (
    InstallPackageError,
    install_task_payload,
    list_install_packages,
    resolve_install_package,
)
from .config import config
from .database import ScanStore
from .memory_guard import get_process_rss_bytes
from .ocr import FOCUSED_REGION_DPI, MAX_FOCUSED_REGION_PIXELS, MAX_RENDERED_PAGE_PIXELS
from .patterns import list_patterns
from .pg_compat import begin_request_timings, get_request_timings
from .report_export import XLSX_MEDIA_TYPE, build_scan_task_incidents_excel
from .realtime import ScanRealtimeBroker
from .scan_view import InvalidScanView, ScanListView, coerce_optional_metrics_view, normalize_scan_list_view
from .system_metrics import SystemMetricsSampler, resolve_system_metrics_sample_interval_sec
from .worker import ScanWorker


def _parse_scan_list_view(value: Optional[str], *, default: str) -> str:
    try:
        return normalize_scan_list_view(value, default=default)  # type: ignore[arg-type]
    except InvalidScanView as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc) or "view must be 'summary' or 'detail'",
        ) from exc


def _parse_scan_projection(value: Optional[str], *, default: str) -> tuple[str, bool]:
    """Return the store projection plus a fail-closed mobile redaction flag."""
    if str(value or "").strip().lower() == "mobile":
        return ScanListView.summary.value, True
    return _parse_scan_list_view(value, default=default), False


_MOBILE_SCAN_FIELDS: Dict[str, tuple[str, ...]] = {
    "incident": (
        "id", "hostname", "branch", "file_name", "file_ext", "source_kind",
        "status", "severity", "category", "short_reason", "user_login",
        "user_full_name", "created_at",
    ),
    "review": (
        "id", "job_id", "agent_id", "hostname", "branch", "file_name",
        "source_kind", "status", "reason", "summary", "error_text",
        "created_at", "updated_at", "finished_at",
    ),
    "agent": (
        "agent_id", "hostname", "branch", "ip_address", "resolved_branch",
        "resolved_ip_address", "version", "status", "is_online", "last_seen_at",
        "updated_at", "queue_size", "queue_pending", "outbox_depth",
        "dead_letter_depth", "last_ingest_ok_at",
    ),
    "host": (
        "hostname", "branch", "ip_address", "incidents_total", "incidents_new",
        "top_severity", "last_incident_at", "top_exts", "top_source_kinds",
    ),
}


def _mobile_scan_page(payload: Dict[str, Any], kind: str) -> Dict[str, Any]:
    """Allowlist list data before it reaches a native process or its caches."""
    allowed = _MOBILE_SCAN_FIELDS[kind]
    items: List[Dict[str, Any]] = []
    for raw in payload.get("items") or []:
        if not isinstance(raw, dict):
            continue
        item = {key: raw.get(key) for key in allowed if key in raw}
        if kind == "agent":
            active = raw.get("active_task") if isinstance(raw.get("active_task"), dict) else None
            if active:
                item["active_task"] = {
                    key: active.get(key)
                    for key in ("command", "status")
                    if key in active
                }
        items.append(item)
    return {
        key: value
        for key, value in payload.items()
        if key != "items"
    } | {"items": items, "view": "mobile"}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("scan-server")
security_optional = HTTPBearer(auto_error=False)
AUTH_COOKIE_NAME = str(os.getenv("AUTH_COOKIE_NAME", "itinvent_access_token")).strip() or "itinvent_access_token"
PERM_SCAN_READ = "scan.read"
PERM_SCAN_ACK = "scan.ack"
PERM_SCAN_TASKS = "scan.tasks"


def _timing_headers_enabled() -> bool:
    """Fail-closed: only true/1/yes/on enable response timing headers; invalid в†’ false."""
    raw = str(os.getenv("SCAN_PERF_TIMING_HEADERS_ENABLED", "false") or "").strip().lower()
    return raw in {"1", "true", "yes", "on"}

if sys.platform.startswith("win") and hasattr(asyncio, "WindowsProactorEventLoopPolicy"):
    # SelectorEventLoop hits Win32 select() FD cap (~512) under heavy scan I/O.
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())


def _now_ts() -> int:
    return int(time.time())


class IngestPayload(BaseModel):
    agent_id: str
    hostname: str
    branch: Optional[str] = ""
    user_login: Optional[str] = ""
    user_full_name: Optional[str] = ""
    file_path: str
    file_name: Optional[str] = ""
    file_hash: Optional[str] = ""
    file_size: Optional[int] = 0
    source_kind: Optional[str] = "unknown"
    event_id: Optional[str] = ""
    scan_task_id: Optional[str] = ""
    text_excerpt: Optional[str] = ""
    pdf_slice_b64: Optional[str] = ""
    document_b64: Optional[str] = ""
    local_pattern_hits: Optional[List[Dict[str, Any]]] = None
    metadata: Optional[Dict[str, Any]] = None


class HeartbeatPayload(BaseModel):
    agent_id: str
    hostname: str
    branch: Optional[str] = ""
    ip_address: Optional[str] = ""
    version: Optional[str] = ""
    status: Optional[str] = "online"
    queue_pending: Optional[int] = 0
    last_seen_at: Optional[int] = None
    metadata: Optional[Dict[str, Any]] = None


class TaskCreatePayload(BaseModel):
    agent_id: str
    command: str
    payload: Optional[Dict[str, Any]] = None
    dedupe_key: Optional[str] = None


class ComputerUpdatePayload(BaseModel, extra='forbid'):
    hostname: str
    mac_address: str
    product: Literal['desktop', 'agent']
    current_version: str
    expected_version: str


class TaskResultPayload(BaseModel):
    agent_id: str
    status: str
    result: Optional[Dict[str, Any]] = None
    error_text: Optional[str] = ""


class IncidentAckPayload(BaseModel):
    ack_by: Optional[str] = ""


class IncidentBulkAckPayload(BaseModel):
    incident_ids: Optional[List[str]] = None
    filters: Optional[Dict[str, Any]] = None
    ack_by: Optional[str] = ""
    confirm_all: bool = False


store = ScanStore(
    db_path=config.db_path,
    archive_dir=config.archive_dir,
    task_ack_timeout_sec=config.task_ack_timeout_sec,
    agent_online_timeout_sec=config.agent_online_timeout_sec,
    resolve_agent_sql_context=config.resolve_agent_sql_context,
    job_processing_timeout_sec=config.job_processing_timeout_sec,
    sqlite_busy_timeout_ms=config.sqlite_busy_timeout_ms,
    sqlite_busy_retry_attempts=config.sqlite_busy_retry_attempts,
    sqlite_busy_retry_base_ms=config.sqlite_busy_retry_base_ms,
    database_url=config.database_url,
)
scan_realtime = ScanRealtimeBroker(store)
stop_event = threading.Event()
watchdog_stop_event = threading.Event()
worker: Optional[ScanWorker] = (
    ScanWorker(store=store, config=config, stop_event=stop_event)
    if config.scan_worker_enabled
    else None
)
watchdog_thread: Optional[threading.Thread] = None
startup_maintenance_thread: Optional[threading.Thread] = None
ingest_semaphore: Optional[asyncio.Semaphore] = None
ingest_semaphore_loop: Optional[asyncio.AbstractEventLoop] = None
# Held while the embedded worker runs so a standalone scan_server.worker_main
# cannot double-run claims/requeues alongside it (same lock file it takes).
worker_lock_handle: Optional[Any] = None
dashboard_cache_lock = threading.Lock()
dashboard_cache_payload: Optional[Dict[str, Any]] = None
dashboard_cache_ts = 0.0
dashboard_inflight_event: Optional[threading.Event] = None
dashboard_inflight_error: Optional[Exception] = None
web_auth_cache_lock = threading.Lock()
web_auth_cache: Dict[str, tuple[float, Dict[str, Any]]] = {}
SYSTEM_METRICS_INTERVAL_SEC = resolve_system_metrics_sample_interval_sec()
metrics_sampler: Optional[SystemMetricsSampler] = None


def _key_fingerprint(value: Optional[str]) -> str:
    token = str(value or "").strip()
    if not token:
        return "none"
    return hashlib.sha256(token.encode("utf-8", errors="ignore")).hexdigest()[:12]


def _agent_id_for_key(x_api_key: Optional[str]) -> str:
    """The agent a per-agent key is bound to; ``""`` for ring/invalid keys."""
    token = str(x_api_key or "").strip()
    if not token:
        return ""
    for agent_name, bound_key in config.agent_api_keys.items():
        if bound_key == token:
            return agent_name
    # DB store (app.agent_api_keys): auto-enrolled bindings beyond the env map.
    try:
        lookup = getattr(store, "agent_key_lookup_name", None)
        if callable(lookup):
            return lookup(token) or ""
    except Exception:
        pass
    return ""


def _check_agent_key(x_api_key: Optional[str]) -> None:
    """Reject an unknown key: a ring key (``SCAN_SERVER_API_KEYS``) or a bound per-agent key."""
    token = str(x_api_key or "").strip()
    if not token or (token not in set(config.api_keys) and not _agent_id_for_key(token)):
        logger.warning("Scan API rejected unknown key fingerprint=%s", _key_fingerprint(token))
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid API key",
        )


def _check_agent_identity(
    x_api_key: Optional[str],
    agent_id: Optional[str],
    *,
    source_ip: str = "",
    source_mac: str = "",
) -> None:
    """A key bound via ``SCAN_AGENT_API_KEYS`` may only act for its own ``agent_id``."""
    bound = _agent_id_for_key(x_api_key)
    if bound and bound.casefold() != str(agent_id or "").strip().casefold():
        logger.warning(
            "Scan API rejected key bound to agent=%s used for agent_id=%s",
            bound,
            str(agent_id or "").strip(),
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid API key",
        )
    if not bound:
        # Ring-key auth by a registered agent: mint its bound pair once and queue
        # rotate_key so the machine migrates itself (zero-touch enrollment).
        claimed = str(agent_id or "").strip()
        if claimed:
            try:
                store.maybe_enroll_agent_keys(claimed, source_ip=source_ip, source_mac=source_mac)
            except Exception:
                logger.debug("agent key auto-enroll skipped for agent_id=%s", claimed, exc_info=True)


def _payload_mac(data: Dict[str, Any]) -> str:
    if not isinstance(data, dict):
        return ""
    meta = data.get("metadata")
    raw = data.get("mac_address") or (meta.get("mac_address") if isinstance(meta, dict) else "")
    return str(raw or "").strip()


def _resolve_access_token(
    credentials: Optional[HTTPAuthorizationCredentials],
    access_token_cookie: Optional[str],
) -> Optional[str]:
    if credentials and credentials.credentials:
        return credentials.credentials
    if access_token_cookie:
        return str(access_token_cookie).strip() or None
    return None


def _credentials_exception() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )


def _forbidden_exception(permission: str) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail=f"Insufficient permissions: {permission}",
    )


def _extract_forwarded_client_ip(request: Optional[Request]) -> str:
    if request is None:
        return ""
    for header_name in ("x-forwarded-for", "x-real-ip"):
        raw = str(request.headers.get(header_name) or "").strip()
        if not raw:
            continue
        candidate = raw.split(",", 1)[0].strip().strip('"').strip("'")
        if candidate:
            return candidate
    if request.client and request.client.host:
        return str(request.client.host).strip()
    return ""


def _fetch_web_user(
    token: str,
    *,
    client_ip: Optional[str] = None,
    forwarded_proto: Optional[str] = None,
    forwarded_host: Optional[str] = None,
) -> Dict[str, Any]:
    normalized_client_ip = str(client_ip or "").strip()
    cache_seed = f"{token}\0{normalized_client_ip}"
    cache_key = hashlib.sha256(cache_seed.encode("utf-8", errors="ignore")).hexdigest()
    now_value = time.monotonic()
    with web_auth_cache_lock:
        cached = web_auth_cache.get(cache_key)
        if cached is not None and cached[0] > now_value:
            return dict(cached[1])

    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
    }
    # Backend admin IP allowlist evaluates the caller of /auth/me. Scan must
    # forward the browser IP, otherwise loopback 127.0.0.1 is rejected for admins.
    if normalized_client_ip:
        headers["X-Forwarded-For"] = normalized_client_ip
        headers["X-Real-IP"] = normalized_client_ip
    proto = str(forwarded_proto or "").strip()
    if proto:
        headers["X-Forwarded-Proto"] = proto
    host = str(forwarded_host or "").strip()
    if host:
        headers["X-Forwarded-Host"] = host

    request = UrlRequest(
        config.web_auth_me_url,
        headers=headers,
        method="GET",
    )
    try:
        with urlopen(request, timeout=config.web_auth_timeout_sec) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except HTTPError as exc:
        if exc.code in {status.HTTP_401_UNAUTHORIZED, status.HTTP_403_FORBIDDEN}:
            raise _credentials_exception() from exc
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Web auth service unavailable",
        ) from exc
    except (URLError, TimeoutError, OSError, ValueError, json.JSONDecodeError) as exc:
        logger.warning("Web auth request failed: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Web auth service unavailable",
        ) from exc

    if not isinstance(payload, dict) or not payload.get("id") or not bool(payload.get("is_active", True)):
        raise _credentials_exception()
    ttl = int(config.web_auth_cache_ttl_sec)
    if ttl > 0:
        with web_auth_cache_lock:
            if len(web_auth_cache) >= 512:
                expired = [key for key, value in web_auth_cache.items() if value[0] <= now_value]
                for key in expired:
                    web_auth_cache.pop(key, None)
                if len(web_auth_cache) >= 512:
                    web_auth_cache.pop(next(iter(web_auth_cache)), None)
            web_auth_cache[cache_key] = (now_value + ttl, dict(payload))
    return payload


def require_web_permission(permission: str):
    def _dependency(
        request: Request,
        credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_optional),
        access_token_cookie: Optional[str] = Cookie(None, alias=AUTH_COOKIE_NAME),
    ) -> Dict[str, Any]:
        token = _resolve_access_token(credentials, access_token_cookie)
        if not token:
            raise _credentials_exception()
        user_raw = _fetch_web_user(
            token,
            client_ip=_extract_forwarded_client_ip(request),
            forwarded_proto=str(request.headers.get("x-forwarded-proto") or "").strip() or None,
            forwarded_host=str(request.headers.get("x-forwarded-host") or request.headers.get("host") or "").strip() or None,
        )
        role = str(user_raw.get("role") or "").strip().lower()
        if role == "admin":
            return user_raw
        permissions = {
            str(item or "").strip()
            for item in (user_raw.get("permissions") if isinstance(user_raw.get("permissions"), list) else [])
            if str(item or "").strip()
        }
        if permission not in permissions:
            raise _forbidden_exception(permission)

        return user_raw

    return _dependency


def _model_dump(model: BaseModel) -> Dict[str, Any]:
    if hasattr(model, "model_dump"):
        return model.model_dump()
    return model.dict()


def _web_actor(user: Dict[str, Any]) -> str:
    for key in ("username", "login", "email", "full_name", "id"):
        value = str(user.get(key) or "").strip()
        if value:
            return value
    return "authenticated-user"


def _request_ip(request: Optional[Request]) -> str:
    client = getattr(request, "client", None)
    host = getattr(client, "host", "")
    return str(host or "").strip()


def _path_size_mb(path: Path) -> float:
    try:
        return round(path.stat().st_size / (1024 * 1024), 2)
    except Exception:
        return 0.0


def _read_lock_pid(lock_name: str) -> int:
    lock_path = config.db_path.parent / lock_name
    try:
        text = lock_path.read_text(encoding="ascii", errors="ignore").strip()
        return int(text or 0)
    except Exception:
        if lock_name == "scan_server.lock":
            return os.getpid()
        return 0


def _clone_jsonable(payload: Dict[str, Any]) -> Dict[str, Any]:
    return json.loads(json.dumps(payload, ensure_ascii=False))


def _is_sqlite_busy_error(exc: BaseException) -> bool:
    text = str(exc or "").lower()
    return isinstance(exc, sqlite3.OperationalError) and (
        "database is locked" in text
        or "database table is locked" in text
        or "database is busy" in text
    )


def _get_cached_dashboard(now_value: float, ttl_sec: int) -> Optional[Dict[str, Any]]:
    if ttl_sec <= 0:
        return None
    with dashboard_cache_lock:
        if dashboard_cache_payload is None:
            return None
        age_sec = max(0.0, now_value - dashboard_cache_ts)
        if age_sec > ttl_sec:
            return None
        payload = _clone_jsonable(dashboard_cache_payload)
    payload["cached"] = True
    payload["cache_age_sec"] = round(age_sec, 2)
    return payload


def _store_dashboard_cache(payload: Dict[str, Any], now_value: float) -> None:
    global dashboard_cache_payload, dashboard_cache_ts
    with dashboard_cache_lock:
        dashboard_cache_payload = _clone_jsonable(payload)
        dashboard_cache_ts = now_value


def _get_stale_dashboard(now_value: float) -> Optional[Dict[str, Any]]:
    with dashboard_cache_lock:
        if dashboard_cache_payload is None:
            return None
        age_sec = max(0.0, now_value - dashboard_cache_ts)
        payload = _clone_jsonable(dashboard_cache_payload)
    payload["cached"] = True
    payload["degraded"] = True
    payload["cache_age_sec"] = round(age_sec, 2)
    return payload


def _compute_dashboard_payload() -> Dict[str, Any]:
    payload = store.dashboard()
    job_queue = payload.get("job_queue") if isinstance(payload.get("job_queue"), dict) else {}
    payload["ingest_backpressure"] = store.ingest_backpressure_status(
        max_pending_pdf_jobs=config.ingest_max_pending_pdf_jobs,
        transient_max_gb=config.transient_max_gb,
        max_pending_jobs=getattr(config, "ingest_max_pending_jobs", None),
        pdf_queued=int(job_queue.get("pdf_queued") or 0),
        pdf_processing=int(job_queue.get("pdf_processing") or 0),
        total_pending=int(job_queue.get("pending") or 0),
        spool=payload.get("transient_pdf_spool") if isinstance(payload.get("transient_pdf_spool"), dict) else None,
    )
    payload["ingest_limits"] = {
        "max_pending_pdf_jobs": int(config.ingest_max_pending_pdf_jobs),
        "max_pending_jobs": int(getattr(config, "ingest_max_pending_jobs", 0) or 0),
        "max_concurrency": int(getattr(config, "ingest_max_concurrency", 0) or 0),
    }
    payload["cached"] = False
    payload["cache_age_sec"] = 0
    payload["degraded"] = False
    payload["refreshing"] = False
    _store_dashboard_cache(payload, time.monotonic())
    return payload


def _finish_dashboard_refresh(error: Optional[Exception]) -> None:
    global dashboard_inflight_event, dashboard_inflight_error
    with dashboard_cache_lock:
        dashboard_inflight_error = error
        event = dashboard_inflight_event
        dashboard_inflight_event = None
    if event is not None:
        event.set()


def _refresh_dashboard_in_background() -> None:
    error: Optional[Exception] = None
    try:
        _compute_dashboard_payload()
    except Exception as exc:
        error = exc
        logger.warning("Scan dashboard background refresh failed: %s", exc)
    finally:
        _finish_dashboard_refresh(error)


def _load_dashboard_single_flight() -> Dict[str, Any]:
    """Single-flight cold load and stale-while-revalidate warm refresh."""
    global dashboard_inflight_event, dashboard_inflight_error
    ttl_sec = int(config.dashboard_cache_ttl_sec)
    now_value = time.monotonic()
    cached = _get_cached_dashboard(now_value, ttl_sec)
    if cached is not None:
        return cached

    leader = False
    refresh_in_background = False
    stale_payload: Optional[Dict[str, Any]] = None
    wait_event: Optional[threading.Event] = None
    with dashboard_cache_lock:
        now_value = time.monotonic()
        if ttl_sec > 0 and dashboard_cache_payload is not None:
            age_sec = max(0.0, now_value - dashboard_cache_ts)
            if age_sec <= ttl_sec:
                payload = _clone_jsonable(dashboard_cache_payload)
                payload["cached"] = True
                payload["cache_age_sec"] = round(age_sec, 2)
                return payload
            stale_payload = _clone_jsonable(dashboard_cache_payload)
            stale_payload["cached"] = True
            stale_payload["cache_age_sec"] = round(age_sec, 2)
            stale_payload["degraded"] = dashboard_inflight_error is not None
            stale_payload["refreshing"] = True
            if dashboard_inflight_event is None:
                dashboard_inflight_event = threading.Event()
                dashboard_inflight_error = None
                refresh_in_background = True
            wait_event = dashboard_inflight_event
        elif dashboard_inflight_event is not None:
            wait_event = dashboard_inflight_event
        else:
            dashboard_inflight_event = threading.Event()
            dashboard_inflight_error = None
            wait_event = dashboard_inflight_event
            leader = True

    if stale_payload is not None:
        if refresh_in_background:
            threading.Thread(
                target=_refresh_dashboard_in_background,
                name="scan-dashboard-refresh",
                daemon=True,
            ).start()
        return stale_payload

    if not leader:
        assert wait_event is not None
        wait_event.wait(timeout=120.0)
        now_value = time.monotonic()
        cached = _get_cached_dashboard(now_value, ttl_sec)
        if cached is not None:
            return cached
        with dashboard_cache_lock:
            err = dashboard_inflight_error
        if err is not None:
            raise err
        # Leader failed without cache — recompute as new leader.
        return _load_dashboard_single_flight()

    try:
        return _compute_dashboard_payload()
    except Exception as exc:
        _finish_dashboard_refresh(exc)
        raise
    finally:
        with dashboard_cache_lock:
            refresh_pending = dashboard_inflight_event is not None
        if refresh_pending:
            _finish_dashboard_refresh(None)


def _is_pdf_ingest_payload(data: Dict[str, Any], pdf_bytes: Optional[bytes] = None) -> bool:
    source_kind = str(data.get("source_kind") or "").strip().lower()
    return source_kind in {"pdf", "pdf_slice"} or bool(data.get("pdf_slice_b64")) or bool(pdf_bytes)


def _server_queue_pending() -> int:
    try:
        counts = store.job_status_counts()
        return int(counts.get("pending") or 0)
    except Exception:
        return 0


def _backpressure_exception(status_payload: Dict[str, Any], *, is_pdf: bool) -> HTTPException:
    retry_after_sec = int(status_payload.get("retry_after_sec") or config.ingest_retry_after_sec)
    detail = {
        "error": "scan_pdf_ingest_backpressure" if is_pdf else "scan_ingest_backpressure",
        "message": (
            "PDF scan queue is temporarily overloaded"
            if is_pdf
            else "Scan ingest queue is temporarily overloaded"
        ),
        **status_payload,
    }
    detail["server_queue_pending"] = int(
        detail.get("server_queue_pending")
        or detail.get("total_pending")
        or 0
    )
    return HTTPException(
        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
        detail=detail,
        headers={"Retry-After": str(retry_after_sec)},
    )


def _queue_ingest_blocking(data: Dict[str, Any], *, request_ip: str, pdf_bytes: Optional[bytes] = None) -> Dict[str, Any]:
    is_pdf = _is_pdf_ingest_payload(data, pdf_bytes=pdf_bytes)
    pressure = store.ingest_backpressure_status(
        max_pending_pdf_jobs=config.ingest_max_pending_pdf_jobs,
        transient_max_gb=config.transient_max_gb,
        max_pending_jobs=config.ingest_max_pending_jobs,
        retry_after_base_sec=config.ingest_retry_after_sec,
        retry_after_max_sec=config.ingest_retry_after_max_sec,
    )
    if is_pdf:
        if bool(pressure.get("active")):
            raise _backpressure_exception(pressure, is_pdf=True)
    else:
        if bool(pressure.get("total_active")):
            raise _backpressure_exception(pressure, is_pdf=False)
    store.touch_agent_presence(
        agent_id=str(data.get("agent_id") or "").strip(),
        hostname=str(data.get("hostname") or "").strip(),
        branch=str(data.get("branch") or "").strip(),
        ip_address=request_ip,
        metadata={"last_source": "ingest"},
    )
    queued = store.queue_job(data, pdf_bytes=pdf_bytes)
    # Prefer pressure snapshot + 1 to avoid a second full GROUP BY on the hot path.
    pending = int(pressure.get("total_pending") or 0) + 1
    return {"success": True, "server_queue_pending": pending, **queued}


def _get_ingest_semaphore() -> asyncio.Semaphore:
    global ingest_semaphore, ingest_semaphore_loop
    loop = asyncio.get_running_loop()
    if ingest_semaphore is None or ingest_semaphore_loop is not loop:
        ingest_semaphore = asyncio.Semaphore(max(1, int(config.ingest_max_concurrency)))
        ingest_semaphore_loop = loop
    return ingest_semaphore


@asynccontextmanager
async def _ingest_slot():
    """Ingest admission with a bounded wait.

    Without a cap a request waits for a slot until the agent's HTTP timeout hits and the agent drops the
    connection (ClientDisconnect) - the server never learns the event was abandoned and the agent counts
    a failure. A bounded wait answers 429 + Retry-After instead, which the agent handles as backpressure.
    """
    semaphore = _get_ingest_semaphore()
    try:
        await asyncio.wait_for(semaphore.acquire(), timeout=float(config.ingest_admission_wait_sec))
    except asyncio.TimeoutError:
        retry_after = int(config.ingest_retry_after_sec)
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={
                "error": "scan_ingest_admission_timeout",
                "message": "All ingest slots are busy",
                "retry_after_sec": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        ) from None
    try:
        yield
    finally:
        semaphore.release()


async def _run_ingest(data: Dict[str, Any], *, request_ip: str, pdf_bytes: Optional[bytes] = None) -> Dict[str, Any]:
    async with _ingest_slot():
        return await _run_ingest_admitted(data, request_ip=request_ip, pdf_bytes=pdf_bytes)


async def _run_ingest_admitted(
    data: Dict[str, Any], *, request_ip: str, pdf_bytes: Optional[bytes] = None
) -> Dict[str, Any]:
    """Ingest for a caller that already holds the ingest semaphore."""
    return await asyncio.to_thread(_queue_ingest_blocking, data, request_ip=request_ip, pdf_bytes=pdf_bytes)


def _loop_descriptor() -> str:
    try:
        loop = asyncio.get_running_loop()
        return f"{type(loop).__module__}.{type(loop).__name__}"
    except RuntimeError:
        return "unavailable"


def _policy_descriptor() -> str:
    policy = asyncio.get_event_loop_policy()
    return f"{type(policy).__module__}.{type(policy).__name__}"


def _watchdog_probe_host(host: str) -> str:
    normalized = str(host or "").strip().lower()
    if normalized in {"", "0.0.0.0", "::", "[::]", "localhost"}:
        return "127.0.0.1"
    return str(host or "").strip()


def _probe_local_health(host: str, port: int, timeout_sec: int) -> bool:
    probe_host = _watchdog_probe_host(host)
    request = (
        f"GET /health HTTP/1.1\r\n"
        f"Host: {probe_host}:{port}\r\n"
        "Connection: close\r\n"
        "User-Agent: scan-listener-watchdog\r\n\r\n"
    ).encode("ascii", errors="ignore")
    try:
        with socket.create_connection((probe_host, port), timeout=timeout_sec) as conn:
            conn.settimeout(timeout_sec)
            conn.sendall(request)
            head = conn.recv(128)
        return head.startswith(b"HTTP/1.1 200") or head.startswith(b"HTTP/1.0 200")
    except Exception as exc:
        logger.debug(
            "Scan listener watchdog probe failed for %s:%s: %s",
            probe_host,
            port,
            exc,
        )
        return False


def _listener_watchdog(stop_signal: threading.Event) -> None:
    probe_host = _watchdog_probe_host(config.host)
    interval_sec = max(1, int(config.watchdog_interval_sec))
    timeout_sec = max(1, int(config.watchdog_timeout_sec))
    failure_limit = max(1, int(config.watchdog_failures))
    startup_grace_sec = max(0, int(config.watchdog_startup_grace_sec))

    if startup_grace_sec and stop_signal.wait(startup_grace_sec):
        return

    failures = 0
    logger.info(
        "Scan listener watchdog started: target=%s:%s interval=%ss timeout=%ss failures=%s",
        probe_host,
        config.port,
        interval_sec,
        timeout_sec,
        failure_limit,
    )
    while not stop_signal.wait(interval_sec):
        if _probe_local_health(config.host, config.port, timeout_sec):
            if failures:
                logger.warning(
                    "Scan listener watchdog recovered after %s failed probe(s)",
                    failures,
                )
            failures = 0
            continue

        failures += 1
        logger.error(
            "Scan listener watchdog probe failed %s/%s for %s:%s",
            failures,
            failure_limit,
            probe_host,
            config.port,
        )
        if failures < failure_limit:
            continue

        logger.critical(
            "Scan listener watchdog detected dead HTTP listener on %s:%s; terminating process for PM2 restart",
            probe_host,
            config.port,
        )
        os._exit(70)


def _install_listener_death_handler() -> None:
    """Exit immediately when the Proactor accept loop destroys the listen socket.

    On Windows a transient AcceptEx failure (e.g. WinError 64 when a client RSTs
    mid-accept) makes proactor_events close the *listening* socket and never
    re-arm accept (cpython#93758). The process stays alive but deaf; otherwise
    only the periodic watchdog probe notices after several minutes.
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return

    def _on_loop_exception(_loop: asyncio.AbstractEventLoop, context: Dict[str, Any]) -> None:
        if str(context.get("message") or "") == "Accept failed on a socket":
            logger.critical(
                "Listener socket closed after accept error (cpython#93758); exiting for PM2 restart: %s",
                context.get("exception"),
            )
            os._exit(70)
        _loop.default_exception_handler(context)

    loop.set_exception_handler(_on_loop_exception)


def _run_startup_maintenance() -> None:
    try:
        purge_result = store.purge_all_artifacts()
        if any(int(purge_result.get(key) or 0) > 0 for key in ("artifact_rows", "artifact_files", "artifact_dirs")):
            logger.info(
                "Scan artifact purge completed: rows=%s files=%s dirs=%s",
                int(purge_result.get("artifact_rows") or 0),
                int(purge_result.get("artifact_files") or 0),
                int(purge_result.get("artifact_dirs") or 0),
            )
        # PDF spool reconciliation belongs to ScanWorker.run(), including embedded workers.
    except Exception as exc:
        logger.exception("Scan startup maintenance failed: %s", exc)


_WORKER_LOCK_UNLOCKED = object()  # sentinel: lock file unavailable → run without exclusivity


def _acquire_worker_singleton_lock() -> Optional[Any]:
    """Best-effort ``scan_worker.lock`` acquisition for the embedded worker.

    Mirrors ``worker_main._acquire_singleton_lock``: whichever process holds
    the file lock owns job claiming. Returns ``None`` only when the lock is
    held by another process; an unavailable lock file must not silently
    disable embedded job processing, so it degrades to ``_WORKER_LOCK_UNLOCKED``.
    """
    lock_path = config.db_path.parent / "scan_worker.lock"
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        handle = lock_path.open("a+b")
    except OSError:
        logger.warning("Cannot open %s; embedded worker runs without singleton lock", lock_path)
        return _WORKER_LOCK_UNLOCKED
    try:
        if os.name == "nt":
            import msvcrt

            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.lockf(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        handle.seek(0)
        handle.truncate()
        handle.write(str(os.getpid()).encode("ascii"))
        handle.flush()
        return handle
    except OSError:
        handle.close()
        return None


fleet = fleet_update.FleetUpdate(store, Path(config.db_path).parent / "fleet-update")
fleet_thread: Optional[threading.Thread] = None


@asynccontextmanager
async def lifespan(_: FastAPI):
    stop_event.clear()
    watchdog_stop_event.clear()
    _install_listener_death_handler()
    global startup_maintenance_thread, metrics_sampler, worker_lock_handle
    startup_maintenance_thread = None
    if worker is None:
        startup_maintenance_thread = threading.Thread(
            target=_run_startup_maintenance,
            daemon=True,
            name="scan-startup-maintenance",
        )
        startup_maintenance_thread.start()
    else:
        _run_startup_maintenance()
    if worker is not None and not worker.is_alive():
        worker_lock_handle = _acquire_worker_singleton_lock()
        if worker_lock_handle is None:
            logger.warning(
                "Another scan worker already holds scan_worker.lock; embedded worker not started"
            )
        else:
            worker.start()
    global watchdog_thread
    watchdog_thread = None
    if config.watchdog_enabled:
        watchdog_thread = threading.Thread(
            target=_listener_watchdog,
            args=(watchdog_stop_event,),
            daemon=True,
            name="scan-listener-watchdog",
        )
        watchdog_thread.start()
    metrics_sampler = SystemMetricsSampler(
        store=store,
        stop_event=stop_event,
        interval_sec=SYSTEM_METRICS_INTERVAL_SEC,
    )
    metrics_sampler.start()
    global fleet_thread
    fleet_thread = None
    if fleet.manifest_path and store.is_postgres:
        fleet_thread = threading.Thread(
            target=fleet.run,
            args=(stop_event,),
            daemon=True,
            name="scan-fleet-update",
        )
        fleet_thread.start()
    logger.info(
        "Scan asyncio runtime: policy=%s loop=%s",
        _policy_descriptor(),
        _loop_descriptor(),
    )
    logger.info("Scan server started on %s:%s", config.host, config.port)
    await scan_realtime.start()
    yield
    await scan_realtime.stop()
    watchdog_stop_event.set()
    if watchdog_thread is not None and watchdog_thread.is_alive():
        watchdog_thread.join(timeout=5)
    stop_event.set()
    if metrics_sampler is not None and metrics_sampler.is_alive():
        metrics_sampler.join(timeout=5)
    if fleet_thread is not None and fleet_thread.is_alive():
        fleet_thread.join(timeout=5)
    if worker is not None and worker.is_alive():
        worker.join(timeout=5)
    if worker_lock_handle is not None:
        try:
            worker_lock_handle.close()
        except Exception:
            pass
    logger.info("Scan server stopped")


app = FastAPI(
    title="IT-Invent Scan Server",
    version="1.0.0",
    lifespan=lifespan,
)


class _ScanTimingMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        started = time.perf_counter()
        begin_request_timings()
        response = await call_next(request)
        # Always collect internal timings; expose HTTP headers only when explicitly enabled.
        if not _timing_headers_enabled():
            return response
        total_ms = (time.perf_counter() - started) * 1000.0
        timings = get_request_timings() or {}
        body_len = 0
        try:
            body_len = int(response.headers.get("content-length") or 0)
        except (TypeError, ValueError):
            body_len = 0
        # Safe timing headers only вЂ” no query/body/user/SQL fields.
        response.headers["X-Scan-Request-Total-Ms"] = f"{total_ms:.1f}"
        response.headers["X-Scan-Store-Lock-Wait-Ms"] = f"{float(timings.get('store_lock_wait_ms') or 0.0):.1f}"
        response.headers["X-Scan-Store-Lock-Hold-Ms"] = f"{float(timings.get('store_lock_hold_ms') or 0.0):.1f}"
        response.headers["X-Scan-Db-Query-Ms"] = f"{float(timings.get('db_query_ms') or 0.0):.1f}"
        response.headers["X-Scan-Serialization-Ms"] = f"{float(timings.get('serialization_ms') or 0.0):.1f}"
        response.headers["X-Scan-Rows-Returned"] = str(int(float(timings.get("rows_returned") or 0.0)))
        if body_len > 0:
            response.headers["X-Scan-Response-Bytes"] = str(body_len)
        return response


app.add_middleware(_ScanTimingMiddleware)


class _ScanUploadDisconnectMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"] != "/api/v1/scan/ingest":
            await self.app(scope, receive, send)
            return

        async def receive_upload() -> Message:
            try:
                return await receive()
            except ConnectionResetError:
                # Normalize before BaseHTTPMiddleware wraps receive errors in an ExceptionGroup.
                return {"type": "http.disconnect"}

        await self.app(scope, receive_upload, send)


app.add_middleware(_ScanUploadDisconnectMiddleware)


def _scan_api_body_max_bytes() -> int:
    try:
        value = int(os.getenv("SCAN_API_BODY_MAX_BYTES", "4194304") or 4194304)
    except ValueError:
        value = 4194304
    return max(1024, value)


class _ScanBodyLimitMiddleware:
    """Reject oversized bodies by Content-Length for non-ingest scan routes.

    The ingest endpoints have their own admission+streaming limits; every
    other POST (heartbeat, task results, acks) was read unbounded into memory.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] in {"POST", "PUT", "PATCH"}:
            path = scope["path"]
            if path.startswith("/api/v1/scan/") and not path.startswith("/api/v1/scan/ingest"):
                raw_len = b""
                for name, value in scope["headers"]:
                    if name == b"content-length":
                        raw_len = value
                        break
                if raw_len:
                    try:
                        if int(raw_len) > _scan_api_body_max_bytes():
                            response = JSONResponse(status_code=413, content={"detail": "Request body too large"})
                            await response(scope, receive, send)
                            return
                    except ValueError:
                        pass
        await self.app(scope, receive, send)


app.add_middleware(_ScanBodyLimitMiddleware)


@app.get("/health")
async def health() -> Dict[str, Any]:
    rss_bytes = get_process_rss_bytes()
    return {
        "status": "ok",
        "time": _now_ts(),
        "pid": os.getpid(),
        "rss_mb": round(rss_bytes / (1024 * 1024), 1) if rss_bytes else 0.0,
        "storage_backend": getattr(store, "backend", "sqlite"),
        "store_lock_kind": getattr(store, "_lock_kind", "unknown"),
        "timing_headers_enabled": bool(_timing_headers_enabled()),
        "realtime_subscribers": scan_realtime.subscriber_count,
        "db_size_mb": _path_size_mb(config.db_path) if not getattr(store, "is_postgres", False) else None,
        "wal_size_mb": (
            _path_size_mb(Path(str(config.db_path) + "-wal"))
            if not getattr(store, "is_postgres", False)
            else None
        ),
        "api_lock_pid": _read_lock_pid("scan_server.lock"),
        "worker_lock_pid": _read_lock_pid("scan_worker.lock"),
        "ingest": {
            "max_concurrency": int(config.ingest_max_concurrency),
            "max_pending_pdf_jobs": int(config.ingest_max_pending_pdf_jobs),
            "max_pending_jobs": int(config.ingest_max_pending_jobs),
            "transient_max_gb": float(config.transient_max_gb),
            "retry_after_sec": int(config.ingest_retry_after_sec),
            "retry_after_max_sec": int(config.ingest_retry_after_max_sec),
        },
        "watchdog": {
            "enabled": bool(config.watchdog_enabled),
            "timeout_sec": int(config.watchdog_timeout_sec),
            "failures": int(config.watchdog_failures),
        },
        "analysis": {
            "analysis_version": SCAN_ANALYSIS_VERSION,
            "ocr_page_limit": SCAN_OCR_PAGE_LIMIT,
            "text_page_limit": SCAN_TEXT_PAGE_LIMIT,
            "ocr_lang": str(config.ocr_lang),
            "ocr_dpi": int(config.ocr_dpi),
            "focused_ocr_dpi": int(FOCUSED_REGION_DPI),
            "full_page_max_pixels": int(MAX_RENDERED_PAGE_PIXELS),
            "focused_region_max_pixels": int(MAX_FOCUSED_REGION_PIXELS),
            "pdf_max_bytes": int(config.pdf_max_bytes),
            "job_workers": int(config.scan_job_max_workers),
            "ocr_workers": int(config.ocr_max_processes),
        },
        "system_metrics": {
            "enabled": bool(metrics_sampler is not None and metrics_sampler.collector.available),
            "interval_sec": SYSTEM_METRICS_INTERVAL_SEC,
        },
    }


@app.get("/api/v1/scan/events")
async def scan_events(
    request: Request,
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_optional),
    access_token_cookie: Optional[str] = Cookie(None, alias=AUTH_COOKIE_NAME),
):
    token = _resolve_access_token(credentials, access_token_cookie)
    client_ip = _extract_forwarded_client_ip(request)
    forwarded_proto = str(request.headers.get("x-forwarded-proto") or "").strip() or None
    forwarded_host = str(request.headers.get("x-forwarded-host") or request.headers.get("host") or "").strip() or None

    async def event_stream():
        queue = scan_realtime.subscribe()
        last_auth_check = time.monotonic()
        connected_id = f"scan-connected-{uuid.uuid4().hex}"
        yield (
            f"id: {connected_id}\n"
            "event: scan.connected\n"
            f"data: {json.dumps({'protocol': 1, 'event_id': connected_id, 'occurred_at': _now_ts()}, separators=(',', ':'))}\n\n"
        )
        try:
            while True:
                if await request.is_disconnected():
                    return
                if (time.monotonic() - last_auth_check) >= 60.0:
                    user_raw = await asyncio.to_thread(
                        _fetch_web_user,
                        token,
                        client_ip=client_ip,
                        forwarded_proto=forwarded_proto,
                        forwarded_host=forwarded_host,
                    )
                    role = str(user_raw.get("role") or "").strip().lower()
                    permissions = set(user_raw.get("permissions") or [])
                    if role != "admin" and PERM_SCAN_READ not in permissions:
                        return
                    last_auth_check = time.monotonic()
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=20.0)
                except asyncio.TimeoutError:
                    yield f": heartbeat {_now_ts()}\n\n"
                    continue
                event_id = str(event.get("event_id") or uuid.uuid4().hex)
                yield (
                    f"id: {event_id}\n"
                    "event: scan.invalidate\n"
                    f"data: {json.dumps(event, separators=(',', ':'))}\n\n"
                )
        finally:
            scan_realtime.unsubscribe(queue)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/api/v1/scan/heartbeat")
def heartbeat(
    payload: HeartbeatPayload,
    request: Request,
    x_api_key: Optional[str] = Header(None),
) -> Dict[str, Any]:
    _check_agent_key(x_api_key)
    data = _model_dump(payload)
    _check_agent_identity(
        x_api_key,
        payload.agent_id,
        source_ip=_request_ip(request),
        source_mac=_payload_mac(data),
    )
    if not str(data.get("ip_address") or "").strip():
        data["ip_address"] = _request_ip(request)
    data["last_seen_at"] = int(data.get("last_seen_at") or _now_ts())
    row = store.upsert_agent_heartbeat(data)
    return {
        "success": True,
        "agent_id": row["agent_id"],
        "last_seen_at": row["last_seen_at"],
        "server_queue_pending": _server_queue_pending(),
    }


def _ingest_json_max_bytes() -> int:
    """Hard cap for the legacy JSON ingest body (inline base64 PDF/document + excerpt + metadata)."""
    try:
        override = int(os.getenv("SCAN_INGEST_JSON_MAX_BYTES", "0") or 0)
    except ValueError:
        override = 0
    if override > 0:
        return override
    # Two base64 blobs (pdf slice + document, 4/3 each) plus text/metadata headroom.
    return int(config.pdf_max_bytes) * 3 + 2 * 1024 * 1024


def _ingest_body_idle_timeout_sec() -> float:
    try:
        value = int(os.getenv("SCAN_INGEST_BODY_IDLE_TIMEOUT_SEC", "60") or "60")
    except ValueError:
        value = 60
    return float(value if value > 0 else 60)


async def _read_body_limited(request: Request, limit: int) -> bytes:
    """Read the request body but stop at ``limit`` bytes (413) instead of buffering it all."""
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="Request body too large")
    chunks: List[bytes] = []
    total = 0
    stream = request.stream().__aiter__()
    while True:
        try:
            # Limit inactivity between chunks, not the duration of a progressing upload.
            chunk = await asyncio.wait_for(anext(stream), timeout=_ingest_body_idle_timeout_sec())
        except StopAsyncIteration:
            break
        except (TimeoutError, ClientDisconnect, ConnectionResetError) as exc:
            raise HTTPException(
                status_code=status.HTTP_408_REQUEST_TIMEOUT,
                detail="Request body was not completely received",
            ) from exc
        total += len(chunk)
        if total > limit:
            raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="Request body too large")
        chunks.append(chunk)
    return b"".join(chunks)


@app.post("/api/v1/scan/ingest")
async def ingest(
    request: Request,
    x_api_key: Optional[str] = Header(None),
) -> Dict[str, Any]:
    _check_agent_key(x_api_key)
    # Admission first: a JSON body may carry base64 of a whole document, so it is read and parsed
    # only once an ingest slot is free (waiting requests stay unread in the transport buffers).
    async with _ingest_slot():
        try:
            # The body can carry base64 of a whole document; parsing it must
            # not stall the event loop.
            body = await _read_body_limited(request, _ingest_json_max_bytes())
            raw = await run_in_threadpool(json.loads, body)
            data = _model_dump(IngestPayload(**raw)) if isinstance(raw, dict) else None
        except ValidationError as exc:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=json.loads(exc.json())) from exc
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Invalid JSON body") from exc
        if data is None:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="JSON body must be an object")
        _check_agent_identity(x_api_key, data.get("agent_id"), source_ip=_request_ip(request), source_mac=_payload_mac(data))
        return await _run_ingest_admitted(data, request_ip=_request_ip(request))


@app.post("/api/v1/scan/ingest/pdf-slice")
async def ingest_pdf_slice(
    request: Request,
    metadata_json: str = Form(...),
    pdf_slice: UploadFile = File(...),
    x_api_key: Optional[str] = Header(None),
) -> Dict[str, Any]:
    _check_agent_key(x_api_key)
    try:
        raw_metadata = json.loads(str(metadata_json or "{}"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid metadata_json") from exc
    if not isinstance(raw_metadata, dict):
        raise HTTPException(status_code=400, detail="metadata_json must be an object")
    metadata = _model_dump(IngestPayload(**raw_metadata))
    _check_agent_identity(x_api_key, metadata.get("agent_id"), source_ip=_request_ip(request), source_mac=_payload_mac(metadata))
    metadata["source_kind"] = "pdf_slice"
    metadata["pdf_slice_b64"] = ""
    details = metadata.get("metadata") if isinstance(metadata.get("metadata"), dict) else {}
    details.setdefault("ocr_page_limit", SCAN_OCR_PAGE_LIMIT)
    details.setdefault("text_page_limit", SCAN_TEXT_PAGE_LIMIT)
    details.setdefault("pages_in_slice", 0)
    details.setdefault("extraction_outcomes", [])
    metadata["metadata"] = details
    # Admission first: the body is read into memory only once an ingest slot is free, so queued
    # requests wait with a spooled file instead of each holding up to pdf_max_bytes in RAM.
    async with _ingest_slot():
        pdf_bytes = await pdf_slice.read(int(config.pdf_max_bytes) + 1)
        if not pdf_bytes:
            raise HTTPException(status_code=400, detail="pdf_slice is empty")
        if len(pdf_bytes) > int(config.pdf_max_bytes):
            details["analysis_incomplete_reason"] = "pdf_slice_payload_too_large"
            outcomes = details.get("extraction_outcomes") if isinstance(details.get("extraction_outcomes"), list) else []
            outcomes.append({"method": "pdf_slice_upload", "outcome": "too_large"})
            details["extraction_outcomes"] = outcomes
            metadata["metadata"] = details
            metadata["source_kind"] = "analysis_incomplete"
            return await _run_ingest_admitted(metadata, request_ip=_request_ip(request))
        return await _run_ingest_admitted(metadata, request_ip=_request_ip(request), pdf_bytes=pdf_bytes)


@app.post("/api/v1/scan/ingest/document")
async def ingest_document(
    request: Request,
    metadata_json: str = Form(...),
    document: UploadFile = File(...),
    x_api_key: Optional[str] = Header(None),
) -> Dict[str, Any]:
    _check_agent_key(x_api_key)
    try:
        raw_metadata = json.loads(str(metadata_json or "{}"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid metadata_json") from exc
    if not isinstance(raw_metadata, dict):
        raise HTTPException(status_code=400, detail="metadata_json must be an object")
    metadata = _model_dump(IngestPayload(**raw_metadata))
    _check_agent_identity(x_api_key, metadata.get("agent_id"), source_ip=_request_ip(request), source_mac=_payload_mac(metadata))
    metadata.pop("document_b64", None)
    file_name = str(metadata.get("file_name") or document.filename or "document.bin")
    extension = Path(file_name).suffix.lower()
    supported = {
        ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".bmp", ".webp",
        ".doc", ".docx", ".odt", ".xls", ".xlsx", ".ods",
        ".ppt", ".pptx", ".odp",
    }
    if extension not in supported:
        raise HTTPException(status_code=415, detail="Unsupported document type")
    # Admission first: the body is read into memory only once an ingest slot is free, so queued
    # requests wait with a spooled file instead of each holding up to pdf_max_bytes in RAM.
    async with _ingest_slot():
        document_bytes = await document.read(int(config.pdf_max_bytes) + 1)
        if not document_bytes:
            raise HTTPException(status_code=400, detail="document is empty")
        if len(document_bytes) > int(config.pdf_max_bytes):
            details = metadata.get("metadata") if isinstance(metadata.get("metadata"), dict) else {}
            details["analysis_incomplete_reason"] = "document_payload_too_large"
            outcomes = details.get("extraction_outcomes") if isinstance(details.get("extraction_outcomes"), list) else []
            outcomes.append({"method": "document_upload", "outcome": "too_large"})
            details["extraction_outcomes"] = outcomes
            metadata["metadata"] = details
            metadata["source_kind"] = "analysis_incomplete"
            return await _run_ingest_admitted(metadata, request_ip=_request_ip(request))
        metadata["source_kind"] = "image" if extension in {".jpg", ".jpeg", ".png", ".tif", ".tiff", ".bmp", ".webp"} else "office"
        return await _run_ingest_admitted(metadata, request_ip=_request_ip(request), pdf_bytes=document_bytes)


@app.get("/api/v1/scan/tasks/poll")
def poll_tasks(
    request: Request,
    agent_id: str = Query(..., min_length=1),
    limit: int = Query(10, ge=1, le=50),
    x_api_key: Optional[str] = Header(None),
) -> Dict[str, Any]:
    _check_agent_key(x_api_key)
    _check_agent_identity(x_api_key, agent_id, source_ip=_request_ip(request))
    store.touch_agent_presence(
        agent_id=agent_id,
        ip_address=_request_ip(request),
        metadata={"last_source": "poll_tasks"},
    )
    tasks = store.poll_tasks(agent_id=agent_id, limit=min(limit, config.poll_limit), source_ip=_request_ip(request))
    return {"agent_id": agent_id, "tasks": tasks}


@app.post("/api/v1/scan/tasks/{task_id}/result")
def task_result(
    task_id: str,
    payload: TaskResultPayload,
    request: Request,
    x_api_key: Optional[str] = Header(None),
) -> Dict[str, Any]:
    _check_agent_key(x_api_key)
    _check_agent_identity(x_api_key, payload.agent_id, source_ip=_request_ip(request))
    status_value = str(payload.status or "").strip().lower()
    if status_value not in {"acknowledged", "completed", "failed"}:
        raise HTTPException(status_code=400, detail="Unsupported status")
    store.touch_agent_presence(
        agent_id=payload.agent_id,
        ip_address=_request_ip(request),
        metadata={"last_source": "task_result", "task_status": status_value},
    )
    result = store.report_task_result(
        agent_id=payload.agent_id,
        task_id=task_id,
        status=status_value,
        result=payload.result,
        error_text=payload.error_text,
    )
    if result is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return {"success": True, **result}


@app.post("/api/v1/scan/pilot-update", include_in_schema=False)
def create_pilot_update(
    payload: TaskCreatePayload,
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_TASKS)),
) -> Dict[str, Any]:
    if (payload.agent_id.casefold() != pilot_update.TARGET or payload.command != "self_update"
            or payload.payload or payload.dedupe_key is not None):
        raise HTTPException(status_code=400, detail="Invalid pilot request")
    return {"success": True, "task": pilot_update.queue_pilot(store)}


@app.get("/api/v1/scan/auto-update/package", include_in_schema=False)
def download_automatic_update(x_api_key: Optional[str] = Header(None)) -> FileResponse:
    _check_agent_key(x_api_key)
    token = str(x_api_key or "").strip()
    name = _agent_id_for_key(token)
    if token in config.api_keys or not name:
        raise HTTPException(403, "Bound agent required")
    info = auto_update.delivery(store, name)
    return FileResponse(path=str(info.local_path), filename=info.filename, media_type="application/octet-stream",
                        headers={"X-Agent-Package-Sha256": info.msi_sha256, "Cache-Control": "private, no-store"})


@app.get("/api/v1/scan/pilot-update/package", include_in_schema=False)
def download_pilot_update(x_api_key: Optional[str] = Header(None)) -> FileResponse:
    _check_agent_key(x_api_key)
    token = str(x_api_key or "").strip()
    if token in config.api_keys or _agent_id_for_key(token).casefold() != pilot_update.TARGET:
        raise HTTPException(status_code=403, detail="Pilot key required")
    info = pilot_update.delivery(store)
    return FileResponse(path=str(info.local_path), filename=info.filename, media_type="application/octet-stream",
                        headers={"X-Agent-Package-Sha256": info.msi_sha256, "Cache-Control": "private, no-store"})


@app.get("/api/v1/scan/agent-package")
def download_agent_package(
    x_api_key: Optional[str] = Header(None),
) -> FileResponse:
    """Stream the configured MSI to agents (API key auth)."""
    _check_agent_key(x_api_key)
    try:
        info = resolve_agent_package(
            package_path=config.agent_package_path,
            package_url=config.agent_package_url,
            package_sha256=config.agent_package_sha256,
            package_version=config.agent_package_version,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    if info.local_path is None or not info.local_path.is_file():
        raise HTTPException(
            status_code=503,
            detail="Local MSI is not configured; agents must download from SCAN_AGENT_PACKAGE_URL",
        )
    return FileResponse(
        path=str(info.local_path),
        filename=info.filename,
        media_type="application/octet-stream",
        headers={"X-Agent-Package-Sha256": info.msi_sha256},
    )


def _install_error_status(exc: InstallPackageError) -> int:
    text = str(exc)
    if text.startswith("Unknown package"):
        return status.HTTP_404_NOT_FOUND
    if text.startswith("Invalid package_id"):
        return status.HTTP_400_BAD_REQUEST
    return status.HTTP_503_SERVICE_UNAVAILABLE


@app.get("/api/v1/scan/install-package")
def download_install_package(
    package_id: str = Query(..., min_length=1, max_length=64),
    x_api_key: Optional[str] = Header(None),
) -> FileResponse:
    """Stream a package from the install manifest to agents (API key auth)."""
    _check_agent_key(x_api_key)
    try:
        info = resolve_install_package(config.install_manifest_path, package_id)
    except InstallPackageError as exc:
        raise HTTPException(status_code=_install_error_status(exc), detail=str(exc)) from exc
    return FileResponse(
        path=str(info.local_path),
        filename=info.filename,
        media_type="application/octet-stream",
        headers={"X-Install-Package-Sha256": info.sha256},
    )


@app.get("/api/v1/scan/install-packages")
def list_install_packages_endpoint(
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    """Packages the administrator may deploy; metadata only, no paths or hashes."""
    return list_install_packages(config.install_manifest_path)


@app.get("/api/v1/scan/install-packages/{package_id}/deployment")
def install_package_deployment(
    package_id: str,
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    """Latest install_package task per agent for the deployment status view."""
    try:
        info = resolve_install_package(config.install_manifest_path, package_id)
    except InstallPackageError as exc:
        raise HTTPException(status_code=_install_error_status(exc), detail=str(exc)) from exc
    tasks = {
        agent_id: task
        for agent_id, task in store.list_latest_install_package_tasks().items()
        if str((task.get("payload") or {}).get("package_id") or "").strip().lower() == info.package_id
    }
    return {
        "package": {
            "package_id": info.package_id,
            "display_name": info.display_name,
            "version": info.version,
            "kind": info.kind,
            "filename": info.filename,
            "size_bytes": info.size_bytes,
            "channel": info.channel,
            "published_at": info.published_at,
        },
        "tasks": tasks,
    }


@app.get("/api/v1/scan/computer-updates/catalog")
def computer_updates_catalog(_: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ))):
    return computer_updates.catalog(config)


@app.get("/api/v1/scan/computer-updates")
def computer_updates_preview(
    hostname: str,
    mac_address: str,
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
):
    return computer_updates.preview(store, config, hostname, mac_address)


@app.post("/api/v1/scan/computer-updates", status_code=202)
def queue_computer_update(
    payload: ComputerUpdatePayload,
    user: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_TASKS)),
):
    if str(user.get('role') or '').lower() != 'admin' and PERM_SCAN_READ not in (user.get('permissions') or []):
        raise _forbidden_exception(PERM_SCAN_READ)
    return computer_updates.queue(store, config, payload)


@app.get("/api/v1/scan/fleet-update")
def fleet_update_status(_: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ))):
    return fleet.status()


@app.post("/api/v1/scan/fleet-update/{action}")
def fleet_update_control(
    action: Literal["start", "pause"],
    release: str = Query(..., pattern="^[0-9a-f]{64}$"),
    user: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_TASKS)),
):
    if str(user.get('role') or '').lower() != 'admin' and PERM_SCAN_READ not in (user.get('permissions') or []):
        raise _forbidden_exception(PERM_SCAN_READ)
    return fleet.control(action, release)


def _bound_fleet_agent(x_api_key: Optional[str]) -> tuple[str, str]:
    _check_agent_key(x_api_key)
    token = str(x_api_key or "").strip()
    name = _agent_id_for_key(token)
    if token in config.api_keys or not name:
        raise HTTPException(403, "Bound agent required")
    return name.lower(), token


@app.get("/api/v1/scan/fleet-update/preflight/{task_id}", include_in_schema=False)
def fleet_update_preflight(task_id: str, x_api_key: Optional[str] = Header(None)) -> JSONResponse:
    host, token = _bound_fleet_agent(x_api_key)
    if not re.fullmatch(r"[0-9a-f]{32}", task_id):
        raise HTTPException(409, "Fleet preflight mismatch")
    return JSONResponse(fleet.preflight(host, token, task_id), headers={"Cache-Control": "private, no-store"})


@app.get("/api/v1/scan/fleet-update/package", include_in_schema=False)
def download_fleet_update(x_api_key: Optional[str] = Header(None)) -> FileResponse:
    host, token = _bound_fleet_agent(x_api_key)
    info = fleet.delivery(host, token)
    if info.local_path is None:
        raise HTTPException(503, "Fleet package unavailable")
    return FileResponse(path=str(info.local_path), filename=info.filename, media_type="application/octet-stream",
                        headers={"X-Agent-Package-Sha256": info.msi_sha256, "Cache-Control": "private, no-store"})


@app.post("/api/v1/scan/tasks")
def create_task(
    payload: TaskCreatePayload,
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_TASKS)),
) -> Dict[str, Any]:
    command = str(payload.command or "").strip().lower()
    if command not in {"ping", "scan_now", "self_update", "install_package", "disable_message_probes", "rotate_key"}:
        raise HTTPException(status_code=400, detail="Unsupported command")

    task_payload = payload.payload if isinstance(payload.payload, dict) else {}
    if command == "install_package":
        # Only the package id is taken from the caller; file, hash, kind and arguments come from the manifest.
        try:
            info = resolve_install_package(config.install_manifest_path, str(task_payload.get("package_id") or ""))
        except InstallPackageError as exc:
            raise HTTPException(status_code=_install_error_status(exc), detail=str(exc)) from exc
        task_payload = install_task_payload(info)
    if command == "self_update":
        # Never trust client URL/hash вЂ” only server-side package config.
        try:
            info = resolve_agent_package(
                package_path=config.agent_package_path,
                package_url=config.agent_package_url,
                package_sha256=config.agent_package_sha256,
                package_version=config.agent_package_version,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        task_payload = package_payload(info)
    if command == "rotate_key":
        # Caller-supplied key material is never trusted: the payload is rebuilt
        # from app.agent_api_keys, so an operator can only re-deliver the pair
        # the store already holds for this agent.
        rebuilt = store.rotate_payload_for_agent(payload.agent_id)
        if rebuilt is None:
            raise HTTPException(status_code=409, detail="Agent has no bound key pair to rotate")
        task_payload = rebuilt

    created = store.create_task(
        agent_id=payload.agent_id,
        command=command,
        payload=task_payload,
        ttl_days=config.task_ttl_days,
        dedupe_key=payload.dedupe_key,
    )
    if created.get('reason') == 'self_update_limit':
        raise HTTPException(409, 'Self-update capacity reached')
    return {"success": True, "task": created}


@app.get("/api/v1/scan/incidents")
def incidents(
    status_value: Optional[str] = Query(None, alias="status"),
    severity: Optional[str] = Query(None),
    branch: Optional[str] = Query(None),
    hostname: Optional[str] = Query(None),
    task_id: Optional[str] = Query(None),
    source_kind: Optional[str] = Query(None),
    file_ext: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    has_fragment: Optional[bool] = Query(None),
    ack_by: Optional[str] = Query(None),
    pattern_id: Optional[str] = Query(None),
    q: Optional[str] = Query(None),
    limit: int = Query(100, ge=1, le=5000),
    offset: int = Query(0, ge=0),
    view: Optional[str] = Query(None),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    resolved_view, mobile_projection = _parse_scan_projection(view, default="detail")
    payload = store.list_incidents(
        status=status_value,
        severity=severity,
        branch=branch,
        hostname=hostname,
        task_id=task_id,
        source_kind=source_kind,
        file_ext=file_ext,
        date_from=date_from,
        date_to=date_to,
        has_fragment=has_fragment,
        ack_by=ack_by,
        pattern_id=pattern_id,
        q=q,
        limit=limit,
        offset=offset,
        view=resolved_view,
    )
    return _mobile_scan_page(payload, "incident") if mobile_projection else payload


@app.get("/api/v1/scan/incidents/inbox-groups")
def incident_inbox_groups(
    status_value: Optional[str] = Query(None, alias="status"),
    severity: Optional[str] = Query(None),
    branch: Optional[str] = Query(None),
    hostname: Optional[str] = Query(None),
    source_kind: Optional[str] = Query(None),
    file_ext: Optional[str] = Query(None),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    has_fragment: Optional[bool] = Query(None),
    ack_by: Optional[str] = Query(None),
    pattern_id: Optional[str] = Query(None),
    q: Optional[str] = Query(None),
    host_limit: int = Query(25, ge=1, le=100),
    host_offset: int = Query(0, ge=0),
    # None в†’ summary defaults to 0 (hosts-only); detail defaults to 25.
    files_per_host: Optional[int] = Query(None, ge=0, le=100),
    view: Optional[str] = Query("detail"),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    resolved_view = _parse_scan_list_view(view, default=ScanListView.detail.value)
    return store.list_incident_inbox_groups(
        status=status_value,
        severity=severity,
        branch=branch,
        hostname=hostname,
        source_kind=source_kind,
        file_ext=file_ext,
        date_from=date_from,
        date_to=date_to,
        has_fragment=has_fragment,
        ack_by=ack_by,
        pattern_id=pattern_id,
        q=q,
        host_limit=host_limit,
        host_offset=host_offset,
        files_per_host=files_per_host,
        view=resolved_view,
    )


@app.post("/api/v1/scan/incidents/{incident_id}/ack")
def ack_incident(
    incident_id: str,
    payload: IncidentAckPayload,
    user: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_ACK)),
) -> Dict[str, Any]:
    acked = store.ack_incident(incident_id=incident_id, ack_by=_web_actor(user))
    if acked is None:
        raise HTTPException(status_code=404, detail="Incident not found")
    return {"success": True, "incident": acked}


@app.post("/api/v1/scan/incidents/bulk-ack")
def bulk_ack_incidents(
    payload: IncidentBulkAckPayload,
    user: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_ACK)),
) -> Dict[str, Any]:
    incident_ids = [str(item or "").strip() for item in (payload.incident_ids or []) if str(item or "").strip()]
    filters = payload.filters if isinstance(payload.filters, dict) else {}
    has_filter = any(value not in (None, "", [], {}, False) for value in filters.values())
    if not incident_ids and not has_filter and not payload.confirm_all:
        raise HTTPException(status_code=400, detail="Bulk ACK requires incident_ids, a non-empty filter, or confirm_all=true")
    return store.bulk_ack_incidents(
        incident_ids=incident_ids,
        filters=filters,
        ack_by=_web_actor(user),
    )


@app.get("/api/v1/scan/hosts/{hostname}/scan-runs")
def host_scan_runs(
    hostname: str,
    limit: int = Query(30, ge=1, le=100),
    offset: int = Query(0, ge=0),
    view: Optional[str] = Query("summary"),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    resolved_view = _parse_scan_list_view(view, default=ScanListView.summary.value)
    return store.list_host_scan_runs(
        hostname=hostname, limit=limit, offset=offset, view=resolved_view
    )


@app.get("/api/v1/scan/tasks/{task_id}/observations")
def task_observations(
    task_id: str,
    limit: int = Query(200, ge=1, le=500),
    offset: int = Query(0, ge=0),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    return store.list_task_observations(task_id=task_id, limit=limit, offset=offset)


@app.get("/api/v1/scan/tasks/{task_id}/system-metrics")
def task_system_metrics(
    task_id: str,
    limit: int = Query(5000, ge=1, le=20000),
    offset: int = Query(0, ge=0),
    from_ts: Optional[int] = Query(None, ge=1),
    to_ts: Optional[int] = Query(None, ge=1),
    # Absent max_points preserves legacy (no downsample). Charts pass max_points explicitly.
    max_points: Optional[int] = Query(None, ge=0, le=20000),
    view: Optional[str] = Query(None),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    effective_max_points = max_points
    effective_from_ts = from_ts
    metrics_view = coerce_optional_metrics_view(view)
    if metrics_view in {"chart", "summary", "light"}:
        if effective_max_points is None:
            effective_max_points = 500
        if effective_from_ts is None and metrics_view == "chart":
            effective_from_ts = int(time.time()) - 6 * 3600
    return store.list_task_system_metrics(
        task_id=task_id,
        limit=limit,
        offset=offset,
        from_ts=effective_from_ts,
        to_ts=to_ts,
        max_points=effective_max_points,
    )


@app.get("/api/v1/scan/tasks/{task_id}/incidents/export")
def export_task_incidents(
    task_id: str,
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
):
    report = store.get_scan_task_incident_report(task_id=task_id)
    if report is None:
        raise HTTPException(status_code=404, detail="Scan task not found")
    file_bytes, filename = build_scan_task_incidents_excel(report)
    return StreamingResponse(
        BytesIO(file_bytes),
        media_type=XLSX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/v1/scan/dashboard")
def dashboard(
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    now_value = time.monotonic()
    try:
        return _load_dashboard_single_flight()
    except Exception as exc:
        stale = _get_stale_dashboard(now_value)
        if stale is not None and _is_sqlite_busy_error(exc):
            logger.warning("Scan dashboard returning stale cache after SQLite lock: %s", exc)
            return stale
        if _is_sqlite_busy_error(exc):
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Scan dashboard is temporarily busy",
            ) from exc
        raise


@app.get("/api/v1/scan/review-items")
def review_items(
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    view: Optional[str] = Query("summary"),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    resolved_view, mobile_projection = _parse_scan_projection(view, default=ScanListView.summary.value)
    payload = store.list_incomplete_jobs(limit=limit, offset=offset, view=resolved_view)
    return _mobile_scan_page(payload, "review") if mobile_projection else payload


@app.get("/api/v1/scan/patterns")
def patterns(
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    items = list_patterns()
    return {"items": items, "total": len(items)}


@app.get("/api/v1/scan/agents")
def agents(
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> List[Dict[str, Any]]:
    return store.list_agents()


@app.get("/api/v1/scan/agents/activity")
def agents_activity(
    agent_id: List[str] = Query([]),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    return store.list_agents_activity(agent_ids=agent_id)


@app.get("/api/v1/scan/branches")
def branches(
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> List[str]:
    return store.list_branches()


@app.get("/api/v1/scan/agents/table")
def agents_table(
    q: Optional[str] = Query(None),
    branch: Optional[str] = Query(None),
    online: Optional[str] = Query(None),
    task_status: Optional[str] = Query(None),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    sort_by: Optional[str] = Query(None),
    sort_dir: Optional[str] = Query(None),
    view: Optional[str] = Query("summary"),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    resolved_view, mobile_projection = _parse_scan_projection(view, default=ScanListView.summary.value)
    if resolved_view != ScanListView.summary.value:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="agents table supports summary or mobile view")
    payload = store.list_agents_table(
        q=q,
        branch=branch,
        online=online,
        task_status=task_status,
        limit=limit,
        offset=offset,
        sort_by=sort_by,
        sort_dir=sort_dir,
    )
    return _mobile_scan_page(payload, "agent") if mobile_projection else payload


@app.get("/api/v1/scan/hosts")
def hosts(
    q: Optional[str] = Query(None),
    branch: Optional[str] = Query(None),
    status_value: Optional[str] = Query(None, alias="status"),
    severity: Optional[str] = Query(None),
    limit: int = Query(200, ge=1, le=500),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> List[Dict[str, Any]]:
    return store.list_hosts(
        q=q,
        branch=branch,
        status=status_value,
        severity=severity,
        limit=limit,
    )


@app.get("/api/v1/scan/hosts/table")
def hosts_table(
    q: Optional[str] = Query(None),
    branch: Optional[str] = Query(None),
    status_value: Optional[str] = Query(None, alias="status"),
    severity: Optional[str] = Query(None),
    limit: int = Query(50, ge=1, le=500),
    offset: int = Query(0, ge=0),
    sort_by: Optional[str] = Query(None),
    sort_dir: Optional[str] = Query(None),
    view: Optional[str] = Query("summary"),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    resolved_view, mobile_projection = _parse_scan_projection(view, default=ScanListView.summary.value)
    if resolved_view != ScanListView.summary.value:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="hosts table supports summary or mobile view")
    payload = store.list_hosts_table(
        q=q,
        branch=branch,
        status=status_value,
        severity=severity,
        limit=limit,
        offset=offset,
        sort_by=sort_by,
        sort_dir=sort_dir,
    )
    return _mobile_scan_page(payload, "host") if mobile_projection else payload


@app.get("/api/v1/scan/tasks")
def tasks(
    agent_id: Optional[str] = Query(None),
    status_value: Optional[str] = Query(None, alias="status"),
    command: Optional[str] = Query(None),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    view: Optional[str] = Query("detail"),
    _: Dict[str, Any] = Depends(require_web_permission(PERM_SCAN_READ)),
) -> Dict[str, Any]:
    resolved_view = _parse_scan_list_view(view, default=ScanListView.detail.value)
    return store.list_tasks(
        agent_id=agent_id,
        status=status_value,
        command=command,
        limit=limit,
        offset=offset,
        view=resolved_view,
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host=config.host,
        port=config.port,
        reload=False,
        loop="scan_server.uvicorn_loops:windows_proactor_loop_factory",
        proxy_headers=True,
        forwarded_allow_ips="127.0.0.1,::1",
    )
