import { test, expect } from '@playwright/test';

// Вкладка «Компьютеры»: фоновое обновление не обрезает уже подгруженный список,
// а возврат на вкладку не дублирует запрос. Все API-ответы — изолированные фикстуры.
test.skip(process.env.E2E_LOCAL !== '1', 'Computers list runs against isolated API fixtures (E2E_LOCAL=1)');
test.use({ serviceWorkers: 'block' });

const user = { id: 7, username: 'computers-e2e', role: 'admin', is_active: true };

function makeComputers(count) {
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const num = String(n).padStart(3, '0');
    const hex = n.toString(16).toUpperCase().padStart(4, '0');
    return {
      hostname: `PC-${num}`,
      mac_address: `AA-BB-CC-00-${hex.slice(0, 2)}-${hex.slice(2, 4)}`,
      status: 'online',
      age_seconds: 60,
      branch_name: 'Тест',
      location_name: 'Офис',
      database_id: 'ITINVENT',
      database_name: 'Основная БД',
      user_full_name: 'Сотрудник',
      user_login: 'employee',
      ip_primary: `10.10.0.${(n % 200) + 1}`,
      has_hardware_changes: false,
      security: {},
      software_inventory: { collected_at: 1710000000, items: [] },
      user_profile_sizes: { collected_at: 1710000000, profiles_count: 0, total_size_bytes: 0, profiles: [] },
    };
  });
}

function serveSearch(ctrl, url) {
  const params = new URL(url).searchParams;
  const offset = Number(params.get('offset') || 0);
  const limit = Number(params.get('limit') || 50);
  const items = ctrl.computers.slice(offset, offset + limit).map((pc, idx) => (
    ctrl.marker && offset === 0 && idx === 0 ? { ...pc, user_full_name: 'Фоновое обновление' } : pc
  ));
  const end = offset + items.length;
  const hasMore = end < ctrl.computers.length;
  return {
    items,
    total: ctrl.computers.length,
    limit,
    offset,
    has_more: hasMore,
    next_offset: hasMore ? end : null,
    summary: {
      total: ctrl.computers.length,
      unassigned: 0,
      statuses: { online: ctrl.computers.length, stale: 0, offline: 0, unknown: 0 },
      branches: { 'Тест': ctrl.computers.length },
      outlook: {},
    },
  };
}

async function prepare(page, computers, { clock = false, identity = user } = {}) {
  const ctrl = { computers, calls: [], held: [], shouldHold: null, marker: false };
  if (clock) await page.clock.install();
  await page.addInitScript((identity) => {
    localStorage.setItem('user', JSON.stringify(identity));
    localStorage.setItem('hubit:desktop-handoff', 'never');
  }, identity);
  // Ни один запрос не уходит за пределы локального стека.
  await page.route('**/*', (route) => (new URL(route.request().url()).hostname === '127.0.0.1' ? route.fallback() : route.abort()));
  await page.route('**/api/v1/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/v1/auth/me*', (route) => route.fulfill({ json: identity }));
  await page.route('**/api/v1/inventory/computers/search*', (route) => {
    const url = route.request().url();
    const params = new URL(url).searchParams;
    ctrl.calls.push({ offset: Number(params.get('offset')), limit: Number(params.get('limit')) });
    if (ctrl.shouldHold && ctrl.shouldHold(url)) {
      ctrl.held.push({ route, url });
      return undefined;
    }
    return route.fulfill({ json: serveSearch(ctrl, url) });
  });
  return ctrl;
}

async function setVisibility(page, value) {
  await page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
}

async function openFromLink(page, mac) {
  await page.goto(`/computers?open=${encodeURIComponent(mac)}`, { waitUntil: 'commit' });
}

test('saved full report with skipped accounts explains the missing section', async ({ page }) => {
  const [pc] = makeComputers(1);
  await prepare(page, [pc], { identity: { ...user, permissions: ['computers.read', 'computers.manage'] } });
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, route => route.fulfill({ json: {
    ...pc, last_full_snapshot_at: 1797940821,
    agent_runtime: { agent_version: '1.4.46', collector_skipped: { windows_accounts: 'InvalidDataException' } },
  } }));
  await openFromLink(page, pc.mac_address);
  const drawer = page.getByTestId('computer-drawer');
  await drawer.getByRole('tab', { name: 'Защита' }).click();
  const panel = drawer.getByRole('region', { name: 'Учётные записи' });
  await expect(panel).toContainText('Полный отчёт сохранён, но агент не смог собрать сведения об учётных записях.');
  await expect(panel).not.toContainText('1.4.45');
});

