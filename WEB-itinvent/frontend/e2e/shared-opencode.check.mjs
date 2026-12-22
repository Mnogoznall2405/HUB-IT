// Durable isolated opt-in check of the shared OpenCode three-window flow.
//
// Fixture precondition (never production): a local-only fixture server must be
// running that serves the isolated harness build of the real AiAgent page, the
// real shared_runtime relay, the real helper EXE and mock model/MCP — the
// dualagent output/h221_e2e_server.py fixture is the reference implementation.
// The driver only ever talks to http://127.0.0.1:<port>.
//
// Usage:
//   $env:E2E_LOCAL = '1'
//   $env:E2E_SHARED_OPENCODE_URL = 'http://127.0.0.1:<port>'
//   node e2e/shared-opencode.check.mjs
//
// The check uses three independent Chromium contexts with synthetic auth for
// one employee (separate login sessions; no WebView2 simulation — the driver
// never sets window.chrome.webview) plus one blocked account. It prints only
// assertion verdicts — never page content, tokens or grant material.

import { chromium } from 'playwright';

const BASE = process.env.E2E_SHARED_OPENCODE_URL || '';
if (process.env.E2E_LOCAL !== '1' || !/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(BASE)) {
  console.error('refusing to run: set E2E_LOCAL=1 and E2E_SHARED_OPENCODE_URL=http://127.0.0.1:<port>');
  process.exit(2);
}

const stamp = Date.now().toString(36);
const TURN_A = `ALPHA-TURN-${stamp}`;
const TURN_B = `BRAVO-TURN-${stamp}`;
const TURN_C = `CHARLIE-TURN-${stamp}`;

const results = [];
const note = (name, ok, extra = '') => {
  results.push({ name, ok });
  console.log((ok ? 'PASS: ' : 'FAIL: ') + name + (extra ? ' — ' + extra : ''));
};

const SANDBOX_PERMS = ['chat.ai.sandbox', 'chat.ai.use', 'chat.read', 'chat.write'];
const consoleLog = [];
const wsPayloads = [];
const FRAME = 'iframe[title="HUB Assistant"]';

async function openWindow(browser, login, label) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  const user = login === 'blocked'
    ? { id: 8, username: 'blocked-user', permissions: ['chat.ai.use', 'chat.read', 'chat.write'] }
    : { id: 7, username: 'shared-user', permissions: SANDBOX_PERMS };
  await context.addInitScript((seeded) => {
    try { localStorage.setItem('user', JSON.stringify(seeded)); } catch { /* seed only */ }
  }, user);
  const page = await context.newPage();
  page.on('console', (msg) => {
    consoleLog.push({ label, type: msg.type(), text: msg.text().slice(0, 300) });
  });
  page.on('websocket', (ws) => {
    ws.on('framereceived', (frame) => {
      if (typeof frame.payload === 'string') wsPayloads.push(frame.payload.slice(0, 65536));
    });
    ws.on('framesent', (frame) => {
      if (typeof frame.payload === 'string') wsPayloads.push(frame.payload.slice(0, 65536));
    });
  });
  await page.goto(`${BASE}/ai-agent?login=${login}`);
  return { context, page, label };
}

async function waitForGui(page, timeout = 30000) {
  await page.locator(FRAME).waitFor({ state: 'attached', timeout });
  const frame = page.frameLocator(FRAME);
  await frame.locator('[contenteditable="true"], textarea, [data-slot="input"]').first()
    .waitFor({ state: 'visible', timeout });
  return frame;
}

async function composerText(page) {
  const frame = page.frameLocator(FRAME);
  const target = frame.locator('[contenteditable="true"], textarea, [data-slot="input"]').first();
  return target.evaluate((el) => el.value ?? el.textContent ?? '').catch(() => '');
}

async function sendPrompt(page, text) {
  const frame = page.frameLocator(FRAME);
  const target = frame.locator('[contenteditable="true"], textarea, [data-slot="input"]').first();
  // Verify the composer really carries exactly this turn before submitting:
  // a lost keystroke must never become a concatenated artifact.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await target.click();
    await target.pressSequentially(text, { delay: 8 });
    await page.waitForTimeout(200);
    const current = await composerText(page);
    if (current.trim() === text) break;
    await target.press('Control+a').catch(() => {});
    await target.press('Backspace').catch(() => {});
    if (attempt === 2) throw new Error('composer never carried the exact turn text');
  }
  // The stock composer flushes keystrokes into editor state asynchronously: a fast
  // synthetic Enter would submit a stale prefix. Wait for the flush before submitting.
  await page.waitForTimeout(900);
  await target.press('Enter');
  for (let i = 0; i < 20; i += 1) {
    await page.waitForTimeout(150);
    const remaining = await composerText(page);
    if (!remaining.trim()) return;
  }
  throw new Error('composer never cleared after submit');
}

async function frameSeesText(page, text, timeout = 25000) {
  const frame = page.frameLocator(FRAME);
  await frame.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
}

