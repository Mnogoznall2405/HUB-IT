import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { chatAPI } from '../../api/client';
import { clearSWRCache, peekSWRCache, setSWRCache } from '../../lib/swrCache';
import { buildChatThreadCacheKeyParts } from './chatCacheKeys';
import useChatMarkReadLive from './useChatMarkReadLive';

vi.mock('../../api/client', () => ({ chatAPI: { markRead: vi.fn() } }));
vi.mock('../../lib/chatFeature', () => ({ CHAT_WS_ENABLED: false }));
vi.mock('../../lib/chatSocket', () => ({ chatSocket: {} }));

afterEach(clearSWRCache);

it('advances only the old thread after switching, without regressing on out-of-order acknowledgements', async () => {
  chatAPI.markRead.mockClear();
  const key = buildChatThreadCacheKeyParts('u', 'A');
  const other = buildChatThreadCacheKeyParts('other', 'A');
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const snapshot = { items, viewer_last_read_message_id: 'a' };
  setSWRCache(key, snapshot);
  setSWRCache(other, snapshot);
  const stamp = peekSWRCache(key).updatedAt;
  const activeConversationIdRef = { current: 'A' };
  const setViewerLastReadMessageId = vi.fn();
  const { result } = renderHook(() => useChatMarkReadLive({
    activeConversationIdRef, userCacheId: 'u', markConversationReadLiveRef: { current: null },
    messagesRef: { current: items }, setViewerLastReadMessageId, setViewerLastReadAt: vi.fn(),
    syncConversationUnreadState: vi.fn(), emitChatUnreadRefresh: vi.fn(),
  }));
  let finish;
  chatAPI.markRead.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ message_id: 'c', read_at: 'new' });
  await act(async () => {
    const slow = result.current.markConversationReadLive('A', 'b');
    const duplicate = result.current.markConversationReadLive('A', 'b');
    expect(chatAPI.markRead).toHaveBeenCalledTimes(1);
    activeConversationIdRef.current = 'B';
    await result.current.markConversationReadLive('A', 'c');
    finish({ message_id: 'b', read_at: 'old' });
    await Promise.all([slow, duplicate]);
  });
  expect(peekSWRCache(key)).toMatchObject({ updatedAt: stamp, data: { viewer_last_read_message_id: 'c', viewer_last_read_at: 'new' } });
  expect(peekSWRCache(other).data.viewer_last_read_message_id).toBe('a');
  expect(setViewerLastReadMessageId).not.toHaveBeenCalled();
});
