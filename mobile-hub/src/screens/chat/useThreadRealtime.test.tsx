import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { useRef, useState } from 'react';
import type { ChatConversationSummary, ChatMessage } from '../../api/types';
import type { ChatMessageEnterKind } from '../../components/chat/ChatMessageEnterMotion';
import { useThreadRealtime } from './useThreadRealtime';

const mockSocketHandlers = new Map<string, Set<(payload: unknown) => void>>();
let mockSocketStatus = 'connected';
const emitSocket = (event: string, payload: unknown) => {
  if (event === 'status') mockSocketStatus = String(payload);
  mockSocketHandlers.get(event)?.forEach((handler) => handler(payload));
};

jest.mock('../../chat/chatSocket', () => ({
  shouldUseChatHttpFallback: (status: string) => ['offline', 'error', 'reconnecting'].includes(status),
  chatSocket: {
    getStatus: () => mockSocketStatus,
    on: jest.fn((event: string, handler: (payload: unknown) => void) => {
      if (!mockSocketHandlers.has(event)) mockSocketHandlers.set(event, new Set());
      mockSocketHandlers.get(event)!.add(handler);
      return () => mockSocketHandlers.get(event)?.delete(handler);
    }),
    connect: jest.fn(async () => undefined),
    subscribeInbox: jest.fn(),
    subscribeConversation: jest.fn(),
    unsubscribeConversation: jest.fn(),
    sendTyping: jest.fn(),
    watchPresence: jest.fn(),
  },
}));

// The poll only syncs while this conversation is the active one; the id is
// switchable per test, everything else in the module stays real.
const mockActiveConversation = { id: '' };
jest.mock('../../chat/chatActiveConversation', () => ({
  ...jest.requireActual('../../chat/chatActiveConversation'),
  getActiveNativeChatConversationId: () => mockActiveConversation.id,
}));

// Effect dependencies must keep a stable identity across renders, exactly like
// the screen's useCallback versions — otherwise every render re-subscribes.
const loadInitial = jest.fn(async () => undefined);
const acknowledge = jest.fn(async () => undefined);
const syncLatestMessages = jest.fn(async () => undefined);
const markRead = jest.fn();
const requestBottomAnchor = jest.fn();

type HarnessProps = {
  conversationId: string;
  userId?: number;
  offlineMode?: boolean;
  hasNewer?: boolean;
};

function useHarness(props: HarnessProps) {
  const mountedRef = useRef(true);
  const markedReadRef = useRef('');
  const knownMessageIdsRef = useRef(new Set<string>());
  const messageAnimationReadyRef = useRef(false);
  const messageEnterMotionsRef = useRef(new Map<string, ChatMessageEnterKind>());
  const nearBottomRef = useRef(!props.hasNewer);
  const loadGenerationRef = useRef(0);
  const typingIdleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingActiveRef = useRef(false);
  const pendingAnchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const uploadControllersRef = useRef(new Map<string, AbortController>());
  const downloadControllersRef = useRef(new Map<string, AbortController>());
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversation, setConversation] = useState<ChatConversationSummary | null>(null);
  const [newMessageCount, setNewMessageCount] = useState(0);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const realtime = useThreadRealtime({
    conversationId: props.conversationId,
    acknowledge,
    userId: props.userId ?? 1,
    offlineMode: props.offlineMode ?? false,
    hasNewer: props.hasNewer ?? false,
    mountedRef,
    markedReadRef,
    knownMessageIdsRef,
    messageAnimationReadyRef,
    messageEnterMotionsRef,
    nearBottomRef,
    loadGenerationRef,
    typingIdleRef,
    typingActiveRef,
    pendingAnchorTimerRef,
    highlightTimerRef,
    uploadControllersRef,
    downloadControllersRef,
    loadInitial,
    syncLatestMessages,
    markRead,
    requestBottomAnchor,
    setMessages,
    setConversation,
    setNewMessageCount,
    setShowJumpToBottom,
  });
  return { realtime, messages, newMessageCount, showJumpToBottom, nearBottomRef };
}

const incomingMessage = (id: string, seq: number, conversationId = 'conversation-1') => ({
  type: 'chat.message.created',
  payload: {
    message: {
      id,
      conversation_id: conversationId,
      conversation_seq: seq,
      sender_user_id: 2,
      sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
      body_text: `body-${id}`,
      created_at: '2026-08-23T08:00:00Z',
    },
  },
});

const typingStarted = (userId: number, expiresInMs?: number, conversationId = 'conversation-1') => ({
  type: 'chat.typing.started',
  conversation_id: conversationId,
  payload: {
    user_id: userId,
    sender_name: 'Мария',
    is_typing: true,
    ...(expiresInMs !== undefined ? { expires_in_ms: expiresInMs } : {}),
  },
});

