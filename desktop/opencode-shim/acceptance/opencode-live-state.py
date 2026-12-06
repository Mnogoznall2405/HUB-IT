import json
import pathlib
import sqlite3
import sys

sys.stdout.reconfigure(encoding="utf-8")

live_root = pathlib.Path(sys.argv[1])
session_id = sys.argv[2]
db = next((live_root / 'opencode-data').glob('*/data/opencode/opencode.sqlite'))
conn = sqlite3.connect(str(db))
conn.row_factory = sqlite3.Row
session = conn.execute('select id,time_idle,idle_outcome from session_v2 where id=?', (session_id,)).fetchone()
messages = conn.execute('select id,type,seq,data from session_message where session_id=? order by seq', (session_id,)).fetchall()
parts = conn.execute('select message_id,ordinal,type,call_id,data from session_part where session_id=? order by ordinal', (session_id,)).fetchall()
tools = []
final_text = ''
user_messages = 0
for row in messages:
    try:
        data = json.loads(row['data'] or '{}')
    except Exception:
        data = {}
    if row['type'] == 'user':
        user_messages += 1
for row in parts:
    try:
        data = json.loads(row['data'] or '{}')
    except Exception:
        data = {}
    if row['type'] == 'text':
        text = str(data.get('text') or '')
        if text.strip():
            final_text = text[-1000:]
    if row['type'] != 'tool':
        continue
    state = data.get('state') or {}
    content = state.get('content') or []
    output = ''
    if content and isinstance(content, list):
        output = str((content[0] or {}).get('text') or '')[:1000]
    tools.append({
        'id': row['call_id'] or data.get('id') or '',
        'tool': str(data.get('name') or '').replace('docs_', ''),
        'status': state.get('status') or '',
        'input': json.dumps(state.get('input') or {}, ensure_ascii=False)[:300],
        'output': output,
        'error': json.dumps(state.get('error') or data.get('error') or '', ensure_ascii=False)[:300],
    })
print(json.dumps({
    'exists': bool(session),
    'idleOutcome': (session['idle_outcome'] if session else '') or '',
    'idle': bool(session and session['time_idle']),
    'messageCount': len(messages),
    'userMessages': user_messages,
    'tools': tools,
    'finalText': final_text,
}, ensure_ascii=False))
