import { renderHook, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  chatAPI: {
    getThreadBootstrap: vi.fn(),
    getMessages: vi.fn(),
  },
}));

vi.mock('../../api/client', () => ({
  chatAPI: apiMocks.chatAPI,
}));

vi.mock('../../lib/chatFeature', () => ({
  CHAT_FEATURE_ENABLED: true,
}));

import useChatThreadPrefetch from './useChatThreadPrefetch';
import { clearSWRCache, peekSWRCache } from '../../lib/swrCache';
import { buildChatThreadCacheKeyParts } from './chatCacheKeys';

const renderPrefetchHook = (userCacheId = 'user-1') => renderHook(() => useChatThreadPrefetch({
  conversationsRef: { current: [] },
  threadPrefetchAbortControllersRef: { current: new Map() },
  userCacheId,
  staleTimeMs: 30_000,
}));

describe('useChatThreadPrefetch lightweight bootstrap cache', () => {
  beforeEach(() => {
    clearSWRCache();
    apiMocks.chatAPI.getThreadBootstrap = vi.fn(async () => ({ items: [{ id: 'm-1' }] }));
    apiMocks.chatAPI.getMessages = vi.fn(async () => ({ items: [{ id: 'legacy-m-1' }] }));
  });

  afterEach(() => {
    clearSWRCache();
  });

  it('marks successful lightweight prefetch for hydration and reuses it once cached', async () => {
    const { result } = renderPrefetchHook('user-1');
    let first;
    await act(async () => {
      first = await result.current.prefetchThreadBootstrap('conv-1');
    });

    expect(first.needsThreadHydration).toBe(true);
    expect(apiMocks.chatAPI.getThreadBootstrap).toHaveBeenCalledTimes(1);
    expect(apiMocks.chatAPI.getThreadBootstrap).toHaveBeenCalledWith(
      'conv-1',
      { limit: expect.any(Number), lightweight: 1 },
      { signal: expect.any(AbortSignal) },
    );
    const key = buildChatThreadCacheKeyParts('user-1', 'conv-1');
    expect(peekSWRCache(key)?.data?.needsThreadHydration).toBe(true);

    let second;
    await act(async () => {
      second = await result.current.prefetchThreadBootstrap('conv-1');
    });
    expect(second).toEqual(first);
    expect(apiMocks.chatAPI.getThreadBootstrap).toHaveBeenCalledTimes(1);
  });

  it('does not expose one user scoped prefetch to another user', async () => {
    const firstHook = renderPrefetchHook('user-1');
    await act(async () => {
      await firstHook.result.current.prefetchThreadBootstrap('conv-1');
    });
    expect(apiMocks.chatAPI.getThreadBootstrap).toHaveBeenCalledTimes(1);

    const secondHook = renderPrefetchHook('user-2');
    let data;
    await act(async () => {
      data = await secondHook.result.current.prefetchThreadBootstrap('conv-1');
    });

    expect(data.needsThreadHydration).toBe(true);
    expect(apiMocks.chatAPI.getThreadBootstrap).toHaveBeenCalledTimes(2);
    expect(peekSWRCache(buildChatThreadCacheKeyParts('user-1', 'conv-1'))?.data).not.toBeNull();
    expect(peekSWRCache(buildChatThreadCacheKeyParts('user-2', 'conv-1'))?.data).not.toBeNull();
  });

  it('does not mark the older getMessages fallback for hydration', async () => {
    apiMocks.chatAPI.getThreadBootstrap = undefined;
    const { result } = renderPrefetchHook('user-1');
    let data;
    await act(async () => {
      data = await result.current.prefetchThreadBootstrap('conv-1');
    });

    expect(data).toEqual({ items: [{ id: 'legacy-m-1' }] });
    expect(data.needsThreadHydration).toBeUndefined();
    expect(apiMocks.chatAPI.getMessages).toHaveBeenCalledTimes(1);
    expect(peekSWRCache(buildChatThreadCacheKeyParts('user-1', 'conv-1'))?.data?.needsThreadHydration).toBeUndefined();
  });
});
