import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { chatAPI } from '../../api/client';
import { isRegularSidebarConversation } from '../../components/chat/chatFolderUtils';
import { classifyMailSendError, MAIL_SEND_OUTCOME, MAIL_SEND_MAYBE_SENT_MESSAGE } from '../../components/mail/mailSendOutcome';
import { CHAT_SOCKET_AI_SANDBOX_UPDATED_EVENT } from '../../lib/chatSocket';
import { buildSandboxPermissionCard } from '../../components/chat/sandboxPermissionCard';
import { useConfirmDialog } from '../../components/feedback/ConfirmDialogProvider';
import useChatForwardMessages from '../../components/chat/useChatForwardMessages';
import useChatMessageMenuActions from '../../components/chat/useChatMessageMenuActions';
import useChatSelectedMessageActions from '../../components/chat/useChatSelectedMessageActions';
import { normalizeForwardMessageQueue } from './chatThreadMessages';

export default function useChatMessageActionsController({
  activeConversationId,
  activeConversationIdRef,
  buildPinnedMessagePayload,
  conversationKind,
  viewerMemberRole,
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
}) {
  const { confirm: confirmDialog } = useConfirmDialog();
  const [mailActionEditor, setMailActionEditor] = useState(null);
  const latestMessagesRef = useRef(messages);
  latestMessagesRef.current = messages;
  const [forwardOpen, setForwardOpen] = useState(false);
  const [forwardConversationQuery, setForwardConversationQuery] = useState('');
  const [forwardingConversationId, setForwardingConversationId] = useState('');
  const [forwardMessages, setForwardMessages] = useState([]);

  useEffect(() => {
    setForwardMessages([]);
  }, [activeConversationId]);

  const patchAiActionCard = useCallback((messageId, actionCard) => {
    const normalizedMessageId = String(messageId || actionCard?.message_id || '').trim();
    if (!normalizedMessageId || !actionCard) return;
    patchThreadMessage(normalizedMessageId, { action_card: actionCard });
  }, [patchThreadMessage]);

  useEffect(() => {
    const normalizedConversationId = String(activeConversationId || '').trim();
    if (!normalizedConversationId || typeof patchThreadMessage !== 'function') return undefined;
    const handleSandboxPermissionUpdate = (event) => {
      const card = buildSandboxPermissionCard({
        envelope: event?.detail || {},
        activeConversationId: normalizedConversationId,
      });
      if (card) patchAiActionCard(card.message_id, card);
    };
    window.addEventListener(CHAT_SOCKET_AI_SANDBOX_UPDATED_EVENT, handleSandboxPermissionUpdate);
    return () => window.removeEventListener(CHAT_SOCKET_AI_SANDBOX_UPDATED_EVENT, handleSandboxPermissionUpdate);
  }, [activeConversationId, patchThreadMessage]);

  const confirmingAiActionIdsRef = useRef(new Set());
  useEffect(() => {
    if (!mailActionEditor) return;
    const { message, actionCard } = mailActionEditor;
    const current = messages.find((item) => item.id === message.id && item.conversation_id === activeConversationId);
    if (current?.is_deleted || current?.action_card?.id !== actionCard.id || current.action_card.status !== 'pending') {
      setMailActionEditor(null);
    }
  }, [activeConversationId, mailActionEditor, messages]);

  const reconcileConfirmationError = useCallback(async (card, message, error) => {
    const mail = String(card?.action_type || '').startsWith('office.mail.');
    const task = ['office.task.create', 'helpdesk.request.create'].includes(card?.action_type);
    const statusCode = Number(error?.response?.status || 0);
    if (mail) {
      if (classifyMailSendError(error) !== MAIL_SEND_OUTCOME.MAYBE_SENT) return false;
      setMailActionEditor((current) => current?.actionCard?.id === card.id ? null : current);
    } else if (!task || (statusCode && statusCode < 500 && statusCode !== 408)) return false;
    const conversationId = String(message?.conversation_id || card.conversation_id || '').trim();
    try {
      if (conversationId && message?.id && typeof chatAPI.hydrateThreadMessages === 'function') {
        const data = await chatAPI.hydrateThreadMessages(conversationId, [message.id]);
        if (activeConversationIdRef.current !== conversationId) return true;
        const fresh = data?.items?.find((item) => item.message_id === message.id)?.action_card;
        if (fresh?.id === card.id && fresh.action_type === card.action_type) {
          patchAiActionCard(message.id, fresh);
          if (fresh.status !== 'confirmed') notifyApiError(new Error(fresh.error_text || 'Подтверждение не завершено. Проверьте состояние карточки.'));
          return true;
        }
      }
    } catch { /* Keep the outcome unknown until an authoritative read succeeds. */ }
    if (conversationId && activeConversationIdRef.current !== conversationId) return true;
    const latest = latestMessagesRef.current?.find((item) => item.id === message?.id)?.action_card;
    if (latest?.id === card.id && latest.status === 'confirmed') return true;
    const warning = mail ? MAIL_SEND_MAYBE_SENT_MESSAGE
      : 'Задача могла быть создана. Проверьте список задач. Не повторяйте создание до проверки.';
    if (!latest || latest.id === card.id) {
      patchAiActionCard(message?.id, { ...card, status: 'failed',
        result: { ...(card.result || {}), [mail ? 'send_outcome' : 'outcome']: 'unknown' }, error_text: warning });
    }
    notifyApiError(new Error(warning));
    return true;
  }, [activeConversationIdRef, notifyApiError, patchAiActionCard]);
  const confirmAiAction = useCallback(async (actionCard, message, payloadOverrides = undefined) => {
    const actionId = String(actionCard?.id || '').trim();
    // A repeated call for the same card (double click, re-render race) must not send twice.
    if (!actionId || confirmingAiActionIdsRef.current.has(actionId)) return;
    confirmingAiActionIdsRef.current.add(actionId);
    try {
      const updated = await chatAPI.confirmAiAction(actionId, payloadOverrides);
      patchAiActionCard(message?.id, updated);
      if (String(updated?.status || '').trim() === 'expired') {
        notifyApiError(new Error('Срок действия карточки истек.'), 'Действие не выполнено.');
      } else if (String(updated?.status || '').trim() === 'failed') {
        const partial = updated?.result?.success_count > 0 && updated?.result?.failed_count > 0;
        const title = updated?.result?.send_outcome === 'unknown' ? 'Результат отправки неизвестен.'
          : updated?.result?.outcome === 'unknown' ? 'Не удалось подтвердить результат.'
          : updated?.result?.act_generation_failed ? 'Передано без акта.'
          : updated?.result?.work_recorded ? 'Работа записана. Проверьте отметку в ITinvent.'
          : partial ? 'Выполнено частично. Проверьте список в карточке.' : 'Действие не выполнено.';
        notifyApiError(new Error(updated?.error_text || 'Ошибка выполнения.'), title);
      }
    } catch (error) {
      if (await reconcileConfirmationError(actionCard, message, error)) return;
      notifyApiError(error, 'Не удалось подтвердить действие.');
    } finally {
      confirmingAiActionIdsRef.current.delete(actionId);
    }
  }, [notifyApiError, patchAiActionCard, reconcileConfirmationError]);

  const editAiAction = useCallback((actionCard, message) => {
    if (!String(actionCard?.action_type || '').startsWith('office.mail.')) return;
    setMailActionEditor({ actionCard, message });
  }, []);

  const chatMailAttachmentOptions = useMemo(() => (
    (Array.isArray(messages) ? messages : []).flatMap((message) => (
      (Array.isArray(message?.attachments) ? message.attachments : []).map((attachment) => ({
        message_id: String(message?.id || '').trim(),
        attachment_id: String(attachment?.id || '').trim(),
        file_name: String(attachment?.file_name || attachment?.name || '').trim(),
        file_size: Number(attachment?.file_size || attachment?.size || 0) || 0,
      }))
    )).filter((item) => item.message_id && item.attachment_id)
  ), [messages]);

  const submitMailActionEdit = useCallback(async (payloadOverrides) => {
    const actionCard = mailActionEditor?.actionCard;
    const message = mailActionEditor?.message;
    const actionId = String(actionCard?.id || '').trim();
    if (!actionId || confirmingAiActionIdsRef.current.has(actionId)) return;
    confirmingAiActionIdsRef.current.add(actionId);
    let confirmationReceived = false;
    try {
      const updated = await chatAPI.confirmAiAction(actionId, payloadOverrides);
      confirmationReceived = Boolean(updated?.status);
      patchAiActionCard(message?.id, updated);
      if (updated?.result?.send_outcome === 'unknown') {
        setMailActionEditor((current) => current?.actionCard?.id === actionId ? null : current);
        notifyApiError(new Error(updated.error_text || MAIL_SEND_MAYBE_SENT_MESSAGE));
        return;
      }
      if (String(updated?.status || '').trim() !== 'confirmed') {
        throw new Error(updated?.error_text || 'Письмо не отправлено.');
      }
      setMailActionEditor(null);
    } catch (error) {
      if (!confirmationReceived && await reconcileConfirmationError(actionCard, message, error)) return;
      throw error;
    } finally {
      confirmingAiActionIdsRef.current.delete(actionId);
    }
  }, [mailActionEditor, patchAiActionCard, notifyApiError, reconcileConfirmationError]);

  const cancelAiAction = useCallback(async (actionCard, message) => {
    const actionId = String(actionCard?.id || '').trim();
    // The same pending guard as confirm: a confirm/cancel race on one card
    // must not send two mutations for it.
    if (!actionId || confirmingAiActionIdsRef.current.has(actionId)) return;
    confirmingAiActionIdsRef.current.add(actionId);
    try {
      const updated = await chatAPI.cancelAiAction(actionId);
      patchAiActionCard(message?.id, updated);
    } catch (error) {
      notifyApiError(error, 'Не удалось отменить действие ITinvent.');
    } finally {
      confirmingAiActionIdsRef.current.delete(actionId);
    }
  }, [notifyApiError, patchAiActionCard]);

  const {
    clearSelectedMessages,
    closeMessageMenu,
    handleCopyMessage,
    handleCopyMessageLink,
    handleEditFromMessageMenu,
    handleOpenAttachmentFromMessageMenu,
    handleOpenReadsFromMessageMenu,
    handleOpenTaskFromMessageMenu,
    handleReplyFromMessageMenu,
    handleReplyMessage,
    handleReportMessageFromMenu,
    handleSelectMessageFromMenu,
    handleTogglePinMessageFromMenu,
    openMessageMenu,
    startMessageSelection,
    toggleMessageSelection,
  } = useChatMessageMenuActions({
    activeConversationIdRef,
    buildPinnedMessagePayload,
    editDraftSnapshotRef,
    focusComposer,
    latestDraftStorageKeyRef,
    latestMessageTextRef,
    loadChatDialogsModule,
    notifyInfo,
    notifyWarning,
    openMediaViewer,
    openMessageReads,
    openTaskFromChat,
    applyPinnedMessages,
    persistPinnedMessage,
    pinnedMessageMutationRef,
    pinnedMessage,
    pinnedMessages,
    setComposerMenuAnchor,
    setMessageMenuAnchor,
    setMessageMenuMessage,
    setEditingMessage,
    setMessageText,
    setReplyMessage,
    setSelectedMessageIds,
    setThreadMenuAnchor,
  });

  const handleDeleteMessageFromMenu = useCallback(async (message) => {
    const conversationId = String(message?.conversation_id || activeConversationIdRef.current || '').trim();
    const messageId = String(message?.id || '').trim();
    closeMessageMenu();
    if (!conversationId || !messageId) return;
    const confirmed = await confirmDialog({
      title: 'Удалить сообщение?',
      confirmLabel: 'Удалить',
      destructive: true,
    });
    if (!confirmed) return;
    try {
      const updated = await chatAPI.deleteChatMessage(conversationId, messageId);
      mergeMessageIntoThread(updated);
    } catch (error) {
      notifyApiError(error, 'Не удалось удалить сообщение.');
    }
  }, [activeConversationIdRef, closeMessageMenu, confirmDialog, mergeMessageIntoThread, notifyApiError]);

  const {
    copySelectedMessages: selectedCopySelectedMessages,
    deleteSelectedMessages: selectedDeleteSelectedMessages,
    openForwardSelectedMessages: selectedOpenForwardSelectedMessages,
    replyToSelectedMessage: selectedReplyToSelectedMessage,
  } = useChatSelectedMessageActions({
    activeConversationIdRef,
    clearSelectedMessages,
    conversationKind,
    editDraftSnapshotRef,
    viewerMemberRole,
    focusComposer,
    latestDraftStorageKeyRef,
    loadChatDialogsModule,
    mergeMessageIntoThread,
    normalizeForwardMessageQueue,
    notifyApiError,
    notifyWarning,
    selectedMessages,
    setComposerMenuAnchor,
    setForwardConversationQuery,
    setForwardMessages,
    setForwardOpen,
    setEditingMessage,
    setMessageMenuAnchor,
    setMessageMenuMessage,
    setMessageText,
    setReplyMessage,
    setThreadMenuAnchor,
  });

  const {
    handleForwardMessageFromMenu: forwardHookMessageFromMenu,
    handleForwardMessageToConversation: forwardHookMessageToConversation,
  } = useChatForwardMessages({
    activeConversationIdRef,
    clearSelectedMessages,
    closeMessageMenu,
    ensureLatestThreadWindow,
    forwardMessages,
    forwardingConversationId,
    loadChatDialogsModule,
    loadConversations,
    normalizeForwardMessageQueue,
    notifyApiError,
    openConversation,
    promoteConversationToTop,
    queueAutoScroll,
    setComposerMenuAnchor,
    setForwardConversationQuery,
    setForwardMessages,
    setForwardOpen,
    setForwardingConversationId,
    setMessageMenuAnchor,
    setMessageMenuMessage,
    setReplyMessage,
    setThreadMenuAnchor,
    syncConversationPreview,
    upsertThreadMessages,
  });

  const closeForwardDialog = useCallback(() => {
    if (forwardingConversationId) return;
    setForwardOpen(false);
    setForwardConversationQuery('');
    setForwardMessages([]);
  }, [forwardingConversationId]);

  const forwardTargets = useMemo(() => {
    const normalizedQuery = String(forwardConversationQuery || '').trim().toLowerCase();
    return conversations.filter((item) => {
      if (!isRegularSidebarConversation(item) || item.is_archived) return false;
      if (!normalizedQuery) return true;
      const haystack = [
        item?.title,
        item?.direct_peer?.full_name,
        item?.direct_peer?.username,
        item?.last_message_preview,
      ]
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean)
        .join(' ');
      return haystack.includes(normalizedQuery);
    });
  }, [conversations, forwardConversationQuery]);

  return {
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
    handleForwardMessageFromMenu: forwardHookMessageFromMenu,
    handleForwardMessageToConversation: forwardHookMessageToConversation,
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
  };
}
