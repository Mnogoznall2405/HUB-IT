import { createLocalTask } from './createLocalTask';
import { Buffer } from 'node:buffer';
import { buildSync } from 'esbuild';
import process from 'node:process';
import { URL } from 'node:url';
import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Только локальный стенд');

async function home(page, failed = false, overrides = {}) {
  const login = await page.request.post('/api/v1/auth/login', {
    data: { username: process.env.E2E_USERNAME, password: process.env.E2E_PASSWORD },
  });
  expect(login.ok()).toBeTruthy();
  if (typeof overrides === 'function') overrides = overrides((await (await page.request.get('/api/v1/auth/me')).json()).id);
  await page.route('**/api/v1/hub/dashboard**', route => route.fulfill(failed ? { status: 502 } : {
    json: {
      my_tasks: { items: [
        { id: 'm1', title: 'Согласовать поставку мониторов', status: 'in_progress', is_overdue: true,
          due_at: '2025-01-03T08:00:00Z', has_unread_comments: true },
        { id: 'm2', title: 'Проверить переговорную', status: 'in_progress', has_unread_comments: true },
        { id: 'm3', title: 'Передать ноутбук', status: 'open' },
        { id: 'm4', title: 'Закрытое поручение', status: 'done', is_overdue: true },
      ] },
      announcements: { items: [
        { id: 'n1', title: 'Новые правила пропусков', is_ack_pending: true },
        { id: 'n2', title: 'Сегодня обновление сети', preview: 'Сохраните документы до 19 часов.' },
      ] },
      unread_counts: { notifications_unread_total: 2 },
      ...overrides,
    },
  }));
  await page.goto('/dashboard');
  await expect(page.getByTestId('dashboard-today-header')).toBeVisible();
}

async function employee(page) {
  await page.route('**/api/v1/auth/me', async route => {
    const response = await route.fetch();
    const user = await response.json();
    const permissions = ['dashboard.read', 'tasks.read', 'chat.read', 'chat.ai.use', 'chat.write'];
    await route.fulfill({ response, json: { ...user, role: 'viewer', permissions } });
  });
}

