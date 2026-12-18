// Run from a disposable frontend copy, not the live checkout. See P17_SIDEBAR.md.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require('esbuild');
const { chromium } = require('playwright');
const { compile } = require('@tailwindcss/node');
const { Scanner } = require('@tailwindcss/oxide');

const entry = `
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import ChatSidebar from './src/components/chat/ChatSidebar';
import { ChatSidebarSizingContext } from './src/components/chat/ChatSidebarSizingContext';
import { buildChatUiTokens } from './src/components/chat/chatUiTokens';
import { applyChatTelegramSidebarTokens } from './src/theme/chatTelegramTheme';

const mobile = innerWidth < 600;
const theme = createTheme();
const ui = applyChatTelegramSidebarTokens(buildChatUiTokens(theme, {
  compactDesktop: !mobile, compactMobile: mobile,
}), theme);
let root, props;
const host = document.querySelector('main');
const row = i => ({
  id: String(i), title: 'Чат ' + i, kind: 'group', members: [], member_count: 3,
  last_message_preview: 'Последнее сообщение', last_message_at: '2026-03-25T10:00:00Z',
  unread_count: i % 3, is_pinned: i < 3, is_muted: i % 7 === 0,
});
const draw = (patch = {}, mode = 'expanded') => {
  props = { ...props, ...patch };
  flushSync(() => root.render(
    <ThemeProvider theme={theme}>
      <ChatSidebarSizingContext.Provider value={{ compact: mode === 'compact', collapsed: mode === 'rail' }}>
        <ChatSidebar {...props} />
      </ChatSidebarSizingContext.Provider>
    </ThemeProvider>
  ));
};
window.list = () => props.sidebarScrollRef.current;
window.rows = () => [...list().querySelectorAll('button[data-chat-active]')];
window.visible = () => {
  const box = list().getBoundingClientRect();
  return rows().filter(el => {
    const rect = el.getBoundingClientRect();
    return rect.bottom > box.top && rect.top < box.bottom;
  });
};
window.anchor = () => [visible()[0].title, visible()[0].getBoundingClientRect().top - list().getBoundingClientRect().top];
window.draw = draw;
function refresh(conversations) {
  const before = list().scrollTop;
  // Match useChatConversationsController's silent-refresh/append restore.
  requestAnimationFrame(() => { list().scrollTop = before; });
  draw({ conversations });
}
window.move = (i, removeNext = false) => {
  const items = props.conversations.slice();
  const [item] = items.splice(i, removeNext ? 2 : 1);
  refresh([{ ...item, last_message_preview: 'Обновлено' }, ...items]);
};
window.promote = (index, silent) => {
  const conversations = props.conversations.slice();
  const [item] = conversations.splice(index, 1);
  conversations.splice(3, 0, { ...item, unread_count: item.unread_count + 1, last_message_preview: 'Новое' });
  if (silent) refresh(conversations);
  else draw({ conversations });
};
window.removeFirst = () => refresh(props.conversations.slice(1));
window.append = () => refresh([...props.conversations, row(props.conversations.length)]);
window.mixed = () => {
  mount(257);
  draw({ conversations: props.conversations.map((item, i) => ({
    ...item, kind: i % 9 === 0 ? 'task' : i % 2 === 0 ? 'direct' : 'group',
    last_message_at: i % 4 ? item.last_message_at : null, unread_mention_count: i % 7 === 0 ? 1 : 0,
  })) });
  return list().scrollHeight;
};
window.mount = n => {
  root?.unmount();
  root = createRoot(host);
  window.nearEnd = 0;
  props = {
    theme, ui, compactMobile: mobile, isMobile: mobile, health: { available: true },
    user: { id: 1, full_name: 'Пользователь' }, sidebarQuery: '', searchPeople: [], searchChats: [],
    activeFolderKey: 'groups', conversations: Array.from({ length: n }, (_, i) => row(i)),
    sidebarScrollRef: { current: null }, onSidebarQueryChange() {},
    onOpenConversation: id => draw({ activeConversationId: id }),
    onActiveFolderChange: activeFolderKey => draw({ activeFolderKey }),
    onSidebarScroll: ({ currentTarget: el }) => {
      if (el.scrollHeight - el.scrollTop - el.clientHeight <= 240) window.nearEnd++;
    },
  };
  const start = performance.now();
  draw();
  const height = list().scrollHeight;
  const ms = performance.now() - start;
  return { ms, height, buttons: rows().length, stride: rows()[1].getBoundingClientRect().top - rows()[0].getBoundingClientRect().top };
};`;

