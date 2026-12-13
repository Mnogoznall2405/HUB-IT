import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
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
  setError,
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
  setError: Dispatch<SetStateAction<string>>;
  load: (mode?: 'initial' | 'refresh' | 'silent') => Promise<void>;
  loadMore: () => Promise<void>;
  loadFolders: () => Promise<void>;
}) {
  const [search, setSearch] = useState('');
  const [searchItems, setSearchItems] = useState<ChatConversationSummary[] | null>(null);
  const [searchMessages, setSearchMessages] = useState<ChatGlobalMessageSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [users, setUsers] = useState<ChatUserSummary[]>([]);
  const [assistantStatus, setAssistantStatus] = useState<'idle' | 'opening' | 'denied' | 'error'>('idle');
  const assistantRequest = useRef<symbol | null>(null);
  const [actionConversation, setActionConversation] = useState<ChatConversationSummary | null>(null);
  const searchRequestRef = useRef(0);

  const mergeSearchResults = useCallback((local: ChatConversationSummary[]) => {
    const byId = new Map<string, ChatConversationSummary>();
    [...local, ...remoteSearchItemsRef.current].forEach((item) => {
      if (item?.id) byId.set(item.id, item);
    });
    return [...byId.values()];
  }, [remoteSearchItemsRef]);

  useEffect(() => {
    const query = search.trim();
    if (!query) {
      remoteSearchItemsRef.current = [];
      searchRequestRef.current += 1;
      setSearchItems(null);
      setSearchMessages([]);
      setSearching(false);
      return undefined;
    }
    const local = filterConversationsByLocalQuery(itemsRef.current, query);
    remoteSearchItemsRef.current = [];
    const requestId = ++searchRequestRef.current;
    // Immediate local filter so offline/saved titles stay findable (OFF-06).
    setSearchItems(local);
    setSearchMessages([]);
    if (offlineMode) {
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
        const remote = conversations || [];
        remoteSearchItemsRef.current = remote;
        setSearchItems(mergeSearchResults(filterConversationsByLocalQuery(itemsRef.current, query)));
        setSearchMessages(messages);
        setSearching(false);
      }).catch((cause) => {
        if (!mountedRef.current || ownerRef.current !== userId || requestId !== searchRequestRef.current) return;
        setSearching(false);
        // Keep local results; only surface an error when nothing local matched.
        if (!filterConversationsByLocalQuery(itemsRef.current, query).length) {
          setError(formatApiError(cause, 'Не удалось найти диалоги'));
        }
      });
    }, 350);
    return () => {
      clearTimeout(timer);
      if (searchRequestRef.current === requestId) searchRequestRef.current += 1;
    };
  }, [itemsRef, mergeSearchResults, mountedRef, offlineMode, ownerRef, remoteSearchItemsRef, setError, userId, search]);

  // Realtime inbox updates only refresh local matches. They must not cancel
  // the pending debounce or restart an in-flight remote search.
  useEffect(() => {
    const query = search.trim();
    if (query) {
      setSearchItems(mergeSearchResults(filterConversationsByLocalQuery(items, query)));
    }
  }, [items, mergeSearchResults, search]);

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

  // F-INBOX-SWIPE: deep right swipe marks the conversation read (the server
  // has no mark-as-unread; unread badge flip is optimistic).
  // CHAT-INBOX-01: mark-read требует id последнего сообщения. Без него бейдж
  // не обнуляем — запрос был бы отклонён сервером, а бейдж вернулся бы на refresh.
  const toggleReadConversation = useCallback(async (item: ChatConversationSummary) => {
    if (Number(item.unread_count || 0) <= 0) return;
    const lastMessageId = String(item.last_message_id || '').trim();
    if (!lastMessageId) return;
    setItems((current) => current.map((row) => (
      row.id === item.id ? { ...row, unread_count: 0 } : row
    )));
    try {
      await chatApi.markConversationRead(item.id, lastMessageId);
      if (!mountedRef.current) return;
    } catch (cause) {
      if (mountedRef.current) {
        await load('silent');
        showNativeToast('Не удалось отметить прочитанным', formatApiError(cause, 'Повторите попытку'));
      }
    }
  }, [load, mountedRef, setItems]);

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
  }, [mountedRef, ownerRef, userId]);

  const searchNewChatUsers = useCallback((query: string) => (
    chatApi.getChatUsers({ query, limit: 50 })
  ), []);

  return {
    search,
    setSearch,
    searchItems,
    searchMessages,
    searching,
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
