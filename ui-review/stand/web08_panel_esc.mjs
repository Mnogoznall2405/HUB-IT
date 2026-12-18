// WEB-08 доп.: панель «Информация о чате» — открыта ли Esc-ом, куда возвращается фокус.
import { createStand } from './web_driver.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../screenshots/after/web-parity/WEB-08');
const focused = (page) => page.evaluate(() => {
  const el = document.activeElement;
  return el ? { tag: el.tagName, testid: el.getAttribute('data-testid'), aria: el.getAttribute('aria-label'), cls: (el.className || '').toString().slice(0, 60) } : null;
});

const W = Number(process.env.WEB_W || 1280);
const H = Number(process.env.WEB_H || 720);
const stand = await createStand({ width: W, height: H, scheme: 'dark', outDir: OUT });
const page = stand.page;
await stand.login();
await stand.openChat('E2E Пользователь');
await page.waitForTimeout(500);

await stand.openContextPanel();
console.log('panel-open', JSON.stringify(await focused(page)));
await stand.shot('web-dark-1280x720-panel-open-kbd.png');
const before = await stand.measure();
console.log('panel-state', JSON.stringify({ overlay: before.rightOverlay?.w ?? null, persistent: before.rightPersistent?.w ?? null }));

await page.keyboard.press('Escape');
await page.waitForTimeout(500);
const after = await stand.measure();
console.log('after-esc', JSON.stringify({ focus: await focused(page), overlay: after.rightOverlay?.w ?? null, persistent: after.rightPersistent?.w ?? null }));
await stand.shot('web-dark-1280x720-after-panel-esc.png');
await stand.close();
console.log('done');
