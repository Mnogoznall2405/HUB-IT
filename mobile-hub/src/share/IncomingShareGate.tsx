import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { router, useGlobalSearchParams, usePathname } from 'expo-router';
import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { ActivityIndicator, AppState, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useReducedMotion } from '../accessibility/useReducedMotion';
import type { ChatConversationSummary } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { NATIVE_CHAT_ENABLED } from '../chat/nativeChatFeature';
import { validateMailUploadFiles } from '../mail/nativeMailFiles';
import { checkMailAttachmentLimits, DEFAULT_MAIL_LIMITS, loadMailAttachmentLimits } from '../mail/mailAttachmentLimits';
import { NATIVE_MAIL_ENABLED } from '../mail/nativeMailFeature';
import { CHAT_UPLOAD_MAX_BYTES } from '../files/filePolicy';
import type { NativePickedFile } from '../files/nativeFilePicker';
import { openPortalPath } from '../navigation/moduleRegistry';
import { useAppFluentTokens } from '../theme/fluentTokens';
import {
  copyIncomingShareFiles,
  discardIncomingShare,
  getIncomingShareGeneration,
  getPendingIncomingTextShare,
  queueIncomingShare,
  subscribeIncomingTextShare,
  type IncomingShare,
  type IncomingShareTarget,
} from './incomingShare';
import {
  pickIncomingShareMailbox,
  resolveIncomingShareMailboxes,
  stageIncomingShareMailDraft,
} from './incomingMailDraft';
import { ShareChatPicker } from './ShareChatPicker';

function formatShareSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
}

function pluralFiles(count: number): string {
  const lastTwo = count % 100;
  const last = count % 10;
  if (lastTwo >= 11 && lastTwo <= 14) return `${count} файлов`;
  if (last === 1) return `${count} файл`;
  if (last >= 2 && last <= 4) return `${count} файла`;
  return `${count} файлов`;
}

/** One line for the dialog: "3 файла · 4,2 МБ". */
export function describeShareFiles(share: IncomingShare): string {
  const files = share.files || [];
  if (!files.length) return '';
  const total = files.reduce((sum, file) => sum + Math.max(0, file.size), 0);
  const size = formatShareSize(total);
  return size ? `${pluralFiles(files.length)} · ${size}` : pluralFiles(files.length);
}

type Step = 'choose' | 'chat';
type BusyTarget = IncomingShareTarget | null;

// Expo Router queues push() and can return before the shell is ready. Keep
// the source available until the active route identifies this exact draft.
function MailRouteObserver({ shareId, mailboxId, onOpen }: {
  shareId: string;
  mailboxId: string;
  onOpen: () => void;
}) {
  const path = usePathname();
  const params = useGlobalSearchParams();
  useEffect(() => {
    if (path === '/mail/compose' && params.shareId === shareId && params.mailboxId === mailboxId) {
      onOpen();
    }
  }, [path, params.shareId, params.mailboxId, shareId, mailboxId, onOpen]);
  return null;
}

