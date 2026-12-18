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
  const r = await fetch('/api/v1/my-files/office/new', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'docx', name: 'shot-test' }) });
  const d = await r.json();
  for (let i = 0; i < 30; i++) {
    const v = await fetch(`/api/v1/my-files/${d.file_id}/office/view`);
    if (v.status === 200) return { fileId: d.file_id, ready: true };
    await new Promise(s => setTimeout(s, 2000));
  }
  return { fileId: d.file_id, ready: false };
});
console.log('file', JSON.stringify(st));
await page.goto(base + '/my-files');
await page.waitForTimeout(4000);
const row = page.locator('text=shot-test').first();
await row.click({ button: 'right' }).catch(async () => { await row.click(); });
await page.waitForTimeout(800);
await page.locator('text=/Просмотр|Предпросмотр/').first().click().catch(async () => { await page.locator('text=/Открыть/').first().click(); });
for (let i = 0; i < 12; i++) {
  await page.waitForTimeout(5000);
  const info = await page.evaluate(() => {
    const f = document.querySelector('iframe');
    const spinner = !!document.querySelector('.MuiCircularProgress-root');
    return { iframe: !!f, src: f ? f.src.slice(0, 60) : '', spinner };
  });
  console.log(`t+${(i+1)*5}s`, JSON.stringify(info));
  await page.screenshot({ path: `e2e/.oo-tmp/shot_${i}.png` });
  if (info.iframe && !info.spinner) break;
}
await browser.close();
