// HUB Assistant startup UX probe: split startup milestones plus a CDP screencast of the launch.
// Attaches only to the owned QA Desktop CDP port. Evidence holds timings, counts and frame files,
// never request or response bodies.
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.HUB_QA_PLAYWRIGHT);
const openLocalAssistant = require('./open_local_assistant.cjs');

const [mode, nonce, outputDir] = process.argv.slice(2);
const origin = 'http://127.0.0.1:15181';
const evidence = { mode, nonce, ok: false, loginPosts: 0 };
let phase = 'preflight';

// Runs in the portal document and in the GUI frame. Every timestamp is epoch milliseconds
// (timeOrigin + now) so both documents and the screencast share one clock.
function installStartupObserver() {
  const at = () => Math.round(performance.timeOrigin + performance.now());
  const q = window.__hubStartup || (window.__hubStartup = { marks: {} });
  const once = (name) => { if (q.marks[name] === undefined) q.marks[name] = at(); };
  if (location.origin === 'https://hub-opencode.local' && window.top !== window) {
    const scan = () => {
      const root = document.getElementById('root');
      if (root && root.childElementCount > 0) once('guiRendered');
      if (document.querySelector('[data-slot="hub-assistant-readiness"], [data-component="composer-editor"]')) once('guiComposerMounted');
      const editor = document.querySelector('[data-component="composer-editor"]');
      if (editor && editor.getBoundingClientRect().height > 0 && editor.isContentEditable) once('guiComposerEditable');
      const send = document.querySelector('button[data-action="composer-submit"]');
      if (send && !send.disabled && editor && editor.textContent.trim()) once('guiSendEnabled');
    };
    new MutationObserver(scan).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    document.addEventListener('DOMContentLoaded', scan);
    return;
  }
  if (location.origin !== 'http://127.0.0.1:15181' || window.top !== window || q.installed) return;
  q.installed = true;
  addEventListener('click', (event) => {
    if (event.target?.closest?.('[data-testid="main-layout-sidebar-ai-agent"]')) q.marks.click ??= at();
  }, true);
  window.chrome?.webview?.addEventListener('message', ({ data }) => {
    if (data?.type === 'opencode.openResult' && data.status === 'bound') q.marks.runtimeBound ??= at();
  });
  addEventListener('message', (event) => {
    const frame = document.querySelector('iframe[title="HUB Assistant"]');
    if (!frame || event.source !== frame.contentWindow) return;
    if (event.data?.type === 'opencode.hello') q.marks.frameHello ??= at();
  });
  const scan = () => {
    const frame = document.querySelector('iframe[title="HUB Assistant"]');
    if (frame && !frame.__hubObserved) {
      frame.__hubObserved = true;
      q.marks.frameCreated ??= at();
      frame.addEventListener('load', () => { q.marks.frameLoad ??= at(); });
    }
    if (q.marks.click !== undefined && document.querySelector('main')) q.marks.hostRoute ??= at();
    const overlay = document.querySelector('[data-testid="assistant-startup"]');
    if (overlay && overlay.getBoundingClientRect().height > 0) q.marks.hostShell ??= at();
    const draft = overlay?.querySelector('textarea');
    if (draft && !draft.readOnly && !draft.disabled) q.marks.hostComposer ??= at();
  };
  new MutationObserver(scan).observe(document, { subtree: true, childList: true, attributes: true });
}