for (const width of [320, 1280]) {
  test(`account policy and fleet quick filter at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    const [pc] = makeComputers(1);
    await prepare(page, [pc], { identity: { ...user, permissions: ['computers.read', 'computers.manage'] } });
    await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, route => route.fulfill({ json: {
      ...pc,
      windows_accounts: { partial: true, policy: {
        domain_joined: false, auto_logon: false, min_length: 0, complexity: true,
        max_age_days: 48, security_log: 'limited', laps_log: 'unavailable',
        password_changes: [{ at: 1735689600, fields: ['PasswordProperties'] }],
      }, items: [
        { name: 'local-test', kind: 'local', enabled: true, direct_admin: true, password_required: false, password_expires: false },
        { name: 'second-local', kind: 'local', enabled: true, password_required: true, password_last_set: 1735689600,
          locked: true, account_changes: [1735689600] },
        { name: 'inactive', kind: 'local', enabled: false },
        { name: 'ORG\\long-profile-name-with-no-local-password-information', kind: 'domain' },
      ] },
    } }));
    await openFromLink(page, pc.mac_address);
    const drawer = page.getByTestId('computer-drawer');
    await drawer.getByRole('tab', { name: 'Защита' }).click();
    const panel = drawer.getByRole('region', { name: 'Учётные записи' });
    await expect(panel.getByText('Пароль необязателен', { exact: true })).toHaveCount(1);
    await expect(panel.locator('summary').getByText('Бессрочный')).toBeVisible();
    await expect(panel.getByText('Доменный профиль')).toBeVisible();
    await expect(panel.getByText('Часть сведений получить не удалось.')).toBeVisible();
    await expect(panel.getByText('0 симв.', { exact: true })).toBeVisible();
    await expect(panel.getByText('Отключена', { exact: true })).toBeVisible();
    await expect(panel.getByText('Заблокирована', { exact: true }).filter({ visible: true })).toHaveCount(1);
    const history = panel.locator('summary').filter({ hasText: 'Политика паролей' });
    await history.focus();
    await page.keyboard.press('Enter');
    await expect(panel.getByText(/Свойства пароля/)).toBeVisible();
    await expect(panel.getByText(/Проверена только часть журнала/)).toBeVisible();
    await history.press('Enter');
    await panel.getByRole('button', { name: /^Без даты смены/ }).click();
    await expect(panel.getByRole('status')).toContainText('Показано: 1 из 4');
    await expect(panel.getByText('local-test', { exact: true })).toBeVisible();
    await expect(panel.getByText('inactive', { exact: true })).toHaveCount(0);
    const find = panel.getByRole('searchbox', { name: 'Поиск по имени учётной записи' });
    await find.fill('SECOND');
    await expect(panel.getByText('Нет совпадений')).toBeVisible();
    await panel.getByRole('button', { name: 'Сбросить фильтры' }).click();
    await expect(find).toHaveValue('');
    await panel.getByRole('button', { name: /^Администраторы/ }).press('Space');
    await expect(panel.getByRole('status')).toContainText('Показано: 1 из 4');
    await panel.getByRole('button', { name: /^Все / }).click();
    await find.fill('SECOND');
    await expect(panel.getByRole('status')).toContainText('Показано: 1 из 4');
    await panel.locator('summary').filter({ hasText: 'second-local' }).press('Enter');
    await expect(panel.getByText('Не проверялся', { exact: true })).toBeVisible();
    await expect(panel.getByText(/Изменения записи · 4738:/)).toBeVisible();
    await find.fill('');
    await expect(panel.getByRole('status')).toContainText('Показано: 4 из 4');
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await drawer.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await drawer.getByRole('button', { name: 'Закрыть карточку' }).click();
    await page.getByRole('button', { name: /^Фильтры/ }).click();
    const next = page.waitForRequest(req => req.url().includes('/computers/search')
      && new URL(req.url()).searchParams.get('quick') === 'account_admin_optional');
    const filter = page.getByRole('button', { name: /^Администратор без требования пароля/ });
    await filter.focus();
    await page.keyboard.press('Enter');
    await next;
  });

  test(`hardware inbox keeps unread changes until acknowledged at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    const pcs = makeComputers(51);
    const now = Math.floor(Date.now() / 1000);
    for (const index of [0, 1, 50]) Object.assign(pcs[index], { has_hardware_changes: true, last_change_at: now - 100 + index });
    await prepare(page, pcs);
    await page.route('**/api/v1/inventory/changes*', route => route.fulfill({ json: { totals: { changed_24h: 7, changed_7d: 12, changed_30d: 20 } } }));
    await page.goto('/computers');
    const trigger = page.getByRole('button', { name: /^Изменения оборудования, ПК с новыми изменениями: / });
    await expect(trigger).toHaveAccessibleName(/: 2$/);
    await expect(page.getByText(/Новые изменения оборудования на ПК/)).toHaveCount(0);
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Изменения оборудования' });
    await expect(dialog.getByRole('button', { name: /PC-00/ }).first()).toContainText('PC-002');
    await expect(dialog.getByText('За сутки')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAccessibleName(/: 2$/);
    await trigger.click();
    await dialog.getByRole('button', {name:/PC-002/}).click();
    await expect(page.getByRole('tab', { name: 'Оборудование', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button',{name:'Закрыть карточку'}).click();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAccessibleName(/: 1$/);
    await trigger.click();
    await dialog.getByRole('button', { name: 'Отметить показанные' }).click();
    await expect(trigger).toHaveAccessibleName(/: 0$/);
    await page.reload();
    await expect(page.getByRole('button',{ name: 'PC-001', exact: true })).toBeVisible();
    await expect(trigger).toHaveAccessibleName(/: 0$/);
    await page.getByRole('button', { name: 'Загрузить ещё' }).click();
    await expect(trigger).toHaveAccessibleName(/: 1$/);
    await trigger.click();
    await expect(dialog.getByRole('button', {name:/PC-051/})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('workspace keeps package filters stable, analytics scoped and view preferences across reload', async ({ page }) => {
  const ctrl = await prepare(page, makeComputers(2));
  let catalogs = 0;
  const queries = [];
  await page.route('**/api/v1/scan/computer-updates/catalog*', (route) => {
    catalogs += 1;
    return route.fulfill({ json: { agent: {}, desktop: { version: '0.1.57' } } });
  });
  await page.route('**/api/v1/inventory/computers/summary*', (route) => {
    const analytics = new URL(route.request().url()).searchParams.get('analytics');
    return route.fulfill({ json: {
      total: 2, counts: { updates: 1 }, branches: { Тест: 2 },
      software: analytics === 'true' ? [{ name: 'Writer', count: 2 }] : [],
    } });
  });
  await page.route('**/api/v1/inventory/computers/search*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    queries.push([params.get('quick'), params.get('desktop_target')]);
    return route.fallback();
  });
  await page.goto('/computers');
  await page.getByRole('button', { name: /Обновления\s*1/ }).click();
  await expect.poll(() => queries.some(([filter, version]) => filter === 'updates' && version === '0.1.57')).toBe(true);
  await page.getByRole('button', { name: 'Аналитика' }).click();
  await expect(page.getByText('Writer', { exact: true })).toBeVisible();
  expect(catalogs).toBe(1);
  expect(ctrl.calls).toHaveLength(2);
  await page.getByRole('button', { name: 'Колонки таблицы' }).click();
  await page.getByRole('menuitem', { name: 'MAC', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Плитки' }).click();
  const group = page.getByRole('button', { name: /Офис.*2 ПК/ });
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Плитки' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Таблица' }).click();
  await expect(page.getByRole('columnheader', { name: 'MAC', exact: true })).toBeVisible();
});

test('background refresh keeps the rows the user already paged in', async ({ page }) => {
  const ctrl = await prepare(page, makeComputers(260), { clock: true });
  await page.goto('/computers');

  // Подгрузка страниц идёт явной кнопкой: ждём полный список (260 записей).
  await expect(page.getByRole('button', { name: 'PC-001', exact: true })).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole('button', { name: /^PC-\d{3}$/ })).toHaveCount(50);
  for (let i = 0; i < 5; i += 1) {
    await page.getByRole('button', { name: 'Загрузить ещё', exact: true }).click();
    const expected = Math.min(260, 50 * (i + 2));
    await expect(page.getByRole('button', { name: /^PC-\d{3}$/ })).toHaveCount(expected);
  }
  await expect(page.getByRole('button', { name: /^PC-\d{3}$/ })).toHaveCount(260);
  await expect(page.getByRole('button', { name: 'Загрузить ещё', exact: true })).toHaveCount(0);

  // Фоновый опрос на 120 с: голова списка запрашивается лимитом 200, хвост из 60 записей должен остаться.
  ctrl.marker = true;
  await page.clock.runFor(121_000);
  await expect.poll(() => ctrl.calls.some((call) => call.offset === 0 && call.limit === 200)).toBe(true);
  await expect(page.getByText('Фоновое обновление', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^PC-\d{3}$/ })).toHaveCount(260);
});

test('returning to the tab does not duplicate a recent or in-flight computers request', async ({ page }) => {
  const ctrl = await prepare(page, makeComputers(3), { clock: true });
  await page.goto('/computers');
  await expect(page.getByRole('button', { name: 'PC-001', exact: true })).toBeVisible();
  const initial = ctrl.calls.length;

  // Данные свежие (< 30 с): возврат на вкладку не запрашивает список повторно.
  await setVisibility(page, 'hidden');
  await setVisibility(page, 'visible');
  await page.waitForTimeout(800);
  expect(ctrl.calls.length).toBe(initial);

  // Запрос уже идёт (ручное обновление держим открытым): возврат не добавляет второй.
  ctrl.shouldHold = () => true;
  await page.getByRole('button', { name: 'Обновить данные', exact: true }).click();
  await expect.poll(() => ctrl.held.length).toBe(1);
  await setVisibility(page, 'hidden');
  await setVisibility(page, 'visible');
  await page.waitForTimeout(800);
  expect(ctrl.calls.length).toBe(initial + 1);

  ctrl.shouldHold = null;
  for (const entry of ctrl.held.splice(0)) {
    await entry.route.fulfill({ json: serveSearch(ctrl, entry.url) });
  }
  await expect(page.getByRole('button', { name: 'PC-001', exact: true })).toBeVisible();
});

test('returning to the tab after 30 s reloads the list once', async ({ page }) => {
  const ctrl = await prepare(page, makeComputers(3), { clock: true });
  await page.goto('/computers');
  await expect(page.getByRole('button', { name: 'PC-001', exact: true })).toBeVisible();
  const initial = ctrl.calls.length;

  // Прошло больше 30 с, опрос (120 с) ещё не сработал: возврат обновляет список ровно один раз.
  await page.clock.runFor(31_000);
  await setVisibility(page, 'hidden');
  await setVisibility(page, 'visible');
  await expect.poll(() => ctrl.calls.length).toBe(initial + 1);
  await page.waitForTimeout(500);
  expect(ctrl.calls.length).toBe(initial + 1);
});

test('software history filters previous versions without losing the current list', async ({ page }) => {
  const [pc] = makeComputers(1);
  await prepare(page, [pc]);
  const at = 1797234100;
  const events = [
    { name: 'Writer', publisher: 'Office Lab', scope: 'machine', kind: 'version', before: '2.1', after: '2.4', at },
    { name: 'Editor', scope: 'portable', kind: 'appeared', after: '3.2', at },
    { name: 'Old Reader', scope: 'user', kind: 'missing', before: '1.0', at },
    { name: 'Notes', scope: 'store', kind: 'metadata', before: '', after: '1.9', at },
    ...[1, 2, 3].map((i) => ({ name: `App ${i}`, scope: 'machine', kind: 'appeared', after: '4', at: at - 86400 })),
  ];
  const data = {
    ...pc, software_inventory: { collected_at: at, items: [{ display_name: 'Writer', display_version: '2.4' }],
      portable: { items: [{ display_name: 'Editor', display_version: '3.2' }] } },
    software_history: { state: 'compared', portable_compared: true, compared_from: at - 86400, events },
  };
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: data }));
  await page.goto(`/computers?open=${pc.mac_address}`);
  const drawer = page.getByTestId('computer-drawer');
  await drawer.getByRole('tab', { name: 'ПО', exact: true }).click();
  const card = drawer.getByTestId('computer-software');
  const toggle = card.getByRole('button', { name: 'История (7)' });
  await expect(card.getByRole('cell', { name: '2.4', exact: true })).toBeVisible();
  await toggle.focus();
  await toggle.press('Enter');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const history = card.getByRole('region', { name: 'История изменений ПО' });
  await expect(history.getByText('2.1 → 2.4')).toBeVisible();
  await expect(history.getByText('Прежняя версия: 1.0')).toBeVisible();
  await expect(history.getByText('не указана → 1.9')).toBeVisible();
  await page.setViewportSize({ width: 320, height: 900 });
  await expect.poll(() => card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await card.getByRole('button', { name: 'Далее: истории ПО' }).click();
  await expect(history.getByText('App 3')).toBeVisible();
  const filter = card.getByRole('textbox', { name: 'Название, версия или издатель' });
  await filter.fill('2.1');
  await expect(history.getByText('Изменений: 1 из 7')).toBeVisible();
  await expect(history.getByText('Writer')).toBeVisible();
  const only = card.getByRole('checkbox', { name: 'Только portable' });
  await only.press('Space');
  await expect(history.getByText('Изменений по выбранным условиям нет.')).toBeVisible();
  await filter.fill('');
  await expect(history.getByText('Editor')).toBeVisible();
  await expect(history.getByText('Writer')).toHaveCount(0);
  await toggle.press('Space');
  await expect(card.getByRole('cell', { name: '3.2', exact: true })).toBeVisible();
  await expect(card.getByRole('cell', { name: '2.4', exact: true })).toHaveCount(0);
});

test('portable versions stay distinguishable from installed copies in the computer card', async ({ page }) => {
  const computers = makeComputers(1);
  await prepare(page, computers);
  const pc = computers[0];
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: {
    ...pc, software_inventory: {
      items: [{ display_name: 'Fixture Writer', display_version: '2.0' }],
      portable: { items: [{ display_name: 'Fixture Writer', display_version: '3.2' }] },
    },
  } }));
  await page.goto('/computers');
  await page.getByRole('button', { name: pc.hostname, exact: true }).click();
  await page.getByRole('tab', { name: 'ПО', exact: true }).click();
  const card = page.getByTestId('computer-software');
  await expect(card.getByRole('cell', { name: '2.0', exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const only = card.getByRole('checkbox', { name: 'Только portable' });
  await only.focus();
  await only.press('Space');
  await expect(only).toBeChecked();
  await expect(card.getByRole('cell', { name: '2.0', exact: true })).toHaveCount(0);
  await expect(card.getByRole('row').filter({ hasText: 'Portable' })).toContainText('3.2');
  const filter = card.getByRole('textbox', { name: 'Название, версия или издатель' });
  await filter.fill('2.0');
  await expect(card.getByText('Программ по выбранным условиям нет.')).toBeVisible();
  await filter.fill('3.2');
  await expect(card.getByRole('cell', { name: '3.2', exact: true })).toBeVisible();
});

test('computer drawer at 320px supports retry, tabs, derived disk usage and keyboard close', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  const computers = makeComputers(1);
  await prepare(page, computers);
  const pc = computers[0];
  let failed = true;
  let detailCalls = 0;
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => {
    detailCalls += 1;
    if (failed) return route.fulfill({ status: 500, json: { detail: 'fixture failure' } });
    return route.fulfill({ json: {
      ...pc,
      logical_disks: [{ mountpoint: 'C:\\', total_gb: 512, free_gb: 128, fstype: 'NTFS' }],
      storage: [{
        display_name: 'Fixture NVMe', serial_number: 'SN-1', health_status: 'Unhealthy',
        media_type: 'SSD', bus_type: 'NVMe', size_bytes: 512 * (1024 ** 3), temperature: null, wear_out_percentage: null,
      }],
      monitors: [],
    } });
  });

  await openFromLink(page, pc.mac_address);
  const drawer = page.getByTestId('computer-drawer');
  await expect(drawer.getByRole('alert')).toContainText('Не удалось загрузить карточку компьютера', { timeout: 45_000 });
  expect(detailCalls).toBe(1);
  failed = false;
  await drawer.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(drawer.getByText('Пользователь и сеть', { exact: true })).toBeVisible();
  expect(detailCalls).toBe(2);

  const systemTab = drawer.getByRole('tab', { name: 'Оборудование', exact: true });
  await systemTab.click();
  const systemPanel = drawer.getByRole('tabpanel');
  await expect(systemPanel).toContainText('384 / 512 ГБ');
  await expect(systemPanel).toContainText('75%');
  await expect(systemPanel.getByText('Unhealthy', { exact: true })).toBeVisible();
  await expect(systemPanel).toContainText('Проблемных: 1');
  await expect(systemPanel.getByText(/Износ:|Температура:/)).toHaveCount(0);

  await systemTab.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(drawer.getByRole('tab', { name: 'Файлы', exact: true })).toHaveAttribute('aria-selected', 'true');
  await drawer.getByRole('tab', { name: 'ПО', exact: true }).click();
  await expect(drawer.getByRole('tab', { name: 'ПО', exact: true })).toHaveAttribute('aria-selected', 'true');
  await drawer.getByRole('tab', { name: 'Защита', exact: true }).click();
  await expect(drawer.getByRole('tab', { name: 'Защита', exact: true })).toHaveAttribute('aria-selected', 'true');
  expect(await drawer.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('computer-drawer')).toHaveCount(0);
});

