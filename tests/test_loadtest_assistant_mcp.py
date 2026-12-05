from __future__ import annotations

import asyncio
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import httpx
import pytest


PROJECT_ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = PROJECT_ROOT / "scripts" / "loadtest_assistant_mcp.py"


def _load_module(name: str = "assistant_mcp_loadtest_script"):
    spec = importlib.util.spec_from_file_location(name, SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def test_ladder_allocation_uses_disjoint_fresh_users_by_default():
    module = _load_module("assistant_mcp_loadtest_ladder")
    ladder = module.parse_ladder("1,5,10")
    users = [{"username": f"u{index}"} for index in range(sum(ladder))]

    allocation = module.allocate_ladder_users(users, ladder, reuse=False)

    assert [row["username"] for row in allocation[1]] == ["u0"]
    assert [row["username"] for row in allocation[5]] == ["u1", "u2", "u3", "u4", "u5"]
    assert allocation[10][0]["username"] == "u6"
    assert len({row["username"] for rows in allocation.values() for row in rows}) == sum(ladder)

    reused = module.allocate_ladder_users(users, ladder, reuse=True)
    assert [row["username"] for row in reused[5]] == ["u0", "u1", "u2", "u3", "u4"]

    with pytest.raises(ValueError, match="unique"):
        module.parse_ladder("5,5")


def test_database_url_safety_rejects_non_local_network_database():
    module = _load_module("assistant_mcp_loadtest_db_safety")

    assert module.safe_test_database_url("sqlite:///C:/tmp/loadtest.sqlite3").startswith("sqlite:///")
    assert module.safe_test_database_url("postgresql://user@127.0.0.1:5432/testdb").startswith("postgresql://")
    with pytest.raises(ValueError, match="non-local"):
        module.safe_test_database_url("postgresql://user@db.example.internal:5432/prod")
    with pytest.raises(ValueError, match="Only sqlite"):
        module.safe_test_database_url("mssql://user@127.0.0.1/prod")


def test_mcp_classifier_extracts_nested_cancellation_diagnostic_from_trust_envelope():
    module = _load_module("assistant_mcp_loadtest_classifier")
    payload = {
        "tool_id": "office.tasks.search",
        "ok": False,
        "database_id": None,
        "data": {"diagnostic": {"error_code": "tool_cancelled", "may_still_run": False}},
        "error": "cancelled",
        "sources": [],
    }
    envelope = (
        "<<UNTRUSTED_tool_result nonce=test source=hub_mcp>>\n"
        + json.dumps(payload, ensure_ascii=False)
        + "\n<<END_UNTRUSTED_tool_result nonce=test>>"
    )
    response = httpx.Response(
        200,
        json={
            "jsonrpc": "2.0",
            "id": "cancel-1",
            "result": {"content": [{"type": "text", "text": envelope}], "isError": True},
        },
    )

    assert module.classify_mcp_response(response) == ("tool_error", "tool_cancelled")

    limited = httpx.Response(429, json={"detail": "rate limited"})
    assert module.classify_mcp_response(limited) == ("http_error", "http_429")


def test_request_phase_is_attributed_at_start_not_completion():
    module = _load_module("assistant_mcp_loadtest_phase_race")
    stats = module.LoadStats()
    stats.set_level(5)
    stats.set_phase("measurement")

    async def slow_response() -> httpx.Response:
        await asyncio.sleep(0)
        # The global harness phase may move to cooldown while this request is
        # still in flight.  The sample must remain part of the measurement
        # window in which the user actually issued it.
        stats.set_phase("cooldown")
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "result": {"content": [{"type": "text", "text": '{"ok": true}'}], "isError": False},
            },
        )

    async def exercise() -> None:
        response = await module.timed_request(
            stats,
            stage="mcp_tools_call",
            username="u1",
            tool_calls=1,
            request_coro=slow_response(),
        )
        assert response is not None

    asyncio.run(exercise())

    assert len(stats.samples) == 1
    assert stats.samples[0].phase == "measurement"
    assert stats.samples[0].level == 5
    assert stats.measurement_samples()[0].outcome == "ok"


