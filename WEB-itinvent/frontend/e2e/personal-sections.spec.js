/* global localStorage, document, URL */
import { expect, test } from '@playwright/test';
import process from 'node:process';

test.skip(process.env.E2E_LOCAL !== '1', 'Изолированный стенд HUB');
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  const user = {
    id: 740, role: 'admin', username: 'test_motion', full_name: 'Александра Сергеевна Орлова', is_active: true, department: 'Отдел проектирования', job_title: 'Ведущий специалист', email: 'a.orlova@example.org', mailbox_email: 'a.orlova@example.org',
    permissions: ['mail.access', 'chat.ai.use'],
    about_onboarding_completed_at: '2026-01-01T00:00:00', assigned_database: 'ITINVENT',
  };
  await page.setViewportSize({ width: 1440, height: 840 });
  await page.emulateMedia({ reducedMotion: 'no-preference', colorScheme: 'dark' });
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.addInitScript(person => {
    localStorage.setItem('user', JSON.stringify(person));
    localStorage.setItem('selected_database', 'ITINVENT');
    const progressKey = 'hubit.tours.v1.' + person.id;
    if (!localStorage.getItem(progressKey)) localStorage.setItem(progressKey, JSON.stringify({ muted: true }));
    localStorage.setItem('itinvent_notification_permission_banner_dismissed', '1');
  }, user);
  await page.route(/^https?:\/\/[^/]+\/api\//, route => {
    const path = new URL(route.request().url()).pathname;
    let json = { items: [], total: 0 };
    if (path.endsWith('/auth/my-devices')) json = ['Рабочая станция', 'Телефон'].map((label, index) => ({
      id: String(index), label, is_current: !index, last_seen_at: '2026-01-19T10:20:00Z',
      sessions: [{ session_id: String(index), is_current: !index, ip_address: '192.0.2.1', created_at: '2026-01-19T10:20:00Z' }],
    }));
    if (path.endsWith('/auth/trusted-devices')) json = [];
    if (path.endsWith('/mail/mailboxes')) json = { items: ['Рабочая почта', 'Проектный отдел'].map((label, i) => ({
      id: String(i + 1), label, is_active: true, is_primary: !i, mailbox_email: i ? 'projects@example.org' : user.email,
      mailbox_login: i ? 'project.team' : 'a.orlova', auth_mode: 'stored_credentials', unread_count: 7,
    })) };
    if (path.endsWith('/chat/ai/memory')) json = { enabled: true, items: [
      { id: 'm1', content: 'Готовить отчёты по проектам в виде таблицы', category: 'Формат' },
      { id: 'm2', content: 'Сначала показывать задачи с ближайшим сроком', category: 'Задачи' },
    ] };
    if (path.endsWith('/auth/me')) json = user;
    if (path.endsWith('/database/current')) json = { id: 'ITINVENT', name: 'HUB' };
    return route.fulfill({ json });
  });
});



test('Поиск в нижнем меню сохраняет выбор и даёт заменить раздел', async ({ page }) => {
  await page.goto('/settings/appearance');
  const search = page.getByRole('searchbox', { name: 'Найти раздел меню' });
  const task = page.getByTestId('mobile-bottom-nav-option-tasks');
  await expect(task).toHaveAttribute('aria-pressed', 'true');
  await search.fill('Лента');
  const feed = page.getByRole('button', { name: 'Лента', exact: true });
  await expect(feed).toBeDisabled();
  await task.click();
  await feed.click();
  await search.fill('абвгд');
  await expect(page.getByText('Совпадений нет')).toBeVisible();
  await search.clear();
  await expect(feed).toHaveAttribute('aria-pressed', 'true');
  await expect(task).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'По умолчанию' }).click();
  await expect(task).toHaveAttribute('aria-pressed', 'true');
});

test('Обучение, все уроки и обзор открываются по отдельности', async ({ page }) => {
  await page.goto('/settings/about');
  const gallery = page.getByRole('region', { name: 'Обучение в HUB-IT' });
  await expect(gallery.getByRole('article')).toHaveCount(8);
  await page.getByRole('button', { name: /Все уроки/ }).click();
  await expect(gallery.getByRole('article').nth(8)).toBeVisible();
  await page.getByRole('textbox', { name: 'Найти обучение' }).fill('Задачи');
  await page.getByRole('button', { name: 'Обзор HUB-IT' }).click();
  await expect(page.getByRole('heading', { name: /Все рабочие сервисы/ })).toBeVisible();
  await page.getByRole('button', { name: 'Обучение', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Найти обучение' })).toHaveValue('Задачи');
});

test('Профиль, устройства и память на узком экране с отключёнными анимациями', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  const fits = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  };
  await page.goto('/profile');
  const header = page.getByTestId('page-top-bar');
  await expect(header.getByRole('button', { name: 'Обучение — Профиль' })).toBeVisible();
  await expect(header.getByRole('link', { name: 'Настройки' })).toHaveAttribute('href', '/settings');
  await page.getByRole('button', { name: /Служебные данные/ }).click();
  await expect(page.getByText('Источник входа')).toBeVisible();
  await fits();
  await expect(page.getByTestId('profile-hero')).toHaveCSS('animation-name', 'none');
  await page.getByRole('button', { name: 'Действия для ящика Проектный отдел' }).click();
  await expect(page.getByRole('menuitem', { name: 'Редактировать' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.goto('/settings/security');
  await expect(page.getByTestId('my-device-card')).toHaveCount(2);
  await fits();
  await page.getByTestId('my-device-card').first().getByRole('button', { name: 'Удалить устройство' }).click();
  await expect(page.getByText('Вы выйдете из аккаунта на этом устройстве.')).toBeVisible();
  await page.getByRole('button', { name: 'Отмена' }).click();
  await expect(page.getByTestId('my-device-card')).toHaveCount(2);
  await page.goto('/settings/ai');
  await page.getByRole('searchbox', { name: 'Найти факт' }).fill('сроком');
  await expect(page.getByLabel('Изменить факт памяти')).toHaveCount(1);
  await fits();
  await page.getByLabel('Изменить факт памяти').click();
  await expect(page.getByRole('dialog')).toContainText('Изменить');
});

test('Предпросмотр меняет тему без сдвига, диагностика доступна на телефоне', async ({ page }) => {
  await page.goto('/settings/appearance');
  const preview = page.getByRole('region', { name: 'Пример оформления' });
  await expect(preview).toBeVisible();
  const top = await preview.evaluate(element => element.offsetTop);
  await page.getByRole('button', { name: 'Светлая', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Светлая', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(preview.locator('.hub-wave-back')).toHaveCSS('animation-name', 'hub-tide');
  await expect.poll(() => preview.evaluate(element => element.offsetTop)).toBe(top);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/settings/app');
  const details = page.getByRole('button', { name: /Диагностика HUB-IT/ });
  await details.click();
  await expect(page.getByText(/Offline shell/).first()).toBeVisible();
  await details.click();
  await expect(details).toHaveAttribute('aria-expanded', 'false');
});
