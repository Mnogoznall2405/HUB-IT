import { expect, test } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Uses the isolated local mailbox and task fixtures');
test.use({ viewport: { width: 440, height: 956 }, isMobile: true, hasTouch: true });

const safeTop = 62;
const safeBottom = 34;

test.beforeEach(async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: safeTop, bottom: safeBottom } });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    localStorage.setItem('hubit:desktop-handoff', 'never');
  });
  const login = await page.request.post('/api/v1/auth/login', {
    data: { username: process.env.E2E_USERNAME, password: process.env.E2E_PASSWORD },
  });
  expect(login.ok()).toBeTruthy();
});

async function expectSafe(page, control) {
  await expect(control).toBeVisible();
  await expect.poll(async () => {
    const rect = await control.boundingBox();
    return rect && rect.y >= safeTop && rect.y + rect.height <= page.viewportSize().height - safeBottom;
  }).toBe(true);
}

async function landscape(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 21, left: 62, right: 62 } });
  await page.setViewportSize({ width: 956, height: 440 });
}

async function mockMailbox(page, senders) {
  const mailbox = {
    id: 'primary', mailbox_id: 'primary', mailbox_email: 'user@example.com', mailbox_login: 'user@example.com',
    mail_requires_password: false, mail_requires_relogin: false, mail_is_configured: true, is_primary: true,
  };
  const message = {
    id: 'local-inbox', subject: 'Рабочая встреча', sender: 'team@example.com',
    is_read: true, received_at: new Date().toISOString(), body_html: '<p>Обсудим план.</p>', attachments: [],
  };
  const items = senders ? senders.map((person, i) => ({
    ...message, id: 'mail-' + i, subject: 'Письмо ' + i, sender_person: person, sender: person.email,
  })) : [message];
  const messages = { items, total: items.length, has_more: false };
  const bootstrap = {
    ...mailbox, mailboxInfo: mailbox, selected_mailbox: mailbox, mailboxes: [mailbox],
    preferences: { preferences: {} }, folder_summary: {}, folder_tree: { items: [] }, messages,
  };
  const responses = {
    'config/me': mailbox, bootstrap, messages, mailboxes: { items: [mailbox], selected_mailbox: mailbox },
    ...Object.fromEntries(items.map((item) => ['messages/' + item.id, item])),
    'messages/local-draft': {
      id: 'local-draft', subject: 'Черновик', body_html: '<p>План работ</p>',
      folder: 'drafts', to: [], cc: [], bcc: [], attachments: [], mailbox_id: 'primary',
    },
  };
  await page.route('**/api/v1/mail/**', (route) => {
    const key = new URL(route.request().url()).pathname.split('/mail/')[1];
    if (key === 'messages/missing') return route.fulfill({ status: 404, json: { detail: 'Письмо не найдено' } });
    return route.fulfill({ json: responses[key] || { items: [], total: 0 } });
  });
}

