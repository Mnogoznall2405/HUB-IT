// Run only from route_rehearsal.py against a separate Vite build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');

const { base, room, other, reader, users, check_collision, check_gap } = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.equal(process.env.E2E_LOCAL, '1');
assert.match(base, /^http:\/\/127\.0\.0\.1:\d{5}$/);
assert.ok(Number(new URL(base).port) >= 49152);
assert.match(room, /^[0-9a-f-]{36}$/);
const endpoint = `${base}/api/v1/chat/conversations/${room}/messages`;
const text = n => `browser-check-${n}`;
const clock = ms => new Promise(resolve => setTimeout(resolve, ms));
let stage = 'start';
const faults = new Set();

async function until(check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error('timeout');
    await clock(50);
  }
}

async function client(browser, i) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addCookies([{ url: base, httpOnly: true, name: 'itinvent_access_token', value: users[i] }]);
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    const name = url.pathname;
    if (name.startsWith('/api/v1/chat/') || name === '/api/v1/auth/me') return route.continue();
    if (name === '/chat' || name.startsWith('/assets/')) return route.continue();
    return route.fulfill({ status: 404, json: {} });
  });
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem('hubit:desktop-handoff', 'never'));
  const received = [];
  const sidebar = [];
  const totals = [];
  const sent = new Map();
  const read = [];
  const http = [];
  const attempts = [];
  const cursors = [];
  const otherFrames = [];
  const historyReads = [];
  page.on('response', async response => {
    const url = new URL(response.url());
    if (url.pathname !== new URL(endpoint).pathname || response.request().method() !== 'GET') return;
    const sample = { stage, after: url.searchParams.has('after_message_id'), status: response.status() };
    historyReads.push(sample);
    const data = await response.json().catch(() => null);
    sample.sequences = data?.items?.map(item => item.conversation_seq);
  });
  const acks = new Set();
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === new URL(endpoint.replace(room, other)).pathname) {
      cursors.push(url.searchParams.get('after_message_id'));
    }
    if ([endpoint, endpoint.replace(room, other)].includes(request.url()) && request.method() === 'POST') {
      attempts.push(request.postDataJSON());
    }
  });
  let opens = 0;
  page.on('pageerror', e => faults.add(e.name));
  page.on('response', r => {
    if (r.url() === endpoint && r.request().method() === 'POST') {
      http.push({ status: r.status(), data: r.request().postDataJSON() });
    }
    const p = new URL(r.url()).pathname;
    if (r.status() >= 400 && (p.startsWith('/api/v1/chat/') || p === '/api/v1/auth/me')) {
      faults.add(`${p.replace(room, ':room')}:${r.status()}`);
    }
  });
  page.on('websocket', ws => {
    if (ws.url() !== `${base.replace('http:', 'ws:')}/api/v1/chat/ws`) return;
    ws.on('framesent', frame => {
      const event = JSON.parse(String(frame.payload));
      if (event.type === 'chat.send_message') sent.set(event.payload.body, event.payload.client_message_id);
    });
    ws.on('framereceived', frame => {
      const event = JSON.parse(String(frame.payload));
      if (event.type === 'chat.connected') opens++;
      if (event.conversation_id === other && ['chat.message.created', 'chat.message.updated'].includes(event.type)) {
        otherFrames.push(event.payload.body);
      }
      if (event.type === 'chat.conversation.updated' && event.payload.conversation?.id === room) {
        sidebar.push(event.payload.conversation.unread_count);
      }
      if (event.type === 'chat.unread.summary') totals.push(event.payload.messages_unread_total);
      if (event.type === 'chat.command.ok') acks.add(event.payload.client_message_id);
      if (event.type === 'chat.message.read' && event.conversation_id === room
          && event.payload.reader_user_id === reader) read.push(event.payload.message_id);
      if (event.type === 'chat.message.created' && event.conversation_id === room) {
        received.push(event.payload.body);
      }
    });
  });
  await page.goto(`${base}/chat?conversation=${i ? other : room}`, { waitUntil: 'domcontentloaded' });
  const input = page.getByTestId('chat-composer-textarea');
  await input.waitFor({ timeout: 20000 });
  const composerReady = await page.evaluate(() => ({
    ms: Math.round(performance.now()),
    scripts: performance.getEntriesByType('resource').filter(r => /\.js$/.test(new URL(r.name).pathname)).length,
    dialogs: performance.getEntriesByType('resource').filter(r => /\/(ChatPageDialogsSection|ChatDialogs)-/.test(r.name)).length,
  }));
  await until(() => opens >= 1);
  if (i) {
    await page.getByRole('button', { name: /^\u0411\u0435\u0441\u0435\u0434\u044b/ }).click({ timeout: 10000 });
  }
  return {
    context, received, sent, read, http, attempts, acks, sidebar, totals, cursors, otherFrames, composerReady, connected: () => opens,
    async searchProbe() {
      // Hold only obsolete requests. The replacement query still hits the real API.
      const held = [];
      await page.route('**/api/v1/chat/**', route => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('q') !== 'stale-probe') return route.fallback();
        held.push(route);
      });
      await page.evaluate(() => {
        const open = XMLHttpRequest.prototype.open;
        window.probe = { started: 0, aborted: 0 };
        XMLHttpRequest.prototype.open = function (method, path, ...args) {
          if (new URL(path, location.origin).searchParams.get('q') === 'stale-probe') {
            window.probe.started++;
            this.addEventListener('abort', () => window.probe.aborted++, { once: true });
          }
          return open.call(this, method, path, ...args);
        };
      });
      try {
        stage = 'thread-search';
        await page.getByRole('button', { name: 'Поиск по сообщениям', exact: true }).click({ timeout: 5000 });
        const field = page.getByRole('dialog').getByLabel('Текст сообщения');
        await field.fill('stale-probe');
        await until(() => held.length === 1);
        const fresh = page.waitForResponse(r => r.url().includes('/messages/search?')
          && new URL(r.url()).searchParams.get('q') === text(6), { timeout: 8000 });
        await field.fill(text(6));
        assert.ok((await (await fresh).json()).items.some(item => item.body === text(6)));
        await page.getByRole('dialog').getByRole('button', { name: 'Закрыть', exact: true }).click();
        stage = 'sidebar-search';
        const sidebar = page.getByRole('textbox', { name: 'Поиск чатов', exact: true });
        await sidebar.fill('stale-probe', { timeout: 5000 });
        await until(() => held.length === 3);
        await sidebar.clear();
        await clock(350);
        const probe = await page.evaluate(() => window.probe);
        assert.equal(probe.started, 3);
        return probe;
      } finally {
        await Promise.all(held.map(route => route.fulfill({ json: { items: [] } }).catch(() => {})));
      }
    },
    badge: page.getByTestId(`chat-unread-badge-${room}`),
    failed: page.getByTestId('chat-message-failed-action'),
    async openOther() {
      const before = opens;
      await page.goto(`${base}/chat?conversation=${other}`, { waitUntil: 'domcontentloaded' });
      await input.waitFor({ timeout: 20000 });
      await until(() => opens > before);
    },
    async measureFrame(startOnClick) {
      if (startOnClick) await input.fill(text(4));
      await page.evaluate(({ startOnClick, body }) => {
        const start = () => {
          const begin = performance.now();
          const check = () => {
            const thread = document.querySelector('[data-testid="chat-thread-content"]');
            if (!thread?.innerText.includes(body)) return requestAnimationFrame(check);
            // Second rAF is a paint opportunity, not a display timestamp.
            requestAnimationFrame(() => { window.labFrameMs = performance.now() - begin; });
          };
          requestAnimationFrame(check);
        };
        if (startOnClick) {
          document.querySelector('[data-testid="chat-composer-send-button"]')
            .addEventListener('click', start, { capture: true, once: true });
        } else {
          window.addEventListener('chat-ws-message-created', e => {
            if (e.detail?.payload?.body === body) start();
          });
        }
      }, { startOnClick, body: text(4) });
    },
    async frameMs() {
      await page.waitForFunction(() => Number.isFinite(window.labFrameMs), undefined, { timeout: 10000 });
      return page.evaluate(() => window.labFrameMs);
    },
    async reload() {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await input.waitFor({ timeout: 20000 });
    },
    async disconnect() {
      const drop = await context.request.post(`${base}/_lab/drop-own-chat`);
      assert.equal(drop.status(), 200);
      assert.equal((await drop.json()).closed, 1);
      await context.setOffline(true);
      await clock(2000);
    },
    async send(n) {
      await input.fill(text(n));
      await page.getByTestId('chat-composer-send-button').click();
    },
    async verify(n) {
      const item = page.getByTestId('chat-thread-content').getByText(text(n), { exact: true });
      await item.waitFor({ timeout: 12000 }).catch(async error => {
        const thread = page.getByTestId('chat-thread-content');
        console.error('History check:', JSON.stringify({
          n, opens, historyReads, sidebar, totals, count: await thread.count(),
          visible: (await thread.allTextContents()).join('').match(/browser-check-\d+/g),
        }));
        throw error;
      });
      assert.equal(await item.count(), 1);
    },
  };
}

