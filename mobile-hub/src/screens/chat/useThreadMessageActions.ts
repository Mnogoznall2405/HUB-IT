import { useCallback, useLayoutEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import * as Clipboard from 'expo-clipboard';
import * as chatApi from '../../api/chatApi';
import type { ChatMessage } from '../../api/types';
import { HUB_WEB_ORIGIN } from '../../api/config';
import { formatApiError } from '../../api/formatError';
import { setPinnedChatMessageId } from '../../chat/chatPinnedMessages';
import { confirmChatAction } from '../../components/chat/ChatConfirmDialog';
import { showNativeToast } from '../../components/nativeToast';

/** Per-message actions: copy/link/report, pin/unpin, AI card actions. */
export function useThreadMessageActions({
  conversationId,
  userId,
  mountedRef,
  pinnedMessageId,
  setPinnedMessageId,
  serverPinKnownRef,
  setMessages,
  loadInitial,
}: {
  conversationId: string;
  userId?: number;
  mountedRef: MutableRefObject<boolean>;
  pinnedMessageId: string | null;
  setPinnedMessageId: Dispatch<SetStateAction<string | null>>;
  serverPinKnownRef: MutableRefObject<boolean>;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  loadInitial: () => Promise<void>;
}) {
  // Pin responses resolve asynchronously: if the user switched conversations
  // meanwhile, the stale result/revert must not overwrite the new thread's pin.
  const pinScope = useRef(0);
  useLayoutEffect(() => {
    pinScope.current += 1;
  }, [conversationId, userId]);

  const copyMessageText = useCallback((message: ChatMessage) => {
    void Clipboard.setStringAsync(message.body_text || '').then(() => {
      if (mountedRef.current) showNativeToast('Скопировано', 'Текст сообщения скопирован.');
    }).catch(() => {
      if (mountedRef.current) showNativeToast('Не удалось скопировать', 'Повторите попытку.');
    });
  }, [mountedRef]);

  const copyMessageLink = useCallback((message: ChatMessage) => {
    const link = `${HUB_WEB_ORIGIN}/chat?conversation=${encodeURIComponent(conversationId)}&message=${encodeURIComponent(message.id)}`;
    void Clipboard.setStringAsync(link).then(() => {
      if (mountedRef.current) showNativeToast('Ссылка скопирована', 'Можно отправить её другому участнику HUB-IT.');
    }).catch(() => {
      if (mountedRef.current) showNativeToast('Не удалось скопировать', 'Повторите попытку.');
    });
  }, [conversationId, mountedRef]);

  const prepareReport = useCallback((message: ChatMessage) => {
    const payload = [
      `Диалог: ${conversationId}`,
      `Сообщение: ${message.id}`,
      `Автор: ${message.sender?.full_name || message.sender?.username || message.sender_user_id}`,
      `Текст: ${message.body_text || '(без текста)'}`,
    ].join('\n');
    void Clipboard.setStringAsync(payload).then(() => {
      if (mountedRef.current) showNativeToast('Данные жалобы скопированы', 'Передайте их администратору HUB-IT.');
    }).catch(() => {
      if (mountedRef.current) showNativeToast('Не удалось скопировать', 'Повторите попытку.');
    });
  }, [conversationId, mountedRef]);

  const togglePinnedMessage = useCallback(async (message: ChatMessage) => {
    const owner = Number(userId || 0);
    if (!owner) return;
    const scope = pinScope.current;
    const previous = pinnedMessageId;
    const next = previous === message.id ? null : message.id;
    if (next) {
      const confirmed = await confirmChatAction({
        title: 'Закрепить сообщение?',
        message: 'Сообщение будет закреплено для всех участников беседы.',
        excerpt: message,
        own: message.sender_user_id === owner,
        confirmText: 'Закрепить',
      });
      if (!confirmed || !mountedRef.current || pinScope.current !== scope) return;
    }
    setPinnedMessageId(next);
    void setPinnedChatMessageId(owner, conversationId, next).catch(() => undefined);
    void chatApi.setPinnedMessage(conversationId, next).then((updated) => {
      if (!mountedRef.current || pinScope.current !== scope) return;
      if (updated.pinned_message_id === undefined) return;
      serverPinKnownRef.current = true;
      setPinnedMessageId(updated.pinned_message_id);
      void setPinnedChatMessageId(owner, conversationId, updated.pinned_message_id).catch(() => undefined);
    }).catch(() => {
      showNativeToast('Не удалось изменить закрепление', 'Попробуйте ещё раз.');
      // The optimistic pin must not survive a rejected write — the banner would
      // show a pin the server never accepted until the next reload.
      if (!mountedRef.current || pinScope.current !== scope) return;
      setPinnedMessageId(previous);
      void setPinnedChatMessageId(owner, conversationId, previous).catch(() => undefined);
    });
  }, [conversationId, mountedRef, pinnedMessageId, serverPinKnownRef, setPinnedMessageId, userId]);

  const unpinMessage = useCallback(() => {
    const owner = Number(userId || 0);
    const scope = pinScope.current;
    const previous = pinnedMessageId;
    if (!owner || !previous) return;
    setPinnedMessageId(null);
    void setPinnedChatMessageId(owner, conversationId, null).catch(() => undefined);
    void chatApi.setPinnedMessage(conversationId, null).then((updated) => {
      if (!mountedRef.current || pinScope.current !== scope) return;
      serverPinKnownRef.current = true;
      const next = updated.pinned_message_id || null;
      setPinnedMessageId(next);
      void setPinnedChatMessageId(owner, conversationId, next).catch(() => undefined);
    }).catch(() => {
      if (!mountedRef.current || pinScope.current !== scope) return;
      setPinnedMessageId(previous);
      void setPinnedChatMessageId(owner, conversationId, previous).catch(() => undefined);
    });
  }, [conversationId, mountedRef, pinnedMessageId, serverPinKnownRef, setPinnedMessageId, userId]);

  const runAiAction = useCallback(async (actionId: string, action: 'confirm' | 'cancel') => {
    setMessages((current) => current.map((message) => {
      const card = message.action_card as { id?: string } | null | undefined;
      return card?.id === actionId
        ? {
          ...message,
          action_card: {
            ...message.action_card,
            status: action === 'confirm' ? 'executing' : 'cancelled',
          },
        }
        : message;
    }));
    try {
      if (action === 'confirm') await chatApi.confirmAiAction(actionId);
      else await chatApi.cancelAiAction(actionId);
    } catch (cause) {
      if (mountedRef.current) {
        showNativeToast('Не удалось выполнить действие AI', formatApiError(cause, 'Повторите попытку'));
        void loadInitial();
      }
    }
  }, [loadInitial, mountedRef, setMessages]);

  return {
    copyMessageText,
    copyMessageLink,
    prepareReport,
    togglePinnedMessage,
    unpinMessage,
    runAiAction,
  };
}
