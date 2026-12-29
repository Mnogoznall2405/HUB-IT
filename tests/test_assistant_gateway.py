from __future__ import annotations

import asyncio
import base64
import json
import os
import sys
import threading
from functools import partial
import runpy

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
import httpx
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from openai import OpenAI


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("ENVIRONMENT", "development")

import backend.api.deps as deps  # noqa: E402
from backend.assistant_gateway import grants  # noqa: E402
from backend.assistant_gateway.grants import issue_assistant_grant  # noqa: E402
from backend.assistant_gateway.router import router as assistant_router  # noqa: E402
import backend.assistant_gateway.router as assistant_gateway  # noqa: E402
from backend.services.app_settings_service import app_settings_service  # noqa: E402
from backend.services.auth_runtime_store_service import auth_runtime_store_service  # noqa: E402
from backend.services.session_service import session_service  # noqa: E402
from backend.services.trusted_device_service import trusted_device_service  # noqa: E402
from backend.services.user_service import user_service  # noqa: E402
from backend.utils.security import create_access_token  # noqa: E402
from backend.appdb.db import app_session  # noqa: E402
from backend.appdb.models import AppAssistantTurn  # noqa: E402
from backend.assistant_gateway import history as assistant_history  # noqa: E402
from sqlalchemy import select as sa_select, update as sa_update  # noqa: E402
from shared.llm.openai_gateway import MAX_GATEWAY_MULTIMODAL_INPUT_BYTES  # noqa: E402


@pytest.fixture
def assistant_runtime(monkeypatch):
    raw_user = {
        "id": 42,
        "username": "assistant-user",
        "full_name": "Ассистент Тестовый",
        "department": "ИТ-отдел",
        "job_title": "Системный администратор",
        "is_active": True,
        "role": "viewer",
        "use_custom_permissions": True,
        "custom_permissions": ["chat.ai.sandbox"],
        "auth_source": "local",
    }
    auth_runtime_store_service.delete("rate_limit", f"assistant_llm_completion:{raw_user['id']}")
    state = {"session_active": True}
    session_id = "assistant-auth-session"
    active_sessions = {session_id}
    access_jwt = create_access_token(
        {"sub": raw_user["username"], "user_id": raw_user["id"], "session_id": session_id}
    )

    monkeypatch.setattr(auth_runtime_store_service, "is_jti_revoked", lambda jti, *, use_cache=True: False)
    monkeypatch.setattr(
        user_service,
        "get_by_id",
        lambda user_id: dict(raw_user) if int(user_id) == raw_user["id"] else None,
    )
    monkeypatch.setattr(
        user_service,
        "get_by_username",
        lambda username: dict(raw_user) if str(username) == raw_user["username"] else None,
    )
    monkeypatch.setattr(
        session_service,
        "is_session_active_for_user",
        lambda sid, user_id, **kwargs: bool(state["session_active"]) and sid in active_sessions and int(user_id) == raw_user["id"],
    )
    monkeypatch.setattr(session_service, "is_session_active", lambda sid, **kwargs: state["session_active"] and sid in active_sessions)
    monkeypatch.setattr(assistant_gateway.session_auth_context_service, "delete_session_context", lambda sid: None)
    monkeypatch.setattr(session_service, "touch_session_nowait", lambda sid: None)
    monkeypatch.setattr(
        trusted_device_service,
        "is_token_device_valid",
        lambda *, user_id, token_device_id: True,
    )
    monkeypatch.setattr(deps, "with_owner_permissions", lambda permissions, user_id: list(permissions))

    app = FastAPI()
    app.include_router(assistant_router, prefix="/api/v1/assistant")
    return SimpleNamespace(
        app=app,
        client=TestClient(app),
        raw_user=raw_user,
        state=state,
        active_sessions=active_sessions,
        session_id=session_id,
        access_jwt=access_jwt,
    )


def _user_headers(runtime) -> dict[str, str]:
    return {"Authorization": f"Bearer {runtime.access_jwt}"}


def _grant_headers(runtime) -> dict[str, str]:
    # Independent gateway cases share one synthetic user; do not let the
    # intentional production grant minute budget leak across test boundaries.
    auth_runtime_store_service.delete("rate_limit", f"assistant_grant:{int(runtime.raw_user['id'])}")
    response = runtime.client.post(
        "/api/v1/assistant/grant",
        json={},
        headers=_user_headers(runtime),
    )
    assert response.status_code == 200
    return {"Authorization": f"Bearer {response.json()['grant']}"}


def _chat_payload(**overrides):
    payload = {
        "model": "auto",
        "messages": [{"role": "user", "content": "check"}],
        "stream": True,
    }
    payload.update(overrides)
    return payload


def test_grant_issue_is_rate_limited_per_user(assistant_runtime, monkeypatch) -> None:
    monkeypatch.setattr(assistant_gateway, "ASSISTANT_GRANTS_PER_MINUTE", 2)
    assistant_runtime.raw_user["id"] = 420000001
    access_jwt = create_access_token(
        {
            "sub": assistant_runtime.raw_user["username"],
            "user_id": assistant_runtime.raw_user["id"],
            "session_id": assistant_runtime.session_id,
        }
    )
    headers = {"Authorization": f"Bearer {access_jwt}"}

    first = assistant_runtime.client.post("/api/v1/assistant/grant", json={}, headers=headers)
    second = assistant_runtime.client.post("/api/v1/assistant/grant", json={}, headers=headers)
    third = assistant_runtime.client.post("/api/v1/assistant/grant", json={}, headers=headers)

    assert first.status_code == 200
    assert second.status_code == 200
    assert third.status_code == 429


async def test_bounded_gateway_body_read_times_out_a_stalled_stream() -> None:
    class StalledRequest:
        headers = {}

        async def stream(self):
            yield b"{}"
            await asyncio.sleep(1)
            yield b"late"

    with pytest.raises(HTTPException) as excinfo:
        await assistant_gateway._read_bounded_request_body(StalledRequest(), 1024, idle_timeout_sec=0.01)

    assert excinfo.value.status_code == 408


def test_grant_issue_requires_sandbox_permission(assistant_runtime) -> None:
    assistant_runtime.raw_user["custom_permissions"] = []

    response = assistant_runtime.client.post(
        "/api/v1/assistant/grant",
        json={"binding_id": None},
        headers=_user_headers(assistant_runtime),
    )

    assert response.status_code == 403


def test_admin_custom_permissions_control_grant_issue(assistant_runtime, monkeypatch) -> None:
    monkeypatch.setattr(app_settings_service, "is_admin_login_ip_allowed", lambda ip: True)
    assistant_runtime.raw_user["role"] = "admin"
    assistant_runtime.raw_user["use_custom_permissions"] = True
    assistant_runtime.raw_user["custom_permissions"] = ["chat.ai.use"]
    denied = assistant_runtime.client.post(
        "/api/v1/assistant/grant",
        json={},
        headers=_user_headers(assistant_runtime),
    )
    assert denied.status_code == 403

    assistant_runtime.raw_user["custom_permissions"] = ["chat.ai.use", "chat.ai.sandbox"]
    allowed = assistant_runtime.client.post(
        "/api/v1/assistant/grant",
        json={},
        headers=_user_headers(assistant_runtime),
    )
    assert allowed.status_code == 200


def test_grant_issue_roundtrip_contains_session_binding_and_profile(assistant_runtime) -> None:
    response = assistant_runtime.client.post(
        "/api/v1/assistant/grant",
        json={},
        headers=_user_headers(assistant_runtime),
    )

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    payload = response.json()
    assert payload["grant"].startswith("hubag1.")
    assert payload["expires_at"].endswith("Z")
    assert payload["profile"]["provider_id"] == "hub"
    assert payload["employee"] == {
        "username": "assistant-user",
        "display_name": "Ассистент Тестовый",
        "position": "Системный администратор",
        "department": "ИТ-отдел",
    }
    verified = assistant_gateway.verify_assistant_grant(payload["grant"])
    assert verified.user_id == assistant_runtime.raw_user["id"]
    assert verified.session_id == assistant_runtime.session_id
    assert verified.session_generation == payload["session_generation"]
    assert verified.session_generation > 0
    assert verified.binding_id == f"u{verified.user_id}:g{verified.session_generation}"
    assert payload["binding_id"] == verified.binding_id


def test_session_binding_is_server_attested_and_client_binding_cannot_be_forged(assistant_runtime) -> None:
    path = "/api/v1/assistant/session-binding"
    assert assistant_runtime.client.get(path).status_code == 401
    response = assistant_runtime.client.get(path, headers=_user_headers(assistant_runtime))

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    payload = response.json()
    assert payload["hubUserId"] == assistant_runtime.raw_user["id"]
    assert 0 < payload["sessionGeneration"] < 2**48
    assert payload["bindingId"] == f"u{payload['hubUserId']}:g{payload['sessionGeneration']}"
    for generation in (0, payload["sessionGeneration"] + 1):
        response = assistant_runtime.client.post(
            "/api/v1/assistant/grant",
            json={"binding_id": f"u{payload['hubUserId']}:g{generation}"},
            headers=_user_headers(assistant_runtime),
        )
        assert response.status_code == 409

    assistant_runtime.raw_user["custom_permissions"] = []
    assert assistant_runtime.client.get(path, headers=_user_headers(assistant_runtime)).status_code == 403


def test_same_user_new_session_cannot_reissue_a_grant_for_previous_binding(assistant_runtime) -> None:
    runtime = assistant_runtime
    binding_path = "/api/v1/assistant/session-binding"
    verified = runtime.client.get(binding_path, headers=_user_headers(runtime)).json()
    previous = _grant_headers(runtime)
    new_session_id = "next-assistant-auth-session"
    runtime.active_sessions.add(new_session_id)
    new_session_jwt = create_access_token(
        {"sub": runtime.raw_user["username"], "user_id": runtime.raw_user["id"], "session_id": new_session_id}
    )
    headers = {"Authorization": f"Bearer {new_session_jwt}"}
    next_binding = runtime.client.get(binding_path, headers=headers).json()
    assert next_binding["hubUserId"] == verified["hubUserId"]
    assert next_binding["sessionGeneration"] != verified["sessionGeneration"]
    assert runtime.client.post(
        "/api/v1/assistant/grant", json={"binding_id": verified["bindingId"]}, headers=headers
    ).status_code == 409
    issued = runtime.client.post(
        "/api/v1/assistant/grant", json={"binding_id": next_binding["bindingId"]}, headers=headers
    )
    assert issued.status_code == 200
    assert issued.json()["session_generation"] == next_binding["sessionGeneration"]
    runtime.active_sessions.remove(runtime.session_id)
    assert runtime.client.get("/api/v1/assistant/grant/binding", headers=previous).status_code == 401


