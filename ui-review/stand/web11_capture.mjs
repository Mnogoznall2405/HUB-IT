// WEB-11 web reference: long thread autoload, visible-message anchor,
// keyboard scroll, one failure + manual retry. Runs against the local
// E2E stack (backend :18001, vite :5174) seeded with the long conv
// "E2E Длинная лента" (146 messages).
import { createStand } from './web_driver.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '../screenshots/after/web-parity/WEB-11');
fs.mkdirSync(OUT, { recursive: true });

const stand = await createStand({ width: 1280, height: 720, scheme: 'dark', outDir: OUT });
const { page } = stand;
const log = (m) => console.log(`[web11] ${m}`);
const dump = (name, obj) => fs.writeFileSync(path.join(OUT, name), JSON.stringify(obj, null, 2));

const scrollInfo = () => page.evaluate(() => {
  const sc = document.querySelector('[data-testid="chat-thread-scroll"]');
  const rows = [...document.querySelectorAll('[data-testid="chat-thread-content"] [data-message-id]')];
  const scTop = sc ? sc.getBoundingClientRect().top : 0;
  const visible = rows
    .map((el) => ({ id: el.getAttribute('data-message-id'), top: el.getBoundingClientRect().top - scTop }))
    .filter((r) => r.top >= -2);
  return {
    count: rows.length,
    scrollTop: sc?.scrollTop ?? null,
    scrollHeight: sc?.scrollHeight ?? null,
    clientHeight: sc?.clientHeight ?? null,
    hiddenOlder: document.querySelector('[data-testid="chat-thread-content"]')?.getAttribute('data-hidden-older'),
    firstVisible: visible[0] ?? null,
    loadingPill: [...document.querySelectorAll('div,span')].some((n) => n.textContent === 'Загрузка истории...'),
    showOlderButton: [...document.querySelectorAll('button')].some((n) => n.textContent.includes('Показать ранние сообщения')),
  };
});

const waitCount = async (n, ms = 20000) => {
  await page.waitForFunction(
    (expected) => document.querySelectorAll('[data-testid="chat-thread-content"] [data-message-id]').length === expected,
    n, { timeout: ms });
};

await stand.login();
await stand.openChat('E2E Длинная лента', { folderTab: 'Беседы' });
await page.waitForTimeout(1500);

const s0 = await scrollInfo();
log(`initial: count=${s0.count} hidden=${s0.hiddenOlder} scrollTop=${s0.scrollTop} scrollH=${s0.scrollHeight}`);
await stand.shot('web-dark-1280x720-initial.png');

// --- cycle 1: scroll to top, autoload page 2, anchor check ---
await page.evaluate(() => { document.querySelector('[data-testid="chat-thread-scroll"]').scrollTop = 0; });
await page.waitForTimeout(300);
const pre1 = await scrollInfo();
log(`pre-load1: first=${pre1.firstVisible?.id} y=${pre1.firstVisible?.top.toFixed(1)} top=${pre1.scrollTop}`);
await waitCount(s0.count + 50);
await page.waitForFunction(() => ![...document.querySelectorAll('div,span')].some((n) => n.textContent === 'Загрузка истории...'), { timeout: 20000 });
const post1 = await scrollInfo();
const row1 = await page.evaluate((mid) => {
  const sc = document.querySelector('[data-testid="chat-thread-scroll"]');
  const el = document.querySelector(`[data-message-id="${mid}"]`);
  return el ? el.getBoundingClientRect().top - sc.getBoundingClientRect().top : null;
}, pre1.firstVisible.id);
log(`post-load1: count=${post1.count} hidden=${post1.hiddenOlder} anchor ${pre1.firstVisible.id} y ${pre1.firstVisible.top.toFixed(1)} -> ${row1?.toFixed(1)} (delta=${(row1 - pre1.firstVisible.top).toFixed(1)})`);

