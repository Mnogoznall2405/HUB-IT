const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { performance } = require('node:perf_hooks');
const { chromium } = require(process.env.HUB_QA_PLAYWRIGHT);
const openLocalAssistant = require('./open_local_assistant.cjs');

const [mode, scenario, action, nonce, output, previousNonce] = process.argv.slice(2);
const origin = 'http://127.0.0.1:15181';
const u = {
  connect: /Connecting to the assistant|Подключение ассистента/,
  failed: /Could not connect|Не удалось подключиться/,
  missing: /No approved assistant model|Нет доступной разрешённой модели/,
  picker: /Select an agent and model|Выберите агента и модель/,
};
const evidence = { mode, scenario, action, nonce, ok: false, loginPosts: 0, foreignAuth: 0 };
let phase = 'preflight';
const mark = (label) => { phase = label; };

// Browser-visible evidence contains only request categories, status, and timing.
function observePortal() {
  if (location.origin !== 'http://127.0.0.1:15181' || window.top !== window || window.hubQa) return;
  const active = new Map();
  const scopes = new Map();
  const q = window.hubQa = { sessions: 0, prompts: 0, catalogs: [], uploads: 0 };
  addEventListener('message', (event) => {
    if (event.source !== document.querySelector('iframe[title="HUB Assistant"]')?.contentWindow) return;
    const d = event.data;
    if (d?.type !== 'opencode.request') return;
    const path = d.path?.split('?')[0];
    if (d.method === 'POST') {
      if (path === '/api/session') q.sessions++;
      if (/^\/api\/session\/[^/]+\/prompt$/.test(path)) q.prompts++;
      if (path?.startsWith('/api/hub-documents/')) q.uploads++;
    }
    if (d.method === 'GET' && /^\/api\/(agent|config|model|provider)$/.test(path)) {
      const query = d.path.split('?')[1] || '';
      if (!scopes.has(query)) scopes.set(query, scopes.size + 1);
      const entry = { path, scope: scopes.get(query), start: Math.round(performance.now()), status: null, count: null };
      q.catalogs.push(entry);
      active.set(d.requestId, { entry, chunks: [], bytes: 0 });
    }
  });
  window.chrome?.webview?.addEventListener('message', ({ data }) => {
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { return; }
    }
    const item = active.get(data?.requestId);
    if (!item) return;
    if (data.type === 'opencode.responseStart') item.entry.status = data.status;
    if (data.type === 'opencode.responseData') {
      item.bytes += data.dataBase64?.length || 0;
      if (item.bytes < 256 * 1024) item.chunks.push(atob(data.dataBase64));
    }
    if (data.type === 'opencode.responseEnd' || data.type === 'opencode.error') {
      active.delete(data.requestId);
      item.entry.end = Math.round(performance.now());
      try {
        const bytes = Uint8Array.from(item.chunks.join(''), (c) => c.charCodeAt(0));
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        if (Array.isArray(parsed.data)) item.entry.count = parsed.data.length;
        item.entry.responseBytes = bytes.length;
      } catch { /* failed reads are still counted */ }
    }
  });
}