def test_report_contains_executor_queue_fairness_and_markdown_limits():
    module = _load_module("assistant_mcp_loadtest_report_contract")
    parser = module.build_parser()
    args = parser.parse_args([])
    module.validate_args(args)
    stats = module.LoadStats()
    stats.set_level(1)
    stats.set_phase("measurement")
    stats.record(
        stage="mcp_tools_call",
        latency_ms=25.0,
        status_code=200,
        outcome="ok",
        detail="ok",
        username="u1",
        tool_calls=1,
    )
    resources = [
        module.ResourceSample(
            at_mono=10.0,
            phase="measurement",
            level=1,
            rss_mb=200.0,
            cpu_percent=25.0,
            executor={"workers": 3, "in_flight": 5, "leaked_now": 0, "rejected_total": 0},
            sqlserver_pool={"pools": 1, "capacity": 10, "created": 4, "idle": 2, "in_use": 2},
            appdb_pool={"engines": 1, "size": 5, "checked_in": 3, "checked_out": 2, "overflow": 0},
            mcp_active_total=2,
            mcp_active_max=1,
        )
    ]

    report = module.build_report(
        args=args,
        stats=stats,
        resource_samples=resources,
        levels=[{"users": 1, "requests": 1, "tool_calls": 1, "errors": 0, "error_rate": 0.0, "throughput_rps": 0.1, "wall_sec": 10.0, "p50_ms": 25.0, "p95_ms": 25.0, "p99_ms": 25.0, "fairness_jain": 1.0}],
        recovery_user={"username": "recovery"},
    )

    assert report["overall"]["measurement_requests"] == 1
    assert report["fairness"]["users_seen"] == 1
    point = report["resource_timeseries"][0]
    assert point["executor_in_flight"] == 5
    assert point["executor_running_est"] == 3
    assert point["executor_queued_est"] == 2
    assert report["resources_by_level"]["1"]["max_mcp_active_total"] == 2
    assert point["sqlserver_connections_in_use"] == 2
    assert point["appdb_connections_checked_out"] == 2
    assert report["resources"]["sqlserver_pool"]["max_in_use"] == 2
    assert report["resources"]["appdb_pool"]["max_checked_out"] == 2
    assert report["resources_by_level"]["1"]["max_sqlserver_connections_in_use"] == 2
    markdown = module.render_markdown_report(report)
    assert "Isolated assistant MCP load report" in markdown
    assert "Interpretation limits" in markdown
    assert "not a production PostgreSQL/SQL Server performance projection" in markdown


@pytest.mark.slow
@pytest.mark.integration
def test_harness_cli_smoke_starts_isolated_backend_and_recovers(tmp_path: Path):
    state_dir = tmp_path / "state"
    report_json = tmp_path / "assistant-mcp-report.json"
    report_md = tmp_path / "assistant-mcp-report.md"
    command = [
        sys.executable,
        str(SCRIPT_PATH),
        "--ladder",
        "1",
        "--duration-sec",
        "0.8",
        "--warmup-sec",
        "0.1",
        "--cooldown-sec",
        "0.2",
        "--drain-timeout-sec",
        "2",
        "--tasks-per-user",
        "1",
        "--announcements",
        "1",
        "--profile",
        "mixed",
        "--think-time-ms",
        "250",
        "--request-timeout-sec",
        "5",
        "--backend-ready-timeout-sec",
        "90",
        "--cancellation-storm",
        "--cancellation-users",
        "1",
        "--cancellation-parallel-per-user",
        "1",
        "--cancellation-mode",
        "notify",
        "--tool-delay-ms",
        "500",
        "--cancel-after-ms",
        "80",
        "--state-dir",
        str(state_dir),
        "--report-json",
        str(report_json),
        "--report-md",
        str(report_md),
        "--keep-state",
    ]

    completed = subprocess.run(
        command,
        cwd=PROJECT_ROOT,
        text=True,
        capture_output=True,
        timeout=150,
        check=False,
    )

    assert completed.returncode == 0, f"stdout:\n{completed.stdout}\nstderr:\n{completed.stderr}"
    assert report_json.exists()
    assert report_md.exists()
    report = json.loads(report_json.read_text(encoding="utf-8"))

    assert report["isolation"]["production_data"] is False
    assert report["overall"]["measurement_requests"] > 0
    assert report["levels"][0]["users"] == 1
    assert report["recovery"]["samples"]
    assert all(sample["outcome"] == "ok" for sample in report["recovery"]["samples"])
    assert report["cancellation"]["enabled"] is True
    assert report["cancellation"]["stages"].get("cancel_target", {}).get("count", 0) >= 1
    assert report["cancellation"]["cooperative_or_client_abort_outcomes"] >= 1
    assert report["resources"]["executor"]["final"].get("in_flight") == 0
    assert report["resources"]["sqlserver_pool"]["max_in_use"] is not None
    assert report["resources"]["appdb_pool"]["max_checked_out"] is not None
    assert (state_dir / "backend.stderr.log").exists()
    assert "Saved Markdown report" in completed.stdout
