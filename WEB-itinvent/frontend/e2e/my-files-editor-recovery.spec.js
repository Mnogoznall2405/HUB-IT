import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

const fixture = '/e2e/fixtures/my-files-editor-recovery-harness.html';
const sdkPath = fileURLToPath(new URL('./fixtures/my-files-office-sdk.fixture.js', import.meta.url));
const frameOf = (page) => page.frameLocator('iframe[title="Документ для проверки восстановления"]');
const contentsOf = (page) => frameOf(page).getByRole('textbox', { name: 'Содержимое документа' });
const configFor = (key, user = 1) => ({
  role: 'edit', public_path: '/e2e/fixtures/office-sdk',
  config: {
    documentType: 'word', document: { key, fileType: 'docx', title: 'План.docx', url: '/fixture.docx', permissions: { edit: true } },
    editorConfig: { user: { id: String(user), name: `editor-${user}` }, mode: 'edit', customization: { autosave: true, forcesave: false, zoom: 70 } },
    token: `test-only-${key}-${user}`,
  },
});

async function openEditor(page, state = {}, waitForDocument = true) {
  state.calls = 0;
  state.key ||= 'version-one';
  state.user ||= 1;
  await page.route('**/e2e/fixtures/office-sdk/web-apps/apps/api/documents/api.js', (route) => route.fulfill({
    ...(state.sdkSource ? { body: state.sdkSource } : { path: sdkPath }), contentType: 'text/javascript',
  }));
  await page.route('**/my-files/recovery-file/office/config*', async (route) => {
    state.calls += 1;
    if (state.handler) return state.handler(route, state);
    if (state.status) return route.fulfill({ status: state.status, json: { detail: 'Доступ изменён' } });
    return route.fulfill({ json: configFor(state.key, state.user) });
  });
  await page.goto(fixture + (state.dialog ? '?dialog=1' : ''));
  if (waitForDocument) await expect(contentsOf(page)).toBeVisible();
  return state;
}

test('a brief network outage keeps the same editor and local text', async ({ page, context }) => {
  const state = await openEditor(page);
  await contentsOf(page).fill('Важные неотправленные правки');
  const instance = await page.locator('iframe').getAttribute('data-editor-instance');
  await context.setOffline(true);
  await expect(page.getByTestId('my-files-office-recovery')).toContainText('Связь с сервером редактора потеряна');
  await expect(contentsOf(page)).toHaveText('Важные неотправленные правки');
  await context.setOffline(false);
  await expect(page.getByTestId('my-files-office-recovery')).toHaveCount(0);
  await expect(page.locator('iframe')).toHaveAttribute('data-editor-instance', instance);
  await expect(contentsOf(page)).toHaveText('Важные неотправленные правки');
  expect(state.calls).toBe(1);
  await frameOf(page).getByRole('button', { name: 'Отправить правки' }).click();
  await expect(page.getByTestId('my-files-office-save-state')).toContainText('Синхронизировано');
  await expect(page.getByText('Сохранено в HUB', { exact: true })).toHaveCount(0);
});

