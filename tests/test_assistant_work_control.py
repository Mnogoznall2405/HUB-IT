"""The work surface requires a fresh portal login, binding and the user's own latest turn."""
import asyncio
from concurrent.futures import ThreadPoolExecutor

import pytest

from backend.assistant_gateway import grants, history, router, server_work
from test_assistant_mcp_shared_actions import act_runtime, task_directory, v4_gate
from test_assistant_gateway import (
    _history_headers, _ses, _user_headers, assistant_history_db, assistant_runtime,
)


@pytest.fixture()
def surface(assistant_runtime, assistant_history_db, monkeypatch):
    r = assistant_runtime
    r.raw_user["custom_permissions"] = ["chat.ai.sandbox", "chat.ai.use", "chat.read"]
    monkeypatch.setattr(router, "_SHARED_RELAY_ENABLED", True)
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("HUB_SHARED_OPENCODE_BACKGROUND", "1")
    r.base = "/api/v1/assistant"
    r.sid, r.key = _ses("d"), "msg_office"
    r.headers = _history_headers(r)
    r.get = lambda: r.client.get(r.base + "/work", headers=r.headers, params={"session_id": r.sid})
    r.stop = lambda: r.client.post(r.base + "/work/stop", headers=r.headers,
                                    json={"session_id": r.sid, "input_id": r.key})
    r.uid = r.raw_user["id"]
    token, _ = grants.issue_assistant_grant(user_id=r.uid, session_id=r.session_id)
    r.grant = grants.shared_action_grant(grants.verify_assistant_grant(token))
    history.store_turn(r.uid, history.HistoryWrite(
        session_id=r.sid, input_id=r.key, text="Чувствительный текст", expected_position=0))
    return r


def test_server_work_requires_live_own_binding_and_relay(surface, monkeypatch):
    r = surface
    def binding():
        return r.client.get(r.base + "/session-binding", headers=_user_headers(r)).json()

    assert binding()["serverWork"] is True
    assert r.get().json() == {"work": None}
    server_work.admit(r.uid + 1, r.sid, r.key, r.grant)
    assert r.stop().status_code == 409
    server_work.admit(r.uid, r.sid, r.key, r.grant)
    assert r.get().json()["work"]["can_stop"]
    assert r.client.get(r.base + "/work", params={"session_id": r.sid}).status_code == 401
    assert r.client.post(r.base + "/work/stop", headers=_user_headers(r),
                         json={"session_id": r.sid, "input_id": r.key}).status_code == 409
    r.sid = _ses("q")
    assert r.get().json() == {"work": None} and r.stop().status_code == 409
    monkeypatch.delenv("HUB_SHARED_OPENCODE_BACKGROUND")
    assert "serverWork" not in binding() and r.get().status_code == 403
    monkeypatch.setenv("HUB_SHARED_OPENCODE_BACKGROUND", "1")
    from test_assistant_mcp_act_draft import _strip_viewer_baseline
    _strip_viewer_baseline(monkeypatch, "chat.ai.use")
    r.raw_user["custom_permissions"] = ["chat.ai.sandbox"]
    assert "serverWork" not in binding() and r.stop().status_code == 403


@pytest.mark.parametrize("mode", ["stop", "done", "stale", "lost"])
def test_control_one_turn_across_sessions(surface, monkeypatch, mode):
    r = surface
    server_work.admit(r.uid, r.sid, r.key, r.grant)
    owner = r.uid, r.sid, r.key
    r.active_sessions.add("another-login")
    r.headers = _history_headers(r, "another-login")
    work = {"steps": ["docs_create_xlsx"], "files": [{"name": "private.xlsx", "size": 21, "sha256": "1" * 64}]}
    history.store_turn(r.uid, history.HistoryWrite(
        session_id=r.sid, input_id=r.key, text="Чувствительный ответ", progress=True, work=work))
    response = r.get()
    assert response.headers["cache-control"] == "no-store"
    assert not any(token in response.text for token in ("Чувствительный", "private.xlsx", "docs_create", "grant"))
    view = response.json()["work"]
    assert view["status"] == "running" and view["steps"] == view["files"] == 1
    assert view["input_id"] == r.key and view["can_stop"]

    def complete(text):
        history.store_turn(r.uid, history.HistoryWrite(
            session_id=r.sid, input_id=r.key, text=text, reply_id="msg_reply"))

    if mode == "stale":
        complete("Ответ")
        history.store_turn(r.uid, history.HistoryWrite(
            session_id=r.sid, input_id="msg_new", text="Другой запрос", expected_position=1))
        server_work.admit(r.uid, r.sid, "msg_new", r.grant)
        assert r.stop().status_code == 409 and r.get().json()["work"]["status"] == "running"
        return
    with ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(lambda _: r.stop(), range(2)))
    assert all(x.json()["work"]["status"] == "stopping" for x in responses)
    if mode == "done":
        complete("Успел закончить")
        assert r.get().json()["work"]["status"] == "done"
        return
    seen = []
    class Channel:
        async def interrupt(self, sid):
            seen.append(sid)
            if mode == "lost":
                raise TimeoutError

    from backend.assistant_gateway import work_control
    asyncio.run(work_control.interrupt_if_requested(Channel(), owner))
    asyncio.run(work_control.interrupt_if_requested(Channel(), owner))
    assert seen == [r.sid]
    assert r.get().json()["work"]["status"] == "stopping"
    complete("")
    finished = r.get().json()["work"]
    assert finished["status"] == "stopped" and finished["files"] == 1 and not finished["can_stop"]

