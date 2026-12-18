// Launched by p20_ui.py only. No persisted context, credentials or full URLs.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { base, users, room, other, cached, trace, poll, late, history: populated, switch: switching, holdInbox, mobile, typeEarly, overtake } = JSON.parse(require('node:fs').readFileSync(0));
assert.equal(process.env.E2E_LOCAL, '1');
assert.match(base, /^http:\/\/127\.0\.0\.1:\d{5}$/);
assert.ok(Number(new URL(base).port) >= 49152);
const faults = new Set();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let releaseHistory;
const pendingHistory = new Promise(resolve => { releaseHistory = resolve; });
let historyFetched;
const emptyHistory = new Promise(resolve => { historyFetched = resolve; });

async function client(browser, i) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    ...(mobile ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : {}),
  });
  let releaseInbox;
  const historyFinished = new Promise(resolve => { releaseInbox = resolve; });
  let inboxCount = 0;
  let holdFirst = late && i === 0;
  await context.addCookies([{ url: base, httpOnly: true, name: 'itinvent_access_token', value: users[i] }]);
  if (!cached) await context.route('**/*', async route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== base) return route.abort();
    if (holdInbox && pathname === '/api/v1/chat/conversations' && route.request().method() === 'GET') {
      inboxCount += 1;
      await historyFinished;
    }
    if (holdFirst && pathname.endsWith(`/${room}/thread-bootstrap`)) {
      holdFirst = false;
      const response = await route.fetch({ maxRedirects: 0 });
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).items.length > 0, Boolean(populated));
      historyFetched();
      await pendingHistory;
      return route.fulfill({ response });
    }
    if (pathname.startsWith('/api/v1/chat/') || pathname === '/api/v1/auth/me'
        || pathname === '/chat' || pathname.startsWith('/assets/')) return route.continue();
    return route.fulfill({ status: 404, json: {} });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('request', req => { if (new URL(req.url()).origin !== base) faults.add('external'); });
  page.on('pageerror', e => faults.add(e.name));
  page.on('response', r => {
    if (holdInbox && new URL(r.url()).pathname.endsWith('/thread-bootstrap')) releaseInbox();
    if (r.status() >= 400 && /^\/(assets|api\/v1\/(chat|auth\/me))\//.test(new URL(r.url()).pathname)) faults.add(r.status());
  });
  await page.addInitScript(expectedRow => {
    localStorage.setItem('hubit:desktop-handoff', 'never');
    window.longTasks = [];
    new PerformanceObserver(list => {
      for (const r of list.getEntries()) window.longTasks.push([Math.round(r.startTime), Math.round(r.duration)]);
    }).observe({ type: 'longtask' });
    const check = () => {
      const editor = document.querySelector('[data-testid="chat-composer-textarea"]');
      if (!editor?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
          !editor.offsetHeight || editor.disabled || editor.readOnly) return requestAnimationFrame(check);
      window.editorAt = Math.round(performance.now());
      requestAnimationFrame(() => { window.frameAt = Math.round(performance.now()); });
    };
    requestAnimationFrame(check);
    if (expectedRow) {
      const checkHistory = () => {
        const thread = document.querySelector('[data-testid="chat-thread-content"]');
        if (!thread?.textContent.includes(expectedRow) || !thread.offsetHeight) {
          return requestAnimationFrame(checkHistory);
        }
        requestAnimationFrame(() => { window.historyFrameAt = Math.round(performance.now()); });
      };
      requestAnimationFrame(checkHistory);
    }
  }, populated ? `P20-${i ? 'B' : 'A'}-row-24` : null);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  let delivered;
  const frames = [];
  const arrival = new Promise(resolve => { delivered = resolve; });
  page.on('websocket', ws => ws.on('framereceived', frame => {
    const e = JSON.parse(String(frame.payload));
    if (overtake && e.type === 'chat.message.created' && e.payload.conversation_id === room) {
      frames.push({ seq: e.payload.conversation_seq, body: e.payload.body });
    }
    if (e.type === 'chat.message.created' && e.payload.body === 'p20-first-send') delivered(performance.now());
  }));
  return { page, cdp, i, frames, arrival, input: page.getByTestId('chat-composer-textarea'), inboxCount: () => inboxCount };
}

