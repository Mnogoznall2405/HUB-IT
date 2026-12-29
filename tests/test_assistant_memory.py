"""Assistant personal memory: MCP tools boundary and LLM-gateway injection.

Covers the memory feature of the desktop/OpenCode assistant surface:

- tools/list exposes the four memory tools with honest write annotations;
- save/recall/list/forget roundtrip through the real streamable-HTTP MCP
  boundary into a sqlite-backed app store;
- safety contract: secrets rejected, per-user cap enforced, dedupe by
  normalized content, owner scoping (one user never sees another's notes);
- the write carve-out stays exact: unrelated ACTION tools are still refused;
- server-side injection into /llm/v1/chat/completions: notes appear as an
  untrusted system block for enabled users and never for disabled ones.

No LLM calls, no external network: the upstream transport is scripted.
"""
from __future__ import annotations

import importlib
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("ENVIRONMENT", "development")

import backend.api.deps as deps  # noqa: E402
import backend.assistant_gateway.mcp as assistant_mcp  # noqa: E402
from backend.ai_chat import memory as memory_module  # noqa: E402
from backend.ai_chat import memory_notes  # noqa: E402
from backend.appdb.db import app_session  # noqa: E402
from backend.appdb.models import AppAiUserMemory, AppUserSetting  # noqa: E402
from backend.assistant_gateway.mcp import router as assistant_mcp_router  # noqa: E402
from backend.assistant_gateway.router import router as assistant_router  # noqa: E402
from backend.services.auth_runtime_store_service import auth_runtime_store_service  # noqa: E402
from backend.services.session_service import session_service  # noqa: E402
from backend.services.trusted_device_service import trusted_device_service  # noqa: E402
from backend.services.user_service import user_service  # noqa: E402
from backend.utils.security import create_access_token  # noqa: E402
from sqlalchemy import select  # noqa: E402

MCP_PATH = "/api/v1/assistant/mcp"


def _sqlite_url(tmp_path: Path, name: str) -> str:
    return "sqlite:///" + str(Path(tmp_path) / name).replace("\\", "/")


_RPC_COUNTER = iter(range(1, 100000))


def _jsonrpc(method: str, params=None, msg_id=None) -> dict:
    message = {"jsonrpc": "2.0", "id": msg_id if msg_id is not None else next(_RPC_COUNTER), "method": method}
    if params is not None:
        message["params"] = params
    return message


def _tool_payload(result: dict) -> dict:
    text = result["content"][0]["text"]
    if text.startswith("<<UNTRUSTED_tool_result"):
        body = text.split("\n", 1)[1].rsplit("\n<<END_UNTRUSTED_tool_result", 1)[0]
        return json.loads(body)
    return json.loads(text)


