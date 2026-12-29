import { HeaderCreateButton } from '../../components/ui/HeaderCreateButton';
import { useSharedValue } from 'react-native-reanimated';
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
  ARCHIVED_CHAT_FOLDER_KEY,
  DEFAULT_CHAT_FOLDER_KEY,
  getChatFolderNavigationList,
  buildFolderUnreadCounts,
  filterConversationsByFolder,
  isRegularSidebarConversation,
  resolveFolderSwipeTarget,
  sortInboxConversations,
} from '../../chat/chatFolders';
import { isAiConversation, type ChatWorkspaceKey } from '../../chat/chatAiWorkspace';
import { filterConversationsByLocalQuery } from '../../chat/nativeChatLocalSearch';
import { useAndroidBackHandler } from '../../chat/useAndroidBackHandler';
import { ChatConversationActionsSheet } from '../../components/chat/ChatConversationActionsSheet';
import { SwipeableConversationRow } from '../../components/chat/SwipeableConversationRow';
import { ChatFolderAssignSheet } from '../../components/chat/ChatFolderAssignSheet';
import { ChatFolderManagerSheet } from '../../components/chat/ChatFolderManagerSheet';
import { ChatFolderTabs } from '../../components/chat/ChatFolderTabs';
import { ChatConversationSkeleton } from '../../components/chat/ChatListSkeleton';
import { FolderSwipeHost } from '../../components/chat/FolderSwipeHost';
import { ChatKeyboardAvoiding } from '../../components/chat/ChatKeyboardAvoidingHost';
import { ChatConfirmHost } from '../../components/chat/ChatConfirmDialog';
import { NewChatSheet } from '../../components/chat/NewChatSheet';
import { HubConnectionInline } from '../../components/layout/HubConnectionHeader';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { type ChatTokens, useChatTokens } from '../../theme/chatTokens';
import { useInboxData } from './useInboxData';
import { useInboxFolders } from './useInboxFolders';
import { useInboxActions } from './useInboxActions';
import { useInboxSelection } from './useInboxSelection';
import { ChatInboxPreview } from '../../components/chat/ChatInboxPreview';
import { useRenderTiming } from '../../diagnostics/perfProbes';

type InboxListRow =
  | { key: string; type: 'header'; title: string }
  | { key: string; type: 'conversation'; item: ChatConversationSummary }
  | { key: string; type: 'message'; item: ChatGlobalMessageSearchHit };

const inboxRowKey = (row: InboxListRow) => row.key;

