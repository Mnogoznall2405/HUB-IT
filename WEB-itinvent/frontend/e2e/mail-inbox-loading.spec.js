import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Изолированный стенд почты');
test.use({ serviceWorkers: 'block' });

const user = {
  id: 7, username: 'mail-e2e', role: 'viewer', is_active: true,
  about_onboarding_completed_at: '2026-01-01T00:00:00',
  permissions: ['mail.access', 'dashboard.read'],
};

function inboxFixture(count = 20) {
  const box = {
    id: 'm1', mailbox_id: 'm1', mailbox_email: 'user@example.test', mailbox_login: 'user@example.test',
    mail_is_configured: true, mail_requires_relogin: false, mail_requires_password: false, unread_count: 0,
  };
  const items = Array.from({ length: count }, (_, n) => ({
    id: 'in-' + n, subject: 'Поставка ' + (n + 1), folder: 'inbox',
    sender: 'Снабжение ' + (n + 1), sender_email: 's' + n + '@example.test',
    sender_display: 'Снабжение ' + (n + 1), received_at: new Date(Date.UTC(2026, 11, 25, 8, 58 - n)).toISOString(),
    is_read: true, body_preview: 'Проверка состава поставки', has_attachments: false,
  }));
  return {
    state: 'ok', source: 'exchange', mailboxInfo: box, selected_mailbox: box, mailboxes: [box],
    preferences: { preferences: { reading_pane: 'right', density: 'comfortable', show_preview_snippets: true } },
    folder_summary: { inbox: { total: count, unread: 0 }, sent: { total: 0, unread: 0 } },
    unread_count: 0,
    folder_tree: { items: [
      { id: 'inbox', label: 'Входящие', well_known_key: 'inbox' },
      { id: 'sent', label: 'Отправленные', well_known_key: 'sent' },
    ] },
    messages: { items, total: count, offset: 0, limit: 20, has_more: false, next_offset: null },
  };
}

async function prepareInbox(page, count = 20) {
  const inbox = inboxFixture(count);
  const calls = [];
  await page.addInitScript((u) => {
    // Message frames share storage. Never simulate another login from inside a letter.
    if (window !== window.top) return;
    localStorage.setItem('user', JSON.stringify(u));
    localStorage.setItem('hubit:desktop-handoff', 'never');
  }, user);
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.fallback() : route.abort());
  await page.route('**/api/v1/**', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const key = url.pathname.replace('/api/v1/', '');
    let json = {};
    if (key === 'auth/me') json = user;
    if (key.startsWith('mail/')) calls.push(req.method() + ' ' + key);
    if (key === 'mail/bootstrap') json = inbox;
    if (key === 'mail/config/me') json = inbox.mailboxInfo;
    if (key === 'mail/preferences') json = inbox.preferences;
    if (key === 'mail/messages') json = inbox.messages;
    if (key === 'mail/folders/tree') json = inbox.folder_tree;
    if (key === 'mail/folders/summary') json = inbox.folder_summary;
    if (key.startsWith('mail/messages/in-') && req.method() === 'GET') {
      const row = inbox.messages.items.find(item => key === 'mail/messages/' + item.id);
      if (row) json = { ...row, body_html: '<p>Состав заказа ' + row.id + '</p>', attachments: [] };
    }
    return route.fulfill({ json });
  });
  return { calls, inbox };
}

const row = (page, n) => page.getByTestId('mail-row-in-' + n);
const body = (page, n) => page.frameLocator('[data-testid="mail-html-sandbox"]').getByText('Состав заказа in-' + n, { exact: true });

test('Входящие используют готовый ответ основного ящика и открывают выбранное письмо', async ({ page }) => {
  const { calls } = await prepareInbox(page);
  await page.goto('/mail');
  await row(page, 0).click();
  await expect(body(page, 0)).toBeVisible();
  await row(page, 1).click();
  await expect(body(page, 1)).toBeVisible();
  expect(calls.filter(key => key === 'GET mail/bootstrap')).toHaveLength(1);
  expect(calls).not.toContain('GET mail/messages');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => calls.filter(key => key === 'GET mail/bootstrap').length).toBe(2);
});

test('Снимок входящих требует одного обновления со стороны сервера', async ({ page }) => {
  const { calls, inbox } = await prepareInbox(page);
  inbox.source = 'app_snapshot';
  await page.route('**/api/v1/mail/messages?*', (route) => {
    calls.push('GET mail/messages');
    const first = { ...inbox.messages.items[0], subject: 'Свежие данные' };
    return route.fulfill({ json: { ...inbox.messages, items: [first] } });
  });
  await page.goto('/mail');
  await expect(row(page, 0)).toContainText('Свежие данные');
  expect(calls.filter(key => key === 'GET mail/bootstrap')).toHaveLength(1);
  expect(calls.filter(key => key === 'GET mail/messages')).toHaveLength(1);
});

