import { logChatDevice } from '../../diagnostics/chatDeviceLog';
import { useFocusEffect } from 'expo-router';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import * as chatApi from '../../api/chatApi';
import type { ChatAttachment, ChatMessage } from '../../api/types';
import { setChatAttachmentTransfer } from '../../chat/nativeChatAttachmentTransfers';
import { isAttachmentTransferAbort } from '../../chat/chatAttachmentTransfers';
import {
  collectThreadMedia,
  isImageChatAttachment,
  isMediaChatAttachment,
  mediaItemFromConversationAttachment,
  mergeChatMediaItems,
  type ChatMediaItem,
} from '../../chat/chatMedia';
import { toggleSelectedMessageId } from '../../chat/chatMessageSelection';
import {
  downloadChatAttachment,
  openNativeFile,
  shareNativeFile,
} from '../../files/nativeAttachmentDownloads';
import { formatApiError } from '../../api/formatError';
import { normalizeMyFilesRetention } from '../../myFiles/nativeMyFilesModel';
import { showNativeToast } from '../../components/nativeToast';
import type { ChatAttachmentTransfer } from '../../components/chat/ChatDocumentAttachment';
import type { FailedAttachmentAction } from './NativeChatThreadScreen';

/** Attachment row actions: download/open/share/save transfers, media viewer,
 * manifest pagination and the actions sheet target. */
