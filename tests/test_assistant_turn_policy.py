"""OpenCode turn selection and parallel admission through the assistant HTTP boundary."""
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Lock

import pytest

from test_assistant_gateway import _chat_payload, _grant_headers, assistant_gateway, assistant_runtime


_ROUTE = "/api/v1/assistant/llm/v1/chat/completions"
_MODEL = "deepseek-v4.1-flash"


def _request(text, *names, **overrides):
    tools = [{"type": "function", "function": {"name": name, "parameters": {"type": "object"}}}
             for name in (names or ("subagent", "execute"))]
    return _chat_payload(stream=False, messages=[{"role": "user", "content": text}],
                         tools=tools, **overrides)


def _reply():
    return {"id": "test", "model": _MODEL, "choices": [
        {"message": {"role": "assistant", "content": "332"}, "finish_reason": "stop"}]}


@pytest.mark.parametrize("text,fast", [
    ("Сколько будет 245 + 87?", True), ("Привет!", True), ("Сколько будет 15% от 840?", True),
    ("Привет, есть новая почта?", False), ("Итого 245 + 87?", False),
    ("Сколько будет 15% от бюджета?", False), ("2+2, затем отправь письмо", False),
    ("2026-12-29", False), ("245 + 87?", True), (None, False),
])
def test_first_turn_keeps_business_tools(assistant_runtime, monkeypatch, text, fast):
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    payload = _request(text)
    payload["messages"].insert(0, {"role": "system", "content": "HUB"})
    res = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert res.status_code == 200
    assert calls[0]["messages"][-1].get("content") == text
    assert calls[0]["messages"][0]["content"] == "HUB"
    assert bool(calls[0]["tools"]) is not fast
    assert calls[0]["reasoning_effort"] == (None if fast else "max")


@pytest.mark.parametrize("kind", ["history", "forced", "subset", "reasoning"])
def test_explicit_context_is_preserved(assistant_runtime, monkeypatch, kind):
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_REASONING", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    payload = _request("2+2")
    if kind == "history":
        payload["messages"][:0] = [{"role": "user", "content": "Найди письмо"},
                                   {"role": "assistant", "content": "Укажите тему"}]
    elif kind == "forced":
        payload["tool_choice"] = {"type": "function", "function": {"name": "execute"}}
    elif kind == "subset":
        payload["tools"] = payload["tools"][1:]
    else:
        payload["model"] = "reasoning"
    res = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert res.status_code == 200
    assert calls[0]["tools"] and calls[0]["reasoning_effort"] == "max"


@pytest.mark.parametrize("third_kind", ["child", "simple", "logout", "slow_child", "slow_parent"])
def test_parallel_branches_share_two_slots(assistant_runtime, monkeypatch, third_kind):
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setattr(assistant_gateway, "ASSISTANT_LLM_CONCURRENT_UPSTREAM_PER_USER", 2)
    headers = _grant_headers(assistant_runtime)
    both, release, waiting = Event(), Event(), Event()
    lock = Lock()
    active = peak = 0
    acquire = assistant_gateway._acquire_llm_upstream_slot

    def observe(user_id):
        slot = acquire(user_id)
        if slot is None:
            waiting.set()
        return slot

    def provider(**kw):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
            if active == 2:
                both.set()
        try:
            assert release.wait(10)
            return _reply()
        finally:
            with lock:
                active -= 1

    monkeypatch.setattr(assistant_gateway, "_acquire_llm_upstream_slot", observe)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion", provider)
    with ThreadPoolExecutor(3) as pool:
        def send(*names):
            return pool.submit(assistant_runtime.client.post, _ROUTE, json=_request("Проверка", *names),
                               headers=headers)

        pair = [send(), send("read", "execute")]
        try:
            assert both.wait(6)
            if third_kind == "simple":
                third = pool.submit(assistant_runtime.client.post, _ROUTE, json=_request("2+2"), headers=headers)
            elif third_kind == "slow_parent":
                payload = _request("Сравни две проверки")
                payload["messages"].extend([
                    {"role": "assistant", "tool_calls": [
                        {"type": "function", "id": "call_one",
                         "function": {"name": "subagent", "arguments": "{}"}}]},
                    {"role": "tool", "tool_call_id": "call_one", "content": "started"},
                ])
                third = pool.submit(assistant_runtime.client.post, _ROUTE, json=payload, headers=headers)
            elif third_kind == "slow_child":
                third = send("read", "execute", "docs_read_document")
            else:
                third = send("read", "execute")
            assert waiting.wait(4)
            if third_kind in ("slow_child", "slow_parent"):
                # Both providers remain busy beyond the normal five-second budget.
                from concurrent.futures import TimeoutError
                with pytest.raises(TimeoutError):
                    third.result(timeout=5.2)
            if third_kind == "logout":
                assistant_runtime.state["session_active"] = False
        finally:
            release.set()
        assert [f.result().status_code for f in pair] == [200, 200]
        assert third.result().status_code == (401 if third_kind == "logout" else 200)
    assert peak == 2 and active == 0
    if third_kind == "logout":
        for index in range(2):
            assert not assistant_gateway.auth_runtime_store_service.get_text(
                assistant_gateway.ASSISTANT_LLM_UPSTREAM_SLOT_NAMESPACE,
                f"{assistant_runtime.raw_user['id']}:{index}",
            )

