// Real-DS ONLYOFFICE acceptance: real browser + real Document Server.
// Usage: node .codex_tmp/oo_accept.mjs [baseURL] [shotPrefix]
import { chromium } from '@playwright/test';

const BASE = process.argv[2] || 'http://127.0.0.1:5174';
const SHOT = process.argv[3] || 'oo';
const SHOTS = 'C:/Project/HUB-IT-main/.codex_tmp/shots';
const t0 = Date.now();
const mark = (s) => `${s} +${Date.now() - t0}ms`;

const browser = await chromium.launch({ headless: true, channel: process.env.PW_CHANNEL || 'chrome' });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.addInitScript(() => {
  let api;
  Object.defineProperty(window, 'DocsAPI', {
    configurable: true,
    get: () => api,
    set: (v) => {
      if (v && v.DocEditor && !v.__wrapped) {
        const Orig = v.DocEditor;
        v.DocEditor = function (id, cfg) {
          window.__ooCfg = cfg;
          const events = { ...(cfg && cfg.events) };
          events.onError = (e) => { window.__ooErr = e && e.data; cfg.events && cfg.events.onError && cfg.events.onError(e); };
          events.onDocumentReady = (e) => { window.__ooReady = true; cfg.events && cfg.events.onDocumentReady && cfg.events.onDocumentReady(e); };
          return new Orig(id, { ...cfg, events });
        };
        v.__wrapped = true;
      }
      api = v;
    },
  });
});
const errors = [];
const net = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
page.on('response', (r) => {
  const u = r.url();
  if (u.includes('office') || u.includes('onlyoffice') || u.includes('web-apps') || u.includes('10.103'))
    net.push(`${r.status()} ${u.slice(0, 160)}`);
});

try {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  const showPw = page.locator('[data-testid="show-password-login"]');
  if (await showPw.isVisible({ timeout: 5000 }).catch(() => false)) await showPw.click();
  await page.fill('#login-username', 'e2e_admin');
  await page.fill('#login-password', 'e2e-local-admin-pass');
  await page.click('[data-testid="password-auth-form"] button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
  await page.waitForLoadState('load');
  await page.waitForTimeout(2500);
  console.log(mark('login ok'));

  // Create a blank docx through the real API (cookie auth).
  const created = await page.evaluate(async () => {
    const r = await fetch('/api/v1/my-files/office/new', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'docx', name: 'acceptance-check.docx' }),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  });
  const fileId = created.body?.id;
  console.log(mark(`office/new -> ${created.status} id=${fileId}`));
  if (created.status !== 201 && created.status !== 200) throw new Error('create doc failed: ' + JSON.stringify(created.body));

  // Blank docs pass the real antivirus scan asynchronously: wait until the
  // view endpoint accepts the file (scan clean + blob ready).
  let viewStatus = 0;
  for (let i = 0; i < 30; i++) {
    viewStatus = await page.evaluate(async (fid) => {
      const r = await fetch(`/api/v1/my-files/${fid}/office/view`, { credentials: 'include' });
      return r.status;
    }, fileId);
    if (viewStatus === 200) break;
    await page.waitForTimeout(2000);
  }
  console.log(mark(`office/view -> ${viewStatus}`));
  if (viewStatus !== 200) throw new Error(`office/view not ready: ${viewStatus}`);

  await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  const row = page.getByText('acceptance-check.docx').first();
  await row.waitFor({ timeout: 20000 });
  await row.click({ button: 'right' }).catch(async () => { await row.click(); });
  // Fallback: if context menu didn't open, try the row's action menu button.
  const previewItem = page.getByRole('menuitem', { name: /Просмотр|Предпросмотр|Preview/i }).first();
  if (!(await previewItem.isVisible({ timeout: 3000 }).catch(() => false))) {
    await page.keyboard.press('Escape');
    const moreBtn = page.locator('tr:has-text("acceptance-check.docx") button[aria-label*="menu" i], tr:has-text("acceptance-check.docx") button[aria-label*="действ" i]').first();
    if (await moreBtn.isVisible({ timeout: 2000 }).catch(() => false)) await moreBtn.click();
  }
  if (await previewItem.isVisible({ timeout: 3000 }).catch(() => false)) await previewItem.click();
  console.log(mark('preview opened'));

  // The office view path: an iframe from the DS appears inside the dialog.
  const dsFrame = page.locator('iframe[name^="frameEditor"], iframe[src*="onlyoffice"], iframe[src*="10.103.0.11"]').first();
  await dsFrame.waitFor({ timeout: 25000 });
  console.log(mark('DocEditor iframe mounted'));
  // Wait for the actual document render: the spinner must disappear / dialog shows the editor surface.
  // Poll while the editor lives: capture DocEditor onError payload / readiness.
  let ooErr = null, ooReady = false;
  for (let i = 0; i < 24 && !ooReady && ooErr === null; i++) {
    await page.waitForTimeout(1000);
    ooReady = await page.evaluate(() => window.__ooReady === true).catch(() => false);
    ooErr = await page.evaluate(() => (window.__ooErr === undefined ? null : window.__ooErr)).catch(() => null);
  }
  console.log(mark(`docEditor: ready=${ooReady} errorData=${JSON.stringify(ooErr)}`));
  const frameInfo = await page.evaluate(() => {
    const f = document.querySelector('iframe');
    if (!f) return { src: '', text: '' };
    let text = '';
    try { text = (f.contentDocument && f.contentDocument.body && f.contentDocument.body.innerText || '').slice(0, 400); } catch (e) { text = 'xorigin: ' + e.message; }
    return { src: (f.src || '').slice(0, 160), text };
  }).catch(() => ({ src: '', text: 'eval-fail' }));
  console.log('frame src:', frameInfo.src);
  console.log('frame text:', JSON.stringify(frameInfo.text));
  await page.waitForTimeout(4000);
  const alertText = await page.locator('.MuiAlert-message').first().textContent().catch(() => '');
  const iframeCount = await page.locator('iframe').count();
  const docsApi = await page.evaluate(() => Boolean(window.DocsAPI)).catch(() => '?');
  console.log(mark(`state: iframes=${iframeCount} DocsAPI=${docsApi} alert="${(alertText || '').trim()}"`));
  console.log('net:', net.slice(-12).join('\n  ') || '(none)');
  await page.screenshot({ path: `${SHOTS}/${SHOT}-view.png`, fullPage: false });
  console.log('RESULT:', alertText ? `FALLBACK (${alertText.trim()})` : 'OFFICE-VIEW RENDERED');
} catch (e) {
  await page.screenshot({ path: `${SHOTS}/${SHOT}-fail.png` }).catch(() => {});
  console.log('FAILED:', e.message.split('\n')[0]);
} finally {
  const docsApi = await page.evaluate(() => Boolean(window.DocsAPI)).catch(() => '?');
  const iframeCount = await page.locator('iframe').count().catch(() => -1);
  console.log(`final: iframes=${iframeCount} DocsAPI=${docsApi}`);
  console.log('net:', net.slice(-14).join('\n  ') || '(none)');
  if (errors.length) console.log('JS errors:', errors.slice(0, 5).join(' | '));
  await browser.close();
}
