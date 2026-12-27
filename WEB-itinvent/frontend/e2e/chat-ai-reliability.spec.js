/* global Buffer, process, URL, URLSearchParams, window, document, innerWidth, btoa, setTimeout, Event, EventTarget, MessageEvent, CustomEvent, MouseEvent, localStorage, StorageEvent */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1' || process.env.E2E_AI_RELIABILITY !== '1', 'requires local persisted AI fixtures');

async function login(loginPage, account = '') {
  await loginPage.goto('/login');
  const form = loginPage.getByTestId('password-auth-form');
  await form.locator('input[name="username"]').fill(process.env[`E2E_USERNAME${account}`]);
  await form.locator('input[name="password"]').fill(process.env[`E2E_PASSWORD${account}`]);
  await form.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(loginPage.getByTestId('main-layout-content')).toBeVisible();
}

async function session(loginPage) {
  await login(loginPage);
  return loginPage.context().newPage();
}

const state = join(fileURLToPath(new URL('./stack/', import.meta.url)), process.env.E2E_STATE_NAME || '.state');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function uploadRevision(page, bytes) {
  const headers = { Origin: new URL(page.url()).origin };
  const sessions = '/api/v1/my-files/upload-sessions';
  const reserved = await page.request.post(sessions, {
    headers,
    data: {
      file_name: 'transfer.docx', file_size: bytes.length, retention_days: 7, exclusive: true,
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    },
  });
  expect(reserved.status()).toBe(201);
  const { file_id: id, exclusive, chunk_size_bytes: chunkSize } = await reserved.json();
  expect(exclusive).toBe(true);
  expect(chunkSize).toBeGreaterThan(0);
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = await page.request.put(`${sessions}/${id}/chunks?offset=${offset}`, {
      headers, data: bytes.subarray(offset, offset + chunkSize),
    });
    expect(chunk.ok()).toBe(true);
  }
  const completed = await page.request.post(`${sessions}/${id}/complete`, { headers });
  expect(completed.ok()).toBe(true);
  expect(await completed.json()).toMatchObject({ id, original_size_bytes: bytes.length, original_file_name: 'transfer.docx' });
  return id;
}

test('edited DOCX reaches the mail sink and a second chat account unchanged, only after confirmation',
  async ({ page, browser }, testInfo) => {
    test.skip(process.env.E2E_FILES_WORKER !== '1', 'requires the local My Files worker');
    const peer = await browser.newContext();
    try {
      // Leave the admin's persisted progress fixture untouched for the other tests.
      await Promise.all([login(page, '4'), peer.newPage().then((p) => login(p, '5'))]);
      const people = await (await page.request.get('/api/v1/chat/users')).json();
      const recipient = (people.items || people).find((u) => u.username === process.env.E2E_USERNAME5);
      const direct = await page.request.post('/api/v1/chat/conversations/direct', { data: { peer_user_id: recipient.id } });
      expect(direct.ok()).toBeTruthy();
      const { id: target } = await direct.json();
      const chatText = 'Итоговый акт\n' + 'Сверьте номера с реестром. '.repeat(22) + 'Верните подписанный экземпляр.';
      const messages = async () => {
        const history = await peer.request.get(`/api/v1/chat/conversations/${target}/messages`);
        expect(history.ok()).toBeTruthy();
        return (await history.json()).items.filter((m) => m.body === chatText);
      };
      const subject = 'Акт передачи — редакция 2';
      const deliveries = async () => {
        const log = await readFile(join(state, 'mail-sends.json'), 'utf8').catch((error) => {
          if (error.code === 'ENOENT') return '[]';
          throw error;
        });
        return JSON.parse(log).map((item, i) => ({ ...item, index: i + 1 })).filter((item) => item.subject === subject);
      };
      const [old, edited] = await Promise.all([1, 2].map((v) => readFile(join(state, `revision-${v}.docx`))));
      expect(old.length).toBe(edited.length);
      const sha256 = digest(edited);
      expect(sha256).not.toBe(digest(old));
      const originalId = await uploadRevision(page, old);
      const file_id = await uploadRevision(page, edited);
      expect(file_id).not.toBe(originalId);
      await expect.poll(async () => {
        const listing = await (await page.request.get('/api/v1/my-files')).json();
        return [originalId, file_id].map((id) => listing.items.find((item) => item.id === id)?.status);
      }, { timeout: 30000 }).toEqual(['ready', 'ready']);

      const drafts = [];
      for (const [channel, payload] of [
        ['mail', { to: 'recipient@example.com', subject, body: 'Проверьте итоговый акт.' }],
        ['chat', { conversation_id: target, text: chatText }],
      ]) {
        const endpoint = `/api/v1/chat/ai/actions/saved-document/${channel}-draft`;
        const wrong = await page.request.post(endpoint, { data: { ...payload, file_id: originalId, sha256 } });
        expect(wrong.status()).toBe(409);
        const foreign = await peer.request.post(endpoint, { data: { ...payload, file_id, sha256 } });
        expect(foreign.status()).toBe(409);
        const draft = await page.request.post(endpoint, { data: { ...payload, file_id, sha256 } });
        expect(draft.status()).toBe(200);
        const link = await draft.json();
        expect(link.status).toBe('pending');
        drafts.push({ channel, link });
      }
      // Both pending cards live in the same conversation; never offer both
      // send buttons when the user followed a link to one specific document.
      expect(drafts[0].link.conversation_id).toBe(drafts[1].link.conversation_id);
      expect(drafts[0].link.message_id).not.toBe(drafts[1].link.message_id);
      for (const { channel, link } of drafts) {
        await page.goto(`/chat?conversation=${link.conversation_id}&message=${link.message_id}`);
        const card = page.locator(`[data-chat-message-id="${link.message_id}"]`).getByTestId('chat-ai-action-card');
        await expect(card).toContainText('transfer.docx');
        await expect(page.getByTestId('chat-ai-action-card')).toHaveCount(1);
        await expect(card).toContainText(sha256.slice(0, 12));
        await expect(card).not.toContainText(digest(old).slice(0, 12));
        if (channel === 'chat') {
          await expect(card.getByLabel('Текст сообщения')).toHaveText(chatText);
        } else {
          await expect(card).toContainText(subject);
        }
        await page.screenshot({ path: testInfo.outputPath(`${channel}-review.png`) });
        expect(await messages()).toHaveLength(0);
        expect(await deliveries()).toHaveLength(channel === 'mail' ? 0 : 1);
        const confirm = card.getByRole('button', { name: 'Подтвердить и отправить' });
        await confirm.click();
        await expect(card).toContainText(channel === 'mail' ? 'Письмо отправлено' : 'Выполнено');
        await page.reload();
        await expect(card).toBeVisible();
        await expect(page.getByTestId('chat-ai-action-card')).toHaveCount(1);
        await expect(confirm).toHaveCount(0);
      }
      const sent = await deliveries();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ to: ['recipient@example.com'], attachment: 'transfer.docx', body: 'Проверьте итоговый акт.' });
      expect((await readFile(join(state, `attachment-${sent[0].index}.bin`))).equals(edited)).toBe(true);
      const received = await messages();
      expect(received).toHaveLength(1);
      expect(received[0].attachments).toHaveLength(1);
      const [attachment] = received[0].attachments;
      expect(attachment.file_name).toBe('transfer.docx');
      const file = await peer.request.get(`/api/v1/chat/messages/${received[0].id}/attachments/${attachment.id}/file`);
      expect(file.ok()).toBeTruthy();
      expect((await file.body()).equals(edited)).toBe(true);
      const chat = await peer.newPage();
      await chat.goto(`/chat?conversation=${target}&message=${received[0].id}`);
      await expect(chat.locator(`[data-chat-message-id="${received[0].id}"]`)).toBeVisible();
      await expect(chat).not.toHaveURL(/[?&]message=/);
      await chat.goto(`/chat?conversation=${target}&message=missing-message`);
      await expect(chat.locator(`[data-chat-message-id="${received[0].id}"]`)).toBeVisible();
      await expect(chat).not.toHaveURL(/[?&]message=/);
    } finally {
      await peer.close();
    }
  });