for (const viewport of [{ width: 1280, height: 900 }, { width: 375, height: 812 }]) {
  test(`profile refresh updates the open card at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const computers = makeComputers(1);
    await prepare(page, computers, { clock: true });
    const pc = computers[0];
    let calls = 0;
    let ready = false;
    await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => {
      calls += 1;
      return route.fulfill({ json: {
        ...pc,
        agent_runtime: ready ? { agent_version: '1.4.29' } : { agent_version: '1.4.29', profile_refresh_pending: true },
        ops_health: { pending_reboot: true, pending_reboot_reasons: ready
          ? ['windows_update_reboot_required', 'pending_file_rename']
          : ['pending_file_rename'] },
        user_profile_sizes: {
          collected_at: ready ? 1_710_100_012 : 1_710_100_000,
          duration_ms: ready ? 1500 : 2000,
          profiles: [{ user_name: ready ? 'newfixture' : 'oldfixture', total_size_bytes: ready ? 333 : 222 }],
        },
      } });
    });
    await openFromLink(page, pc.mac_address);
    await page.getByRole('tab', { name: 'Файлы', exact: true }).click();
    await expect(page.getByText('Идёт пересчёт. Показаны предыдущие размеры профилей.')).toBeVisible();
    await expect(page.getByText('oldfixture', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Обзор', exact: true }).click();
    const overviewPanel = page.getByRole('tabpanel');
    await expect(overviewPanel.getByText('Ожидаются операции с файлами при перезагрузке')).toBeVisible();
    expect(calls).toBe(1);

    ready = true;
    await page.clock.runFor(10_001);
    await expect(overviewPanel.getByText('Для завершения обновлений Windows нужна перезагрузка')).toBeVisible();
    await expect(page.getByText('windows_update_reboot_required')).toHaveCount(0);
    await page.getByRole('tab', { name: 'Файлы', exact: true }).click();
    await expect(page.getByText('newfixture', { exact: true })).toBeVisible();
    await expect(page.getByText('oldfixture', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Время подсчёта: 1,5 с')).toBeVisible();
    // После завершения пересчёта разделные кэши инвалидированы: повторный вход во «Файлы»
    // перечитывает раздел — это ожидаемо. Главное: поллинг останавливается.
    await expect.poll(() => calls).toBeGreaterThanOrEqual(2);
    const settledCalls = calls;
    await page.clock.runFor(30_000);
    expect(calls).toBe(settledCalls);
  });
}

test('profile refresh without cached sizes does not present zero as measured', async ({ page }) => {
  const computers = makeComputers(1);
  await prepare(page, computers, { clock: true });
  const pc = computers[0];
  let calls = 0;
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => {
    calls += 1;
    return route.fulfill({ json: {
      ...pc, agent_runtime: { profile_refresh_pending: true }, user_profile_sizes: { collected_at: 0, profiles: [] },
    } });
  });
  await openFromLink(page, pc.mac_address);
  await page.getByRole('tab', { name: 'Файлы', exact: true }).click();
  await expect(page.getByText('Агент подсчитывает размеры профилей.')).toBeVisible();
  await expect(page.getByText('Профилей: 0', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Размеры профилей еще не собраны.')).toHaveCount(0);
  await expect(page.getByText('Скрыть системные', { exact: true })).toHaveCount(0);
  expect(calls).toBe(1);
  await page.keyboard.press('Escape');
  await expect(page.getByText('Агент подсчитывает размеры профилей.')).toHaveCount(0);
  await page.clock.runFor(30_000);
  expect(calls).toBe(1);
});

test('profile refresh expires without losing cached sizes', async ({ page }) => {
  const computers = makeComputers(1);
  await prepare(page, computers, { clock: true });
  const pc = computers[0];
  let calls = 0;
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => {
    calls += 1;
    return route.fulfill({ json: {
      ...pc,
      agent_runtime: { profile_refresh_pending: true },
      user_profile_sizes: {
        collected_at: 1_710_100_000,
        profiles: [{ user_name: 'oldfixture', total_size_bytes: 222 }],
      },
    } });
  });
  await openFromLink(page, pc.mac_address);
  await page.getByRole('tab', { name: 'Файлы', exact: true }).click();
  await expect(page.getByText('Идёт пересчёт. Показаны предыдущие размеры профилей.')).toBeVisible();
  await page.clock.runFor(180_001);
  await expect(page.getByText('Свежие размеры не получены. Откройте карточку позже.')).toBeVisible();
  await expect(page.getByText('oldfixture', { exact: true })).toBeVisible();
  const callsAtExpiry = calls;
  expect(callsAtExpiry).toBeLessThanOrEqual(19);
  await page.clock.runFor(30_000);
  expect(calls).toBe(callsAtExpiry);
});

for (const viewport of [{ width: 1280, height: 900 }, { width: 375, height: 812 }, { width: 320, height: 800 }]) {
  test(`diagnostics and manual report request at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const computers = makeComputers(1);
    const pc = computers[0];
    const token = 'a'.repeat(32);
    let detailCalls = 0;
    let posts = 0;
    await prepare(page, computers, { clock: true });
    await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => {
      detailCalls += 1;
      return route.fulfill({ json: {
        ...pc,
        report_type: 'heartbeat',
        last_seen_at: 1710100100,
        last_full_snapshot_at: 1710100000,
        software_inventory: { collected_at: 1710000000, items: [] },
        agent_runtime: {
          inventory_refresh_supported: true,
          inventory_ws_connected: true,
          inventory_ws_sampled_at: 1710100099,
          agent_version: '1.4.33',
          sidecars: { scan: { alive: true } },
          scan_outbox_depth: 0,
          scan_dead_letter_depth: 0,
          collection_ms: 300,
          collector_ms: { host: 236 },
        },
        last_inventory_refresh_id: detailCalls >= 3 ? token : 'b'.repeat(32),
        diagnostics: {
          issues: [{ code: 'disk_low', severity: 'warning', title: 'Заканчивается место', action: 'Проверьте диск', confirmed: false }],
          disk_forecast: { days_left: 12, gb_per_day: 1.2, days_observed: 8 },
          scan_observation: { state: 'acknowledged', version: '1.4.33', at: 1710100099, last_ok_at: 1710100099, alive: true },
          refresh_progress: detailCalls > 1 ? {
            id: token,
            offered_at: 1710100101,
            completed_at: detailCalls >= 3 ? 1710100105 : null,
          } : null,
        },
        hardware_passport: { board: 'Fixture board', bios: 'Fixture BIOS', ram_slots_total: 4, ram_slots_used: 2, ram_slots_free: 2, ram_modules: [{ slot: 'DIMM1', type: 'DDR4', capacity_bytes: 8589934592, speed_mhz: 3200 }], graphics: [null, { name: {}, memory_bytes: 'invalid' }], printers: [{ name: 'Fixture printer', status: 3, offline: true }], batteries: [{ name: 'Fixture battery', status: 2 }] },
        resource_history: [
          { at: 1710099600 },
          { at: 1710099660, cpu_pct: 21, free_gb: 12, ram_pct: 60, temp_c: 43 },
          { at: 1710099720, cpu_pct: 22, free_gb: 12.1, ram_pct: 61 },
          { at: 1710099780, cpu_pct: 23, free_gb: 12.2, ram_pct: 62 },
          { at: 1710099840, cpu_pct: 24, free_gb: 12.3, ram_pct: 63, wear_pct: 8 },
          { at: 1710099900, cpu_pct: 25, free_gb: 12.4, ram_pct: 64 },
        ],
        recent_changes: [{ detected_at: 1710100000, change_types: ['system'] }],
      } });
    });
    await page.route(`**/api/v1/inventory/computers/${pc.mac_address}/refresh*`, (route) => {
      posts += 1;
      return route.fulfill({ json: { id: posts === 1 ? token : 'c'.repeat(32), requested_at: 100, expires_at: 700 } });
    });
    const panel = await openDiagnosticsPanel(page, pc.mac_address);
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('heading', { name: 'Диагностика', exact: true })).toBeVisible();
    await expect(panel.getByText('Агент 1.4.33', { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Связь и доставка', exact: true }).click();
    await expect(panel.getByRole('region', { name: 'Scan', exact: true })).toContainText('Ответ получен');
    await expect(panel.getByRole('region', { name: 'Inventory', exact: true })).toContainText('Без повторной отправки: нет данных');
    await expect(panel.getByText('WebSocket на момент проверки', { exact: true })).toBeVisible();
    await expect(panel.getByText(/Подключён ·/)).toBeVisible();
    await expect(panel.getByText('Версии совпадают', { exact: true })).toBeVisible();
    await expect(panel.getByText('Запущен', { exact: true })).toBeVisible();
    await expect(panel.getByText(/Прогноз диска: 12 дн/)).toBeVisible();
    await panel.getByRole('button', { name: 'Отчёт агента', exact: true }).click();
    await expect(panel.locator('dd', { hasText: 'Короткий отклик' })).toBeVisible();
    await expect(panel.locator('dd', { hasText: 'Полный отчёт' })).toHaveCount(0);
    await expect(panel.getByText('236 мс', { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Оборудование', exact: true }).click();
    await expect(panel.getByText(/Fixture board/)).toBeVisible();
    await expect(panel.getByText(/Fixture battery/)).toBeVisible();
    await expect(panel.getByText(/питание от сети/)).toBeVisible();
    await panel.getByRole('button', { name: 'Принтеры', exact: true }).click();
    const printerRow = panel.locator('li', { hasText: 'Fixture printer' });
    await expect(printerRow).toContainText('автономный режим');
    await expect(printerRow).toContainText('готов');
    await panel.getByRole('button', { name: 'Учёт и изменения', exact: true }).click();
    await expect(panel.getByText(/конфигурация ПК/)).toBeVisible();
    await expect(panel.getByRole('cell', { name: '12,4', exact: true })).toHaveCount(0);
    await panel.getByRole('button', { name: 'История ресурсов', exact: true }).click();
    await expect(panel.getByRole('cell', { name: '12,4', exact: true })).toBeVisible();
    await expect(panel.getByText('1 / 2', { exact: true })).toBeVisible();
    await expect(panel.getByText(/Температура 43 °C/)).toBeVisible();
    await panel.getByRole('button', { name: 'Следующие замеры', exact: true }).click();
    await expect(panel.getByText('2 / 2', { exact: true })).toBeVisible();
    await expect(panel.getByRole('cell', { name: '—', exact: true })).toHaveCount(3);
    const overflow = await panel.locator('.MuiTableContainer-root').evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    expect(posts).toBe(0);
    await panel.getByRole('button', { name: 'Запросить отчёт' }).click();
    await expect(panel.getByText('Ждём отчёт агента')).toBeVisible();
    await expect(panel.getByText(/Ожидание до \d{2}:\d{2}:\d{2}\./)).toBeVisible();
    expect(posts).toBe(1);
    await expect(panel.getByRole('list', { name: 'Ход запроса отчёта' })).toContainText('Запрос создан');
    await page.clock.runFor(2_001);
    await expect.poll(() => detailCalls).toBe(2);
    await expect(panel.getByText('Сервер передал запрос в ответе Inventory')).toBeVisible();
    await expect(panel.getByText('Полный отчёт сохранён')).toHaveCount(0);
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.clock.runFor(4_001);
    await expect(panel.getByText('Данные обновлены агентом')).toBeVisible();
    expect(detailCalls).toBe(3);
    const requestButton = panel.getByRole('button', { name: 'Запросить отчёт' });
    await requestButton.click();
    await expect(panel.getByText('Ждём отчёт агента')).toBeVisible();
    await expect(requestButton).toBeFocused();
    await expect(requestButton).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Enter');
    expect(posts).toBe(2);
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await page.clock.runFor(30_000);
    expect(detailCalls).toBe(3);
  });
}

test('fleet diagnostic filter opens a computer and shows read-only rollout planning', async ({ page }) => {
  const computers = makeComputers(1);
  const pc = computers[0];
  await prepare(page, computers);
  await page.route('**/api/v1/inventory/computers/fleet/health*', (route) => {
    expect(new URL(route.request().url()).searchParams.get('limit')).toBe('2000');
    return route.fulfill({ json: {
    computers_total: 1, problems_total: 1, issue_counts: { disk_low: 1 },
    issue_catalog: { disk_low: { title: 'Заканчивается место', severity: 'warning', action: 'Проверить диск' } },
    sidecars: { scan_heartbeat: { acknowledged: 0, unconfirmed: 0, stale: 0, unknown: 1 } },
    problems: [{ ...pc, issues: ['disk_low'], disk_forecast: { days_left: 12 } }],
    rollout: {
      target: '1.4.30', channels: { migration: 2 }, needs_preflight: 1,
      labels: { offline: 'Нет свежей связи' },
      items: [
        { hostname: pc.hostname, mac_address: pc.mac_address, branch_name: 'Север', channel: 'migration', version: '1.4.26', holds: ['offline'] },
        { hostname: 'SECOND-PC', mac_address: 'BB1122334455', branch_name: 'Юг', channel: 'migration', version: '1.4.26', holds: [] },
      ],
    },
    } });
  });
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: pc }));
  await page.goto('/computers');
  await page.getByRole('button', { name: 'Инструменты' }).click();
  await page.getByRole('menuitem', { name: 'Панель парка' }).click();
  const dialog = page.getByRole('dialog', { name: 'Панель парка агентов' });
  await expect(dialog.getByText(/Ответ Scan за 30 минут: 0.*нет данных: 1/)).toBeVisible();
  await dialog.getByRole('button', { name: /Подготовка обновления · 1\.4\.30/ }).click();
  await expect(dialog.getByText(/Перед установкой нужна проверка Windows/)).toBeVisible();
  await expect(dialog.getByText(/Нет свежей связи/)).toBeVisible();
  await expect(dialog.getByText(/SECOND-PC · Юг/)).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Филиал для обновления' }).click();
  await page.getByRole('option', { name: 'Север', exact: true }).click();
  await expect(dialog.getByText(/SECOND-PC · Юг/)).toHaveCount(0);
  await expect(dialog.getByText(new RegExp(`${pc.hostname} · Север`))).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Канал обновления' }).click();
  await expect(page.getByRole('option', { name: 'Актуальные' })).toHaveCount(0);
  await page.getByRole('option', { name: 'Разбор вручную' }).click();
  await expect(dialog.getByText('По выбранному каналу нет строк.')).toBeVisible();
  await dialog.getByRole('button', { name: /Заканчивается место — 1/ }).click();
  await expect(dialog.getByText('Прогноз: 12 дн.')).toBeVisible();
  await dialog.getByRole('button', { name: pc.hostname }).click();
  await expect(page.getByText('Пользователь и сеть')).toBeVisible();
});

