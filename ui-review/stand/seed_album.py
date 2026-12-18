"""WEB-24: seed альбома — file-сообщение с 3 image-вложениями (раскладка [1,2])."""
import sqlite3
import struct
import uuid
import zlib
from datetime import datetime, timezone
from pathlib import Path

DB = r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-webparity2\chat.sqlite3"
STORE = Path(DB).parent / "hub_data" / "chat_message_attachments"
CONV = "8e58921b-eace-4063-9c1b-20ebed89dccb"  # группа «IT-отдел»


def png(width, height, rgb):
    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data)))
    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b""))


con = sqlite3.connect(DB)
now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
msg_id = str(uuid.uuid4())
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
    (msg_id, CONV, sender, "file", "plain", "Фотоотчёт с выезда", seq + 1,
     uuid.uuid4().hex, now, None),
)
colors = [(37, 99, 235), (5, 150, 105), (217, 119, 6)]
for i, rgb in enumerate(colors, 1):
    att_id = str(uuid.uuid4())
    name = f"album-{i}.png"
    storage = f"{att_id}_{name}"
    data = png(640, 480, rgb)
    con.execute(
        "insert into chat_message_attachments (id, message_id, conversation_id,"
        " storage_name, file_name, mime_type, media_kind, file_size, width,"
        " height, duration_seconds, uploaded_by_user_id, created_at)"
        " values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (att_id, msg_id, CONV, storage, name, "image/png", "image",
         len(data), 640, 480, None, sender, now),
    )
    target = STORE / CONV / storage
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
con.commit()
print("album msg", msg_id)
