import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { ConversationRow } from './components/chat/ChatSidebarRows';
import { buildChatUiTokens } from './components/chat/chatUiTokens';
import useChatThreadPrefetch from './pages/chat/useChatThreadPrefetch';

const theme = createTheme();
const ui = buildChatUiTokens(theme);
const tick = () => new Promise(resolve => requestAnimationFrame(resolve));

window.rehearse = async count => {
  const container = document.getElementById('list');
  const root = createRoot(container);
  const items = Array.from({ length: count }, (_, i) => ({
    kind: 'group', id: `r${i}`, title: `Group ${i}`, unread_count: i % 7,
    last_message_preview: `Test ${i}`, last_message_at: '2025-05-01T12:00:00Z',
  }));
  const requests = [];
  let opened = '';
  let setActive;
  // Hold all requests open: a click must share a prefetch, not start another.
  const pending = [];
  window.bootstrap = (id, params, { signal }) => new Promise(resolve => {
    requests.push(id);
    pending.push(() => resolve({ items: [], has_older: false }));
    signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  function Sidebar() {
    const threadPrefetchAbortControllersRef = useRef(new Map());
    const [active, update] = useState('r0');
    setActive = update;
    const { prefetchThreadBootstrap } = useChatThreadPrefetch({
      threadPrefetchAbortControllersRef, userCacheId: 'profile', staleTimeMs: 30000,
    });
    const open = useRef(id => {
      opened = id;
      void prefetchThreadBootstrap(id);
      update(id);
    });
    return items.map((item, index) => (
      <ConversationRow key={item.id} item={item} theme={theme} ui={ui} index={index} reducedMotion
        active={active === item.id} onPrefetchConversation={prefetchThreadBootstrap} onOpenConversation={open.current} />
    ));
  }
  const started = performance.now();
  flushSync(() => root.render(<ThemeProvider theme={theme}><Sidebar /></ThemeProvider>));
  const rows = container.querySelectorAll('button[data-chat-active]');
  const mountMs = Math.round(performance.now() - started);
  const fire = (i, type) => rows[i].dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
  for (let i = 1; i <= 30; i++) {
    fire(i, 'pointerover');
    await tick();
    fire(i, 'pointerout');
  }
  fire(31, 'pointerover');
  fire(31, 'pointerdown');
  await Promise.resolve(); // SWR calls its fetcher in the next microtask.
  const immediate = requests.includes('r31');
  rows[31].click();
  rows[32].focus();
  await Promise.resolve();
  const focused = requests.includes('r32');
  fire(31, 'pointerout');
  fire(33, 'pointerover');
  await new Promise(resolve => setTimeout(resolve, 200));
  const hovered = requests.includes('r33');
  fire(33, 'pointerout');
  const swept = requests.filter(id => Number(id.slice(1)) <= 30).length;
  pending.forEach(finish => finish());
  const samples = { select: [] };
  for (let i = 0; i < 30; i++) {
    await tick();
    const start = performance.now();
    flushSync(() => setActive(`r${i % 2}`));
    samples.select.push(+(performance.now() - start).toFixed(3));
    if (rows[i % 2].getAttribute('aria-current') !== 'page') throw Error('Selection mismatch');
  }
  return { mounted: rows.length, mountMs, requests, swept, opened, focused, hovered, immediate, samples };
};
