"""Isolated load harness for the server-side read-only assistant MCP endpoint.

The harness starts a disposable loopback-only backend subprocess with a synthetic
SQLite app database, synthetic users/sessions/tasks/announcements and a stubbed
LLM provider.  It never uses production data and never calls OpenRouter/OpenCode.
The server subprocess is created and stopped by this script; it is unrelated to
PM2/IIS/production processes.

Default ladder intentionally uses fresh synthetic users at every level so the
server-side 30 tool-calls/minute grant budget of earlier levels does not poison
later measurements.  Use --reuse-users-across-levels only when that interaction
is the object of the experiment.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

try:
    import psutil
except Exception:  # pragma: no cover - psutil is in requirements.txt
    psutil = None  # type: ignore[assignment]


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
MCP_PATH = "/api/v1/assistant/mcp"
LLM_PATH = "/api/v1/assistant/llm/v1/chat/completions"
HUB_TASKS_PATH = "/api/v1/hub/tasks"
METRICS_PATH = "/__loadtest__/metrics"
STATE_MARKER = ".hub-it-assistant-mcp-loadtest-owned"
DEFAULT_LADDER = "1,5,10,25,50,100"


# ---------------------------------------------------------------------------
# Pure helpers (kept backend-free so tests can import this module safely)
# ---------------------------------------------------------------------------


def parse_ladder(value: str) -> list[int]:
    result: list[int] = []
    for part in str(value or "").split(","):
        text = part.strip()
        if not text:
            continue
        try:
            users = int(text)
        except ValueError as exc:
            raise ValueError(f"Invalid ladder entry {text!r}") from exc
        if users < 1 or users > 500:
            raise ValueError("Ladder entries must be in the range 1..500")
        result.append(users)
    if not result:
        raise ValueError("Ladder must contain at least one positive entry")
    if len(set(result)) != len(result):
        raise ValueError("Ladder entries must be unique")
    if sum(result) > 1000:
        raise ValueError("Total synthetic ladder users is limited to 1000")
    return result


def percentile(values: list[float], percent: float) -> float | None:
    if not values:
        return None
    ordered = sorted(float(item) for item in values)
    rank = max(0.0, min(1.0, float(percent) / 100.0)) * (len(ordered) - 1)
    lower = int(math.floor(rank))
    upper = int(math.ceil(rank))
    if lower == upper:
        return ordered[lower]
    weight = rank - lower
    return ordered[lower] * (1.0 - weight) + ordered[upper] * weight


def summarize_latencies(values: list[float]) -> dict[str, Any]:
    return {
        "count": len(values),
        "mean_ms": round(sum(values) / len(values), 2) if values else None,
        "min_ms": round(min(values), 2) if values else None,
        "p50_ms": round(percentile(values, 50), 2) if values else None,
        "p95_ms": round(percentile(values, 95), 2) if values else None,
        "p99_ms": round(percentile(values, 99), 2) if values else None,
        "max_ms": round(max(values), 2) if values else None,
    }


def safe_test_database_url(value: str) -> str:
    """Reject non-local network databases; sqlite files are always local."""
    candidate = str(value or "").strip()
    if not candidate:
        return ""
    if candidate.startswith("sqlite:///"):
        return candidate
    parsed = urlparse(candidate)
    if parsed.scheme not in {"postgresql", "postgresql+psycopg2", "postgresql+psycopg"}:
        raise ValueError("Only sqlite:/// or local PostgreSQL test URLs are supported")
    host = (parsed.hostname or "").strip().lower()
    if host not in {"localhost", "127.0.0.1", "::1"}:
        raise ValueError(f"Refusing non-local test database host: {host or '<empty>'}")
    return candidate


def jsonrpc(method: str, params: Any = None, msg_id: Any = 1) -> dict[str, Any]:
    message: dict[str, Any] = {"jsonrpc": "2.0", "id": msg_id, "method": method}
    if params is not None:
        message["params"] = params
    return message


def jsonrpc_notification(method: str, params: Any = None) -> dict[str, Any]:
    message: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
    if params is not None:
        message["params"] = params
    return message


def unwrap_tool_payload(result: dict[str, Any]) -> dict[str, Any]:
    try:
        text = result["content"][0]["text"]
    except Exception:
        return {}
    try:
        if text.startswith("<<UNTRUSTED_tool_result"):
            body = text.split("\n", 1)[1].rsplit("\n<<END_UNTRUSTED_tool_result", 1)[0]
            parsed = json.loads(body)
        else:
            parsed = json.loads(text)
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def classify_mcp_response(response: httpx.Response) -> tuple[str, str]:
    """Return (outcome, detail) for one JSON-RPC or batch response."""
    if response.status_code != 200:
        return "http_error", f"http_{response.status_code}"
    try:
        body = response.json()
    except Exception:
        return "protocol_error", "invalid_json"
    messages = body if isinstance(body, list) else [body]
    details: list[str] = []
    total_messages = 0
    failed_messages = 0
    protocol_failures = 0
    for message in messages:
        total_messages += 1
        message_failed = False
        if not isinstance(message, dict):
            message_failed = True
            protocol_failures += 1
            details.append("invalid_message")
        else:
            error = message.get("error")
            if isinstance(error, dict):
                message_failed = True
                protocol_failures += 1
                details.append(f"jsonrpc_{error.get('code')}")
            else:
                result = message.get("result")
                if isinstance(result, dict) and result.get("isError"):
                    message_failed = True
                    payload = unwrap_tool_payload(result)
                    diagnostic = payload.get("diagnostic") if isinstance(payload.get("diagnostic"), dict) else {}
                    if not diagnostic and isinstance(payload.get("data"), dict):
                        nested = payload["data"].get("diagnostic")
                        diagnostic = nested if isinstance(nested, dict) else {}
                    code = str(diagnostic.get("error_code") or "tool_error")
                    details.append(code)
        failed_messages += int(message_failed)
    if failed_messages == 0:
        outcome = "ok"
    elif failed_messages < total_messages:
        outcome = "partial_error"
    else:
        outcome = "protocol_error" if protocol_failures else "tool_error"
    return outcome, ",".join(details) if details else outcome


def jain_fairness(values: list[float]) -> float | None:
    numeric = [float(item) for item in values]
    if not numeric or not any(item > 0 for item in numeric):
        return None
    numerator = sum(numeric) ** 2
    denominator = len(numeric) * sum(item * item for item in numeric)
    return numerator / denominator if denominator else None


def allocate_ladder_users(users: list[dict[str, Any]], ladder: list[int], *, reuse: bool) -> dict[int, list[dict[str, Any]]]:
    allocation: dict[int, list[dict[str, Any]]] = {}
    cursor = 0
    for level in ladder:
        if reuse:
            allocation[level] = users[:level]
        else:
            allocation[level] = users[cursor:cursor + level]
            cursor += level
    return allocation


# ---------------------------------------------------------------------------
# Disposable backend child
# ---------------------------------------------------------------------------


def isolated_backend_env(args: argparse.Namespace, state_dir: Path, jwt_secret: str) -> dict[str, str]:
    app_db_url = safe_test_database_url(args.database_url) or f"sqlite:///{(state_dir / 'app.sqlite3').as_posix()}"
    chat_db = state_dir / "chat.sqlite3"
    env = {
        "APP_ENV": "development",
        "ENVIRONMENT": "development",
        "DEBUG": "false",
        "JWT_SECRET_KEY": jwt_secret,
        "JWT_SECRET_KEYS": "",
        "HUB_ASSISTANT_GRANT_TTL_SECONDS": "14400",
        "APP_DATABASE_URL": app_db_url,
        # Chat is disabled, but its URL is still forced local so a stray import can
        # never pick the developer's root .env database.
        "CHAT_DATABASE_URL": f"sqlite:///{chat_db.as_posix()}",
        "CHAT_MODULE_ENABLED": "0",
        "TASK_DISCUSSION_CHAT_ENABLED": "0",
        "CHAT_REALTIME_TRANSPORT": "local",
        "HUBIT_RUNTIME_ROLE": "embedded",
        "APP_SCHEMA_DEV_AUTO_CREATE": "1" if args.allow_test_db_ddl else "0",
        "AUTH_COOKIE_SECURE": "false",
        "AUTH_2FA_ENFORCED": "0",
        "AUTH_2FA_POLICY": "off",
        "AUTH_2FA_INTERNAL_CIDRS": "127.0.0.0/8,::1/128",
        "CORS_ORIGINS": "http://127.0.0.1",
        "HUB_DATA_DIR": str(state_dir / "hub_data"),
        "MY_FILES_STORAGE_DIR": str(state_dir / "my_files"),
        "MY_FILES_SPOOL_DIR": str(state_dir / "my_files_spool"),
        "MY_FILES_PREVIEWS_DIR": str(state_dir / "my_files_previews"),
        "MY_FILES_INLINE_WORKER_ENABLED": "0",
        "SQL_SERVER_HOST": "127.0.0.1",
        "SQL_SERVER_DATABASE": "HUB_IT_LOADTEST_UNAVAILABLE",
        "SQL_SERVER_USERNAME": "",
        "SQL_SERVER_PASSWORD": "",
        "SQL_SERVER_DRIVER": "HUB_IT_LOADTEST_DISABLED_DRIVER",
        "LDAP_SYNC_BACKGROUND_ENABLED": "0",
        "LDAP_APP_USER_SYNC_ENABLED": "0",
        "AD_GROUPS_ACCESS_SYNC_ENABLED": "0",
        "ADDRESS_BOOK_SYNC_ENABLED": "0",
        "WAREHOUSE_1C_CATALOG_SYNC_ENABLED": "0",
        "WAREHOUSE_1C_PROCESS_BRIDGE_ENABLED": "0",
        "TASK_DUE_NOTIFICATION_BACKGROUND_ENABLED": "0",
        "DOCFLOW_NOTIFICATION_BACKGROUND_ENABLED": "0",
        "ANNOUNCEMENT_PUBLISH_BACKGROUND_ENABLED": "0",
        "MFU_RUNTIME_MONITOR_ENABLED": "0",
        "MONITORING_BACKGROUND_ENABLED": "0",
        "INVENTORY_LIST_WARMUP_ENABLED": "0",
        "MAIL_MODULE_ENABLED": "0",
        "MAIL_NOTIFICATION_BACKGROUND_ENABLED": "0",
        "AUTH_NEW_LOGIN_EMAIL_ENABLED": "0",
        "TASK_EMAIL_AUTODISPATCH_ENABLED": "0",
        "REDIS_URL": "",
        "REDIS_PASSWORD": "",
        "TELEGRAM_BOT_TOKEN": "",
        "OPENROUTER_API_KEY": "",
        "OPENROUTER_BASE_URL": "http://127.0.0.1:9/loadtest-disabled",
        "ROUTERAI_MODEL_CHAT": "synthetic-loadtest-chat",
        "ROUTERAI_MODEL_ACT": "synthetic-loadtest-act",
        "ROUTERAI_MODEL_OCR": "synthetic-loadtest-ocr",
        "HUB_ASSISTANT_MODEL_AUTO": "synthetic-loadtest-chat",
        "HUB_ASSISTANT_MODEL_FAST": "synthetic-loadtest-chat",
        "HUB_ASSISTANT_MODEL_REASONING": "synthetic-loadtest-act",
        "HUB_ASSISTANT_MODEL_VISION": "synthetic-loadtest-ocr",
        "AI_TOOL_WALL_TIMEOUT_SEC": str(max(5.0, float(args.tool_timeout_sec))),
        "ANYIO_THREAD_TOKENS": "200",
    }
    for database_id in ("ITINVENT", "MSK-ITINVENT", "OBJ-ITINVENT", "SPB-ITINVENT"):
        env[f"DB_{database_id}_HOST"] = "127.0.0.1"
        env[f"DB_{database_id}_DATABASE"] = "HUB_IT_LOADTEST_UNAVAILABLE"
        env[f"DB_{database_id}_USERNAME"] = ""
        env[f"DB_{database_id}_PASSWORD"] = ""
    return env


def configure_process_environment(env: dict[str, str]) -> None:
    # Explicit assignment, not setdefault: the repository root .env must not
    # reintroduce production endpoints in this disposable process.
    os.environ.update(env)
    if str(WEB_ROOT) not in sys.path:
        sys.path.insert(0, str(WEB_ROOT))
    if str(PROJECT_ROOT) not in sys.path:
        sys.path.insert(0, str(PROJECT_ROOT))


def install_llm_stub() -> None:
    from backend.assistant_gateway.router import openrouter_client

    def _completion_payload(model: str) -> dict[str, Any]:
        return {
            "id": "chatcmpl-loadtest-synthetic",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": model or "synthetic-loadtest-chat",
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": "synthetic server-AI load response"},
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 12, "completion_tokens": 5, "total_tokens": 17},
        }

    def fake_complete_chat_completion(*, model: str = "", **kwargs: Any) -> dict[str, Any]:
        return _completion_payload(model)

    def fake_stream_chat_completion(*, model: str = "", **kwargs: Any):
        yield {
            "id": "chatcmpl-loadtest-synthetic",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": model or "synthetic-loadtest-chat",
            "choices": [{"index": 0, "delta": {"content": "synthetic"}, "finish_reason": None}],
        }
        yield {
            "id": "chatcmpl-loadtest-synthetic",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": model or "synthetic-loadtest-chat",
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 12, "completion_tokens": 1, "total_tokens": 13},
        }

    openrouter_client.complete_chat_completion = fake_complete_chat_completion
    openrouter_client.stream_chat_completion = fake_stream_chat_completion


def install_cooperative_tool_delay(delay_ms: float) -> bool:
    """Harness-only fault injection: slow down the main read tool cooperatively.

    This is deliberately installed only in the disposable child process.  It is
    required for meaningful cancellation/queue tests because the synthetic sqlite
    read itself is usually too fast to cancel.
    """
    if delay_ms <= 0:
        return False
    from backend.ai_chat.tools.registry import ai_tool_registry

    tool = ai_tool_registry.get("office.tasks.search")
    if tool is None:
        return False
    original_execute = tool.execute
    delay_sec = float(delay_ms) / 1000.0

    def delayed_execute(*, context, args):
        end_at = time.monotonic() + delay_sec
        while True:
            context.raise_if_cancelled()
            remaining = end_at - time.monotonic()
            if remaining <= 0:
                break
            time.sleep(min(0.02, remaining))
        context.raise_if_cancelled()
        return original_execute(context=context, args=args)

    tool.execute = delayed_execute
    return True


def build_isolated_backend_app(args: argparse.Namespace, state_dir: Path) -> tuple[Any, dict[str, Any]]:
    configure_process_environment(args.child_env)
    from fastapi import FastAPI

    from backend.ai_chat.tools.registry import ai_tool_executor_stats
    import backend.assistant_gateway.mcp as assistant_mcp
    from backend.assistant_gateway.mcp import router as assistant_mcp_router
    from backend.assistant_gateway.router import router as assistant_router
    from backend.api.v1 import hub as hub_router_module
    from backend.appdb.db import app_database_pool_metrics, initialize_app_schema
    from backend.database.connection import sql_server_pool_metrics
    from backend.services.hub_service import hub_service
    from backend.services.session_service import session_service
    from backend.services.user_service import user_service

    # SQLite WAL before SQLAlchemy first opens the file.  This mirrors the local
    # E2E stack and avoids serializing every read behind a journal lock.
    if str(args.database_url or "").strip() == "":
        import sqlite3

        app_db_path = state_dir / "app.sqlite3"
        app_db_path.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(app_db_path) as connection:
            connection.execute("PRAGMA journal_mode=WAL")

    initialize_app_schema()
    install_llm_stub()
    tool_delay_installed = install_cooperative_tool_delay(float(args.tool_delay_ms))

    # Hub seeds enqueue web-push jobs in production.  They are irrelevant here
    # and only add sqlite write noise, so the disposable process suppresses them.
    hub_service._schedule_hub_push_jobs = lambda jobs: 0  # noqa: SLF001 - harness-local patching

    admin = user_service.create_user(
        "mcp_load_admin",
        password=None,
        role="admin",
        full_name="MCP Load Admin",
        email="mcp_load_admin@loadtest.example.com",
    )
    actor = dict(admin)
    actor["permissions"] = ["tasks.read", "tasks.review", "tasks.manage_all", "announcements.write"]
    actor["custom_permissions"] = list(actor["permissions"])
    actor["use_custom_permissions"] = True

    users: list[dict[str, Any]] = []
    for index in range(1, int(args.seed_users) + 1):
        username = f"mcp_load_u{index:04d}"
        user = user_service.create_user(
            username,
            password=None,
            role="viewer",
            full_name=f"Synthetic Load User {index}",
            email=f"{username}@loadtest.example.com",
            use_custom_permissions=True,
            custom_permissions=["chat.ai.sandbox"],
        )
        users.append({"id": int(user["id"]), "username": username, "full_name": user.get("full_name")})
        session_service.create_session(
            session_id=session_id_for(args.run_id, username),
            user_id=int(user["id"]),
            username=username,
            role="viewer",
            ip_address="127.0.0.1",
            user_agent="assistant-mcp-loadtest/1.0",
            expires_at=session_expires_at_iso(),
            login_network_zone="internal",
        )

    project = hub_service.create_task_project(name="MCP load synthetic", code="MCPLOAD")
    now = time.time()
    for user_index, user in enumerate(users, start=1):
        for task_index in range(max(0, int(args.tasks_per_user))):
            overdue = task_index % 2 == 0
            due_delta = -2 * 86400 - task_index * 60 if overdue else 2 * 86400 + task_index * 60
            due_at = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(now + due_delta))
            hub_service.create_task(
                title=f"Synthetic {'overdue' if overdue else 'upcoming'} task {user_index}-{task_index}",
                description=(
                    "Synthetic corporate task generated only for the isolated MCP load harness. "
                    "It contains no production or personal data."
                ),
                assignee_user_id=int(user["id"]),
                controller_user_id=int(admin["id"]),
                due_at=due_at,
                project_id=project["id"],
                actor=actor,
                initial_status="new" if overdue else "in_progress",
            )

    for index in range(max(0, int(args.announcements))):
        hub_service.create_announcement(
            payload={
                "title": f"Synthetic announcement {index + 1}",
                "preview": "Synthetic MCP load announcement",
                "body": "Synthetic corporate announcement used only by the isolated load harness.",
                "priority": "normal",
                "status": "published",
                "audience_scope": "all",
                "comments_enabled": False,
                "reactions_enabled": False,
            },
            actor=actor,
        )

    app = FastAPI(title="HUB assistant MCP isolated load backend", docs_url=None, redoc_url=None, openapi_url=None)
    app.include_router(assistant_router, prefix="/api/v1/assistant")
    app.include_router(assistant_mcp_router, prefix="/api/v1/assistant")
    app.include_router(hub_router_module.router, prefix="/api/v1/hub")

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {"status": "ok", "isolated_loadtest": True}

    @app.get(METRICS_PATH, include_in_schema=False)
    async def loadtest_metrics():
        # The disposable ASGI server is bound to 127.0.0.1, so the route is not
        # remotely reachable.  Avoid depending on Starlette's client tuple here:
        # some uvicorn/proxy combinations omit it even for loopback requests.
        with assistant_mcp._MCP_USER_ACTIVE_LOCK:  # noqa: SLF001 - read-only diagnostic of existing counter
            active_by_user = dict(assistant_mcp._MCP_USER_ACTIVE_CALLS)  # noqa: SLF001
        return {
            "time_monotonic": time.monotonic(),
            "ai_tool_executor": ai_tool_executor_stats(),
            "mcp_user_active_total": sum(int(v) for v in active_by_user.values()),
            "mcp_user_active_max": max((int(v) for v in active_by_user.values()), default=0),
            "mcp_user_active_users": len(active_by_user),
            "sqlserver_pool": sql_server_pool_metrics(),
            "appdb_pool": app_database_pool_metrics(),
        }

    manifest = {
        "admin_user_id": int(admin["id"]),
        "users": users,
        "seeded_tasks": len(users) * max(0, int(args.tasks_per_user)),
        "seeded_announcements": max(0, int(args.announcements)),
        "tool_delay_installed": tool_delay_installed,
    }
    return app, manifest


def session_id_for(run_id: str, username: str) -> str:
    return f"mcp-load-{run_id}-{username}"


def session_expires_at_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(time.time() + 8 * 3600))


def serve_backend_child(args: argparse.Namespace) -> int:
    state_dir = Path(args.state_dir).resolve()
    args.child_env = json.loads(os.environ.pop("HUB_ASSISTANT_MCP_LOADTEST_ENV_JSON"))
    app, manifest = build_isolated_backend_app(args, state_dir)

    import uvicorn

    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=int(args.port),
        log_level="warning",
        access_log=False,
        loop="asyncio",
        lifespan="off",
    )
    server = uvicorn.Server(config)
    server_thread = threading.Thread(target=server.run, name="loadtest-uvicorn", daemon=True)
    server_thread.start()

    async def wait_ready() -> None:
        async with httpx.AsyncClient(timeout=1.0) as client:
            for _ in range(150):
                if not server_thread.is_alive():
                    raise RuntimeError("uvicorn thread exited before readiness")
                try:
                    response = await client.get(f"http://127.0.0.1:{int(args.port)}/health")
                    if response.status_code == 200:
                        return
                except Exception:
                    pass
                await asyncio.sleep(0.1)
        raise RuntimeError("isolated backend did not become ready")

    try:
        asyncio.run(wait_ready())
    except Exception as exc:
        server.should_exit = True
        server_thread.join(timeout=5)
        raise

    payload = {
        "pid": os.getpid(),
        "port": int(args.port),
        "ready": True,
        "manifest": manifest,
    }
    Path(args.ready_file).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    stop_file = Path(args.stop_file)
    while server_thread.is_alive():
        if stop_file.exists():
            server.should_exit = True
        server_thread.join(timeout=0.25)
    return 0


# ---------------------------------------------------------------------------
# Load statistics and process/metrics samplers
# ---------------------------------------------------------------------------


@dataclass
class Sample:
    stage: str
    latency_ms: float
    status_code: int | None
    outcome: str
    detail: str
    username: str
    phase: str
    level: int | None = None
    tool_calls: int = 1


@dataclass
class LoadStats:
    phase: str = "preflight"
    level: int | None = None
    samples: list[Sample] = field(default_factory=list)

    def set_phase(self, phase: str) -> None:
        self.phase = str(phase)

    def set_level(self, level: int | None) -> None:
        self.level = level

    def record(
        self,
        *,
        stage: str,
        latency_ms: float,
        status_code: int | None,
        outcome: str,
        detail: str,
        username: str,
        tool_calls: int = 1,
        phase: str | None = None,
        level: Any = ...,  # ellipsis means "use the current level"
    ) -> None:
        self.samples.append(
            Sample(
                stage=stage,
                latency_ms=float(latency_ms),
                status_code=status_code,
                outcome=outcome,
                detail=detail,
                username=username,
                phase=str(phase or self.phase),
                level=self.level if level is ... else level,  # type: ignore[comparison-overlap]
                tool_calls=int(tool_calls),
            )
        )

    def measurement_samples(self) -> list[Sample]:
        return [sample for sample in self.samples if sample.phase == "measurement"]


@dataclass
class ResourceSample:
    at_mono: float
    phase: str
    level: int | None
    rss_mb: float | None
    cpu_percent: float | None
    executor: dict[str, Any]
    sqlserver_pool: dict[str, Any]
    appdb_pool: dict[str, Any]
    mcp_active_total: int | None
    mcp_active_max: int | None


class BackendProcess:
    def __init__(self, args: argparse.Namespace, state_dir: Path, jwt_secret: str) -> None:
        self.args = args
        self.state_dir = state_dir
        self.jwt_secret = jwt_secret
        self.process: subprocess.Popen | None = None
        self.port = 0
        self.manifest: dict[str, Any] = {}
        self.stdout_file = None
        self.stderr_file = None

    @staticmethod
    def free_port() -> int:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind(("127.0.0.1", 0))
            return int(sock.getsockname()[1])

    def start(self) -> None:
        self.port = self.free_port()
        ready_file = self.state_dir / "backend-ready.json"
        stop_file = self.state_dir / "backend-stop.requested"
        for path in (ready_file, stop_file):
            try:
                path.unlink()
            except FileNotFoundError:
                pass
        child_env = isolated_backend_env(self.args, self.state_dir, self.jwt_secret)
        env = os.environ.copy()
        env.update(child_env)
        env["HUB_ASSISTANT_MCP_LOADTEST_ENV_JSON"] = json.dumps(child_env)
        command = [
            sys.executable,
            str(Path(__file__).resolve()),
            "--serve-backend",
            "--state-dir",
            str(self.state_dir),
            "--ready-file",
            str(ready_file),
            "--stop-file",
            str(stop_file),
            "--port",
            str(self.port),
            "--run-id",
            str(self.args.run_id),
            "--seed-users",
            str(self.args.seed_users),
            "--tasks-per-user",
            str(self.args.tasks_per_user),
            "--announcements",
            str(self.args.announcements),
            "--tool-delay-ms",
            str(self.args.tool_delay_ms),
            "--tool-timeout-sec",
            str(self.args.tool_timeout_sec),
        ]
        if self.args.allow_test_db_ddl:
            command.append("--allow-test-db-ddl")
        self.stdout_file = open(self.state_dir / "backend.stdout.log", "w", encoding="utf-8", errors="replace")
        self.stderr_file = open(self.state_dir / "backend.stderr.log", "w", encoding="utf-8", errors="replace")
        self.process = subprocess.Popen(
            command,
            cwd=str(PROJECT_ROOT),
            env=env,
            stdout=self.stdout_file,
            stderr=self.stderr_file,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0,
        )
        deadline = time.monotonic() + float(self.args.backend_ready_timeout_sec)
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(
                    "isolated backend exited during startup; "
                    f"see {self.state_dir / 'backend.stderr.log'}"
                )
            if ready_file.exists():
                payload = json.loads(ready_file.read_text(encoding="utf-8"))
                self.manifest = payload.get("manifest") or {}
                self.port = int(payload.get("port") or self.port)
                return
            time.sleep(0.1)
        raise TimeoutError("timed out waiting for isolated backend readiness")

    def stop(self) -> None:
        if self.process is None:
            return
        try:
            (self.state_dir / "backend-stop.requested").write_text("stop", encoding="ascii")
        except Exception:
            pass
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        for handle in (self.stdout_file, self.stderr_file):
            try:
                if handle:
                    handle.close()
            except Exception:
                pass

    def psutil_process(self):
        if psutil is None or self.process is None:
            return None
        try:
            return psutil.Process(int(self.process.pid))
        except Exception:
            return None


async def sample_resources(
    *,
    client: httpx.AsyncClient,
    base_url: str,
    backend: BackendProcess,
    stats: LoadStats,
    samples: list[ResourceSample],
    interval_sec: float,
    stop_event: asyncio.Event,
) -> None:
    process = backend.psutil_process()
    if process is not None:
        try:
            process.cpu_percent(interval=None)
        except Exception:
            pass
    while not stop_event.is_set():
        executor: dict[str, Any] = {}
        sqlserver_pool: dict[str, Any] = {}
        appdb_pool: dict[str, Any] = {}
        active_total = None
        active_max = None
        try:
            response = await client.get(base_url + METRICS_PATH, timeout=2.0)
            if response.status_code == 200:
                payload = response.json()
                executor = payload.get("ai_tool_executor") or {}
                sqlserver_pool = payload.get("sqlserver_pool") or {}
                appdb_pool = payload.get("appdb_pool") or {}
                active_total = payload.get("mcp_user_active_total")
                active_max = payload.get("mcp_user_active_max")
        except Exception:
            pass
        rss_mb = None
        cpu_percent = None
        if process is not None:
            try:
                rss_mb = float(process.memory_info().rss) / (1024.0 * 1024.0)
                cpu_percent = float(process.cpu_percent(interval=None))
            except Exception:
                pass
        samples.append(
            ResourceSample(
                at_mono=time.monotonic(),
                phase=stats.phase,
                level=stats.level,
                rss_mb=rss_mb,
                cpu_percent=cpu_percent,
                executor=executor,
                sqlserver_pool=sqlserver_pool,
                appdb_pool=appdb_pool,
                mcp_active_total=active_total,
                mcp_active_max=active_max,
            )
        )
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=max(0.1, interval_sec))
        except asyncio.TimeoutError:
            pass


# ---------------------------------------------------------------------------
# Virtual users and workload actions
# ---------------------------------------------------------------------------


def mcp_headers(grant: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {grant}",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }


def choose_weighted(rng, weights: dict[str, float]) -> str:
    total = sum(max(0.0, float(value)) for value in weights.values())
    if total <= 0:
        return "mcp"
    marker = rng.random() * total
    cursor = 0.0
    for key, value in weights.items():
        cursor += max(0.0, float(value))
        if marker <= cursor:
            return key
    return next(iter(weights))


def mcp_tool_call_message(request_id: str, rng, *, batch_index: int = 0) -> dict[str, Any]:
    # Mostly task searches; announcements exercise a second read service without
    # introducing external dependencies.
    if rng.random() < 0.85:
        due_state = rng.choice(["overdue", "", "today", "upcoming"])
        args: dict[str, Any] = {"due_state": due_state, "limit": 10, "scope": "my"}
        if rng.random() < 0.25:
            args["q"] = "Synthetic"
        name = "hub_office_tasks_search"
    else:
        args = {"limit": 10}
        if rng.random() < 0.4:
            args["q"] = "Synthetic"
        name = "hub_office_announcements_list"
    return jsonrpc(
        "tools/call",
        {"name": name, "arguments": args},
        msg_id=f"{request_id}-{batch_index}",
    )


async def timed_request(stats: LoadStats, *, stage: str, username: str, tool_calls: int, request_coro) -> httpx.Response | None:
    started = time.perf_counter()
    request_phase = stats.phase
    request_level = stats.level
    try:
        response = await request_coro
    except asyncio.CancelledError:
        stats.record(
            stage=stage,
            latency_ms=(time.perf_counter() - started) * 1000.0,
            status_code=None,
            outcome="client_cancelled",
            detail="client_cancelled",
            username=username,
            tool_calls=tool_calls,
            phase=request_phase,
            level=request_level,
        )
        raise
    except Exception as exc:
        is_timeout = isinstance(exc, (httpx.TimeoutException, TimeoutError, asyncio.TimeoutError))
        stats.record(
            stage=stage,
            latency_ms=(time.perf_counter() - started) * 1000.0,
            status_code=None,
            outcome="client_timeout" if is_timeout else "client_error",
            detail=type(exc).__name__,
            username=username,
            tool_calls=tool_calls,
            phase=request_phase,
            level=request_level,
        )
        return None
    elapsed_ms = (time.perf_counter() - started) * 1000.0
    if stage.startswith("mcp") and response is not None:
        outcome, detail = classify_mcp_response(response)
    else:
        outcome = "ok" if 200 <= response.status_code < 300 else "http_error"
        detail = outcome if outcome == "ok" else f"http_{response.status_code}"
    stats.record(
        stage=stage,
        latency_ms=elapsed_ms,
        status_code=response.status_code,
        outcome=outcome,
        detail=detail,
        username=username,
        tool_calls=tool_calls,
        phase=request_phase,
        level=request_level,
    )
    return response


async def perform_mcp_batch(client: httpx.AsyncClient, stats: LoadStats, user: dict[str, Any], rng, *, batch_size: int) -> httpx.Response | None:
    request_id = f"mcp-{user['username']}-{uuid.uuid4().hex[:12]}"
    messages = [mcp_tool_call_message(request_id, rng, batch_index=index) for index in range(batch_size)]
    payload: Any = messages[0] if len(messages) == 1 else messages
    return await timed_request(
        stats,
        stage="mcp_tools_call",
        username=user["username"],
        tool_calls=len(messages),
        request_coro=client.post(MCP_PATH, json=payload, headers=mcp_headers(user["grant"])),
    )


async def perform_http_api(client: httpx.AsyncClient, stats: LoadStats, user: dict[str, Any], rng) -> httpx.Response | None:
    params = {"scope": "my", "limit": 10, "sort_by": "due_at", "sort_dir": "asc"}
    if rng.random() < 0.5:
        params["due_state"] = "overdue"
    return await timed_request(
        stats,
        stage="http_hub_tasks",
        username=user["username"],
        tool_calls=0,
        request_coro=client.get(HUB_TASKS_PATH, params=params, headers={"Authorization": f"Bearer {user['access_token']}"}),
    )


async def perform_server_ai(client: httpx.AsyncClient, stats: LoadStats, user: dict[str, Any]) -> httpx.Response | None:
    payload = {
        "model": "fast",
        "stream": False,
        "max_tokens": 24,
        "messages": [{"role": "user", "content": "Return one short synthetic load-test sentence."}],
    }
    return await timed_request(
        stats,
        stage="server_ai_completion",
        username=user["username"],
        tool_calls=0,
        request_coro=client.post(LLM_PATH, json=payload, headers=mcp_headers(user["grant"])),
    )


async def prepare_mcp_user(client: httpx.AsyncClient, stats: LoadStats, user: dict[str, Any]) -> None:
    await timed_request(
        stats,
        stage="mcp_initialize",
        username=user["username"],
        tool_calls=0,
        request_coro=client.post(
            MCP_PATH,
            json=jsonrpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "loadtest", "version": "1"}}),
            headers=mcp_headers(user["grant"]),
        ),
    )
    await timed_request(
        stats,
        stage="mcp_tools_list",
        username=user["username"],
        tool_calls=0,
        request_coro=client.post(MCP_PATH, json=jsonrpc("tools/list"), headers=mcp_headers(user["grant"])),
    )


async def lane_loop(
    client: httpx.AsyncClient,
    stats: LoadStats,
    user: dict[str, Any],
    *,
    lane_index: int,
    stop_at: dict[str, float],
    args: argparse.Namespace,
) -> None:
    import random

    rng = random.Random(f"{args.run_id}:{user['username']}:{lane_index}")
    weights = {"mcp": float(args.mcp_weight), "http": float(args.http_weight), "ai": float(args.ai_weight)}
    if args.profile == "mcp-only":
        weights = {"mcp": 1.0, "http": 0.0, "ai": 0.0}
    while time.monotonic() < float(stop_at.get("value", float("inf"))):
        action = choose_weighted(rng, weights)
        if action == "http":
            await perform_http_api(client, stats, user, rng)
        elif action == "ai":
            await perform_server_ai(client, stats, user)
        else:
            await perform_mcp_batch(client, stats, user, rng, batch_size=max(1, int(args.batch_size)))
        think_sec = max(0.0, float(args.think_time_ms)) / 1000.0
        if think_sec:
            await asyncio.sleep(think_sec * rng.uniform(0.5, 1.5))
        else:
            await asyncio.sleep(0)


async def user_load_worker(
    client: httpx.AsyncClient,
    stats: LoadStats,
    user: dict[str, Any],
    *,
    stop_at: dict[str, float],
    start_event: asyncio.Event,
    ready_event: asyncio.Event,
    args: argparse.Namespace,
) -> None:
    try:
        await prepare_mcp_user(client, stats, user)
    except asyncio.CancelledError:
        ready_event.set()
        raise
    except Exception as exc:
        ready_event.set()
        stats.record(
            stage="worker_prepare",
            latency_ms=0.0,
            status_code=None,
            outcome="harness_error",
            detail=type(exc).__name__,
            username=user["username"],
            tool_calls=0,
        )
        return
    ready_event.set()
    await start_event.wait()
    lanes = [
        asyncio.create_task(
            lane_loop(client, stats, user, lane_index=lane_index, stop_at=stop_at, args=args),
            name=f"load-{user['username']}-{lane_index}",
        )
        for lane_index in range(max(1, int(args.parallel_calls_per_user)))
    ]
    results = await asyncio.gather(*lanes, return_exceptions=True)
    for result in results:
        if isinstance(result, Exception) and not isinstance(result, asyncio.CancelledError):
            stats.record(
                stage="worker_internal",
                latency_ms=0.0,
                status_code=None,
                outcome="harness_error",
                detail=type(result).__name__,
                username=user["username"],
                tool_calls=0,
            )


async def run_level(
    client: httpx.AsyncClient,
    stats: LoadStats,
    users: list[dict[str, Any]],
    *,
    level: int,
    args: argparse.Namespace,
) -> None:
    print(f"level users={level}: warmup {args.warmup_sec}s + measurement {args.duration_sec}s")
    stats.set_level(level)
    stats.set_phase("warmup")
    # Prepare every virtual user before opening the start barrier.  Handshake
    # and tools/list traffic therefore stays in warmup, while all lanes begin
    # the measured closed-loop workload at the same wall-clock boundary.
    stop_at = {"value": float("inf")}
    start_event = asyncio.Event()
    ready_events: list[asyncio.Event] = []
    workers = []
    for index, user in enumerate(users):
        ready_event = asyncio.Event()
        ready_events.append(ready_event)
        workers.append(
            asyncio.create_task(
                user_load_worker(
                    client,
                    stats,
                    user,
                    stop_at=stop_at,
                    start_event=start_event,
                    ready_event=ready_event,
                    args=args,
                )
            )
        )
        if args.stagger_ms > 0:
            await asyncio.sleep(float(args.stagger_ms) / 1000.0)
    if ready_events:
        await asyncio.gather(*(event.wait() for event in ready_events))
    start_event.set()
    await asyncio.sleep(float(args.warmup_sec))
    stats.set_phase("measurement")
    measurement_end = time.monotonic() + float(args.duration_sec)
    stop_at["value"] = measurement_end
    while time.monotonic() < measurement_end:
        await asyncio.sleep(min(0.5, max(0.05, measurement_end - time.monotonic())))
    stats.set_phase("cooldown")
    # Stop generating new work at the nominal end, but first let already-issued
    # requests complete during a bounded drain window.  Their latency belongs to
    # the cooldown phase rather than being silently rewritten as client cancels;
    # only requests still stuck after the drain are aborted by the harness.
    drain_timeout = max(0.0, float(args.drain_timeout_sec))
    done, pending = await asyncio.wait(workers, timeout=drain_timeout)
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)
    await asyncio.sleep(float(args.cooldown_sec))


# ---------------------------------------------------------------------------
# Cancellation storm and recovery probes
# ---------------------------------------------------------------------------


async def cancellation_worker(client: httpx.AsyncClient, stats: LoadStats, user: dict[str, Any], args: argparse.Namespace, index: int) -> None:
    parallel = max(1, int(args.cancellation_parallel_per_user))
    mode = str(args.cancellation_mode)
    if mode == "both":
        mode = "notify" if index % 2 == 0 else "disconnect"
    request_tasks: list[tuple[str, asyncio.Task, float]] = []
    for item_index in range(parallel):
        request_id = f"cancel-{user['username']}-{index}-{item_index}-{uuid.uuid4().hex[:8]}"
        message = jsonrpc(
            "tools/call",
            {"name": "hub_office_tasks_search", "arguments": {"due_state": "overdue", "limit": 10, "scope": "my"}},
            msg_id=request_id,
        )
        request_started = time.perf_counter()
        task = asyncio.create_task(
            client.post(MCP_PATH, json=message, headers=mcp_headers(user["grant"])),
            name=f"cancel-target-{user['username']}-{item_index}",
        )
        request_tasks.append((request_id, task, request_started))
    await asyncio.sleep(max(0.0, float(args.cancel_after_ms)) / 1000.0)
    if mode == "notify":
        for request_id, _task, _request_started in request_tasks:
            started = time.perf_counter()
            try:
                response = await client.post(
                    MCP_PATH,
                    json=jsonrpc_notification("notifications/cancelled", {"requestId": request_id}),
                    headers=mcp_headers(user["grant"]),
                )
                stats.record(
                    stage="cancel_notify",
                    latency_ms=(time.perf_counter() - started) * 1000.0,
                    status_code=response.status_code,
                    outcome="ok" if response.status_code == 202 else "http_error",
                    detail="ok" if response.status_code == 202 else f"http_{response.status_code}",
                    username=user["username"],
                    tool_calls=0,
                )
            except Exception as exc:
                stats.record(
                    stage="cancel_notify",
                    latency_ms=(time.perf_counter() - started) * 1000.0,
                    status_code=None,
                    outcome="client_error",
                    detail=type(exc).__name__,
                    username=user["username"],
                    tool_calls=0,
                )
    else:
        for _request_id, task, _request_started in request_tasks:
            task.cancel()

    for _request_id, task, request_started in request_tasks:
        try:
            response = await task
        except asyncio.CancelledError:
            stats.record(
                stage="cancel_target",
                latency_ms=(time.perf_counter() - request_started) * 1000.0,
                status_code=None,
                outcome="client_aborted" if mode == "disconnect" else "client_cancelled",
                detail=mode,
                username=user["username"],
                tool_calls=1,
            )
            continue
        except Exception as exc:
            stats.record(
                stage="cancel_target",
                latency_ms=(time.perf_counter() - request_started) * 1000.0,
                status_code=None,
                outcome="client_error",
                detail=type(exc).__name__,
                username=user["username"],
                tool_calls=1,
            )
            continue
        outcome, detail = classify_mcp_response(response)
        stats.record(
            stage="cancel_target",
            latency_ms=(time.perf_counter() - request_started) * 1000.0,
            status_code=response.status_code,
            outcome=outcome,
            detail=detail,
            username=user["username"],
            tool_calls=1,
        )


async def run_cancellation_storm(client: httpx.AsyncClient, stats: LoadStats, users: list[dict[str, Any]], args: argparse.Namespace) -> None:
    if not users:
        return
    print(f"cancellation storm: users={len(users)} mode={args.cancellation_mode}")
    stats.set_level(0)  # level 0 is reserved for the post-ladder cancellation storm
    stats.set_phase("measurement")
    workers = [
        asyncio.create_task(cancellation_worker(client, stats, user, args, index))
        for index, user in enumerate(users)
    ]
    await asyncio.gather(*workers, return_exceptions=True)
    stats.set_phase("cooldown")
    await asyncio.sleep(float(args.cooldown_sec))


async def recovery_probe(client: httpx.AsyncClient, stats: LoadStats, user: dict[str, Any]) -> None:
    stats.set_level(-1)  # level -1 is reserved for the dedicated recovery probe
    stats.set_phase("recovery")
    await perform_mcp_batch(client, stats, user, __import__("random").Random("recovery"), batch_size=1)
    await perform_http_api(client, stats, user, __import__("random").Random("recovery-http"))


async def run_preflight(client: httpx.AsyncClient, stats: LoadStats, user: dict[str, Any]) -> None:
    """Fail fast if auth, MCP execution, synthetic data or the LLM stub is broken.

    These samples stay in the explicit ``preflight`` phase and never enter the
    latency/throughput percentiles.  The check uses the dedicated recovery user
    so ladder users begin with an unspent tool-rate budget apart from their own
    warmup traffic.
    """
    stats.set_level(None)
    stats.set_phase("preflight")
    headers = mcp_headers(user["grant"])
    initialize_response = await timed_request(
        stats,
        stage="preflight_mcp_initialize",
        username=user["username"],
        tool_calls=0,
        request_coro=client.post(
            MCP_PATH,
            json=jsonrpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "loadtest-preflight", "version": "1"}}),
            headers=headers,
        ),
    )
    if initialize_response is None or initialize_response.status_code != 200:
        raise RuntimeError("preflight failed: MCP initialize did not return HTTP 200")
    tools_response = await timed_request(
        stats,
        stage="preflight_mcp_tools_list",
        username=user["username"],
        tool_calls=0,
        request_coro=client.post(MCP_PATH, json=jsonrpc("tools/list"), headers=headers),
    )
    if tools_response is None or tools_response.status_code != 200:
        raise RuntimeError("preflight failed: MCP tools/list did not return HTTP 200")
    try:
        tools_result = tools_response.json().get("result") or {}
        tool_names = [item.get("name") for item in tools_result.get("tools") or []]
    except Exception as exc:
        raise RuntimeError("preflight failed: MCP tools/list returned invalid JSON") from exc
    if "hub_office_tasks_search" not in tool_names:
        raise RuntimeError("preflight failed: hub_office_tasks_search is not exposed to the synthetic user")

    call = jsonrpc(
        "tools/call",
        {"name": "hub_office_tasks_search", "arguments": {"scope": "my", "due_state": "overdue", "limit": 5}},
        msg_id="preflight-tool-call",
    )
    call_response = await timed_request(
        stats,
        stage="preflight_mcp_tools_call",
        username=user["username"],
        tool_calls=1,
        request_coro=client.post(MCP_PATH, json=call, headers=headers),
    )
    if call_response is None:
        raise RuntimeError("preflight failed: MCP tools/call raised a client error")
    outcome, detail = classify_mcp_response(call_response)
    if outcome != "ok":
        raise RuntimeError(f"preflight failed: MCP tools/call outcome={outcome} detail={detail}")

    http_response = await perform_http_api(client, stats, user, __import__("random").Random("preflight-http"))
    if http_response is None or http_response.status_code != 200:
        raise RuntimeError("preflight failed: ordinary Hub tasks API did not return HTTP 200")
    ai_response = await perform_server_ai(client, stats, user)
    if ai_response is None or ai_response.status_code != 200:
        raise RuntimeError("preflight failed: stubbed server-AI completion did not return HTTP 200")
    try:
        choices = ai_response.json().get("choices") or []
    except Exception as exc:
        raise RuntimeError("preflight failed: stubbed server-AI completion returned invalid JSON") from exc
    if not choices:
        raise RuntimeError("preflight failed: stubbed server-AI completion has no choices")


# ---------------------------------------------------------------------------
# Report construction
# ---------------------------------------------------------------------------


def build_stage_report(samples: list[Sample]) -> dict[str, Any]:
    stages: dict[str, list[Sample]] = {}
    for sample in samples:
        stages.setdefault(sample.stage, []).append(sample)
    result: dict[str, Any] = {}
    for stage, rows in sorted(stages.items()):
        latencies = [row.latency_ms for row in rows]
        errors = [row for row in rows if row.outcome != "ok"]
        detail_counts: dict[str, int] = {}
        status_counts: dict[str, int] = {}
        for row in rows:
            if row.outcome != "ok":
                detail_counts[row.detail] = detail_counts.get(row.detail, 0) + 1
            if row.status_code is not None:
                key = str(row.status_code)
                status_counts[key] = status_counts.get(key, 0) + 1
        entry = summarize_latencies(latencies)
        entry.update(
            {
                "errors": len(errors),
                "error_rate": round(len(errors) / len(rows), 6) if rows else 0.0,
                "error_details": dict(sorted(detail_counts.items())),
                "status_counts": dict(sorted(status_counts.items())),
                "tool_calls": sum(max(0, row.tool_calls) for row in rows),
            }
        )
        result[stage] = entry
    return result


def build_fairness_report(samples: list[Sample]) -> dict[str, Any]:
    rows = [sample for sample in samples if sample.stage == "mcp_tools_call"]
    by_user: dict[str, list[Sample]] = {}
    for row in rows:
        by_user.setdefault(row.username, []).append(row)
    per_user: dict[str, Any] = {}
    successful_counts: list[float] = []
    for username, items in sorted(by_user.items()):
        success = [item for item in items if item.outcome == "ok"]
        latencies = [item.latency_ms for item in items]
        successful_counts.append(float(len(success)))
        per_user[username] = {
            "requests": len(items),
            "successful": len(success),
            "errors": len(items) - len(success),
            "mean_ms": round(sum(latencies) / len(latencies), 2) if latencies else None,
            "p95_ms": round(percentile(latencies, 95), 2) if latencies else None,
        }
    counts = [len(items) for items in by_user.values()]
    return {
        "users_seen": len(by_user),
        "successful_tool_calls_total": sum(successful_counts),
        "jain_index_successful_requests": round(jain_fairness(successful_counts) or 0.0, 6) if successful_counts else None,
        "min_requests_per_user": min(counts) if counts else 0,
        "max_requests_per_user": max(counts) if counts else 0,
        "per_user": per_user,
    }


def summarize_resource_samples(samples: list[ResourceSample]) -> dict[str, Any]:
    rss = [item.rss_mb for item in samples if item.rss_mb is not None]
    cpu = [item.cpu_percent for item in samples if item.cpu_percent is not None]
    in_flight = [int(item.executor.get("in_flight") or 0) for item in samples if item.executor]
    leaked = [int(item.executor.get("leaked_now") or 0) for item in samples if item.executor]
    active_total = [int(item.mcp_active_total or 0) for item in samples if item.mcp_active_total is not None]
    sqlserver_in_use = [int(item.sqlserver_pool.get("in_use") or 0) for item in samples if item.sqlserver_pool]
    appdb_checked_out = [int(item.appdb_pool.get("checked_out") or 0) for item in samples if item.appdb_pool]
    final_executor = samples[-1].executor if samples else {}
    final_sqlserver = samples[-1].sqlserver_pool if samples else {}
    final_appdb = samples[-1].appdb_pool if samples else {}
    return {
        "samples": len(samples),
        "rss_mb": {
            "min": round(min(rss), 1) if rss else None,
            "max": round(max(rss), 1) if rss else None,
            "first": round(rss[0], 1) if rss else None,
            "last": round(rss[-1], 1) if rss else None,
            "growth": round(rss[-1] - rss[0], 1) if len(rss) >= 2 else None,
        },
        "cpu_percent": {
            "mean": round(sum(cpu) / len(cpu), 1) if cpu else None,
            "max": round(max(cpu), 1) if cpu else None,
        },
        "executor": {
            "max_in_flight": max(in_flight) if in_flight else None,
            "max_leaked_now": max(leaked) if leaked else None,
            "final": final_executor,
        },
        "mcp_active": {
            "max_total": max(active_total) if active_total else None,
            "final_total": active_total[-1] if active_total else None,
        },
        "sqlserver_pool": {
            "max_in_use": max(sqlserver_in_use) if sqlserver_in_use else None,
            "final": final_sqlserver,
        },
        "appdb_pool": {
            "max_checked_out": max(appdb_checked_out) if appdb_checked_out else None,
            "final": final_appdb,
        },
    }


def serialize_resource_samples(samples: list[ResourceSample], *, max_points: int = 2000) -> list[dict[str, Any]]:
    if not samples:
        return []
    if len(samples) > max_points:
        step = len(samples) / float(max_points)
        selected = [samples[int(index * step)] for index in range(max_points)]
        if selected[-1] is not samples[-1]:
            selected.append(samples[-1])
    else:
        selected = samples
    origin = selected[0].at_mono
    rows: list[dict[str, Any]] = []
    for item in selected:
        executor = item.executor if isinstance(item.executor, dict) else {}
        sqlserver_pool = item.sqlserver_pool if isinstance(item.sqlserver_pool, dict) else {}
        appdb_pool = item.appdb_pool if isinstance(item.appdb_pool, dict) else {}
        in_flight = int(executor.get("in_flight") or 0)
        workers = int(executor.get("workers") or 0)
        rows.append(
            {
                "t_sec": round(item.at_mono - origin, 3),
                "phase": item.phase,
                "level": item.level,
                "rss_mb": round(item.rss_mb, 1) if item.rss_mb is not None else None,
                "cpu_percent": round(item.cpu_percent, 1) if item.cpu_percent is not None else None,
                "executor_in_flight": in_flight,
                "executor_running_est": min(in_flight, workers) if workers else None,
                "executor_queued_est": max(0, in_flight - workers) if workers else None,
                "executor_leaked_now": int(executor.get("leaked_now") or 0),
                "executor_rejected_total": int(executor.get("rejected_total") or 0),
                "mcp_active_total": item.mcp_active_total,
                "mcp_active_max": item.mcp_active_max,
                "sqlserver_connections_in_use": int(sqlserver_pool.get("in_use") or 0),
                "appdb_connections_checked_out": int(appdb_pool.get("checked_out") or 0),
            }
        )
    return rows


def summarize_resources_by_level(samples: list[ResourceSample]) -> dict[str, Any]:
    grouped: dict[str, list[ResourceSample]] = {}
    for item in samples:
        key = "unassigned" if item.level is None else str(item.level)
        grouped.setdefault(key, []).append(item)
    result: dict[str, Any] = {}
    for key, rows in sorted(grouped.items()):
        in_flight = [int(row.executor.get("in_flight") or 0) for row in rows if row.executor]
        leaked = [int(row.executor.get("leaked_now") or 0) for row in rows if row.executor]
        active = [int(row.mcp_active_total or 0) for row in rows if row.mcp_active_total is not None]
        rss = [row.rss_mb for row in rows if row.rss_mb is not None]
        sqlserver_in_use = [int(row.sqlserver_pool.get("in_use") or 0) for row in rows if row.sqlserver_pool]
        appdb_checked_out = [int(row.appdb_pool.get("checked_out") or 0) for row in rows if row.appdb_pool]
        result[key] = {
            "max_executor_in_flight": max(in_flight) if in_flight else None,
            "max_executor_leaked_now": max(leaked) if leaked else None,
            "max_mcp_active_total": max(active) if active else None,
            "max_rss_mb": round(max(rss), 1) if rss else None,
            "max_sqlserver_connections_in_use": max(sqlserver_in_use) if sqlserver_in_use else None,
            "max_appdb_connections_checked_out": max(appdb_checked_out) if appdb_checked_out else None,
        }
    return result


def build_report(
    *,
    args: argparse.Namespace,
    stats: LoadStats,
    resource_samples: list[ResourceSample],
    levels: list[dict[str, Any]],
    recovery_user: dict[str, Any] | None,
) -> dict[str, Any]:
    measurement = [sample for sample in stats.measurement_samples() if sample.level != 0]
    cancellation_samples = [sample for sample in stats.measurement_samples() if sample.level == 0]
    all_latencies = [sample.latency_ms for sample in measurement]
    errors = [sample for sample in measurement if sample.outcome != "ok"]
    error_details: dict[str, int] = {}
    for sample in errors:
        key = f"{sample.stage}:{sample.detail}"
        error_details[key] = error_details.get(key, 0) + 1
    request_count = len(measurement)
    duration = max(0.001, float(args.duration_sec))
    recovery_samples = [sample for sample in stats.samples if sample.phase == "recovery"]
    return {
        "schema_version": 1,
        "generated_at_unix": time.time(),
        "run_id": args.run_id,
        "target": "POST /api/v1/assistant/mcp",
        "isolation": {
            "runner": "disposable-loopback-subprocess",
            "database_url": "sqlite" if not args.database_url else "custom-local-test-url",
            "synthetic_users": int(args.seed_users),
            "seeded_tasks": int(args.seed_users) * int(args.tasks_per_user),
            "seeded_announcements": int(args.announcements),
            "external_llm": "stubbed-in-child-process",
            "production_data": False,
        },
        "configuration": {
            "ladder": parse_ladder(args.ladder),
            "duration_sec_per_level": args.duration_sec,
            "warmup_sec": args.warmup_sec,
            "cooldown_sec": args.cooldown_sec,
            "parallel_calls_per_user": args.parallel_calls_per_user,
            "batch_size": args.batch_size,
            "think_time_ms": args.think_time_ms,
            "profile": args.profile,
            "weights": {"mcp": args.mcp_weight, "http": args.http_weight, "ai": args.ai_weight},
            "reuse_users_across_levels": bool(args.reuse_users_across_levels),
            "tool_delay_ms": args.tool_delay_ms,
            "tool_timeout_sec": args.tool_timeout_sec,
        },
        "endpoint_limits_expected": {
            "per_user_concurrency": 2,
            "tool_rate_limit_per_minute": 30,
            "batch_max_tool_calls": 4,
            "batch_deadline_sec": 120,
        },
        "levels": levels,
        "overall": {
            "measurement_requests": request_count,
            "measurement_tool_calls": sum(max(0, sample.tool_calls) for sample in measurement),
            "measurement_tool_calls_attempted": sum(max(0, sample.tool_calls) for sample in measurement),
            "measurement_tool_calls_successful": sum(max(0, sample.tool_calls) for sample in measurement if sample.outcome == "ok"),
            "errors": len(errors),
            "error_rate": round(len(errors) / request_count, 6) if request_count else 0.0,
            "throughput_requests_per_sec_per_level": round(request_count / (duration * max(1, len(parse_ladder(args.ladder)))), 3),
            "goodput_requests_per_sec_per_level": round(len([sample for sample in measurement if sample.outcome == "ok"]) / (duration * max(1, len(parse_ladder(args.ladder)))), 3),
            "latency_all_requests": summarize_latencies(all_latencies),
            "latency_successful_requests": summarize_latencies([sample.latency_ms for sample in measurement if sample.outcome == "ok"]),
            "error_details": dict(sorted(error_details.items())),
        },
        "stages": build_stage_report(measurement),
        "fairness": build_fairness_report(measurement),
        "resources": summarize_resource_samples(resource_samples),
        "resources_by_level": summarize_resources_by_level(resource_samples),
        "resource_timeseries": serialize_resource_samples(resource_samples),
        "cancellation": {
            "enabled": bool(args.cancellation_storm),
            "mode": args.cancellation_mode,
            "users": int(args.cancellation_users) if args.cancellation_storm else 0,
            "samples": len(cancellation_samples),
            "errors": len([sample for sample in cancellation_samples if sample.outcome != "ok"]),
            "cooperative_or_client_abort_outcomes": len([
                sample
                for sample in cancellation_samples
                if "tool_cancelled" in sample.detail or sample.outcome == "client_aborted"
            ]),
            "stages": build_stage_report(cancellation_samples),
        },
        "recovery": {
            "probe_user": recovery_user["username"] if recovery_user else None,
            "samples": [
                {
                    "stage": sample.stage,
                    "latency_ms": round(sample.latency_ms, 2),
                    "status_code": sample.status_code,
                    "outcome": sample.outcome,
                    "detail": sample.detail,
                }
                for sample in recovery_samples
            ],
        },
        "limitations": [
            "SQLite/localhost is a functional isolation model, not a production PostgreSQL/SQL Server performance projection.",
            "The backend is a minimal FastAPI app with assistant+hub routers, not the full PM2/IIS production composition.",
            "Server AI provider calls are deterministic local stubs; they test gateway/serialization/auth overhead, not LLM latency.",
            "CPU/RSS belongs to the disposable backend subprocess; client generation cost is excluded, but loopback HTTP remains in-process.",
            "Positive tool-delay values are explicit harness fault injection, mainly for queueing/cancellation analysis.",
            "Fixed-window 30 tool-calls/minute server throttling is part of the measured contract and explains expected 429 responses at aggressive rates.",
        ],
    }


def print_report_summary(report: dict[str, Any]) -> None:
    print("\nAssistant MCP isolated load summary")
    print(f"  run_id={report['run_id']}")
    print(f"  synthetic_users={report['isolation']['synthetic_users']} seeded_tasks={report['isolation']['seeded_tasks']}")
    overall = report["overall"]
    latency = overall["latency_all_requests"]
    print(
        f"  measurement_requests={overall['measurement_requests']} "
        f"tool_calls={overall['measurement_tool_calls']} errors={overall['errors']} ({overall['error_rate'] * 100:.2f}%)"
    )
    print(
        f"  latency_ms mean={latency.get('mean_ms')} p50={latency.get('p50_ms')} "
        f"p95={latency.get('p95_ms')} p99={latency.get('p99_ms')} max={latency.get('max_ms')}"
    )
    for level in report["levels"]:
        print(
            f"  level {level['users']:>3}: req={level['requests']} errors={level['errors']} "
            f"p95={level.get('p95_ms')} throughput={level['throughput_rps']:.2f} rps fairness={level.get('fairness_jain')}"
        )
    resources = report["resources"]
    print(
        f"  backend rss={resources['rss_mb']['last']} MB max={resources['rss_mb']['max']} MB "
        f"cpu_mean={resources['cpu_percent']['mean']}% max_in_flight={resources['executor']['max_in_flight']}"
    )
    recovery = report.get("recovery") or {}
    if recovery.get("samples"):
        print(f"  recovery probes: {recovery['samples']}")
    if report["overall"]["error_details"]:
        print("  error details:")
        for key, count in list(report["overall"]["error_details"].items())[:12]:
            print(f"    {key}: {count}")


def render_markdown_report(report: dict[str, Any]) -> str:
    overall = report["overall"]
    latency = overall["latency_all_requests"]
    resources = report["resources"]
    lines = [
        "# Isolated assistant MCP load report",
        "",
        f"- Run id: `{report['run_id']}`",
        f"- Target: `{report['target']}`",
        f"- Runner: `{report['isolation']['runner']}`; database: `{report['isolation']['database_url']}`; external LLM: `{report['isolation']['external_llm']}`",
        f"- Synthetic users: {report['isolation']['synthetic_users']}; seeded tasks: {report['isolation']['seeded_tasks']}; announcements: {report['isolation']['seeded_announcements']}",
        "",
        "## Overall steady-state measurement",
        "",
        f"- Requests: {overall['measurement_requests']}; tool calls: {overall['measurement_tool_calls']}; errors: {overall['errors']} ({overall['error_rate'] * 100:.2f}%)",
        f"- Latency ms: mean {latency.get('mean_ms')}, p50 {latency.get('p50_ms')}, p95 {latency.get('p95_ms')}, p99 {latency.get('p99_ms')}, max {latency.get('max_ms')}",
        f"- Backend RSS MB: first {resources['rss_mb']['first']}, last {resources['rss_mb']['last']}, max {resources['rss_mb']['max']}, growth {resources['rss_mb']['growth']}",
        f"- Executor: max in-flight {resources['executor']['max_in_flight']}, max leaked-now {resources['executor']['max_leaked_now']}",
        f"- SQL Server pyodbc connections: max in-use {resources.get('sqlserver_pool', {}).get('max_in_use')}; app-db connections: max checked-out {resources.get('appdb_pool', {}).get('max_checked_out')}",
        "",
        "## Ladder",
        "",
        "| Users | Requests | Tool calls | Errors | p50 ms | p95 ms | p99 ms | Req/s | Fairness |",
        "|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for level in report["levels"]:
        lines.append(
            "| {users} | {requests} | {tool_calls} | {errors} | {p50} | {p95} | {p99} | {throughput:.2f} | {fairness} |".format(
                users=level["users"],
                requests=level["requests"],
                tool_calls=level["tool_calls"],
                errors=level["errors"],
                p50=level.get("p50_ms"),
                p95=level.get("p95_ms"),
                p99=level.get("p99_ms"),
                throughput=float(level.get("throughput_rps") or 0.0),
                fairness=level.get("fairness_jain"),
            )
        )
    lines.extend(["", "## Stage latency", "", "| Stage | Count | Errors | Mean ms | p95 ms | p99 ms |", "|---|---:|---:|---:|---:|---:|"])
    for stage, row in report["stages"].items():
        lines.append(
            f"| `{stage}` | {row['count']} | {row['errors']} | {row.get('mean_ms')} | {row.get('p95_ms')} | {row.get('p99_ms')} |"
        )
    cancellation = report.get("cancellation") or {}
    lines.extend(["", "## Cancellation", ""])
    if cancellation.get("enabled"):
        lines.append(
            f"Enabled: mode `{cancellation.get('mode')}`, users {cancellation.get('users')}, samples {cancellation.get('samples')}, non-ok outcomes {cancellation.get('errors')}."
        )
        for stage, row in (cancellation.get("stages") or {}).items():
            lines.append(f"- `{stage}`: count {row['count']}, errors {row['errors']}, details `{row.get('error_details')}`")
    else:
        lines.append("Cancellation storm was not enabled.")
    lines.extend(["", "## Error details", ""])
    if overall["error_details"]:
        for key, count in overall["error_details"].items():
            lines.append(f"- `{key}`: {count}")
    else:
        lines.append("No steady-state measurement errors were recorded.")
    lines.extend(["", "## Recovery probes", ""])
    for sample in (report.get("recovery") or {}).get("samples") or []:
        lines.append(f"- `{sample['stage']}`: {sample['outcome']} / {sample['detail']}, HTTP {sample['status_code']}, {sample['latency_ms']} ms")
    lines.extend(["", "## Interpretation limits", ""])
    for item in report.get("limitations") or []:
        lines.append(f"- {item}")
    lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Parent orchestration
# ---------------------------------------------------------------------------


def prepare_state_dir(args: argparse.Namespace) -> tuple[Path, bool]:
    if args.state_dir:
        state_dir = Path(args.state_dir).resolve()
        created = False
    else:
        state_dir = (PROJECT_ROOT / ".codex_tmp" / "loadtest-assistant-mcp" / f"run-{args.run_id}").resolve()
        created = True
    if state_dir.exists() and any(state_dir.iterdir()):
        raise RuntimeError(f"state dir must be empty or absent: {state_dir}")
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / STATE_MARKER).write_text(f"assistant-mcp-loadtest {args.run_id}", encoding="utf-8")
    return state_dir, created


def cleanup_state_dir(state_dir: Path, *, keep: bool) -> None:
    if keep:
        return
    marker = state_dir / STATE_MARKER
    expected_prefix = "assistant-mcp-loadtest "
    try:
        owned = marker.read_text(encoding="utf-8").startswith(expected_prefix)
    except Exception:
        owned = False
    if owned:
        shutil.rmtree(state_dir, ignore_errors=True)


def import_token_helpers(jwt_secret: str, child_env: dict[str, str]):
    # Parent imports only signing helpers, not services.  The same disposable
    # secret is installed before backend.config is first seen in this process.
    configure_process_environment(child_env)
    os.environ["JWT_SECRET_KEY"] = jwt_secret
    from backend.assistant_gateway.grants import issue_assistant_grant
    from backend.utils.security import create_access_token

    return issue_assistant_grant, create_access_token


def decorate_users(manifest_users: list[dict[str, Any]], *, run_id: str, jwt_secret: str, child_env: dict[str, str]) -> list[dict[str, Any]]:
    issue_assistant_grant, create_access_jwt = import_token_helpers(jwt_secret, child_env)
    decorated: list[dict[str, Any]] = []
    for user in manifest_users:
        session_id = session_id_for(run_id, user["username"])
        access_jwt = create_access_jwt(
            {"sub": user["username"], "user_id": int(user["id"]), "session_id": session_id},
            expires_delta=timedelta(hours=4),
        )
        grant, _expires = issue_assistant_grant(
            user_id=int(user["id"]),
            session_id=session_id,
            binding_id=f"loadtest-{user['username']}",
        )
        item = dict(user)
        item["session_id"] = session_id
        item["access_token"] = access_jwt
        item["grant"] = grant
        decorated.append(item)
    return decorated


async def orchestrate(args: argparse.Namespace, state_dir: Path) -> dict[str, Any]:
    jwt_secret = "loadtest-" + secrets.token_urlsafe(32)
    backend = BackendProcess(args, state_dir, jwt_secret)
    stats = LoadStats()
    resource_samples: list[ResourceSample] = []
    sampler_stop = asyncio.Event()
    try:
        backend.start()
        base_url = f"http://127.0.0.1:{backend.port}"
        manifest_users = list((backend.manifest or {}).get("users") or [])
        child_env = isolated_backend_env(args, state_dir, jwt_secret)
        users = decorate_users(manifest_users, run_id=args.run_id, jwt_secret=jwt_secret, child_env=child_env)
        ladder = parse_ladder(args.ladder)
        regular_count = max(ladder) if args.reuse_users_across_levels else sum(ladder)
        cancellation_count = int(args.cancellation_users) if args.cancellation_storm else 0
        regular_users = users[:regular_count]
        cancellation_users = users[regular_count:regular_count + cancellation_count]
        recovery_user = users[regular_count + cancellation_count] if len(users) > regular_count + cancellation_count else None
        allocation = allocate_ladder_users(regular_users, ladder, reuse=bool(args.reuse_users_across_levels))

        timeout = httpx.Timeout(float(args.request_timeout_sec), connect=3.0)
        max_connections = max(100, sum(int(args.parallel_calls_per_user) for _ in range(max(ladder))) + 20)
        limits = httpx.Limits(max_connections=max_connections, max_keepalive_connections=max_connections)
        async with httpx.AsyncClient(base_url=base_url, timeout=timeout, limits=limits, trust_env=False) as client:
            sampler = asyncio.create_task(
                sample_resources(
                    client=client,
                    base_url=base_url,
                    backend=backend,
                    stats=stats,
                    samples=resource_samples,
                    interval_sec=float(args.metrics_sample_sec),
                    stop_event=sampler_stop,
                )
            )
            levels: list[dict[str, Any]] = []
            try:
                if recovery_user is None:
                    raise RuntimeError("internal harness error: dedicated recovery/preflight user is missing")
                await run_preflight(client, stats, recovery_user)
                for level in ladder:
                    before_count = len(stats.measurement_samples())
                    started = time.monotonic()
                    await run_level(client, stats, allocation[level], level=level, args=args)
                    elapsed = max(0.001, time.monotonic() - started)
                    rows = stats.measurement_samples()[before_count:]
                    errors = [row for row in rows if row.outcome != "ok"]
                    fairness = build_fairness_report(rows)
                    levels.append(
                        {
                            "users": level,
                            "requests": len(rows),
                            "tool_calls": sum(max(0, row.tool_calls) for row in rows),
                            "tool_calls_attempted": sum(max(0, row.tool_calls) for row in rows),
                            "tool_calls_successful": sum(max(0, row.tool_calls) for row in rows if row.outcome == "ok"),
                            "errors": len(errors),
                            "error_rate": round(len(errors) / len(rows), 6) if rows else 0.0,
                            "throughput_rps": round(len(rows) / float(args.duration_sec), 3),
                            "goodput_rps": round(len([row for row in rows if row.outcome == "ok"]) / float(args.duration_sec), 3),
                            "wall_sec": round(elapsed, 2),
                            "p50_ms": round(percentile([row.latency_ms for row in rows], 50), 2) if rows else None,
                            "p95_ms": round(percentile([row.latency_ms for row in rows], 95), 2) if rows else None,
                            "p99_ms": round(percentile([row.latency_ms for row in rows], 99), 2) if rows else None,
                            "success_p50_ms": round(percentile([row.latency_ms for row in rows if row.outcome == "ok"], 50), 2) if any(row.outcome == "ok" for row in rows) else None,
                            "success_p95_ms": round(percentile([row.latency_ms for row in rows if row.outcome == "ok"], 95), 2) if any(row.outcome == "ok" for row in rows) else None,
                            "success_p99_ms": round(percentile([row.latency_ms for row in rows if row.outcome == "ok"], 99), 2) if any(row.outcome == "ok" for row in rows) else None,
                            "fairness_jain": fairness.get("jain_index_successful_requests"),
                        }
                    )
                if args.cancellation_storm:
                    await run_cancellation_storm(client, stats, cancellation_users, args)
                if recovery_user is not None:
                    await recovery_probe(client, stats, recovery_user)
            finally:
                sampler_stop.set()
                try:
                    await asyncio.wait_for(sampler, timeout=3.0)
                except Exception:
                    sampler.cancel()
        # Levels are computed inside the client block; attach after it closes.
        args._levels_for_report = levels  # noqa: SLF001 - local handoff only
    finally:
        backend.stop()
    return build_report(
        args=args,
        stats=stats,
        resource_samples=resource_samples,
        levels=list(getattr(args, "_levels_for_report", [])),
        recovery_user=locals().get("recovery_user"),
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Isolated load harness for POST /api/v1/assistant/mcp")
    parser.add_argument("--ladder", default=DEFAULT_LADDER, help="comma-separated concurrent-user levels (fresh users per level by default)")
    parser.add_argument("--duration-sec", type=float, default=20.0, help="measurement duration per ladder level")
    parser.add_argument("--warmup-sec", type=float, default=2.0)
    parser.add_argument("--cooldown-sec", type=float, default=2.0)
    parser.add_argument("--parallel-calls-per-user", type=int, default=1)
    parser.add_argument("--batch-size", type=int, default=1, choices=range(1, 5), metavar="1-4")
    # 2s mean think time keeps one virtual user near the server's 30 tool-calls/minute
    # budget instead of turning every baseline result into a throttling test.  Lower
    # it deliberately when the rate limiter itself is the subject of the experiment.
    parser.add_argument("--think-time-ms", type=float, default=2000.0)
    parser.add_argument("--stagger-ms", type=float, default=10.0)
    parser.add_argument("--request-timeout-sec", type=float, default=15.0)
    parser.add_argument("--drain-timeout-sec", type=float, default=5.0)
    parser.add_argument("--profile", choices=["mixed", "mcp-only"], default="mixed")
    parser.add_argument("--mcp-weight", type=float, default=0.70)
    parser.add_argument("--http-weight", type=float, default=0.15)
    parser.add_argument("--ai-weight", type=float, default=0.15)
    parser.add_argument("--tasks-per-user", type=int, default=2)
    parser.add_argument("--announcements", type=int, default=5)
    parser.add_argument("--reuse-users-across-levels", action="store_true")
    parser.add_argument("--database-url", default="", help="optional sqlite:/// or loopback PostgreSQL test URL; never production")
    parser.add_argument("--allow-test-db-ddl", action="store_true", help="allow dev create_all against the explicitly supplied local test database")
    parser.add_argument("--tool-delay-ms", type=float, default=0.0, help="harness-only cooperative delay injected into office.tasks.search")
    parser.add_argument("--tool-timeout-sec", type=float, default=120.0)
    parser.add_argument("--cancellation-storm", action="store_true")
    parser.add_argument("--cancellation-users", type=int, default=10)
    parser.add_argument("--cancellation-parallel-per-user", type=int, default=2)
    parser.add_argument("--cancellation-mode", choices=["notify", "disconnect", "both"], default="both")
    parser.add_argument("--cancel-after-ms", type=float, default=150.0)
    parser.add_argument("--metrics-sample-sec", type=float, default=0.25)
    parser.add_argument("--backend-ready-timeout-sec", type=float, default=90.0)
    parser.add_argument("--state-dir", default="")
    parser.add_argument("--report-json", default="")
    parser.add_argument("--report-md", default="")
    parser.add_argument("--keep-state", action="store_true")

    # Internal child mode.  These flags are intentionally ordinary argparse
    # options so the parent can use the same script without a second entrypoint.
    parser.add_argument("--serve-backend", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--ready-file", default="", help=argparse.SUPPRESS)
    parser.add_argument("--stop-file", default="", help=argparse.SUPPRESS)
    parser.add_argument("--port", type=int, default=0, help=argparse.SUPPRESS)
    parser.add_argument("--run-id", default="", help=argparse.SUPPRESS)
    parser.add_argument("--seed-users", type=int, default=0, help=argparse.SUPPRESS)
    return parser


def validate_args(args: argparse.Namespace) -> None:
    if args.serve_backend:
        if not args.ready_file or not args.stop_file or not args.state_dir or not args.run_id:
            raise ValueError("internal backend mode requires state/ready/stop/run-id")
        return
    ladder = parse_ladder(args.ladder)
    regular_count = max(ladder) if args.reuse_users_across_levels else sum(ladder)
    cancellation_count = int(args.cancellation_users) if args.cancellation_storm else 0
    args.seed_users = regular_count + cancellation_count + 1  # one dedicated recovery user
    args.run_id = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:8]
    if args.database_url:
        args.database_url = safe_test_database_url(args.database_url)
    if args.parallel_calls_per_user < 1 or args.parallel_calls_per_user > 16:
        raise ValueError("--parallel-calls-per-user must be 1..16")
    if args.cancellation_parallel_per_user < 1 or args.cancellation_parallel_per_user > 8:
        raise ValueError("--cancellation-parallel-per-user must be 1..8")
    if args.duration_sec <= 0 or args.warmup_sec < 0 or args.cooldown_sec < 0:
        raise ValueError("durations must be positive/non-negative")


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        validate_args(args)
        if args.serve_backend:
            return serve_backend_child(args)
        state_dir, created_by_default = prepare_state_dir(args)
        try:
            report = asyncio.run(orchestrate(args, state_dir))
        except Exception:
            # Preserve state on startup/runtime failure unless the caller explicitly
            # asked for cleanup and the directory is owned by this harness.
            if not args.keep_state:
                print(f"state preserved for diagnostics: {state_dir}", file=sys.stderr)
            raise
        report_path = Path(args.report_json).resolve() if args.report_json else state_dir / "report.json"
        report_path.parent.mkdir(parents=True, exist_ok=True)
        markdown_path = Path(args.report_md).resolve() if args.report_md else report_path.with_suffix(".md")
        report["artifacts"] = {
            "state_dir": str(state_dir),
            "backend_stdout": str(state_dir / "backend.stdout.log"),
            "backend_stderr": str(state_dir / "backend.stderr.log"),
            "report_json": str(report_path),
            "report_markdown": str(markdown_path),
        }
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        markdown_path.parent.mkdir(parents=True, exist_ok=True)
        markdown_path.write_text(render_markdown_report(report), encoding="utf-8")
        print_report_summary(report)
        print(f"\nSaved JSON report to {report_path}")
        print(f"Saved Markdown report to {markdown_path}")
        if not args.keep_state:
            cleanup_state_dir(state_dir, keep=False)
        return 0
    except KeyboardInterrupt:
        return 130
    except Exception as exc:
        print(f"loadtest failed: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