test('phone mail keeps the inbox photo and falls back to initials for the next sender', async ({ page }) => {
  await mockMailbox(page, [
    { display: 'Лебедева Анна', email: 'a@example.com', avatar_url: '/pwa-192.png' },
    { display: 'Орлов Антон', email: 'b@example.com' },
  ]);
  await page.goto('/mail');
  const photo = 'img[src="/pwa-192.png"]';
  await expect(page.getByTestId('mail-mobile-list-screen').locator(photo).first()).toBeVisible();
  await page.getByText('Письмо 0', { exact: true }).first().click();
  const header = page.getByTestId('mail-mobile-preview-chrome');
  await expect(header.locator(photo)).toBeVisible();
  await expect.poll(() => header.locator(photo).evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
  await page.getByTestId('preview-back').click();
  await page.getByText('Письмо 1', { exact: true }).first().click();
  await expect(header.getByText('Орлов Антон')).toBeVisible();
  await expect(header.locator('img')).toHaveCount(0);
  await expect(header.getByText('ОР', { exact: true })).toBeVisible();
});

test('phone docflow keeps connected tasks near the top and supports search and scope changes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/v1/docflow/**', (route) => {
    const url = new URL(route.request().url());
    const responses = {
      profile: { configured: true, login: 'test', status: 'valid' },
      'assignments/capability': { enabled: true },
      tasks: { items: url.searchParams.get('scope') === 'completed' ? [] : [
        { ref: 'a', title: 'Проверить заявку', completed: false, task_type: 'ЗадачаИсполнителя' },
        { ref: 'b', title: 'Согласовать договор', completed: false, task_type: 'ЗадачаИсполнителя' },
      ] },
    };
    return route.fulfill({ json: responses[url.pathname.split('/docflow/')[1]] || { items: [] } });
  });
  await page.goto('/docflow');
  const first = page.getByText('Проверить заявку', { exact: true }).first();
  await expect(first).toBeVisible();
  // The optional notification prompt sits above the page, outside its controls.
  const spacer = page.getByTestId('main-layout-top-spacer');
  await expect.poll(async () => {
    const row = await first.boundingBox();
    const top = await spacer.boundingBox();
    return row && top ? row.y - (top.y + top.height) : Infinity;
  }).toBeLessThan(225);
  await expectSafe(page, page.getByRole('button', { name: 'Создать поручение', exact: true }));
  const input = page.getByRole('textbox', { name: 'Поиск по моим заданиям' });
  await input.fill('договор');
  await expect(first).toBeHidden();
  await expect(page.getByText('Согласовать договор', { exact: true }).first()).toBeVisible();
  await input.fill('');
  await page.getByRole('button', { name: 'Завершённые', exact: true }).click();
  await expect(page.getByText('Заданий нет')).toBeVisible();
  await page.getByRole('button', { name: 'Все', exact: true }).click();
  await expect(first).toBeVisible();
});

test('phone docflow shows connection failures even with cached tasks and recovers after refresh', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let code = '';
  let reads = 0;
  await page.route('**/api/v1/docflow/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/profile')) {
      const status = code === 'DOCFLOW_AUTH_INVALID' ? 'invalid' : 'valid';
      return route.fulfill({ json: { configured: true, login: 'test', status } });
    }
    if (!path.endsWith('/tasks')) return route.fulfill({ json: {} });
    reads += 1;
    if (code) return route.fulfill({
      status: code === 'DOCFLOW_1C_UNAVAILABLE' ? 503 : 409,
      json: { detail: { code, message: 'Не удалось получить задания' } },
    });
    return route.fulfill({ json: { items: [{ ref: 'a', title: 'Сверить акт', completed: false }] } });
  });
  await page.goto('/docflow');
  const task = page.getByText('Сверить акт', { exact: true }).first();
  const refresh = page.getByRole('button', { name: 'Обновить задания' });
  await expect(task).toBeVisible();
  code = 'DOCFLOW_1C_UNAVAILABLE';
  await refresh.click();
  await expect(page.getByText('1С недоступна', { exact: true })).toBeVisible();
  await expect(task).toBeVisible();
  code = 'DOCFLOW_AUTH_INVALID';
  await refresh.click();
  await expect(page.getByText('Неверные данные', { exact: true })).toBeVisible();
  await expect(task).toBeHidden();
  await expect(page.getByText('Не удалось получить задания')).toBeVisible();
  const failedReads = reads;
  const profileRead = page.waitForResponse('**/api/v1/docflow/profile*');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await profileRead;
  await expect(page.getByText(/1С отклонила подключение/)).toBeVisible();
  await expect(task).toBeHidden();
  expect(reads).toBe(failedReads);
  code = '';
  await refresh.click();
  await expect(page.getByText('Подключено', { exact: true })).toBeVisible();
  await expect(task).toBeVisible();
  expect(reads).toBe(failedReads + 1);
  code = 'DOCFLOW_CREDENTIALS_REQUIRED';
  await refresh.click();
  await expect(page.getByRole('button', { name: 'Подключить', exact: true })).toBeVisible();
  await expect(task).toBeHidden();
});

