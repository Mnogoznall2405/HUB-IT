/* global localStorage, document, URL, getComputedStyle */
import { expect, test } from '@playwright/test';
import process from 'node:process';

test.skip(process.env.E2E_LOCAL !== '1', 'Изолированный стенд HUB');
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  const user = {
    id: 740, role: 'user', username: 'test_motion', full_name: 'Тест HUB', is_active: true,
    permissions: ['statistics.read', 'dashboard.read', 'company_structure.read', 'monitoring.read', 'docflow.read'],
    about_onboarding_completed_at: '2026-01-01T00:00:00', assigned_database: 'ITINVENT',
  };
  await page.setViewportSize({ width: 1440, height: 840 });
  await page.emulateMedia({ reducedMotion: 'no-preference', colorScheme: 'dark' });
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.addInitScript(person => {
    localStorage.setItem('user', JSON.stringify(person));
    localStorage.setItem('selected_database', 'ITINVENT');
    const progressKey = 'hubit.tours.v1.' + person.id;
    if (!localStorage.getItem(progressKey)) localStorage.setItem(progressKey, JSON.stringify({ muted: true }));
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


const dialog = page => page.getByRole('dialog', { name: /Обучение/ });
const launch = (page, name) => page.getByRole('button', { name: 'Обучение — ' + name, exact: true });
const next = page => dialog(page).getByRole('button', { name: 'Далее' });

test('Лента — запуск без смещения, пример, продолжение и проверка знаний', async ({ page }) => {
  await page.goto('/feed');
  const filter = page.getByRole('button', { name: 'Важные новости' });
  await expect(filter).toBeVisible();
  const before = await filter.boundingBox();
  await launch(page, 'Лента').click();
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByTestId('tour-highlight')).toBeVisible();
  await dialog(page).getByRole('button', { name: 'Пример' }).click();
  await expect(dialog(page).getByRole('region')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(dialog(page).getByText(/Шаг 2 из/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(launch(page, 'Лента')).toBeFocused();
  expect((await filter.boundingBox()).y).toBeCloseTo(before.y, 1);
  await page.reload();
  await launch(page, 'Лента').click();
  await expect(dialog(page).getByText(/Шаг 2 из/)).toBeVisible();
  await next(page).click();
  await next(page).click();
  await dialog(page).getByRole('button', { name: 'Сохранённые' }).click();
  await expect(dialog(page).getByRole('status')).toContainText('Верно');
  await dialog(page).getByRole('button', { name: 'Завершить' }).click();
  await expect(dialog(page)).toBeHidden();
});

test('Каталог — только разрешённые разделы, поиск и запуск на нужной странице', async ({ page }) => {
  await page.goto('/settings/about');
  const gallery = page.getByRole('region', { name: 'Обучение в HUB-IT' });
  await expect(gallery).toBeVisible();
  await expect(gallery.getByRole('button', { name: /Начать обучение — Инвентарь/ })).toHaveCount(0);
  await expect(gallery.getByRole('button', { name: /Начать обучение — Администрирование/ })).toHaveCount(0);
  await gallery.getByRole('textbox').fill('батаре');
  await gallery.getByRole('button', { name: /Начать обучение — Статистика/ }).click();
  await expect(page).toHaveURL(/\/statistics$/);
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByTestId('tour-highlight')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tab', {name:'Батареи'})).toBeVisible();
});

test('Маленький экран — все шаги помещаются, системное сокращение движения соблюдается', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await page.goto('/help');
  const handle = launch(page, 'Справка');
  await expect(handle).toBeVisible();
  const pos = await handle.boundingBox();
  await page.mouse.move(pos.x + 12, pos.y + 12);
  await page.mouse.down();
  await page.mouse.move(pos.x + 12, pos.y + 120, { steps: 5 });
  await page.mouse.up();
  expect((await handle.boundingBox()).y).toBeGreaterThan(pos.y + 80);
  await expect(dialog(page)).toHaveCount(0);
  await handle.click();
  for(let i=1;i<=4;i++) {
    await expect(dialog(page).getByText('Шаг '+i+' из 4')).toBeVisible();
    await expect(dialog(page)).toBeInViewport({ratio:0.99});
    const action = i===4 ? dialog(page).getByRole('button',{name:'Завершить'}) : next(page);
    await expect(action).toBeInViewport({ratio:1});
    expect(await page.evaluate(() => document.getAnimations().filter(a => a.animationName?.startsWith('hub-lesson')).length)).toBe(0);
    await action.click();
  }
});

test('Урок загружается по запросу, после сбоя его можно открыть без потери выбранной вкладки', async ({ page }) => {
  let requests = 0;
  await page.route(/\/tourLessons(?:-[\w-]+)?\.json(?:\?.*)?$/, route => {
    if (route.request().resourceType() !== 'fetch') return route.continue();
    requests += 1;
    return requests === 1 ? route.fulfill({ status: 503 }) : route.continue();
  });
  await page.goto('/statistics');
  const tab = page.getByRole('tab', { name: 'Батареи' });
  await tab.click();
  expect(requests).toBe(0);
  await launch(page, 'Статистика').click();
  await expect(page.getByText('Не удалось загрузить урок.')).toBeVisible();
  await page.getByRole('button', { name: 'Повторить', exact: true }).click();
  await expect(dialog(page).getByText(/Шаг 1 из/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await launch(page, 'Статистика').click();
  await expect(dialog(page).getByText(/Шаг 1 из/)).toBeVisible();
  expect(requests).toBe(2);
});

test('Обычные вкладки и возвращение из урока не теряют контекст', async ({ page }) => {
  await page.goto('/statistics');
  const tab = page.getByRole('tab', { name: 'Батареи' });
  await tab.click();
  await launch(page, 'Статистика').click();
  await expect(dialog(page)).toBeVisible();
  await expect.poll(() => dialog(page).evaluate(el => getComputedStyle(el).visibility)).toBe('visible');
  await page.keyboard.press('Escape');
  await expect(tab).toHaveAttribute('aria-selected', 'true');
});

test('Уроки открываются в рабочем разделе и не выполняют операции за пользователя', async ({ page }) => {
  const writeRequests = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/\/(docflow|monitoring|company-structure)\//.test(path) && request.method() !== 'GET') writeRequests.push(path);
  });
  for (const [path, name] of [
    ['/company-structure', 'Структура компании'],
    ['/docflow', 'Документооборот'],
    ['/monitoring', 'Мониторинг'],
  ]) {
    await page.goto(path);
    if (path === '/company-structure') await expect(page.getByTestId('company-structure-stage')).toBeVisible();
    const before = page.url();
    await launch(page, name).click();
    for (let i=1;i<=3;i++) {
      await expect(dialog(page).getByText('Шаг '+i+' из 4')).toBeVisible();
      await next(page).click();
    }
    await expect(dialog(page).getByText('Проверьте себя')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page).toHaveURL(before);
  }
  expect(writeRequests).toEqual([]);
});
