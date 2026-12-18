import json
import sqlite3
import sys

db = sqlite3.connect(sys.argv[1] + "/chat.sqlite3")
print("body_formats:", db.execute(
    "select distinct body_format from chat_messages").fetchall())
print("ids:", db.execute(
    "select id, conversation_id, sender_user_id, kind, substr(body,1,40) "
    "from chat_messages where conversation_id='4f8ef3e4-60a2-432a-afea-4ae9685cdbc4' "
    "order by conversation_seq desc limit 3").fetchall())
app = sqlite3.connect(sys.argv[1] + "/app.sqlite3")
tables = [r[0] for r in app.execute(
    "select name from sqlite_master where type='table'")]
print("app tables:", [t for t in tables if 'user' in t])
