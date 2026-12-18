// Follow-up checks: md source toggle, docx OO regression, mail csv/json via API is not needed —
// mail attachments share MailAttachmentPreviewDialog which is covered by unit tests + shared code.
import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:5174';
const SHOTS = 'C:/Project/HUB-IT-main/.codex_tmp/shots';
const results = [];
const record = (n, ok, d = '') => { results.push({ n, ok, d }); console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${d}`); };

const browser = await chromium.launch({ headless: true, channel: process.env.PW_CHANNEL || 'chrome' });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on('pageerror', (e) => console.log('PAGEERROR:', e.message));

await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
const showPw = page.locator('[data-testid="show-password-login"]');
if (await showPw.isVisible({ timeout: 5000 }).catch(() => false)) await showPw.click();
await page.fill('#login-username', 'e2e_admin');
await page.fill('#login-password', 'e2e-local-admin-pass');
await page.click('[data-testid="password-auth-form"] button[type="submit"]');
await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
await page.waitForTimeout(1500);

const upload = async (name, mime, bytes) => page.evaluate(async ({ name, mime, bytes }) => {
  const data = Uint8Array.from(bytes);
  const s = await fetch('/api/v1/my-files/upload-sessions', {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_name: name, file_size: data.byteLength, mime_type: mime }),
  });
  if (s.status !== 201) return { ok: false, status: s.status };
  const session = await s.json();
  const fileId = session.file_id || session.id;
  await fetch(`/api/v1/my-files/upload-sessions/${fileId}/chunks?offset=0`, {
    method: 'PUT', credentials: 'include',
    headers: { 'Content-Type': 'application/octet-stream' }, body: data,
  });
  await fetch(`/api/v1/my-files/upload-sessions/${fileId}/complete`, { method: 'POST', credentials: 'include' });
  return { ok: true, fileId };
}, { name, mime, bytes: [...bytes] });

const waitReady = async (fileId, name) => {
  for (let i = 0; i < 40; i++) {
    const st = await page.evaluate(async ({ fid, q }) => {
      const r = await fetch(`/api/v1/my-files/?q=${encodeURIComponent(q)}`, { credentials: 'include' });
      const j = await r.json().catch(() => ({}));
      const it = (j.items || []).find((x) => String(x.id) === String(fid));
      return it?.status || 'missing';
    }, { fid: fileId, q: name });
    if (st === 'ready') return true;
    await page.waitForTimeout(1500);
  }
  return false;
};

const openPreview = async (name) => {
  const row = page.getByText(name, { exact: false }).first();
  await row.waitFor({ timeout: 15000 });
  await row.click({ button: 'right' }).catch(() => {});
  const item = page.getByRole('menuitem', { name: /Просмотр|Предпросмотр/i }).first();
  if (!(await item.isVisible({ timeout: 3000 }).catch(() => false))) {
    await page.keyboard.press('Escape');
    await row.click().catch(() => {});
  }
  if (await item.isVisible({ timeout: 3000 }).catch(() => false)) await item.click();
};

await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);

// 1. md source toggle
await openPreview('acc-view.md');
await page.locator('[data-testid="markdown-file-viewer"]').waitFor({ timeout: 20000 });
await page.locator('[data-testid="markdown-file-viewer"] .MuiToggleButton-root', { hasText: 'Исходник' }).first().click();
const cmOk = await page.locator('.cm-content').waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
record('md source-mode', cmOk);
await page.locator('[data-testid="markdown-file-viewer"] .MuiToggleButton-root', { hasText: 'Просмотр' }).first().click();
await page.waitForTimeout(600);
await page.locator('button[aria-label="Закрыть"], button[aria-label="Назад"]').first().click();
await page.waitForTimeout(500);

// 2. docx regression via real DS
const docxBytes = readFileSync('e2e/.oo-tmp/marker.docx');
const up = await upload('reg-check.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', docxBytes);
record('docx upload', up.ok, JSON.stringify(up));
if (up.ok) {
  const ready = await waitReady(up.fileId, 'reg-check.docx');
  record('docx ready', ready);
  await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);
  await openPreview('reg-check.docx');
  // Either OO iframe or prepared preview/alert — dialog must open without crash.
  const outcome = await Promise.race([
    page.locator('iframe').first().waitFor({ timeout: 30000 }).then(() => 'office-frame'),
    page.locator('[role="dialog"] .MuiAlert-message, .MuiDialog-root .MuiAlert-message').first().waitFor({ timeout: 30000 }).then(() => 'dialog-alert'),
    page.waitForTimeout(32000).then(() => 'timeout'),
  ]);
  const dialogAlert = await page.locator('.MuiDialog-root .MuiAlert-message').first().textContent().catch(() => '');
  record('docx preview', outcome !== 'timeout', `${outcome} alert="${String(dialogAlert || '').slice(0, 120)}"`);
  await page.screenshot({ path: `${SHOTS}/nat-docx.png` });
  await page.locator('button[aria-label="Закрыть"], button[aria-label="Назад"]').first().click().catch(() => {});
}

// 3. PDF regression quick check (prepared pdf preview path uses pdf canvas)
const pdfBytes = readFileSync('e2e/.oo-tmp/marker-preview.pdf');
const upPdf = await upload('reg-check.pdf', 'application/pdf', pdfBytes);
if (upPdf.ok) {
  const ready = await waitReady(upPdf.fileId, 'reg-check.pdf');
  if (ready) {
    await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);
    await openPreview('reg-check.pdf');
    const pdfUi = await Promise.race([
      page.locator('canvas').first().waitFor({ timeout: 20000 }).then(() => 'canvas'),
      page.locator('.MuiDialog-root .MuiAlert-message').first().waitFor({ timeout: 20000 }).then(() => 'dialog-alert'),
    ]);
    const pdfAlert = await page.locator('.MuiDialog-root .MuiAlert-message').first().textContent().catch(() => '');
    record('pdf preview', pdfUi === 'canvas', `${pdfUi} alert="${String(pdfAlert || '').slice(0, 120)}"`);
    await page.locator('button[aria-label="Закрыть"], button[aria-label="Назад"]').first().click().catch(() => {});
  } else record('pdf preview', false, 'not ready');
}

console.log('---SUMMARY---');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.n} ${r.d}`);
await browser.close();
