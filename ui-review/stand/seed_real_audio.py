"""WEB-28: seed a real decodable WAV audio message into the e2e chat state."""
import math
import sqlite3
import struct
import uuid
import wave
from datetime import datetime, timezone
from pathlib import Path

DB = r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3"
STORE = Path(DB).parent / "hub_data" / "chat_message_attachments"
CONV = "4f70ff80-cbf3-4e22-a6a2-32ded754fc01"
DURATION = 2
RATE = 22050

wav_path = Path(r"C:\Project\HUB-IT-main\ui-review\stand\fixtures")
wav_path.mkdir(parents=True, exist_ok=True)
wav_file = wav_path / "parity-tone.wav"
with wave.open(str(wav_file), "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(RATE)
    frames = bytearray()
    for i in range(RATE * DURATION):
        sample = int(12000 * math.sin(2 * math.pi * 440 * i / RATE))
        frames += struct.pack("<h", sample)
    w.writeframes(bytes(frames))

con = sqlite3.connect(DB)
now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
msg_id = str(uuid.uuid4())
att_id = str(uuid.uuid4())
name = "parity-tone.wav"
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
con.execute(
    "insert into chat_message_attachments (id, message_id, conversation_id,"
    " storage_name, file_name, mime_type, media_kind, file_size, width,"
    " height, duration_seconds, uploaded_by_user_id, created_at)"
    " values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    (att_id, msg_id, CONV, storage, name, "audio/wav", "audio",
     wav_file.stat().st_size, None, None, DURATION, sender, now),
)
target = STORE / storage
target.write_bytes(wav_file.read_bytes())
con.commit()
print("msg", msg_id, "att", att_id, "size", target.stat().st_size)
