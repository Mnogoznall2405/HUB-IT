import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:5174';
const OUT = 'C:/Project/HUB-IT-main/documentation/technical/assets/files-ui-redesign';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + String(e).slice(0, 160)));

await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.locator('input').first().fill('e2e_admin');
await page.locator('input[type="password"]').first().fill('e2e-local-admin-pass');
await page.locator('button[type="submit"], button:has-text("Войти")').first().click();
await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });

async function shot(name) {
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/${name}.png` });
  console.log('shot', name);
}
async function myfiles(w, h) {
  await page.setViewportSize({ width: w, height: h });
  await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('text=Мой диск', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1500);
}

// === A. Populated list, 1600 ===
await myfiles(1600, 900);
const rows = await page.locator('[role="row"], [data-testid^="my-files-file-"], [data-testid^="my-files-folder-"]').count();
console.log('root rows:', rows);
await shot('v2-1600-list');

// click a file name → preview opens (verified), then Escape
const row = page.locator('text=Отчёт за ноябрь.txt').first();
if (await row.count()) { await row.click(); await page.waitForTimeout(1500); await shot('v2-1600-preview'); await page.keyboard.press('Escape'); await page.waitForTimeout(500); await page.keyboard.press('Escape'); }
// select a file via checkbox → details panel
const cb = page.locator('input[type="checkbox"]').nth(1);
if (await cb.count()) await cb.check();
const det = page.locator('[data-testid="my-files-details-toggle"], button[aria-label*="Сведени"]').first();
if (await det.count()) { await det.click(); await shot('v2-1600-details'); }

// grid view
const gridBtn = page.locator('[data-testid="my-files-view-grid"], button[aria-label*="сетк"], button[aria-label*="Сетк"]').first();
if (await gridBtn.count()) { await gridBtn.click(); await shot('v2-1600-grid'); }
const listBtn = page.locator('[data-testid="my-files-view-list"]').first();
if (await listBtn.count()) await listBtn.click();

// context menu on a file row
const rowAny = page.locator('text=Договор поставки №42.docx').first();
if (await rowAny.count()) { await rowAny.click({ button: 'right' }); await shot('v2-1600-ctxmenu'); await page.keyboard.press('Escape'); }

// collapsed sidebar rail
const collapseBtn = page.locator('button[aria-label*="Свернуть"], button[aria-label*="свернуть"], [data-testid="my-files-nav-collapse"]').first();
if (await collapseBtn.count()) { await collapseBtn.click(); await shot('v2-1600-rail'); await collapseBtn.click().catch(()=>{}); }

// multi-select → bulk bar
const cbs = page.locator('input[type="checkbox"]');
if (await cbs.count() > 2) { await cbs.nth(1).check(); await cbs.nth(2).check(); await shot('v2-1600-bulk'); await cbs.nth(1).uncheck(); await cbs.nth(2).uncheck(); }

// === B. Folder navigation ===
const folder = page.locator('text=Договоры и отчёты 2026').first();
if (await folder.count()) { await folder.dblclick(); await page.waitForTimeout(1000); await shot('v2-1600-folder'); await page.goto(`${BASE}/my-files`, { waitUntil: 'networkidle' }); }

// === C. Library dialog ===
await myfiles(1600, 900);
const lib = page.locator('text=Общая папка отдела ИТ').first();
if (await lib.count()) {
  await lib.click(); await page.waitForTimeout(1200); await shot('v2-1600-library');
  const settings = page.locator('button[aria-label*="Настройки"], button[aria-label*="настройк"], [data-testid*="library-settings"]').first();
  if (await settings.count()) { await settings.click(); await page.waitForTimeout(800); await shot('v2-1600-libsettings-general');
    const accessTab = page.locator('[role="tab"]:has-text("Доступ")').first();
    if (await accessTab.count()) { await accessTab.click(); await shot('v2-1600-libsettings-access'); }
    await page.keyboard.press('Escape'); }
}

// === D. Widths ===
for (const [w, h] of [[1366,768],[1024,768],[768,1024],[390,844],[320,700]]) {
  await myfiles(w, h); await shot(`v2-${w}`);
}
// drawers
await myfiles(390, 844);
const burger = page.locator('[data-testid="my-files-nav-toggle"], button[aria-label*="Навигац"], button[aria-label*="навигац"]').first();
if (await burger.count()) { await burger.click(); await shot('v2-390-drawer'); await page.keyboard.press('Escape'); }

// === E. Zoom 150/200 at 1440 ===
for (const z of [1.5, 2.0]) {
  const c2 = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: z });
  const p2 = await c2.newPage();
  await p2.goto(`${BASE}/login`, { waitUntil: 'networkidle' }).catch(()=>{});
  // cookies persist only per-context; re-login
  await p2.locator('input').first().fill('e2e_admin');
  await p2.locator('input[type="password"]').first().fill('e2e-local-admin-pass');
  await p2.locator('button[type="submit"], button:has-text("Войти")').first().click();
  await p2.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });
  await p2.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  await p2.waitForTimeout(1200);
  const scrollW = await p2.evaluate(() => document.documentElement.scrollWidth);
  console.log(`zoom ${z}: scrollWidth=${scrollW} (viewport 1440) overflow=${scrollW > 1440}`);
  await p2.screenshot({ path: `${OUT}/v2-zoom${z * 100}.png` });
  await c2.close();
}

console.log('CONSOLE ERRORS:', errors.filter(e => !e.includes('401') && !e.includes('hubit:')));
await browser.close();