test('task review shows the full assignment and creates exactly one task for the employee', async ({ page, browser }, testInfo) => {
  const employee = await browser.newContext();
  try {
    await Promise.all([login(page), employee.newPage().then((p) => login(p, '5'))]);
    const title = 'Сверить акт передачи';
    const tasks = async () => {
      const response = await employee.request.get('/api/v1/hub/tasks', { params: { role_scope: 'assignee', q: title } });
      expect(response.ok()).toBe(true);
      return (await response.json()).items.filter((task) => task.title === title);
    };
    await page.setViewportSize({ width: 320, height: 680 });
    await page.goto('/chat?conversation=reliability-task');
    const card = page.getByTestId('chat-ai-action-card');
    await expect(card).toContainText(title);
    await expect(card).toContainText('E2E Наблюдатель');
    await expect(card).toContainText('E2E Админ');
    await expect(card).toContainText('Переезд офиса');
    await expect(card).toContainText('Высокий');
    await expect(card).toContainText('21.05.2030');
    await expect(card).toContainText('Передать акт в кабинет 102.');
    const dismissPush = page.getByRole('button', { name: 'Не сейчас', exact: true });
    if (await dismissPush.isVisible()) await dismissPush.click();
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const create = card.getByRole('button', { name: 'Создать задачу' });
    await expect(create).toBeInViewport();
    expect((await create.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: testInfo.outputPath('task-320.png') });
    expect(await tasks()).toHaveLength(0);
    const confirmations = [];
    await page.route('**/api/v1/chat/ai/actions/*/confirm', async (route) => {
      const response = await route.fetch();
      confirmations.push({ url: route.request().url(), action: await response.json() });
      await route.abort('failed');
    });
    const recovered = page.waitForResponse((res) => res.url().includes('/reliability-task/messages/hydrate?'));
    await create.click();
    expect((await recovered).ok()).toBe(true);
    await expect(card.getByRole('button', { name: 'Открыть задачу' })).toBeVisible();
    expect(confirmations).toHaveLength(1);
    const [{ action, url }] = confirmations;
    expect(action.status).toBe('confirmed');
    const taskId = action.result.task_id;
    expect(taskId).toBeTruthy();
    const replay = await page.request.post(url);
    expect((await replay.json()).result.task_id).toBe(taskId);
    await page.reload();
    await expect(card.getByRole('button', { name: 'Открыть задачу' })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Создать задачу' })).toHaveCount(0);
    const assigned = await tasks();
    expect(assigned).toHaveLength(1);
    expect(assigned[0].id).toBe(taskId);
    const detail = await employee.request.get(`/api/v1/hub/tasks/${taskId}`);
    expect(await detail.json()).toMatchObject({
      title, description: 'Сверить серийные номера.\n'.repeat(24) + 'Передать акт в кабинет 102.',
      priority: 'high', assignee_username: process.env.E2E_USERNAME5, controller_username: process.env.E2E_USERNAME,
      project_name: 'Переезд офиса', status: 'new',
    });
    const opened = page.context().waitForEvent('page');
    await card.getByRole('button', { name: 'Открыть задачу' }).click();
    await expect(await opened).toHaveURL(new RegExp(`/tasks\\?task=${taskId}`));
  } finally {
    await employee.close();
  }
});

test('task acknowledgement lost after commit: check the task list, never offer to create again', async ({ page }) => {
  await login(page);
  await page.goto('/chat?conversation=reliability-task-unknown');
  const card = page.getByTestId('chat-ai-action-card');
  const create = card.getByRole('button', { name: 'Создать задачу' });
  await create.press('Enter');
  await expect(card).toContainText('Задача могла быть создана');
  await expect(card).toContainText('Результат неизвестен');
  await page.reload();
  await expect(card).toContainText('Не повторяйте создание до проверки');
  await expect(create).toHaveCount(0);
  const opened = page.context().waitForEvent('page');
  await card.getByRole('button', { name: 'Проверить список задач' }).click();
  await expect(await opened).toHaveURL(/\/tasks(?:\?|$)/);
  const response = await page.request.get('/api/v1/hub/tasks', { params: { role_scope: 'controller', q: 'Сверить опись склада' } });
  expect(response.ok()).toBe(true);
  expect((await response.json()).items.filter((task) => task.title === 'Сверить опись склада')).toHaveLength(1);
});

test('ITinvent transfer: one reviewed move, one PDF in chat and the reminder', async ({ page }, testInfo) => {
  test.skip(process.env.E2E_AI_INVENTORY !== '1' || process.env.E2E_AI_TRANSFER_PDF !== '1', 'requires local LibreOffice and SQLite');
  test.setTimeout(90000);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(state, 'test-inventory.db'), { readOnly: true });
  const history = () => db.prepare('SELECT * FROM CI_HISTORY WHERE ITEM_ID IN (14, 15) ORDER BY ITEM_ID').all();
  const thread = '/api/v1/chat/conversations/reliability-transfer/messages';
  const messages = async () => (await (await page.request.get(thread)).json()).items.filter((row) => row.attachments?.length);
  const tasks = async () => (await (await page.request.get('/api/v1/hub/tasks', {
    params: { role_scope: 'assignee', q: 'Загрузить подписанный акт перемещения' },
  })).json()).items;
  try {
    await login(page);
    await page.goto('/chat?conversation=reliability-transfer');
    await page.setViewportSize({ width: 320, height: 720 });
    const card = page.getByTestId('chat-ai-action-card');
    await expect(card).toContainText('Тестовый получатель');
    await expect(card).toContainText('№78');
    await expect(card).toContainText('Контролёр: E2E Админ');
    await expect(card).toContainText('Кабинет 214');
    await expect(card).toContainText('LOCAL-15');
    await expect(card).toContainText('Выдача двух ноутбуков');
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const dismiss = page.getByRole('button', { name: 'Не сейчас', exact: true });
    if (await dismiss.isVisible()) await dismiss.click();
    await page.screenshot({ path: testInfo.outputPath('transfer-320.png') });
    expect(history()).toHaveLength(0);
    expect(await messages()).toHaveLength(0);
    expect(await tasks()).toHaveLength(0);
    const response = page.waitForResponse((r) => r.url().endsWith('/confirm') && r.request().method() === 'POST');
    await card.getByRole('button', { name: 'Передать оборудование' }).press('Enter');
    const res = await response;
    const action = await res.json();
    expect(action.result).toMatchObject({ success_count: 2, failed_count: 0, upload_reminder_created: true,
      chat_act_delivery: { sent_count: 1 }, acts: [{ equipment_count: 2, file_type: 'pdf' }] });
    expect(action.status).toBe('confirmed');
    const replay = await page.request.post(res.url());
    expect((await replay.json()).result).toEqual(action.result);
    await page.reload();
    await expect(card).toContainText('Передано: 2 из 2');
    await expect(card).toContainText('Актов в беседе: 1');
    await expect(card.getByRole('button', { name: 'Передать оборудование' })).toHaveCount(0);
    expect(history().map((row) => row.ITEM_ID)).toEqual([14, 15]);
    for (const row of history()) {
      expect(row).toMatchObject({ EMPL_NO_OLD: 77, EMPL_NO_NEW: 78, BRANCH_NO_NEW: 2, LOC_NO_NEW: 20,
        CH_COMMENT: `Выдача двух ноутбуков [operation_id=ac-${action.id}]` });
      expect(db.prepare('SELECT * FROM ITEMS WHERE ID=?').get(row.ITEM_ID)).toMatchObject({
        EMPL_NO: 78, BRANCH_NO: 2, LOC_NO: 20, STATUS_NO: 1,
      });
    }
    const sent = await messages();
    expect(sent).toHaveLength(1);
    expect(sent[0].attachments).toHaveLength(1);
    const chatPdf = await page.request.get(`/api/v1/chat/messages/${sent[0].id}/attachments/${sent[0].attachments[0].id}/file`);
    expect(chatPdf.ok()).toBe(true);
    const bytes = await chatPdf.body();
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    const pdf = testInfo.outputPath('transfer.pdf');
    await writeFile(pdf, bytes);
    const text = execFileSync(process.env.E2E_PYTHON || 'python', ['-X', 'utf8', '-c',
      'import sys; from pypdf import PdfReader; print(" ".join(page.extract_text() for page in PdfReader(sys.argv[1]).pages))',
      pdf], { encoding: 'utf8' }).replace(/\s+/g, ' ');
    expect(text).toContain('Тестовый сотрудник');
    expect(text).toContain('Тестовый получатель');
    expect(text.match(/LOCAL-\d+\s+\d+/g)).toEqual(['LOCAL-14 8114', 'LOCAL-15 8115']);
    expect(text).not.toContain('{{');
    const reminders = await tasks();
    expect(reminders).toHaveLength(1);
    const taskId = action.result.upload_reminder_task_id;
    expect(reminders[0].id).toBe(taskId);
    const task = await (await page.request.get(`/api/v1/hub/tasks/${taskId}`)).json();
    expect(task.controller_username).toBe(process.env.E2E_USERNAME);
    expect(task.attachments).toHaveLength(1);
    const taskPdf = await page.request.get(`/api/v1/hub/tasks/${taskId}/attachments/${task.attachments[0].id}/file`);
    expect(taskPdf.ok()).toBe(true);
    expect(bytes.equals(await taskPdf.body())).toBe(true);
  } finally {
    db.close();
  }
});

