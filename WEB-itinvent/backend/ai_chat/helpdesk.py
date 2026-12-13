"""Server-selected destination shared by HelpDesk drafting and confirmation."""
from __future__ import annotations

import os

DEFAULT_HELPDESK_EMAIL = "it@zsgp.ru"
ROUTE_CHANGED = "Настройки приёма обращений в ИТ изменились. Подготовьте новую заявку."


def helpdesk_route() -> dict[str, str | int | None]:
    email = os.getenv("AI_HELPDESK_EMAIL", "").strip()
    if email:
        return {"email": email}

    project = os.getenv("AI_HELPDESK_PROJECT_ID", "").strip()
    assignee = os.getenv("AI_HELPDESK_ASSIGNEE_USER_ID", "").strip()
    controller = os.getenv("AI_HELPDESK_CONTROLLER_USER_ID", "").strip()
    if not (project or assignee or controller):
        return {"email": DEFAULT_HELPDESK_EMAIL} if DEFAULT_HELPDESK_EMAIL else {}
    # An incomplete task configuration must not silently switch to email.
    try:
        assignee_id = int(assignee)
        controller_id = int(controller) if controller else None
    except ValueError:
        return {}
    if not project or assignee_id <= 0 or (controller_id is not None and controller_id <= 0):
        return {}
    return {"project_id": project, "assignee_user_id": assignee_id, "controller_user_id": controller_id}
