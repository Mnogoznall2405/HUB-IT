import { chromium } from '@playwright/test';
import { readFileSync, writeFileSync } from 'fs';

const BASE = 'http://localhost:5174';
const API = '/api/v1/my-files';
const OUT = 'e2e/.oo-tmp';
const report = { timings: [], checks: {}, startedAt: new Date().toISOString() };
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)]; };

async function login(page) {
  await page.goto(BASE + '/login');
  await page.waitForTimeout(2500);
  // Shared context: a second page may already be authenticated and get
  // redirected off /login — detect the session instead of re-submitting.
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
    const t0 = performance.now();
    const up = await fetch(`/api/v1/my-files?file_name=${encodeURIComponent(fname)}&file_size=${bin.length}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bin,
    });
    const tUpload = performance.now() - t0;
    if (up.status !== 201) return { error: up.status + ':' + (await up.text()).slice(0, 150) };
    const d = await up.json();
    const t1 = performance.now();
    let viewMs = -1;
    for (let i = 0; i < 120; i++) {
      const v0 = performance.now();
      const v = await fetch(`/api/v1/my-files/${d.id}/office/view`);
      if (v.status === 200) { viewMs = performance.now() - v0; break; }
      await new Promise(s => setTimeout(s, 2000));
    }
    return { fileId: d.id, name: fname, tUpload, readyWaitMs: performance.now() - t1, viewMs };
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
      return { iframe: !!f, src: f ? f.src.slice(0, 70) : '', opacity: host ? getComputedStyle(host).opacity : null };
    });
    if (info.iframe && info.opacity === '1') { rendered = true; iframeSrc = info.src; }
  }
  const ms = Date.now() - t0;
  if (shot) await page.screenshot({ path: `${OUT}/${shot}.png` });
  return { rendered, ms, iframeSrc };
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });

// ---------- Stage 1: uploads (docx small, xlsx big multi-sheet, pptx) ----------
const page = await ctx.newPage();
await login(page);
const docs = [
  { path: `${OUT}/marker.docx`, name: 'acc-a.docx' },
  { path: `${OUT}/big-book.xlsx`, name: 'acc-b.xlsx' },
  { path: `${OUT}/accept.pptx`, name: 'acc-c.pptx' },
];
const uploaded = [];
for (const d of docs) {
  const u = await upload(page, d.path, d.name);
  console.log('upload', d.name, JSON.stringify(u));
  uploaded.push(u);
  report.timings.push({ stage: 'upload+ready', file: d.name, ...u });
}

// ---------- Stage 2: sequential renders with timing ----------
for (const u of uploaded) {
  const r = await openAndWaitRender(page, u.name.replace(/\.\w+$/, ''), `acc_${u.name.replace(/\W/g, '_')}`);
  console.log('render', u.name, JSON.stringify(r));
  report.timings.push({ stage: 'render', file: u.name, ...r });
  report.checks[`render_${u.name}`] = r.rendered;
}

// ---------- Stage 3: concurrent views (3 pages, 3 docs at once) ----------
{
  const pages = await Promise.all([ctx.newPage(), ctx.newPage(), ctx.newPage()]);
  for (const p of pages) { await login(p); await p.goto(BASE + '/my-files'); }
  await pages[0].waitForTimeout(4000);
  const jobs = pages.map((p, i) => (async () => {
    const name = uploaded[i].name.replace(/\.\w+$/, '');
    const row = p.locator(`text=${name}`).first();
    await row.click({ button: 'right' }).catch(async () => { await row.click(); });
    await p.waitForTimeout(800);
    const t0 = Date.now();
    await p.locator('text=/Просмотр|Предпросмотр/').first().click()
      .catch(async () => { await p.locator('text=/Открыть/').first().click(); });
    for (let k = 0; k < 48; k++) {
      await p.waitForTimeout(2500);
      const ok = await p.evaluate(() => {
        const f = document.querySelector('iframe');
        return f && getComputedStyle(f.parentElement).opacity === '1';
      });
      if (ok) { await p.screenshot({ path: `${OUT}/acc_conc_${i}.png` }); return { i, ms: Date.now() - t0, ok: true }; }
    }
    return { i, ms: Date.now() - t0, ok: false };
  })());
  const res = await Promise.all(jobs);
  console.log('concurrent', JSON.stringify(res));
  report.checks.concurrent = res;
  for (const p of pages) await p.close();
}

// ---------- Stage 4: mail office-source chain (parked bytes + signed token -> DS) ----------
{
  const payload = JSON.parse(readFileSync('../../.codex_tmp/mail_view.json', 'utf-8'));
  const p = await ctx.newPage();
  await login(p);
  await p.goto(BASE + '/my-files');
  await p.waitForTimeout(3000);
  const t0 = Date.now();
  const mailResult = await p.evaluate(async ({ cfg, pub }) => {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = `${pub}/web-apps/apps/api/documents/api.js`;
      s.onload = resolve; s.onerror = reject;
      document.head.appendChild(s);
    });
    const host = document.createElement('div');
    host.id = 'mail-oo-host';
    host.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#fff;';
    document.body.appendChild(host);
    let ready = false, err = null;
    new window.DocsAPI.DocEditor('mail-oo-host', {
      ...cfg, width: '100%', height: '100%',
      events: { onDocumentReady: () => { ready = true; }, onError: (e) => { err = e && e.data; } },
    });
    for (let i = 0; i < 40; i++) {
      await new Promise(s => setTimeout(s, 2500));
      if (ready || err !== null) break;
    }
    return { ready, err, iframe: !!document.querySelector('#mail-oo-host iframe') };
  }, { cfg: payload.config, pub: payload.public_path });
  const ms = Date.now() - t0;
  console.log('mail-source', JSON.stringify(mailResult), ms + 'ms');
  await p.screenshot({ path: `${OUT}/acc_mail.png` });
  report.checks.mail_source = { ...mailResult, ms };
  await p.close();
}

await browser.close();

// ---------- Report ----------
const renderMs = report.timings.filter(t => t.stage === 'render').map(t => t.ms);
const viewMs = report.timings.map(t => t.viewMs).filter(v => v > 0);
report.summary = {
  render_ms_p50: pct(renderMs, 50), render_ms_p95: pct(renderMs, 95),
  view_ms_p50: pct(viewMs, 50), view_ms_p95: pct(viewMs, 95),
  all_render_ok: Object.entries(report.checks).filter(([k]) => k.startsWith('render_')).every(([, v]) => v),
};
writeFileSync(`${OUT}/accept_report.json`, JSON.stringify(report, null, 2));
console.log('SUMMARY', JSON.stringify(report.summary));
