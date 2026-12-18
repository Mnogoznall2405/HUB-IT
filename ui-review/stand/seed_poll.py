"""Insert an open poll into 'IT-отдел' + a vote from e2e_user (id=4).

WEB-18: menu must show 'Отменить голос' for the voter and
'Остановить опрос' only for the author (e2e_admin, id=3).
Timestamps must be naive UTC — the read store compares naive datetimes.
"""
import json
import sqlite3
import sys
import urllib.request
import uuid
from datetime import datetime, timezone

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18005"
STATE = sys.argv[2]
API = BASE.rstrip("/") + "/api/v1"


def login(username, password):
    req = urllib.request.Request(
        API + "/auth/login",
        data=json.dumps({"username": username, "password": password}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
    with opener.open(req, timeout=30) as resp:
        json.loads(resp.read())
    return opener


def call(opener, method, path, payload=None):
    req = urllib.request.Request(
        API + path,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    with opener.open(req, timeout=30) as resp:
        return json.loads(resp.read())


admin = login("e2e_admin", "e2e-local-admin-pass")
convs = call(admin, "GET", "/chat/conversations")["items"]
conv = next(c for c in convs if c.get("title") == "IT-отдел")

db = sqlite3.connect(STATE + "/chat.sqlite3")
seq = db.execute(
    "select max(conversation_seq) from chat_messages where conversation_id=?",
    (conv["id"],)).fetchone()[0] or 0
msg_id = str(uuid.uuid4())
body = json.dumps({
    "question": "Когда выкатываем обновление портала?",
    "options": ["В четверг", "В пятницу", "На следующей неделе"],
    "anonymous": False,
}, ensure_ascii=False)
now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")
db.execute(
    "insert into chat_messages (id, conversation_id, sender_user_id, kind, "
    "body_format, body, conversation_seq, created_at, is_deleted) "
    "values (?,?,?,?,?,?,?,?,0)",
    (msg_id, conv["id"], 3, "poll", "plain", body, seq + 1, now))
db.execute(
    "insert into chat_poll_votes (id, message_id, conversation_id, user_id, "
    "option_index, created_at) values (?,?,?,?,?,?)",
    (str(uuid.uuid4()), msg_id, conv["id"], 4, 1, now))
db.commit()
print(json.dumps({"poll_id": msg_id, "group": conv["id"], "seq": seq + 1}))
