import { test, expect } from '@playwright/test';
import XLSX from 'xlsx-js-style';

// Public-link inventory (DRIVE-1214): direct links on managed-library folders,
// the unified «Публичные ссылки» dialog, sidebar resizer and mobile drawer —
// through the real UI. Writes data — local stack only (E2E_LOCAL=1 seeds
// throwaway SQLite users; nothing external is touched). Every run uses a fresh
// E2E_STATE_NAME, so fixed seed names cannot collide.

const USERNAME = process.env.E2E_USERNAME;
const PASSWORD = process.env.E2E_PASSWORD;

test.skip(!(USERNAME && PASSWORD), 'E2E_USERNAME/E2E_PASSWORD not set');
test.skip(process.env.E2E_LOCAL !== '1', 'Local fixtures only');

async function login(page, username = USERNAME, password = PASSWORD) {
  await page.goto('/login');
  const form = page.getByTestId('password-auth-form');
  await form.locator('input[name="username"]').fill(username);
  await form.locator('input[name="password"]').fill(password);
  await form.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30_000 });
  await expect(page.getByTestId('main-layout-content')).toBeVisible({ timeout: 30_000 });
}

const API = '/api/v1/my-files';

async function post(page, path, data) {
  const response = await page.request.post(API + path, { data });
  if (!response.ok()) throw new Error(`${path} status ${response.status()}`);
  return response.json();
}

