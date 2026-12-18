import { chromium } from '@playwright/test';
import { readFileSync } from 'fs';

const BASE = 'http://localhost:5174';
const OUT = 'e2e/.oo-tmp';

async function login(page) {
  await page.goto(BASE + '/login');
  await page.waitForTimeout(2500);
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

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const p = await ctx.newPage();
// DS unreachable: block the LAN DS host AND api.js through the app proxy.
await p.route('**://10.103.0.11*/**', r => r.abort());
await p.route('**/onlyoffice/**', r => {
  const u = r.request().url();
  if (u.includes('api/documents/api.js')) return r.abort();
  return r.continue();
});
await login(p);
await p.goto(BASE + '/my-files');
await p.waitForTimeout(4000);
const row = p.locator('text=acc-fb').first();
await row.click({ button: 'right' }).catch(async () => { await row.click(); });
await p.waitForTimeout(800);
await p.locator('text=/Просмотр|Предпросмотр/').first().click()
  .catch(async () => { await p.locator('text=/Открыть/').first().click(); });
let pdfShown = false, fallbackText = '';
for (let i = 0; i < 30; i++) {
  await p.waitForTimeout(2500);
  pdfShown = await p.evaluate(() => !!document.querySelector('.MuiDialogContent-root canvas'));
  if (pdfShown) break;
  fallbackText = await p.evaluate(() => {
    const t = document.body.innerText;
    const m = t.match(/Предпросмотр готовится[^\n]*/);
    return m ? m[0] : '';
  });
}
console.log('pdf-fallback', JSON.stringify({ pdfShown, fallbackText }));
await p.screenshot({ path: `${OUT}/acc_pdf_fallback.png` });
await browser.close();
