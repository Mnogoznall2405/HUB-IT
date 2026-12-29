import { MailReadingOrderContext, messageWindow } from '../../mail/mailReadingOrder';
import { NativeModal as Modal } from '../../components/ui/NativeModal';
import { useSharedValue } from 'react-native-reanimated';
import { MailFolderContent, NativeMailFolderPager } from '../../components/mail/NativeMailFolderPager';
import { FolderTransition } from '../../components/ui/FolderTransition';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import { rowOrigin } from '../../components/chat/RowReveal';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import * as Crypto from 'expo-crypto';
import { router, useLocalSearchParams } from 'expo-router';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import { initialWindowMetrics, SafeAreaInsetsContext, SafeAreaView } from 'react-native-safe-area-context';
import {
  bulkMailMessageAction,
  deleteMailMessage,
  getMailConversation,
  listMailTemplates,
  markMailMessageRead,
  markMailMessageUnread,
  moveMailMessage,
  restoreMailMessage,
  sendMailItRequest,
  setMailMessageFlag,
  type MailConversationPreview,
  type MailItTemplate,
  type MailMessagePreview,
} from '../../api/mailApi';
import { listMailboxes } from '../../api/mailMailboxesApi';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { chatKeyboardAvoidingProps } from '../../chat/chatKeyboard';
import {
  NativeMailInboxConversationRow,
  NativeMailInboxMessageRow,
} from '../../components/mail/NativeMailInboxRow';
import { NativeMailDateField } from '../../components/mail/NativeMailDateField';
import { buildNativeMailFolderOptions } from '../../mail/nativeMailFolders';
import {
  DEFAULT_NATIVE_MAIL_SWIPE_SETTINGS,
  extractNativeMailTrashRestoreId,
  type NativeMailSwipeAction,
  type NativeMailSwipeSetting,
} from '../../mail/nativeMailModel';
import {
  clearNativeMailSearchHistory,
  pushNativeMailSearchQuery,
  readNativeMailSearchHistory,
} from '../../mail/nativeMailSearchHistory';
import {
  readNativeMailSwipeSettings,
  writeNativeMailSwipeSettings,
  type NativeMailSwipeSettings,
} from '../../mail/nativeMailSwipeSettings';
import { hasUnconfirmedMailResult, type NativeMailUndo } from '../../mail/nativeMailUndo';
import { useMailList, type NativeMailAdvancedFilters } from '../../mail/useMailList';
import { markMailDayGroups } from '../../mail/mailDayGroups';
import { useMailSelection } from '../../mail/useMailSelection';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import { AccountScreenScaffold, AccountSectionCard } from '../account/AccountChrome';

const SEARCH_DELAY_MS = 320;

function firstParam(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value || '').trim();
}

function importanceParam(value: string | string[] | undefined): NativeMailAdvancedFilters['importance'] {
  const normalized = firstParam(value);
  return normalized === 'high' || normalized === 'normal' || normalized === 'low' ? normalized : '';
}

function initials(value: string): string {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean);
  if (words.length > 1) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  return String(words[0] || 'П').slice(0, 2).toUpperCase();
}

function folderIcon(id: string): React.ComponentProps<typeof MaterialCommunityIcons>['name'] {
  const normalized = String(id || '').toLowerCase();
  if (normalized.includes('inbox')) return 'inbox-outline';
  if (normalized.includes('sent')) return 'send-outline';
  if (normalized.includes('draft')) return 'file-document-edit-outline';
  if (normalized.includes('archive')) return 'archive-outline';
  if (normalized.includes('spam') || normalized.includes('junk')) return 'alert-octagon-outline';
  if (normalized.includes('trash') || normalized.includes('deleted')) return 'trash-can-outline';
  if (normalized.includes('flag') || normalized.includes('star')) return 'star-outline';
  return 'folder-outline';
}

// Mirrors the web dialog (useMailItRequest.buildItRequestFieldDefaults): each
// field is a plain text input, array defaults join with ', '.
function buildMailItRequestFieldDefaults(template: MailItTemplate | null | undefined): Record<string, string> {
  const defaults: Record<string, string> = {};
  (Array.isArray(template?.fields) ? template.fields : []).forEach((field) => {
    const key = String(field?.key || '');
    if (!key) return;
    const defaultValue = field?.default_value;
    defaults[key] = Array.isArray(defaultValue) ? defaultValue.join(', ') : String(defaultValue ?? '');
  });
  return defaults;
}

function useDebouncedValue(value: string) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return [debounced, setDebounced] as const;
}

function FilterChip({ label, selected, count, tokens, onPress, testID, countTestID }: {
  label: string;
  selected: boolean;
  count?: number;
  tokens: FluentTokens;
  onPress: () => void;
  testID?: string;
  countTestID?: string;
}) {
  const accent = tokens.accentText;
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      style={({ pressed }) => [
        styles.chip,
        {
          backgroundColor: selected ? tokens.selected : tokens.panelSolid,
          borderColor: selected ? tokens.selectedBorder : tokens.borderSoft,
          opacity: pressed ? 0.75 : 1,
        },
      ]}
      hitSlop={2}
    >
      <Text style={[styles.chipText, { color: selected ? accent : tokens.textSecondary }]}>{label}</Text>
      {count ? <Text testID={countTestID} style={[styles.chipCount, { color: selected ? accent : tokens.textTertiary }]}>{count > 99 ? '99+' : count}</Text> : null}
    </Pressable>
  );
}

const SWIPE_SETTING_LABELS: Record<NativeMailSwipeSetting, string> = {
  'toggle-read': 'Прочитано',
  archive: 'Архив',
  delete: 'Удалить',
  none: 'Выкл.',
};

