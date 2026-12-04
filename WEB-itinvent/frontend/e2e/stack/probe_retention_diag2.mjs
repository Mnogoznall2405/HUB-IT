// Focused diagnostics: container width vs expires-column tier, context menu
// flyout contents, sort header presence.
import { chromium } from 'playwright';
import path from 'node:path';

const base = 'http://localhost:5174';
const outDir = 'C:/Project/HUB-IT-86/output/playwright';

const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('PAGEERR:', e.message.slice(0, 150)));

await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
await page.getByTestId('password-auth-form').waitFor({ state: 'visible', timeout: 20_000 });
await page.locator('#login-username').fill('e2e_admin');
await page.locator('#login-password').fill('e2e-local-admin-pass');
await page.getByTestId('password-auth-form').locator('button[type="submit"]').click();
await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 20_000 });
await page.goto(`${base}/my-files`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);

// 1. measure the listing container + check sort headers
const metrics = await page.evaluate(() => {
  const container = document.querySelector('[data-testid="my-files-listing"]')
    || document.querySelector('[class*="container"]');
  const sortExpires = document.querySelector('[data-testid="my-files-sort-expires"]');
  const expiresVisible = sortExpires ? getComputedStyle(sortExpires).display !== 'none' : null;
  // walk up from a row to find the container-type element
  const row = document.querySelector('[data-testid^="my-files-row-"]') || document.querySelector('[data-testid^="my-files-preview-"]');
  let chain = [];
  let el = row;
  while (el && chain.length < 12) {
    const cs = getComputedStyle(el);
    chain.push({
      tag: el.tagName.toLowerCase().slice(0, 12),
      cls: (el.className || '').toString().slice(0, 40),
      w: Math.round(el.getBoundingClientRect().width),
      ct: cs.containerType,
    });
    el = el.parentElement;
  }
  return {
    sortExpiresExists: Boolean(sortExpires),
    expiresVisible,
    viewport: window.innerWidth,
    chain,
  };
});
console.log('metrics:', JSON.stringify(metrics, null, 1));

// 2. context menu -> hover organize flyout -> look for extend item
const fileRow = page.getByText('gamma-table.csv').first();
if (await fileRow.isVisible().catch(() => false)) {
  await fileRow.click({ button: 'right' });
  await page.waitForTimeout(600);
  const organize = page.getByText('Организовать').first();
  if (await organize.isVisible().catch(() => false)) {
    await organize.hover();
    await page.waitForTimeout(800);
    const extendItem = page.getByTestId('file-action-extend-retention');
    const visible = await extendItem.isVisible().catch(() => false);
    console.log('extend item in flyout visible:', visible);
    await page.screenshot({ path: path.join(outDir, '15-flyout-organize.png') });
    console.log('shot: 15-flyout-organize');
    if (visible) {
      await extendItem.click();
      await page.waitForTimeout(700);
      await page.screenshot({ path: path.join(outDir, '16-extend-dialog-single.png') });
      console.log('shot: 16-extend-dialog-single');
      const dlg = page.getByRole('dialog');
      console.log('extend dialog visible:', await dlg.isVisible().catch(() => false));
    }
  } else {
    console.log('organize flyout NOT visible');
  }
} else {
  console.log('gamma file row not found — listing state differs');
}
await browser.close();