def _mcp_headers(grant: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {grant}",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }


def _raw_user(user_id: int, username: str, permissions: list[str], role: str = "viewer") -> dict:
    return {
        "id": user_id,
        "username": username,
        "email": None,
        "full_name": username.title(),
        "is_active": True,
        "role": role,
        "permissions": permissions,
        "use_custom_permissions": True,
        "custom_permissions": permissions,
        "auth_source": "local",
        "telegram_id": None,
        "assigned_database": None,
        "mailbox_email": None,
        "mailbox_login": None,
        "mail_profile_mode": "manual",
        "mail_signature_html": None,
        "mail_is_configured": False,
        "created_at": None,
        "updated_at": None,
        "mail_updated_at": None,
    }


@pytest.fixture
def memory_runtime(monkeypatch, tmp_path):
    """Grant-auth runtime with a sqlite-backed app store and memory enabled."""
    database_url = _sqlite_url(tmp_path, "assistant_memory.db")
    monkeypatch.setenv("APP_DATABASE_URL", database_url)
    monkeypatch.setenv("CHAT_DATABASE_URL", database_url)
    backend_config = importlib.import_module("backend.config")
    appdb_db = importlib.import_module("backend.appdb.db")
    monkeypatch.setattr(backend_config.config.app_db, "database_url", database_url, raising=False)
    monkeypatch.setattr(appdb_db.config.app_db, "database_url", database_url, raising=False)
    appdb_db._engines.clear()
    appdb_db._session_factories.clear()
    appdb_db._initialized_schema_urls.clear()

    monkeypatch.setattr(memory_module, "AI_PERSONAL_MEMORY_ENABLED", True)

    grant_user = _raw_user(42, "mem-user", ["chat.ai.sandbox", "chat.ai.use"])
    second_user = _raw_user(43, "mem-other", ["chat.ai.sandbox", "chat.ai.use"])
    no_ai_user = _raw_user(44, "mem-noai", ["chat.ai.sandbox"])
    raw_users = {42: grant_user, 43: second_user, 44: no_ai_user}

    state = {"session_active": True}
    session_id = "mem-auth-session"
    access_jwt = create_access_token(
        {"sub": grant_user["username"], "user_id": grant_user["id"], "session_id": session_id}
    )
    second_jwt = create_access_token(
        {"sub": second_user["username"], "user_id": second_user["id"], "session_id": session_id}
    )
    noai_jwt = create_access_token(
        {"sub": no_ai_user["username"], "user_id": no_ai_user["id"], "session_id": session_id}
    )

    monkeypatch.setattr(auth_runtime_store_service, "is_jti_revoked", lambda jti, *, use_cache=True: False)
    monkeypatch.setattr(
        user_service,
        "get_by_id",
        lambda user_id: dict(raw_users[int(user_id)]) if int(user_id) in raw_users else None,
    )
    monkeypatch.setattr(
        user_service,
        "get_by_username",
        lambda username: next((dict(u) for u in raw_users.values() if u["username"] == str(username)), None),
    )
    monkeypatch.setattr(user_service, "list_users", lambda: [dict(u) for u in raw_users.values()])
    monkeypatch.setattr(
        session_service,
        "is_session_active_for_user",
        lambda sid, user_id, **kwargs: bool(state["session_active"]) and sid == session_id,
    )
    monkeypatch.setattr(session_service, "is_session_active", lambda sid, **kwargs: bool(state["session_active"]))
    monkeypatch.setattr(session_service, "touch_session_nowait", lambda sid: None)
    monkeypatch.setattr(trusted_device_service, "is_token_device_valid", lambda *, user_id, token_device_id: True)
    monkeypatch.setattr(deps, "with_owner_permissions", lambda permissions, user_id: list(permissions))

    # Schema: dev sqlite create_all path.
    appdb_db.ensure_app_schema_initialized(database_url)

    app = FastAPI()
    app.include_router(assistant_router, prefix="/api/v1/assistant")
    app.include_router(assistant_mcp_router, prefix="/api/v1/assistant")

    return SimpleNamespace(
        app=app,
        client=TestClient(app),
        raw_users=raw_users,
        state=state,
        database_url=database_url,
        access_jwt=access_jwt,
        second_jwt=second_jwt,
        noai_jwt=noai_jwt,
    )


def _grant(runtime, jwt: str, user_id: int) -> str:
    auth_runtime_store_service.delete("rate_limit", f"assistant_grant:{user_id}")
    auth_runtime_store_service.delete("rate_limit", f"assistant_mcp_tool:{user_id}")
    response = runtime.client.post(
        "/api/v1/assistant/grant",
        json={},
        headers={"Authorization": f"Bearer {jwt}"},
    )
    assert response.status_code == 200, response.text
    return response.json()["grant"]


def _main_grant(runtime) -> str:
    return _grant(runtime, runtime.access_jwt, 42)


def _call(runtime, grant: str, message: dict):
    return runtime.client.post(MCP_PATH, json=message, headers=_mcp_headers(grant))


def _call_tool(runtime, grant: str, wire_name: str, arguments: dict) -> dict:
    response = _call(runtime, grant, _jsonrpc("tools/call", {"name": wire_name, "arguments": arguments}))
    assert response.status_code == 200, response.text
    body = response.json()
    assert "result" in body, body
    return body["result"]


# ---------------------------------------------------------------------------
# tools/list exposure and annotations
# ---------------------------------------------------------------------------


def test_tools_list_exposes_memory_tools_with_write_annotations(memory_runtime) -> None:
    grant = _main_grant(memory_runtime)
    response = _call(memory_runtime, grant, _jsonrpc("tools/list"))
    assert response.status_code == 200
    tools = {tool["name"]: tool for tool in response.json()["result"]["tools"]}
    for name in ("hub_memory_save", "hub_memory_recall", "hub_memory_forget", "hub_memory_list"):
        assert name in tools, sorted(tools)
    assert tools["hub_memory_save"]["annotations"]["readOnlyHint"] is False
    assert tools["hub_memory_forget"]["annotations"]["readOnlyHint"] is False
    assert tools["hub_memory_forget"]["annotations"]["destructiveHint"] is True
    assert tools["hub_memory_recall"]["annotations"]["readOnlyHint"] is True
    assert tools["hub_memory_list"]["annotations"]["readOnlyHint"] is True


# ---------------------------------------------------------------------------
# Roundtrip through the MCP boundary
# ---------------------------------------------------------------------------


def test_memory_save_recall_list_forget_roundtrip(memory_runtime) -> None:
    grant = _main_grant(memory_runtime)

    saved = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_save",
        {"content": "Предпочитаю ответы с таблицами для выгрузок", "category": "preference"},
    ))
    assert saved["ok"] is True
    assert saved["data"]["outcome"] == "saved"
    memory_id = saved["data"]["memory"]["id"]
    assert saved["data"]["memory"]["category"] == "preference"

    recalled = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_recall", {"query": "таблицы выгрузки"},
    ))
    assert recalled["ok"] is True
    assert any(item["id"] == memory_id for item in recalled["data"]["items"])

    listed = _tool_payload(_call_tool(memory_runtime, grant, "hub_memory_list", {}))
    assert listed["ok"] is True
    assert any(item["id"] == memory_id for item in listed["data"]["items"])

    forgotten = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_forget", {"memory_id": memory_id},
    ))
    assert forgotten["ok"] is True
    assert forgotten["data"]["outcome"] == "forgotten"

    listed_after = _tool_payload(_call_tool(memory_runtime, grant, "hub_memory_list", {}))
    assert all(item["id"] != memory_id for item in listed_after["data"]["items"])


