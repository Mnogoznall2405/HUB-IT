"""Isolated race between the server runner and an ordinary client reservation."""
import asyncio
import hashlib
import json
from unittest.mock import Mock

import pytest

from backend.assistant_gateway import grants, history, router, server_work
from test_assistant_mcp_shared_actions import (
    _desktop_app, _meta, _payload, _task_args, _v4_payload, _v4_user, act_runtime,
    assistant_mcp, TAB_A, TASK_DRAFT, task_directory, TestClient, v4_gate,
)


@pytest.mark.parametrize("case", ["offline", "competing", "client", "revoked", "lost_ack", "changed", "export_error", "busy", "long", "gone"])
def test_offline_after_http_confirm(act_runtime, v4_gate, task_directory, monkeypatch, case):
    from backend.assistant_gateway import handoff_store

    monkeypatch.setenv("HUB_SHARED_OPENCODE_BACKGROUND", "1")
    monkeypatch.setenv("HUB_SHARED_OPENCODE_FILE_DAYS", "30")
    user = _v4_user(extra_permissions=["chat.write"])
    create = Mock(return_value={"id": "ok"})
    monkeypatch.setattr("backend.ai_chat.action_cards.hub_service.create_task", create)
    token, _ = grants.issue_assistant_grant(user_id=99, session_id="login-a")
    grant = grants.shared_action_grant(grants.verify_assistant_grant(token))
    uid, sid, key = 99, TAB_A, "msg_original"
    archive_case = case in ("export_error", "busy", "gone")
    content = b"sku,q"
    digest = hashlib.sha256(content).hexdigest()
    receipt = {"name": "table.csv", "size": len(content), "sha256": digest}
    prompt = "Создай задачу и только после подтверждения подготовь Excel"
    history.store_turn(uid, history.HistoryWrite(session_id=sid, input_id=key, text=prompt, expected_position=0))
    server_work.admit(uid, sid, key, grant)
    response = assistant_mcp._handle_tools_call(
        claims=grants.verify_assistant_grant(grant), user=user, user_payload=_v4_payload(user),
        params={"name": assistant_mcp.mcp_tool_name(TASK_DRAFT),
                "arguments": {**_task_args(), "continue_after_confirmation": True},
                "_meta": {**_meta(), "hub/admittedInputID": key}})
    card = _payload(response)["data"]["action_card"]["pending_action_id"]
    history.store_turn(uid, history.HistoryWrite(session_id=sid, input_id=key, reply_id="msg_reply",
                                                 text="Подтвердите", work={"cards": [card], "files": [receipt] if archive_case else []}))
    clock = history._now_ms() + 7000
    monkeypatch.setattr(history, "_now_ms", lambda: clock)
    job, = handoff_store.due()
    posted = []
    calls = []

    def authorize(claims, **kw):
        if case == "revoked":
            raise grants.AssistantGrantError("revoked")
        assert claims == grants.verify_assistant_grant(grant)
        return user

    class Channel:
        def __init__(self, *args):
            pass

        async def __aenter__(self):
            calls.append(1)
            return self

        async def __aexit__(self, *args):
            pass

        async def rows(self, session, input_id):
            assert session == sid and input_id == key
            parts = [{"type": "text", "text": "Подтвердите"}]
            if archive_case:
                doc = {"valid": True, "reopenedOk": True, "path": "output/table.csv",
                       "download": {"type": "file", "name": "table.csv"}, "sizeBytes": len(content), "sha256": digest}
                parts.append({"type": "tool", "id": "tool_1", "name": "docs_convert_document", "executed": False,
                              "state": {"status": "completed", "content": [{"type": "text", "text": json.dumps(doc)}]}})
            if case == "client" and not posted:
                history.store_turn(uid, history.HistoryWrite(
                    session_id=sid, input_id="msg_else", text="Новый запрос", expected_position=1))
            return [{"type": "idle", "outcome": "succeeded", "id": "msg_end"},
                    {"type": "assistant", "id": "msg_reply", "content": parts},
                    {"type": "user", "id": key, "text": "иной" if case == "changed" else prompt}]

        async def export(self, *args):
            if case == "gone" and len(calls) == 1:
                raise EOFError
            if case == "export_error" and not posted:
                raise TimeoutError
            return content

        async def wait(self, session, input_id, authorized, observed):
            nonlocal clock
            assert await authorized()
            if case == "long":
                clock += 16 * 60_000
                await authorized()
                await observed()
                assert history.pending_prompt(uid, session, input_id)
                with pytest.raises(history.HistoryConflict):
                    history.store_turn(uid, history.HistoryWrite(
                        session_id=sid, input_id="msg_else", text="Новый запрос", expected_position=2))
            if case in ("lost_ack", "long"):
                history.store_turn(uid, history.HistoryWrite(
                    session_id=sid, input_id=input_id, reply_id="msg_done", text="Готово"))

        async def prompt(self, session, body):
            posted.append(body)
            if case == "lost_ack":
                raise EOFError

    monkeypatch.setattr(router, "_load_user_for_grant", authorize)
    monkeypatch.setattr(server_work, "Channel", Channel)

    async def dispatch(parallel=False):
        await asyncio.gather(*(server_work.process({}, job) for _ in range(2 if parallel else 1)))

    save = Mock(side_effect=[None, "file"] if case == "busy" else ["file"])
    monkeypatch.setattr("backend.assistant_gateway.work_files.save_result", save)
    if not archive_case:
        asyncio.run(dispatch())
        assert not posted and not calls
    with TestClient(_desktop_app(user, "login-b")) as portal:
        confirmed = portal.post("/api/v1/chat/ai/actions/" + card + "/confirm")
        assert confirmed.status_code == 200 and confirmed.json()["status"] == "confirmed"
    asyncio.run(dispatch(case == "competing"))
    if case == "gone":
        assert not posted and len(history.list_session_turns(uid, sid, None)) == 1
    asyncio.run(dispatch())
    create.assert_called_once()
    expected = case in ("offline", "competing", "lost_ack", "export_error", "busy", "long", "gone")
    assert len(posted) == int(expected)
    turns = history.list_session_turns(uid, sid, None)
    if expected:
        assert len(turns) == 2 and turns[-1]["input_id"] == posted[0]["id"] == "msg_hub" + card.replace("-", "")
        assert "Не повторяй" in posted[0]["text"] and "Создай задачу" not in posted[0]["text"]
        if case in ("lost_ack", "long"):
            assert turns[-1]["reply"] == "Готово"
        else:
            clock += 90_000
            assert [x[2] for x in handoff_store.due()] == [posted[0]["id"]]
        if archive_case:
            assert save.call_count == (2 if case == "busy" else 1)
            assert server_work._read(uid, sid, key) is None
    else:
        assert len(turns) == (2 if case == "client" else 1)


