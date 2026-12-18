import sys, pathlib, re, time
ROOT = pathlib.Path(r'C:\Project\HUB-IT-main'); sys.path.insert(0, str(ROOT))
import sqlalchemy as sa
env = dict(re.findall(r'^([A-Z_]+)=(.*)$', (ROOT/'.env').read_text(encoding='utf-8',errors='ignore'), re.M))
eng = sa.create_engine(env['APP_DATABASE_URL'], connect_args={'options':'-c default_transaction_read_only=on'})
deadline = time.time() + 75*60
last = ''
while time.time() < deadline:
    with eng.connect() as c:
        a = c.execute(sa.text("select version, last_seen_at > extract(epoch from now()) - 600 from scan.scan_agents where agent_id='spb-prj-0179'")).fetchone()
        t = c.execute(sa.text("select status from scan.scan_tasks where agent_id='spb-prj-0179' and dedupe_key='self_update-1.4.26'")).fetchone()
    state = f"ver={a[0]} online={a[1]} task={t[0]}"
    if state != last:
        print(time.strftime('%H:%M:%S'), state, flush=True)
        last = state
    if a[0] != '1.4.11':
        print('AGENT UPDATED:', a[0], flush=True)
        break
    time.sleep(120)
print('monitor done', flush=True)
