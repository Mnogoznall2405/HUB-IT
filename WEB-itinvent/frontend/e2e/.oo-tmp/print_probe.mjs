import { chromium } from '@playwright/test';
const BASE = 'http://127.0.0.1:5174';
const browser = await chromium.launch({ headless: false, channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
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
console.log('search visible:', await search.isVisible().catch(() => false));
await search.fill('prt-a4x3');
await page.waitForTimeout(2500);
await page.screenshot({ path: 'C:/Project/HUB-IT-main/.codex_tmp/shots/probe-list.png' });
const row = page.getByText('prt-a4x3', { exact: false }).first();
console.log('row count:', await page.getByText('prt-a4x3', { exact: false }).count());
try {
  await row.click({ button: 'right', timeout: 5000 });
  console.log('right-click ok');
} catch (e) { console.log('right-click fail:', e.message.split('\n')[0]); }
await page.waitForTimeout(800);
await page.screenshot({ path: 'C:/Project/HUB-IT-main/.codex_tmp/shots/probe-menu.png' });
const items = await page.locator('[role="menuitem"], [role="menu"] [role="button"], .MuiMenuItem-root').allTextContents().catch(() => []);
console.log('menu items:', JSON.stringify(items));
// try direct click open
try {
  await row.click({ timeout: 5000 });
  console.log('plain click ok');
} catch (e) { console.log('plain click fail:', e.message.split('\n')[0]); }
await page.waitForTimeout(2500);
await page.screenshot({ path: 'C:/Project/HUB-IT-main/.codex_tmp/shots/probe-after.png' });
console.log('dialog present:', await page.locator('.MuiDialog-root, [role="dialog"]').count());
await browser.close();