def test_empty_helper_poll_never_extends_input_lock(act_runtime, v4_gate, monkeypatch):
    from backend.assistant_gateway import handoff_store

    monkeypatch.setenv("HUB_SHARED_OPENCODE_BACKGROUND", "1")
    token, _ = grants.issue_assistant_grant(user_id=99, session_id="login-a")
    grant = grants.shared_action_grant(grants.verify_assistant_grant(token))
    history.store_turn(99, history.HistoryWrite(session_id=TAB_A, input_id="msg_lost",
                                                text="Отчёт", expected_position=0))
    server_work.admit(99, TAB_A, "msg_lost", grant)
    clock = history._now_ms()
    monkeypatch.setattr(history, "_now_ms", lambda: clock)
    for delta in (7_000, 30_000, 900_000):
        clock += delta
        assert handoff_store.due()
    assert history.store_turn(99, history.HistoryWrite(
        session_id=TAB_A, input_id="msg_next", text="Другой вопрос", expected_position=1)) == 2
    assert history.pending_prompt(99, TAB_A, "msg_lost", server_probe=True) is None


@pytest.mark.parametrize("outcome", ["failed", "cancelled"])
def test_failed_archival_turn_releases_binding_only_after_matching_idle(act_runtime, v4_gate, monkeypatch, outcome):
    from backend.assistant_gateway import handoff_store

    monkeypatch.setenv("HUB_SHARED_OPENCODE_BACKGROUND", "1")
    monkeypatch.setenv("HUB_SHARED_OPENCODE_FILE_DAYS", "30")
    token, _ = grants.issue_assistant_grant(user_id=99, session_id="login-a")
    grant = grants.shared_action_grant(grants.verify_assistant_grant(token))
    uid, sid, key = 99, TAB_A, "msg_original"
    file = {"name": "partial.xlsx", "size": 20, "sha256": "a" * 64}
    history.store_turn(uid, history.HistoryWrite(session_id=sid, input_id=key, text="Отчёт", expected_position=0))
    server_work.admit(uid, sid, key, grant)
    history.store_turn(uid, history.HistoryWrite(session_id=sid, input_id=key, progress=True, text="Начал",
                                                 work={"files": [file]}))
    history.store_turn(uid, history.HistoryWrite(session_id=sid, input_id=key, reply_id="msg_end", text=""))
    clock = history._now_ms() + 7000
    monkeypatch.setattr(history, "_now_ms", lambda: clock)
    monkeypatch.setattr(router, "_load_user_for_grant", lambda *args, **kwargs: _v4_user())
    user = {"type": "user", "id": key, "text": "Отчёт"}
    doc = {"valid": True, "reopenedOk": True, "path": "output/partial.xlsx", "sizeBytes": file["size"],
           "sha256": file["sha256"], "download": {"type": "file", "name": file["name"]}}
    answer = {"type": "assistant", "id": "msg_answer", "content": [
        {"type": "tool", "executed": False, "name": "docs_create_xlsx", "id": "tool1",
         "state": {"status": "completed", "content": [{"type": "text", "text": json.dumps(doc)}]}}]}
    rows = [answer, user]

    class ReadOnlyChannel:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def rows(self, session, input_id):
            assert (session, input_id) == (sid, key)
            return rows

        async def export(self, *args):
            pytest.fail("A failed turn cannot publish an intermediate file")

        async def prompt(self, *args):
            pytest.fail("A failed turn cannot trigger another POST")

    monkeypatch.setattr(server_work, "Channel", lambda *args: ReadOnlyChannel())
    for terminal in (None, "msg_other", "msg_end"):
        if terminal:
            rows = [{"type": "idle", "outcome": outcome, "id": terminal}, answer, user]
        job, = handoff_store.due()
        asyncio.run(server_work._run({}, job))
        clock += 21_000
    assert handoff_store.due() == []
    assert server_work._read(uid, sid, key) is None
    assert history.list_session_turns(uid, sid, None)[0]["work"]["files"] == [file]