async function desktopFrame(page) {
  await page.route('https://hub-opencode.local/opencode-gui/**', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<input hidden aria-label="Поручение"><script>
      const token = new URLSearchParams(location.search).get('hubBridgeToken');
      const send = (type, data) => parent.postMessage({ version: 1, type, token, ...data }, '*');
      const prompt = document.querySelector('input');
      prompt.onkeydown = (event) => {
        if (event.key !== 'Enter') return;
        const path = '/api/session/ses_' + 'm'.repeat(26) + '/prompt';
        const input = { id: 'msg_' + 'x'.repeat(26), text: prompt.value };
        send('opencode.request', {
          requestId: 'req_' + 'c'.repeat(32), method: 'POST', path, url: location.origin + path,
          headers: { 'content-type': 'application/json' },
          bodyBase64: btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(input)))),
        });
      };
      onmessage = ({ data }) => {
        if (data.type === 'opencode.ready') {
          prompt.hidden = false;
          send('opencode.startup', { phase: 'shell' });
        }
        if (data.type === 'opencode.startupHandoff') send('opencode.startupHandoffApplied', { handoffId: data.handoffId });
      };
      send('opencode.hello', { transport: 'bridge' });
    </script>`,
  }));
  await page.route('**/api/v1/assistant/grant', (route) => route.fulfill({ json: {
    grant: 'hubag1.local.fixture', expires_at: new Date(Date.now() + 60000).toISOString(), inline_actions: true,
    mail_draft_intent: true, mail_send_preview: true,
    profile: { version: 1, provider_id: 'hub', default_model: 'auto',
      models: [{ id: 'auto', name: 'HUB Assistant', tool_call: true, attachment: false, context_window: null, max_output_tokens: 8000 }],
      limits: { max_request_bytes: 160000, grant_ttl_seconds: 3600 } },
  } }));
}

async function componentPicker(page, { ocrAvailable = true } = {}) {
  await login(page);
  await desktopFrame(page);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.addInitScript((hasOcr) => {
    if (window !== window.top) return;
    const events = new EventTarget();
    const installed = new Set();
    window.componentRequests = [];
    let installing;
    Object.defineProperty(window.chrome, 'webview', { value: {
      addEventListener: (...args) => events.addEventListener(...args),
      removeEventListener: (...args) => events.removeEventListener(...args),
      postMessage({ type, requestId, instanceId, installPackage, grant }) {
        const background = type === 'opencode.installOcr';
        const component = background ? 'ocr' : installPackage;
        if (background && (!installed.has('agent') || grant !== 'hubag1.local.fixture')) throw new Error('Invalid OCR request');
        if (type === 'opencode.revoke' && instanceId === installing) {
          window.cancelledComponent = window.componentRequests.at(-1);
          installing = null;
        }
        if (type !== 'opencode.open' && !background) return;
        const send = (kind, fields) => events.dispatchEvent(new MessageEvent('message', {
          data: { version: 1, type: `opencode.${kind}`, requestId, ...fields },
        }));
        const agentBytes = 107691417;
        const ocrBytes = hasOcr ? 430287943 : 0;
        setTimeout(() => {
          if (!background) send('packageStatus', { agentInstalled: installed.has('agent'), ocrInstalled: installed.has('ocr'), agentBytes, ocrBytes });
          if (component) {
            installing = instanceId;
            window.componentRequests.push(component);
            const totalBytes = component === 'ocr' ? ocrBytes : agentBytes;
            send('packageProgress', { component, stage: 'download', receivedBytes: Math.floor(totalBytes / 2), totalBytes });
            window.finishComponent = () => {
              if (installing === instanceId) installed.add(component);
              installing = null;
              send('error', { code: 'agent-package-ready', message: 'Ready' });
            };
          } else if (installed.has('agent')) {
            send('openResult', { status: 'bound', workingDirectory: null });
          } else {
            send('error', { code: 'agent-package-required', message: 'Not installed' });
          }
        }, 0);
      },
    } });
  }, ocrAvailable);
  await page.goto('/ai-agent?mode=local');
}

test('Desktop can cancel installation and open chat with OCR unavailable', async ({ page }) => {
  await componentPicker(page, { ocrAvailable: false });
  const agent = page.getByRole('button', { name: /Скачать ассистента/i });
  const ocr = page.getByRole('button', { name: /Скачать OCR/i });
  await expect(agent).toBeVisible();
  await expect(ocr).toHaveCount(0);
  await agent.click();
  await expect(page.getByRole('progressbar', { name: 'Загрузка ассистента' })).toBeVisible();
  await page.getByRole('button', { name: 'Остановить запуск' }).click();
  await expect.poll(() => page.evaluate(() => window.cancelledComponent)).toBe('agent');
  await page.evaluate(() => window.finishComponent());
  await page.getByRole('button', { name: 'Запустить снова' }).click();
  await expect(agent).toBeVisible();
  expect(await page.evaluate(() => window.componentRequests)).toEqual(['agent']);
  await agent.press('Enter');
  await expect.poll(() => page.evaluate(() => window.componentRequests)).toEqual(['agent', 'agent']);
  await page.evaluate(() => window.finishComponent());
  await expect(page.locator('iframe[title="HUB Assistant"]:not([inert])')).toBeVisible();
  await expect(ocr).toHaveCount(0);
});

test('Desktop downloads only the selected component and can run without OCR', async ({ page }, testInfo) => {
  await componentPicker(page);
  const agent = page.getByRole('button', { name: /Скачать ассистента/i });
  const ocr = page.getByRole('button', { name: /Скачать OCR/i });
  await expect(agent).toBeVisible();
  await expect(ocr).toBeVisible();
  for (const button of [agent, ocr]) {
    await expect(button).toBeInViewport({ ratio: 1 });
    expect(await button.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 4));
    })).toBe(true);
  }
  expect(await page.evaluate(() => window.componentRequests)).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('split-320.png') });
  await agent.press('Enter');
  await expect.poll(() => page.evaluate(() => window.componentRequests)).toEqual(['agent']);
  await page.evaluate(() => window.finishComponent());
  await expect(agent).toHaveCount(0);
  await expect(ocr).toBeVisible();
  expect(await page.evaluate(() => window.componentRequests)).toEqual(['agent']);
  const editor = page.frameLocator('iframe[title="HUB Assistant"]').getByRole('textbox', { name: 'Поручение' });
  const draft = 'Проверь скан, но не отправляй письмо';
  await editor.fill(draft);
  await ocr.press('Space');
  await expect.poll(() => page.evaluate(() => window.componentRequests)).toEqual(['agent', 'ocr']);
  await expect(editor).toHaveValue(draft, { timeout: 2500 });
  await editor.fill(`${draft}. Страница 2`);
  await expect(page.getByRole('progressbar', { name: 'Загрузка OCR' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('ocr-background-320.png') });
  await page.evaluate(() => window.finishComponent());
  await expect(ocr).toHaveCount(0);
  await expect(page.getByText(/OCR установлен/)).toBeVisible();
  await expect(editor).toHaveValue(`${draft}. Страница 2`);
  await expect(page.locator('iframe[title="HUB Assistant"]:not([inert])')).toBeVisible();
  expect(await page.evaluate(() => window.componentRequests)).toEqual(['agent', 'ocr']);
});

async function openDesktopCard(page, conversationId, shared = false, historyFixture = null) {
  await login(page);
  // Stand in for the WebView2 bridge, not the review UI or the business API.
  await page.addInitScript((fixture) => {
    if (window !== window.top) return;
    const events = new EventTarget();
    window.emitSaved = (data) => events.dispatchEvent(new MessageEvent('message', { data }));
    window.templateTransfer = { chunks: [], prompts: [] };
    window.localHistoryFixture = fixture;
    window.hostPosts = [];
    Object.defineProperty(window.chrome, 'webview', { value: {
      addEventListener: (...args) => events.addEventListener(...args),
      removeEventListener: (...args) => events.removeEventListener(...args),
      postMessage(message) {
        // The log is evidence, not a credential store: grant tokens, request ids and
        // bodies never enter the test runner — only the type and bounded path.
        window.hostPosts.push({ type: message.type, path: message.path });
        if (message.type === 'opencode.apiRequest' && window.localHistoryFixture) {
          const fixture = window.localHistoryFixture;
          // Host response envelopes correlate strictly by request id with exact keys;
          // the real desktop host never adds the instance id to them.
          const send = (type, extra) => events.dispatchEvent(new MessageEvent('message', {
            data: { version: 1, type: `opencode.${type}`, requestId: message.requestId, ...extra },
          }));
          const messageMatch = /^\/api\/session\/(ses_[A-Za-z0-9]{26})\/message\?limit=32&order=desc$/.exec(message.path || '');
          if (message.method === 'GET' && (message.path === '/api/session?limit=32&order=desc&parentID=null' || messageMatch)) {
            const payload = messageMatch
              ? { data: fixture.messages[messageMatch[1]] || [] }
              : { data: fixture.sessions };
            setTimeout(() => {
              send('responseStart', { status: 200, headers: { 'content-type': 'application/json' }, statusText: 'OK' });
              send('responseData', { dataBase64: btoa(unescape(encodeURIComponent(JSON.stringify(payload)))) });
              send('responseEnd');
            }, 0);
            return;
          }
          if (message.method === 'POST' && /\/hub-document$/.test(message.path || '')) {
            // The receipt is authoritative but carries the WRONG digest on purpose:
            // a verified preparation must reject it before any byte is read back.
            setTimeout(() => {
              events.dispatchEvent(new MessageEvent('message', {
                data: {
                  version: 1, type: 'opencode.documentSaved', instanceId: message.instanceId,
                  sessionId: fixture.document.sessionId, messageId: fixture.document.messageId,
                  toolId: fixture.document.toolId, fileName: fixture.document.fileName,
                  size: fixture.document.size, sha256: fixture.wrongSha256, receiptId: 'ab'.repeat(16),
                },
              }));
              send('responseStart', { status: 200, headers: {}, statusText: 'OK' });
              send('responseEnd');
            }, 0);
            return;
          }
        }
        if (message.type === 'opencode.apiRequest') {
          const transfer = window.templateTransfer;
          if (message.path.endsWith('/prompt')) transfer.prompts.push(message.bodyBase64);
          const catalog = message.path === '/api/mcp';
          if (!catalog && !message.path.startsWith('/api/hub-documents/upload?')) return;
          const params = new URLSearchParams(message.path.split('?')[1]);
          if (!catalog) transfer.chunks.push({ id: params.get('id'), data: message.bodyBase64 });
          const last = params.get('last') === '1';
          const send = (type, extra) => events.dispatchEvent(new MessageEvent('message', {
            data: { version: 1, type: `opencode.${type}`, requestId: message.requestId, ...extra },
          }));
          setTimeout(() => {
            send('responseStart', { status: catalog || last ? 200 : 204, headers: {}, statusText: '' });
            if (catalog) send('responseData', { dataBase64: btoa(JSON.stringify({ data: [{ name: 'docs', status: { status: 'connected' } }] })) });
            if (last) send('responseData', { dataBase64: btoa(JSON.stringify({ path: `input/${params.get('id')}.${params.get('ext')}` })) });
            send('responseEnd');
          }, 0);
        }
        if (message.type === 'opencode.open') setTimeout(() => events.dispatchEvent(new MessageEvent('message', {
          data: { version: 1, type: 'opencode.openResult', requestId: message.requestId, status: 'bound', workingDirectory: null },
        })), 0);
      },
    } });
  }, historyFixture);
  await desktopFrame(page);
  // The seeded action predates this browser login. Session filtering is covered in the MCP route test.
  if (conversationId) await page.route('**/api/v1/chat/ai/actions/desktop?*', async (route) => {
    const result = await page.request.get('/api/v1/chat/ai/actions/pending?limit=50');
    const items = (await result.json()).items.filter((item) => item.conversation_id === conversationId);
    await route.fulfill({ json: { items, next_cursor: null } });
  });
  await page.goto(shared ? '/ai-agent' : '/ai-agent?mode=local');
  return page.getByRole('region', { name: 'Действия в чате' });
}

const archiveSessionA = `ses_${'a'.repeat(26)}`;
const archiveSessionB = `ses_${'b'.repeat(26)}`;
const archiveFixture = () => {
  const artifactSha = 'a'.repeat(64);
  const document = {
    sessionId: archiveSessionA, messageId: `msg_${'d'.repeat(20)}`, toolId: 'tooldoc1',
    fileName: 'order.docx', size: 10, sha256: artifactSha,
  };
  const toolOutput = JSON.stringify({
    valid: true,
    committed: true,
    artifact: {
      valid: true,
      reopenedOk: true,
      path: 'output/order.docx',
      sizeBytes: 10,
      sha256: artifactSha,
      download: { type: 'file', name: 'order.docx' },
    },
  });
  return {
    document,
    wrongSha256: 'f'.repeat(64),
    sessions: [
      { id: archiveSessionA, title: 'Приказ о командировке' },
      { id: archiveSessionB, title: 'Второй диалог' },
    ],
    messages: {
      // newest first, exactly as the local runtime paginates
      [archiveSessionA]: [
        { type: 'idle', outcome: 'succeeded' },
        {
          type: 'assistant', id: document.messageId, content: [
            { type: 'text', text: 'Готово: приказ сохранён в файле.' },
            {
              type: 'tool', executed: false, name: 'docs_create_docx', id: document.toolId,
              state: { status: 'completed', content: [{ type: 'text', text: toolOutput }] },
            },
          ],
        },
        { type: 'user', text: 'Создай приказ о командировке Иванова' },
      ],
      [archiveSessionB]: [
        { type: 'idle', outcome: 'succeeded' },
        { type: 'user', text: 'Пустой диалог без документов' },
      ],
    },
  };
};

test('secondary Desktop window uses shared history while primary stays local', async ({ page }) => {
  test.skip(process.env.E2E_AI_HISTORY !== '1' || process.env.E2E_FILES_WORKER !== '1', 'requires the shared-history fixture and the local My Files worker');
  await openDesktopCard(page);
  const frame = page.locator('iframe[title="HUB Assistant"]:not([inert])');
  await expect(frame).toBeVisible({ timeout: 45000 });
  const src = await frame.getAttribute('src');
  const second = await page.context().newPage();
  const grants = [];
  second.on('request', (req) => { if (new URL(req.url()).pathname.includes('/assistant/grant')) grants.push('grant'); });
  await second.addInitScript(() => {
    if (window !== window.top) return;
    const events = new EventTarget();
    window.localOpens = 0;
    Object.defineProperty(window.chrome, 'webview', { value: {
      addEventListener: (...args) => events.addEventListener(...args),
      removeEventListener: (...args) => events.removeEventListener(...args),
      postMessage({ type, requestId }) {
        const emit = (kind, fields) => events.dispatchEvent(new MessageEvent('message', { data: { type: kind, version: 1, ...fields } }));
        if (type === 'desktop.ready') {
          setTimeout(() => {
            emit('desktop.hostReady', { capabilities: { notifications: false } });
            setTimeout(() => emit('desktop.capabilities', { capabilities: ['workspace-window', 'workspace-chrome', 'workspace-chrome-status'] }), 0);
          }, 0);
        }
        if (type === 'opencode.open') {
          window.localOpens += 1;
          setTimeout(() => emit('opencode.error', { requestId, code: 'relay-unavailable', message: 'The OpenCode relay is not configured on this host.' }), 0);
        }
      },
    } });
  });
  // Desktop shell asks once whether to enable mail in this window; the modal
  // hides the page from role queries until it is answered.
  await second.addLocatorHandler(second.getByRole('button', { name: 'Не включать', exact: true }), async (button) => button.click());
  await second.goto('/ai-agent?mode=local');
  await expect(second.getByRole('button', { name: 'Открыть общий чат' })).toBeVisible();
  await second.getByRole('button', { name: 'Открыть общий чат' }).click();
  await expect(second.getByTestId('chat-composer-textarea')).toBeVisible();
  await expect(second.getByTestId('chat-ai-action-card').filter({ hasText: 'HUB-HISTORY' })).toBeVisible();
  await expect(second.locator('iframe[title="HUB Assistant"]')).toHaveCount(0);
  expect(await second.evaluate(() => window.localOpens)).toBe(0);
  expect(grants).toEqual([]);
  await second.close();
  await expect(frame).toBeVisible();
  expect(await frame.getAttribute('src')).toBe(src);
});

test('Desktop template: keyboard selection transfers only the approved KB revision', async ({ page }, testInfo) => {
  const source = await readFile(join(state, 'template-catalog/leave/source.docx'));
  await page.setViewportSize({ width: 320, height: 760 });
  await openDesktopCard(page);
  const prompt = page.frameLocator('iframe[title="HUB Assistant"]').getByRole('textbox', { name: 'Поручение' });
  const text = 'Бланк: Заполни заявление на отпуск: ФИО: Мария Орлова';
  await prompt.fill(text);
  await prompt.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Корпоративный бланк' });
  const submit = dialog.getByRole('button', { name: 'Передать копию' });
  await expect(submit).toBeDisabled();
  const search = dialog.getByLabel('Поиск бланка');
  await expect(search).toHaveValue('отпуск');
  await expect(search).toBeFocused();
  const choice = dialog.getByRole('radio', { name: /Отпуск.docx/ });
  await expect(choice).not.toBeChecked();
  await search.press('Tab');
  await expect(choice).toBeFocused();
  await choice.press('Space');
  await expect(submit).toBeEnabled();
  await expect(submit).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('template-320.png') });
  await submit.evaluate((button) => button.click());
  expect(await page.evaluate(() => window.templateTransfer)).toEqual({ chunks: [], prompts: [] });
  await submit.press('Enter');
  await expect(dialog).toHaveCount(0);
  const { chunks, prompts } = await page.evaluate(() => window.templateTransfer);
  expect(chunks.length).toBeGreaterThan(1);
  expect(new Set(chunks.map(({ id }) => id)).size).toBe(1);
  expect(digest(Buffer.concat(chunks.map(({ data }) => Buffer.from(data, 'base64'))))).toBe(digest(source));
  expect(prompts).toHaveLength(1);
  const path = `input/${chunks[0].id}.docx`;
  expect(JSON.parse(Buffer.from(prompts[0], 'base64').toString())).toMatchObject({
    text: `${text}\nAttached file: \`${path}\``,
    metadata: { displayText: text, attachments: [{ path, name: 'Отпуск.docx' }] },
  });
});

test('Desktop template: retry catalog and stale revision without losing the instruction', async ({ page }) => {
  await openDesktopCard(page);
  const queries = [];
  await page.route('**/chat/ai/desktop/templates?*', async (route) => {
    queries.push(new URL(route.request().url()).searchParams.get('q'));
    if (queries.length === 1) return route.fulfill({ status: 503, json: {} });
    return route.continue();
  });
  let outdated = true;
  await page.route('**/chat/ai/desktop/template?*', async (route) => {
    if (outdated && new URL(route.request().url()).searchParams.has('revision')) {
      outdated = false;
      return route.fulfill({ status: 409, json: {} });
    }
    return route.continue();
  });
  const prompt = page.frameLocator('iframe[title="HUB Assistant"]').getByRole('textbox', { name: 'Поручение' });
  const text = 'Бланк: Прошу заполнить «Заявление на отпуск»: ФИО: Мария Орлова';
  await prompt.fill(text);
  await prompt.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Корпоративный бланк' });
  const submit = dialog.getByRole('button', { name: 'Передать копию' });
  const retry = dialog.getByRole('button', { name: 'Повторить поиск' });
  const choice = dialog.getByRole('radio', { name: /Отпуск.docx/ });
  await expect(dialog.getByRole('alert')).toContainText('Не удалось открыть бланки');
  await retry.press('Enter');
  await choice.press('Space');
  await expect(submit).toBeEnabled();
  await submit.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText('Файл изменился');
  await expect(submit).toBeDisabled();
  await retry.press('Enter');
  await expect(dialog.getByLabel('Поиск бланка')).toBeFocused();
  await expect(choice).not.toBeChecked();
  await expect(submit).toBeDisabled();
  expect(queries).toEqual(['отпуск', 'отпуск', 'отпуск']);
  expect(await page.evaluate(() => window.templateTransfer)).toEqual({ chunks: [], prompts: [] });
  await choice.press('Space');
  await expect(submit).toBeEnabled();
  await submit.press('Enter');
  await expect(dialog).toHaveCount(0);
  const { prompts } = await page.evaluate(() => window.templateTransfer);
  expect(prompts).toHaveLength(1);
  expect(JSON.parse(Buffer.from(prompts[0], 'base64').toString()).metadata.displayText).toBe(text);
});

