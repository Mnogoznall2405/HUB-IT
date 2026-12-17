"""Shared server-side OpenCode pilot relay.

Opt-in (env configured), single-active-writer websocket bridge: the portal page
talks NDJSON over this websocket, the backend spawns the stdio-only
Hub.Assistant.Server helper which owns the shared broker history in a
provisioned server data root. No network listener is created by the helper and
no client-controlled path, identity or profile byte ever reaches it.

Cross-process mutual exclusion is not reimplemented here: the broker session
itself takes the per-user runtime lock (OpenCodePersistentStorage.AcquireRuntimeLock),
so a second helper for the same user fails its bind regardless of which host
process spawned it. The process-local slot table below is only a cheap early
busy signal and a bound on helper processes per web worker.
"""
from __future__ import annotations

import asyncio
import io
import json
import logging
import os
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import anyio
from fastapi import APIRouter, WebSocket, WebSocketDisconnect, status
from fastapi.concurrency import run_in_threadpool

from backend.api.deps import (
    _load_session_id_from_token,
    assert_access_token_still_valid,
    effective_public_permissions,
    ensure_user_permission,
    extract_websocket_access_token,
    get_current_user_from_websocket,
)
from backend.models.auth import User
from backend.services.auth_runtime_store_service import auth_runtime_store_service
from backend.services.authorization_service import PERM_CHAT_AI_SANDBOX
from backend.services.session_service import session_service
from backend.services.user_service import user_service

from .grants import shared_draft_grant, shared_read_grant
from .profile import build_assistant_profile

logger = logging.getLogger(__name__)
router = APIRouter()

MAX_INBOUND_BYTES = 96 * 1024
MAX_GRANT_LENGTH = 2048
STDOUT_LINE_LIMIT = 96 * 1024 + 1
OPEN_TIMEOUT_SEC = 10
WRITE_TIMEOUT_SEC = 10
SEND_TIMEOUT_SEC = 10
REVALIDATE_INTERVAL_SEC = 10
GRACEFUL_EXIT_SEC = 12
MAX_PROCESS_WRITERS = 2
PROTOCOL_VERSION = 1

# Fixed helper runtime environment: no portal secrets, only the exact operating-system
# and .NET host variables the runtime needs.
_ENV_ALLOWLIST_EXACT = {
    "APPDATA", "COMSPEC", "COMPUTERNAME", "DOTNET_ROOT", "DOTNET_ROOT_X64", "DOTNET_ROOT(X86)",
    "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "NUMBER_OF_PROCESSORS", "OS", "PATH", "PATHEXT",
    "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL", "PROCESSOR_REVISION",
    "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
    "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR",
}

_writer_slots_lock = threading.Lock()
_writer_slots: set[int] = set()


def _clean_env(environ: dict[str, str] | None = None) -> dict[str, str]:
    source = os.environ if environ is None else environ
    result: dict[str, str] = {}
    for key, value in source.items():
        if key.upper() in _ENV_ALLOWLIST_EXACT:
            result[key] = value
    return result


class SharedConfigError(Exception):
    pass


def load_shared_config(environ: dict[str, str] | None = None) -> dict[str, Any] | None:
    """Return the validated static helper layout or None when the pilot is disabled.

    Anything malformed in operator-controlled configuration fails closed with an
    error rather than a partially trusted layout.
    """
    values = os.environ if environ is None else environ
    home_raw = str(values.get("HUB_SHARED_OPENCODE_HOME") or "").strip()
    origin = str(values.get("HUB_SHARED_OPENCODE_ORIGIN") or "").strip()
    if not home_raw and not origin:
        return None
    if not home_raw or not origin:
        raise SharedConfigError("incomplete shared OpenCode configuration")
    if not Path(home_raw).is_absolute():
        raise SharedConfigError("shared OpenCode home is not absolute")
    try:
        parsed = urlsplit(origin)
    except ValueError as exc:
        raise SharedConfigError("shared OpenCode origin is malformed") from exc
    is_https = parsed.scheme == "https"
    is_loopback_http = parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost", "::1")
    if not (is_https or is_loopback_http):
        raise SharedConfigError("shared OpenCode origin is not HTTPS or loopback HTTP")
    if not parsed.hostname:
        raise SharedConfigError("shared OpenCode origin has no host")
    if parsed.username is not None or parsed.password is not None or "@" in (parsed.netloc or ""):
        raise SharedConfigError("shared OpenCode origin must not carry credentials")
    try:
        parsed.port
    except ValueError as exc:
        raise SharedConfigError("shared OpenCode origin port is malformed") from exc
    if parsed.query or parsed.fragment or parsed.path not in ("", "/"):
        raise SharedConfigError("shared OpenCode origin must be a bare origin")
    normalized_origin = origin.rstrip("/")
    layout = {
        "home": Path(home_raw),
        "origin": normalized_origin,
        "exe": Path(home_raw) / "Hub.Assistant.Server.exe",
        "runtime": Path(home_raw) / "runtime",
        "manifest": Path(home_raw) / "artifact-manifest.json",
        "history": Path(home_raw) / "history",
    }
    if not layout["exe"].is_file() or not layout["runtime"].is_dir() or not layout["manifest"].is_file() or not layout["history"].is_dir():
        raise SharedConfigError("shared OpenCode layout is not provisioned")
    return layout