async function main() {
  assert.ok(/^[a-f0-9]{12}$/.test(nonce) && ['fresh', 'resume'].includes(mode));
  mkdirSync(path.join(outputDir, 'frames'), { recursive: true });
  phase = 'attach';
  const browser = await chromium.connectOverCDP('http://127.0.0.1:19447', { timeout: 15000, noDefaults: true });
  const [ctx] = browser.contexts();
  const pages = ctx.pages().filter((p) => p.url() === 'about:blank' || p.url().startsWith(`${origin}/`));
  assert.equal(pages.length, 1);
  const [page] = pages;
  await page.addInitScript(installStartupObserver);
  await page.evaluate(installStartupObserver);
  ctx.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/auth/login') evidence.loginPosts++;
  });
  phase = 'auth';
  if (mode === 'fresh') {
    await page.waitForURL((url) => url.pathname === '/login', { timeout: 30000 });
    const form = page.getByTestId('password-auth-form');
    await form.locator('input[name="username"]').fill('e2e_admin');
    await form.locator('input[name="password"]').fill(process.env.HUB_QA_SYNTHETIC_ADMIN_PASSWORD);
    await form.locator('button[type="submit"]').click();
  }
  await page.waitForURL((url) => url.origin === origin && url.pathname !== '/login', { timeout: 30000 });
  const nav = page.getByTestId('main-layout-sidebar-ai-agent').filter({ visible: true });
  await nav.waitFor({ state: 'visible', timeout: 45000 });
  const mail = page.getByRole('dialog').filter({ hasText: 'Включить почту?' });
  if (await mail.isVisible()) {
    await mail.getByRole('button', { name: 'Не включать', exact: true }).click();
    await mail.waitFor({ state: 'hidden' });
  }
  await page.waitForTimeout(1500);
  await page.evaluate(installStartupObserver);

  phase = 'record';
  const cdp = await ctx.newCDPSession(page);
  const frames = [];
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = `${String(frames.length).padStart(4, '0')}.jpg`;
    writeFileSync(path.join(outputDir, 'frames', file), Buffer.from(data, 'base64'));
    frames.push({ file, t: Math.round(metadata.timestamp * 1000) });
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, everyNthFrame: 1 });
  await page.waitForTimeout(400);

  phase = 'open-assistant';
  await nav.click({ timeout: 10000 });
  await openLocalAssistant(page);

  await page.waitForURL((url) => url.pathname === '/ai-agent');
  const frame = page.frameLocator('iframe[title="HUB Assistant"]');
  const overlayDraft = page.locator('[data-testid="assistant-startup"] textarea');
  const composer = frame.locator('[data-component="composer-editor"]:visible').first();
  const send = frame.locator('button[data-action="composer-submit"]:visible').first();
  const prompt = `HUBQA-ASK-${nonce}`;

  // Type at the first editable surface: the host startup composer when it exists, otherwise the
  // stock composer. The text must reach the stock composer exactly once.
  phase = 'early-draft';
  const firstEditable = await Promise.race([
    overlayDraft.waitFor({ state: 'visible', timeout: 45000 }).then(() => 'host'),
    composer.waitFor({ state: 'visible', timeout: 45000 }).then(() => 'gui'),
  ]);
  evidence.firstEditable = firstEditable;
  if (firstEditable === 'host' && await overlayDraft.isEditable()) {
    await overlayDraft.pressSequentially(prompt, { delay: 15 });
    evidence.typedIn = 'host';
  } else {
    await composer.click();
    await composer.pressSequentially(prompt, { delay: 15 });
    evidence.typedIn = 'gui';
  }
  phase = 'handoff';
  await composer.waitFor({ state: 'visible', timeout: 45000 });
  const readPrompt = () => composer.evaluate((node) => node.textContent);
  const deadline = Date.now() + 30000;
  while (!(await readPrompt()).includes(prompt) && Date.now() < deadline) await page.waitForTimeout(40);
  evidence.composerTextAfterHandoff = (await readPrompt()).trim() === prompt ? 'exact' : 'mismatch';
  assert.equal(evidence.composerTextAfterHandoff, 'exact', 'early draft lost or duplicated');
  phase = 'send-ready';
  while (!(await send.isEnabled()) && Date.now() < deadline + 30000) await page.waitForTimeout(40);
  assert.ok(await send.isEnabled());
  await page.waitForTimeout(250);
  phase = 'first-response';
  const sendAt = await page.evaluate(() => Math.round(performance.timeOrigin + performance.now()));
  await composer.press('Enter');
  await frame.locator('[data-component="text-part"]').filter({ hasText: `HUBQA-ACK-${nonce}` }).first()
    .waitFor({ state: 'visible', timeout: 45000 });
  const responseAt = await page.evaluate(() => Math.round(performance.timeOrigin + performance.now()));
  assert.equal(await frame.locator('[data-component="user-message"]').filter({ hasText: prompt }).count(), 1);
  await page.waitForTimeout(600);
  await cdp.send('Page.stopScreencast');

  const host = await page.evaluate(() => ({
    marks: window.__hubStartup?.marks ?? {},
    product: performance.getEntriesByType('mark').filter((m) => m.name.startsWith('hub-assistant:'))
      .map((m) => ({ name: m.name.slice(14), t: Math.round(performance.timeOrigin + m.startTime) })),
    content: (() => {
      const r = document.querySelector('main')?.getBoundingClientRect();
      return r ? { x: r.x, y: r.y, width: r.width, height: r.height, dpr: devicePixelRatio,
        viewport: { width: innerWidth, height: innerHeight } } : null;
    })(),
  }));
  const guiFrame = page.frames().find((f) => f.url().startsWith('https://hub-opencode.local/'));
  const gui = guiFrame ? await guiFrame.evaluate(() => window.__hubStartup?.marks ?? {}) : {};
  const click = host.marks.click;
  assert.ok(click, 'click timestamp');
  const rel = (value) => (value === undefined ? null : value - click);
  const product = Object.fromEntries(host.product.map((m) => [m.name, rel(m.t)]));
  evidence.milestonesMs = {
    hostRoute: rel(host.marks.hostRoute),
    hostShell: rel(host.marks.hostShell),
    hostComposer: rel(host.marks.hostComposer),
    frameCreated: rel(host.marks.frameCreated),
    frameHello: rel(host.marks.frameHello),
    frameLoad: rel(host.marks.frameLoad),
    guiRendered: rel(gui.guiRendered),
    guiComposerMounted: rel(gui.guiComposerMounted),
    guiComposerEditable: rel(gui.guiComposerEditable),
    runtimeBound: rel(host.marks.runtimeBound),
    guiSendEnabled: rel(gui.guiSendEnabled),
  };
  evidence.productMarksMs = product;
  evidence.firstResponseMs = responseAt - sendAt;
  evidence.clickEpochMs = click;
  evidence.content = host.content;
  evidence.frames = frames;
  evidence.ok = true;
}

main().catch((error) => {
  evidence.failure = { phase, message: String(error && error.message || error).split('\n')[0].slice(0, 400) };
}).finally(() => {
  writeFileSync(path.join(outputDir, 'startup.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
  process.exit(evidence.ok ? 0 : 1);
});