@pytest.mark.parametrize("decision", ["cancel", "confirm", "stop", "race"])
def test_waiting_card_status_and_atomic_stop(act_runtime, v4_gate, task_directory, monkeypatch, decision):
    from test_assistant_mcp_shared_actions import (
        _desktop_app, _meta, _payload, _task_args, _v4_payload, _v4_user, assistant_mcp,
        TAB_A, TASK_DRAFT, TestClient,
    )
    from threading import Barrier

    monkeypatch.setenv("HUB_SHARED_OPENCODE_BACKGROUND", "1")
    monkeypatch.setattr(router, "_SHARED_RELAY_ENABLED", True)
    monkeypatch.setattr(router.session_service, "is_session_active_for_user", lambda *a, **k: True)
    monkeypatch.setattr("backend.ai_chat.action_cards.hub_service.create_task", lambda **kw: {"id": "test"})
    user = _v4_user(extra_permissions=["chat.write"])
    token, _ = grants.issue_assistant_grant(user_id=99, session_id="login-a")
    grant = grants.shared_action_grant(grants.verify_assistant_grant(token))
    initial = {"session_id": TAB_A, "input_id": "msg_original"}
    history.store_turn(99, history.HistoryWrite(**initial, text="Задача, затем отчёт", expected_position=0))
    server_work.admit(99, TAB_A, "msg_original", grant)
    response = assistant_mcp._handle_tools_call(
        claims=grants.verify_assistant_grant(grant), user=user, user_payload=_v4_payload(user),
        params={"name": assistant_mcp.mcp_tool_name(TASK_DRAFT),
                "arguments": {**_task_args(), "continue_after_confirmation": True},
                "_meta": {**_meta(), "hub/admittedInputID": "msg_original"}})
    card = _payload(response)["data"]["action_card"]["pending_action_id"]
    history.store_turn(99, history.HistoryWrite(**initial, reply_id="msg_reply",
                                                 text="Подтвердите", work={"cards": [card]}))
    app = _desktop_app(user, "login-b")
    app.include_router(router.router, prefix="/assistant")
    app.dependency_overrides[router._assistant_permission] = lambda: user
    headers = {"X-Hub-Binding-Id": grants.assistant_binding_id(99, grants.assistant_session_generation("login-b"))}
    with TestClient(app) as portal:
        def view():
            return portal.get("/assistant/work", params={"session_id": TAB_A}, headers=headers).json()["work"]

        def stop():
            return portal.post("/assistant/work/stop", json=initial, headers=headers)

        def resume():
            return portal.post("/assistant/history", headers=headers, json={
                "session_id": TAB_A, "input_id": "msg_hub" + card.replace("-", ""),
                "text": "Продолжи", "expected_position": 1,
            })

        assert view()["status"] == "waiting" and view()["can_stop"]
        if decision == "stop":
            assert stop().json()["work"]["status"] == "stopped"
            assert resume().status_code == 409
            return
        verb = "cancel" if decision == "cancel" else "confirm"
        assert portal.post("/api/v1/chat/ai/actions/" + card + "/" + verb).status_code == 200
        if decision == "cancel":
            assert view()["status"] == "interrupted" and not view()["can_stop"]
            return
        assert view()["status"] == "running"
        if decision == "confirm":
            assert resume().status_code == 200 and stop().status_code == 409
            return
        gate = Barrier(2)
        def click(action):
            gate.wait(timeout=10)
            return action().status_code

        with ThreadPoolExecutor(2) as pool:
            outcomes = list(pool.map(click, (stop, resume)))
        assert sorted(outcomes) == [200, 409]
        assert len(history.list_session_turns(99, TAB_A, None)) == (1 if outcomes[0] == 200 else 2)
