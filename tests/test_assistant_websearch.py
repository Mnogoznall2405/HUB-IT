from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("ENVIRONMENT", "development")

import backend.api.deps as deps  # noqa: E402
import backend.assistant_gateway.webaudit as assistant_webaudit  # noqa: E402
from backend.appdb.db import initialize_app_schema  # noqa: E402
from backend.assistant_gateway.weboperations import usage_statistics  # noqa: E402
from backend.assistant_gateway.corporate_instructions import build_corporate_instructions, corporate_instructions_version
from backend.config import config  # noqa: E402
import backend.assistant_gateway.webconfig as assistant_webconfig  # noqa: E402
import backend.assistant_gateway.websearch as assistant_websearch  # noqa: E402
from backend.assistant_gateway.router import router as assistant_router  # noqa: E402
from backend.assistant_gateway.webaudit import router as webaudit_router  # noqa: E402
from backend.assistant_gateway.websearch import router as websearch_router  # noqa: E402
from backend.services.auth_runtime_store_service import auth_runtime_store_service  # noqa: E402
from backend.services.session_service import session_service  # noqa: E402
from backend.services.trusted_device_service import trusted_device_service  # noqa: E402
from backend.services.user_service import user_service  # noqa: E402
from backend.utils.security import create_access_token  # noqa: E402


def _settings(**overrides):
    value = {
        "enabled": True,
        "provider": "exa",
        "webfetch_enabled": True,
        "timeout_seconds": 25,
        "max_response_bytes": 256 * 1024,
        "per_user_hourly_limit": 2,
    }
    value.update(overrides)
    return value


def _tool_call(query: str, **overrides):
    arguments = {"query": query, "numResults": 8}
    arguments.update(overrides)
    return {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": "web_search_exa", "arguments": arguments},
    }


def _webfetch_policy_payload(**overrides):
    value = {
        "idempotency_key": "per_" + "a" * 26,
        "host": "learn.microsoft.com",
        "url_sha256": "b" * 64,
        "target_chars": 42,
    }
    value.update(overrides)
    return value


def _webfetch_policy(runtime, **overrides):
    return runtime.client.post(
        "/api/v1/assistant/webfetch/policy",
        json=_webfetch_policy_payload(**overrides),
        headers=_headers(runtime),
    )


def _webfetch_audit(runtime, operation_id: str, **overrides):
    payload = {
        "operation_id": operation_id,
        "host": "learn.microsoft.com",
        "url_sha256": "b" * 64,
        "outcome": "ok",
        "status": 200,
        "response_bytes": 512,
    }
    payload.update(overrides)
    return runtime.client.post("/api/v1/assistant/webfetch/audit", json=payload, headers=_headers(runtime))


