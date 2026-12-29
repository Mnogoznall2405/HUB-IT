import { useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Stack } from '@mui/material';
import { chatAPI } from '../../api/client';
import { HISTORY_UPDATED } from '../../api/assistantDocumentHistory';

import { TaskDiscussionUploadContext } from '../../components/chat/TaskDiscussionToolbarContext';
import useReadReceipts from '../../components/chat/useReadReceipts';
import useChatSidebarSearch from '../../components/chat/useChatSidebarSearch';
import { isAiConversation } from '../../components/chat/chatFolderUtils';
import { CHAT_MESSAGE_BODY_MAX_LENGTH, HUB_ASSISTANT_TITLE } from '../../components/chat/chatHelpers';
import useChatTaskSharing from '../../components/chat/useChatTaskSharing';
import useChatPageComposerStack from './useChatPageComposerStack';
import useChatPageAnchorScrollBridge from './useChatPageAnchorScrollBridge';
import useChatPageOverlayDialogs from './useChatPageOverlayDialogs';
import useChatMobileNavigation from './useChatMobileNavigation';
import { chatSocket } from '../../lib/chatSocket';
import { useChatSocketController } from './useChatPageController';
import {
  computeShouldRenderChatDialogs,
  loadChatDialogsModule,
  loadChatDialogsSection,
} from './useChatDialogsController';
import useChatPagePanelsBridge, { useChatPageBrowserConversationId } from './useChatPagePanelsBridge';
import ChatPageDesktopLayout from './ChatPageDesktopLayout';
import ChatPageFolderDialogsSection from './ChatPageFolderDialogsSection';
import ChatPageMessageChrome from './ChatPageMessageChrome';
import ChatMessageSearchSidebar from '../../components/chat/ChatMessageSearchSidebar';
import useChatMessageActionsController from './useChatMessageActionsController';
import useChatGroupActionsController from './useChatGroupActionsController';
import useChatReadReceiptsBridge from './useChatReadReceiptsBridge';
import useChatPinnedMessages from './useChatPinnedMessages';
import useChatReactionAndPinController from './useChatReactionAndPinController';
import useChatNavigationController from './useChatNavigationController';
import useChatConversationActionsController from './useChatConversationActionsController';
import useChatAutoScrollLayoutEffect from './useChatAutoScrollLayoutEffect';
import useChatNotesConversationBootstrap from './useChatNotesConversationBootstrap';
import useChatUrlConversationBootstrap from './useChatUrlConversationBootstrap';
import useChatInviteJoin from './useChatInviteJoin';
import { useConfirmDialog } from '../../components/feedback/ConfirmDialogProvider';
import useChatActiveConversationThreadBootstrap from './useChatActiveConversationThreadBootstrap';
import useChatActiveConversationSurfaceEffects, {
  buildPinnedMessagePayloadFromMessage,
} from './useChatActiveConversationSurfaceEffects';
import useChatConversationDraftRestore from './useChatConversationDraftRestore';
import useChatActiveConversationLifecycleEffects from './useChatActiveConversationLifecycleEffects';
import useChatSessionPersistenceEffects from './useChatSessionPersistenceEffects';
import useChatMobileViewGuardEffects from './useChatMobileViewGuardEffects';
import useChatEscapeClose from './useChatEscapeClose';
import useChatComposePrefillBootstrap from './useChatComposePrefillBootstrap';
import useChatContextPanelDetailPrefetch from './useChatContextPanelDetailPrefetch';
import { ChatGroupDetailContext, needsGroupMembers } from '../../components/chat/chatGroupProfile';
import useChatPageBootEffects from './useChatPageBootEffects';
import useChatOptimisticThreadMessages from './useChatOptimisticThreadMessages';
import useChatThreadMessageMerge from './useChatThreadMessageMerge';
import { buildChatThreadWallpaperSx } from './chatThreadWallpaper';
import useChatThreadHeaderPresentation from './useChatThreadHeaderPresentation';
import useChatMobileBottomNavEffects from './useChatMobileBottomNavEffects';
import useChatMobileThreadAnimation from './useChatMobileThreadAnimation';
import useChatMountCleanupEffects from './useChatMountCleanupEffects';
import useChatConversationSyncCallbacks from './useChatConversationSyncCallbacks';
import useChatRevealMessage from './useChatRevealMessage';
import useChatHealthBootstrap from './useChatHealthBootstrap';
import useChatThreadPrefetch from './useChatThreadPrefetch';
import useChatComposerSelection from './useChatComposerSelection';
import useChatMarkReadLive from './useChatMarkReadLive';
import useChatConversationNotificationClear from './useChatConversationNotificationClear';
import useChatActiveConversation from './useChatActiveConversation';
import useChatAiPresentation from './useChatAiPresentation';
import { mergeAiStatusPayload } from './chatAiModel';
import useChatConversationDetailService from './useChatConversationDetailService';
import useChatSidebarDerivedState from './useChatSidebarDerivedState';
import useChatMessageSelection from './useChatMessageSelection';
import useChatBottomInstantFrameCleanup from './useChatBottomInstantFrameCleanup';
import ChatShellLayout from './ChatShellLayout';
import { shouldShowOlderHistoryControl } from './chatThreadHistory';
import { getTaskConversationTaskId } from './chatConversationModel';
import {
  CHAT_MOBILE_SCREEN_TRANSITION_MS,
  buildChatMobileScreenVariants,
  resolveChatMobileBottomNavMode,
} from './chatMobileModel';
import {
  buildChatMobileScreenTransition,
  resolveChatMobileView,
} from './chatMobilePresentation';
import {
  CHAT_SEARCH_DEBOUNCE_MS,
  CHAT_SWR_STALE_TIME_MS,
  CHAT_THREAD_POLL_MS,
} from './chatPageConstants';
import useChatPageInitialState from './useChatPageInitialState';
import useChatPageCoreBridge from './useChatPageCoreBridge';
import useChatSidebarSection from './useChatSidebarSection';
import useChatThreadSection from './useChatThreadSection';
import useChatMessageChromeController from './useChatMessageChromeController';
import useChatPageRealtimeEffects from './useChatPageRealtimeEffects';
import lazyChatSurface from '../../components/chat/lazyChatSurface';
import { clearMessageReportRequest, useMessageReportRequest } from '../../components/chat/chatReportRequest';
import { syncChatPageCollectionRefs } from './syncChatPageCollectionRefs';
import { persistChatRightPanelWidth, readStoredChatRightPanelWidth } from './chatRightPanelLayout';
import { resolveActiveThreadRenderState } from './chatThreadMessages';
import { buildTaskDetailPath } from '../../lib/taskNavigation';

import ChatPageConversationActionDialog from './ChatPageConversationActionDialog';
import ChatPageDialogsLayer from './ChatPageDialogsLayer';
import ChatReportMessageHost from '../../components/chat/ChatReportMessageHost';
import useChatPageLayoutContext from './useChatPageLayoutContext';
import useChatPageLayoutInputs from './useChatPageLayoutInputs';
import { buildChatNotificationRoute } from '../../lib/chatNotifications';
import { isNativeShellRuntime } from '../../lib/platform';
import ChatMessageTaskDialog from '../../components/chat/ChatMessageTaskDialog';

