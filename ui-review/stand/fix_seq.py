import sqlite3

db = r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3"
con = sqlite3.connect(db)
cur = con.cursor()
rows = cur.execute(
    "SELECT c.id, c.last_message_seq, COALESCE(MAX(m.conversation_seq),0) FROM chat_conversations c "
    "LEFT JOIN chat_messages m ON m.conversation_id = c.id GROUP BY c.id"
).fetchall()
for cid, stored, actual in rows:
    mark = "  <-- stale" if stored < actual else ""
    print(f"{cid}: last_message_seq={stored} max(seq)={actual}{mark}")
fix = cur.execute(
    "UPDATE chat_conversations SET last_message_seq = ("
    "  SELECT COALESCE(MAX(conversation_seq),0) FROM chat_messages "
    "  WHERE conversation_id = chat_conversations.id)"
)
con.commit()
print("updated rows:", fix.rowcount)
for cid, stored, actual in cur.execute(
    "SELECT c.id, c.last_message_seq, COALESCE(MAX(m.conversation_seq),0) FROM chat_conversations c "
    "LEFT JOIN chat_messages m ON m.conversation_id = c.id GROUP BY c.id"
).fetchall():
    print(f"{cid}: last_message_seq={stored} max(seq)={actual}")
con.close()