def _json_line(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8") + b"\n"


def _shared_profile() -> dict[str, Any]:
    profile = build_assistant_profile()
    return {
        "version": profile.get("version"),
        "provider_id": profile.get("provider_id"),
        "default_model": profile.get("default_model"),
        "models": profile.get("models"),
        "limits": profile.get("limits"),
    }


def _grant_expiry_iso(claims) -> str:
    return datetime.fromtimestamp(int(claims.expires_at), timezone.utc).isoformat()


def _relay_grant(claims, grant_user) -> str:
    """Scoped derivative forwarded to the helper — never the original grant.

    The draft scope is the narrower opt-in when every server-side precondition
    holds for the verified user; anything else falls back to read-only. An
    already-shared client token must take the read-only path rather than the
    draft helper, which rejects re-scoping by design.
    """
    # Local import keeps the module free of a circular dependency at import time.
    from .mcp import shared_drafts_enabled

    if not claims.is_shared and shared_drafts_enabled(grant_user.permissions):
        return shared_draft_grant(claims)
    return shared_read_grant(claims)


def _authenticate_message_grant(grant: str):
    # Local import keeps the module free of a circular dependency at import time.
    from .router import authenticate_grant_with_user

    return authenticate_grant_with_user("Bearer " + grant)


def validate_open_message(obj: Any, *, current, session_id: str) -> tuple[dict[str, Any], Any] | None:
    """Validate the first client message and rebuild it from verified server state.

    Returns (rebuilt_message, claims) or None when the message must be rejected.
    Nothing client-controlled survives into the rebuilt user/grant payload.
    """
    if not isinstance(obj, dict) or obj.get("type") != "opencode.open":
        return None
    if obj.get("version") != PROTOCOL_VERSION:
        return None
    request_id = obj.get("requestId")
    instance_id = obj.get("instanceId")
    if not isinstance(request_id, str) or not request_id or len(request_id) > 64:
        return None
    if not isinstance(instance_id, str) or not instance_id or len(instance_id) > 64:
        return None
    if obj.get("installPackage") is not None:
        return None
    grant_evidence = obj.get("assistantGrant")
    if not isinstance(grant_evidence, dict) or not isinstance(grant_evidence.get("grant"), str):
        return None
    grant = grant_evidence["grant"]
    if len(grant) > MAX_GRANT_LENGTH:
        return None
    try:
        claims, grant_user = _authenticate_message_grant(grant)
    except Exception:
        return None
    if claims.session_id != session_id or int(grant_user.id) != int(current.id):
        return None
    offered_user = obj.get("user")
    if not isinstance(offered_user, dict):
        return None
    expected_user = {
        "hubUserId": int(current.id),
        "hubUsername": current.username,
        "sessionGeneration": int(claims.session_generation),
    }
    if offered_user != expected_user:
        return None
    # The helper only ever receives the scoped derivative, never the original grant.
    scoped_grant = _relay_grant(claims, grant_user)
    if len(scoped_grant) > MAX_GRANT_LENGTH:
        return None
    rebuilt = {
        "type": "opencode.open",
        "version": PROTOCOL_VERSION,
        "requestId": request_id,
        "instanceId": instance_id,
        "user": expected_user,
        "assistantGrant": {
            "grant": scoped_grant,
            "expiresAt": _grant_expiry_iso(claims),
            "profile": _shared_profile(),
        },
    }
    return rebuilt, claims


def validate_followup_message(obj: Any, *, instance_id: str, current, session_id: str) -> tuple[dict[str, Any], Any] | None:
    """Validate and reserialize a post-open relay message; grant rotation is re-verified.

    Returns (message, claims-or-None) on success — claims only for a verified grant
    rotation — or None when the message must be rejected.
    """
    if not isinstance(obj, dict):
        return None
    msg_type = obj.get("type")
    if msg_type not in ("opencode.apiRequest", "opencode.cancel", "opencode.grant", "opencode.revoke", "opencode.close"):
        return None
    if obj.get("version") != PROTOCOL_VERSION or obj.get("instanceId") != instance_id:
        return None
    if msg_type == "opencode.grant":
        grant = obj.get("grant")
        if not isinstance(grant, str) or len(grant) > MAX_GRANT_LENGTH:
            return None
        try:
            claims, grant_user = _authenticate_message_grant(grant)
        except Exception:
            return None
        if claims.session_id != session_id or int(grant_user.id) != int(current.id):
            return None
        scoped_grant = _relay_grant(claims, grant_user)
        if len(scoped_grant) > MAX_GRANT_LENGTH:
            return None
        return {
            "type": "opencode.grant",
            "version": PROTOCOL_VERSION,
            "requestId": obj.get("requestId"),
            "instanceId": instance_id,
            "grant": scoped_grant,
            "expiresAt": _grant_expiry_iso(claims),
        }, claims
    return obj, None


def _write_all(stream, data: bytes) -> None:
    view = memoryview(data)
    while view:
        written = stream.write(view)
        if written is None:
            written = len(view)
        if written <= 0:
            raise OSError("stdin write made no progress")
        view = view[written:]
    stream.flush()


def _stop_worker(proc: subprocess.Popen) -> None:
    try:
        if proc.stdin is not None and not proc.stdin.closed:
            proc.stdin.close()
    except Exception:
        pass
    try:
        proc.wait(timeout=GRACEFUL_EXIT_SEC)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.wait(timeout=5)
        except Exception:
            pass
    # Close the raw stdout pipe after the wait so a reader blocked in readline
    # unblocks instead of hanging the teardown gather.
    try:
        if proc.stdout is not None:
            proc.stdout.close()
    except Exception:
        pass


def _revalidate_session(token: str, user_id: int, session_id: str, grant_jti: str | None, grant_expires_at: float) -> bool:
    """Idle-safe revalidation: never touches or renews the HUB session or the grant."""
    try:
        assert_access_token_still_valid(token, touch_session=False)
    except Exception:
        return False
    if not session_service.is_session_active_for_user(session_id, user_id, use_cache=False):
        return False
    raw = user_service.get_by_id(user_id)
    if not raw or int(raw.get("id") or 0) != user_id or not raw.get("is_active"):
        return False
    public = user_service.to_public_user(raw)
    public["permissions"] = effective_public_permissions(public)
    try:
        ensure_user_permission(User(**public), PERM_CHAT_AI_SANDBOX)
    except Exception:
        return False
    if grant_jti and auth_runtime_store_service.is_jti_revoked(grant_jti, use_cache=False):
        return False
    if time.time() >= grant_expires_at:
        return False
    return True


async def _reject(websocket: WebSocket, code: int = status.WS_1008_POLICY_VIOLATION, *, reason: str = "") -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except Exception:
        pass


@router.websocket("/shared/ws")
async def shared_opencode_ws(websocket: WebSocket) -> None:
    layout = None
    try:
        layout = load_shared_config()
    except SharedConfigError:
        await _reject(websocket)
        return
    if layout is None:
        await _reject(websocket)
        return
    if websocket.url.query:
        await _reject(websocket)
        return
    origin_header = str(websocket.headers.get("origin") or "").rstrip("/")
    if not origin_header or origin_header != layout["origin"]:
        await _reject(websocket)
        return
    try:
        current = await get_current_user_from_websocket(websocket)
        ensure_user_permission(current, PERM_CHAT_AI_SANDBOX)
    except Exception:
        await _reject(websocket)
        return
    token = extract_websocket_access_token(websocket)
    try:
        session_id = await run_in_threadpool(_load_session_id_from_token, token)
    except Exception:
        await _reject(websocket)
        return
    if not session_id:
        await _reject(websocket)
        return

    user_id = int(current.id)
    claimed = False
    proc: subprocess.Popen | None = None
    tasks: list[asyncio.Task] = []
    try:
        await websocket.accept()
        # First message must be the verified opencode.open within the bounded window.
        try:
            first_text = await asyncio.wait_for(websocket.receive_text(), timeout=OPEN_TIMEOUT_SEC)
        except (asyncio.TimeoutError, WebSocketDisconnect):
            return
        if len(first_text.encode("utf-8")) > MAX_INBOUND_BYTES:
            return
        try:
            first_obj = json.loads(first_text)
        except ValueError:
            return
        validated = await run_in_threadpool(validate_open_message, first_obj, current=current, session_id=session_id)
        if validated is None:
            return
        open_message, claims = validated
        instance_id = open_message["instanceId"]

        # The cheap process-local busy signal is taken only after the grant is verified,
        # never while awaiting, and the real cross-process exclusion comes from the
        # broker session runtime lock inside the helper itself.
        with _writer_slots_lock:
            same_user = user_id in _writer_slots
            if not same_user and len(_writer_slots) < MAX_PROCESS_WRITERS:
                _writer_slots.add(user_id)
                claimed = True
        if not claimed:
            # The two refusals are operationally different: same-user means the history is
            # open elsewhere (actionable by the user), capacity means the host is full.
            await _reject(websocket, 1013, reason="history-in-use" if same_user else "capacity")
            return

        grant_expires_at = float(claims.expires_at)
        grant_jti = claims.jti

        proc = subprocess.Popen(
            [
                str(layout["exe"]),
                layout["origin"],
                str(layout["runtime"]),
                str(layout["manifest"]),
                str(layout["history"]),
            ],
            shell=False,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            cwd=str(layout["home"]),
            env=_clean_env(),
            bufsize=0,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        # Raw FileIO.readline loops byte-by-byte; a buffered reader is required for
        # line-oriented relay throughput.
        stdout_reader = io.BufferedReader(proc.stdout, buffer_size=STDOUT_LINE_LIMIT)

        async def client_to_stdin() -> None:
            nonlocal grant_jti, grant_expires_at
            assert proc.stdin is not None
            await asyncio.wait_for(asyncio.to_thread(_write_all, proc.stdin, _json_line(open_message)), WRITE_TIMEOUT_SEC)
            while True:
                text = await websocket.receive_text()
                if len(text.encode("utf-8")) > MAX_INBOUND_BYTES:
                    raise WebSocketDisconnect()
                try:
                    obj = json.loads(text)
                except ValueError:
                    raise WebSocketDisconnect()
                validated_followup = await run_in_threadpool(
                    validate_followup_message, obj, instance_id=instance_id, current=current, session_id=session_id
                )
                if validated_followup is None:
                    raise WebSocketDisconnect()
                followup, rotation_claims = validated_followup
                line = _json_line(followup)
                if len(line) > MAX_INBOUND_BYTES + 1:
                    raise WebSocketDisconnect()
                await asyncio.wait_for(asyncio.to_thread(_write_all, proc.stdin, line), WRITE_TIMEOUT_SEC)
                if rotation_claims is not None:
                    grant_jti = rotation_claims.jti
                    grant_expires_at = float(rotation_claims.expires_at)

        async def stdout_to_client() -> None:
            while True:
                line = await asyncio.to_thread(stdout_reader.readline, STDOUT_LINE_LIMIT)
                if not line:
                    return
                if len(line) > MAX_INBOUND_BYTES:
                    return
                await asyncio.wait_for(websocket.send_text(line.decode("utf-8", errors="replace")), SEND_TIMEOUT_SEC)

        async def revalidate_loop() -> None:
            while True:
                await asyncio.sleep(REVALIDATE_INTERVAL_SEC)
                ok = await run_in_threadpool(
                    _revalidate_session, token, user_id, session_id, grant_jti, grant_expires_at
                )
                if not ok:
                    return

        tasks = [
            asyncio.create_task(client_to_stdin()),
            asyncio.create_task(stdout_to_client()),
            asyncio.create_task(revalidate_loop()),
        ]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.warning("shared OpenCode relay failed: %s", type(exc).__name__)
    finally:
        with anyio.CancelScope(shield=True):
            for task in tasks:
                task.cancel()
            # CancelledError inherits BaseException: gather must use return_exceptions
            # or the teardown itself leaks before the worker is stopped.
            await asyncio.gather(*tasks, return_exceptions=True)
            try:
                if proc is not None:
                    await asyncio.to_thread(_stop_worker, proc)
            finally:
                if claimed:
                    with _writer_slots_lock:
                        _writer_slots.discard(user_id)
                await _reject(websocket, 1000 if proc else 1008)
