/* global console, localStorage, getComputedStyle */
import process from 'node:process';
import { test, expect, request as apiRequest } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Только локальный стенд');

const USERNAME = process.env.E2E_USERNAME;
const PASSWORD = process.env.E2E_PASSWORD;
test.skip(!USERNAME || !PASSWORD, 'E2E_USERNAME/E2E_PASSWORD not set');

async function apiLogin(page, user, pass) {
  const resp = await page.request.post('/api/v1/auth/login', { data: { username: user, password: pass } });
  expect(resp.ok()).toBeTruthy();
}

const api = (page) => ({
  get: (url) => page.request.get(`/api/v1${url}`),
  post: (url, data) => page.request.post(`/api/v1${url}`, { data }),
});

// Сид ≥15 переписок: личные, группы, длинные имена, непрочитанные.
// Авторизация cookie-based: login через page.request ставит сессионную куку.
// Идемпотентно: перед созданием читаем текущий список и пропускаем
// существующие заголовки/личные диалоги — повторные прогоны не плодят
// дубликаты, чужие данные не удаляются.
async function seedConversations(page) {
  await apiLogin(page, USERNAME, PASSWORD);
  const admin = api(page);
  const usersResp = await admin.get('/chat/users?limit=50');
  const usersJson = usersResp.ok() ? await usersResp.json() : {};
  const users = usersJson.items || usersJson.users || (Array.isArray(usersJson) ? usersJson : []);
  const ids = (Array.isArray(users) ? users : []).map((u) => u.id).filter(Boolean);

  const existingResp = await admin.get('/chat/conversations?limit=200');
  const existingJson = existingResp.ok() ? await existingResp.json() : {};
  const existingItems = existingJson.items || (Array.isArray(existingJson) ? existingJson : []);
  const existingTitles = new Set(
    existingItems.map((i) => String(i?.title || '').trim()).filter(Boolean),
  );
  const hasDirectWith = (uid) => existingItems.some((i) => i?.kind === 'direct'
    && String(i?.direct_peer?.id ?? '') === String(uid));

  const titles = [
    'Проект: Объекты строительства', 'IT Обслуживание', 'Начальники участков',
    'Финансы и логистика', 'HR / Кадры', 'Архивариус длинноназванного департамента кадрового сопровождения',
    'Снабжение', 'Склад №4', 'Монтажники Братск', 'Охрана труда и промышленная безопасность',
    'Юристы', 'Пресс-служба', 'Бухгалтерия расчётного отдела',
  ];
  const convIds = [];
  for (const title of titles) {
    if (existingTitles.has(title)) continue;
    const resp = await admin.post('/chat/conversations/group', { title, member_user_ids: ids.slice(0, 5) });
    if (resp.ok()) convIds.push((await resp.json()).id);
    else console.log('group create failed', resp.status(), title.slice(0, 20), (await resp.text()).slice(0, 150));
  }
  for (const uid of ids.slice(0, 2)) {
    if (hasDirectWith(uid)) continue;
    const resp = await admin.post('/chat/conversations/direct', { peer_user_id: uid });
    if (resp.ok()) convIds.push((await resp.json()).id);
    else console.log('direct create failed', resp.status(), (await resp.text()).slice(0, 150));
  }
  console.log('seeded NEW conversations:', convIds.length, '— повторный сид создаёт только отсутствующие');
  // Превью и непрочитанные пишем только в свежесозданные беседы — у уже
  // существующих сообщения остались от первого прогона.
  for (const id of convIds.slice(6, 10)) {
    await admin.post(`/chat/conversations/${id}/messages`, { body: `Проверка предпросмотра ${id.slice(0, 4)}` });
  }
  // Непрочитанные: сообщения от второго пользователя — отдельный контекст,
  // чтобы не сбить куку администратора.
  if (process.env.E2E_USERNAME2 && convIds.length) {
    const ctx = await apiRequest.newContext({
      baseURL: `http://127.0.0.1:${process.env.E2E_FRONTEND_PORT || '5174'}`,
    });
    const r = await ctx.post('/api/v1/auth/login', { data: { username: process.env.E2E_USERNAME2, password: process.env.E2E_PASSWORD2 } });
    if (r.ok()) {
      for (const id of convIds.slice(0, 6)) {
        await ctx.post(`/api/v1/chat/conversations/${id}/messages`, { data: { body: `Приёмка сайдбара ${id.slice(0, 4)}` } });
      }
    }
    await ctx.dispose();
  }
  return convIds;
}

