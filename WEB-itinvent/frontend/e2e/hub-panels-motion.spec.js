/* global localStorage */
import { test, expect } from '@playwright/test';
import process from 'node:process';

test.skip(process.env.E2E_LOCAL !== '1', 'Только изолированный стенд HUB');

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 840 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
  const result = await page.request.post('/api/v1/auth/login', {
    data: { username: process.env.E2E_USERNAME, password: process.env.E2E_PASSWORD },
  });
  expect(result.ok()).toBeTruthy();
  const { id } = await (await page.request.get('/api/v1/auth/me')).json();
  await page.addInitScript(userId => {
    localStorage.setItem('hubit.tours.v1.' + userId, JSON.stringify({ muted: true }));
    localStorage.setItem('itinvent_notification_permission_banner_dismissed', '1');
    localStorage.setItem('my-files-retention-notice-dismissed', '1');
  }, id);
});

test('Мои файлы — выделение и обновление не смещают строки и кнопки', async ({page}) => {
  const name = 'Рабочие материалы';
  const create = await page.request.post('/api/v1/my-files/folders', { data: { name, parent_id: null } });
  expect(create.ok()).toBeTruthy();
  const folder = await create.json();
  await page.goto('/my-files');
  await page.getByTestId('my-files-view-list').click();
  const row = page.getByTestId('my-files-folder-' + folder.id);
  await expect(row).toBeVisible();
  const before = await row.boundingBox();
  const check = row.getByRole('checkbox');
  await check.check();
  const actions = page.getByTestId('my-files-selection-bar');
  await expect(actions).toBeInViewport();
  expect(await row.boundingBox()).toEqual(before);
  await page.getByTestId('my-files-bulk-clear').press('Enter');
  await expect(check).toBeFocused();
  await expect(actions).toHaveCount(0);
  expect(await row.boundingBox()).toEqual(before);
  const refresh = page.getByRole('button', { name: 'Обновить список', exact: true });
  const buttonBefore = await refresh.boundingBox();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/v1/my-files?*', async route => {
    await gate;
    await route.continue();
  }, { times: 1 });
  await refresh.click();
  try {
    await expect(refresh).toBeDisabled();
    expect(await refresh.boundingBox()).toEqual(buttonBefore);
    expect(await row.boundingBox()).toEqual(before);
  } finally {
    release();
  }
  await expect(refresh).toBeEnabled();
  await page.getByTestId('my-files-view-grid').click();
  await expect(page.getByTestId('my-files-grid')).toBeVisible();
  await expect(row).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByTestId('my-files-view-list').click();
  await expect(row).toBeVisible();
  await page.getByTestId('my-files-nav-favorites').click();
  await expect(page.getByTestId('my-files-nav-favorites')).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('my-files-nav-drive').click();
  await expect(row).toBeVisible();
});

test('Инвентарь — переключение разделов сохраняет положение вкладок', async ({page}) => {
  const equipmentRows = ['Монитор', 'Ноутбук', 'Системный блок'].map((name, i) => ({
    ID: i + 1, INV_NO: 'ИТ-10' + i, MODEL_NAME: name, TYPE_NAME: name,
    BRANCH_NAME: 'Главный офис', LOCATION_NAME: 'Кабинет 205', OWNER_DISPLAY_NAME: 'Отдел ИТ',
  }));
  await page.route('**/api/v1/equipment/branches-list*', route => route.fulfill({ json: [{ branch_name:'Главный офис' }] }));
  await page.route('**/api/v1/equipment/all-grouped*', route => route.fulfill({ json: {
    grouped: { 'Главный офис': { 'Кабинет 205': equipmentRows } }, total: 3, pages: 1, data_version: 1,
  } }));
  await page.route('**/api/v1/equipment/consumables-grouped*', route => route.fulfill({ json: {
    grouped: { 'Главный офис': { 'Склад': [{ ID: 11, MODEL_NAME: 'Картридж', QTY: 6 }] } },
    total: 1, pages: 1, data_version: 1,
  } }));
  await page.goto('/database');
  const equipment = page.getByRole('tab', {name:'Оборудование'});
  const supplies = page.getByRole('tab', {name:'Расходники'});
  await expect(equipment).toBeVisible();
  const branch = page.getByRole('button', { name: /Главный офис/ });
  await expect(branch).toBeVisible();
  if (await branch.getAttribute('aria-expanded') !== 'true') await branch.click();
  const room = page.getByRole('button', { name: /Кабинет 205/ });
  await expect(room).toBeVisible();
  if (await room.getAttribute('aria-expanded') !== 'true') await room.click();
  await expect(page.getByRole('table').first()).toBeVisible();
  const before = await equipment.boundingBox();
  await room.press('Enter');
  await expect(room).toHaveAttribute('aria-expanded', 'false');
  await expect(room).toBeFocused();
  await room.press('Enter');
  await expect(room).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('table').first()).toBeVisible();
  await supplies.click();
  await expect(supplies).toHaveAttribute('aria-selected', 'true');
  await expect(supplies).toBeFocused();
  await expect(page.getByTestId('inventory-list')).toHaveCSS('transform', 'none');
  expect(await equipment.boundingBox()).toEqual(before);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await equipment.click();
  await expect(equipment).toHaveAttribute('aria-selected', 'true');
  await expect(equipment).toBeFocused();
  await expect(page.locator('.hub-panel-tabs .MuiTabs-indicator')).toHaveCSS('transition-property', 'none');
  expect(await equipment.boundingBox()).toEqual(before);
});

