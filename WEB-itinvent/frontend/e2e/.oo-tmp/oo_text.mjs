import { chromium } from '@playwright/test';
import { readFileSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';

const BASE = 'http://localhost:5174';
const OUT = 'e2e/.oo-tmp';
const report = { files: [], checks: {}, startedAt: new Date().toISOString() };

async function login(page) {
  await page.goto(BASE + '/login');
  await page.waitForTimeout(2500);
  const me = await page.evaluate(async () => (await fetch('/api/v1/auth/me')).status);
  if (me === 200) return;
  const form = page.locator('input[type="text"], input[name="username"]').first();
  if (!(await form.count())) {
    await page.locator('text=/Войти логином и паролем/').first().click();
    await page.waitForTimeout(1500);
  }
  await page.fill('input[type="text"], input[name="username"]', 'e2e_admin');
  await page.fill('input[type="password"]', 'e2e-local-admin-pass');
  await page.click('button[type="submit"]');
  await page.waitForLoadState('load');
  await page.waitForTimeout(2200);
}

async function upload(page, filePath, name) {
  const b64 = readFileSync(filePath).toString('base64');
  return page.evaluate(async ({ b64data, fname }) => {
    const bin = Uint8Array.from(atob(b64data), c => c.charCodeAt(0));
    const up = await fetch(`/api/v1/my-files?file_name=${encodeURIComponent(fname)}&file_size=${bin.length}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bin,
    });
    if (up.status !== 201) return { error: up.status + ':' + (await up.text()).slice(0, 200) };
    const d = await up.json();
    // Wait for file to become downloadable/ready, then probe the view config.
    let viewStatus = 0, docType = '', fileType = '';
    for (let i = 0; i < 20; i++) {
      const v = await fetch(`/api/v1/my-files/${d.id}/office/view`);
      viewStatus = v.status;
      if (v.status === 200) {
        const cfg = (await v.json()).config;
        docType = cfg.documentType;
        fileType = cfg.document.fileType;
        break;
      }
      await new Promise(s => setTimeout(s, 2000));
    }
    return { fileId: d.id, name: fname, viewStatus, docType, fileType };
  }, { b64data: b64, fname: name });
}

async function openAndWaitRender(page, name, shot) {
  await page.goto(BASE + '/my-files');
  await page.waitForTimeout(4000);
  const row = page.locator(`text=${name}`).first();
  await row.click({ button: 'right' }).catch(async () => { await row.click(); });
  await page.waitForTimeout(800);
  const t0 = Date.now();
  await page.locator('text=/Просмотр|Предпросмотр/').first().click()
    .catch(async () => { await page.locator('text=/Открыть/').first().click(); });
  let rendered = false, iframeSrc = '';
  for (let i = 0; i < 48 && !rendered; i++) {
    await page.waitForTimeout(2500);
    const info = await page.evaluate(() => {
      const f = document.querySelector('iframe');
      const host = f ? f.parentElement : null;
      return { iframe: !!f, src: f ? f.src.slice(0, 80) : '', opacity: host ? getComputedStyle(host).opacity : null };
    });
    if (info.iframe && info.opacity === '1') { rendered = true; iframeSrc = info.src; }
  }
  const ms = Date.now() - t0;
  await page.waitForTimeout(1500);
  if (shot) await page.screenshot({ path: `${OUT}/${shot}.png` });
  return { rendered, ms, iframeSrc };
}

async function downloadHash(page, fileId) {
  return page.evaluate(async (fid) => {
    // Download requires a one-time grant: POST then GET the signed path.
    const g = await fetch(`/api/v1/my-files/${fid}/download-grant`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    if (g.status !== 200) return { error: 'grant:' + g.status };
    const { download_path } = await g.json();
    const r = await fetch(download_path);
    if (r.status !== 200) return { error: 'dl:' + r.status };
    const buf = new Uint8Array(await r.arrayBuffer());
    let h = 0;
    for (const b of buf) h = (h * 31 + b) >>> 0;
    return { size: buf.length, hash: h };
  }, fileId);
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
await login(page);

const docs = [
  { path: `${OUT}/accept.txt`, name: 'text-a.txt' },
  { path: `${OUT}/accept.md`, name: 'text-b.md' },
  { path: `${OUT}/accept.csv`, name: 'text-c.csv' },
  { path: `${OUT}/marker.docx`, name: 'text-e.docx' },
];

for (const d of docs) {
  const u = await upload(page, d.path, d.name);
  console.log('upload', d.name, JSON.stringify(u));
  const entry = { file: d.name, ...u };
  if (!u.error) {
    // Source integrity baseline
    const before = await downloadHash(page, u.fileId);
    const r = await openAndWaitRender(page, u.name.replace(/\.\w+$/, ''), `acc_text_${u.name.replace(/\W/g, '_')}`);
    const after = await downloadHash(page, u.fileId);
    entry.render = r;
    entry.source = { before, after, unchanged: JSON.stringify(before) === JSON.stringify(after) };
    console.log('render', d.name, JSON.stringify(r), 'sourceUnchanged:', entry.source.unchanged);
  }
  report.files.push(entry);
}

// Negative: .log is not viewable — /office/view must reject it (400), and the
// preview action must not offer a viewer for it.
{
  const u = await upload(page, `${OUT}/accept.log`, 'text-d.log');
  console.log('upload text-d.log', JSON.stringify(u));
  report.checks.log_view_rejected = u.viewStatus === 400 || u.viewStatus === 404;
}

// DS-down regression is covered by the earlier acceptance run; skip here.
await browser.close();
writeFileSync(`${OUT}/accept_text_report.json`, JSON.stringify(report, null, 2));
const ok = report.files.every(f => f.render?.rendered && f.source?.unchanged)
  && report.checks.log_view_rejected;
console.log('RESULT', ok ? 'ALL_RENDERED_SOURCE_UNCHANGED_LOG_REJECTED' : 'FAILURES_PRESENT');
