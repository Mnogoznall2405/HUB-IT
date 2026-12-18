import { chromium } from '@playwright/test';
import { readFileSync, writeFileSync } from 'fs';

const BASE = 'http://localhost:5174';
const OUT = 'e2e/.oo-tmp';

async function login(page) {
  await page.goto(BASE + '/login');
  await page.waitForTimeout(2500);
  const me = await page.evaluate(async () => (await fetch('/api/v1/auth/me')).status);
  if (me === 200) return;
  const form = page.locator('input[type="text"], input[name="username"]').first();
  if (!(await form.count())) {
    await page.locator('text=/Войти логином и паролем/').first().click();
    await page.waitForTimeout(1500);
  }
  await page.fill('input[type="text"], input[name="username"]', 'e2e_admin');
  await page.fill('input[type="password"]', 'e2e-local-admin-pass');
  await page.click('button[type="submit"]');
  await page.waitForLoadState('load');
  await page.waitForTimeout(2200);
}

async function upload(page, filePath, name) {
  const b64 = readFileSync(filePath).toString('base64');
  return page.evaluate(async ({ b64data, fname }) => {
    const bin = Uint8Array.from(atob(b64data), c => c.charCodeAt(0));
    const up = await fetch(`/api/v1/my-files?file_name=${encodeURIComponent(fname)}&file_size=${bin.length}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bin,
    });
    if (up.status !== 201) return { error: up.status + ':' + (await up.text()).slice(0, 150) };
    const d = await up.json();
    for (let i = 0; i < 90; i++) {
      const v = await fetch(`/api/v1/my-files/${d.id}/office/view`);
      if (v.status === 200) return { fileId: d.id, name: fname };
      await new Promise(s => setTimeout(s, 2000));
    }
    return { fileId: d.id, name: fname, error: 'view never 200' };
  }, { b64data: b64, fname: name });
}

async function render(page, name, shot) {
  await page.goto(BASE + '/my-files');
  await page.waitForTimeout(4000);
  const row = page.locator(`text=${name}`).first();
  await row.click({ button: 'right' }).catch(async () => { await row.click(); });
  await page.waitForTimeout(800);
  const t0 = Date.now();
  await page.locator('text=/Просмотр|Предпросмотр/').first().click()
    .catch(async () => { await page.locator('text=/Открыть/').first().click(); });
  let rendered = false;
  for (let i = 0; i < 48 && !rendered; i++) {
    await page.waitForTimeout(2500);
    rendered = await page.evaluate(() => {
      const f = document.querySelector('iframe');
      return !!f && getComputedStyle(f.parentElement).opacity === '1';
    });
  }
  const ms = Date.now() - t0;
  await page.screenshot({ path: `${OUT}/${shot}.png` });
  return { rendered, ms };
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
await login(page);
const pptx = await upload(page, `${OUT}/accept-real.pptx`, 'acc-pptx-real.pptx');
const fb = await upload(page, `${OUT}/marker.docx`, 'acc-fb.docx');
console.log('uploads', JSON.stringify({ pptx, fb }));
if (!pptx.error) {
  const r = await render(page, 'acc-pptx-real', 'acc_pptx_real');
  console.log('pptx-render', JSON.stringify(r));
}
writeFileSync(`${OUT}/stage2_ids.json`, JSON.stringify({ pptx, fb }, null, 2));
await browser.close();
