"""WEB-05: task-диалог в списке — hub_tasks + chat_conversations(kind=task)."""
import sqlite3
import uuid
from datetime import datetime, timezone, timedelta

APP = r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-webparity2\app.sqlite3"
CHAT = r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-webparity2\chat.sqlite3"

app = sqlite3.connect(APP)
chat = sqlite3.connect(CHAT)
now = datetime.now(timezone.utc)
now_s = now.strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
due_s = (now + timedelta(days=3)).strftime("%Y-%m-%dT%H:%M:%S")

admin = chat.execute(
    "select sender_user_id from chat_messages"
    " where sender_user_id is not null order by created_at desc limit 1"
).fetchone()[0]
print("admin", admin)

task_id = str(uuid.uuid4())
app.execute(
    "insert into hub_tasks (id, title, description, status, due_at,"
    " assignee_user_id, assignee_username, assignee_full_name,"
    " created_by_user_id, created_by_username, created_by_full_name,"
    " created_at, updated_at, priority, visibility_scope)"
    " values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (task_id, "Проверить новый сервер", "", "in_progress", due_s,
     admin, "e2e_admin", "E2E Администратор",
     admin, "e2e_admin", "E2E Администратор",
     now_s, now_s, "high", "all"),
)

conv_id = str(uuid.uuid4())
chat.execute(
    "insert into chat_conversations (id, kind, title, created_by_user_id,"
    " created_at, updated_at, task_id, last_message_seq, is_archived)"
    " values (?,?,?,?,?,?,?,0,0)",
    (conv_id, "task", None, admin, now_s, now_s, task_id),
)
chat.execute(
    "insert into chat_members (conversation_id, user_id, member_role,"
    " joined_at) values (?,?,?,?)",
    (conv_id, admin, "owner", now_s),
)
msg_id = str(uuid.uuid4())
chat.execute(
    "insert into chat_messages (id, conversation_id, sender_user_id, kind,"
    " body_format, body, conversation_seq, client_message_id, created_at,"
    " edited_at, is_deleted) values (?,?,?,?,?,?,?,?,?,?,0)",
    (msg_id, conv_id, admin, "text", "plain",
     "Взял в работу, посмотрю завтра", 1, uuid.uuid4().hex, now_s, None),
)
chat.execute(
    "update chat_conversations set last_message_id=?, last_message_at=?,"
    " last_message_seq=1 where id=?",
    (msg_id, now_s, conv_id),
)
app.commit()
chat.commit()
print("task", task_id, "conv", conv_id)
