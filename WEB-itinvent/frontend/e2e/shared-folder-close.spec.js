import { test, expect } from '@playwright/test';

// Shared-folder close control and dark-mode readability. API responses are
// intercepted fixtures; the local stack only has to serve the SPA shell.
// Runs against the isolated local stack only — never a real deployment.

test.skip(process.env.E2E_LOCAL !== '1', 'Only isolated API fixtures');

const FOLDER = {
  folder_name: 'Документы',
  is_selection: false,
  items: [{ id: 'f1', file_name: 'План.xlsx', size_bytes: 42, relative_path: 'План.xlsx' }],
};

async function mockFolderApi(page, { status = 200, body = FOLDER } = {}) {
  await page.route('**/api/**/my-files/public-folders/**', (route) => {
    const url = new URL(route.request().url());
    if (/\/my-files\/public-folders\/demo$/.test(url.pathname) && route.request().method() === 'GET') {
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not found"}' });
  });
}

async function forceDarkTheme(page) {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem('web_preferences_cache', JSON.stringify({ theme_mode: 'dark' }));
    } catch {
      // Storage may be blocked; the system-level dark emulation still applies.
    }
  });
}

test('close returns to the same-origin previous entry and text stays dark on the white panel', async ({ page }) => {
  await mockFolderApi(page);
  await forceDarkTheme(page);

  // Desktop opens trusted links in the same WebView: model that as a real
  // same-tab document navigation from one trusted page to the shared folder.
  await page.goto('/e2e/fixtures/my-files-admin-harness.html');
  const harnessUrl = page.url();
  await page.goto('/shared-folders/demo');
  await expect(page.getByTestId('shared-folder-page')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Документы' })).toBeVisible();

  const headingColor = await page.getByRole('heading', { name: 'Документы' }).evaluate((node) => getComputedStyle(node).color);
  expect(headingColor).toBe('rgb(15, 23, 42)');
  const fileRow = page.getByTestId('shared-folder-file-f1');
  await expect(fileRow).toBeVisible();
  const fileColor = await fileRow.getByText('План.xlsx', { exact: true }).evaluate((node) => getComputedStyle(node).color);
  expect(fileColor).toBe('rgb(15, 23, 42)');

  const closeButton = page.getByRole('button', { name: 'Закрыть', exact: true });
  await expect(closeButton).toBeVisible();
  await closeButton.click();
  await page.waitForURL(harnessUrl);
  // The WebView must survive: same page object, still responsive.
  expect(page.isClosed()).toBe(false);
  await expect(page).toHaveURL(harnessUrl);
});

test('anonymous direct error link at 320px closes to the landing page via Escape', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 560 });
  await mockFolderApi(page, { status: 404, body: { detail: 'not found' } });
  await forceDarkTheme(page);

  await page.goto('/shared-folders/demo');
  await expect(page.getByTestId('shared-folder-page')).toBeVisible();
  await expect(page.getByRole('alert')).toBeVisible();

  const closeButton = page.getByRole('button', { name: 'Закрыть', exact: true });
  await expect(closeButton).toBeVisible();
  const box = await closeButton.boundingBox();
  expect(box).not.toBeNull();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(321);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await page.keyboard.press('Escape');
  await page.waitForURL((url) => !url.pathname.startsWith('/shared-folders'));
  await page.waitForURL('**/login**');
  expect(new URL(page.url()).pathname).toBe('/login');
  expect(page.url()).not.toContain('demo');
  expect(page.isClosed()).toBe(false);
});
