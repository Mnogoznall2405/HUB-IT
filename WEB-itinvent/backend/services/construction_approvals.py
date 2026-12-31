"""Read the current BSBF visa route separately from its audit trail."""
from __future__ import annotations

import logging
from collections import defaultdict

from backend.services.warehouse_1c_it_requests import (
    _execute_rows, _iso_datetime, _make_reference_array, _ref_uuid,
)

logger = logging.getLogger(__name__)


def _read_rows(c, refs, *, history_only, detail):
    # Only the single-request view needs names and free text.
    register = "бит_ИсторияИзмененияВиз" if history_only else "бит_УстановленныеВизы"
    order = "Визы.Период УБЫВ" if history_only else "Визы.КодСортировки, Визы.Виза.Наименование"
    when = "Визы.Период" if history_only else "Визы.ДатаУстановки"
    extra = "" if history_only else ", Визы.АктивнаяВиза КАК Активна, Визы.ДатаКрайняя КАК Срок"
    if detail:
        extra += ", ПРЕДСТАВЛЕНИЕ(Визы.Пользователь) КАК Кто, Визы.Комментарий КАК Комментарий"
        if not history_only:
            extra += ", ПРЕДСТАВЛЕНИЕ(Визы.ФизическоеЛицо) КАК Сотрудник"
    rows = _execute_rows(c, f"""
ВЫБРАТЬ Визы.Объект КАК Заявка, ПРЕДСТАВЛЕНИЕ(Визы.Виза) КАК Этап,
    ПРЕДСТАВЛЕНИЕ(Визы.Решение) КАК Итог, {when} КАК Момент{extra}
ИЗ РегистрСведений.{register} КАК Визы
ГДЕ Визы.Объект В (&Заявки)
УПОРЯДОЧИТЬ ПО {order}
""", {"Заявки": _make_reference_array(c, refs)})
    result = defaultdict(list)
    while rows.Next():
        row = {
            "role": str(rows.Этап or "").strip() or "Согласующий",
            "decision": str(rows.Итог or "").strip(),
            "at": _iso_datetime(rows.Момент),
        }
        if not history_only:
            row.update(active=bool(rows.Активна), due=_iso_datetime(rows.Срок))
        if detail:
            person = None if history_only else rows.Сотрудник
            row.update(person=str(person or rows.Кто or "").strip(), comment=str(rows.Комментарий or "").strip())
        result[_ref_uuid(c, rows.Заявка)].append(row)
    return result


def _route(steps):
    approved = 0
    current = []
    rejected = False
    for step in steps:
        decision = step["decision"].casefold()
        if decision == "согласовано":
            approved += 1
            state = "approved"
        elif decision == "отклонено":
            rejected = True
            state = "rejected"
        elif step["active"]:
            current.append(step["role"])
            state = "pending"
        else:
            state = "other" if decision else "inactive"
        step["state"] = state
    if not steps:
        status = "none"
    elif rejected:
        status = "rejected"
    elif current:
        status = "pending"
    elif approved == len(steps):
        status = "approved"
    else:
        status = "incomplete"
    return {"status": status, "current_roles": current, "approved": approved, "steps": steps}


def approval_summary(approval):
    """Keep private decision notes and identities out of cached list responses."""
    return {
        "status": approval["status"], "current_roles": approval["current_roles"], "approved": approval["approved"],
        "steps": [{k: step[k] for k in ("role", "state", "decision", "active", "at", "due") if k in step}
                  for step in approval["steps"]],
    }


def load_approvals(c, refs, request_ids, *, detail):
    if not refs:
        return {}
    try:
        routes = _read_rows(c, refs, history_only=False, detail=detail)
    except Exception as exc:
        # Keep supply available when the optional register cannot be read.
        logger.warning("construction_approval_route_unavailable type=%s", type(exc).__name__)
        return {key: {"status": "unavailable"} for key in request_ids}
    result = {key: _route(routes.get(key, [])) for key in request_ids}
    if detail:
        try:
            history = _read_rows(c, refs, history_only=True, detail=True)
        except Exception as exc:
            logger.warning("construction_approval_history_unavailable type=%s", type(exc).__name__)
            history = None
        for key, approval in result.items():
            approval["history"] = history.get(key, []) if history is not None else None
    return result