def test_memory_save_deduplicates_normalized_content(memory_runtime) -> None:
    grant = _main_grant(memory_runtime)
    first = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_save", {"content": "Работаю в отделе инфраструктуры"},
    ))
    second = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_save", {"content": "Работаю в отделе инфраструктуры"},
    ))
    assert first["data"]["outcome"] == "saved"
    assert second["data"]["outcome"] == "duplicate"
    assert second["data"]["memory"]["id"] == first["data"]["memory"]["id"]


def test_memory_save_rejects_sensitive_content(memory_runtime) -> None:
    grant = _main_grant(memory_runtime)
    result = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_save", {"content": "Мой пароль от VPN: qwerty123"},
    ))
    assert result["ok"] is False
    assert result["data"]["error_code"] == "memory_content_rejected"
    listed = _tool_payload(_call_tool(memory_runtime, grant, "hub_memory_list", {}))
    assert listed["data"]["items"] == []


def test_memory_notes_are_strictly_owner_scoped(memory_runtime) -> None:
    grant = _main_grant(memory_runtime)
    other_grant = _grant(memory_runtime, memory_runtime.second_jwt, 43)

    saved = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_save", {"content": "Веду проект обновления парка МФУ"},
    ))
    assert saved["ok"] is True
    memory_id = saved["data"]["memory"]["id"]

    other_listed = _tool_payload(_call_tool(memory_runtime, other_grant, "hub_memory_list", {}))
    assert all(item["id"] != memory_id for item in other_listed["data"]["items"])

    # Cross-tenant delete by a stolen id is an ownership-checked not-found.
    cross_forget = _tool_payload(_call_tool(
        memory_runtime, other_grant, "hub_memory_forget", {"memory_id": memory_id},
    ))
    assert cross_forget["ok"] is False
    assert cross_forget["data"]["error_code"] == "memory_not_found"

    still_listed = _tool_payload(_call_tool(memory_runtime, grant, "hub_memory_list", {}))
    assert any(item["id"] == memory_id for item in still_listed["data"]["items"])


def test_memory_forget_ambiguous_text_requires_exact_id(memory_runtime) -> None:
    grant = _main_grant(memory_runtime)
    _call_tool(memory_runtime, grant, "hub_memory_save", {"content": "Предпочитаю короткие ответы в чате"})
    _call_tool(memory_runtime, grant, "hub_memory_save", {"content": "Предпочитаю короткие ответы в почте"})
    result = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_forget", {"text": "короткие ответы"},
    ))
    assert result["ok"] is False
    assert result["data"]["error_code"] == "memory_match_ambiguous"


