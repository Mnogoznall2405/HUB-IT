import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

import { chatAPI } from '../../api/client';
import { chatStickersAPI } from '../../api/chatStickers';
import { CHAT_WS_ENABLED } from '../../lib/chatFeature';
import { chatSocket } from '../../lib/chatSocket';
import { resolveServerMessageFromSendAck } from '../../lib/chat/chatSendAck';
import { isTransientChatSendError } from '../../lib/chat/chatSendErrorPolicy';
import { buildChatDraftKey, CHAT_MESSAGE_BODY_MAX_LENGTH } from './chatHelpers';
import { captureChatSendFlightSource, scheduleChatSendFlight } from './chatSendFlight';

export default function useChatComposerSending({
  activeConversation,
  activeConversationId,
  activeConversationIdRef,
  applyOutgoingThreadMessage,
  ensureLatestThreadWindow,
  buildReplyPreview,
  cancelPendingInitialAnchor,
  createOptimisticTextMessage,
  draftWriteTimeoutRef,
  editingMessage,
  editDraftSnapshotRef,
  failedThreadMessagesRef,
  flushDraftToStorage,
  focusComposer,
  latestMessageTextRef,
  logChatDebug,
  mergeMessageIntoThread,
  notifyApiError,
  readSelectedDatabaseId,
  removeThreadMessage,
  replyMessage,
  setEditingMessage,
  setMessageText,
  setOptimisticAiQueuedStatus,
  setReplyMessage,
  socketStatus,
  socketStatusRef,
  userId,
}) {
  // Failed outgoing bubbles keyed by conversation so they survive thread
  // switches and list refreshes (in-memory only; a reload clears them).
  // R4: the map is a page-level ref — the thread controller merges these
  // records back after every thread payload.
  const internalFailedMessagesRef = useRef(new Map());
  const failedMessagesRef = failedThreadMessagesRef || internalFailedMessagesRef;
  const ownerRef = useRef(userId);
  useLayoutEffect(() => {
    ownerRef.current = userId;
    return () => { ownerRef.current = null; };
  }, [userId]);
  const preparingSendsRef = useRef(new Set());
  const retryInFlightRef = useRef(new Set());
  const composerGenerationRef = useRef(0);
  const latestComposerModeRef = useRef(null);
  latestComposerModeRef.current = {
    editingId: String(editingMessage?.id || ''),
    replyId: String(replyMessage?.id || ''),
  };
  useLayoutEffect(() => {
    composerGenerationRef.current += 1;
    return () => { composerGenerationRef.current += 1; };
  }, [activeConversationId]);
  useLayoutEffect(() => {
    if (editingMessage?.id || replyMessage?.id) composerGenerationRef.current += 1;
  }, [editingMessage?.id, replyMessage?.id]);

  const markOptimisticMessageFailed = useCallback((conversationId, optimisticMessage, replyToMessageId, extras = {}) => {
    const normalizedConversationId = String(conversationId || '').trim();
    const messageId = String(optimisticMessage?.id || '').trim();
    if (!normalizedConversationId || !messageId) return;
    // U3: the appear flag is consumed by the failed state — a restored bubble
    // after a conversation switch must mount without the live animation.
    const failedMessage = { ...optimisticMessage, optimisticStatus: 'failed', animateAppear: false };
    let byConversation = failedMessagesRef.current.get(normalizedConversationId);
    if (!byConversation) {
      byConversation = new Map();
      failedMessagesRef.current.set(normalizedConversationId, byConversation);
    }
    byConversation.set(messageId, {
      conversationId: normalizedConversationId,
      clientMessageId: String(optimisticMessage?.client_message_id || '').trim(),
      retryOwner: extras.retryOwner,
      body: String(optimisticMessage?.body || ''),
      bodyFormat: String(optimisticMessage?.body_format || 'plain').trim() || 'plain',
      replyToMessageId: String(replyToMessageId || optimisticMessage?.reply_preview?.id || '').trim(),
      message: failedMessage,
      fileResend: extras.fileResend || null,
      stickerResend: extras.stickerResend || null,
    });
    applyOutgoingThreadMessage(normalizedConversationId, failedMessage, {
      scroll: false,
      scrollSource: 'sendMessage:failed',
    });
  }, [applyOutgoingThreadMessage]);

  // File uploads use the same failed-bubble registry so an unsent album keeps
  // its ⚠ state across refreshes; retryFailedMessage replays the upload.
  const registerFailedOutgoingMessage = useCallback((conversationId, optimisticMessage, extras = {}) => {
    markOptimisticMessageFailed(conversationId, optimisticMessage, extras?.replyToMessageId, extras);
  }, [markOptimisticMessageFailed]);

  const discardFailedMessage = useCallback((messageId) => {
    const normalizedMessageId = String(messageId || '').trim();
    if (!normalizedMessageId) return false;
    for (const byConversation of failedMessagesRef.current.values()) {
      if (!byConversation.has(normalizedMessageId)) continue;
      byConversation.delete(normalizedMessageId);
      removeThreadMessage(normalizedMessageId);
      return true;
    }
    return false;
  }, [removeThreadMessage]);

  // WS first, HTTP with the same client_message_id as fallback (idempotent on
  // the server). R3: only explicit rejections — validation_error / forbidden —
  // skip the fallback; transient server answers (command_failed, rate_limited)
  // and dead transports fall back to HTTP.
  const deliverOptimisticMessage = useCallback(async (conversationId, optimisticMessage, body, bodyFormat, replyToMessageId) => {
    let serverMessage = null;
    const canSendViaSocket = CHAT_WS_ENABLED
      && chatSocket.isOpen()
      && socketStatusRef.current === 'connected';
    if (canSendViaSocket) {
      const sendingSocket = chatSocket.socket;
      try {
        const response = await chatSocket.sendMessage(conversationId, body, {
          client_message_id: optimisticMessage?.client_message_id || undefined,
          database_id: readSelectedDatabaseId() || undefined,
          reply_to_message_id: replyToMessageId || undefined,
          body_format: bodyFormat,
        });
        serverMessage = resolveServerMessageFromSendAck(response, {
          conversationId,
          optimisticMessage,
        });
      } catch (socketError) {
        const chatErrorCode = String(socketError?.chatErrorCode || '').trim();
        if (chatErrorCode === 'validation_error' || chatErrorCode === 'forbidden') {
          throw socketError;
        }
        logChatDebug('sendMessage:socketFallback', {
          conversationId,
          chatErrorCode: chatErrorCode || undefined,
          error: String(socketError?.message || socketError),
        });
        if (!chatErrorCode && chatSocket.socket === sendingSocket) {
          // A late failure must not discard the replacement or override an existing retry.
          chatSocket.reconnectNow();
        }
      }
    }
    if (!serverMessage) {
      if (ownerRef.current !== userId) return null;
      const httpMessage = await chatAPI.sendMessage(conversationId, body, {
        client_message_id: optimisticMessage?.client_message_id || undefined,
        reply_to_message_id: replyToMessageId || undefined,
        body_format: bodyFormat,
      });
      serverMessage = resolveServerMessageFromSendAck(
        { message: httpMessage, message_id: httpMessage?.id, ok: true },
        { conversationId, optimisticMessage },
      );
    }
    return serverMessage;
  }, [logChatDebug, readSelectedDatabaseId, socketStatusRef, userId]);

  // Транзитный сбой (нет сети, таймаут, 502/503/504, мёртвый WS) уже виден
  // пользователю: пузырь с ⚠ и индикатор соединения в шапке, а сообщение уйдёт
  // повторно после восстановления связи. Тост ошибки показываем только на
  // отказ сервера по существу (validation_error, forbidden, 4xx).
  const notifySendFailure = useCallback((error, conversationId) => {
    if (isTransientChatSendError(error)) {
      logChatDebug('sendMessage:transientFailure', {
        conversationId,
        status: error?.response?.status || undefined,
        code: error?.code || undefined,
        error: String(error?.message || error),
      });
      return;
    }
    notifyApiError(error, 'Не удалось отправить сообщение.');
  }, [logChatDebug, notifyApiError]);

  const sendMessage = useCallback(async () => {
    const conversationId = String(activeConversationId || '').trim();
    const rawBody = String(latestMessageTextRef.current || '');
    const body = rawBody.trim();
    if (!conversationId || !body || rawBody.length > CHAT_MESSAGE_BODY_MAX_LENGTH) return false;
    const bodyFormat = 'plain';
    const draftEditingMessage = editingMessage ? { ...editingMessage } : null;
    const draftReplyMessage = !draftEditingMessage && replyMessage ? { ...replyMessage } : null;

    if (draftEditingMessage?.id) {
      const editGeneration = composerGenerationRef.current;
      const messageId = String(draftEditingMessage.id || '').trim();
      if (!messageId) return false;
      const previousBody = String(draftEditingMessage.body || '').trim();
      // FE-004: leaving edit mode returns the pre-edit draft to the composer —
      // but only the snapshot taken for this conversation's draft key.
      const editSnapshot = editDraftSnapshotRef?.current;
      const editDraftKey = buildChatDraftKey(userId, conversationId);
      const restoredDraftText = editSnapshot?.key === editDraftKey ? editSnapshot.text : '';
      if (previousBody === body) {
        setEditingMessage(null);
        setMessageText(restoredDraftText);
        if (editDraftSnapshotRef?.current === editSnapshot) editDraftSnapshotRef.current = null;
        focusComposer({ forceMobile: true });
        return true;
      }
      setMessageText(restoredDraftText);
      setEditingMessage(null);
      focusComposer({ forceMobile: true });
      try {
        const updated = await chatAPI.editChatMessage(conversationId, messageId, body, {
          body_format: bodyFormat,
        });
        if (updated?.id) {
          mergeMessageIntoThread(updated);
        }
        if (editDraftSnapshotRef?.current === editSnapshot) editDraftSnapshotRef.current = null;
        return true;
      } catch (error) {
        if (activeConversationIdRef.current === conversationId
          && composerGenerationRef.current === editGeneration
          && !latestComposerModeRef.current.editingId && !latestComposerModeRef.current.replyId
          && String(latestMessageTextRef.current || '') === restoredDraftText) {
          setMessageText(body);
          setEditingMessage(draftEditingMessage);
          focusComposer({ forceMobile: true });
        }
        notifyApiError(error, 'Не удалось изменить сообщение.');
        return false;
      }
    }

    if (preparingSendsRef.current.has(conversationId)) return false;
    preparingSendsRef.current.add(conversationId);
    const generation = composerGenerationRef.current;
    let optimisticMessage;
    try {
      // Load the tail before inserting the outgoing bubble, and consume this
      // draft only if the same composer still owns it when the request finishes.
      await ensureLatestThreadWindow?.();
      if (ownerRef.current !== userId) return false;
      const sendFlightSource = captureChatSendFlightSource();
      optimisticMessage = createOptimisticTextMessage({
        conversationId,
        body,
        bodyFormat,
        replyPreview: buildReplyPreview(draftReplyMessage),
      });
      if (optimisticMessage && sendFlightSource) {
        optimisticMessage = { ...optimisticMessage, sendFlight: true };
      }
      const sameComposer = activeConversationIdRef.current === conversationId
        && composerGenerationRef.current === generation;
      const ownsDraft = sameComposer
        && String(latestMessageTextRef.current || '') === rawBody
        && !latestComposerModeRef.current.editingId
        && latestComposerModeRef.current.replyId === String(draftReplyMessage?.id || '');
      const draftStorageKeyForConversation = buildChatDraftKey(userId, conversationId);
      if (ownsDraft) {
        if (draftWriteTimeoutRef.current) {
          window.clearTimeout(draftWriteTimeoutRef.current);
          draftWriteTimeoutRef.current = null;
        }
        flushDraftToStorage(draftStorageKeyForConversation, '');
        setMessageText('');
        setReplyMessage(null);
      } else {
        try {
          if (window.localStorage.getItem(draftStorageKeyForConversation) === rawBody) {
            flushDraftToStorage(draftStorageKeyForConversation, '');
          }
        } catch {
          // The active draft remains intact if browser storage is unavailable.
        }
      }
      if (optimisticMessage) {
        applyOutgoingThreadMessage(conversationId, optimisticMessage, {
          scroll: sameComposer,
          scrollSource: 'sendMessage',
        });
        scheduleChatSendFlight(optimisticMessage.id, sendFlightSource);
      }
      if (sameComposer) {
        cancelPendingInitialAnchor();
        focusComposer({ forceMobile: true });
      }
      logChatDebug('sendMessage:autoScroll', {
        conversationId,
        optimistic: Boolean(optimisticMessage),
      });
    } catch (error) {
      notifyApiError(error, 'Не удалось подготовить отправку сообщения.');
      return false;
    } finally {
      preparingSendsRef.current.delete(conversationId);
    }
    try {
      const serverMessage = await deliverOptimisticMessage(
        conversationId,
        optimisticMessage,
        body,
        bodyFormat,
        draftReplyMessage?.id,
      );
      if (serverMessage?.id) {
        applyOutgoingThreadMessage(conversationId, serverMessage, {
          replaceId: optimisticMessage?.id,
          scroll: false,
          scrollSource: 'sendMessage:server',
        });
        if (activeConversation?.kind === 'ai') {
          setOptimisticAiQueuedStatus(conversationId, activeConversation?.title);
        }
      } else if (optimisticMessage?.id) {
        markOptimisticMessageFailed(conversationId, optimisticMessage, draftReplyMessage?.id);
      }
      return true;
    } catch (error) {
      if (optimisticMessage?.id) {
        // A network transition must never turn a server rejection into a resend.
        const transient = isTransientChatSendError(error, { online: true });
        markOptimisticMessageFailed(conversationId, optimisticMessage, draftReplyMessage?.id, {
          retryOwner: transient && optimisticMessage.client_message_id ? userId : undefined,
        });
      }
      notifySendFailure(error, conversationId);
      return false;
    }
  }, [
    activeConversation?.kind,
    activeConversation?.title,
    activeConversationId,
    activeConversationIdRef,
    applyOutgoingThreadMessage,
    ensureLatestThreadWindow,
    buildReplyPreview,
    cancelPendingInitialAnchor,
    createOptimisticTextMessage,
    draftWriteTimeoutRef,
    editingMessage,
    editDraftSnapshotRef,
    flushDraftToStorage,
    focusComposer,
    latestMessageTextRef,
    deliverOptimisticMessage,
    logChatDebug,
    markOptimisticMessageFailed,
    mergeMessageIntoThread,
    notifyApiError,
    notifySendFailure,
    readSelectedDatabaseId,
    replyMessage,
    setEditingMessage,
    setMessageText,
    setOptimisticAiQueuedStatus,
    setReplyMessage,
    userId,
  ]);

  const retryFailedMessageImpl = useCallback(async (messageId) => {
    const normalizedMessageId = String(messageId || '').trim();
    if (!normalizedMessageId) return false;
    // Busy-guard: a double retry (e.g. rapid taps on the failed bubble) must
    // not launch a parallel resend — for file resends that is a full re-upload.
    if (retryInFlightRef.current.has(normalizedMessageId)) return false;
    retryInFlightRef.current.add(normalizedMessageId);
    let entry = null;
    for (const byConversation of failedMessagesRef.current.values()) {
      entry = byConversation.get(normalizedMessageId) || null;
      if (entry) break;
    }
    if (!entry) {
      retryInFlightRef.current.delete(normalizedMessageId);
      return false;
    }
    try {
    // R20: same no-gap rule as fresh sends — close the newer window before the
    // re-sent bubble lands at the real end of history.
    if (entry.conversationId === String(activeConversationIdRef.current || '').trim()) {
      try {
        await ensureLatestThreadWindow?.({ requireSuccess: true });
      } catch (error) {
        if (ownerRef.current !== userId
          || failedMessagesRef.current.get(entry.conversationId)?.get(normalizedMessageId) !== entry) return false;
        // Nothing was sent. Wait for another recovery event, never spin on
        // the current connection or retry a definitive server rejection.
        if (!entry.fileResend && !entry.stickerResend && entry.clientMessageId
          && isTransientChatSendError(error, { online: true })) {
          entry.retryOwner = userId;
        } else {
          entry.retryOwner = undefined;
          notifyApiError(error, 'Не удалось загрузить сообщения перед повторной отправкой.');
        }
        return false;
      }
    }
    // History hydration may have confirmed the message or the user discarded it.
    if (failedMessagesRef.current.get(entry.conversationId)?.get(normalizedMessageId) !== entry) return false;
    if (ownerRef.current !== userId) return false;
    const retryMessage = { ...entry.message, optimisticStatus: 'sending' };
    applyOutgoingThreadMessage(entry.conversationId, retryMessage, {
      scroll: false,
      scrollSource: 'sendMessage:retry',
    });
    // Reuse the original client_message_id so a retry is idempotent on the
    // server even if the first attempt was actually persisted.
    try {
      const serverMessage = entry.stickerResend
        ? await chatStickersAPI.sendSticker(entry.conversationId, entry.stickerResend.stickerId, {
          client_message_id: entry.clientMessageId || undefined,
          reply_to_message_id: entry.replyToMessageId || undefined,
        })
        : entry.fileResend
        ? await chatAPI.sendFiles(entry.conversationId, entry.fileResend.uploadItems, {
          client_message_id: entry.clientMessageId || undefined,
          body: entry.body,
          reply_to_message_id: entry.replyToMessageId || undefined,
          uploadAttempt: entry.fileResend.uploadAttempt,
        })
        : await deliverOptimisticMessage(
          entry.conversationId,
          retryMessage,
          entry.body,
          entry.bodyFormat,
          entry.replyToMessageId,
        );
      if (serverMessage?.id) {
        failedMessagesRef.current.get(entry.conversationId)?.delete(normalizedMessageId);
        applyOutgoingThreadMessage(entry.conversationId, serverMessage, {
          replaceId: normalizedMessageId,
          scroll: false,
          scrollSource: 'sendMessage:server',
        });
        if (activeConversation?.kind === 'ai') {
          setOptimisticAiQueuedStatus(entry.conversationId, activeConversation?.title);
        }
      } else {
        markOptimisticMessageFailed(entry.conversationId, retryMessage, entry.replyToMessageId, {
          fileResend: entry.fileResend,
          stickerResend: entry.stickerResend,
        });
      }
      return true;
    } catch (error) {
      markOptimisticMessageFailed(entry.conversationId, retryMessage, entry.replyToMessageId, {
        fileResend: entry.fileResend,
        stickerResend: entry.stickerResend,
      });
      notifySendFailure(error, entry.conversationId);
      return false;
    }
    } finally {
      retryInFlightRef.current.delete(normalizedMessageId);
    }
  }, [
    activeConversation?.kind,
    activeConversation?.title,
    activeConversationIdRef,
    applyOutgoingThreadMessage,
    deliverOptimisticMessage,
    ensureLatestThreadWindow,
    markOptimisticMessageFailed,
    notifyApiError,
    notifySendFailure,
    setOptimisticAiQueuedStatus,
    userId,
  ]);

  // Д2-3: идентичность колбэка не меняется между рендерами — он уходит в каждый
  // пузырь ленты, и нестабильная ссылка отменяла memo у всех сообщений на каждом
  // обновлении состояния прокрутки/догрузки.
  const retryFailedMessageRef = useRef(retryFailedMessageImpl);
  retryFailedMessageRef.current = retryFailedMessageImpl;
  const retryingRef = useRef(new Set());
  const retryFailedMessage = useCallback(async (messageId) => {
    const id = String(messageId || '').trim();
    if (!id || retryingRef.current.has(id)) return false;
    retryingRef.current.add(id);
    try {
      return await retryFailedMessageRef.current(id);
    } finally {
      retryingRef.current.delete(id);
    }
  }, []);

  const drainingRef = useRef(false);
  const resumeFailedTexts = useCallback(async () => {
    if (drainingRef.current || !userId || ownerRef.current !== userId || window.navigator.onLine === false) return;
    drainingRef.current = true;
    try {
      for (const entries of failedMessagesRef.current.values()) {
        for (const [id, entry] of entries) {
          if (ownerRef.current !== userId || window.navigator.onLine === false) return;
          if (entry.retryOwner !== userId || !entry.clientMessageId || entry.fileResend || entry.stickerResend) continue;
          // Consume eligibility before awaiting: online and socket recovery often arrive together.
          entry.retryOwner = undefined;
          try {
            await retryFailedMessage(id);
          } catch {
            // Loading the latest thread can fail before a retry starts. Keep the failed bubble.
          }
        }
      }
    } finally {
      drainingRef.current = false;
    }
  }, [failedMessagesRef, retryFailedMessage, userId]);

  useEffect(() => {
    window.addEventListener('online', resumeFailedTexts);
    return () => window.removeEventListener('online', resumeFailedTexts);
  }, [resumeFailedTexts]);

  useEffect(() => {
    if (socketStatus === 'connected') void resumeFailedTexts();
  }, [resumeFailedTexts, socketStatus]);

  const handleComposerSend = useCallback(async () => sendMessage(), [sendMessage]);

  return {
    handleComposerSend,
    sendMessage,
    retryFailedMessage,
    discardFailedMessage,
    registerFailedOutgoingMessage,
  };
}
