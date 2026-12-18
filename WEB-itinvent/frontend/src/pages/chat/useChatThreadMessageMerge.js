import { startTransition, useCallback } from 'react';

import { emitAgentDebugLog } from '../../lib/debugClientLog';
import {
  collectPersistedThreadClientIds,
  pruneFailedThreadMessagesRegistry,
  removeThreadMessageFromList,
  resolveThreadMessageMerge,
  upsertThreadMessagesInList,
} from './chatThreadMessageMerge';

export default function useChatThreadMessageMerge({
  activeConversationIdRef,
  failedThreadMessagesRef = null,
  isLikelyOptimisticReplacement,
  messagesRef,
  promoteConversationToTop,
  queueAutoScroll,
  setMessages,
  setViewerLastReadAt,
  setViewerLastReadMessageId,
  syncConversationPreview,
  withStableMessageRenderKey,
}) {
  const upsertThreadMessages = useCallback((incomingMessages, { replaceByMessageId = null, liveAppear = false } = {}) => {
    const activeConversationId = String(activeConversationIdRef.current || '').trim();
    if (!activeConversationId) return;
    const incoming = Array.isArray(incomingMessages) ? incomingMessages : [incomingMessages];
    const accepted = incoming.filter((message) => {
      const normalizedConversationId = String(message?.conversation_id || '').trim();
      return message?.id && normalizedConversationId && normalizedConversationId === activeConversationId;
    }).length;
    // #region agent log
    emitAgentDebugLog({
      location: 'useChatThreadMessageMerge.js:upsertThreadMessages',
      message: accepted > 0 ? 'upsert accepted messages' : 'upsert filtered all messages',
      hypothesisId: 'H3',
      data: {
        activeConversationId,
        incomingCount: incoming.length,
        acceptedCount: accepted,
        sampleConversationId: String(incoming[0]?.conversation_id || '').trim(),
        sampleMessageId: String(incoming[0]?.id || '').trim(),
      },
    });
    // #endregion
    setMessages((current) => upsertThreadMessagesInList(current, incomingMessages, {
      activeConversationId,
      replaceByMessageId,
      withStableMessageRenderKey,
      liveAppear,
    }));
    // A server copy settles its send: drop the failed-registry entry with the
    // same client_message_id so a thread refresh never restores the bubble.
    // A late local "failed" update for an already persisted send is dropped
    // by the merge above, and its fresh registry entry is pruned here too.
    if (!failedThreadMessagesRef?.current?.get(activeConversationId)?.size) return;
    const persistedClientIds = collectPersistedThreadClientIds(incoming, activeConversationId);
    if (incoming.some(item => item?.isOptimistic)) {
      collectPersistedThreadClientIds(messagesRef?.current, activeConversationId)
        .forEach(clientId => persistedClientIds.add(clientId));
    }
    pruneFailedThreadMessagesRegistry(
      failedThreadMessagesRef?.current,
      activeConversationId,
      persistedClientIds,
    );
  }, [activeConversationIdRef, failedThreadMessagesRef, messagesRef, setMessages, withStableMessageRenderKey]);

  const upsertThreadMessage = useCallback((message, { replaceId = '', liveAppear = false } = {}) => {
    if (!message?.id) return;
    const messageId = String(message.id || '').trim();
    const normalizedReplaceId = String(replaceId || '').trim();
    const replaceByMessageId = normalizedReplaceId && messageId
      ? new Map([[messageId, normalizedReplaceId]])
      : null;
    upsertThreadMessages([message], { replaceByMessageId, liveAppear });
  }, [upsertThreadMessages]);

  const mergeMessageIntoThread = useCallback((message, { liveAppear = false } = {}) => {
    const resolved = resolveThreadMessageMerge(message, messagesRef.current, {
      isLikelyOptimisticReplacement,
      withStableMessageRenderKey,
    });
    if (!resolved) return;
    upsertThreadMessage(resolved.message, { replaceId: resolved.replaceId, liveAppear });
  }, [
    isLikelyOptimisticReplacement,
    messagesRef,
    upsertThreadMessage,
    withStableMessageRenderKey,
  ]);

  const applyOutgoingThreadMessage = useCallback((conversationId, message, {
    replaceId = '',
    previewOverrides = { unread_count: 0 },
    scroll = false,
    scrollSource = 'outgoingMessage',
    promote = true,
  } = {}) => {
    const normalizedConversationId = String(conversationId || '').trim();
    if (!normalizedConversationId || !message?.id) return false;

    upsertThreadMessage(message, { replaceId, liveAppear: true });
    const isActiveConversation = normalizedConversationId === String(activeConversationIdRef.current || '').trim();
    if (isActiveConversation && message?.is_own && !message?.isOptimistic) {
      setViewerLastReadMessageId(String(message.id || '').trim());
      setViewerLastReadAt(String(message.created_at || '').trim());
    }
    startTransition(() => {
      syncConversationPreview(normalizedConversationId, message, previewOverrides);
      if (promote) promoteConversationToTop(normalizedConversationId);
    });
    if (scroll && isActiveConversation) {
      queueAutoScroll('bottom_instant', scrollSource, { userInitiated: true });
    }
    return true;
  }, [
    activeConversationIdRef,
    promoteConversationToTop,
    queueAutoScroll,
    setViewerLastReadAt,
    setViewerLastReadMessageId,
    syncConversationPreview,
    upsertThreadMessage,
  ]);

  const removeThreadMessage = useCallback((messageId) => {
    const normalizedMessageId = String(messageId || '').trim();
    if (!normalizedMessageId) return;
    setMessages((current) => removeThreadMessageFromList(current, normalizedMessageId));
  }, [setMessages]);

  return {
    applyOutgoingThreadMessage,
    mergeMessageIntoThread,
    removeThreadMessage,
    upsertThreadMessage,
    upsertThreadMessages,
  };
}