def test_grant_binding_returns_verified_subject_and_rejects_invalid_token(assistant_runtime) -> None:
    response = assistant_runtime.client.post(
        "/api/v1/assistant/grant",
        json={},
        headers=_user_headers(assistant_runtime),
    )
    assert response.status_code == 200
    grant = response.json()["grant"]
    path = "/api/v1/assistant/grant/binding"
    verified = assistant_runtime.client.get(path, headers={"Authorization": f"Bearer {grant}"})
    assert verified.status_code == 200
    assert verified.headers["cache-control"] == "no-store"
    assert verified.json() == {
        "user_id": assistant_runtime.raw_user["id"],
        "binding_id": response.json()["binding_id"],
        "session_generation": response.json()["session_generation"],
    }
    assert assistant_runtime.client.get(path, headers={"Authorization": "Bearer invalid"}).status_code == 401


def test_grant_revoke_invalidates_that_grant_without_revoking_session(assistant_runtime, monkeypatch) -> None:
    revoked = []
    monkeypatch.setattr(
        auth_runtime_store_service,
        "revoke_jti",
        lambda jti, ttl_seconds: revoked.append((jti, ttl_seconds)),
    )
    monkeypatch.setattr(
        auth_runtime_store_service,
        "is_jti_revoked",
        lambda jti, *, use_cache=True: any(item[0] == jti for item in revoked),
    )
    headers = _grant_headers(assistant_runtime)
    grant = headers["Authorization"].split(" ", 1)[1]
    claims = assistant_gateway.verify_assistant_grant(grant)

    response = assistant_runtime.client.post("/api/v1/assistant/grant/revoke", headers=headers)
    assert response.status_code == 200
    assert response.json()["revoked"] is True
    assert revoked and revoked[0][0] == claims.jti

    replay = assistant_runtime.client.get("/api/v1/assistant/grant/binding", headers=headers)
    assert replay.status_code == 401


def test_tampered_grant_signature_is_rejected(assistant_runtime) -> None:
    grant = _grant_headers(assistant_runtime)["Authorization"].split(" ", 1)[1]
    parts = grant.split(".")
    parts[2] = ("A" if parts[2][0] != "A" else "B") + parts[2][1:]

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(),
        headers={"Authorization": "Bearer " + ".".join(parts)},
    )

    assert response.status_code == 401


@pytest.mark.parametrize("change", ["unsigned_generation", "inconsistent_binding", "missing_generation"])
def test_grant_binding_requires_attested_and_consistent_claims(assistant_runtime, change) -> None:
    prefix, payload, signature = _grant_headers(assistant_runtime)["Authorization"].split(" ", 1)[1].split(".")
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    if change == "unsigned_generation":
        claims["sg"] += 1
    elif change == "inconsistent_binding":
        claims["bid"] = f"u{claims['sub']}:g0"
    else:
        del claims["sg"]
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    signing_input = f"{prefix}.{payload}"
    if change != "unsigned_generation":
        signature = grants._signature(signing_input)
    response = assistant_runtime.client.get(
        "/api/v1/assistant/grant/binding", headers={"Authorization": f"Bearer {signing_input}.{signature}"}
    )
    assert response.status_code == 401


def test_expired_grant_is_rejected(assistant_runtime) -> None:
    expired_grant, _ = issue_assistant_grant(
        user_id=assistant_runtime.raw_user["id"],
        session_id=assistant_runtime.session_id,
        now=datetime.now(timezone.utc) - timedelta(hours=2),
    )

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(),
        headers={"Authorization": f"Bearer {expired_grant}"},
    )

    assert response.status_code == 401


def test_grant_auth_requires_fresh_session_check(assistant_runtime, monkeypatch) -> None:
    """Assistant grants must not inherit the ordinary portal positive session cache."""
    calls = []

    def spy_session_active_for_user(sid, user_id, **kwargs):
        calls.append(kwargs)
        return sid == assistant_runtime.session_id and int(user_id) == assistant_runtime.raw_user["id"]

    monkeypatch.setattr(session_service, "is_session_active_for_user", spy_session_active_for_user)
    headers = _grant_headers(assistant_runtime)
    calls.clear()  # grant issuance also exercises ordinary session auth; isolate grant use below
    response = assistant_runtime.client.get("/api/v1/assistant/grant/binding", headers=headers)

    assert response.status_code == 200
    assert calls and all(call.get("use_cache") is False for call in calls)


@pytest.mark.parametrize(("method", "path", "kwargs"), [
    ("GET", "/session-binding", {}),
    ("POST", "/grant", {"json": {}}),
])
def test_assistant_session_endpoints_reject_stale_auth_cache(assistant_runtime, monkeypatch, method, path, kwargs):
    monkeypatch.setattr(session_service, "is_session_active_for_user", lambda sid, user_id, **options: options.get("use_cache", True))
    response = assistant_runtime.client.request(method, "/api/v1/assistant" + path, headers=_user_headers(assistant_runtime), **kwargs)
    assert response.status_code == 401


def test_revoked_auth_session_invalidates_grant(assistant_runtime) -> None:
    headers = _grant_headers(assistant_runtime)
    assistant_runtime.state["session_active"] = False

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(),
        headers=headers,
    )

    assert response.status_code == 401


def test_revoked_sandbox_permission_invalidates_grant(assistant_runtime) -> None:
    headers = _grant_headers(assistant_runtime)
    assistant_runtime.raw_user["custom_permissions"] = []

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(),
        headers=headers,
    )

    assert response.status_code == 403


def test_user_jwt_is_rejected_on_llm_and_grant_is_rejected_on_user_endpoints(assistant_runtime) -> None:
    user_jwt_response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(),
        headers=_user_headers(assistant_runtime),
    )
    grant_headers = _grant_headers(assistant_runtime)
    grant_response = assistant_runtime.client.post(
        "/api/v1/assistant/grant",
        json={"binding_id": None},
        headers=grant_headers,
    )
    profile_response = assistant_runtime.client.get("/api/v1/assistant/profile", headers=grant_headers)

    assert user_jwt_response.status_code == 401
    assert grant_response.status_code == 401
    assert profile_response.status_code == 401


def test_unknown_or_prefixed_model_alias_is_rejected(assistant_runtime) -> None:
    for alias in ("unknown", "hub/auto"):
        response = assistant_runtime.client.post(
            "/api/v1/assistant/llm/v1/chat/completions",
            json=_chat_payload(model=alias),
            headers=_grant_headers(assistant_runtime),
        )
        assert response.status_code == 422


def test_oversize_gateway_body_is_rejected(assistant_runtime, monkeypatch) -> None:
    # Keep the payload small while exercising the same budget comparison: with the
    # production-scale 32 MiB constants this boundary otherwise requires a huge body.
    monkeypatch.setattr(assistant_gateway, "MAX_GATEWAY_INPUT_BYTES", 1024)
    monkeypatch.setattr(assistant_gateway, "MAX_GATEWAY_MULTIMODAL_INPUT_BYTES", 1024)
    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        content=b"x" * 1025,
        headers={**_grant_headers(assistant_runtime), "Content-Type": "application/json"},
    )

    assert response.status_code == 413


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(("model", "uses_max"), [
    ("deepseek-v4.1-flash", True),
    ("deepseek/deepseek-v4.1-flash", True),
    ("provider/other-model", False),
])
def test_deepseek_max_reasoning_reaches_provider(assistant_runtime, monkeypatch, stream, model, uses_max):
    requests = []

    def provider(request):
        requests.append(json.loads(request.content))
        completion = {
            "id": "completion-test",
            "created": 1,
            "model": model,
            "object": "chat.completion.chunk" if stream else "chat.completion",
            "choices": [{
                "index": 0,
                "finish_reason": "stop",
                "delta" if stream else "message": {"role": "assistant", "content": "ok"},
            }],
        }
        if stream:
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"},
                                  text=f"data: {json.dumps(completion)}\n\ndata: [DONE]\n\n")
        return httpx.Response(200, json=completion)

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", model)
    monkeypatch.setenv("HUB_ASSISTANT_MAX_OUTPUT_TOKENS", "8000")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "_resolve_base_url", lambda: "https://provider.example/v1")
    with OpenAI(base_url="https://provider.example/v1", api_key="test-key",
                http_client=httpx.Client(transport=httpx.MockTransport(provider))) as upstream:
        monkeypatch.setattr(assistant_gateway.openrouter_client, "_build_client", lambda **_: upstream)
        response = assistant_runtime.client.post(
            "/api/v1/assistant/llm/v1/chat/completions",
            json=_chat_payload(stream=stream, max_tokens=9000),
            headers=_grant_headers(assistant_runtime),
        )

    assert response.status_code == 200
    assert len(requests) == 1
    assert requests[0]["model"] == model
    assert requests[0]["max_tokens"] == 8000
    if uses_max:
        assert requests[0]["reasoning_effort"] == "max"
    else:
        assert "reasoning_effort" not in requests[0]