test('manual timeout does not expire a simultaneous profile refresh', async ({ page }) => {
  const computers = makeComputers(1);
  const pc = computers[0];
  await prepare(page, computers, { clock: true });
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: {
    ...pc,
    agent_runtime: { inventory_refresh_supported: true, profile_refresh_pending: true },
    user_profile_sizes: { collected_at: 1710100000, profiles: [{ user_name: 'oldfixture', total_size_bytes: 222 }] },
  } }));
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}/refresh*`, (route) => route.fulfill({ json: {
    id: 'd'.repeat(32), requested_at: 100, expires_at: 120,
  } }));
  const panel = await openDiagnosticsPanel(page, pc.mac_address);
  await panel.getByRole('button', { name: 'Запросить отчёт' }).click();
  await page.clock.runFor(20_001);
  await expect(panel.getByText('Новый отчёт не получен вовремя')).toBeVisible();
  await page.getByRole('tab', { name: 'Файлы', exact: true }).click();
  await expect(page.getByText('Идёт пересчёт. Показаны предыдущие размеры профилей.')).toBeVisible();
  await expect(page.getByText('Свежие размеры не получены. Откройте карточку позже.')).toHaveCount(0);
});

test('coalesced manual request uses its remaining server lifetime', async ({ page }) => {
  const computers = makeComputers(1);
  const pc = computers[0];
  await prepare(page, computers, { clock: true });
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: {
    ...pc, agent_runtime: { inventory_refresh_supported: true },
  } }));
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}/refresh*`, async (route) => {
    const now = await page.evaluate(() => Math.floor(Date.now() / 1000));
    await route.fulfill({ json: { id: 'e'.repeat(32), requested_at: now - 90, expires_at: now + 10 } });
  });
  const panel = await openDiagnosticsPanel(page, pc.mac_address);
  await panel.getByRole('button', { name: 'Запросить отчёт' }).click();
  await expect(panel.getByText('Ждём отчёт агента')).toBeVisible();
  await page.clock.runFor(11_000);
  await expect(panel.getByText('Новый отчёт не получен вовремя')).toBeVisible();
});

test('software standard uses the approved exact catalog and distinguishes portable', async ({ page }) => {
  await prepare(page, makeComputers(1));
  let requests = 0;
  await page.route('**/api/v1/scan/install-packages*', (route) => route.fulfill({ json: { packages: [
    { package_id: 'hub-desktop', display_name: 'HUB Desktop', version: '1.2.3', ok: true },
    { package_id: 'other', display_name: 'Other', version: '9', ok: false },
  ] } }));
  await page.route('**/api/v1/inventory/computers/software/compliance*', (route) => {
    requests += 1;
    const params = new URL(route.request().url()).searchParams;
    expect(params.get('q')).toBe('HUB Desktop');
    expect(params.get('minimum')).toBe('1.2.3');
    return route.fulfill({ json: { total: 2, counts: { missing: 1, unknown: 1 }, items: [{ hostname: 'PC-001', status: 'missing', portable: true }, { hostname: 'PC-002', status: 'constructor' }] } });
  });
  await page.goto('/computers');
  await page.getByRole('button', { name: 'Инструменты' }).click();
  await page.getByRole('menuitem', { name: 'Поиск ПО' }).click();
  const dialog = page.getByRole('dialog', { name: 'Поиск программы по парку' });
  await dialog.getByRole('button', { name: 'Проверить стандарт' }).click();
  await dialog.getByRole('button', { name: 'Одобренный каталог' }).click();
  await dialog.getByRole('combobox', { name: 'Пакет из каталога' }).click();
  await page.getByRole('option', { name: /HUB Desktop/ }).click();
  expect(requests).toBe(0);
  await dialog.getByRole('button', { name: 'Проверить версии' }).click();
  await expect(dialog.getByText(/Portable-копия \(не подтверждает установку\)/)).toBeVisible();
  await expect(dialog.getByText(/PC-002.*Нет данных/)).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Минимальная версия' }).fill('2.0');
  await expect(dialog.getByText(/Portable-копия/)).toHaveCount(0);
  expect(requests).toBe(1);
});

