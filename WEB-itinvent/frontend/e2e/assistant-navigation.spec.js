import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Uses only the local test portal');
test.beforeEach(async ({ baseURL }) => {
  test.skip(!baseURL || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseURL).hostname), 'Local portal only');
});

test('Desktop returns to the startup draft and rechecks access before opening the frame', async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.goto('/login');
  const form = page.getByTestId('password-auth-form');
  await form.locator('input[name="username"]').fill(process.env.E2E_USERNAME);
  await form.locator('input[name="password"]').fill(process.env.E2E_PASSWORD);
  await form.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByTestId('main-layout-content')).toBeVisible();

  // Represent the desktop host while the engine is still loading. No prompt leaves the portal.
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const messages = new EventTarget();
    Object.defineProperty(window.chrome, 'webview', { value: {
      addEventListener: (...args) => messages.addEventListener(...args),
      removeEventListener: (...args) => messages.removeEventListener(...args),
      postMessage() {},
    } });
  });
  await page.addLocatorHandler(page.getByRole('button', { name: 'Не включать', exact: true }), (button) => button.click());
  await page.route('https://hub-opencode.local/**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  const userId = await page.evaluate(() => Number(JSON.parse(localStorage.getItem('user')).id));
  let access = true;
  let bindings = 0;
  let grants = 0;
  await page.route('**/assistant/session-binding', (route) => {
    bindings += 1;
    if (!access) return route.fulfill({ status: 403, json: {} });
    return route.fulfill({ json: {
      hubUserId: userId, hubUsername: 'local-employee', sessionGeneration: 1,
      bindingId: 'u' + userId + ':g1', openCodeHistory: true,
    } });
  });
  await page.route('**/assistant/grant', (route) => {
    grants += 1;
    return route.abort('aborted');
  });
  // The seeded admin's Tasks page replaces its URL after it resolves the view.
  // Wait for that navigation so it cannot overwrite the next sidebar click.
  const tasksReady = (url) => url.pathname === '/tasks' && url.searchParams.has('task_view');
  await page.goto('/tasks');
  await expect(page).toHaveURL(tasksReady);
  const assistant = page.getByTestId('main-layout-sidebar-ai-agent').filter({ visible: true }).first();
  const tasks = page.getByTestId('main-layout-sidebar-tasks').filter({ visible: true }).first();
  const draft = page.getByPlaceholder('Напишите, чем помочь');
  await expect(assistant).toBeVisible();
  await assistant.hover();
  expect(grants).toBe(0);
  await assistant.click();
  await expect(draft).toBeEditable();
  await draft.fill('Сверь накладные за квартал');
  await tasks.click();
  await expect(page).toHaveURL(tasksReady);
  await expect(page.locator('iframe[title="HUB Assistant"]')).toHaveCount(0);
  const firstChecks = bindings;
  await assistant.click();
  await expect(draft).toHaveValue('Сверь накладные за квартал');
  expect(bindings).toBeGreaterThan(firstChecks);

  await tasks.click();
  await expect(page).toHaveURL(tasksReady);
  if (process.env.E2E_ASSISTANT_TIMINGS === '1') {
    const results = [];
    await page.evaluate(() => {
      document.addEventListener('click', (e) => {
        const item = e.target.closest('[data-testid^="main-layout-sidebar-"]');
        if (!item) return;
        const start = performance.now();
        const entering = item.dataset.testid.endsWith('-ai-agent');
        window.navigationElapsed = new Promise((resolve) => {
          const wait = () => {
            const input = document.querySelector('textarea[placeholder="Напишите, чем помочь"]');
            if (entering ? input && !input.readOnly && input.getClientRects().length : !input && location.pathname === '/tasks') {
              resolve(performance.now() - start);
            } else requestAnimationFrame(wait);
          };
          requestAnimationFrame(wait);
        });
      }, true);
    });
    for (let i = 0; i < 12; i += 1) {
      await assistant.click();
      await expect(draft).toHaveValue('Сверь накладные за квартал');
      const enter = await page.evaluate(() => window.navigationElapsed);
      await tasks.click();
      await expect(page).toHaveURL(tasksReady);
      const leave = await page.evaluate(() => window.navigationElapsed);
      results.push([Math.round(enter), Math.round(leave)]);
    }
    console.log('ASSISTANT_TIMES', JSON.stringify(results));
  }
  access = false;
  const granted = grants;
  const denied = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith('/assistant/session-binding') && response.status() === 403);
  await assistant.click();
  await denied;
  await expect(page).toHaveURL((url) => url.pathname === '/ai-agent');
  await expect(page.getByRole('alert').filter({ hasText: 'Войдите в HUB повторно.' })).toBeVisible();
  expect(grants).toBe(granted);
  await expect(draft).toHaveCount(0);
  await expect(page.locator('iframe[title="HUB Assistant"]')).toHaveCount(0);
});
