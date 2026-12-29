import { createLocalTask } from './createLocalTask';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Только локальный стенд');

async function taskPage(page, { chat = true, self = false, status = 'new', extraTasks = 0 } = {}) {
  const login = await page.request.post('/api/v1/auth/login', {
    data: { username: process.env.E2E_USERNAME, password: process.env.E2E_PASSWORD },
  });
  expect(login.ok()).toBeTruthy();
  const { id } = await (await page.request.get('/api/v1/auth/me')).json();
  const task = {
    id: 'control-demo', title: 'Занести MAC', status, priority: 'normal', project_name: 'Общие задачи',
    description: 'Занести MAC-адреса во все карточки компьютеров по объекту Белушья Губа. Учесть ноутбуки, неттопы, моноблоки и системные блоки.\n\n**Что проверить при приёмке**\n\n- Число рабочих машин совпадает с данными Инвентаря.\n- На каждое рабочее место заведена одна карточка.\n- Нет дублей и неверных привязок.',
    created_by_user_id: id, created_by_full_name: 'Тестов Сотрудник Примерович',
    assignee_user_id: self ? id : id + 1,
    assignee_full_name: self ? 'Тестов Сотрудник Примерович' : 'Учебнов Исполнитель Тестович',
    due_at: '2026-12-15T12:00:00Z', is_overdue: status !== 'done',
    capabilities: { can_open_discussion: chat, can_start: self, can_upload_files: true, can_create_subtask: true },
  };
  const second = { ...task, id: 'desk-second', title: 'Проверить поставку', assignee_user_id: id,
    description: 'Проверьте количество мониторов и приложите накладную.',
    created_by_user_id: id + 2, is_overdue: false, due_at: null };
  const items = [task, second, ...Array.from({ length: extraTasks }, (_, i) => ({
    ...second, id: 'queue-' + i, title: 'Поручение №' + (i + 1),
  }))];
  await page.route(/\/api\/v1\/hub\/tasks(?:\?.*)?$/, route =>
    route.fulfill({ json: { items, total: items.length } }));
  await page.route('**/api/v1/hub/tasks/desk-second**', route =>
    route.fulfill({ json: !chat && route.request().url().endsWith('/comments')
      ? { items: [{ id: 'b', body: 'Комментарий к поставке' }] }
      : route.request().url().endsWith('/discussion')
      ? { kind: 'task', task_id: second.id, conversation_id: null }
      : route.request().url().endsWith(second.id) ? second : { items: [] } }));
  const writes = [];
  await page.route('**/api/v1/hub/tasks/control-demo**', route => {
    const req = route.request();
    if (req.method() !== 'GET') writes.push(req.url());
    if (!chat && req.url().endsWith('/comments')) return route.fulfill({ json: {
      items: [{ id: 'a', body: 'Комментарий к оборудованию' }],
    } });
    const json = req.url().endsWith('/discussion') ? { kind: 'task', task_id: task.id, conversation_id: null }
      : req.url().endsWith(task.id) ? task : { items: [] };
    return route.fulfill({ json });
  });
  await page.goto('/tasks?task=' + task.id);
  await expect(page.getByRole('heading', { name: task.title })).toBeVisible();
  return writes;
}

