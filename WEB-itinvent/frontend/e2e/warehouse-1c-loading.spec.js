import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Только изолированный стенд');
test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });

const user = {
  id: 7, username: 'warehouse-e2e', role: 'admin', is_active: true,
  about_onboarding_completed_at: '2026-01-01T00:00:00',
  permissions: ['warehouse_1c.read', 'dashboard.read'],
};

const link = (extra = {}) => '/warehouse-1c?' + new URLSearchParams({
  tab: 'balances', branchNo: '10', nomenclatureRef: 'item-1', nomenclatureName: 'Монитор',
  nomenclatureCode: 'CODE-1', warehouseRef: 'wh-1', warehouseName: 'Склад Вологда', ...extra,
});

function balances(q, count = 1) {
  return Array.from({ length: count }, (_, i) => ({
    nomenclature_ref: q.nomenclature_ref || 'item-' + (i + 1),
    nomenclature_code: 'CODE-' + (i + 1),
    nomenclature_name: 'Монитор ' + String(i + 1).padStart(3, '0'),
    warehouse_ref: q.warehouse_ref || 'wh-1', warehouse_name: q.warehouse_ref === 'wh-2' ? 'Склад Шарапово' : 'Склад Вологда',
    series_ref: 'serial-' + i, series_number: 'SN-' + i,
    qty_balance: 1, cost_balance: 32400, cost_accounting_balance: 32400, avg_price: 32400,
  }));
}

async function prepareWarehouse(page, count = 1) {
  const calls = [];
  await page.addInitScript((u) => {
    if (window !== window.top) return;
    localStorage.setItem('user', JSON.stringify(u));
    localStorage.setItem('hubit:desktop-handoff', 'never');
    localStorage.setItem('hubit_browser_account', String(u.id));
    localStorage.setItem('selected_database', 'OBJ-ITINVENT');
  }, user);
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.fallback() : route.abort());
  await page.route('**/api/v1/**', route => {
    const req = route.request();
    const url = new URL(req.url());
    const key = url.pathname.replace('/api/v1/', '');
    const q = Object.fromEntries(url.searchParams);
    let json = {};
    if (key === 'auth/me') json = user;
    if (key === 'settings/me') json = { pinned_database: 'OBJ-ITINVENT' };
    if (key.startsWith('warehouse-1c/')) {
      const op = key.slice('warehouse-1c/'.length);
      const db = req.headers()['x-database-id'];
      calls.push({ op, q, db });
      if (op === 'catalog/status') json = db === 'OBJ-ITINVENT' && ['10', '33'].includes(q.branch_no)
        ? { source_base: 'bsbf', sync_supported: false }
        : { source_base: 'buh20', sync_supported: true, nomenclature_count: 471, warehouses_count: 66 };
      if (op === 'balances') json = { items: balances(q, count), status: 'ok', total: count };
      if (op === 'movements') json = { items: [{ registrar_name: 'Перемещение 45', registrar_ref: 'doc-1', qty_in: 1 }], status: 'ok' };
      if (op === 'warehouses/search') json = [{ ref: 'wh-2', name: 'Склад Шарапово' }];
      if (op === 'nomenclature/search') json = [{ ref: 'item-2', name: 'Клавиатура', code: 'CODE-2' }];
    }
    return route.fulfill({ json });
  });
  return op => calls.filter(c => op ? c.op === op : true);
}

const warehouse = page => page.getByRole('combobox', { name: 'Склад', exact: true });
const selectMovement = page => page.getByRole('button', { name: 'Показать движение этой позиции' }).first().click();
const firstBalance = page => page.getByText('Монитор 001', { exact: true }).first();

// Observe beyond the 300 ms debounce, including delayed requests triggered by a reset.
const settleSearch = page => page.waitForTimeout(475);

test('Из остатков в ведомость и обратно без поисков по готовым названиям', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  await page.goto(link());
  await expect(firstBalance(page)).toBeVisible();
  await settleSearch(page);
  await selectMovement(page);
  await expect(page.getByText('Перемещение 45')).toBeVisible();
  await settleSearch(page);
  expect(calls('movements').map(c => c.q)).toEqual([expect.objectContaining({
    branch_no: '10', warehouse_ref: 'wh-1', nomenclature_ref: 'item-1', series_ref: 'serial-0',
  })]);
  await page.getByRole('button', { name: 'Назад к остаткам' }).click();
  await expect(firstBalance(page)).toBeVisible();
  await settleSearch(page);
  expect(calls('balances')).toHaveLength(1);
  expect(calls().filter(c => c.op.endsWith('/search'))).toEqual([]);
});

