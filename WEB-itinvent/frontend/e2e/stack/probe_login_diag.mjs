// Diagnose why the login form never renders: dump console errors, failed
// requests, visible testids and body text after a fixed wait.
import { chromium } from 'playwright';

const base = 'http://localhost:5174';
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
const page = await context.newPage();

const consoleErrors = [];
const pageErrors = [];
const failedReqs = [];
const responses = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300)); });
page.on('pageerror', (e) => pageErrors.push(e.message.slice(0, 300)));
page.on('requestfailed', (r) => failedReqs.push(`${r.url().slice(0, 120)} :: ${r.failure()?.errorText || '?'}`));
page.on('response', (r) => { if (r.url().includes('/api/')) responses.push(`${r.status()} ${r.url().replace(base, '').slice(0, 110)}`); });

await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(9000);

const formVisible = await page.getByTestId('password-auth-form').isVisible().catch(() => false);
console.log('password-auth-form visible:', formVisible);
const testids = await page.locator('[data-testid]').evaluateAll((els) => els.map((e) => e.dataset.testid).slice(0, 40)).catch(() => []);
console.log('testids present:', JSON.stringify(testids));
const bodyText = await page.locator('body').innerText().catch(() => '');
console.log('body text:', bodyText.replace(/\s+/g, ' ').slice(0, 400));
console.log('api responses:', JSON.stringify(responses.slice(0, 20), null, 1));
console.log('failed requests:', JSON.stringify(failedReqs.slice(0, 10), null, 1));
console.log('console errors:', JSON.stringify(consoleErrors.slice(0, 8), null, 1));
console.log('page errors:', JSON.stringify(pageErrors.slice(0, 8), null, 1));
await browser.close();