for (const kind of ['reply', 'forward']) {
  test(`Desktop composer ${kind}: pick an original, prepare, reload and confirm once`, async ({ page }, testInfo) => {
    const forward = kind === 'forward';
    const subject = forward ? 'Доставка №72' : 'Акт приёмки №71';
    const recipient = forward ? 'transport@example.com' : 'desk@example.test';
    const text = 'Согласовано с отделом логистики.';
    const command = forward ? 'Перешли письмо на other@example.com' : 'Ответь на последнее письмо';
    const posts = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/chat/ai/actions/')) posts.push(new URL(req.url()).pathname);
    });
    const deliveries = async () => {
      const log = await readFile(join(state, 'mail-sends.json'), 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '[]';
        throw error;
      });
      return JSON.parse(log).filter((mail) => (mail.reply_to_message_id || mail.forward_message_id) === `host-${kind}`);
    };
    await page.setViewportSize({ width: 320, height: 800 });
    const panel = await openDesktopCard(page);
    const prompt = page.frameLocator('iframe[title="HUB Assistant"]').getByRole('textbox', { name: 'Поручение' });
    await prompt.fill(`${command}: ${text}`);
    await prompt.press('Enter');
    const dialog = page.getByRole('dialog', { name: forward ? 'Пересылка письма' : 'Ответ на письмо' });
    const prepare = dialog.getByRole('button', { name: 'Подготовить черновик' });
    await expect(prepare).toBeDisabled();
    await expect(dialog.getByRole('radio')).toHaveCount(2);
    await dialog.getByLabel('Поиск во входящих').fill(subject);
    await expect(dialog.getByRole('radio')).toHaveCount(1);
    await dialog.getByRole('radio', { name: new RegExp(subject) }).press('Space');
    if (forward) {
      const target = dialog.getByRole('textbox', { name: /Кому/ });
      await expect(target).toHaveValue('');
      await expect(dialog.getByRole('checkbox')).not.toBeChecked();
      await target.fill(recipient);
    }
    await expect(dialog.getByRole('textbox', { name: forward ? /Комментарий/ : /Текст ответа/ })).toHaveValue(text);
    await expect(prepare).toBeEnabled();
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`source-${kind}-320.png`), animations: 'disabled' });
    await prepare.evaluate((el) => el.click());
    expect(posts).toHaveLength(0);
    if (forward) {
      const files = dialog.getByRole('checkbox');
      await files.check();
      await prepare.press('Enter');
      await expect(dialog.getByRole('alert')).toContainText('нет доступных файлов');
      await expect(dialog.getByRole('textbox', { name: /Кому/ })).toHaveValue(recipient);
      await files.uncheck();
      expect(posts.splice(0)).toEqual(['/api/v1/chat/ai/actions/desktop/mail-draft']);
    }
    const created = page.waitForResponse((res) => res.url().endsWith('/actions/desktop/mail-draft'));
    await prepare.press('Enter');
    const response = await created;
    expect(response.status()).toBe(200);
    const card = await response.json();
    expect(card.action_type).toBe(`office.mail.${kind}`);
    await expect(panel).toContainText(recipient);
    await page.reload();
    await expect(panel).toContainText(subject);
    await expect(panel).toContainText(recipient);
    await expect(panel).toContainText(text);
    expect(posts).toHaveLength(1);
    expect(await deliveries()).toHaveLength(0);
    await panel.getByRole('button', { name: forward ? 'Переслать письмо' : 'Отправить ответ', exact: true }).press('Enter');
    await expect(panel).toContainText('Письмо отправлено');
    expect(posts).toEqual(['/api/v1/chat/ai/actions/desktop/mail-draft', `/api/v1/chat/ai/actions/${card.id}/confirm`]);
    expect(await deliveries()).toEqual([expect.objectContaining({
      to: [recipient], mailbox_id: 'local-mailbox', is_html: false,
      body: forward ? expect.stringContaining('Поставка запланирована на 15 мая.') : text,
    })]);
  });
}

test('Desktop host edits a pinned forward and recovers the reviewed comment without resending', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const panel = await openDesktopCard(page, 'reliability-desktop-forward');
  const writes = [];
  await page.route('**/api/v1/chat/ai/actions/*/confirm', async (route) => {
    writes.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect((await response.json()).status).toBe('confirmed');
    await route.abort('failed');
  });
  await expect(panel).toContainText('warehouse@example.test');
  await panel.getByRole('button', { name: 'Изменить', exact: true }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Пересылка письма' });
  await expect(dialog.getByRole('textbox')).toHaveCount(2);
  await expect(dialog).toContainText('warehouse@example.test');
  const quote = await dialog.getByRole('region', { name: 'Цитата исходного письма' }).textContent();
  const comment = 'Проверьте разгрузку к 15 мая.';
  const body = dialog.getByLabel('Комментарий', { exact: true });
  await body.fill(comment);
  const refreshed = page.waitForResponse((res) => res.url().includes('/ai/actions/desktop?'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refreshed;
  await expect(body).toHaveValue(comment);
  await page.screenshot({ path: testInfo.outputPath('desktop-forward-editor.png') });
  const submit = dialog.getByRole('button', { name: 'Переслать письмо', exact: true });
  await submit.evaluate((node) => node.click());
  await expect(dialog).toBeVisible();
  expect(writes).toHaveLength(0);
  await submit.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(panel).toContainText('Письмо отправлено');
  await expect(panel).toContainText(comment);
  await expect(panel.getByRole('button', { name: 'Переслать письмо', exact: true })).toHaveCount(0);
  expect(writes).toEqual([{ subject: 'Fwd: Срок поставки №24', body: comment }]);
  const sent = JSON.parse(await readFile(join(state, 'mail-sends.json'), 'utf8'))
    .filter((message) => message.forward_message_id === 'desktop-original');
  expect(sent).toEqual([expect.objectContaining({
    to: ['warehouse@example.test'], body: `${comment}\n\n${quote}`, forward_attachment_refs: [],
  })]);
});

test('Desktop host reviews a server card over the isolated frame and recovers a lost reply', async ({ page }, testInfo) => {
  test.skip(process.env.E2E_AI_INVENTORY !== '1', 'requires local SQLite inventory');
  const panel = await openDesktopCard(page, 'reliability-desktop');
  let writes = 0;
  await page.route('**/api/v1/chat/ai/actions/*/confirm', async (route) => {
    writes += 1;
    const response = await route.fetch();
    expect((await response.json()).status).toBe('confirmed');
    await route.abort('failed');
  });
  const confirm = panel.getByRole('button', { name: 'Списать 1 шт.' });
  await expect(confirm).toBeVisible();
  await expect(panel).toContainText('9065');
  await confirm.evaluate((el) => el.click());
  expect(writes).toBe(0);
  await panel.screenshot({ path: testInfo.outputPath('desktop-action.png') });
  await confirm.press('Enter');
  await expect(panel).toContainText('Остаток после операции: 5 шт.');
  await expect(confirm).toHaveCount(0);
  expect(writes).toBe(1);
  await expect(page).toHaveURL(/\/ai-agent/);
  await expect(page.locator('iframe[title="HUB Assistant"]')).toBeVisible();
});

test('compound request: all three decisions stay in the assistant chat', async ({ page }, testInfo) => {
  test.skip(process.env.E2E_AI_INVENTORY !== '1', 'requires local SQLite inventory');
  const { DatabaseSync } = await import('node:sqlite');
  const app = new DatabaseSync(join(state, 'app.sqlite3'), { readOnly: true });
  const db = new DatabaseSync(join(state, 'test-inventory.db'), { readOnly: true });
  const balance = () => db.prepare('SELECT QTY FROM ITEMS WHERE ID=64').get().QTY;
  const records = () => app.prepare('SELECT payload_json FROM json_records WHERE file_name=?').all('cartridge_replacements.json')
    .map((row) => JSON.parse(row.payload_json)).filter((row) => row.inv_no === '9073');
  try {
    await login(page);
    await page.setViewportSize({ width: 320, height: 680 });
    const inboxRequests = [];
    page.on('request', (req) => {
      if (new URL(req.url()).pathname.endsWith('/ai/actions/pending')) inboxRequests.push(req.url());
    });
    await page.goto('/ai-agent');
    const card = page.getByTestId('chat-ai-action-card');
    const chat = card.filter({ hasText: 'Проверьте печать на 9073' });
    const stock = card.filter({ hasText: '9064' });
    const work = card.filter({ hasText: 'Синий' });
    await expect(page.getByTestId('chat-composer-textarea')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Подтверждения HUB' })).toHaveCount(0);
    for (const action of [chat, stock, work]) {
      await expect(action).toBeVisible();
      expect(await action.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    await chat.getByRole('button', { name: 'Отменить' }).press('Enter');
    await expect(chat).toContainText('Отменено');
    expect(balance()).toBe(4);
    expect(records()).toHaveLength(0);
    await stock.getByRole('button', { name: 'Списать 1 шт.' }).press('Enter');
    await expect(stock).toContainText('Остаток после операции: 3 шт.');
    expect(balance()).toBe(3);
    expect(records()).toHaveLength(0);
    await page.reload();
    await expect(chat).toContainText('Отменено');
    await expect(stock).toContainText('Остаток после операции: 3 шт.');
    await work.getByRole('button', { name: 'Записать в журнал' }).press('Enter');
    await expect(work).toContainText('Отметка в ITinvent обновлена');
    await expect(page).toHaveURL(/\/ai-agent/);
    expect(inboxRequests).toEqual([]);
    for (const action of [chat, stock, work]) {
      await expect(action.getByRole('button', { name: /Списать|Записать|Подтвердить/ })).toHaveCount(0);
    }
    expect(records()).toHaveLength(1);
    expect(balance()).toBe(3);
    await page.setViewportSize({ width: 1280, height: 960 });
    await page.screenshot({ path: testInfo.outputPath('compound-result.png') });
  } finally {
    app.close();
    db.close();
  }
});

for (const kind of ['cartridge', 'cleaning']) {
  test(`ITinvent work ${kind}: journal survives reload and note outcome is explicit`, async ({ page }, testInfo) => {
    test.skip(process.env.E2E_AI_INVENTORY !== '1', 'requires local SQLite inventory');
    const { DatabaseSync } = await import('node:sqlite');
    const app = new DatabaseSync(join(state, 'app.sqlite3'), { readOnly: true });
    const db = new DatabaseSync(join(state, 'test-inventory.db'), { readOnly: true });
    const partial = kind === 'cleaning';
    const device = partial ? 71 : 72;
    const file = partial ? 'pc_cleanings.json' : 'cartridge_replacements.json';
    const records = () => app.prepare('SELECT payload_json FROM json_records WHERE file_name=?').all(file)
      .map((row) => JSON.parse(row.payload_json)).filter((row) => row.serial_number === `WORK-${device}`);
    const stock = () => db.prepare('SELECT ID,QTY FROM ITEMS WHERE CI_TYPE=4 ORDER BY ID').all();
    try {
      await login(page);
      await page.goto(`/chat?conversation=reliability-${kind}`);
      await page.setViewportSize({ width: 320, height: 680 });
      const card = page.getByTestId('chat-ai-action-card');
      await expect(card).toContainText(`Сер. №WORK-${device}`);
      await expect(card).toContainText('Проверено на месте');
      await expect(card).toContainText('Без списания со склада');
      if (!partial) {
        await expect(card).toContainText('TN-54');
        await expect(card).toContainText('Чёрный');
      }
      const dismiss = page.getByRole('button', { name: 'Не сейчас', exact: true });
      if (await dismiss.isVisible()) await dismiss.click();
      expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`${kind}-320.png`) });
      expect(records()).toHaveLength(0);
      const initial = stock();
      const confirmation = page.waitForResponse((r) => r.url().endsWith('/confirm') && r.request().method() === 'POST');
      const submit = card.getByRole('button', { name: 'Записать в журнал' });
      await submit.press('Enter');
      const response = await confirmation;
      const action = await response.json();
      expect(action.status).toBe(partial ? 'failed' : 'confirmed');
      expect(action.result.work_recorded).toBe(true);
      expect((await (await page.request.post(response.url())).json()).result).toEqual(action.result);
      await page.reload();
      await expect(card).toContainText(partial ? 'Не повторяйте регистрацию' : 'Отметка в ITinvent обновлена');
      await expect(submit).toHaveCount(0);
      expect(records()).toEqual([expect.objectContaining({
        inv_no: `90${device}`, additional_data: expect.objectContaining({
          equipment_id: device, operation_id: `ac-${action.id}`, comment: 'Проверено на месте',
        }),
      })]);
      const note = db.prepare('SELECT DESCR FROM ITEMS WHERE ID=?').get(device).DESCR;
      if (partial) expect(note).toBe('Первая пометка');
      else expect(note).toMatch(/^Комментарий коллеги\s+Последняя замена картриджа \(Чёрный\)/);
      expect(stock()).toEqual(initial);
      await page.screenshot({ path: testInfo.outputPath(`${kind}-result.png`) });
    } finally {
      app.close();
      db.close();
    }
  });
}

for (const [kind, id, reviewed, actual, final] of [
  ['consume', 61, 8, 8, 5],
  ['replenish', 62, 0, 0, 3],
  ['stock-stale', 63, 5, 4, 4],
]) {
  test(`ITinvent stock ${kind}: only the reviewed balance changes`, async ({ page }, testInfo) => {
    test.skip(process.env.E2E_AI_INVENTORY !== '1', 'requires local SQLite inventory');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(state, 'test-inventory.db'), { readOnly: true });
    const balance = () => db.prepare('SELECT QTY FROM ITEMS WHERE ID=?').get(id).QTY;
    const stale = kind === 'stock-stale';
    const replenish = kind === 'replenish';
    try {
      await login(page);
      await page.goto(`/chat?conversation=reliability-${kind}`);
      await page.setViewportSize({ width: 320, height: 640 });
      const card = page.getByTestId('chat-ai-action-card');
      await expect(card).toContainText('Пробный TN-54');
      await expect(card).toContainText(`Инв. №90${id}`);
      await expect(card).toContainText(replenish ? 'Юг · Кабинет 214' : 'Север · Склад');
      await expect(card).toContainText('Плановая замена в бухгалтерии');
      await expect(card).toContainText(`Остаток: ${reviewed} → ${replenish ? 3 : reviewed - 3} шт.`);
      const dismiss = page.getByRole('button', { name: 'Не сейчас', exact: true });
      if (await dismiss.isVisible()) await dismiss.click();
      const confirm = card.getByRole('button', { name: replenish ? 'Установить остаток' : 'Списать 3 шт.' });
      await expect(confirm).toBeInViewport();
      expect((await confirm.boundingBox()).height).toBeGreaterThanOrEqual(44);
      expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`${kind}-320.png`) });
      expect(balance()).toBe(actual);
      const response = page.waitForResponse((r) => r.url().endsWith('/confirm') && r.request().method() === 'POST');
      await confirm.press('Enter');
      const res = await response;
      const action = await res.json();
      expect(action.status).toBe(stale ? 'failed' : 'confirmed');
      if (!stale) expect(action.result).toMatchObject({ item_id: id, qty_old: reviewed, qty_new: final });
      const replay = await page.request.post(res.url());
      expect((await replay.json()).result).toEqual(action.result);
      await page.reload();
      await expect(confirm).toHaveCount(0);
      await expect(card).toContainText(stale ? 'подготовьте новую карточку' : `Остаток после операции: ${final} шт.`);
      if (stale) await expect(card).not.toContainText('Остаток после операции');
      expect(balance()).toBe(final);
      await page.screenshot({ path: testInfo.outputPath(`${kind}-result.png`) });
    } finally {
      db.close();
    }
  });
}

