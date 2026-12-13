import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { ListRenderItemInfo } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { SafeAreaView } from 'react-native-safe-area-context';
import { IconButton } from 'react-native-paper';
import * as chatApi from '../../api/chatApi';
import { formatApiError } from '../../api/formatError';
import type {
  ChatConversationSummary,
  ChatGlobalMessageSearchHit,
} from '../../api/types';
import { useAuth } from '../../auth/AuthContext';
import {
  DEFAULT_CHAT_FOLDER_KEY,
  buildFolderUnreadCounts,
  filterConversationsByFolder,
  resolveFolderSwipeTarget,
} from '../../chat/chatFolders';
import {
  countAiUnread,
  filterAiConversations,
  groupAiSidebarRowsByDate,
  isAiConversation,
  normalizeChatWorkspaceKey,
  type ChatWorkspaceKey,
} from '../../chat/chatAiWorkspace';
import {
  getChatActiveWorkspace,
  setChatActiveWorkspace,
} from '../../chat/chatActiveWorkspace';
import { ChatRenameSheet } from '../../components/chat/ChatGroupEditSheets';
import { AiConversationActionsSheet } from '../../components/chat/AiConversationActionsSheet';
import { useAndroidBackHandler } from '../../chat/useAndroidBackHandler';
import { ChatConversationActionsSheet } from '../../components/chat/ChatConversationActionsSheet';
import { SwipeableConversationRow } from '../../components/chat/SwipeableConversationRow';
import { ChatFolderAssignSheet } from '../../components/chat/ChatFolderAssignSheet';
import { ChatFolderManagerSheet } from '../../components/chat/ChatFolderManagerSheet';
import { ChatFolderTabs } from '../../components/chat/ChatFolderTabs';
import { ChatWorkspaceTabs } from '../../components/chat/ChatWorkspaceTabs';
import { ChatConversationSkeleton } from '../../components/chat/ChatListSkeleton';
import { FolderSwipeHost } from '../../components/chat/FolderSwipeHost';
import { ChatConversationRow } from '../../components/chat/ChatConversationRow';
import { ChatKeyboardAvoiding } from '../../components/chat/ChatKeyboardAvoidingHost';
import { ChatConfirmHost } from '../../components/chat/ChatConfirmDialog';
import { NewChatSheet } from '../../components/chat/NewChatSheet';
import { HubConnectionInline } from '../../components/layout/HubConnectionHeader';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { type ChatTokens, useChatTokens } from '../../theme/chatTokens';
import { useInboxData } from './useInboxData';
import { useInboxFolders } from './useInboxFolders';
import { useInboxActions } from './useInboxActions';
import { useRenderTiming } from '../../diagnostics/perfProbes';

type InboxListRow =
  | { key: string; type: 'header'; title: string }
  | { key: string; type: 'conversation'; item: ChatConversationSummary }
  | { key: string; type: 'message'; item: ChatGlobalMessageSearchHit };

// Rows drawn for a neighbouring folder while swiping: about one screenful.
const FOLDER_PREVIEW_ROWS = 12;
const noop = () => undefined;