test('Настройки — клавиатурное переключение не сбивает фокус', async ({page}) => {
  await page.goto('/settings/appearance');
  const appearance = page.getByTestId('account-category-appearance');
  const notices = page.getByTestId('account-category-notifications');
  await expect(appearance).toHaveAttribute('aria-current', 'page');
  const option = page.locator('[data-testid^="mobile-bottom-nav-option-"][aria-pressed="true"]').first();
  const tile = page.getByTestId(await option.getAttribute('data-testid'));
  const box = await tile.boundingBox();
  await tile.press('Space');
  await expect(tile).toHaveAttribute('aria-pressed', 'false');
  expect(await tile.boundingBox()).toEqual(box);
  await tile.press('Space');
  await expect(tile).toHaveAttribute('aria-pressed', 'true');
  await expect(tile.locator('svg.hub-check')).toBeVisible();
  const before = await appearance.boundingBox();
  await notices.press('Enter');
  await expect(notices).toHaveAttribute('aria-current', 'page');
  await expect(notices).toBeFocused();
  expect(await appearance.boundingBox()).toEqual(before);
  await appearance.press('Enter');
  await expect(appearance).toHaveAttribute('aria-current', 'page');
  await expect(appearance).toBeFocused();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole('button', {name:'Все категории'}).click();
  await expect(appearance).toBeFocused();
  await notices.press('Enter');
  await expect(page.getByRole('button', {name:'Все категории'})).toBeFocused();
  await expect(page.locator('h5').first()).toHaveCSS('animation-name', 'none');
  await expect(page).toHaveURL(/settings\/notifications/);
  await expect(page.getByRole('button', {name:'Все категории'})).toBeVisible();
  expect(await page.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('Мои файлы — снятие выбора отменяет загрузку всех страниц', async ({page}) => {
  const rows = Array.from({ length: 32 }, (_, i) => ({
    id: 'report-' + i, name: 'Отчёт ' + (i + 1) + '.txt', status: 'ready',
    mime_type: 'text/plain', size_bytes: 4096, updated_at: '2026-03-04T10:00:00Z',
  }));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/v1/my-files?*', async route => {
    const paged = route.request().url().includes('limit=');
    if (!paged) await gate;
    await route.fulfill({ json: {
      items: paged ? rows.slice(0, 30) : rows, folders: [], breadcrumbs: [], next_cursor: null, total: rows.length,
    } });
  });
  await page.goto('/my-files');
  await page.getByTestId('my-files-view-list').click();
  const first = page.getByTestId('my-files-card-report-0').getByRole('checkbox');
  await first.check();
  const actions = page.getByTestId('my-files-selection-bar');
  await expect(actions).toBeInViewport();
  const middle = page.getByTestId('my-files-card-report-17');
  await middle.focus();
  await expect(middle).toBeFocused();
  await expect.poll(async () => {
    const row = await middle.boundingBox();
    return row.y + row.height <= (await actions.boundingBox()).y;
  }).toBe(true);
  try {
    await page.getByTestId('my-files-select-all-set').click();
    await expect(page.getByTestId('my-files-select-all-set')).toBeDisabled();
    const cancelled = page.waitForEvent('requestfailed', {
      predicate: req => req.url().includes('/api/v1/my-files?') && !req.url().includes('limit='),
      timeout: 5000,
    });
    await page.getByTestId('my-files-bulk-clear').press('Enter');
    await cancelled;
  } finally {
    release();
  }
  await expect(actions).toHaveCount(0);
  await expect(first).not.toBeChecked();
  await expect(first).toBeFocused();
});
