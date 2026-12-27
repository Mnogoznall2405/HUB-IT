import React from 'react';
import { router } from 'expo-router';
import { createDirectConversation } from '../../api/chatApi';
import { showNativeToast } from '../../components/nativeToast';
import { Alert } from 'react-native';
import type { ChatAttachment, ChatConversationSummary, ChatMessage } from '../../api/types';
import type { ChatMenuAnchor } from '../../chat/chatMessageMenuLayout';
import { isAiConversation, resolveAiBotForConversation } from '../../chat/chatAiWorkspace';
import { mediaItemFromConversationAttachment, type ChatMediaItem } from '../../chat/chatMedia';
import { groupFilesBlockReason } from '../../chat/chatModels';
import { resolveChatMessageIsOwn } from '../../chat/chatState';
import { getNativeChatQueueState } from '../../chat/nativeChatOutbox';
import { MessageActionsSheet } from '../../components/chat/MessageActionsSheet';
import { ChatAttachmentActionsSheet } from '../../components/chat/ChatAttachmentActionsSheet';
import { ChatSaveToMyFilesSheet } from '../../components/chat/ChatSaveToMyFilesSheet';
import { ChatAttachmentPanel } from '../../components/chat/ChatAttachmentPanel';
import { ChatPollCreateSheet } from '../../components/chat/ChatPollCreateSheet';
import { ChatAttachmentDraftSheet } from '../../components/chat/ChatAttachmentDraftSheet';
import { ForwardMessageSheet } from '../../components/chat/ForwardMessageSheet';
import { ChatMediaViewer } from '../../components/chat/ChatMediaViewer';
import { ChatConversationInfoSheet } from '../../components/chat/ChatConversationInfoSheet';
import { ChatParticipantProfileSheet } from '../../components/chat/ChatParticipantProfileSheet';
import { ChatMemberPickerSheet, ChatRenameSheet } from '../../components/chat/ChatGroupEditSheets';
import { ChatTaskShareSheet } from '../../components/chat/ChatTaskShareSheet';
import { ChatEmojiPickerSheet } from '../../components/chat/ChatEmojiPickerSheet';
import { ChatImageEditorSheet } from '../../components/chat/ChatImageEditorSheet';
import { confirmChatAction } from '../../components/chat/ChatConfirmDialog';
import type { ChatAiBot } from '../../api/types';
import type { useThreadSheets } from './useThreadSheets';
import type { useThreadComposerState } from './useThreadComposerState';
import type { useThreadForward } from './useThreadForward';
import type { useThreadAttachments } from './useThreadAttachments';
import type { useThreadMessageActions } from './useThreadMessageActions';
import type { useThreadSend } from './useThreadSend';
import type { useThreadSelection } from './useThreadSelection';
import type { NativePickedFile } from '../../files/nativeFilePicker';

type Sheets = ReturnType<typeof useThreadSheets>;
type Composer = ReturnType<typeof useThreadComposerState>;
type Forward = ReturnType<typeof useThreadForward>;
type Attachments = ReturnType<typeof useThreadAttachments>;
type MessageActions = ReturnType<typeof useThreadMessageActions>;
type Send = ReturnType<typeof useThreadSend>;
type Selection = ReturnType<typeof useThreadSelection>;

/** All thread overlay sheets rendered above the message list — pure view that
 * binds the extracted hook results to the existing sheet components. */