// Faults intercept only the QA iframe response to GET /api/model. No runtime or policy is replaced.
function controlModelReply(kind) {
  if (location.origin !== 'https://hub-opencode.local' || window.top === window) return;
  const candidates = new Map();
  const completed = new Map();
  let release = false;
  const replay = (msg) => dispatchEvent(new MessageEvent('message', { source: parent, data: msg }));
  // The bridge transport is raw UTF-8 bytes encoded as base64 (DesktopBridgeProtocol.cs:
  // Convert.ToBase64String over the body bytes, decoded back to bytes in hub-bridge.ts). Plain btoa
  // throws on non-Latin-1 input, and the QA working directory legitimately contains Unicode when the
  // Windows username does (e.g. `wАдминистратор`), which silently aborted the injection mid-stream.
  const utf8Base64 = (text) => {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index]);
    return btoa(binary);
  };
  window.hubQaFault = {
    release() {
      release = true;
      for (const messages of completed.values()) for (const item of messages) replay(item);
      completed.clear();
    },
    seen: 0,
    traffic: [],
  };
  const record = (type, requestId, extra) => {
    const traffic = window.hubQaFault.traffic;
    if (traffic.length < 400) traffic.push({ t: Math.round(performance.now()), type, requestId, ...extra });
  };
  // Parent observer correlates the real request IDs, kept only in the two QA documents.
  addEventListener('message', (event) => {
    if (event.source !== parent || !event.isTrusted || release) return;
    const msg = event.data;
    if (msg?.type === 'hub.qa.catalog') {
      candidates.set(msg.requestId, { directory: msg.directory, path: msg.path });
      record('catalog-request', msg.requestId, { released: release, path: msg.path });
      return;
    }
    if (!candidates.has(msg?.requestId) || !/^opencode\.response(Start|Data|End)$/.test(msg.type)) return;
    record(msg.type, msg.requestId, { status: msg.status, released: release });
    // Traffic recording covers every correlated catalog, but the canonical fault scenarios
    // intercept only /api/model, matching the original injection design.
    if (candidates.get(msg.requestId)?.path !== '/api/model') return;
    event.stopImmediatePropagation();
    if (kind === 'transient') {
      if (msg.type === 'opencode.responseStart') {
        window.hubQaFault.seen++;
        replay({ ...msg, status: 503, statusText: 'Service Unavailable', headers: { 'content-type': 'application/json' } });
        replay({ type: 'opencode.responseData', version: msg.version, token: msg.token, requestId: msg.requestId,
          dataBase64: utf8Base64('{"_tag":"ServiceUnavailableError","message":"Synthetic QA service interruption"}') });
      }
      if (msg.type === 'opencode.responseEnd') replay(msg);
      return;
    }
    if (kind === 'missing') {
      if (msg.type === 'opencode.responseStart') {
        window.hubQaFault.seen++;
        replay({ ...msg, headers: { 'content-type': 'application/json' } });
      } else if (msg.type === 'opencode.responseEnd') {
        replay({ type: 'opencode.responseData', version: msg.version, token: msg.token, requestId: msg.requestId,
          dataBase64: utf8Base64(JSON.stringify({ location: { directory: candidates.get(msg.requestId)?.directory }, data: [] })) });
        replay(msg);
      }
      return;
    }
    if (msg.type === 'opencode.responseStart') window.hubQaFault.seen++;
    const messages = completed.get(msg.requestId) || [];
    messages.push(msg);
    completed.set(msg.requestId, messages);
  }, true);
}

function markModelOnPortal() {
  if (location.origin !== 'http://127.0.0.1:15181' || window.top !== window || window.hubQaMarked) return;
  window.hubQaMarked = true;
  addEventListener('message', (event) => {
    const element = document.querySelector('iframe[title="HUB Assistant"]');
    const frame = element?.contentWindow;
    const msg = event.data;
    if (frame && new URL(element.src).origin === 'https://hub-opencode.local'
        && event.source === frame && msg?.type === 'opencode.request' && msg.method === 'GET'
        && ['/api/model', '/api/provider', '/api/agent', '/api/config'].includes(msg.path?.split('?')[0])) {
      const directory = new URL(msg.path, 'https://hub-opencode.local').searchParams.get('location[directory]') || '';
      // The embed deliberately has an opaque origin. Target only this exact frame object.
      frame.postMessage({ type: 'hub.qa.catalog', requestId: msg.requestId, directory, path: msg.path.split('?')[0] }, '*');
    }
  }, true);
}

async function until(check, timeout = 25000) {
  const end = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await new Promise((wake) => setTimeout(wake, 40));
  } while (performance.now() < end);
  throw new Error(`Observation timed out in ${phase}`);
}

