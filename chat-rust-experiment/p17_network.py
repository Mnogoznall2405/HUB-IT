"""Local transport diagnostic only. Run with python -I -B p17_network.py [http|ws]."""
import argparse
import asyncio
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time

import httpcore
import httpx
import uvicorn
from uvicorn.protocols.http.auto import AutoHTTPProtocol


ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
CLOCK = time.perf_counter
LANES = 5
TICKS = 12


def summary_ms(samples):
    values = sorted(samples)
    if not values:
        return []
    return [round(1000 * values[round((len(values) - 1) * p)], 2) for p in (.5, .95, .99)]


async def lane(url, period, hold, reuse, offset):
    kwargs = {} if reuse else {"limits": httpx.Limits(max_keepalive_connections=0)}
    rows = []
    async with httpx.AsyncClient(trust_env=False, timeout=10, **kwargs) as client:
        await asyncio.sleep(offset)
        start = CLOCK()
        for tick in range(TICKS):
            await asyncio.sleep(max(0, start + tick * period - CLOCK()))
            row = {"start": CLOCK(), "fresh": False}

            async def trace(event, info):
                if event == "connection.connect_tcp.complete":
                    row["fresh"] = True
                    row["port"] = info["return_value"].get_extra_info("client_addr")[1]
                elif event == "http11.send_request_headers.started":
                    row["lease"] = CLOCK()
                    if not row["fresh"]:
                        row["port"] = rows[-1]["port"]
                    # Positive control only: scheduling delay after pool selection.
                    if hold and tick % 2:
                        await asyncio.sleep(hold)
                    row["write"] = CLOCK()

            try:
                response = await client.get(url, extensions={"trace": trace})
                assert response.status_code == 204
                row["result"] = "ok"
            except httpx.TransportError as exc:
                row["result"] = type(exc).__name__
            row["end"] = CLOCK()
            rows.append(row)
        await asyncio.sleep(.2)  # snapshot before explicit client teardown
        snapshot = CLOCK()
    return rows, snapshot


async def matrix(url):
    cases = [(period, hold, reuse) for period, hold in (
        (4.9, 0), (5, 0), (5.1, 0), (4.9, .15),
    ) for reuse in (True, False)]
    jobs = [(case, i) for i in range(LANES) for case in cases]
    runs = await asyncio.gather(*(lane(url, *case, i * .29 + j * .02)
                                  for j, (case, i) in enumerate(jobs)))
    await asyncio.sleep(.35)  # allow both ends to process FIN
    return {case: [run for (key, _), run in zip(jobs, runs) if key == case] for case in cases}


def report_http(case, runs, connections, stopped):
    rows = [r for batch, _ in runs for r in batch]
    ports = {r["port"] for r in rows}
    links = [c for c in connections if c["port"] in ports]
    # Never infer pooling solely from a repeated ephemeral port.
    assert len(links) == len(ports) == sum(r["fresh"] for r in rows)
    if not case[2]:
        assert len(ports) == len(rows)
    by_port = {c["port"]: c for c in links}
    snapshots = {r["port"]: at for batch, at in runs for r in batch}
    failures = [r for r in rows if r["result"] != "ok"]
    gaps = [b["start"] - a["start"] for batch, _ in runs for a, b in zip(batch, batch[1:])]
    active = sum(c["lost"] > snapshots[c["port"]] for c in links)
    ordering = Counter()
    for r in failures:
        idle = by_port[r["port"]].get("idle", float("inf"))
        if idle < r["lease"]:
            ordering["before_lease_trace"] += 1
        elif idle <= r["write"]:
            ordering["during_hold"] += 1
        elif idle <= r["end"]:
            ordering["after_write_start"] += 1
        else:
            ordering["not_seen_by_error"] += 1
    print(json.dumps(dict(
        interval=case[0], hold_ms=int(case[1] * 1000), reuse=case[2],
        results=Counter(r["result"] for r in rows), ports=len(ports),
        reused=len(rows) - len(ports), asgi=sum(c["gets"] for c in links),
        idle_closes=sum("idle" in c for c in links),
        active_snapshot=active, closed_snapshot=len(links) - active,
        closed_before_shutdown=sum(c["lost"] < stopped for c in links),
        failures_reused=sum(not r["fresh"] for r in failures),
        failures_idle_order=ordering,
        gap_ms=summary_ms(gaps),
        ok_ms=summary_ms([r["end"] - r["start"] for r in rows if r["result"] == "ok"]),
    )))