test('Фильтры списка можно прервать с клавиатуры и продолжить выбор роли', async ({ page }) => {
  const writes = await taskPage(page);
  await page.goto('/tasks');
  const bar = page.getByTestId('tasks-desktop-toolbar');
  const search = bar.getByRole('textbox', { name: 'Поиск по задачам' });
  await expect(search).toBeVisible();
  await search.fill('поставка');
  const toggle = bar.getByRole('button', { name: /^(Свернуть|Развернуть) фильтры/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.focus();
  for (const expanded of ['true', 'false', 'true']) {
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', expanded);
    await expect(toggle).toBeFocused();
  }
  await expect(bar.getByRole('combobox', { name: 'Исполнитель' })).toBeVisible();
  await expect(search).toHaveValue('поставка');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await toggle.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(search).toHaveValue('поставка');
  await bar.getByRole('button', { name: 'Очистить поиск' }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  const created = bar.getByTestId('tasks-role-creator');
  await created.press('Enter');
  await expect(created).toHaveAttribute('aria-pressed', 'true');
  await expect(bar.getByTestId('tasks-role-assignee')).toHaveAttribute('aria-pressed', 'false');
  expect(writes).toEqual([]);
});

test('На ноутбуке видны название, исполнитель и срок без горизонтальной прокрутки', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 720 });
  await taskPage(page);
  await page.goto('/tasks');
  const table = page.getByRole('table', { name: 'Список задач' });
  await expect(table.getByText('Занести MAC', { exact: true })).toBeVisible();
  const row = page.getByTestId('tasks-list-row-control-demo');
  await expect(row.getByText(/Учебнов Исполнитель/)).toBeVisible();
  await expect(row.getByText('Просрочено', { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: /Удалить задачу/ })).toBeInViewport();
  expect(await table.evaluate(el => el.parentElement.scrollWidth <= el.parentElement.clientWidth + 1)).toBe(true);
  await row.press('Enter');
  await expect(page.getByRole('heading', { name: 'Занести MAC' })).toBeVisible();
});

test('Зрители не сдвигают карточку, список доступен с клавиатуры и сбрасывается при переходе', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 760 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
  const writes = await taskPage(page);
  const message = page.getByRole('textbox', { name: 'Написать в обсуждение' });
  await message.fill('Несохранённый текст');
  const presence = (type, id, connection, name) => page.evaluate(args => {
    window.dispatchEvent(new CustomEvent('hub-realtime-task-presence', { detail: {
      type: 'tasks.presence.' + args.type,
      payload: { task_id: 'control-demo', connection_id: args.connection,
        collaborator: { id: args.id, full_name: args.name } },
    } }));
  }, { type, id, connection, name });
  const viewers = page.getByRole('button', { name: /Кто смотрит задачу/ });
  const description = page.getByRole('region', { name: 'Описание задачи' });
  const link = page.getByRole('button', { name: 'Копировать ссылку', exact: true }).first();
  const layout = () => Promise.all([description, message, link].map(el => el.boundingBox()));
  await expect(description).toBeInViewport();
  await description.evaluate(el => Promise.all(el.parentElement.getAnimations().map(anim => anim.finished)));
  const before = await layout();
  await presence('joined', 2, 'one', 'Учебнов Исполнитель Тестович');
  await expect(viewers).toHaveAccessibleName('Кто смотрит задачу · 1');
  await expect(message).toBeFocused();
  expect(await layout()).toEqual(before);
  await presence('present', 2, 'two', 'Учебнов Исполнитель Тестович');
  await presence('joined', 3, 'three', 'Анна Волкова');
  await expect(viewers).toHaveAccessibleName('Кто смотрит задачу · 2');
  expect(await layout()).toEqual(before);
  await viewers.press('Enter');
  const panel = page.getByRole('dialog', { name: 'Сейчас смотрят' });
  await expect(panel.getByRole('listitem')).toHaveCount(2);
  await expect(panel.getByText('Учебнов Исполнитель Тестович')).toBeVisible();
  const webgl = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return !!gl;
  });
  if (webgl) await expect(panel.locator('canvas')).toBeVisible();
  if (process.env.TASK_PREVIEW) {
    console.log('Three.js canvas:', await panel.locator('canvas').count());
    await page.screenshot({ path: test.info().outputPath('watchers.png'), animations: 'disabled' });
    const box = await panel.boundingBox();
    await page.screenshot({ path: test.info().outputPath('viewers.png'), animations: 'disabled',
      clip: { x: box.x - 20, y: box.y - 56, width: box.width + 280, height: box.height + 80 } });
  }
  await page.keyboard.press('Escape');
  await expect(viewers).toBeFocused();
  await presence('left', 2, 'one');
  await expect(viewers).toHaveAccessibleName('Кто смотрит задачу · 2');
  await presence('left', 2, 'two');
  await presence('left', 3, 'three');
  await expect(viewers).toHaveCount(0);
  expect(await layout()).toEqual(before);
  await expect(message).toHaveValue('Несохранённый текст');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1100, height: 760 });
  const compact = await layout();
  await presence('joined', 4, 'four', 'Иван Орлов');
  await viewers.click();
  await expect(panel.getByText('Иван Орлов')).toBeVisible();
  await expect(panel.locator('canvas')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Закрыть список' }).click();
  await expect(viewers).toBeFocused();
  expect(await layout()).toEqual(compact);
  await page.getByRole('navigation', { name: 'Очередь задач' }).getByRole('button', { name: /Проверить поставку/ }).click();
  await expect(page.getByRole('heading', { name: 'Проверить поставку' })).toBeVisible();
  await expect(viewers).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('Мой день прокручивается колёсиком и клавиатурой без видимой полосы', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 760 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  const writes = await taskPage(page, { extraTasks: 20 });
  const queue = page.getByRole('navigation', { name: 'Очередь задач' });
  const list = queue.getByRole('group', { name: 'Мой день' });
  await expect(list.getByRole('button')).toHaveCount(22);
  await expect(list).toHaveCSS('scrollbar-width', 'none');
  await list.focus();
  await page.keyboard.press('Home');
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBe(0);
  await list.hover();
  await page.mouse.wheel(0, 360);
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('End');
  await expect(list.getByRole('button').last()).toBeInViewport();
  const description = page.getByRole('region', { name: 'Описание задачи' });
  await expect(description.getByRole('listitem')).toHaveCount(3);
  await expect(description.getByText('Нет дублей и неверных привязок.')).toBeInViewport();
  await expect(description.getByRole('button', { name: 'Подзадача' })).toBeVisible();
  if (process.env.TASK_PREVIEW) await page.screenshot({ path: test.info().outputPath('queue.png') });
  await page.setViewportSize({ width: 1100, height: 760 });
  await expect(list).toHaveCSS('flex-direction', 'row');
  await list.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => list.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await list.getByRole('button', { name: /Проверить поставку/ }).click();
  await expect(description.getByText('Проверьте количество мониторов и приложите накладную.')).toBeVisible();
  await expect(description.getByText('Нет дублей и неверных привязок.')).toHaveCount(0);
  if (process.env.TASK_PREVIEW) await description.screenshot({ path: test.info().outputPath('description.png') });
  expect(writes).toEqual([]);
});

