// Native text/Markdown/CSV preview acceptance: real browser vs local stack.
// Usage: node native_accept.mjs [baseURL]
import { chromium } from '@playwright/test';

const BASE = process.argv[2] || 'http://127.0.0.1:5174';
const SHOTS = 'C:/Project/HUB-IT-main/.codex_tmp/shots';
const t0 = Date.now();
const mark = (s) => `${s} +${Date.now() - t0}ms`;

// cp1251 encoding for "Привет cp1251 — проверка"
const CP1251 = 'Привет cp1251 — проверка кириллицы'.split('').map((ch) => {
  const map = { '—': 0x97, 'Ё': 0xA8, 'ё': 0xB8 };
  if (map[ch] !== undefined) return map[ch];
  const code = ch.codePointAt(0);
  if (code < 128) return code;
  if (code >= 0x410 && code <= 0x42f) return code - 0x410 + 0xc0; // А-Я а-п
  if (code >= 0x430 && code <= 0x44f) return code - 0x430 + 0xe0; // wait: а-п is 0x430-0x44f -> e0-ff
  return 0x3f;
});
const cp1251Bytes = Uint8Array.from(CP1251);

const FIXTURES = [
  {
    name: 'acc-view.md',
    mime: 'text/markdown',
    content: [
      '# Приёмочный документ',
      '',
      '## Раздел первый',
      '',
      'Текст с **жирным** и ~~зачёркнутым~~.',
      '',
      '- [x] готово',
      '- [ ] не готово',
      '',
      '> Цитата важного замечания.',
      '',
      '## Таблица',
      '',
      '| Колонка | Значение |',
      '|---------|----------|',
      '| Альфа   | 1        |',
      '| Бета    | 2        |',
      '',
      '## Код',
      '',
      '```python',
      'def hello():',
      '    print("мир")',
      '```',
      '',
      '[ссылка](https://example.com) и [плохая](javascript:alert(1))',
    ].join('\n'),
    expect: 'markdown',
  },
  {
    name: 'acc-view.txt',
    mime: 'text/plain',
    content: 'Строка первая\nВторая строка с русским текстом\nТретья строка 12345',
    expect: 'text',
  },
  {
    name: 'acc-1251.txt',
    mime: 'text/plain',
    bytes: cp1251Bytes,
    expect: 'text',
    expectEncoding: 'Windows-1251',
    expectText: 'Привет cp1251',
  },
  {
    name: 'acc-view.csv',
    mime: 'text/csv',
    content: 'Колонка;Значение;Комментарий\nАльфа;1;первый\nБета;2;второй',
    expect: 'csv',
    expectText: 'Альфа',
  },
  {
    name: 'acc-view.json',
    mime: 'application/json',
    content: JSON.stringify({ name: 'тест', items: [1, 2, { nested: true }] }, null, 2),
    expect: 'text',
  },
  {
    name: 'acc-bad.json',
    mime: 'application/json',
    content: '{"a": 1, "b": broken,}',
    expect: 'text',
    expectAlert: 'JSON повреждён',
  },
  {
    name: 'acc-view.log',
    mime: 'text/plain',
    content: Array.from({ length: 40 }, (_, i) => `2024-01-01 10:${String(i).padStart(2, '0')}:00 INFO log line ${i}`).join('\n')
      + '\n' + 'X'.repeat(5000),
    expect: 'text',
  },
  {
    name: 'acc-view.ini',
    mime: 'text/plain',
    content: '[section]\nkey=value\nother=123',
    expect: 'text',
  },
  {
    name: 'acc-big.txt',
    mime: 'text/plain',
    content: 'A'.repeat(9 * 1024 * 1024),
    expect: 'text',
    expectTruncated: true,
  },
];

const browser = await chromium.launch({ headless: true, channel: process.env.PW_CHANNEL || 'chrome' });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