async function main() {
  assert.ok(/^[a-f0-9]{12}$/.test(nonce) && ['fresh', 'resume'].includes(mode));
  for (const port of [18081, 15181]) {
    const pre = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login-mode`,
      { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(pre.status, 200);
    assert.equal((await pre.json()).windows_sso_enabled, false);
  }
  mark('attach');
  const browser = await chromium.connectOverCDP('http://127.0.0.1:19447', { timeout: 15000, noDefaults: true });
  const [ctx] = browser.contexts();
  const pages = ctx.pages().filter((p) => p.url() === 'about:blank' || p.url().startsWith(`${origin}/`));
  assert.equal(pages.length, 1);
  const [page] = pages;
  await page.addInitScript(observePortal);
  await page.evaluate(observePortal);
  if (['slow-doc', 'slow-image', 'transient', 'missing', 'cancel'].includes(scenario)) {
    await page.addInitScript({ content: `(${controlModelReply})(${JSON.stringify(scenario)});` });
    await page.addInitScript(markModelOnPortal);
    await page.evaluate(markModelOnPortal);
  }
  ctx.on('request', (req) => {
    const url = new URL(req.url());
    if (!url.pathname.startsWith('/api/v1/auth/')) return;
    if (url.origin !== origin || url.pathname.includes('/sso/')) evidence.foreignAuth++;
    if (req.method() === 'POST' && url.pathname === '/api/v1/auth/login') evidence.loginPosts++;
  });
  const me = () => ctx.request.get(`${origin}/api/v1/auth/me`, { maxRedirects: 0, timeout: 5000 });
  const auth = page.getByTestId('password-auth-form');
  const authenticate = async (user, password) => {
    await page.waitForURL((url) => url.origin === origin && url.pathname === '/login', { timeout: 30000 });
    await auth.waitFor({ state: 'visible' });
    assert.equal((await me()).status(), 401);
    await auth.locator('input[name="username"]').fill(user);
    await auth.locator('input[name="password"]').fill(password);
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.url() === `${origin}/api/v1/auth/login` && r.request().method() === 'POST'),
      auth.locator('button[type="submit"]').click(),
    ]);
    assert.equal(res.status(), 200);
    // WebView2/CDP evicts XHR response bodies when the login-success navigation unloads the
    // document, so the body is usually gone before it can be fetched. When it is still readable
    // it must carry the authenticated status; the authoritative proof is the identity check in
    // verify() either way, which reads /auth/me through the direct request context.
    try {
      assert.equal((await res.json()).status, 'authenticated');
    } catch (error) {
      if (!/No resource with given identifier/.test(String(error && error.message))) throw error;
    }
  };
  const verify = async (username) => {
    await page.waitForURL((url) => url.origin === origin && url.pathname !== '/login', { timeout: 30000 });
    const identity = await me();
    assert.equal(identity.status(), 200);
    assert.equal((await identity.json()).username, username);
  };
  const dismissMail = async () => {
    const mail = page.getByRole('dialog').filter({ hasText: 'Включить почту?' });
    if (await mail.isVisible()) {
      await mail.getByRole('button', { name: 'Не включать', exact: true }).click();
      await mail.waitFor({ state: 'hidden' });
    }
  };
  mark('auth');
  if (mode === 'fresh') await authenticate('e2e_admin', process.env.HUB_QA_SYNTHETIC_ADMIN_PASSWORD);
  await verify('e2e_admin');
  const dash = page.getByTestId('main-layout-sidebar-dashboard').filter({ visible: true });
  const nav = page.getByTestId('main-layout-sidebar-ai-agent').filter({ visible: true });
  const iframe = page.locator('iframe[title="HUB Assistant"]');
  const frame = page.frameLocator('iframe[title="HUB Assistant"]');
  await nav.waitFor({ state: 'visible', timeout: 45000 });
  await dismissMail();
  if (scenario === 'backend-down') {
    await page.route(`${origin}/api/v1/assistant/session-binding`, (route) => route.abort('connectionrefused'));
  }
  mark('open-assistant');
  const t0 = performance.now();
  await nav.click({ timeout: 10000 });
  await openLocalAssistant(page);

  await page.waitForURL((url) => url.origin === origin && url.pathname === '/ai-agent');
  if (scenario === 'backend-down') {
    await page.getByText(/HUB Assistant недоступен|Восстанавливаем сессию/).first().waitFor({ state: 'visible' });
    assert.equal(await iframe.count(), 0);
    await page.unroute(`${origin}/api/v1/assistant/session-binding`);
    await dash.click();
    await nav.click();
    await openLocalAssistant(page);
  }
  await iframe.waitFor({ state: 'visible', timeout: 45000 });
  assert.equal(new URL(await iframe.getAttribute('src')).origin, 'https://hub-opencode.local');
  const composer = frame.locator('[data-component="composer-editor"]:visible').first();
  const send = frame.locator('button[data-action="composer-submit"]:visible').first();
  const status = frame.locator('[data-slot="hub-assistant-readiness"]').first();
  const metrics = () => page.evaluate(() => window.hubQa);
  const frameApi = async () => (await iframe.elementHandle()).contentFrame();
  const waitComposer = async () => {
    await composer.waitFor({ state: 'visible', timeout: 45000 });
    await dismissMail();
  };
  if (mode === 'resume') {
    mark('old-conversation');
    assert.match(previousNonce, /^[a-f0-9]{12}$/);
    const previousReply = frame.locator('[data-component="text-part"]').filter({ hasText: `HUBQA-ACK-${previousNonce}` });
    // Tab-persistence restore is asynchronous: the GUI must boot, read storage and re-sync the
    // session before the previous reply renders. An instantaneous visibility check falls into the
    // sidebar fallback even on healthy slow boots, so give the direct restore a bounded wait first.
    const restoredDirectly = await previousReply.first().waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false);
    if (!restoredDirectly) {
      const link = frame.locator('a[href*="/session/ses_"]:visible').first();
      try {
        await link.click({ timeout: 20000 });
      } catch {
        await frame.locator('a[href*="/session/ses_"]').first().waitFor({ state: 'visible', timeout: 20000 });
        await frame.waitForTimeout(500);
        await link.click({ timeout: 20000 });
      }
    }
    await previousReply.first().waitFor({ state: 'visible', timeout: 25000 });
    assert.equal(await frame.locator('[data-component="user-message"]').filter({ hasText: `HUBQA-ASK-${previousNonce}` }).count(), 1);
    evidence.previousTurnRestored = true;
  }
  await waitComposer();
  evidence.openToComposerMs = Math.round(performance.now() - t0);

  const prompt = `HUBQA-ASK-${nonce}`;
  const promptRead = () => composer.evaluate((n) => n.textContent.trim());
  const initial = await metrics();
  mark('draft');
  await composer.fill(prompt);
  evidence.earlyBlocked = await send.isDisabled();
  if (evidence.earlyBlocked && await status.isVisible() && u.connect.test(await status.innerText())) {
    // Shrink the readiness-boundary race: require the blocked+connecting state to persist
    // across a short stabilization window before pressing Enter. If the catalog becomes
    // ready inside the window, the Enter probe is genuinely inconclusive and is skipped.
    await page.waitForTimeout(300);
    if (!await send.isDisabled() || !u.connect.test(await status.innerText())) {
      evidence.enterProbeSkippedReadinessFlip = true;
    } else {
    await composer.press('Enter');
    assert.equal(await promptRead(), prompt);
    const before = await metrics();
    // Readiness can flip in the few milliseconds between the connecting-status check and the
    // Enter keypress; a submission through the then-enabled composer is legitimate product
    // behavior, not a blocked-state violation. Only a submission while the composer is still
    // disabled is a real failure; boundary events are recorded honestly instead.
    if (before.sessions !== initial.sessions || before.prompts !== initial.prompts) {
      if (await send.isDisabled()) {
        assert.equal(before.sessions, initial.sessions);
        assert.equal(before.prompts, initial.prompts);
      }
      evidence.enterAtReadinessBoundary = true;
    }
    }
  }
  if (scenario.startsWith('slow-') || scenario === 'cancel') {
    assert.equal(evidence.earlyBlocked, true);
    assert.match(await status.innerText(), u.connect);
    await until(async () => (await (await frameApi()).evaluate(() => window.hubQaFault?.seen)) > 0);
    if (scenario === 'cancel') {
      await dash.click();
      await iframe.waitFor({ state: 'detached' });
      assert.equal((await metrics()).prompts, initial.prompts);
      assert.equal((await metrics()).sessions, initial.sessions);
      return;
    }
    const image = scenario === 'slow-image';
    const data = image
      ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaPgPAAIDAYAkYfWXAAAAAElFTkSuQmCC'
      : Buffer.from('Synthetic assistant attachment\n').toString('base64');
    await composer.evaluate((element, { data, image }) => {
      const clip = new DataTransfer();
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      clip.items.add(new File([bytes], image ? 'qa-image.png' : 'qa-document.txt',
        { type: image ? 'image/png' : 'text/plain' }));
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clip }));
    }, { data, image });
    await frame.locator('[data-component="composer-attachments"]').first().waitFor({ state: 'visible' });
    assert.equal(await send.isDisabled(), true);
    await (await frameApi()).evaluate(() => window.hubQaFault.release());
  }
  if (scenario === 'missing' || scenario === 'transient') {
    mark('failed-catalog');
    await until(async () => (await (await frameApi()).evaluate(() => window.hubQaFault?.seen)) > 0);
    evidence.faultSeen = await (await frameApi()).evaluate(() => window.hubQaFault?.seen ?? 0);
    const expected = scenario === 'missing' ? u.missing : u.failed;
    await until(async () => {
      const text = await status.innerText({ timeout: 1000 }).catch(() => '');
      evidence.lastStatusText = text;
      return expected.test(text);
    });
    assert.equal(await send.isDisabled(), true);
    assert.equal(await promptRead(), prompt);
    const before = await metrics();
    assert.equal(before.prompts, initial.prompts);
    assert.equal(before.sessions, initial.sessions);
    await (await frameApi()).evaluate(() => window.hubQaFault.release());
    await frame.getByRole('button', { name: /^(Повторить|Retry|Try again)$/ }).click();
  }
  mark('ready');
  try {
    await until(() => send.isEnabled(), 30000);
  } catch (error) {
    if (['missing', 'transient'].includes(scenario)) {
      evidence.catalogTraffic = await (await frameApi()).evaluate(() => window.hubQaFault?.traffic ?? []).catch(() => 'capture-failed');
      evidence.catalogDebug = await (await frameApi()).evaluate(() => window.hubCatalogDebug?.events ?? 'absent').catch(() => 'capture-failed');
      evidence.retryStillVisible = await frame.getByRole('button', { name: /^(Повторить|Retry|Try again)$/ }).isVisible().catch(() => 'unknown');
    }
    throw error;
  }
  evidence.openToReadyMs = Math.round(performance.now() - t0);
  assert.equal(await promptRead(), prompt);
  assert.equal(await frame.getByText(u.picker).count(), 0);
  const beforeSend = await metrics();
  assert.equal(beforeSend.prompts, initial.prompts, 'no auto-submit');
  assert.equal(beforeSend.sessions, initial.sessions, 'no auto-created dialog');
  evidence.catalogsBeforeSend = beforeSend.catalogs;
  evidence.catalogFirstCounts = {};
  for (const path of ['/api/provider', '/api/model']) {
    const first = beforeSend.catalogs.find((x) => x.path === path && x.status === 200 && x.count !== null);
    evidence.catalogFirstCounts[path] = first ? first.count : null;
  }
  mark('single-send');
  const tSend = performance.now();
  const tSendUtc = Date.now();
  if (action === 'enter') await composer.press('Enter');
  else await send.click({ timeout: 3000 });
  const answer = `HUBQA-ACK-${nonce}`;
  await frame.locator('[data-component="text-part"]').filter({ hasText: answer }).first()
    .waitFor({ state: 'visible', timeout: 45000 });
  evidence.sendToResponseMs = Math.round(performance.now() - tSend);
  const userMessage = frame.locator('[data-component="user-message"]').filter({ hasText: prompt });
  assert.equal(await userMessage.count(), 1);
  assert.equal(await frame.getByText(u.picker).count(), 0);
  const after = await metrics();
  evidence.sessionPosts = after.sessions - initial.sessions;
  evidence.promptPosts = after.prompts - initial.prompts;
  assert.equal(evidence.sessionPosts, mode === 'fresh' ? 1 : 0);
  assert.equal(evidence.promptPosts, 1);
  const matching = readFileSync(process.env.HUB_QA_MOCK_LOG, 'ascii').trim().split(/\n/)
    .map((line) => JSON.parse(line)).filter((record) => record.nonce === nonce && record.tools > 0);
  assert.equal(matching.length, 1, 'one tool-bearing model request (title generation excluded)');
  evidence.sendToMockMs = Date.parse(matching[0].utc) - tSendUtc;
  if (scenario === 'slow-image') assert.equal(matching[0].images, 1);
  if (scenario === 'slow-doc') assert.ok(after.uploads > initial.uploads);
  assert.match(new URL((await frameApi()).url()).pathname, /\/session\/ses_[A-Za-z0-9]+$/);
  if (scenario === 'switch') {
    mark('account-switch');
    await dash.click();
    await iframe.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Открыть меню профиля', exact: true }).click();
    const [logout] = await Promise.all([
      page.waitForResponse((r) => r.url() === `${origin}/api/v1/auth/logout` && r.request().method() === 'POST'),
      page.getByRole('menuitem', { name: 'Выход', exact: true }).click(),
    ]);
    assert.equal(logout.status(), 200);
    await authenticate('e2e_user', process.env.HUB_QA_SYNTHETIC_OPERATOR_PASSWORD);
    await verify('e2e_user');
    await dash.waitFor({ state: 'visible' });
    assert.equal(await nav.count(), 0);
    assert.equal(await iframe.count(), 0);
    const forbidden = await ctx.request.get(`${origin}/api/v1/assistant/session-binding`, { maxRedirects: 0 });
    assert.equal(forbidden.status(), 403);
    evidence.secondUserDenied = true;
  }
}

main().then(() => {
  assert.equal(evidence.foreignAuth, 0);
  assert.equal(evidence.loginPosts, scenario === 'switch' ? 2 : mode === 'fresh' ? 1 : 0);
  evidence.ok = true;
}).catch((error) => {
  evidence.failure = { phase, type: error.name, code: error.code || null, message: String(error && error.message || error).split('\n')[0].slice(0, 400) };
  if (error.code === 'ERR_ASSERTION' && typeof error.actual === 'number') {
    evidence.failure.actual = error.actual;
    evidence.failure.expected = typeof error.expected === 'number' ? error.expected : null;
  }
}).finally(() => {
  writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
  process.exit(evidence.ok ? 0 : 1);
});
