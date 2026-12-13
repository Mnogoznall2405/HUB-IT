"""Offline acceptance: restart the packaged OpenCode shim across a real timer deadline."""
import argparse
import json
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile

from mock_llm import MockLlm
from shim_runner import Capture, HarnessBroker, ShimSession


AUTOMATIONS = '/api/experimental/automation'
ANSWER = 'QA reminder acknowledged'


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def unpack_agent(archive, manifest, directory):
    # Only paths from the independently supplied build manifest can be materialized.
    files = {item['path']: item for item in manifest['runtimeFiles'] if not item['path'].startswith('ocr/')}
    check({'bun.exe', 'pipe-shim.js'} <= files.keys(), 'Incomplete runtime manifest')
    with ZipFile(archive) as package:
        check(sorted(package.namelist()) == sorted(files), 'Agent package file list mismatch')
        for name, item in files.items():
            path = (directory / name).resolve()
            check(path.is_relative_to(directory) and ':' not in name, 'Invalid manifest path')
            check(package.getinfo(name).file_size == item['sizeBytes'], f'Wrong size: {name}')
            data = package.read(name)
            check(sha256(data).hexdigest().upper() == item['sha256'].upper(), f'Wrong hash: {name}')
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open('xb') as output:
                output.write(data)
    return len(files)


class OfflineBroker(HarnessBroker):
    def _passthrough(self, *args):
        self.unexpected = True
        raise RuntimeError('Network disabled in reminder acceptance')

    unexpected = False


def api(session, method, path, body=None):
    status, _, raw = session.api_request(method, path, body=body, timeout=12)
    check(200 <= status < 300, f'{method} {path} returned {status}')
    return json.loads(raw)['data'] if raw else None


@contextmanager
def restart(runtime, workspace, broker):
    session = ShimSession(
        str(runtime), str(workspace), broker.capture, 'http://127.0.0.1:18401/api/v1/assistant/llm/v1',
        'http://127.0.0.1:18401/mcp', broker, include_docs_mcp=False, persistent_sqlite=True,
    )
    try:
        config = json.loads(session.config_json)
        config['mcp']['servers'] = {}
        session.config_json = json.dumps(config)
        session.start()
        yield session
    finally:
        session.shutdown()
    check(session.shim.proc.returncode == 0, 'Shim failed to exit cleanly')
    check(not broker.unexpected, 'Unexpected outbound call')


def verify_delivery(session, sid, other, expected, paused_id, interval_id=None):
    def messages(target):
        return api(session, 'GET', f'/api/session/{target}/message?limit=40&order=desc')

    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        session.pump(0.25)
        rows = messages(sid)
        if sum(row['type'] == 'idle' for row in rows) >= len(expected):
            break
    timers = {row['id']: row for row in api(session, 'GET', AUTOMATIONS)}
    check(timers.keys() == expected.keys() | {paused_id}, 'Cancelled timer returned or timer lost')
    for timer_id in expected:
        timer = timers[timer_id]
        status = 'active' if timer_id == interval_id else 'done'
        # In the longer run both the first interval and the paused wall-clock
        # reminder are more than one minute overdue. OpenCode marks both late.
        outcome = 'late' if interval_id else 'fired'
        actual = timer['status'], timer['runCount'], timer.get('lastOutcome')
        check(actual == (status, 1, outcome), f'Expected {status}, 1, {outcome}; got {actual}')
        if timer_id == interval_id:
            check(timer['nextDueAt'] == timer['time']['created'] + 180_000, 'Interval lost its original phase')
    if paused_id not in expected:
        check(timers[paused_id]['status'] == 'paused' and not timers[paused_id]['runCount'], 'Paused timer ran')
    prompts = [row for row in rows if row['type'] == 'user']
    replies = [row for row in rows if row['type'] == 'assistant']
    check(len(prompts) == len(replies) == len(expected), 'Missing or duplicate conversation turn')
    for prompt in prompts:
        event = prompt['metadata']['automation']
        check(event['run'] == 1 and expected[event['id']] == prompt['text'], 'Wrong timer prompt')
        check(event['late'] == bool(interval_id), 'Incorrect lateness in the conversation')
    check({p['metadata']['automation']['id'] for p in prompts} == expected.keys(), 'Wrong automation IDs')
    for reply in replies:
        check(''.join(part.get('text', '') for part in reply['content']) == ANSWER, 'Unexpected reply')
    check(not messages(other), 'Reminder leaked into another conversation')
    return {row['id'] for row in rows}


