"""Turn-level draft reporting. Intent hints can defer a shortcut, never authorize a tool."""
from __future__ import annotations

import re
from typing import Any

from backend.ai_chat.draft_policy import COMMUNICATION_DRAFTS
from backend.ai_chat.mail_reply import forward_requested, reply_requested
from backend.ai_chat.tools import context as tools


_LABELS = {
    tools.ITINVENT_TOOL_ACTION_CARTRIDGE_REPLACEMENT_DRAFT: "Замена картриджа",
    tools.ITINVENT_TOOL_ACTION_BATTERY_REPLACEMENT_DRAFT: "Замена батареи",
    tools.ITINVENT_TOOL_ACTION_COMPONENT_REPLACEMENT_DRAFT: "Замена комплектующей",
    tools.ITINVENT_TOOL_ACTION_PC_CLEANING_DRAFT: "Чистка ПК",
    tools.ITINVENT_TOOL_ACTION_CONSUMABLE_CONSUME_DRAFT: "Списание расходника",
    tools.ITINVENT_TOOL_ACTION_CONSUMABLE_QTY_DRAFT: "Изменение остатка",
    tools.ITINVENT_TOOL_ACTION_TRANSFER_DRAFT: "Передача оборудования",
    tools.ITINVENT_TOOL_ACTION_STATUS_CHANGE_DRAFT: "Изменение статуса",
    tools.ITINVENT_TOOL_ACTION_LOCATION_CHANGE_DRAFT: "Перемещение оборудования",
    tools.CHAT_TOOL_ACTION_MESSAGE_SEND_DRAFT: "Сообщение в чате",
    tools.OFFICE_TOOL_ACTION_MAIL_SEND_DRAFT: "Письмо",
    tools.OFFICE_TOOL_ACTION_MAIL_REPLY_DRAFT: "Ответ на письмо",
    tools.OFFICE_TOOL_ACTION_MAIL_FORWARD_DRAFT: "Пересылка письма",
    tools.OFFICE_TOOL_ACTION_TASK_CREATE_DRAFT: "Создание задачи",
    tools.OFFICE_TOOL_ACTION_TASK_UPDATE_DRAFT: "Изменение задачи",
    tools.OFFICE_TOOL_ACTION_TASK_COMMENT_DRAFT: "Комментарий к задаче",
    tools.OFFICE_TOOL_ACTION_TASK_STATUS_DRAFT: "Статус задачи",
    tools.HELPDESK_TOOL_REQUEST_DRAFT: "Заявка в ИТ",
}


def split_dictation(text: str) -> tuple[str, str]:
    parts = re.split(r"[:\n]", text.casefold(), maxsplit=1)
    header = parts[0]
    if len(parts) == 2 and (reply_requested(header) or forward_requested(header) or (
        re.search(r"\b(?:напиши|отправь|сообщи|подготовь|составь)\w*\b", header)
        and re.search(r"\b(?:чат\w*|сообщени\w*|письм\w*|по почте|на почту)\b", header)
    )):
        return header, parts[1]
    return text.casefold(), ""


