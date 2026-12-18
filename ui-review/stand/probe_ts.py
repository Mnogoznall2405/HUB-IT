import sqlite3
import sys

db = sqlite3.connect(sys.argv[1] + "/chat.sqlite3")
CONV = "4f8ef3e4-60a2-432a-afea-4ae9685cdbc4"
print("messages:")
for r in db.execute(
        "select id, kind, created_at, is_deleted from chat_messages "
        "where conversation_id=? order by conversation_seq", (CONV,)):
    print(" ", r)
print("reads/state:")
for t in ("chat_conversation_user_state", "chat_message_reads"):
    cols = [r[1] for r in db.execute(f"pragma table_info({t})")]
    rows = db.execute(f"select * from {t} where conversation_id=?", (CONV,)).fetchall() if "conversation_id" in cols else db.execute(f"select * from {t}").fetchall()
    print(t, cols)
    for r in rows[:8]:
        print(" ", r)