export function NativeChatInboxScreen({ requestedWorkspace }: { requestedWorkspace?: ChatWorkspaceKey } = {}) {
  useRenderTiming('inbox');
  const chatTokens = useChatTokens();
  const styles = useMemo(() => createStyles(chatTokens), [chatTokens]);
  const { user, offlineMode, hasPermission } = useAuth();
  const canCreateChat = Boolean(user?.id && hasPermission?.('chat.write'));
  const ownerId = Number(user?.id || 0);
  const ownerRef = useRef(ownerId);
  ownerRef.current = ownerId;
  const bottomInset = useNativeBottomNavInset();
  const mountedRef = useRef(true);
  const [workspace, setWorkspace] = useState<ChatWorkspaceKey>(() => normalizeChatWorkspaceKey(requestedWorkspace));

  const folders = useInboxFolders({
    userId: ownerId,
    offlineMode,
    mountedRef,
    ownerRef,
    workspace,
  });
  const {
    activeFolderKey,
    setActiveFolderKey,
    customFolders,
    conversationIdsByFolder,
    systemUnreadCounts,
    folderManagerOpen,
    setFolderManagerOpen,
    folderBusy,
    assignConversation,
    setAssignConversation,
    folderSwipeActive,
    setFolderSwipeActive,
    loadFolders,
    changeFolder,
    swipeFolder,
    createFolder,
    renameFolder,
    deleteFolder,
    toggleFolderMembership,
    openFolderAssign,
  } = folders;

  const data = useInboxData({
    userId: ownerId,
    offlineMode,
    mountedRef,
    ownerRef,
    setActiveFolderKey,
    loadFolders,
    // M2: recount server folder badges after a mark-read instead of wiping
    // them — the previous setSystemUnreadCounts({}) dropped counts for folders
    // whose conversations are not loaded in the local list.
    onConversationRead: useCallback(() => { void loadFolders(); }, [loadFolders]),
  });
  const {
    items,
    setItems,
    itemsRef,
    loading,
    refreshing,
    loadingMore,
    error,
    load,
    loadMore,
    remoteSearchItemsRef,
    typingByConversation,
    draftPreviews,
  } = data;

  const actions = useInboxActions({
    userId: ownerId,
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
  });
  const {
    search,
    setSearch,
    searchItems,
    searchMessages,
    searching,
    searchError,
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
  } = actions;

  useEffect(() => {
    if (!canCreateChat && newChatOpen) setNewChatOpen(false);
  }, [canCreateChat, newChatOpen, setNewChatOpen]);

  const applyWorkspace = useCallback((nextWorkspace: ChatWorkspaceKey) => {
    setWorkspace(nextWorkspace);
    if (nextWorkspace === 'ai') setAiArchiveOpen(false);
    setFolderSwipeActive(false);
  }, [setAiArchiveOpen, setFolderSwipeActive]);

  const changeWorkspace = useCallback((nextWorkspace: ChatWorkspaceKey) => {
    applyWorkspace(nextWorkspace);
    void setChatActiveWorkspace(ownerRef.current, nextWorkspace).catch(() => undefined);
  }, [applyWorkspace, ownerRef]);

  // AI-4: стартовый раздел — requestedWorkspace (push/ссылка) > сохранённый per-user > 'chats'.
  useEffect(() => {
    if (requestedWorkspace) {
      const requested = normalizeChatWorkspaceKey(requestedWorkspace);
      applyWorkspace(requested);
      void setChatActiveWorkspace(ownerId, requested).catch(() => undefined);
      return undefined;
    }
    let cancelled = false;
    void getChatActiveWorkspace(ownerId).then((saved) => {
      if (cancelled || !mountedRef.current || ownerRef.current !== ownerId) return;
      applyWorkspace(saved);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [applyWorkspace, mountedRef, ownerId, ownerRef, requestedWorkspace]);

  const leaveInbox = useCallback(() => {
    if (assignConversation) {
      setAssignConversation(null);
      return true;
    }
    if (folderManagerOpen) {
      setFolderManagerOpen(false);
      return true;
    }
    if (newChatOpen) {
      setNewChatOpen(false);
      return true;
    }
    router.replace('/(shell)/dashboard');
    return true;
  }, [assignConversation, folderManagerOpen, newChatOpen, setAssignConversation,
    setFolderManagerOpen, setNewChatOpen]);

  useAndroidBackHandler(leaveInbox);

  const unreadCounts = useMemo(
    () => buildFolderUnreadCounts(items, customFolders, conversationIdsByFolder, systemUnreadCounts),
    [conversationIdsByFolder, customFolders, items, systemUnreadCounts],
  );

  const aiUnreadCount = useMemo(() => countAiUnread(items), [items]);

  const filtered = useMemo(() => {
    if (workspace === 'ai') {
      return filterAiConversations(items, { archived: aiArchiveOpen, query: search });
    }
    const query = search.trim();
    const source = searchItems ?? items;
    const scoped = query
      ? source
      : filterConversationsByFolder(source, activeFolderKey, conversationIdsByFolder);
    return [...scoped].sort((left, right) => {
      const leftPinned = left.is_pinned ? 1 : 0;
      const rightPinned = right.is_pinned ? 1 : 0;
      if (leftPinned !== rightPinned) return rightPinned - leftPinned;
      const leftTime = new Date(left.last_message_at || 0).getTime();
      const rightTime = new Date(right.last_message_at || 0).getTime();
      return rightTime - leftTime;
    });
  }, [
    activeFolderKey,
    aiArchiveOpen,
    conversationIdsByFolder,
    items,
    search,
    searchItems,
    workspace,
  ]);

  const listRows = useMemo<InboxListRow[]>(() => {
    if (workspace === 'ai') {
      return groupAiSidebarRowsByDate(filtered).flatMap((group) => ([
        { key: `h-${group.key}`, type: 'header' as const, title: group.label },
        ...group.items.map((item) => ({ key: `c-${item.id}`, type: 'conversation' as const, item })),
      ]));
    }
    if (!search.trim()) {
      return filtered.map((item) => ({ key: `c-${item.id}`, type: 'conversation', item }));
    }
    const rows: InboxListRow[] = [];
    if (filtered.length) {
      rows.push({ key: 'h-dialogs', type: 'header', title: 'Диалоги' });
      filtered.forEach((item) => rows.push({ key: `c-${item.id}`, type: 'conversation', item }));
    }
    if (searchMessages.length) {
      rows.push({ key: 'h-messages', type: 'header', title: 'Сообщения' });
      searchMessages.forEach((item) => {
        rows.push({
          key: `m-${item.conversation_id}-${item.message_id}`,
          type: 'message',
          item,
        });
      });
    }
    return rows;
  }, [filtered, search, searchMessages, workspace]);

  const listContentStyle = useMemo(() => ({ paddingBottom: bottomInset }), [bottomInset]);

  // Folder pager: which folders lie beside the active one, and what they look like
  // while a swipe is in progress (only the first screenful, drawn on demand).
  const prevFolderKey = useMemo(
    () => resolveFolderSwipeTarget(activeFolderKey, 'prev', customFolders),
    [activeFolderKey, customFolders],
  );
  const nextFolderKey = useMemo(
    () => resolveFolderSwipeTarget(activeFolderKey, 'next', customFolders),
    [activeFolderKey, customFolders],
  );
  const renderNeighborFolder = useCallback((side: 'prev' | 'next') => {
    const key = side === 'prev' ? prevFolderKey : nextFolderKey;
    if (!key) return null;
    const rows = filterConversationsByFolder(items, key, conversationIdsByFolder)
      .sort((left, right) => {
        const pinned = Number(Boolean(right.is_pinned)) - Number(Boolean(left.is_pinned));
        if (pinned) return pinned;
        return new Date(right.last_message_at || 0).getTime() - new Date(left.last_message_at || 0).getTime();
      })
      .slice(0, FOLDER_PREVIEW_ROWS);
    if (!rows.length) return <Text style={styles.empty}>По заданным условиям диалогов нет</Text>;
    return rows.map((item) => (
      <ChatConversationRow
        key={item.id}
        item={item}
        onPress={noop}
        typingText={typingByConversation[item.id] || undefined}
        draftText={draftPreviews.get(item.id) || undefined}
      />
    ));
  }, [conversationIdsByFolder, draftPreviews, items, nextFolderKey, prevFolderKey, styles, typingByConversation]);

  const renderInboxRow = useCallback(({ item }: ListRenderItemInfo<InboxListRow>) => {
    if (item.type === 'header') {
      return <Text style={styles.sectionTitle}>{item.title}</Text>;
    }
    if (item.type === 'message') {
      return (
        <Pressable
          onPress={() => goConversation(item.item.conversation_id, item.item.message_id)}
          style={({ pressed }) => [styles.messageHit, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={`Сообщение в ${item.item.conversation_title}`}
        >
          <Text style={styles.messageHitTitle} numberOfLines={1}>{item.item.conversation_title}</Text>
          <Text style={styles.messageHitPreview} numberOfLines={2}>
            {[item.item.sender_name, item.item.preview].filter(Boolean).join(': ')}
          </Text>
        </Pressable>
      );
    }
    return (
      <SwipeableConversationRow
        item={item.item}
        onPress={openConversation}
        onLongPress={openConversationActions}
        onMute={muteConversation}
        onArchive={archiveConversation}
        onRead={toggleReadConversation}
        onPin={pinConversation}
        typingText={typingByConversation[item.item.id] || undefined}
        draftText={draftPreviews.get(item.item.id) || undefined}
      />
    );
  }, [
    archiveConversation,
    draftPreviews,
    goConversation,
    muteConversation,
    openConversation,
    openConversationActions,
    pinConversation,
    styles,
    toggleReadConversation,
    typingByConversation,
  ]);

  const emptyLabel = workspace === 'ai'
    ? (search.trim()
      ? 'По вашему запросу AI-диалоги не найдены.'
      : (aiArchiveOpen
        ? 'В архиве пока нет AI-диалогов.'
        : 'Нажмите «Новый AI-чат» и выберите помощника.'))
    : (search.trim() || activeFolderKey !== DEFAULT_CHAT_FOLDER_KEY
      ? 'По заданным условиям диалогов нет'
      : 'Диалогов пока нет');

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
      <ChatKeyboardAvoiding style={styles.keyboard}>
      <View style={styles.header}>
        <IconButton
          icon="arrow-left"
          onPress={() => router.replace('/(shell)/dashboard')}
          accessibilityLabel="Вернуться в HUB-IT"
        />
        <Pressable style={styles.headerTitleBlock} disabled={workspace !== 'chats'} accessibilityRole="button" accessibilityLabel={workspace === 'chats' ? 'Управление папками' : 'ИИ'} onPress={() => setFolderManagerOpen(true)}>
          <Text style={styles.headerTitle} accessibilityRole="header">
            {workspace === 'ai' ? (aiArchiveOpen ? 'ИИ · Архив' : 'ИИ') : 'Чат ▾'}
          </Text>
          <HubConnectionInline showHub />
        </Pressable>

        <IconButton icon="tray-arrow-up" accessibilityLabel="Очередь отправки" onPress={() => router.push('/(shell)/chat/outbox')} />
        <IconButton
          icon="message-plus-outline"
          disabled={!canCreateChat || (offlineMode && workspace === 'ai')}
          iconColor={chatTokens.composerActionBg}
          onPress={() => offlineMode ? setNewChatOpen(true) : void openNewChat()}
          accessibilityLabel={workspace === 'ai' ? 'Новый AI-чат' : offlineMode ? 'Черновик группы' : 'Создать диалог'}
        />
      </View>

      <ChatWorkspaceTabs
        workspace={workspace}
        aiUnreadCount={aiUnreadCount}
        onChange={changeWorkspace}
      />

      <View style={styles.searchWrap}>
        <View style={styles.searchField}>
          <MaterialCommunityIcons name="magnify" size={21} color={chatTokens.textSecondary} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder={workspace === 'ai' ? 'Поиск по AI-диалогам' : 'Поиск диалогов и сообщений'}
            placeholderTextColor={chatTokens.textSecondary}
            autoCorrect={false}
            autoCapitalize="none"
            style={styles.search}
            accessibilityLabel={workspace === 'ai' ? 'Поиск по AI-диалогам' : 'Поиск чатов'}
            returnKeyType="search"
          />
          {search ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Очистить поиск"
              onPress={() => setSearch('')}
              style={styles.clearSearch}
            >
              <MaterialCommunityIcons name="close-circle" size={20} color={chatTokens.textSecondary} />
            </Pressable>
          ) : null}
        </View>
        {workspace === 'ai' ? (
          <Pressable
            onPress={() => setAiArchiveOpen((current) => !current)}
            style={[styles.unreadToggle, aiArchiveOpen && styles.unreadToggleActive]}
            accessibilityRole="button"
            accessibilityState={{ selected: aiArchiveOpen }}
            accessibilityLabel="Архив ИИ"
          >
            <Text style={[styles.unreadToggleText, aiArchiveOpen && styles.unreadToggleTextActive]}>
              Архив
            </Text>
          </Pressable>
        ) : null}
      </View>
      {workspace === 'chats' ? (
          <ChatFolderTabs
            activeFolderKey={activeFolderKey}
            customFolders={customFolders}
            unreadCounts={unreadCounts}
            onFolderChange={changeFolder}
          />
      ) : null}

      {loading ? (
        <View style={[styles.center, { paddingBottom: bottomInset }]} accessibilityLiveRegion="polite">
          <ChatConversationSkeleton />
        </View>
      ) : error && items.length === 0 ? (
        <ScrollView
          style={styles.errorScroll}
          contentContainerStyle={[styles.errorContent, { paddingBottom: bottomInset + 16 }]}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.errorCenter} accessibilityLiveRegion="assertive">
            <Text style={styles.errorTitle}>Не удалось открыть чат</Text>
            <Text style={styles.stateText}>{error}</Text>
            <Pressable
              onPress={() => void load('initial')}
              style={({ pressed }) => [styles.retryButton, pressed && styles.pressed]}
              accessibilityRole="button"
            >
              <Text style={styles.retryText}>Повторить</Text>
            </Pressable>
          </View>
        </ScrollView>
      ) : (
        <FolderSwipeHost
          enabled={workspace === 'chats' && !search.trim()}
          capture
          folderKey={activeFolderKey}
          hasPrev={Boolean(prevFolderKey)}
          hasNext={Boolean(nextFolderKey)}
          renderNeighbor={renderNeighborFolder}
          onSwipeFolder={swipeFolder}
          onSwipeEngage={setFolderSwipeActive}
        >
        <FlatList
          testID="native-chat-inbox-list"
          data={listRows}
          keyExtractor={(item) => item.key}
          contentContainerStyle={listContentStyle}
          renderItem={renderInboxRow}
          refreshControl={folderSwipeActive ? undefined : (
            <RefreshControl
              refreshing={refreshing}
              onRefresh={refreshInbox}
              tintColor={chatTokens.composerActionBg}
              colors={[chatTokens.composerActionBg]}
            />
          )}
          onEndReached={handleEndReached}
          onEndReachedThreshold={0.35}
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={7}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={searchError || (items.length > 0 && (error || offlineMode)) ? (
            <View style={styles.notice} accessibilityLiveRegion="polite">
              <MaterialCommunityIcons name="cloud-off-outline" size={18} color={chatTokens.warningText} />
              <Text style={styles.noticeText}>
                {searchError || error || (search.trim() ? 'Поиск по сохранённым диалогам' : 'Нет сети. Показаны сохранённые диалоги.')}
              </Text>
            </View>
          ) : null}
          ListEmptyComponent={searchError ? null : (
            <Text style={styles.empty}>
              {searching ? 'Ищем диалоги и сообщения…' : emptyLabel}
            </Text>
          )}
          ListFooterComponent={loadingMore && !searchItems ? (
            <ActivityIndicator style={styles.moreLoader} color={chatTokens.composerActionBg} />
          ) : null}
        />
        </FolderSwipeHost>
      )}

      <ChatFolderManagerSheet
        visible={folderManagerOpen}
        folders={customFolders}
        busy={folderBusy}
        onClose={() => setFolderManagerOpen(false)}
        onCreate={(name) => void createFolder(name)}
        onRename={(folderId, name) => void renameFolder(folderId, name)}
        onDelete={deleteFolder}
      />
      <ChatFolderAssignSheet
        conversation={assignConversation}
        folders={customFolders}
        conversationIdsByFolder={conversationIdsByFolder}
        onClose={() => setAssignConversation(null)}
        onToggle={(folderId, included) => void toggleFolderMembership(folderId, included)}
      />
      <ChatConversationActionsSheet
        conversation={actionConversation}
        onClose={() => setActionConversation(null)}
        onTogglePin={(item) => {
          setActionConversation(null);
          void applyConversationSettings(item, { is_pinned: !Boolean(item.is_pinned) });
        }}
        onToggleMute={(item, mutedUntil) => {
          setActionConversation(null);
          void applyConversationSettings(
            item,
            mutedUntil === undefined
              ? { is_muted: !Boolean(item.is_muted) }
              : { is_muted: true, muted_until: mutedUntil },
          );
        }}
        onToggleArchive={(item) => {
          setActionConversation(null);
          void applyConversationSettings(item, { is_archived: !Boolean(item.is_archived) });
        }}
        onFolders={(item) => {
          setActionConversation(null);
          openFolderAssign(item);
        }}
      />
      <AiConversationActionsSheet
        conversation={aiActionConversation}
        onClose={() => setAiActionConversation(null)}
        onRename={(item) => {
          setAiActionConversation(null);
          setAiRenameConversation(item);
        }}
        onResetContext={(item) => {
          setAiActionConversation(null);
          resetAiContext(item);
        }}
        onDelete={(item) => {
          setAiActionConversation(null);
          deleteAiConversation(item);
        }}
      />
      <ChatRenameSheet
        visible={Boolean(aiRenameConversation)}
        initialTitle={aiRenameConversation?.title || ''}
        busy={aiBusy}
        heading="Название диалога"
        inputLabel="Новое название диалога"
        onClose={() => setAiRenameConversation(null)}
        onSave={(nextTitle) => void renameAiConversation(nextTitle)}
      />
      <NewChatSheet
        key={ownerId}
        ownerId={ownerId}
        visible={canCreateChat && newChatOpen}
        offline={offlineMode}
        users={users}
        bots={bots}
        variant={workspace === 'ai' ? 'ai' : 'chats'}
        onClose={() => setNewChatOpen(false)}
        onGeneralAi={async () => {
          try {
            const conversation = await chatApi.createAiConversation();
            setNewChatOpen(false);
            goConversation(conversation.id, undefined, 'create');
          } catch (cause) {
            Alert.alert('Не удалось открыть AI-диалог', formatApiError(cause));
          }
        }}
        onDirect={async (userId) => {
          try {
            const conversation = await chatApi.createDirectConversation(userId);
            setNewChatOpen(false);
            goConversation(conversation.id, undefined, 'create');
          } catch (cause) {
            Alert.alert('Не удалось создать диалог', formatApiError(cause));
          }
        }}
        onSearchUsers={searchNewChatUsers}
        onGroup={async (title, memberIds, clearSubmitted) => {
          try {
            const conversation = await chatApi.createGroupConversation(title, memberIds);
            const cleared = await clearSubmitted().then(() => true, () => false);
            if (!mountedRef.current || ownerRef.current !== ownerId) return;
            if (!cleared) Alert.alert('Группа создана', 'Не удалось удалить черновик. Не отправляйте его повторно.');
            setNewChatOpen(false);
            goConversation(conversation.id, undefined, 'create');
          } catch (cause) {
            if (mountedRef.current && ownerRef.current === ownerId) Alert.alert('Не удалось создать группу', formatApiError(cause));
          }
        }}
        onBot={async (botId) => {
          try {
            const conversation = await chatApi.openAiBot(botId);
            setNewChatOpen(false);
            goConversation(conversation.id, undefined, 'create');
          } catch (cause) {
            Alert.alert('Не удалось открыть AI-диалог', formatApiError(cause));
          }
        }}
      />
      </ChatKeyboardAvoiding>
      <ChatConfirmHost />
    </SafeAreaView>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: chatTokens.sidebarBg },
  keyboard: { flex: 1 },
  header: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: 4,
    backgroundColor: chatTokens.panelBg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: chatTokens.sidebarDivider,
  },
  headerTitleBlock: { flex: 1, minWidth: 0, justifyContent: 'center' },
  headerTitle: { fontSize: 20, lineHeight: 24, fontWeight: '700', color: chatTokens.textPrimary },
  searchWrap: { paddingHorizontal: 12, paddingTop: 10, paddingBottom: 2, gap: 8 },
  searchField: {
    minHeight: 46,
    borderRadius: 14,
    backgroundColor: chatTokens.sidebarSearchBg,
    paddingLeft: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  search: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingVertical: 8,
    paddingHorizontal: 0,
    fontSize: 16,
    color: chatTokens.textPrimary,
  },
  clearSearch: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  notice: {
    marginHorizontal: 12,
    marginVertical: 6,
    padding: 10,
    gap: 8,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: chatTokens.warningBg,
  },
  noticeText: { flex: 1, fontSize: 13, lineHeight: 18, color: chatTokens.warningText },
  unreadToggle: {
    alignSelf: 'flex-start',
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 10,
    borderRadius: 12,
    backgroundColor: chatTokens.sidebarSearchBg,
  },
  unreadToggleActive: { backgroundColor: chatTokens.composerActionBg },
  unreadToggleText: { color: chatTokens.textSecondary, fontSize: 13, fontWeight: '600' },
  unreadToggleTextActive: { color: '#fff' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  errorScroll: { flex: 1 },
  errorContent: { flexGrow: 1 },
  errorCenter: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  errorTitle: { color: chatTokens.textPrimary, fontSize: 18, fontWeight: '700', textAlign: 'center' },
  stateText: { color: chatTokens.textSecondary, fontSize: 14, lineHeight: 20, textAlign: 'center' },
  retryButton: {
    minWidth: 120,
    minHeight: 44,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 18,
    backgroundColor: chatTokens.composerActionBg,
  },
  retryText: { color: chatTokens.composerActionText, fontSize: 15, fontWeight: '700' },
  pressed: { transform: [{ scale: 0.96 }], opacity: 0.9 },
  empty: { textAlign: 'center', marginTop: 48, color: chatTokens.textSecondary, fontSize: 15 },
  moreLoader: { marginVertical: 16 },
  sectionTitle: {
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 6,
    color: chatTokens.textSecondary,
    fontSize: 13,
    fontWeight: '700',
  },
  messageHit: {
    minHeight: 64,
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: chatTokens.panelBg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: chatTokens.sidebarDivider,
  },
  messageHitTitle: { color: chatTokens.textPrimary, fontSize: 15, fontWeight: '700' },
  messageHitPreview: { color: chatTokens.textSecondary, fontSize: 14, marginTop: 2, lineHeight: 18 },
});
