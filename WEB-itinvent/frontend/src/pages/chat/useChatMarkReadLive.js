import { useCallback, useEffect, useRef } from 'react';

import { chatAPI } from '../../api/client';
import { resolveLatestMessageIdInOrder } from '../../components/chat/chatHelpers';
import { CHAT_WS_ENABLED } from '../../lib/chatFeature';
import { chatSocket } from '../../lib/chatSocket';
import { patchSWRCache, peekSWRCache } from '../../lib/swrCache';
import { buildChatThreadCacheKeyParts } from './chatCacheKeys';

export default function useChatMarkReadLive({
  activeConversationIdRef,
  userCacheId,
  emitChatUnreadRefresh,
  markConversationReadLiveRef,
  messagesRef,
  setViewerLastReadAt,
  setViewerLastReadMessageId,
  syncConversationUnreadState,
}) {
  const sendRead = useCallback(async (conversationId, messageId) => {
    const normalizedConversationId = String(conversationId || '').trim();
    const normalizedMessageId = String(messageId || '').trim();
    if (!normalizedConversationId || !normalizedMessageId) return null;
    let payload = null;
    if (CHAT_WS_ENABLED) {
      try {
        payload = await chatSocket.markRead(normalizedConversationId, normalizedMessageId);
      } catch {
        // Fallback to HTTP below.
      }
    }
    if (!payload) {
      payload = await chatAPI.markRead(normalizedConversationId, normalizedMessageId);
    }
    const resolvedMessageId = String(payload?.message_id || normalizedMessageId).trim();
    if (activeConversationIdRef.current === normalizedConversationId && resolvedMessageId) {
      setViewerLastReadMessageId((current) => resolveLatestMessageIdInOrder(
        messagesRef.current,
        current,
        resolvedMessageId,
      ));
      setViewerLastReadAt((current) => String(payload?.read_at || '').trim() || current);
      syncConversationUnreadState(normalizedConversationId, resolvedMessageId);
    } else if (userCacheId && resolvedMessageId) {
      // A switch can flush a pending receipt after the active thread changed.
      // Only advance a known position; never recreate or refresh an evicted page.
      const key = buildChatThreadCacheKeyParts(userCacheId, normalizedConversationId);
      const cached = peekSWRCache(key)?.data;
      const items = cached?.items;
      if (Array.isArray(items)) {
        const marker = cached.viewer_last_read_message_id;
        const before = marker ? items.findIndex(item => item?.id === marker) : -1;
        const after = items.findIndex(item => item?.id === resolvedMessageId);
        if ((!marker || before >= 0) && after > before) {
          patchSWRCache(key, {
            viewer_last_read_message_id: resolvedMessageId,
            viewer_last_read_at: payload?.read_at || cached.viewer_last_read_at,
          });
        }
      }
    }
    emitChatUnreadRefresh();
    return payload;
  }, [
    activeConversationIdRef,
    emitChatUnreadRefresh,
    messagesRef,
    setViewerLastReadAt,
    setViewerLastReadMessageId,
    syncConversationUnreadState,
    userCacheId,
  ]);

  const pendingReads = useRef(new Map());
  const markConversationReadLive = useCallback((conversationId, messageId) => {
    // Room and inbox can deliver the same message before either receipt is acknowledged.
    const key = JSON.stringify([userCacheId, String(conversationId || '').trim(), String(messageId || '').trim()]);
    const pending = pendingReads.current;
    if (!pending.has(key)) {
      pending.set(key, sendRead(conversationId, messageId).finally(() => pending.delete(key)));
    }
    return pending.get(key);
  }, [sendRead, userCacheId]);

  useEffect(() => {
    markConversationReadLiveRef.current = markConversationReadLive;
  }, [markConversationReadLive, markConversationReadLiveRef]);

  return { markConversationReadLive };
}
