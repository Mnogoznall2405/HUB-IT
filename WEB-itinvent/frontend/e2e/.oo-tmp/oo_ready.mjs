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
  const r = await fetch('/api/v1/my-files/office/new', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'docx', name: 'ready-probe' }) });
  const d = await r.json();
  for (let i = 0; i < 90; i++) {
    const v = await fetch(`/api/v1/my-files/${d.file_id}/office/view`);
    if (v.status === 200) return { fileId: d.file_id, ready: true, waited: i * 2 };
    await new Promise(s => setTimeout(s, 2000));
  }
  return { fileId: d.file_id, ready: false };
});
console.log('file', JSON.stringify(st));
await page.goto(base + '/my-files');
await page.waitForTimeout(4000);
const row = page.locator('text=ready-probe').first();
await row.click({ button: 'right' }).catch(async () => { await row.click(); });
await page.waitForTimeout(800);
await page.locator('text=/Просмотр|Предпросмотр/').first().click().catch(async () => { await page.locator('text=/Открыть/').first().click(); });
const t0 = Date.now();
for (let i = 0; i < 19; i++) {
  await page.waitForTimeout(5000);
  const info = await page.evaluate(() => {
    const f = document.querySelector('iframe');
    const host = f ? f.parentElement : null;
    const alert = document.querySelector('.MuiAlert-root');
    return {
      t: Math.round((Date.now() - performance.timeOrigin) / 1000),
      iframe: !!f,
      opacity: host ? getComputedStyle(host).opacity : null,
      alert: alert ? alert.innerText.slice(0, 80) : null,
      spinner: !!document.querySelector('.MuiCircularProgress-root'),
    };
  });
  console.log(`t+${((Date.now()-t0)/1000).toFixed(0)}s`, JSON.stringify(info));
  if (info.opacity === '1' || info.alert) { await page.screenshot({ path: 'e2e/.oo-tmp/ready_final.png' }); break; }
}
await browser.close();