test('phone docflow rejects a fresh cache when the profile was blocked in the background', async ({ page }) => {
  let blocked = false;
  let reads = 0;
  await page.route('**/api/v1/docflow/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/profile')) {
      return route.fulfill({ json: { configured: true, login: 'test', status: blocked ? 'invalid' : 'valid' } });
    }
    if (!path.endsWith('/tasks')) return route.fulfill({ json: {} });
    reads += 1;
    const title = reads === 1 ? 'Старая заявка' : 'Новая заявка';
    return route.fulfill({ json: { items: [{ ref: 'a', title, completed: false }] } });
  });
  await page.goto('/docflow');
  const previous = page.getByText('Старая заявка', { exact: true }).first();
  await expect(previous).toBeVisible();
  blocked = true;
  await page.reload();
  await expect(page.getByText('Неверные данные', { exact: true })).toBeVisible();
  await expect(previous).toBeHidden();
  expect(reads).toBe(1);
  blocked = false;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText('Новая заявка', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Подключено', { exact: true })).toBeVisible();
});

test('phone docflow distinguishes a file storage error from rejected credentials', async ({ page }) => {
  let blocked = false;
  const task = { ref: 'a', title: 'Проверить акт', completed: false };
  await page.route('**/api/v1/docflow/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/profile')) {
      return route.fulfill({ json: { configured: true, login: 'test', status: 'valid' } });
    }
    if (path.endsWith('/tasks')) return route.fulfill({ json: { items: [task] } });
    if (path.endsWith('/tasks/a')) return route.fulfill({
      json: { ...task, files: [{ ref: 'f', name: 'Файл.zip', size: 2048, preview_supported: false }] },
    });
    if (path.endsWith('/content')) return route.fulfill({
      status: blocked ? 409 : 503,
      json: { detail: blocked
        ? { code: 'DOCFLOW_AUTH_INVALID', message: 'Вход отклонён' }
        : { code: 'DOCFLOW_FILE_STORAGE_UNAVAILABLE', message: 'Файл временно недоступен' } },
    });
    return route.fulfill({ json: {} });
  });
  await page.goto('/docflow');
  await page.getByText(task.title, { exact: true }).first().click();
  const file = page.getByText('Файл.zip', { exact: true }).first();
  await file.click();
  await expect(page.getByText('Файл временно недоступен')).toBeVisible();
  await expect(page.getByText('1С недоступна', { exact: true })).toHaveCount(0);
  blocked = true;
  await file.click();
  await expect(page.getByText('Вход отклонён')).toBeVisible();
  await expect(file).toBeHidden();
  await expect(page.getByText(task.title, { exact: true })).toBeHidden();
});

test('a new message keeps typed text across a phone rotation before autosave', async ({ page }) => {
  await mockMailbox(page);
  await page.goto('/mail');
  const write = page.getByRole('button', { name: 'Написать письмо', exact: true });
  await expectSafe(page, write);
  await write.click();
  const editor = page.getByTestId('mail-compose-mobile-paper').locator('[contenteditable=true]:visible').first();
  await editor.fill('План на завтра');
  await landscape(page);
  await expect(editor).toContainText('План на завтра');
  await page.setViewportSize({ width: 440, height: 956 });
  await expect(editor).toContainText('План на завтра');
});

test('reading mail in landscape keeps the back action clear of the sidebar', async ({ page }) => {
  await mockMailbox(page);
  await page.goto('/mail');
  await page.getByText('Рабочая встреча', { exact: true }).first().click();
  const back = page.getByTestId('preview-back');
  await expectSafe(page, back);
  await landscape(page);
  await expect.poll(async () => (await back.boundingBox())?.x).toBeGreaterThanOrEqual(62);
  const body = page.getByTestId('mail-message-scroll');
  await expect(body.frameLocator('iframe[data-mail-html-sandbox]').locator('body')).toContainText('Обсудим план.');
  await expect.poll(async () => (await body.boundingBox())?.height).toBeGreaterThanOrEqual(150);
  await back.click();
  await expect(page.getByTestId('mail-mobile-preview-screen')).toBeHidden();
  await expect(page.getByText('Рабочая встреча', { exact: true }).first()).toBeVisible();
});

