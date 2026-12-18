import { Profiler, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import ChatMessageList from './components/chat/ChatMessageList';
import { buildChatUiTokens } from './components/chat/chatUiTokens';
import { getChatThreadRenderWindow } from './lib/chat/chatThreadRenderWindow';
import { upsertThreadMessagesInList } from './pages/chat/chatThreadMessageMerge';
import { withStableThreadMessageRenderKey } from './pages/chat/chatOptimisticMessages';

const make = n => ({
  id: `m-${n}`, conversation_id: 'room', conversation_seq: n, client_message_id: `client-${n}`,
  sender: { id: (n % 3) + 1, full_name: `Reader ${n % 3}` }, is_own: n % 3 === 0,
  body: `Message ${n} ${'sample '.repeat(1 + n % 12)}`, kind: 'text', body_format: 'plain',
  created_at: new Date(Date.UTC(2025, 0, 1) + 90000 * n).toISOString(), renderKey: `m-${n}`,
});
const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const config = { activeConversationId: 'room', withStableMessageRenderKey: withStableThreadMessageRenderKey };
const theme = createTheme();
const node = id => document.querySelector(`[data-message-id="${id}"]`);

window.rehearse = async count => {
  const container = document.getElementById('list');
  const root = createRoot(container);
  const props = {
    theme, ui: buildChatUiTokens(theme), activeConversation: { id: 'room', kind: 'group' },
    currentUserId: 1, unreadAnchorId: '', threadScrollRef: { current: container },
  };
  let messages = Array.from({ length: count }, (_, i) => make(i + 101));
  const samples = {};
  const note = (key, ms) => (samples[key] ??= []).push(+ms.toFixed(4));
  let maxMounted = 0;
  let recording = false;
  const onRender = (_, phase, ms) => { if (recording && phase === 'update') note('react', ms); };
  let update;
  function Thread() {
    const [rows, setRows] = useState(messages);
    update = setRows;
    return (
      <Profiler id="thread" onRender={onRender}>
        <ChatMessageList {...props} messages={rows} />
      </Profiler>
    );
  }
  const render = () => {
    flushSync(() => {
      if (update) update(messages);
      else root.render(<ThemeProvider theme={theme}><Thread /></ThemeProvider>);
    });
    maxMounted = Math.max(maxMounted, container.querySelectorAll('[data-message-id]').length);
  };
  render();
  container.scrollTop = container.scrollHeight;
  await frame();
  const controller = getChatThreadRenderWindow(container);
  const check = () => {
    if (!node(messages.at(-1).id)) throw Error('Tail missing');
    const content = container.querySelector('[data-testid="chat-thread-content"]');
    if (Number(content.dataset.hiddenOlder) + content.querySelectorAll('[data-message-id]').length !== messages.length) {
      throw Error('Window length mismatch');
    }
  };
  check();
  const longTasks = [];
  const observer = new PerformanceObserver(entries => longTasks.push(...entries.getEntries().map(e => e.duration)));
  observer.observe({ type: 'longtask' });
  for (let i = -8; i < 40; i++) {
    const incoming = make(messages.at(-1).conversation_seq + 1);
    recording = i >= 0;
    const start = performance.now();
    messages = upsertThreadMessagesInList(messages, incoming, config);
    const merged = performance.now();
    render();
    const rendered = performance.now();
    container.scrollTop = container.scrollHeight;
    await frame();
    if (recording) {
      note('merge', merged - start);
      note('commit', rendered - merged);
      note('toFrame', performance.now() - start);
    }
    check();
    if (!node(incoming.id).textContent.includes(incoming.body.trim())) throw Error('Incorrect bubble');
  }
  recording = false;
  observer.disconnect();
  const middle = messages[Math.floor(count / 2)].id;
  flushSync(() => controller.ensureMessageRendered(middle, () => node(middle).scrollIntoView({ block: 'center' })));
  await frame();
  const found = Boolean(node(middle));
  const before = node(middle).getBoundingClientRect().top;
  messages = [...Array.from({ length: 50 }, (_, i) => make(51 + i)), ...messages];
  render();
  await frame();
  const anchorShift = Math.abs(node(middle).getBoundingClientRect().top - before);
  flushSync(() => controller.showLatest());
  await frame();
  const returned = Boolean(node(messages.at(-1).id));
  check();
  // Measure page reconciliation separately; do not include input generation or rendering.
  const page = Array.from({ length: 50 }, (_, i) => make(messages.at(-1).conversation_seq + 1 + i));
  for (let i = -3; i < 24; i++) {
    const start = performance.now();
    const next = upsertThreadMessagesInList(messages, page, config);
    if (i >= 0) note('mergePage', performance.now() - start);
    if (next.length !== messages.length + 50 || next.at(-1).id !== page.at(-1).id) throw Error('Bad page');
  }
  return { maxMounted, found, returned, anchorShift, longTasks, samples };
};
