import sqlite3
import sys

db = sqlite3.connect(sys.argv[1] + "/chat.sqlite3")
db.execute(
    "update chat_messages set created_at='2026-11-23 04:17:23.084570' "
    "where id='3e519c1c-d025-4aeb-a548-14e50bd7a0e7'")
db.execute(
    "update chat_poll_votes set created_at='2026-11-23 04:17:23.084571' "
    "where message_id='3e519c1c-d025-4aeb-a548-14e50bd7a0e7'")
db.commit()
print("fixed")