async function bundle(control) {
  const result = await build({
    stdin: { contents: entry, loader: 'jsx', resolveDir: process.cwd() },
    bundle: true, write: false, minify: true, jsx: 'automatic',
    alias: { '@mui/icons-material': '@mui/icons-material/esm' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta': '{"env":{}}' },
    plugins: control ? [{
      name: 'full-map',
      setup(builder) {
        builder.onLoad({ filter: /ChatSidebarList\.jsx$/ }, () => ({
          contents: 'export default ({items, children}) => items.map((item, i) => children(item, i, false));',
        }));
      },
    }] : [],
  });
  return result.outputFiles[0].text;
}

async function checkDrift(page, mobile) {
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.evaluate(() => {
    mount(2000);
    list().scrollTop = list().scrollHeight / 2;
  });
  await settle();
  const series = async (label, count, index = 1800) => {
    const result = await page.evaluate(async ({ count, index }) => {
      const el = list();
      // An unread neighbour has the same measured shape as every promoted row.
      const row = visible().slice(1).find(button => button.dataset.chatUnread === 'true');
      row.focus({ preventScroll: true });
      const offset = () => row.getBoundingClientRect().top - el.getBoundingClientRect().top;
      const start = offset();
      let maxDrift = 0;
      let firstStep;
      for (let i = 0; i < count; i++) {
        const top = el.scrollTop;
        if (i % 4 === 1) promote(3, false); // same position: must not discard the fraction
        promote(index, i % 2 === 1); // alternate pushes and silent refresh's pixel restore
        await new Promise(requestAnimationFrame);
        if (row !== document.activeElement) throw Error('lost focus: ' + row.title);
        if (!i) firstStep = el.scrollTop - top;
        maxDrift = Math.max(maxDrift, Math.abs(offset() - start));
      }
      const height = row.closest('[role=listitem]').getBoundingClientRect().height;
      return { id: row.title, start, end: offset(), maxDrift, firstStep, height };
    }, { count, index });
    console.log({ mobile, label, count, ...result });
    assert.ok(result.maxDrift <= 1, `${label}: drift ${result.maxDrift}px`);
    assert.equal(result.firstStep, Math.round(result.height), `${label}: stale fractional correction`);
  };
  await series('promotions', 41);
  const top = await page.evaluate(() => list().scrollTop);
  await page.mouse.move(160, 450);
  await page.mouse.wheel(0, 240);
  await page.waitForFunction(top => list().scrollTop !== top, top);
  await settle();
  assert.equal(await page.evaluate(() => list().scrollTop), top + 240);
  await series('after wheel', 9);
  const height = await page.evaluate(() => list().scrollHeight);
  await page.addStyleTag({ content: '[role=listitem] > div { padding-bottom: 2px !important; }' });
  await page.waitForFunction(height => list().scrollHeight >= height + 3999, height);
  await settle();
  await series('after remeasure', 9);
  // The silent refresh restores its old pixel offset on the next frame.
  // A scroll observed after the promotion must take precedence over both writes.
  const manual = await page.evaluate(() => {
    promote(1800, true);
    list().scrollTop += 137;
    return list().scrollTop;
  });
  await settle();
  assert.equal(await page.evaluate(() => list().scrollTop), manual, 'intervening scroll lost');
  await page.evaluate(() => { list().scrollTop = list().scrollHeight; });
  await settle();
  await page.evaluate(() => promote(1999, false));
  await settle();
  assert.ok(await page.evaluate(() => list().scrollTop === list().scrollHeight - list().clientHeight));
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => append());
    await settle();
  }
  await series('after clamp and append', 1, 1999);
  await page.evaluate(() => draw({ activeFolderKey: 'personal', supportEntry: { title: 'Поддержка' } }));
  await settle();
  assert.equal(await page.evaluate(() => list().scrollTop), 0);
  assert.ok(await page.getByText('Поддержка', { exact: true }).isVisible());
}