// Legacy workspace=ai links return to chats too.
export function NativeChatInboxScreen(_props: { requestedWorkspace?: ChatWorkspaceKey } = {}) {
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

  const folders = useInboxFolders({
    userId: ownerId,
    offlineMode,
    mountedRef,
    ownerRef,
    workspace: 'chats',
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
    hasMore,
    inboxFocused,
    nextCursor,
    pageGeneration,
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
    newChatOpen,
    setNewChatOpen,
    users,
    actionConversation,
    setActionConversation,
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

  const [searchOpen, setSearchOpen] = useState(false);
  const [preview, setPreview] = useState<{ owner: number; id: string } | null>(null);
  const previewItem = preview?.owner === ownerId && inboxFocused
    ? (searchItems ?? items).find(row => row.id === preview.id) : undefined;
  const showPreview = useCallback((item: ChatConversationSummary) => {
    setPreview({ owner: ownerId, id: item.id });
  }, [ownerId]);
  const closePreview = useCallback(() => setPreview(null), []);
  useEffect(() => { if (!previewItem && preview) setPreview(null); }, [previewItem, preview]);
  // The active tab and both swipe previews share one chronological order.
  const sortedItems = useMemo(() => sortInboxConversations(items), [items]);
  const filtered = useMemo(() => {
    const query = search.trim();
    if (!query) return filterConversationsByFolder(sortedItems, activeFolderKey, conversationIdsByFolder);
    const matches = searchItems ?? filterConversationsByLocalQuery(items, query);
    return sortInboxConversations(matches.filter(isRegularSidebarConversation));
  }, [activeFolderKey, conversationIdsByFolder, items, search, searchItems, sortedItems]);

  const selection = useInboxSelection(ownerId, ownerId > 0 && !offlineMode && !searchOpen,
    activeFolderKey, filtered, setItems, loadFolders);
  const { selecting, toggle, clear, picked, busy } = selection;
  const closeSearch = useCallback(() => {
    setSearch('');
    setSearchOpen(false);
  }, [setSearch]);

  useEffect(() => {
    if (!canCreateChat && newChatOpen) setNewChatOpen(false);
  }, [canCreateChat, newChatOpen, setNewChatOpen]);

  const leaveInbox = useCallback(() => {
    if (previewItem) { closePreview(); return true; }
    if (selecting) { clear(); return true; }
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
    if (searchOpen) {
      closeSearch();
      return true;
    }
    router.replace('/(shell)/dashboard');
    return true;
  }, [previewItem, closePreview, selecting, clear, assignConversation, folderManagerOpen, newChatOpen, setAssignConversation,
    setFolderManagerOpen, setNewChatOpen, searchOpen, closeSearch]);

  useAndroidBackHandler(leaveInbox);

  const unreadCounts = useMemo(
    () => buildFolderUnreadCounts(items, customFolders, conversationIdsByFolder, systemUnreadCounts),
    [conversationIdsByFolder, customFolders, items, systemUnreadCounts],
  );

  // The API pages all kinds together. A page containing only groups can
  // leave the personal list too short for FlatList to fire onEndReached again.
  const fillRef = useRef({ ownerId, folder: activeFolderKey, pageGeneration, cursors: new Set<string>() });
  const canContinue = hasMore && Boolean(nextCursor || error) && !offlineMode && !search.trim();
  useEffect(() => {
    // A reconnect may reissue the same cursor. Its old request is no longer valid.
    if (fillRef.current.ownerId !== ownerId || fillRef.current.folder !== activeFolderKey
      || fillRef.current.pageGeneration !== pageGeneration || refreshing) {
      fillRef.current = { ownerId, folder: activeFolderKey, pageGeneration, cursors: new Set() };
    }
    if (!inboxFocused || !canContinue || !nextCursor || loading || refreshing || loadingMore || error) return;
    const seen = fillRef.current.cursors;
    if (filtered.length >= 12 || seen.size >= 4 || seen.has(nextCursor)) return;
    seen.add(nextCursor);
    void loadMore();
  }, [activeFolderKey, canContinue, error, filtered.length, inboxFocused, loadMore, loading, loadingMore, nextCursor, ownerId, pageGeneration, refreshing]);

  const listRows = useMemo<InboxListRow[]>(() => {
    if (!search.trim()) {
      return filtered.map((item) => ({ key: `c-${item.id}`, type: 'conversation', item }));
    }
    const rows: InboxListRow[] = [];
    if (filtered.length) {
      rows.push({ key: 'h-dialogs', type: 'header', title: 'Диалоги' });
      filtered.forEach((item) => rows.push({ key: `c-${item.id}`, type: 'conversation', item }));
    }
    if (searchMessages.length) {
      // Older search responses can omit conversation_kind.
      const aiIds = new Set([...items, ...(searchItems ?? [])].filter(isAiConversation).map((item) => item.id));
      const hits = searchMessages.filter((hit) => hit.conversation_kind !== 'ai' && !aiIds.has(hit.conversation_id));
      if (hits.length) rows.push({ key: 'h-messages', type: 'header', title: 'Сообщения' });
      hits.forEach((item) => {
        rows.push({
          key: `m-${item.conversation_id}-${item.message_id}`,
          type: 'message',
          item,
        });
      });
    }
    return rows;
  }, [filtered, items, search, searchItems, searchMessages]);

  const listContentStyle = useMemo(() => ({ paddingBottom: bottomInset }), [bottomInset]);
  // The archive is outside normal paging and has one exit back to personal.
  const pageIndex = useMemo(() => activeFolderKey === ARCHIVED_CHAT_FOLDER_KEY ? 1
    : Math.max(0, getChatFolderNavigationList(customFolders).findIndex(tab => tab.key === activeFolderKey)),
  [activeFolderKey, customFolders]);
  const pagePosition = useSharedValue(pageIndex);
  const prevFolderKey = useMemo(
    () => resolveFolderSwipeTarget(activeFolderKey, 'prev', customFolders),
    [activeFolderKey, customFolders],
  );
  const nextFolderKey = useMemo(
    () => resolveFolderSwipeTarget(activeFolderKey, 'next', customFolders),
    [activeFolderKey, customFolders],
  );
  const neighborRows = useMemo(() => {
    const rowsFor = (key: string | null): InboxListRow[] =>
      !key || search.trim() ? [] : filterConversationsByFolder(sortedItems, key, conversationIdsByFolder)
        .map(item => ({ key: `c-${item.id}`, type: 'conversation', item }));
    return { prev: rowsFor(prevFolderKey), next: rowsFor(nextFolderKey) };
  }, [conversationIdsByFolder, sortedItems, nextFolderKey, prevFolderKey, search]);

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
        active={selecting && picked.has(item.item.id)}
        selecting={selecting}
        onPress={selecting ? toggle : openConversation}
        onLongPress={selecting ? toggle : openConversationActions}
        onPreview={selecting ? undefined : showPreview}
        onMute={muteConversation}
        onArchive={archiveConversation}
        onRead={toggleReadConversation}
        onPin={pinConversation}
        typingText={typingByConversation[item.item.id] || undefined}
        draftText={draftPreviews.get(item.item.id) || undefined}
      />
    );
  }, [
    selecting, picked, toggle, showPreview,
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

  const renderFolderList = (key: string, rows: InboxListRow[], active: boolean) => {
    const emptyLabel = search.trim() || key !== DEFAULT_CHAT_FOLDER_KEY
      ? 'По заданным условиям диалогов нет'
      : 'Диалогов пока нет';
    return (
      <FlatList
        testID={active ? 'native-chat-inbox-list' : undefined}
        data={rows}
        keyExtractor={inboxRowKey}
        contentContainerStyle={listContentStyle}
        renderItem={renderInboxRow}
        directionalLockEnabled
        scrollEnabled={active}
        refreshControl={(
          <RefreshControl
            enabled={active && !folderSwipeActive && !selecting}
            refreshing={active && refreshing}
            onRefresh={refreshInbox}
            tintColor={chatTokens.composerActionBg}
            colors={[chatTokens.composerActionBg]}
          />
        )}
        onEndReached={active && inboxFocused && !refreshing && canContinue && rows.length >= 12 && !error ? handleEndReached : undefined}
        onEndReachedThreshold={0.35}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={active ? 7 : 3}
        // Keep rows attached while Android restores the translated folder after a stack pop.
        // FlatList still limits mounted rows using the active/preview window above.
        removeClippedSubviews={false}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={searchError || (items.length > 0 && (error || offlineMode)) ? (
          <View style={styles.notice} accessibilityLiveRegion="polite">
            <MaterialCommunityIcons name="cloud-off-outline" size={18} color={chatTokens.warningText} />
            <Text style={styles.noticeText}>
              {searchError || error || (search.trim() ? 'Поиск по сохранённым диалогам' : 'Нет сети. Показаны сохранённые диалоги.')}
            </Text>
          </View>
        ) : null}
        ListEmptyComponent={searchError || (active && canContinue) ? null : (
          <Text style={styles.empty}>
            {searching ? 'Ищем диалоги и сообщения…' : emptyLabel}
          </Text>
        )}
        ListFooterComponent={active && canContinue ? (
          loadingMore ? <ActivityIndicator style={styles.moreLoader} color={chatTokens.accentText} /> : (
            <Pressable accessibilityRole="button" onPress={nextCursor ? handleEndReached : refreshInbox} style={styles.moreButton}>
              <Text style={{ color: chatTokens.accentText }}>{error ? 'Повторить загрузку' : 'Загрузить ещё диалоги'}</Text>
            </Pressable>
          )
        ) : null}
      />
    );
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
      <ChatKeyboardAvoiding style={styles.keyboard}>
      {selecting ? (
        <View style={styles.header}>
          <IconButton style={styles.headerButton} icon="close" disabled={busy} accessibilityLabel="Отменить выбор" onPress={clear} />
          <Text style={{ flex: 1, fontSize: 16, fontWeight: '700', color: chatTokens.textPrimary }} numberOfLines={2}>
            Выбрано {selection.selected.length}
          </Text>
          {busy ? <ActivityIndicator color={chatTokens.accentText} /> : (
            <>
              {selection.unread ? <IconButton style={styles.headerButton} icon="check-all" accessibilityLabel="Прочитать выбранные" onPress={() => void selection.run('read')} /> : null}
              <IconButton style={styles.headerButton} icon={selection.pinned ? 'pin-off-outline' : 'pin-outline'}
                accessibilityLabel={selection.pinned ? 'Открепить выбранные' : 'Закрепить выбранные'} onPress={() => void selection.run('pin')} />
              <IconButton style={styles.headerButton} icon={selection.muted ? 'bell-outline' : 'bell-off-outline'}
                accessibilityLabel={selection.muted ? 'Включить звук' : 'Без звука'} onPress={() => void selection.run('mute')} />
              <IconButton style={styles.headerButton} icon={selection.archived ? 'archive-arrow-up-outline' : 'archive-outline'}
                accessibilityLabel={selection.archived ? 'Из архива' : 'В архив'} onPress={() => void selection.run('archive')} />
            </>
          )}
        </View>
      ) : searchOpen ? (
        <View style={styles.header}>
          <IconButton style={styles.headerButton} icon="arrow-left" accessibilityLabel="Закрыть поиск чатов" onPress={closeSearch} />
          <TextInput
            autoFocus
            value={search}
            onChangeText={setSearch}
            placeholder="Поиск диалогов и сообщений"
            placeholderTextColor={chatTokens.textSecondary}
            autoCorrect={false}
            autoCapitalize="none"
            style={styles.search}
            accessibilityLabel="Поиск чатов"
            returnKeyType="search"
          />
          {search ? (
            <IconButton style={styles.headerButton} icon="close" accessibilityLabel="Очистить поиск" onPress={() => setSearch('')} />
          ) : null}
        </View>
      ) : (
        <View style={styles.header}>
          <View style={styles.headerTitleBlock}>
            <Text style={styles.headerTitle} accessibilityRole="header">Чаты</Text>
            <HubConnectionInline showHub style={styles.connection} />
          </View>

          <HeaderCreateButton
            label={offlineMode ? 'Черновик группы' : 'Создать диалог'}
            disabled={!canCreateChat}
            backgroundColor={chatTokens.composerActionBg}
            color={chatTokens.composerActionText}
            onPress={() => offlineMode ? setNewChatOpen(true) : void openNewChat()}
          />
          <IconButton style={styles.headerButton} icon="tray-arrow-up" accessibilityLabel="Очередь отправки" onPress={() => router.push('/(shell)/chat/outbox')} />
          <IconButton style={styles.headerButton} icon="magnify" accessibilityLabel="Открыть поиск чатов" onPress={() => setSearchOpen(true)} />
          <IconButton style={styles.headerButton} icon="dots-vertical" accessibilityLabel="Управление папками" onPress={() => setFolderManagerOpen(true)} />
        </View>
      )}
      <ChatFolderTabs
        activeFolderKey={activeFolderKey}
        customFolders={customFolders}
        unreadCounts={unreadCounts}
        pagePosition={loading || (error && !items.length) || activeFolderKey === ARCHIVED_CHAT_FOLDER_KEY ? undefined : pagePosition}
        onFolderChange={busy ? () => undefined : changeFolder}
      />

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
          enabled={!search.trim() && !selecting}
          capture
          folderKey={activeFolderKey}
          key={ownerId}
          pageIndex={pageIndex}
          pagePosition={pagePosition}
          prevKey={prevFolderKey}
          nextKey={nextFolderKey}
          renderNeighbor={side => renderFolderList(
            (side === 'prev' ? prevFolderKey : nextFolderKey) ?? activeFolderKey, neighborRows[side], false,
          )}
          onSwipeFolder={swipeFolder}
          onSwipeEngage={setFolderSwipeActive}
        >
          {renderFolderList(activeFolderKey, listRows, true)}
        </FolderSwipeHost>
      )}

      {previewItem ? (
        <ChatInboxPreview key={`${ownerId}:${previewItem.id}:${offlineMode}`}
          ownerId={ownerId} item={previewItem} offline={offlineMode} onClose={closePreview}
          onOpen={() => { closePreview(); openConversation(previewItem); }} />
      ) : null}
      <ChatFolderManagerSheet
        key={`folders-${ownerId}`}
        visible={folderManagerOpen}
        folders={customFolders}
        conversations={folderManagerOpen ? items.filter(isRegularSidebarConversation) : undefined}
        membership={conversationIdsByFolder}
        onToggle={(folderId, included, chatId) => void toggleFolderMembership(folderId, included, chatId)}
        busy={folderBusy}
        onClose={() => setFolderManagerOpen(false)}
        onCreate={(name, done) => void createFolder(name, done)}
        onRename={(folderId, name) => void renameFolder(folderId, name)}
        onDelete={deleteFolder}
      />
      <ChatFolderAssignSheet
        busy={folderBusy}
        onCreate={() => { setAssignConversation(null); setFolderManagerOpen(true); }}
        conversation={assignConversation}
        folders={customFolders}
        conversationIdsByFolder={conversationIdsByFolder}
        onClose={() => setAssignConversation(null)}
        onToggle={(folderId, included) => void toggleFolderMembership(folderId, included)}
      />
      <ChatConversationActionsSheet
        conversation={actionConversation}
        onSelect={offlineMode || searchOpen ? undefined : item => {
          setActionConversation(null);
          toggle(item);
        }}
        onClose={() => setActionConversation(null)}
        onMarkRead={offlineMode ? undefined : (item) => {
          setActionConversation(null);
          void toggleReadConversation(item);
        }}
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
      <NewChatSheet
        key={`new-chat-${ownerId}`}
        ownerId={ownerId}
        visible={canCreateChat && newChatOpen}
        offline={offlineMode}
        users={users}
        onClose={() => setNewChatOpen(false)}
        onDirect={async (userId) => {
          try {
            const conversation = await chatApi.createDirectConversation(userId);
            if (!mountedRef.current || ownerRef.current !== ownerId) return;
            setNewChatOpen(false);
            goConversation(conversation.id, undefined, 'create');
          } catch (cause) {
            if (mountedRef.current && ownerRef.current === ownerId) Alert.alert('Не удалось создать диалог', formatApiError(cause));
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
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: 4,
    backgroundColor: chatTokens.panelBg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: chatTokens.sidebarDivider,
  },
  headerTitleBlock: {
    flex: 1,
    minWidth: 0,
    marginLeft: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  headerTitle: { fontSize: 20, lineHeight: 24, fontWeight: '700', color: chatTokens.textPrimary },
  connection: { flexShrink: 1 },
  headerButton: { margin: 0, width: 44, height: 44 },
  search: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingVertical: 8,
    paddingHorizontal: 0,
    fontSize: 16,
    color: chatTokens.textPrimary,
  },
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
  errorScroll: { flex: 1 },
  errorContent: { flexGrow: 1 },
  errorCenter: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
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
  moreButton: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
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
