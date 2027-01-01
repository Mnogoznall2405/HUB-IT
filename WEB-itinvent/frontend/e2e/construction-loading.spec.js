import process from 'node:process';
import { expect, test } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Изолированный стенд со смоделированными ответами 1С');
test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });

const groups = ['Автопарк', 'ЖДБ', 'Теплосети', 'Теплосети 2 этап', 'Водоотведение', 'Радиоцентр']
  .map((group_name, index) => ({ group_name, group_ref: '11111111-1111-1111-1111-11111111111' + index }));
const site = { id: 'bsbf-test', name: 'Вологда', groups, team: [], managed: true };
const sitePath = '/construction/objects/' + site.id;
const project = { ...groups[0], object_id: site.id, object_name: site.name, managed: true };
const projectPath = sitePath + '/directions/' + project.group_ref;
const task = {
  id: 'test-delivery', status: 'in_progress', title: 'Проверить поставку', assignee_full_name: 'Тестов И.И.',
  project_id: 'bsbf:' + project.group_ref,
};

async function prepare(page) {
  const calls = [];
  const user = {
    id: 740, role: 'user', username: 'test_building', full_name: 'Тест HUB', is_active: true,
    permissions: ['tasks.read', 'tasks.create', 'dashboard.read', 'construction.read', 'construction.write'],
    about_onboarding_completed_at: '2026-01-01T00:00:00', assigned_database: 'ITINVENT',
  };
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.addInitScript(person => {
    localStorage.setItem('user', JSON.stringify(person));
    localStorage.setItem('selected_database', 'ITINVENT');
    localStorage.setItem('hubit.tours.v1.' + person.id, JSON.stringify({ muted: true }));
    localStorage.setItem('itinvent_notification_permission_banner_dismissed', '1');
  }, user);
  await page.route('**/api/**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    const path = pathname.replace(/^\/api\/v1/, '');
    let json = { items: [], total: 0 };
    if (path === '/auth/me') json = user;
    if (path === '/database/current') json = { id: 'ITINVENT', name: 'HUB' };
    if (path === sitePath) json = site;
    if (path === projectPath) json = project;
    if (path === '/construction/management') json = { objects: [site], employees: [] };
    if (path === '/hub/tasks') {
      calls.push({ kind: 'tasks', ids: searchParams.getAll('project_id') });
      json = { items: [task], total: 1 };
    }
    if (path.startsWith(sitePath) && path.endsWith('/requests')) {
      calls.push({ kind: 'requests', limit: searchParams.get('limit'), view: searchParams.get('view') });
      json = { ...json, overview: { stages: [{ key: 'assigned', count: 3 }] }, direction_stats: groups.map(group => ({ ...group, active: 3, overdue: 0 })) };
    }
    if (path.endsWith('/work-progress')) {
      json = { ...json, sections: [], directions: [], trend: [], summary: { total: 0, percent: null } };
    }
    return route.fulfill({ json });
  });
  return calls;
}

async function unopenedPanels(page) {
  return page.evaluate(() => performance.getEntriesByType('resource')
    .map(entry => new URL(entry.name).pathname.split('/').pop())
    .filter(name => /^Construction(WorkCharts|WorkWorkspace|ObjectSettingsDialog|RequestViews)[-.]/.test(name)));
}

test('Вологда — задачи и структура проекта не запрашивают чужие вкладки', async ({ page }) => {
  const calls = await prepare(page);
  await page.goto(projectPath + '?tab=tasks');
  await expect(page.getByRole('link', { name: /Проверить поставку/ })).toHaveAttribute('href', '/tasks?task=test-delivery');
  await expect(page.getByRole('link', { name: 'Поставить задачу' })).toBeVisible();
  expect(await unopenedPanels(page)).toEqual([]);
  await page.getByRole('tab', { name: 'Структура' }).click();
  await expect(page.getByRole('region', { name: 'Структура проекта' })).toBeVisible();
  await page.getByRole('tab', { name: 'Ход работ' }).click();
  await expect(page.getByRole('heading', { name: 'Ход работ', exact: true })).toBeVisible();
  expect(calls).toEqual([{ kind: 'tasks', ids: [task.project_id] }]);
  await page.getByRole('tab', { name: 'Снабжение' }).click();
  await expect(page.getByRole('region', { name: 'Снабжение проекта' })).toBeVisible();
  await expect.poll(() => calls.length).toBe(2);
  await page.getByRole('tab', { name: 'Обзор' }).click();
  await expect(page.getByRole('heading', { name: 'Заявки по этапам' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ход выполненных работ' })).toBeVisible();
  await page.getByRole('tab', { name: 'Заявки' }).click();
  await expect(page.getByRole('heading', { name: 'Заявки не найдены' })).toBeVisible();
  expect(calls.slice(1)).toEqual([
    { kind: 'requests', limit: '1', view: 'all' },
    { kind: 'requests', limit: '25', view: 'active' },
  ]);
});

test('Вологда — общие задачи шести проектов и настройки открываются отдельно от счётчиков заявок', async ({ page }) => {
  const calls = await prepare(page);
  await page.goto(sitePath + '?tab=tasks');
  await expect(page.getByRole('link', { name: /Проверить поставку/ })).toBeVisible();
  expect(calls).toEqual([{ kind: 'tasks', ids: groups.map(group => 'bsbf:' + group.group_ref) }]);
  expect(await unopenedPanels(page)).toEqual([]);
  await page.getByRole('button', { name: 'Настройки площадки' }).click();
  const dialog = page.getByRole('dialog', { name: 'Команда площадки' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.getByRole('tab', { name: 'Проекты' }).click();
  await expect(page.getByRole('link', { name: 'Проект Автопарк', exact: true })).toContainText('Активных: 3');
  expect(calls.map(call => call.kind)).toEqual(['tasks', 'requests']);
});