const results = [];
const record = (name, ok, detail = '', ms = 0) => {
  results.push({ name, ok, detail, ms });
  console.log(mark(`${ok ? 'OK ' : 'FAIL'} ${name} ${detail} ${ms ? `(${ms}ms)` : ''}`));
};

const uploadFile = async (fx) => page.evaluate(async ({ name, mime, content, bytes }) => {
  const data = bytes ? Uint8Array.from(bytes) : new TextEncoder().encode(content);
  const s = await fetch('/api/v1/my-files/upload-sessions', {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_name: name, file_size: data.byteLength, mime_type: mime }),
  });
  if (s.status !== 201) return { ok: false, stage: 'session', status: s.status, body: await s.text().catch(() => '') };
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
  return { ok: true, fileId: file.id || fileId, status: file.status };
}, fx);

const waitReady = async (fileId, name) => {
  for (let i = 0; i < 40; i++) {
    const status = await page.evaluate(async ({ fid, q }) => {
      const r = await fetch(`/api/v1/my-files/?q=${encodeURIComponent(q)}`, { credentials: 'include' });
      if (!r.ok) return `http${r.status}`;
      const j = await r.json();
      const item = (j.items || []).find((it) => String(it.id) === String(fid));
      return item ? String(item.status || item.scan_status || 'unknown') : 'missing';
    }, { fid: fileId, q: name });
    if (status === 'ready') return true;
    if (status === 'http404') return false;
    await page.waitForTimeout(1500);
  }
  return false;
};

