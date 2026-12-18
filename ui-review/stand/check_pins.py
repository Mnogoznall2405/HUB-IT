import sqlite3, sys
db = r'C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3'
c = sqlite3.connect(db)
tables = [r[0] for r in c.execute("select name from sqlite_master where type='table'")]
pins = [t for t in tables if 'pin' in t.lower()]
print('pin tables:', pins)
for t in pins:
    print('---', t)
    for r in c.execute('select * from ' + t):
        print(r)
