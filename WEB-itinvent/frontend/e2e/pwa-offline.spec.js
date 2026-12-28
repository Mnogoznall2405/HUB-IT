import { expect, test } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1' || process.env.E2E_BUILD !== '1', 'Needs the local production build');
test.use({ serviceWorkers: 'allow', viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

test.beforeEach(async ({ context, page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    localStorage.setItem('hubit:desktop-handoff', 'never');
  });
  await page.goto('/login');
  const password = page.locator('input[type=password]');
  await expect(password).toBeVisible();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.clearBrowserCache');
  await context.setOffline(true);
});

test('a cold launch without HTTP cache explains the outage and recovers when online', async ({ context, page }) => {
  const password = page.locator('input[type=password]');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('button', { name: 'Повторить' }).or(password)).toBeVisible();
  await context.setOffline(false);
  await expect(password).toBeVisible();
});

test('a missing entry module offers a working retry even without React', async ({ context, page }) => {
  // Simulate partial eviction inside this test's disposable browser context.
  const evicted = await page.evaluate(async () => {
    const entry = document.querySelector('script[type="module"][src]').src;
    const key = (await caches.keys()).find((name) => name.startsWith('hubit-app-assets-'));
    return key && (await caches.open(key)).delete(entry, { ignoreVary: true });
  });
  expect(evicted).toBe(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Нет подключения к HUB-IT.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByRole('button', { name: 'Повторить' })).toBeVisible();
  await context.setOffline(false);
  await expect(page.locator('input[type=password]')).toBeVisible();
});
