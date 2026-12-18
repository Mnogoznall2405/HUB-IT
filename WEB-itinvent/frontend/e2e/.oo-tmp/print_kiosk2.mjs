import { chromium } from '@playwright/test';
import fs from 'node:fs';
const fixture = process.env.PRT_FIXTURE || 'C:/Project/HUB-IT-main/.codex_tmp/prt-a4x3.pdf';
const pdf = fs.readFileSync(fixture).toString('base64');
const browser = await chromium.launch({ headless: false, channel: 'chrome' });
const page = await browser.newPage();
await page.goto('about:blank');
const url = await page.evaluate((b64) => {
  const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
}, pdf);
await page.goto(url, { waitUntil: 'load' });
await page.waitForTimeout(3000);
await page.evaluate(() => { document.title = 'PRTTEST ' + document.title; });
console.log('doc type:', await page.evaluate(() => document.contentType), 'ready for print');
await page.waitForTimeout(120000);
await browser.close();
