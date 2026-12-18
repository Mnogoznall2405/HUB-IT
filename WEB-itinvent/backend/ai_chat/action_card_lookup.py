"""Message card reads and state reconciliation, independent of AI execution tools."""
from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select, update

from backend.appdb.db import app_session
from backend.appdb.models import AppAiPendingAction, AppMailSendIdempotency

ACTION_STATUS_PENDING = "pending"
ACTION_STATUS_EXECUTING = "executing"
ACTION_STATUS_CONFIRMED = "confirmed"
ACTION_STATUS_CANCELLED = "cancelled"
ACTION_STATUS_EXPIRED = "expired"
ACTION_STATUS_FAILED = "failed"
ACTION_OFFICE_MAIL_SEND = "office.mail.send"
ACTION_OFFICE_MAIL_REPLY = "office.mail.reply"


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _action_timestamp(value: datetime | None) -> str | None:
    if value is None:
        return None
    return (value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)).isoformat()


def _normalize_text(value: object, default: object = "") -> str:
    if value is None or value == "":
        return str(default or "").strip()
    return str(value).strip()


def _json_dumps(value: Any) -> str:
    return json.dumps(value if value is not None else {}, ensure_ascii=False, default=str)


def _json_loads(value: Any, default: Any = None) -> Any:
    try:
        return json.loads(str(value or ""))
    except Exception:
        return default


def _set_expired_if_needed(row: AppAiPendingAction, *, now: datetime | None = None) -> bool:
    current_now = now or _utc_now()
    expires_at = row.expires_at
    if expires_at is not None and expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    if row.status == ACTION_STATUS_PENDING and expires_at is not None and expires_at <= current_now:
        row.status = ACTION_STATUS_EXPIRED
        row.updated_at = current_now
        return True
    return False


def _action_to_card(row: AppAiPendingAction) -> dict[str, Any]:
    return {
        "id": row.id,
        "action_type": row.action_type,
        "status": row.status,
        "conversation_id": row.conversation_id,
        "message_id": row.message_id,
        "database_id": row.database_id,
        "preview": _json_loads(row.preview_json, {}) or {},
        "result": _json_loads(row.result_json, {}) or {},
        "error_text": _normalize_text(row.error_text) or None,
        "expires_at": _action_timestamp(row.expires_at),
        "created_at": _action_timestamp(row.created_at),
        "updated_at": _action_timestamp(row.updated_at),
        "executed_by_user_id": row.executed_by_user_id,
    }


def _mark_abandoned_executing_actions(session, rows: list[AppAiPendingAction]) -> None:
    """Non-mail actions stuck in ``executing`` (process died after the claim) get an explicit unknown outcome.

    Nothing records what the domain service did, so the action is never re-run; the user is told to
    verify the result themselves instead of seeing a card that stays "executing" forever (DAI-08).
    """
    now = _utc_now()
    for row in rows:
        if row.status != ACTION_STATUS_EXECUTING or row.action_type in {ACTION_OFFICE_MAIL_SEND, ACTION_OFFICE_MAIL_REPLY}:
            continue
        touched = row.updated_at
        if touched is None:
            continue
        if touched.tzinfo is None:
            touched = touched.replace(tzinfo=timezone.utc)
        if (now - touched).total_seconds() < 300:
            continue
        text = "Результат действия неизвестен. Проверьте результат вручную; повторное выполнение заблокировано."
        session.execute(update(AppAiPendingAction).where(
            AppAiPendingAction.id == row.id, AppAiPendingAction.status == ACTION_STATUS_EXECUTING,
            AppAiPendingAction.updated_at == row.updated_at,
        ).values(
            status=ACTION_STATUS_FAILED,
            result_json=_json_dumps({"success": False, "outcome": "unknown", "message": text}),
            error_text=text,
            updated_at=now,
        ).execution_options(synchronize_session=False))
        session.refresh(row)