export function ChatThreadOverlays({
  attachmentMentions,
  attachmentContext,
  conversationId,
  conversation,
  title,
  userId,
  aiBots,
  actionMessage,
  onReads,
  onSearch,
  offline,
  canEmail,
  actionAnchor,
  setActionMessage,
  setActionAnchor,
  pinnedMessageId,
  viewerMediaItems,
  renderBubble,
  isCurrentSendScope,
  sheets,
  composer,
  forward,
  attachments,
  messageActions,
  send,
  selection,
}: {
  attachmentMentions?: React.ReactNode;
  attachmentContext?: React.ReactNode;
  conversationId: string;
  conversation: ChatConversationSummary | null;
  title: string;
  userId?: number;
  aiBots: ChatAiBot[];
  actionMessage: ChatMessage | null;
  onReads: (message: ChatMessage) => void;
  onSearch: () => void;
  offline: boolean;
  canEmail: boolean;
  actionAnchor: ChatMenuAnchor | null;
  setActionMessage: React.Dispatch<React.SetStateAction<ChatMessage | null>>;
  setActionAnchor: React.Dispatch<React.SetStateAction<ChatMenuAnchor | null>>;
  pinnedMessageId: string | null;
  viewerMediaItems: ChatMediaItem[];
  renderBubble?: (message: ChatMessage) => React.ReactNode;
  isCurrentSendScope: () => boolean;
  sheets: Sheets;
  composer: Composer;
  forward: Forward;
  attachments: Attachments;
  messageActions: MessageActions;
  send: Send;
  selection: Selection;
}) {
  const {
    infoVisible,
    setInfoVisible,
    profileMember,
    setProfileMember,
    conversationBusy,
    renameVisible,
    setRenameVisible,
    memberPickerVisible,
    setMemberPickerVisible,
    chatUsers,
    taskPickerVisible,
    setTaskPickerVisible,
    shareableTasks,
    taskPickerLoading,
    stickerPickerVisible,
    setStickerPickerVisible,
    stickerPacks,
    stickerPickerLoading,
    stickerImporting,
    recentStickerIds,
    emojiPickerVisible,
    setEmojiPickerVisible,
    pollCreateVisible,
    setPollCreateVisible,
    updateConversationSetting,
    renameGroup,
    resetAiContext,
    deleteAiConversation,
    openMemberPicker,
    addMembers,
    openPersonProfile,
    openMemberActions,
    requestLeaveGroup,
    loadShareableTasks,
    openTaskPicker,
    shareTask,
    openStickerPicker,
    importStickerPack,
    removeStickerPack,
    sendSticker,
  } = sheets;
  const {
    text,
    setText,
    composerBusy,
    setComposerBusy,
    attachmentPickerVisible,
    setAttachmentPickerVisible,
    attachmentDraftFiles,
    setAttachmentDraftFiles,
    attachmentDraftError,
    setAttachmentDraftError,
    imageEditorFile,
    setImageEditorFile,
    startReply,
    startEdit,
  } = composer;
  const {
    forwardSource,
    forwardQueue,
    forwardConversations,
    forwarding,
    forwardProgress,
    forwardError,
    forwardInFlightRef,
    openForward,
    forwardToConversation,
    setForwardSource,
    setForwardQueue,
    setForwardProgress,
    setForwardError,
  } = forward;
  const {
    mediaViewer,
    setMediaViewer,
    attachmentActionTarget,
    setAttachmentActionTarget,
    saveToMyFilesTarget,
    setSaveToMyFilesTarget,
    requestSaveToMyFiles,
    runAttachmentAction,
    loadMoreMediaManifest,
    openMediaViewer,
    closeMediaViewer,
  } = attachments;
  const {
    copyMessageText,
    copyMessageLink,
    prepareReport,
    togglePinnedMessage,
  } = messageActions;
  const {
    toggleReaction,
    requestDelete,
    discardPendingMessage,
    retryPendingMessage,
    pickAndSendAttachment,
    sendAttachmentDraft,
    sendLocation,
    sendContact,
    sendPoll,
    sendPickedFiles,
    attachmentDraftClientMessageIdRef,
  } = send;
  const { openTask } = sheets;
  // An all-photo draft is edited and sent from the full-screen album editor.
  const [showMaterials, setShowMaterials] = React.useState(false);
  const directPending = React.useRef(false);
  const activeProfile = React.useRef(profileMember);
  React.useLayoutEffect(() => {
    activeProfile.current = profileMember;
    return () => { activeProfile.current = null; };
  }, [profileMember, userId, conversationId]);
  React.useEffect(() => { if (!infoVisible) setShowMaterials(false); }, [infoVisible]);
  const closeProfile = () => { setProfileMember(null); setInfoVisible(false); };
  const editorFileInDraft = Boolean(imageEditorFile && attachmentDraftFiles.includes(imageEditorFile));
  const albumDraft = editorFileInDraft
    && attachmentDraftFiles.every((item) => item.mimeType.startsWith('image/'));
  const { startSelection } = selection;
  // A group may forbid files for plain members; refuse before the picker instead of after the upload.
  const filesBlockReason = groupFilesBlockReason(conversation);
  const pickAttachment = (source: 'camera' | 'gallery' | 'document') => {
    if (filesBlockReason) {
      Alert.alert('Файлы недоступны', filesBlockReason);
      return;
    }
    void pickAndSendAttachment(source);
  };

  return (
    <>
      <MessageActionsSheet
        message={actionMessage}
        isOwn={Boolean(actionMessage && resolveChatMessageIsOwn(actionMessage, userId))}
        anchor={actionAnchor}
        onClose={() => {
          setActionMessage(null);
          setActionAnchor(null);
        }}
        onReply={startReply}
        onEdit={startEdit}
        onDelete={requestDelete}
        onForward={(message) => void openForward(message)}
        onReaction={(message, emoji) => void toggleReaction(message, emoji)}
        onCopyText={copyMessageText}
        onCopyLink={copyMessageLink}
        onPin={togglePinnedMessage}
        onReads={onReads}
        onOpenTask={(message) => {
          if (message.task_preview?.id) openTask(message.task_preview.id);
        }}
        onReport={prepareReport}
        onSelect={startSelection}
        onRetry={actionMessage
          && (actionMessage.local_status === 'failed' || actionMessage.local_status === 'cancelled')
          && !['queued', 'retry'].includes(getNativeChatQueueState(actionMessage) || '')
          ? retryPendingMessage
          : undefined}
        onDiscardPending={actionMessage?.local_status ? discardPendingMessage : undefined}
        pinnedMessageId={pinnedMessageId}
        renderBubble={renderBubble}
      />
      <ChatAttachmentActionsSheet
        attachment={attachmentActionTarget?.attachment || null}
        offline={attachments.offlineMode}
        onClose={() => setAttachmentActionTarget(null)}
        onOpen={() => {
          if (!attachmentActionTarget) return;
          void runAttachmentAction(
            attachmentActionTarget.message.id,
            attachmentActionTarget.attachment,
            'open',
          );
        }}
        onShare={() => {
          if (!attachmentActionTarget) return;
          void runAttachmentAction(
            attachmentActionTarget.message.id,
            attachmentActionTarget.attachment,
            'share',
          );
        }}
        onForward={() => {
          if (!attachmentActionTarget) return;
          void openForward(attachmentActionTarget.message);
        }}
        onSave={() => {
          if (!attachmentActionTarget) return;
          // Never fire the save directly: the backend requires an explicit
          // retention term, so the action only opens the retention picker.
          requestSaveToMyFiles(attachmentActionTarget.message, attachmentActionTarget.attachment);
        }}
      />
      <ChatSaveToMyFilesSheet
        visible={Boolean(saveToMyFilesTarget)}
        fileName={saveToMyFilesTarget?.attachment?.file_name || ''}
        onClose={() => setSaveToMyFilesTarget(null)}
        onConfirm={(retentionDays) => {
          const target = saveToMyFilesTarget;
          setSaveToMyFilesTarget(null);
          if (!target) return;
          void runAttachmentAction(target.message.id, target.attachment, 'save', { retentionDays });
        }}
      />
      {/* T8: Telegram-style attachment panel — inline above the composer with
          the media grid, multiselect, caption and the action row. */}
      {attachmentPickerVisible ? <ChatAttachmentPanel
        recipient={title}
        visible
        onClose={() => setAttachmentPickerVisible(false)}
        onSendFiles={(files, caption) => {
          setAttachmentPickerVisible(false);
          // Empty caption is not an intentional replacement: fall back to the
          // composer text (it becomes the message caption) instead of
          // silently dropping it.
          void sendPickedFiles(files, { body: caption || undefined });
        }}
        onEditFiles={(files, caption, editIndex) => {
          setAttachmentPickerVisible(false);
          setAttachmentDraftError('');
          if (caption) setText(caption);
          setAttachmentDraftFiles(files);
          // Same object identity: the editor result replaces this draft entry.
          setImageEditorFile(files[editIndex] ?? null);
        }}
        onOpenCamera={() => pickAttachment('camera')}
        onOpenGallery={() => pickAttachment('gallery')}
        onOpenDocument={() => pickAttachment('document')}
        onOpenTask={openTaskPicker}
        onOpenStickers={() => void openStickerPicker()}
        onSendLocation={() => {
          setAttachmentPickerVisible(false);
          void sendLocation();
        }}
        onSendContact={() => {
          setAttachmentPickerVisible(false);
          void sendContact();
        }}
        onOpenPoll={() => {
          setAttachmentPickerVisible(false);
          setEmojiPickerVisible(false);
          setStickerPickerVisible(false);
          setTaskPickerVisible(false);
          setPollCreateVisible(true);
        }}
      /> : null}
      <ChatPollCreateSheet
        visible={pollCreateVisible}
        onClose={() => setPollCreateVisible(false)}
        onCreate={(question, options, anonymous) => {
          setPollCreateVisible(false);
          void sendPoll(question, options, anonymous);
        }}
      />
      {attachmentDraftFiles.length > 0 && !imageEditorFile ? <ChatAttachmentDraftSheet
        recipient={title}
        visible
        mentions={attachmentMentions}
        replyContext={attachmentContext}
        files={attachmentDraftFiles}
        caption={text}
        busy={composerBusy}
        error={attachmentDraftError}
        onChangeCaption={setText}
        onEdit={(index) => {
          const file = attachmentDraftFiles[index];
          if (file?.mimeType.startsWith('image/') && !composerBusy) setImageEditorFile(file);
        }}
        onRemove={(index) => {
          setAttachmentDraftFiles((current) => {
            const next = current.filter((_, itemIndex) => itemIndex !== index);
            if (!next.length) {
              attachmentDraftClientMessageIdRef.current = '';
              setAttachmentDraftError('');
            }
            return next;
          });
        }}
        onCancel={() => {
          attachmentDraftClientMessageIdRef.current = '';
          setAttachmentDraftFiles([]);
          setAttachmentDraftError('');
        }}
        onSend={() => void sendAttachmentDraft()}
      /> : null}
      <ForwardMessageSheet
        message={forwardSource}
        count={forwardQueue.length || (forwardSource ? 1 : 0)}
        conversations={forwardProgress ? [forwardProgress.target] : forwardConversations}
        status={forwardProgress ? `Подтверждено: ${forwardProgress.completed} из ${forwardProgress.total}. Осталось: ${forwardProgress.total - forwardProgress.completed}.` : ''}
        error={forwardError}
        busy={forwarding}
        onClose={() => {
          if (forwardInFlightRef.current) return;
          setForwardProgress(null);
          setForwardError('');
          setForwardSource(null);
          setForwardQueue([]);
        }}
        onForward={(target) => void forwardToConversation(target)}
      />
      <ChatMediaViewer
        item={mediaViewer}
        items={viewerMediaItems}
        offline={attachments.offlineMode}
        onChange={setMediaViewer}
        onClose={closeMediaViewer}
        onRequestMore={() => void loadMoreMediaManifest()}
        onOpen={() => {
          if (!mediaViewer) return;
          void runAttachmentAction(mediaViewer.message.id, mediaViewer.attachment, 'open');
        }}
        onShare={() => {
          if (!mediaViewer) return;
          void runAttachmentAction(mediaViewer.message.id, mediaViewer.attachment, 'share');
        }}
        onSave={() => {
          if (!mediaViewer) return;
          // Same retention-first flow as the attachment action sheet — the
          // viewer stays open underneath the picker.
          requestSaveToMyFiles(mediaViewer.message, mediaViewer.attachment);
        }}
        onForward={() => {
          if (!mediaViewer) return;
          const message = mediaViewer.message;
          closeMediaViewer();
          void openForward(message);
        }}
      />
      <ChatConversationInfoSheet
        visible={infoVisible}
        showMaterials={showMaterials}
        onSearch={() => { setInfoVisible(false); onSearch(); }}
        conversation={conversation}
        currentUserId={userId}
        busy={conversationBusy}
        onClose={() => setInfoVisible(false)}
        onToggleSetting={(key, value) => void updateConversationSetting(key, value)}
        onRename={() => {
          setInfoVisible(false);
          setRenameVisible(true);
        }}
        onResetAiContext={isAiConversation(conversation) ? resetAiContext : undefined}
        onDeleteAi={isAiConversation(conversation) ? deleteAiConversation : undefined}
        aiBot={resolveAiBotForConversation(aiBots, conversation?.id)}
        onAddMembers={() => {
          setInfoVisible(false);
          void openMemberPicker();
        }}
        onMemberPress={(member) => openPersonProfile(member.user)}
        onMemberManage={openMemberActions}
        onLeave={requestLeaveGroup}
        onOpenAttachment={(attachment, galleryItems) => {
          if (attachment.kind === 'file' || attachment.kind === 'audio' || attachment.media_kind === 'file') {
            setInfoVisible(false);
            attachments.openAttachmentActions(mediaItemFromConversationAttachment(attachment, conversationId).message, attachment);
            return;
          }
          const nextItems = (galleryItems.length ? galleryItems : [attachment])
            .map((item) => mediaItemFromConversationAttachment(item, conversationId));
          setInfoVisible(false);
          openMediaViewer(mediaItemFromConversationAttachment(attachment, conversationId), nextItems);
        }}
      />
      <ChatParticipantProfileSheet
        visible={Boolean(profileMember)}
        member={profileMember}
        isGroup={conversation?.kind === 'group' || conversation?.kind === 'task'}
        onClose={() => setProfileMember(null)}
        onMaterials={() => { setProfileMember(null); setShowMaterials(true); setInfoVisible(true); }}
        onMail={canEmail && profileMember?.user.corporate_email ? () => {
          closeProfile();
          router.push({ pathname: '/(shell)/mail/compose', params: { mode: 'new', to: profileMember.user.corporate_email } } as never);
        } : undefined}
        onDirect={profileMember && profileMember.user.id !== userId && !offline ? async () => {
          if (directPending.current) return;
          if (conversation?.direct_peer?.id === profileMember.user.id) { closeProfile(); return; }
          directPending.current = true;
          try {
            const result = await createDirectConversation(profileMember.user.id);
            if (activeProfile.current !== profileMember) return;
            closeProfile();
            router.push({ pathname: '/(shell)/chat/[conversationId]', params: { conversationId: result.id } });
          } catch {
            if (activeProfile.current === profileMember) showNativeToast('Не удалось открыть диалог', 'Повторите попытку');
          } finally {
            directPending.current = false;
          }
        } : undefined}
      />
      <ChatRenameSheet
        visible={renameVisible}
        initialTitle={conversation?.title || title}
        busy={conversationBusy}
        heading={isAiConversation(conversation) ? 'Название диалога' : 'Название группы'}
        inputLabel={isAiConversation(conversation) ? 'Новое название диалога' : 'Новое название группы'}
        onClose={() => setRenameVisible(false)}
        onSave={(nextTitle) => void renameGroup(nextTitle)}
      />
      <ChatMemberPickerSheet
        visible={memberPickerVisible}
        users={chatUsers}
        excludedUserIds={(conversation?.members || []).map((member) => member.user.id)}
        busy={conversationBusy}
        onClose={() => setMemberPickerVisible(false)}
        onAdd={(userIds) => void addMembers(userIds)}
      />
      {taskPickerVisible ? <ChatTaskShareSheet
        key={conversation?.id}
        recipient={title}
        busy={composerBusy}
        visible={taskPickerVisible}
        tasks={shareableTasks}
        loading={taskPickerLoading}
        onClose={() => setTaskPickerVisible(false)}
        onSearch={(query) => void loadShareableTasks(query)}
        onShare={shareTask}
      /> : null}
      <ChatEmojiPickerSheet
        visible={emojiPickerVisible || stickerPickerVisible}
        tab={stickerPickerVisible ? 'stickers' : 'emoji'}
        onChangeTab={(nextTab) => {
          if (nextTab === 'stickers') {
            void openStickerPicker();
            return;
          }
          setStickerPickerVisible(false);
          setEmojiPickerVisible(true);
        }}
        onClose={() => {
          setEmojiPickerVisible(false);
          setStickerPickerVisible(false);
        }}
        onSelect={(emoji) => setText((current) => `${current}${emoji}`)}
        stickerPacks={stickerPacks}
        recentStickerIds={recentStickerIds}
        stickersLoading={stickerPickerLoading}
        stickerImporting={stickerImporting}
        onSendSticker={(sticker) => void sendSticker(sticker)}
        onImportStickerPack={(source) => void importStickerPack(source)}
        onRemoveStickerPack={removeStickerPack}
      />
      <ChatImageEditorSheet
        recipient={title}
        file={imageEditorFile}
        busy={composerBusy}
        caption={text}
        onChangeCaption={setText}
        files={albumDraft ? attachmentDraftFiles : undefined}
        confirmLabel={editorFileInDraft && !albumDraft ? 'Сохранить фото' : 'Отправить фото'}
        onSelectFile={(edited, nextIndex) => {
          const next = attachmentDraftFiles.map((item) => (item === imageEditorFile ? edited : item));
          setAttachmentDraftFiles(next);
          setImageEditorFile(next[nextIndex] ?? null);
        }}
        onRemoveFile={(index) => {
          const next = attachmentDraftFiles.filter((_, itemIndex) => itemIndex !== index);
          setAttachmentDraftFiles(next);
          if (!next.length) {
            attachmentDraftClientMessageIdRef.current = '';
            setAttachmentDraftError('');
            setImageEditorFile(null);
          } else if (attachmentDraftFiles[index] === imageEditorFile) {
            setImageEditorFile(next[Math.min(index, next.length - 1)]);
          }
        }}
        onCancel={() => {
          const discard = () => {
            attachmentDraftClientMessageIdRef.current = '';
            setAttachmentDraftFiles([]);
            setAttachmentDraftError('');
            setImageEditorFile(null);
          };
          // Closing the album editor drops the whole album (and its edits) —
          // ask first when there is more than one photo.
          if (albumDraft && attachmentDraftFiles.length > 1) {
            void confirmChatAction({
              title: 'Отменить отправку?',
              message: `Выбранные фото (${attachmentDraftFiles.length}) и правки будут сброшены.`,
              confirmText: 'Отменить',
              cancelText: 'Продолжить',
              destructive: true,
            }).then((confirmed) => {
              if (confirmed) discard();
            });
            return;
          }
          if (albumDraft) discard();
          else setImageEditorFile(null);
        }}
        onConfirm={async (file: NativePickedFile) => {
          if (!isCurrentSendScope()) return;
          if (albumDraft) {
            const next = attachmentDraftFiles.map((item) => (item === imageEditorFile ? file : item));
            if (await sendAttachmentDraft(next)) setImageEditorFile(null);
            return;
          }
          if (editorFileInDraft) {
            setAttachmentDraftFiles((files) => files.map((item) => item === imageEditorFile ? file : item));
            setImageEditorFile(null);
            return;
          }
          setComposerBusy(true);
          try {
            if (await sendPickedFiles([file])) setImageEditorFile(null);
          } finally {
            if (isCurrentSendScope()) setComposerBusy(false);
          }
        }}
      />
    </>
  );
}