export function NativeMailInboxScreen() {
  const params = useLocalSearchParams<{
    mailboxId?: string | string[];
    folder?: string | string[];
    q?: string | string[];
    view?: string | string[];
    unreadOnly?: string | string[];
    hasAttachments?: string | string[];
    dateFrom?: string | string[];
    dateTo?: string | string[];
    from?: string | string[];
    to?: string | string[];
    subject?: string | string[];
    body?: string | string[];
    importance?: string | string[];
    folderScope?: string | string[];
  }>();
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const accent = tokens.accentText;
  const bottomInset = useNativeBottomNavInset();
  const { width, fontScale } = useWindowLayout();
  const narrowSelection = width / fontScale < 360;
  const safeInsets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const sheetTopInset = Math.max(safeInsets?.top || 0, 0);
  const sheetBottomInset = Math.max(safeInsets?.bottom || 0, 0);
  const allowed = hasPermission('mail.access');
  const canManageTemplates = hasPermission('settings.users.manage');
  const [mailboxId, setMailboxId] = useState(firstParam(params.mailboxId));
  const [folder, setFolder] = useState(firstParam(params.folder) || 'inbox');
  const [query, setQuery] = useState(firstParam(params.q));
  const [view, setView] = useState<'messages' | 'conversations'>(firstParam(params.view) === 'conversations' ? 'conversations' : 'messages');
  const [unreadOnly, setUnreadOnly] = useState(firstParam(params.unreadOnly) === '1');
  const [hasAttachments, setHasAttachments] = useState(firstParam(params.hasAttachments) === '1');
  const initialAdvancedFilters = useMemo<NativeMailAdvancedFilters>(() => ({
    dateFrom: firstParam(params.dateFrom),
    dateTo: firstParam(params.dateTo),
    from: firstParam(params.from),
    to: firstParam(params.to),
    subject: firstParam(params.subject),
    body: firstParam(params.body),
    importance: importanceParam(params.importance),
    folderScope: firstParam(params.folderScope) === 'all' ? 'all' : 'current',
  }), [params.body, params.dateFrom, params.dateTo, params.folderScope, params.from, params.importance, params.subject, params.to]);
  const [advancedFilters, setAdvancedFilters] = useState(initialAdvancedFilters);
  const [advancedDraft, setAdvancedDraft] = useState(initialAdvancedFilters);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [folderSearch, setFolderSearch] = useState('');
  const reduceMotion = useReducedMotion();
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [itRequestOpen, setItRequestOpen] = useState(false);
  const [itTemplates, setItTemplates] = useState<MailItTemplate[] | null>(null);
  const [itTemplatesLoading, setItTemplatesLoading] = useState(false);
  const [itTemplatesError, setItTemplatesError] = useState('');
  const [itTemplateId, setItTemplateId] = useState('');
  const [itFieldValues, setItFieldValues] = useState<Record<string, string>>({});
  const [itSending, setItSending] = useState(false);
  const [itError, setItError] = useState('');
  const itAccountGenerationRef = useRef(0);
  const itDraftRevisionRef = useRef(0);
  const itTemplatesRequestRef = useRef(false);
  const itSendInFlightRef = useRef(false);
  const itSendKeyRef = useRef({ fingerprint: '', key: '' });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [swipeBusyId, setSwipeBusyId] = useState('');
  const swipeBusyRef = useRef(false);
  const [undo, setUndo] = useState<NativeMailUndo | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [swipeSettings, setSwipeSettings] = useState<NativeMailSwipeSettings>({ ...DEFAULT_NATIVE_MAIL_SWIPE_SETTINGS });
  const [debouncedQuery, setDebouncedQuery] = useDebouncedValue(query);

  const {
    items,
    itemsRef,
    setItems,
    total,
    setTotal,
    hasMore,
    loading,
    refreshing,
    loadingMore,
    error,
    setError,
    searchNotice,
    metadataNotice,
    summary,
    folderTree,
    mailboxes,
    setMailboxes,
    mailViewPreferences,
    prepareFolder,
    load,
    listScope,
    listScopeRef,
    listGeneration,
    listGenerationRef,
    applyUnreadDelta,
  } = useMailList({
    allowed,
    offlineMode,
    userId: user?.id,
    mailboxId,
    folder,
    view,
    debouncedQuery,
    unreadOnly,
    hasAttachments,
    advancedFilters,
    onScopeReset: () => setSelected(new Set()),
  });

  const {
    toggleSelected,
    selectionMode,
    selectedHasUnread,
    selectionGeneration,
    bulkBusy,
    bulkMoveOpen,
    setBulkMoveOpen,
    runBulk,
    confirmDelete,
    markAllRead,
    emptyTrash,
  } = useMailSelection({
    items,
    selected,
    setSelected,
    view,
    folder,
    folderScope: advancedFilters.folderScope,
    mailboxId,
    offlineMode,
    listScope,
    listGeneration,
    listGenerationRef,
    applyUnreadDelta,
    load,
    setError,
    setUndo,
  });

  const folderOptions = useMemo(() => buildNativeMailFolderOptions(folderTree, summary, {
    favoritesFirst: mailViewPreferences.show_favorites_first,
  }), [folderTree, mailViewPreferences.show_favorites_first, summary]);
  const folderIndex = folderOptions.findIndex(entry => entry.id === folder);
  const currentFolder = folderOptions[folderIndex];
  const folderPosition = useSharedValue(folderIndex);
  const canPage = !selectionMode && !bulkBusy && !swipeBusyId && advancedFilters.folderScope === 'current'
    && !historyOpen && !folderMenuOpen && !accountMenuOpen && !viewMenuOpen && !advancedOpen && !itRequestOpen;
  const openFolderMenu = () => { setFolderSearch(''); setFolderMenuOpen(true); };
  const changeFolder = (target: string) => {
    if (swipeBusyRef.current || bulkBusy || selectionMode) return;
    setSelected(new Set());
    setFolder(target);
  };
  // iOS keeps the modal contents mounted during the dismissal animation.
  const keepClosedMenuRows = Platform.OS !== 'android';
  const visibleFolders = useMemo(() => {
    const term = folderSearch.trim().toLowerCase();
    return term ? folderOptions.filter(entry => entry.pathLabel.toLowerCase().includes(term)) : folderOptions;
  }, [folderOptions, folderSearch]);
  const bulkMoveTargets = useMemo(
    () => bulkMoveOpen || keepClosedMenuRows ? folderOptions.filter(target => target.id !== folder) : [],
    [bulkMoveOpen, folder, folderOptions, keepClosedMenuRows],
  );
  const currentFolderWellKnown = currentFolder?.wellKnown || folder;
  const mailboxEmails = useMemo(
    () => mailboxes.map((mailbox) => String(mailbox.mailbox_email || '').trim().toLowerCase()).filter(Boolean),
    [mailboxes],
  );
  const currentFolderUnread = Math.max(0, Number(currentFolder?.unread || summary[folder]?.unread || 0));
  const activeMailbox = mailboxes.find((item) => String(item.id) === mailboxId) || mailboxes.find((item) => item.is_primary) || mailboxes[0];
  const activeMailboxLabel = String(activeMailbox?.label || activeMailbox?.mailbox_email || 'Почта');
  const mailboxInitials = initials(activeMailboxLabel);
  const advancedFilterCount = useMemo(() => [
    advancedFilters.dateFrom,
    advancedFilters.dateTo,
    advancedFilters.from,
    advancedFilters.to,
    advancedFilters.subject,
    advancedFilters.body,
    advancedFilters.importance,
    advancedFilters.folderScope === 'all' ? 'all' : '',
  ].filter(Boolean).length, [advancedFilters]);
  const filtersActive = Boolean(debouncedQuery || unreadOnly || hasAttachments || advancedFilterCount);
  const dayMarks = useMemo(
    () => markMailDayGroups(items.map((entry) => entry.kind === 'message' ? entry.value.received_at : entry.value.last_received_at)),
    [items],
  );
  // A custom folder can be deleted on the folders screen; once the refreshed
  // tree no longer lists it, fall back to inbox instead of querying a dead
  // folder id forever.
  useEffect(() => {
    if (!folderTree.length) return;
    if (currentFolder) return;
    setFolder('inbox');
    setSelected(new Set());
  }, [currentFolder, folderTree.length]);
  useEffect(() => { setUndo(null); }, [listScope]);
  useEffect(() => {
    if (!undo) return undefined;
    const timer = setTimeout(() => setUndo(null), 5000);
    return () => clearTimeout(timer);
  }, [undo]);

  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    void readNativeMailSwipeSettings(user.id).then((stored) => { if (!cancelled) setSwipeSettings(stored); });
    return () => { cancelled = true; };
  }, [user?.id]);

  const historyMailbox = mailboxId || String(activeMailbox?.id || '');
  const rememberSearch = useCallback((value: string) => {
    if (!user?.id || !historyMailbox || value.trim().length < 2) return;
    void pushNativeMailSearchQuery(user.id, historyMailbox, value).catch(() => undefined);
  }, [historyMailbox, user?.id]);

  const submitSearch = (value: string) => {
    setQuery(value);
    setDebouncedQuery(value);
    rememberSearch(value);
    setHistoryOpen(false);
  };
  // Keep row handlers stable while typing and never save a search for stale results.
  const resultQuery = !loading && query === debouncedQuery ? debouncedQuery : '';
  const rememberResult = useCallback(() => {
    if (resultQuery) rememberSearch(resultQuery);
  }, [resultQuery, rememberSearch]);

  const changeSwipeSetting = useCallback((side: 'left' | 'right', value: NativeMailSwipeSetting) => {
    setSwipeSettings((current) => {
      const next = { ...current, [side]: value };
      if (user?.id) void writeNativeMailSwipeSettings(user.id, next);
      return next;
    });
  }, [user?.id]);

  const readingOrder = useContext(MailReadingOrderContext);
  const openMessage = useCallback((item: MailMessagePreview, pageY?: number) => {
    rememberResult();
    const box = String(item.mailbox_id || mailboxId);
    const ids = itemsRef.current.flatMap(entry => entry.kind === 'message' && String(entry.value.mailbox_id || mailboxId) === box
      ? [entry.value.id] : []);
    if (readingOrder && user?.id) {
      readingOrder.current = { userId: user.id, mailboxId: box, folder, ids };
    }
    router.push({
      pathname: '/(shell)/mail/[messageId]',
      params: {
        messageId: item.id,
        mailboxId: box,
        folder,
        sequence: JSON.stringify(messageWindow(ids, item.id)),
        ...rowOrigin(pageY),
      },
    } as never);
  }, [folder, itemsRef, mailboxId, readingOrder, rememberResult, user?.id]);

  const openConversation = useCallback((item: MailConversationPreview, pageY?: number) => {
    rememberResult();
    router.push({
      pathname: '/(shell)/mail/conversation/[conversationId]',
      params: { conversationId: item.conversation_id, mailboxId, folder, folderScope: advancedFilters.folderScope, ...rowOrigin(pageY) },
    } as never);
  }, [advancedFilters.folderScope, folder, mailboxId, rememberResult]);

  const toggleConversationFlag = useCallback(async (item: MailConversationPreview) => {
    if (offlineMode || selectionMode || swipeBusyRef.current || swipeBusyId) return;
    const nextFlagged = !item.is_flagged;
    swipeBusyRef.current = true;
    setError('');
    try {
      setItems((current) => current.map((entry) => entry.kind === 'conversation' && entry.value.conversation_id === item.conversation_id
        ? { ...entry, value: { ...entry.value, is_flagged: nextFlagged } }
        : entry));
      const detail = await getMailConversation(item.conversation_id, { mailboxId, folder, folderScope: advancedFilters.folderScope });
      if (listScope !== listScopeRef.current) return;
      const targets = nextFlagged
        ? detail.items.slice(-1)
        : detail.items.filter((message) => message.is_flagged);
      if (!targets.length) {
        if (nextFlagged) throw new Error('В цепочке нет писем для пометки.');
        return;
      }
      await Promise.all(targets.map((message) => setMailMessageFlag(message.id, nextFlagged, String(message.mailbox_id || mailboxId))));
    } catch (cause) {
      if (listScope !== listScopeRef.current) return;
      setItems((current) => current.map((entry) => entry.kind === 'conversation' && entry.value.conversation_id === item.conversation_id
        ? { ...entry, value: { ...entry.value, is_flagged: item.is_flagged } }
        : entry));
      setError(formatApiError(cause, 'Не удалось изменить пометку.'));
    } finally {
      swipeBusyRef.current = false;
    }
  }, [advancedFilters.folderScope, folder, listScope, listScopeRef, mailboxId, offlineMode, selectionMode, setError, setItems, swipeBusyId]);

  const openAccountMenu = useCallback(() => {
    setAccountMenuOpen(true);
    void listMailboxes(true).then((result) => {
      setMailboxes(result.filter((item) => item.is_active !== false));
    }).catch((cause) => {
      setError(formatApiError(cause, 'Не удалось обновить счётчики почтовых аккаунтов.'));
    });
  }, [setError, setMailboxes]);

  const deleteMessageForever = useCallback(async (item: MailMessagePreview) => {
    if (swipeBusyRef.current || swipeBusyId || offlineMode || selectionMode || String(item.folder || folder) !== 'trash') return;
    const scopedMailboxId = String(item.mailbox_id || mailboxId);
    swipeBusyRef.current = true;
    setSwipeBusyId(item.id);
    setUndo(null);
    setError('');
    try {
      await deleteMailMessage(item.id, scopedMailboxId, true);
      if (listScope !== listScopeRef.current) return;
      setItems((current) => current.filter((entry) => entry.kind !== 'message' || entry.value.id !== item.id));
      setTotal((current) => Math.max(0, current - 1));
      if (item.is_read === false) applyUnreadDelta(-1, scopedMailboxId, String(item.folder || folder));
    } catch (cause) {
      if (listScope !== listScopeRef.current) return;
      if (hasUnconfirmedMailResult(cause)) {
        await load({ reset: true });
        if (listScope !== listScopeRef.current) return;
        setError('Результат действия не подтверждён. Проверьте список писем и подключение перед повтором.');
        return;
      }
      setError(formatApiError(cause, 'Не удалось удалить письмо.'));
    } finally {
      swipeBusyRef.current = false;
      setSwipeBusyId('');
    }
  }, [applyUnreadDelta, folder, listScope, listScopeRef, load, mailboxId, offlineMode, selectionMode, setError, setItems, setTotal, swipeBusyId]);

  const runSwipeAction = useCallback(async (
    item: MailMessagePreview,
    action: Exclude<NativeMailSwipeAction, null>,
  ) => {
    if (swipeBusyRef.current || swipeBusyId || offlineMode || selectionMode || (action === 'delete' && folder === 'trash')) return;
    if (action === 'delete-forever' || (action === 'delete' && String(item.folder || folder) === 'trash')) {
      if (String(item.folder || folder) !== 'trash') return;
      Alert.alert('Удалить письмо навсегда?', 'Это действие нельзя отменить.', [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Удалить навсегда', style: 'destructive', onPress: () => { void deleteMessageForever(item); } },
      ]);
      return;
    }
    const scopedMailboxId = String(item.mailbox_id || mailboxId);
    swipeBusyRef.current = true;
    setSwipeBusyId(item.id);
    // Пометка звездой не отменяет висевший undo предыдущего действия.
    if (action !== 'toggle-flag') setUndo(null);
    setError('');
    try {
      if (action === 'toggle-read') {
        const previousRead = item.is_read !== false;
        const nextRead = !previousRead;
        const originalIndex = itemsRef.current.findIndex((entry) => entry.kind === 'message' && entry.value.id === item.id);
        if (previousRead) await markMailMessageUnread(item.id, scopedMailboxId);
        else await markMailMessageRead(item.id, scopedMailboxId);
        if (listScope !== listScopeRef.current) return;
        if (unreadOnly && nextRead) {
          setItems((current) => current.filter((entry) => entry.kind !== 'message' || entry.value.id !== item.id));
          setTotal((current) => Math.max(0, current - 1));
        } else {
          setItems((current) => current.map((entry) => entry.kind === 'message' && entry.value.id === item.id
            ? { ...entry, value: { ...entry.value, is_read: nextRead } }
            : entry));
        }
        applyUnreadDelta(nextRead ? -1 : 1, scopedMailboxId, String(item.folder || folder));
        setUndo({
          kind: 'read',
          scope: listScope,
          messageId: item.id,
          mailboxId: scopedMailboxId,
          previousRead,
          item,
          index: Math.max(0, originalIndex),
          label: previousRead ? 'Письмо отмечено непрочитанным.' : 'Письмо отмечено прочитанным.',
        });
      } else if (action === 'archive') {
        await moveMailMessage(item.id, scopedMailboxId, 'archive');
        if (listScope !== listScopeRef.current) return;
        setItems((current) => current.filter((entry) => entry.kind !== 'message' || entry.value.id !== item.id));
        setTotal((current) => Math.max(0, current - 1));
        if (item.is_read === false) applyUnreadDelta(-1, scopedMailboxId, String(item.folder || folder));
        setUndo({
          kind: 'archive',
          scope: listScope,
          messageId: item.id,
          mailboxId: scopedMailboxId,
          // «Во всех папках» the undo must return the message to its own
          // folder, not to whichever folder the list is showing.
          targetFolder: String(item.folder || folder),
          label: 'Письмо перемещено в архив.',
        });
      } else if (action === 'toggle-flag') {
        const nextFlagged = !item.is_flagged;
        setItems((current) => current.map((entry) => entry.kind === 'message' && entry.value.id === item.id
          ? { ...entry, value: { ...entry.value, is_flagged: nextFlagged } }
          : entry));
        await setMailMessageFlag(item.id, nextFlagged, scopedMailboxId);
      } else {
        const result = await deleteMailMessage(item.id, scopedMailboxId, false);
        if (listScope !== listScopeRef.current) return;
        const restoreId = extractNativeMailTrashRestoreId(result);
        setItems((current) => current.filter((entry) => entry.kind !== 'message' || entry.value.id !== item.id));
        setTotal((current) => Math.max(0, current - 1));
        if (item.is_read === false) applyUnreadDelta(-1, scopedMailboxId, String(item.folder || folder));
        if (restoreId) {
          setUndo({
            kind: 'delete',
            scope: listScope,
            messageId: restoreId,
            mailboxId: scopedMailboxId,
            targetFolder: String(item.folder || folder),
            label: 'Письмо перемещено в удалённые.',
          });
        }
      }
    } catch (cause) {
      if (listScope !== listScopeRef.current) return;
      if (hasUnconfirmedMailResult(cause)) {
        await load({ reset: true });
        if (listScope !== listScopeRef.current) return;
        setError('Результат действия не подтверждён. Проверьте список писем и подключение перед повтором.');
        return;
      }
      if (action === 'toggle-flag') {
        setItems((current) => current.map((entry) => entry.kind === 'message' && entry.value.id === item.id
          ? { ...entry, value: { ...entry.value, is_flagged: item.is_flagged } }
          : entry));
      }
      setError(formatApiError(cause, action === 'archive' ? 'Не удалось переместить письмо в архив.' : action === 'delete' ? 'Не удалось удалить письмо.' : action === 'toggle-flag' ? 'Не удалось изменить пометку.' : 'Не удалось изменить статус письма.'));
    } finally {
      swipeBusyRef.current = false;
      setSwipeBusyId('');
    }
  }, [applyUnreadDelta, deleteMessageForever, folder, itemsRef, listScope, listScopeRef, load, mailboxId, offlineMode, selectionMode, setError, setItems, setTotal, swipeBusyId, unreadOnly]);

  const undoLastAction = useCallback(async () => {
    if (!undo || undo.kind === 'notice' || swipeBusyRef.current || swipeBusyId || offlineMode) return;
    swipeBusyRef.current = true;
    const pending = undo;
    setUndo(null);
    setSwipeBusyId(pending.kind === 'bulk' ? '__bulk__' : pending.messageId);
    setError('');
    try {
      if (pending.kind === 'bulk') {
        if (pending.action === 'read') {
          await bulkMailMessageAction({ mailboxId: pending.mailboxId, action: 'unread', messageIds: pending.messageIds });
        } else if (pending.action === 'unread') {
          await bulkMailMessageAction({ mailboxId: pending.mailboxId, action: 'read', messageIds: pending.messageIds });
        } else {
          // Restore each message to the folder it came from: in «все папки»
          // selections can span folders, so a single targetFolder is wrong.
          const entries = pending.undoEntries?.length
            ? pending.undoEntries
            : (pending.undoIds.length ? pending.undoIds : pending.messageIds).map((id) => ({ id, sourceFolder: pending.sourceFolder }));
          const groups = new Map<string, string[]>();
          for (const entry of entries) {
            const targetFolder = String(entry.sourceFolder || pending.sourceFolder);
            groups.set(targetFolder, [...(groups.get(targetFolder) || []), entry.id]);
          }
          for (const [targetFolder, messageIds] of groups) {
            await bulkMailMessageAction({ mailboxId: pending.mailboxId, action: 'move', messageIds, targetFolder });
          }
        }
        if (pending.scope !== listScopeRef.current) return;
        Object.entries(pending.unreadDeltas || (pending.unreadDelta ? { [pending.sourceFolder]: pending.unreadDelta } : {}))
          .forEach(([targetFolder, delta]) => applyUnreadDelta(-delta, pending.mailboxId, targetFolder));
        await load({ reset: true });
        return;
      }
      if (pending.kind === 'delete') {
        await restoreMailMessage(pending.messageId, pending.mailboxId, pending.targetFolder);
        if (pending.scope !== listScopeRef.current) return;
        await load({ reset: true });
      } else if (pending.kind === 'archive') {
        await moveMailMessage(pending.messageId, pending.mailboxId, pending.targetFolder);
        if (pending.scope !== listScopeRef.current) return;
        await load({ reset: true });
      } else {
        if (pending.previousRead) await markMailMessageRead(pending.messageId, pending.mailboxId);
        else await markMailMessageUnread(pending.messageId, pending.mailboxId);
        if (pending.scope !== listScopeRef.current) return;
        if (unreadOnly && pending.previousRead === false) {
          setItems((current) => {
            if (current.some((entry) => entry.kind === 'message' && entry.value.id === pending.messageId)) return current;
            const next = [...current];
            next.splice(Math.min(pending.index, next.length), 0, {
              kind: 'message',
              key: `m:${pending.messageId}`,
              value: { ...pending.item, is_read: false },
            });
            return next;
          });
          setTotal((current) => current + 1);
        } else {
          setItems((current) => current.map((entry) => entry.kind === 'message' && entry.value.id === pending.messageId
            ? { ...entry, value: { ...entry.value, is_read: pending.previousRead } }
            : entry));
        }
        applyUnreadDelta(pending.previousRead ? -1 : 1, pending.mailboxId, String(pending.item?.folder || folder));
      }
    } catch (cause) {
      if (pending.scope !== listScopeRef.current) return;
      if (hasUnconfirmedMailResult(cause)) {
        await load({ reset: true });
        if (pending.scope !== listScopeRef.current) return;
        setError('Результат отмены не подтверждён. Проверьте список писем и подключение перед повтором.');
        return;
      }
      setUndo({ ...pending });
      setError(formatApiError(cause, 'Не удалось отменить действие. Обновите список писем.'));
    } finally {
      swipeBusyRef.current = false;
      setSwipeBusyId('');
    }
  }, [applyUnreadDelta, listScopeRef, load, offlineMode, setError, setItems, setTotal, swipeBusyId, undo, unreadOnly]);

  const applyAdvancedFilters = useCallback(() => {
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if ((advancedDraft.dateFrom && !datePattern.test(advancedDraft.dateFrom))
      || (advancedDraft.dateTo && !datePattern.test(advancedDraft.dateTo))) {
      setError('Введите даты в формате ГГГГ-ММ-ДД.');
      return;
    }
    if (advancedDraft.dateFrom && advancedDraft.dateTo && advancedDraft.dateFrom > advancedDraft.dateTo) {
      setError('Начальная дата не может быть позже конечной.');
      return;
    }
    setError('');
    setAdvancedFilters({
      ...advancedDraft,
      dateFrom: advancedDraft.dateFrom.trim(),
      dateTo: advancedDraft.dateTo.trim(),
      from: advancedDraft.from.trim(),
      to: advancedDraft.to.trim(),
      subject: advancedDraft.subject.trim(),
      body: advancedDraft.body.trim(),
    });
    setAdvancedOpen(false);
  }, [advancedDraft, setError]);

  const resetAdvancedFilters = useCallback(() => {
    const reset: NativeMailAdvancedFilters = {
      dateFrom: '', dateTo: '', from: '', to: '', subject: '', body: '', importance: '', folderScope: 'current',
    };
    setAdvancedDraft(reset);
    setAdvancedFilters(reset);
    setError('');
  }, [setError]);

  // IT requests belong to the signed-in user, not the selected delegated mailbox.
  useLayoutEffect(() => {
    setItRequestOpen(false);
    setItTemplates(null);
    setItTemplatesLoading(false);
    setItTemplatesError('');
    setItTemplateId('');
    setItFieldValues({});
    setItSending(false);
    setItError('');
    return () => {
      itAccountGenerationRef.current += 1;
      itTemplatesRequestRef.current = false;
      itSendInFlightRef.current = false;
      itSendKeyRef.current = { fingerprint: '', key: '' };
    };
  }, [user?.id]);

  const activeItTemplate = useMemo(
    () => (itTemplates || []).find((item) => String(item.id) === itTemplateId) || null,
    [itTemplateId, itTemplates],
  );

  const loadItTemplates = useCallback(async () => {
    if (itTemplatesRequestRef.current || offlineMode) return;
    itTemplatesRequestRef.current = true;
    setItTemplatesLoading(true);
    setItTemplatesError('');
    const account = itAccountGenerationRef.current;
    try {
      const items = await listMailTemplates();
      if (account !== itAccountGenerationRef.current) return;
      setItTemplates(items);
    } catch (cause) {
      if (account !== itAccountGenerationRef.current) return;
      setItTemplatesError(formatApiError(cause, 'Не удалось загрузить шаблоны IT-заявок.'));
    } finally {
      if (account === itAccountGenerationRef.current) {
        itTemplatesRequestRef.current = false;
        setItTemplatesLoading(false);
      }
    }
  }, [offlineMode]);

  const openItRequest = useCallback(() => {
    setItRequestOpen(true);
    // Templates are fetched lazily once per screen session; a failed load is
    // retried via «Повторить» or the next open.
    if (itTemplates === null) void loadItTemplates();
  }, [itTemplates, loadItTemplates]);

  const selectItTemplate = useCallback((template: MailItTemplate) => {
    itDraftRevisionRef.current += 1;
    setItTemplateId(String(template.id));
    setItFieldValues(buildMailItRequestFieldDefaults(template));
    setItError('');
  }, []);

  const changeItFieldValue = useCallback((key: string, value: string) => {
    itDraftRevisionRef.current += 1;
    setItFieldValues((current) => ({ ...current, [key]: value }));
  }, []);

  const clearItRequest = useCallback(() => {
    itDraftRevisionRef.current += 1;
    setItFieldValues(buildMailItRequestFieldDefaults(activeItTemplate));
    setItError('');
  }, [activeItTemplate]);

  const submitItRequest = useCallback(async () => {
    if (!itTemplateId) {
      setItError('Выберите шаблон IT-заявки.');
      return;
    }
    if (itSendInFlightRef.current || itSending || offlineMode) return;
    itSendInFlightRef.current = true;
    setItSending(true);
    setItError('');
    const account = itAccountGenerationRef.current;
    const revision = itDraftRevisionRef.current;
    try {
      // Stable key per unchanged form content: a retry after a timeout replays
      // the same submission, while editing any field starts a new send.
      const fingerprint = `${itTemplateId}:${JSON.stringify(itFieldValues)}`;
      if (itSendKeyRef.current.fingerprint !== fingerprint) {
        itSendKeyRef.current = {
          fingerprint,
          key: `it-request-${Crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`,
        };
      }
      await sendMailItRequest(
        { template_id: itTemplateId, fields: itFieldValues },
        { idempotencyKey: itSendKeyRef.current.key },
      );
      if (account !== itAccountGenerationRef.current) return;
      // A successful send retires the key: a genuinely new identical request
      // must not collapse into a replay of the first one.
      itSendKeyRef.current = { fingerprint: '', key: '' };
      if (revision === itDraftRevisionRef.current) {
        setItRequestOpen(false);
        setItTemplateId('');
        setItFieldValues({});
      }
      const scope = listScopeRef.current;
      setUndo((current) => current ?? { kind: 'notice', scope, label: 'IT-заявка отправлена.' });
    } catch (cause) {
      if (account !== itAccountGenerationRef.current) return;
      setItError(revision === itDraftRevisionRef.current
        ? formatApiError(cause, 'Не удалось отправить IT-заявку.')
        : 'Предыдущая заявка: отправка не подтверждена. Ваши изменения сохранены в форме.');
    } finally {
      if (account === itAccountGenerationRef.current) {
        itSendInFlightRef.current = false;
        setItSending(false);
      }
    }
  }, [itFieldValues, itSending, itTemplateId, listScopeRef, offlineMode]);

  if (!allowed) {
    return (
      <AccountScreenScaffold title="Почта" tokens={tokens}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Для почты нужно право mail.access.">{null}</AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  const empty = !loading && items.length === 0;
  const canLoadMore = hasMore && !offlineMode && !loading && !refreshing && !loadingMore;
  const notice = [items.length || canLoadMore ? searchNotice : '', metadataNotice].filter(Boolean).join(' ');

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: tokens.pageBg }]} edges={['top', 'left', 'right']}>
      {selectionMode && view === 'conversations' ? <Text accessibilityRole="text" style={{ paddingHorizontal: 16, paddingVertical: 8, color: tokens.textSecondary }}>Действия применяются к найденным письмам выбранных цепочек в текущей папке.</Text> : null}
      {selectionMode ? (
        <View testID="native-mail-selection-header" style={[styles.selectionHeader, narrowSelection && styles.selectionHeaderNarrow, { backgroundColor: tokens.headerBandBg, borderBottomColor: tokens.borderSoft }]}>
          <SelectionAction icon="close" label="Отменить выбор" tokens={tokens} onPress={() => setSelected(new Set())} />
          <Text accessibilityLiveRegion="polite" style={[styles.selectionCount, { color: tokens.textPrimary }]}>Выбрано: {selected.size}</Text>
          <View style={[styles.selectionActions, narrowSelection && styles.selectionActionsNarrow]}>
            <SelectionAction icon={selectedHasUnread ? 'email-open-outline' : 'email-outline'} label={selectedHasUnread ? 'Прочитано' : 'Не прочитано'} disabled={bulkBusy || offlineMode} tokens={tokens} onPress={() => { void runBulk(selectedHasUnread ? 'read' : 'unread'); }} />
            <SelectionAction icon="archive-arrow-down-outline" label="Архивировать" disabled={bulkBusy || offlineMode} tokens={tokens} onPress={() => { void runBulk('move', 'archive'); }} />
            <SelectionAction icon="trash-can-outline" label="Удалить" disabled={bulkBusy || offlineMode} danger tokens={tokens} onPress={confirmDelete} />
            <SelectionAction icon="dots-horizontal" label="Переместить" disabled={bulkBusy || offlineMode} tokens={tokens} onPress={() => setBulkMoveOpen(true)} />
          </View>
        </View>
      ) : (
        <View style={styles.searchHeaderColumn}>
          <View style={[styles.searchHeader, { backgroundColor: tokens.panelSolid }]}>
            <Pressable testID="native-mail-folder-menu" accessibilityRole="button" accessibilityLabel="Открыть папки" onPress={openFolderMenu} style={styles.headerButton}>
              <MaterialCommunityIcons name="menu" size={24} color={tokens.iconMuted} />
            </Pressable>
            <View style={styles.searchCenter}>
              <TextInput
                testID="native-mail-search"
                value={query}
                onChangeText={setQuery}
                onSubmitEditing={() => submitSearch(query)}
                placeholder={width / fontScale < 260 ? 'Поиск' : 'Поиск в почте'}
                placeholderTextColor={tokens.textTertiary}
                accessibilityLabel="Поиск по отправителю, теме и тексту письма. Поддерживаются операторы от:, кому:, тема: и фраза «с файлами»."
                returnKeyType="search"
                style={[styles.searchInput, { color: tokens.textPrimary }]}
              />
              {query ? <Pressable accessibilityRole="button" accessibilityLabel="Очистить поиск" onPress={() => submitSearch('')} style={styles.clearButton}><MaterialCommunityIcons name="close" size={18} color={tokens.iconMuted} /></Pressable> : null}
            </View>
            <Pressable testID="native-mail-account-menu" accessibilityRole="button" accessibilityLabel={`Почтовый аккаунт: ${activeMailboxLabel}`} onPress={openAccountMenu} style={[styles.accountAvatar, { backgroundColor: tokens.primary }]}>
              <Text numberOfLines={1} maxFontSizeMultiplier={1.15} style={styles.accountInitials}>{mailboxInitials}</Text>
            </Pressable>
          </View>
        </View>
      )}
      <View style={styles.folderHeader}>
        {advancedFilters.folderScope === 'all' ? (
          <Text numberOfLines={1} style={[styles.folderTitle, { color: tokens.textPrimary }]}>Все папки</Text>
        ) : currentFolder ? (
          <NativeMailFolderPager
            key={JSON.stringify([user?.id, mailboxId, view])}
            folders={folderOptions}
            index={folderIndex}
            position={folderPosition}
            enabled={canPage}
            tokens={tokens}
            onChange={changeFolder}
            onMenu={openFolderMenu}
            onPrepare={prepareFolder}
          />
        ) : <Text numberOfLines={1} style={[styles.folderTitle, { color: tokens.textPrimary }]}>{folder}</Text>}
        <View style={styles.folderHeaderActions}>
          {!selectionMode && historyMailbox && user?.id ? (
            <Pressable testID="native-mail-history-toggle" accessibilityRole="button" accessibilityLabel="История поиска"
              onPress={() => setHistoryOpen(true)} style={styles.headerButton}>
              <MaterialCommunityIcons name="history" size={22} color={tokens.iconMuted} />
            </Pressable>
          ) : null}
          <Pressable testID="native-mail-view-menu" accessibilityRole="button" accessibilityLabel="Настройки списка почты" onPress={() => setViewMenuOpen(true)} style={styles.headerButton}>
            <MaterialCommunityIcons name="tune-variant" size={21} color={tokens.iconMuted} />
          </Pressable>
        </View>
      </View>
      <ScrollView testID="native-mail-filter-row" horizontal showsHorizontalScrollIndicator={false} style={styles.filterRow} contentContainerStyle={styles.filterScroll}>
        <FilterChip
          testID="native-mail-filter-all"
          label="Все"
          selected={!unreadOnly && !hasAttachments && !advancedFilterCount}
          tokens={tokens}
          onPress={() => {
            setUnreadOnly(false);
            setHasAttachments(false);
            const reset: NativeMailAdvancedFilters = { dateFrom: '', dateTo: '', from: '', to: '', subject: '', body: '', importance: '', folderScope: 'current' };
            setAdvancedFilters(reset);
            setAdvancedDraft(reset);
          }}
        />
        <FilterChip
          testID="native-mail-unread-filter"
          label={currentFolderUnread ? 'Непрочитанные ·' : 'Непрочитанные'}
          selected={unreadOnly}
          count={currentFolderUnread}
          countTestID="native-mail-folder-unread-count"
          tokens={tokens}
          onPress={() => setUnreadOnly((value) => !value)}
        />
        <FilterChip label="С файлами" selected={hasAttachments} tokens={tokens} onPress={() => setHasAttachments((value) => !value)} />
        <FilterChip testID="native-mail-important-filter" label="Важные" selected={advancedFilters.importance === 'high'} tokens={tokens} onPress={() => setAdvancedFilters((current) => ({ ...current, importance: current.importance === 'high' ? '' : 'high' }))} />
        <FilterChip testID="native-mail-advanced-filter" label={advancedFilterCount ? `Ещё (${advancedFilterCount})` : 'Ещё'} selected={advancedFilterCount > 0} tokens={tokens} onPress={() => { setAdvancedDraft(advancedFilters); setAdvancedOpen(true); }} />
      </ScrollView>
      {items.length > 0 && error ? (
        <MailNotice tokens={tokens} kind="error" message={error} />
      ) : items.length > 0 && offlineMode ? (
        <MailNotice tokens={tokens} kind="offline" message="Нет подключения. Показана сохранённая копия списка — действия с письмами недоступны." />
      ) : notice ? (
        <MailNotice tokens={tokens} kind="info" message={notice} />
      ) : null}
      <MailFolderContent
        index={advancedFilters.folderScope === 'all' ? -1 : folderIndex}
        count={folderOptions.length}
        position={folderPosition}
        placeholder={<MailListSkeleton tokens={tokens} preview />}
      >
      <FolderTransition scope={`${mailboxId}:${folder}`} pending={loading}>
      {loading && items.length === 0 ? (
        <MailListSkeleton tokens={tokens} />
      ) : (
        <FlatList
          testID="native-mail-list"
          key={`${mailboxId}:${folder}`}
          style={styles.listSurface}
          keyboardShouldPersistTaps="handled"
          data={items}
          keyExtractor={(item) => item.key}
          extraData={selected}
          refreshing={refreshing}
          onRefresh={() => { void load({ reset: true, refresh: true }); }}
          onEndReached={() => { if (canLoadMore && !(empty && error)) void load({ reset: false }); }}
          onEndReachedThreshold={0.35}
          initialNumToRender={10}
          maxToRenderPerBatch={12}
          windowSize={7}
          contentContainerStyle={[empty && styles.emptyList, { paddingBottom: bottomInset + (undo ? 92 : selectionMode ? 8 : 84) }]}
          ListFooterComponent={loadingMore ? <View testID="native-mail-loading-footer" style={styles.footer}><ActivityIndicator color={tokens.accentText} /><Text style={[styles.footerText, { color: tokens.textSecondary }]}>Загружаем письма…</Text></View> : null}
          ListEmptyComponent={loadingMore ? null : error ? (
            <View testID="native-mail-error-state" style={styles.centerState}>
              <MaterialCommunityIcons name="cloud-alert-outline" size={38} color={tokens.error} />
              <Text accessibilityRole="alert" style={[styles.stateTitle, { color: tokens.textPrimary }]}>Не удалось загрузить почту</Text>
              <Text style={[styles.stateBody, { color: tokens.textSecondary }]}>{error}</Text>
              <Pressable testID="native-mail-retry" accessibilityRole="button" onPress={() => { void load({ reset: true }); }} style={[styles.retryButton, { backgroundColor: tokens.primary }]}><Text style={styles.retryText}>Повторить</Text></Pressable>
            </View>
          ) : canLoadMore ? (
            <View style={styles.centerState}>
              <Pressable accessibilityRole="button" onPress={() => { void load({ reset: false }); }} style={[styles.retryButton, { backgroundColor: tokens.primary }]}>
                <Text style={styles.retryText}>Загрузить ещё</Text>
              </Pressable>
            </View>
          ) : searchNotice ? (
            <View testID="native-mail-partial-search" style={styles.centerState}>
              <MaterialCommunityIcons name="email-search-outline" size={38} color={tokens.accentText} />
              <Text style={[styles.stateTitle, { color: tokens.textPrimary }]}>Поиск не завершён</Text>
              <Text style={[styles.stateBody, { color: tokens.textSecondary }]}>{searchNotice}</Text>
              <Pressable testID="native-mail-retry" accessibilityRole="button" onPress={() => { void load({ reset: true }); }} style={[styles.retryButton, { backgroundColor: tokens.primary }]}><Text style={styles.retryText}>Повторить</Text></Pressable>
            </View>
          ) : (
            <View testID={filtersActive ? 'native-mail-search-empty' : 'native-mail-folder-empty'} style={styles.centerState}>
              <MaterialCommunityIcons name={filtersActive ? 'email-search-outline' : 'inbox-arrow-down-outline'} size={38} color={tokens.iconMuted} />
              <Text numberOfLines={2} style={[styles.stateTitle, { color: tokens.textPrimary }]}>{filtersActive ? (debouncedQuery ? `Ничего не найдено по «${debouncedQuery}»` : 'Ничего не найдено') : 'В папке нет писем'}</Text>
              <Text style={[styles.stateBody, { color: tokens.textSecondary }]}>{filtersActive ? 'Измените запрос или сбросьте поиск и фильтры.' : 'Новые письма появятся здесь.'}</Text>
              {filtersActive ? (
                <Pressable
                  testID="native-mail-clear-search"
                  accessibilityRole="button"
                  accessibilityLabel="Очистить поиск и фильтры"
                  onPress={() => {
                    submitSearch('');
                    setUnreadOnly(false);
                    setHasAttachments(false);
                    const reset: NativeMailAdvancedFilters = { dateFrom: '', dateTo: '', from: '', to: '', subject: '', body: '', importance: '', folderScope: 'current' };
                    setAdvancedFilters(reset);
                    setAdvancedDraft(reset);
                  }}
                  style={({ pressed }) => [styles.retryButton, { backgroundColor: tokens.primary, opacity: pressed ? 0.8 : 1 }]}
                >
                  <Text style={styles.retryText}>Очистить поиск</Text>
                </Pressable>
              ) : null}
            </View>
          )}
          renderItem={({ item, index }) => {
            const mark = dayMarks[index] || { label: null, first: true, last: true };
            const row = item.kind === 'message' ? (
            <NativeMailInboxMessageRow
              item={item.value}
              selected={selected.has(item.value.id)}
              selectionMode={selectionMode}
              tokens={tokens}
              showPreview={mailViewPreferences.show_preview_snippets}
              compact={mailViewPreferences.density === 'compact'}
              canDelete={folder !== 'trash'}
              canArchive={folder !== 'trash' && folder !== 'archive' && folder !== 'drafts'}
              canDeleteForever={folder === 'trash'}
              swipeRight={swipeSettings.right}
              swipeLeft={swipeSettings.left}
              folder={currentFolderWellKnown}
              isSearch={filtersActive}
              mailboxEmails={filtersActive || currentFolderWellKnown === 'trash' ? mailboxEmails : undefined}
              busy={swipeBusyId === item.value.id}
              actionsDisabled={offlineMode || Boolean(swipeBusyId)}
              onOpen={openMessage}
              onToggleSelected={toggleSelected}
              onAction={runSwipeAction}
            />
          ) : (
            <NativeMailInboxConversationRow
              selected={selected.has(item.value.conversation_id)}
              selectionMode={selectionMode}
              onToggleSelected={toggleSelected}
              item={item.value}
              tokens={tokens}
              showPreview={mailViewPreferences.show_preview_snippets}
              compact={mailViewPreferences.density === 'compact'}
              onOpen={openConversation}
              onFlag={toggleConversationFlag}
              flagDisabled={offlineMode || Boolean(swipeBusyId)}
            />
);
            return (
              <View>
                {mark.label ? <Text maxFontSizeMultiplier={1.5} style={[styles.groupLabel, { color: tokens.textSecondary }]}>{mark.label}</Text> : null}
                <View style={[
                  styles.groupCard,
                  { backgroundColor: tokens.panelSolid },
                  mark.first && styles.groupCardFirst,
                  mark.last && styles.groupCardLast,
                ]}>
                  {row}
                </View>
              </View>
            );
          }}
        />
      )}
      </FolderTransition>
      </MailFolderContent>
      {!selectionMode && !undo ? (
        <Pressable testID="native-mail-compose-fab" accessibilityRole="button" accessibilityLabel="Написать письмо"
          style={({ pressed }) => [styles.composeFab, { bottom: bottomInset + 14, backgroundColor: tokens.primary, opacity: pressed ? 0.8 : 1 }]}
          onPress={() => router.push({ pathname: '/(shell)/mail/compose', params: { mode: 'new', mailboxId } } as never)}>
          <MaterialCommunityIcons name="pencil-outline" size={26} color={tokens.onPrimary} />
        </Pressable>
      ) : null}
      {historyOpen && user?.id && historyMailbox ? (
        <Modal visible transparent animationType={reduceMotion ? 'none' : 'fade'} onRequestClose={() => setHistoryOpen(false)}>
          <View style={styles.modalBackdrop}>
            <Pressable style={styles.backdropDismissLayer} accessibilityRole="button" accessibilityLabel="Закрыть историю поиска" onPress={() => setHistoryOpen(false)} />
            <View testID="native-mail-search-history" style={[styles.accountSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: 24 + sheetBottomInset }]}>
              <SheetHeader title="История поиска" tokens={tokens} onClose={() => setHistoryOpen(false)} />
              <SearchHistory key={JSON.stringify([user.id, historyMailbox])} userId={user.id} mailboxId={historyMailbox} tokens={tokens} onSelect={submitSearch} />
            </View>
          </View>
        </Modal>
      ) : null}
      {undo ? (
        <View accessibilityLiveRegion="polite" accessibilityRole="summary" style={[styles.undoBar, { bottom: bottomInset + 14, backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
          <Text style={[styles.undoText, { color: tokens.textPrimary }]}>{undo.label}</Text>
          {undo.kind !== 'notice' ? (
            <Pressable testID="native-mail-undo" accessibilityRole="button" accessibilityLabel="Отменить последнее действие с письмом" disabled={Boolean(swipeBusyId) || offlineMode} onPress={() => { void undoLastAction(); }} style={styles.undoAction}>
              <Text style={[styles.undoActionText, { color: accent }]}>Отменить</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel="Скрыть отмену действия" disabled={Boolean(swipeBusyId)} onPress={() => setUndo(null)} style={{ minWidth: 44, minHeight: 48, alignItems: 'center', justifyContent: 'center' }}>
            <MaterialCommunityIcons name="close" size={20} color={tokens.textSecondary} />
          </Pressable>
        </View>
      ) : null}
      <Modal visible={folderMenuOpen} transparent animationType={reduceMotion ? 'none' : 'fade'} onRequestClose={() => setFolderMenuOpen(false)}>
        <View style={styles.sideBackdrop}>
          <Pressable style={styles.backdropDismissLayer} accessibilityRole="button" accessibilityLabel="Закрыть меню папок" onPress={() => setFolderMenuOpen(false)} />
          <View testID="native-mail-folder-sheet" style={[styles.sideSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingTop: 18 + sheetTopInset, paddingBottom: 24 + sheetBottomInset }]}>
            <SheetHeader title="Папки" subtitle={activeMailbox?.mailbox_email || activeMailboxLabel} tokens={tokens} onClose={() => setFolderMenuOpen(false)} />
            <TextInput value={folderSearch} onChangeText={setFolderSearch} autoCorrect={false} placeholder="Поиск папок"
              accessibilityLabel="Поиск папок" placeholderTextColor={tokens.textTertiary}
              style={[styles.folderSearch, { color: tokens.textPrimary, backgroundColor: tokens.panelInset }]} />
            <FlatList
              keyboardShouldPersistTaps="handled" style={styles.sheetList} contentContainerStyle={styles.sheetListContent}
              data={folderMenuOpen || keepClosedMenuRows ? visibleFolders : []}
              keyExtractor={entry => entry.id}
              initialNumToRender={16} maxToRenderPerBatch={12} windowSize={7}
              ListEmptyComponent={<Text style={{ color: tokens.textSecondary }}>Папки не найдены</Text>}
              renderItem={({ item: entry }) => (
                <Pressable testID={`native-mail-folder-${entry.id}`} accessibilityRole="button" accessibilityState={{ selected: folder === entry.id }} onPress={() => { setFolder(entry.id); setSelected(new Set()); setFolderMenuOpen(false); }} style={[styles.folderMenuRow, { backgroundColor: folder === entry.id ? tokens.selected : 'transparent' }]}>
                  <MaterialCommunityIcons name={folderIcon(entry.id)} size={21} color={folder === entry.id ? tokens.accentText : tokens.iconMuted} />
                  <View style={{ flex: 1, paddingVertical: 6 }}>
                    <Text style={[styles.folderMenuLabel, { color: folder === entry.id ? tokens.accentText : tokens.textPrimary }]}>{entry.label}</Text>
                    {entry.depth > 0 ? <Text numberOfLines={2} style={{ color: tokens.textSecondary, fontSize: 12 }}>{entry.pathLabel.slice(0, -entry.label.length - 3)}</Text> : null}
                  </View>
                  {entry.unread ? <Text style={[styles.folderMenuCount, { color: folder === entry.id ? tokens.accentText : tokens.textSecondary }]}>{entry.unread > 99 ? '99+' : entry.unread}</Text> : null}
                </Pressable>
              )}
            />
            <Pressable testID="native-mail-manage-folders" accessibilityRole="button" onPress={() => { setFolderMenuOpen(false); router.push({ pathname: '/(shell)/mail/folders', params: { mailboxId } } as never); }} style={styles.sheetFooterAction}>
              <MaterialCommunityIcons name="folder-cog-outline" size={21} color={tokens.accentText} /><Text style={[styles.sheetFooterText, { color: tokens.accentText }]}>Управление папками</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
      <Modal visible={accountMenuOpen} transparent animationType="slide" onRequestClose={() => setAccountMenuOpen(false)}>
        <View style={styles.modalBackdrop}>
          <Pressable style={styles.backdropDismissLayer} accessibilityRole="button" accessibilityLabel="Закрыть выбор почтового аккаунта" onPress={() => setAccountMenuOpen(false)} />
          <View testID="native-mail-account-sheet" style={[styles.accountSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: 24 + sheetBottomInset }]}>
            <SheetHeader title="Почтовые аккаунты" subtitle="Выберите основной или делегированный ящик" tokens={tokens} onClose={() => setAccountMenuOpen(false)} />
            <ScrollView style={styles.sheetList} contentContainerStyle={styles.sheetListContent}>
              {mailboxes.map((mailbox) => {
                const active = mailboxId === String(mailbox.id);
                const label = String(mailbox.label || mailbox.mailbox_email || 'Почтовый ящик');
                return <Pressable key={mailbox.id} testID={`native-mail-account-${mailbox.id}`} accessibilityRole="button" accessibilityState={{ selected: active }} onPress={() => { if (!active) submitSearch(''); setMailboxId(String(mailbox.id)); setFolder('inbox'); setSelected(new Set()); setAccountMenuOpen(false); }} style={[styles.accountRow, { backgroundColor: active ? tokens.selected : 'transparent' }]}><View style={[styles.accountRowAvatar, { backgroundColor: active ? tokens.primary : tokens.panelInset }]}><Text style={[styles.accountRowInitials, { color: active ? '#fff' : tokens.textSecondary }]}>{initials(label)}</Text></View><View style={styles.accountRowText}><Text numberOfLines={1} style={[styles.accountRowLabel, { color: tokens.textPrimary }]}>{label}</Text><Text numberOfLines={1} style={[styles.accountRowEmail, { color: tokens.textSecondary }]}>{mailbox.mailbox_email || 'Email не указан'}{mailbox.is_primary ? ' · основной' : ''}</Text></View>{Number(mailbox.unread_count || 0) ? <Text testID={`native-mail-account-unread-${mailbox.id}`} style={[styles.accountUnread, { color: tokens.accentText }]}>{Number(mailbox.unread_count) > 99 ? '99+' : mailbox.unread_count}</Text> : null}{active ? <MaterialCommunityIcons name="check-circle" size={21} color={tokens.accentText} /> : null}</Pressable>;
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>
      <Modal visible={viewMenuOpen} transparent animationType="slide" onRequestClose={() => setViewMenuOpen(false)}>
        <View style={styles.modalBackdrop}>
          <Pressable style={styles.backdropDismissLayer} accessibilityRole="button" accessibilityLabel="Закрыть настройки списка" onPress={() => setViewMenuOpen(false)} />
          <View testID="native-mail-view-sheet" style={[styles.viewSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: 24 + sheetBottomInset }]}>
            <SheetHeader title="Отображение и действия" subtitle="Группировка писем и почтовые настройки" tokens={tokens} onClose={() => setViewMenuOpen(false)} />
            <View style={styles.viewSwitchRow}><FilterChip label="Письма" selected={view === 'messages'} tokens={tokens} onPress={() => { setView('messages'); setSelected(new Set()); setViewMenuOpen(false); }} /><FilterChip label="Цепочки" selected={view === 'conversations'} tokens={tokens} onPress={() => { setView('conversations'); setSelected(new Set()); setViewMenuOpen(false); }} /></View>
            <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>Свайп вправо</Text>
            <View testID="native-mail-swipe-right-row" style={styles.optionRow}>
              {(['toggle-read', 'archive', 'none'] as const).map((setting) => (
                <FilterChip
                  key={setting}
                  testID={`native-mail-swipe-right-${setting}`}
                  label={SWIPE_SETTING_LABELS[setting]}
                  selected={swipeSettings.right === setting}
                  tokens={tokens}
                  onPress={() => changeSwipeSetting('right', setting)}
                />
              ))}
            </View>
            <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>Свайп влево</Text>
            <View testID="native-mail-swipe-left-row" style={styles.optionRow}>
              {(['archive', 'delete', 'toggle-read', 'none'] as const).map((setting) => (
                <FilterChip
                  key={setting}
                  testID={`native-mail-swipe-left-${setting}`}
                  label={SWIPE_SETTING_LABELS[setting]}
                  selected={swipeSettings.left === setting}
                  tokens={tokens}
                  onPress={() => changeSwipeSetting('left', setting)}
                />
              ))}
            </View>
            {currentFolderUnread ? <MenuAction testID="native-mail-mark-all-read" icon="email-open-outline" label="Прочитать все в папке" tokens={tokens} disabled={bulkBusy || offlineMode} onPress={() => { setViewMenuOpen(false); void markAllRead(currentFolderUnread); }} /> : null}
            {folder === 'trash' ? <MenuAction testID="native-mail-empty-trash" icon="delete-sweep-outline" label="Очистить корзину" tokens={tokens} disabled={bulkBusy || offlineMode} onPress={() => { setViewMenuOpen(false); emptyTrash(); }} /> : null}
            <MenuAction testID="native-mail-it-request" icon="clipboard-list-outline" label="Заявка в IT" tokens={tokens} disabled={offlineMode} onPress={() => { setViewMenuOpen(false); openItRequest(); }} />
            {canManageTemplates ? <MenuAction testID="native-mail-templates" icon="file-document-edit-outline" label="Шаблоны заявок" tokens={tokens} onPress={() => { setViewMenuOpen(false); router.push('/(shell)/mail/templates' as never); }} /> : null}
            <MenuAction testID="native-mail-settings" icon="cog-outline" label="Настройки почты" tokens={tokens} onPress={() => { setViewMenuOpen(false); router.push({ pathname: '/(shell)/mail/settings', params: { mailboxId } } as never); }} />
          </View>
        </View>
      </Modal>
      <Modal visible={advancedOpen} transparent animationType="slide" onRequestClose={() => setAdvancedOpen(false)}>
        <KeyboardAvoidingView style={styles.modalBackdrop} {...chatKeyboardAvoidingProps()}>
          <Pressable style={styles.backdropDismissLayer} accessibilityRole="button" accessibilityLabel="Закрыть расширенные фильтры" onPress={() => setAdvancedOpen(false)} />
          <View testID="native-mail-advanced-filter-sheet" style={[styles.filterSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: 24 + sheetBottomInset }]}>
            <View style={styles.moveHeader}>
              <View style={styles.moveHeaderText}>
                <Text style={[styles.moveTitle, { color: tokens.textPrimary }]}>Расширенный поиск</Text>
                <Text style={[styles.moveHint, { color: tokens.textSecondary }]}>Поля соответствуют серверному поиску Exchange. В строке поиска доступны операторы от:, кому:, тема: и «с файлами».</Text>
              </View>
              <Pressable accessibilityRole="button" accessibilityLabel="Закрыть" onPress={() => setAdvancedOpen(false)} style={styles.modalClose}>
                <MaterialCommunityIcons name="close" size={22} color={tokens.iconMuted} />
              </Pressable>
            </View>
            <ScrollView style={styles.filterList} contentContainerStyle={styles.filterContent} keyboardShouldPersistTaps="handled">
              <View style={styles.dateFields}>
                <NativeMailDateField testID="native-mail-filter-date-from" label="Дата от" value={advancedDraft.dateFrom} tokens={tokens} onChange={(dateFrom) => setAdvancedDraft((current) => ({ ...current, dateFrom }))} />
                <NativeMailDateField testID="native-mail-filter-date-to" label="Дата до" value={advancedDraft.dateTo} tokens={tokens} onChange={(dateTo) => setAdvancedDraft((current) => ({ ...current, dateTo }))} />
              </View>
              <AdvancedField testID="native-mail-filter-from" label="Отправитель" value={advancedDraft.from} tokens={tokens} onChangeText={(from) => setAdvancedDraft((current) => ({ ...current, from }))} />
              <AdvancedField testID="native-mail-filter-to" label="Получатель" value={advancedDraft.to} tokens={tokens} onChangeText={(to) => setAdvancedDraft((current) => ({ ...current, to }))} />
              <AdvancedField testID="native-mail-filter-subject" label="Тема" value={advancedDraft.subject} tokens={tokens} onChangeText={(subject) => setAdvancedDraft((current) => ({ ...current, subject }))} />
              <AdvancedField testID="native-mail-filter-body" label="Содержимое" value={advancedDraft.body} tokens={tokens} onChangeText={(body) => setAdvancedDraft((current) => ({ ...current, body }))} />
              <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>Важность</Text>
              <View style={styles.optionRow}>
                {([['', 'Любая'], ['high', 'Высокая'], ['normal', 'Обычная'], ['low', 'Низкая']] as const).map(([value, label]) => (
                  <FilterChip key={value || 'any'} testID={`native-mail-filter-importance-${value || 'any'}`} label={label} selected={advancedDraft.importance === value} tokens={tokens} onPress={() => setAdvancedDraft((current) => ({ ...current, importance: value }))} />
                ))}
              </View>
              <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>Область поиска</Text>
              <View style={styles.optionRow}>
                <FilterChip label="Текущая папка" selected={advancedDraft.folderScope === 'current'} tokens={tokens} onPress={() => setAdvancedDraft((current) => ({ ...current, folderScope: 'current' }))} />
                <FilterChip testID="native-mail-filter-all-folders" label="Все папки" selected={advancedDraft.folderScope === 'all'} tokens={tokens} onPress={() => setAdvancedDraft((current) => ({ ...current, folderScope: 'all' }))} />
              </View>
            </ScrollView>
            <View style={styles.filterActions}>
              <Pressable accessibilityRole="button" accessibilityLabel="Сбросить расширенные фильтры" onPress={resetAdvancedFilters} style={[styles.secondaryFilterAction, { borderColor: tokens.borderSoft }]}><Text style={[styles.filterActionText, { color: tokens.textSecondary }]}>Сбросить</Text></Pressable>
              <Pressable testID="native-mail-apply-filters" accessibilityRole="button" accessibilityLabel="Применить расширенные фильтры" onPress={applyAdvancedFilters} style={[styles.primaryFilterAction, { backgroundColor: tokens.primary }]}><Text style={[styles.filterActionText, { color: '#fff' }]}>Применить</Text></Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
      <Modal visible={bulkMoveOpen} transparent animationType="slide" onRequestClose={() => setBulkMoveOpen(false)}>
        <View style={styles.modalBackdrop}>
          <Pressable style={styles.backdropDismissLayer} accessibilityRole="button" accessibilityLabel="Закрыть выбор папки" onPress={() => setBulkMoveOpen(false)} />
          <View testID="native-mail-bulk-move-sheet" style={[styles.moveSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: 24 + sheetBottomInset }]}>
            <View style={styles.moveHeader}>
              <View style={styles.moveHeaderText}>
                <Text style={[styles.moveTitle, { color: tokens.textPrimary }]}>Переместить выбранные письма</Text>
                <Text style={[styles.moveHint, { color: tokens.textSecondary }]}>Выбрано: {selected.size}. Укажите папку назначения.</Text>
              </View>
              <Pressable accessibilityRole="button" accessibilityLabel="Закрыть" onPress={() => setBulkMoveOpen(false)} style={styles.modalClose}>
                <MaterialCommunityIcons name="close" size={22} color={tokens.iconMuted} />
              </Pressable>
            </View>
            <FlatList
              style={styles.moveList} contentContainerStyle={styles.moveListContent}
              data={bulkMoveTargets} keyExtractor={target => target.id}
              initialNumToRender={16} maxToRenderPerBatch={12} windowSize={7}
              renderItem={({ item: target }) => (
                <Pressable
                  testID={`native-mail-bulk-move-target-${target.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Переместить выбранные письма в папку ${target.pathLabel}`}
                  accessibilityState={{ disabled: bulkBusy || offlineMode }}
                  disabled={bulkBusy || offlineMode}
                  onPress={() => {
                    setBulkMoveOpen(false);
                    void runBulk('move', target.id);
                  }}
                  style={({ pressed }) => [styles.moveTarget, { borderColor: tokens.borderSoft, backgroundColor: pressed ? tokens.panelInset : tokens.panelSolid }]}
                >
                  <MaterialCommunityIcons name="folder-outline" size={21} color={tokens.iconMuted} />
                  <Text numberOfLines={2} style={[styles.moveTargetLabel, { color: tokens.textPrimary }]}>{target.pathLabel}</Text>
                  {target.unread ? <Text style={[styles.moveTargetCount, { color: tokens.textSecondary }]}>{target.unread}</Text> : null}
                  <MaterialCommunityIcons name="chevron-right" size={20} color={tokens.iconMuted} />
                </Pressable>
              )}
            />
          </View>
        </View>
      </Modal>
      <Modal visible={itRequestOpen} transparent animationType="slide" onRequestClose={() => setItRequestOpen(false)}>
        <KeyboardAvoidingView style={styles.modalBackdrop} {...chatKeyboardAvoidingProps()}>
          <Pressable style={styles.backdropDismissLayer} accessibilityRole="button" accessibilityLabel="Закрыть заявку в IT" onPress={() => setItRequestOpen(false)} />
          <View
            testID="native-mail-it-request-sheet"
            accessibilityViewIsModal
            style={[styles.filterSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: 24 + sheetBottomInset }]}
          >
            <SheetHeader title="Заявка в IT" subtitle="Поля заявки заполняются по шаблону, настроенному администратором." tokens={tokens} onClose={() => setItRequestOpen(false)} />
            {itTemplatesLoading ? (
              <View style={styles.itTemplatesState}>
                <ActivityIndicator color={tokens.accentText} />
                <Text style={[styles.footerText, { color: tokens.textSecondary }]}>Загружаем шаблоны…</Text>
              </View>
            ) : itTemplatesError ? (
              <View style={styles.itTemplatesState}>
                <Text accessibilityRole="alert" style={[styles.stateBody, { color: tokens.error }]}>{itTemplatesError}</Text>
                <Pressable testID="native-mail-it-templates-retry" accessibilityRole="button" onPress={() => { void loadItTemplates(); }} style={[styles.retryButton, { backgroundColor: tokens.primary }]}><Text style={styles.retryText}>Повторить</Text></Pressable>
              </View>
            ) : (
              <ScrollView style={styles.moveList} contentContainerStyle={styles.itRequestContent} keyboardShouldPersistTaps="handled">
                {(itTemplates || []).length ? (itTemplates || []).map((template) => {
                  const id = String(template.id);
                  const active = id === itTemplateId;
                  return (
                    <Pressable
                      key={id}
                      testID={`native-mail-it-template-${id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => selectItTemplate(template)}
                      style={[styles.itTemplateRow, { borderColor: active ? tokens.selectedBorder : tokens.borderSoft, backgroundColor: active ? tokens.selected : 'transparent' }]}
                    >
                      <MaterialCommunityIcons name={active ? 'radiobox-marked' : 'radiobox-blank'} size={20} color={active ? tokens.primary : tokens.iconMuted} />
                      <View style={styles.itTemplateText}>
                        <Text numberOfLines={2} style={[styles.itTemplateTitle, { color: active ? tokens.primary : tokens.textPrimary }]}>{String(template.title || template.code || id)}</Text>
                        {template.category ? <Text numberOfLines={1} style={[styles.itTemplateCategory, { color: tokens.textSecondary }]}>{template.category}</Text> : null}
                      </View>
                    </Pressable>
                  );
                }) : <Text style={[styles.stateBody, { color: tokens.textSecondary }]}>Шаблоны не настроены</Text>}
                {activeItTemplate && Array.isArray(activeItTemplate.fields) ? activeItTemplate.fields.map((field) => {
                  const key = String(field?.key || '');
                  if (!key) return null;
                  const label = String(field?.label || key);
                  return (
                    <View key={key} style={styles.advancedField}>
                      <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>{label}</Text>
                      <TextInput
                        testID={`native-mail-it-field-${key}`}
                        value={itFieldValues[key] || ''}
                        onChangeText={(value) => changeItFieldValue(key, value)}
                        accessibilityLabel={label}
                        placeholder={String(field?.placeholder || label)}
                        placeholderTextColor={tokens.textTertiary}
                        style={[styles.fieldInput, { color: tokens.textPrimary, borderColor: tokens.borderSoft, backgroundColor: tokens.panelInset }]}
                      />
                    </View>
                  );
                }) : null}
              </ScrollView>
            )}
            {itError ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error, marginHorizontal: 0 }]}>{itError}</Text> : null}
            <View style={styles.filterActions}>
              <Pressable accessibilityRole="button" accessibilityLabel="Очистить поля заявки" accessibilityState={{ disabled: itSending }} disabled={itSending} onPress={clearItRequest} style={[styles.secondaryFilterAction, { borderColor: tokens.borderSoft, opacity: itSending ? 0.5 : 1 }]}><Text style={[styles.filterActionText, { color: tokens.textSecondary }]}>Очистить</Text></Pressable>
              <Pressable testID="native-mail-it-submit" accessibilityRole="button" accessibilityLabel="Отправить заявку в IT" accessibilityState={{ disabled: itSending || offlineMode }} disabled={itSending || offlineMode} onPress={() => { void submitItRequest(); }} style={[styles.primaryFilterAction, { backgroundColor: tokens.primary, opacity: itSending || offlineMode ? 0.5 : 1 }]}><Text style={[styles.filterActionText, { color: '#fff' }]}>{itSending ? 'Отправка…' : 'Отправить'}</Text></Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </SafeAreaView>
  );
}

function SelectionAction({ icon, label, disabled = false, danger, tokens, onPress }: {
  icon: React.ComponentProps<typeof MaterialCommunityIcons>['name'];
  label: string;
  disabled?: boolean;
  danger?: boolean;
  tokens: FluentTokens;
  onPress: () => void;
}) {
  const color = danger ? tokens.error : tokens.iconMuted;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[styles.selectionAction, { opacity: disabled ? 0.5 : 1 }]}>
      <MaterialCommunityIcons name={icon} size={22} color={color} />
    </Pressable>
  );
}

function SearchHistory({ userId, mailboxId, tokens, onSelect }: {
  userId: number;
  mailboxId: string;
  tokens: FluentTokens;
  onSelect: (value: string) => void;
}) {
  const [entries, setEntries] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    void readNativeMailSearchHistory(userId, mailboxId).then((values) => {
      // Older versions saved intermediate input. Hide shorter prefixes without deleting stored queries.
      if (!cancelled) setEntries(values.filter((value, index) =>
        !values.slice(0, index).some(newer => newer.toLowerCase().startsWith(value.toLowerCase()))));
    }).catch(() => { if (!cancelled) setError('Не удалось открыть историю поиска.'); });
    return () => { cancelled = true; };
  }, [mailboxId, userId]);

  const clear = async () => {
    try {
      await clearNativeMailSearchHistory(userId, mailboxId);
      setEntries([]);
      setError('');
    } catch { setError('Не удалось очистить историю поиска.'); }
  };

  return (
    <ScrollView style={styles.sheetList} contentContainerStyle={styles.sheetListContent} keyboardShouldPersistTaps="handled">
      {error ? <MailNotice tokens={tokens} kind="error" message={error} /> : null}
      {!entries && !error ? <ActivityIndicator color={tokens.accentText} /> : null}
      {entries?.length === 0 ? <Text style={[styles.stateBody, { color: tokens.textSecondary }]}>История поиска пуста</Text> : null}
      {entries?.map(entry => (
        <Pressable key={entry} testID={`native-mail-search-history-${entry}`} accessibilityRole="button"
          accessibilityLabel={`Повторить поиск «${entry}»`} onPress={() => onSelect(entry)}
          style={({ pressed }) => [styles.folderMenuRow, pressed && { backgroundColor: tokens.selected }]}>
          <MaterialCommunityIcons name="history" size={20} color={tokens.iconMuted} />
          <Text numberOfLines={2} style={[styles.menuActionText, { color: tokens.textPrimary }]}>{entry}</Text>
        </Pressable>
      ))}
      {entries?.length ? (
        <Pressable testID="native-mail-search-history-clear" accessibilityRole="button" onPress={clear} style={styles.folderMenuRow}>
          <MaterialCommunityIcons name="delete-outline" size={20} color={tokens.accentText} />
          <Text style={[styles.menuActionText, { color: tokens.accentText }]}>Очистить историю поиска</Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

function MailNotice({ kind, message, tokens }: { kind: 'info' | 'offline' | 'error'; message: string; tokens: FluentTokens }) {
  const color = kind === 'error' ? tokens.error : kind === 'offline' ? tokens.warning : tokens.accentText;
  return (
    <View testID={kind === 'offline' ? 'native-mail-offline-banner' : 'native-mail-notice'}
      accessibilityLiveRegion="polite" accessibilityRole={kind === 'error' ? 'alert' : undefined}
      style={[styles.banner, { backgroundColor: tokens.panelSolid }]}>
      <MaterialCommunityIcons name={kind === 'error' ? 'alert-circle-outline' : kind === 'offline' ? 'cloud-off-outline' : 'information-outline'} size={20} color={color} />
      <Text style={[styles.bannerText, { color: tokens.textSecondary }]}>{message}</Text>
    </View>
  );
}

function SheetHeader({ title, subtitle, tokens, onClose }: { title: string; subtitle?: string | null; tokens: FluentTokens; onClose: () => void }) {
  return <View style={styles.moveHeader}><View style={styles.moveHeaderText}><Text style={[styles.moveTitle, { color: tokens.textPrimary }]}>{title}</Text>{subtitle ? <Text numberOfLines={2} style={[styles.moveHint, { color: tokens.textSecondary }]}>{subtitle}</Text> : null}</View><Pressable accessibilityRole="button" accessibilityLabel="Закрыть" onPress={onClose} style={styles.modalClose}><MaterialCommunityIcons name="close" size={22} color={tokens.iconMuted} /></Pressable></View>;
}

function MenuAction({ testID, icon, label, disabled = false, tokens, onPress }: { testID?: string; icon: React.ComponentProps<typeof MaterialCommunityIcons>['name']; label: string; disabled?: boolean; tokens: FluentTokens; onPress: () => void }) {
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[styles.menuAction, { opacity: disabled ? 0.5 : 1 }]}><MaterialCommunityIcons name={icon} size={21} color={tokens.iconMuted} /><Text style={[styles.menuActionText, { color: tokens.textPrimary }]}>{label}</Text><MaterialCommunityIcons name="chevron-right" size={19} color={tokens.iconMuted} /></Pressable>;
}

const MailListSkeleton = memo(function MailListSkeleton({ tokens, preview = false }: { tokens: FluentTokens; preview?: boolean }) {
  return (
    <View testID={preview ? undefined : 'native-mail-loading-skeleton'} accessibilityLabel={preview ? undefined : 'Загружаем письма'} style={[styles.skeletonList, { backgroundColor: tokens.panelSolid }]}>
      {Array.from({ length: 6 }, (_, index) => <View key={index} style={styles.skeletonRow}><View style={[styles.skeletonAvatar, { backgroundColor: tokens.panelInset }]} /><View style={styles.skeletonBody}><View style={[styles.skeletonLineWide, { backgroundColor: tokens.panelInset }]} /><View style={[styles.skeletonLine, { backgroundColor: tokens.panelInset }]} /><View style={[styles.skeletonLineShort, { backgroundColor: tokens.panelInset }]} /></View></View>)}
    </View>
  );
});

function AdvancedField({ testID, label, value, placeholder, tokens, onChangeText }: {
  testID: string;
  label: string;
  value: string;
  placeholder?: string;
  tokens: FluentTokens;
  onChangeText: (value: string) => void;
}) {
  return (
    <View style={styles.advancedField}>
      <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>{label}</Text>
      <TextInput
        testID={testID}
        value={value}
        onChangeText={onChangeText}
        accessibilityLabel={label}
        placeholder={placeholder || label}
        placeholderTextColor={tokens.textTertiary}
        autoCapitalize="none"
        style={[styles.fieldInput, { color: tokens.textPrimary, borderColor: tokens.borderSoft, backgroundColor: tokens.panelInset }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  searchHeaderColumn: { marginTop: 4 },
  searchHeader: { minHeight: 48, marginHorizontal: 10, borderRadius: 22, elevation: 2, shadowColor: '#102744', paddingHorizontal: 4, flexDirection: 'row', alignItems: 'center' },
  headerButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  searchCenter: { flex: 1, minWidth: 0, minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 7 },
  searchInput: { flex: 1, minWidth: 0, minHeight: 48, fontSize: 16, paddingVertical: 8 },
  clearButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  accountAvatar: { width: 44, height: 44, marginHorizontal: 0, borderRadius: 22, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  accountInitials: { color: '#fff', fontSize: 13, lineHeight: 18, fontWeight: '700' },
  composeFab: { position: 'absolute', right: 16, width: 56, height: 56, borderRadius: 18, elevation: 5, alignItems: 'center', justifyContent: 'center' },
  selectionHeader: { minHeight: 50, paddingHorizontal: 4, flexDirection: 'row', alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth },
  selectionHeaderNarrow: { flexWrap: 'wrap', paddingVertical: 2 },
  selectionActions: { flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  selectionActionsNarrow: { width: '100%', justifyContent: 'space-around' },
  selectionCount: { flex: 1, minWidth: 42, fontSize: 15, fontWeight: '700' },
  selectionAction: { width: 44, height: 48, alignItems: 'center', justifyContent: 'center' },
  folderHeader: { minHeight: 44, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  folderHeaderActions: { flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  folderTitle: { flexShrink: 1, minWidth: 0, fontSize: 22, lineHeight: 28, fontWeight: '700' },
  unreadBadge: { minWidth: 25, minHeight: 22, borderRadius: 11, paddingHorizontal: 7, alignItems: 'center', justifyContent: 'center' },
  unreadBadgeText: { fontSize: 11, lineHeight: 15, fontWeight: '700' },
  filterRow: { flexGrow: 0, flexShrink: 0, minHeight: 48 },
  filterScroll: { minHeight: 48, gap: 8, paddingHorizontal: 16, paddingBottom: 8, alignItems: 'center' },
  groupLabel: { marginHorizontal: 20, marginTop: 10, marginBottom: 6, fontSize: 12, lineHeight: 16, fontWeight: '600' },
  groupCard: { marginHorizontal: 12, overflow: 'hidden' },
  groupCardFirst: { borderTopLeftRadius: 16, borderTopRightRadius: 16 },
  groupCardLast: { borderBottomLeftRadius: 16, borderBottomRightRadius: 16, marginBottom: 10 },
  chip: { minHeight: 44, borderWidth: 1, borderRadius: 20, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 6 },
  chipText: { fontSize: 12, fontWeight: '700' },
  chipCount: { fontSize: 11, fontWeight: '700' },
  banner: { marginHorizontal: 12, marginBottom: 6, paddingVertical: 9, paddingHorizontal: 12, borderRadius: 14, flexDirection: 'row', alignItems: 'center', gap: 10 },
  bannerText: { flex: 1, fontSize: 13, lineHeight: 18, fontWeight: '500' },
  error: { marginHorizontal: 16, marginBottom: 5, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  listSurface: { flex: 1 },
  emptyList: { flexGrow: 1 },
  footer: { minHeight: 58, paddingVertical: 14, alignItems: 'center', justifyContent: 'center', gap: 6 },
  footerText: { fontSize: 12, fontWeight: '700' },
  centerState: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  stateTitle: { marginTop: 10, textAlign: 'center', fontSize: 17, lineHeight: 23, fontWeight: '700' },
  stateBody: { marginTop: 5, textAlign: 'center', fontSize: 13, lineHeight: 19 },
  retryButton: { minWidth: 128, minHeight: 48, marginTop: 16, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 18 },
  retryText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  skeletonList: { flex: 1 },
  skeletonRow: { minHeight: 92, marginHorizontal: 12, paddingHorizontal: 12, paddingVertical: 10, flexDirection: 'row', gap: 12 },
  skeletonAvatar: { width: 44, height: 44, borderRadius: 22 },
  skeletonBody: { flex: 1, minWidth: 0, paddingTop: 2, gap: 8 },
  skeletonLineWide: { width: '78%', height: 12, borderRadius: 6 },
  skeletonLine: { width: '88%', height: 10, borderRadius: 5 },
  skeletonLineShort: { width: '62%', height: 10, borderRadius: 5 },
  undoBar: { position: 'absolute', left: 12, right: 12, zIndex: 10, minHeight: 56, borderWidth: 1, borderRadius: 14, paddingLeft: 12, flexDirection: 'row', alignItems: 'center', gap: 8, elevation: 10 },
  undoText: { flex: 1, minWidth: 0, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  undoAction: { minWidth: 88, minHeight: 52, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  undoActionText: { fontSize: 12, fontWeight: '700' },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.48)', justifyContent: 'flex-end' },
  sideBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.48)', flexDirection: 'row' },
  backdropDismissLayer: { position: 'absolute', inset: 0 },
  sideSheet: { width: '86%', maxWidth: 360, borderRightWidth: 1, paddingTop: 18, paddingHorizontal: 12, paddingBottom: 24 },
  accountSheet: { maxHeight: '72%', borderTopWidth: 1, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 16, paddingBottom: 24 },
  viewSheet: { borderTopWidth: 1, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 16, paddingBottom: 24 },
  moveSheet: { maxHeight: '78%', borderTopWidth: 1, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 16, paddingBottom: 24 },
  filterSheet: { height: '90%', borderTopWidth: 1, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 16, paddingBottom: 24 },
  moveHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  moveHeaderText: { flex: 1 },
  moveTitle: { fontSize: 19, lineHeight: 25, fontWeight: '700' },
  moveHint: { marginTop: 3, fontSize: 12, lineHeight: 17 },
  modalClose: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  sheetList: { marginTop: 10 },
  sheetListContent: { paddingBottom: 8 },
  folderSearch: { minHeight: 44, borderRadius: 12, paddingHorizontal: 14, marginBottom: 8, fontSize: 15 },
  folderMenuRow: { minHeight: 48, borderRadius: 12, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 10 },
  folderMenuLabel: { fontSize: 14, lineHeight: 19, fontWeight: '700' },
  folderMenuCount: { minWidth: 24, textAlign: 'right', fontSize: 11, fontWeight: '700' },
  sheetFooterAction: { minHeight: 48, marginTop: 8, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 10 },
  sheetFooterText: { fontSize: 13, fontWeight: '700' },
  accountRow: { minHeight: 64, borderRadius: 13, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', gap: 10 },
  accountRowAvatar: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  accountRowInitials: { fontSize: 13, fontWeight: '700' },
  accountRowText: { flex: 1, minWidth: 0 },
  accountRowLabel: { fontSize: 14, lineHeight: 19, fontWeight: '700' },
  accountRowEmail: { marginTop: 2, fontSize: 12, lineHeight: 17 },
  accountUnread: { minWidth: 24, textAlign: 'right', fontSize: 11, fontWeight: '700' },
  viewSwitchRow: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 8 },
  menuAction: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10 },
  menuActionText: { flex: 1, minWidth: 0, fontSize: 14, fontWeight: '700' },
  moveList: { marginTop: 10 },
  filterList: { marginTop: 10 },
  filterContent: { gap: 12, paddingBottom: 16 },
  dateFields: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  advancedField: { flexGrow: 1, minWidth: 150 },
  fieldLabel: { marginBottom: 5, marginTop: 4, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  fieldInput: { minHeight: 48, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15 },
  optionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  filterActions: { flexDirection: 'row', gap: 10, paddingTop: 10 },
  secondaryFilterAction: { flex: 1, minHeight: 48, borderWidth: 1, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  primaryFilterAction: { flex: 1, minHeight: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  filterActionText: { fontSize: 13, fontWeight: '700' },
  moveListContent: { gap: 7, paddingBottom: 8 },
  moveTarget: { minHeight: 54, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 10 },
  moveTargetLabel: { flex: 1, minWidth: 0, fontSize: 13, lineHeight: 18, fontWeight: '700' },
  moveTargetCount: { fontSize: 11, fontWeight: '700' },
  itTemplatesState: { minHeight: 140, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 16 },
  itRequestContent: { gap: 10, paddingBottom: 16 },
  itTemplateRow: { minHeight: 48, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 10 },
  itTemplateText: { flex: 1, minWidth: 0 },
  itTemplateTitle: { fontSize: 14, lineHeight: 19, fontWeight: '700' },
  itTemplateCategory: { marginTop: 2, fontSize: 12, lineHeight: 16 },
});
