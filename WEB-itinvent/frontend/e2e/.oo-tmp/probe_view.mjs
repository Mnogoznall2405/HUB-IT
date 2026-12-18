import { chromium } from '@playwright/test';
const b = await chromium.launch({ headless: true, channel: 'chrome' });
const p = await b.newPage();
await p.goto('http://127.0.0.1:5174/login');
const sp = p.locator('[data-testid="show-password-login"]');
if (await sp.isVisible({ timeout: 4000 }).catch(() => false)) await sp.click();
await p.fill('#login-username', 'e2e_admin');
await p.fill('#login-password', 'e2e-local-admin-pass');
await p.click('[data-testid="password-auth-form"] button[type="submit"]');
await p.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
await p.waitForTimeout(2000);
const out = await p.evaluate(async () => {
  const r = await fetch('/api/v1/my-files/?q=acc-view', { credentials: 'include' });
  const j = await r.json();
  return (j.items || []).map((x) => `${x.original_file_name} status=${x.status}`).join('\n') || 'none';
});
console.log(out);
await b.close();