beforeEach(() => {
  mockSocketStatus = 'connected';
  mockSocketHandlers.clear();
  // These tests model a focused (topmost) thread screen.
  mockActiveConversation.id = 'conversation-1';
});

it('merges a fresh socket message while the window is attached to the bottom', async () => {
  const view = await renderHook((props: HarnessProps) => useHarness(props), {
    initialProps: { conversationId: 'conversation-1' },
  });

  await act(async () => {
    emitSocket('chat.message.created', incomingMessage('m-1', 1));
    emitSocket('chat.message.created', incomingMessage('m-2', 2));
  });

  expect(view.result.current.messages.map((item) => item.id)).toEqual(['m-2', 'm-1']);
  expect(view.result.current.newMessageCount).toBe(0);
  expect(markRead).toHaveBeenCalledTimes(2);
  expect(requestBottomAnchor).toHaveBeenCalled();
});

it('keeps the read receipt when an own send from another device is replayed', async () => {
  const view = await renderHook((props: HarnessProps) => useHarness(props), {
    initialProps: { conversationId: 'conversation-1' },
  });
  const created = {
    type: 'chat.message.created',
    conversation_id: 'conversation-1',
    payload: {
      id: 'other-device', conversation_id: 'conversation-1', client_message_id: 'client-1',
      sender: { id: 1, username: 'alice' }, body: 'sent elsewhere', conversation_seq: 1,
      is_own: true, delivery_status: 'sent', read_by_count: 0, payload_mode: 'lean',
      created_at: '2026-08-23T08:00:00Z',
    },
  };
  await act(async () => emitSocket('chat.message.created', created));
  expect(view.result.current.messages).toMatchObject([{ id: 'other-device', is_own: true }]);
  await act(async () => emitSocket('chat.message.read', {
    conversation_id: 'conversation-1',
    payload: { message_id: 'other-device', reader_user_id: 2, read_by_count: 1, delivery_status: 'read' },
  }));
  expect(view.result.current.messages[0].delivery_status).toBe('read');
  await act(async () => emitSocket('chat.message.created', created));
  expect(view.result.current.messages).toMatchObject([
    { id: 'other-device', is_own: true, delivery_status: 'read', read_by_count: 1 },
  ]);
  expect(requestBottomAnchor).toHaveBeenCalledTimes(1);
  expect(view.result.current.newMessageCount).toBe(0);
});

// T4: in a detached history window (hasNewer — e.g. a mid-history slice reached
// via search jump) a new message must not be merged at data[0]; it only counts
// towards the jump-to-bottom badge and is fetched with the gap.
it('does not merge a fresh message into a detached history window (T4)', async () => {
  const view = await renderHook((props: HarnessProps) => useHarness(props), {
    initialProps: { conversationId: 'conversation-1' },
  });
  await act(async () => {
    emitSocket('chat.message.created', incomingMessage('m-1', 1));
  });
  expect(view.result.current.messages.map((item) => item.id)).toEqual(['m-1']);
  expect(markRead).toHaveBeenCalledTimes(1);

  // focusSearchResult-style jump: window no longer reaches the bottom.
  await act(async () => {
    view.rerender({ conversationId: 'conversation-1', hasNewer: true });
    view.result.current.nearBottomRef.current = false;
  });
  await act(async () => {
    emitSocket('chat.message.created', incomingMessage('m-new', 99));
  });

  expect(view.result.current.messages.map((item) => item.id)).toEqual(['m-1']);
  expect(view.result.current.newMessageCount).toBe(1);
  expect(view.result.current.showJumpToBottom).toBe(true);
  expect(markRead).toHaveBeenCalledTimes(1);

  // own-send forces nearBottomRef back on while the slice stays detached —
  // a fresh message still must not merge or mark read, only count.
  await act(async () => {
    view.result.current.nearBottomRef.current = true;
  });
  await act(async () => {
    emitSocket('chat.message.created', incomingMessage('m-new-2', 100));
  });
  expect(view.result.current.messages.map((item) => item.id)).toEqual(['m-1']);
  expect(view.result.current.newMessageCount).toBe(2);
  expect(markRead).toHaveBeenCalledTimes(1);
});

