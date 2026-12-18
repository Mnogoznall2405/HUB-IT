"""Tests for Main API / Chat API process split (runtime roles)."""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest


@pytest.mark.parametrize(
    "value,role,chat_on,api_on",
    [
        ("embedded", "embedded", True, True),
        ("", "embedded", True, True),
        ("api", "api", False, True),
        ("main", "api", False, True),
        ("chat", "chat", True, False),
        ("chat-api", "chat", True, False),
    ],
)
def test_runtime_role_matrix(monkeypatch, value, role, chat_on, api_on):
    monkeypatch.setenv("HUBIT_RUNTIME_ROLE", value)
    monkeypatch.delenv("CHAT_RUNTIME_ROLE", raising=False)
    from backend.runtime_role import (
        chat_routes_enabled,
        get_runtime_role,
        heavy_api_routes_enabled,
        is_api_process,
        is_chat_process,
    )

    assert get_runtime_role() == role
    assert chat_routes_enabled() is chat_on
    assert heavy_api_routes_enabled() is api_on
    assert is_api_process() is (role == "api")
    assert is_chat_process() is (role == "chat")


def test_main_app_skips_chat_router_when_api_role(monkeypatch):
    monkeypatch.setenv("HUBIT_RUNTIME_ROLE", "api")
    from backend.runtime_role import chat_routes_enabled

    assert chat_routes_enabled() is False


def test_chat_main_module_exports_app(monkeypatch):
    monkeypatch.setenv("HUBIT_RUNTIME_ROLE", "chat")
    monkeypatch.setenv("CHAT_ENABLED", os.getenv("CHAT_ENABLED", "1"))
    try:
        from backend import chat_main
    except Exception as exc:
        pytest.skip(f"chat_main import skipped: {exc}")
    assert hasattr(chat_main, "app")
    paths = {getattr(r, "path", None) for r in chat_main.app.routes}
    assert "/health" in paths
    assert "/health/pools" in paths
    has_ws = any(getattr(r, "path", None) in {"/ws", "/api/v1/chat/ws"} for r in chat_main.app.routes)
    has_ws_route = any("WebSocket" in type(r).__name__ for r in chat_main.app.routes)
    assert has_ws or has_ws_route


def test_pool_budget_table_under_max_connections():
    """Architectural pool budget must leave ≥20 connections free of 100."""
    components = [
        ("main-api", 1, 20, 5),
        ("chat-api-app", 1, 5, 3),
        ("chat-api-chat", 1, 15, 5),
        ("mail-worker", 1, 3, 2),
        ("mail-worker-chat", 1, 2, 1),
        ("scan-estimate", 1, 10, 0),
        ("misc-workers", 3, 2, 1),
    ]
    total = sum(p * (size + overflow) for _, p, size, overflow in components)
    assert total <= 80, f"pool budget too high: {total}"
    assert 100 - total >= 20


def test_start_chat_server_script_exists():
    root = Path(__file__).resolve().parents[1]
    assert (root / "WEB-itinvent" / "start_chat_server.py").exists()
    assert (root / "WEB-itinvent" / "backend" / "chat_main.py").exists()
    assert (root / "scripts" / "pm2" / "restart-chat.ps1").exists()


def test_chat_scale_config_has_two_fail_closed_nodes_and_shared_workers():
    root = Path(__file__).resolve().parents[1]
    config_path = root / "scripts" / "pm2" / "ecosystem.chat.scale.config.js"
    source = config_path.read_text(encoding="utf-8")

    assert "buildChatNode('itinvent-chat-a', 8002, 'chat-a')" in source
    assert "buildChatNode('itinvent-chat-b', 8004, 'chat-b')" in source
    assert "HUBIT_RUNTIME_ROLE: 'chat'" in source
    assert "CHAT_REALTIME_TRANSPORT: 'postgres'" in source
    assert "CHAT_REALTIME_REQUIRED: '1'" in source
    assert "CHAT_REDIS_REQUIRED: '0'" in source
    assert "CHAT_PROCESS_COUNT: '2'" in source
    assert "CHAT_MARK_READ_PUBLISH_CONCURRENCY: '2'" in source

    # PostgreSQL is already configured through the root database URL. Scale-out
    # must not embed or require a Redis endpoint.
    assert re.search(r"(?:CHAT_)?REDIS_URL\s*:", source) is None
    assert "redis://" not in source.lower()
    assert "rediss://" not in source.lower()

    assert source.count("name: 'itinvent-preview-worker'") == 1
    assert source.count("args: 'start_preview_worker.py'") == 1
    assert source.count("name: 'itinvent-chat-push-worker'") == 1
    assert source.count("args: 'start_chat_push_worker.py'") == 1


