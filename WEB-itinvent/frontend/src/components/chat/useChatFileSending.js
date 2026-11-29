import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { chatAPI } from '../../api/client';
import {
  buildChatUploadSignature,
  isChatMediaFile,
  prepareChatUploadFile,
  prepareChatUploadFiles,
} from './chatUploadPrep';
import {
  CHAT_MAX_FILE_BYTES,
  CHAT_MAX_FILE_COUNT,
  formatFileSize,
  isArchiveFile,
} from './chatHelpers';

const CHAT_ARCHIVE_UPLOAD_WARNING = 'Архивы (.zip, .rar, .7z, .tar, .gz) нельзя отправлять в чат.';
const CHAT_SEND_MEDIA_AS_FILES_MAX_BYTES = 25 * 1024 * 1024;
const CHAT_SEND_MEDIA_AS_FILES_SIZE_WARNING = 'Суммарный размер оригиналов превышает 25 МБ.';
const CHAT_EDITED_MEDIA_ORIGINAL_WARNING = 'Сбросьте изменения фотографии, чтобы отправить оригинал.';

export const buildChatSendUploadItems = (items, sendMediaAsFiles = false) => (
  (Array.isArray(items) ? items : []).map((item) => {
    const originalFile = item?.originalFile || item?.file || null;
    if (!sendMediaAsFiles || item?.imageEdit || !isChatMediaFile(originalFile)) return item;
    const originalSize = Number(originalFile?.size || 0);
    return {
      ...item,
      originalFile,
      file: originalFile,
      transferFile: originalFile,
      originalSize,
      preparedSize: originalSize,
      transferSize: originalSize,
      finalSize: originalSize,
      imageWidth: Number(item?.originalImageWidth || 0) || item?.imageWidth || 0,
      imageHeight: Number(item?.originalImageHeight || 0) || item?.imageHeight || 0,
      transferEncoding: 'identity',
      media_kind: 'file',
      mediaKind: 'file',
      wasPrepared: false,
      imageWasPrepared: false,
      transportWasPrepared: false,
      changedFormat: false,
    };
  })
);

const getChatUploadItemsTotalBytes = (items) => (
  (Array.isArray(items) ? items : []).reduce(
    (sum, item) => sum + Number(item?.transferSize || item?.transferFile?.size || item?.file?.size || 0),
    0,
  )
);

const getChatUploadItemsOriginalTotalBytes = (items) => (
  (Array.isArray(items) ? items : []).reduce(
    (sum, item) => sum + Number(item?.originalFile?.size || item?.originalSize || item?.file?.size || 0),
    0,
  )
);

