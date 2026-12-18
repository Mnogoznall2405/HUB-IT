import { useRef, useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { chatAPI } from '../../api/client';
import { clearSWRCache, peekSWRCache, setSWRCache } from '../../lib/swrCache';
import useChatConversationsController from './useChatConversationsController';
import useChatSessionPersistenceEffects from './useChatSessionPersistenceEffects';

vi.mock('../../api/client', () => ({ chatAPI: { getConversations: vi.fn() } }));
vi.mock('../../lib/chatFeature', () => ({ CHAT_FEATURE_ENABLED: true }));

const key = ['chat', 'conversations', '7'];
const page = (start, end) => ({
  items: Array.from({ length: end - start }, (_, i) => ({ id: `room-${start + i}` })),
  has_more: end < 120,
  next_cursor: end < 120 ? `after-${end}` : null,
});

function useSidebar() {
  const [conversations, setConversations] = useState([]);
  const conversationsCacheHydratedRef = useRef(false);
  const controller = useChatConversationsController({
    userCacheId: '7', conversationsCacheKeyParts: key, conversationsCacheHydratedRef,
    setConversations, setConversationsLoading: vi.fn(), notifyApiError: vi.fn(),
    conversationsRef: useRef([]), conversationsRequestSeqRef: useRef(0),
    conversationsLoadingRequestSeqRef: useRef(0), conversationsLoadingRef: useRef(false),
    lastConversationsLoadAtRef: useRef(0), sidebarScrollRef: useRef(null),
  });
  useChatSessionPersistenceEffects({
    conversations, conversationsCacheKeyParts: key, conversationsCacheHydratedRef, syncSessionState: false,
  });
  return { ...controller, conversations, setConversations };
}

describe('chat list across navigation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    chatAPI.getConversations.mockReset();
    clearSWRCache();
  });

  it('resumes after 50 and 100 rooms without renewing server freshness on a local change', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
    chatAPI.getConversations.mockResolvedValueOnce(page(0, 50))
      .mockResolvedValueOnce(page(50, 100)).mockResolvedValueOnce(page(100, 120));
    let view = renderHook(useSidebar);
    await act(async () => { await view.result.current.loadConversations(); });
    for (const count of [50, 100]) {
      clock.mockReturnValue(100000 + count);
      act(() => view.result.current.setConversations(items => items.map(item => ({ ...item, unread_count: 1 }))));
      view.unmount();
      view = renderHook(useSidebar);
      await act(async () => { await view.result.current.loadConversations(); });
      expect(view.result.current.conversations).toHaveLength(count);
      await act(async () => { await view.result.current.loadMoreConversations(); });
      expect(chatAPI.getConversations).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: `after-${count}` }));
    }
    expect(peekSWRCache(key).updatedAt).toBe(100000);
    expect(new Set(view.result.current.conversations.map(item => item.id)).size).toBe(120);
    expect(chatAPI.getConversations).toHaveBeenCalledTimes(3);
  });

  it('refreshes an incomplete cached snapshot instead of treating it as the last page', async () => {
    setSWRCache(key, { items: page(0, 50).items });
    chatAPI.getConversations.mockResolvedValueOnce(page(0, 50)).mockResolvedValueOnce(page(50, 100));
    const { result } = renderHook(useSidebar);
    await act(async () => { await result.current.loadConversations(); });
    await act(async () => { await result.current.loadMoreConversations(); });
    expect(result.current.conversations).toHaveLength(100);
  });

  it('ignores an old page that arrives after a replacement list even if its cursor is unchanged', async () => {
    let resolveOld;
    chatAPI.getConversations.mockResolvedValueOnce(page(0, 50))
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce(page(0, 50)).mockResolvedValueOnce(page(50, 100));
    const { result } = renderHook(useSidebar);
    await act(async () => { await result.current.loadConversations(); });
    const old = result.current.loadMoreConversations();
    await act(async () => { await result.current.loadConversations({ force: true }); });
    await act(async () => {
      resolveOld({ items: [{ id: 'obsolete' }], has_more: false });
      await old;
    });
    await act(async () => { await result.current.loadMoreConversations(); });
    expect(result.current.conversations).toHaveLength(100);
    expect(result.current.conversations.some(item => item.id === 'obsolete')).toBe(false);
  });
});