async function run() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHAT_LAB_CHROMIUM || undefined,
  });
  try {
    stage = 'open';
    const [author, peer] = await Promise.all([client(browser, 0), client(browser, 1)]);
    stage = 'composer';
    await author.send(1);
    stage = 'badge';
    await peer.badge.waitFor({ timeout: 15000 }).catch(error => {
      console.error('Peer text count, sidebar, summary:', peer.received.length, peer.sidebar, peer.totals);
      throw error;
    });
    assert.equal(await peer.badge.textContent(), '1');
    await peer.badge.click();
    stage = 'read';
    await peer.verify(1);
    await peer.badge.waitFor({ state: 'hidden', timeout: 15000 });
    await until(() => author.read.some(Boolean) && author.acks.has(author.sent.get(text(1))));
    assert.deepEqual(peer.received, [text(1)]);
    stage = 'offline';
    const before = peer.connected();
    // Chromium offline emulation can pause TCP without closing it. Also drop the server socket.
    await peer.disconnect();
    for (const n of [2, 3]) {
      const data = { client_message_id: `browser-${room}-${n}`, body: text(n), kind: 'text', body_format: 'plain' };
      const response = await author.context.request.post(endpoint, { data });
      assert.equal(response.status(), 200);
      const retry = await author.context.request.post(endpoint, { data });
      assert.equal(retry.status(), 200);
      assert.equal((await retry.json()).id, (await response.json()).id);
    }
    assert.deepEqual(peer.received, [text(1)]);
    assert.equal(peer.connected(), before);
    stage = 'reconnect';
    await peer.context.setOffline(false);
    await until(() => peer.connected() > before, 40000);
    for (const n of [2, 3]) await peer.verify(n);
    stage = 'live';
    await Promise.all([author.measureFrame(true), peer.measureFrame(false)]);
    stage = 'live-send';
    await author.send(4);
    await until(() => peer.received.includes(text(4)));
    stage = 'live-frame';
    const [click_to_frame, event_to_frame] = await Promise.all([author.frameMs(), peer.frameMs()]);
    await clock(500);
    for (const n of [1, 2, 3, 4]) await peer.verify(n);
    assert.equal(peer.received.filter(body => body === text(4)).length, 1);
    stage = 'lost-ack';
    const original = author.connected();
    await author.send(5);
    await peer.verify(5);
    await until(() => author.http.some(r => r.data.body === text(5)) && author.connected() > original, 30000);
    const fallback = author.http.filter(r => r.data.body === text(5));
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0].status, 200);
    const key = author.sent.get(text(5));
    assert.ok(key && !author.acks.has(key));
    assert.equal(fallback[0].data.client_message_id, key);
    stage = 'sender-offline';
    const beforeResend = author.connected();
    await author.disconnect();
    await author.send(6);
    await author.failed.waitFor({ timeout: 20000 });
    assert.ok(!peer.received.includes(text(6)));
    const offlineKey = author.attempts.find(r => r.body === text(6))?.client_message_id;
    assert.ok(offlineKey);
    stage = 'sender-resend';
    await author.context.setOffline(false);
    await until(() => author.connected() > beforeResend, 25000);
    await until(() => peer.received.includes(text(6)), 40000);
    await author.failed.waitFor({ state: 'hidden', timeout: 15000 });
    const retryKey = author.sent.get(text(6)) || author.http.find(r => r.data.body === text(6))?.data.client_message_id;
    assert.equal(retryKey, offlineKey);
    await clock(1000);
    for (const n of [5, 6]) {
      await author.verify(n);
      await peer.verify(n);
      assert.equal(peer.received.filter(body => body === text(n)).length, 1);
    }
    stage = 'reload';
    await author.reload();
    for (let n = 1; n <= 6; n++) await author.verify(n);
    const search = check_gap ? await author.searchProbe() : null;
    if (check_collision) {
      stage = 'two-senders';
      await Promise.all([author.openOther(), peer.openOther()]);
      await author.send(7);
      await peer.verify(7);
      const key = author.sent.get(text(7)) || author.attempts.find(r => r.body === text(7))?.client_message_id;
      assert.ok(key);
      const data = { client_message_id: key, body: text(8), kind: 'text', body_format: 'plain' };
      const post = () => peer.context.request.post(endpoint.replace(room, other), { data });
      const response = await post();
      const repeat = await post();
      assert.equal(response.status(), 200);
      assert.equal(repeat.status(), 200);
      assert.equal((await repeat.json()).id, (await response.json()).id);
      await author.verify(8);
      await author.verify(7);
      if (check_gap) {
        stage = 'missing-relay';
        const before = author.connected();
        const cursor = (await response.json()).id;
        assert.ok(cursor);
        author.cursors.length = 0;
        await peer.send(9);
        await author.verify(9);
        assert.equal(author.connected(), before);
        assert.ok(!author.otherFrames.includes(text(9)));
        assert.ok(author.cursors.includes(cursor));
      }
      await Promise.all([author.reload(), peer.reload()]);
      for (const n of check_gap ? [7, 8, 9] : [7, 8]) await Promise.all([author.verify(n), peer.verify(n)]);
    }
    process.stdout.write(JSON.stringify({ visible: 6, caught_up: true, live_after_reconnect: true, reloaded: true,
      collision_verified: Boolean(check_collision), gap_recovered: Boolean(check_gap), search,
      frame_sample_ms: { click_to_frame, event_to_frame },
      composer_ready: [author.composerReady, peer.composerReady],
      badge: [1, 0], read_receipt: true, offline_resend: true, http_fallback: true, same_key: true,
      opens: peer.connected(), chromium: browser.version(), diagnostics: [...faults] }));
  } finally {
    await browser.close();
  }
}

run().catch(err => {
  console.error('Browser stage:', stage, err.name, [...faults]);
  process.exitCode = 1;
});
