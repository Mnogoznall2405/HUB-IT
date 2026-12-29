import { MailReadingOrderContext, messageWindow } from '../../mail/mailReadingOrder';
import { useMailQuickReplyDraft } from '../../mail/useMailQuickReplyDraft';
import { useUnsavedFormGuard } from '../../navigation/useUnsavedFormGuard';
import { createMailComposeTransfer } from '../../mail/nativeMailComposeTransfer';
import { NativeModal as Modal } from '../../components/ui/NativeModal';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import * as Crypto from 'expo-crypto';
import * as Print from 'expo-print';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, KeyboardAvoidingView, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { initialWindowMetrics, SafeAreaInsetsContext, SafeAreaView } from 'react-native-safe-area-context';
import {
  deleteMailMessage,
  getMailConversation,
  getMailFolderTree,
  getMailMessage,
  getMailMessageHeaders,
  markMailMessageRead,
  markMailMessageUnread,
  moveMailMessage,
  restoreMailMessage,
  sendMailMessage,
  setMailMessageFlag,
  setMailMessageImportance,
  summarizeMailMessage,
  type MailAttachment,
  type MailFolderNode,
  type MailMessageDetail,
  type MailMessageHeaders,
} from '../../api/mailApi';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { chatKeyboardAvoidingProps } from '../../chat/chatKeyboard';
import { hubRealtimeSocket } from '../../realtime/hubRealtimeSocket';
import { useFocusedRealtimeRefresh } from '../../realtime/useFocusedRealtimeRefresh';
import {
  formatNativeSnapshotSavedAt,
  readNativeEntitySnapshot,
  writeNativeEntitySnapshot,
} from '../../cache/nativeSnapshotCache';
import { NativeMailMessageCard } from '../../components/mail/NativeMailMessageCard';
import { NativeMailImageViewer } from '../../components/mail/NativeMailImageViewer';
import { NativeMailQuickReplyBar } from '../../components/mail/NativeMailQuickReplyBar';
import { getNativeMailAttachmentKind } from '../../mail/nativeMailAttachmentVisual';
import {
  buildNativeMailImageGallery,
  getVisibleNativeMailAttachments,
  nativeMailAttachmentReference,
  withNativeMailAttachmentPreview,
} from '../../mail/nativeMailAttachments';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import {
  downloadMailAttachment,
  hydrateNativeMailImages,
} from '../../mail/nativeMailFiles';
import { useMailAttachmentActions } from '../../mail/useMailAttachmentActions';
import { nativeMailComposeDestination } from '../../mail/nativeMailFeature';
import { buildNativeMailFolderOptions } from '../../mail/nativeMailFolders';
import { buildMailQuickReply, mailSubject } from '../../mail/nativeMailModel';
import { buildNativeMailPrintHtml } from '../../mail/nativeMailPrint';
import {
  clearPendingMailReadOverride,
  stagePendingMailReadOverride,
} from '../../mail/nativeMailReadOverrides';
import { publishNativeMailUnreadDelta } from '../../mail/nativeMailUnreadEvents';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens } from '../../theme/workspaceTokens';
import { AccountScreenScaffold, AccountSectionCard } from '../account/AccountChrome';
import { goBackOrReplace } from '../account/accountBack';

function first(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value || '').trim();
}

function parseMessageSequence(value: string | string[] | undefined): string[] {
  const source = first(value);
  if (!source || source.length > 32_000) return [];
  try {
    const parsed = JSON.parse(source);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 50);
  } catch {
    return [];
  }
}

