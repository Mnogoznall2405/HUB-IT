import { chromium } from '@playwright/test';
const BASE = 'http://127.0.0.1:5174';
const browser = await chromium.launch({ headless: true, channel: process.env.PW_CHANNEL || 'chrome' });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on('pageerror', (e) => console.log('PAGEERROR:', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE:', m.text().slice(0, 200)); });

await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
const showPw = page.locator('[data-testid="show-password-login"]');
if (await showPw.isVisible({ timeout: 5000 }).catch(() => false)) await showPw.click();
await page.fill('#login-username', 'e2e_admin');
await page.fill('#login-password', 'e2e-local-admin-pass');
await page.click('[data-testid="password-auth-form"] button[type="submit"]');
await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
await page.waitForTimeout(1500);

await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
const row = page.getByText('acc-view.md').first();
await row.waitFor({ timeout: 15000 });
await row.click({ button: 'right' }).catch(() => {});
const item = page.getByRole('menuitem', { name: /Просмотр|Предпросмотр/i }).first();
if (await item.isVisible({ timeout: 3000 }).catch(() => false)) await item.click();
await page.locator('[data-testid="markdown-file-viewer"]').waitFor({ timeout: 20000 });
console.log('viewer open');

const btns = await page.locator('[data-testid="markdown-file-viewer"] button').allTextContents();
console.log('toolbar buttons:', JSON.stringify(btns));

const toggle = page.locator('[data-testid="markdown-file-viewer"] .MuiToggleButton-root', { hasText: 'Исходник' });
console.log('toggle count:', await toggle.count());
await toggle.first().click();
await page.waitForTimeout(2500);
const info = await page.evaluate(() => ({
  pressed: document.querySelector('[data-testid="markdown-file-viewer"] .MuiToggleButton-root[aria-pressed="true"]')?.textContent,
  cm: Boolean(document.querySelector('.cm-content')),
  viewerChildren: document.querySelector('[data-testid="markdown-file-viewer"]')?.children.length,
}));
console.log(JSON.stringify(info));
await page.screenshot({ path: 'C:/Project/HUB-IT-main/.codex_tmp/shots/md-source.png' });
await browser.close();