@pytest.fixture
def runtime(monkeypatch, tmp_path):
    database_url = f"sqlite+pysqlite:///{(tmp_path / 'assistant-web.db').as_posix()}"
    initialize_app_schema(database_url, force=True)
    monkeypatch.setattr(config.app_db, "database_url", database_url, raising=False)
    raw_user = {
        "id": 42,
        "username": "assistant-user",
        "is_active": True,
        "role": "viewer",
        "use_custom_permissions": True,
        "custom_permissions": ["chat.ai.sandbox", "chat.ai.websearch", "chat.ai.webfetch"],
        "auth_source": "local",
    }
    session_id = "assistant-auth-session"
    access_jwt = create_access_token({"sub": raw_user["username"], "user_id": raw_user["id"], "session_id": session_id})
    monkeypatch.setattr(auth_runtime_store_service, "is_jti_revoked", lambda jti, *, use_cache=True: False)
    monkeypatch.setattr(user_service, "get_by_id", lambda user_id: dict(raw_user) if int(user_id) == raw_user["id"] else None)
    monkeypatch.setattr(user_service, "get_by_username", lambda username: dict(raw_user))
    def active_session_for_user(sid, user_id, *, use_cache=True):
        return sid == session_id and int(user_id) == raw_user["id"]

    monkeypatch.setattr(session_service, "is_session_active_for_user", active_session_for_user)
    monkeypatch.setattr(session_service, "is_session_active", lambda sid, **kwargs: sid == session_id)
    monkeypatch.setattr(session_service, "touch_session_nowait", lambda sid: None)
    monkeypatch.setattr(trusted_device_service, "is_token_device_valid", lambda *, user_id, token_device_id: True)
    monkeypatch.setattr(deps, "with_owner_permissions", lambda permissions, user_id: list(permissions))
    monkeypatch.setenv("HUB_ASSISTANT_EXA_API_KEY", "test-exa-key")
    monkeypatch.setattr(assistant_websearch, "assistant_web_settings", lambda: _settings())
    monkeypatch.setattr(assistant_webconfig, "assistant_web_settings", lambda: _settings())
    monkeypatch.setattr(assistant_webaudit, "assistant_web_settings", lambda: _settings())

    app = FastAPI()
    app.include_router(assistant_router, prefix="/api/v1/assistant")
    app.include_router(websearch_router, prefix="/api/v1/assistant")
    app.include_router(webaudit_router, prefix="/api/v1/assistant")
    client = TestClient(app)
    grant_response = client.post(
        "/api/v1/assistant/grant",
        json={},
        headers={"Authorization": f"Bearer {access_jwt}"},
    )
    assert grant_response.status_code == 200
    return SimpleNamespace(app=app, client=client, grant=grant_response.json()["grant"])


def _headers(runtime):
    return {"Authorization": f"Bearer {runtime.grant}", "Content-Type": "application/json"}


def test_grant_profile_is_personalized_by_web_permissions(runtime, monkeypatch):
    response = runtime.client.get("/api/v1/assistant/grant/profile", headers=_headers(runtime))

    assert response.status_code == 200
    web = response.json()["web"]
    assert web["enabled"] is True
    assert web["search_configured"] is True
    assert web["websearch_enabled"] is True
    assert web["webfetch_enabled"] is True


def test_valid_exa_mcp_call_is_proxied_with_server_side_key(runtime, monkeypatch):
    seen = []

    def upstream(request):
        seen.append(request)
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"content": []}})

    transport = httpx.MockTransport(upstream)
    monkeypatch.setattr(
        assistant_websearch,
        "_create_client",
        lambda timeout: httpx.AsyncClient(transport=transport, timeout=timeout, trust_env=False, follow_redirects=False),
    )

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("latest .NET documentation"),
        headers=_headers(runtime),
    )

    assert response.status_code == 200
    assert response.json()["result"]["content"] == []
    assert len(seen) == 1
    assert seen[0].url.host == "mcp.exa.ai"
    assert seen[0].headers["x-api-key"] == "test-exa-key"
    assert not seen[0].url.query
    assert b"latest .NET documentation" in seen[0].content


def test_successful_exa_result_is_strictly_projected_to_text_content(runtime, monkeypatch):
    upstream_result = {
        "content": [
            {
                "type": "text",
                "text": "Safe public result",
                "annotations": {"provider": "metadata"},
                "credential_echo": "provider-controlled-metadata",
            }
        ],
        "providerDiagnostics": {"account": "private"},
        "cost": {"total": 1.23},
        "secret": "provider-controlled-value",
    }
    transport = httpx.MockTransport(lambda request: httpx.Response(
        200, json={"jsonrpc": "2.0", "id": 1, "result": upstream_result}
    ))
    monkeypatch.setattr(assistant_websearch, "_create_client", lambda timeout: httpx.AsyncClient(transport=transport))

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("latest .NET documentation"),
        headers=_headers(runtime),
    )

    assert response.status_code == 200
    assert response.json()["result"] == {"content": [{"type": "text", "text": "Safe public result"}]}
    assert "providerDiagnostics" not in response.text
    assert "credential_echo" not in response.text