for (const kind of ['reassigned', 'partial', 'status', 'location', 'stale', 'lost-commit']) {
  test(`ITinvent ${kind}: only reviewed records change and history is written once`, async ({ page }, testInfo) => {
    test.skip(process.env.E2E_AI_INVENTORY !== '1', 'requires local SQLite inventory');
    const { DatabaseSync } = await import('node:sqlite');
    const catalog = new DatabaseSync(join(state, 'test-inventory.db'), { readOnly: true });
    const lost = kind === 'lost-commit';
    const status = ['status', 'reassigned', 'stale', 'lost-commit'].includes(kind);
    const expected = { status: [1, 2, 3, 4, 5], location: [7], reassigned: [], partial: [8], stale: [], 'lost-commit': [11] }[kind];
    const changed = { reassigned: 106, partial: 9, stale: 10 }[kind];
    const reviewed = changed ? [...expected, changed] : expected;
    const history = () => catalog.prepare('SELECT * FROM CI_HISTORY ORDER BY ITEM_ID').all()
      .filter((row) => reviewed.includes(row.ITEM_ID));
    try {
      await login(page);
      await page.goto(`/chat?conversation=reliability-${kind}`);
      await page.setViewportSize({ width: 320, height: 720 });
      const card = page.getByTestId('chat-ai-action-card');
      await expect(card).toContainText(status ? 'В эксплуатации' : 'Кабинет 214');
      const dismiss = page.getByRole('button', { name: 'Не сейчас', exact: true });
      if (await dismiss.isVisible()) await dismiss.click();
      expect(history()).toEqual([]);
      if (kind === 'status' || kind === 'location') {
        await expect(card).not.toContainText('Получатель:');
        await expect(card).toContainText(status ? 'Ввод после проверки' : 'Переезд отдела');
        await expect(card).toContainText(status ? 'На складе' : 'Север');
        const list = card.getByRole('region', { name: 'Оборудование' });
        await list.focus();
        await list.press('End');
        await expect(list.getByText(status ? /8105/ : /8107/)).toBeInViewport();
        await expect(list).toContainText(status ? 'LOCAL-5' : 'LOCAL-7');
        expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`${kind}-320.png`) });
      }
      const response = page.waitForResponse((r) => r.url().endsWith('/confirm') && r.request().method() === 'POST');
      await card.getByRole('button', { name: /Подтвердить|Изменить статус|Переместить/ }).press('Enter');
      const res = await response;
      expect(res.ok()).toBeTruthy();
      const action = await res.json();
      expect(action.status).toBe(changed || lost ? 'failed' : 'confirmed');
      const replay = await page.request.post(res.url());
      expect((await replay.json()).result).toEqual(action.result);
      expect(history().map((row) => row.ITEM_ID)).toEqual(expected);
      for (const row of history()) {
        expect(row).toMatchObject({
          STATUS_NO_OLD: 1, STATUS_NO_NEW: status ? 3 : 1, BRANCH_NO_OLD: 1, BRANCH_NO_NEW: status ? 1 : 2,
          LOC_NO_OLD: 10, LOC_NO_NEW: status ? 10 : 20, EMPL_NO_OLD: 77, EMPL_NO_NEW: 77,
          CH_USER: process.env.E2E_USERNAME, CH_COMMENT: `${status ? 'Ввод после проверки' : 'Переезд отдела'} [operation_id=ac-${action.id}]`,
        });
        expect(catalog.prepare('SELECT * FROM ITEMS WHERE ID=?').get(row.ITEM_ID)).toMatchObject({
          EMPL_NO: 77, STATUS_NO: row.STATUS_NO_NEW, BRANCH_NO: row.BRANCH_NO_NEW, LOC_NO: row.LOC_NO_NEW,
        });
      }
      if (changed) {
        expect(catalog.prepare('SELECT * FROM ITEMS WHERE ID=?').get(changed)).toMatchObject({
          STATUS_NO: kind === 'stale' ? 3 : 1, EMPL_NO: kind === 'partial' ? 99 : 77, BRANCH_NO: 1, LOC_NO: 10,
        });
        await expect(card).toContainText(`Не подтверждено: ${kind === 'reassigned' ? 8106 : 8100 + changed}`);
        await expect(card).toContainText('изменились');
      }
      if (lost) {
        await page.reload();
        await expect(card).toContainText('Результат неизвестен');
        await expect(card).toContainText('Проверьте историю');
        await expect(card).toContainText('Не подтверждено: 8111');
        await expect(card).not.toContainText('Изменено: 0');
        await expect(card.getByRole('button', { name: 'Изменить статус' })).toHaveCount(0);
        expect(history()).toHaveLength(1);
      } else {
        await expect(card).toContainText(`Изменено: ${expected.length} из ${reviewed.length}`);
      }
      await expect(card.getByRole('button', { name: 'Открыть', exact: true })).toHaveCount(0);
      if (kind === 'partial') {
        await expect(page.getByText(/Действие не выполнено/)).toHaveCount(0);
        await expect(card).toContainText('Выполнено частично');
        await expect(card).toContainText('Изменено: 8108');
        await page.screenshot({ path: testInfo.outputPath('partial-320.png') });
      }
    } finally {
      catalog.close();
    }
  });
}

test('helpdesk confirms only the configured destination and delivers the full request once', async ({ page, browser }, testInfo) => {
  const byMail = process.env.E2E_HELPDESK_MAIL === '1';
  const dispatcher = await browser.newContext();
  try {
    await Promise.all([login(page), dispatcher.newPage().then((p) => login(p, '5'))]);
    const tasks = async () => {
      const res = await dispatcher.request.get('/api/v1/hub/tasks', { params: { role_scope: 'assignee', q: 'Принтер не печатает' } });
      expect(res.ok()).toBe(true);
      return (await res.json()).items.filter((item) => item.title === '[IT] Принтер не печатает');
    };
    const mail = async () => {
      const log = await readFile(join(state, 'mail-sends.json'), 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '[]';
        throw error;
      });
      return JSON.parse(log).filter((item) => item.subject === 'Заявка в IT: Принтер не печатает');
    };
    await page.goto('/chat?conversation=reliability-helpdesk');
    await page.setViewportSize({ width: 320, height: 720 });
    const card = page.getByTestId('chat-ai-action-card');
    await expect(card).toContainText('Принтер не печатает');
    const body = card.getByLabel(byMail ? 'Текст письма' : 'Описание заявки');
    await expect(body).toContainText('Кабинет 214.');
    await expect(body).toContainText('Категория: Принтер / МФУ');
    await expect(body).toContainText('Сотрудник: E2E Админ');
    await expect(body).not.toContainText('Компьютер:');
    const original = await body.textContent();
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const dismiss = page.getByRole('button', { name: 'Не сейчас', exact: true });
    if (await dismiss.isVisible()) await dismiss.click();
    await page.screenshot({ path: testInfo.outputPath('helpdesk-320.png') });
    let submit;
    if (byMail) {
      await card.getByRole('button', { name: 'Изменить', exact: true }).click();
      const editor = page.getByRole('dialog', { name: 'Редактировать письмо' });
      await expect(editor).toContainText('support@example.test');
      await expect(editor.getByRole('textbox')).toHaveCount(2);
      await editor.getByLabel('Текст', { exact: true }).fill(`${original}\nВход со двора.`);
      submit = editor.getByRole('button', { name: 'Отправить', exact: true });
    } else {
      await expect(card).toContainText('E2E Наблюдатель');
      await expect(card).toContainText('Поддержка сотрудников');
      await expect(card).toContainText('Высокий');
      submit = card.getByRole('button', { name: 'Создать заявку' });
    }
    expect(await tasks()).toHaveLength(0);
    expect(await mail()).toHaveLength(0);
    const confirmation = page.waitForResponse((res) => res.url().endsWith('/confirm') && res.request().method() === 'POST');
    await submit.press('Enter');
    const response = await confirmation;
    const action = await response.json();
    expect(action.status).toBe('confirmed');
    const replay = await page.request.post(response.url());
    expect((await replay.json()).result).toEqual(action.result);
    const assigned = await tasks();
    const sent = await mail();
    expect(assigned).toHaveLength(byMail ? 0 : 1);
    expect(sent).toHaveLength(byMail ? 1 : 0);
    if (byMail) {
      expect(sent[0]).toMatchObject({ to: ['support@example.test'], is_html: false, body: `${original}\nВход со двора.` });
    } else {
      expect(assigned[0].id).toBe(action.result.task_id);
      const detail = await dispatcher.request.get(`/api/v1/hub/tasks/${assigned[0].id}`);
      expect(await detail.json()).toMatchObject({
        description: original, assignee_username: process.env.E2E_USERNAME5, controller_username: process.env.E2E_USERNAME,
        project_name: 'Поддержка сотрудников', priority: 'high',
      });
    }
  } finally {
    await dispatcher.close();
  }
});

