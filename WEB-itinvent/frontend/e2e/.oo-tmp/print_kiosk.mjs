import { chromium } from '@playwright/test';
import fs from 'node:fs';
const pdf = fs.readFileSync('C:/Project/HUB-IT-main/.codex_tmp/prt-a4x3.pdf').toString('base64');
const browser = await chromium.launch({
  headless: false,
  channel: 'chrome',
  args: ['--kiosk-printing'],
});
const page = await browser.newPage();
await page.goto('about:blank');
const url = await page.evaluate((b64) => {
  const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
}, pdf);
await page.goto(url, { waitUntil: 'load' });
await page.waitForTimeout(2500);
console.log('doc type:', await page.evaluate(() => document.contentType));
await page.evaluate(() => window.print());
console.log('print() dispatched — kiosk printing to default printer');
await page.waitForTimeout(20000);
console.log('done');
await browser.close();
