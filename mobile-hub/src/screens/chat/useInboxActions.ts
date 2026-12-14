import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { router, useFocusEffect } from 'expo-router';
import * as chatApi from '../../api/chatApi';
import type {
  ChatConversationSummary,
  ChatGlobalMessageSearchHit,
  ChatUserSummary,
} from '../../api/types';
import { formatApiError } from '../../api/formatError';
import { noteThreadOpenTap, type ThreadOpenSource } from '../../diagnostics/uiTiming';
import { nextInboxRowSettings } from '../../chat/chatGestures';
import { filterConversationsByLocalQuery } from '../../chat/nativeChatLocalSearch';
import { showNativeToast } from '../../components/nativeToast';

const NO_MESSAGES: ChatGlobalMessageSearchHit[] = [];

/** Inbox actions: search, assistant, new chat, settings and navigation. */
export function useInboxActions({
  userId,
  offlineMode,
  mountedRef,
  ownerRef,
  items,
  itemsRef,
  remoteSearchItemsRef,
  setItems,
  load,
  loadMore,
  loadFolders,
}: {
  userId: number;
  offlineMode: boolean;
  mountedRef: MutableRefObject<boolean>;
  ownerRef: MutableRefObject<number>;
  items: ChatConversationSummary[];
  itemsRef: MutableRefObject<ChatConversationSummary[]>;
  remoteSearchItemsRef: MutableRefObject<ChatConversationSummary[]>;
  setItems: Dispatch<SetStateAction<ChatConversationSummary[]>>;
  load: (mode?: 'initial' | 'refresh' | 'silent') => Promise<void>;
  loadMore: () => Promise<void>;
  loadFolders: () => Promise<void>;
}) {
  const [search, setSearch] = useState('');
  const [remoteResult, setRemoteResult] = useState<{
    userId: number; query: string; messages: ChatGlobalMessageSearchHit[];
  } | null>(null);
  const [searching, setSearching] = useState(false);
  const [failure, setFailure] = useState<{ query: string; userId: number; message: string } | null>(null);
  const [newChatOwner, setNewChatOwner] = useState<number | null>(null);
  const newChatOpen = newChatOwner === userId;
  const setNewChatOpen = useCallback((open: boolean) => setNewChatOwner(open ? userId : null), [userId]);
  const [users, setUsers] = useState<ChatUserSummary[]>([]);
  const [actionConversation, setActionConversation] = useState<ChatConversationSummary | null>(null);
  const searchRequestRef = useRef(0);
  const [assistantStatus, setAssistantStatus] = useState<'idle' | 'opening' | 'denied' | 'error'>('idle');
  const assistantRequest = useRef<symbol | null>(null);

  useEffect(() => {
    setNewChatOwner(null);
    setUsers([]);
    setSearch('');
    setActionConversation(null);
  }, [userId]);

  const query = search.trim();
  const remote = !offlineMode && remoteResult?.userId === userId && remoteResult.query === query ? remoteResult : null;
  const searchMessages = remote?.messages ?? NO_MESSAGES;
  // Realtime events replace the matching summaries in both items and the
  // remote ref. Only rerun the local filter, not the network debounce.
  const local = useMemo(() => query ? filterConversationsByLocalQuery(items, query) : null, [items, query]);
  const searchItems = useMemo(() => {
    if (!local || !remote) return local;
    const byId = new Map<string, ChatConversationSummary>();
    [...local, ...remoteSearchItemsRef.current].forEach((item) => {
      if (item?.id) byId.set(item.id, item);
    });
    return [...byId.values()];
  }, [local, remote, remoteSearchItemsRef]);

  useEffect(() => {
    remoteSearchItemsRef.current = [];
    const requestId = ++searchRequestRef.current;
    setRemoteResult(null);
    setFailure(null);
    if (!query || offlineMode) {
      setSearching(false);
      return undefined;
    }
    setSearching(true);
    const timer = setTimeout(() => {
      void Promise.all([
        chatApi.listAllConversations(query),
        chatApi.searchMessagesGlobal(query, 20).catch(() => []),
      ]).then(([conversations, messages]) => {
        if (!mountedRef.current || ownerRef.current !== userId || requestId !== searchRequestRef.current) return;
        remoteSearchItemsRef.current = conversations || [];
        setRemoteResult({ userId, query, messages });
        setSearching(false);
      }).catch((cause) => {
        if (!mountedRef.current || ownerRef.current !== userId || requestId !== searchRequestRef.current) return;
        setSearching(false);
        // Keep local results; only surface an error when nothing local matched.
        if (!filterConversationsByLocalQuery(itemsRef.current, query).length) {
          setFailure({ query, userId, message: formatApiError(cause, 'Не удалось найти диалоги') });
        }
      });
    }, 350);
    return () => {
      clearTimeout(timer);
      if (searchRequestRef.current === requestId) searchRequestRef.current += 1;
    };
  }, [itemsRef, mountedRef, offlineMode, ownerRef, remoteSearchItemsRef, userId, query]);

  const applyConversationSettings = useCallback(async (
    item: ChatConversationSummary,
    settings: { is_pinned?: boolean; is_muted?: boolean; muted_until?: string | null; is_archived?: boolean },
  ) => {
    setItems((current) => current.map((row) => (
      row.id === item.id ? { ...row, ...settings } : row
    )));
    try {
      const updated = await chatApi.updateConversationSettings(item.id, settings);
      if (!mountedRef.current) return;
      setItems((current) => current.map((row) => (
        row.id === item.id ? { ...row, ...updated } : row
      )));
    } catch (cause) {
      if (mountedRef.current) {
        await load('silent');
        showNativeToast('Не удалось обновить диалог', formatApiError(cause, 'Повторите попытку'));
      }
    }
  }, [load, mountedRef, setItems]);

  const applyRowSwipe = useCallback(async (
    item: ChatConversationSummary,
    action: 'mute' | 'archive' | 'pin',
  ) => {
    const settings = nextInboxRowSettings(item, action);
    if (!settings) return;
    await applyConversationSettings(item, settings);
  }, [applyConversationSettings]);

  const goConversation = useCallback((conversationId: string, messageId?: string, source: ThreadOpenSource = 'other') => {
    noteThreadOpenTap(messageId ? 'search' : source);
    router.push({
      pathname: '/(shell)/chat/[conversationId]',
      params: messageId ? { conversationId, messageId } : { conversationId },
    });
  }, []);

  const openConversation = useCallback((item: ChatConversationSummary) => {
    goConversation(item.id, undefined, 'list');
  }, [goConversation]);

  const muteConversation = useCallback((item: ChatConversationSummary) => {
    void applyRowSwipe(item, 'mute');
  }, [applyRowSwipe]);

  const archiveConversation = useCallback((item: ChatConversationSummary) => {
    void applyRowSwipe(item, 'archive');
  }, [applyRowSwipe]);

  const pinConversation = useCallback((item: ChatConversationSummary) => {
    void applyRowSwipe(item, 'pin');
  }, [applyRowSwipe]);

  const toggleReadConversation = useCallback(async (item: ChatConversationSummary) => {
    if (Number(item.unread_count || 0) <= 0) return;
    const isCurrent = () => mountedRef.current && ownerRef.current === userId;
    try {
      let lastMessageId = item.last_message_id?.trim();
      // HTTP summaries carry only the sequence. Never mark a newer message
      // read if it arrived after the user opened the actions sheet.
      if (!lastMessageId) {
        if (!item.last_message_seq) return;
        const page = await chatApi.getMessagesPage(item.id, { limit: 1 });
        if (!isCurrent()) return;
        const latest = page.items[0];
        if (!latest?.id || latest.conversation_id !== item.id || latest.conversation_seq !== item.last_message_seq) {
          await load('silent');
          if (isCurrent()) showNativeToast('Список сообщений изменился', 'Повторите попытку');
          return;
        }
        lastMessageId = latest.id;
      }
      setItems((current) => current.map((row) => (
        row.id === item.id && row.last_message_seq === item.last_message_seq ? { ...row, unread_count: 0 } : row
      )));
      await chatApi.markConversationRead(item.id, lastMessageId);
      if (isCurrent()) void loadFolders();
    } catch (cause) {
      if (isCurrent()) {
        await load('silent');
        if (isCurrent()) showNativeToast('Не удалось отметить прочитанным', formatApiError(cause, 'Повторите попытку'));
      }
    }
  }, [load, loadFolders, mountedRef, ownerRef, setItems, userId]);

  const refreshInbox = useCallback(() => {
    void load('refresh');
    void loadFolders();
  }, [load, loadFolders]);

  const handleEndReached = useCallback(() => {
    if (!searchItems) void loadMore();
  }, [loadMore, searchItems]);

  // A late list response must not open a conversation after leaving the inbox or changing accounts.
  useFocusEffect(useCallback(() => {
    setAssistantStatus('idle');
    return () => { assistantRequest.current = null; };
  }, [userId, offlineMode]));

  const openAssistant = useCallback(async () => {
    if (assistantRequest.current || offlineMode || !userId) return;
    const request = Symbol();
    assistantRequest.current = request;
    const current = () => assistantRequest.current === request && mountedRef.current && ownerRef.current === userId;
    setAssistantStatus('opening');
    try {
      const bots = await chatApi.getAiBots();
      if (!current()) return;
      const assistant = bots.find((bot) => bot.slug === 'corp-assistant');
      if (!assistant?.id) {
        setAssistantStatus('denied');
        return;
      }
      const conversation = await chatApi.openAiBot(assistant.id);
      if (!current()) return;
      setAssistantStatus('idle');
      goConversation(conversation.id);
    } catch (cause) {
      if (!current()) return;
      const status = (cause as { response?: { status?: number } })?.response?.status;
      setAssistantStatus(status === 403 ? 'denied' : 'error');
    } finally {
      if (assistantRequest.current === request) assistantRequest.current = null;
    }
  }, [goConversation, mountedRef, offlineMode, ownerRef, userId]);

  const openNewChat = useCallback(async () => {
    if (offlineMode) return;
    try {
      const chatUsers = await chatApi.getChatUsers();
      if (!mountedRef.current || ownerRef.current !== userId) return;
      setUsers(chatUsers);
      setNewChatOpen(true);
    } catch (cause) {
      if (!mountedRef.current || ownerRef.current !== userId) return;
      showNativeToast(
        'Не удалось создать диалог',
        formatApiError(cause, 'Повторите попытку'),
      );
    }
  }, [mountedRef, offlineMode, ownerRef, setNewChatOpen, userId]);

  const searchNewChatUsers = useCallback((query: string) => (
    offlineMode ? Promise.resolve([]) : chatApi.getChatUsers({ query, limit: 50 })
  ), [offlineMode]);

  return {
    search,
    setSearch,
    searchItems,
    searchMessages,
    searching,
    searchError: !offlineMode && failure?.userId === userId && failure.query === query ? failure.message : '',
    newChatOpen,
    setNewChatOpen,
    users,
    assistantStatus,
    openAssistant,
    actionConversation,
    setActionConversation,
    applyConversationSettings,
    goConversation,
    openConversation,
    openConversationActions: setActionConversation,
    muteConversation,
    archiveConversation,
    pinConversation,
    toggleReadConversation,
    refreshInbox,
    handleEndReached,
    openNewChat,
    searchNewChatUsers,
  };
}