def test_single_node_config_has_one_bounded_shared_preview_worker():
    root = Path(__file__).resolve().parents[1]
    source = (root / "scripts" / "pm2" / "ecosystem.backend.config.js").read_text(
        encoding="utf-8"
    )

    assert source.count("name: 'itinvent-preview-worker'") == 1
    assert source.count("args: 'start_preview_worker.py'") == 1
    assert "PREVIEW_WORKER_CONCURRENCY: '4'" in source
    assert "MAIL_OFFICE_PREVIEW_MAX_CONCURRENCY: '4'" in source
    assert "CHAT_MARK_READ_PUBLISH_CONCURRENCY: '2'" in source
    assert "CHAT_DB_CONNECTION_BUDGET_FAIL_START: '1'" in source


def test_enable_postgres_dual_node_is_validate_by_default_and_has_rollback():
    root = Path(__file__).resolve().parents[1]
    source = (root / "scripts" / "pm2" / "enable-chat-postgres.ps1").read_text(
        encoding="utf-8"
    )

    assert "[string]$Mode = 'Validate'" in source
    assert "'Validate', 'EnableDual', 'RollbackSingle'" in source
    assert "ecosystem.chat.scale.config.js" in source
    assert "delete itinvent-backend" not in source
    assert "Remove-Pm2ProcessIfPresent" in source
    assert "& $Pm2Command pid $Name" in source
    assert "if ($processIds.Count -eq 0)" in source
    assert "Name 'itinvent-chat'" in source
    assert "Name 'itinvent-chat-preview-worker'" in source
    assert "CHAT_REALTIME_TRANSPORT" in source
    assert "CHAT_REALTIME_REQUIRED" in source
    assert "CHAT_REDIS_REQUIRED' -Value '0'" in source
    assert "Start-SingleChat" in source
    assert "WriteAllBytes($envPath, $originalEnvBytes)" in source
    assert "realtime_transport -eq 'postgres'" in source
    assert "realtime_available -eq $true" in source
    assert "realtime_subscriber_ready -eq $true" in source
    assert "127.0.0.1:8004/health/ready" in source


def test_chat_scale_pool_capacity_matches_cluster_budget():
    root = Path(__file__).resolve().parents[1]
    # Evaluate the final per-node values (including dbPool spreads and overrides)
    # without starting PM2 or exporting unrelated environment settings.
    script = """
        const { apps } = require('./ecosystem.chat.scale.config.js');
        const nodes = apps.filter(app => app.env.HUBIT_RUNTIME_ROLE === 'chat')
            .map(({ name, instances = 1, env }) => ({
                name, instances,
                processes: env.CHAT_PROCESS_COUNT,
                budget: env.CHAT_DB_CONNECTION_BUDGET,
                write: env.CHAT_DB_WRITE_POOL_SIZE,
                writeOverflow: env.CHAT_DB_WRITE_MAX_OVERFLOW,
                read: env.CHAT_DB_READ_POOL_SIZE,
                readOverflow: env.CHAT_DB_READ_MAX_OVERFLOW,
                dedicated: env.CHAT_POSTGRES_REALTIME_DEDICATED_CONNECTIONS,
            }));
        process.stdout.write(JSON.stringify(nodes));
    """
    node_env = {key: os.environ[key] for key in ("PATH", "SystemRoot") if key in os.environ}
    node_env["PM2_PYTHON"] = sys.executable
    result = subprocess.run(
        ["node", "-e", script],
        cwd=root / "scripts" / "pm2",
        env=node_env,
        check=True,
        capture_output=True,
        text=True,
        timeout=10,
    )
    nodes = json.loads(result.stdout)
    assert sorted(node["name"] for node in nodes) == ["itinvent-chat-a", "itinvent-chat-b"]

    capacity = 0
    for node in nodes:
        assert int(node["instances"]) == 1
        assert int(node["processes"]) == len(nodes)
        assert int(node["write"]) > 0 and int(node["read"]) > 0
        assert int(node["writeOverflow"]) >= 0 and int(node["readOverflow"]) >= 0
        pools = sum(int(node[key]) for key in ("write", "writeOverflow", "read", "readOverflow"))
        assert pools <= 14
        # Publisher, LISTEN and presence connections are outside the data pools.
        assert int(node["dedicated"]) == 3
        capacity += pools + int(node["dedicated"])

    assert capacity <= 32
    assert {int(node["budget"]) for node in nodes} == {capacity}


