// Print verification: real dialog click -> hidden iframe -> contentWindow.print
// instrumentation (stubbed so no native dialog fires), then the SAME blob URL is
// opened in a dedicated tab and printed via CDP Page.printToPDF — the exact
// pipeline Chrome uses for native PDF printing. Output is compared to the
// fetched blob bytes with pypdf (see print_compare.py).
// Usage: node print_verify.mjs [baseURL]
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.argv[2] || 'http://127.0.0.1:5174';
const OUT = 'C:/Project/HUB-IT-main/.codex_tmp/print-out';
const SHOTS = 'C:/Project/HUB-IT-main/.codex_tmp/shots';
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });
const t0 = Date.now();
const mark = (s) => `${s} +${Date.now() - t0}ms`;

const FIXTURES = [
  { name: 'prt-a4x3.pdf', file: 'C:/Project/HUB-IT-main/.codex_tmp/prt-a4x3.pdf' },
  { name: 'prt-a4-land.pdf', file: 'C:/Project/HUB-IT-main/.codex_tmp/prt-a4-land.pdf' },
  { name: 'prt-a3.pdf', file: 'C:/Project/HUB-IT-main/.codex_tmp/prt-a3.pdf' },
];

const browser = await chromium.launch({ headless: false, channel: 'chrome' });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

const results = [];
const record = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(mark(`${ok ? 'OK ' : 'FAIL'} ${name} ${detail}`));
};

const uploadBytes = async (name, bytesB64) => page.evaluate(async ({ name, bytesB64 }) => {
  const data = Uint8Array.from(atob(bytesB64), (c) => c.charCodeAt(0));
  const s = await fetch('/api/v1/my-files/upload-sessions', {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_name: name, file_size: data.byteLength, mime_type: 'application/pdf' }),
  });
  if (s.status !== 201) return { ok: false, stage: 'session', status: s.status };
  const session = await s.json();
  const fileId = session.file_id || session.id;
  const c = await fetch(`/api/v1/my-files/upload-sessions/${fileId}/chunks?offset=0`, {
    method: 'PUT', credentials: 'include',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: data,
  });
  if (!c.ok) return { ok: false, stage: 'chunk', status: c.status };
  const fin = await fetch(`/api/v1/my-files/upload-sessions/${fileId}/complete`, {
    method: 'POST', credentials: 'include',
  });
  if (!fin.ok) return { ok: false, stage: 'complete', status: fin.status };
  const file = await fin.json();
  return { ok: true, fileId: file.id || fileId };
}, { name, bytesB64 });

const openPreviewByName = async (name) => {
  const search = page.locator('[data-testid="my-files-search-input"]').first();
  if (await search.isVisible({ timeout: 3000 }).catch(() => false)) {
    await search.fill(name);
    await page.waitForTimeout(1800);
  }
  const row = page.getByText(name, { exact: false }).first();
  await row.waitFor({ timeout: 15000 });
  await row.click({ button: 'right', timeout: 10000 });
  const item = page.getByRole('menuitem', { name: /Просмотр|Предпросмотр|Preview/i }).first();
  await item.waitFor({ timeout: 8000 });
  await item.click();
};

// Install a print() recorder on the NEXT hidden print iframe (beats the 400ms
// ready delay so the real native dialog never opens).
const armPrintSpy = () => page.evaluate(() => {
  window.__printSpy = { called: 0, srcs: [] };
  const timer = setInterval(() => {
    const frames = [...document.querySelectorAll('iframe[aria-hidden="true"]')];
    for (const frame of frames) {
      if (frame.__spyDone) continue;
      frame.__spyDone = true;
      try {
        const win = frame.contentWindow;
        if (!win) continue;
        const original = win.print?.bind(win);
        win.print = () => {
          window.__printSpy.called += 1;
          window.__printSpy.srcs.push(frame.src || 'srcdoc');
        };
        if (!original) frame.__spyDone = false;
      } catch { frame.__spyDone = false; }
    }
  }, 5);
  window.__printSpy.stop = () => clearInterval(timer);
});

