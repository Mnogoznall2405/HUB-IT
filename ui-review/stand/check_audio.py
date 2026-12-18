"""List audio/video attachments with their conversations (WEB-28 check)."""
import sqlite3
import sys

DB = r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3"
con = sqlite3.connect(DB)
rows = con.execute(
    "select a.id, a.message_id, a.file_name, a.mime_type, a.media_kind,"
    " a.duration_seconds, m.conversation_id"
    " from chat_message_attachments a"
    " join chat_messages m on m.id = a.message_id"
    " where a.media_kind in ('audio','video') order by a.id desc limit 10"
).fetchall()
for r in rows:
    print(r)
if len(sys.argv) > 1:
    conv = sys.argv[1]
    print("--- conv", conv)
    for r in con.execute(
        "select id, kind, substr(body,1,40) from chat_messages"
        " where conversation_id = ? order by created_at desc limit 10",
        (conv,),
    ):
        print(r)