def _reconcile_mail_action_results(session, rows: list[AppAiPendingAction]) -> None:
    """Recover only ledger-proven outcomes; never call Exchange or resend here."""
    _mark_abandoned_executing_actions(session, rows)
    candidates = [row for row in rows if row.action_type in {ACTION_OFFICE_MAIL_SEND, ACTION_OFFICE_MAIL_REPLY}
                  and (row.status == ACTION_STATUS_EXECUTING or (
                      row.status == ACTION_STATUS_FAILED and (_json_loads(row.result_json, {}) or {}).get("send_outcome") == "unknown"))]
    if not candidates:
        return
    keys = {f"ai-action:{row.id}": row for row in candidates}
    ledger_rows = list(session.execute(select(AppMailSendIdempotency).where(
        AppMailSendIdempotency.user_id.in_({int(row.requester_user_id) for row in candidates}),
        AppMailSendIdempotency.idempotency_key.in_(keys),
    )).scalars())
    by_key: dict[str, list] = {}
    for item in ledger_rows:
        by_key.setdefault(item.idempotency_key, []).append(item)
    now = _utc_now()
    for key, row in keys.items():
        matches = [item for item in by_key.get(key, []) if int(item.user_id) == int(row.requester_user_id)]
        ledger = matches[0] if len(matches) == 1 else None
        result = _json_loads(ledger.response_json, {}) if ledger is not None else {}
        values = None
        if ledger is not None and ledger.status == "sent" and result.get("ok") is True:
            values = {"status": ACTION_STATUS_CONFIRMED, "result_json": _json_dumps({"success": True, **result}), "error_text": None}
        else:
            touched = row.updated_at
            if touched is not None and touched.tzinfo is None:
                touched = touched.replace(tzinfo=timezone.utc)
            if row.status == ACTION_STATUS_EXECUTING and touched is not None and (now - touched).total_seconds() >= 300:
                text = "Результат отправки неизвестен. Проверьте папку «Отправленные»; повторная отправка заблокирована."
                values = {"status": ACTION_STATUS_FAILED, "result_json": _json_dumps({"success": False, "send_outcome": "unknown", "message": text}), "error_text": text}
        if values is not None:
            session.execute(update(AppAiPendingAction).where(
                AppAiPendingAction.id == row.id, AppAiPendingAction.status == row.status,
                AppAiPendingAction.updated_at == row.updated_at,
            ).values(**values, updated_at=now).execution_options(synchronize_session=False))
            session.refresh(row)


def get_action_card_for_message(message_id: str) -> dict[str, Any] | None:
    normalized_message_id = _normalize_text(message_id)
    if not normalized_message_id:
        return None
    cards = get_action_cards_for_messages([normalized_message_id])
    return cards.get(normalized_message_id)


def get_action_cards_for_messages(message_ids: list[str]) -> dict[str, dict[str, Any]]:
    normalized_ids = []
    seen: set[str] = set()
    for raw_id in list(message_ids or []):
        normalized_message_id = _normalize_text(raw_id)
        if not normalized_message_id or normalized_message_id in seen:
            continue
        seen.add(normalized_message_id)
        normalized_ids.append(normalized_message_id)
    if not normalized_ids:
        return {}

    with app_session() as session:
        rows = list(
            session.execute(
                select(AppAiPendingAction)
                .where(AppAiPendingAction.message_id.in_(normalized_ids))
                .order_by(
                    AppAiPendingAction.message_id.asc(),
                    AppAiPendingAction.created_at.desc(),
                )
            ).scalars()
        )
        cards_by_message_id: dict[str, dict[str, Any]] = {}
        _reconcile_mail_action_results(session, rows)
        for row in rows:
            normalized_message_id = _normalize_text(row.message_id)
            if not normalized_message_id or normalized_message_id in cards_by_message_id:
                continue
            _set_expired_if_needed(row)
            cards_by_message_id[normalized_message_id] = _action_to_card(row)
        session.flush()
        return cards_by_message_id
