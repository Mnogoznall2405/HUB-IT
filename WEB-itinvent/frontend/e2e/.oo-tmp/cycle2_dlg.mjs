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
async function shot(n) { await page.waitForTimeout(800); await page.screenshot({ path: `${OUT}/${n}.png` }); console.log('shot', n); }

// gear settings button — aria-label has 'Настройки' or testid
const gear = page.locator('button:has(svg[data-testid="SettingsOutlinedIcon"]), button[aria-label*="Настройк"], button[aria-label*="настройк"]').first();
console.log('gear:', await gear.count());
await gear.click();
await page.waitForTimeout(1200);
await shot('v2-1600-libsettings-general');
const accessTab = page.locator('[role="tab"]:has-text("Доступ")').first();
console.log('access tab:', await accessTab.count());
if (await accessTab.count()) {
  await accessTab.click();
  await page.waitForTimeout(800);
  await shot('v2-1600-libsettings-access');
  // ⋮ menu on a member row
  const menus = page.locator('button:has(svg[data-testid="MoreVertIcon"]), button[aria-label*="действи"], button[aria-label*="меню"]');
  console.log('member menus:', await menus.count());
  if (await menus.count()) { await menus.first().click(); await page.waitForTimeout(500); await shot('v2-1600-member-menu'); }
}
await browser.close();