@pytest.mark.parametrize("text", [
    "Покажи мою технику",
    "Покажи, пожалуйста, мою технику",
    "Какая техника за мной числится? Поставь задачу инженеру.",
    "Какой отдел у Петрова Дмитрия?",
    "В каком кабинете сидит Иванов и кто его начальник?",
    "Где он?",
    "В каком кабинете сидит Иванов?\nПрикреплён файл: input/note.txt",
])
def test_completion_preserves_offered_tools_regardless_of_phrasing(assistant_runtime, monkeypatch, text):
    selected = []

    def stream(**kwargs):
        selected.append([tool["function"]["name"] for tool in kwargs["tools"]])
        yield {"id": "reply", "choices": [{"delta": {"content": "ok"}}]}

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/real-auto")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream)
    names = ["question", "hub_hub_directory_people_search", "hub_hub_me_equipment",
             "hub_hub_office_mail_contacts_resolve", "hub_hub_chat_users_search",
             "hub_hub_itinvent_equipment_get_card", "hub_hub_itinvent_equipment_search",
             "hub_hub_mfu_device_status",
             "hub_hub_office_mail_search", "hub_hub_office_mail_get_message", "docs_create_docx",
             "docs_create_xlsx",
             "hub_hub_office_action_task_create_draft"]
    tools = [{"type": "function", "function": {"name": name, "parameters": {"type": "object"}}} for name in names]
    request = {"role": "user", "content": text}
    previous = [{"role": "user", "content": "Найди задачу"}, {"role": "assistant", "content": "Какую?"}]
    other_tool = [
        {"role": "assistant", "content": "", "tool_calls": [{
            "id": "call_1", "type": "function", "function": {"name": "docs_create_docx", "arguments": "{}"},
        }]},
        {"role": "tool", "tool_call_id": "call_1", "content": "ok"},
    ]
    # Tool exposure no longer depends on the wording of the request: the employee's
    # client decides which tools to offer and the gateway forwards them unmodified.
    for messages, offered, choice, wanted in [
        ([request], tools, "auto", names),
        (previous + [request], tools, "auto", names),
        ([request, *other_tool], tools, "auto", names),
        ([request], tools, {"type": "function", "function": {"name": "docs_create_docx"}}, names),
        ([request], tools, "required", names),
        ([request], [tools[0], tools[-1]], "auto", [names[0], names[-1]]),
    ]:
        response = assistant_runtime.client.post(
            "/api/v1/assistant/llm/v1/chat/completions",
            json=_chat_payload(messages=messages, tools=offered, tool_choice=choice),
            headers=_grant_headers(assistant_runtime),
        )
        assert response.status_code == 200
        assert selected[-1] == wanted


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("reason", ["repetition", "length", "content_filter", "stop"])
def test_failed_completion_discards_all_tools(assistant_runtime, monkeypatch, stream, reason):
    complete = {"index": 0, "id": "call_0", "type": "function",
                "function": {"name": "docs_create_xlsx", "arguments": "{}"}}
    call = {"index": 1, "id": "call_1", "type": "function",
            "function": {"name": "docs_convert_document", "arguments": '{"path":"input/bbbb'}}
    def provider(**kwargs):
        if not stream:
            return {"choices": [{"message": {"tool_calls": [complete, call]}, "finish_reason": reason}]}
        return iter([
            {"choices": [{"delta": {"tool_calls": [complete, call]}}]},
            {"choices": [{"delta": {}, "finish_reason": reason}]},
        ])

    method = "stream_chat_completion" if stream else "complete_chat_completion"
    monkeypatch.setattr(assistant_gateway.openrouter_client, method, provider)
    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(stream=stream), headers=_grant_headers(assistant_runtime),
    )
    assert response.status_code == (200 if stream else 422)
    assert "input/bbbb" not in response.text and "tool_calls" not in response.text
    assert "docs_create_xlsx" not in response.text
    if reason == "repetition":
        assert "повтор" in response.text
    if stream:
        assert response.text.endswith("data: [DONE]\n\n")


def test_complete_streamed_tool_keeps_all_arguments(assistant_runtime, monkeypatch):
    def provider(**kwargs):
        for part in ('{"column":', '3}'):
            yield {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": part}}]}}]}
        yield {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}

    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", provider)
    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions", json=_chat_payload(), headers=_grant_headers(assistant_runtime),
    )
    chunks = [json.loads(line[6:])["choices"][0] for line in response.text.splitlines() if line.startswith("data: {")]
    args = "".join(c["delta"]["tool_calls"][0]["function"]["arguments"] for c in chunks[:-1])
    assert json.loads(args) == {"column": 3} and chunks[-1]["finish_reason"] == "tool_calls"


def test_streaming_completion_uses_server_model_and_rewrites_chunks_to_bare_alias(
    assistant_runtime,
    monkeypatch,
) -> None:
    calls: dict[str, object] = {}

    def stream_chat_completion(**kwargs):
        calls.update(kwargs)
        yield {
            "id": "chunk-1",
            "model": "provider/real-auto",
            "provider": "openrouter",
            "choices": [{"delta": {"content": "ok"}}],
        }
        yield {
            "id": "chunk-2",
            "model": "provider/real-auto",
            "choices": [],
            "usage": {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4},
        }

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/real-auto")
    monkeypatch.setenv("HUB_ASSISTANT_MAX_OUTPUT_TOKENS", "8000")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(model="auto", max_tokens=9000, max_completion_tokens=32000),
        headers=_grant_headers(assistant_runtime),
    )

    assert response.status_code == 200
    assert response.text.endswith("data: [DONE]\n\n")
    assert '"model":"auto"' in response.text
    assert "provider/real-auto" not in response.text
    assert "\"provider\"" not in response.text
    assert calls["model"] == "provider/real-auto"
    assert calls["purpose"] == "chat"
    assert calls["max_tokens"] == 8000


@pytest.mark.parametrize("count", [257, 4096, 4097])
def test_opencode_long_session_preserves_tool_history_or_signals_overflow(
    assistant_runtime, monkeypatch, count,
) -> None:
    forwarded = []

    def stream_chat_completion(**kwargs):
        forwarded.append(kwargs["messages"])
        yield {"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/real-auto")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)
    history = [{"role": "system", "content": "initial"}] if count % 2 == 0 else []
    for i in range((count - 3) // 2):
        history.extend([{"role": "user", "content": str(i)}, {"role": "assistant", "content": "ok"}])
    history.extend([
        {"role": "assistant", "tool_calls": [
            {"id": "call_1", "type": "function", "function": {"name": "lookup", "arguments": "{}"}},
        ]},
        {"role": "tool", "tool_call_id": "call_1", "content": "found"},
        {"role": "user", "content": [{"type": "text", "text": "a" * 131072}] if count == 257 else "continue"},
    ])
    assert len(history) == count
    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(model="auto", messages=history),
        headers=_grant_headers(assistant_runtime),
    )
    if count > 4096:
        assert response.status_code == 400
        assert response.json()["error"]["code"] == "context_length_exceeded"
        assert not forwarded
    else:
        assert response.status_code == 200
        assert response.text.endswith("data: [DONE]\n\n")
        assert forwarded == [history]


def test_streaming_completion_accepts_replayed_assistant_reasoning_fields(
    assistant_runtime,
    monkeypatch,
) -> None:
    """B-11 regression: stock OpenCode replays scalar reasoning on assistant history."""
    calls: dict[str, object] = {}

    def stream_chat_completion(**kwargs):
        calls.update(kwargs)
        yield {
            "id": "chunk-1",
            "model": "provider/real-auto",
            "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 8, "completion_tokens": 1, "total_tokens": 9},
        }

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/real-auto")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)
    replayed_messages = [
        {"role": "user", "content": "first: reply one"},
        {"role": "assistant", "content": "one", "reasoning": "brief reasoning"},
        {"role": "user", "content": "second: reply two"},
        {"role": "assistant", "content": "two", "reasoning": "brief reasoning"},
        {"role": "user", "content": "third: reply three"},
    ]

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(model="auto", messages=replayed_messages),
        headers=_grant_headers(assistant_runtime),
    )

    assert response.status_code == 200
    assert response.text.endswith("data: [DONE]\n\n")
    forwarded = calls["messages"]
    assert forwarded[1] == {"role": "assistant", "content": "one", "reasoning": "brief reasoning"}
    assert forwarded[3] == {"role": "assistant", "content": "two", "reasoning": "brief reasoning"}


def test_replayed_assistant_unknown_non_reasoning_extra_key_is_dropped_not_forwarded(assistant_runtime, monkeypatch) -> None:
    upstream_calls: list[dict[str, object]] = []

    def stream_chat_completion(**kwargs):
        upstream_calls.append(kwargs)
        yield {"choices": [{"delta": {"content": "unreachable"}, "finish_reason": "stop"}]}

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/real-auto")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)
    replayed_messages = [
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "one", "reasoning": "brief reasoning", "citations": []},
        {"role": "user", "content": "second"},
    ]

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(model="auto", messages=replayed_messages),
        headers=_grant_headers(assistant_runtime),
    )

    assert response.status_code == 200
    assert len(upstream_calls) == 1
    forwarded = upstream_calls[0]["messages"]
    assert all("citations" not in message for message in forwarded)
    assert any(message.get("reasoning") == "brief reasoning" for message in forwarded)


async def test_streaming_response_headers_do_not_wait_for_first_model_token(assistant_runtime, monkeypatch) -> None:
    """B-09 regression: slow/reasoning TTFT must not look like a downstream header timeout."""
    first_chunk_event = threading.Event()

    def stream_chat_completion(**kwargs):
        if not first_chunk_event.wait(10):
            raise TimeoutError("test token release did not happen")
        yield {
            "id": "chunk-1",
            "model": "provider/real-auto",
            "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4},
        }

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/real-auto")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)
    authorization = _grant_headers(assistant_runtime)["Authorization"]
    payload = json.dumps(_chat_payload(model="auto")).encode("utf-8")
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/v1/assistant/llm/v1/chat/completions",
        "raw_path": b"/api/v1/assistant/llm/v1/chat/completions",
        "query_string": b"",
        "root_path": "",
        "headers": [
            (b"host", b"testserver"),
            (b"authorization", authorization.encode("latin-1")),
            (b"content-type", b"application/json"),
            (b"content-length", str(len(payload)).encode("ascii")),
        ],
        "client": ("testclient", 50000),
        "server": ("testserver", 80),
        "state": {},
    }
    request_sent = False

    async def receive():
        nonlocal request_sent
        if request_sent:
            return {"type": "http.request", "body": b"", "more_body": False}
        request_sent = True
        return {"type": "http.request", "body": payload, "more_body": False}

    response_started = asyncio.Event()
    messages = []

    async def send(message):
        messages.append(message)
        if message["type"] == "http.response.start":
            response_started.set()

    started = time.monotonic()
    application = asyncio.create_task(assistant_runtime.app(scope, receive, send))
    try:
        await asyncio.wait_for(response_started.wait(), timeout=1.0)
        opened_after = time.monotonic() - started
        first_chunk_event.set()
        await asyncio.wait_for(application, timeout=3.0)
    finally:
        first_chunk_event.set()
        if not application.done():
            application.cancel()

    start_message = next(item for item in messages if item["type"] == "http.response.start")
    body = b"".join(item.get("body", b"") for item in messages if item["type"] == "http.response.body")
    assert start_message["status"] == 200
    assert opened_after < 1.0
    assert b"ok" in body
    assert body.endswith(b"data: [DONE]\n\n")