// --- cycle 2: scroll to top again, autoload page 3 ---
await page.evaluate(() => { document.querySelector('[data-testid="chat-thread-scroll"]').scrollTop = 0; });
await page.waitForTimeout(300);
const pre2 = await scrollInfo();
log(`pre-load2: first=${pre2.firstVisible?.id} y=${pre2.firstVisible?.top.toFixed(1)} top=${pre2.scrollTop}`);
await waitCount(s0.count + 100);
const post2 = await scrollInfo();
const row2 = await page.evaluate((mid) => {
  const sc = document.querySelector('[data-testid="chat-thread-scroll"]');
  const el = document.querySelector(`[data-message-id="${mid}"]`);
  return el ? el.getBoundingClientRect().top - sc.getBoundingClientRect().top : null;
}, pre2.firstVisible.id);
log(`post-load2: count=${post2.count} hidden=${post2.hiddenOlder} anchor ${pre2.firstVisible.id} y ${pre2.firstVisible.top.toFixed(1)} -> ${row2?.toFixed(1)} (delta=${(row2 - pre2.firstVisible.top).toFixed(1)})`);

// --- exhaust: scroll top until count stops growing (max 4 rounds) ---
for (let i = 0; i < 4; i++) {
  const cur = await scrollInfo();
  await page.evaluate(() => { document.querySelector('[data-testid="chat-thread-scroll"]').scrollTop = 0; });
  await page.waitForTimeout(1800);
  const next = await scrollInfo();
  log(`exhaust round ${i}: ${cur.count} -> ${next.count} hidden=${next.hiddenOlder} btn=${next.showOlderButton}`);
  if (next.count === cur.count) break;
}
const final = await scrollInfo();
log(`final: count=${final.count} hidden=${final.hiddenOlder} showBtn=${final.showOlderButton} top=${final.scrollTop}`);
await stand.shot('web-dark-1280x720-history-top.png');

// --- keyboard: PageUp/PageDown on the thread ---
await page.evaluate(() => { document.querySelector('[data-testid="chat-thread-scroll"]').scrollTop = 400; });
await page.waitForTimeout(250);
const kbBefore = (await scrollInfo()).scrollTop;
await page.mouse.move(640, 360);
await page.mouse.click(640, 360); // ensure thread area focus context
await page.keyboard.press('PageUp');
await page.waitForTimeout(400);
const kbAfter = (await scrollInfo()).scrollTop;
log(`keyboard PageUp: scrollTop ${kbBefore?.toFixed(0)} -> ${kbAfter?.toFixed(0)} (moved=${Math.abs(kbAfter - kbBefore) > 2})`);

// --- failure + manual retry on web ---
// Fresh reload resets has_more; block only the older-page request, scroll to
// top → autoload fails → loading pill disappears, sentinel falls back to the
// manual "Показать ранние сообщения" button (the web retry affordance).
await page.reload();
await stand.openChat('E2E Длинная лента', { folderTab: 'Беседы' });
await page.waitForTimeout(1200);
const beforeErr = await scrollInfo();
log(`before error-test: count=${beforeErr.count}`);

await page.route(/chat\/conversations\/[^/]+\/messages\?.*before_message_id/, (route) => route.abort('connectionfailed'));
await page.evaluate(() => { document.querySelector('[data-testid="chat-thread-scroll"]').scrollTop = 0; });
await page.waitForTimeout(2500);
const errInfo = await scrollInfo();
log(`after failed older-load: count=${errInfo.count} loadingPill=${errInfo.loadingPill} showBtn=${errInfo.showOlderButton}`);
await stand.shot('web-dark-1280x720-older-error.png');

await page.unroute(/chat\/conversations\/[^/]+\/messages\?.*before_message_id/);
// manual retry via the sentinel button
const btn = page.getByRole('button', { name: 'Показать ранние сообщения' });
if (await btn.count()) {
  await btn.first().click();
  await page.waitForFunction(
    (expected) => document.querySelectorAll('[data-testid="chat-thread-content"] [data-message-id]').length >= expected,
    Math.min(beforeErr.count + 50, 146), { timeout: 20000 });
  const afterRetry = await scrollInfo();
  log(`after retry: count=${afterRetry.count} hidden=${afterRetry.hiddenOlder}`);
} else {
  log('retry button not found!');
}

dump('web11-measures.json', {
  initial: s0, pre1, post1, anchor1: { id: pre1.firstVisible.id, before: pre1.firstVisible.top, after: row1 },
  pre2, post2, anchor2: { id: pre2.firstVisible.id, before: pre2.firstVisible.top, after: row2 },
  keyboard: { before: kbBefore, after: kbAfter },
  error: errInfo,
});
await stand.close();
log('done');