test('Сводка учитывает дела за пределами выборки и права сотрудника', async ({ page }) => {
  await employee(page);
  await home(page, false, {
    my_tasks: { items: [] }, announcements: { items: [], ack_pending_total: 1 },
    summary: { tasks_overdue: 1, tasks_open_total: 2, announcements_ack_pending: 1 },
  });
  await expect(page.getByText('Всё спокойно')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Спросить HUB Ассистент' })).toHaveCount(0);
  await expect(page.getByText('Открытых задач нет')).toHaveCount(0);
  await expect(page.getByText(/Есть другие задачи/)).toBeVisible();
  await page.getByRole('button', { name: 'Разобрать входящие' }).click();
  await expect(page.getByRole('button', { name: 'Обязательные объявления в ленте' })).toBeVisible();
});

test('Быстрые переключения очереди сохраняют фокус, выбранный фильтр и положение кнопок', async ({ page }) => {
  await home(page);
  const filters = page.getByRole('group', { name: 'Фильтр очереди' });
  const button = name => filters.getByRole('button', { name, exact: true });
  const tasks = button('Задачи');
  await tasks.focus();
  const before = await tasks.boundingBox();
  for (const name of ['Задачи', 'Входящие', 'Сегодня', 'Задачи']) {
    await button(name).press('Enter');
    await expect(button(name)).toHaveAttribute('aria-pressed', 'true');
  }
  await expect(tasks).toBeFocused();
  await expect(page.getByRole('group', { name: 'Моя роль' })).toBeVisible();
  expect((await tasks.boundingBox()).x).toBeCloseTo(before.x, 0);
  const marker = filters.locator(':scope > [aria-hidden="true"]');
  const aligned = async target => {
    await expect.poll(async () => {
      const a = await marker.boundingBox();
      const b = await target.boundingBox();
      return Math.max(...['x', 'y', 'width', 'height'].map(k => Math.abs(a[k] - b[k])));
    }).toBeLessThan(1);
  };
  await aligned(tasks);
  await page.setViewportSize({ width: 360, height: 780 });
  await button('Входящие').click();
  await aligned(button('Входящие'));
  expect(await filters.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await button('Все').press('Enter');
  await expect(button('Все')).toHaveAttribute('aria-pressed', 'true');
  await aligned(button('Все'));
  expect(await filters.evaluate(node => node.getAnimations({ subtree: true })
    .some(a => a.effect.target.getAttribute('aria-hidden') === 'true'
      && a.effect.getKeyframes().some(frame => frame.transform)))).toBe(false);
});

test('В очереди нет повторов, фильтры сохраняют доступ к источникам', async ({ page }) => {
  await home(page);
  const dashboard = page.getByTestId('dashboard-sections');
  const focus = dashboard.getByText('Согласовать поставку мониторов', { exact: true });
  await expect(focus).toHaveCount(1);
  await expect(dashboard.getByText('Закрытое поручение')).toHaveCount(0);
  await expect(dashboard.getByText('Новые правила пропусков', { exact: true })).toHaveCount(1);
  await dashboard.getByRole('button', { name: 'Входящие', exact: true }).click();
  await expect(focus).toHaveCount(0);
  await expect(dashboard.getByText('Новые правила пропусков')).toBeVisible();
  await dashboard.getByRole('button', { name: 'Задачи', exact: true }).click();
  await expect(focus).toBeVisible();
  await expect(dashboard.getByText('Новые правила пропусков')).toHaveCount(0);
  await focus.click();
  await expect(page).toHaveURL(/\/tasks\?task=m1/);
});

test('Поручение, совместная работа и проверка различаются в сводке, очереди и OpenCode', async ({ page }) => {
  await openCode(page);
  await home(page, false, id => ({
    my_tasks: { items: [
      { id: 'm1', title: 'Занести MAC', status: 'new', is_overdue: true, created_by_user_id: id,
        assignee_user_id: 8007, assignee_full_name: 'Иван Орлов' },
      { id: 'm2', title: 'Настроить сеть', status: 'in_progress', created_by_user_id: id,
        assignee_user_ids: [8007, String(id)] },
      { id: 'm3', title: 'Проверить акт', status: 'review', controller_user_id: id, assignee_user_id: 8007 },
      { id: 'm4', title: 'Сдано в срок', status: 'review', created_by_user_id: 8007, assignee_user_id: id },
    ] },
  }));
  const brief = page.getByTestId('dashboard-section-attention');
  await expect(brief).toContainText('На контроле');
  await expect(brief).toContainText('Иван Орлов');
  await expect(brief).not.toContainText('Сначала — Занести MAC');
  const tasks = page.getByTestId('dashboard-section-tasks');
  await expect(tasks.getByTestId('dashboard-task-row').filter({ hasText: 'Настроить сеть' })).toContainText('Мне выполнить');
  await expect(tasks.getByTestId('dashboard-task-row').filter({ hasText: 'Сдано в срок' })).toContainText('Ожидает проверки');
  await tasks.getByRole('button', { name: 'Задачи', exact: true }).click();
  await tasks.getByRole('button', { name: 'На контроле', exact: true }).click();
  await expect(tasks.getByTestId('dashboard-task-row')).toHaveCount(1);
  await expect(tasks).toContainText('Иван Орлов');
  await tasks.getByRole('button', { name: 'На проверке', exact: true }).click();
  await expect(tasks).toContainText('Проверить акт');
  await expect(tasks).not.toContainText('Занести MAC');
  await page.getByRole('button', { name: 'С чего начать?' }).click();
  const field = page.getByRole('textbox', { name: 'Спросить HUB Ассистент' });
  await expect(field).toHaveValue(/постановщик.*Иван Орлов.*Занести MAC/i);
  await field.press('Enter');
  const panel = page.getByRole('region', { name: 'HUB Ассистент' });
  await expect(panel.frameLocator('iframe').getByRole('textbox')).toHaveValue(/постановщик.*Иван Орлов.*Занести MAC/i);
  await expect(panel).toHaveCSS('border-top-left-radius', '6px');
});

test('Контролёр-исполнитель не получает предложение проверить собственную работу', async ({ page }) => {
  await home(page, false, id => ({
    my_tasks: { items: [{ id: 'm7', title: 'Отчёт за неделю', status: 'review', created_by_user_id: 8007,
      controller_user_id: id, assignee_user_id: id }] },
    announcements: { items: [] }, summary: { tasks_review_required: 1, tasks_open_total: 1 },
  }));
  const brief = page.getByTestId('dashboard-section-attention');
  await expect(brief).toContainText('Ожидает проверки');
  await expect(brief).not.toContainText('ждёт вашей проверки');
  await expect(page.getByText(/Есть другие задачи/)).toHaveCount(0);
});

test('Отсутствия занимают три строки, поиск показывает актуальные записи и подробности', async ({ page }) => {
  const people = ['Иван Орлов', 'Семён Дроздов', 'Анна Котова', 'Нина Лунева'].map((display_name, id) => ({
    id, display_name, starts_on: '2026-12-01', ends_on: '2026-12-31', source: 'zup',
    kind_label: 'Отпуск неоплачиваемый по разрешению работодателя', department: 'Отдел снабжения',
  }));
  const items = [people[0], { ...people[0], id: 700 }, ...people.slice(1)];
  await page.route('**/hub/absences**', route => route.fulfill({ json: { zup_items: items, items: [] } }));
  await page.route('**/docflow/absences**', route => route.fulfill({ json: { status: 'available', items: [
    { id: 'past', display_name: 'Вчерашняя запись', starts_on: '2026-12-01', ends_on: '2026-12-27' },
    { id: 'now', display_name: 'Ольга Гусева', label: 'Отпуск', comment: 'Особое условие',
      starts_on: '2026-12-28', ends_on: '2026-12-28', will_handle_tasks: true },
  ] } }));
  await home(page, false, { absences_today: { items, on: '2026-12-28', count: 8 } });
  const box = page.getByTestId('dashboard-section-absences');
  await expect(box.getByText('Иван Орлов')).toHaveCount(1);
  await expect(box.getByText('Анна Котова')).toBeVisible();
  await expect(box.getByText('Нина Лунева')).toHaveCount(0);
  await box.getByRole('button', { name: 'Все отсутствия' }).click();
  const dialog = page.getByRole('dialog', { name: 'Отсутствуют сегодня' });
  await expect(dialog.getByText('Нина Лунева')).toBeVisible();
  await expect(dialog.getByText('Ольга Гусева')).toBeVisible();
  await expect(dialog.getByText('Вчерашняя запись')).toHaveCount(0);
  await dialog.getByRole('textbox').fill('гусев');
  await expect(dialog.getByText('Иван Орлов')).toHaveCount(0);
  await dialog.getByText('Ольга Гусева').click();
  await expect(dialog.getByText('Особое условие')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('Сбой сводки не отображается как пустой спокойный день', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
  await home(page, true);
  await expect(page.getByText('Не удалось обновить сводку.')).toBeVisible();
  await expect(page.getByText('Всё спокойно')).toHaveCount(0);
  await expect(page.getByText(/Request failed/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Обновить главную' })).toBeEnabled();
});

async function openCode(page, history) {
  const calls = [];
  page.on('request', request => {
    if (/\/chat\/ai\/bots|\/assistant\/session-binding|\/opencode-gui\//.test(request.url())) {
      calls.push(new URL(request.url()).pathname);
    }
  });
  await page.route('**/assistant/session-binding', async route => {
    const response = await route.fetch();
    expect(response.ok()).toBeTruthy();
    await route.fulfill({ response, json: { ...await response.json(), sharedOpenCode: true } });
  });
  await page.route('**/assistant/grant', route => route.fulfill({ json: {
    grant: 'hubag1.local.fixture', expires_at: new Date(Date.now() + 60000).toISOString(),
    profile: { version: 1, provider_id: 'hub', default_model: 'auto',
      models: [{ id: 'auto', name: 'HUB Assistant', tool_call: true, attachment: false, context_window: null, max_output_tokens: 8000 }],
      limits: { max_request_bytes: 160000, grant_ttl_seconds: 3600 } },
  } }));
  await page.routeWebSocket('**/assistant/shared/ws**', ws => ws.onMessage(raw => {
    const message = JSON.parse(raw);
    if (history && message.type === 'opencode.apiRequest' && message.method === 'GET' && message.path.includes('/message?')) {
      const send = (type, data) => ws.send(JSON.stringify({ version: 1, type, requestId: message.requestId, ...data }));
      send('opencode.responseStart', { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' } });
      send('opencode.responseData', { dataBase64: Buffer.from(JSON.stringify({ data: history() })).toString('base64') });
      send('opencode.responseEnd', {});
    }
    if (message.type === 'opencode.open') ws.send(JSON.stringify({
      version: 1, type: 'opencode.openResult', requestId: message.requestId, status: 'bound', workingDirectory: null,
    }));
  }));
  const runtime = buildSync({
    entryPoints: ['../../desktop/opencode-gui/upstream-package/v2.4.5/packages/app/src/runtime/hub-shared-startup.ts'],
    bundle: true, write: false, format: 'iife',
  }).outputFiles[0].text;
  await page.route('**/opencode-gui/**', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<button>Сменить чат</button><textarea></textarea><textarea hidden>Вторая вкладка</textarea>
    <script>${runtime}</script><script>
      const token = new URLSearchParams(location.search).get('hubBridgeToken');
      const send = (type, data) => parent.postMessage({ version: 1, type, token, ...data }, '*');
      const fields = [...document.querySelectorAll('textarea')];
      const startup = window.__HUB_STARTUP__;
      let active = 0;
      // The shared runtime restores a prior tab after the first editor mounts,
      // unless it has already received user input.
      let touched = false;
      window.addEventListener('input', () => { touched = true; }, { capture: true });
      const report = () => send('opencode.activeSession', { sessionId: 'ses_' + 'ab'[active].repeat(26) });
      document.querySelector('button').onclick = () => {
        fields[active].hidden = true;
        active = 1 - active;
        fields[active].hidden = false;
        report();
      };
      onmessage = ({ data }) => {
        if (data.type === 'opencode.startupHandoff' && data.text) {
          setTimeout(() => {
            if (!touched) document.querySelector('button').click();
            document.body.setAttribute('data-restore-checked', 'true');
          }, 50);
        }
        if (data.type !== 'opencode.ready') return;
        report();
        for (const field of fields) {
          const editor = {
            visible: () => !field.hidden,
            async insert(text, focus) {
              const save = startup.drafts.get(field);
              if (!save) return false;
              field.value += field.value && text ? '\\n\\n' + text : text;
              if (focus) field.focus();
              return save();
            },
          };
          startup.attach(editor);
          startup.ready(editor);
        }
      };
      send('opencode.hello', { transport: 'bridge' });
    </script>`,
  }));
  return calls;
}

for (const existing of [false, true]) {
  test('Вставка ответа в обсуждение с правкой перед отправкой — ' + (existing ? 'активный чат' : 'первое сообщение'), async ({ page }) => {
    const task = await createLocalTask(page);
    if (existing) expect((await page.request.post('/api/v1/hub/tasks/' + task.id + '/discussion')).ok()).toBeTruthy();
    else await page.route('**/api/v1/hub/tasks/' + task.id + '/discussion', route => route.request().method() === 'GET'
      ? route.fulfill({ json: { kind: 'task', task_id: task.id, conversation_id: null } }) : route.continue());
    let source = 'another-task';
    await openCode(page, () => [
      { type: 'idle', outcome: 'succeeded' },
      { type: 'assistant', content: [{ type: 'reasoning', text: 'Скрыто' }, { type: 'text', text: 'Срок поставки уточняем.' }] },
      ...(existing ? [{ type: 'user', text: 'Сделай короче' }, { type: 'idle', outcome: 'succeeded' }] : []),
      { type: 'user', text: 'Открой задачу HUB по ID ' + source + ' и прочитай вложения в карточке.' },
    ]);
    await page.goto('/tasks?task=' + task.id);
    const field = existing ? page.getByTestId('task-discussion-workspace').getByRole('textbox', { name: 'Сообщение' })
      : page.getByRole('textbox', { name: 'Написать в обсуждение' });
    await expect(field).toBeVisible();
    await field.fill('Коллеги!');
    await page.getByRole('tab', { name: 'Ассистент' }).click();
    const question = page.getByRole('textbox', { name: 'Вопрос по задаче' });
    await question.fill('Подготовь ответ.');
    await question.press('Enter');
    const panel = page.getByRole('region', { name: 'HUB Ассистент' });
    await expect(panel.frameLocator('iframe').getByRole('textbox')).toHaveValue(/Подготовь ответ/, { timeout: 20000 });
    const insert = panel.getByRole('button', { name: 'Вставить ответ' });
    await expect(insert).toBeEnabled();
    await insert.click();
    await expect(page.getByText(/Нет готового ответа/)).toBeVisible();
    source = task.id;
    await insert.click();
    if (existing) {
      const preview = page.getByRole('dialog', { name: /Добавить в черновик/ });
      await expect(preview).toContainText('Срок поставки уточняем.');
      await preview.getByRole('button', { name: 'Вставить в черновик' }).click();
    }
    await expect(panel).toBeHidden();
    await expect(field).toBeFocused();
    const expected = 'Коллеги!\n\nСрок поставки уточняем.';
    if (existing) await expect(field).toHaveText(expected, { useInnerText: true });
    else await expect(field).toHaveValue(expected);
    const edited = 'Коллеги! Срок уточним к пятнице.';
    await field.fill(edited);
    await field.press('Enter');
    await expect(page.getByTestId('task-discussion-workspace').getByText(edited, { exact: true })).toBeVisible();
  });
}

test('Вопрос из карточки передаёт точную задачу, роль и запрос на чтение вложений', async ({ page }) => {
  await openCode(page);
  await home(page);
  const { id } = await (await page.request.get('/api/v1/auth/me')).json();
  const task = {
    id: 'm1', title: 'Согласовать поставку мониторов', description: 'Проверить накладную',
    created_by_user_id: id, assignee_user_id: id + 1, assignee_full_name: 'Тестовый Исполнитель',
    status: 'in_progress', priority: 'normal', attachments_count: 2,
    attachments: [{ id: 'a', file_name: 'Акт.pdf' }, { id: 'b', file_name: 'Данные.xlsx' }],
  };
  await page.route('**/api/v1/hub/tasks/m1**', route =>
    route.fulfill({ json: route.request().url().endsWith('/m1') ? task : { items: [] } }));
  await page.getByTestId('dashboard-sections').getByText(task.title, { exact: true }).click();
  await page.getByRole('tab', { name: 'Ассистент' }).click();
  const field = page.getByRole('textbox', { name: 'Вопрос по задаче' });
  await expect(field).toBeVisible();
  await expect(page.getByText('Задача и 2 файла', { exact: true })).toBeVisible();
  await field.fill('Совпадают ли количества?');
  await field.press('Enter');
  const panel = page.getByRole('region', { name: 'HUB Ассистент' });
  const composer = panel.frameLocator('iframe').getByRole('textbox');
  await expect(composer).toHaveValue(/Совпадают ли количества\?/, { timeout: 20000 });
  await expect(panel.frameLocator('iframe').locator('body')).toHaveAttribute('data-restore-checked', 'true');
  const draft = await composer.inputValue();
  expect(draft).toContain('m1');
  expect(draft).toContain('постановщик');
  expect(draft).toContain('Проверить накладную');
  expect(draft).toContain('Акт.pdf');
  expect(draft).toContain('Данные.xlsx');
  expect(draft).toMatch(/прочитай вложения/i);
  expect(draft).toContain('всю переписку');
  expect(draft).toContain('hub_chat_messages_list');
  expect(draft).toContain('task_id=m1');
  expect(draft).toContain('with_files=true');
  expect(draft).toContain('next');
  await panel.getByRole('button', { name: 'Свернуть ассистента' }).click();
  await expect(page.getByRole('tab', { name: 'Ассистент' })).toBeFocused();
  await page.getByRole('button', { name: 'Сводка по задаче' }).click();
  await expect(composer).toHaveValue(/Кратко опиши задачу[\s\S]*m1[\s\S]*прочитай вложения[\s\S]*всю переписку/i);
  await page.setViewportSize({ width: 1536, height: 800 });
  const title = page.getByRole('heading', { name: task.title });
  await expect.poll(async () => {
    const left = await title.boundingBox();
    return left.x + left.width <= (await panel.boundingBox()).x;
  }).toBe(true);
  await panel.getByRole('button', { name: 'К обсуждению' }).click();
  await expect(panel).toBeHidden();
  await expect(page.getByRole('tab', { name: /Комментарии|Обсуждение/ }).first()).toHaveAttribute('aria-selected', 'true');
});

test('Вопрос попадает в OpenCode один раз, сворачивание сохраняет сессию', async ({ page }) => {
  const calls = await openCode(page);
  const scripts = [];
  page.on('request', request => {
    if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname);
  });
  await home(page);
  const header = page.getByTestId('page-top-bar');
  await expect(header.getByRole('heading', { name: 'Главная', exact: true })).toHaveCount(0);
  await expect(header.getByTestId('dashboard-today-header')).toBeVisible();
  await expect(header.getByRole('button', { name: 'Открыть уведомления' })).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Спросить HUB Ассистент' });
  await expect(input).toBeVisible();
  expect(calls).toEqual([]);
  await page.getByRole('button', { name: 'С чего начать?' }).click();
  await expect(input).toHaveValue(/Согласовать поставку мониторов/);
  await input.fill('С чего начать сегодня?');
  expect(scripts.filter(file => /\/(?:opencodeFrameBridge|ChatCallsProvider|AiAgent)(?:-[\w-]+)?\.jsx?$/.test(file))).toEqual([]);
  await input.press('Enter');
  const panel = page.getByRole('region', { name: 'HUB Ассистент' });
  const composer = panel.frameLocator('iframe').getByRole('textbox');
  await expect(composer).toHaveValue('С чего начать сегодня?', { timeout: 20000 });
  await expect(page).toHaveURL(/\/dashboard$/);
  await composer.fill('Черновик');
  await panel.getByRole('button', { name: 'Свернуть ассистента' }).click();
  await expect(panel).toBeHidden();
  await expect(input).toHaveValue('');
  await input.fill('Новый вопрос');
  await input.press('Enter');
  await expect(composer).toHaveValue('Черновик\n\nНовый вопрос');
  await expect(input).toHaveValue('');
  await panel.getByRole('button', { name: 'Свернуть ассистента' }).click();
  await page.getByRole('button', { name: 'Открыть HUB Ассистент' }).click();
  await expect(composer).toHaveValue('Черновик\n\nНовый вопрос');
  const switchChat = panel.frameLocator('iframe').getByRole('button', { name: 'Сменить чат' });
  await switchChat.press('Enter');
  await expect(composer).toHaveValue('Вторая вкладка');
  await panel.getByRole('button', { name: 'Свернуть ассистента' }).click();
  await input.fill('Отдельный вопрос');
  await input.press('Enter');
  await expect(composer).toHaveValue('Вторая вкладка\n\nОтдельный вопрос');
  await expect(composer).toBeFocused();
  await expect(input).toHaveValue('');
  await expect(panel.getByTestId('assistant-startup-orphan')).toHaveCount(0);
  await switchChat.press('Enter');
  await expect(composer).toHaveValue('Черновик\n\nНовый вопрос');
  expect(calls.filter(path => path.includes('opencode-gui'))).toHaveLength(1);
  expect(calls.some(path => path.includes('/chat/ai/'))).toBe(false);
});

test('Старый адрес в чате сохраняет только подтверждения, без поля для переписки', async ({ page }) => {
  test.skip(process.env.E2E_AI_RELIABILITY !== '1', 'Требуется локальная карточка согласования');
  await home(page);
  await page.goto('/chat?conversation=reliability-progress');
  await expect(page.getByRole('region', { name: 'Подтверждения HUB' })).toBeVisible();
  await expect(page.getByTestId('chat-composer-textarea')).toHaveCount(0);
});

test('Старая ссылка открывает OpenCode, отключённый сервер не возвращает старый чат', async ({ page }) => {
  const calls = await openCode(page);
  await home(page);
  await page.goto('/ai-agent?mode=shared&replyConversation=1&replyMessage=2');
  await expect(page.frameLocator('iframe[title="HUB Assistant"]').getByRole('textbox')).toBeVisible();
  await page.route('**/assistant/session-binding', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), sharedOpenCode: false } });
  });
  await page.goto('/ai-agent');
  await expect(page.getByText('OpenCode недоступен', { exact: true })).toBeVisible();
  expect(calls.some(path => path.includes('/chat/ai/'))).toBe(false);
});
