// Final verification: expires column at 1440px, real extension flow with
// server roundtrip, upload dialog reset on re-open.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const base = 'http://localhost:5174';
const outDir = 'C:/Project/HUB-IT-86/output/playwright';
fs.mkdirSync(outDir, { recursive: true });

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
await page.waitForTimeout(3200);

// 1. expires column visible now?
const colCheck = await page.evaluate(() => {
  const cell = document.querySelector('[data-testid^="my-files-expires-cell-"]');
  const header = document.querySelector('[data-testid="my-files-sort-expires"]');
  const vis = (el) => (el ? getComputedStyle(el).display !== 'none' : null);
  return { cellVisible: vis(cell), headerVisible: vis(header) };
});
console.log('expires column after fix:', JSON.stringify(colCheck));
await page.screenshot({ path: path.join(outDir, '20-list-expires-column.png') });
console.log('shot: 20-list-expires-column');

// 2. real extension of gamma-table.csv via flyout menu
const gammaCell = page.locator('[data-testid^="my-files-expires-cell-"]').last();
const beforeText = await gammaCell.innerText().catch(() => '?');
console.log('gamma expiry before:', beforeText.trim());

const fileRow = page.getByText('gamma-table.csv').first();
await fileRow.click({ button: 'right' });
await page.waitForTimeout(600);
await page.getByText('Организовать').first().hover();
await page.waitForTimeout(800);
const extendItem = page.getByTestId('file-action-extend-retention');
if (await extendItem.isVisible().catch(() => false)) {
  await extendItem.click();
  const dlg = page.getByRole('dialog');
  await dlg.waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, '21-extend-dialog-open.png') });
  console.log('shot: 21-extend-dialog-open');
  // pick 30 days and confirm
  await dlg.getByTestId('my-files-retention-option-30').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(outDir, '22-extend-dialog-30days.png') });
  console.log('shot: 22-extend-dialog-30days');
  const confirmBtn = dlg.locator('button[type="submit"], button:has-text("Продлить")').last();
  await confirmBtn.click();
  await page.waitForTimeout(2500);
  // re-check expiry text
  const afterText = await page.locator('[data-testid^="my-files-expires-cell-"]').last().innerText().catch(() => '?');
  console.log('gamma expiry after extend:', afterText.trim());
  await page.screenshot({ path: path.join(outDir, '23-list-after-extend.png') });
  console.log('shot: 23-list-after-extend');
} else {
  console.log('EXTEND ITEM STILL NOT VISIBLE');
}

// 3. upload dialog reset: open, pick 7 days, cancel, re-open — nothing selected
const tmpDir = 'C:/Project/HUB-IT-86/output/probe-uploads';
const f1 = path.join(tmpDir, 'alpha-report.txt');
await page.locator('[data-testid="my-files-input"]').setInputFiles([f1]);
const dlg2 = page.getByRole('dialog');
await dlg2.waitFor({ state: 'visible', timeout: 8000 });
await page.getByTestId('my-files-retention-option-7').click();
await page.waitForTimeout(250);
await page.getByRole('button', { name: 'Отмена' }).click();
await page.waitForTimeout(600);
await page.locator('[data-testid="my-files-input"]').setInputFiles([f1]);
await dlg2.waitFor({ state: 'visible', timeout: 8000 });
await page.waitForTimeout(400);
const resetState = await page.evaluate(() => {
  const submit = document.querySelector('[data-testid="my-files-upload-submit"]');
  const selected = document.querySelector('[data-testid^="my-files-retention-option-"][aria-pressed="true"]');
  return { submitDisabled: submit?.disabled, anySelected: Boolean(selected) };
});
console.log('re-open reset check:', JSON.stringify(resetState));
await page.screenshot({ path: path.join(outDir, '24-upload-reopened-reset.png') });
console.log('shot: 24-upload-reopened-reset');
await browser.close();
console.log('done');
