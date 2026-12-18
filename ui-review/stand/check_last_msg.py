import sqlite3, os, glob
db = r'C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3'
c = sqlite3.connect(db)
print('--- last 6 by conversation_seq:')
for r in c.execute(
    "select id, kind, substr(body,1,50), conversation_seq from chat_messages"
    " where conversation_id='1a28ea3a-0782-44c8-a265-e302db460d12'"
    " order by conversation_seq desc limit 6"):
    print(r)
print('--- attachment rows:')
for r in c.execute('select * from chat_message_attachments order by rowid desc limit 6'):
    print(r)
print('--- upload session dirs:')
root = r'C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin'
for p in glob.glob(os.path.join(root, '**', 'chat_upload_sessions', '*'), recursive=True):
    print(p)