@pytest.mark.parametrize("spec_version", ["2.3", "2.4"])
async def test_streaming_disconnect_closes_a_blocked_upstream_provider_stream(assistant_runtime, monkeypatch, spec_version) -> None:
    """Regression: downstream cancellation must close upstream even while a worker thread is blocked in next()."""
    closed = threading.Event()
    release = threading.Event()
    upstream_blocked = asyncio.Event()
    disconnect = asyncio.Event()
    loop = asyncio.get_running_loop()

    class BlockingCloseableStream:
        def __iter__(self):
            yield {
                "id": "chunk-1",
                "model": "provider/real-auto",
                "choices": [{"delta": {"content": "first"}, "finish_reason": None}],
            }
            loop.call_soon_threadsafe(upstream_blocked.set)
            if not release.wait(5):
                raise TimeoutError("test upstream close did not release the blocked iterator")
            yield {
                "id": "chunk-2",
                "model": "provider/real-auto",
                "choices": [{"delta": {"content": "late"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            }

        def close(self):
            closed.set()
            release.set()

    def stream_chat_completion(**kwargs):
        return BlockingCloseableStream()

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/real-auto")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)
    authorization = _grant_headers(assistant_runtime)["Authorization"]
    payload = json.dumps(_chat_payload(model="auto")).encode("utf-8")
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": spec_version},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/v1/assistant/llm/v1/chat/completions",
        "raw_path": b"/api/v1/assistant/llm/v1/chat/completions",
        "query_string": b"",
        "root_path": "",
        "headers": [
            (b"host", b"testserver"),
            (b"authorization", authorization.encode("latin-1")),
            (b"content-type", b"application/json"),
            (b"content-length", str(len(payload)).encode("ascii")),
        ],
        "client": ("testclient", 50000),
        "server": ("testserver", 80),
        "state": {},
    }
    request_sent = False

    async def receive():
        nonlocal request_sent
        if request_sent:
            await disconnect.wait()
            return {"type": "http.disconnect"}
        request_sent = True
        return {"type": "http.request", "body": payload, "more_body": False}

    async def send(message):
        pass

    application = asyncio.create_task(assistant_runtime.app(scope, receive, send))
    try:
        await asyncio.wait_for(upstream_blocked.wait(), timeout=2.0)
        if spec_version == "2.3":
            disconnect.set()
            await asyncio.wait_for(application, timeout=2.0)
        else:
            application.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(application, timeout=2.0)
        assert closed.is_set()
        assert auth_runtime_store_service.get_text(
            assistant_gateway.ASSISTANT_LLM_UPSTREAM_SLOT_NAMESPACE,
            f"{assistant_runtime.raw_user['id']}:0",
        ) is None
    finally:
        release.set()
        if not application.done():
            application.cancel()


def test_non_streaming_completion_returns_json_with_bare_alias(assistant_runtime, monkeypatch) -> None:
    calls: dict[str, object] = {}

    def complete_chat_completion(**kwargs):
        calls.update(kwargs)
        return {
            "id": "completion-1",
            "model": "provider/real-fast",
            "provider": "openrouter",
            "choices": [{"message": {"role": "assistant", "content": "title"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
        }

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_FAST", "provider/real-fast")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion", complete_chat_completion)

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(model="fast", stream=False),
        headers=_grant_headers(assistant_runtime),
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["model"] == "fast"
    assert "provider" not in payload
    assert payload["choices"][0]["message"]["content"] == "title"
    assert "provider/real-fast" not in response.text
    assert calls["model"] == "provider/real-fast"
    assert calls["purpose"] == "chat"


def test_llm_completions_are_rate_limited_per_user_before_provider_call(assistant_runtime, monkeypatch) -> None:
    monkeypatch.setattr(assistant_gateway, "ASSISTANT_LLM_COMPLETIONS_PER_MINUTE", 2)
    user_id = int(assistant_runtime.raw_user["id"])
    auth_runtime_store_service.delete("rate_limit", f"assistant_llm_completion:{user_id}")
    provider_calls = []

    def complete_chat_completion(**kwargs):
        provider_calls.append(kwargs)
        return {
            "id": "completion-rate",
            "model": "provider/real-fast",
            "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_FAST", "provider/real-fast")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion", complete_chat_completion)
    headers = _grant_headers(assistant_runtime)
    for _ in range(2):
        response = assistant_runtime.client.post(
            "/api/v1/assistant/llm/v1/chat/completions",
            json=_chat_payload(model="fast", stream=False),
            headers=headers,
        )
        assert response.status_code == 200
    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(model="fast", stream=False),
        headers=headers,
    )
    assert response.status_code == 429
    assert len(provider_calls) == 2


def test_llm_concurrent_upstream_slots_are_bounded_before_provider_call(assistant_runtime, monkeypatch) -> None:
    user_id = int(assistant_runtime.raw_user["id"])
    monkeypatch.setattr(assistant_gateway, "ASSISTANT_LLM_CONCURRENT_UPSTREAM_PER_USER", 2)
    for index in range(2):
        key = f"{user_id}:{index}"
        auth_runtime_store_service.set_text(
            assistant_gateway.ASSISTANT_LLM_UPSTREAM_SLOT_NAMESPACE,
            key,
            f"other-owner-{index}",
            ttl_seconds=60,
        )
    provider_calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_FAST", "provider/real-fast")
    monkeypatch.setattr(
        assistant_gateway.openrouter_client,
        "complete_chat_completion",
        lambda **kwargs: provider_calls.append(kwargs) or {},
    )
    try:
        response = assistant_runtime.client.post(
            "/api/v1/assistant/llm/v1/chat/completions",
            json=_chat_payload(model="fast", stream=False),
            headers=_grant_headers(assistant_runtime),
        )
        assert response.status_code == 429
        assert provider_calls == []
    finally:
        for index in range(2):
            auth_runtime_store_service.delete(
                assistant_gateway.ASSISTANT_LLM_UPSTREAM_SLOT_NAMESPACE,
                f"{user_id}:{index}",
            )


def test_profile_exposes_only_bare_aliases_and_no_urls_or_real_model_ids(assistant_runtime, monkeypatch) -> None:
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/real-auto")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_FAST", "provider/real-fast")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_REASONING", "provider/real-reasoning")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_VISION", "provider/real-vision")

    response = assistant_runtime.client.get("/api/v1/assistant/profile", headers=_user_headers(assistant_runtime))

    assert response.status_code == 200
    body = response.text
    payload = response.json()
    assert payload["default_model"] == "auto"
    assert [item["id"] for item in payload["models"]] == ["auto", "fast", "reasoning", "vision"]
    assert "provider/real" not in body
    assert "http://" not in body
    assert "https://" not in body


def test_llm_route_is_hidden_from_openapi() -> None:
    app = FastAPI()
    app.include_router(assistant_router, prefix="/api/v1/assistant")

    paths = set(app.openapi()["paths"])

    assert "/api/v1/assistant/grant" in paths
    assert "/api/v1/assistant/profile" in paths
    assert "/api/v1/assistant/llm/v1/chat/completions" not in paths

_TEST_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="


def test_vision_profile_is_disabled_by_default(assistant_runtime) -> None:
    response = assistant_runtime.client.get("/api/v1/assistant/profile", headers=_user_headers(assistant_runtime))

    assert response.status_code == 200
    assert [item["attachment"] for item in response.json()["models"]] == [False, False, False, False]


def test_vision_profile_follows_policy_and_confirmed_model_capability(assistant_runtime, monkeypatch) -> None:
    monkeypatch.setenv("HUB_ASSISTANT_VISION_EXTERNAL_ENABLED", "true")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "deepseek-v4.1-flash")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_FAST", "provider/text-only")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_REASONING", "provider/text-only")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_VISION", "deepseek/deepseek-v4.1-flash-1017")

    response = assistant_runtime.client.get("/api/v1/assistant/profile", headers=_user_headers(assistant_runtime))

    assert response.status_code == 200
    assert [item["attachment"] for item in response.json()["models"]] == [True, False, False, True]
    assert response.json()["limits"]["max_request_bytes"] == MAX_GATEWAY_MULTIMODAL_INPUT_BYTES


def test_image_request_requires_policy_and_reaches_provider_only_when_enabled(assistant_runtime, monkeypatch) -> None:
    calls = []

    def stream_chat_completion(**kwargs):
        calls.append(kwargs)
        yield {"id": "chunk-1", "model": "deepseek-v4.1-flash", "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "deepseek-v4.1-flash")
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)
    payload = _chat_payload(
        model="auto",
        messages=[{"role": "user", "content": [
            {"type": "text", "text": "describe"},
            {"type": "image_url", "image_url": {"url": _TEST_PNG_DATA_URL}},
        ]}],
    )

    disabled = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=payload,
        headers=_grant_headers(assistant_runtime),
    )
    assert disabled.status_code == 422
    assert calls == []

    monkeypatch.setenv("HUB_ASSISTANT_VISION_EXTERNAL_ENABLED", "true")
    enabled = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=payload,
        headers=_grant_headers(assistant_runtime),
    )

    assert enabled.status_code == 200
    forwarded = calls[0]["messages"][0]["content"][1]["image_url"]["url"]
    assert forwarded.startswith("data:image/png;base64,")
    assert forwarded != _TEST_PNG_DATA_URL