async function userTurnCount(page, text) {
  const frame = page.frameLocator(FRAME);
  return frame.locator(`text="${text}"`).evaluateAll(
    (els, wanted) => els.filter((el) => (el.textContent || '').trim() === wanted).length,
    text,
  ).catch(() => -1);
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const blocked = await openWindow(browser, 'blocked', 'blocked');
    await blocked.page.waitForTimeout(8000);
    const blockedHasFrame = await blocked.page.locator(FRAME).count();
    note('blocked account never gets the shared frame', blockedHasFrame === 0);
    await blocked.context.close();

    const a = await openWindow(browser, 'a', 'A');
    await waitForGui(a.page).then(() => note('window A shared frame ready', true))
      .catch(() => note('window A shared frame ready', false));
    const b = await openWindow(browser, 'b', 'B');
    await waitForGui(b.page).then(() => note('window B shared frame ready', true))
      .catch(() => note('window B shared frame ready', false));

    await sendPrompt(a.page, TURN_A);
    await frameSeesText(b.page, TURN_A, 25000)
      .then(() => note('B sees A without refresh', true))
      .catch(() => note('B sees A without refresh', false));

    await sendPrompt(b.page, TURN_B);
    await frameSeesText(a.page, TURN_B, 25000)
      .then(() => note('A sees B without refresh', true))
      .catch(() => note('A sees B without refresh', false));

    const c = await openWindow(browser, 'c', 'C');
    await waitForGui(c.page).then(() => note('window C shared frame ready', true))
      .catch(() => note('window C shared frame ready', false));
    const cSeesA = await frameSeesText(c.page, TURN_A, 20000).then(() => true).catch(() => false);
    const cSeesB = await frameSeesText(c.page, TURN_B, 8000).then(() => true).catch(() => false);
    note('C joins late and sees the same history', cSeesA && cSeesB);

    await sendPrompt(c.page, TURN_C);
    await frameSeesText(a.page, TURN_C, 25000)
      .then(() => note('A sees C without refresh', true))
      .catch(() => note('A sees C without refresh', false));

    await a.page.waitForTimeout(1500);
    const frame = a.page.frameLocator(FRAME);
    const footer = frame.locator('[data-slot="text-part-copy-wrapper"]').last();
    await footer.waitFor({ state: 'attached', timeout: 10000 }).catch(() => {});
    const copy = footer.locator('button[aria-label]').first();
    note('reply keeps a named copy control', Boolean((await copy.getAttribute('aria-label', { timeout: 2000 }).catch(() => ''))?.trim()));
    const meta = frame.locator('[data-slot="text-part-meta"], [data-slot="user-message-meta"]');
    const labels = await meta.allTextContents();
    note('reply and prompt omit internal model and throughput metadata',
      labels.length > 0 && !labels.some((label) => /\b(?:build|auto)\b/i.test(label))
        && await frame.locator('[data-slot="text-part-meta-speed"], [data-slot="user-message-meta-label"]').count() === 0);
    const countA = await userTurnCount(a.page, TURN_A);
    const countB = await userTurnCount(a.page, TURN_B);
    const countC = await userTurnCount(a.page, TURN_C);
    note('exact user turns A/B/C once each', countA === 1 && countB === 1 && countC === 1,
      `A=${countA} B=${countB} C=${countC}`);

    await b.context.close();
    await a.page.waitForTimeout(1000);
    await c.page.goto(`${BASE}/ai-agent?login=c`);
    await waitForGui(c.page).catch(() => {});
    const persistA = await frameSeesText(c.page, TURN_A, 20000).then(() => true).catch(() => false);
    const persistC = await frameSeesText(c.page, TURN_C, 8000).then(() => true).catch(() => false);
    note('reloaded C sees persisted history after B closed', persistA && persistC);

    const leaked = consoleLog.filter((entry) => /hubag1\.|eyJhbGci|assistantGrant/.test(entry.text));
    note('no grant/token material in console output', leaked.length === 0);

    // Location-metadata disclosure gate: assemble every relayed JSON/SSE byte stream
    // (base64 responseData chunks decoded and concatenated, plus any inline JSON text)
    // and prove the physical server project prefix never reaches any client. The
    // fixture working directory lives under the isolated e2e home, so those markers
    // are exact canaries; the stable alias is the only legitimate shape.
    const assembledParts = [];
    for (const payload of wsPayloads) {
      assembledParts.push(payload);
      try {
        const parsed = JSON.parse(payload);
        const inner = parsed && parsed.message && typeof parsed.message === 'object' ? parsed.message : parsed;
        if (inner && typeof inner.dataBase64 === 'string') {
          assembledParts.push(Buffer.from(inner.dataBase64, 'base64').toString('utf8'));
        }
      } catch { /* non-JSON frames are scanned raw above */ }
    }
    const assembled = assembledParts.join('\n');
    const canaries = ['shared-e2e-home', '.codex_tmp', 'ocshare'];
    const found = canaries.filter((marker) => assembled.includes(marker));
    const aliasSeen = assembled.includes('workspace');
    note('assembled JSON/SSE metadata never carries the physical project prefix',
      found.length === 0 && wsPayloads.length > 0,
      `frames=${wsPayloads.length} alias-metadata-seen=${aliasSeen}`);

    const passed = results.filter((r) => r.ok).length;
    console.log(`${passed}/${results.length} assertions passed`);
    process.exitCode = passed === results.length ? 0 : 1;
  } catch {
    console.log('driver error');
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
  }
}

main();
