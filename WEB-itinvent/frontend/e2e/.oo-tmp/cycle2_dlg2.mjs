import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:5174';
const OUT = 'C:/Project/HUB-IT-main/documentation/technical/assets/files-ui-redesign';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.locator('input').first().fill('e2e_admin');
await page.locator('input[type="password"]').first().fill('e2e-local-admin-pass');
await page.locator('button[type="submit"], button:has-text("Войти")').first().click();
await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });
await page.goto(`${BASE}/my-files?library=835d7b262b8b4fbba1705ac98d763360`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
async function shot(n) { await page.waitForTimeout(700); await page.screenshot({ path: `${OUT}/${n}.png` }); console.log('shot', n); }

await page.locator('button[aria-label*="Настройк"]').first().click();
await page.waitForTimeout(1200);
await page.getByRole('tab', { name: 'Доступ' }).click({ timeout: 15000 });
await page.waitForTimeout(800);
await shot('v2-1600-libsettings-access');
// member ⋮ menu
const menus = page.locator('[role="dialog"] button[aria-label*="действи"], [role="dialog"] button[aria-label*="меню"], [role="dialog"] button[aria-label*="управлени"]');
console.log('member menus:', await menus.count());
if (await menus.count()) {
  await menus.first().click();
  await page.waitForTimeout(500);
  await shot('v2-1600-member-menu');
}
await browser.close();
