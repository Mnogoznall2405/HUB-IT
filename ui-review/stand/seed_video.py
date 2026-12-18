"""WEB-28: seed a video attachment row so the single-video tile renders."""
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path

DB = r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3"
STORE = Path(DB).parent / "hub_data" / "chat_message_attachments"
CONV = "4f70ff80-cbf3-4e22-a6a2-32ded754fc01"

con = sqlite3.connect(DB)
now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
msg_id = str(uuid.uuid4())
att_id = str(uuid.uuid4())
name = "demo.mp4"
sender, seq = con.execute(
    "select sender_user_id, conversation_seq from chat_messages"
    " where conversation_id=? and sender_user_id is not null"
    " order by created_at desc limit 1",
    (CONV,),
).fetchone()
con.execute(
    "insert into chat_messages (id, conversation_id, sender_user_id, kind,"
    " body_format, body, conversation_seq, client_message_id, created_at,"
    " edited_at, is_deleted) values (?,?,?,?,?,?,?,?,?,?,0)",
    (msg_id, CONV, sender, "file", "plain", "", seq + 1,
     uuid.uuid4().hex, now, None),
)
storage = f"{att_id}_{name}"
fake = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64
con.execute(
    "insert into chat_message_attachments (id, message_id, conversation_id,"
    " storage_name, file_name, mime_type, media_kind, file_size, width,"
    " height, duration_seconds, uploaded_by_user_id, created_at)"
    " values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (att_id, msg_id, CONV, storage, name, "video/mp4", "video",
     len(fake), 1280, 720, 83, sender, now),
)
target = STORE / CONV / storage
target.parent.mkdir(parents=True, exist_ok=True)
target.write_bytes(fake)
con.commit()
print("msg", msg_id, "att", att_id)
