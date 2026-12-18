import json
import sqlite3
import sys

db = sqlite3.connect(sys.argv[1] + "/chat.sqlite3")
print("poll_votes cols:", [r[1] for r in db.execute("pragma table_info(chat_poll_votes)")])
rows = db.execute(
    "select kind, body_format, body from chat_messages where kind='poll' limit 2"
).fetchall()
print("existing polls:", json.dumps(rows, ensure_ascii=False)[:800])
last = db.execute(
    "select id, conversation_id, sender_user_id, conversation_seq "
    "from chat_messages order by created_at desc limit 1"
).fetchone()
print("last msg:", last)
seqs = db.execute(
    "select conversation_id, max(conversation_seq) from chat_messages group by conversation_id"
).fetchall()
print("seqs:", seqs)
