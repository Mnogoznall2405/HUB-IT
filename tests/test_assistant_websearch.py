from __future__ import annotations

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
    access_token = create_access_token({"sub": raw_user["username"], "user_id": raw_user["id"], "session_id": session_id})
    monkeypatch.setattr(auth_runtime_store_service, "is_jti_revoked", lambda jti: False)
    monkeypatch.setattr(user_service, "get_by_id", lambda user_id: dict(raw_user) if int(user_id) == raw_user["id"] else None)
    monkeypatch.setattr(user_service, "get_by_username", lambda username: dict(raw_user))
    monkeypatch.setattr(session_service, "is_session_active_for_user", lambda sid, user_id: sid == session_id)
    monkeypatch.setattr(session_service, "is_session_active", lambda sid: True)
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
        json={"binding_id": "desktop-binding-1"},
        headers={"Authorization": f"Bearer {access_token}"},
    )
    assert grant_response.status_code == 200
    return SimpleNamespace(client=client, grant=grant_response.json()["grant"])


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
    secret = "invalid-live-key-shape-00000000"
    monkeypatch.setenv("HUB_ASSISTANT_EXA_API_KEY", secret)

    def upstream(request):
        assert request.headers["x-api-key"] == secret
        return httpx.Response(401, content=b'{"error":"bad key invalid-live-key-shape-00000000"}')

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