function plural(value: number, one: string, few: string, many: string): string {
  const normalized = Math.abs(Math.trunc(value));
  const mod100 = normalized % 100;
  const mod10 = normalized % 10;
  if (mod100 >= 11 && mod100 <= 19) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

function quickReplyIdempotencyKey(): string {
  return Crypto.randomUUID?.()
    || `mail-quick-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

export function NativeMailMessageScreen() {
  const params = useLocalSearchParams<{ messageId?: string | string[]; mailboxId?: string | string[]; folder?: string | string[] }>();
  const { user } = useAuth();
  return <NativeMailMessageContent key={JSON.stringify([user?.id, first(params.mailboxId), first(params.messageId), first(params.folder)])} />;
}

function NativeMailMessageContent() {
  const params = useLocalSearchParams<{ messageId?: string | string[]; mailboxId?: string | string[]; folder?: string | string[]; sequence?: string | string[] }>();
  const messageId = first(params.messageId);
  const mailboxIdParam = first(params.mailboxId);
  const folderParam = first(params.folder);
  const { user, hasPermission, offlineMode } = useAuth();
  const readingOrder = useContext(MailReadingOrderContext);
  const sequence = useMemo(() => {
    const fallback = parseMessageSequence(params.sequence);
    const saved = readingOrder?.current;
    if (saved && saved.userId === user?.id && saved.mailboxId === mailboxIdParam && saved.folder === folderParam
      && saved.ids.includes(messageId) && JSON.stringify(messageWindow(saved.ids, messageId)) === JSON.stringify(fallback)) {
      return saved.ids;
    }
    return fallback;
  }, [folderParam, mailboxIdParam, messageId, params.sequence, readingOrder, user?.id]);
  const sequenceIndex = sequence.indexOf(messageId);
  const previousMessageId = sequenceIndex > 0 ? sequence[sequenceIndex - 1] : '';
  const nextMessageId = sequenceIndex >= 0 && sequenceIndex < sequence.length - 1 ? sequence[sequenceIndex + 1] : '';
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const safeInsets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const safeAreaBottom = safeInsets?.bottom || 0;
  const allowed = hasPermission('mail.access');
  const [message, setMessage] = useState<MailMessageDetail | null>(null);
  const [folderTree, setFolderTree] = useState<MailFolderNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [cachedAt, setCachedAt] = useState(0);
  const [operationBusy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [moveOpen, setMoveOpen] = useState(false);
  const [fileActionsOpen, setFileActionsOpen] = useState(false);
  const [moveTargetsRequested, setMoveTargetsRequested] = useState(false);
  const [textMode, setTextMode] = useState(false);
  const [headersOpen, setHeadersOpen] = useState(false);
  const [headersLoading, setHeadersLoading] = useState(false);
  const [headers, setHeaders] = useState<MailMessageHeaders>({ items: [] });
  const [summary, setSummary] = useState('');
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [summaryError, setSummaryError] = useState('');
  const summaryRequest = useRef<AbortController | null>(null);
  const summaryDisabled = summaryLoading || (offlineMode && !summary);
  useLayoutEffect(() => () => summaryRequest.current?.abort(), []);
  const [threadStats, setThreadStats] = useState<{ messages: number; unread: number } | null>(null);
  const reduceMotion = useReducedMotion();
  const readerScrollRef = useRef<ScrollView>(null);
  const attachmentsAnchorRef = useRef<View>(null);
  const readerScrollOffsetRef = useRef(0);
  const visibleAttachmentCount = useMemo(
    () => (message ? getVisibleNativeMailAttachments(message).length : 0),
    [message],
  );
  const scrollToAttachments = useCallback(() => {
    const anchor = attachmentsAnchorRef.current;
    const scroll = readerScrollRef.current;
    if (!anchor || !scroll) return;
    anchor.measureInWindow((_x, y) => {
      (scroll as unknown as { measureInWindow: (callback: (x: number, y: number) => void) => void }).measureInWindow((_sx: number, sy: number) => {
        const target = y - sy + readerScrollOffsetRef.current - 12;
        scroll.scrollTo({ y: Math.max(0, target), animated: !reduceMotion });
      });
    });
  }, [reduceMotion]);
  const { ready: quickReplyReady, retryRestore: retryQuickReplyRestore, text: quickReply, setText: setQuickReply, storageError: quickReplyStorageError, saved: quickReplySaved, pending: quickReplyPending, prepareSend: prepareQuickReply, completeSend: completeQuickReply, resolvePending: resolveQuickReply, canTransfer: canTransferQuickReply, takeLocal, acknowledgeTransfer } = useMailQuickReplyDraft({ userId: allowed ? user?.id || 0 : 0, mailboxId: String(message?.mailbox_id || mailboxIdParam), kind: 'message', entityId: messageId });
  const [quickReplyBusy, setQuickReplyBusy] = useState(false);
  const [quickReplyOpen, setQuickReplyOpen] = useState<boolean | null>(null);
  const quickReplyInFlightRef = useRef(false);
  const { requestLeave } = useUnsavedFormGuard(allowed && quickReply.length > 0 && !quickReplySaved, allowed && quickReplyBusy);
  const [quickReplyStatus, setQuickReplyStatus] = useState('');
  const [imageViewerKey, setImageViewerKey] = useState('');
  const [imageViewerLoading, setImageViewerLoading] = useState(false);
  const autoReadMessageIdRef = useRef('');
  // Avoid sorting the entire mailbox on the reader's initial render. Keep
  // the list available while the action sheet transitions to the picker.
  const moveTargets = useMemo(() => {
    if (!moveTargetsRequested) return [];
    return buildNativeMailFolderOptions(folderTree).filter((folder) => folder.id !== String(message?.folder || folderParam || ''));
  }, [folderParam, folderTree, message?.folder, moveTargetsRequested]);
  const imageViewerItems = useMemo(() => buildNativeMailImageGallery(message ? [message] : []), [message]);
  const imageViewerItem = imageViewerItems.find((item) => item.key === imageViewerKey) || null;
  const {
    busyAttachment,
    runAttachment,
    saveAllAttachments,
    shareSource,
  } = useMailAttachmentActions({
    allowed,
    offlineMode,
    mailboxId: mailboxIdParam,
    contextKey: JSON.stringify([message?.id, message?.mailbox_id, imageViewerKey]),
    setError,
  });
  const busy = operationBusy || busyAttachment === '__source__';
  const snapshotKey = `${mailboxIdParam}:${messageId}`;

  const requestRef = useRef(0);
  useLayoutEffect(() => () => { requestRef.current += 1; }, []);
  const load = useCallback(async (silent = false) => {
    const requestId = ++requestRef.current;
    const isCurrent = () => requestId === requestRef.current;
    if (!allowed || !messageId) {
      setLoading(false);
      return;
    }
    if (!silent) {
      setLoading(true);
      summaryRequest.current?.abort();
      summaryRequest.current = null;
      setSummaryLoading(false);
      setSummary('');
      setSummaryError('');
      setSummaryExpanded(false);
      setTextMode(false);
      setThreadStats(null);
    }
    setError('');
    const cached = user?.id
      ? await readNativeEntitySnapshot<MailMessageDetail>(
        'mail-message-details',
        user.id,
        snapshotKey,
        Number.MAX_SAFE_INTEGER,
      )
      : null;
    if (!isCurrent()) return;
    if (cached) {
      setMessage(cached.data);
      setCachedAt(cached.savedAt);
      setLoading(false);
    }
    if (offlineMode) {
      if (!cached) {
        setMessage(null);
        setCachedAt(0);
        setError('Нет подключения и сохранённой копии письма. Откройте его один раз при наличии сети.');
      }
      setLoading(false);
      return;
    }
    try {
      void getMailFolderTree(mailboxIdParam).then((treeResult) => {
        if (isCurrent()) setFolderTree(treeResult.items);
      }).catch(() => undefined);
      const detail = await getMailMessage(messageId, mailboxIdParam);
      if (!isCurrent()) return;
      setMessage(detail);
      setCachedAt(0);
      void hydrateNativeMailImages(
        detail.id,
        String(detail.mailbox_id || mailboxIdParam),
        detail.attachments || [],
      ).then((attachments) => {
        if (!isCurrent()) return;
        setMessage((current) => current?.id === detail.id ? { ...current, attachments } : current);
      }).catch(() => undefined);
      const loadThreadStats = () => {
        if (!detail.conversation_id) return Promise.resolve();
        return getMailConversation(detail.conversation_id, {
          mailboxId: String(detail.mailbox_id || mailboxIdParam),
          folder: String(detail.folder || folderParam || 'inbox'),
          folderScope: 'current',
        }).then((conversation) => {
          if (!isCurrent()) return;
          setThreadStats({
            messages: Math.max(1, Number(conversation.messages_count || conversation.items?.length || 1)),
            unread: Math.max(0, Number(conversation.unread_count || 0)),
          });
        }).catch(() => undefined);
      };
      if (detail.is_read === false && autoReadMessageIdRef.current !== detail.id && !offlineMode) {
        const detailMailboxId = String(detail.mailbox_id || mailboxIdParam);
        const isInbox = String(detail.folder || folderParam || 'inbox') === 'inbox';
        autoReadMessageIdRef.current = detail.id;
        stagePendingMailReadOverride(detail.id, detailMailboxId);
        setMessage((current) => current ? { ...current, is_read: true } : current);
        if (isInbox) publishNativeMailUnreadDelta(-1, { mailboxId: detailMailboxId, folder: 'inbox' });
        void markMailMessageRead(detail.id, detailMailboxId).then(() => {
          clearPendingMailReadOverride(detail.id, detailMailboxId);
          void loadThreadStats();
        }).catch(() => {
          clearPendingMailReadOverride(detail.id, detailMailboxId);
          if (!isCurrent()) {
            if (isInbox) publishNativeMailUnreadDelta(1, { mailboxId: detailMailboxId, folder: 'inbox' });
            return;
          }
          autoReadMessageIdRef.current = '';
          setMessage((current) => current?.id === detail.id ? { ...current, is_read: false } : current);
          if (isInbox) publishNativeMailUnreadDelta(1, { mailboxId: detailMailboxId, folder: 'inbox' });
          setError('Письмо открылось, но не отметилось прочитанным.');
          void loadThreadStats();
        });
      } else {
        void loadThreadStats();
      }
    } catch (cause) {
      if (!isCurrent()) return;
      setError(formatApiError(cause, cached
        ? 'Показана сохранённая копия. Не удалось обновить письмо.'
        : 'Не удалось открыть письмо.'));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [allowed, folderParam, mailboxIdParam, messageId, offlineMode, snapshotKey, user?.id]);

  useEffect(() => {
    void load();
    return () => { requestRef.current += 1; };
  }, [load]);
  useFocusedRealtimeRefresh({
    enabled: allowed && !offlineMode && !!messageId,
    refresh: () => { void load(true); },
    subscribe: useCallback((refresh: () => void) => [
      hubRealtimeSocket.onMailChanged((event) => {
        const envelope = event && typeof event === 'object' ? event as { payload?: unknown } : {};
        const payload = envelope.payload && typeof envelope.payload === 'object'
          ? envelope.payload as Record<string, unknown>
          : {};
        const changedMessageId = String(payload.message_id || '').trim();
        if (changedMessageId && changedMessageId !== messageId) return;
        refresh();
      }),
    ], [messageId]),
  });
  useEffect(() => {
    if (!message || offlineMode || !user?.id) return;
    void writeNativeEntitySnapshot('mail-message-details', user.id, snapshotKey, message);
  }, [message, offlineMode, snapshotKey, user?.id]);
  useEffect(() => {
    autoReadMessageIdRef.current = '';
    setQuickReplyOpen(null);
    setQuickReplyStatus('');
    setImageViewerKey('');
  }, [mailboxIdParam, messageId]);

  useEffect(() => {
    if (!allowed || !message || !imageViewerItem || imageViewerItem.uri) {
      setImageViewerLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    setImageViewerLoading(true);
    void downloadMailAttachment(
      imageViewerItem.messageId,
      imageViewerItem.mailboxId || mailboxIdParam,
      imageViewerItem.attachment,
      { signal: controller.signal, cacheOnly: offlineMode },
    ).then((file) => {
      if (!active) return;
      setImageViewerLoading(false);
      setMessage((current) => current?.id === imageViewerItem.messageId
        ? withNativeMailAttachmentPreview(current, imageViewerItem.attachment, file.uri)
        : current);
    }).catch((cause) => {
      if (active && !controller.signal.aborted && !offlineMode) setError(formatApiError(cause, 'Не удалось загрузить изображение.'));
    }).finally(() => {
      if (active) setImageViewerLoading(false);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [allowed, imageViewerItem?.key, imageViewerItem?.uri, mailboxIdParam, message, offlineMode]);

  const exactPortalPath = useCallback(() => {
    const query = new URLSearchParams({ message: messageId });
    if (mailboxIdParam) query.set('mailbox_id', mailboxIdParam);
    if (folderParam) query.set('folder', folderParam);
    return `/mail?${query.toString()}`;
  }, [folderParam, mailboxIdParam, messageId]);

  const mutate = useCallback(async (operation: () => Promise<unknown>, fallback: string, after?: () => void) => {
    if (busy || offlineMode) return;
    setBusy(true);
    setError('');
    try {
      await operation();
      after?.();
    } catch (cause) {
      setError(formatApiError(cause, fallback));
    } finally {
      setBusy(false);
    }
  }, [busy, offlineMode]);

  const compose = useCallback((mode: 'reply' | 'reply_all' | 'forward' | 'draft') => {
    if (!message) return;
    router.push(nativeMailComposeDestination({
      mode,
      mailboxId: message.mailbox_id || mailboxIdParam,
      sourceMessageId: mode === 'draft' ? undefined : message.id,
      draftId: mode === 'draft' ? message.id : undefined,
    }) as never);
  }, [mailboxIdParam, message]);

  const sendQuickReply = useCallback(async (retryKey?: string): Promise<void> => {
    const body = quickReply.trim();
    if (!message || !body || quickReplyInFlightRef.current || quickReplyBusy || offlineMode) return;
    const sendPayload = buildMailQuickReply(message, mailboxIdParam, body);
    if (!sendPayload.to.length) {
      setError('Не удалось определить получателя быстрого ответа. Откройте полный редактор.');
      return;
    }
    quickReplyInFlightRef.current = true;
    setQuickReplyBusy(true);
    setQuickReplyStatus('');
    setError('');
    try {
      const attempt = await prepareQuickReply(sendPayload, quickReplyIdempotencyKey, retryKey);
      if (attempt.retry && !retryKey) {
        Alert.alert('Повторить отправку?', 'Проверьте папку «Отправленные» перед повтором: письмо могло быть доставлено. Повтор может создать второе письмо.', [
          { text: 'Вернуться', style: 'cancel' },
          { text: 'Повторить отправку', onPress: () => { void sendQuickReply(attempt.key); } },
        ]);
        return;
      }
      await sendMailMessage(sendPayload, { idempotencyKey: attempt.key });
      await completeQuickReply(attempt.key);
      setQuickReplyStatus('Ответ отправлен');
    } catch (cause) {
      setError(`${formatApiError(cause, 'Не удалось подтвердить отправку ответа.')}\nПроверьте папку «Отправленные» перед повтором: письмо могло быть доставлено.`);
    } finally {
      quickReplyInFlightRef.current = false;
      setQuickReplyBusy(false);
    }
  }, [mailboxIdParam, message, offlineMode, quickReply, quickReplyBusy, prepareQuickReply, completeQuickReply]);

  const openAdjacentMessage = useCallback((targetMessageId: string) => {
    if (!targetMessageId) return;
    router.replace({
      pathname: '/(shell)/mail/[messageId]',
      params: {
        messageId: targetMessageId,
        mailboxId: mailboxIdParam,
        folder: folderParam,
        sequence: JSON.stringify(readingOrder?.current?.ids === sequence
          ? messageWindow(sequence, targetMessageId) : sequence),
      },
    } as never);
  }, [folderParam, mailboxIdParam, readingOrder, sequence]);

  const loadSummary = useCallback(async () => {
    if (!message || summaryRequest.current) return;
    if (summary) {
      setSummaryExpanded((visible) => !visible);
      return;
    }
    if (offlineMode) return;
    const controller = new AbortController();
    summaryRequest.current = controller;
    setSummaryLoading(true);
    setSummaryError('');
    try {
      const result = await summarizeMailMessage(message.id, String(message.mailbox_id || mailboxIdParam), controller.signal);
      if (controller.signal.aborted) return;
      const nextSummary = typeof result?.summary === 'string' ? result.summary.trim() : '';
      if (!nextSummary) throw new Error('ИИ вернул пустой пересказ.');
      setSummary(nextSummary);
      setSummaryExpanded(true);
    } catch (cause) {
      if (!controller.signal.aborted) setSummaryError(formatApiError(cause, 'Не удалось пересказать письмо.'));
    } finally {
      if (summaryRequest.current === controller) {
        summaryRequest.current = null;
        setSummaryLoading(false);
      }
    }
  }, [mailboxIdParam, message, offlineMode, summary]);

  const toggleImportance = useCallback(() => {
    if (!message) return;
    const importance = message.importance === 'high' ? 'normal' : 'high';
    void mutate(
      () => setMailMessageImportance(message.id, importance, String(message.mailbox_id || mailboxIdParam)),
      'Не удалось изменить важность.',
      () => setMessage((current) => current ? { ...current, importance } : current),
    );
  }, [mailboxIdParam, message, mutate]);

  const toggleFlag = useCallback(() => {
    if (!message) return;
    const flagged = !message.is_flagged;
    void mutate(
      () => setMailMessageFlag(message.id, flagged, String(message.mailbox_id || mailboxIdParam)),
      'Не удалось изменить пометку.',
      () => setMessage((current) => current ? { ...current, is_flagged: flagged } : current),
    );
  }, [mailboxIdParam, message, mutate]);

  const toggleReadState = useCallback(() => {
    if (!message) return;
    const wasRead = Boolean(message.is_read);
    void mutate(
      () => wasRead
        ? markMailMessageUnread(message.id, String(message.mailbox_id || mailboxIdParam))
        : markMailMessageRead(message.id, String(message.mailbox_id || mailboxIdParam)),
      'Не удалось изменить статус письма.',
      () => {
        setMessage((current) => current ? { ...current, is_read: !wasRead } : current);
        setThreadStats((current) => current ? {
          ...current,
          unread: Math.max(0, current.unread + (wasRead ? 1 : -1)),
        } : current);
        if (String(message.folder || folderParam || 'inbox') === 'inbox') {
          publishNativeMailUnreadDelta(wasRead ? 1 : -1, {
            mailboxId: String(message.mailbox_id || mailboxIdParam),
            folder: 'inbox',
          });
        }
      },
    );
  }, [folderParam, mailboxIdParam, message, mutate]);

  const archiveMessage = useCallback(() => {
    if (!message) return;
    void mutate(
      () => moveMailMessage(message.id, String(message.mailbox_id || mailboxIdParam), 'archive'),
      'Не удалось архивировать письмо.',
      () => goBackOrReplace('/(shell)/mail'),
    );
  }, [mailboxIdParam, message, mutate]);

  const restoreMessage = useCallback(() => {
    if (!message) return;
    void mutate(
      () => restoreMailMessage(message.id, String(message.mailbox_id || mailboxIdParam), message.restore_hint_folder || 'inbox'),
      'Не удалось восстановить письмо.',
      () => goBackOrReplace('/(shell)/mail'),
    );
  }, [mailboxIdParam, message, mutate]);

  const confirmDelete = useCallback(() => {
    if (!message) return;
    const permanent = message.folder === 'trash';
    Alert.alert(permanent ? 'Удалить письмо навсегда?' : 'Удалить письмо?', permanent ? 'Это действие нельзя отменить.' : 'Письмо будет перемещено в «Удалённые».', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: permanent ? 'Удалить навсегда' : 'Удалить',
        style: 'destructive',
        onPress: () => { void mutate(
          () => deleteMailMessage(message.id, String(message.mailbox_id || mailboxIdParam), permanent),
          'Не удалось удалить письмо.',
          () => goBackOrReplace('/(shell)/mail'),
        ); },
      },
    ]);
  }, [mailboxIdParam, message, mutate]);

  const openAttachment = useCallback((attachment: MailAttachment) => {
    if (!message) return;
    if (getNativeMailAttachmentKind(attachment) === 'image') {
      const reference = nativeMailAttachmentReference(attachment, '');
      const item = imageViewerItems.find((candidate) => nativeMailAttachmentReference(candidate.attachment, '') === reference);
      if (item) {
        setImageViewerLoading(!item.uri);
        setImageViewerKey(item.key);
      }
      return;
    }
    void runAttachment(message, attachment, 'open');
  }, [imageViewerItems, message, runAttachment]);

  const openHeaders = useCallback(async () => {
    if (!message || headersLoading) return;
    setFileActionsOpen(false);
    setHeadersOpen(true);
    setHeadersLoading(true);
    setHeaders({ items: [] });
    setError('');
    try {
      setHeaders(await getMailMessageHeaders(message.id, String(message.mailbox_id || mailboxIdParam)));
    } catch (cause) {
      setHeadersOpen(false);
      setError(formatApiError(cause, 'Не удалось загрузить заголовки письма.'));
    } finally {
      setHeadersLoading(false);
    }
  }, [headersLoading, mailboxIdParam, message]);

  const printMessage = useCallback(async () => {
    if (!message || busy) return;
    setFileActionsOpen(false);
    setBusy(true);
    setError('');
    try {
      await Print.printAsync({ html: buildNativeMailPrintHtml(message) });
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось напечатать письмо.'));
    } finally {
      setBusy(false);
    }
  }, [busy, message]);

  if (!allowed) {
    return <AccountScreenScaffold title="Письмо" tokens={tokens} onBack={() => goBackOrReplace('/(shell)/mail')}><AccountSectionCard tokens={tokens} title="Нет доступа" description="Для почты нужно право mail.access.">{null}</AccountSectionCard></AccountScreenScaffold>;
  }

  return (
    <SafeAreaView style={[styles.readerSafe, { backgroundColor: tokens.pageBg }]} edges={['top', 'left', 'right']}>
      <View style={styles.readerTopBar}>
        <Pressable
          testID="native-mail-reader-back"
          onPress={() => requestLeave(() => goBackOrReplace('/(shell)/mail'))}
          accessibilityRole="button"
          accessibilityLabel="Назад"
          style={styles.readerTopAction}
        >
          <MaterialCommunityIcons name="chevron-left" size={38} color={tokens.textPrimary} />
        </Pressable>
        <View style={styles.readerTopSpacer} />
        {message ? (
          <Pressable testID="native-mail-summarize" accessibilityRole="button"
            accessibilityLabel={summaryExpanded ? 'Скрыть пересказ письма' : summary ? 'Показать пересказ письма' : 'Пересказать письмо'}
            accessibilityState={{ disabled: summaryDisabled, busy: summaryLoading, expanded: summaryExpanded }}
            disabled={summaryDisabled}
            onPress={() => { readerScrollRef.current?.scrollTo({ y: 0 }); void loadSummary(); }}
            style={[styles.readerTopAction, { borderRadius: 15, backgroundColor: tokens.accentSoft, opacity: summaryDisabled ? 0.5 : 1 }]}>
            {summaryLoading ? <ActivityIndicator size="small" color={tokens.accentText} /> : <MaterialCommunityIcons name="creation" size={23} color={tokens.accentText} />}
          </Pressable>
        ) : null}
        {message && message.folder !== 'drafts' && !message.draft_context ? (
          <>
            {message.folder === 'trash' ? (
              <Pressable
                testID="native-mail-restore"
                onPress={restoreMessage}
                disabled={busy || offlineMode}
                accessibilityRole="button"
                accessibilityLabel="Восстановить"
                accessibilityState={{ disabled: busy || offlineMode }}
                style={[styles.readerTopAction, (busy || offlineMode) ? styles.readerTopActionDisabled : null]}
              >
                <MaterialCommunityIcons name="restore" size={30} color={tokens.textPrimary} />
              </Pressable>
            ) : message.can_archive !== false && message.folder !== 'archive' ? (
              <Pressable
                testID="native-mail-archive"
                onPress={archiveMessage}
                disabled={busy || offlineMode}
                accessibilityRole="button"
                accessibilityLabel="Архивировать"
                accessibilityState={{ disabled: busy || offlineMode }}
                style={[styles.readerTopAction, (busy || offlineMode) ? styles.readerTopActionDisabled : null]}
              >
                <MaterialCommunityIcons name="archive-arrow-down-outline" size={28} color={tokens.textPrimary} />
              </Pressable>
            ) : null}
            <Pressable
              testID="native-mail-delete"
              onPress={confirmDelete}
              disabled={busy || offlineMode}
              accessibilityRole="button"
              accessibilityLabel={message.folder === 'trash' ? 'Удалить навсегда' : 'Удалить'}
              accessibilityState={{ disabled: busy || offlineMode }}
              style={[styles.readerTopAction, (busy || offlineMode) ? styles.readerTopActionDisabled : null]}
            >
              <MaterialCommunityIcons name="trash-can-outline" size={26} color={tokens.textPrimary} />
            </Pressable>
            <Pressable
              testID="native-mail-toggle-read"
              onPress={toggleReadState}
              disabled={busy || offlineMode}
              accessibilityRole="button"
              accessibilityLabel={message.is_read ? 'Отметить непрочитанным' : 'Отметить прочитанным'}
              accessibilityState={{ disabled: busy || offlineMode }}
              style={[styles.readerTopAction, (busy || offlineMode) ? styles.readerTopActionDisabled : null]}
            >
              <MaterialCommunityIcons name={message.is_read ? 'email-outline' : 'email-open-outline'} size={27} color={tokens.textPrimary} />
            </Pressable>
            <Pressable
              testID="native-mail-message-file-actions"
              onPress={() => { setMoveTargetsRequested(true); setFileActionsOpen(true); }}
              accessibilityRole="button"
              accessibilityLabel="Ещё действия с письмом"
              style={styles.readerTopAction}
            >
              <MaterialCommunityIcons name="dots-horizontal" size={30} color={tokens.textPrimary} />
            </Pressable>
          </>
        ) : null}
      </View>
      <KeyboardAvoidingView
        testID="native-mail-message-keyboard-host"
        style={styles.readerMain}
        {...chatKeyboardAvoidingProps()}
      >
      <ScrollView
        testID="native-mail-reader-scroll"
        ref={readerScrollRef}
        onScroll={(event) => { readerScrollOffsetRef.current = event.nativeEvent.contentOffset.y; }}
        scrollEventThrottle={32}
        style={[styles.readerScroll, { backgroundColor: tokens.panelSolid }]}
        contentContainerStyle={styles.readerScrollContent}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={loading} onRefresh={() => { void load(); }} tintColor={tokens.primary} />}
      >
      {loading && !message ? <View style={styles.loading}><ActivityIndicator color={tokens.accentText} /></View> : null}
      {error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
      {offlineMode ? (
        <Text accessibilityRole="alert" style={[styles.warning, { color: tokens.warning }]}>
          Автономный режим: действия с письмом недоступны.{cachedAt ? ` Копия от ${formatNativeSnapshotSavedAt(cachedAt)}.` : ''}
        </Text>
      ) : null}
      {message ? (
        <>
          <View style={styles.subjectBlock}>
            <View style={styles.subjectRow}>
              <Text testID="native-mail-reader-subject" accessibilityRole="header" style={[styles.subject, styles.subjectFlex, { color: tokens.textPrimary }]}>{mailSubject(message)}</Text>
              <Pressable
                testID="native-mail-star"
                onPress={toggleFlag}
                disabled={busy || offlineMode}
                accessibilityRole="button"
                accessibilityLabel={message.is_flagged ? 'Снять пометку со звёздочки' : 'Пометить звёздочкой'}
                accessibilityState={{ disabled: busy || offlineMode, selected: Boolean(message.is_flagged) }}
                style={styles.starButton}
              >
                <MaterialCommunityIcons name={message.is_flagged ? 'star' : 'star-outline'} size={26} color={message.is_flagged ? '#f4b400' : tokens.iconMuted} />
              </Pressable>
            </View>
            <View testID="native-mail-thread-meta" style={styles.metaRow}>
              <Text style={[styles.threadMetaText, { color: tokens.textSecondary }]}>
                {threadStats?.messages || 1} {plural(threadStats?.messages || 1, 'письмо', 'письма', 'писем')} в переписке
              </Text>
              {(threadStats?.unread ?? (message.is_read === false ? 1 : 0)) > 0 ? (
                <View style={[styles.newChip, { backgroundColor: tokens.accentSoft }]}>
                  <Text style={[styles.newChipText, { color: tokens.accentText }]}>
                    {threadStats?.unread ?? (message.is_read === false ? 1 : 0)} {plural(threadStats?.unread ?? (message.is_read === false ? 1 : 0), 'новое', 'новых', 'новых')}
                  </Text>
                </View>
              ) : null}
              {visibleAttachmentCount > 0 ? (
                <Pressable
                  testID="native-mail-attachments-jump"
                  accessibilityRole="button"
                  accessibilityLabel={`Перейти к вложениям: ${visibleAttachmentCount} ${plural(visibleAttachmentCount, 'файл', 'файла', 'файлов')}`}
                  onPress={scrollToAttachments}
                  style={({ pressed }) => [styles.attachmentsJump, pressed ? { opacity: 0.65 } : null]}
                >
                  <MaterialCommunityIcons name="paperclip" size={18} color={tokens.accentText} />
                  <Text style={[styles.attachmentsJumpText, { color: tokens.accentText }]}>{visibleAttachmentCount} {plural(visibleAttachmentCount, 'файл', 'файла', 'файлов')}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
          <NativeMailMessageCard
            message={message}
            tokens={tokens}
            reader
            readerTextMode={message.folder === 'drafts' || message.draft_context ? undefined : textMode}
            attachmentsAnchorRef={attachmentsAnchorRef}
            readerAccessory={summaryLoading ? (
              <Text accessibilityLiveRegion="polite" style={[styles.summaryResult, { color: tokens.accentText }]}>
                Готовим пересказ…
              </Text>
            ) : summaryError ? (
              <View style={[styles.summaryResult, { backgroundColor: tokens.accentSoft }]}>
                <Text accessibilityRole="alert" style={{ color: tokens.error }}>{summaryError}</Text>
                {!offlineMode ? (
                  <Pressable accessibilityRole="button" accessibilityLabel="Повторить пересказ"
                    style={styles.summaryRetry} onPress={() => void loadSummary()}>
                    <Text style={{ color: tokens.accentText, fontWeight: '700' }}>Повторить пересказ</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : summaryExpanded && summary ? (
              <View testID="native-mail-summary" style={[styles.summaryResult, { backgroundColor: tokens.accentSoft }]}>
                <Text style={{ color: tokens.accentText, fontWeight: '700', marginBottom: 6 }}>Кратко · ИИ</Text>
                <Text selectable accessibilityLiveRegion="polite" style={[styles.summaryText, { color: tokens.textPrimary }]}>{summary}</Text>
              </View>
            ) : null}
            busyAttachment={busyAttachment}
            offline={offlineMode}
            onOpenAttachment={openAttachment}
            onShareAttachment={(attachment) => { void runAttachment(message, attachment, 'share'); }}
            onPreviewAttachment={(attachment) => { void runAttachment(message, attachment, 'preview'); }}
            onSaveAllAttachments={(attachments) => { void saveAllAttachments(message, attachments); }}
          />
          {message.folder === 'drafts' || message.draft_context ? (
            <Pressable testID="native-mail-edit-draft" accessibilityRole="button" onPress={() => compose('draft')} style={[styles.primaryAction, { backgroundColor: tokens.primary }]}>
              <MaterialCommunityIcons name="file-edit-outline" size={21} color="#fff" />
              <Text style={styles.primaryActionText}>Продолжить черновик</Text>
            </Pressable>
          ) : null}
          <Modal visible={fileActionsOpen} transparent animationType="slide" onRequestClose={() => setFileActionsOpen(false)}>
            <View style={styles.modalRoot}>
              <Pressable style={styles.backdropDismissLayer} onPress={() => setFileActionsOpen(false)} accessibilityRole="button" accessibilityLabel="Закрыть дополнительные действия" />
              <View testID="native-mail-file-actions-sheet" style={[styles.actionSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: 22 + safeAreaBottom }]}>
                <View style={styles.moveHeader}>
                  <View style={styles.moveHeaderText}>
                    <Text style={[styles.moveTitle, { color: tokens.textPrimary }]}>Дополнительные действия</Text>
                    <Text style={[styles.moveHint, { color: tokens.textSecondary }]}>Действия с письмом и технические сведения.</Text>
                  </View>
                  <Pressable accessibilityRole="button" accessibilityLabel="Закрыть" onPress={() => setFileActionsOpen(false)} style={styles.modalClose}>
                    <MaterialCommunityIcons name="close" size={22} color={tokens.iconMuted} />
                  </Pressable>
                </View>
                <ScrollView style={styles.actionList} contentContainerStyle={styles.actionListContent}>
                  {message.body_html?.trim() ? (
                    <ActionRow testID="native-mail-toggle-text" icon="text-box-outline"
                      label={textMode ? 'Показать оформление' : 'Читать как текст'} disabled={false} tokens={tokens}
                      onPress={() => { setFileActionsOpen(false); setTextMode(value => !value); }} />
                  ) : null}
                  {previousMessageId ? (
                    <ActionRow testID="native-mail-previous-message" icon="chevron-up" label="Предыдущее письмо" disabled={false} tokens={tokens} onPress={() => {
                      setFileActionsOpen(false);
                      requestLeave(() => openAdjacentMessage(previousMessageId));
                    }} />
                  ) : null}
                  {nextMessageId ? (
                    <ActionRow testID="native-mail-next-message" icon="chevron-down" label="Следующее письмо" disabled={false} tokens={tokens} onPress={() => {
                      setFileActionsOpen(false);
                      requestLeave(() => openAdjacentMessage(nextMessageId));
                    }} />
                  ) : null}
                  {sequenceIndex >= 0 && !nextMessageId ? (
                    <ActionRow icon="format-list-bulleted" label="Вернуться к списку писем" disabled={false} tokens={tokens} onPress={() => {
                      setFileActionsOpen(false);
                      requestLeave(() => goBackOrReplace('/(shell)/mail'));
                    }} />
                  ) : null}
                  {message.folder !== 'drafts' && !message.draft_context ? (
                    <ActionRow icon="reply-all-outline" label="Ответить всем" disabled={false} tokens={tokens} onPress={() => {
                      setFileActionsOpen(false);
                      compose('reply_all');
                    }} />
                  ) : null}
                  <ActionRow
                    icon={message.is_read ? 'email-outline' : 'email-open-outline'}
                    label={message.is_read ? 'Отметить непрочитанным' : 'Отметить прочитанным'}
                    disabled={busy || offlineMode}
                    tokens={tokens}
                    onPress={() => {
                      setFileActionsOpen(false);
                      toggleReadState();
                    }}
                  />
                  <ActionRow
                    icon={message.importance === 'high' ? 'alert-circle' : 'alert-circle-outline'}
                    label={message.importance === 'high' ? 'Убрать важность' : 'Пометить важным'}
                    disabled={busy || offlineMode}
                    tokens={tokens}
                    onPress={() => {
                      setFileActionsOpen(false);
                      toggleImportance();
                    }}
                  />
                  {message.folder === 'trash' ? (
                    <ActionRow icon="restore" label="Восстановить" disabled={busy || offlineMode} tokens={tokens} onPress={() => {
                      setFileActionsOpen(false);
                      restoreMessage();
                    }} />
                  ) : message.can_archive !== false ? (
                    <ActionRow icon="archive-arrow-down-outline" label="Переместить в архив" disabled={busy || offlineMode} tokens={tokens} onPress={() => {
                      setFileActionsOpen(false);
                      archiveMessage();
                    }} />
                  ) : null}
                  {message.can_move !== false && moveTargets.length ? (
                    <ActionRow icon="folder-move-outline" label="Переместить в другую папку" disabled={busy || offlineMode} tokens={tokens} onPress={() => {
                      setFileActionsOpen(false);
                      setMoveOpen(true);
                    }} />
                  ) : null}
                  <ActionRow icon="trash-can-outline" label={message.folder === 'trash' ? 'Удалить навсегда' : 'Удалить'} disabled={busy || offlineMode} danger tokens={tokens} onPress={() => {
                    setFileActionsOpen(false);
                    confirmDelete();
                  }} />
                  <View style={[styles.actionDivider, { backgroundColor: tokens.borderSoft }]} />
                <ActionRow icon="format-list-bulleted" label="Заголовки письма" disabled={headersLoading || offlineMode} tokens={tokens} onPress={() => { void openHeaders(); }} />
                <ActionRow icon="email-fast-outline" label="Поделиться исходником EML" disabled={busy || offlineMode || Boolean(busyAttachment)} tokens={tokens} onPress={() => {
                  if (!message || busy || offlineMode || busyAttachment) return;
                  setFileActionsOpen(false);
                  void shareSource(message);
                }} />
                <ActionRow icon="printer-outline" label="Печать" disabled={busy} tokens={tokens} onPress={() => { void printMessage(); }} />
                </ScrollView>
              </View>
            </View>
          </Modal>
          <Modal visible={headersOpen} transparent animationType="slide" onRequestClose={() => setHeadersOpen(false)}>
            <View style={styles.modalRoot}>
              <Pressable style={styles.backdropDismissLayer} onPress={() => setHeadersOpen(false)} accessibilityRole="button" accessibilityLabel="Закрыть заголовки письма" />
              <View testID="native-mail-headers-sheet" style={[styles.headersSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: 24 + safeAreaBottom }]}>
                <View style={styles.moveHeader}>
                  <View style={styles.moveHeaderText}>
                    <Text style={[styles.moveTitle, { color: tokens.textPrimary }]}>Заголовки письма</Text>
                    <Text style={[styles.moveHint, { color: tokens.textSecondary }]}>Исходные служебные поля сообщения.</Text>
                  </View>
                  <Pressable accessibilityRole="button" accessibilityLabel="Закрыть" onPress={() => setHeadersOpen(false)} style={styles.modalClose}>
                    <MaterialCommunityIcons name="close" size={22} color={tokens.iconMuted} />
                  </Pressable>
                </View>
                {headersLoading ? <ActivityIndicator style={styles.headersLoading} color={tokens.accentText} /> : (
                  <ScrollView style={styles.headersList} contentContainerStyle={styles.headersContent}>
                    {headers.items.length ? headers.items.map((header, index) => (
                      <View key={`${String(header.name || 'header')}-${index}`} style={[styles.headerItem, { borderColor: tokens.borderSoft }]}>
                        <Text selectable style={[styles.headerName, { color: tokens.textSecondary }]}>{String(header.name || 'Header')}</Text>
                        <Text selectable style={[styles.headerValue, { color: tokens.textPrimary }]}>{String(header.value || '')}</Text>
                      </View>
                    )) : <Text style={[styles.moveHint, { color: tokens.textSecondary }]}>Заголовки не найдены.</Text>}
                  </ScrollView>
                )}
              </View>
            </View>
          </Modal>
          <Modal visible={moveOpen} transparent animationType="slide" onRequestClose={() => setMoveOpen(false)}>
            <View style={styles.modalRoot}>
              <Pressable style={styles.backdropDismissLayer} onPress={() => setMoveOpen(false)} accessibilityRole="button" accessibilityLabel="Закрыть выбор папки" />
              <View testID="native-mail-move-sheet" style={[styles.moveSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: 22 + safeAreaBottom }]}>
                <View style={styles.moveHeader}>
                  <View style={styles.moveHeaderText}>
                    <Text style={[styles.moveTitle, { color: tokens.textPrimary }]}>Переместить письмо</Text>
                    <Text style={[styles.moveHint, { color: tokens.textSecondary }]}>Выберите системную или пользовательскую папку.</Text>
                  </View>
                  <Pressable accessibilityRole="button" accessibilityLabel="Закрыть" onPress={() => setMoveOpen(false)} style={styles.modalClose}>
                    <MaterialCommunityIcons name="close" size={22} color={tokens.iconMuted} />
                  </Pressable>
                </View>
                <FlatList
                  style={styles.moveList} contentContainerStyle={styles.moveListContent}
                  data={moveTargets} keyExtractor={target => target.id}
                  initialNumToRender={16} maxToRenderPerBatch={12} windowSize={7}
                  renderItem={({ item: target }) => (
                    <Pressable
                      testID={`native-mail-move-target-${target.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Переместить в папку ${target.pathLabel}`}
                      disabled={busy || offlineMode}
                      onPress={() => {
                        setMoveOpen(false);
                        void mutate(
                          () => moveMailMessage(message.id, String(message.mailbox_id || mailboxIdParam), target.id),
                          'Не удалось переместить письмо.',
                          () => goBackOrReplace('/(shell)/mail'),
                        );
                      }}
                      style={({ pressed }) => [
                        styles.moveTarget,
                        { borderColor: tokens.borderSoft, backgroundColor: pressed ? tokens.panelInset : tokens.panelSolid },
                      ]}
                    >
                      <MaterialCommunityIcons name="folder-outline" size={21} color={tokens.iconMuted} />
                      <View style={styles.moveTargetText}>
                        <Text numberOfLines={2} style={[styles.moveTargetLabel, { color: tokens.textPrimary }]}>{target.pathLabel}</Text>
                        {target.unread ? <Text style={[styles.moveTargetMeta, { color: tokens.textSecondary }]}>{target.unread} непрочитанных</Text> : null}
                      </View>
                      <MaterialCommunityIcons name="chevron-right" size={20} color={tokens.iconMuted} />
                    </Pressable>
                  )}
                />
              </View>
            </View>
          </Modal>
        </>
      ) : !loading ? <AccountSectionCard tokens={tokens} title="Письмо недоступно" description="Обновите список и повторите попытку.">{null}</AccountSectionCard> : null}
      </ScrollView>
      {message && message.folder !== 'drafts' && !message.draft_context ? (
        <View
          testID="native-mail-reader-bottom-zone"
          style={[
            styles.bottomZone,
            {
              backgroundColor: tokens.headerBandBg,
              borderTopColor: tokens.borderSoft,
              paddingBottom: Math.max(safeAreaBottom, 8),
            },
          ]}
        >
        {(quickReplyOpen ?? Boolean(quickReply.trim())) || quickReplyPending || quickReplyBusy || quickReplyStatus || quickReplyStorageError ? (
        <NativeMailQuickReplyBar
          testID="native-mail-message-quick-reply-bar"
          inputTestID="native-mail-message-quick-reply"
          sendTestID="native-mail-message-send-quick-reply"
          embedded
          onCollapse={() => { setQuickReplyOpen(false); setQuickReplyStatus(''); }}
          value={quickReply}
          busy={quickReplyBusy}
          pending={quickReplyPending}
          onReview={() => router.push({ pathname: '/(shell)/mail', params: { mailboxId: String(message?.mailbox_id || mailboxIdParam), folder: 'sent' } } as never)}
          onResolve={(wasSent) => { if (quickReplyInFlightRef.current) return; void resolveQuickReply(wasSent).catch(() => setError('Не удалось сохранить результат проверки отправки.')); }}
          disabled={offlineMode || !quickReplyReady}
          restoring={!quickReplyReady && !quickReplyStorageError}
          onRetryRestore={!quickReplyReady && quickReplyStorageError ? retryQuickReplyRestore : undefined}
          placeholder="Ответить на письмо…"
          status={quickReplyStatus}
          error={quickReplyStorageError}
          tokens={tokens}
          onChangeText={(value) => {
            setQuickReply(value);
            setQuickReplyStatus('');
          }}
          onExpand={() => {
            if (!canTransferQuickReply()) return;
            if (!user?.id || !message || quickReplyPending || quickReplyInFlightRef.current || quickReplyBusy) return;
            const scopedMailboxId = String(message.mailbox_id || mailboxIdParam);
            const transferId = createMailComposeTransfer({ userId: user.id, mailboxId: scopedMailboxId, messageId: message.id, text: quickReply, onTaken: () => takeLocal(quickReply), onSaved: () => acknowledgeTransfer(quickReply) });
            const destination = nativeMailComposeDestination({ mode: 'reply', mailboxId: scopedMailboxId, sourceMessageId: message.id });
            router.push({ ...destination, params: { ...destination.params, transferId } } as never);
          }}
          onSend={() => { void sendQuickReply(); }}
        />
        ) : (
          <View testID="native-mail-reader-bottom-actions" style={styles.bottomActions}>
            <BottomAction testID="native-mail-reply" filled icon={quickReply.trim() ? 'pencil-outline' : 'reply-outline'} label={quickReply.trim() ? 'Черновик' : 'Ответить'} tokens={tokens} onPress={() => setQuickReplyOpen(true)} />
            <BottomAction testID="native-mail-reply-all" icon="reply-all-outline" label="Ответить всем" tokens={tokens} onPress={() => compose('reply_all')} />
            <BottomAction testID="native-mail-forward" icon="forward" label="Переслать" tokens={tokens} onPress={() => compose('forward')} />
          </View>
        )}
        </View>
      ) : null}
      <NativeMailImageViewer
        items={imageViewerItems}
        currentKey={imageViewerKey}
        loading={imageViewerLoading || Boolean(busyAttachment)}
        offline={offlineMode}
        onChange={(key) => {
          const next = imageViewerItems.find((item) => item.key === key);
          setImageViewerLoading(Boolean(next && !next.uri));
          setImageViewerKey(key);
        }}
        onClose={() => { setImageViewerLoading(false); setImageViewerKey(''); }}
        onOpen={imageViewerItem && message ? () => { void runAttachment(message, imageViewerItem.attachment, 'open'); } : undefined}
        onShare={imageViewerItem && message ? () => { void runAttachment(message, imageViewerItem.attachment, 'share'); } : undefined}
      />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function BottomAction({ testID, icon, label, active, disabled, danger, filled, tokens, onPress }: { testID?: string; icon: React.ComponentProps<typeof MaterialCommunityIcons>['name']; label: string; active?: boolean; disabled?: boolean; danger?: boolean; filled?: boolean; tokens: ReturnType<typeof useWorkspaceTokens>; onPress: () => void }) {
  const color = filled ? '#fff' : danger ? tokens.error : active ? tokens.primary : tokens.textPrimary;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.bottomAction, filled ? [styles.bottomActionFilled, { backgroundColor: tokens.primary }] : null, { opacity: disabled ? 0.45 : pressed ? 0.62 : 1 }]}
    >
      <MaterialCommunityIcons name={icon} size={22} color={color} />
      <Text style={[styles.bottomActionLabel, { color }]}>{label}</Text>
    </Pressable>
  );
}

function ActionRow({ testID, icon, label, disabled, danger, tokens, onPress }: { testID?: string; icon: React.ComponentProps<typeof MaterialCommunityIcons>['name']; label: string; disabled: boolean; danger?: boolean; tokens: ReturnType<typeof useWorkspaceTokens>; onPress: () => void }) {
  const color = danger ? tokens.error : tokens.textPrimary;
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [styles.actionRow, { backgroundColor: pressed ? tokens.panelInset : 'transparent', opacity: disabled ? 0.5 : 1 }]}><MaterialCommunityIcons name={icon} size={21} color={danger ? tokens.error : tokens.iconMuted} /><Text style={[styles.actionText, { color }]}>{label}</Text><MaterialCommunityIcons name="chevron-right" size={19} color={tokens.iconMuted} /></Pressable>;
}

const styles = StyleSheet.create({
  readerSafe: { flex: 1 },
  readerTopBar: { minHeight: 50, paddingHorizontal: 8, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  readerTopAction: { width: 46, height: 46, alignItems: 'center', justifyContent: 'center' },
  readerTopActionDisabled: { opacity: 0.3 },
  readerTopSpacer: { flex: 1 },
  readerMain: { flex: 1 },
  readerScroll: { flex: 1 },
  readerScrollContent: { width: '100%', maxWidth: 760, alignSelf: 'center', paddingHorizontal: 12, paddingTop: 6, paddingBottom: 24 },
  loading: { minHeight: 220, alignItems: 'center', justifyContent: 'center' },
  error: { marginBottom: 8, fontSize: 13, lineHeight: 18, fontWeight: '700' },
  warning: { marginBottom: 8, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  subjectBlock: { marginBottom: 8, paddingHorizontal: 4 },
  subjectRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  subject: { fontFamily: 'Manrope', fontSize: 22, lineHeight: 29, fontWeight: '800' },
  subjectFlex: { flex: 1, minWidth: 0 },
  starButton: { width: 44, height: 44, marginRight: -6, marginTop: -4, alignItems: 'center', justifyContent: 'center' },
  metaRow: { marginTop: 4, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 9 },
  threadMetaText: { fontSize: 14, lineHeight: 19 },
  newChip: { minHeight: 24, borderRadius: 12, paddingHorizontal: 9, alignItems: 'center', justifyContent: 'center' },
  newChipText: { fontSize: 12, lineHeight: 16, fontWeight: '500' },
  attachmentsJump: { minHeight: 44, marginLeft: 'auto', paddingHorizontal: 8, flexDirection: 'row', alignItems: 'center', gap: 4 },
  attachmentsJumpText: { fontSize: 14, lineHeight: 19, fontWeight: '500' },
  unreadDot: { width: 9, height: 9, borderRadius: 5 },
  summaryResult: { width: '100%', marginTop: 10, borderRadius: 14, padding: 14 },
  summaryRetry: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' },
  summaryText: { fontSize: 15, lineHeight: 23 },
  primaryAction: { minHeight: 50, borderRadius: 13, marginTop: 10, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  primaryActionText: { color: '#fff', fontSize: 14, fontWeight: '700' },
  bottomZone: { borderTopWidth: StyleSheet.hairlineWidth, flexShrink: 0 },
  bottomActions: { minHeight: 60, padding: 4, gap: 4, flexDirection: 'row', alignItems: 'stretch' },
  bottomActionFilled: { borderRadius: 16 },
  bottomAction: { flex: 1, minWidth: 0, minHeight: 50, alignItems: 'center', justifyContent: 'center', gap: 2, padding: 3 },
  bottomActionLabel: { textAlign: 'center', fontSize: 12, lineHeight: 16, fontWeight: '600' },
  actionRow: { minHeight: 48, borderRadius: 10, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', gap: 10 },
  actionText: { flex: 1, fontSize: 13, fontWeight: '700' },
  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  backdropDismissLayer: { position: 'absolute', inset: 0, backgroundColor: 'rgba(0,0,0,0.48)' },
  moveSheet: { maxHeight: '74%', borderTopWidth: 1, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 14, paddingBottom: 22 },
  actionSheet: { maxHeight: '78%', borderTopWidth: 1, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 14, paddingBottom: 22 },
  headersSheet: { height: '78%', borderTopWidth: 1, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 16, paddingBottom: 24 },
  moveHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  moveHeaderText: { flex: 1 },
  moveTitle: { fontSize: 19, lineHeight: 25, fontWeight: '700' },
  moveHint: { marginTop: 3, fontSize: 12, lineHeight: 17 },
  modalClose: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  actionList: { marginTop: 8 },
  actionListContent: { gap: 1, paddingBottom: 4 },
  actionDivider: { height: StyleSheet.hairlineWidth, marginVertical: 7, marginHorizontal: 10 },
  moveList: { marginTop: 10 },
  headersLoading: { marginTop: 32 },
  headersList: { marginTop: 10 },
  headersContent: { gap: 8, paddingBottom: 12 },
  headerItem: { borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 8 },
  headerName: { fontSize: 12, lineHeight: 17, fontWeight: '700' },
  headerValue: { marginTop: 3, fontSize: 13, lineHeight: 19 },
  moveListContent: { gap: 7, paddingBottom: 8 },
  moveTarget: { minHeight: 54, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 10 },
  moveTargetText: { flex: 1, minWidth: 0 },
  moveTargetLabel: { fontSize: 13, lineHeight: 18, fontWeight: '700' },
  moveTargetMeta: { marginTop: 2, fontSize: 11 },
});
