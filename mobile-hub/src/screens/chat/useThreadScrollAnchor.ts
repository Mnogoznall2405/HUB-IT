import { logChatDevice } from '../../diagnostics/chatDeviceLog';
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { FlatList, NativeScrollEvent, NativeSyntheticEvent, ViewToken } from 'react-native';
import * as chatApi from '../../api/chatApi';
import type { ChatMessage } from '../../api/types';
import { formatApiError } from '../../api/formatError';
import { findLatestIncomingMessage, mergeMessages } from '../../chat/chatState';
import { mergeNativeChatThreadHistory } from '../../chat/nativeChatThreadHistory';
import { showNativeToast } from '../../components/nativeToast';
import type { useThreadSearch } from './useThreadSearch';
import type { ScrollDateHandle } from '../../components/chat/ChatScrollDate';

type ThreadSearch = ReturnType<typeof useThreadSearch>;

/** Scroll anchor + in-thread navigation: focus/highlight a message, jump to
 * bottom (fetching the newest page when newer history exists) and the
 * FlatList scroll/layout handlers that keep the anchor stable. */
export function useThreadScrollAnchor({
  conversationId,
  userId,
  offlineMode,
  reduceMotion,
  mountedRef,
  loading,
  messages,
  setMessages,
  listRef,
  nearBottomRef,
  knownMessageIdsRef,
  highlightTimerRef,
  pendingBottomAnchorRef,
  pendingAnchorAnimatedRef,
  pendingAnchorGenerationRef,
  pendingAnchorTimerRef,
  anchorToBottom,
  loadGenerationRef,
  historyNavigationRef,
  accumulatedMessagesRef,
  historyMayHaveGapsRef,
  loadingOlderRef,
  loadingNewerRef,
  setLoadingOlder,
  hasNewer,
  setHasOlder,
  setOlderCursor,
  setHasNewer,
  setNewerCursor,
  loadOlder,
  loadNewer,
  focusAnchorId,
  setFocusAnchorId,
  setHighlightedMessageId,
  setShowJumpToBottom,
  setNewMessageCount,
  markRead,
  search,
}: {
  conversationId: string;
  userId?: number;
  offlineMode: boolean;
  reduceMotion: boolean;
  mountedRef: MutableRefObject<boolean>;
  loading: boolean;
  messages: ChatMessage[];
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  listRef: MutableRefObject<FlatList<ChatMessage> | null>;
  nearBottomRef: MutableRefObject<boolean>;
  knownMessageIdsRef: MutableRefObject<Set<string>>;
  highlightTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  pendingBottomAnchorRef: MutableRefObject<boolean>;
  pendingAnchorAnimatedRef: MutableRefObject<boolean>;
  pendingAnchorGenerationRef: MutableRefObject<number>;
  pendingAnchorTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  anchorToBottom: (animated?: boolean, complete?: boolean) => void;
  loadGenerationRef: MutableRefObject<number>;
  historyNavigationRef: MutableRefObject<number>;
  accumulatedMessagesRef: MutableRefObject<ChatMessage[]>;
  historyMayHaveGapsRef: MutableRefObject<boolean>;
  loadingOlderRef: MutableRefObject<boolean>;
  loadingNewerRef: MutableRefObject<boolean>;
  setLoadingOlder: Dispatch<SetStateAction<boolean>>;
  hasNewer: boolean;
  setHasOlder: Dispatch<SetStateAction<boolean>>;
  setOlderCursor: Dispatch<SetStateAction<string | null>>;
  setHasNewer: Dispatch<SetStateAction<boolean>>;
  setNewerCursor: Dispatch<SetStateAction<string | null>>;
  loadOlder: () => Promise<void>;
  loadNewer: () => Promise<void>;
  focusAnchorId: string | null;
  setFocusAnchorId: Dispatch<SetStateAction<string | null>>;
  setHighlightedMessageId: Dispatch<SetStateAction<string | null>>;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
  setNewMessageCount: Dispatch<SetStateAction<number>>;
  markRead: (latest?: ChatMessage | null) => void;
  search: ThreadSearch;
}) {
  const { setSearching, closeSearch, setResultIndex, searchRequestRef } = search;

  // F-JUMPBACK: id of the message nearest the visible top edge (inverted
  // list → the largest viewable index). Used as the "where I was" anchor when
  // a reply/search jump leaves the current window.
  const [returnPath, setReturnPath] = useState<string[]>([]);
  const returnAnchorId = returnPath[returnPath.length - 1] ?? null;
  const visibleTopMessageIdRef = useRef<string | null>(null);
  const dateBadge = useRef<ScrollDateHandle>(null);
  // A local jump must supersede a pending history request too.
  const focusRequest = useRef(0);
  useEffect(() => {
    focusRequest.current += 1;
    visibleTopMessageIdRef.current = null;
    setReturnPath(path => path.length ? [] : path);
  }, [conversationId, userId]);
  const handleViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ViewToken[] }) => {
    let top: string | null = null;
    let date: string | undefined;
    let maxIndex = -1;
    for (const token of viewableItems) {
      const index = Number(token.index ?? -1);
      if (index > maxIndex && token.item && typeof token.item.id === 'string') {
        maxIndex = index;
        top = token.item.id;
        date = token.item.created_at;
      }
    }
    visibleTopMessageIdRef.current = top;
    dateBadge.current?.update(date);
  });

  useEffect(() => {
    if (loading || !focusAnchorId) return;
    const index = messages.findIndex((item) => item.id === focusAnchorId);
    if (index < 0) return;
    const timer = setTimeout(() => {
      listRef.current?.scrollToIndex({ index, animated: false, viewPosition: 0.5 });
      setHighlightedMessageId(focusAnchorId);
      setFocusAnchorId(null);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setHighlightedMessageId(null);
        highlightTimerRef.current = null;
      }, 2200);
    }, 0);
    return () => clearTimeout(timer);
  }, [focusAnchorId, loading, messages]);

  const invalidatePages = useCallback(() => {
    historyNavigationRef.current += 1;
    loadingOlderRef.current = false;
    loadingNewerRef.current = false;
    setLoadingOlder(false);
    return historyNavigationRef.current;
  }, [historyNavigationRef, loadingOlderRef, loadingNewerRef, setLoadingOlder]);

  const focusWindow = useCallback(async (message: ChatMessage, index?: number) => {
    const focus = ++focusRequest.current;
    const request = searchRequestRef.current;
    const finishFocus = () => index == null ? closeSearch() : setResultIndex(index);
    if (offlineMode && (
      messages.some((item) => item.id === message.id)
      || accumulatedMessagesRef.current.some((item) => item.id === message.id)
    )) {
      // Prefer showing from accumulated history when the current window lacks the hit.
      if (!messages.some((item) => item.id === message.id)) {
        setMessages((current) => mergeMessages(
          accumulatedMessagesRef.current,
          current.filter((item) => item.local_status),
          userId,
        ));
      }
      setFocusAnchorId(message.id);
      finishFocus();
      return true;
    }
    if (offlineMode) {
      showNativeToast('Сообщение не сохранено', 'Для загрузки этого участка переписки нужно подключение.');
      return;
    }
    const generation = loadGenerationRef.current;
    const navigation = invalidatePages();
    const isCurrentHistory = () => mountedRef.current
      && focus === focusRequest.current
      && generation === loadGenerationRef.current
      && navigation === historyNavigationRef.current
      && (index == null || request === searchRequestRef.current);
    setSearching(true);
    try {
      const page = await chatApi.getThreadBootstrap(conversationId, {
        focusMessageId: message.id,
        limit: 80,
        lightweight: false,
      });
      if (!isCurrentHistory()) return;
      const normalized = mergeMessages([], page.items, userId);
      // A missing anchor can return a successful latest-page response.
      if (!normalized.some(item => item.id === message.id && (index == null || !item.is_deleted))) {
        showNativeToast('Сообщение недоступно', 'Не удалось найти исходное сообщение.');
        return;
      }
      // The old window could start another page while the jump was pending.
      invalidatePages();
      knownMessageIdsRef.current = new Set([
        ...knownMessageIdsRef.current,
        ...normalized.map((item) => item.id),
      ]);
      accumulatedMessagesRef.current = mergeNativeChatThreadHistory(
        accumulatedMessagesRef.current,
        normalized,
        userId,
      );
      historyMayHaveGapsRef.current = Boolean(
        historyMayHaveGapsRef.current || page.has_older || page.has_newer,
      );
      // Display window only — durable history stays in accumulatedMessagesRef.
      // Keep queued locals: the page never contains them and the outbox would
      // otherwise re-insert them on its next notify, flashing the rows.
      setMessages((current) => mergeMessages(
        normalized,
        current.filter((item) => item.local_status),
        userId,
      ));
      setHasOlder(page.has_older);
      setOlderCursor(page.older_cursor_message_id);
      setHasNewer(page.has_newer);
      setNewerCursor(page.newer_cursor_message_id);
      setFocusAnchorId(page.initial_anchor_message_id || message.id);
      nearBottomRef.current = !page.has_newer;
      setShowJumpToBottom(page.has_newer);
      finishFocus();
      return true;
    } catch (cause) {
      if (isCurrentHistory()) {
        showNativeToast('Не удалось перейти к сообщению', formatApiError(cause, 'Повторите попытку'));
      }
    } finally {
      // T14: a racing loadInitial/jump invalidates isCurrentHistory() — the
      // spinner still must be released, only unmount may skip it.
      if (mountedRef.current && request === searchRequestRef.current) setSearching(false);
    }
  }, [closeSearch, conversationId, invalidatePages, messages, offlineMode, searchRequestRef, setResultIndex, userId]);

  const focusSearchResult = useCallback(async (message: ChatMessage, index?: number) => {
    await focusWindow(message, index);
  }, [focusWindow]);

  const focusMessageById = useCallback(async (targetMessageId: string, originId?: string, returning = false) => {
    const normalizedId = String(targetMessageId || '').trim();
    if (!normalizedId) return;
    const loaded = messages.some(message => message.id === normalizedId);
    const origin = originId || (!loaded ? visibleTopMessageIdRef.current || messages[messages.length - 1]?.id : null);
    if (loaded) {
      focusRequest.current += 1;
      setFocusAnchorId(normalizedId);
    } else {
      // Offline the accumulated history is the only source. Online the
      // server supplies a contiguous window and its own pair of cursors.
      const focused = await focusWindow({
        id: normalizedId, conversation_id: conversationId, sender_user_id: 0,
      });
      if (!focused) return;
    }
    // Keep an exact, bounded trail of replies, even within the loaded page.
    // Failed or superseded jumps must neither add nor consume a step.
    if (returning) {
      setReturnPath(path => path[path.length - 1] === normalizedId ? path.slice(0, -1) : path);
    } else if (origin && origin !== normalizedId) {
      setReturnPath(path => path[path.length - 1] === origin ? path : [...path.slice(-15), origin]);
    }
  }, [conversationId, focusWindow, messages]);

  const returnToAnchor = useCallback(async () => {
    if (returnAnchorId) await focusMessageById(returnAnchorId, undefined, true);
  }, [focusMessageById, returnAnchorId]);

  const jumpToBottom = useCallback(async () => {
    logChatDevice('jump_bottom', { detached: hasNewer });
    const focus = ++focusRequest.current;
    if (offlineMode) {
      const local = mergeMessages(accumulatedMessagesRef.current, messages, userId);
      if (!local.length) return;
      setReturnPath([]);
      setMessages(local);
      setFocusAnchorId(local[0].id);
      setShowJumpToBottom(false);
      setNewMessageCount(0);
      return;
    }
    if (!hasNewer) {
      setReturnPath([]);
      listRef.current?.scrollToOffset({ offset: 0, animated: !reduceMotion });
      nearBottomRef.current = true;
      setShowJumpToBottom(false);
      setNewMessageCount(0);
      markRead(findLatestIncomingMessage(messages, userId));
      return;
    }
    const generation = loadGenerationRef.current;
    const navigation = invalidatePages();
    const isCurrentHistory = () => mountedRef.current
      && focus === focusRequest.current
      && generation === loadGenerationRef.current
      && navigation === historyNavigationRef.current;
    try {
      const page = await chatApi.getMessagesPage(conversationId, { limit: 80 });
      if (!isCurrentHistory()) return;
      setReturnPath([]);
      invalidatePages();
      const normalized = mergeMessages([], page.items, userId);
      knownMessageIdsRef.current = new Set([
        ...knownMessageIdsRef.current,
        ...normalized.map((item) => item.id),
      ]);
      accumulatedMessagesRef.current = mergeNativeChatThreadHistory(
        accumulatedMessagesRef.current,
        normalized,
        userId,
      );
      historyMayHaveGapsRef.current = Boolean(
        historyMayHaveGapsRef.current || page.has_older || page.has_newer,
      );
      setMessages((current) => mergeMessages(
        normalized,
        current.filter((item) => item.local_status),
        userId,
      ));
      setHasOlder(page.has_older);
      setOlderCursor(page.older_cursor_message_id);
      setHasNewer(page.has_newer);
      setNewerCursor(page.newer_cursor_message_id);
      nearBottomRef.current = !page.has_newer;
      setShowJumpToBottom(page.has_newer);
      setNewMessageCount(0);
      markRead(findLatestIncomingMessage(normalized, userId));
    } catch (cause) {
      if (isCurrentHistory()) {
        showNativeToast('Не удалось перейти к новым сообщениям', formatApiError(cause, 'Повторите попытку'));
      }
    }
  }, [conversationId, hasNewer, invalidatePages, markRead, messages, offlineMode, reduceMotion, userId]);

  const handleMessageListEndReached = useCallback(() => {
    void loadOlder();
  }, [loadOlder]);

  const handleMessageListScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const nearBottom = event.nativeEvent.contentOffset.y < 96;
    const nextNearBottom = nearBottom && !hasNewer;
    if (!nextNearBottom && pendingBottomAnchorRef.current) {
      pendingBottomAnchorRef.current = false;
      pendingAnchorGenerationRef.current += 1;
      if (pendingAnchorTimerRef.current) clearTimeout(pendingAnchorTimerRef.current);
      pendingAnchorTimerRef.current = null;
    }
    if (nearBottomRef.current !== nextNearBottom) {
      nearBottomRef.current = nextNearBottom;
      setShowJumpToBottom(!nextNearBottom);
      if (nextNearBottom) {
        setNewMessageCount(0);
        markRead(findLatestIncomingMessage(messages, userId));
      }
    }
    if (nearBottom && hasNewer) void loadNewer();
  }, [hasNewer, loadNewer, markRead, messages]);

  // T9: pending retry of a failed scrollToIndex — the approximate offset
  // scroll lands first, then one precise retry runs after the rows lay out.
  const scrollFailureRetryRef = useRef<ReturnType<typeof requestAnimationFrame> | null>(null);
  useEffect(() => () => {
    if (scrollFailureRetryRef.current !== null) cancelAnimationFrame(scrollFailureRetryRef.current);
  }, []);

  const handleMessageScrollFailure = useCallback((info: {
    averageItemLength: number;
    index: number;
  }) => {
    listRef.current?.scrollToOffset({
      offset: Math.max(0, info.averageItemLength * info.index),
      animated: false,
    });
    if (scrollFailureRetryRef.current !== null) cancelAnimationFrame(scrollFailureRetryRef.current);
    scrollFailureRetryRef.current = requestAnimationFrame(() => {
      scrollFailureRetryRef.current = null;
      listRef.current?.scrollToIndex({ index: info.index, animated: false, viewPosition: 0.5 });
    });
  }, []);

  const handleMessageListLayoutChange = useCallback(() => {
    if (pendingBottomAnchorRef.current) {
      anchorToBottom(pendingAnchorAnimatedRef.current);
    } else if (nearBottomRef.current) {
      anchorToBottom(false);
    }
  }, [anchorToBottom]);

  const handleMessageContentSizeChange = useCallback(() => {
    if (!pendingBottomAnchorRef.current) return;
    const generation = pendingAnchorGenerationRef.current;
    requestAnimationFrame(() => {
      if (pendingAnchorGenerationRef.current !== generation) return;
      if (pendingAnchorTimerRef.current) clearTimeout(pendingAnchorTimerRef.current);
      pendingAnchorTimerRef.current = null;
      anchorToBottom(pendingAnchorAnimatedRef.current, true);
    });
  }, [anchorToBottom]);

  return {
    focusSearchResult,
    focusMessageById,
    jumpToBottom,
    returnDepth: returnPath.length,
    returnToAnchor,
    handleViewableItemsChanged,
    dateBadge,
    handleMessageListEndReached,
    handleMessageListScroll,
    handleMessageScrollFailure,
    handleMessageListLayoutChange,
    handleMessageContentSizeChange,
  };
}