test('landscape draft exits to inbox and a missing draft has no loading placeholder', async ({ page }) => {
  await mockMailbox(page);
  await landscape(page);
  await page.goto('/mail/compose?draft_id=local-draft&mailbox_id=primary');
  await expect(page.getByTestId('mail-compose-mobile-paper')).toContainText('План работ');
  await page.getByTestId('mail-compose-close-action').click();
  const discard = page.getByRole('button', { name: 'Не сохранять' });
  if (await discard.isVisible()) await discard.click();
  await expect(page).toHaveURL(/\/mail\?/);
  await expect(page.getByText('Входящие', { exact: true }).first()).toBeVisible();
  await page.goto('/mail/compose?draft_id=missing');
  await expect(page.getByText('Письмо не найдено')).toBeVisible();
  await expect(page.getByTestId('mail-dedicated-compose-loading')).toBeHidden();
});

test('mail error and the permanent navigation rail respect device cutouts', async ({ page }) => {
  await mockMailbox(page);
  await page.goto('/mail/compose?draft_id=missing');
  await expectSafe(page, page.getByRole('alert').filter({ hasText: 'Письмо не найдено' }).getByRole('button'));
  await landscape(page);
  await page.goto('/tasks');
  const tasks = page.getByTestId('main-layout-sidebar-tasks');
  await expect(tasks).toBeVisible();
  await expect.poll(async () => (await tasks.boundingBox())?.x).toBeGreaterThanOrEqual(62);
});

test('phone screens show useful content below the controls', async ({ page }) => {
  await page.setViewportSize({ width: 402, height: 874 });
  for (const [url, selector] of [
    ['/dashboard', page.getByText('Ближайшие задачи', { exact: true }).first()],
    ['/help', page.getByText('Первый вход', { exact: true }).first()],
    ['/my-files', page.getByText('Название', { exact: true }).first()],
  ]) {
    await page.goto(url);
    await expect(selector).toBeVisible();
    const dismiss = page.getByRole('button', { name: 'Не сейчас', exact: true });
    if (await dismiss.isVisible()) {
      const banner = page.getByRole('alert').filter({ has: dismiss });
      await expect.poll(async () => (await banner.boundingBox())?.height).toBeLessThanOrEqual(64);
      await dismiss.click();
    }
    await expect.poll(async () => (await selector.boundingBox())?.y).toBeLessThan(437);
  }
});

test('phone section controls expose the last choices without horizontal scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [url, name, label] of [
    ['/statistics', 'Раздел статистики', 'Комплектующие ПК'],
    ['/scan-center', 'Разделы Scan Center', 'Компьютеры'],
    ['/admin/references', 'Вид справочника', 'Статусы'],
  ]) {
    await page.goto(url);
    const select = page.getByRole('combobox', { name, exact: true });
    await expectSafe(page, select);
    await select.selectOption({ label });
    await expect(select.locator('option:checked')).toHaveText(label);
  }
  await page.goto('/kb/manage');
  const feed = page.getByRole('tab', { name: 'Лента', exact: true });
  await expectSafe(page, feed);
  await expect.poll(async () => feed.evaluate((tab) => tab.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
  await feed.click();
  await expect(feed).toHaveAttribute('aria-selected', 'true');
});

test('phone task actions and filters fit without a horizontal swipe', async ({ page }) => {
  const me = await (await page.request.get('/api/v1/auth/me')).json();
  const task = {
    id: 'task-1', title: 'Согласование реестров', status: 'new', priority: 'normal',
    created_by_user_id: me.id, assignee_user_id: me.id, assignee_user_ids: [me.id],
    controller_user_id: me.id, checklist: [], attachments: [], observers: [],
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  await page.route('**/api/v1/hub/tasks*', (route) => route.fulfill({ json: { items: [task], total: 1, meta: {} } }));
  await page.route('**/api/v1/hub/tasks/task-1', (route) => route.fulfill({ json: task }));
  const fits = async (control) => {
    await expect(control).toBeVisible();
    await expect.poll(() => control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && element.scrollWidth <= element.clientWidth + 1;
    })).toBe(true);
  };
  await page.goto('/tasks?task_mode=list&task_view=all');
  await page.getByText(task.title, { exact: true }).first().click();
  const rail = page.getByTestId('task-mobile-action-rail');
  await expect(rail.getByRole('button', { name: 'Отправить на проверку' })).toBeVisible();
  for (const [width, height] of [[390, 844], [402, 874], [420, 912], [440, 956]]) {
    await page.setViewportSize({ width, height });
    await fits(rail);
    await fits(page.getByTestId('task-mobile-checklist-chip'));
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Открыть ещё и фильтры' }).click();
  await fits(page.getByTestId('tasks-mobile-status-done'));
  await fits(page.locator('[data-testid^="tasks-mobile-focus-"]').last());
});