test('Демонстрация переключения страниц', async ({page})=>{
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'no-preference'});
  await page.setViewportSize({width:1440,height:840});
  await apiLogin(page,USERNAME,PASSWORD);
  const {id} = await (await page.request.get('/api/v1/auth/me')).json();
  await page.addInitScript(id=>localStorage.setItem('hubit.tours.v1.'+id,JSON.stringify({muted:true})),id);
  await page.route(/\/api\/v1\/hub\/tasks(?:\?.*)?$/,route=>{
    const created=route.request().url().includes('creator');
    const items=(created?['Подготовить отчёт по поставкам','Обновить список оборудования','Согласовать график работ']:['Проверить компьютеры в переговорной','Согласовать поставку мониторов','Выдать доступ к проекту','Обновить карточки оборудования','Подготовить рабочее место']).map((title,i)=>({
      id:'demo'+i,title,status:['in_progress','new','review','new','in_progress'][i],priority:i===1?'high':'normal',
      project_name:['ИТ-инфраструктура','Снабжение','Адаптация сотрудников','Инвентаризация','Офис'][i],
      attachments_count:i===1?2:0,comments_count:i===2?3:0,is_overdue:i===1,due_at:i===3?null:['2026-12-29T13:00:00Z','2026-12-26T14:30:00Z','2026-12-30T12:00:00Z',null,'2026-12-31T10:00:00Z'][i],
      created_by_user_id:created?id:id+1,assignee_user_id:created?id+1:id,created_by_full_name:created?'Тестовый пользователь':'Ирина Волкова',
      assignee_full_name:created?['Андрей Петров','Ирина Волкова','Василий Иванов'][i]:'Александр Морозов',created_at:'2026-12-26T14:00:00Z',updated_at:'2026-12-27T09:30:00Z',
    }));
    return route.fulfill({json:{items,total:items.length}});
  });
  const pause = time=>page.waitForTimeout(time);
  const bar=page.getByTestId('tasks-desktop-toolbar');
  await page.setViewportSize({width:1100,height:740});
  await page.goto('/tasks');
  await expect(bar).toBeVisible();
  for(const w of [1100,940,1280,1536]){
    await page.setViewportSize({width:w,height:740});
    await expect(page.getByTestId('tasks-list-row-demo1')).toBeVisible();
    await pause(500);
    await page.screenshot({path:test.info().outputPath('task-list-'+w+'.png')});
    const sizes=await page.getByRole('table',{name:'Список задач'}).evaluate(el=>({width:el.parentElement.clientWidth,scroll:el.parentElement.scrollWidth}));
    const dates=await page.getByRole('table',{name:'Список задач'}).locator('tr[role="button"] td:nth-child(4) p').evaluateAll(nodes=>nodes.map(el=>el.offsetHeight));
    expect(dates.length).toBeGreaterThan(1);
    expect(new Set(dates).size).toBe(1);
    expect(sizes.scroll).toBeLessThanOrEqual(sizes.width+1);
    expect(await page.locator('html').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
  }
  await page.emulateMedia({colorScheme:'light'});
  await page.setViewportSize({width:1366,height:768});
  await bar.locator('[data-tour="task-filters"]').click();
  await pause(600);
  await page.screenshot({path:test.info().outputPath('light-tasks.png')});
});
test('Выбор папки и действия с письмом без мыши',async({page})=>{
  await page.goto('/e2e/fixtures/motion-mail.html');
  const sent=page.getByText('Отправленные',{exact:true});
  await page.setViewportSize({width:840,height:550});
  await sent.locator('xpath=ancestor::*[@data-active][1]').press('Enter');
  await expect(sent.locator('xpath=ancestor::*[@data-active][1]')).toHaveAttribute('data-active','true');
  await page.getByTestId('mail-row-motion-first').focus();
  await expect(page.getByTestId('mail-row-read-action-first')).toBeVisible();
  await page.getByTestId('mail-row-motion-first').press('Enter');
  await expect(page.getByTestId('mail-row-motion-first')).toHaveAttribute('aria-pressed','true');
  const second = page.getByTestId('mail-row-motion-second');
  const subject = second.getByText('Подготовка рабочих мест', { exact: true });
  const before = await subject.boundingBox();
  await second.click({ modifiers: ['Control'] });
  await expect(page.getByTestId('mail-row-selected-check-second')).toBeVisible();
  expect(await subject.boundingBox()).toEqual(before);
  await second.press('Enter');
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  expect(await subject.boundingBox()).toEqual(before);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.getByTestId('mail-row-second').hover();
  const marker = page.getByTestId('mail-row-second');
  await expect.poll(() => marker.evaluate(el => {
    const style = getComputedStyle(el, '::before');
    return [style.opacity, style.transitionDuration];
  })).toEqual(['1', '0s']);
  await expect(page.getByTestId('mail-row-shell-second').locator('.mail-row-actions')).toHaveCSS('transform','none');
});

