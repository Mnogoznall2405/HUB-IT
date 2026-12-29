"""Shared server-side OpenCode relay.

Opt-in (env configured), websocket-multiplexed bridge: each portal page talks the
inner OpenCode protocol over this websocket, the backend multiplexes every verified
channel of one user scope onto a single stdio-only Hub.Assistant.Server helper
process, which owns the shared broker history in a provisioned server data root.
No network listener is created by the helper and no client-controlled path,
identity or profile byte ever reaches it. Channel ids are generated here, never
accepted from any client.

Cross-process mutual exclusion is not reimplemented here: the broker session
itself takes the per-user runtime lock (OpenCodePersistentStorage.AcquireRuntimeLock),
so a second helper for the same user fails its bind regardless of which host
process spawned it. The process-local registry below is the channel multiplexing
table and a bound on helper processes per web worker; the single-process
deployment affinity requirement is explicit — one web worker must serve all
assistant websockets of a user for the multiplexing to be correct. Mail editing
also needs the user's MCP requests on that worker. An unbound request fails closed.
"""
from __future__ import annotations

import asyncio
import io
import json
import logging
import os
import re
import secrets
import subprocess
import threading
import time
import unicodedata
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
from backend.services.authorization_service import (
    PERM_CHAT_AI_SANDBOX,
    PERM_MAIL_ACCESS,
    PERM_CHAT_AI_WEBFETCH,
    PERM_CHAT_AI_WEBSEARCH,
)
from backend.services.session_service import session_service
from backend.services.user_service import user_service

from . import background_turn, mail_upload
from .grants import (
    shared_action_grant,
    shared_actions_enabled,
    shared_draft_grant,
    shared_read_grant,
    verify_assistant_grant,
)
from .profile import build_assistant_profile

logger = logging.getLogger(__name__)
router = APIRouter()

MAX_INBOUND_BYTES = 96 * 1024
MAX_PROMPT_LINE_BYTES = 3 * 1024 * 1024
MAX_GRANT_LENGTH = 2048
STDOUT_LINE_LIMIT = 96 * 1024 + 512
OPEN_TIMEOUT_SEC = 10
BIND_TIMEOUT_SEC = 15
WRITE_TIMEOUT_SEC = 10
SEND_TIMEOUT_SEC = 10
REVALIDATE_INTERVAL_SEC = 10
GRACEFUL_EXIT_SEC = 12
MAX_PROCESS_WRITERS = 10
PROTOCOL_VERSION = 1
CHANNEL_QUEUE_BOUND = 256
MAX_REQUEST_IDS_PER_SOCKET = 8192
_INSTANCE_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_CHANNEL_ID_RE = re.compile(r"^[0-9a-f]{32}$")

# Fixed helper runtime environment: no portal secrets, only the exact operating-system
# and .NET host variables the runtime needs.
_ENV_ALLOWLIST_EXACT = {
    "APPDATA", "COMSPEC", "COMPUTERNAME", "DOTNET_ROOT", "DOTNET_ROOT_X64", "DOTNET_ROOT(X86)",
    "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "NUMBER_OF_PROCESSORS", "OS", "PATH", "PATHEXT",
    "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL", "PROCESSOR_REVISION",
    "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
    "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR",
}

_registry_lock = threading.Lock()
# (uid, None) for the user-scoped read-only runtime, (uid, session_id) for a
# session-scoped drafts runtime. Never both scopes for one user at a time.
_workers: dict[tuple[int, str | None], "_Worker"] = {}

# Terminal queue sentinel: channel EOF, worker failure or forced slow-channel detach.
_SENTINEL = object()


def _clean_env(environ: dict[str, str] | None = None) -> dict[str, str]:
    source = os.environ if environ is None else environ
    result: dict[str, str] = {}
    for key, value in source.items():
        if key.upper() in _ENV_ALLOWLIST_EXACT:
            result[key] = value
    return result


class SharedConfigError(Exception):
    pass


class WorkerGone(Exception):
    pass


