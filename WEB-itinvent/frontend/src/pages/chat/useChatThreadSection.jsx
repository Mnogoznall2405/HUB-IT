import { useEffect, useMemo, useState } from 'react';
// NOTE: keep this as a barrel import — a deep `@mui/material/Box` import becomes a
// separate Vite optimizeDeps entry whose esbuild code-split chunk omits the
// `init_createTheme()` call before `createTheme_default()` (esbuild 0.27.7 defect),
// crashing dev mode with "createTheme_default is not a function".
import { Box } from '@mui/material';

import ChatThread from '../../components/chat/ChatThread';
import ChatEmojiDock from '../../components/chat/ChatEmojiDock';
import { ChatEmojiUiContext } from '../../components/chat/ChatEmojiUiContext';
import useChatComposerTextBridge from '../../components/chat/useChatComposerTextBridge';
import ChatPageRightPanelContent from './ChatPageRightPanelContent';
import ChatActionInbox from './ChatActionInbox';
import { isAiConversation } from '../../components/chat/chatFolderUtils';
import buildChatPagePanesBags from './buildChatPagePanesBags';

export default function useChatThreadSection(ctx, assistantConversationId, requestedMessageId) {
  const { shell, thread, rightPanel } = buildChatPagePanesBags(ctx);
  const { theme, ui, isMobile, isPhone } = shell;
  // Keep-alive дока эмодзи: после первого открытия панель остаётся
  // смонтированной и скрывается стилем — повторное открытие не платит за
  // remount emoji-picker-react (~250 мс по замерам) и сохраняет скролл.
  const emojiDockOpen = Boolean(
    !isMobile && thread.emojiPickerOpen && thread.emojiPanelMode === 'pinned',
  );
  const [emojiDockEverOpened, setEmojiDockEverOpened] = useState(false);
  useEffect(() => {
    if (emojiDockOpen) setEmojiDockEverOpened(true);
  }, [emojiDockOpen]);
  const {
    activeConversation,
    navigate,
    threadWallpaperSx,
    messages,
    messagesLoading,
    threadLoadError,
    retryThreadLoad,
    activeThreadPendingNewCount,
    retryFailedMessage,
    discardFailedMessage,
    socketStatus,
    effectiveLastReadMessageId,
    messagesHasNewer,
    showOlderHistoryControl,
    loadingOlder,
    prependScrollRestoreRef,
    loadOlderMessages,
    threadScrollRef,
    threadContentRef,
    handleThreadScroll,
    bottomRef,
    openMobileInboxView,
    handleOpenInfo,
    openTaskFromChat,
    mobileBackLabel,
    openSearchDialog,
    handleOpenMenu,
    openMessageReads,
    openMediaViewer,
    handleReplyMessage,
    openMessageMenu,
    confirmAiAction,
    cancelAiAction,
    editAiAction,
    selectedVisibleMessageIds,
    selectedMessageCount,
    canCopySelectedMessages,
    canDeleteSelectedMessages,
    toggleMessageSelection,
    startMessageSelection,
    clearSelectedMessages,
    selectedReplyToSelectedMessage,
    selectedCopySelectedMessages,
    selectedDeleteSelectedMessages,
    selectedOpenForwardSelectedMessages,
    handleOpenComposerMenu,
    composerRef,
    messageText,
    setMessageText,
    handleComposerKeyDown,
    syncComposerSelection,
    handleOpenEmojiPicker,
    handleCloseEmojiPicker,
    handleEmojiHoverStart,
    handleEmojiHoverEnd,
    handleComposerFocusChange,
    handleComposerSend,
    handleComposerPaste,
    handleComposerDrop,
    handleComposerDragOver,
    handleComposerDragLeave,
    mentionCandidates,
    searchMentionPeople,
    fileDragActive,
    showJumpToLatest,
    jumpToLatest,
    replyMessage,
    clearReplyMessage,
    editingMessage,
    clearEditingMessage,
    aiTypingStatus,
    activeAiStatus,
    activeAiBot,
    stopActiveAiRun,
    retryActiveAiRun,
    pinnedMessage,
    pinnedMessages,
    handleOpenPinnedMessage,
    handleUnpinPinnedMessage,
    highlightedMessageId,
    conversationMetaSubtitle,
    aiAwareTypingLine,
    renderDesktopRightPanel,
    selectedFiles,
    fileDialogOpen,
    fileCaption,
    openFilePicker,
    clearSelectedFiles,
    preparingFiles,
    sendingFiles,
    fileUploadProgress,
    selectedFilesSummary,
    getReadTargetRef,
    handleToggleReaction,
    handlePollVote,
    scrollToMessage,
    emojiPickerOpen,
    emojiPanelMode,
    insertEmojiAtSelection,
    handleSendSticker,
    voiceRecording,
    voiceRecordingDuration,
    voiceRecordingLevelRef,
    startVoiceRecording,
    stopVoiceRecording,
    cancelVoiceRecording,
    bindPinnedScroll,
    activeConversationId,
  } = thread;
  const {
    showTaskPanel,
    showContextPanel,
    taskPanelTaskId,
    closeTaskPanel,
    openTaskInTasks,
    handleTaskPanelUpdated,
    setContextPanelOpen,
    openShareDialog,
    handleAddGroupMembers,
    handleRemoveGroupMember,
    handleUpdateGroupMemberRole,
    handleSetGroupMemberRestriction,
    handleTransferGroupOwnership,
    handleLeaveGroup,
    handleUpdateGroupProfile,
    handleUploadGroupAvatar,
    handleRemoveGroupAvatar,
    settingsUpdating,
    user,
    updateConversationSettings,
    activeAiBot: rightPanelActiveAiBot,
    handleCreateAiBotConversation,
    handleCreateAiConversation,
    openingAiBotId,
  } = rightPanel;

  const composerTextBridge = useChatComposerTextBridge({
    messageText,
    setMessageText,
    onComposerKeyDown: handleComposerKeyDown,
    onComposerSelectionSync: syncComposerSelection,
  });

  // Phase 2: emoji-состояние выносится в контекст — переключение панели
  // обновляет только консьюмеров (композер, поповер, док), а ChatThread
  // держит memo и не перерисовывает ленту сообщений.
  const emojiUiValue = useMemo(
    () => ({
      emojiPickerOpen: !isMobile && emojiPickerOpen,
      mobileEmojiPickerOpen: Boolean(isMobile && emojiPickerOpen),
      emojiPanelMode,
      onOpenEmojiPicker: handleOpenEmojiPicker,
      onCloseEmojiPicker: handleCloseEmojiPicker,
      onEmojiHoverStart: handleEmojiHoverStart,
      onEmojiHoverEnd: handleEmojiHoverEnd,
      onInsertEmoji: insertEmojiAtSelection,
      onSendSticker: handleSendSticker,
    }),
    [
      isMobile,
      emojiPickerOpen,
      emojiPanelMode,
      handleOpenEmojiPicker,
      handleCloseEmojiPicker,
      handleEmojiHoverStart,
      handleEmojiHoverEnd,
      insertEmojiAtSelection,
      handleSendSticker,
    ],
  );

  const threadPaneContent = useMemo(
    () => (
      <ChatThread
        theme={theme}
        ui={ui}
        isMobile={isMobile}
        compactMobile={isPhone}
        mobileInteractionsEnabled={isMobile}
        activeConversation={activeConversation}
        activeAiBot={activeAiBot}
        activeConversationId={activeConversationId}
        navigate={navigate}
        threadWallpaperSx={threadWallpaperSx}
        messages={messages}
        messagesLoading={messagesLoading}
        threadLoadError={threadLoadError}
        onRetryThreadLoad={retryThreadLoad}
        pendingNewCount={activeThreadPendingNewCount}
        onRetryFailedMessage={retryFailedMessage}
        onDiscardFailedMessage={discardFailedMessage}
        socketStatus={socketStatus}
        effectiveLastReadMessageId={effectiveLastReadMessageId}
        messagesHasNewer={messagesHasNewer}
        messagesHasMore={showOlderHistoryControl}
        loadingOlder={loadingOlder}
        prependScrollRestoreRef={prependScrollRestoreRef}
        onLoadOlder={loadOlderMessages}
        threadScrollRef={threadScrollRef}
        threadContentRef={threadContentRef}
        onThreadScroll={handleThreadScroll}
        bottomRef={bottomRef}
        onBack={openMobileInboxView}
        backLabel={mobileBackLabel}
        onOpenInfo={handleOpenInfo}
        onOpenTask={openTaskFromChat}
        onOpenSearch={openSearchDialog}
        onOpenMenu={handleOpenMenu}
        onOpenReads={openMessageReads}
        onOpenAttachmentPreview={openMediaViewer}
        onReplyMessage={handleReplyMessage}
        onOpenMessageMenu={openMessageMenu}
        onConfirmAction={confirmAiAction}
        onCancelAction={cancelAiAction}
        onEditAction={editAiAction}
        selectedMessageIds={selectedVisibleMessageIds}
        selectedMessageCount={selectedMessageCount}
        canReplySelectedMessage={selectedMessageCount === 1}
        canCopySelectedMessages={canCopySelectedMessages}
        canDeleteSelectedMessages={canDeleteSelectedMessages}
        onToggleMessageSelection={toggleMessageSelection}
        onStartMessageSelection={startMessageSelection}
        onClearMessageSelection={clearSelectedMessages}
        onReplySelectedMessage={selectedReplyToSelectedMessage}
        onCopySelectedMessages={selectedCopySelectedMessages}
        onDeleteSelectedMessages={selectedDeleteSelectedMessages}
        onForwardSelectedMessages={selectedOpenForwardSelectedMessages}
        onOpenComposerMenu={handleOpenComposerMenu}
        composerRef={composerRef}
        composerTextBridge={composerTextBridge}
        onComposerFocusChange={handleComposerFocusChange}
        onSendMessage={handleComposerSend}
        onComposerPaste={handleComposerPaste}
        onComposerDrop={handleComposerDrop}
        onComposerDragOver={handleComposerDragOver}
        onComposerDragLeave={handleComposerDragLeave}
        mentionCandidates={mentionCandidates}
        onSearchMentionPeople={searchMentionPeople}
        isFileDragActive={fileDragActive}
        showJumpToLatest={showJumpToLatest}
        onJumpToLatest={jumpToLatest}
        replyMessage={replyMessage}
        onClearReply={clearReplyMessage}
        editingMessage={editingMessage}
        onClearEditing={clearEditingMessage}
        aiTypingStatus={aiTypingStatus}
        aiStatus={activeConversation?.kind === 'ai' ? activeAiStatus : null}
        onStopAiRun={stopActiveAiRun}
        onRetryAiRun={retryActiveAiRun}
        pinnedMessage={pinnedMessage}
        pinnedMessages={pinnedMessages}
        onOpenPinnedMessage={handleOpenPinnedMessage}
        onUnpinPinnedMessage={handleUnpinPinnedMessage}
        highlightedMessageId={highlightedMessageId}
        headerSubtitle={conversationMetaSubtitle}
        typingLine={aiAwareTypingLine}
        contextPanelOpen={renderDesktopRightPanel}
        selectedFiles={selectedFiles}
        fileDialogOpen={fileDialogOpen}
        fileCaption={fileCaption}
        onOpenFileDialog={openFilePicker}
        onClearSelectedFiles={clearSelectedFiles}
        preparingFiles={preparingFiles}
        sendingFiles={sendingFiles}
        fileUploadProgress={fileUploadProgress}
        selectedFilesSummary={selectedFilesSummary}
        getReadTargetRef={getReadTargetRef}
        onToggleReaction={handleToggleReaction}
        onPollVote={handlePollVote}
        onScrollToMessage={scrollToMessage}
        currentUserId={user?.id}
        currentUserProfile={user}
        onSendSticker={handleSendSticker}
        voiceRecording={voiceRecording}
        voiceRecordingDuration={voiceRecordingDuration}
        voiceRecordingLevelRef={voiceRecordingLevelRef}
        onStartVoiceRecording={startVoiceRecording}
        onStopVoiceRecording={stopVoiceRecording}
        onCancelVoiceRecording={cancelVoiceRecording}
        onBindPinnedScroll={bindPinnedScroll}
      />
    ),
    [
      activeAiStatus,
      stopActiveAiRun,
      retryActiveAiRun,
      activeConversation,
      activeAiBot,
      activeConversationId,
      aiAwareTypingLine,
      aiTypingStatus,
      bindPinnedScroll,
      bottomRef,
      cancelAiAction,
      cancelVoiceRecording,
      canCopySelectedMessages,
      canDeleteSelectedMessages,
      clearEditingMessage,
      clearReplyMessage,
      clearSelectedFiles,
      clearSelectedMessages,
      composerRef,
      composerTextBridge,
      confirmAiAction,
      conversationMetaSubtitle,
      editAiAction,
      effectiveLastReadMessageId,
      fileCaption,
      fileDialogOpen,
      fileDragActive,
      fileUploadProgress,
      getReadTargetRef,
      handleComposerDragLeave,
      handleComposerDragOver,
      handleComposerDrop,
      handleComposerFocusChange,
      handleComposerPaste,
      handleComposerSend,
      handleOpenComposerMenu,
      handleOpenInfo,
      handleOpenMenu,
      handleOpenPinnedMessage,
      handleReplyMessage,
      handleSendSticker,
      handleThreadScroll,
      handleToggleReaction,
      handlePollVote,
      handleUnpinPinnedMessage,
      highlightedMessageId,
      isMobile,
      isPhone,
      jumpToLatest,
      loadOlderMessages,
      loadingOlder,
      mentionCandidates,
      messages,
      messagesHasNewer,
      messagesLoading,
      threadLoadError,
      retryThreadLoad,
      activeThreadPendingNewCount,
      retryFailedMessage,
      discardFailedMessage,
      socketStatus,
      navigate,
      openMediaViewer,
      openMessageMenu,
      openMessageReads,
      openMobileInboxView,
      mobileBackLabel,
      openSearchDialog,
      openTaskFromChat,
      pinnedMessage,
      pinnedMessages,
      prependScrollRestoreRef,
      preparingFiles,
      replyMessage,
      renderDesktopRightPanel,
      scrollToMessage,
      searchMentionPeople,
      selectedCopySelectedMessages,
      selectedDeleteSelectedMessages,
      selectedFiles,
      selectedFilesSummary,
      selectedMessageCount,
      selectedOpenForwardSelectedMessages,
      selectedReplyToSelectedMessage,
      selectedVisibleMessageIds,
      sendingFiles,
      showJumpToLatest,
      showOlderHistoryControl,
      startMessageSelection,
      startVoiceRecording,
      stopVoiceRecording,
      theme,
      threadContentRef,
      threadScrollRef,
      threadWallpaperSx,
      toggleMessageSelection,
      ui,
      user,
      voiceRecording,
      voiceRecordingDuration,
      voiceRecordingLevelRef,
      editingMessage,
    ],
  );

  // Phase 2.1: Provider и док — вне мемо треда. При смене emoji-состояния
  // пересоздаются только Provider/Box/dock-элементы (3 узла); ChatThread
  // держит стабильную ссылку на элемент и reconciliation не заходит внутрь.
  const threadPane = (
    <ChatEmojiUiContext.Provider value={emojiUiValue}>
      <Box
        data-testid="chat-thread-pane-wrap"
        sx={{
          display: 'flex',
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          position: 'relative',
        }}
      >
        {threadPaneContent}
        {emojiDockEverOpened ? (
          <ChatEmojiDock
            hidden={!emojiDockOpen}
            theme={theme}
            ui={ui}
            currentUserId={user?.id}
            onInsertEmoji={insertEmojiAtSelection}
            onSendSticker={handleSendSticker}
            onClose={handleCloseEmojiPicker}
          />
        ) : null}
      </Box>
    </ChatEmojiUiContext.Provider>
  );

  const desktopRightPanelContent = useMemo(
    () => (
      <ChatPageRightPanelContent
        showTaskPanel={showTaskPanel}
        showContextPanel={showContextPanel}
        taskPanelTaskId={taskPanelTaskId}
        closeTaskPanel={closeTaskPanel}
        openTaskInTasks={openTaskInTasks}
        navigate={navigate}
        handleTaskPanelUpdated={handleTaskPanelUpdated}
        theme={theme}
        ui={ui}
        activeConversation={activeConversation}
        activeAiBot={rightPanelActiveAiBot || activeAiBot}
        activeAiStatus={activeAiStatus}
        conversationMetaSubtitle={conversationMetaSubtitle}
        socketStatus={socketStatus}
        user={user}
        messages={messages}
        onCloseContextPanel={() => setContextPanelOpen(false)}
        openSearchDialog={openSearchDialog}
        openShareDialog={openShareDialog}
        openFilePicker={openFilePicker}
        updateConversationSettings={updateConversationSettings}
        handleAddGroupMembers={handleAddGroupMembers}
        handleRemoveGroupMember={handleRemoveGroupMember}
        handleUpdateGroupMemberRole={handleUpdateGroupMemberRole}
        handleSetGroupMemberRestriction={handleSetGroupMemberRestriction}
        handleTransferGroupOwnership={handleTransferGroupOwnership}
        handleLeaveGroup={handleLeaveGroup}
        handleUpdateGroupProfile={handleUpdateGroupProfile}
        handleUploadGroupAvatar={handleUploadGroupAvatar}
        handleRemoveGroupAvatar={handleRemoveGroupAvatar}
        settingsUpdating={settingsUpdating}
        openMediaViewer={openMediaViewer}
        openTaskFromChat={openTaskFromChat}
        handleCreateAiBotConversation={handleCreateAiBotConversation}
        handleCreateAiConversation={handleCreateAiConversation}
        openingAiBotId={openingAiBotId}
      />
    ),
    [
      activeConversation,
      activeAiBot,
      activeAiStatus,
      conversationMetaSubtitle,
      closeTaskPanel,
      handleAddGroupMembers,
      handleCreateAiBotConversation,
      handleCreateAiConversation,
      handleLeaveGroup,
      handleRemoveGroupMember,
      handleTaskPanelUpdated,
      handleTransferGroupOwnership,
      handleUpdateGroupMemberRole,
      handleSetGroupMemberRestriction,
      handleUpdateGroupProfile,
      handleUploadGroupAvatar,
      handleRemoveGroupAvatar,
      messages,
      openingAiBotId,
      navigate,
      openFilePicker,
      openMediaViewer,
      openSearchDialog,
      openShareDialog,
      openTaskFromChat,
      openTaskInTasks,
      settingsUpdating,
      setContextPanelOpen,
      showContextPanel,
      showTaskPanel,
      socketStatus,
      taskPanelTaskId,
      theme,
      ui,
      updateConversationSettings,
      user,
      rightPanelActiveAiBot,
    ],
  );

  // Only the conversation resolved by /ai-agent can mount a composer. Ordinary
  // chat links, including links to older assistant sessions, show cards only.
  if (assistantConversationId && (activeConversationId !== assistantConversationId
    || (activeConversation && (activeConversation.id !== assistantConversationId || !isAiConversation(activeConversation))))) {
    return { threadPane: <Box role="alert">Не удалось открыть беседу ассистента.</Box>, desktopRightPanelContent: null };
  }
  if (!assistantConversationId && isAiConversation(activeConversation)) {
    return {
      threadPane: <ChatActionInbox key={activeConversationId} shell={shell} thread={thread} requestedMessageId={requestedMessageId} />,
      desktopRightPanelContent: null,
    };
  }
  return {
    threadPane,
    desktopRightPanelContent,
  };
}