test('software standard ignores a response after filters change in flight', async ({ page }) => {
  await prepare(page, makeComputers(1));
  let release;
  await page.route('**/api/v1/inventory/computers/software/compliance*', (route) => new Promise((resolve) => {
    release = async () => {
      try {
        await route.fulfill({ json: { total: 1, items: [{ hostname: 'OLD-RESULT', status: 'compliant' }] } });
      } catch { /* request was aborted */ }
      resolve();
    };
  }));
  await page.goto('/computers');
  await page.getByRole('button', { name: 'Инструменты' }).click();
  await page.getByRole('menuitem', { name: 'Поиск ПО' }).click();
  const dialog = page.getByRole('dialog', { name: 'Поиск программы по парку' });
  await dialog.getByRole('button', { name: 'Проверить стандарт' }).click();
  await dialog.getByRole('textbox', { name: 'Точное название программы' }).fill('Fixture');
  await dialog.getByRole('textbox', { name: 'Минимальная версия' }).fill('1.0');
  await dialog.getByRole('button', { name: 'Проверить версии' }).click();
  await expect.poll(() => typeof release).toBe('function');
  await dialog.getByRole('textbox', { name: 'Филиал (точное название, необязательно)' }).fill('Новый филиал');
  await release();
  await expect(dialog.getByText('OLD-RESULT')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Проверить версии' })).toBeEnabled();
});

test('automatic tasks require explicit administrator action', async ({ page }) => {
  const computers = makeComputers(1);
  const pc = computers[0];
  await prepare(page, computers);
  let gets = 0;
  let puts = 0;
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: pc }));
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}/automation*`, (route) => {
    if (route.request().method() === 'PUT') {
      puts += 1;
      expect(route.request().postDataJSON()).toEqual({ enabled: true });
      return route.fulfill({ json: { enabled: true, available: true, incidents: [] } });
    }
    gets += 1;
    return route.fulfill({ json: { enabled: false, available: true, incidents: [] } });
  });
  const panel = await openDiagnosticsPanel(page, pc.mac_address);
  await expect(panel).toBeVisible();
  expect(gets).toBe(0);
  expect(puts).toBe(0);
  await panel.getByRole('button', { name: 'Автозадачи', exact: true }).click();
  await expect(panel.getByRole('checkbox', { name: 'Автозадачи по диску и памяти' })).toBeVisible();
  expect(gets).toBe(1);
  await panel.getByRole('checkbox', { name: 'Автозадачи по диску и памяти' }).check();
  expect(puts).toBe(0);
  await expect(panel.getByText(/не отменяет уже создаваемую задачу/)).toBeVisible();
  await panel.getByRole('button', { name: 'Применить' }).click();
  await expect.poll(() => puts).toBe(1);
});

test('automatic task assignment requires confirmation and can be disabled when unavailable', async ({ page }) => {
  const computers = makeComputers(1);
  const pc = computers[0];
  await prepare(page, computers);
  let available = true;
  const puts = [];
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: pc }));
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}/automation*`, (route) => {
    if (route.request().method() === 'PUT') puts.push(route.request().postDataJSON());
    return route.fulfill({ json: { enabled: puts.at(-1)?.enabled ?? true, available, needs_review: true, incidents: [] } });
  });
  const panel = await openDiagnosticsPanel(page, pc.mac_address);
  await panel.getByRole('button', { name: 'Автозадачи', exact: true }).click();
  await panel.getByRole('button', { name: 'Подтвердить привязку' }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ enabled: true });
  available = false;
  await panel.getByRole('button', { name: 'Автозадачи', exact: true }).click();
  await panel.getByRole('button', { name: 'Автозадачи', exact: true }).click();
  await expect(panel.getByText(/Нет однозначной привязки/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Применить' })).toBeDisabled();
  await panel.getByRole('checkbox', { name: 'Автозадачи по диску и памяти' }).uncheck();
  await panel.getByRole('button', { name: 'Применить' }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ enabled: false });
});

test('inventory delivery separates foreground failure, recovery and stale data', async ({ page }) => {
  const [pc] = makeComputers(1);
  await prepare(page, [pc]);
  const now = Math.floor(Date.now() / 1000);
  const data = {
    ...pc, last_seen_at: now, timestamp: now, report_type: 'heartbeat', last_full_snapshot_at: now - 600,
    last_full_collection: { at: now - 600, collection_ms: 5800, collector_ms: { storage: 4020, security: 1200, host: 236, network: 41 },
      collector_skipped: { storage: 'timeout' } },
    diagnostics: { issues: [] },
    agent_runtime: { agent_version: '1.4.37', collection_ms: 50, inventory_queue_depth: 2,
      inventory_queue_oldest_seconds: 4500, inventory_dead_letter_depth: 0,
      inventory_delivery: { sampled_at: now, last_ack_at: now - 4800, last_failure_at: now - 60, outcome: 'failed', reason: 'network' } },
  };
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: data }));
  const panel = await openDiagnosticsPanel(page, pc.mac_address);
  await expect(panel.getByText('Накопители: превышено время ожидания')).toBeVisible();
  await expect(panel.getByText('Без замечаний')).toHaveCount(0);
  const channels = panel.getByRole('button', { name: 'Связь и доставка' });
  await channels.press('Enter');
  const delivery = panel.getByRole('region', { name: 'Доставка Inventory' });
  await expect(delivery.getByText('Отправка не удалась')).toBeVisible();
  await expect(delivery.getByText('1 ч 15 мин')).toBeVisible();
  await expect(panel.getByRole('region', { name: 'Inventory', exact: true })).toContainText('Без повторной отправки: 0');
  await expect(delivery.getByText(/Проверьте сеть/)).toBeVisible();
  await panel.getByRole('button', { name: 'Отчёт агента' }).click();
  await expect(panel.getByText('4,02 с', { exact: true })).toBeVisible();
  await expect(panel.getByText('41 мс', { exact: true })).toBeVisible();
  await expect(panel.getByText('50 мс', { exact: true })).toBeVisible();
  data.agent_runtime.inventory_queue_depth = 0;
  Object.assign(data.agent_runtime.inventory_delivery, { outcome: 'ack', last_ack_at: now - 10 });
  delete data.last_full_collection.collector_skipped;
  await openDiagnosticsPanel(page, pc.mac_address);
  await channels.click();
  await expect(delivery.getByText('Сервер подтвердил приём')).toBeVisible();
  await expect(delivery.getByText('Старейший отчёт в очереди')).toHaveCount(0);
  await expect(delivery.getByText(/Последняя ошибка/)).toBeVisible();
  await expect(panel.getByText('Часть данных не собрана')).toHaveCount(0);
  data.status = 'offline';
  Object.assign(data.agent_runtime.inventory_delivery, { outcome: 'stale', reason: 'private diagnostic text' });
  await openDiagnosticsPanel(page, pc.mac_address);
  await channels.press('Space');
  await expect(delivery.getByText(/Текущее состояние доставки неизвестно/)).toBeVisible();
  await expect(delivery.getByText('Сервер пропустил устаревший отчёт')).toBeVisible();
  await expect(panel.getByText(/private diagnostic text|Без замечаний/)).toHaveCount(0);
});

test('open delivery panel expires without reloading the computer', async ({ page }) => {
  const [pc] = makeComputers(1);
  await prepare(page, [pc], { clock: true });
  const now = Math.floor(Date.now() / 1000);
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: {
    ...pc, last_full_snapshot_at: now - 2000, diagnostics: { issues: [] },
    agent_runtime: { inventory_delivery: { sampled_at: now - 1770, outcome: 'ack', last_ack_at: now - 1780 } },
  } }));
  const panel = await openDiagnosticsPanel(page, pc.mac_address);
  await panel.getByRole('button', { name: 'Связь и доставка' }).click();
  await expect(panel.getByText('Сервер подтвердил приём')).toBeVisible();
  await expect(panel.getByText(/Текущее состояние доставки неизвестно/)).toHaveCount(0);
  await page.clock.fastForward(40000);
  await expect(panel.getByText(/Текущее состояние доставки неизвестно/)).toBeVisible();
  await expect(panel.getByText('Без замечаний')).toHaveCount(0);
});

test('legacy Scan process is not server connectivity at 320px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const [pc] = makeComputers(1);
  await prepare(page, [pc]);
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: {
    ...pc,
    last_seen_at: 1710100100,
    agent_runtime: {
      agent_version: '1.4.26',
      sidecars: { scan: { alive: true } },
      scan_dead_letter_depth: 2,
    },
  } }));
  const panel = await openDiagnosticsPanel(page, pc.mac_address);
  await panel.getByRole('button', { name: 'Связь и доставка' }).click();
  const scan = panel.getByRole('region', { name: 'Scan', exact: true });
  await expect(scan).toContainText('Нет данных');
  await expect(scan).toContainText('Ошибки доставки: 2');
  await expect(panel.getByText('Ошибки доставки', { exact: true })).toBeVisible();
  await expect(panel.getByText('Запущен', { exact: true })).toBeVisible();
  await expect(panel.getByText('Версии совпадают', { exact: true })).toHaveCount(0);
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test('stale Scan sample never claims current health', async ({ page }) => {
  const [pc] = makeComputers(1);
  await prepare(page, [pc]);
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: {
    ...pc,
    last_seen_at: 1710100100,
    last_full_snapshot_at: 1710100000,
    agent_runtime: {
      agent_version: '1.4.33',
      sidecars: { scan: { alive: true } },
    },
    diagnostics: {
      issues: [],
      scan_observation: {
        state: 'stale',
        version: '1.4.33',
        at: 1710000000,
        last_ok_at: 1710000000,
      },
    },
  } }));
  const panel = await openDiagnosticsPanel(page, pc.mac_address);
  await expect(panel.getByText('Scan: Данные устарели', { exact: true })).toBeVisible();
  await expect(panel.getByText('Без замечаний', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('Версии совпадают', { exact: true })).toHaveCount(0);
});



