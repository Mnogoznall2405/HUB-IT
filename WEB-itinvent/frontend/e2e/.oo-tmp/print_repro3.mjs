import { chromium } from '@playwright/test';
const b = await chromium.launch({ headless: true, channel: 'chrome' });
const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
await p.goto('http://127.0.0.1:5174/login');
const sp = p.locator('[data-testid="show-password-login"]');
if (await sp.isVisible({ timeout: 4000 }).catch(() => false)) await sp.click();
await p.fill('#login-username', 'e2e_admin');
await p.fill('#login-password', 'e2e-local-admin-pass');
await p.click('[data-testid="password-auth-form"] button[type="submit"]');
await p.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });

const openAndPrint = async (name, out) => {
  await p.goto(`http://127.0.0.1:5174/my-files?q=${encodeURIComponent(name)}`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(2500);
  const row = p.getByText(name, { exact: false }).first();
  await row.waitFor({ timeout: 15000 });
  await row.click({ button: 'right' }).catch(() => {});
  const item = p.getByRole('menuitem', { name: /Просмотр|Предпросмотр/i }).first();
  if (await item.isVisible({ timeout: 3000 }).catch(() => false)) await item.click();
  else { await p.keyboard.press('Escape'); await row.click(); }
  await p.locator('.MuiDialog-root canvas').first().waitFor({ timeout: 25000 });
  await p.waitForTimeout(1500);
  await p.emulateMedia({ media: 'print' });
  await p.pdf({ path: `C:/Project/HUB-IT-main/.codex_tmp/shots/${out}`, format: 'A4', printBackground: true });
  await p.emulateMedia({ media: 'screen' });
  await p.locator('button[aria-label="Закрыть"], button[aria-label="Назад"]').first().click().catch(() => {});
  await p.waitForTimeout(600);
  console.log('printed', name, '->', out);
};

await openAndPrint('fix-landscape.pdf', 'print-before-landscape.pdf');
await openAndPrint('fix-multi3.pdf', 'print-before-multi3.pdf');
await b.close();