export function ChatPageContent({
  embedded = false,
  embeddedAssistant = false,
  embeddedTaskId = '',
  inlineTask = false,
  taskDraftRequest,
  onTaskDraftHandled,
  embeddedConversationId = '',
  embeddedMessageId = '',
  onEmbeddedMessageUnavailable,
  embeddedBackLabel = 'К задаче',
  onEmbeddedBack,
  onOpenDesktopHistory,
} = {}) {
  const pageState = useChatPageInitialState({
    conversationIdOverride: embedded ? embeddedConversationId : '',
    messageIdOverride: embedded ? embeddedMessageId : '',
    ignoreChatQuery: embedded && embeddedAssistant,
    taskDiscussion: Boolean(embedded && embeddedTaskId && embeddedConversationId),
  });
  const {
    theme,
    ui,
    isMobile,
    isPhone,
    isWideDesktop,
    mobileMotionDisabled,
    navigate,
    location,
    user,
    canUseAiChat,
    notifyApiError,
    notifyInfo,
    notifyWarning,
    closeDrawer,
    userCacheId,
    requestedConversationId,
    requestedMessageId,
    composePrefillRequested,
    lastConversationSessionKey,
    lastMobileViewSessionKey,
    restoredConversationId,
    restoredMobileView,
    initialConversationId,
    conversationsCacheKeyParts,
    initialThreadCache,
    aiBotsCacheKeyParts,
    refs,
    health,
    healthError,
    setHealth,
    setHealthError,
    conversations,
    setConversations,
    conversationDetailsById,
    setConversationDetailsById,
    conversationsLoading,
    setConversationsLoading,
    conversationBootstrapComplete,
    setConversationBootstrapComplete,
    conversationFilter,
    setConversationFilter,
    customFolders,
    setCustomFolders,
    conversationIdsByFolder,
    setConversationIdsByFolder,
    folderUnreadCounts,
    setFolderUnreadCounts,
    foldersLoading,
    setFoldersLoading,
    folderManagerOpen,
    setFolderManagerOpen,
    folderManagerCreateMode,
    setFolderManagerCreateMode,
    folderSaving,
    setFolderSaving,
    aiBots,
    setAiBots,
    aiBotsLoading,
    setAiBotsLoading,
    aiBotsError,
    setAiBotsError,
    openingAiBotId,
    setOpeningAiBotId,
    aiStatusByConversation,
    setAiStatusByConversation,
    activeConversationId,
    setActiveConversationId,
    mobileView,
    setMobileView,
    mobileTransitionDirection,
    setMobileTransitionDirection,
    setMobileBottomNavHidden,
    messageText,
    setMessageText,
    pinnedMessage,
    setPinnedMessage,
    showJumpToLatest,
    setShowJumpToLatest,
  } = pageState;
  const [desktopRightPanelWidth, setDesktopRightPanelWidth] = useState(() => readStoredChatRightPanelWidth());
  const handleDesktopRightPanelWidthChange = useCallback((next) => {
    setDesktopRightPanelWidth(persistChatRightPanelWidth(next));
  }, []);

  const taskSplitLayout = !embedded && !isMobile
    && new URLSearchParams(location.search || '').get('task_layout') === 'split';

  const {
    activeConversationIdRef,
    aiBotsCacheHydratedRef,
    aiBotsLoadingRef,
    aiRunStartedAtByConversationRef,
    anchorGuardBridgeRef,
    applyingRequestedConversationRef,
    autoScrollMetaRef,
    autoScrollRef,
    bottomInstantSettleFrameRef,
    bottomRef,
    cancelPendingInitialAnchorRef,
    capturePrependScrollRestoreRef,
    chatDebugSeqRef,
    composerRef,
    composerSelectionRef,
    conversationDetailsByIdRef,
    conversationsCacheHydratedRef,
    conversationsLoadingRef,
    conversationsRef,
    degradedThreadRevalidateCountRef,
    draftWriteTimeoutRef,
    editDraftSnapshotRef,
    failedThreadMessagesRef,
    fileInputRef,
    focusComposerRef,
    hasPendingInitialAnchorForConversationRef,
    highlightResetTimeoutRef,
    hydratedThreadConversationIdRef,
    initialViewportGuardRef,
    invalidConversationRef,
    isInitialViewportGuardActiveRef,
    lastConversationsLoadAtRef,
    lastForegroundRefreshAtRef,
    lastHandledThreadLayoutKeyRef,
    latestActiveThreadSocketMessageRef,
    latestDraftStorageKeyRef,
    latestMessageTextRef,
    loadConversationsRef,
    loadMessagesRef,
    loadOlderInFlightCursorRef,
    logChatDebugRef,
    markConversationReadLiveRef,
    mediaFileInputRef,
    mobileHistoryModeRef,
    mobileHistoryReadyRef,
    mobileKeyboardSettleTimeoutsRef,
    mobileNavRef,
    openMobileThreadViewRef,
    optimisticMessageSeqRef,
    pendingInitialAnchorRef,
    pinnedScrollRef,
    prependScrollRestoreRef,
    queueInitialThreadPositionRef,
    requestedConversationHandledRef,
    requestedConversationRetryRef,
    requestedMessageRevealKeyRef,
    resolvePendingInitialAnchorFromPayloadRef,
    revealMessageRef,
    scrollThreadBottomIntoViewRef,
    scrollToMessageRef,
    shareComposeDraftRef,
    showJumpToLatestRef,
    sidebarScrollRef,
    skippedInitialSnapshotRefreshRef,
    skippedInitialSocketRefreshRef,
    suppressDraftSyncRef,
    suppressThreadScrollCancelRef,
    syncConversationPreviewRef,
    threadContentRef,
    threadLoadAbortRef,
    threadNearBottomRef,
    threadPrefetchAbortControllersRef,
    threadScrollRef,
    threadViewportSyncFrameRef,
  } = refs;

  const {
    patchSearchConversations,
    patchSearchPersonPresence,
    resetSidebarSearch,
    searchChats,
    searchPeople,
    searchResultEmpty,
    searchingSidebar,
    setSidebarQuery,
    sidebarQuery,
    sidebarSearchActive,
    upsertSearchConversation,
  } = useChatSidebarSearch({
    notifyApiError,
    searchDebounceMs: CHAT_SEARCH_DEBOUNCE_MS,
  });

  const {
    activeConversation,
    mentionCandidates,
    searchMentionPeople,
  } = useChatActiveConversation({
    activeConversationId,
    conversationDetailsById,
    conversations,
    searchChats,
    searchPeople,
    userId: user?.id,
  });
  const linkedMessageId = !embedded && requestedConversationId === activeConversationId
    ? requestedMessageId : '';
  const linkedCardId = activeConversation?.kind === 'ai' ? linkedMessageId : '';
  const resolvingLink = Boolean(linkedMessageId && !activeConversation?.kind);

  const core = useChatPageCoreBridge({
    activeConversationId,
    linkedCardId,
    resolvingLink,
    refs,
    initialConversationId,
    initialThreadCache,
    conversationsCacheKeyParts,
    userCacheId,
    notifyApiError,
    setConversations,
    setConversationsLoading,
    setCustomFolders,
    setConversationIdsByFolder,
    setFolderUnreadCounts,
    setFoldersLoading,
    setConversationFilter,
    canUseAiChat,
    aiBotsCacheKeyParts,
    setAiBots,
    setAiBotsLoading,
    setAiBotsError,
    setAiStatusByConversation,
    user,
    messageText,
    pinnedMessage,
    setPinnedMessage,
    conversationFilter,
    customFolders,
    setFolderManagerCreateMode,
    setFolderManagerOpen,
    setFolderSaving,
  });

  const {
    loadConversations,
    handleSidebarScroll,
    handleCreateChatFolder,
    handleDeleteChatFolder,
    handleOpenFolderManager,
    handleRemoveConversationFromFolder,
    handleRenameChatFolder,
    handleReorderChatFolder,
    handleToggleConversationInFolder,
    loadAiBots,
    draftStorageKey,
    pinnedMessageStorageKey,
    persistPinnedMessageToStorage,
    messages,
    setMessages,
    messagesRef,
    messagesLoading,
    setMessagesLoading,
    messagesLoadingRef,
    messagesHasMore,
    setMessagesHasMore,
    messagesHasMoreRef,
    messagesHasNewer,
    setMessagesHasNewer,
    messagesHasNewerRef,
    olderHistoryUnavailable,
    setOlderHistoryUnavailable,
    olderHistoryExhaustedRef,
    loadingOlder,
    setLoadingOlder,
    viewerLastReadMessageId,
    setViewerLastReadMessageId,
    viewerLastReadAt,
    setViewerLastReadAt,
    applyLatestThreadPayload,
    loadThreadBootstrap,
    loadMessages,
    loadNewerMessages,
    loadOlderMessages,
    queueAutoScroll,
    retryThreadLoad,
    threadLoadError,
  } = core;

  useEffect(() => {
    // A successful attach/replace/remove supersedes the card server-side; reload the
    // authoritative thread instead of trusting any local copy of the outcome.
    const refresh = ({ detail }) => {
      if (detail?.conversationId === activeConversationId && activeConversationId) {
        void loadMessages(activeConversationId, { silent: true, force: true, reason: 'history-documents' });
      }
    };
    window.addEventListener(HISTORY_UPDATED, refresh);
    return () => window.removeEventListener(HISTORY_UPDATED, refresh);
  }, [activeConversationId, loadMessages]);

  const activeThreadRenderState = resolveActiveThreadRenderState({
    activeConversationId,
    hydratedConversationId: hydratedThreadConversationIdRef.current,
    messages,
    messagesLoading,
  });
  const activeThreadMessages = activeThreadRenderState.messages;
  const activeThreadMessagesLoading = activeThreadRenderState.loading;

  // Только что созданная беседа попадает в список сразу (до сверки с сервером), а
  // pending-ref не даёт bootstrap-эффекту сбросить активный чат, пока устаревший
  // ответ списка не содержит новую беседу.
  const pendingCreatedConversationIdRef = useRef('');
  const upsertConversationRef = useRef(null);
  const upsertConversationDetailRef = useRef(null);
  const handleConversationCreated = useCallback((created) => {
    const createdId = String(created?.id || '').trim();
    if (!createdId) return;
    pendingCreatedConversationIdRef.current = createdId;
    upsertConversationRef.current?.(created, { promote: true });
    upsertConversationDetailRef.current?.(created);
    window.setTimeout(() => {
      if (pendingCreatedConversationIdRef.current === createdId) pendingCreatedConversationIdRef.current = '';
    }, 60000);
  }, []);

  const overlays = useChatPageOverlayDialogs({
    isMobile,
    activeConversationId,
    activeConversationIdRef,
    loadConversationsRef,
    notifyApiError,
    notifyInfo,
    onConversationCreated: handleConversationCreated,
    openMobileThreadViewRef,
    revealMessageRef,
    setActiveConversationId,
  });

  const {
    replyMessage, setReplyMessage, editingMessage, setEditingMessage,
    addGroupMember, closeComposeFlow, composeFlow, createGroup, creatingConversation, groupCreateDisabled,
    groupMaxMembers, groupSearch, groupSelectedUsers, groupStep, groupTitle,
    groupUsers, groupUsersLoading, openDirectFlow,
    openGroupDialog, patchGroupPresence, removeGroupMember, setGroupSearch, setGroupStep, setGroupTitle,
    openingPeerId, setOpeningPeerId,
    threadMenuAnchor, setThreadMenuAnchor, messageMenuAnchor, setMessageMenuAnchor,
    messageMenuMessage, setMessageMenuMessage, composerMenuAnchor, setComposerMenuAnchor,
    openShareDialog, resetShareDialog, setSharingTaskId, setTaskSearch, shareOpen, shareableLoading,
    shareableTasks, sharingTaskId, taskSearch,
    selectedMessageIds, setSelectedMessageIds, emojiAnchorEl, setEmojiAnchorEl,
    emojiPanelMode, setEmojiPanelMode,
    messageReadsOpen, setMessageReadsOpen, messageReadsLoading, setMessageReadsLoading,
    messageReadsItems, setMessageReadsItems, messageReadsMessage, setMessageReadsMessage,
    closeSearchDialog, loadMoreSearchResults, messageSearch, messageSearchHasMore, messageSearchLoading,
    messageSearchFilters, setMessageSearchFilters,
    messageSearchResults, messageSearchTotal, openSearchDialog, openSearchResult, resetMessageSearch, searchOpen, setMessageSearch,
  } = overlays;
  const [highlightedMessageId, setHighlightedMessageId] = useState('');
  const [taskSource, setTaskSource] = useState(null);
  const canCreateMessageTask = Boolean(
    pageState.hasPermission?.('chat.read')
    && pageState.hasPermission?.('tasks.read')
    && (pageState.hasPermission?.('tasks.create') || pageState.hasPermission?.('tasks.write')),
  );

  useEffect(() => {
    setTaskSource(null);
  }, [activeConversationId, userCacheId]);

  const deferredMessageText = useDeferredValue(messageText);

  useChatBottomInstantFrameCleanup({ bottomInstantSettleFrameRef });

  const {
    canCopySelectedMessages,
    canDeleteSelectedMessages,
    selectedMessageCount,
    selectedMessages,
    selectedVisibleMessageIds,
  } = useChatMessageSelection({
    conversationKind: activeConversation?.kind,
    viewerMemberRole: activeConversation?.viewer_member_role,
    messages: activeThreadMessages,
    selectedMessageIds,
  });

  const {
    activeAiLiveDataNotice,
    activeAiBot,
    activeAiStatus,
    activeAiStatusDisplay,
    aiTypingStatus,
    setOptimisticAiQueuedStatus,
  } = useChatAiPresentation({
    activeConversationId,
    activeConversationKind: activeConversation?.kind,
    aiBots,
    aiStatusByConversation,
    setAiStatusByConversation,
  });

  const { linkedReply } = core;
  useEffect(() => {
    if (!linkedCardId || !canUseAiChat || isNativeShellRuntime() || activeThreadMessagesLoading
      || activeConversation?.is_archived || activeConversation?.id !== activeConversationId
      || linkedReply?.conversationId !== activeConversationId || linkedReply?.messageId !== linkedCardId
      || linkedReply?.userCacheId !== userCacheId || activeAiBot?.slug !== 'corp-assistant'
      || activeAiBot.is_enabled === false || activeAiBot.placement === 'hidden'
      || !(activeAiBot.conversation_id === activeConversationId
        || (Array.isArray(activeAiBot.conversation_ids) && activeAiBot.conversation_ids.includes(activeConversationId)))) return;
    navigate(buildChatNotificationRoute({
      conversationKind: 'ai', conversationId: activeConversationId, messageId: linkedCardId, webReply: true,
    }), { replace: true });
  }, [activeAiBot, activeConversation, activeConversationId, activeThreadMessagesLoading, canUseAiChat,
    linkedCardId, linkedReply, navigate, userCacheId]);

  // R30: повтор и остановка сериализуются — двойной клик не должен
  // порождать второй POST /retry до ответа сервера.
  const aiRunActionInFlightRef = useRef(false);
  const stopActiveAiRun = useCallback(async () => {
    const conversationId = String(activeConversationId || '').trim();
    if (!conversationId || String(activeConversation?.kind || '').trim() !== 'ai') return;
    if (aiRunActionInFlightRef.current) return;
    aiRunActionInFlightRef.current = true;
    try {
      const status = await chatAPI.stopAiConversationRun(conversationId);
      setAiStatusByConversation((current) => mergeAiStatusPayload(current, status, conversationId));
    } catch (error) {
      notifyApiError(error, 'Не удалось остановить ответ агента.');
    } finally {
      aiRunActionInFlightRef.current = false;
    }
  }, [activeConversation?.kind, activeConversationId, notifyApiError, setAiStatusByConversation]);

  const retryActiveAiRun = useCallback(async () => {
    const conversationId = String(activeConversationId || '').trim();
    if (!conversationId || String(activeConversation?.kind || '').trim() !== 'ai') return;
    if (aiRunActionInFlightRef.current) return;
    aiRunActionInFlightRef.current = true;
    try {
      const status = await chatAPI.retryAiConversationRun(conversationId);
      setAiStatusByConversation((current) => mergeAiStatusPayload(current, status, conversationId));
    } catch (error) {
      notifyApiError(error, 'Не удалось повторить запрос агента.');
    } finally {
      aiRunActionInFlightRef.current = false;
    }
  }, [activeConversation?.kind, activeConversationId, notifyApiError, setAiStatusByConversation]);

  const {
    clearStoredConversationState,
    loadConversationDetail,
    upsertConversationDetail,
  } = useChatConversationDetailService({
    conversationDetailsByIdRef,
    lastConversationSessionKey,
    lastMobileViewSessionKey,
    setConversationDetailsById,
    userCacheId,
  });

  const {
    conversationFilterCounts,
    draftsByConversation,
    filteredConversations,
    unreadTotal,
    watchedPresenceUserIds,
    watchedPresenceUserIdsKey,
  } = useChatSidebarDerivedState({
    activeConversation,
    activeConversationId,
    conversationFilter,
    conversationIdsByFolder,
    folderUnreadCounts,
    conversations,
    customFolders,
    deferredMessageText,
    groupSelectedUsers,
    groupUsers,
    messageReadsItems,
    searchChats,
    searchPeople,
    userId: user?.id,
  });

  const {
    activeThreadTransportState,
    lastSocketActivityAtRef,
    markSocketActivity,
    setSocketStatus,
    setTypingUsers,
    socketStatus,
    socketStatusRef,
    typingLine,
    typingParticipantsTimeoutsRef,
    typingUsers,
  } = useChatSocketController({
    activeConversationId,
    deferredMessageText,
    logChatDebugRef,
    skippedInitialSocketRefreshRef,
    watchedPresenceUserIds,
    watchedPresenceUserIdsKey,
  });

  const activeTaskConversationTaskId = getTaskConversationTaskId(activeConversation);

  const getCurrentBrowserConversationId = useChatPageBrowserConversationId();

  const {
    attachmentPreview,
    closeAttachmentPreview,
    closeDocumentPreview,
    documentPreview,
    handleDownloadDocumentPreview,
    handleDownloadDocumentPreviewPdf,
    openMediaViewer,
    closeAllPanels,
    closeInfoAndContextPanels,
    closeMobileInfoView,
    closeTaskPanel,
    contextPanelEnterDuration,
    contextPanelExitDuration,
    contextPanelOpen,
    handleOpenInfo,
    handleTaskPanelUpdated,
    infoOpen,
    openTaskFromChat,
    openTaskInTasks,
    renderDesktopRightPanel,
    renderPersistentRightPanel,
    setContextPanelOpen,
    setInfoOpen,
    showContextPanel,
    showTaskPanel,
    taskPanelTaskId,
  } = useChatPagePanelsBridge({
    activeConversation,
    activeConversationIdRef,
    activeTaskConversationTaskId,
    getCurrentBrowserConversationId,
    mobileNavRef,
    isMobile,
    isWideDesktop,
    prefersReducedMotion: pageState.prefersReducedMotion,
    loadConversationDetail,
    loadConversationsRef,
    mobileHistoryReadyRef,
    setConversations,
    setConversationDetailsById,
    setMessageMenuAnchor,
    setMessageMenuMessage,
    setThreadMenuAnchor,
    userId: user?.id,
    messagesRef,
    notifyApiError,
    disableTaskPanel: true,
  });

  const mobileScreenTransition = buildChatMobileScreenTransition(mobileMotionDisabled);
  const resolvedMobileView = resolveChatMobileView({
    isMobile,
    mobileView,
    activeConversationId,
    conversationBootstrapComplete,
    activeConversation,
    messagesLoading: activeThreadMessagesLoading,
    requestedConversationId,
  });

  const taskDiscussion = Boolean(embedded && embeddedTaskId && embeddedConversationId);

  const {
    getMobileHistoryKey,
    openMobileInboxView,
    openMobileThreadView,
    readMobileHistoryState,
    writeMobileHistoryState,
  } = useChatMobileNavigation({
    isMobile: isMobile && !taskDiscussion,
    activeConversationId,
    activeConversationIdRef,
    closeDrawer,
    conversationsStaleTimeMs: CHAT_SWR_STALE_TIME_MS,
    getCurrentBrowserConversationId,
    infoOpen,
    lastConversationsLoadAtRef,
    loadConversations,
    locationHash: location.hash,
    locationPathname: location.pathname,
    locationSearch: location.search,
    mobileHistoryModeRef,
    mobileHistoryReadyRef,
    openMobileThreadViewRef,
    requestedConversationId,
    requestedMessageId,
    resolvedMobileView,
    setActiveConversationId,
    setInfoOpen,
    setMobileBottomNavHidden,
    setMobileTransitionDirection,
    setMobileView,
    syncConversationInUrl: !embedded,
  });

  mobileNavRef.current = {
    getMobileHistoryKey,
    readMobileHistoryState,
    writeMobileHistoryState,
  };

  useChatMobileBottomNavEffects({
    isMobile,
    mobileMotionDisabled,
    resolvedMobileView,
    setMobileBottomNavHidden,
  });

  const handleMobileThreadScreenAnimationComplete = useChatMobileThreadAnimation({
    isMobile,
    mobileMotionDisabled,
    resolvedMobileView,
    setMobileBottomNavHidden,
  });

  const threadWallpaperSx = useMemo(
    () => buildChatThreadWallpaperSx(theme, ui),
    [theme, ui],
  );

  const {
    aiAwareTypingLine,
    conversationMetaSubtitle,
  } = useChatThreadHeaderPresentation({
    activeConversation,
    activeAiStatus,
    activeAiStatusDisplay,
    typingLine,
    typingUsers,
  });

  const pinnedMessageMutationRef = useRef(0);
  useLayoutEffect(() => {
    pinnedMessageMutationRef.current += 1;
    return () => { pinnedMessageMutationRef.current += 1; };
  }, [activeConversationId]);
  const persistPinnedMessage = useCallback((nextPinnedMessage) => {
    setPinnedMessage(nextPinnedMessage || null);
    persistPinnedMessageToStorage(nextPinnedMessage || null);
  }, [persistPinnedMessageToStorage, setPinnedMessage]);

  const anchorScroll = useChatPageAnchorScrollBridge({
    activeConversationId,
    refs,
    logChatDebugRef,
    degradedThreadRevalidateCountRef,
    initialViewportGuardRef,
    lastSocketActivityAtRef,
    socketStatusRef,
    threadScrollRef,
    conversationsRef,
    messagesRef,
    pendingInitialAnchorRef,
    prependScrollRestoreRef,
    setShowJumpToLatest,
    viewerLastReadMessageId,
    cancelPendingInitialAnchorRef,
    queueInitialThreadPositionRef,
    capturePrependScrollRestoreRef,
    resolvePendingInitialAnchorFromPayloadRef,
    hasPendingInitialAnchorForConversationRef,
    isInitialViewportGuardActiveRef,
    anchorGuardBridgeRef,
    scrollThreadBottomIntoViewRef,
    scrollToMessageRef,
    highlightResetTimeoutRef,
    setHighlightedMessageId,
    loadMessages,
    loadNewerMessages,
    messagesHasNewerRef,
    queueAutoScroll,
    suppressThreadScrollCancelRef,
    threadNearBottomRef,
  });

  const {
    logChatDebug,
    bindPinnedScroll,
    scrollThreadToBottomInstant,
    clearMobileKeyboardSettleTimeouts,
    scheduleMobileKeyboardBottomSettle,
    scrollThreadBottomIntoView,
    applyPendingInitialAnchor,
    cancelPendingInitialAnchor,
    clearInitialViewportGuard,
    hasPendingInitialAnchorForConversation,
    resolvePendingInitialAnchorFromPayload,
    schedulePendingInitialAnchorRetry,
    schedulePendingInitialAnchorSettle,
    handleThreadScroll,
    jumpToLatest,
    ensureLatestThreadWindow,
    emitChatUnreadRefresh,
    scrollToMessage,
  } = anchorScroll;

  const buildPinnedMessagePayload = buildPinnedMessagePayloadFromMessage;

  syncChatPageCollectionRefs({
    conversationsRef,
    conversations,
    conversationDetailsByIdRef,
    conversationDetailsById,
    conversationsLoadingRef,
    conversationsLoading,
    aiBotsLoadingRef,
    aiBotsLoading,
  });

  useChatSessionPersistenceEffects({
    activeConversationId,
    linkedCardId,
    aiBots,
    aiBotsCacheHydratedRef,
    aiBotsCacheKeyParts,
    canUseAiChat,
    conversations,
    conversationsCacheHydratedRef,
    conversationsCacheKeyParts,
    hydratedThreadConversationIdRef,
    lastConversationSessionKey,
    lastMobileViewSessionKey,
    messages,
    messagesHasMore,
    messagesHasNewer,
    mobileView,
    // A legacy action link must not replace the employee's last ordinary conversation.
    syncSessionState: !embedded && (!activeConversationId || (Boolean(activeConversation?.kind) && !isAiConversation(activeConversation))),
    taskDiscussion,
    userCacheId,
    viewerLastReadAt,
    viewerLastReadMessageId,
  });

  useChatMountCleanupEffects({
    highlightResetTimeoutRef,
    threadViewportSyncFrameRef,
  });

  const focusComposer = useCallback((options = {}) => {
    const forceMobile = Boolean(options?.forceMobile);
    if (isMobile && !forceMobile) return;
    window.requestAnimationFrame(() => {
      const node = composerRef.current;
      if (!node?.focus) return;
      if (typeof document !== 'undefined' && document.activeElement === node) return;
      try {
        node.focus({ preventScroll: true });
      } catch {
        node.focus();
      }
    });
  }, [composerRef, isMobile]);
  focusComposerRef.current = focusComposer;

  const {
    applyMessageReadDelta,
    patchThreadMessage,
    promoteConversationToTop,
    syncConversationPreview,
    syncConversationUnreadState,
    updatePresenceInCollections,
    upsertConversation,
  } = useChatConversationSyncCallbacks({
    messagesRef,
    patchGroupPresence,
    patchSearchConversations,
    patchSearchPersonPresence,
    setConversationDetailsById,
    setConversations,
    setMessageReadsItems,
    setMessages,
    upsertSearchConversation,
  });
  upsertConversationRef.current = upsertConversation;
  upsertConversationDetailRef.current = upsertConversationDetail;
  syncConversationPreviewRef.current = syncConversationPreview;

  const {
    buildReplyPreview,
    createOptimisticFileMessage,
    createOptimisticStickerMessage,
    createOptimisticTextMessage,
    isLikelyOptimisticReplacement,
    revokeObjectUrls,
    withStableMessageRenderKey,
  } = useChatOptimisticThreadMessages({
    optimisticMessageSeqRef,
    user,
  });

  const {
    applyOutgoingThreadMessage,
    mergeMessageIntoThread,
    removeThreadMessage,
    upsertThreadMessages,
  } = useChatThreadMessageMerge({
    activeConversationIdRef,
    failedThreadMessagesRef,
    isLikelyOptimisticReplacement,
    messagesRef,
    promoteConversationToTop,
    queueAutoScroll,
    setMessages,
    setViewerLastReadAt,
    setViewerLastReadMessageId,
    syncConversationPreview,
    withStableMessageRenderKey,
  });

  const { insertEmojiAtSelection, syncComposerSelection } = useChatComposerSelection({
    composerRef,
    composerSelectionRef,
    isMobile,
    latestMessageTextRef,
    setMessageText,
  });

  const { markConversationReadLive } = useChatMarkReadLive({
    activeConversationIdRef,
    userCacheId,
    emitChatUnreadRefresh,
    markConversationReadLiveRef,
    messagesRef,
    setViewerLastReadAt,
    setViewerLastReadMessageId,
    syncConversationUnreadState,
  });

  const { readyForBackgroundReads } = useChatHealthBootstrap({
    inboxReady: conversationBootstrapComplete && !activeThreadMessagesLoading,
    taskViewerId: taskDiscussion && socketStatus === 'connected' ? userCacheId : '',
    setHealth,
    setHealthError,
  });

  const { prefetchAdjacentThreadBootstraps, prefetchThreadBootstrap } = useChatThreadPrefetch({
    conversationsRef,
    staleTimeMs: CHAT_SWR_STALE_TIME_MS,
    threadPrefetchAbortControllersRef,
    userCacheId,
  });

  const {
    handleOptimisticRead,
    handleReadReceiptsSyncError,
    openMessageReads,
  } = useChatReadReceiptsBridge({
    activeConversationIdRef,
    loadChatDialogsModule,
    loadConversations,
    loadMessages,
    notifyApiError,
    setMessageReadsItems,
    setMessageReadsLoading,
    setMessageReadsMessage,
    setMessageReadsOpen,
    sidebarSearchActive,
    syncConversationUnreadState,
  });

  const {
    effectiveLastReadMessageId,
    getReadTargetRef,
    pendingNewCount: activeThreadPendingNewCount,
  } = useReadReceipts({
    conversationId: activeConversationId,
    messages: activeThreadMessages,
    enabled: Boolean(activeConversationId && !activeThreadMessagesLoading),
    socketStatus,
    scrollRootRef: threadScrollRef,
    viewerLastReadMessageId,
    markRead: markConversationReadLive,
    onOptimisticRead: handleOptimisticRead,
    onReadSyncError: handleReadReceiptsSyncError,
  });

  // "One notification per chat": opening the chat (or returning to it) removes
  // its system notifications. On phones only the thread screen counts.
  useChatConversationNotificationClear({
    conversationId: activeConversationId,
    taskId: embedded ? (embeddedTaskId || activeTaskConversationTaskId) : activeTaskConversationTaskId,
    threadVisible: embedded || !isMobile || resolvedMobileView === 'thread',
  });

  const { revealMessage } = useChatRevealMessage({
    activeConversationIdRef,
    loadMessages,
    messagesHasMoreRef,
    messagesHasNewerRef,
    messagesRef,
    revealMessageRef,
    scrollToMessage,
  });

  const { pinnedMessages, applyPinnedMessages } = useChatPinnedMessages({
    activeConversationId,
    serverPinnedMessageId: activeConversation?.pinned_message_id,
    serverPinnedAt: activeConversation?.pinned_at,
    persistPinnedMessage,
  });

  const {
    handleOpenPinnedMessage,
    handlePollClose,
    handlePollVote,
    handleToggleReaction,
    handleUnpinPinnedMessage,
  } = useChatReactionAndPinController({
    activeConversationIdRef,
    applyPinnedMessages,
    notifyApiError,
    notifyInfo,
    persistPinnedMessage,
    pinnedMessageMutationRef,
    pinnedMessage,
    revealMessage,
    setMessages,
  });

  const {
    handleAddGroupMembers,
    handleLeaveGroup,
    handleRemoteConversationRemoved,
    handleRemoveGroupMember,
    handleTransferGroupOwnership,
    handleUpdateGroupMemberRole,
    handleSetGroupMemberRestriction,
    handleUpdateGroupProfile,
    handleUploadGroupAvatar,
    handleRemoveGroupAvatar,
  } = useChatGroupActionsController({
    activeConversationIdRef,
    clearStoredConversationState,
    closeAllPanels,
    closeInfoAndContextPanels,
    isMobile,
    notifyApiError,
    openMobileInboxView,
    setActiveConversationId,
    setConversationDetailsById,
    setConversations,
    setMessages,
    setMessagesHasMore,
    setMessagesHasNewer,
    setViewerLastReadAt,
    setViewerLastReadMessageId,
    upsertConversationDetail,
    upsertSearchConversation,
  });

  const {
    closeConversationAction,
    confirmConversationAction,
    conversationActionConversation,
    conversationActionId,
    conversationActionIsLeave,
    conversationActionPendingId,
    conversationActionTarget,
    conversationActionTitle,
    requestConversationRemoval,
    requestDeleteConversation,
    requestLeaveConversation,
    renameAiConversation,
    settingsUpdating,
    updateConversationSettings,
  } = useChatConversationActionsController({
    activeConversationId,
    handleRemoteConversationRemoved,
    notifyApiError,
    notifyInfo,
    patchSearchConversations,
    setConversationDetailsById,
    setConversations,
    upsertSearchConversation,
  });

  useChatPageBootEffects({
    loadConversations,
    loadChatFolders: taskDiscussion ? null : core.loadChatFolders,
    // Keep cold AI startup off the inbox path. Explicit navigation and
    // clearing the list on permission loss must not wait for diagnostics.
    loadAiBots: !taskDiscussion && (readyForBackgroundReads || !canUseAiChat)
      ? loadAiBots : null,
    logChatDebug,
    threadPollMs: CHAT_THREAD_POLL_MS,
  });

  useChatNotesConversationBootstrap({
    conversationsLoading,
    setConversations,
    upsertSearchConversation,
    enabled: !embedded,
  });

  useChatActiveConversationSurfaceEffects({
    activeConversationId,
    activeConversationKind: activeConversation?.kind,
    canUseAiChat,
    isMobile,
    messages: activeThreadMessages,
    persistPinnedMessage,
    pinnedMessage,
    pinnedMessageStorageKey,
    serverPinnedMessageId: activeConversation?.pinned_message_id,
    setAiStatusByConversation,
    setPinnedMessage,
    showContextPanel,
    showTaskPanel,
  });

  useChatActiveConversationThreadBootstrap({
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
    messagesLoadingRequestSeqRef: core.messagesLoadingRequestSeqRef,
    mobileMotionDisabled,
    olderHistoryExhaustedRef,
    queueInitialThreadPositionRef,
    requestedConversationId,
    taskInbox: taskDiscussion && !requestedMessageId ? chatSocket : null,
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
  });

  const handleReplyReveal = useCallback((id, found) => {
    const message = found && messagesRef.current.find((item) => item.id === id);
    if (!message || message.is_deleted || message.is_own) onEmbeddedMessageUnavailable?.();
  }, [messagesRef, onEmbeddedMessageUnavailable]);

  useChatActiveConversationLifecycleEffects({
    activeConversationId,
    activeConversationIdRef,
    closeAttachmentPreview,
    closeDocumentPreview,
    locationSearch: location.search,
    // The assistant loads the conversation and history independently. ChatThread
    // mounts the message list only once both have arrived. Paging is handled by revealMessage.
    messagesLength: embeddedAssistant ? 0 : activeThreadMessages.length,
    messagesLoading: activeThreadMessagesLoading || resolvingLink
      || (embeddedAssistant && activeConversation?.id !== requestedConversationId),
    navigate,
    notifyInfo,
    requestedConversationId,
    // Card links are resolved by ID. Only regular messages need a history search.
    requestedMessageId: linkedCardId || (!embedded && getTaskConversationTaskId(activeConversation)) ? '' : requestedMessageId,
    requestedMessageRevealKeyRef,
    revealMessageRef,
    setMessageMenuAnchor,
    setMessageMenuMessage,
    setSelectedMessageIds,
    setThreadMenuAnchor,
    syncMessageInUrl: !embedded,
    onEmbeddedMessageReveal: embedded && embeddedAssistant ? handleReplyReveal : undefined,
  });

  useChatConversationDraftRestore({
    activeConversationId,
    draftStorageKey,
    editDraftSnapshotRef,
    latestMessageTextRef,
    setEditingMessage,
    setMessageText,
    setReplyMessage,
    shareComposeDraftRef,
    suppressDraftSyncRef,
  });

  useEffect(() => {
    // Restoring an embedded conversation publishes its saved draft synchronously.
    // The render before restoration still has an empty messageText. An unmount
    // flush (including StrictMode's cleanup) must see the editor's newer value.
    latestMessageTextRef.current = taskDiscussion ? (setMessageText.getSnapshot?.() ?? messageText) : messageText;
  }, [latestMessageTextRef, messageText, setMessageText, taskDiscussion]);

  // Let conversation restoration and any existing local draft win before prefilling.
  useEffect(() => {
    if (!taskDraftRequest || !taskDiscussion || !onTaskDraftHandled
      || activeConversation?.id !== embeddedConversationId || activeConversationId !== embeddedConversationId) return;
    const frame = window.requestAnimationFrame(() => {
      const field = composerRef.current;
      if (!field || activeConversationIdRef.current !== embeddedConversationId) return;
      if (taskDraftRequest.fromAssistant) {
        const current = setMessageText.getSnapshot?.() ?? latestMessageTextRef.current ?? messageText;
        // A task can acquire a chat while its first message is still a draft.
        // Never mix that parked draft into a different restored chat draft.
        const prefix = current || taskDraftRequest.pendingText;
        const combined = prefix ? prefix + '\n\n' + taskDraftRequest.text : taskDraftRequest.text;
        if (editingMessage || combined.length > CHAT_MESSAGE_BODY_MAX_LENGTH) {
          notifyWarning(editingMessage ? 'Завершите правку сообщения и повторите вставку.'
            : 'Ответ не помещается в черновик. Сократите текст или попросите ассистента ответить короче.');
          onTaskDraftHandled(true);
          return;
        }
        setMessageText(combined);
        onTaskDraftHandled(Boolean(current && taskDraftRequest.pendingText));
      } else {
        const occupied = Boolean(messageText || field.value || editingMessage || replyMessage || latestMessageTextRef.current);
        if (!occupied) setMessageText(previous => previous || taskDraftRequest.text);
        onTaskDraftHandled(occupied);
      }
      focusComposer();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeConversation?.id, activeConversationId, activeConversationIdRef, composerRef, editingMessage,
    embeddedConversationId, focusComposer, latestMessageTextRef, messageText, notifyWarning, onTaskDraftHandled, replyMessage,
    setMessageText, taskDiscussion, taskDraftRequest]);

  useChatUrlConversationBootstrap({
    activeConversationId,
    pendingCreatedConversationIdRef,
    applyingRequestedConversationRef,
    cancelPendingInitialAnchor,
    clearStoredConversationState,
    composePrefillRequested,
    conversationBootstrapComplete,
    conversations,
    conversationsLoading,
    fetchConversationById: chatAPI.getConversation,
    invalidConversationRef,
    isMobile,
    loadConversations,
    locationSearch: location.search,
    mobileHistoryReadyRef,
    navigate,
    notifyInfo,
    requestedConversationHandledRef,
    requestedConversationRetryRef,
    requestedConversationId,
    restoredConversationId,
    restoredMobileView,
    setActiveConversationId,
    setConversationBootstrapComplete,
    setMobileView,
    syncConversationInUrl: !embedded,
    upsertConversation,
    writeMobileHistoryState,
  });

  useChatContextPanelDetailPrefetch({
    // Incomplete groups load through the panel so retry, cancellation and
    // the page detail store share a single request.
    activeConversationId: needsGroupMembers(activeConversation) ? '' : activeConversationId,
    contextPanelOpen,
    infoOpen,
    loadConversationDetail,
  });

  const {
    handleCreateAiBotConversation,
    handleCreateAiConversation,
    handleOpenAiBot,
    handleOpenArchiveFolder,
    handleOpenPeer,
    openConversation,
  } = useChatNavigationController({
    activeConversationIdRef,
    conversationsRef,
    focusComposer,
    handleActiveFolderChange: core.handleActiveFolderChange,
    isMobile,
    logChatDebug,
    notifyApiError,
    openMobileThreadView,
    prefetchAdjacentThreadBootstraps,
    prefetchThreadBootstrap,
    resetMessageSearch,
    resetSidebarSearch,
    searchChats,
    setActiveConversationId,
    setAiBots,
    setAiStatusByConversation,
    setInfoOpen,
    setOpeningAiBotId,
    setOpeningPeerId,
    upsertConversation,
  });

  const { confirm: confirmInviteDialog } = useConfirmDialog();
  const handleInviteJoined = useCallback((conversation) => {
    const conversationId = String(conversation?.id || '').trim();
    if (!conversationId) return;
    handleConversationCreated(conversation);
    setActiveConversationId(conversationId);
    openMobileThreadViewRef?.current?.(conversationId);
  }, [handleConversationCreated, openMobileThreadViewRef, setActiveConversationId]);
  useChatInviteJoin({
    locationPathname: location.pathname,
    locationSearch: location.search,
    navigate,
    confirmDialog: confirmInviteDialog,
    notifyApiError,
    notifyInfo,
    onJoined: handleInviteJoined,
  });

  const buildChatListReturnPath = useCallback(() => {
    const params = new URLSearchParams(location.search || '');
    params.delete('conversation');
    params.delete('message');
    params.delete('task_layout');
    const search = params.toString();
    return `${location.pathname}${search ? `?${search}` : ''}`;
  }, [location.pathname, location.search]);

  const openTaskDiscussionFromChat = useCallback((taskId, {
    messageId = '',
    replace = false,
  } = {}) => {
    const normalizedTaskId = String(taskId || '').trim();
    if (!normalizedTaskId) return;
    navigate(buildTaskDetailPath(normalizedTaskId, {
      view: 'discussion',
      message: messageId,
      taskDiscussionEnabled: true,
    }), {
      replace,
      state: {
        taskReturnTo: buildChatListReturnPath(),
        taskReturnLabel: 'Назад в чат',
      },
    });
  }, [buildChatListReturnPath, navigate]);

  const openConversationFromSidebar = useCallback((conversationId) => {
    const normalizedConversationId = String(conversationId || '').trim();
    const conversation = (conversationsRef.current || []).find(
      (item) => String(item?.id || '').trim() === normalizedConversationId,
    );
    const taskId = getTaskConversationTaskId(conversation);
    if (taskId) {
      openTaskDiscussionFromChat(taskId);
      return;
    }
    openConversation(normalizedConversationId);
  }, [conversationsRef, openConversation, openTaskDiscussionFromChat]);

  useEffect(() => {
    if (embedded || !location.pathname.startsWith('/chat') || !requestedConversationId) return;
    const taskId = getTaskConversationTaskId(activeConversation);
    if (!taskId) return;
    openTaskDiscussionFromChat(taskId, {
      messageId: requestedMessageId,
      replace: true,
    });
  }, [
    activeConversation,
    embedded,
    location.pathname,
    openTaskDiscussionFromChat,
    requestedConversationId,
    requestedMessageId,
  ]);

  const handleThreadBack = embedded && typeof onEmbeddedBack === 'function'
    ? onEmbeddedBack
    : openMobileInboxView;
  const handleThreadOpenTask = useCallback((taskId) => {
    const normalizedTaskId = String(taskId || embeddedTaskId || '').trim();
    if (
      embedded
      && normalizedTaskId === String(embeddedTaskId || '').trim()
      && typeof onEmbeddedBack === 'function'
    ) {
      onEmbeddedBack();
      return;
    }
    openTaskFromChat(normalizedTaskId);
  }, [embedded, embeddedTaskId, onEmbeddedBack, openTaskFromChat]);
  const navigateFromChat = useCallback((to, options = {}) => {
    const target = String(to || '');
    if (!target.startsWith('/tasks?task=')) {
      navigate(to, options);
      return;
    }
    const sourceMessageId = String(options.state?.taskSourceMessageId || '').trim();
    const conversationId = String(activeConversationIdRef.current || '').trim();
    let taskReturnTo = `${location.pathname}${location.search || ''}`;
    const fromMessage = Boolean(sourceMessageId && conversationId && !options.replace
      && (location.pathname === '/chat' || (location.pathname === '/tasks' && embeddedTaskId)));
    if (fromMessage) {
      // Annotate the current entry, preserving the mobile inbox/thread history flags.
      const source = new URL(window.location.href);
      if (location.pathname === '/chat') source.searchParams.set('conversation', conversationId);
      source.searchParams.set('message', sourceMessageId);
      window.history.replaceState(window.history.state, '', source);
      taskReturnTo = `${location.pathname}${source.search}${source.hash}`;
    }
    navigate(to, {
      ...options,
      state: {
        ...(options.state || {}),
        taskReturnTo,
        taskReturnViaHistory: fromMessage,
        taskReturnLabel: embedded ? 'Назад к обсуждению' : 'Назад в чат',
      },
    });
  }, [activeConversationIdRef, embedded, embeddedTaskId, location.pathname, location.search, navigate]);

  useChatComposePrefillBootstrap({
    focusComposer,
    loadConversations,
    locationSearch: location.search,
    navigate,
    notifyApiError,
    openConversation,
    resetSidebarSearch,
    shareComposeDraftRef,
  });

  const { shareTask: shareTaskFromHook } = useChatTaskSharing({
    activeConversationId,
    applyOutgoingThreadMessage,
    cancelPendingInitialAnchor,
    logChatDebug,
    notifyApiError,
    replyMessage,
    resetShareDialog,
    setReplyMessage,
    setSharingTaskId,
  });

  const composer = useChatPageComposerStack({
    activeConversation,
    activeConversationId,
    activeConversationIdRef,
    applyOutgoingThreadMessage,
    ensureLatestThreadWindow,
    buildReplyPreview,
    cancelPendingInitialAnchor,
    composerRef,
    createOptimisticFileMessage,
    createOptimisticStickerMessage,
    createOptimisticTextMessage,
    draftWriteTimeoutRef,
    editingMessage,
    editDraftSnapshotRef,
    failedThreadMessagesRef,
    fileInputRef,
    flushDraftToStorage: core.flushDraftToStorage,
    focusComposer,
    isMobile,
    latestDraftStorageKeyRef,
    latestMessageTextRef,
    logChatDebug,
    mediaFileInputRef,
    mergeMessageIntoThread,
    messageText,
    messages: activeThreadMessages,
    messagesHasNewer,
    notifyApiError,
    notifyWarning,
    patchThreadMessage,
    removeThreadMessage,
    replyMessage,
    revokeObjectUrls,
    selectedMessageCount,
    setComposerMenuAnchor,
    setEditingMessage,
    setEmojiAnchorEl,
    setMessageText,
    setOptimisticAiQueuedStatus,
    setReplyMessage,
    setSocketStatus,
    setThreadMenuAnchor,
    socketStatus,
    socketStatusRef,
    syncComposerSelection,
    userId: user?.id,
    emojiAnchorEl,
    emojiPanelMode,
    setEmojiPanelMode,
  });

  const {
    applySelectedImageEdit,
    handleComposerSend,
    retryFailedMessage,
    discardFailedMessage,
    cancelVoiceRecording,
    changeSendMediaAsFiles,
    clearSelectedFiles,
    closeFileDialog,
    fileCaption,
    fileDialogOpen,
    fileDragActive,
    fileUploadProgress,
    handleComposerDragLeave,
    handleComposerDragOver,
    handleComposerDrop,
    handleComposerPaste,
    handleSelectFiles,
    openFilePicker,
    openMediaPicker,
    preparingFiles,
    removeSelectedFile,
    resetSelectedImageEdit,
    selectedFiles,
    selectedFilesSummary,
    selectedImageEdits,
    sendMediaAsFiles,
    sendFiles,
    sendingFiles,
    setFileCaption,
    startVoiceRecording,
    stopVoiceRecording,
    voiceRecording,
    voiceRecordingDuration,
    voiceRecordingLevelRef,
    emojiPickerOpen,
    handleCloseEmojiPicker,
    handleComposerFocusChange,
    handleEmojiHoverEnd,
    handleEmojiHoverStart,
    handleOpenComposerMenu,
    handleOpenEmojiPicker,
    handleOpenMenu,
    handleSendSticker,
    structuredDialog,
    openPollDialog,
    openContactDialog,
    sendLocationMessage,
    closeStructuredDialog,
    sendPollMessage,
    sendContactMessage,
    confirmLocationMessage,
    locationDraft,
    locationSending,
    clearEditingMessage,
    clearReplyMessage,
    handleComposerKeyDown,
  } = composer;

  const lockTaskPane = useContext(TaskDiscussionUploadContext);
  const uploadingInTask = inlineTask && (preparingFiles || sendingFiles);
  useLayoutEffect(() => {
    if (!lockTaskPane || !uploadingInTask) return undefined;
    lockTaskPane(true);
    return () => lockTaskPane(false);
  }, [lockTaskPane, uploadingInTask]);

  const messageActions = useChatMessageActionsController({
    activeConversationId,
    activeConversationIdRef,
    buildPinnedMessagePayload,
    conversationKind: activeConversation?.kind,
    viewerMemberRole: activeConversation?.viewer_member_role,
    conversations,
    editDraftSnapshotRef,
    ensureLatestThreadWindow,
    focusComposer,
    latestDraftStorageKeyRef,
    latestMessageTextRef,
    loadChatDialogsModule,
    loadConversations,
    mergeMessageIntoThread,
    messages,
    notifyApiError,
    notifyInfo,
    notifyWarning,
    openMediaViewer,
    openMessageReads,
    openTaskFromChat,
    openConversation,
    patchThreadMessage,
    applyPinnedMessages,
    persistPinnedMessage,
    pinnedMessageMutationRef,
    pinnedMessage,
    pinnedMessages,
    promoteConversationToTop,
    queueAutoScroll,
    selectedMessages,
    setComposerMenuAnchor,
    setEditingMessage,
    setMessageMenuAnchor,
    setMessageMenuMessage,
    setMessageText,
    setReplyMessage,
    setSelectedMessageIds,
    setThreadMenuAnchor,
    syncConversationPreview,
    upsertThreadMessages,
  });

  const {
    cancelAiAction,
    chatMailAttachmentOptions,
    clearSelectedMessages,
    closeForwardDialog,
    closeMessageMenu,
    confirmAiAction,
    editAiAction,
    forwardConversationQuery,
    forwardHookMessageFromMenu,
    forwardHookMessageToConversation,
    forwardMessages,
    forwardOpen,
    forwardTargets,
    forwardingConversationId,
    handleCopyMessage,
    handleCopyMessageLink,
    handleDeleteMessageFromMenu,
    handleEditFromMessageMenu,
    handleOpenAttachmentFromMessageMenu,
    handleOpenReadsFromMessageMenu,
    handleOpenTaskFromMessageMenu,
    handleReplyFromMessageMenu,
    handleReplyMessage,
    handleReportMessageFromMenu,
    handleSelectMessageFromMenu,
    handleTogglePinMessageFromMenu,
    mailActionEditor,
    openMessageMenu,
    selectedCopySelectedMessages,
    selectedDeleteSelectedMessages,
    selectedOpenForwardSelectedMessages,
    selectedReplyToSelectedMessage,
    setForwardConversationQuery,
    setMailActionEditor,
    startMessageSelection,
    submitMailActionEdit,
    toggleMessageSelection,
  } = messageActions;

  const messageChromeProps = useChatMessageChromeController({
    mailActionEditor,
    setMailActionEditor,
    chatMailAttachmentOptions,
    submitMailActionEdit,
  });

  // Emoji is rendered in the thread. Do not steal its focus with a loading dialog.
  const shouldRenderChatDialogs = computeShouldRenderChatDialogs({
    threadMenuAnchor,
    messageMenuAnchor,
    composerMenuAnchor,
    shareOpen,
    forwardOpen,
    fileDialogOpen,
    attachmentPreview,
    documentPreview,
    messageReadsOpen,
    searchOpen,
    structuredDialog,
    isMobile,
    infoOpen,
  });

  // Dismiss only the pending surface, also on Escape or a failed import.
  const closePendingDialog = () => {
    if (messageMenuAnchor) return closeMessageMenu();
    if (threadMenuAnchor) return setThreadMenuAnchor(null);
    if (composerMenuAnchor) return setComposerMenuAnchor(null);
    if (attachmentPreview) return closeAttachmentPreview();
    if (documentPreview) return closeDocumentPreview();
    if (fileDialogOpen) return closeFileDialog();
    if (structuredDialog) return closeStructuredDialog();
    if (messageReadsOpen) return setMessageReadsOpen(false);
    if (searchOpen) return closeSearchDialog();
    if (shareOpen) return resetShareDialog();
    if (forwardOpen) return closeForwardDialog();
    if (isMobile && infoOpen) closeMobileInfoView();
  };

  useChatPageRealtimeEffects({
    activeConversationId,
    activeConversation,
    activeConversationIdRef,
    activeThreadTransportState,
    activeAiStatus,
    canUseAiChat,
    conversationBootstrapComplete,
    degradedThreadRevalidateCountRef,
    lastConversationsLoadAtRef,
    lastForegroundRefreshAtRef,
    loadChatFolders: taskDiscussion ? null : core.loadChatFolders,
    loadConversations,
    loadMessages,
    loadMessagesRef,
    logChatDebug,
    logChatDebugRef,
    messagesLoadingRef,
    messagesRef,
    sidebarSearchActive,
    socketStatus,
    aiRunStartedAtByConversationRef,
    applyMessageReadDelta,
    conversationsLoadingRef,
    hasPendingInitialAnchorForConversation,
    latestActiveThreadSocketMessageRef,
    markConversationReadLiveRef,
    markSocketActivity,
    mergeMessageIntoThread,
    messagesHasNewerRef,
    onConversationRemoved: handleRemoteConversationRemoved,
    promoteConversationToTop,
    queueAutoScroll,
    setAiStatusByConversation,
    setMessages,
    setSocketStatus,
    setTypingUsers,
    setViewerLastReadAt,
    setViewerLastReadMessageId,
    skippedInitialSnapshotRefreshRef,
    skippedInitialSocketRefreshRef,
    socketStatusRef,
    syncConversationPreview,
    threadNearBottomRef,
    typingParticipantsTimeoutsRef,
    updatePresenceInCollections,
    upsertConversation,
    userId: user?.id,
  });

  useChatAutoScrollLayoutEffect({
    activeConversationId,
    activeConversationIdRef,
    applyPendingInitialAnchor,
    autoScrollMetaRef,
    autoScrollRef,
    cancelPendingInitialAnchor,
    isPhone,
    logChatDebug,
    messages: activeThreadMessages,
    pendingInitialAnchorRef,
    scheduleMobileKeyboardBottomSettle,
    schedulePendingInitialAnchorRetry,
    schedulePendingInitialAnchorSettle,
    scrollThreadBottomIntoView,
    scrollThreadToBottomInstant,
    setShowJumpToLatest,
    showJumpToLatestRef,
    threadNearBottomRef,
    threadScrollRef,
  });

  useChatMobileViewGuardEffects({
    activeConversation,
    activeConversationId,
    conversationBootstrapComplete,
    infoOpen,
    isMobile,
    messagesLoading: activeThreadMessagesLoading,
    mobileView,
    resolvedMobileView,
    setInfoOpen,
    setMobileView,
  });

  const handleCloseDesktopThreadOnEscape = useCallback(() => {
    closeAllPanels();
    setActiveConversationId('');
  }, [closeAllPanels, setActiveConversationId]);

  const handleClosePanelsOnEscape = useCallback(() => {
    if (infoOpen) {
      closeMobileInfoView();
      return;
    }
    closeAllPanels();
  }, [closeAllPanels, closeMobileInfoView, infoOpen]);

  useChatEscapeClose({
    isMobile,
    mobileThreadOpen: resolvedMobileView === 'thread',
    hasActiveConversation: Boolean(String(activeConversationId || '').trim()),
    emojiPickerOpen,
    hasSelectedMessages: selectedMessageCount > 0,
    searchOpen,
    contextPanelOpen: showContextPanel,
    taskPanelOpen: showTaskPanel,
    infoOpen,
    onCloseEmoji: handleCloseEmojiPicker,
    onClearSelection: clearSelectedMessages,
    onCloseSearch: closeSearchDialog,
    onClosePanels: handleClosePanelsOnEscape,
    onCloseMobileThread: handleThreadBack,
    onCloseDesktopThread: handleCloseDesktopThreadOnEscape,
  });

  const showOlderHistoryControl = useMemo(
    () => shouldShowOlderHistoryControl({
      messagesHasMore,
      messageCount: activeThreadMessages.length,
      olderHistoryUnavailable,
    }),
    [activeThreadMessages.length, messagesHasMore, olderHistoryUnavailable],
  );

  const mobileScreenVariants = useMemo(
    () => buildChatMobileScreenVariants({ motionDisabled: mobileMotionDisabled }),
    [mobileMotionDisabled],
  );

  const skipRowEnterAnimation = isMobile && mobileTransitionDirection === -1;

  // Д2-9: единый bag потока «карандаш» — сайдбар подменяет список чатов
  // потоком «Новое сообщение» / «Создать группу» (правая колонка не трогается).
  const composeFlowBag = useMemo(() => ({
    mode: composeFlow,
    step: groupStep,
    onStepChange: setGroupStep,
    query: groupSearch,
    onQueryChange: setGroupSearch,
    users: groupUsers,
    usersLoading: groupUsersLoading,
    selectedUsers: groupSelectedUsers,
    onAddMember: addGroupMember,
    onRemoveMember: removeGroupMember,
    maxMembers: groupMaxMembers,
    title: groupTitle,
    onTitleChange: setGroupTitle,
    creating: creatingConversation,
    createDisabled: groupCreateDisabled,
    onCreate: createGroup,
    onClose: closeComposeFlow,
    onOpenDirect: openDirectFlow,
    onOpenGroup: openGroupDialog,
    conversations,
  }), [
    addGroupMember,
    closeComposeFlow,
    composeFlow,
    conversations,
    createGroup,
    creatingConversation,
    groupCreateDisabled,
    groupMaxMembers,
    groupSearch,
    groupSelectedUsers,
    groupStep,
    groupTitle,
    groupUsers,
    groupUsersLoading,
    openDirectFlow,
    openGroupDialog,
    removeGroupMember,
    setGroupSearch,
    setGroupStep,
    setGroupTitle,
  ]);

  // Both pane builders and the deferred dialogs consume the same flat source.
  const pageLayoutCtx = useMemo(
      () => ({
        theme, ui, isMobile, isPhone, mobileMotionDisabled,
        health, user, unreadTotal, sidebarQuery, setSidebarQuery, sidebarSearchActive, searchingSidebar,
        searchPeople, searchChats, searchResultEmpty, openingPeerId, handleOpenPeer, activeConversationId,
        openConversation: openConversationFromSidebar, prefetchThreadBootstrap, conversationsLoading, filteredConversations, openGroupDialog,
        compose: composeFlowBag,
        sidebarScrollRef, handleSidebarScroll, conversationFilter, handleActiveFolderChange: core.handleActiveFolderChange, customFolders, conversationFilterCounts,
        conversationIdsByFolder, handleOpenFolderManager, handleOpenArchiveFolder, handleToggleConversationInFolder,
        draftsByConversation, updateConversationSettings, requestDeleteConversation, requestLeaveConversation,
        conversationActionPendingId, aiBots, aiBotsLoading, aiBotsError, canUseAiChat, handleOpenAiBot,
        handleCreateAiBotConversation, handleCreateAiConversation,
        renameAiConversation,
        openingAiBotId, skipRowEnterAnimation, activeConversation, navigate: navigateFromChat, threadWallpaperSx,
        messages: activeThreadMessages, messagesLoading: activeThreadMessagesLoading,
        threadLoadError, retryThreadLoad, activeThreadPendingNewCount,
        retryFailedMessage, discardFailedMessage,
        effectiveLastReadMessageId, messagesHasNewer, showOlderHistoryControl, loadingOlder, prependScrollRestoreRef, loadOlderMessages,
        threadScrollRef, threadContentRef, handleThreadScroll, bottomRef, openMobileInboxView: handleThreadBack, handleOpenInfo,
        openTaskFromChat: handleThreadOpenTask, mobileBackLabel: embeddedBackLabel,
        openSearchDialog, handleOpenMenu, openMessageReads, openMediaViewer, handleReplyMessage,
        openMessageMenu, confirmAiAction, cancelAiAction, editAiAction, selectedVisibleMessageIds, selectedMessageCount,
        canCopySelectedMessages, canDeleteSelectedMessages, toggleMessageSelection, startMessageSelection, clearSelectedMessages,
        selectedReplyToSelectedMessage, selectedCopySelectedMessages, selectedDeleteSelectedMessages, selectedOpenForwardSelectedMessages,
        handleOpenComposerMenu, composerRef, messageText, setMessageText, handleComposerKeyDown, syncComposerSelection,
        handleOpenEmojiPicker, handleCloseEmojiPicker, handleEmojiHoverStart, handleEmojiHoverEnd, handleComposerFocusChange, handleComposerSend, handleComposerPaste,
        handleComposerDrop, handleComposerDragOver, handleComposerDragLeave, mentionCandidates, searchMentionPeople,
        fileDragActive, showJumpToLatest, jumpToLatest, replyMessage, clearReplyMessage, editingMessage,
        clearEditingMessage, aiTypingStatus, activeAiStatus, activeAiBot, stopActiveAiRun, retryActiveAiRun, pinnedMessage, pinnedMessages, handleOpenPinnedMessage,
        handleUnpinPinnedMessage, highlightedMessageId, conversationMetaSubtitle, aiAwareTypingLine,
        renderDesktopRightPanel, selectedFiles, fileCaption, openFilePicker, clearSelectedFiles, preparingFiles,
        sendingFiles, fileUploadProgress, selectedFilesSummary, getReadTargetRef, handleToggleReaction, scrollToMessage,
        handlePollVote, handlePollClose,
        emojiPickerOpen, emojiPanelMode, insertEmojiAtSelection, handleSendSticker, voiceRecording, voiceRecordingDuration,
        voiceRecordingLevelRef, startVoiceRecording, stopVoiceRecording, cancelVoiceRecording, bindPinnedScroll,
        showTaskPanel, showContextPanel, taskPanelTaskId, closeTaskPanel, openTaskInTasks, handleTaskPanelUpdated,
        setContextPanelOpen, openShareDialog, handleAddGroupMembers, handleRemoveGroupMember, handleUpdateGroupMemberRole, handleSetGroupMemberRestriction,
        handleTransferGroupOwnership, handleLeaveGroup, handleUpdateGroupProfile, handleUploadGroupAvatar, handleRemoveGroupAvatar, settingsUpdating, socketStatus,
        currentUser: user, threadMenuAnchor, setThreadMenuAnchor, infoOpen,
        messageMenuAnchor, messageMenuMessage, closeMessageMenu, handleReplyFromMessageMenu, handleCopyMessage,
        handleTogglePinMessageFromMenu, handleCopyMessageLink, forwardHookMessageFromMenu, handleReportMessageFromMenu,
        handleDeleteMessageFromMenu, handleEditFromMessageMenu, handleSelectMessageFromMenu,
        handleOpenReadsFromMessageMenu, handleOpenAttachmentFromMessageMenu, handleOpenTaskFromMessageMenu,
        composerMenuAnchor, setComposerMenuAnchor, openMediaPicker, emojiAnchorEl, mediaFileInputRef,
        handleSelectFiles, fileDialogOpen, closeFileDialog, setFileCaption, sendMediaAsFiles, changeSendMediaAsFiles,
        sendFiles, removeSelectedFile, selectedImageEdits, applySelectedImageEdit, resetSelectedImageEdit,
        structuredDialog, openPollDialog, openContactDialog, sendLocationMessage, closeStructuredDialog,
        sendPollMessage, sendContactMessage, confirmLocationMessage, locationDraft, locationSending,
        shareOpen, resetShareDialog, taskSearch, setTaskSearch, shareableTasks, shareableLoading,
        sharingTaskId, shareTaskFromHook, forwardOpen, closeForwardDialog, forwardMessages, forwardConversationQuery,
        setForwardConversationQuery, forwardTargets, forwardingConversationId, forwardHookMessageToConversation,
        attachmentPreview, closeAttachmentPreview, documentPreview, closeDocumentPreview,
        handleDownloadDocumentPreview, handleDownloadDocumentPreviewPdf, messageReadsOpen, setMessageReadsOpen,
        messageReadsMessage, messageReadsLoading, messageReadsItems, closeMobileInfoView,
        requestConversationRemoval, searchOpen, closeSearchDialog, messageSearch, setMessageSearch,
        messageSearchFilters, setMessageSearchFilters,
        messageSearchResults, messageSearchLoading, messageSearchHasMore, loadMoreSearchResults, openSearchResult,
      }),
      [
        theme, ui, isMobile, isPhone, mobileMotionDisabled,
        health, user, unreadTotal, sidebarQuery, setSidebarQuery, sidebarSearchActive, searchingSidebar,
        searchPeople, searchChats, searchResultEmpty, openingPeerId, handleOpenPeer, activeConversationId,
        openConversationFromSidebar, prefetchThreadBootstrap, conversationsLoading, filteredConversations, openGroupDialog,
        composeFlowBag,
        sidebarScrollRef, handleSidebarScroll, conversationFilter, core.handleActiveFolderChange, customFolders, conversationFilterCounts,
        conversationIdsByFolder, handleOpenFolderManager, handleOpenArchiveFolder, handleToggleConversationInFolder,
        draftsByConversation, updateConversationSettings, requestDeleteConversation, requestLeaveConversation,
        conversationActionPendingId, aiBots, aiBotsLoading, aiBotsError, canUseAiChat, handleOpenAiBot,
        handleCreateAiBotConversation, handleCreateAiConversation,
        renameAiConversation,
        openingAiBotId, skipRowEnterAnimation, activeConversation, navigateFromChat, threadWallpaperSx,
        activeThreadMessages, activeThreadMessagesLoading,
        threadLoadError, retryThreadLoad, activeThreadPendingNewCount,
        retryFailedMessage, discardFailedMessage,
        effectiveLastReadMessageId, messagesHasNewer, showOlderHistoryControl, loadingOlder, prependScrollRestoreRef, loadOlderMessages,
        threadScrollRef, threadContentRef, handleThreadScroll, bottomRef, handleThreadBack, handleOpenInfo,
        handleThreadOpenTask, embeddedBackLabel,
        openSearchDialog, handleOpenMenu, openMessageReads, openMediaViewer, handleReplyMessage,
        openMessageMenu, confirmAiAction, cancelAiAction, editAiAction, selectedVisibleMessageIds, selectedMessageCount,
        canCopySelectedMessages, canDeleteSelectedMessages, toggleMessageSelection, startMessageSelection, clearSelectedMessages,
        selectedReplyToSelectedMessage, selectedCopySelectedMessages, selectedDeleteSelectedMessages, selectedOpenForwardSelectedMessages,
        handleOpenComposerMenu, composerRef, messageText, setMessageText, handleComposerKeyDown, syncComposerSelection,
        handleOpenEmojiPicker, handleCloseEmojiPicker, handleEmojiHoverStart, handleEmojiHoverEnd, handleComposerFocusChange, handleComposerSend, handleComposerPaste,
        handleComposerDrop, handleComposerDragOver, handleComposerDragLeave, mentionCandidates, searchMentionPeople,
        fileDragActive, showJumpToLatest, jumpToLatest, replyMessage, clearReplyMessage, editingMessage,
        clearEditingMessage, aiTypingStatus, activeAiStatus, activeAiBot, stopActiveAiRun, retryActiveAiRun, pinnedMessage, pinnedMessages, handleOpenPinnedMessage,
        handleUnpinPinnedMessage, highlightedMessageId, conversationMetaSubtitle, aiAwareTypingLine,
        renderDesktopRightPanel, selectedFiles, fileCaption, openFilePicker, clearSelectedFiles, preparingFiles,
        sendingFiles, fileUploadProgress, selectedFilesSummary, getReadTargetRef, handleToggleReaction, scrollToMessage,
        handlePollVote, handlePollClose,
        emojiPickerOpen, emojiPanelMode, insertEmojiAtSelection, handleSendSticker, voiceRecording, voiceRecordingDuration,
        voiceRecordingLevelRef, startVoiceRecording, stopVoiceRecording, cancelVoiceRecording, bindPinnedScroll,
        showTaskPanel, showContextPanel, taskPanelTaskId, closeTaskPanel, openTaskInTasks, handleTaskPanelUpdated,
        setContextPanelOpen, openShareDialog, handleAddGroupMembers, handleRemoveGroupMember, handleUpdateGroupMemberRole, handleSetGroupMemberRestriction,
        handleTransferGroupOwnership, handleLeaveGroup, handleUpdateGroupProfile, handleUploadGroupAvatar, handleRemoveGroupAvatar, settingsUpdating, socketStatus,
        threadMenuAnchor, setThreadMenuAnchor, infoOpen,
        messageMenuAnchor, messageMenuMessage, closeMessageMenu, handleReplyFromMessageMenu, handleCopyMessage,
        handleTogglePinMessageFromMenu, handleCopyMessageLink, forwardHookMessageFromMenu, handleReportMessageFromMenu,
        handleDeleteMessageFromMenu, handleEditFromMessageMenu, handleSelectMessageFromMenu,
        handleOpenReadsFromMessageMenu, handleOpenAttachmentFromMessageMenu, handleOpenTaskFromMessageMenu,
        composerMenuAnchor, setComposerMenuAnchor, openMediaPicker, emojiAnchorEl, mediaFileInputRef,
        handleSelectFiles, fileDialogOpen, closeFileDialog, setFileCaption, sendMediaAsFiles, changeSendMediaAsFiles,
        sendFiles, removeSelectedFile, selectedImageEdits, applySelectedImageEdit, resetSelectedImageEdit,
        structuredDialog, openPollDialog, openContactDialog, sendLocationMessage, closeStructuredDialog,
        sendPollMessage, sendContactMessage, confirmLocationMessage, locationDraft, locationSending,
        shareOpen, resetShareDialog, taskSearch, setTaskSearch, shareableTasks, shareableLoading,
        sharingTaskId, shareTaskFromHook, forwardOpen, closeForwardDialog, forwardMessages, forwardConversationQuery,
        setForwardConversationQuery, forwardTargets, forwardingConversationId, forwardHookMessageToConversation,
        attachmentPreview, closeAttachmentPreview, documentPreview, closeDocumentPreview,
        handleDownloadDocumentPreview, handleDownloadDocumentPreviewPdf, messageReadsOpen, setMessageReadsOpen,
        messageReadsMessage, messageReadsLoading, messageReadsItems, closeMobileInfoView,
        requestConversationRemoval, searchOpen, closeSearchDialog, messageSearch, setMessageSearch,
        messageSearchFilters, setMessageSearchFilters,
        messageSearchResults, messageSearchLoading, messageSearchHasMore, loadMoreSearchResults, openSearchResult,
      ],
  );

  const {
    sidebarPane,
    threadPane,
    desktopRightPanelContent,
    chatPageDialogsLayerProps,
  } = useChatPageLayoutInputs(
    pageLayoutCtx,
    embedded && embeddedAssistant ? embeddedConversationId : '',
    !embedded && requestedConversationId ? requestedMessageId : '',
  );
  const showDirectProfileDialog = !embedded && showContextPanel && !showTaskPanel && activeConversation?.kind === 'direct';
  const showSidebarSearch = !isMobile && !embedded && searchOpen && Boolean(activeConversation)
    && activeConversation?.kind !== 'ai' && !(taskSplitLayout && showTaskPanel);

  return (
    <ChatShellLayout
      embedded={embedded}
      headerMode={isPhone ? 'hidden' : 'default'}
      pageTitle={
        String(activeConversation?.kind || '').trim() === 'ai'
          ? HUB_ASSISTANT_TITLE
          : String(activeConversation?.kind || '').trim() === 'task'
            ? 'Задачи'
            : 'Чаты'
      }
      mobileBottomNavMode={resolveChatMobileBottomNavMode(isMobile, pageState.mobileBottomNavHidden)}
      mobileBottomNavTransitionMs={CHAT_MOBILE_SCREEN_TRANSITION_MS}
      pageShellSx={{
        bgcolor: isPhone ? ui.threadBg : ui.pageBg,
        gap: 0,
        // Д1: чат занимает всю высоту области контента; внешние отступы убраны
        // в MainLayout (px/pt/pb = 0 на маршруте чата).
        height: '100%',
        flex: 1,
        minHeight: 0,
        overflow: 'hidden',
        overscrollBehaviorY: 'none',
      }}
    >
      <Stack spacing={0} sx={{ flex: 1, minHeight: 0 }}>
        <ChatPageMessageChrome
          isPhone={isPhone}
          fileInputRef={fileInputRef}
          mediaFileInputRef={mediaFileInputRef}
          onSelectFiles={handleSelectFiles}
          sandboxScope={activeConversationId && activeConversation?.kind === 'ai' && activeAiBot?.surface === 'sandbox' ? `${user?.id}:${activeConversationId}` : ''}
          filesBusy={preparingFiles || sendingFiles}
          healthError={healthError}
          activeAiLiveDataNotice={activeAiLiveDataNotice}
          {...messageChromeProps}
        />

        <ChatPageDesktopLayout
          isMobile={isMobile}
          isPhone={isPhone}
          ui={ui}
          theme={theme}
          sidebarPane={embedded ? null : showSidebarSearch ? (
            <ChatMessageSearchSidebar
              key={activeConversation.id}
              conversation={activeConversation}
              ui={ui}
              query={messageSearch}
              filters={messageSearchFilters}
              results={messageSearchResults}
              total={messageSearchTotal}
              loading={messageSearchLoading}
              hasMore={messageSearchHasMore}
              onQuery={setMessageSearch}
              onFilters={setMessageSearchFilters}
              onResult={(message) => openSearchResult(message, { keepOpen: true })}
              onLoadMore={loadMoreSearchResults}
              onClose={closeSearchDialog}
            />
          ) : sidebarPane}
          sidebarSearchOpen={showSidebarSearch}
          threadPane={threadPane}
          desktopRightPanelContent={embedded || showDirectProfileDialog ? null : desktopRightPanelContent}
          desktopRightPanelWidth={desktopRightPanelWidth}
          onDesktopRightPanelWidthChange={handleDesktopRightPanelWidthChange}
          gridTemplateColumns={embedded && !isMobile ? 'minmax(0, 1fr)' : undefined}
          taskSplitLayout={taskSplitLayout}
          renderDesktopRightPanel={!embedded && !showDirectProfileDialog && renderDesktopRightPanel}
          renderPersistentRightPanel={!embedded && !showDirectProfileDialog && renderPersistentRightPanel}
          showTaskPanel={embedded ? false : showTaskPanel}
          closeTaskPanel={closeTaskPanel}
          onCloseContextPanel={() => setContextPanelOpen(false)}
          contextPanelEnterDuration={contextPanelEnterDuration}
          contextPanelExitDuration={contextPanelExitDuration}
          resolvedMobileView={embedded ? 'thread' : resolvedMobileView}
          mobileTransitionDirection={mobileTransitionDirection}
          mobileMotionDisabled={mobileMotionDisabled}
          mobileScreenVariants={mobileScreenVariants}
          mobileScreenTransition={mobileScreenTransition}
          handleMobileThreadScreenAnimationComplete={handleMobileThreadScreenAnimationComplete}
        />

        {showDirectProfileDialog ? desktopRightPanelContent : null}
        <ChatPageDialogsLayer
          open={shouldRenderChatDialogs}
          {...chatPageDialogsLayerProps}
          onOpenDesktopHistory={embedded && embeddedAssistant && activeConversationId
            && activeConversationId === embeddedConversationId && activeAiBot?.slug === 'corp-assistant'
            && !composer.preparingFiles && !composer.sendingFiles && !composer.selectedFiles.length
            && !editingMessage && onOpenDesktopHistory
            ? () => onOpenDesktopHistory((file) => {
              if (activeConversationIdRef.current === embeddedConversationId) return composer.queueSelectedFiles([file]);
              return false;
            })
            : undefined}
          searchOpen={searchOpen && !showSidebarSearch}
          onCreateMessageTask={canCreateMessageTask ? (message) => setTaskSource({
            conversationId: String(activeConversationId),
            messageId: String(message.id),
            userId: userCacheId,
          }) : undefined}
        />
        {/* Вне ленивого ChatDialogs: тот размонтируется, как только закрывается меню сообщения. */}
        <ChatReportMessageHost conversation={activeConversation} />
        {canCreateMessageTask && taskSource && taskSource.userId === userCacheId && taskSource.conversationId === String(activeConversationId) ? (
          <ChatMessageTaskDialog
            source={taskSource}
            onClose={() => setTaskSource(null)}
            onSource={() => {
              setTaskSource(null);
              scrollToMessage(taskSource.messageId);
            }}
            onOpenTask={(id) => {
              setTaskSource(null);
              navigateFromChat(buildTaskDetailPath(id), {
                state: { taskSourceMessageId: taskSource.messageId },
              });
            }}
            onShare={pageState.hasPermission?.('chat.write') ? shareTaskFromHook : undefined}
          />
        ) : null}

        <ChatPageConversationActionDialog
          open={Boolean(conversationActionTarget)}
          isLeave={conversationActionIsLeave}
          title={conversationActionTitle}
          conversation={conversationActionConversation}
          conversationId={conversationActionId}
          pending={Boolean(conversationActionPendingId)}
          onClose={() => closeConversationAction()}
          onConfirm={confirmConversationAction}
        />

        <ChatPageFolderDialogsSection
          open={folderManagerOpen}
          createMode={folderManagerCreateMode}
          folders={customFolders}
          conversations={conversations}
          conversationIdsByFolder={conversationIdsByFolder}
          saving={folderSaving || foldersLoading}
          onClose={() => {
            setFolderManagerOpen(false);
            setFolderManagerCreateMode(false);
          }}
          onCreateFolder={handleCreateChatFolder}
          onRenameFolder={handleRenameChatFolder}
          onDeleteFolder={handleDeleteChatFolder}
          onReorderFolder={handleReorderChatFolder}
          onRemoveConversationFromFolder={handleRemoveConversationFromFolder}
        />
      </Stack>
    </ChatShellLayout>
  );
}
