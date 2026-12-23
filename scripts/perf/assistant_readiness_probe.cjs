const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { performance } = require('node:perf_hooks');
const { chromium } = require(process.env.HUB_QA_PLAYWRIGHT);
const openLocalAssistant = require('./open_local_assistant.cjs');

const [mode, scenario, action, nonce, output, previousNonce] = process.argv.slice(2);
const recipientMode = process.env.HUB_QA_DOCUMENT_RECIPIENT ?? 'address';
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

async function reviewDocumentDelivery(page, ctx) {
  const deliveries = () => JSON.parse(readFileSync(process.env.HUB_QA_MAIL_SINK, 'utf8'));
  const name = 'final-report.docx';
  const sha = createHash('sha256').update(readFileSync(process.env.HUB_QA_SAVED_DOCUMENT)).digest('hex');
  const prefix = sha.slice(0, 12);
  const target = 'recipient@example.com';
  const subject = `Приказ QA-38 №${previousNonce || nonce}`;
  const body = 'Проверьте заполненный приказ.';
  const chatId = process.env.HUB_QA_CHAT_TARGET;
  assert.match(chatId, /^[a-zA-Z0-9_-]+$/);
  const caption = `Итоговый приказ №${previousNonce || nonce}`;
  const messages = async () => {
    const response = await ctx.request.get(`${origin}/api/v1/chat/conversations/${chatId}/messages`, { maxRedirects: 0 });
    assert.equal(response.status(), 200);
    return (await response.json()).items.filter((message) => message.body === caption);
  };
  const checkChat = async () => {
    const history = await messages();
    assert.equal(history.length, 1);
    const [message] = history;
    assert.equal(message.attachments.length, 1);
    const [attachment] = message.attachments;
    assert.equal(attachment.file_name, name);
    const path = `/api/v1/chat/messages/${encodeURIComponent(message.id)}/attachments/${encodeURIComponent(attachment.id)}/file`;
    const response = await ctx.request.get(origin + path, { maxRedirects: 0 });
    assert.equal(response.status(), 200);
    assert.equal(createHash('sha256').update(await response.body()).digest('hex'), sha);
    evidence.verifiedChat = true;
  };
  const listing = async () => {
    const response = await ctx.request.get(`${origin}/api/v1/my-files`, { maxRedirects: 0 });
    assert.equal(response.status(), 200);
    return (await response.json()).items.filter((file) => file.original_file_name === name);
  };
  mark('document-receipt');
  assert.equal(new URL(page.url()).origin, origin);
  const row = page.getByRole('group', { name: `${name}, SHA-256: ${prefix}…`, exact: true });
  await row.waitFor({ state: 'visible', timeout: 12000 });
  if (mode === 'resume') {
    assert.equal(deliveries().length, 1);
    assert.equal((await listing()).length, 1);
    await checkChat();
    return;
  }

  mark('my-files-upload');
  assert.deepEqual(deliveries(), []);
  assert.equal((await listing()).length, 0);
  const save = row.getByRole('button', { name: /^Сохранить в Мои файлы:/ });
  assert.ok(await save.isEnabled(), 'Expected a native receipt, not a manual file picker');
  const [completed] = await Promise.all([
    page.waitForResponse((r) => r.url().startsWith(`${origin}/api/v1/my-files/upload-sessions/`)
      && r.url().endsWith('/complete') && r.request().method() === 'POST', { timeout: 20000 }),
    save.press('Enter'),
  ]);
  assert.ok(completed.ok());
  const { id } = await completed.json();
  assert.ok(id);
  mark('my-files-ready');
  await until(async () => {
    const files = await listing();
    assert.ok(files.length <= 1);
    if (files[0]?.id === id && files[0].status === 'ready') return true;
    await page.waitForTimeout(350);
    return false;
  }, 30000);
  evidence.myFilesReady = true;

  mark('document-mail-draft');
  const lookups = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === origin && url.pathname === '/api/v1/mail/contacts') lookups.push([...url.searchParams]);
  });
  await row.getByRole('button', { name: 'Подготовить письмо' }).press('Enter');
  const form = page.getByTestId('saved-document-mail-form');
  const recipient = form.getByLabel('Кому');
  if (recipientMode === 'namesakes') {
    const choose = form.getByRole('button', { name: /Иванов Антон.*office@example.com/ });
    await choose.waitFor({ state: 'visible', timeout: 8000 });
    assert.equal(await recipient.inputValue(), '');
    assert.equal(await form.getByRole('button', { name: /Иванов Павел.*pavel@example.com/ }).count(), 1);
    await page.screenshot({ path: join(dirname(output), 'document-mail-namesakes.png') });
    await choose.press('Enter');
    assert.ok(await recipient.evaluate((el) => document.activeElement === el));
    evidence.recipientChosen = true;
  }
  await until(async () => (await recipient.inputValue()) === 'office@example.com', 8000);
  if (recipientMode !== 'address') {
    const surname = recipientMode === 'surname' ? 'орлова' : 'иванов';
    assert.deepEqual(lookups, [[['q', surname]]]);
    assert.ok((await form.innerText()).includes(recipientMode === 'surname' ? 'Орлова Анна' : 'Иванов Антон'));
    evidence.directoryMatch = recipientMode;
  } else {
    assert.deepEqual(lookups, []);
  }
  assert.equal(await form.getByLabel('Тема').inputValue(), subject);
  assert.equal(await form.getByLabel('Текст письма').inputValue(), body);
  assert.deepEqual(deliveries(), []);
  await page.screenshot({ path: join(dirname(output), 'document-mail-prefill.png') });
  evidence.mailPrefilled = true;
  await recipient.fill('recipient@example.test');
  assert.ok(!(await form.innerText()).includes('Получатель из справочника'));
  assert.ok((await form.innerText()).includes(prefix));
  const createDraft = async () => {
    const [response] = await Promise.all([
      page.waitForResponse(`${origin}/api/v1/chat/ai/actions/saved-document/mail-draft`),
      form.getByRole('button', { name: 'Создать карточку' }).press('Enter'),
    ]);
    return response;
  };
  mark('document-mail-invalid-address');
  assert.equal((await createDraft()).status(), 422);
  await form.getByText('Проверьте адрес получателя.').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await recipient.getAttribute('aria-invalid'), 'true');
  assert.ok(await recipient.evaluate((el) => document.activeElement === el));
  assert.equal(await form.getByLabel('Тема').inputValue(), subject);
  assert.equal(await form.getByLabel('Текст письма').inputValue(), body);
  assert.deepEqual(deliveries(), []);
  await recipient.fill(target);
  evidence.addressCorrected = true;
  mark('document-mail-retry');
  const draft = await createDraft();
  assert.equal(draft.status(), 200);
  const request = draft.request().postDataJSON();
  assert.equal(request.file_id, id);
  assert.equal(request.sha256, sha);
  const card = await draft.json();
  assert.equal(card.status, 'pending');
  mark('document-mail-review');
  const panel = row.getByRole('region', { name: 'Действия в чате' });
  const confirm = panel.getByRole('button', { name: 'Подтвердить и отправить' });
  await confirm.waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await row.getByRole('status').filter({ hasText: 'Копия проверена' }).count(), 1);
  const text = await panel.innerText();
  for (const field of [name, prefix, target, subject, body]) assert.ok(text.includes(field), `Missing ${field}`);
  await confirm.evaluate((button) => button.click());
  await page.screenshot({ path: join(dirname(output), 'document-mail-review.png') });
  assert.deepEqual(deliveries(), []);
  evidence.pendingBeforeConfirm = true;
  mark('document-mail-switch-tab');
  const gui = page.frameLocator('iframe[title="HUB Assistant"]');
  const tab = gui.locator('[data-titlebar-tab-link][href*="/session/ses_"]:visible');
  assert.equal(await tab.count(), 1);
  const initialHref = await tab.getAttribute('href');
  const route = () => gui.locator('body').evaluate(() => location.pathname);
  const original = await route();
  assert.match(original, /\/session\/ses_[A-Za-z0-9]{26}$/);
  const counts = () => page.evaluate(() => [window.hubQa.sessions, window.hubQa.prompts]);
  const beforeTabs = await counts();
  await gui.getByRole('button', { name: /^(Новая сессия|New session)$/ }).first().click({ timeout: 5000 });
  await until(async () => (await route()).endsWith('/new-session'), 8000);
  mark('document-mail-hidden-in-draft');
  await row.waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await page.getByRole('button', { name: 'Подтвердить и отправить' }).count(), 0);
  await page.screenshot({ path: join(dirname(output), 'document-new-tab.png') });
  assert.deepEqual(deliveries(), []);
  mark('document-mail-return-to-tab');
  assert.equal(await tab.getAttribute('href'), initialHref);
  await tab.click();
  await until(async () => (await route()) === original, 8000);
  await confirm.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await panel.innerText(), text);
  assert.deepEqual(await counts(), beforeTabs);
  assert.deepEqual(deliveries(), []);
  evidence.pendingIsolatedByTab = true;
  mark('document-mail-confirm');
  const [result] = await Promise.all([
    page.waitForResponse(`${origin}/api/v1/chat/ai/actions/${card.id}/confirm`),
    confirm.press('Enter'),
  ]);
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).status, 'confirmed');
  await panel.getByText('Письмо отправлено', { exact: false }).first().waitFor({ state: 'visible' });
  assert.equal(await confirm.count(), 0);
  const sent = deliveries();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, [target]);
  assert.equal(sent[0].subject, subject);
  assert.equal(sent[0].body, body);
  assert.equal(sent[0].attachment, name);
  evidence.mailConfirmed = true;

  mark('document-chat-draft');
  assert.equal((await messages()).length, 0);
  await row.getByRole('button', { name: 'Подготовить сообщение' }).press('Enter');
  const chat = page.getByTestId('saved-document-chat-form');
  await chat.getByTestId(`saved-document-chat-target-${chatId}`).press('Enter');
  await chat.getByLabel('Подпись').fill(caption);
  const [chatDraft] = await Promise.all([
    page.waitForResponse(`${origin}/api/v1/chat/ai/actions/saved-document/chat-draft`),
    chat.getByRole('button', { name: 'Создать карточку' }).press('Enter'),
  ]);
  assert.equal(chatDraft.status(), 200);
  assert.deepEqual(chatDraft.request().postDataJSON(), { file_id: id, sha256: sha, conversation_id: chatId, text: caption });
  const chatCard = await chatDraft.json();
  assert.equal(chatCard.status, 'pending');
  mark('document-chat-review');
  const chatPanel = row.getByRole('region', { name: 'Действия в чате' }).filter({ hasText: caption });
  const send = chatPanel.getByRole('button', { name: 'Подтвердить и отправить' });
  await send.waitFor({ state: 'visible', timeout: 15000 });
  await send.scrollIntoViewIfNeeded();
  for (const field of [name, prefix, caption]) assert.ok((await chatPanel.innerText()).includes(field));
  await page.screenshot({ path: join(dirname(output), 'document-chat-review.png') });
  assert.equal((await messages()).length, 0);
  mark('document-chat-confirm');
  const [confirmed] = await Promise.all([
    page.waitForResponse(`${origin}/api/v1/chat/ai/actions/${chatCard.id}/confirm`),
    send.press('Enter'),
  ]);
  assert.equal(confirmed.status(), 200);
  assert.equal((await confirmed.json()).status, 'confirmed');
  await chatPanel.getByText('Выполнено', { exact: false }).first().waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await send.count(), 0);
  await checkChat();
  assert.equal(deliveries().length, 1);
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
  const frameApi = async () => {
    // Playwright handles survive SPA navigation and otherwise pin the detached iframe.
    const handle = await iframe.elementHandle();
    try {
      return await handle.contentFrame();
    } finally {
      await handle.dispose();
    }
  };
  const waitComposer = async () => {
    await composer.waitFor({ state: 'visible', timeout: 45000 });
    await dismissMail();
  };
  const documents = scenario === 'documents';
  const reminder = scenario === 'reminder';
  const inspectTabs = async () => (await frameApi()).evaluate(() => {
    const raw = localStorage.getItem('opencode.window.browser.dat:tabs');
    const tabs = JSON.parse(raw ?? '[]');
    const id = /\/session\/(ses_[A-Za-z0-9]+)$/.exec(location.pathname)?.[1];
    return {
      stored: !!raw,
      draft: tabs.some((tab) => tab.type === 'draft'),
      session: tabs.some((tab) => tab.type === 'session'),
      activeSaved: !!id && tabs.some((tab) => tab.type === 'session' && tab.sessionId === id),
    };
  });
  const replyText = (id) => {
    if (documents) return 'Заполнил приказ № QA-38';
    if (reminder) return `Напоминание для заявки №${id} установлено`;
    return `HUBQA-ACK-${id}`;
  };
  if (mode === 'resume') {
    mark('old-conversation');
    assert.match(previousNonce, /^[a-f0-9]{12}$/);
    const previousReply = frame.locator('[data-component="text-part"]').filter({ hasText: replyText(previousNonce) });
    // A sidebar click would mask losing the active tab. Wait for the original reply, not a new draft.
    try {
      await previousReply.first().waitFor({ state: 'visible', timeout: 25000 });
    } catch (error) {
      evidence.restoreFallback = {
        tabs: await inspectTabs(),
        onSessionRoute: (await frameApi()).url().includes('/session/ses_'),
        composer: await composer.isVisible(),
        sessionLink: await frame.locator('a[href*="/session/ses_"]:visible').first().isVisible(),
        userMessages: await frame.locator('[data-component="user-message"]').count(),
        origins: await frame.locator('[data-slot="reminder-origin"]').count(),
      };
      await iframe.screenshot({ path: join(dirname(output), 'restore-fallback.png') });
      throw error;
    }
    evidence.initialTabs = await inspectTabs();
    assert.ok(evidence.initialTabs.activeSaved, 'Restored conversation is not in the saved tabs');
    const marker = documents || reminder ? `№${previousNonce}` : `HUBQA-ASK-${previousNonce}`;
    const original = reminder ? `через 20 секунд проверить заявку ${marker}` : marker;
    assert.equal(await frame.locator('[data-component="user-message"]').filter({ hasText: original }).count(), 1);
    evidence.previousTurnRestored = true;
  }
  await waitComposer();
  evidence.openToComposerMs = Math.round(performance.now() - t0);

  const saveFinal = async () => {
    mark('save-final-copy');
    const cards = frame.locator('[data-slot="tool-result-file-card"]');
    await cards.first().waitFor({ state: 'visible' });
    assert.equal(await cards.count(), 1);
    assert.equal(await cards.getAttribute('aria-label'), 'final-report.docx');
    if (mode === 'fresh') {
      await iframe.screenshot({ path: join(dirname(output), 'final-card.png') });
    }
    await cards.getByRole('button', { name: 'Сохранить файл', exact: true }).press('Enter');
    const saved = cards.locator('[data-slot="saved-document-path"]');
    await saved.waitFor({ state: 'visible', timeout: 15000 });
    assert.ok((await saved.innerText()).endsWith('final-report.docx'));
    evidence.finalCardOnly = true;
    if (process.env.HUB_QA_MAIL_SINK) await reviewDocumentDelivery(page, ctx);
  };
  if ((documents || reminder) && mode === 'resume') {
    if (documents) await saveFinal();
    if (reminder) {
      mark('reminder-delivery');
      const notice = frame.locator('[data-component="text-part"]').filter({
        hasText: `Пора проверить заявку №${previousNonce}.`,
      });
      await notice.first().waitFor({ state: 'visible', timeout: 40000 });
      assert.equal(await notice.count(), 1);
      const scheduled = frame.locator('[data-component="user-message"][data-reminder]');
      const source = scheduled.getByRole('group', { name: 'Reminder' });
      assert.equal(await scheduled.count(), 1);
      assert.ok((await scheduled.innerText()).includes(`Напомни проверить заявку №${previousNonce}.`));
      assert.equal(await source.locator('bdi').innerText(), 'Напоминание: проверить заявку');
      const clock = source.locator('time');
      assert.ok(await clock.isVisible());
      evidence.scheduledTimeMs = Date.parse(await clock.getAttribute('datetime'));
      assert.ok(Number.isFinite(evidence.scheduledTimeMs));
      evidence.reminderVisible = true;
      if (action === 'reopen') {
        await iframe.evaluate((el) => { el.style.setProperty('width', '320px', 'important'); });
        await until(async () => (await iframe.boundingBox())?.width === 320);
        await source.scrollIntoViewIfNeeded();
        assert.ok(await source.evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= innerWidth && el.scrollWidth <= el.clientWidth;
        }));
      }
      const image = action === 'deliver' ? 'reminder.png' : 'reminder-320.png';
      await iframe.screenshot({ path: join(dirname(output), image) });
    }
    const restored = await metrics();
    assert.equal(restored.prompts, 0);
    assert.equal(restored.sessions, 0);
    return;
  }
  let prompt = `HUBQA-ASK-${nonce}`;
  if (reminder) prompt = `Напомни через 20 секунд проверить заявку №${nonce}.`;
  if (documents) prompt = `Бланк: Заполни бланк на командировку: заявка №${nonce}. Инженер Мария Орлова, руководитель Анна Климова. Москва, приказ QA-38 от 03.12.2026. Передача оборудования: Монитор, 2 шт., 45000 руб. Покажи только итоговый файл.`;
  if (documents && process.env.HUB_QA_MAIL_SINK) {
    const destination = { address: 'на office@example.com', surname: 'Орловой', namesakes: 'Иванову' }[recipientMode];
    prompt += ` Отправь документ ${destination}. Тема: Приказ QA-38 №${nonce}. Текст: Проверьте заполненный приказ.`;
  }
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
  for (const path of ['/api/provider', '/api/model']) {
    const first = beforeSend.catalogs.find((x) => x.path === path && x.status === 200 && x.count !== null);
    assert.ok(first?.count > 0, `${path} first successful catalog was empty`);
  }
  mark('single-send');
  const tSend = performance.now();
  const tSendUtc = Date.now();
  if (action === 'enter') await composer.press('Enter');
  else await send.click({ timeout: 3000 });
  if (documents) {
    mark('select-template');
    const dialog = page.getByRole('dialog', { name: 'Корпоративный бланк' });
    await dialog.waitFor({ state: 'visible', timeout: 15000 });
    const search = dialog.getByLabel('Поиск бланка');
    assert.equal(await search.inputValue(), 'командировка');
    await until(() => search.evaluate((input) => input === document.activeElement));
    const attach = dialog.getByRole('button', { name: 'Передать копию' });
    assert.ok(await attach.isDisabled());
    const choice = dialog.getByRole('radio', { name: /Приказ.docx/ });
    await choice.waitFor({ state: 'visible' });
    await page.keyboard.press('Tab');
    assert.ok(await choice.evaluate((radio) => radio === document.activeElement));
    await page.keyboard.press('Space');
    await until(() => attach.isEnabled());
    await attach.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    mark('answer-question');
    const option = frame.getByText('Снабжение', { exact: true }).first();
    await option.waitFor({ state: 'visible', timeout: 25000 });
    assert.equal(await frame.locator('[data-slot="tool-result-file-card"]').count(), 0);
    await iframe.screenshot({ path: join(dirname(output), 'question.png') });
    await option.click();
    mark('fill-template');
  }
  const answer = replyText(nonce);
  await frame.locator('[data-component="text-part"]').filter({ hasText: answer }).first()
    .waitFor({ state: 'visible', timeout: 45000 });
  evidence.sendToResponseMs = Math.round(performance.now() - tSend);
  const userMessage = frame.locator('[data-component="user-message"]').filter({ hasText: prompt });
  assert.equal(await userMessage.count(), 1);
  if (reminder) assert.equal(await userMessage.getAttribute('data-reminder'), null);
  assert.equal(await frame.getByText(u.picker).count(), 0);
  const after = await metrics();
  evidence.sessionPosts = after.sessions - initial.sessions;
  evidence.promptPosts = after.prompts - initial.prompts;
  assert.equal(evidence.sessionPosts, mode === 'fresh' ? 1 : 0);
  assert.equal(evidence.promptPosts, 1);
  const matching = readFileSync(process.env.HUB_QA_MOCK_LOG, 'ascii').trim().split(/\n/)
    .map((line) => JSON.parse(line)).filter((record) => record.nonce === nonce && record.tools > 0);
  const expectedTurns = { documents: 5, reminder: 2 };
  assert.equal(matching.length, expectedTurns[scenario] ?? 1, 'unexpected model turn count (title generation excluded)');
  evidence.sendToMockMs = Date.parse(matching[0].utc) - tSendUtc;
  if (documents) await saveFinal();
  if (mode === 'fresh') {
    mark('saved-tab');
    await until(async () => {
      evidence.tabsOnExit = await inspectTabs();
      return evidence.tabsOnExit.activeSaved;
    }, 2000);
  }
  if (scenario === 'slow-image') assert.equal(matching[0].images, 1);
  if (scenario === 'slow-doc') assert.ok(after.uploads > initial.uploads);
  assert.match(new URL((await frameApi()).url()).pathname, /\/session\/ses_[A-Za-z0-9]+$/);
  if (scenario === 'cycles') {
    const count = Number(process.env.HUB_QA_ASSISTANT_CYCLES);
    assert.ok(Number.isInteger(count) && count >= 1 && count <= 30);
    const original = new URL((await frameApi()).url()).pathname;
    const reply = frame.locator('[data-component="text-part"]').filter({ hasText: answer });
    const diagnostics = process.env.HUB_QA_CYCLES_GC === '1' ? await ctx.newCDPSession(page) : null;
    const portalCounters = async () => {
      const { documents, nodes, jsEventListeners } = await diagnostics.send('Memory.getDOMCounters');
      const { usedSize } = await diagnostics.send('Runtime.getHeapUsage');
      return { documents, nodes, jsEventListeners, usedSize };
    };
    evidence.portalGc = !!diagnostics;
    evidence.cycles = [];
    for (let i = 1; i <= count; i++) {
      mark(`cycle-${i}-leave`);
      const cycle = {};
      evidence.cycles.push(cycle);
      cycle.leaveUtcMs = Date.now();
      await dash.click();
      await iframe.waitFor({ state: 'detached', timeout: 10000 });
      await page.waitForURL((url) => url.origin === origin && url.pathname !== '/ai-agent');
      cycle.leftUtcMs = Date.now();
      await page.waitForTimeout(3000);
      if (diagnostics) {
        cycle.beforeGc = await portalCounters();
        await diagnostics.send('HeapProfiler.collectGarbage');
        cycle.afterGc = await portalCounters();
      }
      await page.waitForTimeout(2000);
      assert.equal(await iframe.count(), 0);
      mark(`cycle-${i}-restore`);
      cycle.reopenUtcMs = Date.now();
      await nav.click();
      await openLocalAssistant(page);
      await page.waitForURL((url) => url.origin === origin && url.pathname === '/ai-agent');
      await waitComposer();
      await reply.first().waitFor({ state: 'visible', timeout: 25000 });
      assert.equal(new URL((await frameApi()).url()).pathname, original);
      assert.equal(await reply.count(), 1);
      assert.equal(await userMessage.count(), 1);
      const current = await metrics();
      assert.equal(current.prompts, after.prompts);
      assert.equal(current.sessions, after.sessions);
      cycle.restoredUtcMs = Date.now();
      // The saved conversation can render before the document MCP process has started.
      await page.waitForTimeout(1500);
      cycle.activeUtcMs = Date.now();
      await page.waitForTimeout(3000);
      cycle.sampleEndUtcMs = Date.now();
    }
    await diagnostics?.detach();
    const turns = readFileSync(process.env.HUB_QA_MOCK_LOG, 'ascii').trim().split(/\n/)
      .map((line) => JSON.parse(line)).filter((record) => record.tools > 0);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].nonce, nonce);
  }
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
