/* global localStorage, document, URL */
import { expect, test } from '@playwright/test';
import process from 'node:process';

test.skip(process.env.E2E_LOCAL !== '1', 'Изолированный стенд HUB');
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  const user = {
    id: 740, role: 'admin', username: 'test_motion', full_name: 'Тест HUB', is_active: true,
    permissions: ['statistics.read', 'dashboard.read', 'company_structure.read', 'monitoring.read', 'docflow.read'],
    about_onboarding_completed_at: '2026-01-01T00:00:00', assigned_database: 'ITINVENT',
  };
  await page.setViewportSize({ width: 1440, height: 840 });
  await page.emulateMedia({ reducedMotion: 'no-preference', colorScheme: 'dark' });
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.addInitScript(person => {
    localStorage.setItem('user', JSON.stringify(person));
    localStorage.setItem('selected_database', 'ITINVENT');
    localStorage.setItem('hubit.tours.v1.' + person.id, JSON.stringify({ muted: true }));
    localStorage.setItem('itinvent_notification_permission_banner_dismissed', '1');
  }, user);
  await page.route(/^https?:\/\/[^/]+\/api\//, route => {
    const path = new URL(route.request().url()).pathname;
    let json = { items: [], total: 0 };
    if (path.endsWith('/auth/me')) json = user;
    if (path.endsWith('/database/current')) json = { id: 'ITINVENT', name: 'HUB' };
    if (path.endsWith('/company-structure/tree')) json = {
      items: [{ id: 'root', node_type: 'root', title: 'Дирекция', children:
        ['Производство', 'Логистика'].map((title, i) => ({
          id: 'b' + i, node_type: 'block', title, parent_id: 'root', children: [],
        })),
      }],
    };
    return route.fulfill({ json });
  });
});

async function hold(page, pattern, json, status = 200) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(pattern, async route => {
    await gate;
    await route.fulfill({ json, status });
  }, { times: 1 });
  return release;
}

test('Статистика — загрузка не сдвигает показатели', async ({ page }) => {
  await page.goto('/statistics');
  const tab = page.getByRole('tab', { name: 'Батареи' });
  await expect(tab).toBeVisible();
  const release = await hold(page, '**/works/battery/statistics*', { totals: { total_operations: 127 } });
  await tab.click();
  const metric = page.getByText('Замен за период', { exact: true }).first();
  await expect(page.getByRole('progressbar').first()).toBeVisible();
  const before = await metric.boundingBox();
  release();
  await expect(page.getByText('127', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('progressbar')).toHaveCount(0);
  expect((await metric.boundingBox()).y).toBeCloseTo(before.y, 1);
});

test('Структура компании — при обновлении остаются схема и вкладки', async ({ page }) => {
  await page.goto('/company-structure');
  const tab = page.getByRole('tab', { name: 'Логистика' });
  await tab.click();
  const stage = page.getByTestId('company-structure-stage');
  const before = await stage.boundingBox();
  const release = await hold(page, '**/company-structure/tree*', { items: [] });
  const button = page.getByRole('button', { name: 'Обновить структуру' });
  await button.click();
  await expect(button).toBeDisabled();
  const during = await stage.isVisible() ? await stage.boundingBox() : null;
  release();
  await expect(button).toBeEnabled();
  expect(during?.y).toBe(before.y);
});

test('Помощь — наведение не сдвигает карточку, Esc возвращает фокус', async ({ page }) => {
  await page.goto('/help');
  const topic = page.locator('button.MuiPaper-root').first();
  await expect(topic).toBeVisible();
  const before = await topic.boundingBox();
  await topic.hover();
  await topic.evaluate(el => Promise.all(el.getAnimations().map(anim => anim.finished)));
  expect((await topic.boundingBox()).y).toBeCloseTo(before.y, 1);
  await topic.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(topic).toBeFocused();
});

test('Лента — переключение фильтра на телефоне с отключёнными анимациями', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/feed');
  await expect(page.getByText('Лента пока пуста')).toBeVisible();
  const filter = page.getByRole('button', { name: 'Важное', exact: true });
  const before = await filter.boundingBox();
  const updated = page.waitForResponse(response => response.url().includes('/hub/announcements?') && response.url().includes('priority=high'));
  await filter.click();
  await updated;
  await expect(page.getByText('Здесь пока ничего нет')).toBeVisible();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  expect((await filter.boundingBox()).y).toBeCloseTo(before.y, 1);
  expect(await page.evaluate(() => document.getAnimations().some(a => a.id === 'hub-panel'))).toBe(false);
});