export default function useChatFileSending({
  activeConversation,
  activeConversationId,
  applyOutgoingThreadMessage,
  ensureLatestThreadWindow,
  buildReplyPreview,
  cancelPendingInitialAnchor,
  createOptimisticFileMessage,
  fileCaption,
  fileInputRef,
  fileUploadAbortRef,
  loadChatDialogsModule,
  logChatDebug,
  mediaFileInputRef,
  notifyApiError,
  notifyWarning,
  patchThreadMessage,
  preparingFiles,
  registerFailedOutgoingMessage,
  removeThreadMessage,
  replyMessage,
  revokeObjectUrls,
  sendMediaAsFiles,
  selectedFiles,
  selectedUploadItems,
  sendingFiles,
  setComposerMenuAnchor,
  setEmojiAnchorEl,
  setFileCaption,
  setFileDialogOpen,
  setFileUploadProgress,
  setOptimisticAiQueuedStatus,
  setPreparingFiles,
  setReplyMessage,
  setSendMediaAsFiles,
  setSelectedUploadItems,
  setSendingFiles,
  setThreadMenuAnchor,
}) {
  const failedUploadsRef = useRef(new Map());
  const restoredAttemptRef = useRef(null);
  const [recoveryVersion, setRecoveryVersion] = useState(0);
  const retainFailedUpload = useCallback((conversationId, snapshot) => {
    const queue = failedUploadsRef.current.get(conversationId) || [];
    failedUploadsRef.current.set(conversationId, [...queue, snapshot]);
    setRecoveryVersion(value => value + 1);
  }, []);
  const mountedRef = useRef(true);
  const preparationGenerationRef = useRef(0);
  // Ref-guard: preparingFiles is render state and updates a tick later — two
  // rapid queueSelectedFiles calls would both pass the state guard and the
  // loser's prepared items would be silently dropped from the selection.
  const preparingBusyRef = useRef(false);
  useLayoutEffect(() => {
    preparationGenerationRef.current += 1;
    return () => { preparationGenerationRef.current += 1; };
  }, [activeConversationId]);
  const beginPreparation = useCallback(() => {
    const generation = preparationGenerationRef.current;
    return () => mountedRef.current && preparationGenerationRef.current === generation;
  }, []);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    const queue = failedUploadsRef.current.get(activeConversationId);
    const snapshot = queue?.[0];
    if (!snapshot || sendingFiles || selectedUploadItems.length) return;
    if (queue.length > 1) failedUploadsRef.current.set(activeConversationId, queue.slice(1));
    else failedUploadsRef.current.delete(activeConversationId);
    setSelectedUploadItems(snapshot.items);
    restoredAttemptRef.current = { items: snapshot.items, conversationId: activeConversationId, attempt: snapshot.attempt };
    setFileCaption(snapshot.caption);
    setSendMediaAsFiles(snapshot.asFiles);
    if (snapshot.reply && !replyMessage) setReplyMessage(snapshot.reply);
    setFileDialogOpen(true);
  }, [activeConversationId, recoveryVersion, sendingFiles, selectedUploadItems.length,
    setSelectedUploadItems, setFileCaption, setSendMediaAsFiles, setFileDialogOpen, replyMessage, setReplyMessage]);

  const queueSelectedFiles = useCallback(async (files, options = {}) => {
    if (preparingFiles || sendingFiles || preparingBusyRef.current) return false;
    const isCurrent = beginPreparation();

    const incomingFiles = Array.from(files || []).filter(Boolean);
    if (incomingFiles.length === 0) return false;

    const existingItems = Array.isArray(selectedUploadItems) ? selectedUploadItems : [];
    const archiveFiles = incomingFiles.filter((file) => isArchiveFile(file));
    if (archiveFiles.length > 0) {
      notifyWarning?.(CHAT_ARCHIVE_UPLOAD_WARNING);
    }
    const allowedIncomingFiles = incomingFiles.filter((file) => !isArchiveFile(file));
    if (allowedIncomingFiles.length === 0) {
      if (existingItems.length > 0) setFileDialogOpen(true);
      return false;
    }
    const seenSignatures = new Set(
      existingItems
        .map((item) => String(item?.signature || buildChatUploadSignature(item?.file || item)).trim())
        .filter(Boolean),
    );
    const uniqueIncomingFiles = allowedIncomingFiles.filter((file) => {
      const signature = buildChatUploadSignature(file);
      if (!signature || (!options.allowDuplicates && seenSignatures.has(signature))) {
        return false;
      }
      seenSignatures.add(signature);
      return true;
    });

    if (uniqueIncomingFiles.length === 0) {
      if (existingItems.length > 0) {
        setFileDialogOpen(true);
        notifyWarning?.('Эти файлы уже добавлены.');
      }
      return false;
    }

    if ((existingItems.length + uniqueIncomingFiles.length) > CHAT_MAX_FILE_COUNT) {
      // C5: media-only selections are allowed past the per-message limit —
      // sendFiles splits them into albums of CHAT_MAX_FILE_COUNT.
      const nextItemsAllMedia = [...existingItems, ...uniqueIncomingFiles].every(
        (item) => isChatMediaFile(item?.originalFile || item?.file || item),
      );
      if (!nextItemsAllMedia) {
        notifyWarning?.(`Можно отправить не более ${CHAT_MAX_FILE_COUNT} файлов за один раз.`);
        return false;
      }
    }

    const hasRequestedMediaMode = typeof options?.sendMediaAsFiles === 'boolean';
    const requestedMediaAsFiles = options?.sendMediaAsFiles === true;
    const requestedOriginalTotalBytes = (
      getChatUploadItemsOriginalTotalBytes(existingItems)
      + uniqueIncomingFiles.reduce((sum, file) => sum + Number(file?.size || 0), 0)
    );
    const canUseRequestedOriginalMode = (
      requestedMediaAsFiles
      && requestedOriginalTotalBytes <= CHAT_SEND_MEDIA_AS_FILES_MAX_BYTES
    );
    if (requestedMediaAsFiles && !canUseRequestedOriginalMode) {
      notifyWarning?.(CHAT_SEND_MEDIA_AS_FILES_SIZE_WARNING);
    }

    setFileDialogOpen(true);
    if (existingItems.length === 0 || (hasRequestedMediaMode && !canUseRequestedOriginalMode)) {
      setSendMediaAsFiles(false);
    }
    preparingBusyRef.current = true;
    setPreparingFiles(true);
    setFileUploadProgress(0);

    try {
      const optimisticTotalBytes = (
        existingItems.reduce((sum, item) => sum + Number(item?.file?.size || 0), 0)
        + uniqueIncomingFiles.reduce((sum, file) => sum + Number(file?.size || 0), 0)
      );
      const prepareOptions = optimisticTotalBytes > CHAT_MAX_FILE_BYTES
        ? { forcePrepare: true, prepareAboveBytes: 0 }
        : {};
      const preparedResult = await prepareChatUploadFiles(
        uniqueIncomingFiles,
        prepareOptions,
      );
      if (!isCurrent()) return false;
      const preparedItems = Array.isArray(preparedResult?.items) ? preparedResult.items : [];
      const nextItems = [...existingItems, ...preparedItems];
      const totalBytes = nextItems.reduce((sum, item) => sum + Number(item?.file?.size || 0), 0);
      if (totalBytes > CHAT_MAX_FILE_BYTES) {
        notifyWarning?.(`Суммарный размер файлов после подготовки превышает ${formatFileSize(CHAT_MAX_FILE_BYTES)}.`);
        return false;
      }
      setSelectedUploadItems(nextItems);
      if (hasRequestedMediaMode) {
        const hasMedia = nextItems.some((item) => isChatMediaFile(item?.originalFile || item?.file));
        setSendMediaAsFiles(Boolean(hasMedia && canUseRequestedOriginalMode));
      }
      return true;
    } catch {
      if (!isCurrent()) return false;
      notifyWarning?.('Не удалось подготовить файлы к отправке.');
      return false;
    } finally {
      preparingBusyRef.current = false;
      if (mountedRef.current) setPreparingFiles(false);
    }
  }, [
    beginPreparation,
    notifyWarning,
    preparingFiles,
    selectedUploadItems,
    sendingFiles,
    setFileDialogOpen,
    setFileUploadProgress,
    setPreparingFiles,
    setSendMediaAsFiles,
    setSelectedUploadItems,
  ]);

  const changeSendMediaAsFiles = useCallback((nextValue) => {
    if (preparingFiles || sendingFiles) return false;
    const checked = Boolean(nextValue);
    if (checked) {
      if (selectedUploadItems.some((item) => Boolean(item?.imageEdit))) {
        notifyWarning?.(CHAT_EDITED_MEDIA_ORIGINAL_WARNING);
        return false;
      }
      if (getChatUploadItemsOriginalTotalBytes(selectedUploadItems) > CHAT_SEND_MEDIA_AS_FILES_MAX_BYTES) {
        notifyWarning?.(CHAT_SEND_MEDIA_AS_FILES_SIZE_WARNING);
        return false;
      }
    }
    setSendMediaAsFiles(checked);
    return true;
  }, [
    notifyWarning,
    preparingFiles,
    selectedUploadItems,
    sendingFiles,
    setSendMediaAsFiles,
  ]);

  const applySelectedImageEdit = useCallback(async (fileIndex, payload = {}) => {
    if (preparingFiles || sendingFiles || preparingBusyRef.current || !payload?.file) return false;
    const isCurrent = beginPreparation();
    const normalizedIndex = Number(fileIndex);
    if (!Number.isInteger(normalizedIndex) || normalizedIndex < 0) return false;
    const currentItem = selectedUploadItems[normalizedIndex];
    if (!currentItem) return false;

    preparingBusyRef.current = true;
    setPreparingFiles(true);
    try {
      const preparedEditedItem = await prepareChatUploadFile(payload.file);
      if (!isCurrent()) return false;
      const nextItems = selectedUploadItems.map((item, index) => {
        if (index !== normalizedIndex) return item;
        return {
          ...preparedEditedItem,
          signature: item?.signature || preparedEditedItem?.signature,
          originalFile: item?.originalFile || item?.file || payload.file,
          originalSize: Number(item?.originalSize || item?.originalFile?.size || item?.file?.size || 0),
          imageEdit: {
            recipe: payload?.recipe || { version: 1, operations: [] },
            revision: Number(item?.imageEdit?.revision || 0) + 1,
          },
        };
      });
      if (getChatUploadItemsTotalBytes(nextItems) > CHAT_MAX_FILE_BYTES) {
        notifyWarning?.(`Суммарный размер файлов после редактирования превышает ${formatFileSize(CHAT_MAX_FILE_BYTES)}.`);
        return false;
      }
      setSelectedUploadItems(nextItems);
      setSendMediaAsFiles(false);
      return true;
    } catch {
      if (!isCurrent()) return false;
      notifyWarning?.('Не удалось подготовить отредактированное фото к отправке.');
      return false;
    } finally {
      preparingBusyRef.current = false;
      if (mountedRef.current) setPreparingFiles(false);
    }
  }, [
    beginPreparation,
    notifyWarning,
    preparingFiles,
    selectedUploadItems,
    sendingFiles,
    setPreparingFiles,
    setSendMediaAsFiles,
    setSelectedUploadItems,
  ]);

  const resetSelectedImageEdit = useCallback(async (fileIndex) => {
    if (preparingFiles || sendingFiles || preparingBusyRef.current) return false;
    const isCurrent = beginPreparation();
    const normalizedIndex = Number(fileIndex);
    if (!Number.isInteger(normalizedIndex) || normalizedIndex < 0) return false;
    const currentItem = selectedUploadItems[normalizedIndex];
    const originalFile = currentItem?.originalFile || null;
    if (!currentItem || !originalFile) return false;

    preparingBusyRef.current = true;
    setPreparingFiles(true);
    try {
      const restoredItem = await prepareChatUploadFile(originalFile);
      if (!isCurrent()) return false;
      const nextItems = selectedUploadItems.map((item, index) => (
        index === normalizedIndex
          ? {
            ...restoredItem,
            signature: item?.signature || restoredItem?.signature,
            originalFile,
            originalSize: Number(originalFile?.size || 0),
          }
          : item
      ));
      setSelectedUploadItems(nextItems);
      return true;
    } catch {
      if (!isCurrent()) return false;
      notifyWarning?.('Не удалось восстановить исходное фото.');
      return false;
    } finally {
      preparingBusyRef.current = false;
      if (mountedRef.current) setPreparingFiles(false);
    }
  }, [
    beginPreparation,
    notifyWarning,
    preparingFiles,
    selectedUploadItems,
    sendingFiles,
    setPreparingFiles,
    setSelectedUploadItems,
  ]);

  const handleSelectFiles = useCallback((event, options) => {
    if (preparingFiles || sendingFiles) return;
    const files = Array.from(event?.target?.files || []);
    if (event?.target) event.target.value = '';
    void queueSelectedFiles(files, options);
  }, [preparingFiles, queueSelectedFiles, sendingFiles]);

  const openFilePicker = useCallback(() => {
    void loadChatDialogsModule();
    setThreadMenuAnchor(null);
    setComposerMenuAnchor(null);
    setEmojiAnchorEl(null);
    if (preparingFiles || sendingFiles) return;
    if (selectedFiles.length > 0) {
      setFileDialogOpen(true);
      return;
    }
    fileInputRef.current?.click?.();
  }, [
    fileInputRef,
    loadChatDialogsModule,
    preparingFiles,
    selectedFiles.length,
    sendingFiles,
    setComposerMenuAnchor,
    setEmojiAnchorEl,
    setFileDialogOpen,
    setThreadMenuAnchor,
  ]);

  const openMediaPicker = useCallback(() => {
    void loadChatDialogsModule();
    setComposerMenuAnchor(null);
    setEmojiAnchorEl(null);
    if (preparingFiles || sendingFiles) return;
    if (selectedFiles.length > 0) {
      setFileDialogOpen(true);
      return;
    }
    mediaFileInputRef.current?.click?.();
  }, [
    loadChatDialogsModule,
    mediaFileInputRef,
    preparingFiles,
    selectedFiles.length,
    sendingFiles,
    setComposerMenuAnchor,
    setEmojiAnchorEl,
    setFileDialogOpen,
  ]);

  const sendFiles = useCallback(async ({ groupMedia = true } = {}) => {
    const conversationId = String(activeConversationId || '').trim();
    if (!conversationId || selectedFiles.length === 0 || preparingFiles || sendingFiles) return;

    // Capture current state into local variables before clearing UI
    const snapshotUploadItems = buildChatSendUploadItems(selectedUploadItems, sendMediaAsFiles);
    const snapshotCaption = fileCaption;
    const restored = restoredAttemptRef.current;
    const uploadAttempt = restored?.items === selectedUploadItems && restored.conversationId === conversationId
      ? (restored.attempt || {}) : {};
    if (
      sendMediaAsFiles
      && getChatUploadItemsOriginalTotalBytes(selectedUploadItems) > CHAT_SEND_MEDIA_AS_FILES_MAX_BYTES
    ) {
      setSendMediaAsFiles(false);
      notifyWarning?.(CHAT_SEND_MEDIA_AS_FILES_SIZE_WARNING);
      return;
    }
    const totalBytes = getChatUploadItemsTotalBytes(snapshotUploadItems);
    if (totalBytes > CHAT_MAX_FILE_BYTES) {
      notifyWarning?.(`Суммарный размер файлов превышает ${formatFileSize(CHAT_MAX_FILE_BYTES)}.`);
      return;
    }
    const abortController = typeof AbortController === 'function' ? new AbortController() : null;
    const draftReplyMessage = replyMessage ? { ...replyMessage } : null;
    const draftReplyPreview = buildReplyPreview(draftReplyMessage);

    // C5: a media-only selection larger than one album is sent as sequential
    // messages of CHAT_MAX_FILE_COUNT attachments, keeping the original order.
    const isMediaAlbum = snapshotUploadItems.every(
      (item) => isChatMediaFile(item?.originalFile || item?.file),
    );
    const albumChunks = [];
    if (!groupMedia && isMediaAlbum) {
      snapshotUploadItems.forEach((item) => albumChunks.push([item]));
    } else if (snapshotUploadItems.length > CHAT_MAX_FILE_COUNT) {
      if (!isMediaAlbum) {
        notifyWarning?.(`Можно отправить не более ${CHAT_MAX_FILE_COUNT} файлов за один раз.`);
        return;
      }
      for (let index = 0; index < snapshotUploadItems.length; index += CHAT_MAX_FILE_COUNT) {
        albumChunks.push(snapshotUploadItems.slice(index, index + CHAT_MAX_FILE_COUNT));
      }
    } else {
      albumChunks.push(snapshotUploadItems);
    }
    const isAlbumSend = albumChunks.length > 1;
    const optimisticMessages = albumChunks.map((chunkItems, chunkIndex) => createOptimisticFileMessage({
      conversationId,
      files: chunkItems.map((item) => item?.file).filter(Boolean),
      mediaKinds: chunkItems.map((item) => item?.media_kind || item?.mediaKind || ''),
      mediaDimensions: chunkItems.map((item) => (
        Number(item?.imageWidth || 0) > 0 && Number(item?.imageHeight || 0) > 0
          ? { width: Number(item.imageWidth), height: Number(item.imageHeight) }
          : null
      )),
      body: chunkIndex === 0 ? snapshotCaption : '',
      replyPreview: chunkIndex === 0 ? draftReplyPreview : null,
    }));
    fileUploadAbortRef.current = abortController;

    // Clear UI immediately — dialog closes, composer is free
    setSelectedUploadItems([]);
    setFileCaption('');
    setFileDialogOpen(false);
    setSendMediaAsFiles(false);
    setFileUploadProgress(0);
    setReplyMessage(null);
    setSendingFiles(true);

    // Object URLs stay alive while a failed ⚠ bubble still shows previews.
    const settledOptimisticIds = new Set();
    try {
      // R20: close the newer-messages gap before the optimistic bubbles land so
      // they sit after the real tail of the history.
      await ensureLatestThreadWindow?.();
      optimisticMessages.forEach((optimisticMessage, index) => {
        if (!optimisticMessage) return;
        applyOutgoingThreadMessage(conversationId, optimisticMessage, {
          scroll: index === 0,
          scrollSource: 'sendFiles',
        });
      });
      for (let chunkIndex = 0; chunkIndex < albumChunks.length; chunkIndex += 1) {
        const chunkItems = albumChunks[chunkIndex];
        const optimisticMessage = optimisticMessages[chunkIndex];
        try {
          const serverMessage = await chatAPI.sendFiles(conversationId, chunkItems, {
            uploadAttempt: isAlbumSend ? {} : uploadAttempt,
            client_message_id: optimisticMessage?.client_message_id
              || chunkItems[0]?.voiceClientMessageId
              || undefined,
            body: chunkIndex === 0 ? snapshotCaption : '',
            reply_to_message_id: chunkIndex === 0 ? (draftReplyMessage?.id || undefined) : undefined,
            signal: abortController?.signal,
            onUploadProgress: (progressEvent) => {
              const loaded = Number(progressEvent?.loaded || 0);
              const total = Number(progressEvent?.total || totalBytes || 0);
              if (total <= 0) return;
              const nextProgress = Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
              if (optimisticMessage?.id) {
                patchThreadMessage(optimisticMessage.id, { uploadProgress: nextProgress });
              }
            },
          });
          if (chunkIndex === 0) {
            cancelPendingInitialAnchor();
            logChatDebug('sendFiles:autoScroll', {
              conversationId,
            });
          }
          if (serverMessage?.id) {
            settledOptimisticIds.add(optimisticMessage?.id);
            applyOutgoingThreadMessage(conversationId, serverMessage, {
              replaceId: optimisticMessage?.id,
              scroll: chunkIndex === 0,
              scrollSource: 'sendFiles:server',
            });
            if (activeConversation?.kind === 'ai') {
              setOptimisticAiQueuedStatus(conversationId, activeConversation?.title);
            }
          } else if (optimisticMessage?.id) {
            if (isAlbumSend) {
              registerFailedOutgoingMessage(conversationId, optimisticMessage, {
                replyToMessageId: draftReplyMessage?.id,
                fileResend: { uploadItems: chunkItems },
              });
            } else {
              settledOptimisticIds.add(optimisticMessage.id);
              removeThreadMessage(optimisticMessage.id);
            }
          }
        } catch (error) {
          const canceled = String(error?.code || '') === 'ERR_CANCELED';
          if (optimisticMessage?.id) {
            if (isAlbumSend && !canceled) {
              registerFailedOutgoingMessage(conversationId, optimisticMessage, {
                replyToMessageId: draftReplyMessage?.id,
                fileResend: { uploadItems: chunkItems },
              });
            } else {
              settledOptimisticIds.add(optimisticMessage.id);
              removeThreadMessage(optimisticMessage.id);
            }
          }
          if (!canceled && mountedRef.current) {
            if (!isAlbumSend) {
              retainFailedUpload(conversationId, {
                items: [...selectedUploadItems], caption: snapshotCaption, asFiles: sendMediaAsFiles,
                reply: draftReplyMessage,
                attempt: uploadAttempt,
              });
            }
            notifyApiError(error, 'Не удалось отправить файлы в чат.');
          }
        }
      }
    } catch (error) {
      // A failure before the per-chunk loop (e.g. ensureLatestThreadWindow
      // 429/503) lands here: no optimistic bubbles were applied, so restore
      // the selection instead of losing it and surface the error.
      optimisticMessages.forEach((optimisticMessage) => {
        if (!settledOptimisticIds.has(optimisticMessage?.id)) {
          revokeObjectUrls(optimisticMessage?.optimisticObjectUrls);
        }
      });
      const canceled = String(error?.code || '') === 'ERR_CANCELED';
      if (!canceled && mountedRef.current) {
        retainFailedUpload(conversationId, {
          items: [...selectedUploadItems], caption: snapshotCaption, asFiles: sendMediaAsFiles,
          reply: draftReplyMessage,
          attempt: uploadAttempt,
        });
        notifyApiError(error, 'Не удалось отправить файлы в чат.');
      }
    } finally {
      optimisticMessages.forEach((optimisticMessage) => {
        if (settledOptimisticIds.has(optimisticMessage?.id)) {
          revokeObjectUrls(optimisticMessage?.optimisticObjectUrls);
        }
      });
      fileUploadAbortRef.current = null;
      setSendingFiles(false);
      setFileUploadProgress(0);
    }
  }, [
    activeConversation?.kind,
    activeConversation?.title,
    activeConversationId,
    applyOutgoingThreadMessage,
    ensureLatestThreadWindow,
    buildReplyPreview,
    cancelPendingInitialAnchor,
    createOptimisticFileMessage,
    fileCaption,
    fileUploadAbortRef,
    logChatDebug,
    notifyApiError,
    patchThreadMessage,
    preparingFiles,
    registerFailedOutgoingMessage,
    removeThreadMessage,
    retainFailedUpload,
    replyMessage,
    revokeObjectUrls,
    sendMediaAsFiles,
    selectedFiles,
    selectedUploadItems,
    sendingFiles,
    setFileCaption,
    setFileDialogOpen,
    setFileUploadProgress,
    setOptimisticAiQueuedStatus,
    setReplyMessage,
    setSendMediaAsFiles,
    setSelectedUploadItems,
    setSendingFiles,
  ]);

  const sendVoiceFile = useCallback(async ({ file, duration, mimeType }) => {
    const conversationId = String(activeConversationId || '').trim();
    if (!conversationId || !file || sendingFiles) return;
    const clientMessageId = globalThis.crypto?.randomUUID?.()
      || `voice-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const items = [{ file, originalFile: file, media_kind: 'audio', duration_seconds: duration,
      mime_type: mimeType || file.type || 'audio/webm', voiceClientMessageId: clientMessageId }];
    // Share the abort slot with file sends so the composer cancel control and
    // the sendingFiles guard coordinate voice uploads like any other upload.
    const abortController = typeof AbortController === 'function' ? new AbortController() : null;
    fileUploadAbortRef.current = abortController;
    setSendingFiles(true);
    try {
      // R20: same no-gap rule — reach the latest window before the voice send.
      await ensureLatestThreadWindow?.();
      const message = await chatAPI.sendFiles(conversationId, items, {
        client_message_id: clientMessageId,
        signal: abortController?.signal,
      });
      if (message?.id && mountedRef.current) applyOutgoingThreadMessage(conversationId, message);
    } catch (error) {
      if (!mountedRef.current) return;
      if (String(error?.code || '') === 'ERR_CANCELED') return;
      retainFailedUpload(conversationId, { items, caption: '', asFiles: false, reply: null });
      notifyApiError(error, 'Не удалось отправить голосовое сообщение. Запись сохранена для повтора.');
    } finally {
      if (fileUploadAbortRef.current === abortController) fileUploadAbortRef.current = null;
      if (mountedRef.current) setSendingFiles(false);
    }
  }, [activeConversationId, applyOutgoingThreadMessage, ensureLatestThreadWindow, fileUploadAbortRef, notifyApiError, retainFailedUpload, sendingFiles, setSendingFiles]);

  const closeFileDialog = useCallback(() => {
    if (preparingFiles || sendingFiles) return;
    setFileDialogOpen(false);
    setSendMediaAsFiles(false);
    setSelectedUploadItems([]);
    setFileCaption('');
    setFileUploadProgress(0);
  }, [
    preparingFiles,
    sendingFiles,
    setFileCaption,
    setFileDialogOpen,
    setFileUploadProgress,
    setSendMediaAsFiles,
    setSelectedUploadItems,
  ]);

  const clearSelectedFiles = useCallback(() => {
    if (preparingFiles || sendingFiles) return;
    setFileDialogOpen(false);
    setSendMediaAsFiles(false);
    setSelectedUploadItems([]);
    setFileCaption('');
    setFileUploadProgress(0);
  }, [
    preparingFiles,
    sendingFiles,
    setFileCaption,
    setFileDialogOpen,
    setFileUploadProgress,
    setSendMediaAsFiles,
    setSelectedUploadItems,
  ]);

  const removeSelectedFile = useCallback((fileIndex) => {
    if (preparingFiles || sendingFiles) return;
    const normalizedIndex = Number(fileIndex);
    if (!Number.isInteger(normalizedIndex) || normalizedIndex < 0) return;
    setSelectedUploadItems((current) => {
      const next = (Array.isArray(current) ? current : []).filter((_, index) => index !== normalizedIndex);
      if (next.length === 0) {
        setFileDialogOpen(false);
        setFileCaption('');
        setFileUploadProgress(0);
        setSendMediaAsFiles(false);
      }
      return next;
    });
  }, [
    preparingFiles,
    sendingFiles,
    setFileCaption,
    setFileDialogOpen,
    setFileUploadProgress,
    setSendMediaAsFiles,
    setSelectedUploadItems,
  ]);

  return {
    applySelectedImageEdit,
    changeSendMediaAsFiles,
    clearSelectedFiles,
    closeFileDialog,
    handleSelectFiles,
    openFilePicker,
    openMediaPicker,
    queueSelectedFiles,
    removeSelectedFile,
    resetSelectedImageEdit,
    sendFiles,
    sendVoiceFile,
  };
}