def test_memory_save_refused_when_user_disabled_memory(memory_runtime) -> None:
    grant = _main_grant(memory_runtime)
    with app_session(memory_runtime.database_url) as session:
        session.add(AppUserSetting(user_id=42, ai_personal_memory_enabled=False))
    result = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_save", {"content": "Предпочитаю формат CSV"},
    ))
    assert result["ok"] is False
    assert result["data"]["error_code"] == "memory_disabled"


def test_memory_tools_reject_user_impersonation_arguments(memory_runtime) -> None:
    """Strict owner scoping: memory tools take no user identity arguments.

    A cross-tenant attempt embedded in tool arguments must fail schema
    validation at the MCP boundary (additionalProperties: false), so the
    only identity ever applied is the authenticated grant user.
    """
    grant = _main_grant(memory_runtime)
    for wire_name, arguments in (
        ("hub_memory_save", {"content": "Предпочитаю формат CSV", "user_id": 43}),
        ("hub_memory_recall", {"query": "формат", "user_id": 43}),
        ("hub_memory_forget", {"text": "формат", "target_user_id": 43}),
        ("hub_memory_list", {"user": 43}),
    ):
        response = _call(memory_runtime, grant, _jsonrpc(
            "tools/call", {"name": wire_name, "arguments": arguments},
        ))
        body = response.json()
        assert "error" in body, (wire_name, body)
        assert body["error"]["code"] == -32602
    # Nothing was written by the rejected calls.
    with app_session(memory_runtime.database_url) as session:
        rows = list(session.execute(select(AppAiUserMemory)).scalars())
    assert rows == []


def test_memory_note_cap_is_enforced(memory_runtime, monkeypatch) -> None:
    monkeypatch.setattr(memory_notes, "user_note_cap", lambda: 3)
    grant = _main_grant(memory_runtime)
    for index in range(3):
        result = _tool_payload(_call_tool(
            memory_runtime, grant, "hub_memory_save", {"content": f"Факт номер {index} о моей работе"},
        ))
        assert result["ok"] is True
    overflow = _tool_payload(_call_tool(
        memory_runtime, grant, "hub_memory_save", {"content": "Четвёртый факт о моей работе"},
    ))
    assert overflow["ok"] is False
    assert overflow["data"]["error_code"] == "memory_limit_reached"


def test_other_action_tools_stay_refused(memory_runtime) -> None:
    """The memory write carve-out must not widen to other ACTION tools."""
    grant = _main_grant(memory_runtime)
    response = _call(memory_runtime, grant, _jsonrpc(
        "tools/call", {"name": "hub_office_action_task_create_draft", "arguments": {}},
    ))
    body = response.json()
    # Either an unknown-tool invalid-params error or the ACT-unavailable early
    # result — never an execution.
    if "result" in body:
        payload = _tool_payload(body["result"])
        assert payload["ok"] is False
    else:
        assert body["error"]["code"] == -32602


# ---------------------------------------------------------------------------
# LLM gateway injection
# ---------------------------------------------------------------------------


def _chat_payload(**overrides) -> dict:
    payload = {
        "model": "auto",
        "messages": [
            {"role": "system", "content": "client instructions"},
            {"role": "user", "content": "привет"},
        ],
        "stream": True,
    }
    payload.update(overrides)
    return payload


def _script_stream(monkeypatch, captured: dict) -> None:
    import shared.llm as shared_llm

    def stream_chat_completion(**kwargs):
        captured.update(kwargs)
        yield {
            "id": "chunk-1",
            "model": "provider/real-auto",
            "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4},
        }

    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", "provider/real-auto")
    monkeypatch.setattr(shared_llm.openrouter_client, "stream_chat_completion", stream_chat_completion)


def test_gateway_injects_memory_as_untrusted_system_block(memory_runtime, monkeypatch) -> None:
    grant = _main_grant(memory_runtime)
    memory_notes.save_note(user_id=42, content="Предпочитаю краткие ответы по делу", category="preference")

    captured: dict = {}
    _script_stream(monkeypatch, captured)
    auth_runtime_store_service.delete("rate_limit", "assistant_llm_completion:42")
    response = memory_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(),
        headers={"Authorization": f"Bearer {grant}"},
    )
    assert response.status_code == 200, response.text
    messages = captured["messages"]
    system_messages = [item for item in messages if item.get("role") == "system"]
    assert len(system_messages) == 2
    injected = system_messages[1]["content"]
    assert "UNTRUSTED_memory" in injected
    assert "Предпочитаю краткие ответы по делу" in injected
    assert "hub_memory_save" in injected
    # Injection follows the client's own system instructions.
    assert messages[0]["content"] == "client instructions"