function updatePreview({ busy = false, online = true, version = '1.4.20', desktopReason = null, agentReason = null, desktopTask = null, agentTask = null, desktopVersion = '0.1.50', agentVersion = '1.4.35', desktopPublishedAt = null } = {}) {
  return {
    version,
    last_seen_at: 1710100100,
    online,
    busy,
    desktop: { version: desktopVersion, reason: desktopReason, task: desktopTask, published_at: desktopPublishedAt },
    agent: { version: agentVersion, reason: agentReason, task: agentTask },
  };
}

async function prepareComputerUpdateFixture(page, {
  viewport = { width: 320, height: 800 },
  preview = updatePreview(),
  identity = user,
  installedVersion = '0.1.40',
  installedAt = null,
} = {}) {
  await page.setViewportSize(viewport);
  const computers = makeComputers(1);
  const pc = computers[0];
  await prepare(page, computers, { identity });
  const ctrl = { gets: 0, posts: [], preview };
  const fixtureNow = Math.floor(Date.now() / 1000);
  const ctrl2 = { collectedAt: installedAt || fixtureNow, version: installedVersion };
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: {
    ...pc,
    software_inventory: {
      collected_at: ctrl2.collectedAt,
      items: [{ display_name: 'HUB Desktop', display_version: ctrl2.version, scope: 'machine' }],
    },
  } }));
  pc._fixture = ctrl2;
  await page.route('**/api/v1/scan/computer-updates*', (route) => {
    const request = route.request();
    if (new URL(request.url()).pathname.endsWith('/catalog')) {
      return route.fulfill({ json: { desktop: { version: '0.1.50', published_at: null }, agent: { version: '1.4.35', published_at: null } } });
    }
    if (request.method() === 'POST') {
      ctrl.posts.push(request.postDataJSON());
      return route.fulfill({ status: 202, json: { status: 'queued', product: ctrl.posts[0].product, version: ctrl.posts[0].expected_version } });
    }
    ctrl.gets += 1;
    const url = new URL(request.url());
    expect(url.searchParams.get('hostname')).toBe(pc.hostname);
    expect(url.searchParams.get('mac_address')).toBe(pc.mac_address);
    return route.fulfill({ json: typeof ctrl.preview === 'function' ? ctrl.preview(ctrl.gets, ctrl.posts.length) : ctrl.preview });
  });
  return { pc, ctrl };
}

async function openComputerUpdates(page, mac) {
  await openFromLink(page, mac);
  await page.getByRole('tab', { name: 'Агент', exact: true }).click();
  await expect(page.getByTestId('computer-diagnostics')).toBeVisible({ timeout: 45_000 });
  return page.getByRole('button', { name: 'Установка и обновления', exact: true });
}

async function openDiagnosticsPanel(page, mac) {
  await openFromLink(page, mac);
  await page.getByRole('tab', { name: 'Агент', exact: true }).click();
  return page.getByTestId('computer-diagnostics');
}

