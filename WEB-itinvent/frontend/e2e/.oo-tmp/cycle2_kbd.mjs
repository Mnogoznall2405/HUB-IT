import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:5174';
const OUT = 'C:/Project/HUB-IT-main/documentation/technical/assets/files-ui-redesign';
const LIB_ID = '835d7b262b8b4fbba1705ac98d763360';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + String(e).slice(0, 160)));

await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('input', { timeout: 20000 });
await page.locator('input').first().fill('e2e_admin');
await page.locator('input[type="password"]').first().fill('e2e-local-admin-pass');
await page.locator('button[type="submit"], button:has-text("Войти")').first().click();
await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });

// === role change via row select ===
await page.goto(`${BASE}/my-files?library=${LIB_ID}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
await page.locator('button[aria-label*="Настройк"], [data-testid*="library-settings"]').first().click({ timeout: 15000 });
await page.waitForSelector('[role="dialog"]', { timeout: 10000 });
await page.getByRole('tab', { name: 'Доступ' }).click({ timeout: 15000 });
await page.waitForTimeout(1000);
const roleSelect = page.locator('[role="dialog"] [role="combobox"]').last();
await roleSelect.click();
await page.waitForSelector('[role="listbox"], [role="presentation"] [role="option"]', { timeout: 8000 }).catch(() => {});
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/v2-1600-member-role-select.png` });
const opt = page.locator('[role="option"]').filter({ hasText: 'Просмотр' }).first();
if (await opt.count()) {
  await opt.click();
  await page.waitForTimeout(600);
  const saveBtn = page.getByRole('button', { name: /^Сохранить/ });
  console.log('after role change, save enabled:', await saveBtn.isEnabled().catch(() => 'n/a'), '| label:', await saveBtn.textContent().catch(() => ''));
  await page.screenshot({ path: `${OUT}/v2-1600-member-role-changed.png` });
  // revert: set back to Управление to keep seed state sensible (in-memory only until save anyway)
} else {
  console.log('options:', await page.locator('[role="option"]').allTextContents());
  await page.keyboard.press('Escape');
}
// === keyboard: Escape closes dialog ===
await page.keyboard.press('Escape');
await page.waitForTimeout(600);
console.log('dialog closed by Escape:', await page.locator('[role="dialog"]').count() === 0);

// === keyboard: create-folder dialog — Tab + Enter submit ===
await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-testid="my-files-create-button"]', { timeout: 20000 });
await page.getByTestId('my-files-create-button').click();
await page.getByTestId('my-files-create-folder-button').click();
await page.waitForSelector('[data-testid="my-files-folder-name-input"]', { timeout: 8000 });
// Tab order sanity: tab through the dialog controls
await page.keyboard.press('Tab');
await page.keyboard.press('Tab');
await page.keyboard.press('Tab');
const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') || document.activeElement?.tagName);
console.log('focus after 3x Tab:', focused);
await page.keyboard.press('Escape');
await page.waitForTimeout(400);
console.log('create dialog closed by Escape:', await page.locator('[data-testid="my-files-folder-name-input"]').count() === 0);

console.log('PAGE ERRORS:', errors);
await browser.close();