async function checkAnchors(page, mobile) {
  for (const scenario of ['promote-and-delete', 'delete-above', 'one-successor', 'only-predecessor']) {
    await page.evaluate(scenario => {
      mount(240);
      const el = list();
      if (scenario === 'one-successor' || scenario === 'only-predecessor') {
        const height = scenario === 'one-successor' ? 88 : 50;
        el.style.transitionProperty = 'none';
        el.style.flex = `0 0 ${height}px`;
      }
      el.scrollTop = scenario === 'promote-and-delete' ? el.scrollHeight / 2
        : el.scrollHeight - el.clientHeight - (scenario === 'delete-above' ? 20 : 0);
    }, scenario);
    await page.waitForFunction(() => {
      const first = Number(visible()[0]?.title.split(' ')[1]);
      return first > 0 && rows().some(el => el.title === 'Чат ' + (first - 1));
    });
    const before = await page.evaluate(scenario => {
      const first = visible()[0];
      const i = Number(first.title.split(' ')[1]);
      const stable = scenario === 'promote-and-delete' ? i + 2 : scenario === 'one-successor' ? i + 1
        : scenario === 'only-predecessor' ? i - 1 : i;
      const neighbour = rows().find(el => el.title === 'Чат ' + stable);
      const offset = neighbour.getBoundingClientRect().top - list().getBoundingClientRect().top;
      first.focus({ preventScroll: true });
      if (scenario === 'delete-above') removeFirst();
      else move(i, scenario === 'promote-and-delete');
      return { focus: first.title, stable: neighbour.title, offset };
    }, scenario);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const after = await page.evaluate(stable => {
      const el = rows().find(row => row.title === stable);
      return { focus: document.activeElement.title, top: list().scrollTop,
        offset: el && el.getBoundingClientRect().top - list().getBoundingClientRect().top };
    }, before.stable);
    console.log({ mobile, scenario, before, after });
    assert.equal(after.focus, before.focus);
    if (scenario === 'only-predecessor') {
      assert.equal(before.focus, 'Чат 239');
      assert.ok(after.offset <= 0 && after.offset > -64); // clamped at the end
    } else {
      if (scenario === 'one-successor') assert.equal(before.stable, 'Чат 239');
      assert.ok(Math.abs(after.offset - before.offset) <= 1, `${scenario}: lost ${before.stable}`);
    }
    if (scenario !== 'delete-above') {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.title), 'Чат 0');
    }
  }
}

async function exercise(page, mobile, viewport, motion) {
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const focused = () => page.evaluate(() => document.activeElement.title);
  const stats = await page.evaluate(async () => {
    const jumps = [];
    for (const fraction of [.25, .75, .1, .9, .5]) {
      const start = performance.now();
      list().scrollTop = fraction * list().scrollHeight;
      do {
        await new Promise(requestAnimationFrame);
        if (performance.now() - start > 2000) throw Error('Blank viewport');
      } while (!visible().length);
      jumps.push(Math.round(performance.now() - start));
    }
    return { jumps, mounted: rows().length };
  });
  await settle();
  const title = await page.evaluate(() => visible()[3].title);
  const target = page.getByTitle(title, { exact: true });
  await page.evaluate(() => {
    list().addEventListener('click', () => {
      const start = performance.now();
      window.clickTime = new Promise(resolve => requestAnimationFrame(() => resolve(Math.round(performance.now() - start))));
    }, { capture: true, once: true });
  });
  await (mobile ? target.tap() : target.click());
  assert.equal(await target.getAttribute('aria-current'), 'page');
  stats.clickToFrame = await page.evaluate(() => window.clickTime);
  await target.focus();
  const anchor = await page.evaluate(() => anchor());
  const checkAnchor = async () => {
    const [id, offset] = await page.evaluate(() => anchor());
    assert.equal(id, anchor[0]);
    assert.ok(Math.abs(offset - anchor[1]) <= 1, `Anchor drift: ${offset - anchor[1]}`);
  };
  await page.evaluate(() => move(1800));
  await settle();
  await checkAnchor();
  assert.equal(await focused(), title);
  await page.evaluate(() => move(Number(document.activeElement.closest('[aria-posinset]').ariaPosInSet) - 1));
  await settle();
  assert.equal(await focused(), title);
  await checkAnchor();
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'Чат 1800');
  await page.setViewportSize({ ...viewport, height: viewport.height + 350 });
  if (motion && mobile) await page.waitForTimeout(300); // mobile search header transition
  await settle();
  stats.resized = await page.evaluate(() => visible().length);
  assert.ok(await page.evaluate(() => visible().at(-1).getBoundingClientRect().bottom >= list().getBoundingClientRect().bottom - 3));
  await page.evaluate(() => { list().scrollTop = list().scrollHeight; });
  if (motion && mobile) await page.waitForTimeout(300);
  await settle();
  assert.ok(await page.evaluate(() => nearEnd > 0 && visible().at(-1).title === 'Чат 1999'));
  const bottom = await page.evaluate(() => list().scrollTop);
  await page.evaluate(() => append());
  await settle();
  assert.equal(await page.evaluate(() => list().scrollTop), bottom);
  await page.evaluate(() => { list().scrollTop = list().scrollHeight; });
  await settle();
  assert.equal(await page.evaluate(() => visible().at(-1).title), 'Чат 2000');
  await page.evaluate(() => draw({ activeFolderKey: 'personal', supportEntry: { title: 'Поддержка' } }));
  if (motion) await page.waitForTimeout(550); // wait-mode exit and entrance
  await settle();
  assert.equal(await page.evaluate(() => list().scrollTop), 0);
  assert.ok(await page.getByText('Поддержка', { exact: true }).isVisible());
  assert.ok(await page.evaluate(() => visible().length > 5 && visible()[0].title === rows()[0].title));
  if (!mobile) {
    for (const mode of ['compact', 'rail']) {
      await page.evaluate(mode => {
        document.querySelector('main').style.width = mode === 'rail' ? '72px' : '176px';
        draw({}, mode);
      }, mode);
      await settle();
      assert.ok(await page.evaluate(() => rows().length < 40 && visible().length > 5));
    }
  }
  await page.evaluate(() => {
    document.querySelector('main').style.width = 'min(420px,100vw)';
    mount(110);
    rows()[0].focus();
  });
  for (let i = 1; i < 110; i++) {
    await page.keyboard.press('Tab');
    assert.equal(await focused(), `Чат ${i}`);
  }
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(), 'Чат 108');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-current')), 'page');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  assert.ok(await page.evaluate(() => !list().contains(document.activeElement)));
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(), 'Чат 109');
  console.log(JSON.stringify({ mobile, motion, anchor, ...stats, checks: 'OK' }));
}

