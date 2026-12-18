import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:5174';
const OUT = 'C:/Project/HUB-IT-main/documentation/technical/assets/files-ui-redesign';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + String(e).slice(0, 160)));
await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.locator('input').first().fill('e2e_admin');
await page.locator('input[type="password"]').first().fill('e2e-local-admin-pass');
await page.locator('button[type="submit"], button:has-text("Войти")').first().click();
await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });
await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('text=Мой диск', { timeout: 20000 }).catch(() => {});
await page.waitForTimeout(1500);
async function shot(n) { await page.waitForTimeout(900); await page.screenshot({ path: `${OUT}/${n}.png` }); console.log('shot', n); }

// library in sidebar — any role
const lib = page.locator('text=/Общая папка отдела/').first();
console.log('lib found:', await lib.count());
if (await lib.count()) {
  await lib.click();
  await page.waitForTimeout(1500);
  await shot('v2-1600-library');
  // settings gear in toolbar
  const gear = page.locator('button[aria-label*="астройк"], button[aria-label*="Настройк"], button:has(svg)').filter({ has: page.locator('xpath=..') }).last();
  const gearBtn = page.locator('[data-testid*="settings"], button[aria-label*="общей папки"], button[aria-label*="Общей папки"]').first();
  const cands = [gearBtn, page.locator('button[aria-label="Настройки общей папки"]').first()];
  for (const c of cands) {
    if (await c.count()) { await c.click(); break; }
  }
  await page.waitForTimeout(1000);
  // screenshot whatever opened (dialog or nothing)
  await shot('v2-1600-libsettings-general');
  const accessTab = page.locator('[role="tab"]:has-text("Доступ"), button:has-text("Доступ")').first();
  if (await accessTab.count()) { await accessTab.click(); await shot('v2-1600-libsettings-access'); }
  // member menu interaction
  const memberMenu = page.locator('button[aria-label*="меню"], button[aria-label*="действи"]').last();
  if (await memberMenu.count()) { await memberMenu.click(); await shot('v2-1600-member-menu'); await page.keyboard.press('Escape'); }
}
console.log('ERRORS:', errors);
await browser.close();
