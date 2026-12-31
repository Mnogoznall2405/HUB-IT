import { NativeMailRichEditor, type NativeMailRichEditorHandle } from '../../components/mail/NativeMailRichEditor';
import type { MailRichSnapshot } from '../../mail/mailRichSnapshotRequest';
import { NativeMailHtmlBody } from '../../components/mail/NativeMailHtmlBody';
import { createMailComposeDraftSession, listLocalMailComposeDrafts, type MailComposeLocalDraft } from '../../mail/nativeMailComposeDrafts';
import { NativeMailRecipientInput as RecipientInput, recipientInputValue } from '../../components/mail/NativeMailRecipientInput';
import { NativeMailImageViewer } from '../../components/mail/NativeMailImageViewer';
import { acknowledgeMailComposeTransfer, takeMailComposeTransfer } from '../../mail/nativeMailComposeTransfer';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import axios from 'axios';
import * as Crypto from 'expo-crypto';
import { router, useLocalSearchParams } from 'expo-router';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Image,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import {
  deleteMailDraft,
  getMailMessage,
  saveMailDraft,
  sendMailMessage,
  type MailAttachment,
  type MailContact,
  type MailMessageDetail,
  type MailUploadFile,
} from '../../api/mailApi';
import { listMailboxes, type MailMailbox } from '../../api/mailMailboxesApi';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { useAndroidBackHandler } from '../../chat/useAndroidBackHandler';
import { pickNativeAttachments } from '../../files/nativeFilePicker';
import { downloadMailAttachment, pickMailAttachments, validateMailUploadFiles } from '../../mail/nativeMailFiles';
import {
  checkMailAttachmentLimits,
  DEFAULT_MAIL_LIMITS,
  loadMailAttachmentLimits,
  type MailAttachmentLimits,
} from '../../mail/mailAttachmentLimits';
import { getNativeMailAttachmentImageSource, getNativeMailAttachmentKind, getNativeMailAttachmentVisual } from '../../mail/nativeMailAttachmentVisual';
import type { NativeMailComposeMode } from '../../mail/nativeMailFeature';
import { useMailContactSuggestions } from '../../mail/useMailContactSuggestions';
import {
  buildNativeMailOutgoingHtml,
  composeVariantForMode,
  draftRecipients,
  hasExternalMailRecipients,
  invalidMailRecipients,
  mailBodyMentionsAttachment,
  mailByteLabel,
  mailDraftNeedsRichEditor,
  splitMailRecipients,
} from '../../mail/nativeMailModel';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import { AccountScreenScaffold, AccountSectionCard } from '../account/AccountChrome';
import { goBackOrReplace } from '../account/accountBack';

const AUTOSAVE_DELAY_MS = 2_500;

function mailConflictCode(cause: unknown): unknown {
  if (!axios.isAxiosError(cause) || cause.response?.status !== 409) return undefined;
  const headers = cause.response.headers;
  return typeof headers?.get === 'function'
    ? headers.get('x-mail-error-code')
    : headers?.['x-mail-error-code'] ?? headers?.['X-Mail-Error-Code'];
}

function requiresMailboxPassword(cause: unknown): boolean {
  const code = mailConflictCode(cause);
  return code === 'MAIL_PASSWORD_REQUIRED' || code === 'MAIL_AUTH_INVALID';
}

type RecipientField = 'to' | 'cc' | 'bcc';

function first(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value || '').trim();
}

function composeTitle(mode: NativeMailComposeMode): string {
  if (mode === 'reply') return 'Ответ';
  if (mode === 'reply_all') return 'Ответ всем';
  if (mode === 'forward') return 'Пересылка';
  if (mode === 'draft') return 'Черновик';
  return 'Новое письмо';
}

function attachmentRefs(items: MailAttachment[]): string[] {
  return items.map((item) => String(item.download_token || item.id || '').trim()).filter(Boolean);
}

function hasMissingAttachmentRefs(items: MailAttachment[]): boolean {
  return new Set(attachmentRefs(items)).size !== items.length;
}