def load_shared_config(environ: dict[str, str] | None = None) -> dict[str, Any] | None:
    """Return the validated static helper layout or None when the relay is disabled.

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


def _inbound_limit(message: Any) -> int:
    if (
        isinstance(message, dict)
        and message.get("type") == "opencode.apiRequest"
        and message.get("method") == "POST"
        and isinstance(message.get("path"), str)
        and re.fullmatch(r"/api/session/ses_[A-Za-z0-9]{26}/prompt", message["path"])
    ):
        return MAX_PROMPT_LINE_BYTES
    return MAX_INBOUND_BYTES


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

    if not claims.is_shared and shared_actions_enabled(grant_user.permissions):
        return shared_action_grant(claims)
    if not claims.is_shared and shared_drafts_enabled(grant_user.permissions):
        return shared_draft_grant(claims)
    return shared_read_grant(claims)


def _authenticate_message_grant(grant: str):
    # Local import keeps the module free of a circular dependency at import time.
    from .router import authenticate_grant_with_user

    return authenticate_grant_with_user("Bearer " + grant)


def _grant_scope_pair(grant: str) -> tuple[bool, bool]:
    """(shared_read_only, shared_actions) of the verified scoped derivative.

    Fails closed by raising: an invalid or non-shared token must never degrade
    into a wider scope by accident; the actions scope is a separate signed
    credential family that must never be inferred from the read-only bool.
    """
    claims = verify_assistant_grant(grant)
    if not claims.is_shared:
        raise WebSocketDisconnect()
    return bool(claims.shared_read_only), bool(claims.shared_actions)


_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _valid_request_id(value: Any) -> bool:
    return isinstance(value, str) and not value.startswith(mail_upload.PREFIX) and bool(_REQUEST_ID_RE.fullmatch(value))


def _valid_version(value: Any) -> bool:
    # Exact integer 1: bool is an int subclass and must not pass, nor may 1.0 or "1".
    return type(value) is int and value == 1


def validate_open_message(obj: Any, *, current, session_id: str) -> tuple[dict[str, Any], Any] | None:
    """Validate the first client message and rebuild it from verified server state.

    Returns (rebuilt_message, claims) or None when the message must be rejected.
    Nothing client-controlled survives into the rebuilt user/grant payload.
    """
    if not isinstance(obj, dict) or obj.get("type") != "opencode.open":
        return None
    if not _valid_version(obj.get("version")):
        return None
    request_id = obj.get("requestId")
    instance_id = obj.get("instanceId")
    if not _valid_request_id(request_id):
        return None
    if not isinstance(instance_id, str) or not _INSTANCE_ID_RE.fullmatch(instance_id):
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


def _blocked_server_host_action(api: dict[str, Any]) -> bool:
    """Host-side document and mail actions must never reach a headless server runtime."""
    if api.get("mailDraftOnce"):
        return True
    path = str(api.get("path") or "").split("?", 1)[0]
    lowered = path.lower()
    if lowered.endswith("/hub-document"):
        return True
    return lowered.startswith("/api/hub-documents/") and path != "/api/hub-documents/upload"


def validate_followup_message(obj: Any, *, instance_id: str, current, session_id: str) -> tuple[dict[str, Any], Any] | None:
    """Validate and reserialize a post-open relay message; grant rotation is re-verified.

    Returns (message, claims-or-None) on success — claims only for a verified grant
    rotation — or None when the message must be rejected. Every message is rebuilt
    from a fixed key whitelist: a forged instance, channel, or duplicated key in the
    client payload can never reach the helper.
    """
    if not isinstance(obj, dict):
        return None
    msg_type = obj.get("type")
    if msg_type not in ("opencode.apiRequest", "opencode.cancel", "opencode.grant", "opencode.revoke", "opencode.close", "opencode.permissionReply"):
        return None
    if not _valid_version(obj.get("version")) or obj.get("instanceId") != instance_id:
        return None
    if not _valid_request_id(obj.get("requestId")):
        return None
    base = {
        "type": msg_type,
        "version": PROTOCOL_VERSION,
        "requestId": obj["requestId"],
        "instanceId": instance_id,
    }
    if msg_type == "opencode.apiRequest":
        method = obj.get("method")
        path = obj.get("path")
        if not isinstance(method, str) or not 0 < len(method) <= 8 or not method.isascii() or not method.isalpha():
            return None
        if not isinstance(path, str) or not 0 < len(path) <= 2048 or not path.startswith("/") or not path.isascii():
            return None
        if any(ord(character) < 32 for character in path):
            return None
        headers = obj.get("headers")
        rebuilt_headers: dict[str, str] = {}
        if headers is not None:
            if not isinstance(headers, dict) or len(headers) > 32:
                return None
            for key, value in headers.items():
                if not isinstance(key, str) or not isinstance(value, str) or len(key) > 128 or len(value) > 8192:
                    return None
                rebuilt_headers[key] = value
        body = obj.get("bodyBase64")
        if body is not None and not isinstance(body, str):
            return None
        candidate = {**base, "method": method.upper(), "path": path}
        if rebuilt_headers:
            candidate["headers"] = rebuilt_headers
        if body is not None:
            candidate["bodyBase64"] = body
        if _blocked_server_host_action({**obj, "path": path}):
            return None
        return candidate, None
    if msg_type == "opencode.cancel":
        target = obj.get("targetRequestId")
        if not _valid_request_id(target):
            return None
        return {**base, "targetRequestId": target}, None
    if msg_type == "opencode.permissionReply":
        # Closed consent shape only: exact keys, fixed enums, bounded opaque strings.
        # The helper independently re-verifies the pending request target; anything
        # outside this shape never leaves the relay.
        if set(obj) != {"type", "version", "requestId", "instanceId", "sessionId", "permissionRequestId", "action", "target", "decision"}:
            return None
        reply_session = obj.get("sessionId")
        if not isinstance(reply_session, str) or not re.fullmatch(r"ses_[A-Za-z0-9]{26}", reply_session):
            return None
        permission_id = obj.get("permissionRequestId")
        if (
            not isinstance(permission_id, str)
            or len(permission_id) != 30
            or not permission_id.startswith("per_")
            or not permission_id[4:].isascii()
            or not permission_id[4:].isalnum()
        ):
            return None
        action = obj.get("action")
        if not isinstance(action, str) or action not in ("websearch", "webfetch"):
            return None
        target = obj.get("target")
        if (
            not isinstance(target, str)
            or not target.strip()
            or len(target) > 2048
            or any(unicodedata.category(character).startswith("C") for character in target)
        ):
            return None
        decision = obj.get("decision")
        if not isinstance(decision, str) or decision not in ("once", "reject"):
            return None
        return {
            **base,
            "sessionId": reply_session,
            "permissionRequestId": permission_id,
            "action": action,
            "target": target,
            "decision": decision,
        }, None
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
            **base,
            "grant": scoped_grant,
            "expiresAt": _grant_expiry_iso(claims),
        }, claims
    return base, None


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


def _stop_worker(proc: subprocess.Popen, *, grace_sec: float = GRACEFUL_EXIT_SEC) -> bool:
    try:
        if proc.stdin is not None and not proc.stdin.closed:
            proc.stdin.close()
    except Exception:
        pass
    stopped = False
    try:
        proc.wait(timeout=grace_sec)
        stopped = True
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.wait(timeout=5)
            stopped = True
        except Exception:
            pass
    # Close the raw stdout pipe after the wait so a reader blocked in readline
    # unblocks instead of hanging the teardown gather.
    try:
        if proc.stdout is not None:
            proc.stdout.close()
    except Exception:
        pass
    if not stopped:
        logger.warning("shared OpenCode helper exit could not be confirmed")
    return stopped


def _revalidate_session_user(token: str, user_id: int, session_id: str, grant_jti: str | None, grant_expires_at: float) -> dict[str, Any] | None:
    """Idle-safe revalidation returning the fresh public user payload, or None.

    Never touches or renews the HUB session or the grant; callers needing only the
    boolean health signal use _revalidate_session.
    """
    try:
        assert_access_token_still_valid(token, touch_session=False)
    except Exception:
        return None
    if not session_service.is_session_active_for_user(session_id, user_id, use_cache=False):
        return None
    raw = user_service.get_by_id(user_id)
    if not raw or int(raw.get("id") or 0) != user_id or not raw.get("is_active"):
        return None
    public = user_service.to_public_user(raw)
    public["permissions"] = effective_public_permissions(public)
    try:
        ensure_user_permission(User(**public), PERM_CHAT_AI_SANDBOX)
    except Exception:
        return None
    if grant_jti and auth_runtime_store_service.is_jti_revoked(grant_jti, use_cache=False):
        return None
    if time.time() >= grant_expires_at:
        return None
    return public


def _revalidate_session(token: str, user_id: int, session_id: str, grant_jti: str | None, grant_expires_at: float) -> bool:
    """Idle-safe revalidation: never touches or renews the HUB session or the grant."""
    return _revalidate_session_user(token, user_id, session_id, grant_jti, grant_expires_at) is not None


async def _reject(websocket: WebSocket, code: int = status.WS_1008_POLICY_VIOLATION, *, reason: str = "") -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except Exception:
        pass


class _Refusal(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


# In-flight cold spawns per user: exactly one at a time, so a simultaneous same-user
# cold attach can never multiply transient duplicate helper processes.
_starting: dict[int, "asyncio.Future[None]"] = {}


def _registry_scan(uid: int, owner_key: tuple[int, str | None], shared_read_only: bool, shared_actions: bool, loop: asyncio.AbstractEventLoop) -> tuple[str | None, "_Worker | None"]:
    """Lock-internal scan: refusal reason and healthy existing worker, if any."""
    existing = _workers.get(owner_key)
    if existing is not None and (existing.shared_read_only != shared_read_only or existing.shared_actions != shared_actions):
        # The read-only and actions scopes share the user-scoped owner key: a crossover
        # attach must never reuse, join or replace the other scope's live runtime.
        return "scope-conflict", None
    for key, other in _workers.items():
        if key[0] != uid or key == owner_key:
            continue
        return (
            "scope-conflict" if (other.shared_read_only, other.shared_actions) != (shared_read_only, shared_actions) else "history-in-use"
        ), None
    if existing is not None:
        if existing.stopping or existing.failed or existing.loop is not loop:
            return "history-in-use", None
        return None, existing
    # Capacity counts distinct users across live workers and in-flight spawns.
    busy_users = {key[0] for key in _workers} | set(_starting)
    if uid not in busy_users and len(busy_users) >= MAX_PROCESS_WRITERS:
        return "capacity", None
    return None, None


async def _acquire_worker(layout: dict[str, Any], owner_key: tuple[int, str | None], *, shared_read_only: bool, shared_actions: bool = False, session_id: str) -> tuple["_Worker", bool]:
    """Bounded cold-spawn reservation: one spawn per user, waiters re-evaluate after it."""
    uid = owner_key[0]
    loop = asyncio.get_running_loop()
    scope_arg = "shared-read" if shared_read_only else ("shared-actions" if shared_actions else "shared-drafts")
    while True:
        with _registry_lock:
            refusal, existing = _registry_scan(uid, owner_key, shared_read_only, shared_actions, loop)
            if refusal is not None:
                raise _Refusal(refusal)
            if existing is not None:
                return existing, False
            signal = _starting.get(uid)
            if signal is None:
                signal = loop.create_future()
                _starting[uid] = signal
                owner = True
            else:
                owner = False
        if not owner:
            # A signal created on another loop can never be awaited here: fail closed
            # immediately instead of spinning on it forever.
            if signal.get_loop() is not loop:
                raise _Refusal("history-in-use")
            # Another same-user attach is spawning right now: wait outside the lock,
            # then re-evaluate the registry from scratch.
            with anyio.CancelScope(shield=True):
                try:
                    await asyncio.shield(signal)
                except Exception:
                    pass
            continue

        proc: subprocess.Popen | None = None
        try:
            spawn = asyncio.create_task(asyncio.to_thread(_spawn_helper, layout, scope_arg))
            try:
                proc = await asyncio.shield(spawn)
            except asyncio.CancelledError:
                # Reap the in-flight spawn even when the attaching socket is gone:
                # never leak a half-started helper, never hand it to anyone either.
                with anyio.CancelScope(shield=True):
                    try:
                        proc = await spawn
                    except Exception:
                        proc = None
                if proc is not None:
                    with anyio.CancelScope(shield=True):
                        await asyncio.to_thread(_stop_worker, proc)
                raise
        finally:
            with _registry_lock:
                _starting.pop(uid, None)
            if not signal.done():
                signal.set_result(None)

        if proc is None:
            raise _Refusal("capacity")
        candidate = _Worker(proc, owner_key, shared_read_only=shared_read_only, shared_actions=shared_actions, session_id=session_id, loop=loop)
        with _registry_lock:
            refusal, existing = _registry_scan(uid, owner_key, shared_read_only, shared_actions, loop)
            if refusal is None and existing is None:
                _workers[owner_key] = candidate
                return candidate, True
        # Lost a consistency race (scope conflict or a same-key worker appeared): sacrifice.
        await asyncio.to_thread(_stop_worker, proc)
        if existing is not None:
            return existing, False
        raise _Refusal(refusal or "history-in-use")


def _spawn_helper(layout: dict[str, Any], scope: str) -> subprocess.Popen:
    return subprocess.Popen(
        [
            str(layout["exe"]),
            layout["origin"],
            str(layout["runtime"]),
            str(layout["manifest"]),
            str(layout["history"]),
            scope,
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


class _Worker:
    """One helper process multiplexing the independent channels of a single user scope.

    All mutable channel state lives on the owning event loop; the registry lock only
    ever protects the process table itself and is never held across a blocking wait.
    """

    def __init__(self, proc: subprocess.Popen, owner_key: tuple[int, str | None], *, shared_read_only: bool, shared_actions: bool = False, session_id: str, loop: asyncio.AbstractEventLoop) -> None:
        self.proc = proc
        # Raw FileIO.readline loops byte-by-byte; a buffered reader is required for
        # line-oriented relay throughput.
        self.reader = io.BufferedReader(proc.stdout, buffer_size=STDOUT_LINE_LIMIT)  # type: ignore[arg-type]
        self.owner_key = owner_key
        self.shared_read_only = shared_read_only
        self.shared_actions = shared_actions
        self.creator_session_id = session_id
        self.loop = loop
        self.write_lock = asyncio.Lock()
        self.channels: dict[str, asyncio.Queue] = {}
        # Overflowed slow consumers stay registered so the owner-teardown revoke still
        # reaches the helper lease; every other write and inbound frame is blocked.
        self.overflowed: set[str] = set()
        self.stopping = False
        self.failed = False
        self.pump_task: asyncio.Task | None = None
        self.observers: set[asyncio.Task] = set()
        self.background_reads: dict[str, str] = {}

    def start(self) -> None:
        self.pump_task = asyncio.create_task(self._pump(), name="shared-opencode-pump")

    async def send(self, channel: str, message: dict[str, Any]) -> None:
        if self.failed or self.stopping or channel not in self.channels:
            # Stale writes for a detached channel are dropped, never written to the pipe.
            raise WorkerGone()
        if channel in self.overflowed and message.get("type") not in ("opencode.revoke", "opencode.close"):
            raise WorkerGone()
        data = _json_line({"channel": channel, "message": message})
        if len(data) > _inbound_limit(message) + 128:
            raise WebSocketDisconnect()
        assert self.proc.stdin is not None
        async with self.write_lock:
            if self.failed or self.stopping or channel not in self.channels:
                raise WorkerGone()
            write = asyncio.create_task(
                asyncio.wait_for(asyncio.to_thread(_write_all, self.proc.stdin, data), WRITE_TIMEOUT_SEC)
            )
            try:
                try:
                    await asyncio.shield(write)
                except asyncio.CancelledError:
                    # A cancelled caller must not drop the lock while the write thread is
                    # still live: hold it shielded until the write finishes or times out.
                    with anyio.CancelScope(shield=True):
                        await write
                    raise
            except Exception:
                # A broken or timed-out write may still be completing on its thread; the
                # only safe response is failing every peer and stopping the process.
                self.fail_all()
                self._ensure_shutdown()
                raise

    def force_sentinel(self, queue: asyncio.Queue) -> None:
        try:
            queue.put_nowait(_SENTINEL)
            return
        except asyncio.QueueFull:
            pass
        # A slow channel being detached anyway: the entire stale backlog is dropped so
        # the terminal sentinel is next, never 255 dying frames.
        while True:
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                break
        try:
            queue.put_nowait(_SENTINEL)
        except asyncio.QueueFull:
            pass

    def detach_channel(self, channel: str) -> None:
        self.overflowed.discard(channel)
        queue = self.channels.pop(channel, None)
        if queue is not None:
            self.force_sentinel(queue)

    def fail_all(self) -> None:
        self.failed = True
        for queue in list(self.channels.values()):
            self.force_sentinel(queue)
        self.channels.clear()
        self.overflowed.clear()

    async def _pump(self) -> None:
        try:
            while True:
                line = await asyncio.to_thread(self.reader.readline, STDOUT_LINE_LIMIT)
                if not line:
                    return
                if len(line) > STDOUT_LINE_LIMIT - 1:
                    continue
                try:
                    envelope = json.loads(line.decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    continue
                if not isinstance(envelope, dict):
                    continue
                channel = envelope.get("channel")
                if not isinstance(channel, str) or not _CHANNEL_ID_RE.fullmatch(channel):
                    continue
                queue = self.channels.get(channel)
                if queue is None:
                    # Stale frames of an already detached channel are expected and ignored.
                    continue
                if envelope.get("closed") is True:
                    self.channels.pop(channel, None)
                    self.overflowed.discard(channel)
                    self.force_sentinel(queue)
                    continue
                if channel in self.overflowed:
                    # Already terminally signalled: further frames for it are dropped,
                    # the lease itself dies with the owner teardown revoke.
                    continue
                message = envelope.get("message")
                if not isinstance(message, dict):
                    continue
                # Ignore abandoned GUI streams before they can overflow
                # the observer's queue between transcript reads.
                if channel in self.background_reads and message.get("requestId") != self.background_reads[channel]:
                    continue
                try:
                    queue.put_nowait(message)
                except asyncio.QueueFull:
                    # A slow or dead consumer must never block its peers. The channel
                    # stays registered — only an overflow mark — so the owner teardown
                    # revoke still releases the helper-side lease.
                    self.overflowed.add(channel)
                    self.force_sentinel(queue)
        except Exception:
            pass
        finally:
            self.fail_all()
            self._ensure_shutdown()

    def _ensure_shutdown(self, *, grace_sec: float = GRACEFUL_EXIT_SEC) -> None:
        if self.stopping:
            return
        self.stopping = True
        try:
            asyncio.create_task(_shutdown_worker(self, grace_sec=grace_sec), name="shared-opencode-shutdown")
        except RuntimeError:
            pass

    def note_last_detached(self) -> None:
        if not self.channels:
            self._ensure_shutdown()


async def _shutdown_worker(worker: _Worker, *, grace_sec: float = GRACEFUL_EXIT_SEC) -> None:
    """Stop the process first; the user registry slot is released only after the exit."""
    exited = False
    try:
        if worker.pump_task is not None and worker.pump_task is not asyncio.current_task():
            worker.pump_task.cancel()
        stopped = False
        try:
            stopped = await asyncio.shield(asyncio.to_thread(_stop_worker, worker.proc, grace_sec=grace_sec))
        except asyncio.CancelledError:
            # The stop thread outlives a cancelled waiter; releasing the slot on the
            # strength of a maybe-live process is never allowed.
            pass
        except Exception:
            pass
        exited = bool(stopped)
        while not exited:
            try:
                if worker.proc.poll() is not None:
                    exited = True
                    break
            except Exception:
                break
            await asyncio.sleep(1)
    finally:
        if exited:
            with _registry_lock:
                if _workers.get(worker.owner_key) is worker:
                    del _workers[worker.owner_key]


def _revoke_message(instance_id: str) -> dict[str, Any]:
    return {
        "type": "opencode.revoke",
        "version": PROTOCOL_VERSION,
        "requestId": "rv" + secrets.token_hex(8),
        "instanceId": instance_id,
    }


async def _release_channel(worker, channel, instance_id, lifecycle_sent):
    try:
        if instance_id and not lifecycle_sent:
            await worker.send(channel, _revoke_message(instance_id))
    except Exception:
        pass
    finally:
        worker.detach_channel(channel)
        worker.note_last_detached()


async def _finish_disconnected(worker, channel, instance_id, turns, auth):
    async def send(message):
        worker.background_reads[channel] = message["requestId"]
        await worker.send(channel, message)

    async def authorized():
        fresh = await asyncio.to_thread(_revalidate_session_user, *auth)
        return fresh is not None and (not worker.shared_actions or shared_actions_enabled(fresh.get("permissions")))

    try:
        await asyncio.wait_for(background_turn.observe(
            worker.owner_key[0], turns, instance_id, worker.channels[channel], send, authorized,
        ), timeout=min(900, max(0, auth[-1] - time.time())))
    except Exception as exc:
        logger.warning("shared OpenCode background observation ended: %s", type(exc).__name__)
    finally:
        with anyio.CancelScope(shield=True):
            worker.background_reads.pop(channel, None)
            await _release_channel(worker, channel, instance_id, False)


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
    worker: _Worker | None = None
    channel: str | None = None
    queue: asyncio.Queue | None = None
    instance_id = ""
    lifecycle_sent = [False]
    tasks: list[asyncio.Task] = []
    bind_timed_out = False
    transport_lost = False
    bound = False
    turns: dict[str, str] = {}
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
            logger.warning("shared OpenCode open refused: invalid envelope or grant")
            return
        open_message, claims = validated
        instance_id = open_message["instanceId"]
        scoped_grant = open_message["assistantGrant"]["grant"]
        shared_read_only, shared_actions = _grant_scope_pair(scoped_grant)
        # v2 and v4 are user-scoped runtimes shared across the employee's concurrent
        # logins; v3 keeps the existing per-login ownership.
        owner_key: tuple[int, str | None] = (user_id, None) if (shared_read_only or shared_actions) else (user_id, session_id)

        try:
            worker, created = await _acquire_worker(
                layout, owner_key, shared_read_only=shared_read_only, shared_actions=shared_actions, session_id=session_id
            )
        except _Refusal as refusal:
            logger.warning("shared OpenCode acquire refused: %s", refusal.reason)
            await _reject(websocket, 1013, reason=refusal.reason)
            return
        if len(worker.channels) >= 8:
            await _reject(websocket, 1013, reason="capacity")
            return

        channel = secrets.token_hex(16)
        queue = asyncio.Queue(maxsize=CHANNEL_QUEUE_BOUND)
        worker.channels[channel] = queue
        if created:
            worker.start()

        grant_expires_at = float(claims.expires_at)
        grant_jti = claims.jti

        # Exact request-id replay protection per socket (the open counts too): the
        # coordinator notices duplicates only after TryStartApiRequest, which is too
        # late for mutations, so a repeat or an overflow never reaches the pipe.
        seen_request_ids: set[str] = {str(open_message["requestId"])}

        async def mail_authorized():
            fresh = await asyncio.to_thread(
                _revalidate_session_user, token, user_id, session_id, grant_jti, grant_expires_at
            )
            rights = (fresh or {}).get("permissions") or ()
            return PERM_MAIL_ACCESS in rights and shared_actions_enabled(rights)

        uploads = mail_upload.MailUploadChannel(
            user_id, instance_id, mail_authorized, lambda message: worker.send(channel, message)
        )

        async def client_to_worker() -> bool | None:
            nonlocal grant_jti, grant_expires_at, scoped_grant
            assert worker is not None and channel is not None
            await worker.send(channel, open_message)
            while True:
                try:
                    text = await websocket.receive_text()
                except WebSocketDisconnect as exc:
                    # Only a lost transport. Policy, validation, grant failure,
                    # explicit close/revoke or cancellation always tear down.
                    return exc.code in (1001, 1006)
                wire_bytes = len(text.encode("utf-8"))
                if wire_bytes > MAX_PROMPT_LINE_BYTES:
                    raise WebSocketDisconnect()
                try:
                    obj = json.loads(text)
                except (ValueError, RecursionError):
                    raise WebSocketDisconnect()
                if wire_bytes > _inbound_limit(obj):
                    raise WebSocketDisconnect()
                validated_followup = await run_in_threadpool(
                    validate_followup_message, obj, instance_id=instance_id, current=current, session_id=session_id
                )
                if validated_followup is None:
                    raise WebSocketDisconnect()
                followup, rotation_claims = validated_followup
                followup_id = str(followup["requestId"])
                if followup_id in seen_request_ids or len(seen_request_ids) >= MAX_REQUEST_IDS_PER_SOCKET:
                    raise WebSocketDisconnect()
                seen_request_ids.add(followup_id)
                if rotation_claims is not None:
                    # Mixed scope on rotation is refused exactly like on attach — a v2/v4
                    # or v4/v3 crossover included — and the rotated grant must belong to
                    # the same login generation as the open.
                    rotated_read_only, rotated_actions = _grant_scope_pair(followup["grant"])
                    if rotated_read_only != worker.shared_read_only or rotated_actions != worker.shared_actions:
                        raise WebSocketDisconnect()
                    if int(rotation_claims.session_generation) != int(claims.session_generation):
                        raise WebSocketDisconnect()
                if followup["type"] == "opencode.permissionReply":
                    # Web consent replies exist only in the actions scope, and every one
                    # of them revalidates the socket session and the operator gate fresh.
                    if not worker.shared_actions:
                        raise WebSocketDisconnect()
                    fresh_consent = await run_in_threadpool(
                        _revalidate_session_user, token, user_id, session_id, grant_jti, grant_expires_at
                    )
                    if fresh_consent is None or not shared_actions_enabled(fresh_consent.get("permissions")):
                        raise WebSocketDisconnect()
                    # An approving consent additionally requires the exact current web
                    # right on the revalidated user: a once-approval for a resource the
                    # employee may no longer fetch/search is never forwarded. Reject
                    # decisions stay permitted — refusing consent is never a privilege.
                    required = PERM_CHAT_AI_WEBFETCH if followup["action"] == "webfetch" else PERM_CHAT_AI_WEBSEARCH
                    if followup["decision"] == "once" and required not in fresh_consent.get("permissions", ()):
                        raise WebSocketDisconnect()
                if (
                    followup["type"] == "opencode.apiRequest"
                    and followup.get("method") not in ("GET", "HEAD", "OPTIONS")
                    and (worker.shared_actions or session_id != worker.creator_session_id)
                ):
                    # A write forwarded on behalf of a different login than the runtime
                    # owner revalidates that socket's session first, never a cached one.
                    # On the actions scope EVERY write — the owner's included — revalidates
                    # the session and the operator gate; a revoked gate closes the channel.
                    if worker.shared_actions:
                        fresh_user = await run_in_threadpool(
                            _revalidate_session_user, token, user_id, session_id, grant_jti, grant_expires_at
                        )
                        if fresh_user is None or not shared_actions_enabled(fresh_user.get("permissions")):
                            raise WebSocketDisconnect()
                    else:
                        fresh = await run_in_threadpool(
                            _revalidate_session, token, user_id, session_id, grant_jti, grant_expires_at
                        )
                        if not fresh:
                            raise WebSocketDisconnect()
                if followup.get("method") == "POST" and "/prompt" in followup["path"]:
                    # Register before the cancellable pipe write. A missing
                    # host row is only read back, never posted a second time.
                    turn = await asyncio.to_thread(background_turn.forwarded_turn, followup)
                    if turn:
                        turns.pop(turn[0], None)
                        if len(turns) >= 8:
                            del turns[next(iter(turns))]
                        turns[turn[0]] = turn[1]
                        if worker.shared_actions and os.getenv("HUB_SHARED_OPENCODE_BACKGROUND") == "1":
                            from .server_work import admit
                            await asyncio.to_thread(admit, user_id, *turn, scoped_grant)
                await worker.send(channel, followup)
                if rotation_claims is not None:
                    scoped_grant = followup["grant"]
                    grant_jti = rotation_claims.jti
                    grant_expires_at = float(rotation_claims.expires_at)
                    if uploads.key:
                        uploads.bind(grant_jti)
                if followup["type"] in ("opencode.close", "opencode.revoke"):
                    lifecycle_sent[0] = True
                    return

        async def worker_to_client() -> bool | None:
            nonlocal bind_timed_out, bound
            assert queue is not None
            deadline = asyncio.get_running_loop().time() + BIND_TIMEOUT_SEC
            while True:
                if deadline is None:
                    item = await queue.get()
                else:
                    try:
                        item = await asyncio.wait_for(queue.get(), deadline - asyncio.get_running_loop().time())
                    except asyncio.TimeoutError:
                        bind_timed_out = True
                        logger.warning(
                            "shared OpenCode bind timeout: helper_pid=%s peers=%d",
                            getattr(worker.proc, "pid", None),
                            len(worker.channels) - 1,
                        )
                        return
                if item is _SENTINEL:
                    return
                if item.get("requestId") == open_message["requestId"] and item.get("type") in ("opencode.openResult", "opencode.error"):
                    bound = (deadline is not None and item.get("type") == "opencode.openResult"
                             and item.get("status") == "bound")
                    if bound and worker.shared_actions:
                        uploads.bind(grant_jti)
                    deadline = None
                if uploads.consume(item):
                    continue
                payload = json.dumps(item, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
                try:
                    await asyncio.wait_for(websocket.send_text(payload), SEND_TIMEOUT_SEC)
                except WebSocketDisconnect as exc:
                    return exc.code in (1001, 1006)

        async def revalidate_loop() -> None:
            while True:
                await asyncio.sleep(REVALIDATE_INTERVAL_SEC)
                ok = await run_in_threadpool(
                    _revalidate_session, token, user_id, session_id, grant_jti, grant_expires_at
                )
                if not ok:
                    return

        tasks = [
            asyncio.create_task(client_to_worker()),
            asyncio.create_task(worker_to_client()),
            asyncio.create_task(revalidate_loop()),
        ]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            transport_lost = all(not task.cancelled() and task.exception() is None
                                 and task.result() is True for task in done)
        finally:
            uploads.close()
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
            if worker is not None and channel is not None and bind_timed_out and set(worker.channels) == {channel}:
                worker._ensure_shutdown(grace_sec=1)
            if worker is not None and channel is not None:
                if (transport_lost and bound and turns and not lifecycle_sent[0]
                        and channel in worker.channels and channel not in worker.overflowed):
                    # Retain this original channel only while observing its own
                    # pending turn. No token, grant or prompt is replayed.
                    auth = (token, user_id, session_id, grant_jti, grant_expires_at)
                    worker.background_reads[channel] = ""
                    while not queue.empty():
                        queue.get_nowait()
                    task = asyncio.create_task(
                        _finish_disconnected(worker, channel, instance_id, turns, auth),
                        name="shared-opencode-background",
                    )
                    worker.observers.add(task)
                    task.add_done_callback(worker.observers.discard)
                else:
                    await _release_channel(worker, channel, instance_id, lifecycle_sent[0])
            if bind_timed_out:
                await _reject(websocket, 1011, reason="bind-timeout")
            else:
                await _reject(websocket, 1000 if worker is not None else 1008)
