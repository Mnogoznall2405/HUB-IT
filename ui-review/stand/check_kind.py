import sqlite3, json
db = r'C:\Project\HUB-IT-main\WEB-itinvent\frontend\e2e\stack\.state-devin\chat.sqlite3'
c = sqlite3.connect(db)
for r in c.execute("select id, kind, body_format, substr(body,1,80) from chat_messages where conversation_id='7c315628-94f9-49ed-a485-f163387dab77' order by conversation_seq desc limit 2"):
    print(r)
print('--- attachments detail:')
for r in c.execute("select id, file_name, mime_type, media_kind, size, width, height from chat_message_attachments order by rowid desc limit 4"):
    print(r)
