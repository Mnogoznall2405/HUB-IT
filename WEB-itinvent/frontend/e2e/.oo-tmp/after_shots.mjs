import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:5174';
const OUT = 'C:/Project/HUB-IT-main/.codex_tmp/after';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
await page.locator('input').first().fill('e2e_admin');
await page.locator('input[type="password"]').first().fill('e2e-local-admin-pass');
await page.locator('button[type="submit"], button:has-text("Войти")').first().click();
await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });
console.log('logged in');

async function shot(name) {
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${OUT}/${name}.png` });
  console.log('shot', name);
}

// desktop
await page.setViewportSize({ width: 1600, height: 900 });
await page.goto(`${BASE}/my-files`, { waitUntil: 'networkidle' });
await shot('after-1600');
// into a folder if exists
const folder = page.locator('[data-testid^="my-files-folder-"], [role="row"]:has-text("папк"), div:has-text("Документы")').first();
const folderCell = page.locator('text=/Документы|Папка|архив/i').first();
if (await folderCell.count()) { await folderCell.dblclick().catch(()=>{}); await shot('after-folder'); }
// details panel toggle
const detBtn = page.locator('[data-testid="my-files-details-toggle"], button[aria-label*="Сведени"], button[aria-label*="сведени"]').first();
if (await detBtn.count()) { await detBtn.click(); await shot('after-details'); }
// 1024 — drawer
await page.setViewportSize({ width: 1024, height: 768 });
await page.goto(`${BASE}/my-files`, { waitUntil: 'networkidle' });
await shot('after-1024');
const burger = page.locator('[data-testid="my-files-nav-toggle"], button[aria-label*="навигац"], button[aria-label*="Навигац"]').first();
if (await burger.count()) { await burger.click(); await shot('after-1024-drawer'); await page.keyboard.press('Escape'); }
// 390
await page.setViewportSize({ width: 390, height: 844 });
await page.goto(`${BASE}/my-files`, { waitUntil: 'networkidle' });
await shot('after-390');
if (await burger.count()) { await burger.click(); await shot('after-390-drawer'); }
console.log('CONSOLE ERRORS:', errors.filter(e => !e.includes('401') && !e.includes('hubit:')));
await browser.close();