def exercise(runtime, workspace, broker, recurring):
    with restart(runtime, workspace, broker) as session:
        sid, other = [api(session, 'POST', '/api/session', {'title': title})['id']
                      for title in ('Reminder QA', 'Other QA')]
        due = int(time.time()) + 10
        moscow = datetime.fromtimestamp(due, timezone(timedelta(hours=3)))
        wall_clock = {'type': 'at', 'at': moscow.strftime('%Y-%m-%dT%H:%M:%S'), 'tz': 'Europe/Moscow'}

        def create(name, trigger):
            timer = api(session, 'POST', AUTOMATIONS, {
                'sessionID': sid, 'name': name, 'trigger': trigger,
                'action': {'type': 'prompt', 'prompt': name},
            })
            check(timer['status'] == 'active', 'Timer not active')
            if trigger['type'] == 'at':
                check(timer['nextDueAt'] == due * 1000 and timer['tz'] == 'Europe/Moscow', 'Wrong time zone')
            return timer

        active = create('QA catch up', {'type': 'every', 'every': '1 minute'} if recurring else wall_clock)
        paused = create('QA resume', wall_clock)['id']
        deleted = create('QA deleted', wall_clock)['id']
        api(session, 'POST', f'{AUTOMATIONS}/{paused}/pause')
        api(session, 'DELETE', f'{AUTOMATIONS}/{deleted}')
    check(time.time() < due and not broker.llm_handler.requests, 'Deadline passed before shutdown')
    # Real elapsed time: no updates to SQLite, Windows clock or upstream scheduler.
    wake = active['nextDueAt'] / 1000 + (61 if recurring else 1)
    time.sleep(max(0, wake - time.time()))
    expected = {active['id']: 'QA catch up'}
    interval_id = active['id'] if recurring else None
    with restart(runtime, workspace, broker) as session:
        verify_delivery(session, sid, other, expected, paused, interval_id)
        api(session, 'POST', f'{AUTOMATIONS}/{paused}/resume')
        expected[paused] = 'QA resume'
        ids = verify_delivery(session, sid, other, expected, paused, interval_id)
    with restart(runtime, workspace, broker) as session:
        session.pump(2)
        check(verify_delivery(session, sid, other, expected, paused, interval_id) == ids, 'Changed on reopen')
    check(len(broker.llm_handler.requests) == 2, 'Unexpected number of model requests')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('agent_zip', type=Path)
    parser.add_argument('manifest', type=Path, help='Trusted artifact-manifest.json from the same build')
    parser.add_argument('--recurring', action='store_true', help='Miss two one-minute intervals (about 125 s)')
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text(encoding='utf-8-sig'))
    with tempfile.TemporaryDirectory(prefix='hub-reminder-') as temp:
        root = Path(temp).resolve()
        count = unpack_agent(args.agent_zip, manifest, root / 'runtime')
        capture = Capture(str(root / 'local.jsonl'))
        try:
            broker = OfflineBroker(capture, llm_handler=MockLlm(ANSWER))
            exercise(root / 'runtime', root / 'workspace', broker, args.recurring)
        finally:
            capture.close()
    mode = 'recurring' if args.recurring else 'once'
    print(f"PASS {manifest['kit']['kitId']} ({mode}): {count} files, 3 processes, 2 deliveries, 0 duplicates, 0 network calls")


if __name__ == '__main__':
    main()