function createSendIdempotencyKey(): string {
  return Crypto.randomUUID?.()
    || `mail-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

export function NativeMailComposeScreen() {
  const { shareId } = useLocalSearchParams<{ shareId?: string | string[] }>();
  const { user } = useAuth();
  // A different share must never reuse a mounted editor with the previous
  // content: the opaque id is part of the editor identity.
  return <MailEditor key={JSON.stringify([user?.id, first(shareId)])} />;
}

function MailEditor() {
  const params = useLocalSearchParams<{
    transferId?: string | string[];
    mode?: string | string[];
    mailboxId?: string | string[];
    sourceMessageId?: string | string[];
    draftId?: string | string[];
    shareId?: string | string[];
    to?: string | string[];
    subject?: string | string[];
  }>();
  const rawMode = first(params.mode);
  const requestedMode: NativeMailComposeMode = ['reply', 'reply_all', 'forward', 'draft'].includes(rawMode)
    ? rawMode as NativeMailComposeMode
    : 'new';
  const [mode, setMode] = useState(requestedMode);
  const initialMailboxId = first(params.mailboxId);
  const sourceMessageId = first(params.sourceMessageId);
  const initialDraftId = first(params.draftId);
  const initialTransferId = first(params.transferId);
  const initialShareId = requestedMode === 'new' && !sourceMessageId && !initialDraftId && !initialTransferId
    ? first(params.shareId)
    : '';
  const localSourceId = initialShareId ? `share:${initialShareId}` : sourceMessageId || initialDraftId;
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const { width, fontScale } = useWindowLayout();
  const allowed = hasPermission('mail.access');
  const currentAccessRef = useRef({ userId: user?.id, allowed, offlineMode });
  currentAccessRef.current = { userId: user?.id, allowed, offlineMode };
  const [mailboxes, setMailboxes] = useState<MailMailbox[]>([]);
  const [mailboxId, setMailboxId] = useState(initialMailboxId);
  const [to, setTo] = useState(recipientInputValue(splitMailRecipients(first(params.to))));
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [subject, setSubject] = useState(first(params.subject));
  const [body, setBody] = useState('');
  const transferredTextRef = useRef<{ userId: number; transferId: string; text: string } | null>(null);
  const ignoreInitialTransferRef = useRef(false);
  const previousTransferIdRef = useRef(initialTransferId);
  const [quoteHtml, setQuoteHtml] = useState('');
  const [bodyHtml, setBodyHtml] = useState('');
  const [richEditing, setRichEditing] = useState(false);
  const [richReady, setRichReady] = useState(false);
  const richEditor = useRef<NativeMailRichEditorHandle>(null);
  const [quotePreview, setQuotePreview] = useState('');
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const [showCopies, setShowCopies] = useState(false);
  const [mailboxPickerOpen, setMailboxPickerOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [files, setFiles] = useState<MailUploadFile[]>([]);
  const [retainedAttachments, setRetainedAttachments] = useState<MailAttachment[]>([]);
  const [forwardedAttachments, setForwardedAttachments] = useState<MailAttachment[]>([]);
  const [attachmentLimits, setAttachmentLimits] = useState<MailAttachmentLimits>(DEFAULT_MAIL_LIMITS);
  const [forwardAttachmentsPruned, setForwardAttachmentsPruned] = useState(false);
  // Kept refs restored from the server draft context: they drive the payload
  // until the forward source message is fetched and the kept attachments are
  // materialized for the UI.
  const [restoredForwardRefs, setRestoredForwardRefs] = useState<string[]>([]);
  const forwardRefsSeqRef = useRef(0);
  const [draftId, setDraftId] = useState(initialDraftId);
  const [replyToMessageId, setReplyToMessageId] = useState('');
  const [forwardMessageId, setForwardMessageId] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [saveMode, setSaveMode] = useState<'idle' | 'manual' | 'auto'>('idle');
  const saving = saveMode !== 'idle';
  const textLocked = sending || saveMode === 'manual';
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [draftStatus, setDraftStatus] = useState('');
  const [needsMailboxPassword, setNeedsMailboxPassword] = useState(false);
  const [activeRecipient, setActiveRecipient] = useState<RecipientField>('to');
  const [initialized, setInitialized] = useState(false);
  const [richDraftRequiresWeb, setRichDraftRequiresWeb] = useState(false);
  const lastSavedFingerprintRef = useRef('');
  const saveRequestRef = useRef(0);
  const saveInFlightRef = useRef(false);
  const lastAutosaveAttemptRef = useRef('');
  const unconfirmedFilesRef = useRef<MailUploadFile[] | null>(null);
  const sendAttemptRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const sendInFlightRef = useRef(false);
  const [sendPending, setSendPending] = useState(false);
  const sendPendingRef = useRef(false);
  sendPendingRef.current = sendPending;
  const localSessionRef = useRef<ReturnType<typeof createMailComposeDraftSession> | null>(null);
  const localPendingRef = useRef<(() => void) | null>(null);
  const preparationScopeRef = useRef<string | null>(null);
  const [localDraftStatus, setLocalDraftStatus] = useState('');
  const [offlineDrafts, setOfflineDrafts] = useState<Awaited<ReturnType<typeof listLocalMailComposeDrafts>>>([]);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false; saveRequestRef.current += 1;
      localPendingRef.current?.();
    };
  }, []);

  const fingerprint = useMemo(() => JSON.stringify({
    mailboxId,
    to,
    cc,
    bcc,
    subject,
    body,
    quoteHtml,
    bodyHtml, richEditing,
    retainedAttachments: attachmentRefs(retainedAttachments),
    forwardedAttachments: attachmentRefs(forwardedAttachments),
    forwardAttachmentsPruned,
  }), [bcc, body, cc, mailboxId, quoteHtml, bodyHtml, richEditing, retainedAttachments, forwardedAttachments, forwardAttachmentsPruned, subject, to]);
  const sendFingerprint = useMemo(() => JSON.stringify({
    mailboxId,
    draftId,
    mode,
    to: splitMailRecipients(to),
    cc: splitMailRecipients(cc),
    bcc: splitMailRecipients(bcc),
    subject,
    body,
    quoteHtml,
    bodyHtml, richEditing,
    replyToMessageId,
    forwardMessageId,
    forwardedAttachments: attachmentRefs(forwardedAttachments),
    forwardAttachmentsPruned,
    retainedAttachments: attachmentRefs(retainedAttachments),
    files: files.map((file) => ({
      name: file.name,
      size: file.size,
      type: file.mimeType,
      uri: file.uri,
    })),
  }), [bcc, body, cc, draftId, files, forwardAttachmentsPruned, forwardMessageId, forwardedAttachments, mailboxId, mode, quoteHtml, bodyHtml, richEditing, replyToMessageId, retainedAttachments, subject, to]);
  const currentSendFingerprintRef = useRef(sendFingerprint);
  currentSendFingerprintRef.current = sendFingerprint;
  const checkCurrentEditor = useCallback((silent = false) => {
    if (!mountedRef.current || currentAccessRef.current.userId !== user?.id || !currentAccessRef.current.allowed) return false;
    if (currentSendFingerprintRef.current !== sendFingerprint) {
      if (!silent) setError('Письмо изменилось. Повторите действие для текущей версии.');
      return false;
    }
    return true;
  }, [sendFingerprint, user?.id]);
  const localState = useMemo<MailComposeLocalDraft>(() => ({
    draftId, to, cc, bcc, subject, body, quoteHtml, replyToMessageId, forwardMessageId, retainedAttachments, forwardedAttachments, forwardAttachmentsPruned, files, richDraftRequiresWeb, bodyHtml, richEditing,
  }), [draftId, to, cc, bcc, subject, body, quoteHtml, replyToMessageId, forwardMessageId, retainedAttachments, forwardedAttachments, forwardAttachmentsPruned, files, richDraftRequiresWeb, bodyHtml, richEditing]);
  useEffect(() => {
    const session = localSessionRef.current;
    if (!initialized || !session) return;
    setLocalDraftStatus('Сохраняем на устройстве…');
    let active = true;
    const isCurrent = () => active && mountedRef.current && localSessionRef.current === session;
    const flush = () => {
      if (localPendingRef.current !== flush || localSessionRef.current !== session) return;
      // Claim the snapshot before enqueueing: inactive, background and unmount can race.
      localPendingRef.current = null;
      clearTimeout(timer);
      void session.write(localState).then((saved) => {
        if (!isCurrent()) return;
        // Use the durable copy for subsequent uploads, not the picker cache URI.
        // Do not change the send fingerprint underneath an active request.
        if (!saveInFlightRef.current && !sendInFlightRef.current
          && saved.files.some((file, index) => file.uri !== localState.files[index]?.uri)) {
          setFiles((current) => current === localState.files ? saved.files : current);
        }
        setLocalDraftStatus('Сохранено на устройстве');
      }).catch(() => {
        if (!isCurrent()) return;
        localPendingRef.current = flush;
        setLocalDraftStatus('Не удалось сохранить на устройстве. Не закрывайте письмо.');
      });
    };
    const timer = setTimeout(flush, 350);
    localPendingRef.current = flush;
    return () => { active = false; clearTimeout(timer); };
  }, [initialized, localState, saving, sending]);
  useEffect(() => {
    if (!initialized || !allowed) return;
    let active = true;
    const subscription = AppState.addEventListener('change', (state) => {
      if (!active || !mountedRef.current || currentAccessRef.current.userId !== user?.id || !currentAccessRef.current.allowed) return;
      if (state === 'inactive' || state === 'background') localPendingRef.current?.();
    });
    return () => { active = false; subscription.remove(); };
  }, [allowed, initialized, initialTransferId, mailboxId, user?.id]);
  const hasUnsavedText = initialized && fingerprint !== lastSavedFingerprintRef.current;
  const currentFingerprintRef = useRef(fingerprint);
  currentFingerprintRef.current = fingerprint;
  const hasUnsavedChanges = initialized && (hasUnsavedText || files.length > 0);
  const modeChangeState = useRef({ dirty: hasUnsavedChanges, requestedMode });
  modeChangeState.current = { dirty: hasUnsavedChanges, requestedMode };
  useEffect(() => {
    if (requestedMode === mode) return;
    let resolved = false;
    const cancel = () => {
      if (resolved) return;
      resolved = true;
      if (modeChangeState.current.requestedMode === requestedMode) router.setParams({ mode });
    };
    const apply = () => {
      if (resolved || modeChangeState.current.requestedMode !== requestedMode) return;
      if (sendInFlightRef.current || saveInFlightRef.current) { cancel(); return; }
      resolved = true;
      ignoreInitialTransferRef.current = true;
      setInitialized(false);
      lastSavedFingerprintRef.current = '';
      transferredTextRef.current = null;
      setTo(''); setCc(''); setBcc(''); setBody(''); setBodyHtml(''); setRichEditing(false); setSubject('');
      setQuoteHtml(''); setQuotePreview(''); setQuoteExpanded(false);
      setFiles([]); setRetainedAttachments([]); setDraftId('');
      setForwardedAttachments([]); setForwardAttachmentsPruned(false);
      setReplyToMessageId(''); setForwardMessageId('');
      setRichDraftRequiresWeb(false); setShowCopies(false); setDraftStatus('');
      setNeedsMailboxPassword(false);
      setMode(requestedMode);
      router.setParams({ transferId: undefined });
    };
    if (sendInFlightRef.current || saveInFlightRef.current) { cancel(); return; }
    if (!modeChangeState.current.dirty) { apply(); return; }
    Alert.alert('Изменить режим письма?', 'Несохранённые изменения будут потеряны.', [
      { text: 'Остаться', style: 'cancel', onPress: cancel },
      { text: 'Изменить режим', style: 'destructive', onPress: apply },
    ], { cancelable: true, onDismiss: cancel });
    return () => { resolved = true; };
  }, [mode, requestedMode]);
  const hasExternalRecipients = useMemo(() => {
    const selectedMailbox = mailboxes.find((item) => String(item.id) === mailboxId);
    return hasExternalMailRecipients([
      ...splitMailRecipients(to),
      ...splitMailRecipients(cc),
      ...splitMailRecipients(bcc),
    ], selectedMailbox?.mailbox_email);
  }, [bcc, cc, mailboxId, mailboxes, to]);
  const selectedMailbox = mailboxes.find((item) => String(item.id) === mailboxId);


  const preparationScope = JSON.stringify([user?.id, initialMailboxId, sourceMessageId, initialDraftId, mode, initialTransferId]);
  const hasOpenEditor = initialized && preparationScopeRef.current === preparationScope && Boolean(localSessionRef.current);
  useEffect(() => {
    if (!allowed) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    // Connectivity is not an editor identity. Do not reload an older draft over live edits.
    if (hasOpenEditor) {
      localPendingRef.current?.();
      if (!offlineMode) {
        void listMailboxes(false).then(items => {
          if (!cancelled) setMailboxes(items.filter(item => item.is_active !== false));
        }).catch(() => { /* Keep the existing sender and draft while reconnecting. */ });
      }
      return () => { cancelled = true; };
    }
    setInitialized(false);
    setNeedsMailboxPassword(false);
    localPendingRef.current?.();
    localPendingRef.current = null; localSessionRef.current = null;
    if (previousTransferIdRef.current !== initialTransferId) {
      if (initialTransferId) ignoreInitialTransferRef.current = false;
      previousTransferIdRef.current = initialTransferId;
    }
    if (preparationScopeRef.current !== null && preparationScopeRef.current !== preparationScope) {
      setTo(mode === 'new' ? recipientInputValue(splitMailRecipients(first(params.to))) : '');
      setSubject(mode === 'new' ? first(params.subject) : '');
      setCc(''); setBcc(''); setBody(''); setBodyHtml(''); setRichEditing(false);
      setQuoteHtml(''); setQuotePreview(''); setQuoteExpanded(false);
      setFiles([]); setRetainedAttachments([]); setDraftId('');
      setReplyToMessageId(''); setForwardMessageId(''); setRichDraftRequiresWeb(false);
      setShowCopies(false); setActiveRecipient('to'); setDraftStatus(''); setSendPending(false);
      lastSavedFingerprintRef.current = '';
      transferredTextRef.current = null;
    }
    preparationScopeRef.current = preparationScope;
    const restoreLocal = async (selectedMailbox: string, serverDraftLoaded = false) => {
      if (user?.id && selectedMailbox) {
          const session = createMailComposeDraftSession({ userId: user.id, mailboxId: selectedMailbox, sourceId: localSourceId, mode });
          const restored = await session.read();
          if (cancelled) return false;
          localSessionRef.current = session;
          const pendingSend = await session.hasPendingSend();
          if (cancelled) return false;
          setSendPending(pendingSend);
          // Локальная копия уступает: входящему share (свежее намерение) и
          // серверному черновику (авторитетный между устройствами, MB-12).
          if (restored && !first(params.transferId) && serverDraftLoaded) {
            // Only files that were picked but never reached the server are
            // still worth restoring from the local copy.
            if (restored.files.length) setFiles(restored.files);
            return false;
          }
          if (restored && !first(params.transferId) && !serverDraftLoaded) {
            // Reply/forward drafts linked to a server draftId defer to it:
            // the local copy may predate edits made on another device.
            const linkedDraftId = mode !== 'draft' && !offlineMode ? String(restored.draftId || '').trim() : '';
            const serverDraft = linkedDraftId
              ? await getMailMessage(linkedDraftId, selectedMailbox).catch(() => null)
              : null;
            if (cancelled) return false;
            if (serverDraft && String(serverDraft.id || '') === linkedDraftId) {
              applyServerDraftSource(serverDraft);
              setMailboxId(selectedMailbox);
              if (restored.files.length) setFiles(restored.files);
              if (restored.forwardAttachmentsPruned === true) {
                setForwardedAttachments(Array.isArray(restored.forwardedAttachments) ? restored.forwardedAttachments : []);
                setForwardAttachmentsPruned(true);
              }
              setDraftStatus('Открыт черновик с сервера');
              return true;
            }
            setDraftId(restored.draftId); setTo(restored.to); setCc(restored.cc); setBcc(restored.bcc);
            setSubject(restored.subject); setBody(restored.body); setBodyHtml(restored.bodyHtml || ''); setRichEditing(restored.richEditing === true || Boolean(restored.richDraftRequiresWeb && restored.bodyHtml)); setQuoteHtml(restored.quoteHtml);
            setReplyToMessageId(restored.replyToMessageId); setForwardMessageId(restored.forwardMessageId);
            setRetainedAttachments(restored.retainedAttachments); setFiles(restored.files);
            if (restored.forwardAttachmentsPruned === true) {
              setForwardedAttachments(Array.isArray(restored.forwardedAttachments) ? restored.forwardedAttachments : []);
              setForwardAttachmentsPruned(true);
            }
            setShowCopies(Boolean(restored.cc || restored.bcc));
            setRichDraftRequiresWeb(restored.richDraftRequiresWeb === true || (mode === 'draft' && restored.richDraftRequiresWeb === undefined));
            setMailboxId(selectedMailbox);
            lastSavedFingerprintRef.current = 'restored-local-draft';
            return true;
          }
        }
      return false;
    };
    (async () => {
      setLoading(true);
      setError('');
      try {
        if (offlineMode && !initialMailboxId) {
          const drafts = await listLocalMailComposeDrafts(Number(user?.id || 0));
          if (!cancelled) setOfflineDrafts(drafts);
          return;
        }
        if (offlineMode && initialMailboxId) {
          const restored = await restoreLocal(initialMailboxId);
          if (!cancelled) {
            if (restored) { setInitialized(true); setLocalDraftStatus('Открыт локальный черновик'); }
            else if (initialShareId) {
              setError('Переданные данные письма не найдены на устройстве. Повторите «Поделиться» в исходном приложении.');
            }
            else if (mode === 'new' && !sourceMessageId && !initialDraftId) {
              setInitialized(true); setLocalDraftStatus('Новое письмо будет сохранено на устройстве');
            }
            else setError('Локальный черновик этого письма не найден.');
          }
          return;
        }
        const [mailboxItems, source] = await Promise.all([
          listMailboxes(false),
          sourceMessageId || initialDraftId
            ? getMailMessage(sourceMessageId || initialDraftId, initialMailboxId)
            : Promise.resolve(null),
        ]);
        if (cancelled) return;
        const activeMailboxes = mailboxItems.filter((item) => item.is_active !== false);
        setMailboxes(activeMailboxes);
        if (initialShareId && initialMailboxId
          && !activeMailboxes.some((item) => String(item.id) === initialMailboxId)) {
          if (!cancelled) setError('Ящик, с которого подготовлено письмо, недоступен. Проверьте настройки почты.');
          return;
        }
        const selectedMailbox = initialMailboxId
          || String(source?.mailbox_id || '')
          || String(activeMailboxes.find((item) => item.is_primary)?.id || activeMailboxes[0]?.id || '');
        setMailboxId(selectedMailbox);
        if (source) initializeFromSource(source);
        if (!ignoreInitialTransferRef.current && first(params.transferId) && user?.id && mode === 'reply') {
          const previous = transferredTextRef.current;
          const transferred = previous?.userId === user.id && previous.transferId === first(params.transferId)
            ? previous.text : takeMailComposeTransfer(first(params.transferId), {
            userId: user.id, mailboxId: selectedMailbox, messageId: sourceMessageId,
          });
          if (transferred === null) throw new Error('Не удалось перенести быстрый ответ. Вернитесь к письму и повторите.');
          if (transferred !== null) { transferredTextRef.current = { userId: user.id, transferId: first(params.transferId), text: transferred }; setBody(transferred); }
        }
        const restoredLocal = await restoreLocal(selectedMailbox, mode === 'draft' && Boolean(source));
        if (cancelled) return;
        if (initialShareId && !restoredLocal) {
          setError('Переданные данные письма не найдены на устройстве. Повторите «Поделиться» в исходном приложении.');
          return;
        }
        queueMicrotask(() => {
          if (cancelled) return;
          setInitialized(true);
        });
      } catch (cause) {
        if (cancelled) return;
        try {
          if (initialMailboxId && await restoreLocal(initialMailboxId)) {
            if (!cancelled) { setInitialized(true); setError('Сервер недоступен. Открыт локальный черновик.'); }
            return;
          }
        } catch { /* Keep the original preparation failure; do not overwrite the local store. */ }
        if (!cancelled) setError(formatApiError(cause, 'Не удалось подготовить письмо.'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [allowed, initialDraftId, initialMailboxId, initialTransferId, initialShareId, sourceMessageId, mode, user?.id, offlineMode]); // eslint-disable-line react-hooks/exhaustive-deps

  const applyServerDraftSource = useCallback((source: MailMessageDetail) => {
    setRichDraftRequiresWeb(mailDraftNeedsRichEditor(source.body_html));
    setDraftId(source.id);
    setMailboxId(String(source.mailbox_id || initialMailboxId));
    setTo(recipientInputValue(draftRecipients(source, 'to')));
    setCc(recipientInputValue(draftRecipients(source, 'cc')));
    setBcc(recipientInputValue(draftRecipients(source, 'bcc')));
    setSubject(String(source.subject || ''));
    setBody(String(source.body_text || ''));
    setBodyHtml(mailDraftNeedsRichEditor(source.body_html) ? String(source.body_html || '') : '');
    setRichEditing(mailDraftNeedsRichEditor(source.body_html));
    setQuoteHtml('');
    setQuotePreview('');
    setShowCopies(Boolean((source.cc || []).length || (source.bcc || []).length));
    setRetainedAttachments(source.attachments || []);
    setReplyToMessageId(String(source.draft_context?.reply_to_message_id || ''));
    setForwardMessageId(String(source.draft_context?.forward_message_id || ''));
    const forwardSourceId = String(source.draft_context?.forward_message_id || '');
    const forwardRefs = source.draft_context?.forward_attachment_refs;
    const refsSeq = ++forwardRefsSeqRef.current;
    if (Array.isArray(forwardRefs) && forwardSourceId) {
      // The server draft records which forward attachments were kept; the
      // source message is fetched to materialize them for editing/removal.
      const refSet = new Set(forwardRefs.map((item) => String(item || '').trim()).filter(Boolean));
      setRestoredForwardRefs([...refSet]);
      setForwardAttachmentsPruned(true);
      void getMailMessage(forwardSourceId, String(source.mailbox_id || initialMailboxId)).then((forwardSource) => {
        if (forwardRefsSeqRef.current !== refsSeq) return;
        const matched = (forwardSource.attachments || []).filter((attachment) => (
          refSet.has(String(attachment.download_token || attachment.id || '').trim())
        ));
        setForwardedAttachments(matched);
        // Refs without a matching source attachment must stay in the payload:
        // dropping them here would silently narrow the user's selection, while
        // the server can still validate them against the original message.
        const matchedTokens = new Set(matched.map((attachment) => (
          String(attachment.download_token || attachment.id || '').trim()
        )));
        setRestoredForwardRefs([...refSet].filter((ref) => !matchedTokens.has(ref)));
      }).catch(() => undefined);
    } else {
      setRestoredForwardRefs([]);
    }
  }, [initialMailboxId]);

  const initializeFromSource = useCallback((source: MailMessageDetail) => {
    // These fields belong to the previous source, even when the compose mode
    // stays the same. A matching local draft is restored after initialization.
    setFiles([]);
    setRetainedAttachments([]);
    setForwardedAttachments([]);
    setForwardAttachmentsPruned(false);
    setRestoredForwardRefs([]);
    setDraftId('');
    setBcc('');
    setReplyToMessageId('');
    setForwardMessageId('');
    setRichDraftRequiresWeb(false);
    if (mode === 'draft') {
      applyServerDraftSource(source);
      return;
    }
    if (mode === 'reply' || mode === 'reply_all' || mode === 'forward') {
      const prepared = composeVariantForMode(source, mode);
      setMailboxId(String(source.mailbox_id || initialMailboxId));
      setTo(recipientInputValue(prepared.variant.to || []));
      setCc(recipientInputValue(prepared.variant.cc || []));
      setBcc(recipientInputValue(prepared.variant.bcc || []));
      setSubject(String(prepared.variant.subject || ''));
      setBody(prepared.body);
      setBodyHtml(''); setRichEditing(false);
      setQuoteHtml(prepared.quoteHtml);
      setQuotePreview(prepared.quotePreview);
      setQuoteExpanded(false);
      setShowCopies(Boolean((prepared.variant.cc || []).length || (prepared.variant.bcc || []).length));
      if (mode === 'forward') setForwardMessageId(source.id);
      else setReplyToMessageId(source.id);
      if (mode === 'forward') {
        setForwardedAttachments(
          (source.attachments || []).filter((attachment) => (
            attachment.downloadable !== false && !attachment.is_inline
          )),
        );
      }
    }
  }, [applyServerDraftSource, mode]);

  useEffect(() => {
    if (!initialized || lastSavedFingerprintRef.current) return;
    lastSavedFingerprintRef.current = transferredTextRef.current !== null ? 'unsaved-transfer' : fingerprint;
  }, [fingerprint, initialized]);

  const payload = useCallback((includeFiles: boolean, snapshot?: MailRichSnapshot | null) => {
    const hasQuote = Boolean(quoteHtml.trim());
    return {
      fromMailboxId: mailboxId,
      draftId,
      composeMode: mode,
      to: splitMailRecipients(to),
      cc: splitMailRecipients(cc),
      bcc: splitMailRecipients(bcc),
      subject,
      body: richEditing
        ? `${snapshot?.html ?? bodyHtml}${hasQuote ? buildNativeMailOutgoingHtml('', quoteHtml) : ''}`
        : hasQuote ? buildNativeMailOutgoingHtml(body, quoteHtml) : body,
      isHtml: richEditing || hasQuote,
      replyToMessageId,
      forwardMessageId,
      retainExistingAttachments: attachmentRefs(retainedAttachments),
      forwardAttachmentRefs: forwardAttachmentsPruned
        ? [...new Set([...attachmentRefs(forwardedAttachments), ...restoredForwardRefs])]
        : undefined,
      files: includeFiles ? files : [],
    };
  }, [bcc, body, cc, draftId, files, forwardAttachmentsPruned, forwardMessageId, forwardedAttachments, mailboxId, mode, quoteHtml, bodyHtml, restoredForwardRefs, richEditing, replyToMessageId, retainedAttachments, subject, to]);

  const saveDraft = useCallback(async ({ includeFiles, closeAfter = false, silent = false }: { includeFiles: boolean; closeAfter?: boolean; silent?: boolean }) => {
    if (!checkCurrentEditor(silent) || saveInFlightRef.current || sendInFlightRef.current || saving || sending || sendPendingRef.current || offlineMode || (richDraftRequiresWeb && !richEditing) || (richEditing && !richReady)) return false;
    saveInFlightRef.current = true;
    const requestId = ++saveRequestRef.current;
    const session = localSessionRef.current;
    const ownsEditor = () => mountedRef.current && requestId === saveRequestRef.current
      && currentAccessRef.current.userId === user?.id && currentAccessRef.current.allowed
      && localSessionRef.current === session;
    setSaveMode(silent ? 'auto' : 'manual');
    // A manual retry also counts as an attempt for this version of the draft.
    lastAutosaveAttemptRef.current = sendFingerprint;
    if (!silent) setError('');
    const editor = richEditor.current;
    let savedFingerprint = fingerprint;
    try {
      const snapshot = richEditing ? await editor!.snapshot() : null;
      if (!ownsEditor() || currentAccessRef.current.offlineMode) return false;
      if (snapshot) {
        setBody(snapshot.text); setBodyHtml(snapshot.html);
        savedFingerprint = JSON.stringify({ ...JSON.parse(fingerprint), body: snapshot.text, bodyHtml: snapshot.html });
      }
      if (forwardedAttachments.length && hasMissingAttachmentRefs(forwardedAttachments)) {
        throw new Error('Не все вложения исходного письма доступны. Откройте письмо заново.');
      }
      if (retainedAttachments.length && hasMissingAttachmentRefs(retainedAttachments)) {
        throw new Error('Не все вложения черновика доступны. Прикрепите их заново.');
      }
      let result = await saveMailDraft(payload(includeFiles, snapshot));
      if (!ownsEditor()) return false;
      setNeedsMailboxPassword(false);
      const nextDraftId = String(result.draft_id || result.id || draftId || '').trim();
      if (!nextDraftId) throw new Error('Сервер не подтвердил сохранение черновика. Изменения оставлены в редакторе.');
      setDraftId(nextDraftId);
      const expectedAttachments = retainedAttachments.length + (includeFiles ? files.length : 0);
      if (expectedAttachments > 0 && (!Array.isArray(result.attachments) || attachmentRefs(result.attachments).length < expectedAttachments)) {
        // Reconcile an incomplete ACK before clearing local files or retrying upload.
        // Typing during reconciliation changes the fingerprint. Never upload the
        // same selection again automatically while its server state is unknown.
        if (includeFiles && files.length) unconfirmedFilesRef.current = files;
        lastAutosaveAttemptRef.current = JSON.stringify({ ...JSON.parse(sendFingerprint), draftId: nextDraftId });
        const confirmed = await getMailMessage(nextDraftId, mailboxId);
        if (!ownsEditor()) return false;
        if (!Array.isArray(confirmed.attachments) || attachmentRefs(confirmed.attachments).length < expectedAttachments) {
          throw new Error('Сохранение вложений не подтверждено. Файлы оставлены в редакторе; проверьте серверный черновик перед повтором.');
        }
        result = { ...result, attachments: confirmed.attachments };
      }
      unconfirmedFilesRef.current = null;
      if (Array.isArray(result.attachments)) setRetainedAttachments(result.attachments);
      if (includeFiles) setFiles([]);
      lastSavedFingerprintRef.current = Array.isArray(result.attachments)
        ? JSON.stringify({ ...JSON.parse(savedFingerprint), retainedAttachments: attachmentRefs(result.attachments) })
        : savedFingerprint;
      setDraftStatus('Черновик сохранён');
      if (user?.id) void acknowledgeMailComposeTransfer(first(params.transferId), user.id).catch(() => undefined);
      if (closeAfter && currentFingerprintRef.current === savedFingerprint) goBackOrReplace('/(shell)/mail');
      return true;
    } catch (cause) {
      if (ownsEditor()) {
        const text = formatApiError(cause, 'Не удалось сохранить черновик.');
        if (requiresMailboxPassword(cause) && unconfirmedFilesRef.current !== files) {
          setNeedsMailboxPassword(true);
          setDraftStatus(text);
        } else {
          setNeedsMailboxPassword(false);
          setDraftStatus(silent ? text : '');
          if (!silent) setError(text);
        }
      }
      return false;
    } finally {
      editor?.release();
      saveInFlightRef.current = false;
      if (requestId === saveRequestRef.current) setSaveMode('idle');
    }
  }, [checkCurrentEditor, draftId, files, fingerprint, forwardedAttachments, mailboxId, offlineMode, payload, retainedAttachments, richDraftRequiresWeb, richEditing, richReady, sendPending, saving, sendFingerprint, sending, user?.id]);

  useEffect(() => {
    if (!initialized || !hasUnsavedChanges || sending || saving || sendPending || offlineMode || (richDraftRequiresWeb && !richEditing) || (richEditing && !richReady)) return;
    if (needsMailboxPassword || lastAutosaveAttemptRef.current === sendFingerprint || unconfirmedFilesRef.current === files) return;
    const timer = setTimeout(() => {
      void saveDraft({ includeFiles: files.length > 0, silent: true });
    }, AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [files, hasUnsavedChanges, initialized, needsMailboxPassword, offlineMode, richDraftRequiresWeb, richEditing, richReady, saveDraft, saving, sendPending, sendFingerprint, sending]);

  const contacts = useMailContactSuggestions(
    activeRecipient === 'to' ? to : !showCopies ? '' : activeRecipient === 'cc' ? cc : bcc,
    mailboxId, allowed && hasOpenEditor ? Number(user?.id || 0) : 0, offlineMode, hasPermission('address_book.read'),
  );

  const addContact = useCallback((contact: MailContact) => {
    const email = String(contact.email || contact.value || '').trim();
    if (!email) return;
    const update = (value: string) => {
      const parts = value.split(/[;,\n]/);
      parts[parts.length - 1] = email;
      return `${parts.map((part) => part.trim()).filter(Boolean).join('; ')}; `;
    };
    if (activeRecipient === 'to') setTo(update);
    else if (activeRecipient === 'cc') setCc(update);
    else setBcc(update);
  }, [activeRecipient]);

  const discardLocalDraftAndClose = useCallback(async () => {
    if (!checkCurrentEditor() || saveInFlightRef.current || sendInFlightRef.current) return;
    saveInFlightRef.current = true;
    setSaveMode('manual');
    const session = localSessionRef.current;
    try {
      await session?.clear();
      if (!mountedRef.current || localSessionRef.current !== session) return;
      localPendingRef.current = null;
      localSessionRef.current = null;
      goBackOrReplace('/(shell)/mail');
    } catch {
      if (mountedRef.current && localSessionRef.current === session) {
        setError('Не удалось удалить локальный черновик. Повторите закрытие.');
      }
    } finally {
      saveInFlightRef.current = false;
      if (mountedRef.current) setSaveMode('idle');
    }
  }, [checkCurrentEditor]);

  const selectMailbox = useCallback((nextMailboxId: string) => {
    if (nextMailboxId === mailboxId) return;
    const previous = localSessionRef.current;
    setMailboxId(nextMailboxId);
    setNeedsMailboxPassword(false);
    setDraftStatus('');
    // The server draft belongs to the old mailbox — a fresh one is created
    // under the new sender on the next save instead of risking a
    // cross-mailbox update or a rejection.
    if (draftId) setDraftId('');
    if (!user?.id || !nextMailboxId) return;
    const next = createMailComposeDraftSession({ userId: user.id, mailboxId: nextMailboxId, sourceId: localSourceId, mode });
    localPendingRef.current = null;
    localSessionRef.current = next;
    // The local draft is keyed by mailbox — re-save the current editor state
    // under the new mailbox and drop the stale record so reopening this
    // composer under the new sender finds it (attachments live under the
    // user-scoped copy directory, keys stay valid).
    void next.write({ ...localState, draftId: '' })
      .then(() => previous?.clear().catch(() => undefined))
      .catch(() => {
        // Roll back to the still-valid previous session: autosave must keep
        // writing under the old mailbox instead of a broken empty record.
        if (localSessionRef.current === next) localSessionRef.current = previous;
        if (mountedRef.current) setError('Локальный черновик не перенесён на новый ящик. Проверьте список черновиков.');
      });
  }, [draftId, localSourceId, localState, mailboxId, mode, user?.id]);

  const saveLocalAndClose = useCallback(async () => {
    if (!checkCurrentEditor() || saveInFlightRef.current || sendInFlightRef.current || !initialized) return;
    const session = localSessionRef.current;
    if (!session) {
      setError('Локальный черновик недоступен. Письмо оставлено в редакторе.');
      return;
    }
    if (richEditing && !richReady) {
      setError('Дождитесь восстановления редактора перед сохранением.');
      return;
    }
    const ownsEditor = () => mountedRef.current && currentAccessRef.current.userId === user?.id
      && currentAccessRef.current.allowed && localSessionRef.current === session;
    saveInFlightRef.current = true;
    setSaveMode('manual');
    const editor = richEditor.current;
    try {
      const snapshot = richEditing ? await editor!.snapshot() : null;
      if (!ownsEditor()) return;
      const state = { ...localState, ...(snapshot ? { body: snapshot.text, bodyHtml: snapshot.html } : {}) };
      await session.write(state);
      if (!ownsEditor()) return;
      localPendingRef.current = null;
      setLocalDraftStatus('Сохранено на устройстве');
      goBackOrReplace('/(shell)/mail');
    } catch {
      if (ownsEditor()) setError('Не удалось сохранить на устройстве. Письмо оставлено в редакторе.');
    } finally {
      editor?.release();
      saveInFlightRef.current = false;
      if (mountedRef.current) setSaveMode('idle');
    }
  }, [checkCurrentEditor, initialized, localState, richEditing, richReady, user?.id]);

  const attemptClose = useCallback(() => {
    if (saveInFlightRef.current) return;
    if (sendInFlightRef.current) {
      Alert.alert('Письмо отправляется', 'Дождитесь результата отправки.');
      return;
    }
    if (!hasUnsavedChanges) {
      goBackOrReplace('/(shell)/mail');
      return;
    }
    Alert.alert('Закрыть письмо?', offlineMode ? 'Сохраните письмо на устройстве, чтобы продолжить без сети. Отправка не выполняется.' : files.length ? 'Новые вложения ещё не сохранены. Сохраните черновик перед закрытием.' : 'Несохранённые изменения можно оставить в черновике.', [
      { text: 'Продолжить', style: 'cancel' },
      { text: 'Закрыть без изменений', style: 'destructive', onPress: () => { void discardLocalDraftAndClose(); } },
      { text: offlineMode ? 'Сохранить на устройстве и закрыть' : 'Сохранить и закрыть', onPress: () => { if (offlineMode) void saveLocalAndClose(); else void saveDraft({ includeFiles: true, closeAfter: true }); } },
    ]);
  }, [discardLocalDraftAndClose, files.length, hasUnsavedChanges, offlineMode, saveDraft, saveLocalAndClose]);

  useAndroidBackHandler(() => {
    attemptClose();
    return true;
  });

  // Server-driven attachment limits: refreshed for the signed-in user while the
  // editor is online. Offline and account switches fall back to the shipped defaults.
  useEffect(() => {
    let active = true;
    setAttachmentLimits(DEFAULT_MAIL_LIMITS);
    if (!allowed || offlineMode) return undefined;
    void loadMailAttachmentLimits().then((limits) => {
      if (active) setAttachmentLimits(limits);
    }, () => undefined);
    return () => { active = false; };
  }, [allowed, offlineMode, user?.id]);

  const combinedAttachmentEntries = useCallback((pickedFiles: readonly { name: string; size?: number | null }[]) => ([
    ...retainedAttachments,
    ...forwardedAttachments,
    ...pickedFiles,
  ]), [forwardedAttachments, retainedAttachments]);

  const pickFiles = useCallback(async (source?: 'gallery' | 'camera') => {
    if (offlineMode || sending || saving || !checkCurrentEditor()) return;
    const session = localSessionRef.current;
    const ownsEditor = () => mountedRef.current && currentAccessRef.current.userId === user?.id
      && currentAccessRef.current.allowed && localSessionRef.current === session;
    setError('');
    try {
      const picked = source
        ? validateMailUploadFiles([...files, ...await pickNativeAttachments(source)], attachmentLimits)
        : await pickMailAttachments(files, attachmentLimits);
      if (!ownsEditor()) return;
      // The picker validates its own batch; the letter as a whole also counts
      // the retained and forwarded attachments the server will merge at send time.
      checkMailAttachmentLimits(combinedAttachmentEntries(picked), attachmentLimits);
      setFiles(picked);
    } catch (cause) {
      if (ownsEditor()) setError(formatApiError(cause, 'Не удалось добавить вложения.'));
    }
  }, [attachmentLimits, checkCurrentEditor, combinedAttachmentEntries, files, offlineMode, saving, sending, user?.id]);

  const send = useCallback(async () => {
    if (loading || saving || sending || offlineMode || (richDraftRequiresWeb && !richEditing) || (richEditing && !richReady)) return;
    const toValues = splitMailRecipients(to);
    const allRecipients = [...toValues, ...splitMailRecipients(cc), ...splitMailRecipients(bcc)];
    if (!toValues.length) {
      setError('Укажите хотя бы одного получателя в поле «Кому».');
      return;
    }
    const invalid = invalidMailRecipients(allRecipients);
    if (invalid.length) {
      setError(`Проверьте адреса: ${invalid.join(', ')}`);
      return;
    }
    try {
      // The server merges picked files with retained/forwarded attachments at
      // send time, so the combined set must fit the count/size budget before
      // the idempotency prepare starts any irreversible work.
      checkMailAttachmentLimits(combinedAttachmentEntries(files), attachmentLimits);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Вложения превышают допустимые ограничения.');
      return;
    }
    const confirmSubjectAndSend = () => {
      if (!String(subject || '').trim()) {
        Alert.alert('Отправить без темы?', 'У письма не указана тема.', [
          { text: 'Отмена', style: 'cancel' },
          { text: 'Отправить', onPress: () => { void performSend(); } },
        ]);
        return;
      }
      void performSend();
    };
    const regularRetainedCount = retainedAttachments.filter((attachment) => !attachment.is_inline).length;
    if (mailBodyMentionsAttachment(body) && files.length === 0 && regularRetainedCount === 0 && forwardedAttachments.length === 0) {
      Alert.alert('Проверьте вложение', 'В тексте упомянуто вложение, но файлы не прикреплены.', [
        { text: 'Вернуться', style: 'cancel' },
        { text: 'Отправить без файла', onPress: confirmSubjectAndSend },
      ]);
      return;
    }
    confirmSubjectAndSend();
  }, [attachmentLimits, bcc, body, bodyHtml, cc, combinedAttachmentEntries, files, files.length, forwardedAttachments.length, loading, offlineMode, retainedAttachments, richDraftRequiresWeb, richEditing, richReady, saving, sending, subject, to]); // eslint-disable-line react-hooks/exhaustive-deps

  const performSend = useCallback(async (retryApproved = false): Promise<void> => {
    if (!checkCurrentEditor() || (richDraftRequiresWeb && !richEditing) || (richEditing && !richReady) || sendInFlightRef.current || saveInFlightRef.current) return;
    sendInFlightRef.current = true;
    setSending(true);
    setUploadProgress(null);
    setError('');
    const localSession = localSessionRef.current;
    const editor = richEditor.current;
    const ownsEditor = () => mountedRef.current && currentAccessRef.current.userId === user?.id
      && currentAccessRef.current.allowed && localSessionRef.current === localSession;
    try {
      const snapshot = richEditing ? await editor!.snapshot() : null;
      if (!ownsEditor()) return;
      if (snapshot) { setBody(snapshot.text); setBodyHtml(snapshot.html); }
      if (!localSession) throw new Error('Локальный черновик недоступен. Отправка приостановлена для сохранности письма.');
      // On send the visible forward list is sent as an exact allowlist so the
      // server validates it against the source message instead of silently
      // forwarding whatever still happens to be there. A selected file without
      // a usable token must block before the pending send is even prepared.
      if (forwardMessageId && forwardedAttachments.length && hasMissingAttachmentRefs(forwardedAttachments)) {
        if (ownsEditor()) setError('Не все вложения исходного письма доступны. Откройте письмо заново.');
        return;
      }
      if (retainedAttachments.length && hasMissingAttachmentRefs(retainedAttachments)) {
        if (ownsEditor()) setError('Не все вложения черновика доступны. Прикрепите их заново.');
        return;
      }
      let exactForwardRefs: string[] | undefined;
      if (forwardMessageId && !forwardAttachmentsPruned && forwardedAttachments.length) {
        exactForwardRefs = attachmentRefs(forwardedAttachments);
      }
      const preparedOrError = await localSession.prepareSend({ ...localState, ...(snapshot ? { body: snapshot.text, bodyHtml: snapshot.html } : {}) }, createSendIdempotencyKey).then(
        (value) => ({ ok: true as const, value }),
        (cause: unknown) => ({ ok: false as const, cause }),
      );
      if (!preparedOrError.ok) {
        // Прошлая отправка не подтверждена, а текст успели изменить: без явного
        // решения экран навсегда клинит на pending-записи — ни отправить, ни сохранить.
        if (ownsEditor() && localSessionRef.current === localSession) {
          Alert.alert('Отправка не подтверждена', 'Результат предыдущей отправки неизвестен. Отправить изменённое письмо как новое? Если прошлое уже доставлено, получатель увидит дубль.', [
            { text: 'Проверю отправленные', style: 'cancel' },
            {
              text: 'Отправить заново', onPress: () => {
                void (async () => {
                  await localSession.resolvePending().catch(() => undefined);
                  if (!ownsEditor() || localSessionRef.current !== localSession) return;
                  sendPendingRef.current = false; setSendPending(false);
                  void performSend(true);
                })();
              },
            },
          ]);
        }
        return;
      }
      const prepared = preparedOrError.value;
      if (!ownsEditor() || currentAccessRef.current.offlineMode) return;
      sendPendingRef.current = true; setSendPending(true);
      if (prepared.retry && !retryApproved) {
        Alert.alert('Повторить отправку?', 'Результат предыдущей отправки неизвестен. Проверьте папку «Отправленные»: повтор может создать второе письмо.', [
          { text: 'Вернуться', style: 'cancel', onPress: () => { sendPendingRef.current = false; setSendPending(false); } },
          { text: 'Повторить отправку', onPress: () => { void performSend(true); } },
        ]);
        return;
      }
      const sendKey = prepared.sendAttempt!.key;
      sendAttemptRef.current = { fingerprint: sendFingerprint, key: sendKey };
      try {
        await sendMailMessage({
          ...payload(true, snapshot),
          ...(exactForwardRefs ? { forwardAttachmentRefs: exactForwardRefs } : {}),
          files: prepared.state.files,
        }, {
          idempotencyKey: sendKey,
          onUploadProgress: (event) => {
            if (!ownsEditor()) return;
            const total = Number(event.total || 0);
            setUploadProgress(total > 0 ? Math.min(1, Number(event.loaded || 0) / total) : null);
          },
        });
      } catch (cause) {
        // MAIL_SEND_SOURCE_UNAVAILABLE is raised strictly before the message
        // leaves the outbox, so the pending guard can be released safely: the
        // user fixes the source/attachments and sends again without a duplicate.
        if (mailConflictCode(cause) === 'MAIL_SEND_SOURCE_UNAVAILABLE' && ownsEditor()) {
          await localSession.resolvePending(sendKey);
          if (!ownsEditor()) return;
          sendPendingRef.current = false;
          setSendPending(false);
          sendAttemptRef.current = null;
          setError(formatApiError(cause, 'Письмо не отправлено. Проверьте исходное письмо и вложения.'));
          return;
        }
        throw cause;
      }
      if (localSessionRef.current === localSession) localPendingRef.current = null;
      await localSession.completeSend(sendKey).catch(() => undefined);
      if (user?.id) void acknowledgeMailComposeTransfer(first(params.transferId), user.id).catch(() => undefined);
      await localSession?.clear().catch(() => undefined);
      if (!ownsEditor()) return;
      localPendingRef.current = null;
      localSessionRef.current = null;
      sendAttemptRef.current = null; setSendPending(false);
      lastSavedFingerprintRef.current = fingerprint;
      router.replace({ pathname: '/(shell)/mail', params: { mailboxId, folder: 'sent' } } as never);
    } catch (cause) {
      if (ownsEditor()) setError(formatApiError(cause, 'Не удалось подтвердить отправку. Проверьте папку «Отправленные» перед повтором.'));
    } finally {
      editor?.release();
      sendInFlightRef.current = false;
      if (mountedRef.current) { setSending(false); setUploadProgress(null); }
    }
  }, [checkCurrentEditor, fingerprint, forwardAttachmentsPruned, forwardMessageId, forwardedAttachments, localState, mailboxId, payload, retainedAttachments, richDraftRequiresWeb, richEditing, richReady, sendFingerprint]);

  const deleteDraft = useCallback(() => {
    if (!draftId || sending || offlineMode) return;
    Alert.alert('Удалить черновик?', 'Текст и сохранённые вложения будут удалены.', [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Удалить', style: 'destructive', onPress: () => {
        if (!checkCurrentEditor() || saveInFlightRef.current || sendInFlightRef.current) return;
        saveInFlightRef.current = true;
        setSaveMode('manual');
        void deleteMailDraft(draftId, mailboxId).then(() => {
          if (!mountedRef.current) return;
          localPendingRef.current = null;
          const localSession = localSessionRef.current; localSessionRef.current = null;
          void localSession?.clear().catch(() => undefined);
          lastSavedFingerprintRef.current = fingerprint;
          goBackOrReplace('/(shell)/mail');
        }).catch((cause) => {
          if (mountedRef.current) setError(formatApiError(cause, 'Не удалось удалить черновик.'));
        }).finally(() => {
          saveInFlightRef.current = false;
          if (mountedRef.current) setSaveMode('idle');
        });
      } },
    ]);
  }, [checkCurrentEditor, draftId, fingerprint, mailboxId, offlineMode, sending]);

  const attachmentRows = useMemo(() => [
    ...files.map((file, index) => ({
      key: `${file.uri}:${index}`,
      file,
      name: file.name,
      size: file.size,
      onRemove: () => setFiles((current) => current.filter((_, position) => position !== index)),
    })),
    ...retainedAttachments.map((attachment, index) => ({
      key: `saved:${attachment.download_token || attachment.id || index}`,
      name: attachment.name,
      size: Number(attachment.size || 0),
      saved: attachment,
      note: draftId ? undefined : 'Ожидает сохранения в новом ящике',
      onRemove: () => setRetainedAttachments((current) => current.filter((item) => item !== attachment)),
    })),
    ...forwardedAttachments.map((attachment, index) => ({
      key: `forward:${attachment.download_token || attachment.id || index}`,
      name: attachment.name || 'Вложение',
      size: Number(attachment.size || 0),
      note: 'из письма',
      onRemove: () => {
        setForwardedAttachments((current) => current.filter((item) => item !== attachment));
        setForwardAttachmentsPruned(true);
      },
    })),
  ], [files, retainedAttachments, forwardedAttachments, draftId]);

  if (!allowed) {
    return <AccountScreenScaffold title="Письмо" tokens={tokens} onBack={() => goBackOrReplace('/(shell)/mail')}><AccountSectionCard tokens={tokens} title="Нет доступа" description="Для почты нужно право mail.access.">{null}</AccountSectionCard></AccountScreenScaffold>;
  }

  if (offlineMode && !initialMailboxId && !hasOpenEditor) {
    return <AccountScreenScaffold title="Локальные черновики" tokens={tokens} onBack={attemptClose}>
      {loading ? <ActivityIndicator color={tokens.accentText} /> : <AccountSectionCard tokens={tokens}
        title="Сохранено на устройстве" description="Выберите письмо, чтобы продолжить редактирование без подключения.">
        {error ? <Text accessibilityRole="alert" style={{ color: tokens.textPrimary }}>{error}</Text> : null}
        {!error && offlineDrafts.length === 0 ? <Text style={{ color: tokens.textSecondary }}>Локальных черновиков пока нет.</Text> : null}
        {offlineDrafts.map((draft) => <Pressable key={JSON.stringify([draft.mailboxId, draft.sourceId, draft.mode])}
          accessibilityRole="button" style={{ padding: 12, minHeight: 56 }}
          onPress={() => {
            const shareDraft = draft.mode === 'new' && draft.sourceId.startsWith('share:');
            router.setParams({ mailboxId: draft.mailboxId, mode: draft.mode,
              sourceMessageId: shareDraft || draft.mode === 'draft' ? undefined : draft.sourceId,
              draftId: draft.mode === 'draft' ? draft.sourceId : undefined, transferId: undefined,
              shareId: shareDraft ? draft.sourceId.slice(6) : undefined });
          }}>
          <Text style={{ color: tokens.textPrimary, fontSize: 16 }}>{draft.subject || 'Без темы'}</Text>
          <Text style={{ color: tokens.textSecondary }}>{composeTitle(draft.mode as NativeMailComposeMode)}</Text>
        </Pressable>)}
      </AccountSectionCard>}
    </AccountScreenScaffold>;
  }

  if (!loading && !initialized) {
    return <AccountScreenScaffold title={composeTitle(mode)} tokens={tokens} onBack={attemptClose}>
      <AccountSectionCard tokens={tokens} title="Не удалось открыть редактор"
        description={error || 'Данные письма пока недоступны. Вернитесь к списку и повторите открытие.'}>
        <Pressable accessibilityRole="button" onPress={() => goBackOrReplace('/(shell)/mail')} style={styles.secondaryButton}>
          <Text style={{ color: tokens.accentText }}>К списку писем</Text>
        </Pressable>
      </AccountSectionCard>
    </AccountScreenScaffold>;
  }

  if (richDraftRequiresWeb && !richEditing) {
    return (
      <AccountScreenScaffold title="Форматированный черновик" tokens={tokens} onBack={() => goBackOrReplace('/(shell)/mail')}>
        <AccountSectionCard
          tokens={tokens}
          title="Форматированный черновик защищён"
          description="Этот черновик содержит HTML и встроенное оформление. Редактирование временно недоступно, чтобы приложение не повредило содержимое."
        >{null}</AccountSectionCard>
        {localDraftStatus ? <Text accessibilityLiveRegion="polite" style={{ color: localDraftStatus.includes('Не удалось') ? tokens.error : tokens.textSecondary }}>{localDraftStatus}</Text> : null}
        {bodyHtml ? <NativeMailHtmlBody bodyHtml={bodyHtml} plainText={body} attachments={retainedAttachments} tokens={tokens} /> : null}
      </AccountScreenScaffold>
    );
  }

  const ccCount = splitMailRecipients(cc).length;
  const bccCount = splitMailRecipients(bcc).length;
  const copySummary = [ccCount ? `Копия: ${ccCount}` : '', bccCount ? `Скрытая копия: ${bccCount}` : ''].filter(Boolean).join(' · ');
  const copyVisibleLabel = showCopies
    ? 'Скрыть'
    : !copySummary
      ? 'Копии'
      : width / fontScale < 260
        ? copySummary.replace(' · ', '\n').replace(/: /g, ':\u00a0')
        : copySummary;
  const suggestions = contacts.length ? (
    <View style={[styles.suggestions, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
      {contacts.map((contact, index) => {
        const email = String(contact.email || contact.value || '');
        const label = String(contact.display || contact.name || email);
        return <Pressable key={`${email}:${index}`} disabled={sending || saving} testID={`native-mail-contact-suggestion-${index}`} accessibilityRole="button" accessibilityLabel={label.includes(email) ? label : `${label}, ${email}`} onPress={() => addContact(contact)} style={styles.suggestion}><MaterialCommunityIcons name="account-outline" size={19} color={tokens.iconMuted} /><View style={styles.suggestionText}><Text numberOfLines={1} style={[styles.suggestionName, { color: tokens.textPrimary }]}>{label}</Text>{label !== email ? <Text numberOfLines={2} style={[styles.suggestionEmail, { color: tokens.textSecondary }]}>{email}</Text> : null}</View></Pressable>;
      })}
    </View>
  ) : null;
  const visibleDraftStatus = sending
    ? (uploadProgress === null ? 'Отправляем…' : `Загрузка ${Math.round(uploadProgress * 100)}%`)
    : saving
      ? 'Сохраняем…'
      : draftStatus === 'Черновик сохранён' && (hasUnsavedText || files.length > 0)
        ? (hasUnsavedText ? 'Есть несохранённые изменения' : 'Текст сохранён. Новые вложения ещё не сохранены.')
        : files.length && !hasUnsavedText && !draftStatus
          ? 'Новые вложения ещё не сохранены.'
          : offlineMode
            ? (draftStatus.includes('Не удалось') ? draftStatus : '')
            : draftStatus;
  const localSaveFailed = localDraftStatus.includes('Не удалось');
  const status = visibleDraftStatus || (!localSaveFailed && localDraftStatus);
  const statusIsProblem = Boolean(status && (needsMailboxPassword || status.includes('Не удалось')));
  const hasContent = Boolean(to || cc || bcc || subject || body || bodyHtml || files.length || draftId || mode !== 'new');
  const headerSubtitle = status && !statusIsProblem && (visibleDraftStatus || hasContent) ? status : '';
  const narrowHeader = width / fontScale < 360;
  const actionColor = tokens.accentText;
  const sender = selectedMailbox?.mailbox_email || selectedMailbox?.label || 'Ящик';

  return (
    <AccountScreenScaffold
      title={composeTitle(mode)}
      fillViewport
      tokens={tokens}
      onBack={attemptClose}
      backIcon="close"
      subtitle={headerSubtitle || undefined}
      footer={(
        <View testID="native-mail-compose-toolbar" style={styles.toolbar}>
          <Pressable testID="native-mail-add-files" disabled={loading || sending || saving || offlineMode} onPress={() => { void pickFiles(); }} accessibilityRole="button" accessibilityLabel="Добавить вложения" accessibilityState={{ disabled: loading || sending || saving || offlineMode }} style={[styles.headerAction, { opacity: loading || sending || saving || offlineMode ? 0.45 : 1 }]}>
            <MaterialCommunityIcons name="paperclip" size={22} color={actionColor} />
          </Pressable>
          {(['gallery', 'camera'] as const).map(source => (
            <Pressable key={source} testID={`native-mail-add-${source}`} accessibilityRole="button"
              accessibilityLabel={source === 'camera' ? 'Сделать снимок' : 'Добавить фото или видео'}
              disabled={loading || sending || saving || offlineMode}
              onPress={() => { void pickFiles(source); }}
              style={[styles.headerAction, { opacity: loading || sending || saving || offlineMode ? 0.45 : 1 }]}>
              <MaterialCommunityIcons name={source === 'camera' ? 'camera-outline' : 'image-outline'} size={22} color={actionColor} />
            </Pressable>
          ))}
          {!richEditing ? (
            <Pressable accessibilityRole="button" accessibilityLabel="Форматировать текст" disabled={sending || saving} onPress={() => { setBodyHtml(buildNativeMailOutgoingHtml(body)); setRichEditing(true); }} style={[styles.headerAction, { opacity: sending || saving ? 0.45 : 1 }]}>
              <MaterialCommunityIcons name="format-text" size={21} color={actionColor} />
            </Pressable>
          ) : null}
          <View style={styles.toolbarSpacer} />
          {files.length || moreOpen ? <Text numberOfLines={2} style={[styles.toolbarHint, { color: tokens.textSecondary }]}>{`До ${attachmentLimits.max_files} файлов, по ${mailByteLabel(attachmentLimits.max_file_bytes)}`}</Text> : null}
        </View>
      )}
      rightAction={(
        <View style={styles.headerActions}>
          <Pressable testID="native-mail-compose-more" accessibilityRole="button" accessibilityLabel="Действия с черновиком" accessibilityState={{ expanded: moreOpen }} onPress={() => setMoreOpen(!moreOpen)} style={styles.headerAction}><MaterialCommunityIcons name="dots-vertical" size={23} color={tokens.iconMuted} /></Pressable>
          <Pressable testID="native-mail-send" onPress={() => { void send(); }} disabled={sending || saving || offlineMode || loading || (richEditing && !richReady)} accessibilityRole="button" accessibilityLabel="Отправить письмо" accessibilityState={{ disabled: sending || saving || offlineMode || loading || (richEditing && !richReady), busy: sending }} style={[styles.sendButton, { backgroundColor: tokens.primary, opacity: sending || saving || offlineMode || loading || (richEditing && !richReady) ? 0.5 : 1 }]}>
            {sending ? <ActivityIndicator size="small" color="#fff" /> : <MaterialCommunityIcons name="send" size={18} color="#fff" />}
            {narrowHeader ? null : <Text style={styles.sendButtonText}>Отправить</Text>}
          </Pressable>
        </View>
      )}
    >
      {loading ? <View style={styles.loading}><ActivityIndicator color={tokens.accentText} /></View> : (
        <>
          {offlineMode ? <Text accessibilityRole="alert" style={[styles.warning, { color: tokens.warning }]}>Нет сети: отправка и сохранение на сервере недоступны. Состояние локальной копии показано ниже.</Text> : null}
          {error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
          {sendPending ? <View><Text accessibilityRole="alert" style={[styles.warning, { color: tokens.warning }]}>Предыдущая отправка ещё не подтверждена. Проверьте «Отправленные» перед повтором. Сохранение на сервере приостановлено.</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Проверить отправленные" disabled={sending || saving} style={styles.secondaryButton} onPress={() => router.push({ pathname: '/(shell)/mail', params: { mailboxId, folder: 'sent' } } as never)}><Text style={{ color: tokens.accentText }}>Проверить отправленные</Text></Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Сохранить как черновик" disabled={sending || saving} style={styles.secondaryButton} onPress={() => {
              void (async () => {
                // User checked «Отправленные» and chose to keep editing: lift
                // the send-pending hold and persist the current text again.
                await localSessionRef.current?.resolvePending().catch(() => undefined);
                if (!mountedRef.current) return;
                sendPendingRef.current = false;
                setSendPending(false);
                void saveDraft({ includeFiles: true });
              })();
            }}><Text style={{ color: tokens.accentText }}>Сохранить как черновик</Text></Pressable>
          </View> : null}
          {hasExternalRecipients ? <Text accessibilityLiveRegion="polite" style={[styles.externalNotice, { color: tokens.accentText }]}>В письме есть внешние получатели. Проверьте адреса перед отправкой.</Text> : null}
          {localSaveFailed ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{localDraftStatus}</Text> : null}
          {status && statusIsProblem ? (
            <Text accessibilityLiveRegion="polite" style={[styles.draftStatus, {
              color: needsMailboxPassword ? tokens.warning : status.includes('Не удалось') ? tokens.error : tokens.textSecondary,
            }]}>{status}</Text>
          ) : null}
          {needsMailboxPassword && mailboxId && !offlineMode && !sending && !saving ? (
            <View style={styles.recoveryActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Настройки почты"
                style={styles.inlineAction}
                onPress={() => {
                  localPendingRef.current?.();
                  router.push({ pathname: '/(shell)/mail/settings', params: { mailboxId } } as never);
                }}
              >
                <Text style={[styles.inlineActionText, { color: actionColor }]}>Настройки почты</Text>
              </Pressable>
              {!sendPending && (!richEditing || richReady) && (!richDraftRequiresWeb || richEditing) ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Повторить сохранение"
                  style={styles.inlineAction}
                  onPress={() => { void saveDraft({ includeFiles: true }); }}
                >
                  <Text style={[styles.inlineActionText, { color: actionColor }]}>Повторить сохранение</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {moreOpen ? <View style={styles.footerActions}>
            <Pressable testID="native-mail-save-draft" disabled={saving || sending || sendPending || offlineMode || loading || (richEditing && !richReady)} accessibilityRole="button" onPress={() => { void saveDraft({ includeFiles: true }); }} style={[styles.secondaryButton, { borderColor: tokens.border, opacity: saving || sending || sendPending || offlineMode || loading || (richEditing && !richReady) ? 0.5 : 1 }]}><MaterialCommunityIcons name="content-save-outline" size={20} color={tokens.accentText} /><Text style={[styles.secondaryText, { color: tokens.accentText }]}>Сохранить</Text></Pressable>
          </View> : null}
          {moreOpen && draftId ? <Pressable disabled={saving || sending || offlineMode} accessibilityRole="button" onPress={deleteDraft} style={styles.deleteDraft}><MaterialCommunityIcons name="trash-can-outline" size={19} color={tokens.error} /><Text style={[styles.deleteDraftText, { color: tokens.error }]}>Удалить черновик</Text></Pressable> : null}
          <View style={[styles.composeCard, { backgroundColor: tokens.panelSolid, flexGrow: 1 }]}>
          {mailboxes.length > 1 ? (
            <View>
              <Pressable accessibilityRole="button" accessibilityLabel="Выбрать ящик отправителя" accessibilityState={{ expanded: mailboxPickerOpen, disabled: sending || saving }} disabled={sending || saving} testID="native-mail-sender-picker" onPress={() => setMailboxPickerOpen((value) => !value)} style={[styles.fieldLine, { borderBottomColor: tokens.borderSoft }]}>
                <Text style={[styles.label, { color: tokens.textSecondary }]}>От</Text>
                <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.sender, { color: tokens.textPrimary }]}>{sender}</Text>
                <MaterialCommunityIcons name={mailboxPickerOpen ? 'chevron-up' : 'chevron-down'} size={22} color={tokens.iconMuted} />
              </Pressable>
              {mailboxPickerOpen ? (
                <View style={[styles.pickerList, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
                  {mailboxes.map((mailbox) => {
                    const active = mailboxId === String(mailbox.id);
                    const label = String(mailbox.label || mailbox.mailbox_email || 'Ящик');
                    return <Pressable key={mailbox.id} testID={`native-mail-sender-option-${mailbox.id}`} accessibilityRole="button" accessibilityState={{ selected: active, disabled: sending || saving }} disabled={sending || saving} onPress={() => { selectMailbox(String(mailbox.id)); setMailboxPickerOpen(false); }} style={[styles.pickerOption, { backgroundColor: active ? tokens.selected : 'transparent' }]}>
                      <View style={styles.pickerOptionText}>
                        <Text numberOfLines={1} style={[styles.pickerOptionTitle, { color: tokens.textPrimary }]}>{label}</Text>
                        {mailbox.mailbox_email && mailbox.label ? <Text numberOfLines={1} style={[styles.pickerOptionEmail, { color: tokens.textSecondary }]}>{mailbox.mailbox_email}{mailbox.is_primary ? ' · основной' : ''}</Text> : null}
                      </View>
                      {active ? <MaterialCommunityIcons name="check" size={20} color={tokens.accentText} /> : null}
                    </Pressable>;
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
          <RecipientInput
            disabled={textLocked}
            label="Кому"
            value={to}
            tokens={tokens}
            testID="native-mail-to"
            onFocus={() => setActiveRecipient('to')}
            onChangeText={setTo}
            wideAction={!showCopies && Boolean(copySummary)}
            rightAction={(
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={showCopies ? 'Скрыть копии' : copySummary ? `Показать копии. ${copySummary}` : 'Добавить копию'}
                accessibilityState={{ expanded: showCopies }}
                onPress={() => setShowCopies((value) => !value)}
                style={styles.copyToggle}
              >
                <Text style={[styles.copyLabel, { color: actionColor }]}>{copyVisibleLabel}</Text>
                <MaterialCommunityIcons name={showCopies ? 'chevron-up' : 'chevron-down'} size={20} color={actionColor} />
              </Pressable>
            )}
          />
          {activeRecipient === 'to' ? suggestions : null}
          {showCopies ? (
            <>
              <RecipientInput disabled={textLocked} label="Копия" value={cc} tokens={tokens} onFocus={() => setActiveRecipient('cc')} onChangeText={setCc} />
              {activeRecipient === 'cc' ? suggestions : null}
              <RecipientInput disabled={textLocked} label="Скрытая копия" value={bcc} tokens={tokens} onFocus={() => setActiveRecipient('bcc')} onChangeText={setBcc} />
              {activeRecipient === 'bcc' ? suggestions : null}
            </>
          ) : null}
          <ComposeField disabled={textLocked || loading} label="Тема" value={subject} tokens={tokens} testID="native-mail-subject" onChangeText={setSubject} />
          <View style={styles.bodyCard}>
          {richEditing ? (
            <NativeMailRichEditor
              ref={richEditor} key={`${user?.id}:${initialMailboxId}:${sourceMessageId}:${initialDraftId}:${mode}`}
              initialHtml={bodyHtml} disabled={sending || saving} tokens={tokens}
              onReady={setRichReady} onChange={(value) => { setBody(value.text); setBodyHtml(value.html); }}
            />
          ) : (
            <View style={styles.bodyRow}>
              <TextInput
                testID="native-mail-body"
                editable={!textLocked}
                value={body}
                onChangeText={setBody}
                multiline
                textAlignVertical="top"
                placeholder={quoteHtml ? 'Введите ответ' : 'Введите сообщение'}
                placeholderTextColor={tokens.textTertiary}
                accessibilityLabel="Текст письма"
                style={[styles.bodyInput, { color: tokens.textPrimary }]}
              />
            </View>
          )}
          </View>
          </View>
          {attachmentRows.length > 0 ? (
            <View style={[styles.composeCard, { backgroundColor: tokens.panelSolid }]}>
              <AttachmentList
                key={JSON.stringify([user?.id, mailboxId])}
                rows={attachmentRows}
                draftId={draftId}
                mailboxId={mailboxId}
                offlineMode={offlineMode}
                disabled={sending || saving}
                tokens={tokens}
                limits={attachmentLimits}
              />
            </View>
          ) : null}
          {quoteHtml ? (
            <View style={[styles.quoteCard, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}> 
              <Pressable
                testID="native-mail-quote-toggle"
                accessibilityRole="button"
                accessibilityLabel={quoteExpanded ? 'Скрыть исходное письмо' : 'Показать исходное письмо'}
                accessibilityState={{ expanded: quoteExpanded }}
                onPress={() => setQuoteExpanded((current) => !current)}
                style={({ pressed }) => [styles.quoteHeader, { backgroundColor: pressed ? tokens.panelInset : tokens.panelSolid }]}
              >
                <MaterialCommunityIcons name="reply-outline" size={20} color={tokens.iconMuted} />
                <View style={styles.quoteHeaderText}>
                  <Text style={[styles.quoteTitle, { color: tokens.textPrimary }]}>Исходное письмо</Text>
                  <Text style={[styles.quoteHint, { color: tokens.textSecondary }]}>Будет добавлено к ответу с исходным форматированием</Text>
                </View>
                <MaterialCommunityIcons name={quoteExpanded ? 'chevron-up' : 'chevron-down'} size={21} color={tokens.iconMuted} />
              </Pressable>
              {quoteExpanded ? (
                <Text testID="native-mail-quote-preview" selectable style={[styles.quotePreview, { color: tokens.textSecondary, borderTopColor: tokens.borderSoft }]}> 
                  {quotePreview || 'Исходное письмо будет добавлено при отправке.'}
                </Text>
              ) : null}
            </View>
          ) : null}
        </>
      )}
    </AccountScreenScaffold>
  );
}

function ComposeField({ disabled = false, label, value, tokens, testID, onChangeText }: { disabled?: boolean; label: string; value: string; tokens: FluentTokens; testID?: string; onChangeText: (value: string) => void }) {
  return <View style={[styles.fieldLine, { borderBottomColor: tokens.borderSoft }]}>
    <Text style={[styles.label, { color: tokens.textSecondary }]}>{label}</Text>
    <TextInput editable={!disabled} testID={testID} value={value} onChangeText={onChangeText} accessibilityLabel={label} style={[styles.input, { color: tokens.textPrimary }]} />
  </View>;
}

type ComposeAttachment = {
  key: string;
  name: string;
  size: number;
  file?: MailUploadFile;
  saved?: MailAttachment;
  note?: string;
  onRemove: () => void;
};

const AttachmentList = memo(function AttachmentList({ rows, draftId, mailboxId, offlineMode, disabled, tokens, limits }: {
  rows: ComposeAttachment[];
  draftId: string;
  mailboxId: string;
  offlineMode: boolean;
  disabled: boolean;
  tokens: FluentTokens;
  limits: MailAttachmentLimits;
}) {
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState<{ key: string; attachment?: MailAttachment; uri?: string }>({ key: '' });
  // A local URI changes twice (durable copy, then server acknowledgement).
  // Existing attachments precede new uploads in the saved draft.
  const occurrences = new Map<string, number>();
  const images = [...rows.filter(row => row.saved), ...rows.filter(row => row.file)].flatMap(({ key, name, file, saved }) => {
    const attachment = saved ?? { name, content_type: file?.mimeType, native_preview_uri: file?.uri };
    if (saved && (!draftId || saved.downloadable === false)) return [];
    if (getNativeMailAttachmentKind(attachment) !== 'image') return [];
    const ordinal = occurrences.get(name) ?? 0;
    occurrences.set(name, ordinal + 1);
    const uri = saved ? (preview.attachment === saved ? preview.uri : '') : getNativeMailAttachmentImageSource(attachment);
    return [{ rowKey: key, key: JSON.stringify([name, ordinal]), name, uri: uri || '', saved }];
  });
  const selected = images.find(item => item.key === preview.key)?.saved;
  const loading = Boolean(selected && selected !== preview.attachment);
  useEffect(() => {
    if (!selected || !loading) return;
    const controller = new AbortController();
    const finish = (uri: string) => {
      if (!controller.signal.aborted) setPreview({ key: preview.key, attachment: selected, uri });
    };
    void downloadMailAttachment(draftId, mailboxId, selected, {
      signal: controller.signal,
      cacheOnly: offlineMode,
    }).then(file => finish(file.uri), () => finish(''));
    return () => controller.abort();
  }, [draftId, loading, mailboxId, offlineMode, preview.key, selected]);
  const totalSize = rows.reduce((sum, row) => sum + row.size, 0);
  const visibleRows = expanded ? rows : rows.slice(0, 2);
  return (
    <View style={styles.localFiles}>
      <View style={styles.attachmentHeaderRow}>
        <Text style={[styles.attachmentTitle, { color: tokens.textPrimary }]}>
          Вложения <Text style={{ color: tokens.textSecondary, fontWeight: '500' }}>{rows.length}</Text>
        </Text>
        <Text style={[styles.attachmentLimitCaption, { color: tokens.textSecondary }]}>{mailByteLabel(totalSize)} из {mailByteLabel(limits.max_total_bytes)}</Text>
      </View>
      {visibleRows.map(({ key, ...row }) => {
        const image = images.find(item => item.rowKey === key);
        return (
          <AttachmentRow
            key={key}
            {...row}
            disabled={disabled}
            tokens={tokens}
            preview={image?.uri}
            onPreview={image ? () => { Keyboard.dismiss(); setPreview({ key: image.key }); } : undefined}
          />
        );
      })}
      {preview.key ? (
        <NativeMailImageViewer
          items={images}
          currentKey={preview.key}
          loading={loading}
          offline={offlineMode}
          onChange={key => setPreview({ key })}
          onClose={() => setPreview({ key: '' })}
        />
      ) : null}
      {rows.length > 2 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((value) => !value)}
          style={styles.toggleFiles}
        >
          <Text style={{ color: tokens.accentText }}>
            {expanded ? 'Свернуть вложения' : `Показать ещё ${rows.length - 2}`}
          </Text>
        </Pressable>
      ) : null}
      {rows.some((row) => !row.file) ? (
        <Text style={[styles.attachmentHint, { color: tokens.textSecondary }]}>
          {`До ${limits.max_files} файлов, ${mailByteLabel(limits.max_file_bytes)} каждый, ${mailByteLabel(limits.max_total_bytes)} суммарно`}
        </Text>
      ) : null}
    </View>
  );
});

function AttachmentRow({ disabled, name, size, file, saved, note, tokens, onRemove, preview, onPreview }: Omit<ComposeAttachment, 'key'> & {
  disabled: boolean;
  tokens: FluentTokens;
  preview?: string;
  onPreview?: () => void;
}) {
  const meta = [mailByteLabel(size), note || (saved ? 'сохранено' : '')].filter(Boolean).join(' · ');
  const attachment = { name, content_type: file?.mimeType, native_preview_uri: file?.uri };
  const visual = getNativeMailAttachmentVisual(attachment);
  return (
    <View style={[styles.attachmentRow, { backgroundColor: tokens.panelInset }]}>
      <Pressable
        accessible={Boolean(onPreview)}
        accessibilityRole={onPreview ? 'button' : undefined}
        accessibilityLabel={onPreview ? `Посмотреть изображение ${name}` : undefined}
        disabled={!onPreview}
        onPress={onPreview}
        style={styles.attachmentContent}
      >
        {preview ? (
          <Image accessible={false} source={{ uri: preview }} style={styles.thumbnail} resizeMode="contain" />
        ) : (
          <MaterialCommunityIcons name={saved && !onPreview ? 'cloud-check-outline' : visual.icon} size={26} color={tokens.iconMuted} />
        )}
        <View style={styles.attachmentText}>
          <Text selectable={!onPreview} numberOfLines={file ? 2 : undefined} ellipsizeMode="middle" style={[styles.attachmentName, { color: tokens.textPrimary }]}>{name}</Text>
          <Text style={[styles.attachmentSize, { color: tokens.textSecondary }]}>{meta}</Text>
        </View>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={`Удалить вложение ${name}`} disabled={disabled} accessibilityState={{ disabled }} onPress={onRemove} style={styles.removeAttachment}>
        <MaterialCommunityIcons name="close" size={21} color={tokens.iconMuted} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  composeCard: { borderRadius: 19, paddingHorizontal: 12, paddingVertical: 4, overflow: 'hidden' },
  bodyCard: { flexGrow: 1, minHeight: 196, paddingVertical: 10, marginBottom: 0 },
  sendButton: { minHeight: 44, minWidth: 44, borderRadius: 20, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  sendButtonText: { color: '#fff', fontSize: 14, lineHeight: 19, fontWeight: '600' },
  toolbar: { minHeight: 48, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 2 },
  toolbarSpacer: { flex: 1 },
  toolbarHint: { flexShrink: 1, paddingRight: 4, fontSize: 12, lineHeight: 16 },
  attachmentHeaderRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  attachmentLimitCaption: { flexShrink: 0, fontSize: 12, lineHeight: 16 },
  headerActions: { flexDirection: 'row', alignItems: 'center' },
  headerAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  loading: { minHeight: 260, alignItems: 'center', justifyContent: 'center' },
  error: { marginBottom: 8, fontSize: 13, lineHeight: 18, fontWeight: '700' },
  warning: { marginBottom: 8, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  externalNotice: { marginBottom: 8, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  draftStatus: { minHeight: 20, fontSize: 12, lineHeight: 17, fontWeight: '600' },
  recoveryActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  label: { minWidth: 48, fontSize: 14, fontWeight: '600' },
  inlineAction: { minWidth: 44, minHeight: 44, paddingHorizontal: 7, alignItems: 'center', justifyContent: 'center' },
  copyToggle: { minHeight: 44, maxWidth: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 4, flexShrink: 1 },
  copyLabel: { flexShrink: 1, fontSize: 13, lineHeight: 18, fontWeight: '600' },
  inlineActionText: { fontSize: 12, fontWeight: '700' },
  // Поля письма — как в Яндекс Почте: плоская строка с нижней волосной
  // линией вместо карточки с рамкой; тело вообще без обводки.
  input: { flex: 1, minHeight: 48, paddingHorizontal: 0, fontSize: 16 },
  bodyRow: { flexGrow: 1, flexDirection: 'row', alignItems: 'stretch', marginTop: 4 },
  bodyInput: { flex: 1, minHeight: 220, paddingHorizontal: 0, paddingVertical: 10, fontSize: 16, lineHeight: 22 },
  fieldLine: { minHeight: 48, borderBottomWidth: StyleSheet.hairlineWidth, flexDirection: 'row', alignItems: 'center', gap: 8 },
  sender: { flex: 1, fontSize: 15 },
  pickerList: { marginTop: 6, borderWidth: 1, borderRadius: 12, overflow: 'hidden' },
  pickerOption: { minHeight: 52, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8 },
  pickerOptionText: { flex: 1, minWidth: 0 },
  pickerOptionTitle: { fontSize: 14, fontWeight: '700' },
  pickerOptionEmail: { marginTop: 1, fontSize: 12, lineHeight: 17 },
  quoteCard: { marginBottom: 12, overflow: 'hidden', borderWidth: 1, borderRadius: 12 },
  quoteHeader: { minHeight: 60, paddingHorizontal: 12, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 9 },
  quoteHeaderText: { flex: 1, minWidth: 0 },
  quoteTitle: { fontSize: 13, lineHeight: 18, fontWeight: '700' },
  quoteHint: { marginTop: 1, fontSize: 12, lineHeight: 18 },
  quotePreview: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingVertical: 10, fontSize: 13, lineHeight: 20 },
  suggestions: { marginTop: 4, marginBottom: 12, borderWidth: 1, borderRadius: 12, overflow: 'hidden' },
  suggestion: { minHeight: 52, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 9 },
  suggestionText: { flex: 1, minWidth: 0 },
  suggestionName: { fontSize: 14, lineHeight: 19, fontWeight: '700' },
  suggestionEmail: { marginTop: 1, fontSize: 13, lineHeight: 18 },
  attachmentTitle: { fontSize: 14, fontWeight: '700' },
  attachmentHint: { marginTop: 2, fontSize: 12, lineHeight: 18 },
  localFiles: { gap: 6 },
  toggleFiles: { minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  thumbnail: { width: 40, height: 40, borderRadius: 8 },
  attachmentContent: { flex: 1, minWidth: 0, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
  attachmentRow: { borderRadius: 12, paddingLeft: 10, paddingVertical: 3, flexDirection: 'row', alignItems: 'center', gap: 8 },
  attachmentText: { flex: 1, minWidth: 0 },
  attachmentName: { fontSize: 14, lineHeight: 20, fontWeight: '700' },
  attachmentSize: { marginTop: 2, fontSize: 12, lineHeight: 18 },
  removeAttachment: { width: 44, height: 50, alignItems: 'center', justifyContent: 'center' },
  footerActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 14 },
  secondaryButton: { flexGrow: 1, flexBasis: 140, minHeight: 50, borderWidth: 1, borderRadius: 13, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 },
  secondaryText: { fontSize: 13, fontWeight: '700' },
  deleteDraft: { minHeight: 48, marginTop: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 },
  deleteDraftText: { fontSize: 12, fontWeight: '700' },
});