test('web reply notification reveals the server-selected answer, not the legacy card view', async ({ page }) => {
  test.skip(process.env.E2E_AI_REPLY_LINK !== '1', 'requires the plain reply fixture');
  await login(page);
  const conversation = 'reliability-progress';
  const response = await page.request.get(`/api/v1/chat/conversations/${conversation}/messages`);
  expect(response.ok()).toBeTruthy();
  const { items } = await response.json();
  const reply = items.find((item) => item.body.includes('кабинет 317'));
  expect(reply).toMatchObject({ conversation_kind: 'ai', is_own: false, action_card: null });
  const effects = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/chat\/(ai\/actions\/[^/]+\/(confirm|cancel)|conversations\/[^/]+\/messages)$/.test(new URL(req.url()).pathname)) effects.push(req.url());
  });
  await page.evaluate((payload) => window.dispatchEvent(new CustomEvent('chat-ws-message-created', {
    detail: { conversation_id: payload.conversation_id, payload },
  })), reply);
  const toast = page.getByTestId('toast-viewport').filter({ hasText: 'кабинет 317' });
  await toast.getByRole('button', { name: 'Открыть чат' }).click();
  await expect(page).toHaveURL(/\/ai-agent\?/, { timeout: 6000 });
  expect(new URL(page.url()).searchParams.get('replyMessage')).toBe(reply.id);
  const target = page.locator(`[data-chat-message-id="${reply.id}"]`);
  await expect(target).toContainText('кабинет 317');
  await expect(target).toBeInViewport();
  await expect(page.getByTestId('chat-composer-textarea')).toBeVisible();
  // The message window can arrive before the conversation header. Until the
  // latter is ready ChatThread displays its loading panel, not the message DOM.
  await page.goto('about:blank');
  const metadata = /\/api\/v1\/chat\/conversations(?:\/reliability-progress)?(?:\?.*)?$/;
  let releaseMetadata;
  const gate = new Promise((resolve) => { releaseMetadata = resolve; });
  const holdMetadata = async (route) => { await gate; await route.continue(); };
  await page.route(metadata, holdMetadata);
  try {
    const loaded = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith(`/${conversation}/thread-bootstrap`) && res.ok());
    await page.goto(`/ai-agent?replyConversation=${conversation}&replyMessage=${reply.id}`);
    await loaded;
    await expect(page.getByTestId('chat-thread-loading-state')).toBeVisible();
    await page.evaluate(() => new Promise((resolve) => {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
    }));
    await expect(page.getByTestId('chat-thread-loading-state')).toBeVisible();
  } finally {
    releaseMetadata();
    await page.unrouteAll({ behavior: 'wait' });
  }
  await expect(target).toBeInViewport();
  await expect(page.getByTestId('chat-composer-textarea')).toBeVisible();
  // A Web Push click, unlike the live socket, carries no action_card field.
  await page.goto(`/chat?conversation=${conversation}&message=${reply.id}`);
  await expect(page).toHaveURL(/\/ai-agent\?/, { timeout: 8000 });
  expect(new URL(page.url()).searchParams.get('replyMessage')).toBe(reply.id);
  await expect(target).toBeInViewport();
  const draft = items.find((item) => item.action_card?.id);
  expect(draft).toBeTruthy();
  await page.goto(`/chat?conversation=${conversation}&message=${draft.id}`);
  await expect(page.locator(`[data-chat-message-id="${draft.id}"]`).getByTestId('chat-ai-action-card')).toBeVisible();
  await expect(page.getByTestId('chat-composer-textarea')).toHaveCount(0);
  await page.goto(`/chat?conversation=${conversation}&message=missing-reply`);
  await expect(page.getByText('Карточка по этой ссылке недоступна.')).toBeVisible();
  await expect(page.getByTestId('chat-composer-textarea')).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto(`/ai-agent?replyConversation=${conversation}&replyMessage=missing-reply`);
  await expect(page.getByText('Не удалось открыть ответ по ссылке.')).toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId('chat-composer-textarea')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Открыть текущую беседу' }).press('Enter');
  await expect(page).toHaveURL(/\/ai-agent$/);
  await expect(page.getByTestId('chat-composer-textarea')).toBeVisible();
  await page.goto(`/ai-agent?replyConversation=${conversation}&replyMessage=bad%2Fid`);
  await expect(page.getByText('Не удалось открыть ответ по ссылке.')).toBeVisible();
  await expect(page.getByTestId('chat-composer-textarea')).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/ai-agent?replyConversation=reliability-archived&replyMessage=${reply.id}`);
  await expect(page.getByText('Этот ответ не относится к текущей беседе ассистента.')).toBeVisible();
  await expect(page.getByTestId('chat-composer-textarea')).toHaveCount(0);
  await page.getByRole('button', { name: 'Открыть текущую беседу' }).press('Enter');
  await expect(page.getByTestId('chat-composer-textarea')).toBeVisible();
  expect(effects).toEqual([]);
});

test('web assistant opens the corporate thread with inline actions', async ({ page: loginPage }) => {
  const page = await session(loginPage);
  const bots = await (await page.request.get('/api/v1/chat/ai/bots')).json();
  const assistant = bots.items.find((bot) => bot.slug === 'corp-assistant');
  expect(assistant).toBeTruthy();
  const catalogs = [];
  const opened = [];
  const unexpected = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/chat/ai/bots')) catalogs.push(path);
    if (path.endsWith('/open') && path.includes('/chat/ai/bots/')) opened.push(path);
    if (/\/opencode-gui\/|\/assistant\/(grant|session-binding)|\/chat\/ai\/conversations$/.test(path)) unexpected.push(path);
  });
  await page.goto('/ai-agent?conversation=reliability-expired&compose=prefill&message=old');
  const composer = page.getByTestId('chat-composer-textarea');
  await expect(composer).toBeVisible();
  await expect(page).toHaveURL(/\/ai-agent\?/);
  await expect(page.getByTestId('chat-ai-assistant-select')).toHaveCount(0);
  await expect(page.getByTestId('chat-ai-action-card').filter({ hasText: 'Reliability progress' })).toBeVisible();
  await composer.fill('Проверка ввода без отправки');
  await expect(composer).toHaveText('Проверка ввода без отправки');
  await composer.fill('');
  await page.setViewportSize({ width: 320, height: 720 });
  await page.reload();
  await expect(composer).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(opened).toEqual(Array(2).fill(`/api/v1/chat/ai/bots/${assistant.id}/open`));
  expect(catalogs).toEqual(Array(2).fill('/api/v1/chat/ai/bots'));
  expect(unexpected).toEqual([]);
  const notes = await page.request.post('/api/v1/chat/conversations/notes');
  expect(notes.ok()).toBeTruthy();
  const notesId = (await notes.json()).id;
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/chat?conversation=${notesId}`);
  await expect(composer).toBeVisible();
  const lastDialog = () => page.evaluate(() => window.sessionStorage.getItem(
    `chat:last-conversation:${JSON.parse(window.localStorage.getItem('user')).id}`,
  ));
  await expect.poll(lastDialog).toBe(notesId);
  await page.goto('/chat?conversation=reliability-expired');
  await expect(page.getByTestId('chat-ai-action-card')).toBeVisible();
  await expect(composer).toHaveCount(0);
  expect(await lastDialog()).toBe(notesId);
  await page.goto('/chat');
  await expect(composer).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get('conversation')).toBe(notesId);
  await expect(page.getByTestId('chat-ai-action-card')).toHaveCount(0);
});

test('linked approval retries by ID and clears an unavailable card on focus', async ({ page: loginPage }) => {
  const page = await session(loginPage);
  await page.goto('/chat?conversation=reliability-draft');
  const card = page.getByTestId('chat-ai-action-card');
  await expect(card).toContainText('Reliability draft');
  const id = await card.evaluate((node) => node.closest('[data-chat-message-id]').dataset.chatMessageId);
  let attempt = 0;
  await page.route('**/reliability-draft/messages/hydrate?*', async (route) => {
    expect(new URL(route.request().url()).searchParams.get('message_ids')).toBe(id);
    attempt += 1;
    if (attempt === 1) return route.fulfill({ status: 400, json: { detail: 'test error' } });
    if (attempt === 2) return route.continue();
    return route.fulfill({ json: { items: [] } });
  });
  await page.goto(`/chat?conversation=reliability-draft&message=${id}`);
  const retry = page.getByRole('button', { name: /Не удалось загрузить подтверждения/ });
  await expect(retry).toBeVisible();
  await expect(card).toHaveCount(0);
  await retry.click();
  await expect(card).toContainText('Reliability draft');
  await card.getByRole('button', { name: 'Изменить', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Редактировать письмо', exact: true });
  await expect(editor).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(editor).toHaveCount(0);
  await expect(page.getByText('Карточка по этой ссылке недоступна.')).toBeVisible();
  await expect(card).toHaveCount(0);
});

test('legacy links still open archived cards in chat without sending', async ({ page: loginPage }) => {
  const page = await session(loginPage);
  const effects = [];
  const historyPages = [];
  const hydration = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname.endsWith('/reliability-archived/messages/hydrate')) {
      hydration.push(url.searchParams.get('message_ids'));
    }
    if (/\/reliability-archived\/(messages|thread-bootstrap)$/.test(url.pathname)) {
      historyPages.push(url.pathname);
    }
    if (req.method() === 'POST' && /\/chat\/ai\/(bots\/[^/]+\/open|actions\/[^/]+\/confirm)$/.test(new URL(req.url()).pathname)) {
      effects.push(req.url());
    }
  });
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto('/chat');
  await expect(page.getByTestId('chat-sidebar-list-scroll')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Подтверждения HUB' })).toHaveCount(0);
  const archived = async () => (await (await page.request.get('/api/v1/chat/ai/actions/pending')).json())
    .items.find((item) => item.conversation_id === 'reliability-archived');
  const messageId = (await archived()).message_id;
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const id of ['missing-message', 'later-119']) {
    await page.goto(`/chat?conversation=reliability-archived&message=${id}`);
    await expect(page.getByText('Карточка по этой ссылке недоступна.')).toBeVisible();
    await expect(page.getByTestId('chat-ai-action-card')).toHaveCount(0);
  }
  expect(hydration).toEqual(['missing-message', 'later-119']);
  await page.goto(`/chat?conversation=reliability-archived&message=${messageId}`);
  const card = page.locator(`[data-chat-message-id="${messageId}"]`).getByTestId('chat-ai-action-card');
  await expect(card).toContainText('Reliability archived');
  expect(hydration.at(-1)).toBe(messageId);
  await expect(card).toBeInViewport();
  await expect(page.getByText(/Later message/)).toHaveCount(0);
  await expect(page.getByTestId('chat-composer-textarea')).toHaveCount(0);
  await card.getByRole('button', { name: 'Отменить', exact: true }).click();
  await expect(card).toContainText('Отправка отменена');
  expect(await archived()).toBeUndefined();
  expect(effects).toEqual([]);
  expect(historyPages).toEqual([]);
});