test('Поручение рядом с обсуждением, запрос статуса не отправляет сообщение', async ({ page }) => {
  const writes = await taskPage(page);
  await expect(page.getByTestId('task-detail-content').getByText('На контроле', { exact: true })).toBeVisible();
  const discussion = page.getByRole('tab', { name: 'Обсуждение' });
  await expect(page.getByText('Обсуждение ещё не начато')).toBeVisible();
  const left = await page.getByText('Описание задачи', { exact: true }).boundingBox();
  const top = await page.getByTestId('task-detail-content').boundingBox();
  expect(left.y - top.y).toBeLessThan(200);
  expect((await discussion.boundingBox()).x).toBeGreaterThan(left.x + left.width);
  if (process.env.TASK_PREVIEW) await page.screenshot({ path: test.info().outputPath('control.png') });
  const ask = page.getByRole('button', { name: 'Запросить статус' });
  await ask.click();
  const draft = page.getByRole('textbox', { name: 'Написать в обсуждение' });
  await expect(draft).toHaveValue(/срок/);
  await draft.fill('Мой черновик');
  await page.getByRole('tab', { name: /История/ }).click();
  await ask.click();
  await expect(draft).toHaveValue('Мой черновик');
  await page.getByRole('button', { name: 'Все параметры' }).click();
  await expect(page.getByText('Контекст задачи')).toBeVisible();
  expect(writes).toEqual([]);
});

test('Быстрая смена вкладок с клавиатуры сохраняет черновики при уменьшенном движении', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const writes = await taskPage(page);
  const draft = page.getByRole('textbox', { name: 'Написать в обсуждение' });
  const assistant = page.getByRole('tab', { name: 'Ассистент' });
  const discussion = page.getByRole('tab', { name: 'Обсуждение' });
  await draft.fill('Согласуем дату');
  await assistant.focus();
  await page.keyboard.press('Enter');
  const question = page.getByRole('textbox', { name: 'Вопрос по задаче' });
  await question.fill('Какие сроки?');
  await discussion.focus();
  await page.keyboard.press('Enter');
  await expect(discussion).toBeFocused();
  await expect(draft).toHaveValue('Согласуем дату');
  await assistant.press('Enter');
  await expect(question).toHaveValue('Какие сроки?');
  expect(await question.evaluate(input => {
    for (let node = input; node; node = node.parentElement) {
      if (node.getAnimations().some(animation => animation.effect.getKeyframes().some(frame => frame.transform))) return true;
    }
    return false;
  })).toBe(false);
  expect(writes).toEqual([]);
});

