import sqlite3
import sys

db = sqlite3.connect(sys.argv[1] + "/chat.sqlite3")
print("conversations:", db.execute("select count(*) from chat_conversations").fetchone())
print("messages:", db.execute("select count(*) from chat_messages").fetchone())
print("polls:", db.execute(
    "select count(*) from chat_messages where kind='poll'").fetchone())
