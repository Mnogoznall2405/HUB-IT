import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Только изолированный стенд Инвентаря');
test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });

const branches = ['Вологда', 'Можайск'];
const grouped = Object.fromEntries(branches.map((branch, n) => [
  branch,
  { Офис: Array.from({ length: 10 }, (_, i) => ({
    ID: 100 + n * 10 + i, INV_NO: String(100100 + n * 10 + i),
    SERIAL_NO: 'TEST-' + n + '-' + i, PART_NO: 'TEST-1',
    TYPE_NAME: 'Монитор', MODEL_NAME: 'Монитор 24', EMPL_NO: n + 1,
    OWNER_DISPLAY_NAME: n ? 'Тестов Б.Б.' : 'Тестов А.А.', STATUS_NAME: 'В работе',
    BRANCH_NO: n + 1, BRANCH_NAME: branch, LOCATION_NAME: 'Офис',
  })) },
]));

async function prepare(page, { waitSettings, waitCodes, waitActs, allowWarehouse = true, initialBranch = '' } = {}) {
  const calls = [];
  const user = {
    id: 748, role: 'user', username: 'test_inventory', full_name: 'Тест HUB', is_active: true,
    permissions: ['database.read', 'database.write', 'dashboard.read', ...(allowWarehouse ? ['warehouse_1c.read'] : [])],
    about_onboarding_completed_at: '2026-01-01T00:00:00', assigned_database: 'ITINVENT',
  };
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.addInitScript(person => {
    localStorage.setItem('user', JSON.stringify(person));
    localStorage.setItem('hubit_browser_account', String(person.id));
    localStorage.setItem('selected_database', 'ITINVENT');
    localStorage.setItem('hubit.tours.v1.' + person.id, JSON.stringify({ muted: true }));
    localStorage.setItem('itinvent_notification_permission_banner_dismissed', '1');
  }, user);
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api\/v1/, '');
    const method = route.request().method();
    calls.push({ path, method });
    let json = { items: [], total: 0 };
    if (path === '/auth/me') json = user;
    if (path === '/database/current') json = { id: 'ITINVENT', name: 'Инвентарь' };
    if (path === '/database/list') json = [{ id: 'ITINVENT', name: 'Инвентарь' }];
    if (path === '/settings/me') {
      if (method === 'GET') await waitSettings;
      json = { pinned_database: 'ITINVENT', database_branch_filters: { ITINVENT: initialBranch } };
    }
    if (path === '/equipment/branches-list') {
      json = branches.map((branch_name, n) => ({ BRANCH_NO: n + 1, BRANCH_NAME: branch_name }));
    }
    if (path === '/warehouse-1c/part-no-check') {
      const branchNo = new URL(route.request().url()).searchParams.get('branch_no');
      calls.at(-1).branchNo = branchNo;
      if (branchNo === '1') await waitCodes;
      json = { available: true, missing: branchNo === '2' ? ['TEST-1'] : [] };
    }
    if (path === '/equipment/current-acts') {
      await waitActs;
      json = { items: [{ item_id: 100, available: false, photo_count: 1 }] };
    }
    if (path === '/equipment/types') json = [{ type_name: 'Монитор' }];
    if (path === '/equipment/statuses') json = [{ status_name: 'В работе' }];
    if (path === '/equipment/all-grouped') json = { grouped, total: 20, pages: 1, data_version: 1 };
    if (path === '/equipment/employee/1/items') json = { equipment: grouped.Вологда.Офис };
    if (path === '/warehouse-1c/employee-warehouse') json = { status: 'not_found', candidates: [] };
    await route.fulfill({ json });
  });
  return calls;
}

const settingsReads = calls => calls.filter(({ path, method }) => path === '/settings/me' && method === 'GET');
const branchSelector = page => page.getByRole('combobox', { name: 'Филиал', exact: true });

