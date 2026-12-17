"""Reduce provider context only for self-contained, single-purpose OpenCode lookups."""
from __future__ import annotations

import re
from typing import Any


# Preserve name casing: "автора письма" needs mail tools, not just the directory.
# If a name or an equipment identifier is uncertain, leave the full catalog available.
_NAME = r"(?-i:[А-ЯЁ][а-яё]{1,39}(?:-[А-ЯЁ][а-яё]{1,39})?)"
_REFERENCE = r"(?:него|неё|нее|них|меня|автора|отправителя|исполнителя|руководителя|владельца|директора)"
_PERSON = rf"(?!{_REFERENCE}\b){_NAME}(?: {_NAME}){{0,2}}"
_IDENTIFIER = r"(?=[a-zа-яё0-9-]*[0-9])[a-zа-яё0-9][a-zа-яё0-9-]{1,39}"
_DIRECTORY = "hub_hub_directory_people_search"
_CARD = "hub_hub_itinvent_equipment_get_card"
_PRINTER = "hub_hub_mfu_device_status"
_TASK_STATE = r"(?:(?:открытые|активные|просроченные|закрытые|выполненные) )?"
_TASK_SEARCH = "hub_hub_office_tasks_search"
_OWNER_TOOLS = {"hub_hub_itinvent_employee_search", "hub_hub_itinvent_employee_list_equipment", "question"}
# A capitalized noun alone may be a location or department. Without an explicit
# employee label, only narrow for a recognizable surname in either name order.
_OWNER_SURNAME = r"(?-i:[А-ЯЁ][а-яё]{1,35}(?:(?:[оеё]в|[иы]н)(?:а|ой|ым)?|[сц]к(?:ий|ая|ого|ой|им)))\b"
_OWNER = rf"(?:сотрудника |(?=(?:{_NAME} )?{_OWNER_SURNAME})){_PERSON}"
_LOOKUPS = (
    (
        re.compile(
            rf"(?:(?:найди {_PERSON} [—-] в каком отделе (?:он|она) работает|в каком отделе работает {_PERSON}) "
            rf"и какая у (?:него|не[её]) должность|покажи отдел и должность (?:сотрудника )?{_PERSON})",
            re.IGNORECASE,
        ),
        {_DIRECTORY, "question"},
    ),
    (
        re.compile(
            rf"(?:(?:какая техника (?:числится|закреплена)|какое оборудование (?:числится|закреплено)) за "
            rf"|покажи (?:(?:всю )?технику|(?:вс[её] )?оборудование) ){_OWNER}(?: в itinvent)?",
            re.IGNORECASE,
        ),
        _OWNER_TOOLS,
    ),
    (
        re.compile(rf"(?:(?:покажи|найди|выведи)(?: мне)? мои|какие у меня) {_TASK_STATE}задачи", re.IGNORECASE),
        {_TASK_SEARCH, "question"},
    ),
    (
        # Only a standalone surname, not a project, a quoted title or an action after the lookup.
        re.compile(rf"(?:покажи|найди|выведи)(?: мне)? {_TASK_STATE}задачи "
                   r"(?-i:[А-ЯЁ][а-яё]{1,35}(?:[оеё]ва?|[иы]на?|[сц]к(?:ий|ая|ого|ой)))", re.IGNORECASE),
        {_TASK_SEARCH, "question"},
    ),
    (
        re.compile(rf"покажи комментарии к задаче с id {_IDENTIFIER}(?:\. ничего не меняй)?", re.IGNORECASE),
        {"hub_hub_office_tasks_get", "question"},
    ),

    (
        re.compile(
            rf"(?:(?:в каком (?:кабинете|отделе|подразделении) (?:сидит|работает)|"
            rf"какой (?:отдел|кабинет|(?:рабочий |внутренний )?телефон) у|какая должность у) {_PERSON}|"
            rf"{_PERSON} [—-] (?:уточни|найди) должность)"
            r"(?:[?.] (?:проверь|посмотри) в (?:кадровом )?справочнике(?: сотрудников)?| по (?:кадровому )?справочнику)?",
            re.IGNORECASE,
        ),
        {_DIRECTORY},
    ),
    (
        re.compile(rf"(?:(?:найди|покажи|подскажи) рабочую почту:?|какая рабочая почта у) {_PERSON}"
                   r"(?:[?.] не создавай письмо)?", re.IGNORECASE),
        {_DIRECTORY, "hub_hub_office_mail_contacts_resolve"},
    ),
    (
        re.compile(rf"(?:какой (?:логин|ник) в чате у {_PERSON}|найди в чате пользователя {_PERSON}"
                   r"(?:[?.] какой у него (?:ник|логин))?)", re.IGNORECASE),
        {"hub_hub_chat_users_search"},
    ),
    (
        re.compile(rf"(?:(?:какой серийный номер у (?:техники|ноутбука|монитора|компьютера|принтера|мфу)|"
                   rf"найди (?:инвентарник|инвентарный номер) по серийному номеру) (?:№ ?)?{_IDENTIFIER}|"
                   rf"найди по серийному номеру (?:№ ?)?{_IDENTIFIER} (?:инвентарник|инвентарный номер))(?: в itinvent)?",
                   re.IGNORECASE),
        {_CARD, "hub_hub_itinvent_equipment_search"},
    ),
    (
        re.compile(r"сколько (?:процентов )?тонера (?:осталось )?в (?:мфу|принтере)"
                   rf" (?:с (?:инвентарником|инвентарным номером) (?:№ ?)?|№ ?){_IDENTIFIER}", re.IGNORECASE),
        {_PRINTER},
    ),
    (
        re.compile(r"(?:покажи (?:мою технику|мо[её] оборудование)|какая техника за мной числится|"
                   r"что за (?:техника|оборудование) за мной числится|что за мной числится)(?: с инвентарными номерами)?",
                   re.IGNORECASE),
        {"hub_hub_me_equipment"},
    ),
    (
        re.compile(r'кто (?:прислал|отправил)(?: мне)? письмо (?:«[^«»\n]+»|"[^"\n]+")'
                   r'(?:[?.] (?:нужен|укажи) (?:адрес|email|e-mail) отправителя)?', re.IGNORECASE),
        {"hub_hub_office_mail_search", "hub_hub_office_mail_get_message"},
    ),
)