test('a prolonged disconnect blocks the live iframe but keeps the selected text copyable by keyboard', async ({ page }) => {
  await openEditor(page);
  const editor = contentsOf(page);
  await editor.fill('Локальные правки');
  await editor.press('Control+a');
  await page.clock.install();
  await editor.evaluate(() => window.reportConnection('disconnected'));
  await expect(page.getByTestId('my-files-office-save-state')).toContainText('Нет связи с редактором');
  await page.clock.runFor(6000);

  const copy = page.getByRole('button', { name: 'Показать выделенный текст' });
  await expect(copy).toBeFocused();
  await page.keyboard.press('Enter');
  const selectedText = page.getByRole('textbox', { name: 'Выделенный текст документа' });
  await expect(selectedText).toBeFocused();
  await expect(selectedText).toHaveValue('Локальные правки');
  await expect(selectedText).toHaveAttribute('readonly', '');
  await editor.evaluate(element => element.focus());
  await expect(selectedText).toBeFocused();
  await page.keyboard.type('not-an-edit');
  await expect(selectedText).toHaveValue('Локальные правки');
  await expect(editor).toHaveText('Локальные правки');

  await page.keyboard.press('Shift+Tab');
  await expect(page.getByTestId('my-files-office-shield-reopen')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Переоткрыть документ?' })).toBeVisible();
  await page.getByRole('button', { name: 'Продолжить работу' }).click();
  await expect(editor).toHaveText('Локальные правки');
  await expect(copy).toBeVisible();
});

test('a fatal SDK error during the input shield still lets the user salvage selected text', async ({ page }) => {
  await openEditor(page);
  const editor = contentsOf(page);
  await editor.fill('Правки до разрыва');
  await editor.press('Control+a');
  const instance = await page.locator('iframe').getAttribute('data-editor-instance');
  await page.clock.install();
  await editor.evaluate(() => window.reportConnection('disconnected'));
  await expect(page.getByTestId('my-files-office-save-state')).toContainText('Нет связи с редактором');
  await page.clock.runFor(6000);

  const copy = page.getByRole('button', { name: 'Показать выделенный текст' });
  await expect(copy).toBeFocused();
  await editor.evaluate(() => document.querySelector('#failure').dispatchEvent(new Event('click')));
  await expect(page.getByText(/Не удалось продолжить работу/)).toBeVisible();
  await expect(copy).toBeFocused();
  await page.keyboard.press('Enter');
  const savedText = page.getByRole('textbox', { name: 'Выделенный текст документа' });
  await expect(savedText).toBeFocused();
  await expect(savedText).toHaveValue('Правки до разрыва');
  await page.keyboard.type('not-an-edit');
  await expect(savedText).toHaveValue('Правки до разрыва');
  await expect(editor).toHaveText('Правки до разрыва');
  await expect(page.locator('iframe')).toHaveAttribute('data-editor-instance', instance);
});

test('sync and coeditor chips stay in a top status strip outside the editor frame', async ({ page }) => {
  await page.route('**/my-files/recovery-file/office/presence*', (route) => route.fulfill({
    json: { others: ['Мария Соавтор'], others_count: 1 },
  }));
  const state = {
    handler: (route) => {
      const response = configFor('version-one');
      response.config.documentType = 'cell';
      response.config.document.fileType = 'xlsx';
      return route.fulfill({ json: response });
    },
  };
  await openEditor(page, state);
  const strip = page.getByTestId('my-files-office-status-strip');
  await expect(strip).toBeVisible();
  await expect(page.getByTestId('my-files-office-coeditors')).toContainText('фильтры общие');
  await contentsOf(page).fill('Правка для синхронизации');
  await frameOf(page).getByRole('button', { name: 'Отправить правки' }).click();
  await expect(page.getByTestId('my-files-office-save-state')).toContainText('Синхронизировано');

  const stripBox = await strip.boundingBox();
  const frameBox = await page.locator('iframe').boundingBox();
  const coeditorsBox = await page.getByTestId('my-files-office-coeditors').boundingBox();
  expect(stripBox).not.toBeNull();
  expect(frameBox).not.toBeNull();
  expect(coeditorsBox).not.toBeNull();
  expect(stripBox.y).toBeGreaterThanOrEqual(0);
  expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(frameBox.y + 1);
  expect(coeditorsBox.y).toBeGreaterThanOrEqual(stripBox.y);
  expect(coeditorsBox.y + coeditorsBox.height).toBeLessThanOrEqual(stripBox.y + stripBox.height + 1);
});

test('opening resets a saved OnlyOffice zoom so the server default 70 applies', async ({ page }) => {
  const zoomKeys = ['de-settings-zoom', 'sse-settings-zoom', 'pe-settings-zoom', 'pdfe-settings-zoom'];
  await page.addInitScript((keys) => {
    if (window === window.top) keys.forEach((key) => localStorage.setItem(key, '150'));
  }, zoomKeys);
  await openEditor(page);
  expect(await page.evaluate((keys) => keys.map((key) => localStorage.getItem(key)), zoomKeys)).toEqual([null, null, null, null]);
});

test('a refresh after reconnect retries HUB and updates the version without replacing the iframe', async ({ page }) => {
  const state = await openEditor(page);
  await contentsOf(page).fill('Отправленный текст');
  await frameOf(page).getByRole('button', { name: 'Отправить правки' }).click();
  const instance = await page.locator('iframe').getAttribute('data-editor-instance');
  await page.clock.install();
  state.key = 'version-two';
  state.handler = async (route) => {
    if (state.calls === 2) return route.fulfill({ status: 503, json: { detail: 'Временно недоступно' } });
    if (state.calls === 3) return route.fulfill({ json: configFor('version-one') });
    return route.fulfill({ json: configFor(state.key) });
  };
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию' }).click();
  await expect.poll(() => state.calls).toBe(2);
  await expect(page.getByText(/Повторим автоматически/)).toBeVisible();
  await page.clock.runFor(6000);
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('version-two');
  await expect(page.locator('iframe')).toHaveAttribute('data-editor-instance', instance);
  await expect(contentsOf(page)).toHaveText('Отправленный текст');
  await expect(page.getByText('Загружаем документ', { exact: true })).toHaveCount(0);
  expect(state.calls).toBe(4);
});

test('a requested refresh waits for unsent changes instead of discarding them', async ({ page }) => {
  const state = await openEditor(page);
  await contentsOf(page).fill('Правки нельзя потерять');
  state.key = 'version-two';
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию' }).click();
  await expect(page.getByText(/Есть неотправленные изменения/)).toBeVisible();
  expect(state.calls).toBe(1);
  await expect(contentsOf(page)).toHaveText('Правки нельзя потерять');
  await frameOf(page).getByRole('button', { name: 'Отправить правки' }).click();
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('version-two');
  await expect(contentsOf(page)).toHaveText('Правки нельзя потерять');
});

test('access revoked in HUB stops automatic recovery and makes the existing document read-only', async ({ page }) => {
  const state = await openEditor(page);
  await page.clock.install();
  state.status = 403;
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию' }).click();
  await expect(page.getByText(/Доступ к документу изменён/)).toBeVisible();
  await expect(contentsOf(page)).toHaveAttribute('contenteditable', 'false');
  await page.clock.runFor(60000);
  expect(state.calls).toBe(2);
});

for (const nextKey of ['version-one', 'version-two']) {
test(`a downgrade to viewing is applied safely with key ${nextKey}`, async ({ page }) => {
  const state = await openEditor(page);
  await page.clock.install();
  state.handler = (route) => {
    const response = configFor(nextKey);
    response.role = 'view';
    response.config.editorConfig.mode = 'view';
    response.config.document.permissions = { edit: false, comment: false };
    return route.fulfill({ json: response });
  };
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию' }).click();
  await expect(page.getByText(/Права редактирования изменились/)).toBeVisible();
  await expect(contentsOf(page)).toHaveAttribute('contenteditable', 'false');
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('version-one');
  await page.clock.runFor(60000);
  expect(state.calls).toBe(2);
});
}

test('an incomplete refreshed config stops recovery without replacing the document', async ({ page }) => {
  const state = await openEditor(page);
  await page.clock.install();
  state.handler = (route) => {
    const response = configFor('version-two');
    delete response.config.token;
    return route.fulfill({ json: response });
  };
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию' }).click();
  await expect(page.getByText(/HUB не передал полную конфигурацию/)).toBeVisible();
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('version-one');
  await page.clock.runFor(60000);
  expect(state.calls).toBe(2);
});

test('a late refresh from the previous account cannot replace the next account document', async ({ page }) => {
  const state = await openEditor(page);
  let release;
  state.handler = async (route) => {
    if (state.calls === 2) {
      await new Promise((resolve) => { release = resolve; });
      await route.fulfill({ json: configFor('previous-account-version', 1) }).catch(() => {});
      return;
    }
    return route.fulfill({ json: configFor('account-two-version', 2) });
  };
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию' }).click();
  await expect.poll(() => state.calls).toBe(2);
  await page.getByRole('button', { name: 'Сменить пользователя' }).click();
  await expect(frameOf(page).getByLabel('Пользователь документа')).toHaveText('2');
  release();
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('account-two-version');
});

test('closing through HUB checks unsent edits in the editor before removing it', async ({ page }) => {
  await openEditor(page);
  await contentsOf(page).fill('Ещё не отправлено');
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('button', { name: 'Закрыть редактор', exact: true }).click();
  await expect(contentsOf(page)).toHaveText('Ещё не отправлено');
  await expect(page.getByText('Редактор закрыт', { exact: true })).toHaveCount(0);
  await frameOf(page).getByRole('button', { name: 'Отправить правки' }).click();
  await page.getByRole('button', { name: 'Закрыть редактор', exact: true }).click();
  await expect(page.getByText('Редактор закрыт', { exact: true })).toBeVisible();
});

test('fatal editor errors do not silently reload or discard local text', async ({ page }) => {
  const state = await openEditor(page);
  await contentsOf(page).fill('Правки перед ошибкой');
  await frameOf(page).getByRole('button', { name: 'Ошибка редактора' }).click();
  await expect(page.getByText(/Не удалось продолжить работу/)).toBeVisible();
  await page.getByRole('button', { name: 'Переоткрыть документ' }).click();
  await expect(page.getByRole('dialog', { name: 'Переоткрыть документ?' })).toBeVisible();
  await page.getByRole('button', { name: 'Продолжить работу' }).click();
  await expect(contentsOf(page)).toHaveText('Правки перед ошибкой');
  expect(state.calls).toBe(1);
});

test('an unavailable HUB retries before opening exactly one working document', async ({ page }) => {
  const state = {
    handler: (route, current) => current.calls === 1
      ? route.fulfill({ status: 503, json: { detail: 'Временно недоступно' } })
      : route.fulfill({ json: configFor('version-one') }),
  };
  await openEditor(page, state);
  await contentsOf(page).fill('Документ открыт после повтора');
  await expect(page.locator('iframe')).toHaveCount(1);
  await expect(page.locator('iframe')).toHaveAttribute('data-editor-instance', '1');
  expect(state.calls).toBe(2);
});

test('duplicate refresh requests and editing during a config request cannot discard new input', async ({ page }) => {
  const state = await openEditor(page);
  let release;
  state.handler = async (route) => {
    if (state.calls === 2) await new Promise((resolve) => { release = resolve; });
    return route.fulfill({ json: configFor('version-two') });
  };
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию' }).click();
  await expect.poll(() => state.calls).toBe(2);
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию' }).click();
  await contentsOf(page).fill('Новая правка во время запроса');
  release();
  await expect(page.getByText(/Есть неотправленные изменения/)).toBeVisible();
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('version-one');
  expect(state.calls).toBe(2);
  await frameOf(page).getByRole('button', { name: 'Отправить правки' }).click();
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('version-two');
  await expect(contentsOf(page)).toHaveText('Новая правка во время запроса');
});

test('the browser warns before leaving a page with unsent document changes', async ({ page }) => {
  await openEditor(page);
  await contentsOf(page).fill('Не уходить без предупреждения');
  await contentsOf(page).click();
  const prompt = page.waitForEvent('dialog');
  const navigation = page.goto('about:blank').catch(() => {});
  const dialog = await prompt;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  await navigation;
  await expect(contentsOf(page)).toHaveText('Не уходить без предупреждения');
});

test('an initial config belonging to another account is never opened', async ({ page }) => {
  const state = await openEditor(page, { user: 2 }, false);
  await expect(page.getByText(/Учётная запись изменилась/)).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  expect(state.calls).toBe(1);
});

test('a fatal SDK error fences an already pending version refresh', async ({ page }) => {
  const state = await openEditor(page);
  let release;
  state.handler = async (route) => {
    await new Promise((resolve) => { release = resolve; });
    return route.fulfill({ json: configFor('version-two') });
  };
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию' }).click();
  await expect.poll(() => state.calls).toBe(2);
  await frameOf(page).getByRole('button', { name: 'Ошибка редактора' }).click();
  await expect(page.getByText(/Не удалось продолжить работу/)).toBeVisible();
  release();
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('version-one');
  await expect(page.getByText(/Не удалось продолжить работу/)).toBeVisible();
});

async function sdkWithRefreshFailure(mode) {
  return `${await readFile(sdkPath, 'utf8')}
    (() => {
      const BaseEditor = window.DocsAPI.DocEditor;
      window.DocsAPI.DocEditor = function (hostId, config) {
        const editor = new BaseEditor(hostId, config);
        const refresh = editor.refreshFile.bind(editor);
        let attempts = 0;
        editor.refreshFile = next => {
          attempts++;
          if (${JSON.stringify(mode)} === 'throw-once' && attempts === 1) throw new Error('Transient SDK refresh failure');
          if (${JSON.stringify(mode)} === 'fatal') { config.events.onError({ data: { errorCode: -1 } }); return; }
          return refresh(next);
        };
        return editor;
      };
    })();`;
}

test('a failed SDK refresh retries the same HUB version without replacing the document', async ({ page }) => {
  const state = await openEditor(page, { sdkSource: await sdkWithRefreshFailure('throw-once') });
  const instance = await page.locator('iframe').getAttribute('data-editor-instance');
  await contentsOf(page).fill('Переданные правки перед восстановлением');
  await frameOf(page).getByRole('button', { name: 'Отправить правки', exact: true }).click();
  state.key = 'version-two';
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию', exact: true }).click();
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('version-two', { timeout: 10000 });
  await expect(contentsOf(page)).toHaveText('Переданные правки перед восстановлением');
  await expect(page.locator('iframe')).toHaveAttribute('data-editor-instance', instance);
  await expect(page.getByTestId('my-files-office-save-state')).toContainText('Синхронизация не подтверждена');
  await contentsOf(page).fill('Правка в восстановленном сеансе');
  await frameOf(page).getByRole('button', { name: 'Отправить правки' }).click();
  await expect(page.getByTestId('my-files-office-save-state')).toContainText('Синхронизировано');
  await expect(page.getByTestId('my-files-office-recovery')).toHaveCount(0);
  expect(state.calls).toBe(3);
});

test('a synchronous fatal SDK error during refresh cannot report a ready document', async ({ page }) => {
  const state = await openEditor(page, { sdkSource: await sdkWithRefreshFailure('fatal') });
  const instance = await page.locator('iframe').getAttribute('data-editor-instance');
  await contentsOf(page).fill('Текст перед ошибкой обновления');
  await frameOf(page).getByRole('button', { name: 'Отправить правки', exact: true }).click();
  state.key = 'version-two';
  await frameOf(page).getByRole('button', { name: 'Запросить новую версию', exact: true }).click();
  await expect(page.getByText(/Не удалось продолжить работу в редакторе/)).toBeVisible();
  await expect(frameOf(page).getByLabel('Ключ документа')).toHaveText('version-one');
  await expect(contentsOf(page)).toHaveText('Текст перед ошибкой обновления');
  await expect(page.locator('iframe')).toHaveAttribute('data-editor-instance', instance);
  await expect(page.getByRole('button', { name: 'Переоткрыть документ', exact: true })).toBeVisible();
  expect(state.calls).toBe(2);
});

test('Escape in the fallback dialog also asks the editor before dropping unsent changes', async ({ page }) => {
  await openEditor(page, { dialog: true });
  await contentsOf(page).fill('Правки внутри диалога');
  await page.getByText('План.docx', { exact: true }).click();
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.keyboard.press('Escape');
  await expect(contentsOf(page)).toHaveText('Правки внутри диалога');
  await frameOf(page).getByRole('button', { name: 'Отправить правки' }).click();
  await page.getByText('План.docx', { exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Редактор закрыт', { exact: true })).toBeVisible();
});
