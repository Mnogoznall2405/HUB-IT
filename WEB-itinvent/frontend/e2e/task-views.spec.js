import { test, expect } from '@playwright/test';
import { createLocalTask } from './createLocalTask';
import process from 'node:process';

test.skip(process.env.E2E_LOCAL !== '1', 'Изолированная база');
const control = '/api/v1/hub/tasks/analytics/control';
const due = (days) => new Date(Date.now() - days * 86400000).toISOString();
test('Редактирование срока сохраняет причину в контроле', async ({page}) => {
  const task = await createLocalTask(page);
  await patch(page, task, { due_at: due(2) });
  await page.goto('/tasks');
  await page.getByTestId('tasks-role-creator').click();
  await page.getByTestId('tasks-list-row-' + task.id).getByRole('button',{name:/Действия задачи/}).click();
  await page.getByText('Редактировать',{exact:true}).last().click();
  await page.getByTestId('create-due-open').click();
  await page.getByTestId('edit-due-preset-tomorrow').click();
  await page.getByLabel('Причина изменения срока').fill('Изменилось окно обслуживания');
  await page.getByRole('button',{name:'Сохранить изменения'}).click();
  await expect(page.getByTestId('create-due-open')).toHaveCount(0);
  const result = await (await page.request.get(control)).json();
  expect(result.changes.some(e=>e.task_id===task.id && e.reason==='Изменилось окно обслуживания')).toBe(true);
});

async function patch(page, task, data) {
  const res = await page.request.patch('/api/v1/hub/tasks/' + task.id, { data });
  expect(res.status()).toBe(200);
}

test('Журнал разрешённых задач фиксирует смену дат без дублирования', async ({ page, browser }) => {
  const task = await createLocalTask(page);
  const a = due(4), b = due(1);
  await patch(page, task, { due_at: a });
  await patch(page, task, { due_at: b, deadline_reason: 'Сверка рабочего места' });
  await patch(page, task, { due_at: b });
  const result = await page.request.get(control);
  expect(result.status()).toBe(200);
  const { items, changes } = await result.json();
  expect(items.find(t => t.id === task.id).due_at).toBe(b);
  const events = changes.filter(t => t.task_id === task.id);
  expect(events).toHaveLength(2);
  expect(events.find(t => t.previous_due === a)).toMatchObject({ next_due: b, reason: 'Сверка рабочего места' });
  const c = due(2), d = due(5);
  await Promise.all([patch(page, task, { due_at: c }), patch(page, task, { due_at: d })]);
  const after = await (await page.request.get(control)).json();
  const last = after.items.find(t => t.id === task.id).due_at;
  const middle = last === c ? d : c;
  const chain = after.changes.filter(e => e.task_id === task.id);
  expect(chain).toHaveLength(4);
  expect(chain.some(e => e.previous_due === b && e.next_due === middle)).toBe(true);
  expect(chain.some(e => e.previous_due === middle && e.next_due === last)).toBe(true);
  const other = await browser.newContext({ baseURL: new URL(result.url()).origin });
  try {
    expect((await other.request.get(control)).ok()).toBeFalsy();
    const login = await other.request.post('/api/v1/auth/login', { data: {
      username: process.env.E2E_USERNAME3, password: process.env.E2E_PASSWORD3,
    } });
    expect(login.ok()).toBeTruthy();
    const response = await other.request.get(control);
    expect(response.ok()).toBeTruthy();
    expect(await response.text()).not.toContain(task.id);
  } finally { await other.close(); }
});

test('Вкладки, поручение, контроль и переход из переноса в карточку', async ({ page }) => {
  const task = await createLocalTask(page);
  await patch(page, task, { due_at: due(3) });
  await patch(page, task, { due_at: due(1), deadline_reason: 'Ждём доступ в кабинет' });
  await page.goto('/tasks');
  const bar = page.getByTestId('tasks-desktop-toolbar');
  await bar.getByTestId('tasks-role-creator').click();
  for (const [label, mode] of [['Сроки','deadlines'],['Календарь','calendar'],['Гант','gantt'],['Доска','board'],['Аналитика','analytics']]) {
    await bar.getByRole('tab', { name: label, exact: true }).click();
    const pane = page.getByTestId('workspace-' + mode);
    await expect(pane).toBeVisible();
    if (mode === 'board') await expect(pane.getByText('Я поручил').first()).toBeVisible();
    expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth + 2)).toBe(true);
    await page.screenshot({path: test.info().outputPath(mode + '.png')});
  }
  const dashboard = page.getByTestId('workspace-analytics');
  for (const tab of ['Команда', 'Проекты', 'Контроль']) await dashboard.getByRole('button', {name:tab,exact:true}).click();
  await dashboard.getByText('14 дней').click();
  await expect(dashboard.getByText('Ждём доступ в кабинет').first()).toBeVisible();
  await page.screenshot({path:test.info().outputPath('control.png')});
  await dashboard.getByText('Ждём доступ в кабинет').first().click();
  await expect(page.getByRole('heading', { name: task.title })).toBeVisible();
});