test('Инвентарь использует сохранённый филиал и не загружает закрытые карточки', async ({ page }) => {
  const calls = await prepare(page, { initialBranch: 'Вологда' });
  await page.goto('/database');
  await expect(branchSelector(page)).toHaveText('Вологда');
  const branch = page.getByRole('button', { name: /^Вологда/ });
  await expect(branch).toBeVisible();
  await expect(page.getByRole('button', { name: /^Можайск/ })).toHaveCount(0);
  await page.evaluate(() => new Promise(resolve => requestIdleCallback(() => requestAnimationFrame(() => resolve()))));
  expect(settingsReads(calls)).toHaveLength(1);
  const loaded = await page.evaluate(() => performance.getEntriesByType('resource')
    .map(entry => new URL(entry.name).pathname.split('/').pop())
    .filter(name => /^(EmployeeEquipmentDialog|EquipmentDetailDialog|DatabaseDbTransferDialog)[-.]/.test(name)));
  expect(loaded).toEqual([]);
  await branch.click();
  await page.getByRole('button', { name: /^Офис/ }).click();
  await page.getByRole('button', { name: 'Тестов А.А.' }).first().click();
  await expect(page.getByRole('dialog', { name: 'Оборудование сотрудника' })).toBeVisible();
});

test('Запоздавшие настройки не сбрасывают вручную выбранный филиал', async ({ page }) => {
  let release;
  const waitSettings = new Promise(resolve => { release = resolve; });
  const calls = await prepare(page, { waitSettings, initialBranch: 'Можайск' });
  await page.goto('/database');
  await expect(page.getByRole('button', { name: /^Вологда/ })).toBeVisible();
  await branchSelector(page).click();
  await page.getByRole('option', { name: 'Вологда' }).click();
  await expect.poll(() => calls.some(call => call.method === 'PATCH' && call.path === '/settings/me')).toBe(true);
  const settled = page.waitForResponse(response => response.url().endsWith('/settings/me') && response.request().method() === 'GET');
  release();
  await (await settled).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(branchSelector(page)).toHaveText('Вологда');
  expect(settingsReads(calls)).toHaveLength(1);
});

test('При подгрузке актов код проверяется один раз в каждом филиале', async ({ page }) => {
  let releaseActs;
  let releaseCodes;
  const waitActs = new Promise(resolve => { releaseActs = resolve; });
  const waitCodes = new Promise(resolve => { releaseCodes = resolve; });
  const calls = await prepare(page, { waitActs, waitCodes });
  const checks = () => calls.filter(c => c.path === '/warehouse-1c/part-no-check').map(c => c.branchNo);
  await page.goto('/database');
  await expect.poll(() => checks().length).toBeGreaterThan(0);
  releaseActs();
  await expect(page.getByRole('button', { name: /^Вологда/ })).toContainText('с фото 1');
  releaseCodes();
  await expect.poll(() => checks()).toContain('2');
  await page.getByRole('button', { name: /^Можайск/ }).click();
  await page.getByRole('button', { name: /^Офис/ }).click();
  await expect(page.getByText('1С ?', { exact: true })).toHaveCount(10);
  await page.getByRole('button', { name: /^Вологда/ }).click();
  await page.getByRole('button', { name: /^Офис/ }).first().click();
  await expect(page.getByText('100100')).toBeVisible();
  await expect(page.getByText('1С ?', { exact: true })).toHaveCount(10);
  expect(checks().sort()).toEqual(['1', '2']);
});

test('Ожидание первого филиала не блокирует проверку другого', async ({ page }) => {
  let release;
  const waitCodes = new Promise(resolve => { release = resolve; });
  const calls = await prepare(page, { waitCodes });
  const checks = () => calls.filter(c => c.path === '/warehouse-1c/part-no-check').map(c => c.branchNo);
  await page.goto('/database');
  await expect.poll(() => checks()).toContain('1');
  await branchSelector(page).click();
  await page.getByRole('option', { name: 'Можайск' }).click();
  await expect.poll(() => checks()).toContain('2');
  release();
  await page.getByRole('button', { name: /^Можайск/ }).click();
  await page.getByRole('button', { name: /^Офис/ }).click();
  await expect(page.getByText('1С ?', { exact: true })).toHaveCount(10);
  expect(checks().sort()).toEqual(['1', '2']);
});

test('Инвентарь без доступа к складу не вызывает проверку кодов 1С', async ({ page }) => {
  const calls = await prepare(page, { allowWarehouse: false });
  await page.goto('/database');
  await page.getByRole('button', { name: /^Вологда/ }).click();
  await page.getByRole('button', { name: /^Офис/ }).click();
  await expect(page.getByText('100100')).toBeVisible();
  expect(calls.filter(c => c.path === '/warehouse-1c/part-no-check')).toEqual([]);
});
