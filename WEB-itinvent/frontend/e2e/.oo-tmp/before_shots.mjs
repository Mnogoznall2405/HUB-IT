import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:5174';
const OUT = 'C:/Project/HUB-IT-main/.codex_tmp/before';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE:', m.text().slice(0, 200)); });
await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
const userField = page.locator('input').first();
await userField.fill('e2e_admin');
await page.locator('input[type="password"]').first().fill('e2e-local-admin-pass');
await page.locator('button[type="submit"], button:has-text("Войти")').first().click();
await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });
console.log('logged in:', page.url());

const shots = [
  ['/my-files', 'myfiles-1600', 1600, 900],
  ['/my-files', 'myfiles-1440', 1440, 900],
  ['/my-files', 'myfiles-1024', 1024, 768],
  ['/my-files', 'myfiles-768', 768, 1024],
  ['/my-files', 'myfiles-390', 390, 844],
];
for (const [path, name, w, h] of shots) {
  await page.setViewportSize({ width: w, height: h });
  await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
  console.log('shot', name);
}
await browser.close();