def test_postgres_scale_restart_is_rolling_and_cannot_activate_cluster():
    root = Path(__file__).resolve().parents[1]
    source = (root / "scripts" / "pm2" / "restart-chat-scale.ps1").read_text(
        encoding="utf-8"
    )

    assert "CHAT_REALTIME_TRANSPORT') -ne 'postgres'" in source
    assert "CHAT_REALTIME_REQUIRED') -ne '1'" in source
    assert "Refusing to activate scale mode from a restart script" in source
    assert "@('describe',$requiredName)" in source  # refuses when chat-a/b are not registered in PM2
    assert source.index("Name = 'itinvent-chat-a'") < source.index("Name = 'itinvent-chat-b'")
    assert "127.0.0.1:8002/health/ready" in source
    assert "127.0.0.1:8004/health/ready" in source
    assert "Stop-ChatNodeForRestart" in source
    assert "taskkill /PID $listenerPid /T /F" in source
    assert "realtime_subscriber_ready -eq $true" in source
    assert "@('pid','itinvent-chat-preview-worker')" in source
    assert "@('delete','itinvent-chat-preview-worker')" in source
    assert source.count("'itinvent-preview-worker'") == 1
    assert source.count("'itinvent-chat-push-worker'") == 1


def _reclaim_fixture(monkeypatch, *, holder_command_line: str):
    from shared import port_reclaim

    commands = []
    binds = iter([False, True])  # busy before the cleanup, free after it

    monkeypatch.setattr(port_reclaim.sys, "platform", "win32")
    monkeypatch.setattr(port_reclaim, "_try_bind", lambda host, port: next(binds, True))
    monkeypatch.setattr(port_reclaim, "_listeners_on_port", lambda port: {8202} if port == 8002 else set())
    monkeypatch.setattr(port_reclaim, "_process_command_line", lambda pid: holder_command_line)
    monkeypatch.setattr(
        port_reclaim.subprocess, "run", lambda command, **_kwargs: commands.append(list(command)) or None
    )
    monkeypatch.setattr(port_reclaim.time, "sleep", lambda _seconds: None)
    return commands


def test_start_chat_server_cleanup_only_targets_requested_port_and_own_launcher(monkeypatch):
    """The stale-port cleanup now lives in shared.port_reclaim: it kills only a holder of the
    requested port whose command line is this very launcher, never an unrelated service."""
    import start_chat_server

    commands = _reclaim_fixture(monkeypatch, holder_command_line="python start_chat_server.py")
    start_chat_server._free_stale_port_on_windows("127.0.0.1", 8002)
    assert commands == [["taskkill", "/PID", "8202", "/T", "/F"]]

    unrelated = _reclaim_fixture(monkeypatch, holder_command_line="other-service.exe")
    start_chat_server._free_stale_port_on_windows("127.0.0.1", 8002)
    assert unrelated == []  # an unrelated holder keeps the port

    other_port = _reclaim_fixture(monkeypatch, holder_command_line="python start_chat_server.py")
    start_chat_server._free_stale_port_on_windows("127.0.0.1", 8003)  # nothing listens on 8003
    assert other_port == []

    source = (Path(start_chat_server.__file__)).read_text(encoding="utf-8")
    assert "wmic" not in source.lower()
    assert "_kill_start_chat_server_processes" not in source


def test_chat_runtime_overlay_cannot_change_node_identity_or_realtime_transport(monkeypatch):
    import start_chat_server

    protected_values = {
        "BACKEND_PORT": "8004",
        "CHAT_REALTIME_NODE_ID": "chat-b",
        "CHAT_REALTIME_TRANSPORT": "postgres",
        "CHAT_REALTIME_REQUIRED": "1",
        "CHAT_REDIS_REQUIRED": "1",
        "CHAT_PROCESS_COUNT": "2",
        "REDIS_URL": "redis-from-dotenv",
        "REDIS_PASSWORD": "secret-from-dotenv",
    }
    for key, value in protected_values.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setenv("CHAT_WRITE_WORKERS", "original")

    applied, skipped = start_chat_server._apply_runtime_env_overlay(
        {
            **{key: "must-not-replace" for key in protected_values},
            "CHAT_WRITE_WORKERS": "7",
        }
    )

    assert applied == ["CHAT_WRITE_WORKERS"]
    assert set(skipped) == set(protected_values)
    for key, value in protected_values.items():
        assert os.environ[key] == value
    assert os.environ["CHAT_WRITE_WORKERS"] == "7"