def http():
    connections = []
    live = {}

    class Probe(AutoHTTPProtocol):
        def connection_made(self, transport):
            super().connection_made(transport)
            self.sample = {"port": self.client[1], "gets": 0}
            connections.append(self.sample)
            live[self.client[1]] = self.sample

        def timeout_keep_alive_handler(self):
            if not self.transport.is_closing():
                self.sample["idle"] = CLOCK()
            super().timeout_keep_alive_handler()

        def connection_lost(self, exc):
            self.sample["lost"] = CLOCK()
            live.pop(self.sample["port"], None)
            super().connection_lost(exc)

    async def empty(scope, receive, send):
        live[scope["client"][1]]["gets"] += 1
        await send({"type": "http.response.start", "status": 204, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    with socket.socket() as sock:
        sock.bind((HOST, 0))
        url = f"http://{HOST}:{sock.getsockname()[1]}/"
        server = uvicorn.Server(uvicorn.Config(
            empty, host=HOST, port=0, workers=1, http=Probe, ws="none", lifespan="off",
            proxy_headers=False, forwarded_allow_ips="", access_log=False, log_config=None,
        ))
        print("httpx", httpx.__version__, "httpcore", httpcore.__version__, "uvicorn",
              uvicorn.__version__, AutoHTTPProtocol.__name__, "keepalive", server.config.timeout_keep_alive)
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            deadline = CLOCK() + 5
            while not server.started:
                if CLOCK() > deadline or not thread.is_alive():
                    raise RuntimeError("Loopback startup failed")
                time.sleep(.01)
            runs = asyncio.run(matrix(url))
        finally:
            stopped = CLOCK()
            server.should_exit = True
            thread.join(5)
        assert not thread.is_alive() and sock.fileno() == -1 and not live
    assert len(connections) == len({c["port"] for c in connections})
    for case, batches in runs.items():
        report_http(case, batches, connections, stopped)
    print("accepted", len(connections), "active", len(live), "listener closed")


# This tests externally observable socket behaviour, not the page or its HTTP fallback.
# A browser E2E cannot deterministically freeze the clock and order late frames vs timers.
VITEST = r"""
let client, release, sockets, expired, received
const tick = ms => vi.advanceTimersByTimeAsync(ms)
const current = () => sockets.at(-1)
const online = () => window.dispatchEvent(new Event('online'))

class Wire {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 0
  sent = []
  constructor(url) {
    if (url !== 'ws://127.0.0.1/chat/ws') throw new Error('unexpected address')
    sockets.push(this)
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  close() { this.readyState = 3 }
  drop() {
    this.close()
    this.onclose?.({code: 1006})
  }
  send(frame) {
    if (this.readyState !== 1) throw new Error('closed')
    this.sent.push(JSON.parse(frame))
  }
  frame(type, request_id, id) {
    this.onmessage?.({data: JSON.stringify({type, request_id, conversation_id: 'a', payload: {id}})})
  }
  answerAfter(ms, type) {
    const id = this.sent.at(-1).request_id
    setTimeout(() => this.frame(type, id, 'ok'), ms)
  }
}

beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(.5) // midpoint of reconnect jitter
  sockets = []
  received = []
  expired = 0
  vi.stubGlobal('WebSocket', Wire)
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    WebSocket, location: new URL('http://127.0.0.1'),
    setTimeout, clearTimeout, setInterval, clearInterval,
  }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), {visibilityState: 'visible'}))
  const api = await import('./lib/chatSocket.js')
  window.addEventListener(api.CHAT_SOCKET_SESSION_EXPIRED_EVENT, () => expired++)
  window.addEventListener(api.CHAT_SOCKET_MESSAGE_CREATED_EVENT, e => received.push(e.detail.payload.id))
  client = api.chatSocket
  release = client.retain()
  await client.subscribeInbox()
  client.subscribeConversation('a')
  current().open()
})

afterEach(async () => {
  try {
    release?.()
    const count = sockets.length
    online()
    await tick(130000)
    expect(sockets).toHaveLength(count)
    expect(sockets.every(s => s.readyState === Wire.CLOSED)).toBe(true)
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

function verifyRecovery() {
  const next = current()
  next.open()
  expect(client.getConnectionState()).toBe('connected')
  expect(next.sent.map(f => [f.type, f.conversation_id])).toEqual([
    ['chat.subscribe_inbox', undefined], ['chat.subscribe_conversation', 'a'],
  ])
  sockets[0].frame('chat.message.created', null, 'stale')
  sockets[0].drop()
  next.frame('chat.message.created', null, 'first')
  sockets[0].frame('chat.message.created', null, 'first')
  next.frame('chat.message.created', null, 'second')
  expect(received).toEqual(['first', 'second'])
  expect(client.isOpen()).toBe(true)
}

for (const [seconds, failedAt, nextAt] of [
  [5, [1, 3], 8],
  [30, [1, 3, 8, 18], 38],
  [120, [1, 3, 8, 18, 38, 68, 98], 128],
]) {
  for (const notify of [false, true]) {
    it(`1006 for ${seconds}s, online=${notify}`, async () => {
      const pending = client.sendMessage('a', 'test')
      sockets[0].drop()
      await expect(pending).rejects.toThrow(/disconnected/)
      let elapsed = 0
      for (const at of failedAt) {
        const count = sockets.length
        await tick((at - elapsed) * 1000 - 1)
        expect(sockets).toHaveLength(count)
        await tick(1)
        expect(sockets).toHaveLength(count + 1)
        current().drop()
        elapsed = at
      }
      await tick((seconds - elapsed) * 1000)
      expect(expired).toBe(seconds === 5 ? 0 : 1)
      if (notify) {
        online()
        online()
      } else {
        await tick((nextAt - seconds) * 1000 - 1)
        expect(sockets).toHaveLength(failedAt.length + 1)
        await tick(1)
      }
      expect(sockets).toHaveLength(failedAt.length + 2)
      verifyRecovery()
      await tick(9000)
      expect(sockets).toHaveLength(failedAt.length + 2)
    })
  }

  it(`sleep ${seconds}s with suspended timers`, async () => {
    vi.setSystemTime(Date.now() + seconds * 1000)
    expect(client.recoverAfterSystemResume()).toBe(true)
    expect(client.recoverAfterSystemResume()).toBe(false)
    online()
    expect(sockets).toHaveLength(2)
    verifyRecovery()
  })
}

it('sleep with an in-flight send and an ACK on the retired socket', async () => {
  const old = current()
  let outcome = 'waiting'
  const done = client.sendMessage('a', 'test').then(
    () => { outcome = 'ok' }, e => { outcome = e.message },
  )
  const id = old.sent.at(-1).request_id
  await tick(4000)
  vi.setSystemTime(Date.now() + 120000)
  client.recoverAfterSystemResume()
  await tick(300)
  verifyRecovery()
  old.frame('chat.command.ok', id, 'late')
  // A retired socket's pending send retains the original seven-second
  // budget: 4 s already elapsed plus 300 ms of reconnect time.
  await tick(2699)
  expect(outcome).toBe('waiting')
  await tick(1)
  await done
  expect(outcome).toBe('Chat websocket command timed out')
  expect(sockets.flatMap(s => s.sent).filter(f => f.type === 'chat.send_message')).toHaveLength(1)
})

for (const rtt of [250, 4900, 5100]) {
  it(`network switch, pong RTT ${rtt}ms`, async () => {
    online()
    expect(current().sent.at(-1).type).toBe('chat.ping')
    current().answerAfter(rtt, 'chat.pong')
    await tick(5999)
    expect(sockets).toHaveLength(1)
    await tick(1)
    if (rtt < 5000) {
      expect(sockets).toHaveLength(1)
      expect(client.isOpen()).toBe(true)
    } else {
      expect(sockets).toHaveLength(2)
      verifyRecovery()
    }
  })
}

for (const rtt of [250, 6900, 7100]) {
  it(`message ACK RTT ${rtt}ms, no implicit resend`, async () => {
    const outcome = client.sendMessage('a', 'test').then(() => 'ok', e => e.message)
    current().answerAfter(rtt, 'chat.command.ok')
    await tick(7200)
    expect(await outcome).toBe(rtt < 7000 ? 'ok' : 'Chat websocket command timed out')
    expect(current().sent.filter(f => f.type === 'chat.send_message')).toHaveLength(1)
    expect(client.isOpen()).toBe(true)
  })
}

it('visible after network switch, stale OPEN and missing pong', async () => {
  document.visibilityState = 'hidden'
  document.dispatchEvent(new Event('visibilitychange'))
  expect(current().sent.some(f => f.type === 'chat.ping')).toBe(false)
  document.visibilityState = 'visible'
  document.dispatchEvent(new Event('visibilitychange'))
  expect(current().sent.at(-1).type).toBe('chat.ping')
  await tick(5000)
  expect(client.isOpen()).toBe(false)
  await tick(1000)
  verifyRecovery()
})

it('silent loss without online/visibility events', async () => {
  await tick(74999)
  expect(client.isOpen()).toBe(true)
  expect(current().sent.filter(f => f.type === 'chat.ping')).toHaveLength(2)
  await tick(1)
  expect(client.isOpen()).toBe(false)
  await tick(1000)
  expect(sockets).toHaveLength(2)
  verifyRecovery()
})

it('network returns while handshake hangs', async () => {
  current().drop()
  await tick(1000)
  await tick(4000)
  online()
  await tick(5999)
  expect(current().readyState).toBe(Wire.CONNECTING)
  await tick(1)
  expect(current().readyState).toBe(Wire.CLOSED)
  await tick(2000)
  expect(sockets).toHaveLength(3)
  verifyRecovery()
})
"""


def ws():
    scratch = ROOT / ".codex_tmp"
    deps = scratch / "chat-final-web-swrmu88h/WEB-itinvent/frontend/node_modules"
    runner = deps / "vitest/vitest.mjs"
    node = shutil.which("node")
    assert node and runner.is_file()
    source = (ROOT / "WEB-itinvent/frontend/src/lib/chatSocket.js").read_bytes()
    lab = Path(tempfile.mkdtemp(prefix="p17-network-", dir=scratch))
    print(lab.name, "chatSocket.js sha256", hashlib.sha256(source).hexdigest(), flush=True)
    (lab / "lib").mkdir()
    (lab / "lib/chatSocket.js").write_bytes(source)
    for name, body in {
        "api/http.js": "export const API_V1_BASE = ''",
        "api/chatWsAuth.js": "export function getWsTicket(){throw Error('offline only')}",
        "components/chat/chatStructuredContent.js": """
            export const getChatContactPreviewText = null, getChatPollPreviewText = null,
              parseChatContactBody = null, resolveChatMessagePoll = null
        """,
        "lib/chatFeature.js": "export const CHAT_WS_ENABLED = true",
        "lib/debugClientLog.js": "export function emitAgentDebugLog(){}",
        "lib/swrCache.js": "export function invalidateSWRCacheByPrefix(){}",
        "network.test.js": VITEST,
        "vitest.config.mjs": """
            export default {
              envDir: false, cacheDir: './.cache', server: {hmr: false, watch: null},
              test: {environment: 'node', globals: true, cache: false, pool: 'threads',
                     poolOptions: {threads: {singleThread: true}}}
            }
        """,
    }.items():
        path = lab / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf8")
    env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "PATH") if k in os.environ}
    env.update(TEMP=str(lab), TMP=str(lab), TMPDIR=str(lab), CI="1", NO_COLOR="1")
    subprocess.run([node, str(runner), "run", "--config", "vitest.config.mjs",
                    "--reporter=verbose", "network.test.js"], cwd=lab, env=env, check=True)
    print("scratch bytes", sum(p.stat().st_size for p in lab.rglob("*") if p.is_file()))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("http", "ws", "all"), nargs="?", default="all")
    mode = parser.parse_args().mode
    if mode != "ws":
        http()
    if mode != "http":
        ws()
