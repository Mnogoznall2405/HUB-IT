// WEB-15/16 web reference: in-chat search filters + pagination.
import { createStand } from './web_driver.mjs';

const stand = await createStand({ width: 1280, height: 720, scheme: 'dark', outDir: '../screenshots/after/web-parity/WEB-15' });
const { page } = stand;
const dialog = () => page.getByRole('dialog').filter({ hasText: 'Поиск по сообщениям' }).first();

try {
  await stand.login();
  await stand.openChat('IT-отдел', { folderTab: 'Беседы' });
  // Кнопка поиска в заголовке треда
  await page.locator('[aria-label="Поиск по сообщениям"]').first().click();
  await dialog().waitFor({ state: 'visible', timeout: 10_000 });
  await page.waitForTimeout(600);
  await stand.shot('web-search-open.png');

  // Текстовый поиск
  const input = dialog().locator('input').first();
  await input.fill('обновления');
  await page.waitForTimeout(1400);
  await stand.shot('web-search-text.png');
  const textHits = await dialog().locator('button, [role="button"]').count();
  console.log('text query hits-ish:', textHits);

  // Фильтр по типу «Ссылки» без текста (web chip toggle)
  await input.fill('');
  const chip = dialog().getByRole('button', { name: 'Ссылки', exact: true }).first();
  if (await chip.count()) {
    await chip.click();
    await page.waitForTimeout(1400);
    await stand.shot('web-search-kind-link.png');
    console.log('kind chip clicked');
  } else {
    console.log('chip Ссылки not found');
  }

  // Пагинация на длинной ленте
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  await stand.openChat('E2E Длинная лента', { folderTab: 'Беседы' });
  await page.locator('[aria-label="Поиск по сообщениям"]').first().click();
  await dialog().waitFor({ state: 'visible', timeout: 10_000 });
  await dialog().locator('input').first().fill('автоподгрузку');
  await page.waitForTimeout(1600);
  const cards1 = await dialog().locator('[class*="SearchResult"], .MuiCard-root, .MuiPaper-root').count();
  await stand.shot('web16-search-page1.png');
  const more = dialog().getByRole('button', { name: 'Показать ещё', exact: true }).first();
  console.log('hasMoreBtn:', await more.count());
  if (await more.count()) {
    await more.click();
    await page.waitForTimeout(1600);
    const outDir16 = '../screenshots/after/web-parity/WEB-16';
    const { mkdirSync } = await import('node:fs');
    mkdirSync(outDir16, { recursive: true });
    await page.screenshot({ path: outDir16 + '/web16-search-page2.png' });
    console.log('page2 captured');
  }
} finally {
  await stand.close();
}
