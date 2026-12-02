// Retention UX visual validation: upload dialog states, expiry column,
// extend dialogs, filter chip, bulk actions. Screenshots to output/playwright/.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const base = 'http://localhost:5174';
const outDir = 'C:/Project/HUB-IT-86/output/playwright';
fs.mkdirSync(outDir, { recursive: true });

const shot = async (page, name) => {
  await page.screenshot({ path: path.join(outDir, `${name}.png`) });
  console.log('shot:', name);
};

const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const errors = [];

async function makePage(width = 1440, dark = false) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    serviceWorkers: 'block',
    colorScheme: dark ? 'dark' : 'light',
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 160)}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text().slice(0, 160)}`); });
  return { context, page };
}

async function login(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  const form = page.getByTestId('password-auth-form');
  await form.waitFor({ state: 'visible', timeout: 20_000 });
  await page.locator('#login-username').fill('e2e_admin');
  await page.locator('#login-password').fill('e2e-local-admin-pass');
  await page.getByTestId('password-auth-form').locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 20_000 });
}

// tmp upload files
const tmpDir = 'C:/Project/HUB-IT-86/output/probe-uploads';
fs.mkdirSync(tmpDir, { recursive: true });
const mkfile = (name, kb) => {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, Buffer.alloc(kb * 1024, 65));
  return p;
};
const f1 = mkfile('alpha-report.txt', 12);
const f2 = mkfile('beta-notes.txt', 30);
const f3 = mkfile('gamma-table.csv', 8);

const { context, page } = await makePage(1440, false);
await login(page);
await page.goto(`${base}/my-files`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);

// --- 1. upload dialog: no retention selected, button disabled ---
await page.locator('[data-testid="my-files-input"]').setInputFiles([f1, f2]);
const dialog = page.getByRole('dialog');
await dialog.waitFor({ state: 'visible', timeout: 10_000 });
await page.waitForTimeout(600);
await shot(page, '01-upload-dialog-no-selection');

// --- 2. select 1 day: red expiry highlight ---
await page.getByTestId('my-files-retention-option-1').click();
await page.waitForTimeout(400);
await shot(page, '02-upload-dialog-1day');

// --- 3. select 7 days, upload both ---
await page.getByTestId('my-files-retention-option-7').click();
await page.waitForTimeout(300);
await shot(page, '03-upload-dialog-7days');
await page.getByTestId('my-files-upload-submit').click();
await page.waitForTimeout(3500);

// --- 4. second upload: 1 day file ---
await page.locator('[data-testid="my-files-input"]').setInputFiles([f3]);
await dialog.waitFor({ state: 'visible', timeout: 10_000 });
await page.getByTestId('my-files-retention-option-1').click();
await page.getByTestId('my-files-upload-submit').click();
await page.waitForTimeout(3500);
await shot(page, '04-list-with-expiry');

// --- 5. expiry sort ---
await page.getByTestId('my-files-sort-expires').first().click().catch(() => {});
await page.waitForTimeout(1200);
await shot(page, '05-list-sorted-expires');

// --- 6. context menu extend on the 1-day file ---
const row = page.getByText('gamma-table.csv').first();
await row.click({ button: 'right' });
await page.waitForTimeout(700);
await shot(page, '06-context-menu');
const extendItem = page.getByTestId('file-action-extend-retention');
const extendVisible = await extendItem.isVisible().catch(() => false);
console.log('extend menu item visible:', extendVisible);
if (extendVisible) {
  await extendItem.click();
  await page.waitForTimeout(700);
  await shot(page, '07-extend-dialog');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
} else {
  await page.keyboard.press('Escape');
}

// --- 7. bulk extend ---
await page.getByTestId('my-files-select-all').click().catch(() => {});
await page.waitForTimeout(700);
await shot(page, '08-selection-bar');
const bulkBtn = page.getByTestId('my-files-bulk-retention');
console.log('bulk retention visible:', await bulkBtn.isVisible().catch(() => false));
if (await bulkBtn.isVisible().catch(() => false)) {
  await bulkBtn.click();
  await page.waitForTimeout(700);
  await shot(page, '09-bulk-extend-dialog');
  await page.keyboard.press('Escape');
}

// --- 8. expiring filter chip ---
const chip = page.getByTestId('my-files-expiring-filter');
console.log('chip visible:', await chip.isVisible().catch(() => false));
if (await chip.isVisible().catch(() => false)) {
  await chip.click();
  await page.waitForTimeout(1500);
  await shot(page, '10-expiring-filter-on');
  await chip.click();
  await page.waitForTimeout(800);
}

// --- 9. deep link ---
await page.goto(`${base}/my-files?expiring=1`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2000);
await shot(page, '11-deep-link-expiring');

await context.close();

// --- 10. dark theme + mobile width ---
const dark = await makePage(1440, true);
await login(dark.page);
await dark.page.goto(`${base}/my-files`, { waitUntil: 'domcontentloaded' });
await dark.page.waitForTimeout(2500);
await dark.page.locator('[data-testid="my-files-input"]').setInputFiles([f1]);
await dark.page.getByRole('dialog').waitFor({ state: 'visible', timeout: 10_000 });
await dark.page.getByTestId('my-files-retention-option-30').click();
await dark.page.waitForTimeout(400);
await shot(dark.page, '12-dark-upload-dialog');
await dark.context.close();

const mob = await makePage(390, false);
await login(mob.page);
await mob.page.goto(`${base}/my-files`, { waitUntil: 'domcontentloaded' });
await mob.page.waitForTimeout(2200);
await shot(mob.page, '13-mobile-list');
await mob.page.locator('[data-testid="my-files-input"]').setInputFiles([f1]).catch(() => {});
await mob.page.waitForTimeout(800);
const mobDialog = await mob.page.getByRole('dialog').isVisible().catch(() => false);
if (mobDialog) {
  await shot(mob.page, '14-mobile-upload-dialog');
}
await mob.context.close();

console.log('errors:', errors.length ? JSON.stringify(errors.slice(0, 8), null, 1) : 'none');
await browser.close();