test('computer updates desktop confirmation at 320px sends one exact task and reports queue receipt only', async ({ page }) => {
  const { pc, ctrl } = await prepareComputerUpdateFixture(page, {
    preview: (gets, posts) => updatePreview(posts ? {
      busy: true,
      desktopTask: { status: 'queued', updated_at: 1710100102, verified: false, actual: null, expected: '0.1.50' },
    } : {}),
  });
  await openComputerUpdates(page, pc.mac_address);
  await expect(page.getByText(/Последняя известная версия: 0\.1\.40/)).toBeVisible();
  await expect(page.getByText(/Пакет: 0\.1\.50/)).toBeVisible();
  await expect(page.getByText('На ПК: 1.4.20 · Общий канал: 1.4.35', { exact: true })).toBeVisible();
  expect(ctrl.gets).toBe(1);

  await page.getByRole('button', { name: 'Обновить Desktop', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Установка HUB-IT Desktop' });
  await expect(dialog.getByText(`Только ${pc.hostname} · ${pc.mac_address}`, { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(ctrl.posts).toHaveLength(0);
  await expect.poll(() => ctrl.gets).toBe(2);
  await expect(page.getByRole('button', { name: 'Обновить Desktop', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Обновить Desktop', exact: true }).click();
  await page.getByRole('dialog', { name: 'Установка HUB-IT Desktop' }).getByRole('button', { name: 'Подтвердить', exact: true }).click();
  await expect(page.getByText('HUB-IT Desktop: задание поставлено в очередь.', { exact: true })).toBeVisible();
  expect(ctrl.posts).toEqual([{
    hostname: pc.hostname,
    mac_address: pc.mac_address,
    product: 'desktop',
    current_version: '1.4.20',
    expected_version: '0.1.50',
  }]);
  await expect(page.getByText(/Последнее задание · 0\.1\.50: В очереди/)).toBeVisible();
  await expect(page.getByText(/подтверждено|установлено успешно/i)).toHaveCount(0);
  const drawer = page.getByTestId('computer-drawer');
  expect(await drawer.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(ctrl.posts).toHaveLength(1);
});

test('computer updates agent confirmation at 1280px distinguishes unverified and verified completion', async ({ page }) => {
  const { pc, ctrl } = await prepareComputerUpdateFixture(page, {
    viewport: { width: 1280, height: 900 },
    preview: (gets, posts) => updatePreview(posts ? {
      agentReason: 'awaiting_heartbeat',
      agentTask: { status: 'completed', updated_at: 1710100200, verified: true, actual: '1.4.35', expected: '1.4.35' },
    } : {
      agentTask: { status: 'completed', updated_at: 1710100100, verified: false, actual: null, expected: '1.4.35' },
    }),
  });
  pc.ops_health = { pending_reboot: true };
  await openComputerUpdates(page, pc.mac_address);
  await expect(page.getByText('На момент проверки Windows ожидала перезагрузку.')).toBeVisible();
  await expect(page.getByText(/Последнее задание · 1\.4\.35: версия не подтверждена/)).toBeVisible();
  await page.getByRole('button', { name: 'Обновить агент', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Обновление агента' });
  await expect(dialog.getByText('Во время обновления связь с агентом временно прервётся.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Подтвердить', exact: true }).click();
  await expect(page.getByText('Установка подтверждена. Ждём новую версию в отчёте Scan')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Обновить агент', exact: true })).toHaveCount(0);
  await expect(page.getByText('Агент HUB-IT: задание поставлено в очередь.', { exact: true })).toHaveCount(0);
  expect(ctrl.posts).toEqual([{
    hostname: pc.hostname,
    mac_address: pc.mac_address,
    product: 'agent',
    current_version: '1.4.20',
    expected_version: '1.4.35',
  }]);
  await expect(page.getByText(/Последнее задание · 1\.4\.35: подтверждено 1\.4\.35/)).toBeVisible();
  expect(await page.getByTestId('computer-drawer').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test('computer updates readonly operator sees package state but no install action', async ({ page }) => {
  const readonly = { id: 8, username: 'readonly-scan', role: 'user', is_active: true, permissions: ['computers.read', 'scan.read'] };
  const { pc, ctrl } = await prepareComputerUpdateFixture(page, { identity: readonly });
  await openComputerUpdates(page, pc.mac_address);
  await expect(page.getByText(/Последняя известная версия: 0\.1\.40/)).toBeVisible();
  await expect(page.getByText('Для установки нужно право управления заданиями Scan.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Обновить Desktop|Установить Desktop|Обновить агент/ })).toHaveCount(0);
  expect(ctrl.posts).toHaveLength(0);
});

test('computer updates offline and newer agent states do not offer unsafe actions', async ({ page }) => {
  const { pc } = await prepareComputerUpdateFixture(page, {
    preview: updatePreview({ online: false, desktopReason: 'offline', agentReason: 'offline', version: '1.4.36' }),
  });
  await openComputerUpdates(page, pc.mac_address);
  await expect(page.getByText('Scan: не на связи', { exact: false })).toBeVisible();
  await expect(page.getByText('Scan не на связи', { exact: true })).toHaveCount(2);
  await expect(page.getByRole('button', { name: /Обновить Desktop|Установить Desktop|Обновить агент/ })).toHaveCount(0);
});

test('computer updates pilot package absence is shown as unavailable without a URL', async ({ page }) => {
  const { pc } = await prepareComputerUpdateFixture(page, {
    preview: updatePreview({ agentVersion: null, agentReason: 'unavailable' }),
  });
  await openComputerUpdates(page, pc.mac_address);
  await expect(page.getByText('На ПК: 1.4.20 · Общий канал: нет данных', { exact: true })).toBeVisible();
  await expect(page.getByText('Пакет не опубликован', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Обновить агент', exact: true })).toHaveCount(0);
  await expect(page.getByText(/https?:\/\//)).toHaveCount(0);
});

test('stale desktop evidence blocks install until a fresh observation confirms the state', async ({ page }) => {
  const now = Math.floor(Date.now() / 1000);
  // Установлена 0.1.56, но сведения 3800 с назад; пакет 0.1.57 опубликован 300 с назад.
  const { pc, ctrl } = await prepareComputerUpdateFixture(page, {
    installedVersion: '0.1.56',
    installedAt: now - 3800,
    preview: updatePreview({ desktopVersion: '0.1.57', desktopPublishedAt: now - 300 }),
  });
  await openComputerUpdates(page, pc.mac_address);
  await expect(page.getByText(/Последняя известная версия: 0\.1\.56/)).toBeVisible();
  await expect(page.getByText(/Требует проверки/)).toBeVisible();
  // Устаревшие свидетельства — не основание для установки: действия нет, POST не уходит.
  await expect(page.getByRole('button', { name: 'Обновить Desktop', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Установить Desktop', exact: true })).toHaveCount(0);
  expect(ctrl.posts).toHaveLength(0);

  // Свежий отчёт подтверждает уже установленную 0.1.57 — установка не предлагается, POST нет.
  // Переоткрытие карточки имитирует завершение свежего отчёта: свидетельства перечитываются.
  pc._fixture.collectedAt = Math.floor(Date.now() / 1000);
  pc._fixture.version = '0.1.57';
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('computer-drawer')).toHaveCount(0);
  await openComputerUpdates(page, pc.mac_address);
  await expect(page.getByText(/Последняя известная версия: 0\.1\.57/)).toBeVisible();
  await expect(page.getByText(/Актуально/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Обновить Desktop', exact: true })).toHaveCount(0);
  expect(ctrl.posts).toHaveLength(0);
});

test('computer updates check version requests report and never posts install for current desktop', async ({ page }) => {
  const computers = makeComputers(1);
  const pc = computers[0];
  await prepare(page, computers);
  const now = Math.floor(Date.now() / 1000);
  const token = 'a'.repeat(32);
  let refreshPosted = 0;
  let detailCalls = 0;
  const state = { completed: false };
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    detailCalls += 1;
    return route.fulfill({ json: {
      ...pc,
      online: true,
      last_seen_at: now,
      software_inventory: {
        collected_at: now - 60,
        items: [{ display_name: 'HUB Desktop', display_version: '0.1.57', scope: 'machine' }],
      },
      agent_runtime: {
        agent_version: '1.4.35',
        inventory_refresh_supported: true,
      },
      last_inventory_refresh_id: state.completed ? token : 'b'.repeat(32),
      diagnostics: refreshPosted ? {
        issues: [],
        refresh_progress: {
          id: token,
          offered_at: now,
          completed_at: state.completed ? now + 5 : null,
        },
      } : { issues: [] },
    } });
  });
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}/refresh*`, (route) => {
    refreshPosted += 1;
    state.completed = true;
    return route.fulfill({ json: { id: token, requested_at: now, expires_at: now + 600 } });
  });
  const installPosts = [];
  await page.route('**/api/v1/scan/computer-updates*', (route) => {
    const request = route.request();
    if (new URL(request.url()).pathname.endsWith('/catalog')) {
      return route.fulfill({ json: { desktop: { version: '0.1.57', published_at: now - 300 }, agent: { version: '1.4.35', published_at: null } } });
    }
    if (request.method() === 'POST') {
      installPosts.push(request.postDataJSON());
      return route.fulfill({ status: 202, json: { status: 'queued' } });
    }
    return route.fulfill({ json: {
      version: '1.4.20',
      last_seen_at: now,
      online: true,
      busy: false,
      server_time: now,
      desktop: {
        version: '0.1.57',
        published_at: now - 300,
        task: { status: 'completed', updated_at: now - 3800, verified: true, actual: '0.1.57', expected: '0.1.57' },
      },
      agent: { version: '1.4.35', published_at: null, task: null },
    } });
  });
  await openComputerUpdates(page, pc.mac_address);
  await expect(page.getByText(/Последняя известная версия: 0\.1\.57/)).toBeVisible();
  await expect(page.getByText(/Актуально/).first()).toBeVisible();
  expect(installPosts).toHaveLength(0);
  const checkButton = page.getByRole('button', { name: 'Проверить версию', exact: true }).first();
  await expect(checkButton).toBeVisible();
  await expect(page.getByText('Проверка запрашивает полный отчёт с компьютера.', { exact: true })).toBeVisible();
  await checkButton.click();
  await expect.poll(() => refreshPosted, { timeout: 10_000 }).toBe(1);
  await expect(page.getByText(/Актуально/).first()).toBeVisible();
  await expect.poll(() => detailCalls, { timeout: 15_000 }).toBeGreaterThan(1);
  await expect(page.getByText(/Последняя известная версия: 0\.1\.57/)).toBeVisible();
  expect(installPosts).toHaveLength(0);
});

test('computer updates binding conflict offers retry and never posts', async ({ page }) => {
  const computers = makeComputers(1);
  const pc = computers[0];
  await prepare(page, computers);
  let gets = 0;
  let posts = 0;
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => route.fulfill({ json: pc }));
  await page.route('**/api/v1/scan/computer-updates*', (route) => {
    if (new URL(route.request().url()).pathname.endsWith('/catalog')) {
      return route.fulfill({ json: { desktop: { version: '0.1.50', published_at: null }, agent: { version: '1.4.35', published_at: null } } });
    }
    if (route.request().method() === 'POST') {
      posts += 1;
      return route.fulfill({ status: 409, json: { detail: 'conflict' } });
    }
    gets += 1;
    if (gets === 1) return route.fulfill({ status: 409, json: { detail: 'Computer binding unavailable' } });
    return route.fulfill({ json: updatePreview() });
  });
  await openComputerUpdates(page, pc.mac_address);
  await expect(page.getByText('Scan не подтвердил имя и MAC этого ПК. Проверьте привязку.', { exact: true })).toBeVisible();
  expect(posts).toBe(0);
  await page.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(page.getByText('На ПК: 1.4.20 · Общий канал: 1.4.35', { exact: true })).toBeVisible();
  expect(gets).toBe(2);
});

test('fleet resources distinguish idle from missing data and link to the correct hardware', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const pcs = makeComputers(2);
  Object.assign(pcs[0], { location_name: 'Север · каб. 403', status: 'stale', age_seconds: 3800, branch_name: 'Тюмень' });
  await prepare(page, pcs);
  const seen = [];
  await page.route(`**/api/v1/inventory/computers/${pcs[0].mac_address}*`, route => {
    const section = new URL(route.request().url()).searchParams.get('section');
    seen.push(section);
    return route.fulfill({ json: {
      hostname: pcs[0].hostname, mac_address: pcs[0].mac_address, status: pcs[0].status,
      cpu_load_percent: 0, ram_gb: 32, ram_used_percent: null,
      ops_health: { system_drive_free_gb: 0, system_drive_percent: 100 },
      ...(section === 'system' ? { logical_disks: [{ mountpoint: 'D:', total_gb: 200, free_gb: 50 }] } : {}),
    } });
  });
  await page.goto('/computers');
  const row = page.getByRole('row').filter({ hasText: 'PC-001' });
  await expect(row).toContainText('403');
  await expect(row).toContainText(pcs[0].ip_primary);
  await expect(row).toContainText('Данные устарели');
  await row.getByRole('button', { name: 'PC-001', exact: true }).press('Enter');
  const panel = page.getByTestId('computer-drawer').getByRole('tabpanel');
  await expect(panel.getByRole('progressbar', { name: 'Загрузка процессора' })).toHaveAttribute('aria-valuenow', '0');
  await expect(panel.getByRole('progressbar', { name: 'Занято памяти' })).toHaveCount(0);
  await expect(panel).toContainText('32 ГБ');
  await expect(panel.getByRole('progressbar', { name: 'Занято на системном диске' })).toHaveAttribute('aria-valuenow', '100');
  await expect(panel).toContainText('Свободно 0 ГБ');
  expect(seen).toContain('overview');
  expect(seen).not.toContain('system');
  await panel.getByRole('button', { name: 'Все характеристики' }).click();
  await expect(panel.getByRole('progressbar', { name: 'Занято на диске D:' })).toHaveAttribute('aria-valuenow', '75');
  await expect(page.getByRole('tab', { name: 'Оборудование', exact: true })).toBeFocused();
});

test('branch sidebar scrolls independently before and after the toolbar sticks', async ({ page }) => {
  await page.setViewportSize({width:1280,height:720});
  await prepare(page, makeComputers(50));
  const branches = Object.fromEntries(Array.from({ length: 46 }, (_, i) => [`Филиал-${i + 1}`, 46 - i]));
  const rooms = { 'Филиал-46': Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`Кабинет-${i + 1}`, 25 - i])) };
  await page.route('**/api/v1/inventory/computers/summary*', route => route.fulfill({ json: {total:1015, branches, rooms} }));
  await page.goto('/computers');
  const nav = page.getByRole('navigation', { name:'Филиалы и кабинеты' });
  const last = nav.getByRole('button', { name:/Филиал-46/ });
  await expect(last).toBeAttached();
  await expect(page.getByRole('button', {name:'PC-001',exact:true})).toBeVisible();
  const wheel = async delta => {
    const box = await nav.boundingBox();
    await page.mouse.move(box.x + 50, box.y + 80);
    await page.mouse.wheel(0, delta);
  };
  const scroll = () => nav.evaluate(el => el.scrollTop);
  const pageY = () => page.evaluate(() => window.scrollY);
  const initial = await pageY();
  await wheel(410);
  await expect.poll(scroll, {timeout:2500}).toBeGreaterThan(0);
  expect(await pageY()).toBe(initial);
  await wheel(5000);
  await expect(last).toBeInViewport({ratio:0.99});
  await wheel(500);
  await last.click();
  const room = nav.getByRole('button',{name:/Кабинет-25/});
  await expect(room).toBeAttached();
  await wheel(5000);
  await expect(room).toBeInViewport({ratio:0.99});
  expect(await pageY()).toBe(initial);
  await page.mouse.move(860,550);
  await page.mouse.wheel(0,400);
  await expect.poll(pageY).toBeGreaterThan(initial);
  await page.setViewportSize({width:1280,height:560});
  await expect.poll(() => nav.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(560);
  const after = await pageY();
  await wheel(-5000);
  await expect.poll(scroll).toBe(0);
  expect(await pageY()).toBe(after);
  await last.focus();
  await expect(last).toBeInViewport({ratio:0.99});
  await page.keyboard.press('Tab');
  await expect(nav.getByRole('button',{name:/Кабинет-1\b/})).toBeFocused();
});

for (const width of [1199, 375]) {
  test(`branches inside filters scroll without moving the page at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 730 });
    await prepare(page, makeComputers(50));
    const branches = Object.fromEntries(Array.from({ length: 46 }, (_, i) => [`Филиал-${i + 1}`, 46 - i]));
    await page.route('**/api/v1/inventory/computers/summary*', route => route.fulfill({ json: { total: 1015, branches } }));
    await page.goto('/computers');
    await page.locator('button[aria-controls="fleet-filter-panel"]').click();
    const nav = page.getByRole('navigation', { name: 'Филиалы и кабинеты' });
    const last = nav.getByRole('button', { name: /Филиал-46/ });
    await expect(last).toBeAttached();
    await nav.getByRole('button').first().hover();
    await nav.evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
    // Wait for the collapse animation: wheel must land on nav content, not the clipped region.
    await expect.poll(async () => {
      const rect = await nav.boundingBox();
      if (!rect) return false;
      return nav.evaluate((el, pt) => {
        const hit = document.elementFromPoint(pt.x, pt.y);
        return hit ? el.contains(hit) : false;
      }, { x: rect.x + 50, y: rect.y + 180 });
    }, { timeout: 3000 }).toBe(true);
    const start = await page.evaluate(() => window.scrollY);
    const box = await nav.boundingBox();
    await page.mouse.move(box.x + 50, box.y + 180);
    await page.mouse.wheel(0, 5000);
    await expect.poll(() => nav.evaluate(el => el.scrollTop), { timeout: 2500 }).toBeGreaterThan(0);
    await expect(last).toBeInViewport({ ratio: 0.99 });
    expect(await page.evaluate(() => window.scrollY)).toBe(start);
  });
}

test('Карточка ПК использует полный отчёт при разных разделителях MAC в ссылке и ответе', async ({ page }) => {
  const [pc] = makeComputers(1);
  await prepare(page, [pc]);
  const calls = [];
  await page.route('**/api/v1/inventory/computers/*', (route) => {
    const section = new URL(route.request().url()).searchParams.get('section');
    if (!section) return route.fallback();
    calls.push(section);
    return route.fulfill({ json: pc });
  });
  await openFromLink(page, pc.mac_address.toLowerCase().replaceAll('-', ':'));
  const drawer = page.getByTestId('computer-drawer');
  await expect(drawer.getByText('Пользователь и сеть', { exact: true })).toBeVisible();
  await drawer.getByRole('tab', { name: 'Оборудование' }).click();
  await expect(drawer.getByRole('tabpanel').getByText('Система', { exact: true })).toBeVisible();
  expect(calls).toEqual(['overview']);
});

test('Карточка ПК не возвращает отчёт из кэша после потери доступа', async ({ page }) => {
  const [pc] = makeComputers(1);
  await prepare(page, [pc]);
  let allowed = true;
  const calls = [];
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => {
    calls.push(new URL(route.request().url()).searchParams.get('section'));
    if (!allowed) return route.fulfill({ status: 403, json: { detail: 'Доступ закрыт' } });
    return route.fulfill({ json: { mac_address: pc.mac_address, hostname: pc.hostname, cpu_model: 'CPU-PRIVATE' } });
  });
  await openFromLink(page, pc.mac_address);
  const drawer = page.getByTestId('computer-drawer');
  await expect(drawer.getByText('CPU-PRIVATE')).toBeVisible();
  allowed = false;
  await drawer.getByRole('tab', { name: 'Оборудование' }).click();
  const retry = drawer.getByRole('button', { name: 'Повторить' });
  await expect(retry).toBeVisible();
  await drawer.getByRole('tab', { name: 'Обзор' }).click();
  await expect(retry).toBeVisible();
  await expect(drawer.getByText('CPU-PRIVATE')).toHaveCount(0);
  expect(calls).toEqual(['overview', 'system', 'overview']);
  allowed = true;
  await retry.click();
  await expect(drawer.getByText('CPU-PRIVATE')).toBeVisible();
  expect(calls).toHaveLength(4);
});

test('Инструменты парка загружаются по запросу и сохраняют введённую строку USB', async ({ page }) => {
  await prepare(page, makeComputers(1));
  await page.goto('/computers');
  await expect(page.getByRole('button', { name: 'PC-001', exact: true })).toBeVisible();
  const chunks = () => page.evaluate(() => performance.getEntriesByType('resource')
    .map(entry => new URL(entry.name).pathname.split('/').pop())
    .filter(name => /^(UsbFleetSearchDialog|SoftwareFleetSearchDialog|FleetHealthDialog|ComputerDiagnostics|ComputerUpdates|AccountPolicyPanel|ComputerSecurityPanel|ComputerSoftwareList)[-.]/.test(name)));
  expect(await chunks()).toEqual([]);
  const openUsb = async () => {
    await page.getByRole('button', { name: 'Инструменты' }).click();
    await page.getByRole('menuitem', { name: 'Поиск USB' }).click();
  };
  await openUsb();
  const dialog = page.getByRole('dialog', { name: 'Поиск USB-устройства по парку' });
  const input = dialog.getByRole('textbox', { name: 'Производитель, модель или серийный номер' });
  await input.fill('TEST-USB');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await openUsb();
  await expect(input).toHaveValue('TEST-USB');
  if (process.env.E2E_BUILD === '1') expect(await chunks()).toEqual([expect.stringMatching(/^UsbFleetSearchDialog-/)]);
});

test('Карточка ПК сбрасывает отчёт, если строка пропала при обновлении списка', async ({ page }) => {
  const [pc] = makeComputers(1);
  const ctrl = await prepare(page, [pc], { clock: true });
  let calls = 0;
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => {
    calls += 1;
    return calls === 1 ? route.fulfill({ json: pc }) : route.fulfill({ status: 403, json: {} });
  });
  await page.goto('/computers');
  const row = page.getByRole('button', { name: pc.hostname, exact: true });
  await row.click();
  const drawer = page.getByTestId('computer-drawer');
  await expect(drawer.getByText('Пользователь и сеть')).toBeVisible();
  ctrl.computers = [];
  await page.clock.runFor(121_000);
  await expect(drawer).toBeHidden();
  ctrl.computers = [pc];
  await page.clock.runFor(121_000);
  await row.click();
  await expect(drawer.getByRole('button', { name: 'Повторить' })).toBeVisible();
  expect(calls).toBe(2);
});

test('Карточка ПК игнорирует запоздалый отчёт после отказа при опросе профилей', async ({ page }) => {
  const [pc] = makeComputers(1);
  await prepare(page, [pc], { clock: true });
  const report = { ...pc, agent_runtime: { profile_refresh_pending: true }, cpu_model: 'CPU-PRIVATE' };
  let delayed;
  let cancelled = false;
  page.on('requestfailed', (request) => {
    if (delayed?.request() === request) cancelled = true;
  });
  let calls = 0;
  await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, (route) => {
    calls += 1;
    if (calls === 1) return route.fulfill({ json: report });
    if (calls === 2) {
      delayed = route;
      return undefined;
    }
    return route.fulfill({ status: 403, json: {} });
  });
  await page.goto('/computers');
  const row = page.getByRole('button', { name: pc.hostname, exact: true });
  const drawer = page.getByTestId('computer-drawer');
  await row.click();
  await expect(drawer.getByText('CPU-PRIVATE')).toBeVisible();
  await drawer.getByRole('button', { name: 'Закрыть карточку' }).click();
  await row.click();
  await expect(drawer.getByText('CPU-PRIVATE')).toBeVisible();
  await expect.poll(() => calls).toBe(2);
  await page.clock.runFor(10_001);
  const retry = drawer.getByRole('button', { name: 'Повторить' });
  await expect(retry).toBeVisible();
  await expect.poll(() => cancelled, { timeout: 3000 }).toBe(true);
  await delayed.fulfill({ json: report });
  await retry.click();
  await expect.poll(() => calls).toBe(4);
  await expect(retry).toBeVisible();
  await expect(drawer.getByText('CPU-PRIVATE')).toHaveCount(0);
});

test('Версия Desktop помечается устаревшей и при неизменном списке после 304', async ({ page }) => {
  const computers = makeComputers(50);
  const [pc] = computers;
  pc.desktop_version = '1.2.3';
  pc.desktop_checked_at = Math.floor(Date.now() / 1000) - 210;
  pc.desktop_state = 'installed';
  const ctrl = await prepare(page, computers, { clock: true });
  let revalidated = false;
  await page.route('**/api/v1/inventory/computers/search*', (route) => {
    if (route.request().headers()['if-none-match'] === '"fleet-1"') {
      revalidated = true;
      return route.fulfill({ status: 304 });
    }
    return route.fulfill({ headers: { etag: '"fleet-1"' }, json: serveSearch(ctrl, route.request().url()) });
  });
  await page.goto('/computers');
  await expect(page.getByText('1.2.3', { exact: true })).toBeVisible();
  const stale = page.getByRole('img', { name: /Требует проверки/ });
  await expect(stale).toHaveCount(0);
  await page.clock.runFor(121_000);
  await expect.poll(() => revalidated).toBe(true);
  await expect(stale).toBeVisible();
});

test('Архивирование ПК с задержкой не закрывает карточку следующего компьютера', async ({ page }) => {
  const [first, second] = makeComputers(2);
  const ctrl = await prepare(page, [first, second]);
  for (const pc of [first, second]) {
    await page.route(`**/api/v1/inventory/computers/${pc.mac_address}*`, route => route.fulfill({ json: pc }));
  }
  let archive;
  await page.route(`**/api/v1/inventory/computers/${first.mac_address}/hide`, route => { archive = route; });
  await page.goto('/computers');
  await page.getByRole('button', { name: first.hostname, exact: true }).click();
  const drawer = page.getByTestId('computer-drawer');
  await drawer.getByRole('button', { name: 'Действия с компьютером' }).click();
  await page.getByRole('menuitem', { name: 'В архив' }).click();
  await expect.poll(() => Boolean(archive)).toBe(true);
  await drawer.getByRole('button', { name: 'Закрыть карточку' }).click();
  await page.getByRole('button', { name: second.hostname, exact: true }).click();
  await expect(drawer.getByText('Пользователь и сеть')).toBeVisible();
  ctrl.computers = [second];
  await archive.fulfill({ json: { success: true } });
  await expect.poll(() => ctrl.calls.length).toBe(2);
  await expect(drawer.getByText(second.hostname, { exact: true }).first()).toBeVisible();
  await drawer.getByRole('button', { name: 'Закрыть карточку' }).click();
  await expect(page.getByRole('button', { name: first.hostname, exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: second.hostname, exact: true })).toBeVisible();
});