const openPreviewByName = async (name) => {
  const row = page.getByText(name, { exact: false }).first();
  await row.waitFor({ timeout: 15000 });
  await row.click({ button: 'right' }).catch(() => {});
  const item = page.getByRole('menuitem', { name: /Просмотр|Предпросмотр|Preview/i }).first();
  if (!(await item.isVisible({ timeout: 3000 }).catch(() => false))) {
    await page.keyboard.press('Escape');
    const more = page.locator(`tr:has-text("${name}") button[aria-label]`).last();
    await more.click().catch(() => {});
  }
  if (await item.isVisible({ timeout: 3000 }).catch(() => false)) await item.click();
};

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

  // Upload all fixtures
  const ids = {};
  for (const fx of FIXTURES) {
    const up = await uploadFile(fx);
    if (!up.ok) { record(`upload ${fx.name}`, false, JSON.stringify(up)); continue; }
    ids[fx.name] = up.fileId;
    const ready = await waitReady(up.fileId, fx.name);
    record(`upload ${fx.name}`, ready, `id=${up.fileId} ready=${ready}`);
  }

  await page.goto(`${BASE}/my-files`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  for (const fx of FIXTURES) {
    if (!ids[fx.name]) continue;
    const openStart = Date.now();
    await page.keyboard.press('Escape');
    try {
      await openPreviewByName(fx.name);
      if (fx.expect === 'markdown') {
        await page.locator('[data-testid="markdown-file-viewer"]').waitFor({ timeout: 20000 });
        const ms = Date.now() - openStart;
        const checks = await page.evaluate(() => ({
          h1: document.querySelector('[data-testid="markdown-file-viewer"] h1')?.id || '',
          table: Boolean(document.querySelector('[data-testid="markdown-file-viewer"] table')),
          checkbox: document.querySelectorAll('[data-testid="markdown-file-viewer"] input[type="checkbox"]').length,
          pre: Boolean(document.querySelector('[data-testid="markdown-file-viewer"] pre')),
          toc: document.querySelectorAll('nav[aria-label="Содержание"] a, [aria-label="Содержание документа"] [role="button"], .MuiListItemButton-root').length,
          evilHref: [...document.querySelectorAll('a')].find((a) => a.textContent === 'плохая')?.getAttribute('href') ?? 'NONE',
          codeBtn: Boolean(document.querySelector('[aria-label="Копировать код"]')),
        }));
        const ok = checks.h1 === 'приёмочный-документ' && checks.table && checks.checkbox === 2 && checks.pre && checks.evilHref !== 'javascript:alert(1)' && checks.evilHref !== null;
        record(fx.name, ok, JSON.stringify(checks), ms);
        // source toggle check
        await page.locator('[data-testid="markdown-file-viewer"] .MuiToggleButton-root', { hasText: 'Исходник' })
          .first().click().catch(() => {});
        const cmMounted = await page.locator('.cm-content')
          .waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
        record(`${fx.name} source-mode`, cmMounted, 'cm=' + cmMounted);
      } else if (fx.expect === 'csv') {
        await page.locator('table').first().waitFor({ timeout: 20000 });
        const ms = Date.now() - openStart;
        const cell = await page.getByText('Альфа').count();
        record(fx.name, cell > 0, `cells=${cell}`, ms);
      } else {
        await page.locator('[data-testid="codemirror-text-viewer"]').waitFor({ timeout: 20000 });
        const ms = Date.now() - openStart;
        const info = await page.evaluate(() => ({
          cm: Boolean(document.querySelector('.cm-content')),
          lines: Boolean(document.querySelector('.cm-lineNumbers')),
          status: [...document.querySelectorAll('span, div')].map((e) => e.textContent).find((t) => t && t.includes('Только чтение')) ? 'readonly' : '',
          alert: [...document.querySelectorAll('[data-testid="codemirror-text-viewer"] .MuiAlert-message')]
            .map((e) => e.textContent).join(' | '),
          contentSnippet: (document.querySelector('.cm-content')?.textContent || '').slice(0, 80),
        }));
        let ok = info.cm && info.lines;
        if (fx.expectText) ok = ok && info.contentSnippet.includes(fx.expectText);
        if (fx.expectEncoding) {
          const encOk = await page.getByText(fx.expectEncoding).count();
          ok = ok && encOk > 0;
        }
        if (fx.expectAlert) ok = ok && info.alert.includes(fx.expectAlert);
        if (fx.expectTruncated) ok = ok && info.alert.includes('часть файла');
        record(fx.name, ok, JSON.stringify(info), ms);
      }
      await page.screenshot({ path: `${SHOTS}/nat-${fx.name.replace(/[^a-z0-9]+/gi, '_')}.png` });
      // close dialog
      await page.locator('button[aria-label="Закрыть"], button[aria-label="Назад"]').first().click().catch(() => {});
      await page.waitForTimeout(600);
    } catch (e) {
      await page.screenshot({ path: `${SHOTS}/nat-${fx.name}-fail.png` }).catch(() => {});
      record(fx.name, false, e.message.split('\n')[0]);
      await page.keyboard.press('Escape');
    }
  }

  // Interaction spot-check: search inside txt viewer
  try {
    await openPreviewByName('acc-view.txt');
    await page.locator('[data-testid="codemirror-text-viewer"]').waitFor({ timeout: 15000 });
    await page.locator('button[aria-label="Поиск по файлу"]').click();
    await page.locator('input[aria-label="Найти в файле"]').fill('Вторая');
    await page.waitForTimeout(700);
    const count = await page.locator('text=/\\d+\\/\\d+/').first().textContent().catch(() => '');
    record('search', /1\/1/.test(count || ''), `counter=${count}`);
    await page.screenshot({ path: `${SHOTS}/nat-search.png` });
    await page.keyboard.press('Escape');
  } catch (e) {
    record('search', false, e.message.split('\n')[0]);
  }
} catch (e) {
  await page.screenshot({ path: `${SHOTS}/nat-fail.png` }).catch(() => {});
  console.log('FAILED:', e.message.split('\n')[0]);
} finally {
  console.log('---SUMMARY---');
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name} ${r.detail}`);
  if (errors.length) console.log('JS errors:', errors.slice(0, 8).join(' | '));
  await browser.close();
}