test('Мониторинг — смена вкладки оставляет выбор устройства на месте', async ({ page }) => {
  const target = { id: 'm1', name: 'Узел связи', address: '192.0.2.1', interfaces: [], events: [] };
  await page.route('**/monitoring/overview', route => route.fulfill({ json: { targets: [target] } }));
  await page.route('**/monitoring/targets/m1', route => route.fulfill({ json: target }));
  await page.goto('/monitoring?device=m1');
  const current = page.getByRole('button', { name: 'Открыть Узел связи' });
  await expect(current).toHaveAttribute('aria-current', 'true');
  const before = await current.boundingBox();
  const tab = page.getByRole('tab', { name: 'События' });
  await tab.click();
  await expect(page.getByRole('tabpanel', { name: 'События' })).toBeVisible();
  expect((await current.boundingBox()).y).toBeCloseTo(before.y, 1);
  await expect(tab).toBeFocused();
});

test('Документооборот — обновление не сдвигает задания', async ({ page }) => {
  const tasks = {
    scope: 'inbox', returned: 1, source: 'live_1c',
    items: [{ ref: 'a1', title: 'Проверить накладную', task_type: 'ЗадачаИсполнителя', completed: false }],
  };
  await page.route('**/docflow/profile', route => route.fulfill({ json: { configured: true, login: 'test', status: 'valid' } }));
  await page.route('**/docflow/tasks?*', route => route.fulfill({ json: tasks }));
  await page.goto('/docflow');
  const title = page.getByText('Проверить накладную').first();
  await expect(title).toBeVisible();
  const refresh = page.getByRole('button', { name: 'Обновить задания' });
  await expect(refresh).toBeEnabled();
  const before = await title.boundingBox();
  const release = await hold(page, '**/docflow/tasks?*', tasks);
  await refresh.click();
  await expect(page.getByRole('progressbar', { name: 'Обновляем задания' })).toBeVisible();
  const during = await title.boundingBox();
  release();
  await expect(refresh).toBeEnabled();
  expect(during.y).toBeCloseTo(before.y, 1);
  expect((await title.boundingBox()).y).toBeCloseTo(before.y, 1);
});

test('Лента — запоздавший ответ не перекрывает выбранный раздел', async ({ page }) => {
  await page.goto('/feed');
  await expect(page.getByText('Лента пока пуста')).toBeVisible();
  const saved = page.getByRole('button', { name: 'Сохранённые', exact: true });
  const important = page.getByRole('button', { name: 'Важные новости' });
  await expect(saved).toBeVisible();
  const first = '**/hub/announcements?*priority=high*';
  const release = await hold(page, first, { items: [{ id: 'old', title: 'Старая публикация' }] });
  const pending = page.waitForRequest(first);
  await important.click();
  await pending;
  const before = await saved.boundingBox();
  await page.route('**/hub/announcements?*bookmarked_only=true*', route =>
    route.fulfill({ json: { items: [{ id: 'new', title: 'Сохранённая публикация', viewer_bookmarked: true }] } }));
  await saved.click();
  await expect(page.getByText('Сохранённая публикация').first()).toBeVisible();
  const finished = page.waitForResponse(first);
  release();
  await (await finished).finished();
  await expect(saved).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Старая публикация')).toHaveCount(0);
  expect((await saved.boundingBox()).y).toBeCloseTo(before.y, 1);
});

test('Ошибка нового фильтра ленты не оставляет публикации другого раздела', async ({ page }) => {
  await page.route('**/hub/announcements?*', route => route.fulfill({
    json: { items: [{ id: 'one', title: 'План работы' }], total: 1 },
  }));
  await page.goto('/feed');
  await expect(page.getByText('План работы').first()).toBeVisible();
  await page.route('**/hub/announcements?*priority=high*', route =>
    route.fulfill({ status: 422, json: { detail: 'Ошибка загрузки новостей' } }));
  await page.getByRole('button', { name: 'Важные новости' }).click();
  await expect(page.getByText('Ошибка загрузки новостей').first()).toBeVisible();
  await expect(page.getByText('План работы')).toHaveCount(0);
});

test('Документооборот — ошибка обновления сохраняет только задания текущей вкладки', async ({ page }) => {
  await page.route('**/docflow/profile', route =>
    route.fulfill({ json: { configured: true, login: 'test', status: 'valid' } }));
  await page.route('**/docflow/tasks?*', route => route.fulfill({ json: {
    scope: 'inbox', returned: 1, items: [{ ref: 'a1', title: 'Задание в работе', completed: false }],
  } }));
  await page.goto('/docflow');
  const current = page.getByText('Задание в работе').first();
  await expect(current).toBeVisible();
  await page.route('**/docflow/tasks?*', route => route.fulfill({ status: 422, json: { detail: 'Ошибка списка' } }));
  await page.getByRole('button', { name: 'Обновить задания' }).click();
  await expect(page.getByRole('button', { name: 'Повторить' }).first()).toBeVisible();
  await expect(current).toBeVisible();
  const release = await hold(page, '**/docflow/tasks?*', { detail: 'Ошибка списка' }, 422);
  const completed = page.getByRole('button', { name: 'Завершённые' });
  await completed.click();
  await expect(page.getByRole('button', { name: 'Задание в работе' })).toBeDisabled();
  release();
  await expect(completed).toBeEnabled();
  await expect(current).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Повторить' }).first()).toBeVisible();
});
