/* global localStorage, document, URL, getComputedStyle */
import { expect, test } from '@playwright/test';
import process from 'node:process';

test.skip(process.env.E2E_LOCAL !== '1', 'Изолированный стенд HUB');
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  const user = {
    id: 740, role: 'admin', username: 'test_motion', full_name: 'Тест HUB', is_active: true,
    permissions: ['settings.users.manage', 'settings.sessions.manage', 'chat.ai.use'],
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
    if (path.endsWith('/auth/users')) json = [
      { id: 8, role: 'user', full_name: 'Анна Орлова', username: 'a.orlova', is_active: true,
        department: 'Отдел проектирования', auth_source: 'ldap', mailbox_email: 'a.orlova@example.org' },
      { id: 9, role: 'user', full_name: 'Алексей Волков', username: 'volkov', is_active: false,
        department: 'Служба поддержки', auth_source: 'local' },
    ];
    if (path.endsWith('/auth/me')) json = user;
    if (path.endsWith('/database/current')) json = { id: 'ITINVENT', name: 'HUB' };
    return route.fulfill({ json });
  });
});


const fits = async page => {
  const size = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  expect(size[0]).toBeLessThanOrEqual(size[1]);
};

test('На компьютере настройки сразу под шапкой, пример меняется до сохранения', async ({page}) => {
  await page.goto('/settings/appearance');
  const example = page.getByLabel('Пример оформления');
  await expect(example).toBeVisible();
  expect((await example.boundingBox()).y).toBeLessThan(150);
  await page.getByRole('button', { name: 'Светлая', exact: true }).click();
  const light = await example.evaluate(el => getComputedStyle(el).backgroundColor);
  await page.getByRole('button', { name: 'Тёмная', exact: true }).click();
  await expect.poll(() => example.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(light);
  await page.getByRole('slider').press('ArrowRight');
  await expect(page.getByText('105%')).toBeVisible();
  await expect(page.getByRole('button', {name:'Сохранить нижнее меню'})).toBeInViewport();
  await page.getByTestId('mobile-bottom-nav-option-mail').click();
  await expect(page.getByText('Выбрано 3 из 4')).toBeVisible();
  await page.getByTestId('account-category-about').click();
  await expect(page).toHaveURL(/settings\/about/);
  await fits(page);
});

test('Поиск по описанию, смена раздела и фильтрация пользователей независимы', async ({page}) => {
  await page.goto('/admin/users');
  const search = page.getByRole('searchbox', { name: 'Поиск по разделам' });
  await expect(page.getByText('Анна Орлова')).toBeVisible();
  const lesson = page.getByRole('button', {name:'Обучение — Администрирование'});
  await expect(lesson).toHaveCount(1);
  await lesson.click();
  await expect(page.getByRole('dialog',{name:/Обучение/})).toBeVisible();
  await page.keyboard.press('Escape');
  await search.fill('несуществующий');
  await expect(page.getByText('Разделы не найдены')).toBeVisible();
  await search.press('Escape');
  await expect(page.getByTestId('account-category-system')).toBeInViewport();
  await search.fill('активные входы');
  await expect(page.getByTestId('account-category-users')).toHaveCount(0);
  await search.press('Enter');
  await expect(page).toHaveURL(/admin\/sessions/);
  await search.fill('учетные');
  const users = page.getByTestId('account-category-users');
  await users.press('Enter');
  await expect(users).toHaveAttribute('aria-current','page');
  await expect(users).toBeFocused();
  await page.getByRole('searchbox',{name:'Поиск пользователя'}).fill('Орлова');
  await expect(page.getByText('Анна Орлова')).toBeVisible();
  await expect(page.getByText('Алексей Волков')).toHaveCount(0);
  await fits(page);
});

test('Узкое окно, возврат к разделам и доступ к действиям без прокрутки вбок', async ({page})=>{
  await page.setViewportSize({width:360,height:740});
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto('/admin');
  const users = page.getByTestId('account-category-users');
  await users.click();
  const back = page.getByRole('button',{name:'Все категории'});
  await expect(back).toBeFocused();
  const heading = page.getByRole('heading', { level: 1, name: 'Пользователи' });
  await expect(heading).toBeVisible();
  expect(await heading.evaluate(el => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1)).toBe(true);
  const row = page.getByRole('row').filter({ hasText: 'Анна Орлова' });
  await expect(row).toBeVisible();
  const menu = row.getByRole('button',{name:'Действия с пользователем'});
  await expect(menu).toBeInViewport({ratio: 1});
  await expect.poll(() => menu.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(360);
  expect(await row.evaluate(el => el.closest('table').scrollWidth <= el.closest('table').parentElement.clientWidth)).toBe(true);
  await menu.click();
  await expect(page.getByText('Открыть',{exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await fits(page);
  await back.click();
  await expect(users).toBeFocused();
  await page.goto('/settings');
  await page.getByTestId('account-category-appearance').click();
  await expect(page.getByLabel('Пример оформления')).toBeVisible();
  await fits(page);
  await back.click();
  await expect(page.getByTestId('account-category-appearance')).toBeFocused();
  await page.getByTestId('account-category-notifications').press('Enter');
  await expect(back).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Уведомления', level: 1 })).toHaveCSS('animation-name','none');
});
test('Уведомления в две колонки на большом экране и в одну на телефоне', async ({page}) => {
  await page.goto('/settings/notifications');
  const chat = page.getByText('Получать уведомления о чатах');
  const other = page.getByText('Другие события',{exact:true});
  await expect(chat).toBeVisible();
  await expect(other).toBeVisible();
  expect((await other.boundingBox()).x).toBeGreaterThan((await chat.boundingBox()).x + 160);
  await page.setViewportSize({width:320,height:680});
  await expect.poll(async () => (await other.boundingBox()).y - (await chat.boundingBox()).y).toBeGreaterThan(150);
  await fits(page);
});