test('Для площадки 3.0 не предлагается запуск общей синхронизации 2.0', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  await page.goto(link());
  await expect(firstBalance(page)).toBeVisible();
  expect(calls('catalog/status')[0]?.q.branch_no).toBe('10');
  await expect(page.getByText(/1С 3\.0/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Обновить справочники' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Склады уволенных', exact: true }).click();
  await expect(page.getByText('1С 2.0 · Склады уволенных', { exact: true })).toBeVisible();
  await expect.poll(() => calls('dismissed-warehouses').length).toBe(1);
  await expect(page.getByRole('button', { name: 'Обновить справочники' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Сверка Hub ↔ 1С', exact: true }).click();
  await expect(page.getByText('1С 2.0 · Общая сверка', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Обновить справочники' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Остатки', exact: true }).click();
  await expect(firstBalance(page)).toBeVisible();
  await expect(page.getByText(/1С 3\.0/).first()).toBeVisible();
  expect(calls('balances')).toHaveLength(1);
  expect(calls('catalog/sync')).toHaveLength(0);
});

test('На узком экране движение открывается из деталей строки с её серией и складом', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 840 });
  const calls = await prepareWarehouse(page);
  await page.goto(link());
  await page.getByRole('button', { name: 'Показать детали' }).click();
  await page.getByRole('button', { name: 'Движение', exact: true }).click();
  await expect(page.getByText('Перемещение 45')).toBeVisible();
  await expect(page.getByText('Приход 1,000')).toBeVisible();
  await page.getByRole('button', { name: 'Назад к остаткам' }).click();
  await expect(firstBalance(page)).toBeVisible();
  expect(calls('movements').map(c => [c.q.branch_no, c.q.warehouse_ref, c.q.series_ref]))
    .toEqual([['10', 'wh-1', 'serial-0']]);
  expect(calls('balances')).toHaveLength(1);
});

test('Открытая с клавиатуры сверка не загружается повторно при обновлении статуса каталога', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  await page.goto(link());
  await page.getByRole('button', { name: /Монитор 001/ }).press('Enter');
  await expect(page.getByRole('dialog', { name: /Сверка с Хабом/ })).toBeVisible();
  await expect.poll(() => calls('nomenclature/match-to-hub').length).toBe(1);
  const previous = calls('catalog/status').length;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('hub-realtime-integration-changed')));
  await expect.poll(() => calls('catalog/status').length).toBeGreaterThan(previous);
  await settleSearch(page);
  expect(calls('nomenclature/match-to-hub').map(c => [c.q.branch_no, c.q.nomenclature_ref, c.q.warehouse_name]))
    .toEqual([['10', 'item-1', 'Склад Вологда']]);
});

test('При смене базы не используются склад, филиал и строки предыдущего каталога', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  await page.goto(link());
  await expect(firstBalance(page)).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem('selected_database', 'MSK-ITINVENT');
    window.dispatchEvent(new CustomEvent('database-changed', { detail: { databaseId: 'MSK-ITINVENT' } }));
  });
  await expect(firstBalance(page)).toHaveCount(0);
  await expect(warehouse(page)).toHaveValue('');
  await expect(page).not.toHaveURL(/branchNo|warehouseRef|nomenclatureRef/);
  await expect(page.getByRole('button', { name: 'Обновить справочники' })).toBeVisible();
  expect(calls('balances')).toHaveLength(1);
});

