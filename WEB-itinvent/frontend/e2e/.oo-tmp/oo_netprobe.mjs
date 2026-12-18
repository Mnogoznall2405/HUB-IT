import { chromium } from '@playwright/test';
(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  page.on('response', r => { if (r.status() >= 400) console.log('ERR', r.status(), r.url()); });
  page.on('requestfailed', r => console.log('FAIL', r.url(), r.failure() && r.failure().errorText));
  page.on('request', r => { const u = r.url(); if (u.includes('socket.io') || u.includes('/10.0.0')) console.log('REQ', r.method(), u.slice(0, 160)); });
  await page.goto('http://127.0.0.1:5174/login');
  await page.fill('input[type="text"], input[name="username"]', 'e2e_admin');
  await page.fill('input[type="password"]', 'e2e-local-admin-pass');
  await page.click('button[type="submit"]');
  await page.waitForLoadState('load');
  await page.waitForTimeout(3000);
  const st = await page.evaluate(async () => {
    const r = await fetch('/api/v1/my-files/office/new', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'docx', name: 'netprobe' }) });
    const d = await r.json();
    return { status: r.status, fileId: d.file_id };
  });
  console.log('file', JSON.stringify(st));
  await page.goto('http://127.0.0.1:5174/my-files');
  await page.waitForTimeout(4000);
  const row = page.locator('text=netprobe').first();
  await row.click({ button: 'right' }).catch(async () => { await row.click(); });
  await page.waitForTimeout(800);
  const view = page.locator('text=/Просмотр|Предпросмотр|Открыть/').first();
  await view.click().catch(e => console.log('menu click fail', String(e).slice(0, 120)));
  await page.waitForTimeout(25000);
  await browser.close();
})();