export function useThreadAttachments({
  conversationId,
  offlineMode,
  userId,
  canRead,
  mountedRef,
  accumulatedMessagesRef,
  messagesRef,
  attachmentTransfersRef,
  downloadControllersRef,
  setAttachmentTransfers,
  selectedMessageIdsLength,
  setSelectedMessageIds,
  cancelPendingAttachmentUpload,
  retryPendingAttachmentUpload,
}: {
  conversationId: string;
  offlineMode: boolean;
  userId?: number;
  canRead: boolean;
  mountedRef: MutableRefObject<boolean>;
  accumulatedMessagesRef: MutableRefObject<ChatMessage[]>;
  messagesRef: MutableRefObject<ChatMessage[]>;
  attachmentTransfersRef: MutableRefObject<Record<string, ChatAttachmentTransfer>>;
  downloadControllersRef: MutableRefObject<Map<string, AbortController>>;
  setAttachmentTransfers: Dispatch<SetStateAction<Record<string, ChatAttachmentTransfer>>>;
  selectedMessageIdsLength: number;
  setSelectedMessageIds: Dispatch<SetStateAction<string[]>>;
  cancelPendingAttachmentUpload: (message: ChatMessage) => void;
  retryPendingAttachmentUpload: (message: ChatMessage) => void;
}) {
  const mediaManifestGenerationRef = useRef(0);
  const mediaManifestRequestRef = useRef(0);
  const mediaManifestLoadingRef = useRef<{ cursor?: string; pending: Promise<boolean> } | null>(null);
  const mediaManifestSeen = useRef(new Set<string>());
  const [canLoadOlderMedia, setCanLoadOlderMedia] = useState(false);
  const mediaManifestHasMoreRef = useRef(false);
  const mediaManifestCursorRef = useRef<string | null>(null);
  const mediaManifestKindRef = useRef<'image' | 'video'>('image');
  const failedAttachmentActionsRef = useRef(new Map<string, FailedAttachmentAction>());
  const [mediaViewer, setMediaViewer] = useState<ChatMediaItem | null>(null);
  const [mediaViewerItems, setMediaViewerItems] = useState<ChatMediaItem[] | null>(null);
  const [attachmentActionTarget, setAttachmentActionTarget] = useState<{
    message: ChatMessage;
    attachment: ChatAttachment;
  } | null>(null);
  // «Сохранить в Мои файлы» always goes through the retention picker first:
  // the backend requires an explicit retention_days and the picker is the
  // only legitimate source of it.
  const [saveToMyFilesTarget, setSaveToMyFilesTarget] = useState<{
    message: ChatMessage;
    attachment: ChatAttachment;
  } | null>(null);

  const scope = useMemo(() => ({ userId, conversationId, canRead }), [userId, conversationId, canRead]);
  const current = useRef(scope);
  const focused = useRef(false);
  const isOffline = useRef(offlineMode);

  const cancelDownloads = useCallback((targetId?: string) => {
    const controllers = downloadControllersRef.current;
    const ids = targetId === undefined
      ? new Set(controllers.keys())
      : new Set(controllers.has(targetId) ? [targetId] : []);
    if (!ids.size) return;
    for (const id of ids) {
      const controller = controllers.get(id);
      controllers.delete(id);
      controller?.abort();
    }
    setAttachmentTransfers((prev) => {
      const next = { ...prev };
      for (const id of ids) {
        const transfer = next[id];
        if (transfer?.action === 'open' || transfer?.action === 'share') {
          next[id] = { ...transfer, status: 'cancelled', cancellable: false };
        }
      }
      return next;
    });
  }, [downloadControllersRef, setAttachmentTransfers]);

  useLayoutEffect(() => {
    isOffline.current = offlineMode;
    if (offlineMode) setSaveToMyFilesTarget(null);
    return cancelDownloads;
  }, [offlineMode, cancelDownloads]);

  useLayoutEffect(() => {
    current.current = scope;
    return () => {
      cancelDownloads();
      failedAttachmentActionsRef.current.clear();
      setAttachmentActionTarget(null);
      setSaveToMyFilesTarget(null);
      setMediaViewer(null);
      setMediaViewerItems(null);
      mediaManifestGenerationRef.current += 1;
      setAttachmentTransfers((prev) => Object.fromEntries(
        Object.entries(prev).filter(([, value]) => value.action === 'upload'),
      ));
    };
  }, [scope, cancelDownloads, setAttachmentTransfers]);

  useFocusEffect(useCallback(() => {
    focused.current = true;
    return () => {
      focused.current = false;
      cancelDownloads();
    };
  }, [cancelDownloads]));

  const requestSaveToMyFiles = useCallback((message: ChatMessage, attachment: ChatAttachment) => {
    if (!focused.current || current.current !== scope || isOffline.current) return;
    if (attachmentTransfersRef.current[attachment.id]?.status === 'active') return;
    setSaveToMyFilesTarget({ message, attachment });
  }, [attachmentTransfersRef, scope]);

  const runAttachmentAction = useCallback(async (
    messageIdValue: string,
    attachment: ChatAttachment,
    action: 'open' | 'share' | 'save',
    options: { retentionDays?: number } = {},
  ) => {
    if (
      !focused.current
      || current.current !== scope
      || !scope.canRead
      || downloadControllersRef.current.has(attachment.id)
      || (action === 'save' && isOffline.current)
    ) return;
    if (attachmentTransfersRef.current[attachment.id]?.status === 'active') return;
    const controller = action === 'save' ? null : new AbortController();
    if (controller) {
      downloadControllersRef.current.set(attachment.id, controller);
    }
    failedAttachmentActionsRef.current.set(attachment.id, {
      messageId: messageIdValue,
      attachment,
      action,
      retentionDays: options.retentionDays,
    });
    setAttachmentTransfers((currentTransfers) => ({
      ...currentTransfers,
      [attachment.id]: {
        action,
        progress: action === 'save' ? null : 0,
        status: 'active',
        cancellable: Boolean(controller),
      },
    }));
    let completed = false;
    try {
      if (action === 'save') {
        // normalizeMyFilesRetention throws on a missing/invalid term — inside
        // the try so a programmer error degrades to a failed transfer instead
        // of an unhandled rejection, and the network is never hit without it.
        const retentionDays = normalizeMyFilesRetention(options.retentionDays);
        await chatApi.saveAttachmentToMyFiles(messageIdValue, attachment.id, retentionDays);
        if (mountedRef.current && current.current === scope) showNativeToast('Сохранено', 'Вложение добавлено в «Мои файлы».');
        completed = true;
        return;
      }
      const file = await downloadChatAttachment(attachment, {
        signal: controller?.signal,
        cacheOnly: isOffline.current,
        onProgress: (progress) => {
          if (!mountedRef.current || downloadControllersRef.current.get(attachment.id) !== controller) return;
          // Download ticks reach only the subscribed attachment row via the
          // external store — no screen rerender per progress frame.
          setChatAttachmentTransfer(attachment.id, {
            action,
            progress: progress.progress,
            status: 'active',
            cancellable: true,
          });
        },
      });
      if (!mountedRef.current || controller?.signal.aborted || downloadControllersRef.current.get(attachment.id) !== controller) return;
      if (action === 'share') {
        await shareNativeFile(file, attachment.file_name || 'hubit-file', attachment.mime_type, controller?.signal);
      } else {
        await openNativeFile(file, attachment.mime_type);
      }
      if (controller?.signal.aborted) return;
      completed = true;
    } catch (cause) {
      if (!mountedRef.current || current.current !== scope) return;
      if (controller && downloadControllersRef.current.get(attachment.id) !== controller) return;
      const cancelled = isAttachmentTransferAbort(cause, controller?.signal);
      setAttachmentTransfers((currentTransfers) => ({
        ...currentTransfers,
        [attachment.id]: {
          action,
          progress: currentTransfers[attachment.id]?.progress ?? 0,
          status: cancelled ? 'cancelled' : 'failed',
          cancellable: false,
        },
      }));
      if (!cancelled && action !== 'save' && (cause as { code?: string } | null)?.code === 'CHAT_CACHE_MISS') {
        showNativeToast('Нет подключения', 'Файл не сохранён на устройстве. Откройте его при наличии сети.');
      }
      // A failed «save» surfaces no row while the media viewer covers the
      // thread, so it also gets a toast — with the server detail (422/network)
      // instead of a bare status change the user may never see.
      if (action === 'save' && !cancelled && current.current === scope) {
        showNativeToast('Не удалось сохранить в «Мои файлы»', formatApiError(cause, 'Повторите попытку позже.'));
      }
    } finally {
      if (controller && downloadControllersRef.current.get(attachment.id) === controller) {
        downloadControllersRef.current.delete(attachment.id);
      }
      if (completed && mountedRef.current && current.current === scope) {
        failedAttachmentActionsRef.current.delete(attachment.id);
        setAttachmentTransfers((currentTransfers) => {
          if (!currentTransfers[attachment.id]) return currentTransfers;
          const next = { ...currentTransfers };
          delete next[attachment.id];
          return next;
        });
      }
    }
  }, [attachmentTransfersRef, downloadControllersRef, failedAttachmentActionsRef, mountedRef, scope, setAttachmentTransfers]);

  const cancelAttachmentTransfer = useCallback((message: ChatMessage, attachment: ChatAttachment) => {
    if (message.local_status === 'sending') {
      cancelPendingAttachmentUpload(message);
      return;
    }
    cancelDownloads(attachment.id);
  }, [cancelDownloads, cancelPendingAttachmentUpload]);

  const retryAttachmentTransfer = useCallback((message: ChatMessage, attachment: ChatAttachment) => {
    if (message.local_status === 'failed' || message.local_status === 'cancelled') {
      retryPendingAttachmentUpload(message);
      return;
    }
    const failedAction = failedAttachmentActionsRef.current.get(attachment.id);
    if (!failedAction) return;
    if (failedAction.action === 'save' && isOffline.current) return;
    void runAttachmentAction(failedAction.messageId, failedAction.attachment, failedAction.action, {
      retentionDays: failedAction.retentionDays,
    });
  }, [failedAttachmentActionsRef, retryPendingAttachmentUpload, runAttachmentAction]);

  const mediaManifestNextRetryAtRef = useRef(0);
  const loadMoreMediaManifest = useCallback((anchor?: string) => {
    if (offlineMode || !mediaManifestHasMoreRef.current || !focused.current || current.current !== scope) {
      return Promise.resolve(false);
    }
    // The local thread can be years behind the first manifest page. A swipe
    // at its edge needs the page immediately before this attachment.
    const cursor = anchor || mediaManifestCursorRef.current || undefined;
    const loading = mediaManifestLoadingRef.current;
    if (loading && (!anchor || loading.cursor === cursor)) return loading.pending;
    if (!anchor && Date.now() < mediaManifestNextRetryAtRef.current) return Promise.resolve(false);
    const generation = mediaManifestGenerationRef.current;
    const request = ++mediaManifestRequestRef.current;
    const ownsCursor = () => generation === mediaManifestGenerationRef.current && request === mediaManifestRequestRef.current;
    const pending = chatApi.getConversationAttachments(conversationId, {
      kind: mediaManifestKindRef.current, limit: 48, beforeAttachmentId: cursor,
    }).then(page => {
      if (!mountedRef.current || generation !== mediaManifestGenerationRef.current) return false;
      const entries = page.items.filter(entry => entry.id !== cursor);
      const nextItems = entries.map(entry => mediaItemFromConversationAttachment(entry, conversationId));
      if (nextItems.length) setMediaViewerItems(current => mergeChatMediaItems(current || [], nextItems));
      // The first page may arrive after an anchored swipe. Keep its newer
      // photos, but only the latest request controls pagination and retries.
      if (!ownsCursor()) return false;
      if (cursor) mediaManifestSeen.current.add(cursor);
      const next = page.next_before_attachment_id;
      const more = Boolean(page.has_more && nextItems.length && next && !mediaManifestSeen.current.has(next));
      if (more && next) mediaManifestSeen.current.add(next);
      mediaManifestHasMoreRef.current = more;
      setCanLoadOlderMedia(more);
      mediaManifestCursorRef.current = more ? next : null;
      return nextItems.length > 0;
    }).catch(() => {
      if (ownsCursor()) mediaManifestNextRetryAtRef.current = Date.now() + 5_000;
      return false;
    }).finally(() => {
      if (ownsCursor()) mediaManifestLoadingRef.current = null;
    });
    mediaManifestLoadingRef.current = { cursor, pending };
    return pending;
  }, [conversationId, mountedRef, offlineMode, scope]);

  const openMediaViewer = useCallback((
    nextItem: ChatMediaItem,
    galleryItems?: ChatMediaItem[],
  ) => {
    if (!focused.current || current.current !== scope || !scope.canRead) return;
    const imageKind = isImageChatAttachment(nextItem.attachment);
    mediaManifestGenerationRef.current += 1;
    mediaManifestLoadingRef.current = null;
    mediaManifestSeen.current.clear();
    mediaManifestNextRetryAtRef.current = 0;
    mediaManifestHasMoreRef.current = !offlineMode && !galleryItems;
    setCanLoadOlderMedia(mediaManifestHasMoreRef.current);
    mediaManifestCursorRef.current = null;
    mediaManifestKindRef.current = imageKind ? 'image' : 'video';
    logChatDevice('media_open', { image: imageKind });
    setMediaViewer(nextItem);
    // The gallery already supplied an ordered selection. Restarting at the
    // newest photo here walks the whole history for an old calendar date.
    if (galleryItems) {
      setMediaViewerItems(galleryItems);
      return;
    }
    const localCorpus = accumulatedMessagesRef.current.length
      ? accumulatedMessagesRef.current
      : messagesRef.current;
    const localItems = collectThreadMedia(localCorpus).filter((entry) => (
      isImageChatAttachment(entry.attachment) === imageKind
    ));
    setMediaViewerItems(mergeChatMediaItems(localItems, [nextItem]));
    if (!offlineMode) void loadMoreMediaManifest();
  }, [accumulatedMessagesRef, loadMoreMediaManifest, messagesRef, offlineMode, scope]);

  const closeMediaViewer = useCallback(() => {
    logChatDevice('media_close');
    mediaManifestGenerationRef.current += 1;
    mediaManifestLoadingRef.current = null;
    mediaManifestSeen.current.clear();
    setCanLoadOlderMedia(false);
    mediaManifestHasMoreRef.current = false;
    mediaManifestCursorRef.current = null;
    setMediaViewer(null);
    setMediaViewerItems(null);
  }, []);

  const openAttachmentActions = useCallback((message: ChatMessage, attachment: ChatAttachment) => {
    if (!focused.current || current.current !== scope || !scope.canRead) return;
    if (selectedMessageIdsLength) {
      setSelectedMessageIds((current) => toggleSelectedMessageId(current, message.id));
      return;
    }
    if (isMediaChatAttachment(attachment)) {
      openMediaViewer({ message, attachment });
      return;
    }
    setAttachmentActionTarget({ message, attachment });
  }, [openMediaViewer, scope, selectedMessageIdsLength, setSelectedMessageIds]);

  // Identical contract — keep one implementation so they cannot drift.
  const openAttachment = openAttachmentActions;

  return {
    offlineMode,
    mediaViewer,
    setMediaViewer,
    mediaViewerItems,
    attachmentActionTarget,
    setAttachmentActionTarget,
    saveToMyFilesTarget,
    setSaveToMyFilesTarget,
    requestSaveToMyFiles,
    runAttachmentAction,
    cancelAttachmentTransfer,
    retryAttachmentTransfer,
    loadMoreMediaManifest,
    canLoadOlderMedia: canLoadOlderMedia && !offlineMode,
    openMediaViewer,
    closeMediaViewer,
    openAttachmentActions,
    openAttachment,
  };
}