async def test_image_normalization_concurrency_is_bounded(assistant_runtime, monkeypatch) -> None:
    active = 0
    max_active = 0
    active_lock = threading.Lock()

    def bounded_normalize(*args, **kwargs):
        nonlocal active, max_active
        with active_lock:
            active += 1
            max_active = max(max_active, active)
        try:
            time.sleep(0.05)
            return {
                "messages": [{"role": "user", "content": "describe"}],
                "model": "deepseek-v4.1-flash",
                "temperature": 0.2,
                "max_tokens": 100,
                "stream": True,
            }
        finally:
            with active_lock:
                active -= 1

    def stream_chat_completion(**kwargs):
        yield {"id": "chunk-1", "model": "deepseek-v4.1-flash", "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}

    monkeypatch.setenv("HUB_ASSISTANT_VISION_EXTERNAL_ENABLED", "true")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "deepseek-v4.1-flash")
    monkeypatch.setattr(assistant_gateway, "normalize_gateway_request", bounded_normalize)
    monkeypatch.setattr(assistant_gateway, "_vision_lifecycle_admission", threading.BoundedSemaphore(4))
    monkeypatch.setattr(assistant_gateway, "_vision_normalization_semaphore", asyncio.Semaphore(2))
    monkeypatch.setattr(assistant_gateway, "ASSISTANT_LLM_CONCURRENT_UPSTREAM_PER_USER", 4)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)
    payload = _chat_payload(
        model="auto",
        messages=[{"role": "user", "content": [
            {"type": "text", "text": "describe"},
            {"type": "image_url", "image_url": {"url": _TEST_PNG_DATA_URL}},
        ]}],
    )
    headers = _grant_headers(assistant_runtime)

    transport = httpx.ASGITransport(app=assistant_runtime.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        responses = await asyncio.gather(*[
            client.post("/api/v1/assistant/llm/v1/chat/completions", json=payload, headers=headers)
            for _ in range(4)
        ])

    assert [response.status_code for response in responses] == [200, 200, 200, 200]
    assert 0 < max_active <= assistant_gateway._VISION_NORMALIZATION_CONCURRENCY


async def test_large_image_lifecycle_admission_is_bounded_and_released(assistant_runtime, monkeypatch) -> None:
    started = 0
    started_lock = threading.Lock()
    release_normalization = threading.Event()

    def blocking_normalize(*args, **kwargs):
        nonlocal started
        with started_lock:
            started += 1
        assert release_normalization.wait(2)
        return {
            "messages": [{"role": "user", "content": "describe"}],
            "model": "deepseek-v4.1-flash",
            "temperature": 0.2,
            "max_tokens": 100,
            "stream": True,
        }

    def stream_chat_completion(**kwargs):
        yield {"id": "chunk-1", "model": "deepseek-v4.1-flash", "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}

    monkeypatch.setenv("HUB_ASSISTANT_VISION_EXTERNAL_ENABLED", "true")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "deepseek-v4.1-flash")
    monkeypatch.setattr(assistant_gateway, "normalize_gateway_request", blocking_normalize)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)
    # The lifecycle lease is reserved for bodies above the text-only budget but still
    # inside the multimodal transport budget. With both production budgets at 32 MiB
    # that gap no longer exists, so scale the text-only budget down instead of
    # allocating multi-megabyte payloads in the test.
    text_only_budget = 4 * 1024
    monkeypatch.setattr(assistant_gateway, "MAX_GATEWAY_INPUT_BYTES", text_only_budget)
    payload = _chat_payload(
        model="auto",
        messages=[{"role": "user", "content": [
            {"type": "text", "text": "describe " + ("x" * (text_only_budget + 128))},
            {"type": "image_url", "image_url": {"url": _TEST_PNG_DATA_URL}},
        ]}],
    )
    headers = _grant_headers(assistant_runtime)

    transport = httpx.ASGITransport(app=assistant_runtime.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        post = lambda: client.post("/api/v1/assistant/llm/v1/chat/completions", json=payload, headers=headers)
        first = asyncio.create_task(post())
        second = asyncio.create_task(post())
        deadline = time.monotonic() + 2
        while started < 2 and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        assert started == 2

        rejected = await post()
        assert rejected.status_code == 429
        assert started == 2

        release_normalization.set()
        assert (await first).status_code == 200
        assert (await second).status_code == 200

        after_release = await post()
        assert after_release.status_code == 200


_ASSISTANT_MODEL_ENV_VARS = (
    "HUB_ASSISTANT_MODEL_AUTO",
    "HUB_ASSISTANT_MODEL_FAST",
    "HUB_ASSISTANT_MODEL_REASONING",
    "HUB_ASSISTANT_MODEL_VISION",
)


def _clear_assistant_model_env(monkeypatch) -> None:
    # The deployment .env may carry assistant model overrides; default-resolution
    # tests must observe a genuinely unconfigured environment.
    for name in (*_ASSISTANT_MODEL_ENV_VARS, "HUB_ASSISTANT_UPSTREAM_BASE_URL"):
        monkeypatch.delenv(name, raising=False)


@pytest.mark.parametrize("stream", [False, True])
def test_default_upstream_routing_targets_opencode_go_with_deepseek_defaults(assistant_runtime, monkeypatch, stream) -> None:
    """Without any env vars the assistant gateway must route to OpenCode Go with the
    Go catalog deepseek model — never to the legacy RouterAI resolution."""
    _clear_assistant_model_env(monkeypatch)
    calls: dict[str, object] = {}

    def stream_chat_completion(**kwargs):
        calls.update(kwargs)
        yield {
            "id": "chunk-1",
            "model": "deepseek-v4.1-flash",
            "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}],
        }

    def complete_chat_completion(**kwargs):
        calls.update(kwargs)
        return {
            "id": "completion-1",
            "model": "deepseek-v4.1-flash",
            "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4},
        }

    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion", complete_chat_completion)

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(model="auto", stream=stream),
        headers=_grant_headers(assistant_runtime),
    )

    assert response.status_code == 200
    assert calls["base_url"] == "https://opencode.ai/inference/go/openai/v1"
    assert calls["model"] == "deepseek-v4.1-flash"
    # deepseek-v4.1-flash is in the gateway max-effort set; the default model must
    # keep max reasoning activation rather than silently losing it.
    assert calls["reasoning_effort"] == "max"


def test_assistant_model_env_override_wins_over_opencode_default(assistant_runtime, monkeypatch) -> None:
    _clear_assistant_model_env(monkeypatch)
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/custom-auto")
    calls: dict[str, object] = {}

    def stream_chat_completion(**kwargs):
        calls.update(kwargs)
        yield {"id": "chunk-1", "model": "provider/custom-auto", "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}

    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(model="auto"),
        headers=_grant_headers(assistant_runtime),
    )

    assert response.status_code == 200
    assert calls["model"] == "provider/custom-auto"
    assert calls["base_url"] == "https://opencode.ai/inference/go/openai/v1"
    assert calls["reasoning_effort"] is None


def test_assistant_upstream_env_override_reroutes_and_falls_back_to_legacy_models(assistant_runtime, monkeypatch) -> None:
    """Pointing the assistant upstream away from opencode.ai restores the legacy
    purpose-chain model resolution for that upstream."""
    _clear_assistant_model_env(monkeypatch)
    from shared.llm import env as env_mod

    monkeypatch.setattr(env_mod, "ROOT_ENV", {})
    monkeypatch.setenv("HUB_ASSISTANT_UPSTREAM_BASE_URL", "https://routerai.ru/api/v1")
    monkeypatch.delenv("ROUTERAI_MODEL_CHAT", raising=False)
    monkeypatch.setenv("ROUTERAI_MODEL", "provider/legacy-chat")
    calls: dict[str, object] = {}

    def stream_chat_completion(**kwargs):
        calls.update(kwargs)
        yield {"id": "chunk-1", "model": "provider/legacy-chat", "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}

    monkeypatch.setattr(assistant_gateway.openrouter_client, "stream_chat_completion", stream_chat_completion)

    response = assistant_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(model="auto"),
        headers=_grant_headers(assistant_runtime),
    )

    assert response.status_code == 200
    assert calls["base_url"] == "https://routerai.ru/api/v1"
    assert calls["model"] == "provider/legacy-chat"


