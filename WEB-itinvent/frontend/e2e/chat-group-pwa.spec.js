import { expect, test } from '@playwright/test';

test.skip(process.env.E2E_LOCAL !== '1', 'Uses the isolated chat stack');
test.use({ viewport: { width: 440, height: 956 }, isMobile: true, hasTouch: true });

async function openGroup(page, top = 62, bottom = 34) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, bottom } });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { value: true });
    localStorage.setItem('hubit:desktop-handoff', 'never');
  });
  const login = await page.request.post('/api/v1/auth/login', {
    data: { username: process.env.E2E_USERNAME, password: process.env.E2E_PASSWORD },
  });
  expect(login.ok()).toBeTruthy();
  await page.goto('/chat');
  const nav = page.getByTestId('main-layout-mobile-bottom-nav');
  await expect(nav).toBeVisible();
  const dismiss = page.getByRole('button', { name: 'Не сейчас', exact: true });
  if (await dismiss.isVisible()) await dismiss.click();
  await page.getByTestId('chat-compose-fab').click();
  await page.getByRole('menuitem', { name: 'Создать группу' }).click();
  const flow = page.getByTestId('chat-group-create-flow');
  const button = (name) => flow.getByRole('button', { name, exact: true });
  const members = flow.getByRole('checkbox');
  return { cdp, nav, flow, button, members };
}

test('phone group picker keeps search and next accessible with seven selected people', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const people = Array.from({ length: 18 }, (_, i) => ({
    id: 700 + i, full_name: 'Сотрудник' + String(i + 1).padStart(2, '0') + ' Тестовый',
    username: 'test' + i, job_title: 'Инженер',
  }));
  await page.route(/\/api\/v1\/chat\/users(\?|$)/, (route) => {
    const query = new URL(route.request().url()).searchParams.get('q') || '';
    return route.fulfill({ json: { items: people.filter((p) => p.full_name.includes(query)) } });
  });
  const { flow, button, members } = await openGroup(page, 34, 16);
  const input = flow.getByRole('textbox', { name: 'Поиск участников' });
  const results = flow.getByTestId('group-user-search-results');
  await expect(members).toHaveCount(18);
  const initial = await results.boundingBox();
  for (let i = 0; i < 7; i += 1) await members.nth(i).click();
  await expect(flow.getByText(/^Выбрано: 7\b/)).toBeVisible();
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(button('Далее')).toBeInViewport({ ratio: 1 });
  expect((await results.boundingBox()).y - initial.y).toBeLessThanOrEqual(52);
  const next = await button('Далее').boundingBox();
  expect(next.y + next.height).toBeLessThanOrEqual((await input.boundingBox()).y);
  await input.focus();
  await page.setViewportSize({ width: 390, height: 435 });
  await input.fill('Сотрудник18');
  await expect(members).toHaveCount(1);
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(members.first()).toBeInViewport({ ratio: 1 });
  await members.first().click();
  const remove = flow.getByRole('button', { name: /^Убрать Сотрудник18/ });
  await expect(remove).toBeInViewport({ ratio: 1 });
  await remove.click();
  await expect(flow.getByText(/^Выбрано: 7\b/)).toBeVisible();
  await button('Далее').click();
  await expect(flow.getByText('Участников: 7')).toBeVisible();
});

test('PWA keeps both group steps clear of the status bar and bottom navigation', async ({ page }) => {
  const { cdp, nav, flow, button, members } = await openGroup(page);
  await members.nth(0).click();
  await members.nth(1).click();
  const checkBounds = async (back, action) => {
    await expect(button(back)).toBeVisible();
    await expect(button(action)).toBeVisible();
    // The bottom bar animates into place after switching back to portrait.
    await expect.poll(async () => {
      const top = await button(back).boundingBox();
      const fab = await button(action).boundingBox();
      const bar = await nav.boundingBox();
      return Boolean(top && fab && bar && top.y >= 62 && fab.y + fab.height <= bar.y);
    }).toBe(true);
  };
  await checkBounds('Закрыть создание группы', 'Далее');
  await button('Далее').click();
  const title = flow.getByRole('textbox', { name: 'Название группы' });
  await expect(title).not.toBeFocused();
  await title.fill('Согласование реестров');
  // iOS can scroll the document on input focus if the bottom inset was reserved twice.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await checkBounds('Назад к выбору участников', 'Создать группу');
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { left: 62, right: 62, bottom: 21, top: 0 } });
  await page.setViewportSize({ width: 956, height: 440 });
  await expect(title).toHaveValue('Согласование реестров');
  await expect(flow.getByText('Участников: 2')).toBeVisible();
  await expect.poll(async () => (await button('Назад к выбору участников').boundingBox())?.x).toBeGreaterThanOrEqual(62);
  await expect.poll(async () => {
    const fab = await button('Создать группу').boundingBox();
    return fab && fab.y + fab.height <= 440 - 21 && fab.x + fab.width <= 956 - 62;
  }).toBe(true);
  await page.setViewportSize({ width: 440, height: 956 });
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 62, bottom: 34, left: 0, right: 0 } });
  await checkBounds('Назад к выбору участников', 'Создать группу');
  await button('Назад к выбору участников').click();
  await button('Далее').click();
  await expect(title).toHaveValue('Согласование реестров');
  await button('Создать группу').click();
  await expect(flow).toBeHidden();
  await expect(page.getByTestId('chat-mobile-thread-screen')).toBeVisible();
});
