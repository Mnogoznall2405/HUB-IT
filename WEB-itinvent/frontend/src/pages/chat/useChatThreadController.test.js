import React, { useRef } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatAPI } from '../../api/client';
import useChatActiveThreadPolling from '../../components/chat/useChatActiveThreadPolling';
import useChatSocketEvents from '../../components/chat/useChatSocketEvents';
import { CHAT_SOCKET_STATUS_EVENT } from '../../lib/chatSocket';
import { getOrFetchSWR, peekSWRCache } from '../../lib/swrCache';
import { buildActiveThreadPollLoadOptions, shouldPollActiveThreadIncrementally } from './chatThreadTransport';
import useChatThreadController from './useChatThreadController';

vi.mock('../../api/client', () => ({
  chatAPI: {
    getThreadBootstrap: vi.fn(),
    hydrateThreadMessages: vi.fn(),
    getMessages: vi.fn(),
  },
}));

vi.mock('../../lib/chatFeature', () => ({
  CHAT_FEATURE_ENABLED: true,
  CHAT_WS_ENABLED: true,
}));

vi.mock('../../lib/debugClientLog', () => ({
  emitAgentDebugLog: vi.fn(),
}));

vi.mock('../../lib/swrCache', () => ({
  getOrFetchSWR: vi.fn(),
  invalidateSWRCacheByPrefix: vi.fn(),
  peekSWRCache: vi.fn(() => null),
  setSWRCache: vi.fn(),
}));

function RecoveryEvents({ controller, activeConversationIdRef, loadMessagesRef, pendingAnchor }) {
  const common = {
    activeConversationIdRef,
    buildActiveThreadPollLoadOptions,
    lastConversationsLoadAtRef: useRef(0),
    loadConversations: vi.fn(),
    loadMessages: controller.loadMessages,
    loadMessagesRef,
    logChatDebugRef: useRef(vi.fn()),
    messagesLoadingRef: controller.messagesLoadingRef,
    messagesRef: controller.messagesRef,
    messagesHasNewerRef: controller.messagesHasNewerRef,
  };
  useChatActiveThreadPolling({
    ...common,
    activeConversationId: activeConversationIdRef.current,
    activeThreadTransportState: 'healthy',
    conversationBootstrapComplete: true,
    lastForegroundRefreshAtRef: useRef(0),
    shouldPollActiveThreadIncrementally,
    socketStatus: 'connected',
  });
  useChatSocketEvents({
    ...common,
    conversationsLoadingRef: useRef(false),
    hasPendingInitialAnchorForConversation: () => pendingAnchor,
    socketStatusRef: useRef('disconnected'),
    skippedInitialSocketRefreshRef: useRef(true),
    logChatDebug: vi.fn(),
    setSocketStatus: vi.fn(),
    markSocketActivity: vi.fn(),
  });
  return null;
}

function Harness({
  onReady,
  linkedCardId,
  recovery = false,
  pendingAnchor = false,
  initialThreadCache = null,
  initialConversationId = 'conv-1',
  activeConversationId = 'conv-1',
  loadMessagesRef: loadMessagesRefProp,
  failedThreadMessagesRef: failedThreadMessagesRefProp,
}) {
  const internalLoadMessagesRef = useRef(null);
  const internalFailedThreadMessagesRef = useRef(new Map());
  const loadMessagesRef = loadMessagesRefProp || internalLoadMessagesRef;
  const failedThreadMessagesRef = failedThreadMessagesRefProp || internalFailedThreadMessagesRef;
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  const autoScrollRef = useRef(false);
  const autoScrollMetaRef = useRef(null);
  const conversationsRef = useRef([]);
  const threadNearBottomRef = useRef(true);
  const prependScrollRestoreRef = useRef(null);
  const threadLoadAbortRef = useRef(null);
  const threadPrefetchAbortControllersRef = useRef(new Map());
  const loadOlderInFlightCursorRef = useRef('');
  const showJumpToLatestRef = useRef(false);
  const hydratedThreadConversationIdRef = useRef('');
  const logChatDebugRef = useRef(vi.fn());
  const cancelPendingInitialAnchorRef = useRef(vi.fn());
  const scrollToMessageRef = useRef(() => false);
  const scrollThreadBottomIntoViewRef = useRef(vi.fn());
  const isInitialViewportGuardActiveRef = useRef(() => false);
  const capturePrependScrollRestoreRef = useRef(() => null);
  const resolvePendingInitialAnchorFromPayloadRef = useRef(() => false);
  const hasPendingInitialAnchorForConversationRef = useRef(() => pendingAnchor);
  const syncConversationPreviewRef = useRef(vi.fn());

  const controller = useChatThreadController({
    activeConversationId,
    linkedCardId,
    activeConversationIdRef,
    autoScrollMetaRef,
    autoScrollRef,
    cancelPendingInitialAnchorRef,
    capturePrependScrollRestoreRef,
    conversationsRef,
    failedThreadMessagesRef,
    hasPendingInitialAnchorForConversationRef,
    hydratedThreadConversationIdRef,
    initialConversationId,
    initialThreadCache,
    isInitialViewportGuardActiveRef,
    loadMessagesRef,
    loadOlderInFlightCursorRef,
    logChatDebugRef,
    notifyApiError: vi.fn(),
    prependScrollRestoreRef,
    resolvePendingInitialAnchorFromPayloadRef,
    scrollThreadBottomIntoViewRef,
    scrollToMessageRef,
    setShowJumpToLatest: vi.fn(),
    showJumpToLatestRef,
    syncConversationPreviewRef,
    threadLoadAbortRef,
    threadNearBottomRef,
    threadPrefetchAbortControllersRef,
    userCacheId: 'user-1',
  });

  React.useEffect(() => {
    onReady?.(controller);
  }, [controller, onReady]);

  return recovery
    ? React.createElement(RecoveryEvents, { controller, activeConversationIdRef, loadMessagesRef, pendingAnchor })
    : React.createElement('div', { 'data-testid': 'thread-controller-harness' });
}