def test_resolve_assistant_models_matrix(monkeypatch) -> None:
    from backend.assistant_gateway.profile import (
        OPENCODE_GO_DEFAULT_MODEL,
        assistant_upstream_base_url,
        resolve_assistant_models,
    )
    from shared.llm import env as env_mod

    monkeypatch.setattr(env_mod, "ROOT_ENV", {})

    # Default upstream is the OpenCode Go endpoint, and every alias resolves to the
    # Go catalog model without requiring any env var.
    assert assistant_upstream_base_url({}) == "https://opencode.ai/inference/go/openai/v1"
    resolved = resolve_assistant_models({})
    assert resolved == {alias: OPENCODE_GO_DEFAULT_MODEL for alias in ("auto", "fast", "reasoning", "vision")}
    assert OPENCODE_GO_DEFAULT_MODEL == "deepseek-v4.1-flash"
    assert OPENCODE_GO_DEFAULT_MODEL in assistant_gateway._MAX_REASONING_MODELS

    # Per-alias env overrides win over the Go default; other aliases keep it.
    overridden = resolve_assistant_models({"HUB_ASSISTANT_MODEL_FAST": "provider/custom-fast"})
    assert overridden["fast"] == "provider/custom-fast"
    assert overridden["auto"] == OPENCODE_GO_DEFAULT_MODEL
    assert overridden["reasoning"] == OPENCODE_GO_DEFAULT_MODEL
    assert overridden["vision"] == OPENCODE_GO_DEFAULT_MODEL

    # Operator-supplied upstreams are normalized exactly like shared/llm base urls.
    assert assistant_upstream_base_url(
        {"HUB_ASSISTANT_UPSTREAM_BASE_URL": "https://opencode.ai/zen/go/v1/chat/completions"}
    ) == "https://opencode.ai/zen/go/v1"

    # A non-opencode assistant upstream restores legacy purpose-chain resolution.
    for name in (
        "ROUTERAI_MODEL_CHAT", "ROUTERAI_MODEL_ACT", "ROUTERAI_MODEL_OCR",
        "OPENROUTER_MODEL_CHAT", "OPENROUTER_MODEL_MARKDOWN", "ACT_PARSE_MODEL", "OCR_MODEL",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ROUTERAI_MODEL", "provider/legacy-chat")
    legacy = resolve_assistant_models({"HUB_ASSISTANT_UPSTREAM_BASE_URL": "https://routerai.ru/api/v1"})
    assert legacy == {alias: "provider/legacy-chat" for alias in ("auto", "fast", "reasoning", "vision")}

    # Even on a non-opencode upstream, explicit alias overrides still win.
    legacy_override = resolve_assistant_models({
        "HUB_ASSISTANT_UPSTREAM_BASE_URL": "https://routerai.ru/api/v1",
        "HUB_ASSISTANT_MODEL_VISION": "provider/custom-vision",
    })
    assert legacy_override["vision"] == "provider/custom-vision"
    assert legacy_override["auto"] == "provider/legacy-chat"


def test_session_binding_shared_opencode_hint_only_when_relay_enabled(assistant_runtime, monkeypatch) -> None:
    """The sharedOpenCode presentation hint is emitted exactly when the relay is enabled."""
    path = "/api/v1/assistant/session-binding"

    monkeypatch.setattr(assistant_gateway, "_SHARED_RELAY_ENABLED", True)
    response = assistant_runtime.client.get(path, headers=_user_headers(assistant_runtime))
    assert response.status_code == 200
    assert response.json()["sharedOpenCode"] is True

    monkeypatch.setattr(assistant_gateway, "_SHARED_RELAY_ENABLED", False)
    response = assistant_runtime.client.get(path, headers=_user_headers(assistant_runtime))
    assert response.status_code == 200
    assert "sharedOpenCode" not in response.json()
# ---------------------------------------------------------------------------
# Hybrid shared-OpenCode transcript history (/api/v1/assistant/history)
# ---------------------------------------------------------------------------


@pytest.fixture
def assistant_history_db(prebuilt_app_db, monkeypatch):
    """Per-test isolated copy of the prebuilt app schema for history writes."""
    factory = partial(app_session, f'sqlite:///{prebuilt_app_db.as_posix()}')
    monkeypatch.setattr(assistant_history, 'app_session', factory)
    return factory


def _history_binding(runtime, session_id=None) -> str:
    session = session_id or runtime.session_id
    return grants.assistant_binding_id(
        int(runtime.raw_user["id"]),
        grants.assistant_session_generation(session),
    )


def _history_headers(runtime, session_id=None) -> dict[str, str]:
    if session_id is None or session_id == runtime.session_id:
        headers = _user_headers(runtime)
    else:
        jwt = create_access_token(
            {
                "sub": runtime.raw_user["username"],
                "user_id": runtime.raw_user["id"],
                "session_id": session_id,
            }
        )
        headers = {"Authorization": f"Bearer {jwt}"}
    headers["X-Hub-Binding-Id"] = _history_binding(runtime, session_id)
    auth_runtime_store_service.delete("rate_limit", f"assistant_history_write:{int(runtime.raw_user['id'])}")
    return headers


def _ses(tag: str) -> str:
    return "ses_" + (tag * 26)[:26]


def _reserve(session: str, input_id: str, text: str, position: int) -> dict:
    return {"session_id": session, "input_id": input_id, "text": text, "expected_position": position}


def _complete(session: str, input_id: str, reply_id: str, text: str) -> dict:
    return {"session_id": session, "input_id": input_id, "text": text, "reply_id": reply_id}


def _post_history(runtime, payload: dict, headers) -> object:
    return runtime.client.post("/api/v1/assistant/history", json=payload, headers=headers)


def test_history_requires_auth_and_permission(assistant_runtime, assistant_history_db) -> None:
    assert assistant_runtime.client.get("/api/v1/assistant/history").status_code == 401
    assert assistant_runtime.client.post("/api/v1/assistant/history", json={}).status_code == 401

    assistant_runtime.raw_user["custom_permissions"] = []
    headers = _history_headers(assistant_runtime)
    assert assistant_runtime.client.get("/api/v1/assistant/history", headers=headers).status_code == 403
    assert _post_history(assistant_runtime, _reserve(_ses("a"), "msg_a", "hi", 0), headers).status_code == 403


def test_history_requires_current_binding(assistant_runtime, assistant_history_db) -> None:
    headers = _user_headers(assistant_runtime)
    # Missing binding header entirely.
    assert assistant_runtime.client.get("/api/v1/assistant/history", headers=headers).status_code == 409
    # Binding of a different session generation: stale/foreign.
    stale = dict(_history_headers(assistant_runtime))
    stale["X-Hub-Binding-Id"] = grants.assistant_binding_id(
        int(assistant_runtime.raw_user["id"]), grants.assistant_session_generation("some-other-session")
    )
    assert assistant_runtime.client.get("/api/v1/assistant/history", headers=stale).status_code == 409
    assert _post_history(assistant_runtime, _reserve(_ses("a"), "msg_a", "hi", 0), stale).status_code == 409
    # Invalidated portal session is unauthorized even with a well-formed binding.
    assistant_runtime.state["session_active"] = False
    assert assistant_runtime.client.get("/api/v1/assistant/history", headers=_history_headers(assistant_runtime)).status_code == 401


@pytest.mark.parametrize("unit", ["x", "Я", "😀", "\u0001"])
def test_history_prompt_byte_boundary_and_reply_limit(unit, assistant_runtime, assistant_history_db) -> None:
    session = _ses("k")
    headers = _history_headers(assistant_runtime)
    text = unit * (131072 // len(unit.encode("utf-8")))
    assert _post_history(assistant_runtime, _reserve(session, "msg_in1", text + "x", 0), headers).status_code == 422
    assert _post_history(assistant_runtime, _reserve(session, "msg_in1", text, 0), headers).status_code == 200
    oversized_reply = _complete(session, "msg_in1", "msg_ans", "a" * 65537)
    assert _post_history(assistant_runtime, oversized_reply, headers).status_code == 422
    response = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers)
    assert response.status_code == 200
    assert response.json()["turns"][0]["prompt"] == text


def test_history_reserve_complete_read_across_logins(assistant_runtime, assistant_history_db) -> None:
    session = _ses("a")
    headers = _history_headers(assistant_runtime)
    reserve = _post_history(assistant_runtime, _reserve(session, "msg_in1", "первый вопрос", 0), headers)
    assert reserve.status_code == 200
    assert reserve.json() == {"position": 1}
    complete = _post_history(assistant_runtime, _complete(session, "msg_in1", "msg_out1", "первый ответ"), headers)
    assert complete.status_code == 200
    assert complete.json() == {"position": 1}

    # Same employee, second independent login (another device): the transcript
    # is per-user, so the second binding reads everything the first wrote.
    second_session = "assistant-auth-session-second"
    assistant_runtime.active_sessions.add(second_session)
    second_headers = _history_headers(assistant_runtime, session_id=second_session)
    assert second_headers["X-Hub-Binding-Id"] != headers["X-Hub-Binding-Id"]
    response = assistant_runtime.client.get(
        f"/api/v1/assistant/history?session_id={session}", headers=second_headers
    )
    assert response.status_code == 200
    assert response.headers.get("cache-control") == "no-store"
    turns = response.json()["turns"]
    assert len(turns) == 1
    assert turns[0]["input_id"] == "msg_in1"
    assert turns[0]["prompt"] == "первый вопрос"
    assert turns[0]["reply"] == "первый ответ"
    assert turns[0]["reply_id"] == "msg_out1"
    assert isinstance(turns[0]["completed_ms"], int)
    assert isinstance(turns[0]["created_ms"], int)

    listed = assistant_runtime.client.get("/api/v1/assistant/history", headers=second_headers)
    assert listed.status_code == 200
    sessions = listed.json()["sessions"]
    assert [entry["session_id"] for entry in sessions] == [session]
    assert sessions[0]["title"] == "первый вопрос"
    assert sessions[0]["position"] == 1
    assert "prompt" not in sessions[0] and "reply" not in sessions[0] and "text" not in sessions[0]


def test_history_user_isolation(assistant_runtime, assistant_history_db, monkeypatch) -> None:
    users = {
        42: dict(assistant_runtime.raw_user),
        77: dict(assistant_runtime.raw_user, id=77, username="assistant-other"),
    }
    monkeypatch.setattr(user_service, "get_by_id", lambda user_id: dict(users[int(user_id)]) if int(user_id) in users else None)
    monkeypatch.setattr(
        user_service,
        "get_by_username",
        lambda username: next((dict(u) for u in users.values() if u["username"] == username), None),
    )
    monkeypatch.setattr(
        session_service,
        "is_session_active_for_user",
        lambda sid, user_id, **kwargs: sid in assistant_runtime.active_sessions and int(user_id) in users,
    )
    session = _ses("b")
    headers = _history_headers(assistant_runtime)
    assert _post_history(assistant_runtime, _reserve(session, "msg_iso", "user a prompt", 0), headers).status_code == 200

    checkpoint = {"session_id": session, "input_id": "msg_iso", "text": "first part", "progress": True,
                  "work": {"steps": ["docs_read_pages"]}}
    assert _post_history(assistant_runtime, checkpoint, headers).status_code == 200
    other_jwt = create_access_token({"sub": "assistant-other", "user_id": 77, "session_id": assistant_runtime.session_id})
    other_headers = {
        "Authorization": f"Bearer {other_jwt}",
        "X-Hub-Binding-Id": grants.assistant_binding_id(77, grants.assistant_session_generation(assistant_runtime.session_id)),
    }
    assert _post_history(assistant_runtime, checkpoint, other_headers).status_code == 409
    assert assistant_history.pending_prompt(77, session, "msg_iso") is None
    turns = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=other_headers)
    assert turns.status_code == 200
    assert turns.json()["turns"] == []
    sessions = assistant_runtime.client.get("/api/v1/assistant/history", headers=other_headers)
    assert sessions.json()["sessions"] == []


def test_history_pending_turn_included_and_positions_ascending(assistant_runtime, assistant_history_db) -> None:
    session = _ses("c")
    headers = _history_headers(assistant_runtime)
    assert _post_history(assistant_runtime, _reserve(session, "msg_p1", "one", 0), headers).status_code == 200
    assert _post_history(assistant_runtime, _complete(session, "msg_p1", "msg_r1", "answer-one"), headers).status_code == 200
    assert _post_history(assistant_runtime, _reserve(session, "msg_p2", "two", 1), headers).status_code == 200

    response = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers)
    turns = response.json()["turns"]
    assert [turn["position"] for turn in turns] == [1, 2]
    assert turns[1]["reply"] is None and turns[1]["completed_ms"] is None


def test_history_progress_survives_interruption_across_logins(assistant_runtime, assistant_history_db) -> None:
    session = _ses("d")
    headers = _history_headers(assistant_runtime)
    assistant_runtime.active_sessions.add("second-device")
    second = _history_headers(assistant_runtime, session_id="second-device")
    path = f"/api/v1/assistant/history?session_id={session}"
    uid = assistant_runtime.raw_user["id"]
    request = _reserve(session, "msg_p", "Подготовь сводку", 0)
    assert _post_history(assistant_runtime, request, headers).status_code == 200
    checkpoint = {"session_id": session, "input_id": "msg_p", "text": "Скидка 5%_а", "progress": True}
    longer = dict(checkpoint, text=checkpoint["text"] + ". Суммы сверены.")
    for payload in (checkpoint, longer, longer):
        assert _post_history(assistant_runtime, payload, headers).status_code == 200
    # Delayed and divergent writes cannot roll back progress, even with SQL wildcards.
    for payload in (checkpoint, dict(longer, text="Скидка 5руб. А" + "x" * 50)):
        assert _post_history(assistant_runtime, payload, headers).status_code == 409
    assert assistant_history.pending_prompt(uid, session, "msg_p") == request["text"]
    pending, = assistant_runtime.client.get(path, headers=second).json()["turns"]
    assert pending["progress"] == longer["text"]
    assert pending["reply"] is pending["reply_id"] is pending["completed_ms"] is None
    assert _post_history(assistant_runtime, _reserve(session, "msg_next", "Продолжай", 1), second).status_code == 409
    terminal = _complete(session, "msg_p", "msg_idle", "")
    for device in (headers, second):
        assert _post_history(assistant_runtime, terminal, device).status_code == 200
    assert assistant_history.pending_prompt(uid, session, "msg_p") is None
    closed, = assistant_runtime.client.get(path, headers=second).json()["turns"]
    assert closed["reply"].startswith("Ответ прерван.")
    assert "не повторяйте" in closed["reply"] and closed["reply"].endswith(longer["text"])
    assert "progress" not in closed and closed["reply_id"] == terminal["reply_id"]
    assert _post_history(assistant_runtime, dict(terminal, text=closed["reply"]), second).status_code == 409
    assert _post_history(assistant_runtime, _reserve(session, "msg_next", "Продолжай", 1), second).status_code == 200


def test_history_progress_replaced_by_literal_final_reply(assistant_runtime, assistant_history_db) -> None:
    headers = _history_headers(assistant_runtime)
    session = _ses("x")
    assert _post_history(assistant_runtime, _reserve(session, "msg_in", "Сверь", 0), headers).status_code == 200
    checkpoint = {"session_id": session, "input_id": "msg_in", "text": "📝" * 4096, "progress": True}
    assert _post_history(assistant_runtime, checkpoint, headers).status_code == 200
    # Even a literal transcript of the internal marker is a normal assistant
    # answer, and a delayed empty settlement cannot claim it as a retry.
    final = _complete(session, "msg_in", "msg_out", "\x1eHUB-assistant:interrupted:пример")
    assert _post_history(assistant_runtime, final, headers).status_code == 200
    assert _post_history(assistant_runtime, final, headers).status_code == 200
    assert _post_history(assistant_runtime, dict(final, text=""), headers).status_code == 409
    row, = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers).json()["turns"]
    assert row["reply"] == final["text"] and "progress" not in row