test('Смена чата сохраняет размеры строк и черновик', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 840 });
  await seedConversations(page);
  await page.goto('/chat');
  await page.getByRole('button', { name: /^Беседы/ }).click();
  const rows = page.locator('[data-chat-active]');
  await expect(rows.nth(3)).toBeVisible();
  const first = rows.nth(1);
  const second = rows.nth(2);
  await first.click();
  await expect(first).toHaveAttribute('aria-current', 'page');
  const field = page.getByRole('textbox', { name: 'Сообщение', exact: true });
  await field.fill('Мой черновик');
  const before = await second.boundingBox();
  await second.press('Enter');
  await expect(second).toHaveAttribute('aria-current', 'page');
  await expect(field).toBeEmpty();
  expect(await second.boundingBox()).toEqual(before);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await first.press('Enter');
  await expect(field).toHaveText('Мой черновик');
  expect(await second.boundingBox()).toEqual(before);
});

test('Уведомления остаются на месте при чтении, фокус возвращается к колокольчику', async ({ page }) => {
  await apiLogin(page, USERNAME, PASSWORD);
  let items = ['Получена заявка', 'Поставка согласована', 'Назначена проверка'].map((title, i) => ({
    id: 'bell-' + i, title, body: 'Согласование оборудования', entity_type: 'task', unread: 1,
    created_at: new Date(Date.now() - i * 1000).toISOString(),
  }));
  await page.route('**/api/v1/hub/notifications/poll**', route => route.fulfill({ json: { items } }));
  await page.route('**/api/v1/mail/notifications/feed**', route => route.fulfill({ json: { items: [] } }));
  await page.route('**/api/v1/hub/notifications/read-all', route => {
    items = [];
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/v1/hub/notifications/bell-0/read', route => {
    items = items.slice(1);
    return route.fulfill({ json: { ok: true } });
  });
  await page.addInitScript(() => localStorage.setItem('itinvent_notification_permission_banner_dismissed', '1'));
  await page.goto('/address-book');
  const bell = page.getByRole('button', { name: /^(Открыть уведомления|Уведомления)$/ }).first();
  await expect(bell).toBeVisible();
  await bell.click();
  const panel = page.getByRole('dialog', { name: 'Уведомления' });
  const next = panel.getByText('Поставка согласована');
  await expect(next).toBeVisible();
  const read = panel.getByRole('button', { name: 'Прочитано', exact: true });
  await read.first().focus();
  const header = panel.getByText('Уведомления', { exact: true });
  await expect(panel).toBeInViewport({ ratio: 0.999 });
  const before = await header.boundingBox();
  await page.keyboard.press('Enter');
  await expect(panel.getByText('Получена заявка')).toHaveCount(0);
  await expect(read.first()).toBeFocused();
  await expect(next).toBeInViewport();
  expect(await header.boundingBox()).toEqual(before);
  await page.keyboard.press('Escape');
  await expect(bell).toBeFocused();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await bell.click();
  await expect(next).toBeVisible();
  await page.setViewportSize({ width: 320, height: 680 });
  await expect(panel).toBeInViewport({ ratio: 0.99 });
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await panel.getByRole('button', { name: 'Прочитать все' }).press('Enter');
  await expect(panel.getByText('Нет непрочитанных уведомлений')).toBeVisible();
  await expect(panel.getByRole('region', { name: 'Список уведомлений' })).toBeFocused();
});


