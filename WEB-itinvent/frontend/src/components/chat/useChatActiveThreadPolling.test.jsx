import React, { useRef } from 'react';
import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { shouldPollActiveThreadIncrementally } from '../../pages/chat/chatThreadTransport';
import useChatActiveThreadPolling from './useChatActiveThreadPolling';

vi.mock('../../lib/chatFeature', () => ({
  CHAT_FEATURE_ENABLED: true,
  CHAT_WS_ENABLED: true,
}));

// Stable identity across rerenders — matches the real pages, which pass the
// imported buildActiveThreadPollLoadOptions/shouldPoll fns straight through.
const buildPollLoadOptions = () => ({ silent: true });
const alwaysPoll = () => true;

function Harness({
  activeThreadTransportState = 'degraded',
  conversationBootstrapComplete = true,
  incrementalPollMs = 1000,
  lastConversationsLoadAt = 0,
  loadConversations = vi.fn(),
  loadMessages,
  shouldPollFn,
  sidebarSearchActive = false,
  socketStatus = 'disconnected',
}) {
  const activeConversationIdRef = useRef('conv-1');
  const degradedThreadRevalidateCountRef = useRef(0);
  const lastConversationsLoadAtRef = useRef(lastConversationsLoadAt);
  const lastForegroundRefreshAtRef = useRef(0);
  const loadMessagesRef = useRef(loadMessages);
  const logChatDebugRef = useRef(vi.fn());
  const messagesLoadingRef = useRef(false);
  const messagesRef = useRef([{ id: 'msg-1' }]);

  loadMessagesRef.current = loadMessages;

  useChatActiveThreadPolling({
    activeConversationId: 'conv-1',
    activeConversationIdRef,
    activeThreadTransportState,
    buildActiveThreadPollLoadOptions: buildPollLoadOptions,
    conversationBootstrapComplete,
    degradedThreadRevalidateCountRef,
    incrementalPollMs,
    lastConversationsLoadAtRef,
    lastForegroundRefreshAtRef,
    listPollMs: 15000,
    loadConversations,
    loadMessages,
    loadMessagesRef,
    logChatDebugRef,
    messagesLoadingRef,
    messagesRef,
    sidebarSearchActive,
    shouldPollActiveThreadIncrementally: shouldPollFn || alwaysPoll,
    socketStatus,
    threadPollMs: 6000,
  });

  return null;
}