async function open({ page, input, cdp, i }, reload = false) {
  const url = `${base}/chat?conversation=${i && !overtake ? other : room}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  let firstKey;
  if (typeEarly) {
    await page.waitForFunction(() => window.editorAt);
    await input.press('x');
    assert.equal(await input.inputValue(), 'x');
    firstKey = await page.evaluate(() => Math.round(performance.now()));
  }
  await input.waitFor({ timeout: 20000 });
  const m = await page.evaluate(() => {
    const ms = Math.round(performance.now());
    const resources = performance.getEntriesByType('resource').map(r => [
      new URL(r.name).pathname.replace(/^\/assets\//, '').replace(/[a-f0-9-]{36}/g, ':id'),
      Math.round(r.startTime), Math.round(r.requestStart), Math.round(r.responseStart), Math.round(r.responseEnd), r.transferSize,
    ]);
    const nav = performance.getEntriesByType('navigation')[0];
    return { ms, scripts: resources.filter(r => r[0].endsWith('.js')).length, resources,
      html: Math.round(nav.responseEnd), dcl: Math.round(nav.domContentLoadedEventEnd), tasks: window.longTasks };
  });
  const { metrics } = await cdp.send('Performance.getMetrics');
  for (const { name, value } of metrics) {
    if (['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'V8CompileDuration'].includes(name)) {
      m[name] = Math.round(value * 1000);
    }
  }
  await page.waitForFunction(() => window.frameAt);
  Object.assign(m, await page.evaluate(() => ({ editor: window.editorAt, frame: window.frameAt })));
  assert.ok(await input.isEditable());
  if (typeEarly) {
    m.firstKey = firstKey;
    await page.getByTestId('chat-thread-content').getByText(`P20-${i ? 'B' : 'A'}-row-24`, { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'x');
  }
  await input.fill('P20-probe');
  assert.equal(await input.inputValue(), 'P20-probe');
  await input.fill('');
  m.typed = await page.evaluate(() => Math.round(performance.now()));
  if (!reload && !late && !poll && !switching) {
    const initialHistory = await page.waitForFunction(() => performance.getEntriesByType('resource')
      .find(r => new URL(r.name).pathname.endsWith('/thread-bootstrap'))?.responseEnd);
    m.historyResponse = Math.round(await initialHistory.jsonValue());
    if (populated) {
      const thread = page.getByTestId('chat-thread-content');
      await thread.getByText(`P20-${i ? 'B' : 'A'}-row-24`, { exact: true }).waitFor();
      m.historyVisible = await page.evaluate(() => Math.round(performance.now()));
      await page.waitForFunction(() => window.historyFrameAt);
      m.historyFrame = await page.evaluate(() => window.historyFrameAt);
    }
  }
  if (reload) m.hits = m.resources.filter(r => r[0].endsWith('.js') && r[5] === 0).length;
  return m;
}

async function reenter({ page, input }) {
  await page.evaluate(() => {
    history.pushState({ idx: (history.state?.idx || 0) + 1 }, '', '/help');
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  });
  await input.waitFor({ state: 'detached' });
  await page.evaluate(() => {
    window.backAt = performance.now();
    history.back();
  });
  await input.waitFor();
  assert.ok(await input.isEditable());
  assert.equal(new URL(page.url()).pathname, '/chat');
  return page.evaluate(() => Math.round(performance.now() - window.backAt));
}

async function sendImmediately([author, peer]) {
  const deadline = new Promise(resolve => setTimeout(() => resolve(null), 12000).unref());
  if (late) assert.equal(await Promise.race([emptyHistory, deadline]), undefined);
  await author.input.fill('p20-first-send');
  const start = performance.now();
  await author.page.getByTestId('chat-composer-send-button').click();
  if (late) {
    assert.ok((await Promise.race([peer.arrival, deadline])) > start);
    await pause(300);
    assert.equal(new URL(author.page.url()).searchParams.get('conversation'), room);
    releaseHistory();
  }
  const bubble = author.page.getByTestId('chat-thread-content').getByText('p20-first-send', { exact: true });
  await bubble.waitFor();
  const end = await Promise.race([peer.arrival, deadline]);
  assert.ok(end > start);
  if (late) {
    if (populated) {
      await author.page.getByTestId('chat-thread-content').getByText('P20-A-row-24', { exact: true }).waitFor();
      assert.equal(await bubble.count(), 1);
    }
    await reenter(author);
    await bubble.waitFor();
    assert.equal(await bubble.count(), 1);
  }
  return Math.round(end - start);
}

async function checkOvertake([observer, ...authors]) {
  await observer.page.getByRole('button', { name: /^Беседы/ }).click();
  const sidebar = observer.page.locator('[data-chat-active]').filter({ hasText: 'P20-A' });
  await sidebar.waitFor();
  await Promise.all(authors.map(({ input }, i) => input.fill(`P25-author-${i}`)));
  await Promise.all(authors.map(({ page }) => page.getByTestId('chat-composer-send-button').click()));
  const thread = observer.page.getByTestId('chat-thread-content');
  for (const i of [0, 1]) await thread.getByText(`P25-author-${i}`, { exact: true }).waitFor();
  const wire = observer.frames.map(f => f.seq);
  assert.deepEqual(wire, [2, 1]);
  const expected = observer.frames.map(f => f.body).reverse();
  const rendered = (await thread.innerText()).match(/P25-author-[01]/g);
  assert.deepEqual(rendered, expected);
  await sidebar.filter({ hasText: expected[1] }).waitFor({ timeout: 5000 }).catch(async error => {
    console.error('P25 sidebar matches', await sidebar.count(),
      (await sidebar.allTextContents()).map(text => text.match(/P25-author-[01]/g)));
    throw error;
  });
  assert.ok(!(await sidebar.innerText()).includes(expected[0]));
  await reenter(observer);
  await thread.getByText(expected[1], { exact: true }).waitFor();
  assert.deepEqual((await thread.innerText()).match(/P25-author-[01]/g), expected);
  return { wire, rendered, latest: expected[1], restored: true };
}

async function checkPoll({ page }) {
  const calls = [];
  page.on('request', req => {
    if (req.method() !== 'POST') return;
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/poll-vote')) calls.push(req.postDataJSON().option_index);
    if (path.endsWith('/poll-close')) calls.push('close');
  });
  const card = page.getByTestId('chat-poll-card').filter({ hasText: 'P21 vote' });
  const menu = async name => {
    await card.getByText('P21 vote', { exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  await card.getByLabel('Вариант Alpha').click();
  await card.getByText('1 голос', { exact: true }).waitFor();
  await menu('Отменить голос');
  await card.getByText('Нет голосов', { exact: true }).waitFor();
  await menu('Остановить опрос');
  const confirm = page.getByRole('dialog', { name: 'Остановить опрос?' });
  await confirm.waitFor();
  assert.deepEqual(calls, [0, 0]);
  await confirm.getByRole('button', { name: 'Остановить', exact: true }).click();
  await card.getByText('Итоги', { exact: true }).waitFor();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await card.getByText('Итоги', { exact: true }).waitFor();
  await card.getByText('Нет голосов', { exact: true }).waitFor();
  assert.deepEqual(calls, [0, 0, 'close']);
  return { calls, persisted: true };
}

async function switchChats({ page, input }) {
  const thread = page.getByTestId('chat-thread-content');
  const select = async name => {
    const row = page.locator('[data-chat-active]').filter({ hasText: `P20-${name}` });
    await row.evaluate(el => el.addEventListener('click', () => { window.clicked = performance.now(); },
      { capture: true, once: true }));
    await row.click();
  };
  for (const name of ['A', 'B']) {
    if (name === 'B') await select(name);
    await input.fill(`p20-message-${name}`);
    await page.getByTestId('chat-composer-send-button').click();
    await thread.getByText(`p20-message-${name}`, { exact: true }).waitFor();
    await pause(450);
  }
  const times = [];
  for (const name of ['A', 'B', 'A', 'B', 'A', 'B', 'A', 'B']) {
    await select(name);
    await page.waitForFunction(target => {
      const el = document.querySelector('[data-testid="chat-thread-content"]');
      const editor = document.querySelector('[data-testid="chat-composer-textarea"]');
      return el?.innerText.includes(`p20-message-${target}`) && !el.innerText.includes(`p20-message-${target === 'A' ? 'B' : 'A'}`)
        && editor?.offsetHeight && !editor.disabled && !editor.readOnly;
    }, name);
    times.push(await page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => resolve(Math.round(performance.now() - window.clicked))))));
    await pause(180);
  }
  return times;
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server'] });
  const result = { chromium: browser.version() };
  try {
    const pair = await Promise.all(users.map((_, i) => client(browser, i)));
    const cdp = pair[0].cdp;
    const gcs = [];
    if (trace) {
      cdp.on('Tracing.dataCollected', ({ value }) => {
        for (const e of value) if (/^(MinorGC|MajorGC)$/.test(e.name)) gcs.push([e.name, e.dur / 1000]);
      });
      await cdp.send('Tracing.start', { categories: 'devtools.timeline,v8' });
    }
    result.cold = await Promise.all(pair.map(c => open(c)));
    if (trace) {
      const done = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
      await cdp.send('Tracing.end');
      await done;
      result.gc = gcs;
    }
    if (poll) result.poll = await checkPoll(pair[0]);
    if (switching || late) result.sendToPeer = await sendImmediately(pair);
    await Promise.all(pair.map(c => c.page.waitForFunction(() =>
      performance.getEntriesByType('resource').some(r => r.name.includes('/api/v1/chat/ai/bots')))));
    if (overtake) result.order = await checkOvertake(pair);
    result.secondary = await pair[0].page.evaluate(() => performance.getEntriesByType('resource')
      .filter(r => /\/(health|ai\/bots|thread-bootstrap|conversations)(\?|$)/.test(r.name))
      .map(r => [new URL(r.name).pathname.split('/').pop(), Math.round(r.startTime), Math.round(r.responseEnd)]));
    await pause(350);
    if (holdInbox) {
      result.inboxReads = pair.map(c => c.inboxCount());
      assert.deepEqual(result.inboxReads, [1, 1]);
    }
    if (cached) {
      result.reload = await Promise.all(pair.map(c => open(c, true)));
      result.spa = await Promise.all(pair.map(reenter));
    }
    if (switching) {
      await pair[0].page.getByRole('button', { name: /^Беседы/ }).click();
      result.switch = await switchChats(pair[0]);
    }
    assert.deepEqual([...faults], []);
    process.stdout.write(JSON.stringify(result));
  } finally { await browser.close(); }
})().catch(error => { console.error(error.name, error.stack?.split('\n').filter(s => s.includes('p20_ui.cjs'))); process.exitCode = 1; });