test('Почта — фокус следует за стрелками, Enter на кнопке не открывает письмо', async ({ page }) => {
  await page.setViewportSize({ width: 840, height: 550 });
  await page.goto('/e2e/fixtures/motion-mail.html');
  const first = page.getByTestId('mail-row-motion-first');
  const second = page.getByTestId('mail-row-motion-second');
  await first.press('Enter');
  await first.press('ArrowDown');
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  await expect(second).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(first).toBeFocused();
  const action = page.getByTestId('mail-row-read-action-second');
  await action.press('Enter');
  await expect(page.getByTestId('mail-row-unread-dot-second')).toBeVisible();
  await expect(first).toHaveAttribute('aria-pressed', 'true');
  await expect(action).toBeFocused();
  await action.press('Space');
  await expect(page.getByTestId('mail-row-unread-dot-second')).toHaveCount(0);
  await expect(first).toHaveAttribute('aria-pressed', 'true');
});

test('Папки чатов сразу меняют доступные беседы', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 840 });
  await seedConversations(page);
  await page.goto('/chat');
  const groups = page.getByRole('button', { name: /^Беседы/ });
  const direct = page.getByRole('button', { name: /^Личные/ });
  await groups.click();
  const group = page.locator('[data-chat-active]').filter({hasText:'Финансы и логистика'});
  await expect(group).toBeVisible();
  await direct.click();
  // On the next paint the old chat must no longer accept a click.
  const visible = await group.evaluateAll(rows => rows.some(row => row.getClientRects().length > 0));
  expect(visible).toBe(false);
  await groups.click();
  await direct.click();
  await groups.click();
  await expect(group).toBeVisible();
  await expect(group).toHaveCount(1);
});

test('Уведомления HUB доступны, пока почта загружается, после ошибки можно повторить', async ({ page }) => {
  await apiLogin(page, USERNAME, PASSWORD);
  await page.addInitScript(() => localStorage.setItem('itinvent_notification_permission_banner_dismissed', '1'));
  const entry = { id: 'notice-23', title: 'Проверить поставку', unread: 1, created_at: new Date().toISOString() };
  let releaseMail;
  const gate = new Promise(resolve => { releaseMail = resolve; });
  let attempts = 0;
  await page.route('**/api/v1/hub/notifications/poll**', route => route.fulfill({ json: { items: [entry] } }));
  await page.route('**/api/v1/mail/notifications/feed**', async route => {
    attempts += 1;
    if (attempts === 1) {
      await gate;
      return route.fulfill({status: 503, json: {}});
    }
    return route.fulfill({json: {items: [{id:'mail-23',subject:'Поставка подтверждена',is_read:false,received_at:entry.created_at}]}});
  });
  await page.goto('/address-book');
  await page.getByRole('button', { name: /^(Открыть уведомления|Уведомления)$/ }).first().click();
  const panel = page.getByRole('dialog', { name: 'Уведомления' });
  try {
    await expect(panel.getByText(entry.title)).toBeVisible({timeout: 4000});
    await expect(panel.getByText('Нет непрочитанных уведомлений')).toHaveCount(0);
    await expect(panel.getByRole('progressbar')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Прочитать все' })).toBeDisabled();
  } finally {
    releaseMail();
  }
  await expect(panel.getByText('Почта временно недоступна')).toBeVisible();
  await panel.getByRole('button', { name: 'Повторить' }).click();
  await expect(panel.getByText('Поставка подтверждена')).toBeVisible();
  await expect(panel.getByText(entry.title)).toBeVisible();
  await expect(panel.getByRole('progressbar')).toHaveCount(0);
});

test('Почта — стрелки проходят границу первой порции длинного списка', async ({ page }) => {
  await page.setViewportSize({ width: 840, height: 750 });
  await page.goto('/e2e/fixtures/motion-mail.html?large');
  const last = page.getByTestId('mail-row-motion-400');
  const next = page.getByTestId('mail-row-motion-401');
  await last.press('Enter');
  await expect(next).toHaveCount(0);
  await last.press('ArrowDown');
  await expect(next).toBeFocused();
  await expect(next).toBeInViewport();
  await page.keyboard.press('ArrowUp');
  await expect(last).toBeFocused();
});