def test_history_progress_races_final_reply(assistant_runtime, assistant_history_db) -> None:
    from concurrent.futures import ThreadPoolExecutor

    headers = _history_headers(assistant_runtime)
    session = _ses("z")
    assert _post_history(assistant_runtime, _reserve(session, "msg_in", "Сверь", 0), headers).status_code == 200
    checkpoint = {"session_id": session, "input_id": "msg_in", "text": "📝" * 4096, "progress": True}
    for bad in (dict(checkpoint, text="x" * 4097), dict(checkpoint, text=" "), dict(checkpoint, reply_id="msg_out"),
                dict(checkpoint, expected_position=1)):
        assert _post_history(assistant_runtime, bad, headers).status_code == 422
    final = _complete(session, "msg_in", "msg_out", "Сверка завершена")
    barrier = threading.Barrier(2)

    def send(payload):
        barrier.wait(timeout=10)
        return _post_history(assistant_runtime, payload, headers).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        progress_status, final_status = pool.map(send, [checkpoint, final])
    assert progress_status in (200, 409) and final_status == 200
    assert _post_history(assistant_runtime, checkpoint, headers).status_code == 409
    row, = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers).json()["turns"]
    assert "progress" not in row and row["reply"] == final["text"] and row["reply_id"] == final["reply_id"]


def test_history_work_cross_device_without_granting_actions(assistant_runtime, assistant_history_db) -> None:
    session = _ses("w")
    path = f"/api/v1/assistant/history?session_id={session}"
    headers = _history_headers(assistant_runtime)
    assistant_runtime.active_sessions.add("second-device")
    second = _history_headers(assistant_runtime, session_id="second-device")
    request = _reserve(session, "msg_in", "Сверь показатели.", 0)
    assert _post_history(assistant_runtime, request, headers).status_code == 200
    card = "8f02ee91-3f39-4ab8-9d06-b6abf537f8c3"
    file = {"name": "Итоги.xlsx", "sha256": "a" * 64, "size": 4152}
    work = {"steps": ["docs_read_pages"], "files": [file], "cards": [card]}
    part = {"session_id": session, "input_id": "msg_in", "progress": True, "text": "", "work": work}
    assert _post_history(assistant_runtime, part, _user_headers(assistant_runtime)).status_code == 409
    assert _post_history(assistant_runtime, part, headers).status_code == 200
    pending, = assistant_runtime.client.get(path, headers=second).json()["turns"]
    assert pending["work"] == work and pending["reply"] is None and not pending.get("progress")
    assert _post_history(assistant_runtime, dict(part, text="Проверяю суммы"), headers).status_code == 200
    richer = dict(work, steps=[*work["steps"], "docs_read_pages", "docs_edit_xlsx"])
    assert _post_history(assistant_runtime, dict(part, work=richer), second).status_code == 200
    # Reading another page uses the same tool. Preserve both executions.
    stale = dict(work, steps=["docs_read_pages", "docs_edit_xlsx"])
    assert _post_history(assistant_runtime, dict(part, work=stale), headers).status_code == 409
    assert _post_history(assistant_runtime, part, headers).status_code == 409
    current, = assistant_runtime.client.get(path, headers=second).json()["turns"]
    assert current["work"] == richer and current["progress"] == "Проверяю суммы"
    final = _complete(session, "msg_in", "msg_reply", "Суммы сверены.")
    assert _post_history(assistant_runtime, final, second).status_code == 200
    assert _post_history(assistant_runtime, part, headers).status_code == 409
    row, = assistant_runtime.client.get(path, headers=headers).json()["turns"]
    assert row["work"] == richer and row["reply"] == final["text"]
    assert "_resume_card_id" not in row
    with assistant_history_db() as db:
        assert db.scalars(sa_select(AppAssistantTurn)).one().resume_card_id is None


def test_history_work_rejects_unsafe_payloads(assistant_runtime, assistant_history_db) -> None:
    session = _ses("w")
    headers = _history_headers(assistant_runtime)
    request = _reserve(session, "msg_in", "Сверь", 0)
    assert _post_history(assistant_runtime, dict(request, work={"steps": ["docs_read"]}), headers).status_code == 422
    assert _post_history(assistant_runtime, request, headers).status_code == 200
    checkpoint = {"session_id": session, "input_id": "msg_in", "progress": True, "text": ""}
    card = "8f02ee91-3f39-4ab8-9d06-b6abf537f8c3"
    file = {"name": "Итоги.xlsx", "sha256": "a" * 64, "size": 12}
    unsafe = [
        {}, {"steps": ["office mail"]}, {"steps": ["x"] * 25}, {"steps": ["x" * 97]},
        {"steps": ["mail"], "output": "private result"}, {"cards": ["abc"]}, {"cards": [card.upper()]},
        {"cards": [card] * 9}, {"files": [file] * 9}, {"files": [dict(file, size=0)]},
        {"files": [dict(file, size=True)]}, {"files": [dict(file, sha256="F" * 64)]},
        {"files": [dict(file, path="/files/secret")]}, {"cards": [card], "resume_card_id": card},
        *({"files": [dict(file, name=name)]} for name in (
            "../test", "C:\\a.xlsx", "x:stream", ".", "..", "aux.xlsx", "file. ", "x\n.xlsx", "a" * 181,
            "photo\u202egpj.exe",
        )),
    ]
    for work in unsafe:
        assert _post_history(assistant_runtime, dict(checkpoint, work=work), headers).status_code == 422
    assert _post_history(assistant_runtime, dict(checkpoint, text="x", resume_card_id=card), headers).status_code == 422
    row, = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers).json()["turns"]
    assert not row.get("work") and not row.get("progress")


def test_history_work_repeated_steps_survive_final_snapshot(assistant_runtime, assistant_history_db) -> None:
    session = _ses("r")
    headers = _history_headers(assistant_runtime)
    assert _post_history(assistant_runtime, _reserve(session, "msg_i", "Сверь файлы", 0), headers).status_code == 200
    first = {"session_id": session, "input_id": "msg_i", "progress": True, "text": "", "work": {"steps": ["read"]}}
    assert _post_history(assistant_runtime, first, headers).status_code == 200
    steps = ["read", "read", "compare", "read"]
    final = dict(_complete(session, "msg_i", "msg_r", "Файлы сверены"), work={"steps": steps})
    assert _post_history(assistant_runtime, final, headers).status_code == 200
    row, = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers).json()["turns"]
    assert row["work"]["steps"] == steps


def test_history_work_completion_race(assistant_runtime, assistant_history_db) -> None:
    from concurrent.futures import ThreadPoolExecutor

    session = _ses("x")
    headers = _history_headers(assistant_runtime)
    assert _post_history(assistant_runtime, _reserve(session, "msg_i", "Сравни документы", 0), headers).status_code == 200
    part = {"session_id": session, "input_id": "msg_i", "progress": True, "text": "", "work": {"steps": ["read"]}}
    assert _post_history(assistant_runtime, part, headers).status_code == 200
    latest = dict(part, work={"steps": ["read", "compare"]})
    final = dict(_complete(session, "msg_i", "msg_r", "Отчёт подготовлен"), work={"steps": ["report"]})
    barrier = threading.Barrier(2)

    def send(payload):
        barrier.wait(timeout=10)
        return _post_history(assistant_runtime, payload, headers).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        progress_status, final_status = pool.map(send, [latest, final])
    assert progress_status in (200, 409) and final_status == 200
    row, = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers).json()["turns"]
    assert row["work"]["steps"] == (["read", "compare", "report"] if progress_status == 200 else ["read", "report"])
    assert row["reply"] == final["text"]


def test_history_pagination(assistant_runtime, assistant_history_db) -> None:
    session = _ses("d")
    uid = int(assistant_runtime.raw_user["id"])
    with assistant_history_db() as db:
        for position in range(1, 35):
            db.add(AppAssistantTurn(
                user_id=uid,
                session_id=session,
                input_id=f"msg_in{position}",
                position=position,
                created_ms=1_700_000_000_000 + position,
                prompt=f"prompt {position}",
                reply_id=f"msg_out{position}",
                reply=f"reply {position}",
                completed_ms=1_700_000_000_100 + position,
            ))
    headers = _history_headers(assistant_runtime)
    response = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers)
    turns = response.json()["turns"]
    assert len(turns) == 32
    assert [turn["position"] for turn in turns] == list(range(3, 35))

    paged = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}&before=10", headers=headers)
    assert [turn["position"] for turn in paged.json()["turns"]] == list(range(1, 10))
    assert assistant_runtime.client.get(
        f"/api/v1/assistant/history?session_id={session}&before=0", headers=headers
    ).status_code == 422


def test_history_session_list_titles_flattened_and_ordered(assistant_runtime, assistant_history_db) -> None:
    headers = _history_headers(assistant_runtime)
    long_prompt = "line one\nline two   with" + " x" * 120
    older = _ses("e")
    newer = _ses("f")
    assert _post_history(assistant_runtime, _reserve(older, "msg_old", "older session prompt", 0), headers).status_code == 200
    time.sleep(0.01)
    assert _post_history(assistant_runtime, _reserve(newer, "msg_new", long_prompt, 0), headers).status_code == 200

    response = assistant_runtime.client.get("/api/v1/assistant/history", headers=headers)
    sessions = response.json()["sessions"]
    assert [entry["session_id"] for entry in sessions][:2] == [newer, older]
    title = sessions[0]["title"]
    assert len(title) <= 100
    assert "\n" not in title and "  " not in title.strip()
    assert title.startswith("line one line two with")
    # The revision discriminator: pending rows carry completed_ms null.
    assert all("completed_ms" in entry for entry in sessions)
    assert sessions[0]["completed_ms"] is None