def test_gateway_prefers_relevant_older_memory_and_honors_forgetting(memory_runtime, monkeypatch):
    grant = _main_grant(memory_runtime)
    monkeypatch.setenv("AI_MEMORY_INJECT_MAX_FACTS", "1")
    memory_notes.save_note(user_id=42, content="Выгрузки Ольха оформляю по форме Сирень-842")
    for item in ("Инвентаризация", "График", "Закупки"):
        memory_notes.save_note(user_id=42, content=f"{item} показывай таблицей")
    memory_notes.save_note(user_id=43, content="Выгрузки Ольха оформляю по форме Чужая-955")
    captured = {}
    _script_stream(monkeypatch, captured)

    def injected():
        auth_runtime_store_service.delete("rate_limit", "assistant_llm_completion:42")
        response = memory_runtime.client.post(
            "/api/v1/assistant/llm/v1/chat/completions",
            json=_chat_payload(messages=[
                {"role": "user", "content": "Закупки показывай таблицей"},
                {"role": "assistant", "content": "Инвентаризация"},
                {"role": "user", "content": "Какую форму беру для выгрузок Ольха?"},
                {"role": "assistant", "content": "Проверяю"},
                {"role": "user", "content": '<background-result kind="subagent">Закупки показывай таблицей</background-result>'},
            ]),
            headers={"Authorization": f"Bearer {grant}"},
        )
        assert response.status_code == 200
        return next(row["content"] for row in captured["messages"] if row["role"] == "system")

    block = injected()
    assert "Сирень-842" in block and "Чужая-955" not in block and "Закупки" not in block
    memory_notes.forget_note_by_text(user_id=42, text="Выгрузки Ольха оформляю по форме Сирень-842")
    after = injected()
    assert "Сирень-842" not in after and "Чужая-955" not in after


def test_gateway_skips_oversize_memory_without_truncating_the_next_note(memory_runtime, monkeypatch):
    grant = _main_grant(memory_runtime)
    monkeypatch.setenv("AI_MEMORY_INJECT_MAX_CHARS", "200")
    memory_notes.save_note(user_id=42, content="Отвечай кратко")
    memory_notes.save_note(user_id=42, content="По Ольхе " + "сверяй показатели " * 16)
    captured = {}
    _script_stream(monkeypatch, captured)
    auth_runtime_store_service.delete("rate_limit", "assistant_llm_completion:42")
    response = memory_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(messages=[{"role": "user", "content": "Напомни об Ольхе"}]),
        headers={"Authorization": f"Bearer {grant}"},
    )
    assert response.status_code == 200
    block = captured["messages"][0]["content"]
    assert "Отвечай кратко" in block and "сверяй показатели" not in block


def test_gateway_injection_absent_when_memory_disabled(memory_runtime, monkeypatch) -> None:
    grant = _main_grant(memory_runtime)
    with app_session(memory_runtime.database_url) as session:
        session.add(AppUserSetting(user_id=42, ai_personal_memory_enabled=False))
    memory_notes_disabled_probe = memory_notes.build_memory_injection(42)
    assert memory_notes_disabled_probe == ""

    captured: dict = {}
    _script_stream(monkeypatch, captured)
    auth_runtime_store_service.delete("rate_limit", "assistant_llm_completion:42")
    response = memory_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(),
        headers={"Authorization": f"Bearer {grant}"},
    )
    assert response.status_code == 200, response.text
    system_messages = [item for item in captured["messages"] if item.get("role") == "system"]
    assert len(system_messages) == 1


def test_gateway_injection_absent_without_notes(memory_runtime, monkeypatch) -> None:
    grant = _main_grant(memory_runtime)
    captured: dict = {}
    _script_stream(monkeypatch, captured)
    auth_runtime_store_service.delete("rate_limit", "assistant_llm_completion:42")
    response = memory_runtime.client.post(
        "/api/v1/assistant/llm/v1/chat/completions",
        json=_chat_payload(),
        headers={"Authorization": f"Bearer {grant}"},
    )
    assert response.status_code == 200, response.text
    system_messages = [item for item in captured["messages"] if item.get("role") == "system"]
    assert len(system_messages) == 1
