import { chromium } from '@playwright/test';
import fs from 'node:fs';
const pdf = fs.readFileSync('C:/Project/HUB-IT-main/.codex_tmp/prt-a4x3.pdf').toString('base64');
const browser = await chromium.launch({ headless: false, channel: 'chrome' });
const page = await browser.newPage();
await page.goto('about:blank');
const url = await page.evaluate((b64) => {
  const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
}, pdf);
await page.goto(url, { waitUntil: 'load' });
await page.waitForTimeout(2500);
console.log('doc type:', await page.evaluate(() => document.contentType));
// Call print on the TOP-LEVEL PDF document — this should open the preview.
await page.evaluate(() => { window.__t = Date.now(); window.print(); });
console.log('print() returned');
await page.waitForTimeout(12000);
console.log('done');
await browser.close();