async function main() {
  const base = path.resolve('src');
  const css = await compile(fs.readFileSync('src/index.css', 'utf8'), { base, onDependency() {} });
  const classes = new Scanner({ sources: [{ base, pattern: 'components/chat/*.{jsx,js}', negated: false }] }).scan();
  const style = css.build(classes);
  const driftOnly = process.argv[2] === '--drift';
  const anchorsOnly = process.argv[2] === '--anchors' || driftOnly;
  const B = await bundle(false);
  const scripts = anchorsOnly ? { B } : { A: await bundle(true), B, motion: B };
  const browser = await chromium.launch({ args: ['--disable-gpu-shader-disk-cache', '--disk-cache-size=1'] });
  console.log('Chromium', browser.version());
  try {
    for (const mobile of [false, true]) {
      const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
      const pages = {};
      for (const [key, script] of Object.entries(scripts)) {
        const page = pages[key] = await browser.newPage({
          viewport, isMobile: mobile, hasTouch: mobile, reducedMotion: key === 'motion' ? 'no-preference' : 'reduce', offline: true,
        });
        page.on('pageerror', error => { throw error; });
        await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1"><main style="height:100vh;width:min(420px,100vw)"></main>`);
        await page.addStyleTag({ content: style });
        await page.addScriptTag({ content: script });
      }
      if (anchorsOnly) {
        if (driftOnly) await checkDrift(pages.B, mobile);
        else await checkAnchors(pages.B, mobile);
        await pages.B.close();
        continue;
      }
      for (const n of [50, 2000]) {
        const samples = { A: [], B: [] };
        const results = {};
        for (let i = 0; i <= Number(process.argv[2] || 7); i++) {
          for (const key of i % 2 ? ['B', 'A'] : ['A', 'B']) {
            const result = await pages[key].evaluate(n => mount(n), n);
            if (i) samples[key].push(+result.ms.toFixed(1));
            results[key] = result;
          }
        }
        for (const key of ['A', 'B']) {
          const times = samples[key].sort((a, b) => a - b);
          const { height, stride, buttons } = results[key];
          console.log(JSON.stringify({ mobile, n, key, height, stride, buttons, times, median: times[Math.floor(times.length / 2)] }));
        }
        assert.equal(results.B.height, results.A.height);
        if (n === 50) assert.equal(results.B.buttons, 50);
        else assert.ok(results.B.buttons > 5 && results.B.buttons <= 40);
      }
      await exercise(pages.B, mobile, viewport, false);
      const [full, windowed] = await Promise.all([pages.A, pages.B].map(page => page.evaluate(() => mixed())));
      assert.equal(windowed, full);
      console.log({ mobile, mixedHeight: full });
      await pages.motion.evaluate(() => mount(2000));
      await pages.motion.waitForTimeout(300);
      await exercise(pages.motion, mobile, viewport, true);
      await checkAnchors(pages.B, mobile);
      await Promise.all(Object.values(pages).map(page => page.close()));
    }
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