describe('useChatThreadController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chatAPI.hydrateThreadMessages.mockResolvedValue({ items: [] });
    peekSWRCache.mockReturnValue(null);
    getOrFetchSWR.mockResolvedValue({
      data: {
        items: [
          { id: 'msg-1', conversation_id: 'conv-1', body: 'hello', created_at: '2026-04-28T08:00:00.000Z' },
        ],
        has_older: false,
        has_newer: false,
        viewer_last_read_message_id: 'msg-1',
        viewer_last_read_at: '2026-04-28T08:00:00.000Z',
      },
    });
    chatAPI.getMessages.mockResolvedValue({
      items: [
        { id: 'msg-0', conversation_id: 'conv-1', body: 'older', created_at: '2026-04-28T07:59:00.000Z' },
      ],
      has_older: false,
      has_more: false,
      has_newer: false,
    });
  });

  it.each(['valid', 'invalidated', 'denied', 'unavailable'])('validates task access before using history: %s', async (outcome) => {
    let api;
    const now = Date.now();
    const cached = { updatedAt: now, isFresh: true, data: { items: [{ id: 'warm', conversation_id: 'conv-1', body: 'cached', created_at: '2026-04-28T08:00:00.000Z' }] } };
    const socket = { getConnectionState: () => 'connected', isOpen: () => true, wantInbox: true, socketOpenedAt: now - 1000 };
    peekSWRCache.mockReturnValue(cached);
    let resolve, reject;
    chatAPI.hydrateThreadMessages.mockReturnValueOnce(new Promise((ok, fail) => { resolve = ok; reject = fail; }));
    render(React.createElement(Harness, { onReady: (value) => { api = value; } }));
    let pending;
    await act(async () => { pending = api.loadThreadBootstrap('conv-1', { force: true, taskInbox: socket }); });
    expect(chatAPI.hydrateThreadMessages).toHaveBeenCalledTimes(1);
    expect(api.messages).toEqual([]);
    if (outcome === 'invalidated') peekSWRCache.mockReturnValue(null);
    await act(async () => {
      if (outcome === 'denied') reject({ response: { status: 403 } });
      else if (outcome === 'unavailable') reject({ response: { status: 500 } });
      else resolve({ items: [{ message_id: 'warm', read_by_count: 2, reactions: [] }] });
      await pending;
    });
    const fallback = outcome === 'invalidated' || outcome === 'unavailable';
    if (outcome === 'valid') expect(api.messages).toMatchObject([{ id: 'warm', read_by_count: 2 }]);
    if (fallback) expect(api.messages.map(item => item.id)).toEqual(['msg-1']);
    if (outcome === 'denied') expect(api.messages).toEqual([]);
    expect(getOrFetchSWR).toHaveBeenCalledTimes(fallback ? 1 : 0);
  });

  it('hydrates initial thread cache into messages state', async () => {
    let api = null;
    const items = Array.from({ length: 40 }, (_, index) => ({
      id: `cached-${index + 1}`,
      conversation_id: 'conv-1',
      body: `cached-${index + 1}`,
      created_at: `2026-04-28T08:${String(index).padStart(2, '0')}:00.000Z`,
    }));
    render(React.createElement(Harness, {
      initialThreadCache: {
        data: {
          items,
          has_more: true,
          has_newer: false,
          viewer_last_read_message_id: 'cached-40',
          viewer_last_read_at: '2026-04-28T08:39:00.000Z',
        },
      },
      onReady: (value) => {
        api = value;
      },
    }));

    await waitFor(() => expect(api?.messages).toHaveLength(40));
    expect(api.messages[0].id).toBe('cached-1');
    expect(api.messagesHasMore).toBe(true);
    expect(api.messagesLoading).toBe(false);
    expect(api.viewerLastReadMessageId).toBe('cached-40');
  });

  it('loads thread bootstrap and applies payload to state', async () => {
    let api = null;
    render(React.createElement(Harness, {
      initialThreadCache: null,
      onReady: (value) => {
        api = value;
      },
    }));

    await waitFor(() => expect(api?.loadThreadBootstrap).toBeTypeOf('function'));

    await act(async () => {
      await api.loadThreadBootstrap('conv-1', { reason: 'test:bootstrap' });
    });

    expect(getOrFetchSWR).toHaveBeenCalled();
    expect(api.messages).toHaveLength(1);
    expect(api.messages[0].id).toBe('msg-1');
    expect(api.messagesLoading).toBe(false);
  });

  it('keeps only same-room arrivals after a late empty bootstrap, with their read marker and paging until refresh', async () => {
    let api;
    let finish;
    getOrFetchSWR.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(React.createElement(Harness, { onReady: (value) => { api = value; } }));
    const old = { id: 'old', conversation_id: 'conv-1', conversation_seq: 1 };
    const sent = {
      id: 'sent', conversation_id: 'conv-1', conversation_seq: 2, client_message_id: 'cm',
      is_own: true, created_at: '2026-04-28T08:01:00.000Z',
    };
    const received = { id: 'received', conversation_id: 'conv-1', conversation_seq: 3 };
    const empty = { items: [], has_newer: false, viewer_last_read_message_id: null, viewer_last_read_at: null };
    await act(async () => { api.setMessages([old]); });
    let pending;
    await act(async () => { pending = api.loadThreadBootstrap('conv-1', { force: true }); });
    await act(async () => {
      api.setMessages([{ ...old }, sent, received, { id: 'other', conversation_id: 'conv-2' }]);
      api.setViewerLastReadMessageId(sent.id);
      api.setViewerLastReadAt(sent.created_at);
      api.setMessagesHasNewer(true);
      finish({ data: empty });
      await pending;
    });
    expect(api.messages.map(m => m.id)).toEqual(['sent', 'received']);
    expect(api.viewerLastReadMessageId).toBe(sent.id);
    expect(api.viewerLastReadAt).toBe(sent.created_at);
    expect(api.messagesHasNewer).toBe(true);

    chatAPI.getMessages.mockResolvedValueOnce({
      items: [{ id: 'next', conversation_id: 'conv-1', conversation_seq: 4 }],
      has_newer: true,
    });
    await act(async () => { await api.loadNewerMessages(); });
    expect(chatAPI.getMessages).toHaveBeenCalledWith('conv-1', expect.objectContaining({ after_message_id: received.id }));
    expect(api.messages.map(m => m.id)).toEqual(['sent', 'received', 'next']);

    getOrFetchSWR.mockResolvedValueOnce({ data: empty });
    await act(async () => { await api.loadThreadBootstrap('conv-1', { force: true }); });
    expect(api.messages).toEqual([]);
    expect(api.viewerLastReadMessageId).toBe('');
    expect(api.viewerLastReadAt).toBe('');
    expect(api.messagesHasNewer).toBe(false);
  });

  it('prepends older messages via loadOlderMessages', async () => {
    let api = null;
    const items = Array.from({ length: 40 }, (_, index) => ({
      id: `msg-${index + 1}`,
      conversation_id: 'conv-1',
      body: `message-${index + 1}`,
      created_at: `2026-04-28T08:${String(index).padStart(2, '0')}:00.000Z`,
    }));
    render(React.createElement(Harness, {
      initialThreadCache: {
        data: {
          items,
          has_more: true,
          has_newer: false,
        },
      },
      onReady: (value) => {
        api = value;
      },
    }));

    await waitFor(() => expect(api?.messagesHasMore).toBe(true));

    await act(async () => {
      await api.loadOlderMessages();
    });

    expect(chatAPI.getMessages).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({
        before_message_id: 'msg-1',
        limit: 50,
      }),
    );
    expect(api.messages.map((message) => message.id)).toEqual(['msg-0', ...items.map((item) => item.id)]);
  });

  it('captures prepend scroll restore snapshot when older history load starts', async () => {
    let api = null;
    let prependScrollRestoreRef = null;
    const capturedRestore = {
      mode: 'scrollHeight',
      virtual: false,
      scrollHeight: 1000,
      scrollTop: 0,
    };

    function CaptureHarness({ onReady }) {
      const activeConversationIdRef = useRef('conv-1');
      prependScrollRestoreRef = useRef(null);
      const capturePrependScrollRestoreRef = useRef(() => capturedRestore);
      const controller = useChatThreadController({
        activeConversationId: 'conv-1',
        activeConversationIdRef,
        autoScrollMetaRef: useRef(null),
        autoScrollRef: useRef(false),
        cancelPendingInitialAnchorRef: useRef(vi.fn()),
        capturePrependScrollRestoreRef,
        conversationsRef: useRef([]),
        hasPendingInitialAnchorForConversationRef: useRef(() => false),
        hydratedThreadConversationIdRef: useRef(''),
        initialConversationId: 'conv-1',
        initialThreadCache: {
          data: {
            items: Array.from({ length: 40 }, (_, index) => ({
              id: `msg-${index + 1}`,
              conversation_id: 'conv-1',
              body: `message-${index + 1}`,
              created_at: `2026-04-28T08:${String(index).padStart(2, '0')}:00.000Z`,
            })),
            has_more: true,
            has_newer: false,
          },
        },
        isInitialViewportGuardActiveRef: useRef(() => false),
        loadOlderInFlightCursorRef: useRef(''),
        logChatDebugRef: useRef(vi.fn()),
        notifyApiError: vi.fn(),
        prependScrollRestoreRef,
        resolvePendingInitialAnchorFromPayloadRef: useRef(() => false),
        scrollThreadBottomIntoViewRef: useRef(vi.fn()),
        scrollToMessageRef: useRef(() => false),
        setShowJumpToLatest: vi.fn(),
        showJumpToLatestRef: useRef(false),
        syncConversationPreviewRef: useRef(vi.fn()),
        threadLoadAbortRef: useRef(null),
        threadNearBottomRef: useRef(false),
        threadPrefetchAbortControllersRef: useRef(new Map()),
        userCacheId: 'user-1',
      });

      React.useEffect(() => {
        onReady?.(controller);
      }, [controller, onReady]);

      return null;
    }

    render(React.createElement(CaptureHarness, {
      onReady: (value) => {
        api = value;
      },
    }));

    await waitFor(() => expect(api?.messagesHasMore).toBe(true));

    await act(async () => {
      await api.loadOlderMessages();
    });

    expect(prependScrollRestoreRef.current).toEqual(capturedRestore);
  });

  it('queues auto-scroll only when viewport guard allows it', async () => {
    let api = null;
    const autoScrollRef = { current: false };
    const autoScrollMetaRef = { current: null };

    function GuardHarness({ onReady }) {
      const activeConversationIdRef = useRef('conv-1');
      const isInitialViewportGuardActiveRef = useRef(() => true);
      const controller = useChatThreadController({
        activeConversationId: 'conv-1',
        activeConversationIdRef,
        autoScrollMetaRef,
        autoScrollRef,
        cancelPendingInitialAnchorRef: useRef(vi.fn()),
        capturePrependScrollRestoreRef: useRef(() => null),
        conversationsRef: useRef([]),
        hasPendingInitialAnchorForConversationRef: useRef(() => false),
        hydratedThreadConversationIdRef: useRef(''),
        initialConversationId: 'conv-1',
        initialThreadCache: null,
        isInitialViewportGuardActiveRef,
        loadOlderInFlightCursorRef: useRef(''),
        logChatDebugRef: useRef(vi.fn()),
        notifyApiError: vi.fn(),
        prependScrollRestoreRef: useRef(null),
        resolvePendingInitialAnchorFromPayloadRef: useRef(() => false),
        scrollThreadBottomIntoViewRef: useRef(vi.fn()),
        scrollToMessageRef: useRef(() => false),
        setShowJumpToLatest: vi.fn(),
        showJumpToLatestRef: useRef(false),
        syncConversationPreviewRef: useRef(vi.fn()),
        threadLoadAbortRef: useRef(null),
        threadNearBottomRef: useRef(true),
        threadPrefetchAbortControllersRef: useRef(new Map()),
        userCacheId: 'user-1',
      });

      React.useEffect(() => {
        onReady?.(controller);
      }, [controller, onReady]);

      return null;
    }

    render(React.createElement(GuardHarness, {
      onReady: (value) => {
        api = value;
      },
    }));
    await waitFor(() => expect(api?.queueAutoScroll).toBeTypeOf('function'));

    const blocked = api.queueAutoScroll('bottom', 'test:blocked');
    expect(blocked).toBe(false);
    expect(autoScrollRef.current).toBe(false);

    const queued = api.queueAutoScroll('bottom', 'test:user', { userInitiated: true });
    expect(queued).toBe(true);
    expect(autoScrollRef.current).toBe('bottom');
    expect(autoScrollMetaRef.current).toMatchObject({
      source: 'test:user',
      userInitiated: true,
    });
  });

  describe('thread load retry (P0-1)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('reports a shared bootstrap failure to a resend but keeps the background refresh silent', async () => {
      const failure = { response: { status: 503 } };
      getOrFetchSWR.mockRejectedValue(failure);
      let api;
      render(React.createElement(Harness, { onReady: (value) => { api = value; } }));
      await act(async () => {
        const refresh = api.loadMessages('conv-1', { silent: true, force: true });
        const resend = api.loadMessages('conv-1', { silent: true, force: true, requireSuccess: true });
        const results = await Promise.allSettled([refresh, resend]);
        expect(results).toEqual([
          { status: 'fulfilled', value: [] },
          { status: 'rejected', reason: failure },
        ]);
      });
    });

    it('retries a transient 503 bootstrap failure and applies the payload', async () => {
      getOrFetchSWR
        .mockRejectedValueOnce({ response: { status: 503 } })
        .mockResolvedValue({
          data: {
            items: [
              { id: 'msg-1', conversation_id: 'conv-1', body: 'hello', created_at: '2026-04-28T08:00:00.000Z' },
            ],
            has_older: false,
            has_newer: false,
          },
        });
      let api = null;
      render(React.createElement(Harness, {
        onReady: (value) => { api = value; },
      }));
      await act(async () => { await Promise.resolve(); });

      await act(async () => {
        await api.loadThreadBootstrap('conv-1', { reason: 'test:bootstrap' });
      });

      expect(api.threadLoadError).toBeNull();
      expect(api.messages).toHaveLength(0);
      expect(getOrFetchSWR).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });

      expect(getOrFetchSWR).toHaveBeenCalledTimes(2);
      expect(api.messages.map((message) => message.id)).toEqual(['msg-1']);
      expect(api.threadLoadError).toBeNull();
    });

    it('sets threadLoadError on a non-transient failure and does not retry', async () => {
      getOrFetchSWR.mockRejectedValue({ response: { status: 403 } });
      let api = null;
      render(React.createElement(Harness, {
        onReady: (value) => { api = value; },
      }));
      await act(async () => { await Promise.resolve(); });

      await act(async () => {
        await api.loadThreadBootstrap('conv-1', { reason: 'test:bootstrap' });
      });

      expect(api.threadLoadError).toMatchObject({ conversationId: 'conv-1' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60000);
      });
      expect(getOrFetchSWR).toHaveBeenCalledTimes(1);
    });

    it('retryThreadLoad clears the error and reloads the thread', async () => {
      getOrFetchSWR.mockRejectedValueOnce({ response: { status: 403 } });
      let api = null;
      render(React.createElement(Harness, {
        onReady: (value) => { api = value; },
      }));
      await act(async () => { await Promise.resolve(); });

      await act(async () => {
        await api.loadThreadBootstrap('conv-1', { reason: 'test:bootstrap' });
      });
      expect(api.threadLoadError).toMatchObject({ conversationId: 'conv-1' });

      await act(async () => {
        await api.retryThreadLoad();
      });

      expect(getOrFetchSWR).toHaveBeenCalledTimes(2);
      expect(api.messages.map((message) => message.id)).toEqual(['msg-1']);
      expect(api.threadLoadError).toBeNull();
    });
  });

  it('R2: loadMessagesRef points at the real loadMessages callback', async () => {
    let api = null;
    const loadMessagesRef = { current: null };
    render(React.createElement(Harness, {
      loadMessagesRef,
      onReady: (value) => { api = value; },
    }));

    await waitFor(() => expect(loadMessagesRef.current).toBeTypeOf('function'));
    expect(loadMessagesRef.current).toBe(api.loadMessages);

    getOrFetchSWR.mockClear();
    await act(async () => {
      await loadMessagesRef.current('conv-1', { reason: 'test:ref' });
    });
    expect(getOrFetchSWR).toHaveBeenCalled();
    expect(api.messages.map((message) => message.id)).toEqual(['msg-1']);
  });

  it('R4: failed outgoing bubble survives switching A → B → A', async () => {
    const failedThreadMessagesRef = { current: new Map() };
    const failedMessage = {
      id: 'optimistic:1',
      conversation_id: 'conv-1',
      client_message_id: 'cm-1',
      body: 'failed hello',
      created_at: '2026-04-28T08:01:00.000Z',
      isOptimistic: true,
      optimisticStatus: 'failed',
      is_own: true,
    };
    failedThreadMessagesRef.current.set('conv-1', new Map([
      [failedMessage.id, {
        conversationId: 'conv-1',
        clientMessageId: 'cm-1',
        body: failedMessage.body,
        bodyFormat: 'plain',
        replyToMessageId: '',
        message: failedMessage,
      }],
    ]));

    let api = null;
    const { rerender } = render(React.createElement(Harness, {
      failedThreadMessagesRef,
      activeConversationId: 'conv-1',
      onReady: (value) => { api = value; },
    }));

    // Conv A: fresh payload — the failed bubble is merged back in.
    await act(async () => {
      await api.applyLatestThreadPayload('conv-1', {
        items: [
          { id: 'msg-1', conversation_id: 'conv-1', body: 'hello', created_at: '2026-04-28T08:00:00.000Z' },
        ],
        has_older: false,
      });
    });
    await waitFor(() => expect(api.messages.some((m) => m.id === 'optimistic:1')).toBe(true));

    // Switch to conv B — its payload carries only B messages.
    rerender(React.createElement(Harness, {
      failedThreadMessagesRef,
      activeConversationId: 'conv-2',
      onReady: (value) => { api = value; },
    }));
    await act(async () => {
      await api.applyLatestThreadPayload('conv-2', {
        items: [
          { id: 'msg-b1', conversation_id: 'conv-2', body: 'b-hello', created_at: '2026-04-28T08:02:00.000Z' },
        ],
        has_older: false,
      });
    });
    await waitFor(() => expect(api.messages.map((m) => m.id)).toEqual(['msg-b1']));

    // Back to conv A — the failed bubble must be restored from the shared ref
    // even though `current` no longer contains it.
    rerender(React.createElement(Harness, {
      failedThreadMessagesRef,
      activeConversationId: 'conv-1',
      onReady: (value) => { api = value; },
    }));
    await act(async () => {
      await api.applyLatestThreadPayload('conv-1', {
        items: [
          { id: 'msg-1', conversation_id: 'conv-1', body: 'hello', created_at: '2026-04-28T08:00:00.000Z' },
        ],
        has_older: false,
      });
    });
    await waitFor(() => {
      const failed = api.messages.filter((m) => m.id === 'optimistic:1');
      expect(failed).toHaveLength(1);
      expect(failed[0].optimisticStatus).toBe('failed');
    });
  });

  it('R4: failed entry is dropped when the payload echoes its client_message_id', async () => {
    const failedThreadMessagesRef = { current: new Map() };
    const failedMessage = {
      id: 'optimistic:1',
      conversation_id: 'conv-1',
      client_message_id: 'cm-1',
      body: 'failed hello',
      created_at: '2026-04-28T08:01:00.000Z',
      isOptimistic: true,
      optimisticStatus: 'failed',
      is_own: true,
    };
    const byConversation = new Map([
      [failedMessage.id, {
        conversationId: 'conv-1',
        clientMessageId: 'cm-1',
        message: failedMessage,
      }],
    ]);
    failedThreadMessagesRef.current.set('conv-1', byConversation);

    let api = null;
    render(React.createElement(Harness, {
      failedThreadMessagesRef,
      activeConversationId: 'conv-1',
      onReady: (value) => { api = value; },
    }));

    await act(async () => {
      await api.applyLatestThreadPayload('conv-1', {
        items: [
          {
            id: 'msg-9',
            conversation_id: 'conv-1',
            client_message_id: 'cm-1',
            is_own: true,
            body: 'failed hello',
            created_at: '2026-04-28T08:01:00.000Z',
          },
        ],
        has_older: false,
      });
    });

    await waitFor(() => expect(api.messages.map((m) => m.id)).toEqual(['msg-9']));
    expect(byConversation.size).toBe(0);
  });

  it('R4: failed entry is dropped when the server copy is already in the thread', async () => {
    const failedThreadMessagesRef = { current: new Map() };
    const failedMessage = {
      id: 'optimistic:2',
      conversation_id: 'conv-1',
      client_message_id: 'cm-2',
      body: 'late ack',
      created_at: '2026-04-28T08:01:00.000Z',
      isOptimistic: true,
      optimisticStatus: 'failed',
      is_own: true,
    };
    const byConversation = new Map([
      [failedMessage.id, { conversationId: 'conv-1', clientMessageId: 'cm-2', message: failedMessage }],
    ]);
    failedThreadMessagesRef.current.set('conv-1', byConversation);

    let api = null;
    render(React.createElement(Harness, {
      failedThreadMessagesRef,
      activeConversationId: 'conv-1',
      onReady: (value) => { api = value; },
    }));
    await waitFor(() => expect(api).not.toBeNull());
    // Server copy arrived over the socket (failed bubble already replaced).
    await act(async () => {
      api.setMessages(() => [
        { id: 'msg-1', conversation_id: 'conv-1', body: 'hello', created_at: '2026-04-28T08:00:00.000Z' },
        {
          id: 'msg-9',
          conversation_id: 'conv-1',
          client_message_id: 'cm-2',
          body: 'late ack',
          created_at: '2026-04-28T08:02:00.000Z',
          is_own: true,
        },
      ]);
    });

    // Stale payload (e.g. SWR cache) without the server copy.
    await act(async () => {
      api.applyLatestThreadPayload('conv-1', {
        items: [{ id: 'msg-1', conversation_id: 'conv-1', body: 'hello', created_at: '2026-04-28T08:00:00.000Z' }],
        has_older: false,
      });
    });

    await waitFor(() => expect(api.messages.map((m) => m.id)).toEqual(['msg-1', 'msg-9']));
    expect(byConversation.size).toBe(0);
  });

  it('R4: a failure recorded while another conversation was active appears on return to A', async () => {
    const failedThreadMessagesRef = { current: new Map() };
    let api = null;
    const { rerender } = render(React.createElement(Harness, {
      failedThreadMessagesRef,
      activeConversationId: 'conv-2',
      initialConversationId: 'conv-2',
      onReady: (value) => { api = value; },
    }));

    await act(async () => {
      await api.applyLatestThreadPayload('conv-2', {
        items: [
          { id: 'msg-b1', conversation_id: 'conv-2', body: 'b-hello', created_at: '2026-04-28T08:02:00.000Z' },
        ],
        has_older: false,
      });
    });
    await waitFor(() => expect(api.messages.map((m) => m.id)).toEqual(['msg-b1']));

    // The send error for conv-1 resolves while the viewer is in conv-2 —
    // only the page-level ref sees it, the visible list must not (R4).
    const failedMessage = {
      id: 'optimistic:9',
      conversation_id: 'conv-1',
      client_message_id: 'cm-9',
      body: 'late failure',
      created_at: '2026-04-28T08:03:00.000Z',
      isOptimistic: true,
      optimisticStatus: 'failed',
      is_own: true,
    };
    failedThreadMessagesRef.current.set('conv-1', new Map([
      [failedMessage.id, {
        conversationId: 'conv-1',
        clientMessageId: 'cm-9',
        body: failedMessage.body,
        bodyFormat: 'plain',
        replyToMessageId: '',
        message: failedMessage,
      }],
    ]));
    expect(api.messages.some((m) => m.id === 'optimistic:9')).toBe(false);

    rerender(React.createElement(Harness, {
      failedThreadMessagesRef,
      activeConversationId: 'conv-1',
      onReady: (value) => { api = value; },
    }));
    await act(async () => {
      await api.applyLatestThreadPayload('conv-1', {
        items: [
          { id: 'msg-1', conversation_id: 'conv-1', body: 'hello', created_at: '2026-04-28T08:00:00.000Z' },
        ],
        has_older: false,
      });
    });

    await waitFor(() => {
      const failed = api.messages.filter((m) => m.id === 'optimistic:9');
      expect(failed).toHaveLength(1);
      expect(failed[0].optimisticStatus).toBe('failed');
    });
  });

  it('R12: an optimistic item in the cached payload does not evict the failed registry entry', async () => {
    const failedThreadMessagesRef = { current: new Map() };
    const failedMessage = {
      id: 'optimistic:1',
      conversation_id: 'conv-1',
      client_message_id: 'cm-1',
      body: 'failed hello',
      created_at: '2026-04-28T08:01:00.000Z',
      isOptimistic: true,
      optimisticStatus: 'failed',
      is_own: true,
    };
    const byConversation = new Map([
      [failedMessage.id, {
        conversationId: 'conv-1',
        clientMessageId: 'cm-1',
        message: failedMessage,
      }],
    ]);
    failedThreadMessagesRef.current.set('conv-1', byConversation);

    let api = null;
    render(React.createElement(Harness, {
      failedThreadMessagesRef,
      activeConversationId: 'conv-1',
      onReady: (value) => { api = value; },
    }));

    // Stale cache payloads may still carry the optimistic bubble itself —
    // only persisted items may evict a failed registry entry.
    await act(async () => {
      await api.applyLatestThreadPayload('conv-1', {
        items: [
          { id: 'msg-1', conversation_id: 'conv-1', body: 'hello', created_at: '2026-04-28T08:00:00.000Z' },
          { ...failedMessage },
        ],
        has_older: false,
      });
    });

    expect(byConversation.size).toBe(1);
    await waitFor(() => {
      const failed = api.messages.filter((m) => m.id === 'optimistic:1');
      expect(failed).toHaveLength(1);
      expect(failed[0].optimisticStatus).toBe('failed');
    });
  });

  describe('recovery of an attached thread', () => {
    afterEach(() => { chatAPI.getMessages.mockReset(); });

    const page = (first, count, hasNewer) => ({
      items: Array.from({ length: count }, (_, i) => ({
        id: `m-${first + i}`, conversation_id: 'conv-1', conversation_seq: first + i,
      })),
      has_newer: hasNewer,
      newer_cursor_message_id: hasNewer ? `m-${first + count - 1}` : null,
    });
    const reconnect = () => {
      for (const status of ['disconnected', 'connected']) {
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_STATUS_EVENT, { detail: { status } }));
      }
    };
    const cursors = () => chatAPI.getMessages.mock.calls.map(([, args]) => args.after_message_id);
    const open = (partial = false, pendingAnchor = false) => {
      let api;
      const props = {
        recovery: true,
        pendingAnchor,
        initialThreadCache: { data: { ...page(1, 5, partial), viewer_last_read_message_id: 'm-3' } },
        onReady: (value) => { api = value; },
      };
      const view = render(React.createElement(Harness, props));
      return {
        get thread() { return api; },
        unmount: () => view.unmount(),
        switchRoom: () => view.rerender(React.createElement(Harness, { ...props, activeConversationId: 'conv-2' })),
      };
    };

    it('catches up 75 missing messages after online + reconnect without replacing the loaded window', async () => {
      chatAPI.getMessages.mockResolvedValueOnce(page(6, 50, true)).mockResolvedValueOnce(page(56, 25, false));
      const view = open();
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        reconnect();
      });
      expect(cursors()).toEqual(['m-5', 'm-55']);
      expect(getOrFetchSWR).not.toHaveBeenCalled();
      expect(view.thread.messages.map(item => item.conversation_seq)).toEqual(Array.from({ length: 80 }, (_, i) => i + 1));
      expect(view.thread.messagesHasNewer).toBe(false);
      expect(view.thread.viewerLastReadMessageId).toBe('m-3');
    });

    it('joins focus to an in-flight reconnect without a second fetch or stale bootstrap', async () => {
      let finish;
      chatAPI.getMessages.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const view = open();
      await act(async () => { reconnect(); });
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        finish(page(6, 1, false));
      });
      expect(getOrFetchSWR).not.toHaveBeenCalled();
      expect(cursors()).toEqual(['m-5']);
      expect(view.thread.messages.at(-1).id).toBe('m-6');
    });

    it('appends missed messages while positioning the first unread row without replacing the window', async () => {
      chatAPI.getMessages.mockResolvedValueOnce(page(6, 2, false));
      const view = open(false, true);
      await act(async () => { reconnect(); });
      expect(cursors()).toEqual(['m-5']);
      expect(view.thread.messages.map(item => item.conversation_seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(view.thread.viewerLastReadMessageId).toBe('m-3');
      expect(getOrFetchSWR).not.toHaveBeenCalled();
    });

    it.each([false, true])('leaves a detached search window and its read marker alone (anchor %s)', async pending => {
      const view = open(true, pending);
      await act(async () => { reconnect(); });
      expect(cursors()).toEqual([]);
      expect(view.thread.messagesHasNewer).toBe(true);
      expect(view.thread.viewerLastReadMessageId).toBe('m-3');
    });

    it('continues from the response cursor if another disconnect happens during the first request', async () => {
      let finish;
      chatAPI.getMessages.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValueOnce(page(7, 1, false));
      const view = open();
      await act(async () => { reconnect(); });
      await act(async () => {
        reconnect();
        finish(page(6, 1, false));
      });
      expect(cursors()).toEqual(['m-5', 'm-6']);
      expect(view.thread.messages.slice(-2).map(item => item.id)).toEqual(['m-6', 'm-7']);
    });

    it('reopens once when the next cursor becomes invalid', async () => {
      chatAPI.getMessages.mockResolvedValueOnce(page(6, 50, true))
        .mockResolvedValueOnce({ cursor_invalid: true, items: [] });
      getOrFetchSWR.mockResolvedValueOnce({ data: page(80, 1, false) });
      const view = open();
      await act(async () => { reconnect(); });
      expect(cursors()).toEqual(['m-5', 'm-55']);
      expect(getOrFetchSWR).toHaveBeenCalledTimes(1);
      expect(view.thread.messages.at(-1).id).toBe('m-80');
    });

    it('can recover again after a second page fails without advancing over the gap', async () => {
      chatAPI.getMessages.mockResolvedValueOnce(page(6, 50, true))
        .mockRejectedValueOnce({ response: { status: 503 } })
        .mockResolvedValueOnce(page(6, 50, true))
        .mockResolvedValueOnce(page(56, 1, false));
      const view = open();
      await act(async () => { reconnect(); });
      expect(view.thread.messages.at(-1).id).toBe('m-5');
      await act(async () => { reconnect(); });
      expect(view.thread.messages.map(item => item.conversation_seq)).toEqual(Array.from({ length: 56 }, (_, i) => i + 1));
    });

    it('M115 fills a failed second page without another reconnect', async () => {
      vi.useFakeTimers();
      try {
        chatAPI.getMessages.mockResolvedValueOnce(page(6, 50, true))
          .mockRejectedValueOnce({ response: { status: 503, headers: { 'retry-after': '3' } } })
          .mockResolvedValueOnce(page(6, 50, true))
          .mockResolvedValueOnce(page(56, 1, false));
        const view = open();
        await act(async () => { reconnect(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
        expect(cursors()).toEqual(['m-5', 'm-55']);
        await act(async () => { await vi.advanceTimersByTimeAsync(1001); });
        expect(view.thread.messages.map((message) => message.conversation_seq)).toEqual(Array.from({ length: 56 }, (_, i) => i + 1));
        expect(view.thread.viewerLastReadMessageId).toBe('m-3');
        view.unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['switch', 'unmount', 'forbidden', 'exhausted', 'superseded'])('M115 limits catch-up retries: %s', async (mode) => {
      vi.useFakeTimers();
      try {
        chatAPI.getMessages.mockRejectedValue({ response: { status: mode === 'forbidden' ? 403 : 503 } });
        const view = open();
        await act(async () => { reconnect(); });
        if (mode === 'switch') view.switchRoom();
        if (mode === 'unmount') view.unmount();
        if (mode === 'superseded') {
          chatAPI.getMessages.mockResolvedValueOnce(page(6, 1, false));
          await act(async () => { reconnect(); });
        }
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(cursors()).toHaveLength(mode === 'exhausted' ? 4 : mode === 'superseded' ? 2 : 1);
        if (mode !== 'unmount') view.unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not start a second page or a queued refresh after switching rooms', async () => {
      let finish;
      chatAPI.getMessages.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const view = open();
      await act(async () => { reconnect(); });
      await act(async () => { reconnect(); });
      view.switchRoom();
      await act(async () => { finish(page(6, 50, true)); });
      expect(cursors()).toEqual(['m-5']);
      expect(view.thread.messages.at(-1).id).toBe('m-5');
    });

    it('does not read any more history after leaving chat during catch-up', async () => {
      let finish;
      chatAPI.getMessages.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const view = open();
      await act(async () => { reconnect(); });
      view.unmount();
      await act(async () => { finish(page(6, 50, true)); });
      expect(cursors()).toEqual(['m-5']);
    });

    it('bounds a long gap and lets the user continue from the last contiguous row', async () => {
      chatAPI.getMessages.mockImplementation((_id, options) => {
        const cursor = Number(options.after_message_id.slice(2));
        return Promise.resolve(page(cursor + 1, 50, cursor < 305));
      });
      const view = open();
      await act(async () => { reconnect(); });
      expect(view.thread.messages.at(-1).id).toBe('m-305');
      expect(view.thread.messagesHasNewer).toBe(true);
      await act(async () => { await view.thread.loadNewerMessages(); });
      expect(view.thread.messages.at(-1).id).toBe('m-355');
      expect(view.thread.messagesHasNewer).toBe(false);
    });
  });

  describe('R19: loadNewerMessages', () => {
    const buildPartialWindowCache = () => ({
      data: {
        items: Array.from({ length: 34 }, (_, index) => ({
          id: `msg-${index + 31}`,
          conversation_id: 'conv-1',
          body: `message-${index + 31}`,
          created_at: `2026-04-28T09:${String(index).padStart(2, '0')}:00.000Z`,
        })),
        has_older: true,
        has_newer: true,
        viewer_last_read_message_id: 'msg-40',
        viewer_last_read_at: '2026-04-28T08:40:00.000Z',
      },
    });

    it('appends the next page after the last loaded message', async () => {
      chatAPI.getMessages.mockResolvedValueOnce({
        items: [
          { id: 'msg-65', conversation_id: 'conv-1', body: 'newer-1', created_at: '2026-04-28T10:00:00.000Z' },
          { id: 'msg-66', conversation_id: 'conv-1', body: 'newer-2', created_at: '2026-04-28T10:01:00.000Z' },
        ],
        has_older: true,
        has_newer: false,
      });
      let api = null;
      render(React.createElement(Harness, {
        initialThreadCache: buildPartialWindowCache(),
        onReady: (value) => { api = value; },
      }));

      await waitFor(() => expect(api?.messagesHasNewer).toBe(true));
      expect(api.messages).toHaveLength(34);

      await act(async () => {
        await api.loadNewerMessages();
      });

      expect(chatAPI.getMessages).toHaveBeenCalledWith(
        'conv-1',
        expect.objectContaining({
          after_message_id: 'msg-64',
          limit: 50,
        }),
      );
      expect(api.messages.map((message) => message.id).slice(-2)).toEqual(['msg-65', 'msg-66']);
      expect(api.messagesHasNewer).toBe(false);
    });

    it('keeps one request in flight and skips it when has_newer is false', async () => {
      let resolveRequest;
      chatAPI.getMessages.mockImplementationOnce(() => new Promise((resolve) => {
        resolveRequest = resolve;
      }));
      let api = null;
      render(React.createElement(Harness, {
        initialThreadCache: buildPartialWindowCache(),
        onReady: (value) => { api = value; },
      }));

      await waitFor(() => expect(api?.messagesHasNewer).toBe(true));

      let firstCall;
      let secondCall;
      await act(async () => {
        firstCall = api.loadNewerMessages();
        secondCall = api.loadNewerMessages();
      });
      expect(chatAPI.getMessages).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveRequest({
          items: [{ id: 'msg-65', conversation_id: 'conv-1', body: 'newer', created_at: '2026-04-28T10:00:00.000Z' }],
          has_older: true,
          has_newer: false,
        });
        await firstCall;
        await secondCall;
      });

      await waitFor(() => expect(api.messagesHasNewer).toBe(false));

      chatAPI.getMessages.mockClear();
      await act(async () => {
        await api.loadNewerMessages();
      });
      expect(chatAPI.getMessages).not.toHaveBeenCalled();
    });

    // Офлайн-отправка (E2E «c) отправитель офлайн», ~1/6): WS-кадр ушёл после
    // возврата сети, а сервер-копия пришла страницей after_message_id, пока в
    // ленте висел failed-пузырь — append по id давал второй пузырь, а реестр
    // failed восстанавливал его при следующем рефреше.
    it('merges the server copy of a failed bubble from a newer page by client_message_id', async () => {
      const failedThreadMessagesRef = { current: new Map() };
      const failedMessage = {
        id: 'optimistic:conv-1:1',
        conversation_id: 'conv-1',
        client_message_id: 'cm-offline',
        body: 'offline hello',
        created_at: '2026-04-28T10:00:00.000Z',
        isOptimistic: true,
        optimisticStatus: 'failed',
        is_own: true,
        renderKey: 'optimistic:conv-1:1',
      };
      failedThreadMessagesRef.current.set('conv-1', new Map([
        [failedMessage.id, { conversationId: 'conv-1', clientMessageId: 'cm-offline', message: failedMessage }],
      ]));
      let api = null;
      render(React.createElement(Harness, {
        failedThreadMessagesRef,
        initialThreadCache: buildPartialWindowCache(),
        onReady: (value) => { api = value; },
      }));
      await waitFor(() => expect(api?.messagesHasNewer).toBe(true));
      await act(async () => {
        api.setMessages((current) => [...current, failedMessage]);
      });

      chatAPI.getMessages.mockResolvedValueOnce({
        items: [{
          id: 'msg-65',
          conversation_id: 'conv-1',
          client_message_id: 'cm-offline',
          body: 'offline hello',
          created_at: '2026-04-28T10:00:05.000Z',
          is_own: true,
        }],
        has_older: true,
        has_newer: false,
      });
      await act(async () => {
        await api.loadNewerMessages();
      });

      const copies = api.messages.filter((message) => message.client_message_id === 'cm-offline');
      expect(copies).toHaveLength(1);
      expect(copies[0].id).toBe('msg-65');
      expect(copies[0].optimisticStatus).toBeUndefined();
      expect(copies[0].renderKey).toBe('optimistic:conv-1:1');
      expect(failedThreadMessagesRef.current.get('conv-1').size).toBe(0);

      // A later refresh whose payload predates the server copy must not
      // resurrect the failed bubble next to it.
      await act(async () => {
        api.applyLatestThreadPayload('conv-1', buildPartialWindowCache().data);
      });
      const afterRefresh = api.messages.filter((message) => message.client_message_id === 'cm-offline');
      expect(afterRefresh.map((message) => message.id)).toEqual(['msg-65']);
    });

    it('uses the last persisted message as cursor, skipping optimistic tail', async () => {
      let api = null;
      render(React.createElement(Harness, {
        initialThreadCache: buildPartialWindowCache(),
        onReady: (value) => { api = value; },
      }));
      await waitFor(() => expect(api?.messagesHasNewer).toBe(true));

      await act(async () => {
        api.setMessages((current) => [
          ...current,
          {
            id: 'optimistic:tail',
            conversation_id: 'conv-1',
            body: 'pending bubble',
            created_at: '2026-04-28T11:00:00.000Z',
            isOptimistic: true,
            optimisticStatus: 'sending',
            is_own: true,
          },
        ]);
      });

      chatAPI.getMessages.mockResolvedValueOnce({
        items: [{ id: 'msg-65', conversation_id: 'conv-1', body: 'newer', created_at: '2026-04-28T10:00:00.000Z' }],
        has_older: true,
        has_newer: false,
      });

      await act(async () => {
        await api.loadNewerMessages();
      });

      expect(chatAPI.getMessages).toHaveBeenCalledWith(
        'conv-1',
        expect.objectContaining({ after_message_id: 'msg-64' }),
      );
    });
  });

  it('isolates linked approvals from incremental polling, late responses and stale retries', async () => {
      let api;
      const show = (linkedCardId) => React.createElement(Harness, {
        linkedCardId, onReady: (value) => { api = value; },
      });
      const response = (message_id) => ({
        items: [{ message_id, action_card: { id: `action-${message_id}`, message_id, conversation_id: 'conv-1' } }],
      });
      let finish;
      chatAPI.hydrateThreadMessages.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
        .mockResolvedValueOnce(response('second'));
      const { rerender } = render(show('first'));
      let first;
      act(() => { first = api.loadThreadBootstrap('conv-1'); });
      rerender(show('second'));
      await act(async () => { await api.loadThreadBootstrap('conv-1'); });
      await act(async () => {
        finish(response('first'));
        await first;
        await api.loadMessages('conv-1', { silent: true, afterMessageId: 'second' });
        await api.loadMessages('conv-1', { silent: true, force: true });
      });
      expect(chatAPI.getMessages).not.toHaveBeenCalled();
      expect(chatAPI.hydrateThreadMessages).toHaveBeenCalledTimes(2);
      expect(api.messages.map((m) => m.action_card.id)).toEqual(['action-second']);
      expect(api.olderHistoryExhaustedRef.current.has('conv-1')).toBe(false);
    });

});