def focus_lookup_tools(payload: dict[str, Any]) -> None:
    # This is a provider hint, never an ACL. Keep the original definitions, in
    # order, and never synthesize a tool missing from the client's catalog.
    tools = payload.get("tools")
    if not tools or payload.get("tool_choice") not in (None, "auto"):
        return
    messages = payload["messages"]
    turns = [m for m in messages if m["role"] != "system"]
    if not turns or turns[0]["role"] != "user":
        return
    last_user = max(i for i, m in enumerate(turns) if m["role"] == "user")
    text = turns[last_user].get("content")
    if not isinstance(text, str) or len(text) > 240 or "\n" in text:
        return
    query = text.strip().rstrip("?.!")
    for pattern, required in _LOOKUPS:
        if not pattern.fullmatch(query):
            continue
        own_equipment = required == {"hub_hub_me_equipment"}
        # Only the standalone own-equipment lookup stays focused after earlier
        # turns; every other pattern still requires a single-turn conversation.
        if last_user and not own_equipment:
            return
        current_turn = turns[last_user:]
        keep = required | {"question"}
        if _PRINTER in required:
            # The device card can disambiguate a printer when inventory access is available.
            keep.add(_CARD)
        if not required.issubset(t["function"]["name"] for t in tools):
            return
        if any(call["function"]["name"] not in keep for m in current_turn for call in m.get("tool_calls") or []):
            return
        payload["tools"] = [t for t in tools if t["function"]["name"] in keep]
        if required == {_DIRECTORY}:
            payload["messages"] = [
                {"role": "system", "content": "При однозначном совпадении верни только значение запрошенного поля "
                 "из справочника без склонения. Не цитируй остальные поля карточки, даже в скобках."},
                *messages,
            ]
        if required == _OWNER_TOOLS:
            payload["messages"] = [
                {"role": "system", "content": "Ищи владельца в ITinvent по фамилии в именительном падеже. "
                 "При нескольких совпадениях уточни через question. Используй только полученный owner_no "
                 "и продолжай с offset=next_offset до конца списка."},
                *messages,
            ]
        if own_equipment:
            payload["messages"] = [
                {"role": "system", "content": "Покажи список техники на русском языке, без писем, адресатов и файлов. "
                 "Следуй next_offset до конца списка через me.equipment. Не выдавай часть за весь список."},
                *messages,
            ]
        return