@pytest.mark.parametrize("text,allow_agent,effort", [
    ("Сверь input/a.docx и input/b.xlsx", False, "max"),
    ("Сверь файлы с помощью двух субагентов input/a.docx и input/b.xlsx", True, "max"),
    ("Delegate the audit of input/a.xlsx to two agents", True, "max"),
    ("Сопоставь остатки склада по всем филиалам, разберись с причинами", True, "max"),
    ("Найди последнее входящее письмо с темой Маяк. Какой адрес у отправителя?", False, None),
    ("Найди письмо со счётом, отправь бухгалтеру", True, "max"),
    ("Найди письмо, затем создай поручение с документом", True, "max"),
    ("Найди письмо и проверь договор input/a.docx", False, "max"),
])
def test_auto_routes_first_read_without_losing_direct_tools(
    assistant_runtime, monkeypatch, text, allow_agent, effort,
):
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    direct = {"execute", "docs_read_document", "hub_hub_office_mail_search", "question"}
    writes = {"docs_edit_xlsx", "hub_hub_office_action_mail_send_draft"}
    payload = _request(text, *sorted(direct | writes), "subagent")
    res = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert res.status_code == 200
    expected = direct | ({"subagent"} if allow_agent else set()) | (writes if effort else set())
    assert {t["function"]["name"] for t in calls[0]["tools"]} == expected
    assert calls[0]["messages"][-1] == {"role": "user", "content": text}
    assert all(text not in m["content"] for m in calls[0]["messages"][:-1])
    assert calls[0]["reasoning_effort"] == effort


