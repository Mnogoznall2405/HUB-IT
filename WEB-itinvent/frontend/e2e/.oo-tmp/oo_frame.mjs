import { chromium } from '@playwright/test';
const base = 'http://127.0.0.1:5174';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.goto(base + '/login');
await page.fill('input[type="text"], input[name="username"]', 'e2e_admin');
await page.fill('input[type="password"]', 'e2e-local-admin-pass');
await page.click('button[type="submit"]');
await page.waitForLoadState('load');
await page.waitForTimeout(2500);
const st = await page.evaluate(async () => {
  const r = await fetch('/api/v1/my-files/office/new', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'docx', name: 'frame-probe' }) });
  const d = await r.json();
  for (let i = 0; i < 60; i++) {
    const v = await fetch(`/api/v1/my-files/${d.file_id}/office/view`);
    if (v.status === 200) return { fileId: d.file_id, ready: true };
    await new Promise(s => setTimeout(s, 2000));
  }
  return { fileId: d.file_id, ready: false };
});
console.log('file', JSON.stringify(st));
await page.goto(base + '/my-files');
await page.waitForTimeout(4000);
const row = page.locator('text=frame-probe').first();
await row.click({ button: 'right' }).catch(async () => { await row.click(); });
await page.waitForTimeout(800);
await page.locator('text=/Просмотр|Предпросмотр/').first().click().catch(async () => { await page.locator('text=/Открыть/').first().click(); });
await page.waitForTimeout(30000);
for (const f of page.frames()) {
  const u = f.url();
  if (!u.includes('10.103.0.11')) continue;
  console.log('FRAME', u.slice(0, 90));
  try {
    const info = await f.evaluate(() => ({
      title: document.title,
      bodyText: (document.body ? document.body.innerText : '').slice(0, 500),
      errors: (window.__errs || []).slice(0, 5),
    }));
    console.log('title:', info.title);
    console.log('text:', JSON.stringify(info.bodyText));
  } catch (e) { console.log('frame eval fail:', String(e).slice(0, 150)); }
}
await browser.close();
