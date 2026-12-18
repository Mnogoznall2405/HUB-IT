import sqlite3
db = r'C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3'
c = sqlite3.connect(db)
tables = [r[0] for r in c.execute("select name from sqlite_master where type='table'")]
rt = [t for t in tables if 'read' in t.lower() or 'receipt' in t.lower() or 'seen' in t.lower()]
print('read tables:', rt)
for t in rt:
    print('---', t)
    for r in c.execute('select * from ' + t + ' limit 20'):
        print(r)
