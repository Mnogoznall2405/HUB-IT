import { chromium } from '@playwright/test';
const BASE = 'http://localhost:5174';
const name = process.argv[2] || 'acc-b';
const b = await chromium.launch({ channel: 'chrome', headless: true });
const p = await (await b.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
await p.goto(BASE + '/login');
await p.waitForTimeout(2500);
const me = await p.evaluate(async () => (await fetch('/api/v1/auth/me')).status);
if (me !== 200) {
  const f = p.locator('input[type="text"], input[name="username"]').first();
  if (!(await f.count())) { await p.locator('text=/Войти логином и паролем/').first().click(); await p.waitForTimeout(1500); }
  await p.fill('input[type="text"], input[name="username"]', 'e2e_admin');
  await p.fill('input[type="password"]', 'e2e-local-admin-pass');
  await p.click('button[type="submit"]');
  await p.waitForTimeout(2200);
}
await p.goto(BASE + '/my-files');
await p.waitForTimeout(4000);
const row = p.locator(`text=${name}`).first();
await row.click({ button: 'right' }).catch(async () => { await row.click(); });
await p.waitForTimeout(800);
await p.locator('text=/Просмотр|Предпросмотр/').first().click()
  .catch(async () => { await p.locator('text=/Открыть/').first().click(); });
for (let i = 0; i < 48; i++) {
  await p.waitForTimeout(2500);
  const ok = await p.evaluate(() => { const f = document.querySelector('iframe'); return !!f && getComputedStyle(f.parentElement).opacity === '1'; });
  if (ok) break;
}
await p.waitForTimeout(3000);
await b.close();
console.log('done');