@pytest.mark.parametrize("content", [
    [{"type": "image", "data": "provider-controlled"}],
    [{"type": "text", "text": "test exa key"}],
    [{"type": "text", "text": "x" * (64 * 1024 + 1)}],
    [{"type": "text", "text": "ok"}] * 33,
])
def test_invalid_exa_success_content_fails_closed(runtime, monkeypatch, content):
    transport = httpx.MockTransport(lambda request: httpx.Response(
        200, json={"jsonrpc": "2.0", "id": 1, "result": {"content": content}}
    ))
    monkeypatch.setattr(assistant_websearch, "_create_client", lambda timeout: httpx.AsyncClient(transport=transport))

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("latest .NET documentation"),
        headers=_headers(runtime),
    )

    assert response.status_code == 502
    assert response.json()["detail"] == "Invalid web search provider response"


@pytest.mark.parametrize("media_type", ["application/json", "text/event-stream"])
def test_mcp_tool_failure_remains_http_200_but_is_sanitized_and_audited(runtime, monkeypatch, media_type):
    marker = "provider-only diagnostic"
    body = json.dumps({
        "jsonrpc": "2.0", "id": 1,
        "result": {"isError": True, "content": [{"type": "text", "text": marker}]},
    })
    if media_type == "text/event-stream":
        body = f': ready\r\ndata: {body}\r\n\r\n'
    transport = httpx.MockTransport(lambda request: httpx.Response(
        200, content=body, headers={"content-type": media_type}
    ))
    monkeypatch.setattr(assistant_websearch, "_create_client", lambda timeout: httpx.AsyncClient(transport=transport))

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("latest .NET documentation"),
        headers=_headers(runtime),
    )

    assert response.status_code == 200
    assert marker not in response.text
    assert response.json()["result"]["isError"] is True
    stats = usage_statistics()
    assert stats["provider_errors"] == 1
    assert stats["failed_operations"] == 1
    assert stats["succeeded_operations"] == 0


def test_search_is_fail_closed_when_admin_disabled(runtime, monkeypatch):
    monkeypatch.setattr(assistant_websearch, "assistant_web_settings", lambda: _settings(enabled=False))
    disabled = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("documentation"),
        headers=_headers(runtime),
    )
    assert disabled.status_code == 403


def test_exa_mcp_call_is_fail_closed_without_server_key(runtime, monkeypatch):
    monkeypatch.delenv("HUB_ASSISTANT_EXA_API_KEY", raising=False)

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("documentation"),
        headers=_headers(runtime),
    )

    assert response.status_code == 503
    profile = runtime.client.get("/api/v1/assistant/grant/profile", headers=_headers(runtime))
    assert profile.status_code == 200
    assert profile.json()["web"]["search_configured"] is False


def test_invalid_key_provider_rejection_does_not_leak_secret_or_upstream_body(runtime, monkeypatch):
    secret = "not-a-real-provider-key"
    monkeypatch.setenv("HUB_ASSISTANT_EXA_API_KEY", secret)

    def upstream(request):
        assert request.headers["x-api-key"] == secret
        return httpx.Response(401, json={"error": f"bad key {secret}"})

    transport = httpx.MockTransport(upstream)
    monkeypatch.setattr(
        assistant_websearch,
        "_create_client",
        lambda timeout: httpx.AsyncClient(transport=transport, timeout=timeout, trust_env=False, follow_redirects=False),
    )

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("documentation"),
        headers=_headers(runtime),
    )

    assert response.status_code == 401
    assert response.content == b""
    assert secret.encode() not in response.content


def test_webfetch_policy_and_audit_do_not_require_exa_key(runtime, monkeypatch):
    monkeypatch.delenv("HUB_ASSISTANT_EXA_API_KEY", raising=False)

    policy = _webfetch_policy(runtime)
    assert policy.status_code == 200
    operation_id = policy.json()["operation_id"]

    audit = _webfetch_audit(runtime, operation_id)
    assert audit.status_code == 204