test('a wide phone keeps the network map selected after rotation', async ({ page }) => {
  await page.goto('/networks/1');
  const map = page.getByRole('tab', { name: 'Карта', exact: true });
  await expect(map).toHaveAttribute('aria-selected', 'true');
  await landscape(page);
  await expect(page.getByRole('tab', { name: 'Техника — оборудование' })).toBeVisible();
  await expect(map).toHaveAttribute('aria-selected', 'true');
});

test('the installed app lists OpenCode and hides the former personal assistant settings', async ({ page }) => {
  await page.goto('/menu');
  await expect(page.getByText('OpenCode', { exact: true }).first()).toBeVisible();
  await page.goto('/settings/ai');
  await expect(page.getByText('Внешний вид', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('ИИ-ассистент', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Личная память ассистента', { exact: true })).toHaveCount(0);
});

test('installed PWA never falls back to the former chat when shared OpenCode is disabled', async ({ page }) => {
  for (const url of ['/ai-agent', '/ai-agent?mode=shared', '/ai-agent?replyConversation=1&replyMessage=2']) {
    await page.goto(url);
    await expectSafe(page, page.getByText('OpenCode недоступен', { exact: true }));
    await expect(page.getByTestId('chat-ai-suggestions')).toHaveCount(0);
  }
});

async function mockSharedOpenCode(page) {
  await page.route('**/assistant/session-binding', async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBeTruthy();
    await route.fulfill({ response, json: { ...await response.json(), sharedOpenCode: true } });
  });
  await page.route('**/opencode-gui/**', (route) => route.fulfill({
    contentType: 'text/html', body: '<!DOCTYPE html><title>OpenCode</title>',
  }));
}

test('a legacy link opens the shared OpenCode frame inside the PWA safe area', async ({ page }) => {
  await mockSharedOpenCode(page);
  await page.goto('/ai-agent?mode=shared&replyConversation=1&replyMessage=2');
  const frame = page.getByTitle('OpenCode', { exact: true });
  await expectSafe(page, frame);
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  expect(new URL(await frame.getAttribute('src')).searchParams.get('hubShared')).toBe('1');
  await expect(page.getByTestId('chat-ai-suggestions')).toHaveCount(0);
});

test('empty tasks stay put and the create form clears both system bars', async ({ page }) => {
  await page.goto('/tasks');
  const create = page.getByRole('button', { name: 'Создать задачу', exact: true });
  await expect(create).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await create.click();
  const dialog = page.getByRole('dialog').filter({ has: page.getByPlaceholder('Название задачи') });
  await expectSafe(page, dialog.getByPlaceholder('Название задачи'));
  await expectSafe(page, dialog.getByLabel('Закрыть создание задачи'));
  await expectSafe(page, dialog.getByRole('button', { name: 'Отмена' }));
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(create).toBeVisible();
});

test('mail password can be dismissed, requested again and dismissed before switching pages', async ({ page }) => {
  await page.goto('/mail');
  const cancel = page.getByRole('button', { name: 'Отмена', exact: true });
  await cancel.click();
  await page.getByRole('button', { name: 'Ввести пароль' }).click();
  await cancel.click();
  await page.getByTestId('main-layout-mobile-bottom-nav-menu').click();
  await expect(page).toHaveURL(/\/menu$/);
});

test('a compose URL without a draft has a way back to the mailbox', async ({ page }) => {
  await page.goto('/mail/compose');
  await expect(page).toHaveURL(/\/mail\?folder=inbox/);
  await expect(page.getByRole('button', { name: 'Отмена', exact: true })).toBeVisible();
});

test('files navigation and the feed editor keep actions below the status bar', async ({ page }) => {
  await page.goto('/my-files');
  await page.getByRole('button', { name: 'Открыть навигацию по файлам' }).click();
  await expectSafe(page, page.getByTestId('my-files-nav-drawer').getByTestId('my-files-create-button'));
  await page.goto('/feed');
  await page.getByRole('button', { name: 'Создать публикацию', exact: true }).click();
  await expectSafe(page, page.getByLabel('Закрыть форму публикации'));
  await expectSafe(page, page.getByRole('button', { name: 'Опубликовать', exact: true }));
});

test('a protected draft lets the user return to mail or reopen sign-in', async ({ page }) => {
  await page.goto('/mail/compose?draft_id=local-unavailable');
  const cancel = page.getByRole('button', { name: 'Отмена', exact: true });
  await cancel.click();
  const signIn = page.getByRole('button', { name: 'Ввести пароль' });
  await expectSafe(page, signIn);
  await signIn.click();
  await cancel.click();
  await page.getByTestId('main-layout-mobile-bottom-nav-dashboard').click();
  await expect(page).toHaveURL(/\/dashboard$/);
});

test('direct links keep their navigation outside the system bars', async ({ page }) => {
  await page.goto('/chat/open');
  await expectSafe(page, page.getByRole('heading', { name: 'Личный диалог' }));
  await page.goto('/shared-folders/qa-unavailable');
  await expectSafe(page, page.getByRole('button', { name: 'Закрыть', exact: true }));
  await page.goto('/about');
  const enter = page.getByRole('button', { name: 'Перейти в HUB', exact: true });
  await expectSafe(page, enter.first());
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expectSafe(page, enter.last());
});

test('legacy links reuse the current OpenCode frame in the installed PWA', async ({ page }) => {
  await mockSharedOpenCode(page);
  await page.goto('/ai-agent');
  const frame = page.getByTitle('OpenCode', { exact: true });
  await expect(frame).toBeVisible();
  const original = await frame.elementHandle();
  for (const search of ['?mode=shared', '?replyConversation=1&replyMessage=2', '']) {
    await page.evaluate((query) => {
      history.pushState({ idx: history.length }, '', '/ai-agent' + query);
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    }, search);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(frame).toHaveCount(1);
    expect(await original.evaluate((node) => node.isConnected && node.getClientRects().length > 0)).toBe(true);
  }
});

test('phone docflow delayed profile response does not undo a successful save', async ({ page }) => {
  let waitProfile = false;
  let release;
  const delayed = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/v1/docflow/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/profile')) {
      if (waitProfile) await delayed;
      return route.fulfill({ json: { configured: true, login: 'old', status: 'invalid' } });
    }
    if (path.endsWith('/profile/credentials')) {
      return route.fulfill({ json: { configured: true, login: 'new', status: 'valid' } });
    }
    if (path.endsWith('/tasks')) return route.fulfill({ json: { items: [{ ref: 'a', title: 'Новые данные' }] } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/docflow');
  await expect(page.getByText('Неверные данные', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Ещё действия подключения' }).click();
  await page.getByText('Настроить', { exact: true }).click();
  await page.locator('[name=docflow-1c-login]').fill('new');
  waitProfile = true;
  const read = page.waitForRequest('**/api/v1/docflow/profile*');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await read;
  await page.locator('[name=docflow-1c-password]').fill(crypto.randomUUID());
  await page.getByRole('button', { name: 'Подключить и сохранить' }).click();
  const task = page.getByText('Новые данные', { exact: true }).first();
  await expect(task).toBeVisible();
  const reply = page.waitForResponse('**/api/v1/docflow/profile*');
  release();
  await (await reply).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(task).toBeVisible();
  await expect(page.getByText('Подключено', { exact: true })).toBeVisible();
});
