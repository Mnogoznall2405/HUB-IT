import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:5174';
const OUT = 'C:/Project/HUB-IT-main/documentation/technical/assets/files-ui-redesign';
const LIB_ID = '835d7b262b8b4fbba1705ac98d763360';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors = [];

async function login(p) {
  await p.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('input', { timeout: 20000 });
  await p.locator('input').first().fill('e2e_admin');
  await p.locator('input[type="password"]').first().fill('e2e-local-admin-pass');
  await p.locator('button[type="submit"], button:has-text("Войти")').first().click();
  await p.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });
}
async function openMyFiles(p) {
  await p.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('[data-testid="my-files-create-button"], text=Мой диск', { timeout: 20000 }).catch(() => {});
  await p.waitForSelector('[data-testid^="my-files-folder-"], [data-testid^="my-files-file-"], [data-testid^="my-files-card-"]', { timeout: 20000 }).catch(() => {});
  await p.waitForTimeout(1200);
}

const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + String(e).slice(0, 160)));
await login(page);

// === 1. Missing widths incl. 1920 and intermediates ===
for (const [w, h] of [[1920, 1000], [1440, 900], [1280, 800], [840, 900], [600, 900], [480, 840]]) {
  await page.setViewportSize({ width: w, height: h });
  await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid^="my-files-folder-"], [data-testid^="my-files-card-"]', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1400);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  console.log(`width ${w}: h-overflow=${overflow}px`);
  await page.screenshot({ path: `${OUT}/v2-${w}.png` });
}
// re-check previously captured widths for overflow too
for (const [w, h] of [[1366, 768], [1024, 768], [768, 1024], [390, 844], [320, 700]]) {
  await page.setViewportSize({ width: w, height: h });
  await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid^="my-files-folder-"], [data-testid^="my-files-card-"]', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1400);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  console.log(`width ${w}: h-overflow=${overflow}px`);
}

// === 2. Zoom emulation: physical 1440x900 at Z => CSS viewport 1440/Z, dsf=Z ===
for (const z of [1.25, 1.5, 2.0]) {
  const c2 = await browser.newContext({ viewport: { width: Math.round(1440 / z), height: Math.round(900 / z) }, deviceScaleFactor: z });
  const p2 = await c2.newPage();
  p2.on('console', (m) => { if (m.type() === 'error') errors.push(`zoom${z}: ` + m.text().slice(0, 120)); });
  await login(p2);
  await p2.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  await p2.waitForSelector('[data-testid^="my-files-folder-"], [data-testid^="my-files-card-"]', { timeout: 20000 }).catch(() => {});
  await p2.waitForTimeout(1500);
  const metrics = await p2.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  console.log(`zoom ${z * 100}%: cssViewport=${metrics.cw} scrollWidth=${metrics.sw} overflow=${metrics.sw > metrics.cw}`);
  await p2.screenshot({ path: `${OUT}/v2-zoom${z * 100}.png` });
  await c2.close();
}

// === 3. Create-library dialog ===
await page.setViewportSize({ width: 1600, height: 900 });
await openMyFiles(page);
const addLib = page.locator('[data-testid="my-files-library-add"]');
console.log('library-add button:', await addLib.count());
if (await addLib.count()) {
  await addLib.first().click();
  await page.waitForSelector('[role="dialog"]', { timeout: 10000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/v2-1600-libcreate.png` });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
}

// === 4. Library access tab: member menu, role change, removal ===
await page.goto(`${BASE}/my-files?library=${LIB_ID}`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
const settingsBtn = page.locator('button[aria-label*="Настройк"], [data-testid*="library-settings"]').first();
await settingsBtn.click({ timeout: 15000 });
await page.waitForSelector('[role="dialog"]', { timeout: 10000 });
await page.getByRole('tab', { name: 'Доступ' }).click({ timeout: 15000 });
await page.waitForTimeout(1000);
const memberMenus = page.locator('[role="dialog"] [data-testid^="my-files-library-member-menu-"]');
const mc = await memberMenus.count();
console.log('member menus found:', mc);
if (mc > 0) {
  // open menu of LAST member (individual user), screenshot
  await memberMenus.nth(mc - 1).click();
  await page.waitForSelector('[role="menu"], [role="listbox"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/v2-1600-member-menu.png` });
  // change role: pick a menu item with another role
  const roleItem = page.locator('[role="menu"] [role="menuitem"], [role="menu"] li').filter({ hasText: 'Редактирование' }).first();
  if (await roleItem.count()) {
    await roleItem.click();
    await page.waitForTimeout(800);
    console.log('role changed via menu');
    await page.screenshot({ path: `${OUT}/v2-1600-member-role-changed.png` });
  } else {
    console.log('role items:', await page.locator('[role="menu"] [role="menuitem"], [role="menu"] li').allTextContents());
    await page.keyboard.press('Escape');
  }
  // removal flow: open first member menu → delete item (but cancel if it's the only manage)
  if (mc > 1) {
    await memberMenus.nth(0).click();
    await page.waitForSelector('[role="menu"]', { timeout: 8000 }).catch(() => {});
    const del = page.locator('[role="menu"] [role="menuitem"], [role="menu"] li').filter({ hasText: /Удалить|убрать/i }).first();
    if (await del.count()) {
      await del.click();
      await page.waitForTimeout(800);
      await page.screenshot({ path: `${OUT}/v2-1600-member-removed.png` });
      console.log('member removed via menu');
    } else {
      console.log('menu items:', await page.locator('[role="menu"] [role="menuitem"], [role="menu"] li').allTextContents());
    }
  }
}
console.log('CONSOLE ERRORS:', errors.filter(e => !e.includes('401') && !e.includes('hubit:')));
await browser.close();
