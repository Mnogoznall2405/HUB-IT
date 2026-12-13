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
_LOOKUPS = (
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
        re.compile(r"(?:покажи (?:мою технику|моё оборудование)|какая техника за мной числится|"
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
    if not turns or turns[0]["role"] != "user" or any(m["role"] == "user" for m in turns[1:]):
        return
    text = turns[0].get("content")
    if not isinstance(text, str) or len(text) > 240 or "\n" in text:
        return
    query = text.strip().rstrip("?.!")
    for pattern, required in _LOOKUPS:
        if not pattern.fullmatch(query):
            continue
        keep = required | {"question"}
        if _PRINTER in required:
            # The device card can disambiguate a printer when inventory access is available.
            keep.add(_CARD)
        if not required.issubset(t["function"]["name"] for t in tools):
            return
        if any(call["function"]["name"] not in keep for m in turns for call in m.get("tool_calls") or []):
            return
        payload["tools"] = [t for t in tools if t["function"]["name"] in keep]
        if required == {_DIRECTORY}:
            payload["messages"] = [
                {"role": "system", "content": "При однозначном совпадении верни только значение запрошенного поля "
                 "из справочника без склонения. Не цитируй остальные поля карточки, даже в скобках."},
                *messages,
            ]
        return
