import process from 'node:process';
import { test, expect } from '@playwright/test';
import { getContrastRatio, getLuminance } from '@mui/material';

test.skip(process.env.E2E_LOCAL !== '1', 'Только изолированный локальный стенд');
test.beforeEach(async ({ baseURL }) => {
  test.skip(!baseURL || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseURL).hostname), 'Local portal only');
});
test.use({ actionTimeout: 20000 });

async function login(page, path) {
  const response = await page.request.post('/api/v1/auth/login', {
    data: { username: process.env.E2E_USERNAME, password: process.env.E2E_PASSWORD },
  });
  expect(response.ok()).toBeTruthy();
  await page.goto(path);
  await expect(page).toHaveURL(new RegExp(path + '$'), { timeout: 30000 });
}

const button = (root, name) => root.getByRole('button', { name, exact: true });

for (const colorScheme of ['dark', 'light']) {
  test(`Приглашение в чате — читаемые кнопки и запуск обучения (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width: 360, height: 800 });
    await login(page, '/chat');
    const offer = page.getByRole('status').filter({ hasText: 'Как устроен раздел «Чаты»?' });
    await expect(offer).toBeVisible();
    const surface = await offer.evaluate(element => globalThis.getComputedStyle(element).backgroundColor);
    expect(getLuminance(surface) < 0.18).toBe(colorScheme === 'dark');
    for (const label of ['Позже', 'Показать']) {
      const action = button(offer, label);
      await expect(action).toBeInViewport({ ratio: 1 });
      const [text, fill] = await action.evaluate(element => {
        const { color, backgroundColor } = globalThis.getComputedStyle(element);
        return [color, backgroundColor];
      });
      const background = fill === 'rgba(0, 0, 0, 0)' ? surface : fill;
      expect(getContrastRatio(text, background), label).toBeGreaterThanOrEqual(4.5);
    }
    await button(offer, 'Показать').click();
    const dialog = page.getByRole('dialog', { name: 'Обучение — Чаты' });
    await expect(dialog).toBeVisible();
    await button(dialog, 'Пример').click();
    await expect(dialog.getByRole('region', { name: 'Пример' })).toBeVisible();
    await expect(button(dialog, 'Далее')).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('ArrowRight');
    await expect(dialog.getByText(/Шаг 2 из/)).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await expect(dialog.getByText(/Шаг 1 из/)).toBeVisible();
  });
}

async function finish(page, minSteps) {
  const dialog = page.getByRole('dialog', { name: /Обучение/ });
  await expect(dialog).toBeVisible();
  let count = 1;
  while (count <= 10) {
    await expect(dialog.getByText('Шаг ' + count + ' из ', { exact: false })).toBeVisible();
    await expect(dialog).toBeInViewport({ ratio: 0.99 });
    if (await dialog.getByText('Проверьте себя').isVisible()) break;
    if (await button(dialog, 'Завершить').isVisible()) break;
    await button(dialog, 'Далее').click();
    count += 1;
  }
  expect(count).toBeGreaterThanOrEqual(minSteps);
  await expect(dialog.getByText('Проверьте себя')).toBeVisible();
  await button(dialog, 'Завершить').click();
  await expect(dialog).toBeHidden();
}

test('Снимки при отказе WebP, запуск с карточки и прогресс после перезагрузки', async ({ page }) => {
  await page.route('**/about/*.webp', route => route.fulfill({ status: 404 }));
  await login(page, '/settings/about');
  const gallery = page.getByRole('region', { name: 'Обучение в HUB-IT' });
  await expect(gallery).toBeVisible();
  const shot = gallery.getByRole('button', { name: /Увеличить изображение.*Главная/ });
  await expect.poll(() => shot.locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
  await shot.click();
  await expect.poll(() => page.locator('dialog[open] img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await button(gallery, 'Начать обучение — Главная').click();
  await expect(page).toHaveURL(/\/dashboard$/);
  const dialog = page.getByRole('dialog', { name: /Обучение/ });
  await button(dialog, 'Далее').click();
  await button(dialog, 'Назад').click();
  await finish(page, 3);
  await page.goto('/settings/about');
  await expect(button(gallery, 'Пройти заново — Главная')).toBeVisible();
  await button(gallery, 'Сбросить прогресс').click();
  await button(page.getByRole('dialog'), 'Сбросить').click();
  await expect(button(gallery, 'Начать обучение — Главная')).toBeVisible();
});

test('Практика в чате даёт обратную связь без отправки сообщений', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 320, height: 640 });
  const requests = [];
  page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    if (String(payload).includes('chat.send_message')) requests.push('chat.send_message');
  }));
  await login(page, '/chat');
  await button(page, 'Показать').click();
  const dialog = page.getByRole('dialog', { name: 'Обучение — Чаты' });
  await expect(dialog).toBeVisible();
  page.on('request', request => {
    if (request.method() === 'POST' && /\/messages\/?(\?|$)/.test(request.url())) requests.push(request.method());
  });
  let sawConversation = false;
  for (let i = 0; i < 10 && await button(dialog, 'Далее').isVisible(); i += 1) {
    await expect(dialog.getByText('Ответьте с цитатой')).toHaveCount(0);
    if (await dialog.getByText('Выберите нужную переписку').isVisible()) {
      sawConversation = true;
      const frame = await page.getByTestId('tour-highlight').boundingBox();
      const card = await dialog.boundingBox();
      expect(frame.y + frame.height <= card.y || card.y + card.height <= frame.y).toBe(true);
    }
    await button(dialog, 'Далее').click();
  }
  expect(sawConversation).toBe(true);
  await button(dialog, 'Переслать').click();
  await expect(dialog.getByRole('status')).toContainText('другую беседу');
  await button(dialog, 'Ответить').click();
  await expect(dialog.getByRole('status')).toContainText('Верно');
  await button(dialog, 'Завершить').click();
  await expect(dialog).toBeHidden();
  expect(requests).toEqual([]);
});

test('Отказ от подсказки, повторный запуск и переход к обучению в чате', async ({ page }) => {
  await login(page, '/tasks');
  await button(page, 'Позже').click();
  await page.reload();
  await button(page, 'Обучение — Задачи').click();
  await expect(page.getByRole('dialog', { name: /Обучение/ })).toBeVisible();
  await page.keyboard.press('n');
  await expect(page.getByRole('dialog')).toHaveCount(1);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 840 });
    const modes = width === 390 ? page.getByTestId('tasks-mobile-mode-segmented') : page.locator('[data-tour="task-modes"]');
    await expect(modes).toBeVisible();
    await expect.poll(async () => {
      const rect = await modes.boundingBox();
      const frame = await page.getByTestId('tour-highlight').boundingBox();
      return rect && frame && Math.abs(rect.y - frame.y - 4) < 2 && Math.abs(rect.x - frame.x - 4) < 2;
    }).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(button(page, 'Позже')).toHaveCount(0);
  await button(page, 'Обучение — Задачи').click();
  await finish(page, 3);
  await page.goto('/settings/about');
  await button(page, 'Начать обучение — Чаты').click();
  await finish(page, 2);
});

test('Обучение на телефоне начинается со списка чатов даже после открытой беседы', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, '/chat');
  await page.locator('[data-chat-active]').first().click();
  await expect(page.getByTestId('chat-composer-dock')).toBeVisible();
  await page.goto('/settings/about');
  await button(page, 'Начать обучение — Чаты').click();
  await expect(page.getByTestId('chat-sidebar-list-scroll')).toBeVisible();
  await finish(page, 2);
});

test('На телефоне обучение открывает категории настроек и поддерживает продолжение', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, '/settings/about');
  await button(page, 'Обучение — Настройки').click();
  const dialog = page.getByRole('dialog', { name: /Обучение/ });
  await button(dialog, 'Далее').click();
  await button(dialog, 'Пропустить').click();
  await page.goto('/settings/about');
  await button(page, 'Продолжить — Настройки').click();
  await expect(dialog.getByText(/Шаг 2 из/)).toBeVisible();
  await button(dialog, 'Назад').click();
  await finish(page, 5);
  await page.goto('/tasks');
  await button(page, 'Обучение — Задачи').click();
  await finish(page, 2);
});
