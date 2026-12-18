// Trigger the REAL print() on the PDF iframe in headed Chrome so the native
// Chrome print preview opens, then keep the browser alive for UI automation.
import { chromium } from '@playwright/test';
const BASE = 'http://127.0.0.1:5174';
const browser = await chromium.launch({ headless: false, channel: 'chrome' });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
const showPw = page.locator('[data-testid="show-password-login"]');
if (await showPw.isVisible({ timeout: 5000 }).catch(() => false)) await showPw.click();
await page.fill('#login-username', 'e2e_admin');
await page.fill('#login-password', 'e2e-local-admin-pass');
await page.click('[data-testid="password-auth-form"] button[type="submit"]');
await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
const search = page.locator('[data-testid="my-files-search-input"]').first();
await search.fill('prt-a4x3');
await page.waitForTimeout(2500);
const row = page.getByText('prt-a4x3', { exact: false }).first();
await row.click({ button: 'right', timeout: 10000 });
const item = page.getByRole('menuitem', { name: /Просмотр/i }).first();
await item.click();
await page.waitForSelector('canvas', { timeout: 25000 }).catch(() => {});
await page.locator('button[aria-label="Печать"]').click();
// The print iframe mounts, loads the PDF, then win.print() opens the preview.
await page.waitForTimeout(25000);
console.log('done-waiting');
await browser.close();
