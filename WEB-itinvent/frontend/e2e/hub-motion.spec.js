/* global process, HTMLCanvasElement */
import { expect, test } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Uses the isolated local login');
test.use({
  viewport: { width: 1440, height: 900 },
  launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
});

test('login stays interactive as the motion preference changes', async ({ page }, testInfo) => {
  const errors = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && /shader|webgl/i.test(message.text())) errors.push(message.text());
  });
  await page.goto('/login');
  const login = page.getByTestId('login-desktop-layout');
  const form = page.getByTestId('password-auth-form');
  await expect(form).toBeVisible();
  await expect(login.locator('canvas')).toBeVisible();
  await page.mouse.move(1050, 330);
  await page.screenshot({ path: testInfo.outputPath('login.png') });
  expect(errors).toEqual([]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(login.locator('canvas')).toHaveCount(0);
  await form.locator('input[name="username"]').fill(process.env.E2E_USERNAME);
  await form.locator('input[name="password"]').fill(process.env.E2E_PASSWORD);
  await form.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByTestId('main-layout-content')).toBeVisible();
});

test('login keeps a usable fallback without WebGL and on small screens', async ({ page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function getContext(type, ...args) {
      return type === 'webgl2' ? null : original.call(this, type, ...args);
    };
  });
  await page.goto('/login');
  const form = page.getByTestId('password-auth-form');
  await expect(form).toBeVisible();
  await expect(page.getByTestId('login-desktop-layout').locator('canvas')).toHaveCount(0);
  await page.setViewportSize({ width: 375, height: 740 });
  await form.locator('input[name="username"]').fill('local-user');
  await expect(form.locator('input[name="username"]')).toHaveValue('local-user');
  await expect(page.getByTestId('login-mobile-layout').locator('canvas')).toHaveCount(0);
});