def test_provider_rate_limit_is_propagated_without_leaking_upstream_body(runtime, monkeypatch):
    def upstream(request):
        return httpx.Response(429, content=b"provider diagnostic details", headers={"retry-after": "17"})

    transport = httpx.MockTransport(upstream)
    monkeypatch.setattr(
        assistant_websearch,
        "_create_client",
        lambda timeout: httpx.AsyncClient(transport=transport, timeout=timeout, trust_env=False, follow_redirects=False),
    )

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("documentation"),
        headers=_headers(runtime),
    )

    assert response.status_code == 429
    assert response.headers["retry-after"] == "17"
    assert response.content == b""


def test_provider_timeout_is_audited_before_returning_error(runtime, monkeypatch):
    def upstream(request):
        raise httpx.ReadTimeout("private upstream detail", request=request)

    transport = httpx.MockTransport(upstream)
    monkeypatch.setattr(assistant_websearch, "_create_client", lambda timeout: httpx.AsyncClient(transport=transport))

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp", json=_tool_call("documentation"), headers=_headers(runtime)
    )
    assert response.status_code == 502
    assert response.json()["detail"] == "Web search provider timed out"
    assert usage_statistics()["provider_errors"] == 1


@pytest.mark.asyncio
async def test_disconnected_client_cancels_provider_and_records_terminal_result(runtime, monkeypatch):
    started = asyncio.Event()
    upstream_cancelled = asyncio.Event()

    async def upstream(request):
        started.set()
        try:
            await asyncio.Future()
        finally:
            upstream_cancelled.set()

    upstream_transport = httpx.MockTransport(upstream)
    monkeypatch.setattr(
        assistant_websearch, "_create_client", lambda timeout: httpx.AsyncClient(transport=upstream_transport)
    )

    async def app(scope, receive, send):
        # Preserve the final body frame expected by Starlette. Signal disconnect
        # only on the next receive, once the outbound call is in flight.
        body_complete = False

        async def downstream():
            nonlocal body_complete
            if body_complete:
                await started.wait()
                return {"type": "http.disconnect"}
            message = await receive()
            body_complete = not message.get("more_body", False)
            return message

        await runtime.app(scope, downstream, send)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture") as client:
        response = await asyncio.wait_for(client.post(
            "/api/v1/assistant/websearch/exa/mcp", json=_tool_call("documentation"), headers=_headers(runtime)
        ), timeout=5)
    assert response.status_code == 499
    assert upstream_cancelled.is_set()
    assert usage_statistics()["cancelled_operations"] == 1


def test_outage_blocks_new_operations_before_provider_contact(runtime, monkeypatch, tmp_path):
    unreachable = tmp_path / "missing-directory" / "unavailable.db"
    monkeypatch.setattr(config.app_db, "database_url", f"sqlite+pysqlite:///{unreachable.as_posix()}")
    monkeypatch.setattr(assistant_websearch, "_create_client", lambda timeout: pytest.fail("provider must not be contacted"))
    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp", json=_tool_call("documentation"), headers=_headers(runtime)
    )
    assert response.status_code == 503
    assert _webfetch_policy(runtime).status_code == 503


def test_webfetch_still_records_terminal_outcome_with_readable_audit_disabled(runtime, monkeypatch, caplog):
    monkeypatch.setattr(assistant_webaudit, "assistant_web_settings", lambda: _settings(audit_enabled=False))
    operation_id = _webfetch_policy(runtime).json()["operation_id"]
    with caplog.at_level("INFO", logger=assistant_webaudit.__name__):
        assert _webfetch_audit(runtime, operation_id, outcome="cancelled").status_code == 204
    assert usage_statistics()["cancelled_operations"] == 1
    assert not any(record.name == assistant_webaudit.__name__ for record in caplog.records)


