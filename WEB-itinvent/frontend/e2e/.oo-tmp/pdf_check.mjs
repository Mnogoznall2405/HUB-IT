import { chromium } from '@playwright/test';
const b = await chromium.launch({ headless: true, channel: 'chrome' });
const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
p.on('pageerror', (e) => console.log('PAGEERROR:', e.message));
await p.goto('http://127.0.0.1:5174/login');
const sp = p.locator('[data-testid="show-password-login"]');
if (await sp.isVisible({ timeout: 4000 }).catch(() => false)) await sp.click();
await p.fill('#login-username', 'e2e_admin');
await p.fill('#login-password', 'e2e-local-admin-pass');
await p.click('[data-testid="password-auth-form"] button[type="submit"]');
await p.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
await p.goto('http://127.0.0.1:5174/my-files?q=reg-check.pdf', { waitUntil: 'domcontentloaded' });
await p.waitForTimeout(2500);
const row = p.getByText('reg-check.pdf', { exact: false }).first();
await row.waitFor({ timeout: 15000 });
await row.click({ button: 'right' }).catch(() => {});
const item = p.getByRole('menuitem', { name: /Просмотр|Предпросмотр/i }).first();
if (await item.isVisible({ timeout: 3000 }).catch(() => false)) await item.click();
else { await p.keyboard.press('Escape'); await row.click(); }
const outcome = await Promise.race([
  p.locator('.MuiDialog-root canvas').first().waitFor({ timeout: 25000 }).then(() => 'canvas'),
  p.locator('.MuiDialog-root .MuiAlert-message').first().waitFor({ timeout: 25000 }).then(() => 'alert'),
]);
const alert = await p.locator('.MuiDialog-root .MuiAlert-message').first().textContent().catch(() => '');
console.log('pdf outcome:', outcome, 'alert:', String(alert || '').slice(0, 140));
await p.screenshot({ path: 'C:/Project/HUB-IT-main/.codex_tmp/shots/nat-pdf.png' });
await b.close();