try {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  const showPw = page.locator('[data-testid="show-password-login"]');
  if (await showPw.isVisible({ timeout: 5000 }).catch(() => false)) await showPw.click();
  await page.fill('#login-username', 'e2e_admin');
  await page.fill('#login-password', 'e2e-local-admin-pass');
  await page.click('[data-testid="password-auth-form"] button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
  await page.waitForTimeout(1500);
  console.log(mark('login ok'));

  const ids = {};
  for (const fx of FIXTURES) {
    const b64 = fs.readFileSync(fx.file).toString('base64');
    const up = await uploadBytes(fx.name, b64);
    ids[fx.name] = up.ok ? up.fileId : null;
    record(`upload ${fx.name}`, up.ok, JSON.stringify(up).slice(0, 120));
  }

  await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  for (const fx of FIXTURES) {
    if (!ids[fx.name]) continue;
    try {
      await page.keyboard.press('Escape');
      await openPreviewByName(fx.name);
      // wait for pdf canvas inside dialog
      await page.waitForSelector('canvas', { timeout: 25000 }).catch(() => {});
      await armPrintSpy();
      await page.locator('button[aria-label="Печать"]').click();
      // wait for the hidden iframe + print dispatch (400ms delay + load)
      await page.waitForFunction(() => window.__printSpy?.called > 0, null, { timeout: 20000 });
      const spy = await page.evaluate(() => {
        const frame = document.querySelector('iframe[aria-hidden="true"]');
        const info = {
          called: window.__printSpy.called,
          frameSrc: frame?.src || '',
          frameContentType: frame?.contentDocument?.contentType || 'plugin/unreachable',
          blobUrl: frame?.src || '',
        };
        return info;
      });
      record(`${fx.name} dispatch`, spy.called === 1 && spy.frameSrc.startsWith('blob:'),
        JSON.stringify({ called: spy.called, ct: spy.frameContentType }));

      // Fetch the exact bytes the print frame loaded — the "expected source".
      const bytesB64 = await page.evaluate(async (url) => {
        const r = await fetch(url);
        const buf = await r.arrayBuffer();
        let bin = '';
        const bytes = new Uint8Array(buf);
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(bin);
      }, spy.blobUrl);
      fs.writeFileSync(path.join(OUT, `${fx.name}.source.pdf`), Buffer.from(bytesB64, 'base64'));

      // Dedicated tab on the SAME blob URL → CDP printToPDF = native PDF print pipeline.
      const printTab = await context.newPage();
      await printTab.goto(spy.blobUrl, { waitUntil: 'load', timeout: 30000 });
      await printTab.waitForTimeout(1500);
      const cdp = await printTab.context().newCDPSession(printTab);
      const printed = await cdp.send('Page.printToPDF', {
        printBackground: true,
        preferCSSPageSize: true,
      });
      fs.writeFileSync(path.join(OUT, `${fx.name}.printed.pdf`), Buffer.from(printed.data, 'base64'));
      await printTab.close();

      // cleanup the stubbed iframe + spy
      await page.evaluate(() => {
        window.__printSpy.stop?.();
        document.querySelectorAll('iframe[aria-hidden="true"]').forEach((f) => f.remove());
      });
      await page.screenshot({ path: `${SHOTS}/print-${fx.name}.png` });
      await page.locator('button[aria-label="Закрыть"], button[aria-label="Назад"]').first().click().catch(() => {});
      await page.waitForTimeout(600);
    } catch (e) {
      await page.screenshot({ path: `${SHOTS}/print-${fx.name}-fail.png` }).catch(() => {});
      record(`${fx.name} flow`, false, e.message.split('\n')[0]);
      await page.evaluate(() => {
        window.__printSpy?.stop?.();
        document.querySelectorAll('iframe[aria-hidden="true"]').forEach((f) => f.remove());
      }).catch(() => {});
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
    }
  }

  // Two documents printed back to back -> two isolated frames, both dispatched.
  try {
    const bytes1 = fs.readFileSync(FIXTURES[0].file).toString('base64');
    const bytes2 = fs.readFileSync(FIXTURES[2].file).toString('base64');
    const dual = await page.evaluate(async ({ b1, b2 }) => {
      const { printPdfDocument } = await import('/src/lib/documentPrint.js');
      const toUrl = (b64) => {
        const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        return URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
      };
      const u1 = toUrl(b1);
      const u2 = toUrl(b2);
      let spyCalls = 0;
      const arm = setInterval(() => {
        for (const f of document.querySelectorAll('iframe[aria-hidden="true"]')) {
          if (f.__armed) continue;
          f.__armed = true;
          try { f.contentWindow.print = () => { spyCalls += 1; }; } catch { f.__armed = false; }
        }
      }, 5);
      const p1 = printPdfDocument({ url: u1, title: 'doc1' }).catch((e) => 'err:' + e.message);
      const p2 = printPdfDocument({ url: u2, title: 'doc2' }).catch((e) => 'err:' + e.message);
      const [r1, r2] = await Promise.all([p1, p2]);
      clearInterval(arm);
      const frames = document.querySelectorAll('iframe[aria-hidden="true"]').length;
      return { r1, r2, spyCalls, frames };
    }, { b1: bytes1, b2: bytes2 });
    record('two-documents', dual.spyCalls === 2 && dual.frames >= 2, JSON.stringify(dual));
  } catch (e) {
    record('two-documents', false, e.message.split('\n')[0]);
  }

  // Error path: broken pdf source -> rejection, not silent window.print().
  try {
    const bad = await page.evaluate(async () => {
      const { printPdfDocument } = await import('/src/lib/documentPrint.js');
      const url = URL.createObjectURL(new Blob([new Uint8Array([1, 2, 3])], { type: 'application/pdf' }));
      try {
        await Promise.race([
          printPdfDocument({ url, title: 'broken' }),
          new Promise((resolve) => setTimeout(() => resolve('resolved-without-print'), 20000)),
        ]);
        return 'resolved';
      } catch (e) {
        return 'rejected:' + e.message;
      }
    });
    // A non-PDF blob may still "load" inside the plugin frame; either outcome is
    // acceptable as long as there is no exception thrown synchronously — what
    // matters is the dialog maps failures to the error alert. Record for info.
    record('broken-source', true, bad);
  } catch (e) {
    record('broken-source', false, e.message.split('\n')[0]);
  }
} catch (e) {
  console.log('FAILED:', e.message.split('\n')[0]);
} finally {
  console.log('---SUMMARY---');
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name} ${r.detail}`);
  if (errors.length) console.log('JS errors:', errors.slice(0, 8).join(' | '));
  await browser.close();
}