@pytest.mark.skipif(
    os.getenv("HUB_RUN_EXA_LIVE_TESTS") != "1" or not os.getenv("HUB_ASSISTANT_EXA_LIVE_API_KEY"),
    reason="requires explicit opt-in external network test and a server-side Exa key",
)
def test_authenticated_exa_live_search_through_hub_proxy(runtime, monkeypatch):
    monkeypatch.setenv("HUB_ASSISTANT_EXA_API_KEY", os.environ["HUB_ASSISTANT_EXA_LIVE_API_KEY"])
    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("OpenCode documentation policies"),
        headers=_headers(runtime),
    )

    assert response.status_code == 200
    assert "event: message" in response.text
    assert "opencode.ai/docs/policies" in response.text


def test_user_without_websearch_permission_is_denied(runtime, monkeypatch):
    without_permission = {
        "id": 42,
        "username": "assistant-user",
        "is_active": True,
        "role": "viewer",
        "use_custom_permissions": True,
        "custom_permissions": ["chat.ai.sandbox"],
        "auth_source": "local",
    }
    monkeypatch.setattr(user_service, "get_by_id", lambda user_id: dict(without_permission))

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("documentation"),
        headers=_headers(runtime),
    )

    assert response.status_code == 403
    profile = runtime.client.get("/api/v1/assistant/grant/profile", headers=_headers(runtime))
    assert profile.status_code == 200
    assert profile.json()["web"]["websearch_enabled"] is False
    assert profile.json()["web"]["webfetch_enabled"] is False


@pytest.mark.parametrize("query", [
    "password=secret",
    "use token sk-testsecret123",
    "internal host printer.corp",
    "metadata 169.254.169.254",
    "server 10.10.4.12 inventory",
])
def test_sensitive_or_internal_query_is_blocked_before_upstream(runtime, monkeypatch, query):
    called = False

    def upstream(request):
        nonlocal called
        called = True
        return httpx.Response(200, json={})

    transport = httpx.MockTransport(upstream)
    monkeypatch.setattr(
        assistant_websearch,
        "_create_client",
        lambda timeout: httpx.AsyncClient(transport=transport, timeout=timeout, trust_env=False, follow_redirects=False),
    )

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call(query),
        headers=_headers(runtime),
    )

    assert response.status_code == 422
    assert called is False


def test_user_hourly_rate_limit_is_enforced(runtime, monkeypatch):
    def upstream(request):
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {"content": []}})

    transport = httpx.MockTransport(upstream)
    monkeypatch.setattr(
        assistant_websearch,
        "_create_client",
        lambda timeout: httpx.AsyncClient(transport=transport, timeout=timeout, trust_env=False, follow_redirects=False),
    )
    payload = _tool_call("documentation")
    assert runtime.client.post("/api/v1/assistant/websearch/exa/mcp", json=payload, headers=_headers(runtime)).status_code == 200
    assert runtime.client.post("/api/v1/assistant/websearch/exa/mcp", json=payload, headers=_headers(runtime)).status_code == 200
    assert runtime.client.post("/api/v1/assistant/websearch/exa/mcp", json=payload, headers=_headers(runtime)).status_code == 429


def test_upstream_response_size_is_capped(runtime, monkeypatch):
    monkeypatch.setattr(assistant_websearch, "assistant_web_settings", lambda: _settings(max_response_bytes=64 * 1024))

    def upstream(request):
        return httpx.Response(200, content=b"x" * (64 * 1024 + 1), headers={"content-type": "application/json"})

    transport = httpx.MockTransport(upstream)
    monkeypatch.setattr(
        assistant_websearch,
        "_create_client",
        lambda timeout: httpx.AsyncClient(transport=transport, timeout=timeout, trust_env=False, follow_redirects=False),
    )

    response = runtime.client.post(
        "/api/v1/assistant/websearch/exa/mcp",
        json=_tool_call("documentation"),
        headers=_headers(runtime),
    )

    assert response.status_code == 502

def test_webfetch_policy_accepts_authorized_user_and_replays_idempotently(runtime):
    response = _webfetch_policy(runtime)

    assert response.status_code == 200
    operation_id = response.json()["operation_id"]
    assert response.json()["replayed"] is False

    replay = _webfetch_policy(runtime)
    assert replay.status_code == 200
    assert replay.json()["operation_id"] == operation_id
    assert replay.json()["replayed"] is True