describe('useChatActiveThreadPolling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-07T04:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not start overlapping degraded thread polls', async () => {
    let resolveLoad;
    const loadMessages = vi.fn(() => new Promise((resolve) => {
      resolveLoad = resolve;
    }));

    render(<Harness loadMessages={loadMessages} />);

    expect(loadMessages).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(loadMessages).toHaveBeenCalledTimes(1);

    resolveLoad();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1000);

    expect(loadMessages).toHaveBeenCalledTimes(2);
  });

  it('backs off on chat read concurrency full instead of immediate retry', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const loadMessages = vi.fn(() => Promise.reject({
      response: {
        status: 503,
        data: { detail: 'chat read concurrency full (limit=8, acquire_timeout_ms=50)' },
        headers: { 'retry-after': '2' },
      },
    }));

    render(<Harness loadMessages={loadMessages} />);
    expect(loadMessages).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(loadMessages).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(loadMessages).toHaveBeenCalledTimes(2);
    Math.random.mockRestore();
  });

  it('uses the inbox socket status instead of active-thread state on desktop focus', async () => {
    const loadConversations = vi.fn();
    render(
      <Harness
        activeThreadTransportState="offline"
        lastConversationsLoadAt={Date.now()}
        loadConversations={loadConversations}
        loadMessages={vi.fn()}
        socketStatus="connected"
      />,
    );

    await vi.advanceTimersByTimeAsync(4000);
    window.dispatchEvent(new Event('focus'));

    expect(loadConversations).not.toHaveBeenCalled();
  });

  it('deduplicates foreground reconciliation across repeated focus events', async () => {
    const loadConversations = vi.fn();
    render(
      <Harness
        loadConversations={loadConversations}
        loadMessages={vi.fn()}
        socketStatus="disconnected"
      />,
    );

    window.dispatchEvent(new Event('focus'));
    expect(loadConversations).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2000);
    window.dispatchEvent(new Event('focus'));
    expect(loadConversations).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(8000);
    window.dispatchEvent(new Event('focus'));
    expect(loadConversations).toHaveBeenCalledTimes(2);
  });

  it('backs off exponentially on generic poll failures up to the cap', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const loadMessages = vi.fn(() => Promise.reject({ response: { status: 500 } }));
    try {
      render(<Harness loadMessages={loadMessages} />);
      expect(loadMessages).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(999);
      expect(loadMessages).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(loadMessages).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1999);
      expect(loadMessages).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(loadMessages).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(3999);
      expect(loadMessages).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(loadMessages).toHaveBeenCalledTimes(4);
    } finally {
      Math.random.mockRestore();
    }
  });

  it('does not restart the poll or fire an immediate request on unhealthy-status switches', async () => {
    const loadMessages = vi.fn(() => Promise.resolve([]));
    const renderHarness = (transport) => (
      <Harness
        activeThreadTransportState={transport}
        incrementalPollMs={3000}
        loadMessages={loadMessages}
        shouldPollFn={shouldPollActiveThreadIncrementally}
      />
    );
    const { rerender } = render(renderHarness('offline'));
    expect(loadMessages).toHaveBeenCalledTimes(1);

    // Five disconnected ↔ reconnecting (offline ↔ degraded) switches over 5s.
    const states = ['degraded', 'offline', 'degraded', 'offline', 'degraded'];
    for (const transport of states) {
      await vi.advanceTimersByTimeAsync(1000);
      rerender(renderHarness(transport));
    }

    // 3s interval → at t=5s only the t=0 and t=3 polls ran; churn never
    // re-armed the loop with an extra immediate request.
    expect(loadMessages).toHaveBeenCalledTimes(2);
  });

  it('keeps the backoff window across unhealthy-status switches', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const loadMessages = vi.fn(() => Promise.reject({ response: { status: 500 } }));
    const renderHarness = (transport) => (
      <Harness
        activeThreadTransportState={transport}
        incrementalPollMs={1000}
        loadMessages={loadMessages}
        shouldPollFn={shouldPollActiveThreadIncrementally}
      />
    );
    try {
      const { rerender } = render(renderHarness('offline'));
      expect(loadMessages).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0); // flush rejection → backoffUntil ≈ +800ms

      // offline → degraded mid-backoff: must not restart the cycle.
      rerender(renderHarness('degraded'));
      rerender(renderHarness('offline'));
      expect(loadMessages).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(799);
      expect(loadMessages).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(loadMessages).toHaveBeenCalledTimes(2);
    } finally {
      Math.random.mockRestore();
    }
  });

  it('pauses the poll while offline and polls immediately on online', async () => {
    const loadMessages = vi.fn(() => Promise.resolve([]));
    const onLine = { value: true };
    const descriptor = Object.getOwnPropertyDescriptor(window.navigator, 'onLine');
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      get: () => onLine.value,
    });
    try {
      onLine.value = false;
      render(<Harness loadMessages={loadMessages} />);
      await vi.advanceTimersByTimeAsync(5000);
      expect(loadMessages).not.toHaveBeenCalled();

      onLine.value = true;
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
      expect(loadMessages).toHaveBeenCalledTimes(1);
    } finally {
      if (descriptor) Object.defineProperty(window.navigator, 'onLine', descriptor);
    }
  });

  it('keeps polling the list across reconnect attempts and stops when connected', async () => {
    const neverPoll = () => false;
    const loadConversations = vi.fn();
    const loadMessages = vi.fn();
    const view = (status) => (
      <Harness
        socketStatus={status}
        loadConversations={loadConversations}
        loadMessages={loadMessages}
        shouldPollFn={neverPoll}
      />
    );
    const { rerender, unmount } = render(view('connecting'));
    await vi.advanceTimersByTimeAsync(7500);
    rerender(view('disconnected'));
    await vi.advanceTimersByTimeAsync(5000);
    rerender(view('reconnecting'));
    await vi.advanceTimersByTimeAsync(2499);
    expect(loadConversations).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(loadConversations).toHaveBeenCalledTimes(1);
    expect(loadConversations).toHaveBeenCalledWith({ silent: true, force: true });
    rerender(view('connected'));
    await vi.advanceTimersByTimeAsync(30000);
    expect(loadConversations).toHaveBeenCalledTimes(1);
    rerender(view('disconnected'));
    await vi.advanceTimersByTimeAsync(15000);
    expect(loadConversations).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(15000);
    expect(loadConversations).toHaveBeenCalledTimes(2);
  });

  it('does not overlap slow list polls while a request is still in flight', async () => {
    const neverPoll = () => false;
    let release;
    const loadConversations = vi.fn().mockImplementationOnce(() => new Promise((resolve) => {
      release = resolve;
    }));
    render(
      <Harness
        socketStatus="disconnected"
        loadConversations={loadConversations}
        loadMessages={vi.fn()}
        shouldPollFn={neverPoll}
      />,
    );

    await vi.advanceTimersByTimeAsync(45000);
    expect(loadConversations).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(15000);
    expect(loadConversations).toHaveBeenCalledTimes(2);
  });

  it('pauses the list fallback while bootstrapping, searching, hidden or offline', async () => {
    const neverPoll = () => false;
    const loadConversations = vi.fn();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    const onLine = vi.spyOn(window.navigator, 'onLine', 'get');
    const view = ({ bootstrap = true, search = false } = {}) => (
      <Harness
        socketStatus="disconnected"
        conversationBootstrapComplete={bootstrap}
        sidebarSearchActive={search}
        loadConversations={loadConversations}
        loadMessages={vi.fn()}
        shouldPollFn={neverPoll}
      />
    );
    try {
      visibility.mockReturnValue('visible');
      onLine.mockReturnValue(true);
      const { rerender } = render(view({ bootstrap: false }));
      await vi.advanceTimersByTimeAsync(15000);
      expect(loadConversations).not.toHaveBeenCalled();

      rerender(view({ search: true }));
      await vi.advanceTimersByTimeAsync(15000);
      expect(loadConversations).not.toHaveBeenCalled();

      rerender(view());
      visibility.mockReturnValue('hidden');
      await vi.advanceTimersByTimeAsync(15000);
      expect(loadConversations).not.toHaveBeenCalled();

      visibility.mockReturnValue('visible');
      onLine.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(15000);
      expect(loadConversations).not.toHaveBeenCalled();

      onLine.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(15000);
      expect(loadConversations).toHaveBeenCalledTimes(1);
      expect(loadConversations).toHaveBeenCalledWith({ silent: true, force: true });
    } finally {
      visibility.mockRestore();
      onLine.mockRestore();
    }
  });
});