test('Переход по истории на другой склад не принимает запоздалый результат', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  let pending;
  await page.route('**/api/v1/warehouse-1c/balances?*', route => {
    if (new URL(route.request().url()).searchParams.get('warehouse_ref') === 'wh-1') { pending = route; return; }
    return route.fallback();
  });
  await page.goto(link());
  await expect.poll(() => Boolean(pending)).toBe(true);
  await page.evaluate(target => {
    history.pushState({ ...history.state, key: 'target-wh2' }, '', target);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }, link({ branchNo: '33', warehouseRef: 'wh-2', warehouseName: 'Склад Шарапово' }));
  await pending.fulfill({ json: { items: balances({ warehouse_ref: 'wh-1' }) } });
  await expect(page.getByRole('cell', { name: 'Склад Шарапово' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Склад Вологда' })).toHaveCount(0);
  expect(calls('balances').map(c => c.q.branch_no)).toEqual(['33']);
  await expect(page).toHaveURL(/warehouseRef=wh-2/);
});

test('Очистка подсказки снимает загрузку и не возвращает старые варианты', async ({ page }) => {
  await prepareWarehouse(page);
  let pending;
  await page.route('**/api/v1/warehouse-1c/warehouses/search?*', route => { pending = route; });
  await page.goto('/warehouse-1c?branchNo=10');
  await warehouse(page).fill('Волог');
  await expect.poll(() => Boolean(pending)).toBe(true);
  await warehouse(page).fill('');
  await settleSearch(page);
  await pending.fulfill({ json: [{ name: 'Склад Вологда', ref: 'wh-1' }] });
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  await expect(page.getByRole('option', { name: 'Склад Вологда' })).toHaveCount(0);
});

test('После ручного выбора другого склада прежние итоги и строки скрыты до поиска', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  await page.goto(link());
  await expect(firstBalance(page)).toBeVisible();
  await warehouse(page).fill('Шарап');
  await page.getByRole('option', { name: 'Склад Шарапово' }).click();
  await expect(firstBalance(page)).toHaveCount(0);
  await expect(page.getByText(/Итого \(/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Найти', exact: true }).click();
  await expect(page.getByRole('cell', { name: 'Склад Шарапово' })).toBeVisible();
  await settleSearch(page);
  expect(calls('warehouses/search').map(c => c.q.q)).toEqual(['Шарап']);
  expect(calls('balances').map(c => c.q.warehouse_ref)).toEqual(['wh-1', 'wh-2']);
});

for (const tab of ['balances', 'movements']) {
  test('Ошибка ' + tab + ' не выглядит как подтверждённое отсутствие данных', async ({ page }) => {
    await prepareWarehouse(page);
    await page.route('**/api/v1/warehouse-1c/' + tab + '?*', route =>
      route.fulfill({ status: 500, json: { detail: 'Не удалось прочитать склад' } }));
    await page.goto(link({ tab }));
    await expect(page.getByRole('alert').filter({ hasText: /Не удалось/ }).first()).toBeVisible();
    await expect(page.getByText(/По заданному фильтру|Найдено позиций: 0|Найдено движений: 0/)).toHaveCount(0);
  });
}

test('Возврат из ведомости сохраняет полный исходный список без подстановки первой позиции', async ({ page }) => {
  const calls = await prepareWarehouse(page, 3);
  await page.goto(link({ nomenclatureRef: '', nomenclatureName: '', nomenclatureCode: '' }));
  await expect(firstBalance(page)).toBeVisible();
  await selectMovement(page);
  await expect(page.getByText('Перемещение 45')).toBeVisible();
  await page.getByRole('button', { name: 'Назад к остаткам' }).click();
  await expect(page.getByText('Монитор 003')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Номенклатура', exact: true })).toHaveValue('');
  await expect(page).not.toHaveURL(/nomenclatureRef/);
  expect(calls('balances')).toHaveLength(1);
});

test('При выборе другой номенклатуры старый серийный номер не попадает в ведомость', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  await page.goto(link({ tab: 'movements', seriesRef: 'serial-7', seriesName: 'SN-7' }));
  await expect(page.getByText('Перемещение 45')).toBeVisible();
  await page.getByRole('combobox', { name: /Номенклатура/ }).fill('Клав');
  await page.getByRole('option', { name: /Клавиатура/ }).click();
  await expect(page.getByText(/Серия\/партия/)).toHaveCount(0);
  await expect(page.getByText('Перемещение 45')).toHaveCount(0);
  await page.getByRole('button', { name: 'Найти', exact: true }).click();
  await expect(page.getByText('Перемещение 45')).toBeVisible();
  expect(calls('movements').map(c => [c.q.nomenclature_ref, c.q.series_ref])).toEqual([['item-1', 'serial-7'], ['item-2', '']]);
});

test('Изменение поискового текста во время запроса разрешает новый поиск без ожидания старого', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  let pending;
  await page.route('**/api/v1/warehouse-1c/balances?*', route => {
    if (new URL(route.request().url()).searchParams.get('q') === 'ПК') { pending = route; return; }
    return route.fallback();
  });
  await page.goto('/warehouse-1c?branchNo=10');
  const input = page.getByRole('textbox', { name: 'Текстовый поиск' });
  const button = page.getByRole('button', { name: 'Найти', exact: true });
  await input.fill('ПК');
  await button.click();
  await expect.poll(() => Boolean(pending)).toBe(true);
  await input.fill('Монитор');
  await expect(button).toBeEnabled();
  await button.click();
  await expect(firstBalance(page)).toBeVisible();
  await pending.fulfill({ json: { items: [] } });
  await settleSearch(page);
  expect(calls('balances').map(c => c.q.q)).toEqual(['Монитор']);
  await expect(firstBalance(page)).toBeVisible();
});

test('Повреждённая ссылка филиала не открывает общий склад', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  for (const branchNo of ['abc', '0', '-1', '']) {
    await page.goto(link({ branchNo }));
    await expect(page.getByText(/В ссылке указан неверный номер филиала/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Обновить справочники' })).toHaveCount(0);
  }
  expect(calls()).toEqual([]);
});

test('Для филиала 2.0 при обновлении справочников сохраняется номер филиала', async ({ page }) => {
  const calls = await prepareWarehouse(page);
  await page.goto(link({ branchNo: '11' }));
  await expect(firstBalance(page)).toBeVisible();
  await expect(page.getByText('Кэш справочников 1С 2.0')).toBeVisible();
  await page.getByRole('button', { name: 'Обновить справочники' }).click();
  await expect.poll(() => calls('catalog/sync').map(c => [c.q.branch_no, c.db])).toEqual([['11', 'OBJ-ITINVENT']]);
});