test('Очередь сохраняет текст, вложения и вопрос отдельно для каждой задачи', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 760 });
  const writes = await taskPage(page);
  const queue = page.getByRole('navigation', { name: 'Очередь задач' });
  const message = page.getByRole('textbox', { name: 'Написать в обсуждение' });
  const assistant = page.getByRole('tab', { name: 'Ассистент' });
  const question = page.getByRole('textbox', { name: 'Вопрос по задаче' });
  await expect(message).toBeInViewport();
  await message.fill('Нужны адреса');
  const picker = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Прикрепить к сообщению' }).click();
  await (await picker).setFiles({ name: 'mac.txt', mimeType: 'text/plain', buffer: Buffer.from('inventory') });
  await assistant.click();
  await question.fill('Кто исполнитель?');
  await queue.getByRole('button', { name: /Проверить поставку/ }).click();
  await expect(page.getByRole('heading', { name: 'Проверить поставку' })).toBeVisible();
  await expect(message).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Убрать mac.txt' })).toHaveCount(0);
  await assistant.click();
  await expect(question).toHaveValue('');
  await queue.getByRole('button', { name: /Занести MAC/ }).click();
  await expect(message).toHaveValue('Нужны адреса');
  await expect(page.getByRole('button', { name: 'Убрать mac.txt' })).toBeVisible();
  await assistant.click();
  await expect(question).toHaveValue('Кто исполнитель?');
  await page.setViewportSize({ width: 1050, height: 740 });
  await expect(question).toBeInViewport();
  expect(await page.locator('html').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(writes).toEqual([]);
});

test('Возврат по истории не смешивает комментарии и черновики двух задач', async ({ page }) => {
  await taskPage(page, { chat: false });
  const input = page.getByRole('textbox', { name: 'Новый комментарий' });
  await expect(page.getByText('Комментарий к оборудованию')).toBeVisible();
  await input.fill('Сверяю MAC');
  await page.getByRole('navigation', { name: 'Очередь задач' }).getByRole('button', { name: /Проверить поставку/ }).click();
  await expect(page.getByText('Комментарий к поставке')).toBeVisible();
  await expect(input).toHaveValue('');
  await page.goBack();
  await expect(page.getByText('Комментарий к оборудованию')).toBeVisible();
  await expect(page.getByText('Комментарий к поставке')).toHaveCount(0);
  await expect(input).toHaveValue('Сверяю MAC');
});

