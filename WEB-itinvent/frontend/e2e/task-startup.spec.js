import { expect, test } from '@playwright/test';
import process from 'node:process';
import { createLocalTask } from './createLocalTask';

test.skip(process.env.E2E_LOCAL !== '1', 'Только изолированный стенд');
test.use({ serviceWorkers: 'block' });

test('Список задач не загружает карточку и аналитику до выбора пользователя', async ({ page }) => {
  const task = await createLocalTask(page);
  const scripts = [];
  page.on('request', request => {
    if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname);
  });
  const detail = /\/TasksDetailPanel(?:-[\w-]+)?\.jsx?$/;
  const charts = /\/TasksAnalytics(?:View|Charts)(?:-[\w-]+)?\.jsx?$/;
  await page.goto('/tasks');
  const bar = page.getByTestId('tasks-desktop-toolbar');
  await bar.getByTestId('tasks-role-creator').click();
  const row = page.getByTestId('tasks-list-row-' + task.id);
  await expect(row).toBeVisible();
  // Include work scheduled for the first idle period, after React has mounted.
  await page.evaluate(() => new Promise(resolve => {
    window.requestIdleCallback(() => window.requestAnimationFrame(() => resolve()), { timeout: 5000 });
  }));
  expect(scripts.filter(file => charts.test(file) || detail.test(file))).toEqual([]);

  await row.getByText(task.title, { exact: true }).click();
  await expect(page.getByRole('heading', { name: task.title })).toBeVisible();
  expect(scripts.some(file => detail.test(file))).toBe(true);
  expect(scripts.some(file => charts.test(file))).toBe(false);
  await page.goBack();
  await expect(row).toBeVisible();

  const analytics = bar.getByRole('tab', { name: 'Аналитика', exact: true });
  await analytics.focus();
  await analytics.press('Enter');
  await expect(page.getByTestId('workspace-analytics')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Контроль', exact: true })).toBeVisible();
  expect(scripts.some(file => charts.test(file))).toBe(true);
});

test('Открытая карточка и список используют один ответ при изменении задачи', async ({ page }) => {
  const task = await createLocalTask(page);
  const title = 'Поставка перенесена на завтра';
  let detailReads = 0;
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.route('**/api/v1/hub/tasks/' + task.id, async route => {
    const updated = ++detailReads > 1;
    const response = await route.fetch();
    const original = await response.json();
    await route.fulfill({ response, json: { ...original, title: updated ? title : 'Исходная поставка' } });
  });
  await page.goto('/tasks');
  await page.getByTestId('tasks-role-creator').click();
  const row = page.getByTestId('tasks-list-row-' + task.id);
  await row.getByText(task.title, { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Исходная поставка' })).toBeVisible();
  expect(detailReads).toBe(1);
  await page.evaluate(id => {
    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed', {
      detail: { payload: { task_id: id, operation: 'updated' } },
    }));
  }, task.id);
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.goBack();
  await expect(row.getByText(title, { exact: true })).toBeVisible();
  expect(detailReads).toBe(2);
});

test('Возврат до открытия карточки сохраняет непрочитанные комментарии', async ({ page }) => {
  const task = await createLocalTask(page);
  const api = '/api/v1/hub/tasks/' + task.id;
  const body = 'Комментарий к поставке';
  const marks = [];
  const first = { id: 'unread', username: 'Коллега', body, created_at: '2026-01-01T10:00:00Z' };
  const later = { ...first, id: 'later', body: 'Изменился срок поставки', created_at: '2026-01-01T10:01:00Z' };
  await page.route('**' + api, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), has_unread_comments: true } });
  });
  await page.route('**' + api + '/comments', route => route.fulfill({
    json: { items: marks.length ? [first, later] : [first] },
  }));
  await page.route('**' + api + '/comments/mark-seen*', route => {
    const params = new URL(route.request().url()).searchParams;
    marks.push([route.request().method(), params.get('last_comment_id')]);
    return route.fulfill({ json: { has_unread_comments: marks.length === 1 } });
  });
  let releasePanel;
  const panel = new Promise(resolve => { releasePanel = resolve; });
  await page.route(/\/TasksDetailPanel(?:-[\w-]+)?\.jsx?$/, async route => {
    await panel;
    await route.continue();
  });

  await page.goto('/tasks');
  const bar = page.getByTestId('tasks-desktop-toolbar');
  await expect(bar).toBeVisible();
  const comments = page.waitForResponse(response => response.url().endsWith(api + '/comments'));
  try {
    await page.goto('/tasks?task=' + task.id + '&task_tab=comments', { waitUntil: 'domcontentloaded' });
    await (await comments).finished();
    await expect(page.getByLabel('Загрузка карточки задачи')).toBeVisible();
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await expect(bar).toBeVisible();
    expect(marks).toEqual([]);
  } finally {
    releasePanel();
  }
  await page.goForward();
  await expect(page.getByText(body, { exact: true })).toBeVisible();
  await expect.poll(() => marks).toEqual([['POST', 'unread']]);

  // A new comment arrived before the acknowledgement. Revisit without
  // a websocket event or reopening the card to fetch the new content.
  await page.getByRole('tab', { name: /^История/ }).click();
  await page.getByRole('tab', { name: /^(Архив|Комментарии)/ }).click();
  await expect(page.getByText(later.body, { exact: true })).toBeVisible();
  await expect.poll(() => marks).toEqual([['POST', 'unread'], ['POST', 'later']]);
});
