import sqlite3

DB = r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3"
con = sqlite3.connect(DB)
cols = con.execute("pragma table_info(chat_message_attachments)").fetchall()
print([c[1] for c in cols])
r = con.execute(
    "select * from chat_message_attachments where media_kind='audio' limit 1"
).fetchone()
for (c, v) in zip([c[1] for c in cols], r):
    print(c, "=", v)