test('Исполнитель видит свои действия и файлы', async ({ page }) => {
  await taskPage(page, { self: true });
  await expect(page.getByText('Мне выполнить', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'В работу', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Запросить статус' })).toHaveCount(0);
  await page.getByRole('tab', { name: /Файлы/ }).click();
  await expect(page.getByText('Прикрепить файл', { exact: true }).first()).toBeVisible();
});

test('Без чата запрос остаётся редактируемым комментарием', async ({ page }) => {
  const writes = await taskPage(page, { chat: false });
  await page.getByRole('button', { name: 'Запросить статус' }).click();
  const field = page.getByRole('textbox', { name: 'Новый комментарий' });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(/срок/);
  expect(writes).toEqual([]);
});

async function openEmptyDiscussion(page) {
  const task = await createLocalTask(page);
  const binding = '/api/v1/hub/tasks/' + task.id + '/discussion';
  await page.route('**' + binding, route => route.request().method() === 'GET'
    ? route.fulfill({ json: { kind: 'task', task_id: task.id, conversation_id: null } }) : route.continue());
  await page.goto('/tasks?task=' + task.id);
  const input = page.getByRole('textbox', { name: 'Написать в обсуждение' });
  await expect(input).toBeVisible();
  return input;
}

async function pickFile(page, name, mimeType = 'text/plain') {
  const picked = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Прикрепить к сообщению' }).click();
  await (await picked).setFiles({ name, mimeType, buffer: Buffer.from('local test') });
}

test('Вложение без подписи, удаление, запрет архивов и повтор после потери подтверждения', async ({ page }) => {
  const input = await openEmptyDiscussion(page);
  const send = page.getByRole('button', { name: 'Отправить сообщение', exact: true });
  await pickFile(page, 'archive.zip', 'application/zip');
  await expect(page.getByText(/Архивы нельзя отправлять/)).toBeVisible();
  await expect(send).toBeDisabled();
  await pickFile(page, 'remove.txt');
  await page.getByRole('button', { name: 'Убрать remove.txt' }).click();
  await expect(send).toBeDisabled();
  await pickFile(page, 'report.txt');
  await expect(input).toHaveValue('');
  const ids = [];
  await page.route('**/api/v1/chat/upload-sessions/*/complete', async route => {
    const response = await route.fetch();
    expect(response.ok()).toBeTruthy();
    ids.push((await response.json()).id);
    return ids.length === 1 ? route.fulfill({ status: 502, json: {} }) : route.fulfill({ response });
  });
  await send.click();
  await expect(page.getByText(/Не удалось подтвердить отправку/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Убрать report.txt' })).toBeVisible();
  await send.click();
  await expect(page.getByTestId('task-discussion-workspace').getByText('report.txt').first()).toBeVisible();
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBeTruthy();
  expect(ids[0]).toBe(ids[1]);
});

test('Скриншот через Ctrl+V отправляется с подписью и документом одним сообщением', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 640 });
  const input = await openEmptyDiscussion(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(async () => {
    const canvas = globalThis.document.createElement('canvas');
    canvas.width = 220;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#1279dc';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    ctx.fillText('HUB-IT', 15, 30);
    const image = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    await globalThis.navigator.clipboard.write([new globalThis.ClipboardItem({ 'image/png': image })]);
  });
  await input.fill('Отчёт и скриншот');
  await input.press('Control+v');
  await expect(page.getByRole('img', { name: /Предпросмотр/ })).toBeVisible();
  await pickFile(page, 'result.txt');
  await input.fill('Отчёт и скриншот\nВторая строка\nТретья\nЧетвёртая\nПятая');
  await expect(page.getByRole('button', { name: 'Отправить сообщение', exact: true })).toBeInViewport();
  await expect(input).toBeInViewport();
  await input.fill('Отчёт и скриншот');
  await page.getByRole('tab', { name: /История/ }).click();
  await expect(page.getByRole('tab', { name: /История/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Обсуждение' }).click();
  await expect(input).toHaveValue('Отчёт и скриншот');
  await expect(page.getByRole('button', { name: /Убрать / })).toHaveCount(2);
  if (process.env.TASK_PREVIEW) await page.screenshot({ path: test.info().outputPath('attachments.png') });
  const result = page.waitForResponse(resp => /\/chat\/upload-sessions\/[^/]+\/complete$/.test(resp.url()));
  await input.press('Enter');
  const message = await (await result).json();
  expect(message.attachments).toHaveLength(2);
  expect(message.body).toBe('Отчёт и скриншот');
  const chat = page.getByTestId('task-discussion-workspace');
  await expect(chat.getByText('Отчёт и скриншот').first()).toBeVisible();
  await expect(chat.getByText('result.txt').first()).toBeVisible();
});

test('Первое сообщение отправляется по Enter без создания чата вручную', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  await page.emulateMedia({ colorScheme: 'dark' });
  const task = await createLocalTask(page);
  const binding = '/api/v1/hub/tasks/' + task.id + '/discussion';
  // The local backend may provision the chat at task creation. Model a still-unbound
  // detail GET but use the real idempotent open, message POST and thread read.
  await page.route('**' + binding, route => route.request().method() === 'GET'
    ? route.fulfill({ json: { kind: 'task', task_id: task.id, conversation_id: null } }) : route.continue());
  const posts = [];
  page.on('request', req => {
    if (req.method() === 'POST' && (req.url().endsWith(binding) || req.url().endsWith('/messages'))) posts.push(req.url());
  });
  await page.goto('/tasks?task=' + task.id);
  const input = page.getByRole('textbox', { name: 'Написать в обсуждение' });
  await expect(input).toBeVisible();
  await expect(page.getByRole('button', { name: 'Начать обсуждение' })).toHaveCount(0);
  const panel = page.getByRole('region', { name: 'Чат задачи' });
  const start = await panel.boundingBox();
  await expect(input).toBeInViewport();
  if (process.env.TASK_PREVIEW) await panel.screenshot({ path: test.info().outputPath('first.png'), animations: 'disabled' });
  await input.fill('   ');
  await input.press('Enter');
  await input.fill('Добрый день!');
  await input.press('Shift+Enter');
  await input.pressSequentially('Как идёт проверка поставки?');
  await expect(input).toHaveValue('Добрый день!\nКак идёт проверка поставки?');
  expect(posts).toHaveLength(0);
  await input.press('Enter');
  const chat = page.getByTestId('task-discussion-workspace');
  await expect(chat.getByText('Как идёт проверка поставки?', { exact: false }).first()).toBeVisible();
  await expect(chat.getByRole('textbox', { name: 'Сообщение' })).toBeEmpty();
  expect(posts).toHaveLength(2);
  expect(posts[0]).toContain(binding);
  await expect(page).not.toHaveURL(/task_detail_view=discussion/);
  await expect(chat.getByText(task.title, { exact: true }).first()).toBeVisible();
  const field = chat.getByRole('textbox', { name: 'Сообщение' });
  await expect(field).toBeInViewport();
  await expect(chat.getByRole('button', { name: 'Поиск по сообщениям' })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Действия чата' })).toBeVisible();
  expect((await panel.boundingBox()).height).toBeCloseTo(start.height, 0);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  if (process.env.TASK_PREVIEW) await panel.screenshot({ path: test.info().outputPath('discussion.png'), animations: 'disabled' });
  await field.fill('Оставить в черновике');
  await chat.getByRole('button', { name: 'Поиск по сообщениям' }).click();
  const search = page.getByRole('dialog').filter({ hasText: 'Поиск по сообщениям' });
  await expect(search).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(search).toBeHidden();
  await expect(field).toHaveText('Оставить в черновике');
  await panel.getByRole('button', { name: 'Развернуть', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Задача', exact: true })).toBeVisible();
  await expect(field).toHaveText('Оставить в черновике');
  await page.getByRole('tab', { name: 'Задача', exact: true }).click();
  await expect(panel).toBeVisible();
  await expect(field).toHaveText('Оставить в черновике');
});

test('Повтор после потери подтверждения сохраняет текст и не дублирует первое сообщение', async ({ page }) => {
  const task = await createLocalTask(page);
  const binding = '/api/v1/hub/tasks/' + task.id + '/discussion';
  await page.route('**' + binding, route => route.request().method() === 'GET'
    ? route.fulfill({ json: { kind: 'task', task_id: task.id, conversation_id: null } }) : route.continue());
  const attempts = [];
  await page.route('**/api/v1/chat/conversations/*/messages', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBeTruthy();
    attempts.push((await response.json()).id);
    return attempts.length === 1 ? route.fulfill({ status: 502, json: {} }) : route.fulfill({ response });
  });
  await page.goto('/tasks?task=' + task.id);
  const input = page.getByRole('textbox', { name: 'Написать в обсуждение' });
  const body = 'Поставка прибыла?';
  await input.fill(body);
  const send = page.getByRole('button', { name: 'Отправить сообщение', exact: true });
  await send.dblclick();
  await expect(page.getByText(/Не удалось подтвердить отправку/)).toBeVisible();
  await expect(input).toHaveValue(body);
  expect(attempts).toHaveLength(1);
  await page.getByRole('tab', { name: /История/ }).click();
  await expect(page.getByRole('tab', { name: /История/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Обсуждение' }).click();
  await expect(page.getByRole('tab', { name: 'Обсуждение' })).toHaveAttribute('aria-selected', 'true');
  await expect(input).toHaveValue(body);
  await send.click();
  await expect(page.getByTestId('task-discussion-workspace').getByText(body, { exact: true })).toHaveCount(1);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toBeTruthy();
  expect(attempts[1]).toBe(attempts[0]);
});

test('Отправка продолжается при выходе к списку во время открытия чата', async ({ page }) => {
  const task = await createLocalTask(page);
  const binding = '/api/v1/hub/tasks/' + task.id + '/discussion';
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  await page.route('**' + binding, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { kind: 'task', task_id: task.id, conversation_id: null } });
    await wait;
    return route.continue();
  });
  await page.goto('/tasks?task=' + task.id);
  const input = page.getByRole('textbox', { name: 'Написать в обсуждение' });
  await input.fill('Когда будет отчёт?');
  const opening = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith(binding));
  await input.press('Enter');
  await opening;
  await page.getByRole('button', { name: 'К списку', exact: true }).click();
  await expect(page.getByTestId('task-detail-content')).toHaveCount(0);
  const sent = page.waitForResponse(resp => resp.request().method() === 'POST' && resp.url().endsWith('/messages'));
  release();
  expect((await sent).ok()).toBeTruthy();
  await page.unroute('**' + binding);
  await page.goto('/tasks?task=' + task.id);
  await expect(page.getByTestId('task-discussion-workspace').getByText('Когда будет отчёт?')).toBeVisible();
});

test('Во время отправки файла в открытом чате очередь и смена вкладок заблокированы', async ({ page }) => {
  const task = await createLocalTask(page);
  expect((await page.request.post('/api/v1/hub/tasks/' + task.id + '/discussion')).ok()).toBe(true);
  await page.goto('/tasks?task=' + task.id);
  const chat = page.getByTestId('task-discussion-workspace');
  await expect(chat.getByRole('textbox', { name: 'Сообщение' })).toBeVisible();
  const assistant = page.getByRole('tab', { name: 'Ассистент' });
  const selected = page.getByRole('navigation', { name: 'Очередь задач' }).locator('[aria-current="page"]');
  await expect(selected).toBeEnabled();
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const complete = '**/api/v1/chat/upload-sessions/*/complete';
  await page.route(complete, async route => { await wait; await route.continue(); });
  await page.getByTestId('chat-file-input').setInputFiles({
    name: 'lock.txt', mimeType: 'text/plain', buffer: Buffer.from('local file'),
  });
  const started = page.waitForRequest(complete);
  await page.getByTestId('file-dialog-send').click();
  try {
    await started;
    await expect(selected).toBeDisabled();
    await expect(assistant).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Развернуть', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Действия задачи', exact: true })).toBeDisabled();
  } finally {
    release();
  }
  await expect(selected).toBeEnabled();
  await expect(assistant).toBeEnabled();
  await expect(chat.getByText('lock.txt').first()).toBeVisible();
});

test('Запрос в существующий чат попадает в редактор и не затирает черновик', async ({ page }) => {
  const task = await createLocalTask(page);
  const link = await page.request.post('/api/v1/hub/tasks/' + task.id + '/discussion');
  expect(link.status(), 'Создание обсуждения').toBe(200);
  await page.goto('/tasks?task=' + task.id);
  const field = page.getByTestId('task-discussion-workspace').getByRole('textbox', { name: 'Сообщение' });
  await expect(field).toBeVisible();
  const ask = page.getByRole('button', { name: 'Запросить статус' });
  await ask.click();
  await expect(field).toContainText('продвигается');
  await field.fill('Мой черновик');
  await ask.click();
  await expect(field).toHaveText('Мой черновик');
  await page.getByRole('tab', { name: 'Ассистент' }).click();
  await page.getByRole('tab', { name: 'Обсуждение' }).click();
  await expect(field).toHaveText('Мой черновик');
  if (process.env.TASK_PREVIEW) await page.screenshot({ path: test.info().outputPath('real-chat.png') });
  await field.fill('');
  await page.route('**/api/v1/hub/tasks/' + task.id + '/discussion', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { kind: 'task', task_id: task.id, conversation_id: null } }) : route.continue());
  await page.reload();
  await page.getByRole('textbox', { name: 'Написать в обсуждение' }).fill('Подскажите, когда будет поставка?');
  await page.getByRole('button', { name: 'Действия задачи' }).click();
  await page.getByRole('menuitem', { name: 'Развернуть обсуждение' }).click();
  await expect(field).toHaveText('Подскажите, когда будет поставка?');
});
