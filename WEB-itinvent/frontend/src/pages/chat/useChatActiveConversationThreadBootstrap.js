import { useEffect, useLayoutEffect } from 'react';

import { invalidateSWRCacheByPrefix, peekSWRCache } from '../../lib/swrCache';
import { buildChatThreadCacheKeyParts } from './chatCacheKeys';
import { CHAT_MOBILE_SCREEN_TRANSITION_MS } from './chatMobileModel';

const CHAT_SWR_STALE_TIME_MS = 30_000;

export function buildActiveConversationThreadLayoutKey(userCacheId, activeConversationId) {
  return `${userCacheId}:${String(activeConversationId || '').trim()}`;
}

export function shouldInvalidateThreadCacheFromNotification(requestedConversationId, activeConversationId) {
  return String(requestedConversationId || '').trim() === String(activeConversationId || '').trim();
}

export default function useChatActiveConversationThreadBootstrap({
  activeConversationId,
  linkedCardId,
  resolvingLink,
  activeConversationIdRef,
  applyLatestThreadPayload,
  cancelPendingInitialAnchorRef,
  clearInitialViewportGuard,
  clearMobileKeyboardSettleTimeouts,
  focusComposerRef,
  hydratedThreadConversationIdRef,
  isMobile,
  lastHandledThreadLayoutKeyRef,
  loadThreadBootstrap,
  logChatDebugRef,
  messagesLoadingRequestSeqRef,
  mobileMotionDisabled,
  olderHistoryExhaustedRef,
  queueInitialThreadPositionRef,
  requestedConversationId,
  taskInbox = null,
  resetMessageSearch,
  resolvePendingInitialAnchorFromPayload,
  setEditingMessage,
  setMessages,
  setMessagesHasMore,
  setMessagesHasNewer,
  setMessagesLoading,
  setOlderHistoryUnavailable,
  setReplyMessage,
  setViewerLastReadAt,
  setViewerLastReadMessageId,
  userCacheId,
}) {
  // Aborted bootstrap (unmount/StrictMode replay) must not leave the layout key
  // marked as handled — a remount without data has to start the load again.
  useEffect(() => () => {
    const activeId = String(activeConversationIdRef?.current || '').trim();
    const hydratedId = String(hydratedThreadConversationIdRef?.current || '').trim();
    if (activeId && hydratedId !== activeId) {
      lastHandledThreadLayoutKeyRef.current = '';
    }
  }, [activeConversationIdRef, hydratedThreadConversationIdRef, lastHandledThreadLayoutKeyRef]);

  useLayoutEffect(() => {
    if (resolvingLink) return;
    const threadKey = buildActiveConversationThreadLayoutKey(userCacheId, activeConversationId);
    const layoutKey = linkedCardId ? `${threadKey}:card:${linkedCardId}` : threadKey;
    if (lastHandledThreadLayoutKeyRef.current === layoutKey) return;
    lastHandledThreadLayoutKeyRef.current = layoutKey;
    // A prefetched thread is applied synchronously, before the later lifecycle effect.
    activeConversationIdRef.current = activeConversationId;

    if (!activeConversationId) {
      logChatDebugRef.current?.('effect:activeConversation:clear');
      cancelPendingInitialAnchorRef.current?.();
      clearInitialViewportGuard('conversation_cleared');
      clearMobileKeyboardSettleTimeouts();
      hydratedThreadConversationIdRef.current = '';
      setMessages([]);
      setMessagesHasMore(false);
      setMessagesHasNewer(false);
      setViewerLastReadMessageId('');
      setViewerLastReadAt('');
      messagesLoadingRequestSeqRef.current = 0;
      setMessagesLoading(false);
      setReplyMessage(null);
      setEditingMessage(null);
      return;
    }
    logChatDebugRef.current?.('effect:activeConversation:load', {
      conversationId: activeConversationId,
    });
    olderHistoryExhaustedRef.current.delete(activeConversationId);
    setOlderHistoryUnavailable(false);
    clearMobileKeyboardSettleTimeouts();

    const isFromNotification = shouldInvalidateThreadCacheFromNotification(
      requestedConversationId,
      activeConversationId,
    );

    if (isFromNotification && !taskInbox) {
      invalidateSWRCacheByPrefix('chat', 'thread', userCacheId, activeConversationId);
    }

    const cachedThreadEntry = !isFromNotification
      ? peekSWRCache(
        buildChatThreadCacheKeyParts(userCacheId, activeConversationId),
        { staleTimeMs: CHAT_SWR_STALE_TIME_MS },
      )
      : null;

    const applyCachedThreadPayload = () => {
      if (!cachedThreadEntry?.data) return false;
      if (cachedThreadEntry.isFresh && cachedThreadEntry.data.needsThreadHydration) {
        // The controller applies the lightweight cache hit immediately and fills in receipts and reactions.
        void loadThreadBootstrap(activeConversationId, { reason: 'effect:activeConversation:prefetched' });
      } else {
        applyLatestThreadPayload(activeConversationId, cachedThreadEntry.data);
        resolvePendingInitialAnchorFromPayload(activeConversationId, cachedThreadEntry.data);
        setMessagesLoading(false);
        // Fresh SWR entries (<=30s) need no revalidation at all; stale ones go
        // through getOrFetchSWR without force so in-flight dedup still applies.
        if (!cachedThreadEntry.isFresh) {
          void loadThreadBootstrap(activeConversationId, {
            silent: true,
            reason: 'effect:activeConversation:revalidate',
          });
        }
      }
      setReplyMessage(null);
      setEditingMessage(null);
      resetMessageSearch();
      return true;
    };

    const startColdThreadLoad = () => {
      hydratedThreadConversationIdRef.current = '';
      setMessages([]);
      setMessagesHasMore(false);
      setMessagesHasNewer(false);
      setViewerLastReadMessageId('');
      setViewerLastReadAt('');
      void loadThreadBootstrap(activeConversationId, {
        reason: taskInbox ? 'effect:activeConversation:taskDiscussion' : isFromNotification ? 'effect:activeConversation:fromNotification' : 'effect:activeConversation',
        force: isFromNotification,
        ...(isFromNotification && taskInbox ? { taskInbox } : {}),
      });
      setReplyMessage(null);
      setEditingMessage(null);
      resetMessageSearch();
    };

    const scheduleInitialThreadPosition = () => {
      if (!isMobile || mobileMotionDisabled) {
        queueInitialThreadPositionRef.current?.(activeConversationId);
        return undefined;
      }
      const timeoutId = window.setTimeout(() => {
        queueInitialThreadPositionRef.current?.(activeConversationId);
      }, CHAT_MOBILE_SCREEN_TRANSITION_MS);
      return () => window.clearTimeout(timeoutId);
    };

    const scheduleFocusComposer = () => {
      if (!isMobile || mobileMotionDisabled) {
        focusComposerRef.current?.();
        return undefined;
      }
      const timeoutId = window.setTimeout(() => {
        focusComposerRef.current?.();
      }, CHAT_MOBILE_SCREEN_TRANSITION_MS);
      return () => window.clearTimeout(timeoutId);
    };

    if (cachedThreadEntry?.data) {
      const applied = applyCachedThreadPayload();
      if (applied) {
        const positionCleanup = scheduleInitialThreadPosition();
        const focusCleanup = scheduleFocusComposer();
        return () => {
          positionCleanup?.();
          focusCleanup?.();
        };
      }
    }

    startColdThreadLoad();
    if (linkedCardId) return;
    const positionCleanup = scheduleInitialThreadPosition();
    const focusCleanup = scheduleFocusComposer();
    return () => {
      positionCleanup?.();
      focusCleanup?.();
    };
  }, [
    activeConversationId,
    applyLatestThreadPayload,
    cancelPendingInitialAnchorRef,
    clearInitialViewportGuard,
    clearMobileKeyboardSettleTimeouts,
    focusComposerRef,
    hydratedThreadConversationIdRef,
    isMobile,
    lastHandledThreadLayoutKeyRef,
    linkedCardId,
    loadThreadBootstrap,
    logChatDebugRef,
    messagesLoadingRequestSeqRef,
    mobileMotionDisabled,
    olderHistoryExhaustedRef,
    queueInitialThreadPositionRef,
    requestedConversationId,
    resolvingLink,
    resetMessageSearch,
    resolvePendingInitialAnchorFromPayload,
    setEditingMessage,
    setMessages,
    setMessagesHasMore,
    setMessagesHasNewer,
    setMessagesLoading,
    setOlderHistoryUnavailable,
    setReplyMessage,
    setViewerLastReadAt,
    setViewerLastReadMessageId,
    taskInbox,
    userCacheId,
  ]);
}
