import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Requires the isolated SQLite local stack');
test.use({ serviceWorkers: 'block' });
const json = (route, body) => route.fulfill({ json: body });

const SUMMARY = {
  state: 'idle', target: '1.4.47', release: 'a'.repeat(64), active: 0, limit: 25,
  counts: { ready: 5, bridge: 2, current: 30, offline: 4, unsupported: 1, identity: 0, busy: 2, health: 0, failed: 1, waiting: 0 },
};

async function login(page) {
  await page.addInitScript(() => {
    localStorage.setItem('hubit:desktop-handoff', 'never');
  });
  const response = await page.request.post('/api/v1/auth/login', { data: {
    username: process.env.E2E_USERNAME, password: process.env.E2E_PASSWORD,
  } });
  expect(response.status()).toBe(200);
}

async function stubScan(page, fleetHandler, overrides = {}) {
  const sse = (route) => route.fulfill({
    status: 200, contentType: 'text/event-stream',
    body: 'id: s1\nevent: scan.connected\ndata: {"protocol":1}\n\n: hb\n\n',
  });
  const empty = { items: [], total: 0, limit: 80, offset: 0, has_more: false };
  const defaults = {
    'events': sse,
    'dashboard': (route) => json(route, { totals: {}, daily: [], by_severity: [], by_branch: [], new_hosts: [] }),
    'branches': (route) => json(route, ['MSK']),
    'review-items': (route) => json(route, empty),
    'incidents': (route) => json(route, empty),
    'patterns': (route) => json(route, { items: [] }),
    'agents/table': (route) => json(route, { items: [], total: 0 }),
    'agents': (route) => json(route, []),
    'agents/activity': (route) => json(route, { items: [] }),
    'hosts/table': (route) => json(route, { items: [], total: 0 }),
    'hosts': (route) => json(route, { items: [] }),
    'computer-updates/catalog': (route) => json(route, {}),
  };
  await page.route('**/api/v1/scan/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.split('/api/v1/scan/')[1] || '';
    if ((path === 'fleet-update' || path.startsWith('fleet-update/')) && fleetHandler) {
      return fleetHandler(route, path);
    }
    for (const key of Object.keys(overrides)) {
      if (path === key || path.startsWith(`${key}/`)) return overrides[key](route);
    }
    for (const [key, handler] of Object.entries(defaults)) {
      if (path === key || path.startsWith(`${key}/`)) return handler(route);
    }
    return json(route, {});
  });
}

async function openAgents(page) {
  await page.goto('/scan-center');
  await page.getByRole('tab', { name: /Агенты/ }).click();
  await expect(page.getByText('Обновление парка')).toBeVisible({ timeout: 15000 });
}

test('keyboard confirmation starts the fleet update and pause follows', async ({ page }) => {
  await login(page);
  const calls = [];
  let state = 'idle';
  await stubScan(page, (route, path) => {
    if (path === 'fleet-update' && route.request().method() === 'GET') {
      return json(route, { ...SUMMARY, state, dual_target: '1.4.51' });
    }
    if (path === 'fleet-update/start') {
      calls.push('start');
      state = 'running';
      return json(route, { ...SUMMARY, state, can_pause: true });
    }
    if (path === 'fleet-update/pause') {
      calls.push('pause');
      state = 'paused';
      return json(route, { ...SUMMARY, state, can_pause: false });
    }
    return json(route, { ...SUMMARY, state, can_pause: state === 'running' });
  });
  await openAgents(page);

  const startButton = page.getByRole('button', { name: 'Обновить весь парк' });
  await expect(startButton).toBeVisible();
  await startButton.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Для отдельной группы будет установлена версия 1.4.51');
  await expect(dialog.getByText(/Машины не в сети \(4\)/)).toBeVisible();
  await expect(dialog.getByText(/Принудительной перезагрузки нет/)).toBeVisible();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect.poll(() => calls).toEqual(['start']);
  await expect(page.getByText('выполняется')).toBeVisible();

  const pauseButton = page.getByRole('button', { name: 'Пауза' });
  await pauseButton.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => calls).toEqual(['start', 'pause']);
  await expect(page.getByText('на паузе')).toBeVisible();
});

test('escape closes the confirmation without starting', async ({ page }) => {
  await login(page);
  const calls = [];
  await stubScan(page, (route, path) => {
    if (path === 'fleet-update/start') calls.push('start');
    return json(route, SUMMARY);
  });
  await openAgents(page);
  await page.getByRole('button', { name: 'Обновить весь парк' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).not.toBeVisible();
  expect(calls).toEqual([]);
});

test('stale release and error surface as warnings, no duplicate clicks', async ({ page }) => {
  await login(page);
  let calls = 0;
  await stubScan(page, (route, path) => {
    if (path === 'fleet-update/start') {
      calls += 1;
      return route.fulfill({ status: 409, json: { detail: 'Stale release' } });
    }
    return json(route, SUMMARY);
  });
  await openAgents(page);
  await page.getByRole('button', { name: 'Обновить весь парк' }).click();
  const confirm = page.getByRole('dialog').getByRole('button', { name: 'Начать обновление' });
  await confirm.click();
  await expect(page.getByText(/Релиз изменился на сервере/)).toBeVisible();
  expect(calls).toBe(1);
  await expect(confirm).not.toBeVisible();
});

test('unavailable keeps pause reachable, shows retry and no misleading zeros', async ({ page }) => {
  await login(page);
  const calls = [];
  await stubScan(page, (route, path) => {
    if (path === 'fleet-update/pause') {
      calls.push('pause');
      return json(route, { state: 'paused', target: '1.4.47', release: 'a'.repeat(64), active: 0, limit: 25, can_pause: false, counts: SUMMARY.counts });
    }
    return json(route, {
      state: 'unavailable', target: '1.4.47', release: 'a'.repeat(64),
      active: null, limit: 25, can_pause: true, counts: {},
    });
  });
  await openAgents(page);
  await expect(page.getByText('недоступно').first()).toBeVisible();
  await expect(page.getByText(/Состояние временно недоступно/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Обновить', exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Активно:/)).toHaveCount(0);
  await expect(page.getByText('готовы')).toHaveCount(0);
  await page.getByRole('button', { name: 'Пауза' }).click();
  await expect.poll(() => calls).toEqual(['pause']);
});

test('mobile 320px renders the panel without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await login(page);
  await stubScan(page, (route) => json(route, { ...SUMMARY, state: 'running', can_pause: true, active: 7 }));
  await openAgents(page);
  await expect(page.getByText('Обновление парка')).toBeVisible();
  await expect(page.getByText('на целевой версии: 30')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Пауза' })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('disabled fleet update hides the panel controls', async ({ page }) => {
  await login(page);
  await stubScan(page, (route) => json(route, {
    state: 'disabled', target: null, release: null, active: 0, limit: 25,
    counts: { ready: 0, bridge: 0, current: 0, offline: 0, unsupported: 0, identity: 0, busy: 0, health: 0, failed: 0, waiting: 0 },
  }));
  await page.goto('/scan-center');
  await page.getByRole('tab', { name: /Агенты/ }).click();
  await expect(page.getByRole('button', { name: 'Обновить весь парк' })).toHaveCount(0);
});
