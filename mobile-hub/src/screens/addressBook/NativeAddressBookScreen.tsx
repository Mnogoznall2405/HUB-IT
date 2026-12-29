import { NativeSearchRow } from '../../components/ui/NativeSearchRow';
import { memo, startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  InteractionManager,
  type ListRenderItemInfo,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { NATIVE_CHAT_ENABLED } from '../../chat/nativeChatFeature';
import { formatApiError } from '../../api/formatError';
import {
  getCompleteAddressBook,
  getAddressBookStatus,
  searchAddressBook,
  syncAddressBook,
  type AddressBookSearchResponse,
  type AddressBookStatus,
} from '../../api/addressBookApi';
import {
  readNativeAddressBookSnapshot,
  writeNativeAddressBookSnapshot,
} from '../../cache/nativeAddressBookSnapshot';
import {
  readNativeEntitySnapshot,
  writeNativeEntitySnapshot,
} from '../../cache/nativeSnapshotCache';
import { useAuth } from '../../auth/AuthContext';
import { useAndroidBackHandler } from '../../chat/useAndroidBackHandler';
import { isAdminUser } from '../../navigation/mobileNavItems';
import { openPortalPath } from '../../navigation/moduleRegistry';
import { usePreferences } from '../../preferences/PreferencesContext';
import {
  AccountLoading,
  AccountScreenScaffold,
  AccountSectionCard,
  AccountStatusText,
  AccountSubpage,
} from '../account/AccountChrome';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { identityColor, useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import { NativeDocflowAbsencesSection } from '../../components/docflow/NativeDocflowAbsencesSection';
import { AddressBookEntryDetail } from '../../addressBook/AddressBookEntryDetail';
import { AddressBookEntryRow } from '../../addressBook/AddressBookEntryRow';
import {
  formatDateTime,
  getEntryKey,
  getInitials,
  isValidEmailRecipient,
  LOCAL_SEARCH_DEBOUNCE_MS,
  SEARCH_DEBOUNCE_MS,
  SEARCH_LIMIT,
  type AddressBookEntry,
} from '../../addressBook/addressBookFormat';
import {
  addressBookEntryIndicesByCode,
  getAddressBookSearchIndex,
  normalizeAddressBookSearch,
  searchAddressBookIndex,
  type AddressBookSearchIndex,
} from '../../addressBook/addressBookSearchIndex';
import {
  clearRecentEmployees,
  getFavoriteEmployeeCodes,
  getRecentEmployeeCodes,
  pushRecentEmployee,
  toggleFavoriteEmployee,
} from '../../addressBook/addressBookFavorites';
import { openExternalUrl, openTelegramChat } from '../../addressBook/messengerLinks';
import {
  getAddressBookChatErrorMessage,
  getAddressBookChatCacheKey,
  isAddressBookChatNotFound,
  openCachedAddressBookChat,
  openAddressBookChat,
  type AddressBookChatLink,
} from '../../addressBook/openAddressBookChat';

const SEARCH_PLACEHOLDER = 'ФИО, телефон, отдел';
const EMPTY_DIRECTORY: AddressBookEntry[] = [];

type AddressBookListMode = 'all' | 'favorites' | 'recent';

const entryCode = (item: AddressBookEntry | null | undefined): string => (
  String(item?.employee_code || '').trim()
);

// N4 fallback: used only until the per-snapshot search index is built.
function filterAddressBookEntries(items: AddressBookEntry[], query: string): AddressBookEntry[] {
  const tokens = normalizeAddressBookSearch(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return items;
  return items.filter((item) => {
    const contacts = [
      ...(item.work_phones || []),
      ...(item.personal_phones || []),
      ...(item.work_emails || []),
      ...(item.personal_emails || []),
    ].flatMap((value) => [value.kind, value.value, value.normalized]);
    const haystack = normalizeAddressBookSearch([
      item.full_name,
      item.position,
      item.department,
      item.department_location,
      item.office_address,
      item.office_room,
      item.workplace_number,
      ...contacts,
    ].join(' '));
    return tokens.every((token) => haystack.includes(token));
  });
}

function useDebouncedValue<T>(value: T, delayMs = SEARCH_DEBOUNCE_MS): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (!delayMs) {
      setDebounced(value);
      return;
    }
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, value]);
  return debounced;
}

const AddressBookListRow = memo(function AddressBookListRow({
  item,
  index,
  query,
  tokens,
  showChatAction,
  chatBusy,
  isFavorite,
  dismissed = false,
  onSelect,
  onCall,
  onOpenTelegram,
  onComposeEmail,
  onOpenChat,
}: {
  item: AddressBookEntry;
  index: number;
  query: string;
  tokens: FluentTokens;
  showChatAction: boolean;
  chatBusy: boolean;
  isFavorite: boolean;
  dismissed?: boolean;
  onSelect: (item: AddressBookEntry, entryKey: string) => void;
  onCall: (telHref: string) => void;
  onOpenTelegram: (digits: string) => void;
  onComposeEmail: (email: string) => void;
  onOpenChat: (item: AddressBookEntry, index: number) => void;
}) {
  const entryKey = getEntryKey(item, index);
  return (
    <AddressBookEntryRow
      item={item}
      entryKey={entryKey}
      query={query}
      tokens={tokens}
      showChatAction={showChatAction && !dismissed}
      chatBusy={chatBusy}
      isFavorite={isFavorite}
      dismissed={dismissed}
      onSelect={() => onSelect(item, entryKey)}
      onCall={onCall}
      onOpenTelegram={onOpenTelegram}
      onComposeEmail={onComposeEmail}
      onOpenChat={() => onOpenChat(item, index)}
    />
  );
});

