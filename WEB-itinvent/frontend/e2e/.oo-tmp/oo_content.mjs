import { chromium } from '@playwright/test';
import { readFileSync } from 'fs';
const base = 'http://127.0.0.1:5174';
const b64 = readFileSync('e2e/.oo-tmp/marker.docx').toString('base64');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.goto(base + '/login');
await page.fill('input[type="text"], input[name="username"]', 'e2e_admin');
await page.fill('input[type="password"]', 'e2e-local-admin-pass');
await page.click('button[type="submit"]');
await page.waitForLoadState('load');
await page.waitForTimeout(2500);
const st = await page.evaluate(async (b64data) => {
  const bin = Uint8Array.from(atob(b64data), c => c.charCodeAt(0));
  const up = await fetch(`/api/v1/my-files?file_name=${encodeURIComponent('marker-accept.docx')}&file_size=${bin.length}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bin,
  });
  if (up.status !== 201) return { upload: up.status, text: (await up.text()).slice(0, 200) };
  const d = await up.json();
  const t0 = Date.now();
  for (let i = 0; i < 90; i++) {
    const v = await fetch(`/api/v1/my-files/${d.id}/office/view`);
    if (v.status === 200) return { upload: 201, fileId: d.id, ready: true, waitedMs: Date.now() - t0 };
    await new Promise(s => setTimeout(s, 2000));
  }
  return { upload: 201, fileId: d.id, ready: false };
}, b64);
console.log('upload', JSON.stringify(st));
await page.goto(base + '/my-files');
await page.waitForTimeout(4000);
const row = page.locator('text=marker-accept').first();
await row.click({ button: 'right' }).catch(async () => { await row.click(); });
await page.waitForTimeout(800);
await page.locator('text=/Просмотр|Предпросмотр/').first().click().catch(async () => { await page.locator('text=/Открыть/').first().click(); });
let found = false;
for (let i = 0; i < 24 && !found; i++) {
  await page.waitForTimeout(5000);
  for (const f of page.frames()) {
    if (!f.url().includes('10.103.0.11')) continue;
    try {
      const txt = await f.evaluate(() => document.body ? document.body.innerText : '');
      if (txt.includes('ACCEPTANCE MARKER') || txt.includes('marker-accept')) { found = txt; break; }
    } catch {}
  }
  if (!found) console.log(`t+${(i+1)*5}s waiting for DS render...`);
}
if (found) {
  console.log('IFRAME TEXT:', JSON.stringify(found.slice(0, 300)));
  await page.screenshot({ path: 'e2e/.oo-tmp/accept_render.png' });
  console.log('RESULT: DS_RENDER_OK');
} else {
  await page.screenshot({ path: 'e2e/.oo-tmp/accept_render_fail.png' });
  console.log('RESULT: NO_RENDER');
}
await browser.close();