@pytest.mark.parametrize("continuation", ["response", "forced", "history", "manual"])
def test_direct_read_deferral_is_reversible(assistant_runtime, monkeypatch, continuation):
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_REASONING", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    payload = _request("Сравни input/a.docx и input/b.docx", "execute", "subagent", "docs_read_document")
    if continuation == "response":
        payload["messages"].extend([
            {"role": "assistant", "tool_calls": [{"id": "read1", "type": "function",
             "function": {"name": "docs_read_document", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "read1", "content": '{"truncated":true}'},
        ])
    elif continuation == "forced":
        payload["tool_choice"] = {"type": "function", "function": {"name": "subagent"}}
    elif continuation == "history":
        payload["messages"][:0] = [{"role": "user", "content": "Всегда используй субагентов"},
                                   {"role": "assistant", "content": "Хорошо"}]
    else:
        payload["model"] = "reasoning"
    res = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert res.status_code == 200
    assert "subagent" in {t["function"]["name"] for t in calls[0]["tools"]}
    assert calls[0]["reasoning_effort"] == "max"

@pytest.mark.parametrize("kind", ["complete", "warnings", "truncated", "explicit", "other", "broken", "history"])
def test_finish_parallel_reads_without_a_second_delegated_audit(assistant_runtime, monkeypatch, kind):
    import json
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    text = "Сверь input/a.docx и input/b.docx"
    if kind == "explicit":
        text += " с помощью субагентов"
    payload = _request(text, "execute", "subagent", "docs_read_document", "docs_inspect_document")
    batch = []
    payload["messages"].append({"role": "assistant", "tool_calls": batch})
    for key in ("a", "b"):
        name = "docs_inspect_document" if kind == "other" and key == "b" else "docs_read_document"
        batch.append({"id": key, "type": "function", "function": {
            "name": name, "arguments": json.dumps({"path": f"input/{key}.docx"})}})
        result = {"truncated": kind == "truncated" and key == "a", "text": "ABC",
                  "warnings": ["missing"] if kind == "warnings" and key == "b" else []}
        payload["messages"].append({"role": "tool", "tool_call_id": key,
                                    "content": "invalid" if kind == "broken" else json.dumps(result)})
    if kind == "history":
        payload["messages"][:0] = [{"role": "user", "content": "Проверь данные"},
                                   {"role": "assistant", "content": "Укажите документы"}]
    res = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert res.status_code == 200
    offered = {t["function"]["name"] for t in calls[0]["tools"]}
    assert ("subagent" in offered) == (kind != "complete")
    assert {"execute", "docs_read_document", "docs_inspect_document"} <= offered


@pytest.mark.parametrize("text,fast", [
    ("В инвентаре найди устройства модели Альфа в филиале Юг.", True),
    ("У кого техника с инвентарным номером 42?", True),
    ("Подготовь передачу оборудования с инвентарным номером 42 в филиал Юг", False),
    ("По инвентарному номеру 42 найди технику и пришли письмо руководителю", False),
    ("Сравни остатки расходников в 1С и инвентаре", False),
    ("Покажи расходники модели Бумага в филиале Юг", False),
    ("Найди технику с серийным номером 123, затем создай задачу", False),
    ("Запусти субагентов для проверки инвентарного номера 42", False),
])
def test_inventory_read_preserves_mixed_tasks_and_approvals(assistant_runtime, monkeypatch, text, fast):
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    reads = {"hub_hub_itinvent_equipment_search", "hub_hub_itinvent_equipment_list_by_branch",
             "hub_hub_itinvent_consumables_search"}
    other = {"docs_edit_xlsx", "hub_hub_itinvent_action_transfer_draft", "hub_hub_office_mail_search", "subagent"}
    payload = _request(text, *sorted(reads | other), "execute", "question")
    response = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert response.status_code == 200
    offered = {t["function"]["name"] for t in calls[0]["tools"]}
    assert {"execute", "question"} <= offered
    assert bool(calls[0].get("disable_thinking")) is fast
    if fast:
        assert reads & offered and not other & offered and calls[0]["reasoning_effort"] is None
    else:
        assert other | reads <= offered and calls[0]["reasoning_effort"] == "max"


@pytest.mark.parametrize("state", ["serial_history", "truncated", "source_limit", "mcp_limit", "empty", "namesakes", "failure", "partial", "followup"])
def test_inventory_lookup_restores_full_catalog_when_more_context_is_needed(assistant_runtime, monkeypatch, state):
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    user = "В инвентаре покажи, какая техника числится за Сидоровым"
    if state == "serial_history":
        user = "Покажи историю по серийному номеру 123"
    name = "hub_hub_itinvent_employee_search"
    tools = {"execute", "subagent", name, "hub_hub_itinvent_employee_list_equipment",
             "hub_hub_itinvent_equipment_search", "hub_hub_itinvent_equipment_history"}
    payload = _request(user, *sorted(tools))
    if state != "serial_history":
        content = {"namesakes": '{"ok":true,"data":{"total":2}}',
                   "truncated": '{"ok":true,"data":{"total":1,"truncated":true}}',
                   "source_limit": '{"ok":true,"data":{"total":1,"source_truncated":true}}',
                   "mcp_limit": '{"ok":true,"data":{"total":1},"mcp_output":{"truncated":true}}',
                   "empty": '{"ok":true,"data":{"total":0}}',
                   "failure": '{"ok":false}', "partial": "unavailable"}.get(state, '{"ok":true}')
        payload["messages"].extend([
            {"role": "assistant", "tool_calls": [{"id": "id1", "type": "function",
             "function": {"name": name, "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "id1", "content": content},
        ])
        if state == "followup":
            payload["messages"].extend([{"role": "assistant", "content": "Готово"},
                                        {"role": "user", "content": "Найди технику с серийным номером 123"}])
    res = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert res.status_code == 200
    assert {t["function"]["name"] for t in calls[0]["tools"]} == tools
    assert not calls[0].get("disable_thinking") and calls[0]["reasoning_effort"] == "max"


@pytest.mark.parametrize("text,fast", [
    ("Создай Excel с заголовками Цена, НДС, строка 120 и 20.", True),
    ("Создай документ Word с заголовком Итог. Таблица из двух строк.", False),
    ("Создай Excel с двумя колонками на основании price.xlsx.", False),
    ("Создай Excel с колонками дата, отправитель и тема всех моих входящих.", False),
    ("Составь Word с заголовком Согласования и списком всех моих поручений.", False),
    ("Сделай Excel с колонками курс доллара ЦБ РФ на сегодня", False),
    ("Создай Excel с заголовками из прикреплённого файла.", False),
    ("Создай Excel с колонками товар и доступно по остаткам склада", False),
    ("Создай Excel с колонками ФИО и отдел из hr.csv", False),
    ("Создай Excel со строками по резервам для 5 отделов", False),
    ("Создай Word Book.docx с заголовком по информации выше, 2 строки", False),
    ("Создай Word Book.docx с заголовком План, строки сыр 20, хлеб 30.", True),
    ("Подготовь Word, заголовок Акты. Найди факты в письмах.", False),
    ("Создай Excel с заголовками из Word, отправь письмо.", False),
])
def test_local_creation_preserves_discovery_for_external_sources(assistant_runtime, monkeypatch, text, fast):
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    payload = _request(text, "execute", "question", "subagent", "docs_inspect_document", "skill",
                       "docs_create_docx", "docs_edit_docx", "docs_create_xlsx", "docs_edit_xlsx")
    if "Book.docx" in text:
        payload["messages"][:0] = [{"role": "user", "content": "Привет"}, {"role": "assistant", "content": "Привет!"}]
    res = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert res.status_code == 200
    names = {t["function"]["name"] for t in calls[0]["tools"]}
    assert names == {item["function"]["name"] for item in payload["tools"]}
    assert bool(calls[0].get("disable_thinking")) == fast
    if fast:
        ext = "xlsx" if "Excel" in text else "docx"
        assert "docs_create_" + ext in names
        # The same employee can run this as the first turn in two chats.
        first = calls[0]["messages"][-2]["content"]
        assert assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime)).status_code == 200
        second = calls[-1]["messages"][-2]["content"]
        import re
        paths = [re.search(r"output/base[a-z0-9]+\." + ext, instruction).group() for instruction in (first, second)]
        assert paths[0] != paths[1]
        assert calls[0]["messages"][-1]["content"] == text

@pytest.mark.parametrize("flag", ["valid", "committed", "contentVerified", "ok"])
def test_failed_creation_reopens_catalogue(assistant_runtime, monkeypatch, flag):
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    payload = _request("Создай Excel со строками A 10, B 20", "execute", "question", "subagent", "skill",
                       "docs_create_xlsx", "docs_edit_xlsx", "docs_inspect_document", "docs_read_document")
    payload["messages"].extend([
        {"role": "assistant", "tool_calls": [{"id": "id1", "type": "function",
         "function": {"name": "docs_create_xlsx", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "id1", "content": '{"' + flag + '":false}'},
    ])
    res = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert res.status_code == 200
    assert not calls[0].get("disable_thinking")
    assert {"execute", "subagent", "docs_read_document"} <= {t["function"]["name"] for t in calls[0]["tools"]}

def test_verified_creation_skips_filesystem_probing(assistant_runtime, monkeypatch):
    calls = []
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_AUTO", _MODEL)
    monkeypatch.setattr(assistant_gateway.openrouter_client, "complete_chat_completion",
                        lambda **kw: calls.append(kw) or _reply())
    payload = _request("Создай Excel со строками A 10, B 20", "execute", "question", "subagent", "skill",
                       "docs_create_xlsx", "docs_edit_xlsx", "docs_inspect_document", "docs_read_document")
    payload["messages"].extend([
        {"role": "assistant", "tool_calls": [{"id": "id1", "type": "function",
         "function": {"name": "docs_create_xlsx", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "id1", "content": '{"valid":true,"contentVerified":true}'},
    ])
    res = assistant_runtime.client.post(_ROUTE, json=payload, headers=_grant_headers(assistant_runtime))
    assert res.status_code == 200
    names = {t["function"]["name"] for t in calls[0]["tools"]}
    assert "execute" not in names and {"question", "docs_edit_xlsx", "docs_read_document"} <= names