test('managed library links, errors and one current folder', async ({ page }, testInfo) => {
  await login(page);
  await page.emulateMedia({ colorScheme: 'dark' });

  const api = API;
  // Unrelated fixtures may exist on a shared stack: only assert the empty
  // inventory UI when this actor genuinely started with no links.
  const before = await page.request.get(`${api}/public-links`);
  expect(before.ok()).toBeTruthy();
  const initiallyEmpty = (await before.json()).length === 0;
  const lib = await post(page, '/libraries', { name: 'Демо', quota_bytes: 0 });
  const other = await post(page, '/libraries', { name: 'ПРОЕКТЫ', quota_bytes: 0 });
  const folder = (name, parent_id = null, library_id = lib.id) => post(page, '/folders', { name, parent_id, library_id });
  const a = await folder('Демо-стенд');
  await folder('Вложенная', a.id);
  await folder('Kaspersky 10.03.2026');
  const b = await folder('Планы на квартал', null, other.id);
  await post(page, `/folders/${b.id}/share`, {});
  const isTarget = (link) => link.kind === 'folder' && link.sources[0]?.id === b.id;

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/my-files?library=${lib.id}&folder=${a.id}`);
  const nav = page.getByTestId('my-files-libraries');
  const breadcrumbs = page.getByTestId('my-files-breadcrumbs');
  await expect(page.getByTestId(`my-files-tree-folder-${a.id}`)).toBeVisible();
  // Exactly one current entry in the library nav: the open folder, not the library row.
  await expect(nav.locator('[aria-current=page]')).toHaveText(['Демо-стенд']);

  const resize = page.getByRole('separator', { name: 'Ширина панели файлов' });
  await resize.press('ArrowRight');
  await expect(resize).toHaveAttribute('aria-valuenow', '272');
  // Move focus off the resizer so the screenshot shows the resting state.
  await page.getByText('Мои файлы', { exact: true }).first().click();
  const desktopShot = testInfo.outputPath('desktop.png');
  await page.screenshot({ path: desktopShot });

  await page.getByTestId(`my-files-library-${other.id}`).click();
  await expect(page.getByTestId(`my-files-folder-${b.id}`)).toBeVisible();
  await expect(nav.locator('[aria-current=page]')).toHaveText(['ПРОЕКТЫ']);

  // First load fails once: the error stands alone, retry recovers.
  await page.route('**/my-files/public-links', (route) => route.fulfill({ status: 500, json: { detail: 'test' } }), { times: 1 });
  await page.getByTestId('my-files-public-links').click();
  const dialog = page.getByRole('dialog', { name: 'Публичные ссылки', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Не удалось загрузить список ссылок.')).toBeVisible();
  await expect(dialog.getByText('Нет активных ссылок.')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Повторить' }).click();
  await expect(dialog.getByText('Планы на квартал', { exact: true })).toBeVisible();
  const dialogShot = testInfo.outputPath('public-links.png');
  await page.screenshot({ path: dialogShot });

  // Search without matches offers a reset instead of a dead end.
  await dialog.getByLabel('Поиск по названию').fill('несуществующее имя');
  await expect(dialog.getByText('По запросу ничего не найдено.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Сбросить' }).click();
  await expect(dialog.getByText('Планы на квартал', { exact: true })).toBeVisible();

  // «Открыть папку» jumps into the containing library and folder.
  const target = dialog.getByRole('group', { name: 'Планы на квартал', exact: true });
  await target.getByRole('button', { name: 'Открыть папку' }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`library=${other.id}`));
  await expect(page).toHaveURL(new RegExp(`folder=${b.id}`));
  await expect(breadcrumbs).toContainText('Планы на квартал');
  await expect(nav.locator('[aria-current=page]')).toHaveText(['Планы на квартал']);

  // Mobile dialog while a link exists: full-screen, bounded, no raw URL.
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 320, height: 700 });
  await page.getByTestId('my-files-nav-toggle').click();
  const drawer = page.getByTestId('my-files-nav-drawer');
  await drawer.getByTestId('my-files-public-links').click();
  const mobileDialog = page.getByRole('dialog', { name: 'Публичные ссылки', exact: true });
  await expect(mobileDialog.getByText('Планы на квартал', { exact: true })).toBeVisible();
  const mobileTarget = mobileDialog.getByRole('group', { name: 'Планы на квартал', exact: true });
  await expect(mobileTarget.getByRole('button', { name: 'Копировать' })).toBeVisible();
  await expect(mobileTarget.getByRole('button', { name: 'Отключить' })).toBeVisible();
  const contentMetrics = await mobileDialog.locator('.MuiDialogContent-root').first()
    .evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
  expect(contentMetrics.scrollWidth).toBeLessThanOrEqual(contentMetrics.clientWidth + 1);
  const titleWidth = await mobileDialog.getByText('Планы на квартал', { exact: true })
    .evaluate((el) => el.getBoundingClientRect().width);
  expect(titleWidth).toBeGreaterThan(80);
  await expect(mobileDialog.locator('input[readonly]')).toHaveCount(0);
  const mobileLinksShot = testInfo.outputPath('mobile-links.png');
  await page.screenshot({ path: mobileLinksShot });
  await mobileDialog.getByRole('button', { name: 'Закрыть' }).click();
  await expect(mobileDialog).toBeHidden();

  // Back to desktop: cancel keeps the link, a failed DELETE surfaces inside the
  // confirmation dialog and a retry succeeds.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId('my-files-public-links').click();
  const reopen = page.getByRole('dialog', { name: 'Публичные ссылки', exact: true });
  await expect(reopen.getByText('Планы на квартал', { exact: true })).toBeVisible();
  const reopenTarget = reopen.getByRole('group', { name: 'Планы на квартал', exact: true });
  await reopenTarget.getByRole('button', { name: 'Отключить' }).click();
  const confirm = page.getByRole('dialog', { name: 'Отключить ссылку?', exact: true });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('перестанет работать. Файлы останутся на диске.');
  await confirm.getByRole('button', { name: 'Отмена' }).click();
  await expect(confirm).toBeHidden();
  await expect(reopen.getByText('Планы на квартал', { exact: true })).toBeVisible();

  await page.route(`**/api/v1/my-files/folders/${b.id}/share`, (route) => (
    route.request().method() === 'DELETE'
      ? route.fulfill({ status: 500, json: { detail: 'test fault' } })
      : route.continue()
  ), { times: 1 });
  await reopenTarget.getByRole('button', { name: 'Отключить' }).click();
  const retryConfirm = page.getByRole('dialog', { name: 'Отключить ссылку?', exact: true });
  await retryConfirm.getByRole('button', { name: 'Отключить ссылку' }).click();
  await expect(retryConfirm.getByText('Не удалось отключить ссылку.')).toBeVisible();
  // Nothing was revoked behind the failure: the target is still being confirmed
  // and the inventory API still lists it (the parent dialog is aria-hidden
  // behind the modal, so the row itself is asserted through the API).
  await expect(retryConfirm).toContainText('Планы на квартал');
  await expect(retryConfirm.getByText('ПРОЕКТЫ', { exact: true })).toBeVisible();
  const afterFailure = await page.request.get(`${api}/public-links`);
  expect((await afterFailure.json()).some(isTarget)).toBe(true);
  await retryConfirm.getByRole('button', { name: 'Отключить ссылку' }).click();
  await expect(retryConfirm).toBeHidden();
  await expect(reopen.getByText('Планы на квартал', { exact: true })).toHaveCount(0);
  if (initiallyEmpty) await expect(reopen.getByText('Нет активных ссылок.')).toBeVisible();
  const remaining = await page.request.get(`${api}/public-links`);
  expect(remaining.ok()).toBeTruthy();
  expect((await remaining.json()).some(isTarget)).toBe(false);
  await reopen.getByRole('button', { name: 'Закрыть' }).click();
  await expect(reopen).toBeHidden();

  // Mobile navigation: drawer carries the links entry, no horizontal overflow.
  await page.goto(`/my-files?library=${lib.id}&folder=${a.id}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(breadcrumbs).toContainText('Демо-стенд');
  await expect(page.getByText('Вложенная', { exact: true })).toBeVisible();
  await expect(page.getByTestId(`my-files-tree-folder-${a.id}`)).toHaveCount(0);
  await page.getByTestId('my-files-nav-toggle').click();
  await expect(drawer.getByTestId('my-files-public-links')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  const mobileShot = testInfo.outputPath('mobile.png');
  await page.screenshot({ path: mobileShot });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);

  // 320px personal drive: tools toggle shares the search row, expanded chips fit.
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/my-files');
  await expect(page.getByTestId('my-files-search-input')).toBeVisible();
  const searchBox = await page.getByTestId('my-files-search-input').boundingBox();
  const toggleBox = await page.getByTestId('my-files-tools-toggle').boundingBox();
  expect(searchBox).toBeTruthy();
  expect(toggleBox).toBeTruthy();
  // Same row: vertical centers align even though the toggle is taller than the field.
  expect(Math.abs((searchBox.y + searchBox.height / 2) - (toggleBox.y + toggleBox.height / 2))).toBeLessThan(6);
  expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(321);
  await page.getByTestId('my-files-tools-toggle').click();
  await expect(page.getByTestId('my-files-filter-type')).toBeVisible();
  await expect(page.getByTestId('my-files-filter-date')).toBeVisible();
  await expect(page.getByTestId('my-files-expiring-filter')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
  const narrowShot = testInfo.outputPath('mobile-320.png');
  await page.screenshot({ path: narrowShot });

  console.log('screenshots:', desktopShot, dialogShot, mobileLinksShot, mobileShot, narrowShot);
});

test('mixed links: distinguish same filenames, copy, navigate and revoke only one', async ({ page }, testInfo) => {
  test.setTimeout(150000);
  await login(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 1440, height: 900 });

  const lib = await post(page, '/libraries', { name: 'Вакансии', quota_bytes: 0 });
  const folder = (name, parent_id = null) => post(page, '/folders', { name, parent_id, library_id: lib.id });
  const outer = await folder('Кандидаты');
  const a = await folder('Москва', outer.id);
  const b = await folder('Казань', outer.id);
  const folderLink = await post(page, `/folders/${outer.id}/share`, {});

  const upload = async (folderId, body) => {
    const payload = Buffer.from(body);
    const { file_id: fileId } = await post(page, '/upload-sessions', {
      file_name: 'Резюме.txt',
      retention_days: 7,
      file_size: payload.length,
      mime_type: 'text/plain',
      folder_id: folderId,
      library_id: lib.id,
    });
    const chunk = await page.request.put(`${API}/upload-sessions/${fileId}/chunks?offset=0`, {
      data: payload,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    expect(chunk.ok()).toBeTruthy();
    await post(page, `/upload-sessions/${fileId}/complete`, {});
    await expect.poll(async () => {
      const res = await page.request.get(API, { params: { folder_id: folderId, library_id: lib.id } });
      return (await res.json()).items.find((item) => item.id === fileId)?.status;
    }, { timeout: 60000 }).toBe('ready');
    return fileId;
  };

  const first = await upload(a.id, 'alpha');
  const second = await upload(b.id, 'beta');
  const firstLink = await post(page, `/${first}/share`, {});
  const secondLink = await post(page, `/${second}/share`, {});
  const selection = await post(page, '/selection-shares', { file_ids: [first, second] });

  await page.goto(`/my-files?library=${lib.id}`);
  // Clipboard stub lives only in this test page — the real clipboard is never touched.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value) => { window.testCopy = value; } },
    });
  });

  await page.getByTestId('my-files-public-links').click();
  const dialog = page.getByRole('dialog', { name: 'Публичные ссылки', exact: true });
  await expect(dialog).toBeVisible();
  const files = dialog.getByRole('group', { name: 'Резюме.txt', exact: true });
  // Scope to this test's library first: unrelated fixtures cannot skew the counts.
  await dialog.getByRole('combobox', { name: 'Расположение' }).click();
  await page.getByRole('option', { name: 'Вакансии' }).click();
  await expect(files).toHaveCount(2);
  await expect(dialog.getByRole('group', { name: 'Кандидаты', exact: true })).toHaveCount(1);
  await expect(dialog.getByRole('group', { name: 'Подборка · 2 файла', exact: true })).toHaveCount(1);

  // Scope filter «Мой диск» hides this library's rows: the duplicate groups disappear.
  await dialog.getByRole('combobox', { name: 'Расположение' }).click();
  await page.getByRole('option', { name: 'Мой диск' }).click();
  await expect(files).toHaveCount(0);

  // Back to «Вакансии» for the remaining checks.
  await dialog.getByRole('combobox', { name: 'Расположение' }).click();
  await page.getByRole('option', { name: 'Вакансии' }).click();
  await expect(files).toHaveCount(2);

  // Type filter «Мои подборки» leaves only the collection; reset to «Все типы».
  await dialog.getByRole('combobox', { name: 'Тип' }).click();
  await page.getByRole('option', { name: 'Мои подборки' }).click();
  await expect(files).toHaveCount(0);
  await expect(dialog.getByRole('group', { name: 'Подборка · 2 файла', exact: true })).toHaveCount(1);
  await dialog.getByRole('combobox', { name: 'Тип' }).click();
  await page.getByRole('option', { name: 'Все типы' }).click();
  await expect(files).toHaveCount(2);

  // The collection expands into two members with distinct folder paths.
  await dialog.getByRole('button', { name: 'Развернуть список файлов подборки' }).click();
  await expect(dialog.getByText('Резюме.txt — Вакансии / Кандидаты / Москва', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Резюме.txt — Вакансии / Кандидаты / Казань', { exact: true })).toBeVisible();

  const mixedShot = testInfo.outputPath('mixed.png');
  await page.screenshot({ path: mixedShot });
  // The inventory never renders raw URLs — the clipboard stub is the only copy channel.
  await expect(dialog.locator('input[readonly]')).toHaveCount(0);

  // Copy uses the stubbed clipboard and yields exactly this row's public path.
  const row = files.filter({ hasText: 'Кандидаты / Москва' });
  await row.getByRole('button', { name: 'Копировать' }).click();
  await expect(dialog.getByText('Ссылка скопирована.')).toBeVisible();
  expect(await page.evaluate(
    (expected) => new URL(window.testCopy).pathname === expected,
    firstLink.public_path,
  )).toBe(true);

  // «Показать в папке» navigates into the exact containing folder.
  await row.getByRole('button', { name: 'Показать в папке' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('my-files-breadcrumbs')).toContainText('Москва');
  await expect(page.getByTestId(`my-files-card-${first}`)).toBeVisible();

  // Revoke only the Москва duplicate: confirmation names the full path.
  await page.getByTestId('my-files-public-links').click();
  await expect(dialog).toBeVisible();
  await row.getByRole('button', { name: 'Отключить' }).click();
  const confirm = page.getByRole('dialog', { name: 'Отключить ссылку?' });
  await expect(confirm).toContainText('Вакансии / Кандидаты / Москва');
  await confirm.getByRole('button', { name: 'Отключить ссылку' }).click();
  await expect(files).toHaveCount(1);
  await expect(files).toContainText('Казань');

  // Server-side, scoped to this test's library: the first direct link is
  // gone; the second file link, the folder link on «Кандидаты» and the
  // selection all stay. Booleans only — no raw link strings in failures.
  const remaining = await page.request.get(`${API}/public-links`);
  expect(remaining.ok()).toBeTruthy();
  const links = (await remaining.json()).filter((link) => link.sources.some((s) => s.library_id === lib.id));
  expect(links.length).toBe(3);
  expect(links.some((link) => link.token === firstLink.token)).toBe(false);
  for (const expected of [folderLink, secondLink, selection]) {
    expect(links.some((link) => link.token === expected.token)).toBe(true);
  }

  console.log('screenshots:', mixedShot);
});
test('document access captions, details panel and the content role through the real UI', async ({ page, browser }, testInfo) => {
  const USERNAME2 = process.env.E2E_USERNAME2;
  const PASSWORD2 = process.env.E2E_PASSWORD2;
  test.skip(!(USERNAME2 && PASSWORD2), 'E2E_USERNAME2/E2E_PASSWORD2 not set');
  test.setTimeout(240000);

  await login(page);
  await page.setViewportSize({ width: 1440, height: 900 });

  // Only the office capability probe is stubbed: the local stack has no
  // Document Server, yet the labels under test depend on office editability.
  // List metadata (document_role/my_role) stays real end-to-end.
  const stubOfficeStatus = async (target) => target.route('**/my-files/office/status*', async (route) => {
    const response = await route.fetch();
    const realData = await response.json().catch(() => ({}));
    return route.fulfill({
      response,
      json: { ...realData, enabled: true, editable_extensions: ['.xlsx'] },
    });
  });
  await stubOfficeStatus(page);

  const ownerMe = await page.request.get('/api/v1/auth/me');
  expect(ownerMe.ok()).toBeTruthy();
  const owner = await ownerMe.json();

  // The colleague signs in through the same real form in an isolated context.
  const ownerOrigin = new URL(page.url()).origin;
  const otherContext = await browser.newContext({ baseURL: ownerOrigin });
  const otherPage = await otherContext.newPage();
  try {
    await stubOfficeStatus(otherPage);
    await login(otherPage, USERNAME2, PASSWORD2);
    const otherMeResponse = await otherContext.request.get('/api/v1/auth/me');
    expect(otherMeResponse.ok()).toBeTruthy();
    const colleague = await otherMeResponse.json();
    expect(colleague.username).toBe(USERNAME2);

    // «Проекты»: the actor keeps manage, the colleague starts as a viewer.
    const lib = await post(page, '/libraries', { name: 'Проекты', quota_bytes: 0 });
    const setMembers = async (role) => {
      const response = await page.request.put(`${API}/libraries/${lib.id}/members`, {
        data: {
          members: [
            { principal_type: 'user', principal_id: String(owner.id), role: 'manage' },
            { principal_type: 'user', principal_id: String(colleague.id), role },
          ],
        },
      });
      if (!response.ok()) throw new Error(`members PUT status ${response.status()}`);
    };
    await setMembers('view');

    // Real small workbook into the library root through the chunk pipeline.
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['План'], [1]]), 'Лист');
    const payload = XLSX.write(book, { bookType: 'xlsx', type: 'buffer' });
    const { file_id: fileId } = await post(page, '/upload-sessions', {
      file_name: 'План.xlsx',
      retention_days: 0,
      file_size: payload.length,
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      library_id: lib.id,
    });
    const chunk = await page.request.put(`${API}/upload-sessions/${fileId}/chunks?offset=0`, {
      data: payload,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    expect(chunk.ok()).toBeTruthy();
    await post(page, `/upload-sessions/${fileId}/complete`, {});
    await expect.poll(async () => {
      const res = await page.request.get(API, { params: { library_id: lib.id } });
      return (await res.json()).items.find((item) => item.id === fileId)?.status;
    }, { timeout: 60000 }).toBe('ready');

    // Direct edit invitation + a public link, both as the manager (fixture-level).
    const grant = await page.request.put(`${API}/${fileId}/office/collaborators`, {
      data: { members: [{ user_id: colleague.id, role: 'edit' }] },
    });
    expect(grant.ok()).toBeTruthy();
    const share = await page.request.post(`${API}/${fileId}/share`, {});
    expect(share.ok()).toBeTruthy();

    // --- Colleague: viewer of the folder, editor of the document ---
    await otherPage.goto(`/my-files?library=${lib.id}`);
    await expect(otherPage.getByTestId('my-files-library-role')).toHaveText('Папка: Просмотр');
    const caption = otherPage.getByTestId(`my-files-access-caption-${fileId}`);
    await expect(caption).toHaveText('Редактирование · Личное приглашение', { timeout: 15000 });

    // Details panel: «Ваш доступ» block, delete/share stay disabled for a viewer.
    await otherPage.getByLabel('Выбрать файл План.xlsx').check();
    await otherPage.getByTestId('my-files-details-toggle').click();
    const panel = otherPage.getByTestId('my-files-details-panel');
    await expect(panel).toBeVisible();
    const access = panel.getByTestId('my-files-document-access');
    await expect(access).toBeVisible();
    await expect(access).toContainText('Ваш доступ');
    await expect(access).toContainText('Просмотр');
    await expect(access).toContainText('Редактирование');
    await expect(access).toContainText('Личное приглашение');
    await expect(access).toContainText('Включена · бессрочно');
    await expect(panel.getByLabel('Удалить')).toBeDisabled();
    await expect(panel.getByLabel('Поделиться', { exact: true })).toBeDisabled();
    // Owner and location tell the truth: the library, never «Я»/«Мой диск».
    await expect(panel).not.toContainText('Мой диск');
    await expect(panel.getByText('Я', { exact: true })).toHaveCount(0);
    await expect(panel.getByText('Проекты', { exact: true })).toHaveCount(2);
    // A viewer cannot run destructive bulk operations nor create in the library.
    await expect(otherPage.getByTestId('my-files-bulk-delete')).toBeDisabled();
    await expect(otherPage.getByTestId('my-files-bulk-move')).toBeDisabled();
    await expect(otherPage.getByTestId('my-files-create-button')).toBeDisabled();
    const accessShot = testInfo.outputPath('document-access.png');
    await otherPage.screenshot({ path: accessShot, animations: 'disabled' });

    // --- Manager switches the colleague to «Редактор содержимого» in the roster UI ---
    await page.goto(`/my-files?library=${lib.id}`);
    await page.getByTestId('my-files-library-actions').click();
    await page.getByTestId('my-files-library-settings').click();
    const dialog = page.getByRole('dialog');
    // Extended history opt-in travels with the same save as the member change below.
    await dialog.getByTestId('my-files-library-extended-history').click();
    await dialog.getByTestId('my-files-library-tab-access').click();
    const memberMenuButton = dialog.getByTestId(`my-files-library-member-menu-${colleague.id}`);
    await expect(memberMenuButton).toBeVisible();
    const memberRow = memberMenuButton.locator('xpath=..');
    const roleSelect = memberRow.getByRole('combobox', { name: /^Роль:/ });
    await roleSelect.click();
    await expect(page.getByRole('option', { name: /Редактор содержимого/ })).toBeVisible();
    await expect(page.getByRole('listbox')).toHaveCSS('opacity', '1');
    const pickerShot = testInfo.outputPath('role-picker.png');
    await page.screenshot({ path: pickerShot, animations: 'disabled' });
    await page.getByRole('option', { name: /Редактор содержимого/ }).click();
    await dialog.getByTestId('my-files-library-save').click();
    await expect(dialog).toBeHidden({ timeout: 15000 });

    // Server truth: the membership really is content now.
    const savedMembers = await page.request.get(`${API}/libraries/${lib.id}/members`);
    expect(savedMembers.ok()).toBeTruthy();
    const savedRoles = Object.fromEntries(
      (await savedMembers.json()).items.map((item) => [String(item.principal_id), item.role]),
    );
    expect(savedRoles[String(colleague.id)]).toBe('content');
    expect(savedRoles[String(owner.id)]).toBe('manage');

    // Server truth for the history flag as well, then the reopening dialog
    // still shows it checked — the toggle round-trips through the real API.
    const librariesAfter = await page.request.get(`${API}/libraries`);
    expect(librariesAfter.ok()).toBeTruthy();
    const ownLibrary = (await librariesAfter.json()).items.find((item) => item.id === lib.id);
    expect(ownLibrary.extended_history).toBe(true);
    await page.getByTestId('my-files-library-actions').click();
    await page.getByTestId('my-files-library-settings').click();
    const reopened = page.getByRole('dialog');
    await expect(reopened.getByTestId('my-files-library-extended-history')).toBeChecked();
    await reopened.getByRole('button', { name: 'Отмена' }).click();
    await expect(reopened).toBeHidden({ timeout: 15000 });

    // Remove just the direct fixture invitation: the reload must show pure inheritance.
    const removed = await page.request.put(`${API}/${fileId}/office/collaborators`, { data: { members: [] } });
    expect(removed.ok()).toBeTruthy();

    // --- Colleague reloads: inherited editor, still no file/share operations ---
    await otherPage.reload();
    await expect(otherPage.getByTestId('my-files-library-role')).toHaveText('Папка: Редактор содержимого', { timeout: 15000 });
    await expect(otherPage.getByTestId(`my-files-access-caption-${fileId}`)).toHaveText('Редактирование · Общая папка');
    await otherPage.getByLabel('Выбрать файл План.xlsx').check();
    await otherPage.getByTestId('my-files-details-toggle').click();
    const panelAfter = otherPage.getByTestId('my-files-details-panel');
    await expect(panelAfter.getByTestId('my-files-document-access')).toContainText('Общая папка');
    await expect(panelAfter.getByLabel('Удалить')).toBeDisabled();
    await expect(panelAfter.getByLabel('Поделиться', { exact: true })).toBeDisabled();
    await expect(otherPage.getByTestId('my-files-bulk-delete')).toBeDisabled();
    await expect(otherPage.getByTestId('my-files-bulk-move')).toBeDisabled();
    await expect(otherPage.getByTestId('my-files-create-button')).toBeDisabled();

    // The grid card carries the same inherited caption.
    await panelAfter.getByLabel('Закрыть панель сведений').click();
    await otherPage.getByLabel('Выбрать файл План.xlsx').uncheck();
    await otherPage.getByTestId('my-files-view-grid').click();
    await expect(otherPage.getByTestId(`my-files-access-caption-${fileId}`)).toHaveText('Редактирование · Общая папка');

    // --- 320px: role controls fit the viewport and stay visible ---
    await page.setViewportSize({ width: 320, height: 700 });
    await page.getByTestId('my-files-library-actions').click();
    await page.getByTestId('my-files-library-settings').click();
    const mobileDialog = page.getByRole('dialog');
    await mobileDialog.getByTestId('my-files-library-tab-access').click();
    const mobileMemberRow = mobileDialog.getByTestId(`my-files-library-member-menu-${colleague.id}`).locator('xpath=..');
    const mobileRole = mobileMemberRow.getByRole('combobox', { name: /^Роль:/ });
    await mobileRole.scrollIntoViewIfNeeded();
    await expect(mobileRole).toBeVisible();
    await expect(mobileRole).toContainText('Редактор содержимого');
    const roleBox = await mobileRole.boundingBox();
    expect(roleBox).toBeTruthy();
    expect(roleBox.x).toBeGreaterThanOrEqual(0);
    expect(roleBox.x + roleBox.width).toBeLessThanOrEqual(321);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    const mobileAccessShot = testInfo.outputPath('role-picker-mobile.png');
    await page.screenshot({ path: mobileAccessShot, animations: 'disabled' });

    console.log('screenshots:', accessShot, pickerShot, mobileAccessShot);
  } finally {
    await otherContext.close();
  }
});
