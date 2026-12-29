"""Server-authored links for restarting confirmed, dependent work.

Work summaries written through history are untrusted context. Only an actual
MCP draft, a matching admitted input, and a fresh portal outcome can arm the
fixed continuation. Never call an action here, including on an uncertain reply.
"""
from __future__ import annotations

import logging
import re

from sqlalchemy import case, select, update

from . import history

logger = logging.getLogger(__name__)
_CARD_ID = re.compile(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
_TYPES = {"office.mail.send", "office.mail.reply", "office.mail.forward", "office.task.create"}


_DRAFT = {
    "office.mail.send": "office_action_mail_send_draft",
    "office.mail.reply": "office_action_mail_reply_draft",
    "office.mail.forward": "office_action_mail_forward_draft",
    "office.task.create": "office_action_task_create_draft",
}


def current_input(user_id: int, session_id: str) -> str | None:
    # Called before dispatch, on the MCP preparation thread. Some later
    # tools carry a verified session only. Never infer first-step admission.
    t = history.T
    with history.app_session() as db:
        return db.scalar(select(t.input_id).where(
            t.user_id == user_id, t.session_id == session_id, t.completed_ms.is_(None),
            (t.created_ms > history._now_ms() - history.PENDING_REUSE_MS)
            | (t.server_binding_json.is_not(None) & (t.observed_until_ms > history._now_ms())),
        ).order_by(t.position.desc()).limit(1))


def link_card(user_id: int, session_id: str, input_id: str, requested: bool, late: bool, *, card_id: str) -> None:
    if not _CARD_ID.fullmatch(card_id):
        return
    turn = history.T
    # More than one draft on a turn is ambiguous. A second link cannot
    # overwrite the first, nor can a later hint resurrect an independent step.
    if late:
        card_id = "late:" + card_id
    column = turn.resume_card_id
    target = case((column.is_(None), card_id), (column == card_id, column), else_="blocked") if requested else "blocked"
    with history.app_session() as db:
        db.execute(
            update(turn)
            .where(*history._active_turn(user_id, session_id, input_id, history._now_ms()))
            .values(resume_card_id=target).execution_options(synchronize_session=False)
        )


def card_outcome(user, session_id, link):
    from backend.ai_chat.action_inbox import shared_card_status
    from .mcp import _exposed_tool_ids_for_user, _user_payload

    tools = _exposed_tool_ids_for_user(_user_payload(user, shared_actions=True))
    if not tools or not _CARD_ID.fullmatch(link):
        return None
    return shared_card_status(
        user_id=int(user.id), session_id=session_id, action_id=link,
        enabled_tools=tools, database_id=None, include_resolved_id=True,
    )


def visible_turns(user, session_id: str, before: int | None):
    turns = history.list_session_turns(int(user.id), session_id, before)
    link = None
    for turn in turns:
        link = turn.pop("_resume_card_id", None)
    late = bool(link and link.startswith("late:"))
    if late:
        link = link[5:]
    if before is not None or not link or not _CARD_ID.fullmatch(link):
        return turns
    latest = turns[-1]
    recorded = latest.get("work", {}).get("cards", [])
    if (late or recorded) and recorded != [link]:
        return turns
    if latest["completed_ms"] is None and history._now_ms() - latest["created_ms"] < history.PENDING_REUSE_MS:
        return turns
    try:
        outcome = card_outcome(user, session_id, link)
        if (outcome and outcome.get("action_type") in _TYPES and outcome.get("status") == "confirmed"
                and outcome.get("success") is True and _CARD_ID.fullmatch(outcome.get("resolved_id", ""))):
            # For a later step the independently observed transcript must
            # also contain this one draft. A client cannot arm a link.
            if late:
                drafts = [s for s in latest["work"]["steps"] if s.endswith("_draft")]
                name = _DRAFT[outcome["action_type"]]
                if len(drafts) != 1 or drafts[0] not in ("hub_" + name, "hub_hub_" + name):
                    return turns
            latest["resume"] = {
                "original_id": link, "id": outcome["resolved_id"], "action_type": outcome["action_type"],
                "status": "confirmed", "result": {"success": True, "ok": True},
            }
    except Exception:
        logger.warning("assistant_work_outcome_unavailable")
    return turns