test('persisted draft survives refresh, editing and confirmation, then opens Sent', async ({ page: loginPage }) => {
  const page = await session(loginPage);
  await page.goto('/chat?conversation=reliability-draft');
  const card = page.getByTestId('chat-ai-action-card');
  await expect(card).toHaveCount(1);
  await expect(card.getByText(/Письмо не отправлено/)).toBeVisible();
  await expect(card.getByText('Кому: recipient@example.test', { exact: true })).toBeVisible();
  await page.reload();
  await expect(card).toHaveCount(1);
  await card.getByRole('button', { name: 'Изменить', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Редактировать письмо', exact: true });
  await expect(editor).toBeVisible();
  await editor.getByLabel('Текст', { exact: true }).fill('Подтверждённый пользователем текст письма.');
  await editor.getByRole('button', { name: 'Отправить', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(card.getByText('Письмо отправлено', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Подтвердить и отправить', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(card.getByText('Письмо отправлено', { exact: true })).toBeVisible();
  const opened = page.context().waitForEvent('page');
  await card.getByRole('button', { name: 'Открыть в почте', exact: true }).click();
  const mail = await opened;
  await expect(mail).toHaveURL(/\/mail\?.*folder=sent/);
  expect(new URL(mail.url()).searchParams.get('message')).toMatch(/^e2e-sent-/);
  await expect(page.getByRole('dialog', { name: 'Редактировать письмо', exact: true })).toHaveCount(0);
});

test('reply review shows the original, sender mailbox and every destination before sending once', async ({ page: loginPage }, testInfo) => {
  const page = await session(loginPage);
  const replies = async () => {
    const log = await readFile(join(state, 'mail-sends.json'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '[]';
      throw error;
    });
    return JSON.parse(log).filter((message) => message.reply_to_message_id === 'reply-original');
  };
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/chat?conversation=reliability-reply');
  const card = page.getByTestId('chat-ai-action-card');
  for (const label of [
    'Исходное письмо: Согласование акта №12', 'Отправитель: client@example.test',
    'С ящика: operations@example.test', 'Кому: desk@example.test', 'Копия: review@example.test',
    'Скрытая копия: archive-of-signed-documents@example.test',
  ]) await expect(card.getByText(label, { exact: true })).toBeVisible();
  expect(await card.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await card.screenshot({ path: testInfo.outputPath('reply-320.png') });
  await card.getByRole('button', { name: 'Изменить', exact: true }).press('Enter');
  const editor = page.getByRole('dialog', { name: 'Редактировать письмо' });
  await expect(editor.getByRole('textbox')).toHaveCount(2);
  await editor.getByLabel('Текст', { exact: true }).fill('Акт проверен.');
  expect(await replies()).toHaveLength(0);
  await editor.getByRole('button', { name: 'Отправить', exact: true }).press('Enter');
  await expect(card.getByText('Письмо отправлено', { exact: true })).toBeVisible();
  await page.reload();
  await expect(card.getByText('Письмо отправлено', { exact: true })).toBeVisible();
  expect(await replies()).toEqual([expect.objectContaining({
    mailbox_id: 'local-mailbox', body: 'Акт проверен.', to: ['desk@example.test'],
    cc: ['review@example.test'], bcc: ['archive-of-signed-documents@example.test'],
  })]);
});

test('forward at 320px sends the edited comment and quoted original exactly once', async ({ page: loginPage }, testInfo) => {
  const page = await session(loginPage);
  const recipient = 'logistics@example.test';
  const comment = 'Подтвердите готовность склада.';
  const forwards = async () => {
    const log = await readFile(join(state, 'mail-sends.json'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '[]';
      throw error;
    });
    return JSON.parse(log).filter((message) =>
      message.forward_message_id === 'forward-original' || message.to.includes(recipient));
  };
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/ai-agent');
  await expect(page.getByTestId('chat-composer-textarea')).toBeVisible();
  const card = page.getByTestId('chat-ai-action-card').filter({ hasText: recipient });
  for (const label of [
    'Исходное письмо: Срок поставки №24', 'Отправитель: supplier@example.test',
    `Кому: ${recipient}`, 'Тема: Fwd: Срок поставки №24', 'Вложения: нет',
  ]) await expect(card.getByText(label, { exact: true })).toBeVisible();
  await expect(card.getByLabel('Комментарий', { exact: true })).toHaveText('Для ознакомления.');
  const preview = card.getByRole('region', { name: 'Цитата исходного письма' });
  await expect(preview).toBeVisible();
  await expect(preview).toContainText('Поставка запланирована на 15 мая.');
  const quote = await preview.textContent();
  expect(await card.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await card.evaluate((node) => node.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: testInfo.outputPath('forward-320.png') });
  await card.getByRole('button', { name: 'Изменить', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Пересылка письма' });
  await expect(editor.getByRole('textbox')).toHaveCount(2);
  const body = editor.getByRole('textbox', { name: 'Комментарий', exact: true });
  await expect(body).toHaveValue('Для ознакомления.');
  await body.fill(comment);
  await expect(editor.getByRole('region', { name: 'Цитата исходного письма' })).toHaveText(quote);
  expect(await forwards()).toHaveLength(0);
  const confirmation = page.waitForResponse((res) => res.url().endsWith('/confirm') && res.request().method() === 'POST');
  await editor.getByRole('button', { name: 'Отправить', exact: true }).press('Enter');
  expect(await (await confirmation).json()).toMatchObject({ action_type: 'office.mail.forward', status: 'confirmed' });
  await expect(editor).toHaveCount(0);
  await expect(card.getByText('Письмо отправлено', { exact: true })).toBeVisible();
  await page.reload();
  await expect(card.getByText('Письмо отправлено', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Подтвердить и отправить' })).toHaveCount(0);
  const sent = await forwards();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    forward_message_id: 'forward-original', mailbox_id: 'local-mailbox', to: [recipient], cc: [], bcc: [],
    subject: 'Fwd: Срок поставки №24', is_html: false, forward_attachment_refs: [],
  });
  expect(sent[0]).not.toHaveProperty('attachment');
  expect(sent[0]).not.toHaveProperty('reply_to_message_id');
  expect(sent[0].body.split(quote).map((part) => part.trim())).toEqual([comment, '']);
});

test('an expired draft offers no send button after cold loading', async ({ page: loginPage }) => {
  const page = await session(loginPage);
  await page.goto('/chat?conversation=reliability-expired');
  const card = page.getByTestId('chat-ai-action-card');
  await expect(card.getByText(/Срок подтверждения истёк/)).toBeVisible();
  await expect(card.getByRole('button', { name: 'Подтвердить и отправить', exact: true })).toHaveCount(0);
});

test('a saved answer is shown once while service completion is delayed', async ({ page: loginPage }) => {
  const page = await session(loginPage);
  await page.goto('/ai-agent');
  await expect(page.getByTestId('chat-ai-action-card').filter({ hasText: 'Reliability progress' })).toBeVisible();
  const status = await page.request.get('/api/v1/chat/conversations/reliability-progress/ai-status');
  expect((await status.json()).status).toBe('running');
  await expect(page.getByTestId('chat-thread-content').getByText('Подготовил черновик письма. Проверьте карточку и подтвердите отправку.', { exact: true })).toHaveCount(1);
  await expect(page.getByTestId('chat-ai-run-status')).toHaveCount(0);
  await expect(page.getByTestId('ai-partial-response')).toHaveCount(0);
  await expect(page.getByText('Ответ готов. Завершаю обработку.', { exact: true })).toBeVisible();
});

test('an ambiguous mail outcome remains explicit after refresh and cannot be resent', async ({ page: loginPage }) => {
  const page = await session(loginPage);
  await page.goto('/chat?conversation=reliability-unknown');
  const card = page.getByTestId('chat-ai-action-card');
  await card.getByRole('button', { name: 'Подтвердить и отправить', exact: true }).click();
  await expect(card.getByText('Результат отправки неизвестен', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Проверить в почте', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Подтвердить и отправить', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(card.getByText('Результат отправки неизвестен', { exact: true })).toBeVisible();
});

test('draft actions remain usable in a narrow dark layout', async ({ page: loginPage }, testInfo) => {
  const page = await session(loginPage);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/ai-agent');
  const card = page.getByTestId('chat-ai-action-card').filter({ hasText: 'Reliability progress' });
  await expect(card.getByText(/Письмо не отправлено/)).toBeVisible();
  await expect(page.getByText('Ответ готов. Завершаю обработку.', { exact: true })).toBeVisible();
  const bounds = await card.boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(391);
  await page.screenshot({ path: testInfo.outputPath('draft-dark-narrow.png') });
  await card.getByRole('button', { name: 'Изменить', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Редактировать письмо', exact: true })).toBeVisible();
});

test('an unknown edited send closes the editor and offers only a status check', async ({ page: loginPage }) => {
  const page = await session(loginPage);
  await page.goto('/chat?conversation=reliability-unknown-editor');
  const card = page.getByTestId('chat-ai-action-card');
  await card.getByRole('button', { name: 'Изменить', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Редактировать письмо', exact: true });
  await editor.getByRole('button', { name: 'Отправить', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(card.getByText('Результат отправки неизвестен', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Проверить в почте', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Подтвердить и отправить', exact: true })).toHaveCount(0);
});

for (const edited of [false, true]) {
  test(`a lost ${edited ? 'edited' : 'direct'} confirmation response recovers without resend`, async ({ page: loginPage }) => {
    const page = await session(loginPage);
    await page.goto(`/chat?conversation=reliability-lost-${edited ? 'editor' : 'direct'}`);
    let requests = 0;
    let releaseResponse = () => {};
    const responseGate = edited ? new Promise((resolve) => { releaseResponse = resolve; }) : Promise.resolve();
    await page.route('**/api/v1/chat/ai/actions/*/confirm', async route => {
      requests += 1;
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      expect((await response.json()).status).toBe('confirmed');
      await responseGate;
      await route.abort('failed');
    });
    const card = page.getByTestId('chat-ai-action-card');
    if (edited) {
      await card.getByRole('button', { name: 'Изменить', exact: true }).click();
      await page.getByRole('dialog', { name: 'Редактировать письмо', exact: true }).getByRole('button', { name: 'Отправить', exact: true }).click();
      try {
        await expect(page.getByRole('dialog', { name: 'Редактировать письмо', exact: true }).getByLabel('Текст', { exact: true })).toBeDisabled();
      } finally { releaseResponse(); }
      await expect(page.getByRole('dialog', { name: 'Редактировать письмо', exact: true })).toHaveCount(0);
    } else {
      await card.getByRole('button', { name: 'Подтвердить и отправить', exact: true }).click();
    }
    await expect(card.getByText('Письмо отправлено', { exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Подтвердить и отправить', exact: true })).toHaveCount(0);
    expect(requests).toBe(1);
  });
}

test('shared assistant history: Desktop to web and back', async ({ page, browser }, testInfo) => {
  test.skip(process.env.E2E_AI_HISTORY !== '1' || process.env.E2E_FILES_WORKER !== '1',
    'requires the shared-history fixture and the local My Files worker');
  const shareRequests = [];
  const grantRequests = [];
  const uploadPosts = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/documents/share')) shareRequests.push(path);
    if (path.includes('/assistant/grant')) grantRequests.push(path);
    if (req.method() === 'POST' && path.endsWith('/my-files/upload-sessions')) uploadPosts.push(path);
  });
  await openDesktopCard(page, null, true);

  // The shared surface is the corporate conversation itself: the seeded waiting card
  // and the composer, never an OpenCode frame or a grant roundtrip.
  const subject = 'HUB-HISTORY';
  const cardText = page.getByTestId('chat-ai-action-card');
  await expect(cardText.filter({ hasText: subject })).toBeVisible();
  await expect(cardText.filter({ hasText: subject })).toContainText('Выберите документ из общего чата');
  await expect(page.locator('iframe[title="HUB Assistant"]')).toHaveCount(0);
  await expect(page.getByTestId('chat-composer-textarea')).toBeVisible();
  await expect(page.getByTestId('chat-composer-textarea')).toHaveAttribute('aria-placeholder', /Спросите ассистента/);
  expect(grantRequests).toEqual([]);

  // Explicit local mode is a direct compatibility deep link now: no mode chooser exists.
  await page.goto('/ai-agent?mode=local');
  const frame = page.locator('iframe[title="HUB Assistant"]');
  await frame.waitFor({ state: 'visible', timeout: 45000 });
  const token = new URL(await frame.getAttribute('src')).searchParams.get('hubBridgeToken');
  expect(token).toBeTruthy();

  // Two equally sized revisions of one document arrive as native save receipts; the
  // legacy picker flow supplies the bytes because the fake host has no receipt files.
  const revisions = await Promise.all([1, 2].map((v) => readFile(join(state, `revision-${v}.docx`))));
  expect(revisions[0].length).toBe(revisions[1].length);
  const digests = revisions.map((bytes) => digest(bytes));
  expect(digests[0]).not.toBe(digests[1]);
  const sessionId = `ses_${'m'.repeat(26)}`;
  for (const [index, bytes] of revisions.entries()) {
    await page.evaluate(([data]) => window.emitSaved(data), [{
      version: 1, type: 'opencode.documentSaved', instanceId: token, sessionId,
      messageId: `msg_rev${index + 1}`, toolId: 'docs', fileName: 'report.docx',
      size: bytes.length, sha256: digests[index],
    }]);
  }
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const rows = digests.map((hex) => page.getByRole('group', { name: new RegExp(`SHA-256: ${hex.slice(0, 12)}`) }));
  await expect(rows[0]).toBeVisible();
  await expect(rows[1]).toBeVisible();

  // Wrong bytes for the second revision are a mismatch, never an upload.
  await rows[1].locator('input[type="file"]').setInputFiles({ name: 'report.docx', mimeType: docxMime, buffer: revisions[0] });
  const uploadsBefore = uploadPosts.length;
  await rows[1].getByRole('button', { name: /Сохранить в Мои файлы/ }).click();
  await expect(rows[1]).toContainText('не совпадает');
  expect(uploadPosts).toHaveLength(uploadsBefore);
  await rows[1].locator('input[type="file"]').setInputFiles({ name: 'report.docx', mimeType: docxMime, buffer: revisions[1] });

  // Both correct copies go to My Files through the real upload API.
  await rows[0].locator('input[type="file"]').setInputFiles({ name: 'report.docx', mimeType: docxMime, buffer: revisions[0] });
  await rows[0].getByRole('button', { name: /Сохранить в Мои файлы/ }).click();
  await rows[1].getByRole('button', { name: /Сохранить в Мои файлы/ }).click();
  await expect.poll(async () => {
    const listing = await (await page.request.get('/api/v1/my-files')).json();
    return (listing.items || []).filter((item) => item.original_file_name === 'report.docx' && item.status === 'ready').length;
  }, { timeout: 30000 }).toBe(2);

  // Publishing is never implicit: a synthetic click is ignored and no share request
  // exists before the deliberate trusted click on each row.
  for (const row of rows) {
    const share = row.getByRole('button', { name: /Добавить в общий чат/ });
    await share.waitFor({ state: 'visible' });
    await share.evaluate((element) => element.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  }
  await page.waitForTimeout(500);
  expect(shareRequests).toEqual([]);
  for (const row of rows) {
    await row.getByRole('button', { name: /Добавить в общий чат/ }).click();
    await expect(row).toContainText('Документ добавлен в общий чат.');
  }
  expect(shareRequests).toHaveLength(2);
  const mailLog = async () => JSON.parse(await readFile(join(state, 'mail-sends.json'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  }));
  expect((await mailLog()).filter((item) => item.subject === subject)).toEqual([]);

  // The same waiting card in an independent narrow web session: no local mode here.
  const web = await browser.newContext({ viewport: { width: 320, height: 800 } });
  try {
    const other = await web.newPage();
    await login(other);
    await other.goto('/ai-agent');
    await expect(other.getByRole('button', { name: 'Локальные инструменты', exact: true })).toHaveCount(0);
    const waiting = other.getByTestId('chat-ai-action-card').filter({ hasText: subject });
    await expect(waiting).toBeVisible();

    // The picker opens with nothing selected and a disabled submit.
    await waiting.getByRole('button', { name: 'Выбрать из истории' }).click();
    const dialog = other.getByRole('dialog');
    await expect(dialog).toContainText('Документы общего чата');
    const attach = dialog.getByRole('button', { name: 'Прикрепить' });
    await expect(attach).toBeDisabled();
    expect(await dialog.getByRole('checkbox', { checked: true }).count()).toBe(0);
    await expect(dialog).toContainText('актуальная версия');
    await expect(dialog).toContainText('предыдущая версия');

    // Attaching the previous revision produces a new card pinned to exactly its digest.
    await dialog.getByText(/предыдущая версия/).locator('xpath=ancestor::label[1]').locator('input').click();
    await expect(attach).toBeEnabled();
    await attach.click();
    const pinnedOld = other.getByTestId('chat-ai-action-card')
      .filter({ hasText: subject }).filter({ hasText: digests[0].slice(0, 12) });
    await expect(pinnedOld).toBeVisible();
    await expect(pinnedOld).not.toContainText(digests[1].slice(0, 12));

    // Replacing with the latest revision supersedes it again with the new digest.
    await pinnedOld.getByRole('button', { name: 'Заменить вложения' }).click();
    const replace = other.getByRole('dialog');
    await replace.getByText(/актуальная версия/).locator('xpath=ancestor::label[1]').locator('input').click();
    await replace.getByRole('button', { name: 'Прикрепить' }).click();
    const pinnedNew = other.getByTestId('chat-ai-action-card')
      .filter({ hasText: subject }).filter({ hasText: digests[1].slice(0, 12) });
    await expect(pinnedNew).toBeVisible();

    // The pinned download is byte-identical, the card fits the narrow viewport and the
    // editor keeps the digest visible without offering attachment changes.
    const [download] = await Promise.all([
      other.waitForEvent('download'),
      pinnedNew.getByRole('button', { name: /Скачать/ }).click(),
    ]);
    const downloaded = join(testInfo.outputPath('downloaded-report.docx'));
    await download.saveAs(downloaded);
    expect((await readFile(downloaded)).equals(revisions[1])).toBe(true);
    const box = await pinnedNew.boundingBox();
    expect(box.width).toBeLessThanOrEqual(320);
    await pinnedNew.getByRole('button', { name: 'Изменить' }).click();
    const editor = other.getByRole('dialog');
    await expect(editor).toContainText(digests[1].slice(0, 12));
    await expect(editor.getByRole('checkbox')).toHaveCount(0);
    await editor.getByRole('button', { name: 'Отмена' }).click();

    // Nothing left the outbox so far, and the Desktop shared surface agrees.
    expect((await mailLog()).filter((item) => item.subject === subject)).toEqual([]);
    await page.getByRole('button', { name: 'Вернуться к переписке', exact: true }).focus();
    await page.keyboard.press('Enter');
    const desktopCard = page.getByTestId('chat-ai-action-card')
      .filter({ hasText: subject }).filter({ hasText: digests[1].slice(0, 12) });
    await expect(desktopCard).toBeVisible();

    // Confirmation happens in the web session only; exactly one delivery with the
    // latest bytes reaches the fake sink.
    await page.evaluate(() => {
      window.addEventListener('chat-ws-message-updated', ({ detail }) => {
        const card = detail?.payload?.action_card;
        if (card?.status === 'confirmed') window.__confirmedHistoryCard = card.id;
      });
    });
    const confirmResponse = other.waitForResponse((response) => response.request().method() === 'POST'
      && /\/ai\/actions\/[^/]+\/confirm$/.test(new URL(response.url()).pathname));
    await pinnedNew.getByRole('button', { name: 'Подтвердить и отправить' }).click();
    const confirmed = await (await confirmResponse).json();
    expect(confirmed.status).toBe('confirmed');
    await expect.poll(() => page.evaluate(() => window.__confirmedHistoryCard), { timeout: 7000 }).toBe(confirmed.id);
    await expect(pinnedNew).toContainText('Письмо отправлено');
    const sent = (await mailLog()).map((item, i) => ({ ...item, index: i + 1 })).filter((item) => item.subject === subject);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ['history@example.test'], attachment: 'report.docx' });
    expect((await readFile(join(state, `attachment-${sent[0].index}.bin`))).equals(revisions[1])).toBe(true);
    // Realtime, not reload: the open Desktop session reflects the confirmation live.
    await expect(desktopCard).toContainText('Письмо отправлено', { timeout: 15000 });
    await page.reload();
    await expect(page.getByTestId('chat-ai-action-card').filter({ hasText: subject }).filter({ hasText: digests[1].slice(0, 12) })).toContainText('Письмо отправлено');
    await page.screenshot({ path: testInfo.outputPath('shared-history-confirmed.png') });
  } finally {
    await web.close();
  }
});

test('Desktop local history migrates through the paperclip with preview and no implicit upload', async ({ page }) => {
  test.skip(process.env.E2E_AI_HISTORY !== '1' || process.env.E2E_FILES_WORKER !== '1',
    'requires the shared-history fixture and the local My Files worker');
  const writes = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (!['POST', 'PUT', 'PATCH'].includes(req.method())) return;
    if (path.endsWith('/my-files/upload-sessions') || /\/chat\/conversations\/[^/]+\/(?:upload-sessions|messages)(?:\/files)?$/.test(path)
      || path.includes('/chat/upload-sessions/')) writes.push(`${req.method()} ${path}`);
  });
  const fixture = archiveFixture();
  await openDesktopCard(page, null, true, fixture);

  // The shared thread itself: a composer, never an OpenCode frame.
  await expect(page.getByTestId('chat-composer-textarea')).toBeVisible();
  await expect(page.locator('iframe[title="HUB Assistant"]')).toHaveCount(0);
  // The write baseline is pinned before the archive is ever opened: nothing about the
  // dialog lifecycle — open, preview, failed or successful preparation, cancel — may
  // produce a single byte of server traffic on its own.
  const baseline = writes.length;

  // Keyboard open through the paperclip menu.
  await page.getByTestId('chat-composer-menu-button').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'История на этом компьютере' }).click();
  const dialog = page.getByRole('dialog', { name: 'История на этом компьютере' });
  await expect(dialog).toBeVisible();

  // Two archived sessions are listed; nothing was sent anywhere to open them.
  await expect(dialog.getByText('Приказ о командировке')).toBeVisible({ timeout: 20000 });
  await expect(dialog.getByText('Второй диалог')).toBeVisible();
  expect(writes).toHaveLength(baseline);
  await dialog.getByText('Приказ о командировке').click();

  // The preview shows plain visible text only: no tool names, no session ids, no payloads.
  await expect(dialog.getByText('Создай приказ о командировке Иванова')).toBeVisible();
  await expect(dialog.getByText('Готово: приказ сохранён в файле.')).toBeVisible();
  expect(await dialog.getByText(/docs_create_docx/).count()).toBe(0);
  expect(await dialog.getByText(/ses_[A-Za-z0-9]/).count()).toBe(0);
  await expect(page.locator('iframe[title="HUB Assistant"]')).toHaveCount(0);

  // A document attempt whose native receipt digest mismatches the artifact fails in
  // place: no copy is ever read back and nothing uploads anywhere.
  await dialog.getByRole('button', { name: 'Сохранить копию и прикрепить' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible({ timeout: 15000 });
  expect((await page.evaluate(() => window.hostPosts)).filter((message) => message.type === 'opencode.readSaved')).toEqual([]);
  expect(writes).toHaveLength(baseline);

  // The text flow still works after that failure: keyboard-select one of the two entries.
  const checkboxes = dialog.getByRole('checkbox');
  expect(await checkboxes.count()).toBe(2);
  await checkboxes.first().focus();
  await page.keyboard.press('Space');
  await expect(checkboxes.first()).toBeChecked();
  const attach = dialog.getByRole('button', { name: 'Прикрепить к сообщению' });
  await expect(attach).toBeEnabled();
  await attach.click();

  // The selection lands in the ordinary send confirmation as a markdown file; until the
  // user confirms there is no server file upload and no chat message.
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('История HUB.md', { exact: true }).first()).toBeVisible({ timeout: 10000 });
  expect(writes).toHaveLength(baseline);

  // Cancelling the confirmation keeps the original conversation exactly as it was.
  // The shared thread may carry further HUB-HISTORY cards from the sibling test that
  // ran before in the same suite, so the assertion pins the first one only.
  await page.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(page.getByTestId('chat-ai-action-card').filter({ hasText: 'HUB-HISTORY' }).first()).toBeVisible();
  await expect(page.getByText('История HUB.md', { exact: true })).toHaveCount(0);
  expect(writes).toHaveLength(baseline);

  // No prompt ever reached the local runtime, and the first archive binding was revoked exactly once.
  const posts = () => page.evaluate(() => window.hostPosts);
  expect((await posts()).filter((message) => message.type === 'opencode.apiRequest' && /\/prompt$/.test(message.path || ''))).toEqual([]);
  expect((await posts()).filter((message) => message.type === 'opencode.revoke')).toHaveLength(1);

  // Losing the stored account mid-preview is terminal for the archive: the dialog is
  // gone, no attach can land afterwards and nothing is posted anywhere. This browser
  // context is disposable, so evicting the storage key here is safe.
  await page.getByTestId('chat-composer-menu-button').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'История на этом компьютере' }).click();
  const reopened = page.getByRole('dialog', { name: 'История на этом компьютере' });
  await expect(reopened.getByText('Приказ о командировке')).toBeVisible({ timeout: 20000 });
  await reopened.getByText('Приказ о командировке').click();
  await expect(reopened.getByText('Создай приказ о командировке Иванова')).toBeVisible();
  const reselect = reopened.getByRole('checkbox');
  await reselect.first().focus();
  await page.keyboard.press('Space');
  await expect(reselect.first()).toBeChecked();
  await page.evaluate(() => {
    localStorage.removeItem('user');
    window.dispatchEvent(new StorageEvent('storage', { key: 'user', newValue: null }));
  });
  await expect(reopened).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Прикрепить к сообщению' })).toHaveCount(0);
  await expect(page.getByText('История HUB.md', { exact: true })).toHaveCount(0);
  expect(writes).toHaveLength(baseline);
  expect((await posts()).filter((message) => message.type === 'opencode.apiRequest' && /\/prompt$/.test(message.path || ''))).toEqual([]);
  // Both archive openings were revoked exactly once each; the force-closed one counts too.
  expect((await posts()).filter((message) => message.type === 'opencode.revoke')).toHaveLength(2);
});