// T10: an in-place conversationId change must drop the previous room's typing
// line and AI run status, not just their timers.
it('clears typing participants and AI status when the conversation changes in place (T10)', async () => {
  const view = await renderHook((props: HarnessProps) => useHarness(props), {
    initialProps: { conversationId: 'conversation-1' },
  });
  await act(async () => {
    emitSocket('chat.typing.started', typingStarted(2, 60_000));
    emitSocket('chat.ai.run.updated', {
      conversation_id: 'conversation-1',
      payload: { status: 'running', bot_title: 'Бот', status_text: 'Думает…' },
    });
  });
  expect(view.result.current.realtime.typingParticipants).toEqual([{ userId: 2, name: 'Мария' }]);
  expect(view.result.current.realtime.aiRunStatus).toEqual({
    botTitle: 'Бот',
    statusText: 'Думает…',
    status: 'running',
  });

  await act(async () => {
    view.rerender({ conversationId: 'conversation-2' });
  });

  expect(view.result.current.realtime.typingParticipants).toEqual([]);
  expect(view.result.current.realtime.aiRunStatus).toBeNull();

  // Events of the previous room are ignored after the switch.
  await act(async () => {
    emitSocket('chat.typing.started', typingStarted(3, undefined, 'conversation-1'));
  });
  expect(view.result.current.realtime.typingParticipants).toEqual([]);
});

// T16: the typing TTL comes from the envelope's expires_in_ms (with the
// parser's fallback), not a hardcoded 4s.
it('expires the typing indicator after the envelope expires_in_ms (T16)', async () => {
  jest.useFakeTimers();
  try {
    const view = await renderHook((props: HarnessProps) => useHarness(props), {
      initialProps: { conversationId: 'conversation-1' },
    });
    await act(async () => {
      emitSocket('chat.typing.started', typingStarted(2, 1000));
    });
    expect(view.result.current.realtime.typingParticipants).toEqual([{ userId: 2, name: 'Мария' }]);

    await act(async () => {
      jest.advanceTimersByTime(999);
    });
    expect(view.result.current.realtime.typingParticipants).toHaveLength(1);
    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(view.result.current.realtime.typingParticipants).toEqual([]);
  } finally {
    jest.useRealTimers();
  }
});

// S11: the 15s fallback poll runs only while the socket needs it and the app is
// in the foreground. A reconnect still triggers exactly one gap sync.
describe('S11: thread fallback poll', () => {
  const appStateHandlers = new Set<(state: string) => void>();

  beforeEach(() => {
    mockActiveConversation.id = 'conversation-1';
    appStateHandlers.clear();
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((type: string, handler: (state: string) => void) => {
      if (type === 'change') appStateHandlers.add(handler);
      return { remove: () => appStateHandlers.delete(handler) };
    }) as typeof AppState.addEventListener);
    syncLatestMessages.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('keeps polling when the API recovers before the socket and stops after the gap sync', async () => {
    jest.useFakeTimers();
    const view = await renderHook((props: HarnessProps) => useHarness(props), {
      initialProps: { conversationId: 'conversation-1', offlineMode: true },
    });
    emitSocket('status', 'reconnecting');
    await view.rerender({ conversationId: 'conversation-1', offlineMode: false });
    expect(view.result.current.realtime.status).toBe('reconnecting');
    expect(syncLatestMessages).toHaveBeenCalledTimes(1);
    syncLatestMessages.mockClear();
    await act(async () => { jest.advanceTimersByTime(15_000); });
    expect(syncLatestMessages).toHaveBeenCalledTimes(1);
    await act(async () => { emitSocket('status', 'connected'); });
    await act(async () => { jest.advanceTimersByTime(31_000); });
    expect(syncLatestMessages).toHaveBeenCalledTimes(2);
  });

  it('stays quiet while connected, polls while reconnecting, pauses in background and catches up on reconnect', async () => {
    jest.useFakeTimers();
    const view = await renderHook((props: HarnessProps) => useHarness(props), {
      initialProps: { conversationId: 'conversation-1' },
    });
    syncLatestMessages.mockClear();

    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(syncLatestMessages).not.toHaveBeenCalled();

    await act(async () => {
      emitSocket('status', 'reconnecting');
    });
    expect(syncLatestMessages).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(15_000);
    });
    expect(syncLatestMessages).toHaveBeenCalledTimes(2);

    await act(async () => {
      appStateHandlers.forEach((handler) => handler('background'));
    });
    syncLatestMessages.mockClear();
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(syncLatestMessages).not.toHaveBeenCalled();

    await act(async () => {
      appStateHandlers.forEach((handler) => handler('active'));
    });
    expect(syncLatestMessages).toHaveBeenCalledTimes(1);

    syncLatestMessages.mockClear();
    await act(async () => {
      emitSocket('status', 'connected');
    });
    expect(syncLatestMessages).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(syncLatestMessages).toHaveBeenCalledTimes(1);
    expect(view.result.current.realtime.status).toBe('connected');
  });
});