// Keep typing urgent. Offline list updates can be interrupted by the next key.
const AddressBookSearchField = memo(function AddressBookSearchField({
  tokens,
  onCommit,
  offline,
}: {
  tokens: FluentTokens;
  onCommit: (value: string) => void;
  offline: boolean;
}) {
  const [text, setText] = useState('');
  useEffect(() => {
    if (offline) {
      startTransition(() => onCommit(text));
      return;
    }
    const timer = setTimeout(() => onCommit(text), LOCAL_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [offline, onCommit, text]);
  return (
    <View style={styles.searchBox}>
      <NativeSearchRow
        tokens={tokens}
        testID="address-book-search-input"
        value={text}
        onChangeText={setText}
        onClear={() => setText('')}
        placeholder={SEARCH_PLACEHOLDER}
        accessibilityLabel="Поиск в адресной книге"
      />
    </View>
  );
});

// P1–P4 native: favorites and recents are list modes over the local snapshot,
// not a horizontally scrolling strip. The row renders only when at least one
// saved code exists in the snapshot (the caller decides).
const AddressBookModesRow = memo(function AddressBookModesRow({
  mode,
  favoritesCount,
  recentsCount,
  tokens,
  onChange,
  onClearRecent,
}: {
  mode: AddressBookListMode;
  favoritesCount: number;
  recentsCount: number;
  tokens: FluentTokens;
  onChange: (mode: AddressBookListMode) => void;
  onClearRecent: () => void;
}) {
  const segments: { key: AddressBookListMode; label: string; testID: string }[] = [
    { key: 'all', label: 'Все', testID: 'address-book-mode-all' },
    ...(favoritesCount > 0 ? [{
      key: 'favorites' as const,
      label: `★ Избранные (${favoritesCount})`,
      testID: 'address-book-mode-favorites',
    }] : []),
    ...(recentsCount > 0 ? [{
      key: 'recent' as const,
      label: `Недавние (${recentsCount})`,
      testID: 'address-book-mode-recent',
    }] : []),
  ];
  return (
    <ScrollView
      horizontal
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
      testID="address-book-list-modes"
      accessibilityLabel="Показать"
      style={{ flexGrow: 0, flexShrink: 0, marginBottom: 6 }}
      contentContainerStyle={{ gap: 6, flexGrow: 1 }}
    >
      {segments.map((segment) => {
        const active = mode === segment.key;
        return (
          <Pressable
            key={segment.key}
            testID={segment.testID}
            onPress={() => onChange(segment.key)}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={segment.label}
            style={[
              styles.modeChip,
              {
                backgroundColor: active ? tokens.accentSoft : tokens.panelSolid,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.modeSegmentLabel,
                { color: active ? tokens.accentText : tokens.textSecondary },
              ]}
            >
              {segment.label}
            </Text>
          </Pressable>
        );
      })}
      {mode === 'recent' ? (
        <Pressable
          testID="address-book-clear-recent"
          onPress={onClearRecent}
          accessibilityRole="button"
          accessibilityLabel="Очистить недавние"
          hitSlop={4}
          style={styles.modeClear}
        >
          <Text style={[styles.modeClearLabel, { color: tokens.textSecondary }]}>
            Очистить недавние
          </Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
});

export function NativeAddressBookScreen() {
  const { user, hasPermission } = useAuth();
  return <AddressBookContent key={`${user?.id}:${hasPermission('address_book.read')}`} />;
}

function AddressBookContent() {
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const allowed = hasPermission('address_book.read');
  const isAdmin = isAdminUser(user);
  const canUseChat = NATIVE_CHAT_ENABLED && hasPermission('chat.read') && hasPermission('chat.write');

  const [query, setQuery] = useState('');
  const [directory, setDirectory] = useState<AddressBookSearchResponse | null>(null);
  const directoryRef = useRef<AddressBookSearchResponse | null>(null);
  const directoryItems = directory?.items ?? EMPTY_DIRECTORY;
  const total = directory?.total ?? 0;
  const [status, setStatus] = useState<AddressBookStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const syncInFlight = useRef(false);
  const [snapshotError, setSnapshotError] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [selectedItem, setSelectedItem] = useState<AddressBookEntry | null>(null);
  const [chatBusyKey, setChatBusyKey] = useState('');
  const [remoteResult, setRemoteResult] = useState<{ query: string; items: AddressBookEntry[] } | null>(null);
  const remoteItems = !directory && remoteResult?.query === query.trim() ? remoteResult.items : EMPTY_DIRECTORY;
  const [remoteError, setRemoteError] = useState('');
  const [remoteRetryTick, setRemoteRetryTick] = useState(0);
  // N2: list modes — 'all' | 'favorites' | 'recent'. The code set is frozen on
  // mode entry so opening a card (pushRecentEmployee) never reshuffles the
  // visible "Недавние" list on the fly.
  const [listMode, setListMode] = useState<AddressBookListMode>('all');
  const [modeCodes, setModeCodes] = useState<string[]>([]);
  // N5: dismissed employees are server-only (≈51 000 records) — never cached
  // locally, paginated by 50, gated by address_book.dismissed.read.
  const canViewDismissed = hasPermission('address_book.dismissed.read');
  const [tab, setTab] = useState<'active' | 'dismissed'>('active');
  const dismissedTab = tab === 'dismissed' && canViewDismissed;
  const [dismissedItems, setDismissedItems] = useState<AddressBookEntry[]>([]);
  const [dismissedTotal, setDismissedTotal] = useState(0);
  const dismissedNext = useRef<{ query: string; offset: number } | null>(null);
  const [dismissedLoading, setDismissedLoading] = useState(false);
  const [dismissedLoadingMore, setDismissedLoadingMore] = useState(false);
  const [dismissedFailed, setDismissedFailed] = useState(false);
  // An append failure keeps the loaded pages visible — the footer offers a
  // retry resuming at the same offset instead of a full-screen error.
  const [dismissedAppendFailed, setDismissedAppendFailed] = useState(false);
  const dismissedRequestRef = useRef(0);
  const dismissedAbortRef = useRef<AbortController | null>(null);
  const [favoriteCodes, setFavoriteCodes] = useState<string[]>([]);
  const [recentCodes, setRecentCodes] = useState<string[]>([]);
  const searchRequestRef = useRef(0);
  const remoteSearchRef = useRef(0);
  const remoteAbortRef = useRef<AbortController | null>(null);
  const [builtIndex, setBuiltIndex] = useState<AddressBookSearchIndex | null>(null);
  const [indexFailed, setIndexFailed] = useState(false);
  const searchIndex = builtIndex?.items === directoryItems ? builtIndex : null;
  const remoteQuery = useDebouncedValue(offlineMode ? '' : query, offlineMode ? 0 : SEARCH_DEBOUNCE_MS - LOCAL_SEARCH_DEBOUNCE_MS);
  const lastInputAtRef = useRef(0);
  const pendingSnapshotWriteRef = useRef<AddressBookSearchResponse | null>(null);
  const failedWriteRef = useRef<AddressBookSearchResponse | null>(null);
  const snapshotWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deferredWriteJobRef = useRef(0);
  const listInset = useNativeBottomNavInset();
  const userId = Number(user?.id || 0);
  const liveCodes = useMemo(() => {
    const byCode = new Map<string, number>();
    directoryItems.forEach((item, index) => {
      const code = entryCode(item);
      if (code) byCode.set(code, index);
    });
    return byCode;
  }, [directoryItems]);
  // Segment counts reflect only codes that exist in the local snapshot —
  // stale codes (dismissed employees) are not counted.
  const favoritesCount = useMemo(
    () => favoriteCodes.reduce((count, code) => count + (liveCodes.has(code) ? 1 : 0), 0),
    [favoriteCodes, liveCodes],
  );
  const recentsCount = useMemo(
    () => recentCodes.reduce((count, code) => count + (liveCodes.has(code) ? 1 : 0), 0),
    [recentCodes, liveCodes],
  );
  const showModesRow = directoryItems.length > 0 && (favoritesCount > 0 || recentsCount > 0);
  const favoriteSet = useMemo(() => new Set(favoriteCodes), [favoriteCodes]);
  const indexing = offlineMode && directoryItems.length > 0 && !searchIndex && !indexFailed && Boolean(query.trim());
  const items = useMemo(() => {
    if (!directoryItems.length) return remoteItems;
    if (indexing) return [];
    const hasQuery = Boolean(query.trim());
    let scoped: AddressBookEntry[];
    if (listMode !== 'all' && modeCodes.length > 0) {
      if (searchIndex) {
        const indices = addressBookEntryIndicesByCode(searchIndex, modeCodes);
        // With a query, "Недавние" follows the directory order like "Все";
        // without one, indices already arrive in stored recency order.
        if (listMode === 'recent' && hasQuery) indices.sort((a, b) => a - b);
        scoped = searchAddressBookIndex(searchIndex, query, indices);
      } else {
        const codes = new Set(modeCodes);
        scoped = filterAddressBookEntries(
          directoryItems.filter((item) => codes.has(entryCode(item))),
          query,
        );
        if (listMode === 'recent' && !hasQuery) {
          const order = new Map(modeCodes.map((code, position) => [code, position]));
          const rank = (entry: AddressBookEntry) => order.get(entryCode(entry)) ?? Number.MAX_SAFE_INTEGER;
          scoped = [...scoped].sort((a, b) => rank(a) - rank(b));
        }
      }
    } else {
      scoped = searchIndex
        ? searchAddressBookIndex(searchIndex, query)
        : filterAddressBookEntries(directoryItems, query);
    }
    if (listMode === 'favorites') {
      scoped = [...scoped].sort((a, b) => (
        String(a.full_name || '').localeCompare(String(b.full_name || ''), 'ru')
      ));
    }
    return scoped;
  }, [directoryItems, indexing, listMode, modeCodes, query, remoteItems, searchIndex]);

  // N4: defer the heavy snapshot write until interactions are done and the
  // input has been quiet for a moment. Keeps integrity verification intact —
  // only the start time moves.
  const scheduleSnapshotWrite = useCallback((payload: AddressBookSearchResponse) => {
    const job = ++deferredWriteJobRef.current;
    failedWriteRef.current = null;
    pendingSnapshotWriteRef.current = payload;
    if (snapshotWriteTimerRef.current) clearTimeout(snapshotWriteTimerRef.current);
    const QUIET_MS = 500;
    const attempt = () => {
      if (job !== deferredWriteJobRef.current) return;
      const idleFor = Date.now() - lastInputAtRef.current;
      if (idleFor < QUIET_MS) {
        snapshotWriteTimerRef.current = setTimeout(attempt, QUIET_MS - idleFor);
        return;
      }
      pendingSnapshotWriteRef.current = null;
      snapshotWriteTimerRef.current = null;
      void writeNativeAddressBookSnapshot(userId, payload).catch(() => false)
        .then((stored) => {
          if (job !== deferredWriteJobRef.current || directoryRef.current !== payload) return;
          failedWriteRef.current = stored ? null : payload;
          setSnapshotError(stored ? '' : 'Адресная книга загружена, но офлайн-копию обновить не удалось.');
        });
    };
    InteractionManager.runAfterInteractions(() => {
      if (job === deferredWriteJobRef.current) snapshotWriteTimerRef.current = setTimeout(attempt, 0);
    });
  }, [userId]);

  // Leaving the screen must not lose the offline copy: flush a pending write
  // immediately instead of waiting for the quiet window.
  useEffect(() => () => {
    searchRequestRef.current += 1;
    remoteAbortRef.current?.abort();
    deferredWriteJobRef.current += 1;
    if (snapshotWriteTimerRef.current) clearTimeout(snapshotWriteTimerRef.current);
    const pending = pendingSnapshotWriteRef.current;
    pendingSnapshotWriteRef.current = null;
    if (pending && userId > 0) void writeNativeAddressBookSnapshot(userId, pending);
    dismissedAbortRef.current?.abort();
  }, [userId]);

  const loadItems = useCallback(async (mode: 'load' | 'refresh' = 'load', syncStatus?: AddressBookStatus) => {
    const requestId = ++searchRequestRef.current;
    const current = () => requestId === searchRequestRef.current;
    const publish = (data: AddressBookSearchResponse) => {
      directoryRef.current = data;
      setDirectory(data);
      setLoading(false);
    };
    // A live directory can be newer than disk while the deferred write is
    // pending or after a storage error. A network transition is not a reload.
    const previous = directoryRef.current;
    if (previous && offlineMode && mode === 'load') {
      setRefreshing(false);
      setLoading(false);
      return;
    }
    if (mode === 'refresh') setRefreshing(true);
    else if (!previous) setLoading(true);
    setError('');
    try {
      let checkVersion = mode === 'load';
      if (!previous || (mode === 'refresh' && !syncStatus)) {
        const snapshot = await readNativeAddressBookSnapshot<AddressBookSearchResponse>(userId);
        if (!current()) return;
        if (snapshot && (!previous || Date.parse(snapshot.data.updated_at || '') > Date.parse(previous.updated_at || ''))) {
          failedWriteRef.current = null;
          setSnapshotError('');
          publish(snapshot.data);
        }
        checkVersion = Boolean(snapshot && snapshot.data.updated_at === directoryRef.current?.updated_at);
      }
      if (offlineMode) return;

      const cached = directoryRef.current;
      if (syncStatus) setStatus(syncStatus);
      else if (cached && (checkVersion || failedWriteRef.current === cached)) {
        const remoteStatus = await getAddressBookStatus().catch(() => null);
        if (!current()) return;
        setStatus(remoteStatus);
        if (remoteStatus?.updated_at && remoteStatus.updated_at === cached.updated_at) {
          if (failedWriteRef.current === cached) scheduleSnapshotWrite(cached);
          return;
        }
      } else if (canViewDismissed) {
        // Only the server-only tab needs extra metadata on a full download.
        void getAddressBookStatus().then(next => { if (current()) setStatus(next); }).catch(() => undefined);
      }

      const data = await getCompleteAddressBook(undefined, () => {
        if (!current()) throw new Error('Загрузка адресной книги отменена.');
      });
      if (!current()) return;
      publish(data);
      setStatus(prev => prev ? { ...prev, last_error: data.last_error } : prev);
      // N4: the shard split + encrypt + re-verify of a multi-MiB snapshot must
      // not compete with ongoing input — run it once the screen is idle.
      scheduleSnapshotWrite(data);
      if (syncStatus) setMessage('Адресная книга обновлена из 1С.');
    } catch (cause) {
      if (!current()) return;
      setError(formatApiError(cause, directoryRef.current
        ? 'Не удалось обновить адресную книгу. Показаны предыдущие данные.'
        : 'Не удалось загрузить адресную книгу.'));
    } finally {
      if (requestId === searchRequestRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [canViewDismissed, offlineMode, scheduleSnapshotWrite, userId]);

  useEffect(() => {
    if (allowed && userId > 0) void loadItems();
  }, [allowed, loadItems, userId]);

  // N1/N2: saved codes live in the encrypted per-user cache; they load once per
  // user and are re-read only after explicit mutations.
  useEffect(() => {
    if (!allowed || userId <= 0) return undefined;
    let alive = true;
    void Promise.all([getFavoriteEmployeeCodes(userId), getRecentEmployeeCodes(userId)])
      .then(([favorites, recents]) => {
        if (!alive) return;
        setFavoriteCodes(favorites);
        setRecentCodes(recents);
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [allowed, userId]);

  // Avoid re-normalizing the entire directory on every offline keystroke
  // while the first chunked build is still running.
  useEffect(() => {
    setIndexFailed(false);
    if (!directoryItems.length) {
      setBuiltIndex(null);
      return;
    }
    let cancelled = false;
    void getAddressBookSearchIndex(directoryItems).then((index) => {
      if (!cancelled) setBuiltIndex(index);
    }).catch(() => {
      if (!cancelled) setIndexFailed(true);
    });
    return () => { cancelled = true; };
  }, [directoryItems]);

  // A mode whose saved set became empty falls back to "Все" — its segment is
  // hidden, so the active mode must not stay selected.
  useEffect(() => {
    if (listMode === 'favorites' && favoritesCount === 0) {
      setListMode('all');
      setModeCodes([]);
    } else if (listMode === 'recent' && recentsCount === 0) {
      setListMode('all');
      setModeCodes([]);
    }
  }, [favoritesCount, listMode, recentsCount]);

  // Losing the permission (or a 403) must not leave the dismissed tab active.
  useEffect(() => {
    if (tab === 'dismissed' && !canViewDismissed) setTab('active');
  }, [canViewDismissed, tab]);

  const loadDismissedPage = useCallback(async (q: string, offset: number, append: boolean) => {
    // Server search over ~51 000 dismissed rows is expensive for one letter —
    // the <2 rule must hold for retry/pull-to-refresh too, not just the effect.
    if (q.length === 1) return;
    // A fast response can finish before FlatList commits the new length.
    // Accept only the next offset confirmed for this query, including retries.
    const next = dismissedNext.current;
    if (append && (dismissedAbortRef.current || !next || next.query !== q || next.offset !== offset)) return;
    if (!append) dismissedNext.current = null;
    const requestId = ++dismissedRequestRef.current;
    dismissedAbortRef.current?.abort();
    const controller = new AbortController();
    dismissedAbortRef.current = controller;
    if (append) { setDismissedLoadingMore(true); setDismissedAppendFailed(false); }
    else { setDismissedLoading(true); setDismissedFailed(false); setDismissedAppendFailed(false); }
    try {
      const result = await searchAddressBook({
        q,
        limit: SEARCH_LIMIT,
        offset,
        dismissed: true,
        signal: controller.signal,
      });
      if (requestId !== dismissedRequestRef.current || controller.signal.aborted) return;
      setDismissedItems((prev) => (append ? [...prev, ...result.items] : result.items));
      setDismissedTotal(result.total);
      dismissedNext.current = result.has_more && result.items.length
        ? { query: q, offset: offset + result.items.length }
        : null;
      setDismissedAppendFailed(false);
    } catch (cause) {
      if (controller.signal.aborted || requestId !== dismissedRequestRef.current) return;
      const statusCode = Number((cause as { response?: { status?: unknown } } | null)?.response?.status || 0);
      if (statusCode === 403) {
        // Permission denied on the server side: neutral message, back to the
        // active directory.
        setMessage('Список уволенных недоступен для вашей учётной записи.');
        setTab('active');
        return;
      }
      if (append) setDismissedAppendFailed(true);
      else setDismissedFailed(true);
    } finally {
      // A superseding request has already bumped the id and manages its own
      // flags; a plain abort (tab switch/offline/unmount) leaves this request
      // as the current one, so it still owns the flags.
      if (requestId === dismissedRequestRef.current) {
        dismissedAbortRef.current = null;
        setDismissedLoading(false);
        setDismissedLoadingMore(false);
      }
    }
  }, []);

  // Dismissed tab drives its own remote query on the ~300 ms debounced value.
  // Single-character queries are too expensive over ~51 000 rows — show a hint.
  const dismissedQuery = remoteQuery.trim();
  const dismissedQueryShort = dismissedTab && dismissedQuery.length === 1;
  useEffect(() => {
    dismissedAbortRef.current?.abort();
    if (!dismissedTab || offlineMode || dismissedQueryShort) {
      dismissedNext.current = null;
      return;
    }
    void loadDismissedPage(dismissedQuery, 0, false);
  }, [dismissedTab, dismissedQuery, dismissedQueryShort, offlineMode, loadDismissedPage]);

  const handleDismissedEndReached = useCallback(() => {
    if (!dismissedTab || dismissedLoading || dismissedLoadingMore || dismissedFailed || dismissedAppendFailed) return;
    void loadDismissedPage(remoteQuery.trim(), dismissedItems.length, true);
  }, [
    dismissedTab,
    dismissedLoading,
    dismissedLoadingMore,
    dismissedFailed,
    dismissedAppendFailed,
    dismissedItems.length,
    remoteQuery,
    loadDismissedPage,
  ]);

  const handleTabChange = useCallback((next: 'active' | 'dismissed') => {
    setTab(next);
    // List modes belong to the local snapshot — leaving the active tab drops
    // them; the open card is dismissed too. Search text is kept.
    setListMode('all');
    setModeCodes([]);
    setSelectedKey('');
    setSelectedItem(null);
    setError('');
  }, []);

  // Пока локальный снимок ещё не загружен, ищем на сервере — иначе первый
  // ввод ждал бы полной выгрузки всей адресной книги.
  useEffect(() => {
    remoteAbortRef.current?.abort();
    const requestId = ++remoteSearchRef.current;
    const normalized = remoteQuery.trim();
    if (!normalized || directory || offlineMode || !allowed || dismissedTab) {
      if (directory || !allowed || dismissedTab) setRemoteResult(null);
      setRemoteError('');
      return;
    }
    const controller = new AbortController();
    remoteAbortRef.current = controller;
    setRemoteError('');
    void searchAddressBook({ q: normalized, limit: SEARCH_LIMIT, signal: controller.signal })
      .then((result) => {
        if (requestId === remoteSearchRef.current && !controller.signal.aborted) {
          setRemoteResult({ query: normalized, items: result.items });
        }
      })
      .catch((cause) => {
        if (requestId === remoteSearchRef.current && !controller.signal.aborted) {
          setRemoteError(formatApiError(cause, 'Не удалось выполнить поиск по адресной книге.'));
        }
      });
  }, [allowed, remoteQuery, directory, offlineMode, dismissedTab, remoteRetryTick]);

  useAndroidBackHandler(() => {
    if (selectedItem) {
      setSelectedKey('');
      setSelectedItem(null);
      return true;
    }
    return false;
  });

  const handleSync = useCallback(async () => {
    if (offlineMode || syncInFlight.current) return;
    syncInFlight.current = true;
    const requestId = searchRequestRef.current;
    setSyncing(true);
    setError('');
    setMessage('');
    try {
      const nextStatus = await syncAddressBook();
      if (requestId === searchRequestRef.current) await loadItems('refresh', nextStatus);
    } catch (cause) {
      if (requestId !== searchRequestRef.current) return;
      setError(formatApiError(cause, 'Не удалось обновить адресную книгу из 1С.'));
    } finally {
      syncInFlight.current = false;
      setSyncing(false);
    }
  }, [loadItems, offlineMode]);

  const handleCopy = useCallback(async (value: string) => {
    const text = String(value || '').trim();
    if (!text) return;
    try {
      await Clipboard.setStringAsync(text);
      setMessage(isValidEmailRecipient(text) ? 'E-mail скопирован' : 'Номер скопирован');
      setError('');
    } catch {
      setError(isValidEmailRecipient(text) ? 'Не удалось скопировать e-mail' : 'Не удалось скопировать номер');
    }
  }, []);

  const handleCall = useCallback((telHref: string) => {
    void openExternalUrl(telHref).then((opened) => {
      if (!opened) setError('Не удалось открыть звонок.');
    });
  }, []);

  const handleOpenTelegram = useCallback((digits: string) => {
    void openTelegramChat(digits).then((opened) => {
      if (!opened) setError('Номер не подходит для Telegram');
    });
  }, []);

  const handleOpenMax = useCallback(async (digits: string) => {
    const phone = String(digits || '').trim();
    if (!/^\d{11,15}$/.test(phone)) {
      setError('Номер не подходит для MAX');
      return;
    }
    const formatted = `+${phone}`;
    try {
      await Clipboard.setStringAsync(formatted);
      setMessage('Номер скопирован для MAX');
      Alert.alert(
        'Как найти контакт в MAX',
        `Откройте приложение MAX, нажмите поиск и вставьте скопированный номер: ${formatted}`,
      );
    } catch {
      setError('Не удалось скопировать номер');
    }
  }, []);

  const handleComposeEmail = useCallback((email: string) => {
    const recipient = String(email || '').trim();
    if (!isValidEmailRecipient(recipient)) {
      setError('Некорректный e-mail');
      return;
    }
    openPortalPath(`/mail?folder=inbox&compose_to=${encodeURIComponent(recipient)}`);
  }, []);

  const handleSelectEntry = useCallback((item: AddressBookEntry, entryKey: string) => {
    setSelectedKey(entryKey);
    setSelectedItem(item);
    setMessage('');
    setError('');
    const code = entryCode(item);
    // N5: dismissed cards never touch recents.
    if (code && userId > 0 && !dismissedTab) {
      void pushRecentEmployee(userId, code)
        .then(setRecentCodes)
        .catch(() => undefined);
    }
  }, [dismissedTab, userId]);

  const handleToggleFavorite = useCallback((item: AddressBookEntry) => {
    const code = entryCode(item);
    if (!code || userId <= 0) return;
    void toggleFavoriteEmployee(userId, code)
      .then(({ codes }) => setFavoriteCodes(codes))
      .catch(() => undefined);
  }, [userId]);

  const handleListModeChange = useCallback((nextMode: AddressBookListMode) => {
    setModeCodes(
      nextMode === 'favorites' ? [...favoriteCodes]
        : nextMode === 'recent' ? [...recentCodes]
          : [],
    );
    setListMode(nextMode);
  }, [favoriteCodes, recentCodes]);

  const handleClearRecent = useCallback(() => {
    setListMode('all');
    setModeCodes([]);
    setRecentCodes([]);
    if (userId > 0) void clearRecentEmployees(userId).catch(() => undefined);
  }, [userId]);

  const handleOpenExternalMail = useCallback((email: string) => {
    const recipient = String(email || '').trim();
    if (!isValidEmailRecipient(recipient)) {
      setError('Некорректный e-mail');
      return;
    }
    void openExternalUrl(`mailto:${recipient}`);
  }, []);

  const handleOpenChat = useCallback(async (item: AddressBookEntry, index: number) => {
    const entryKey = getEntryKey(item, index);
    const cacheKey = getAddressBookChatCacheKey(item);
    setChatBusyKey(entryKey);
    setError('');
    try {
      const cached = cacheKey
        ? await readNativeEntitySnapshot<AddressBookChatLink>('address-book-chat-links', userId, cacheKey)
        : null;
      if (cached) {
        openCachedAddressBookChat(cached.data);
        return;
      }
      if (offlineMode) {
        throw new Error('Этот чат ещё не открывался на устройстве. Подключитесь к сети для первого перехода.');
      }
      const link = await openAddressBookChat(item);
      if (cacheKey) {
        await writeNativeEntitySnapshot('address-book-chat-links', userId, cacheKey, link);
      }
    } catch (cause) {
      if (isAddressBookChatNotFound(cause)) {
        setError(getAddressBookChatErrorMessage(
          cause,
          'Сотрудник не найден в HUB-чате. Возможно, у него нет учётной записи.',
        ));
      } else {
        setError(formatApiError(cause, 'Не удалось открыть корпоративный чат.'));
      }
    } finally {
      setChatBusyKey('');
    }
  }, [offlineMode, userId]);

  const handleSearchCommit = useCallback((value: string) => {
    lastInputAtRef.current = Date.now();
    if (!value.trim()) setRemoteResult(null);
    setQuery(value);
  }, []);

  const countLabel = useMemo(
    () => indexing && !dismissedTab ? 'Поиск…'
      : `Найдено ${dismissedTab ? dismissedTotal : (listMode !== 'all' || query.trim() ? items.length : total)}`,
    [dismissedTab, dismissedTotal, indexing, items.length, listMode, query, total],
  );

  const renderAddressBookItem = useCallback(({ item, index }: ListRenderItemInfo<AddressBookEntry>) => {
    const entryKey = getEntryKey(item, index);
    return (
      <AddressBookListRow
        item={item}
        index={index}
        query={query}
        tokens={tokens}
        showChatAction={canUseChat}
        chatBusy={chatBusyKey === entryKey}
        onSelect={handleSelectEntry}
        onCall={handleCall}
        onOpenTelegram={handleOpenTelegram}
        onComposeEmail={handleComposeEmail}
        onOpenChat={handleOpenChat}
        isFavorite={!dismissedTab && favoriteSet.has(entryCode(item))}
        dismissed={dismissedTab}
      />
    );
  }, [
    canUseChat,
    chatBusyKey,
    query,
    favoriteSet,
    dismissedTab,
    handleCall,
    handleComposeEmail,
    handleOpenChat,
    handleOpenTelegram,
    handleSelectEntry,
    tokens,
  ]);

  if (!allowed) {
    return (
      <AccountScreenScaffold title="Адресная книга" tokens={tokens}>
        <AccountSectionCard
          tokens={tokens}
          title="Нет доступа"
          description="Раздел доступен сотрудникам с правом чтения адресной книги."
        >
          {null}
        </AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  const selectedIndex = selectedItem
    ? items.findIndex((item, index) => getEntryKey(item, index) === selectedKey)
    : -1;

  return (
    <AccountScreenScaffold
      title="Адресная книга"
      subtitle={`${countLabel} · Обновлено: ${formatDateTime(
        dismissedTab ? (status?.dismissed_updated_at || status?.updated_at) : directory?.updated_at,
      )}`}
      rightAction={isAdmin ? (
        <Pressable testID="address-book-sync" onPress={() => { void handleSync(); }} disabled={syncing || offlineMode}
          accessibilityRole="button" accessibilityLabel="Обновить из 1С" accessibilityState={{ disabled: syncing || offlineMode, busy: syncing }}
          style={styles.headerAction}>
          {syncing ? <ActivityIndicator color={tokens.accentText} size="small" />
            : <MaterialCommunityIcons name="database-sync-outline" size={22} color={offlineMode ? tokens.textTertiary : tokens.accentText} />}
        </Pressable>
      ) : null}
      tokens={tokens}
      scroll={false}
      contentUnderNav
    >
      <View style={styles.searchControls}>
        {canViewDismissed ? (
          <View style={styles.modesRow} accessibilityLabel="Вкладки адресной книги">
            {([
              { key: 'active', label: 'Сотрудники', testID: 'address-book-tab-active' },
              { key: 'dismissed', label: 'Уволенные', testID: 'address-book-tab-dismissed' },
            ] as const).map((segment) => {
              const active = (tab === 'dismissed') === (segment.key === 'dismissed');
              return (
                <Pressable
                  key={segment.key}
                  testID={segment.testID}
                  onPress={() => handleTabChange(segment.key)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={segment.label}
                  style={[
                    styles.modeSegment,
                    {
                      borderBottomColor: active ? tokens.accentText : tokens.borderSoft,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.modeSegmentLabel,
                      { color: active ? tokens.accentText : tokens.textSecondary },
                    ]}
                  >
                    {segment.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
        <AddressBookSearchField tokens={tokens} onCommit={handleSearchCommit} offline={offlineMode} />
      </View>
      {remoteItems.length > 0 ? (
        <Text style={[styles.updated, { color: tokens.textSecondary }]}>
          {offlineMode ? 'Последние результаты с сервера. Весь справочник без сети недоступен.'
            : loading ? 'Показаны результаты сервера — адресная книга ещё загружается.'
              : 'Показаны результаты сервера. Справочник загружен не полностью.'}
        </Text>
      ) : null}
      {remoteError ? (
        <Pressable
          onPress={() => setRemoteRetryTick((tick) => tick + 1)}
          accessibilityRole="button"
          accessibilityLabel="Повторить поиск"
          testID="address-book-remote-retry"
        >
          <Text accessibilityRole="alert" style={[styles.updated, { color: tokens.error }]}>
            {remoteError} Нажмите, чтобы повторить.
          </Text>
        </Pressable>
      ) : null}
      {showModesRow && !dismissedTab ? (
        <AddressBookModesRow
          mode={listMode}
          favoritesCount={favoritesCount}
          recentsCount={recentsCount}
          tokens={tokens}
          onChange={handleListModeChange}
          onClearRecent={handleClearRecent}
        />
      ) : null}
      <AccountStatusText tokens={tokens} error={error || snapshotError} message={message} />
      {status?.last_error || directory?.last_error ? (
        <Text style={[styles.warning, { color: tokens.warning }]}>
          Последняя синхронизация завершилась ошибкой: {status?.last_error || directory?.last_error}
        </Text>
      ) : null}
      {dismissedTab ? (
        offlineMode ? (
          <Text
            testID="address-book-dismissed-offline"
            style={[styles.empty, { color: tokens.textSecondary }]}
          >
            Список уволенных доступен при подключении к сети
          </Text>
        ) : dismissedQueryShort ? (
          <Text style={[styles.empty, { color: tokens.textSecondary }]}>
            Введите минимум 2 символа
          </Text>
        ) : dismissedFailed ? (
          <View style={styles.emptyList}>
            <Text style={[styles.empty, { color: tokens.textSecondary }]}>
              Не удалось загрузить список уволенных
            </Text>
            <Pressable
              testID="address-book-dismissed-retry"
              onPress={() => { void loadDismissedPage(remoteQuery.trim(), 0, false); }}
              accessibilityRole="button"
              accessibilityLabel="Повторить загрузку списка уволенных"
              style={[styles.retryButton, { borderColor: tokens.borderSoft, backgroundColor: tokens.panelSolid }]}
            >
              <Text style={[styles.retryLabel, { color: tokens.accentText }]}>Повторить</Text>
            </Pressable>
          </View>
        ) : dismissedLoading && dismissedItems.length === 0 ? (
          <AccountLoading tokens={tokens} />
        ) : (
          <FlatList
            initialNumToRender={12}
            maxToRenderPerBatch={10}
            windowSize={7}
            style={styles.list}
            testID="address-book-entry-list"
            data={dismissedItems}
            keyExtractor={(item, index) => getEntryKey(item, index)}
            keyboardShouldPersistTaps="handled"
            onEndReachedThreshold={0.4}
            onEndReached={handleDismissedEndReached}
            refreshing={dismissedLoading}
            onRefresh={() => { void loadDismissedPage(remoteQuery.trim(), 0, false); }}
            contentContainerStyle={[dismissedItems.length === 0 ? styles.emptyList : null, { paddingBottom: listInset + 8 }]}
            ListEmptyComponent={(
              <Text style={[styles.empty, { color: tokens.textSecondary }]}>
                {remoteQuery.trim()
                  ? 'По вашему запросу уволенные сотрудники не найдены.'
                  : 'Список уволенных пуст.'}
              </Text>
            )}
            // A failed append keeps the loaded list and offers retry in the
            // footer; resume from where it stopped instead of page 0.
            ListFooterComponent={dismissedAppendFailed ? (
              <Pressable
                testID="address-book-dismissed-retry"
                onPress={() => { void loadDismissedPage(remoteQuery.trim(), dismissedItems.length, true); }}
                accessibilityRole="button"
                accessibilityLabel="Повторить загрузку списка уволенных"
                style={[styles.retryButton, { borderColor: tokens.borderSoft, backgroundColor: tokens.panelSolid }]}
              >
                <Text style={[styles.retryLabel, { color: tokens.accentText }]}>
                  Не удалось загрузить список уволенных — Повторить
                </Text>
              </Pressable>
            ) : dismissedLoadingMore ? <AccountLoading tokens={tokens} /> : null}
            renderItem={renderAddressBookItem}
          />
        )
      ) : indexing || (loading && items.length === 0) ? (
        <AccountLoading tokens={tokens} />
      ) : (
        <FlatList
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={7}
          style={styles.list}
          testID="address-book-entry-list"
          ListHeaderComponent={favoritesCount && listMode === 'all' && !query.trim() ? (
            <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 8, paddingBottom: 6 }} accessibilityLabel="Избранные сотрудники">
              {favoriteCodes.map(code => {
                const index = liveCodes.get(code);
                if (index == null) return null;
                const person = directoryItems[index];
                const name = person.full_name || 'Сотрудник';
                return (
                  <Pressable key={code} accessibilityRole="button" accessibilityLabel={`Избранное: ${name}`}
                    onPress={() => handleSelectEntry(person, getEntryKey(person, index))}
                    style={{ minHeight: 44, maxWidth: 200, flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 8, borderRadius: 12, backgroundColor: tokens.panelSolid }}>
                    <View style={{ backgroundColor: identityColor(name), width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' }}>
                      <Text style={{ color: '#fff', fontWeight: '800' }}>{getInitials(name)}</Text>
                    </View>
                    <Text numberOfLines={1} style={{ color: tokens.textPrimary, fontSize: 13, flexShrink: 1 }}>{name}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
          data={items}
          keyExtractor={(item, index) => getEntryKey(item, index)}
          keyboardShouldPersistTaps="handled"
          refreshing={refreshing}
          onRefresh={() => { if (!syncInFlight.current) void loadItems('refresh'); }}
          contentContainerStyle={[items.length === 0 ? styles.emptyList : null, { paddingBottom: listInset + 8 }]}
          ListEmptyComponent={(
            <Text style={[styles.empty, { color: tokens.textSecondary }]}>
              {offlineMode && !directory
                ? 'Адресная книга ещё не сохранена на устройстве. Загрузите её при подключении к сети.'
                : listMode === 'favorites'
                ? (query.trim()
                  ? 'Среди избранных по текущему запросу никого не найдено.'
                  : 'В избранном пока никого нет — нажмите ★ у сотрудника.')
                : listMode === 'recent'
                  ? (query.trim()
                    ? 'Среди недавних по текущему запросу никого не найдено.'
                    : 'Недавних пока нет — откройте карточку сотрудника.')
                  : (query.trim()
                    ? 'По вашему запросу сотрудники не найдены.'
                    : 'В адресной книге пока нет записей.')}
            </Text>
          )}
          renderItem={renderAddressBookItem}
        />
      )}
      <AccountSubpage
        visible={Boolean(selectedItem)}
        title={selectedItem?.full_name || 'Сотрудник'}
        tokens={tokens}
        onClose={() => {
          setSelectedKey('');
          setSelectedItem(null);
        }}
      >
        {selectedItem ? (
          <>
            <AccountStatusText tokens={tokens} error={error} message={message} />
            <AddressBookEntryDetail
              item={selectedItem}
              query={query}
              tokens={tokens}
              onCopy={(value) => { void handleCopy(value); }}
              onCall={handleCall}
              onOpenTelegram={handleOpenTelegram}
              onOpenMax={(digits) => { void handleOpenMax(digits); }}
              onComposeEmail={handleComposeEmail}
              onOpenExternalMail={handleOpenExternalMail}
              showChatAction={canUseChat}
              chatBusy={Boolean(chatBusyKey)}
              onOpenChat={() => { void handleOpenChat(selectedItem, selectedIndex < 0 ? 0 : selectedIndex); }}
              isFavorite={!dismissedTab && favoriteSet.has(entryCode(selectedItem))}
              onToggleFavorite={!dismissedTab && entryCode(selectedItem) ? () => handleToggleFavorite(selectedItem) : undefined}
              dismissed={dismissedTab}
            />
            {!dismissedTab ? (
              <NativeDocflowAbsencesSection
                tokens={tokens}
                employee
                employeeCode={entryCode(selectedItem)}
              />
            ) : null}
          </>
        ) : null}
      </AccountSubpage>
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  headerAction: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchControls: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 6 },
  modesRow: {
    flexBasis: 280,
    flexGrow: 1,
    flexShrink: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  modeSegment: {
    flexGrow: 1,
    flexBasis: '28%',
    minHeight: 44,
    borderBottomWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  modeChip: { flexGrow: 1, minHeight: 44, borderRadius: 22, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  modeSegmentLabel: { fontSize: 13, fontWeight: '600', textAlign: 'center' },
  modeClear: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  modeClearLabel: { fontSize: 13 },
  updated: { fontSize: 12, marginBottom: 10 },
  searchBox: { flexBasis: 320, flexGrow: 1, flexShrink: 1 },
  list: { flex: 1 },
  warning: { fontSize: 12, fontWeight: '600', marginBottom: 8 },
  emptyList: { flexGrow: 1, justifyContent: 'center', paddingVertical: 32 },
  empty: { textAlign: 'center', fontSize: 14 },
  retryButton: {
    alignSelf: 'center',
    minHeight: 44,
    minWidth: 120,
    borderWidth: 1,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
    marginTop: 12,
  },
  retryLabel: { fontSize: 14, fontWeight: '600' },
});