def requested_drafts(text: str) -> set[str]:
    """Recognize explicit additional steps, not just nouns in a work description."""
    text, _ = split_dictation(text)
    text = " ".join(text.split())
    # A task or ticket about maintenance is not a request to record the work itself.
    work = re.sub(
        r"\b(?:задачу|задачи|заявку|обращение)\s+"
        r"(?:в (?:ит|it|helpdesk|техподдержку|службу поддержки) )?"
        r"(?:о|на|по|для|про) (?:замен[аеуы]|чистк[аеуи])\b",
        " ", text,
    )
    requested = set()
    if re.search(r"\b(?:замен[аиуеы]|заменить|поменяй)\b", work):
        if re.search(r"\b(?:картридж|тонер)", work):
            requested.add(tools.ITINVENT_TOOL_ACTION_CARTRIDGE_REPLACEMENT_DRAFT)
        elif re.search(r"\bбатаре", work):
            requested.add(tools.ITINVENT_TOOL_ACTION_BATTERY_REPLACEMENT_DRAFT)
        else:
            requested.add(tools.ITINVENT_TOOL_ACTION_COMPONENT_REPLACEMENT_DRAFT)
    if re.search(r"\b(?:чистк[ауи]|почисти)\b", work):
        requested.add(tools.ITINVENT_TOOL_ACTION_PC_CLEANING_DRAFT)
    if re.search(r"(?<!\bне )\b(?:спиши(?:те)?|списать|оформи\w* списание)\b", text):
        requested.add(tools.ITINVENT_TOOL_ACTION_CONSUMABLE_CONSUME_DRAFT)
    if re.search(r"\b(?:пополни|установи\w* остаток|измени\w* остаток)\b", text):
        requested.add(tools.ITINVENT_TOOL_ACTION_CONSUMABLE_QTY_DRAFT)
    if forward_requested(text):
        requested.add(tools.OFFICE_TOOL_ACTION_MAIL_FORWARD_DRAFT)
    elif reply_requested(text):
        requested.add(tools.OFFICE_TOOL_ACTION_MAIL_REPLY_DRAFT)
    elif re.search(r"\b(?:напиши|отправь|сообщи|подготовь|составь)\w*\b", text):
        if re.search(r"\b(?:чат\w*|сообщени\w*)\b", text):
            requested.add(tools.CHAT_TOOL_ACTION_MESSAGE_SEND_DRAFT)
        elif re.search(r"\b(?:письм\w*|по почте|на почту)\b", text):
            requested.add(tools.OFFICE_TOOL_ACTION_MAIL_SEND_DRAFT)
    # Only explicit requests count. A service ticket and a separate task may arrive in different rounds.
    create = (
        r"(?<!\bне )\b(?:(?:создай|поставь|заведи|оформи|подготовь)(?:те)?|поставб)\s+"
    )
    if re.search(create + r"(?:(?:новую|отдельную)\s+)?(?:[а-яё-]+\s+)?задач(?:у|и)\b", text):
        requested.add(tools.OFFICE_TOOL_ACTION_TASK_CREATE_DRAFT)
    if re.search(create + r"(?:(?:новую|отдельную)\s+)?(?:заявку|обращение)\s+(?:в\s+)?(?:ит|it|helpdesk|техподдержку|службу поддержки)\b", text):
        requested.add(tools.HELPDESK_TOOL_REQUEST_DRAFT)
    return requested


def compound_draft_answer(results: list[dict[str, Any]], requested: set[str]) -> str | None:
    drafts = [row for row in results if row.get("tool_id") in _LABELS]
    attempted = {row["tool_id"] for row in drafts}
    # A rejected channel followed by a corrected draft is one task.
    if len(requested) < 2:
        if len(drafts) < 2:
            return None
        if attempted <= COMMUNICATION_DRAFTS and sum(bool(row.get("ok")) for row in drafts) <= 1:
            return None

    lines = []
    seen = set()
    for row in drafts:
        label = _LABELS[row["tool_id"]]
        data = row.get("data") or {}
        card = data.get("action_card") or {}
        if row.get("ok") and card.get("id") and card.get("status") == "pending":
            if card["id"] in seen:
                continue
            seen.add(card["id"])
            outcome = "черновик уже есть в чате" if card.get("dedupe_replayed") else "ожидает подтверждения"
        elif row.get("error") == "Insufficient consumable quantity":
            outcome = "недостаточно расходников на складе"
        else:
            outcome = "не удалось подготовить, уточните данные"
        lines.append(f"- {label}: {outcome}.")
    for tool_id in sorted(requested - attempted):
        lines.append(f"- {_LABELS[tool_id]}: черновик не подготовлен.")
    if seen:
        lines.append("\nПроверьте и подтвердите каждое действие отдельно.")
    elif not drafts:
        lines.append("\nУточните данные для подготовки карточек. Действия не выполнялись.")
    return "\n".join(lines)
