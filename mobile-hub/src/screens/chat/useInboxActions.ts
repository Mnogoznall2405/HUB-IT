import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { router } from 'expo-router';
import * as chatApi from '../../api/chatApi';
import type {
  ChatAiBot,
  ChatConversationSummary,
  ChatGlobalMessageSearchHit,
  ChatUserSummary,
} from '../../api/types';
import { formatApiError } from '../../api/formatError';
import { noteThreadOpenTap, type ThreadOpenSource } from '../../diagnostics/uiTiming';
import { isAiConversation, type ChatWorkspaceKey } from '../../chat/chatAiWorkspace';
import { nextInboxRowSettings } from '../../chat/chatGestures';
import { filterConversationsByLocalQuery } from '../../chat/nativeChatLocalSearch';
import { showNativeToast } from '../../components/nativeToast';
import { confirmChatAction } from '../../components/chat/ChatConfirmDialog';

const NO_MESSAGES: ChatGlobalMessageSearchHit[] = [];

/** Inbox row/sheet actions: search, workspace sheets, AI dialogs, new chat,
 * conversation settings and navigation. Non-blocking errors go to toasts (S7);
 * Destructive confirmations use confirmChatAction. */
export function useInboxActions({
  userId,
  offlineMode,
  mountedRef,
  ownerRef,
  workspace,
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
  workspace: ChatWorkspaceKey;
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
  const [aiArchiveOpen, setAiArchiveOpen] = useState(false);
  const [newChatOwner, setNewChatOwner] = useState<number | null>(null);
  const newChatOpen = newChatOwner === userId;
  const setNewChatOpen = useCallback((open: boolean) => setNewChatOwner(open ? userId : null), [userId]);
  const [users, setUsers] = useState<ChatUserSummary[]>([]);
  const [bots, setBots] = useState<ChatAiBot[]>([]);
  const [aiActionConversation, setAiActionConversation] = useState<ChatConversationSummary | null>(null);
  const [actionConversation, setActionConversation] = useState<ChatConversationSummary | null>(null);
  const [aiRenameConversation, setAiRenameConversation] = useState<ChatConversationSummary | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const searchRequestRef = useRef(0);

  useEffect(() => {
    setNewChatOwner(null);
    setUsers([]);
    setBots([]);
    setSearch('');
    setActionConversation(null);
    setAiActionConversation(null);
    setAiRenameConversation(null);
  }, [userId]);

  const query = workspace === 'ai' ? '' : search.trim();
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

  const resetAiContext = useCallback((item: ChatConversationSummary) => {
    void confirmChatAction({
      title: 'Сбросить контекст?',
      message: 'Старые сообщения останутся видимыми, но помощник перестанет учитывать их в новых ответах.',
      confirmText: 'Сбросить',
      destructive: true,
    }).then((confirmed) => {
      if (!confirmed) return;
      void (async () => {
        setAiBusy(true);
        try {
          await chatApi.resetAiConversationContext(item.id);
          if (mountedRef.current) {
            showNativeToast('Контекст сброшен', 'Новые ответы не будут учитывать предыдущую историю.');
          }
        } catch (cause) {
          if (mountedRef.current) {
            showNativeToast('Не удалось сбросить контекст', formatApiError(cause, 'Повторите попытку'));
          }
        } finally {
          if (mountedRef.current) setAiBusy(false);
        }
      })();
    });
  }, [mountedRef]);

  const deleteAiConversation = useCallback((item: ChatConversationSummary) => {
    void confirmChatAction({
      title: 'Удалить AI-чат?',
      message: 'Диалог будет удалён без возможности восстановления.',
      confirmText: 'Удалить',
      destructive: true,
    }).then((confirmed) => {
      if (!confirmed) return;
      void (async () => {
        setAiBusy(true);
        try {
          await chatApi.deleteAiConversation(item.id);
          if (!mountedRef.current) return;
          setItems((current) => current.filter((row) => row.id !== item.id));
        } catch (cause) {
          if (mountedRef.current) {
            showNativeToast('Не удалось удалить чат', formatApiError(cause, 'Повторите попытку'));
          }
        } finally {
          if (mountedRef.current) setAiBusy(false);
        }
      })();
    });
  }, [mountedRef, setItems]);

  const renameAiConversation = useCallback(async (nextTitle: string) => {
    if (!aiRenameConversation || !nextTitle.trim() || aiBusy) return;
    setAiBusy(true);
    try {
      const updated = await chatApi.renameAiConversation(aiRenameConversation.id, nextTitle.trim());
      if (!mountedRef.current) return;
      setItems((current) => current.map((row) => (row.id === updated.id ? { ...row, ...updated } : row)));
      setAiRenameConversation(null);
    } catch (cause) {
      if (mountedRef.current) {
        showNativeToast('Не удалось переименовать AI-диалог', formatApiError(cause, 'Повторите попытку'));
      }
    } finally {
      if (mountedRef.current) setAiBusy(false);
    }
  }, [aiBusy, aiRenameConversation, mountedRef, setItems]);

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

  const openConversationActions = useCallback((item: ChatConversationSummary) => {
    if (isAiConversation(item)) setAiActionConversation(item);
    else setActionConversation(item);
  }, []);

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

  const openNewChat = useCallback(async () => {
    if (offlineMode) return;
    try {
      if (workspace === 'ai') {
        const aiBots = await chatApi.getAiBots();
        if (!mountedRef.current || ownerRef.current !== userId) return;
        setUsers([]);
        setBots(aiBots);
        setNewChatOpen(true);
        return;
      }
      const [chatUsers, aiBots] = await Promise.all([
        chatApi.getChatUsers(),
        chatApi.getAiBots().catch(() => []),
      ]);
      if (!mountedRef.current || ownerRef.current !== userId) return;
      setUsers(chatUsers);
      setBots(aiBots);
      setNewChatOpen(true);
    } catch (cause) {
      if (!mountedRef.current) return;
      showNativeToast(
        workspace === 'ai' ? 'Не удалось открыть AI-чат' : 'Не удалось создать диалог',
        formatApiError(cause, 'Повторите попытку'),
      );
    }
  }, [mountedRef, offlineMode, ownerRef, setNewChatOpen, userId, workspace]);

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
    aiArchiveOpen,
    setAiArchiveOpen,
    newChatOpen,
    setNewChatOpen,
    users,
    bots,
    aiActionConversation,
    setAiActionConversation,
    actionConversation,
    setActionConversation,
    aiRenameConversation,
    setAiRenameConversation,
    aiBusy,
    resetAiContext,
    deleteAiConversation,
    renameAiConversation,
    applyConversationSettings,
    goConversation,
    openConversation,
    openConversationActions,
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
