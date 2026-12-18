import { chromium } from '@playwright/test';
const base = 'http://127.0.0.1:5174';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.route('**://10.103.0.11*/**', route => route.abort());
await page.goto(base + '/login');
await page.fill('input[type="text"], input[name="username"]', 'e2e_admin');
await page.fill('input[type="password"]', 'e2e-local-admin-pass');
await page.click('button[type="submit"]');
await page.waitForLoadState('load');
await page.waitForTimeout(2500);
await page.goto(base + '/my-files');
await page.waitForTimeout(4000);
const row = page.locator('text=marker-accept').first();
await row.click({ button: 'right' }).catch(async () => { await row.click(); });
await page.waitForTimeout(800);
await page.locator('text=/Просмотр|Предпросмотр/').first().click().catch(async () => { await page.locator('text=/Открыть/').first().click(); });
const t0 = Date.now();
let result = 'TIMEOUT';
for (let i = 0; i < 30; i++) {
  await page.waitForTimeout(3000);
  const info = await page.evaluate(() => ({
    subtitle: document.querySelector('.MuiDialogTitle-root .MuiTypography-caption')?.textContent || '',
    iframe: !!document.querySelector('iframe'),
    error: document.querySelector('.MuiDialogContent-root .MuiAlert-root')?.innerText?.slice(0, 110) || '',
    pdfCanvas: !!document.querySelector('.MuiDialogContent-root canvas'),
    loading: !!document.querySelector('.MuiDialogContent-root .MuiCircularProgress-root'),
  }));
  if (info.pdfCanvas || info.error) { result = { ...info, t: (Date.now()-t0)/1000 }; break; }
  if (i % 4 === 0) console.log(`t+${((Date.now()-t0)/1000).toFixed(0)}s`, JSON.stringify(info));
}
console.log('RESULT:', JSON.stringify(result));
await page.screenshot({ path: 'e2e/.oo-tmp/ds_down.png' });
await browser.close();