def test_history_malformed_payloads_rejected_without_echo(assistant_runtime, assistant_history_db) -> None:
    headers = _history_headers(assistant_runtime)
    session = _ses("g")
    secret_text = "Не возвращать текст запроса"
    malformed = [
        # Tool-shaped extra fields are forbidden outright.
        {**_reserve(session, "msg_m1", secret_text, 0), "tool": "office.mail.send", "permissions": ["*"], "actions": True},
        {**_reserve(session, "msg_m1", secret_text, 0), "user_id": 1, "owner": 1},
        # Blank and null-byte texts.
        _reserve(session, "msg_m1", "   ", 0),
        {"session_id": session, "input_id": "msg_m1", "text": "a\u0000b", "expected_position": 0},
        # Invalid combinations.
        {"session_id": session, "input_id": "msg_m1", "text": secret_text},  # reserve missing expected_position
        _complete(session, "msg_m1", "msg_m1", secret_text),  # same input+reply
        {**_complete(session, "msg_m1", "msg_r1", secret_text), "expected_position": 1},
        # Oversized prompt.
        _reserve(session, "msg_m1", "x" * (128 * 1024 + 1), 0),
        # Bad session shape.
        _reserve("not-a-session", "msg_m1", secret_text, 0),
    ]
    for payload in malformed:
        response = _post_history(assistant_runtime, payload, headers)
        assert response.status_code == 422, payload
        assert secret_text not in response.text
    with assistant_history_db() as db:
        assert db.scalars(sa_select(AppAssistantTurn)).all() == []


def test_history_conflicts(assistant_runtime, assistant_history_db) -> None:
    headers = _history_headers(assistant_runtime)
    session = _ses("h")
    # Wrong expected position for a fresh session.
    assert _post_history(assistant_runtime, _reserve(session, "msg_c1", "hi", 3), headers).status_code == 409
    assert _post_history(assistant_runtime, _reserve(session, "msg_c1", "hi", 0), headers).status_code == 200
    # Duplicate reservation — even the exact same input — is always a conflict.
    assert _post_history(assistant_runtime, _reserve(session, "msg_c1", "hi", 0), headers).status_code == 409
    # A fresh pending turn blocks the next reservation.
    assert _post_history(assistant_runtime, _reserve(session, "msg_c2", "next", 1), headers).status_code == 409
    # Completing a foreign input id conflicts.
    assert _post_history(assistant_runtime, _complete(session, "msg_missing", "msg_rx", "late"), headers).status_code == 409
    # After the pending turn ages past fifteen minutes the conversation may move on.
    uid = int(assistant_runtime.raw_user["id"])
    aged = int(time.time() * 1000) - 901_000
    with assistant_history_db() as db:
        db.execute(
            sa_update(AppAssistantTurn)
            .where(AppAssistantTurn.user_id == uid, AppAssistantTurn.session_id == session)
            .values(created_ms=aged)
        )
    assert assistant_history.pending_prompt(uid, session, "msg_c1") is None
    outdated = {"session_id": session, "input_id": "msg_c1", "text": "old", "progress": True}
    assert _post_history(assistant_runtime, outdated, headers).status_code == 409
    assert _post_history(assistant_runtime, _reserve(session, "msg_c2", "next", 1), headers).status_code == 200
    assert _post_history(assistant_runtime, _complete(session, "msg_c2", "msg_rc2", "done"), headers).status_code == 200


def test_history_duplicate_completion_idempotent(assistant_runtime, assistant_history_db) -> None:
    headers = _history_headers(assistant_runtime)
    session = _ses("i")
    assert _post_history(assistant_runtime, _reserve(session, "msg_d1", "hi", 0), headers).status_code == 200
    first = _post_history(assistant_runtime, _complete(session, "msg_d1", "msg_rd1", "the answer"), headers)
    assert first.status_code == 200
    retry = _post_history(assistant_runtime, _complete(session, "msg_d1", "msg_rd1", "the answer"), headers)
    assert retry.status_code == 200
    assert retry.json() == first.json()
    # A divergent retry under the same input is a conflict, never an overwrite.
    assert _post_history(assistant_runtime, _complete(session, "msg_d1", "msg_rd1", "different"), headers).status_code == 409
    assert _post_history(assistant_runtime, _complete(session, "msg_d1", "msg_other", "the answer"), headers).status_code == 409
    turns = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers).json()["turns"]
    assert len(turns) == 1 and turns[0]["reply"] == "the answer"


def test_history_late_completion_still_applies(assistant_runtime, assistant_history_db) -> None:
    headers = _history_headers(assistant_runtime)
    session = _ses("j")
    assert _post_history(assistant_runtime, _reserve(session, "msg_l1", "hi", 0), headers).status_code == 200
    uid = int(assistant_runtime.raw_user["id"])
    aged = int(time.time() * 1000) - 901_000
    with assistant_history_db() as db:
        db.execute(
            sa_update(AppAssistantTurn)
            .where(AppAssistantTurn.user_id == uid, AppAssistantTurn.session_id == session)
            .values(created_ms=aged)
        )
    # A late response to the original input completes it even past the pending window.
    assert _post_history(assistant_runtime, _complete(session, "msg_l1", "msg_rl1", "very late answer"), headers).status_code == 200


def test_history_concurrent_reservations_single_winner(assistant_runtime, assistant_history_db) -> None:
    headers = _history_headers(assistant_runtime)
    session = _ses("k")
    results: list[int] = []
    errors: list[BaseException] = []

    def submit(tag: str) -> None:
        try:
            response = _post_history(assistant_runtime, _reserve(session, f"msg_w{tag}", f"prompt {tag}", 0), headers)
            results.append(response.status_code)
        except BaseException as exc:  # pragma: no cover - diagnostic path
            errors.append(exc)

    threads = [threading.Thread(target=submit, args=(str(index),)) for index in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert not errors
    assert sorted(results) == [200, 409]
    turns = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers).json()["turns"]
    assert len(turns) == 1


def test_history_empty_completion_settles_and_unlocks(assistant_runtime, assistant_history_db) -> None:
    headers = _history_headers(assistant_runtime)
    session = _ses("l")
    assert _post_history(assistant_runtime, _reserve(session, "msg_e1", "hi", 0), headers).status_code == 200
    # Explicit terminal settlement: host error/interruption with no final text.
    settled = _post_history(assistant_runtime, _complete(session, "msg_e1", "msg_idle9z", ""), headers)
    assert settled.status_code == 200
    assert settled.json() == {"position": 1}
    # The next position is immediately available although nothing was answered.
    nxt = _post_history(assistant_runtime, _reserve(session, "msg_e2", "next question", 1), headers)
    assert nxt.status_code == 200
    assert nxt.json() == {"position": 2}
    turns = assistant_runtime.client.get(f"/api/v1/assistant/history?session_id={session}", headers=headers).json()["turns"]
    assert turns[0]["reply"] == "" and turns[0]["reply_id"] == "msg_idle9z"
    assert isinstance(turns[0]["completed_ms"], int)
    # Idempotent retry of the same empty settlement.
    retry = _post_history(assistant_runtime, _complete(session, "msg_e1", "msg_idle9z", ""), headers)
    assert retry.status_code == 200
    # Whitespace-only text is never valid, even for a completion.
    assert _post_history(assistant_runtime, _complete(session, "msg_e2", "msg_re2", "   "), headers).status_code == 422


def test_history_before_upper_bound(assistant_runtime, assistant_history_db) -> None:
    headers = _history_headers(assistant_runtime)
    session = _ses("m")
    assert assistant_runtime.client.get(
        f"/api/v1/assistant/history?session_id={session}&before=2147483647", headers=headers
    ).status_code == 200
    assert assistant_runtime.client.get(
        f"/api/v1/assistant/history?session_id={session}&before=2147483648", headers=headers
    ).status_code == 422


def test_session_binding_exposes_history_hint_regardless_of_relay(assistant_runtime, monkeypatch) -> None:
    monkeypatch.setattr(assistant_gateway, "_SHARED_RELAY_ENABLED", True)
    response = assistant_runtime.client.get("/api/v1/assistant/session-binding", headers=_user_headers(assistant_runtime))
    assert response.status_code == 200
    assert response.json()["openCodeHistory"] is True
    monkeypatch.setattr(assistant_gateway, "_SHARED_RELAY_ENABLED", False)
    response = assistant_runtime.client.get("/api/v1/assistant/session-binding", headers=_user_headers(assistant_runtime))
    assert response.status_code == 200
    assert response.json()["openCodeHistory"] is True


def test_history_migration_upgrade_twice_and_downgrade() -> None:
    revision_path = (
        Path(__file__).resolve().parents[1]
        / "WEB-itinvent/backend/alembic/versions/20261224_0192_assistant_turns.py"
    )

    def migration(connection, path=revision_path):
        namespace = runpy.run_path(str(path))
        operations = Operations(MigrationContext.configure(connection))
        namespace["upgrade"].__globals__["op"] = operations
        namespace["downgrade"].__globals__["op"] = operations
        return namespace

    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        namespace = migration(connection)
        namespace["upgrade"]()
        inspector = sa.inspect(connection)
        assert inspector.has_table("assistant_turns")
        columns = {column["name"] for column in inspector.get_columns("assistant_turns")}
        assert columns == {
            "user_id", "session_id", "input_id", "position", "created_ms",
            "prompt", "reply_id", "reply", "completed_ms",
        }
        uniques = {tuple(item["column_names"]) for item in inspector.get_unique_constraints("assistant_turns")}
        assert ("user_id", "session_id", "position") in uniques
        assert ("user_id", "session_id", "reply_id") in uniques
        indexes = {item["name"] for item in inspector.get_indexes("assistant_turns")}
        assert "ix_app_assistant_turn_recent" in indexes
        # Idempotent re-run (upgrade twice) must not fail or duplicate anything.
        namespace["upgrade"]()
        work = migration(connection, revision_path.with_name("20261229_0194_assistant_work.py"))
        table = sa.Table("assistant_turns", sa.MetaData(), autoload_with=connection)
        connection.execute(table.insert().values(
            user_id=42, session_id=_ses("x"), input_id="msg_i", position=1, created_ms=5, prompt="Сверь",
        ))
        work["upgrade"]()
        work["upgrade"]()
        upgraded = sa.Table("assistant_turns", sa.MetaData(), autoload_with=connection)
        assert connection.execute(sa.select(upgraded.c.work_state_json, upgraded.c.resume_card_id)).one() == (None, None)
        connection.execute(upgraded.update().values(work_state_json='{"steps":["read"]}'))
        work["downgrade"]()
        work["downgrade"]()
        assert {c["name"] for c in sa.inspect(connection).get_columns("assistant_turns")} == columns
        assert connection.scalar(sa.select(table.c.prompt)) == "Сверь"
        assert {tuple(i["column_names"]) for i in sa.inspect(connection).get_unique_constraints("assistant_turns")} == uniques
        assert {i["name"] for i in sa.inspect(connection).get_indexes("assistant_turns")} == indexes
        namespace["downgrade"]()
        assert not sa.inspect(connection).has_table("assistant_turns")
        # Downgrade is repeatable-safe as well because of the existence guards.
        namespace["downgrade"]()
    engine.dispose()