def test_webfetch_policy_quota_is_enforced_before_network(runtime):
    assert _webfetch_policy(runtime).status_code == 200
    assert _webfetch_policy(runtime, idempotency_key="per_" + "c" * 26).status_code == 200

    denied = _webfetch_policy(runtime, idempotency_key="per_" + "d" * 26)
    assert denied.status_code == 429
    assert "user_hourly" in denied.json()["detail"]


def test_webfetch_audit_requires_known_operation_and_is_idempotent(runtime):
    assert _webfetch_audit(runtime, "f" * 32).status_code == 404

    policy = _webfetch_policy(runtime)
    operation_id = policy.json()["operation_id"]
    assert _webfetch_audit(runtime, operation_id).status_code == 204
    assert _webfetch_audit(runtime, operation_id).status_code == 204


def test_webfetch_audit_rejects_conflicting_operation_evidence(runtime):
    policy = _webfetch_policy(runtime)
    operation_id = policy.json()["operation_id"]

    mismatch = _webfetch_audit(runtime, operation_id, url_sha256="c" * 64)
    assert mismatch.status_code == 409


def test_webfetch_terminal_outcome_survives_feature_disable_and_permission_revocation(runtime, monkeypatch):
    policy = _webfetch_policy(runtime)
    operation_id = policy.json()["operation_id"]
    monkeypatch.setattr(assistant_webaudit, "assistant_web_settings", lambda: _settings(enabled=False, webfetch_enabled=False))
    monkeypatch.setattr(
        user_service,
        "get_by_id",
        lambda user_id: {
            "id": 42,
            "username": "assistant-user",
            "is_active": True,
            "role": "viewer",
            "use_custom_permissions": True,
            "custom_permissions": ["chat.ai.sandbox"],
            "auth_source": "local",
        },
    )

    assert _webfetch_policy(runtime, idempotency_key="per_" + "d" * 26).status_code == 403
    assert _webfetch_audit(runtime, operation_id, outcome="cancelled").status_code == 204
    assert usage_statistics()["cancelled_operations"] == 1


def test_webfetch_audit_accepts_bounded_public_metadata(runtime):
    policy = _webfetch_policy(runtime, url_sha256="a" * 64)
    assert policy.status_code == 200

    response = _webfetch_audit(runtime, policy.json()["operation_id"], url_sha256="a" * 64, response_bytes=1024)
    assert response.status_code == 204


def test_webfetch_audit_rejects_internal_host(runtime):
    response = runtime.client.post(
        "/api/v1/assistant/webfetch/audit",
        json={
            "operation_id": "e" * 32,
            "host": "printer.corp",
            "url_sha256": "a" * 64,
            "outcome": "ok",
            "status": 200,
            "response_bytes": 1024,
        },
        headers=_headers(runtime),
    )

    assert response.status_code == 422


def test_grant_profile_serves_server_instructions_with_consistent_version(runtime):
    response = runtime.client.get("/api/v1/assistant/grant/profile", headers=_headers(runtime))

    assert response.status_code == 200
    instructions = response.json()["instructions"]
    markdown = instructions["markdown"]
    assert markdown.startswith("# HUB corporate assistant instructions")
    assert "For delivery alone, skip skills, OCR and document/page reads" in markdown
    assert "read every user attachment" not in markdown
    assert instructions["version"] == corporate_instructions_version(markdown)


def test_corporate_instructions_composition_structured_mail_only():
    with_mail = build_corporate_instructions(mail_enabled=True)
    without_mail = build_corporate_instructions(mail_enabled=False)

    assert "Новое письмо через HUB" in with_mail
    assert "Новое письмо через HUB" not in without_mail
    # The structured tool is the only taught path; the legacy text contract is gone.
    assert "hub_office_action_mail_send_draft" in with_mail
    assert "не вызывай инструмент черновика" not in with_mail
    assert "предварительный просмотр без Markdown" not in with_mail
