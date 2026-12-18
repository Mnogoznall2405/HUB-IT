import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';

const b = await chromium.launch({ headless: true, channel: 'chrome' });
const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
await p.goto('http://127.0.0.1:5174/login');
const sp = p.locator('[data-testid="show-password-login"]');
if (await sp.isVisible({ timeout: 4000 }).catch(() => false)) await sp.click();
await p.fill('#login-username', 'e2e_admin');
await p.fill('#login-password', 'e2e-local-admin-pass');
await p.click('[data-testid="password-auth-form"] button[type="submit"]');
await p.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
await p.waitForTimeout(1500);

const upload = async (name, bytes) => p.evaluate(async ({ name, bytes }) => {
  const data = Uint8Array.from(bytes);
  const s = await fetch('/api/v1/my-files/upload-sessions', {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_name: name, file_size: data.byteLength, mime_type: 'application/pdf' }),
  });
  const session = await s.json();
  const fileId = session.file_id || session.id;
  await fetch(`/api/v1/my-files/upload-sessions/${fileId}/chunks?offset=0`, {
    method: 'PUT', credentials: 'include',
    headers: { 'Content-Type': 'application/octet-stream' }, body: data,
  });
  await fetch(`/api/v1/my-files/upload-sessions/${fileId}/complete`, { method: 'POST', credentials: 'include' });
  return fileId;
}, { name, bytes: [...bytes] });

const ids = {};
for (const f of ['fix-landscape.pdf', 'fix-multi3.pdf']) {
  ids[f] = await upload(f, readFileSync(`e2e/.oo-tmp/${f}`));
  console.log('uploaded', f, ids[f]);
}
console.log('IDS ' + JSON.stringify(ids));
await b.close();