test('Отложенный ответ архива не закрывает другое письмо', async ({ page }) => {
  const { inbox } = await prepareInbox(page);
  let move;
  await page.route('**/api/v1/mail/messages/in-0/move*', (route) => { move = route; });
  await page.goto('/mail');
  await row(page, 0).click();
  await expect(body(page, 0)).toBeVisible();
  await page.getByTestId('mail-row-more-action-in-0').press('Enter');
  await page.getByTestId('mail-row-more-menu').getByText('В архив', { exact: true }).click();
  await expect.poll(() => Boolean(move)).toBe(true);
  await row(page, 1).click();
  await expect(body(page, 1)).toBeVisible();
  inbox.messages.items.shift();
  inbox.messages.total -= 1;
  await move.fulfill({ json: { success: true } });
  await expect(row(page, 0)).toHaveCount(0);
  await expect(body(page, 1)).toBeVisible();
});

for (const width of [390, 1440]) {
  test(`Написать письмо на экране ${width} px без загрузки редактора при входе`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { calls } = await prepareInbox(page);
    const tools = () => page.evaluate(() => performance.getEntriesByType('resource')
      .map(e => new URL(e.name).pathname.split('/').pop())
      .filter(name => /^(MailQuotaReport|MailComposeHost|MailComposeDialog|MailViewSettingsDialog|MailItRequestDialog)[-.]/.test(name)));
    await page.goto('/mail');
    await expect(row(page, 0)).toBeVisible();
    expect(await tools()).toEqual([]);
    await page.getByRole('button', { name: 'Написать письмо', exact: true }).click();
    if (width === 390) await page.getByTestId('mail-compose-meta-toggle').click();
    const subject = page.getByPlaceholder(/Добавьте тему|Тема письма/);
    const drafts = [];
    await page.route('**/api/v1/mail/drafts/upsert-multipart', async route => {
      const req = route.request();
      const form = await new Response(req.postDataBuffer(), {
        headers: { 'content-type': req.headers()['content-type'] },
      }).formData();
      drafts.push({ mailbox: form.get('from_mailbox_id'), subject: form.get('subject') });
      await route.fulfill({ json: { draft_id: 'draft-1', attachments: [] } });
    });
    await subject.fill('Проверка черновика');
    await expect(subject).toHaveValue('Проверка черновика');
    if (process.env.E2E_BUILD === '1') {
      expect(await tools()).toEqual(expect.arrayContaining([expect.stringMatching(/^MailComposeHost-/)]));
    }
    if (width === 1440) {
      await row(page, 0).click();
      await expect(body(page, 0)).toBeVisible();
      expect(drafts).toContainEqual({ mailbox: 'm1', subject: 'Проверка черновика' });
      await expect(subject).toHaveCount(0);
    }
    expect(calls.some(key => key.startsWith('POST mail/messages/send'))).toBe(false);
  });
}

for (const source of ['exchange', 'app_snapshot']) {
  test(`Начальная папка «Отправленные» при определении ящика, ${source}`, async ({ page }) => {
    const { inbox } = await prepareInbox(page);
    inbox.source = source;
    const folders = [];
    await page.route('**/api/v1/mail/messages?*', (route) => {
      const folder = new URL(route.request().url()).searchParams.get('folder');
      folders.push(folder);
      const sent = { ...inbox.messages.items[0], id: 'out-1', folder: 'sent', subject: 'Ответ поставщику' };
      return route.fulfill({ json: folder === 'sent' ? { ...inbox.messages, items: [sent], total: 1 } : inbox.messages });
    });
    await page.goto('/mail?folder=sent');
    await expect(page.getByTestId('mail-row-out-1')).toContainText('Ответ поставщику');
    await expect(row(page, 0)).toHaveCount(0);
    expect(folders).toEqual(['sent']);
  });
}

test('В цепочке после архивирования последнего письма закрывается просмотр', async ({ page }) => {
  const { inbox } = await prepareInbox(page);
  const item = { ...inbox.messages.items[0], body_html: '<p>Заявка на материалы</p>', attachments: [] };
  const thread = { conversation_id: 'thread-1', subject: 'Тест цепочки', messages_count: 1, unread_count: 0 };
  let moved = false;
  await page.route('**/api/v1/mail/conversations?*', route => route.fulfill({
    json: { ...inbox.messages, total: moved ? 0 : 1, items: moved ? [] : [thread] },
  }));
  await page.route('**/api/v1/mail/conversations/thread-1*', route => route.fulfill({ json: { ...thread, items: [item] } }));
  await page.route('**/api/v1/mail/messages/in-0/move*', (route) => {
    moved = true;
    return route.fulfill({ json: { success: true } });
  });
  await page.goto('/mail');
  await page.getByRole('button', { name: 'Цепочки', exact: true }).click();
  await page.getByTestId('mail-row-thread-1').click();
  await expect(page.frameLocator('[data-testid="mail-html-sandbox"]').getByText('Заявка на материалы')).toBeVisible();
  await page.getByTestId('mail-preview-panel').getByRole('button', { name: 'Еще действия' }).click();
  await page.getByRole('menuitem', { name: 'Архив', exact: true }).click();
  await expect.poll(() => moved).toBe(true);
  await expect(page.getByText('Выберите цепочку', { exact: true })).toBeVisible();
  await expect(page.getByTestId('mail-row-thread-1')).toHaveCount(0);
});