export function IncomingShareGate() {
  const { user, hasPermission, offlineMode } = useAuth();
  const tokens = useAppFluentTokens();
  const reduceMotion = useReducedMotion();
  const [share, setShare] = useState<IncomingShare | null>(null);
  const [step, setStep] = useState<Step>('choose');
  const [busyTarget, setBusyTarget] = useState<BusyTarget>(null);
  const [mailStatus, setMailStatus] = useState('');
  const [error, setError] = useState('');
  const userIdRef = useRef(Number(user?.id || 0));
  userIdRef.current = Number(user?.id || 0);
  const shareRef = useRef<IncomingShare | null>(null);
  shareRef.current = share;
  const hasPermissionRef = useRef(hasPermission);
  hasPermissionRef.current = hasPermission;
  const offlineModeRef = useRef(Boolean(offlineMode));
  offlineModeRef.current = Boolean(offlineMode);
  // Synchronous delivery lease: a double tap in the same frame must not start
  // two deliveries before the busy state re-renders. The ticket identifies the
  // one live delivery so a stale chain can neither block nor release a newer one.
  const deliveryBusyRef = useRef<symbol | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      deliveryBusyRef.current = null;
    };
  }, []);
  // Native pendingStreams are consumed exactly once per share; retries and a
  // switch to another target reuse the copies made for this share only.
  const copiedRef = useRef<{ shareId: string; files: NativePickedFile[] } | null>(null);
  // Once a draft is written, navigation retries must reuse the same mailbox
  // instead of rewriting the draft under a freshly resolved one.
  const [stagedMail, setStagedMail] = useState<{
    shareId: string;
    mailboxId: string;
    waiting: boolean;
  } | null>(null);

  const receive = useCallback(async () => {
    const owner = userIdRef.current;
    if (!owner) return;
    const lease = getIncomingShareGeneration();
    let next: IncomingShare | null = null;
    try {
      next = await getPendingIncomingTextShare();
    } catch {
      return;
    }
    if (next && (userIdRef.current !== owner || lease !== getIncomingShareGeneration())) {
      // The account changed or the share was cleared while the deferred read
      // was in flight — this share can no longer be attributed to the current
      // user, so it must be dropped rather than shown.
      discardIncomingShare(next);
      return;
    }
    if (next) {
      const previous = shareRef.current;
      if (previous && previous.id !== next.id) {
        // Replaced before it was consumed: the outgoing share leaves with its
        // copies and must never reuse the state of the incoming one.
        discardIncomingShare(previous);
        copiedRef.current = null;
        setStagedMail(null);
        deliveryBusyRef.current = null;
        setBusyTarget(null);
      }
      shareRef.current = next;
      setStep('choose');
      setError('');
      setShare(next);
    }
  }, []);

  // A share staged by one account must not surface for the next one on a
  // shared device — drop the dialog state whenever the signed-in user changes.
  useEffect(() => {
    setShare(null);
    setStep('choose');
    setError('');
    setBusyTarget(null);
    copiedRef.current = null;
    setStagedMail(null);
    deliveryBusyRef.current = null;
  }, [user?.id]);

  useEffect(() => {
    if (!user?.id) return;
    void receive();
    const unsubscribe = subscribeIncomingTextShare(() => { void receive(); });
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') void receive();
    });
    return () => {
      unsubscribe();
      appState.remove();
    };
  }, [receive, user?.id]);

  // Copies that belong to a replaced or cancelled share are never reused.
  useEffect(() => {
    copiedRef.current = null;
  }, [share?.id]);

  const files = share?.files || [];
  const hasFiles = files.length > 0;
  const limitError = share?.tooManyFiles ? 'Выберите не более 50 файлов и повторите отправку.'
    : files.reduce((total, file) => total + file.size, 0) > CHAT_UPLOAD_MAX_BYTES
      ? 'Общий размер файлов превышает 1 ГБ. Выберите меньше файлов.' : '';
  const openingMail = stagedMail?.waiting;
  const activeTarget = openingMail ? 'mail' : busyTarget;
  const busy = activeTarget !== null;
  const canChat = NATIVE_CHAT_ENABLED && hasPermission('chat.read');
  const canMail = NATIVE_MAIL_ENABLED && hasPermission('mail.access');
  const canTask = hasPermission('tasks.read');

  const cancel = useCallback(() => {
    if (share) discardIncomingShare(share);
    copiedRef.current = null;
    setStagedMail(null);
    shareRef.current = null;
    setShare(null);
    setStep('choose');
    setError('');
  }, [share]);

  useEffect(() => {
    if (!stagedMail?.waiting) return;
    const timer = setTimeout(() => {
      setStagedMail({ ...stagedMail, waiting: false });
      setError('Черновик сохранён на устройстве. Редактор не открылся. Нажмите «Создать письмо» ещё раз.');
    }, 6000);
    return () => clearTimeout(timer);
  }, [stagedMail]);

  const copyFilesOnce = useCallback(async (current: IncomingShare, ticket: symbol): Promise<NativePickedFile[]> => {
    if (!current.files?.length) return [];
    if (copiedRef.current?.shareId === current.id) return copiedRef.current.files;
    const copied = await copyIncomingShareFiles(current);
    // A chain that lost its ticket (replaced share, owner switch, unmount) must
    // not seed the copy cache for whatever share is current afterwards.
    if (deliveryBusyRef.current === ticket && shareRef.current?.id === current.id) {
      copiedRef.current = { shareId: current.id, files: copied };
    }
    return copied;
  }, []);

  // Copies the files (only now that a destination is known), hands the share to the destination
  // screen and opens it. A failure keeps the dialog so the user can pick another place.
  const deliver = useCallback(async (
    target: IncomingShareTarget,
    destination: (shareId: string) => void,
    conversationId?: string,
  ) => {
    const current = shareRef.current;
    if (!current || deliveryBusyRef.current) return;
    const ticket = Symbol(target);
    deliveryBusyRef.current = ticket;
    const owner = userIdRef.current;
    const lease = getIncomingShareGeneration();
    const stale = () =>
      !mountedRef.current
      || deliveryBusyRef.current !== ticket
      || userIdRef.current !== owner
      || lease !== getIncomingShareGeneration()
      || shareRef.current?.id !== current.id;
    setBusyTarget(target);
    setError('');
    try {
      const copiedFiles = await copyFilesOnce(current, ticket);
      if (stale()) {
        // Cleared or handed to another account while files were copying — the
        // copied files belong to the outgoing share and must be discarded with
        // it instead of being queued or navigated to under the new context.
        discardIncomingShare(current);
        return;
      }
      if (current.files?.length && !copiedFiles.length) {
        setError('Не удалось подготовить файлы: тип не поддерживается, файл пустой или недоступен.');
        return;
      }
      if (copiedFiles.length !== (current.files?.length || 0)) {
        setError('Не все файлы доступны. Выберите их заново в исходном приложении.');
        return;
      }
      // Both destinations consume in an effect. If navigation throws, keep
      // the original share in the dialog and reuse the copies on retry.
      try {
        destination(current.id);
      } catch {
        setError('Не удалось открыть редактор. Повторите попытку.');
        return;
      }
      queueIncomingShare(current, target, { copiedFiles, conversationId });
      shareRef.current = null;
      setShare(null);
      setStep('choose');
    } catch {
      if (!stale()) setError('Не удалось подготовить файлы. Попробуйте ещё раз.');
    } finally {
      if (deliveryBusyRef.current === ticket) {
        deliveryBusyRef.current = null;
        if (mountedRef.current) setBusyTarget(null);
      }
    }
  }, [copyFilesOnce]);

  // Mail never uses the volatile queue: the content is staged as a durable
  // per-user/per-mailbox compose draft keyed by the share id, then the editor
  // is opened with just the opaque share id.
  const deliverMail = useCallback(async () => {
    const current = shareRef.current;
    if (!current || deliveryBusyRef.current) return;
    const ticket = Symbol('mail');
    deliveryBusyRef.current = ticket;
    const owner = userIdRef.current;
    const lease = getIncomingShareGeneration();
    const stale = () =>
      !mountedRef.current
      || deliveryBusyRef.current !== ticket
      || userIdRef.current !== owner
      || lease !== getIncomingShareGeneration()
      || shareRef.current?.id !== current.id
      || !hasPermissionRef.current('mail.access');
    setBusyTarget('mail');
    setMailStatus('Проверяем почтовый ящик…');
    setError('');
    try {
      let mailboxId = stagedMail?.shareId === current.id ? stagedMail.mailboxId : '';
      if (!mailboxId) {
        // First attempt only: resolve the mailbox, copy the files once and
        // write the durable draft. A navigation retry skips straight to push.
        const boxes = await resolveIncomingShareMailboxes(owner, offlineModeRef.current);
        if (stale()) return;
        mailboxId = pickIncomingShareMailbox(boxes);
        if (!mailboxId) {
          setError(offlineModeRef.current
            ? 'Нет сохранённого ящика. Откройте почту при наличии сети и повторите.'
            : 'Нет активного почтового ящика. Проверьте настройки почты.');
          return;
        }
        let limits = DEFAULT_MAIL_LIMITS;
        if (current.files?.length) {
          limits = offlineModeRef.current ? DEFAULT_MAIL_LIMITS : await loadMailAttachmentLimits();
          if (stale()) return;
          try {
            // Metadata is known before copying: reject an oversized batch
            // without pulling every stream into the cache first.
            checkMailAttachmentLimits(current.files, limits);
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Вложения не подходят для письма.');
            return;
          }
          setMailStatus('Подготавливаем вложения…');
        }
        const copiedFiles = await copyFilesOnce(current, ticket);
        if (stale()) {
          // Cleared or handed to another account while copying — the copies
          // belong to the outgoing share and leave with it.
          discardIncomingShare(current);
          return;
        }
        const expectedFiles = current.files?.length ?? 0;
        if (expectedFiles && !copiedFiles.length) {
          setError('Не удалось подготовить файлы: тип не поддерживается, файл пустой или недоступен.');
          return;
        }
        let uploadFiles;
        try {
          uploadFiles = validateMailUploadFiles(copiedFiles.map((file) => ({
            name: file.name, uri: file.uri, mimeType: file.mimeType, size: file.size,
          })), limits);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : 'Вложения не подходят для письма.');
          return;
        }
        if (copiedFiles.length !== expectedFiles) {
          setError('Не все файлы доступны. Выберите их заново в исходном приложении.');
          return;
        }
        setMailStatus('Сохраняем черновик…');
        await stageIncomingShareMailDraft({
          userId: owner,
          mailboxId,
          shareId: current.id,
          subject: current.subject,
          body: current.text,
          files: uploadFiles,
        });
        if (stale()) return;
      }
      if (stale()) return;
      try {
        router.push({
          pathname: '/(shell)/mail/compose',
          params: { mode: 'new', mailboxId, shareId: current.id },
        });
      } catch {
        setStagedMail({ shareId: current.id, mailboxId, waiting: false });
        setError('Не удалось открыть редактор письма. Попробуйте ещё раз.');
        return;
      }
      setStagedMail({ shareId: current.id, mailboxId, waiting: true });
    } catch {
      if (!stale()) setError('Не удалось подготовить письмо. Попробуйте ещё раз.');
    } finally {
      if (deliveryBusyRef.current === ticket) {
        deliveryBusyRef.current = null;
        if (mountedRef.current) setBusyTarget(null);
      }
    }
  }, [copyFilesOnce, stagedMail]);

  const openChat = (conversation: ChatConversationSummary) => {
    void deliver('chat', (shareId) => router.push({
      pathname: '/(shell)/chat/[conversationId]',
      params: { conversationId: conversation.id, shareId },
    }), conversation.id);
  };

  const choiceRow = (args: {
    target: IncomingShareTarget | 'chatList';
    icon: ComponentProps<typeof MaterialCommunityIcons>['name'];
    label: string;
    accent: string;
    onPress: () => void;
  }) => (
    <Pressable
      key={args.target}
      accessibilityRole="button"
      accessibilityLabel={args.label}
      accessibilityState={{ disabled: busy, busy: activeTarget === args.target }}
      disabled={busy}
      onPress={args.onPress}
      style={({ pressed }) => [
        styles.choiceRow,
        { backgroundColor: pressed && !busy ? tokens.actionHover : 'transparent' },
      ]}
    >
      <View style={[styles.choiceIcon, { backgroundColor: tokens.accentSoft }]}>
        <MaterialCommunityIcons name={args.icon} size={20} color={args.accent} />
      </View>
      <Text style={[styles.choiceLabel, { color: tokens.textPrimary }]}>{args.label}</Text>
      {activeTarget === args.target ? (
        <ActivityIndicator size="small" color={tokens.accentText} />
      ) : (
        <MaterialCommunityIcons name="chevron-right" size={22} color={tokens.iconMuted} />
      )}
    </Pressable>
  );

  const primary = tokens.accentText;

  return (
    <Modal
      visible={Boolean(user && share)}
      animationType={reduceMotion ? 'none' : 'fade'}
      transparent
      onRequestClose={() => { if (step === 'chat' && !busy) setStep('choose'); else if (!busy) cancel(); }}
    >
      <SafeAreaView style={styles.backdrop} accessibilityViewIsModal>
        {share && stagedMail?.shareId === share.id && step === 'choose' && !busyTarget ? (
          <MailRouteObserver shareId={share.id} mailboxId={stagedMail.mailboxId} onOpen={cancel} />
        ) : null}
        <View style={[styles.card, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
          {step === 'choose' ? (
            <>
              <ScrollView style={styles.choiceScroll} contentContainerStyle={styles.choiceContent} keyboardShouldPersistTaps="handled">
                <View style={styles.headingRow}>
                  <View style={[styles.headingIcon, { backgroundColor: tokens.accentSoft }]}>
                    <MaterialCommunityIcons
                      name={hasFiles ? 'file-send-outline' : 'share-variant'}
                      size={24}
                      color={primary}
                    />
                  </View>
                  <Text style={[styles.title, { color: tokens.textPrimary }]}>Поделиться в HUB-IT</Text>
                </View>
                {hasFiles ? (
                  <View style={[styles.filesBox, { backgroundColor: tokens.panelInset }]} testID="incoming-share-files">
                    <Text style={[styles.filesSummary, { color: tokens.textPrimary }]}>{describeShareFiles(share as IncomingShare)}</Text>
                    {files.slice(0, 3).map((file, index) => (
                      <Text key={`${file.name}:${index}`} style={[styles.fileName, { color: tokens.textSecondary }]} numberOfLines={1} ellipsizeMode="middle">{file.name}</Text>
                    ))}
                    {files.length > 3 ? <Text style={[styles.fileName, { color: tokens.textSecondary }]}>и ещё {files.length - 3}</Text> : null}
                  </View>
                ) : null}
                {share?.subject ? <Text style={[styles.subject, { color: tokens.textPrimary }]} numberOfLines={2}>{share.subject}</Text> : null}
                {share?.text.trim() ? (
                  <View style={[styles.previewBox, { backgroundColor: tokens.panelInset }]}>
                    <Text style={[styles.previewText, { color: tokens.textPrimary }]} numberOfLines={hasFiles ? 2 : 5}>{share.text}</Text>
                  </View>
                ) : null}
                <Text style={[styles.hint, { color: tokens.textSecondary }]}>Отправка только после подтверждения.</Text>
                {limitError ? null : (
                <View style={styles.actions}>
                  {canChat ? choiceRow({
                    target: 'chatList',
                    icon: 'message-text-outline',
                    label: 'Отправить в чат',
                    accent: primary,
                    onPress: () => setStep('chat'),
                  }) : null}
                  {canMail ? choiceRow({
                    target: 'mail',
                    icon: 'email-edit-outline',
                    label: 'Создать письмо',
                    accent: primary,
                    onPress: () => { void deliverMail(); },
                  }) : null}
                  {canTask ? choiceRow({
                    target: 'task',
                    icon: 'clipboard-text-outline',
                    label: 'Создать задачу',
                    accent: primary,
                    onPress: () => { void deliver('task', () => openPortalPath('/tasks?create=1')); },
                  }) : null}
                  {!canChat && !canMail && !canTask ? (
                    <Text style={[styles.hint, { color: tokens.textSecondary }]}>Нет доступных разделов для этого содержимого. Проверьте права доступа.</Text>
                  ) : null}
                </View>
                )}
              </ScrollView>
              <View style={[styles.footer, { borderTopColor: tokens.borderSoft }]}>
                {limitError || error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{limitError || error}</Text> : null}
                {openingMail || busyTarget === 'mail' ? (
                  <Text accessibilityLiveRegion="polite" style={[styles.hint, { color: tokens.textSecondary, textAlign: 'center' }]}>
                    {openingMail ? 'Открываем письмо…' : mailStatus}
                  </Text>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Отменить"
                  accessibilityState={{ disabled: busy }}
                  disabled={busy}
                  onPress={cancel}
                  style={({ pressed }) => [styles.footerButton, pressed && !busy && { backgroundColor: tokens.actionHover }]}
                >
                  <Text style={[styles.footerButtonText, { color: tokens.textPrimary }]}>Отменить</Text>
                </Pressable>
              </View>
            </>
          ) : (
            <View style={styles.chatStep}>
              <Text style={[styles.title, styles.chatTitle, { color: tokens.textPrimary }]}>В какой чат отправить?</Text>
              {busy ? (
                <View style={styles.busyRow}>
                  <ActivityIndicator color={tokens.accentText} />
                  <Text style={[styles.hint, { color: tokens.textSecondary }]}>Подготавливаем файлы…</Text>
                </View>
              ) : null}
              {error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
              <ShareChatPicker userId={Number(user?.id || 0)} onPick={openChat} disabled={busy} />
              <View style={[styles.footer, { borderTopColor: tokens.borderSoft }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Назад"
                  accessibilityState={{ disabled: busy }}
                  disabled={busy}
                  onPress={() => setStep('choose')}
                  style={({ pressed }) => [styles.footerButton, pressed && !busy && { backgroundColor: tokens.actionHover }]}
                >
                  <Text style={[styles.footerButtonText, { color: tokens.textPrimary }]}>Назад</Text>
                </Pressable>
              </View>
            </View>
          )}
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    paddingHorizontal: 12,
    paddingVertical: 12,
    backgroundColor: 'rgba(4, 18, 30, 0.56)',
  },
  card: {
    width: '100%',
    maxWidth: 440,
    maxHeight: '100%',
    flexShrink: 1,
    alignSelf: 'center',
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  choiceScroll: { flexShrink: 1 },
  choiceContent: { padding: 16, gap: 12 },
  headingRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  headingIcon: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
  },
  title: { flex: 1, flexShrink: 1, fontSize: 19, lineHeight: 25, fontWeight: '800' },
  chatTitle: { flex: 0, flexShrink: 0, paddingHorizontal: 16, paddingTop: 16 },
  filesBox: {
    gap: 3,
    padding: 12,
    borderRadius: 12,
  },
  filesSummary: { fontSize: 14, lineHeight: 20, fontWeight: '800' },
  fileName: { fontSize: 13, lineHeight: 18 },
  subject: { fontSize: 14, lineHeight: 20, fontWeight: '700' },
  previewBox: {
    padding: 12,
    borderRadius: 12,
  },
  previewText: {
    fontSize: 14,
    lineHeight: 20,
  },
  hint: { fontSize: 13, lineHeight: 18 },
  error: { fontSize: 13, lineHeight: 18, fontWeight: '700' },
  actions: { gap: 4 },
  choiceRow: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 8,
    paddingVertical: 8,
    borderRadius: 14,
  },
  choiceIcon: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
  },
  choiceLabel: { flex: 1, minWidth: 0, fontSize: 15, lineHeight: 20, fontWeight: '700' },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  footerButton: {
    minHeight: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  footerButtonText: { fontSize: 15, fontWeight: '700' },
  chatStep: { flexShrink: 1, gap: 8 },
  busyRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16 },
});
