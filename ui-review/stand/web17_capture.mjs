// WEB-17 web reference: sidebar search sections (Люди/Чаты), open result
// from another chat, return without losing draft.
import { createStand } from './web_driver.mjs';

const stand = await createStand({ width: 1280, height: 720, scheme: 'dark', outDir: '../screenshots/after/web-parity/WEB-17' });
const { page } = stand;

try {
  await stand.login();
  // Открываем чат, чтобы сайдбар был виден в широком окне
  await stand.openChat('IT-отдел', { folderTab: 'Беседы' });

  // Черновик в текущем диалоге — проверим, что переживает переход по результату поиска
  const composer = page.getByPlaceholder('Напишите сообщение…');
  await composer.fill('черновик web17');
  await page.waitForTimeout(500);

  // Сайдбар-поиск: поле «Поиск» в шапке списка чатов
  const searchInput = page.locator('input[placeholder*="Поиск" i]').first();
  await searchInput.fill('E2E');
  await page.waitForTimeout(1500);
  await stand.shot('web-sidebar-search-sections.png');

  // Читаем секции выдачи
  const body = await page.locator('body').innerText();
  console.log('has Люди:', body.includes('Люди'), '| has Чаты:', body.includes('Чаты'),
    '| has Ничего не найдено:', body.includes('Ничего не найдено'));

  // Клик по результату из другого чата (строка «E2E Длинная лента»)
  const chatRow = page.getByText('E2E Длинная лента', { exact: false }).last();
  if (await chatRow.count()) {
    await chatRow.click();
    await page.waitForTimeout(1500);
    await stand.shot('web-opened-other-chat.png');
    const compVal = await composer.inputValue().catch(() => '(n/a)');
    console.log('composer after switch:', JSON.stringify(compVal));
  } else {
    console.log('chat row E2E Длинная лента not found');
  }

  // Возврат в исходный чат — черновик должен остаться
  await stand.openChat('IT-отдел', { folderTab: 'Беседы' });
  await page.waitForTimeout(800);
  const back = await composer.inputValue().catch(() => '(n/a)');
  console.log('composer after return:', JSON.stringify(back));
  await stand.shot('web-back-draft.png');
} finally {
  await stand.close();
}
