"""Пробник WEB-31: воспроизводит POST /messages kind='poll' сервисным вызовом
на том же sqlite-стейте (.state-devin), что и живой бэкенд 18005 — показывает
реальный traceback, который живой процесс (без перенаправления stderr) глотает.
"""
import os
import sys
import traceback

os.environ["E2E_STATE_NAME"] = ".state-devin"
os.environ["E2E_BACKEND_PORT"] = "18005"
sys.path.insert(0, r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack")

import local_backend  # noqa: F401  — задаёт env и sys.path как у живого стенда

from sqlalchemy import select

from backend.appdb.db import app_session
from backend.appdb.models import AppUser
from backend.api.v1.chat._shim import chat_api

with app_session() as session:
    uid = session.scalars(select(AppUser).where(AppUser.username == "e2e_admin")).first().id
print("admin uid:", uid)

conversation_id = sys.argv[1] if len(sys.argv) > 1 else "4f70ff80-cbf3-4e22-a6a2-32ded754fc01"
body = '{"question":"Когда выкатываем портал?","options":["Сегодня","Завтра"],"anonymous":true}'

try:
    result = chat_api().chat_service.send_message(
        current_user_id=int(uid),
        conversation_id=conversation_id,
        body=body,
        body_format="plain",
        kind="poll",
        client_message_id="probe-poll-" + os.urandom(4).hex(),
        reply_to_message_id=None,
        defer_push_notifications=True,
    )
    print("OK:", {k: result.get(k) for k in ("id", "kind", "body", "poll")})
except Exception:
    traceback.print_exc()
