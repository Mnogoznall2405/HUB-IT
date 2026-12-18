import sqlite3, json, sys

db = sqlite3.connect(r"C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3")
tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")]
att = [t for t in tables if "attach" in t.lower()]
print("tables:", att)
for t in att:
    cols = [r[1] for r in db.execute(f"PRAGMA table_info({t})")]
    print(t, cols)
    rows = db.execute(f"SELECT * FROM {t} ORDER BY rowid DESC LIMIT 4").fetchall()
    for r in rows:
        print(dict(zip(cols, r)))