test('Встроенное изображение показано в письме, файл доступен отдельно', async ({ page }) => {
  const { inbox } = await prepareInbox(page);
  const image = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const inlineSrc = '/api/v1/mail/messages/in-0/attachments/symbol?disposition=inline';
  await page.route('**' + inlineSrc, route => route.fulfill({
    contentType: 'image/gif', body: Buffer.from(image.split(',')[1], 'base64'),
  }));
  await page.route('**/api/v1/mail/messages/in-0*', route => route.fulfill({ json: {
    ...inbox.messages.items[0],
    body_html: '<p>Поставка</p><img src="cid:logo" alt="Логотип"><img src="cid:symbol" alt="Значок">',
    attachments: [
      { id: 'image', name: 'logo.gif', content_type: 'image/gif', content_id: 'logo', is_inline: true, inline_data_url: image, size: 34 },
      { id: 'symbol', name: 'symbol.gif', content_type: 'image/gif', content_id: 'symbol', is_inline: true, inline_src: inlineSrc, size: 34 },
      { id: 'doc', name: 'report.pdf', content_type: 'application/pdf', is_inline: false, size: 1024 },
    ],
  } }));
  await page.goto('/mail');
  await row(page, 0).click();
  const logo = page.frameLocator('[data-testid="mail-html-sandbox"]').getByAltText('Логотип');
  await expect(logo).toHaveAttribute('src', image);
  await expect(logo).toBeVisible();
  const symbol = page.frameLocator('[data-testid="mail-html-sandbox"]').getByAltText('Значок');
  await expect(symbol).toHaveAttribute('src', inlineSrc);
  await expect.poll(() => symbol.evaluate(element => element.naturalWidth)).toBe(1);
  await expect(page.getByText('symbol.gif', { exact: true })).toHaveCount(0);
  await expect(page.getByText('report.pdf', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('logo.gif', { exact: true })).toHaveCount(0);
});

test('Письмо не загружает внешнее изображение до явного разрешения', async ({ page }) => {
  const { inbox } = await prepareInbox(page);
  const url = 'https://images.example.test/logo.png';
  let requested = false;
  await page.route(url, route => { requested = true; return route.abort(); });
  await page.route('**/api/v1/mail/messages/in-0*', route => route.fulfill({ json: {
    ...inbox.messages.items[0], body_html: `<p>Поставка</p><img src="${url}" alt="Внешний логотип">`, attachments: [],
  } }));
  await page.goto('/mail');
  await row(page, 0).click();
  const frame = page.frameLocator('[data-testid="mail-html-sandbox"]');
  await expect(frame.getByText('Поставка', { exact: true })).toBeVisible();
  await expect(frame.getByAltText('Внешний логотип')).toHaveCount(0);
  expect(requested).toBe(false);
  await page.getByRole('button', { name: 'Показать изображения' }).click();
  await expect(frame.getByAltText('Внешний логотип')).toHaveAttribute('src', url);
});

test('При догрузке после первых 20 писем используется определённый ящик и правильное смещение', async ({ page }) => {
  const { inbox } = await prepareInbox(page);
  const pages = [];
  Object.assign(inbox.messages, { has_more: true, next_offset: 20, total: 21 });
  await page.route('**/api/v1/mail/messages?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    pages.push([params.get('mailbox_id'), params.get('offset')]);
    const item = { ...inbox.messages.items[0], id: 'in-20', subject: 'Поставка 21' };
    return route.fulfill({ json: { items: [item], total: 21, offset: 20, limit: 50, has_more: false, next_offset: null } });
  });
  await page.goto('/mail');
  await row(page, 19).scrollIntoViewIfNeeded();
  await expect(row(page, 20)).toContainText('Поставка 21');
  await expect(row(page, 0)).toHaveCount(1);
  expect(pages).toEqual([['m1', '20']]);
});

test('Настройки вида открываются из меню почты и закрываются клавишей Escape', async ({ page }) => {
  await prepareInbox(page);
  await page.goto('/mail');
  await expect(row(page, 0)).toBeVisible();
  await page.getByRole('button', { name: 'Ещё', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настройки вида' }).click();
  const dialog = page.getByRole('dialog', { name: 'Настройки вида' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await row(page, 0).click();
  await expect(body(page, 0)).toBeVisible();
});
