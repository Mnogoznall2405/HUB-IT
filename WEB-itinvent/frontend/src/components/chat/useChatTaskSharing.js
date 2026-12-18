import { useCallback } from 'react';

import { chatAPI } from '../../api/client';

export default function useChatTaskSharing({
  activeConversationId,
  applyOutgoingThreadMessage,
  cancelPendingInitialAnchor,
  logChatDebug,
  notifyApiError,
  replyMessage,
  resetShareDialog,
  setReplyMessage,
  setSharingTaskId,
}) {
  const shareTask = useCallback(async (taskId, source = null) => {
    const conversationId = String(activeConversationId || '').trim();
    const normalizedTaskId = String(taskId || '').trim();
    if (!conversationId || !normalizedTaskId) return false;
    if (source && String(source.conversationId) !== conversationId) return false;
    setSharingTaskId(normalizedTaskId);
    try {
      const serverMessage = await chatAPI.shareTask(conversationId, normalizedTaskId, {
        reply_to_message_id: source?.messageId || replyMessage?.id || undefined,
        ...(source ? { client_message_id: `message-task:${normalizedTaskId}` } : {}),
      });
      if (source && !serverMessage?.id) return false;
      cancelPendingInitialAnchor();
      logChatDebug('shareTask:autoScroll', {
        conversationId,
      });
      if (!source) {
        setReplyMessage(null);
        resetShareDialog();
      }
      if (serverMessage?.id) {
        applyOutgoingThreadMessage(conversationId, serverMessage, {
          scroll: true,
          scrollSource: 'shareTask',
        });
      }
      return true;
    } catch (error) {
      if (source) return false;
      notifyApiError(error, 'Не удалось отправить задачу в чат.');
    } finally {
      setSharingTaskId('');
    }
  }, [
    activeConversationId,
    applyOutgoingThreadMessage,
    cancelPendingInitialAnchor,
    logChatDebug,
    notifyApiError,
    replyMessage,
    resetShareDialog,
    setReplyMessage,
    setSharingTaskId,
  ]);

  return {
    shareTask,
  };
}
