import process from 'node:process';
import { expect, test } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Только изолированный стенд');
test.use({ serviceWorkers: 'block' });

test('Возврат и чтение уведомлений обновляют счётчик из списка без повторного запроса', async ({ page }) => {
  const login = await page.request.post('/api/v1/auth/login', {
    data: { username: process.env.E2E_USERNAME, password: process.env.E2E_PASSWORD },
  });
  expect(login.ok()).toBe(true);
  await page.addInitScript(() => localStorage.setItem('itinvent_notification_permission_banner_dismissed', '1'));
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  const requests = [];
  let items = ['Первая поставка', 'Вторая поставка'].map((title, i) => ({
    id: 'notice-' + i, title, body: 'Согласование', entity_type: 'task', unread: 1,
    created_at: new Date(Date.now() - i * 1000).toISOString(),
  }));
  const counts = () => ({ notifications_unread_total: items.length });
  await page.route('**/api/v1/hub/notifications/poll**', route => {
    requests.push('poll');
    return route.fulfill({ json: { items, unread_counts: counts() } });
  });
  await page.route('**/api/v1/hub/notifications/unread-counts**', route => {
    requests.push('counts');
    return route.fulfill({ json: counts() });
  });
  await page.route('**/api/v1/mail/unread-count**', route => route.fulfill({ json: { unread_count: 0 } }));
  await page.route('**/api/v1/mail/notifications/feed**', route => route.fulfill({ json: { items: [] } }));
  await page.route('**/api/v1/hub/notifications/notice-*/read', route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    items = items.filter(item => item.id !== id);
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/v1/hub/notifications/read-all', route => {
    items = [];
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto('/address-book');
  const bell = page.getByRole('button', { name: 'Открыть уведомления' }).first();
  await expect(bell).toHaveText('2');
  requests.length = 0;
  items.push({ ...items[0], id: 'notice-2', title: 'Третья поставка' });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(bell).toHaveText('3');
  await bell.click();
  const panel = page.getByRole('dialog', { name: 'Уведомления' });
  const read = panel.getByRole('button', { name: 'Прочитано', exact: true });
  await expect(read).toHaveCount(3);
  await read.first().click();
  await expect(read).toHaveCount(2);
  await expect(panel.getByText('2', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Прочитать все' }).click();
  await expect(panel.getByText('Нет непрочитанных уведомлений')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bell.locator('.MuiBadge-badge:not(.MuiBadge-invisible)')).toHaveCount(0);
  expect(requests).toEqual(['poll', 'poll', 'poll', 'poll']);
});
