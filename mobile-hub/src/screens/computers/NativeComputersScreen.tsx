import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { ListRenderItemInfo } from 'react-native';
import {
  getComputersSummary,
  searchComputers,
  type ComputerRecord,
  type ComputerScope,
  type ComputerStatus,
  type ComputersSummary,
} from '../../api/computersApi';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { NativeComputerCard } from '../../components/computers/NativeComputerCard';
import {
  COMPUTER_STATUS_OPTIONS,
  isComputerAccessDenied,
  mergeComputerPage,
} from '../../computers/nativeComputersModel';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { heading, type FluentTokens, useWorkspaceTokens } from '../../theme/workspaceTokens';
import { NativeFilterButton } from '../../components/ui/NativeFilterControls';
import { NativeFilterSheet } from '../../components/ui/NativeFilterSheet';
import { NativeTabPicker } from '../../components/ui/NativeTabPicker';
import { AccountScreenScaffold, AccountSectionCard } from '../account/AccountChrome';

const PAGE_SIZE = 50;
const AUTO_REFRESH_MS = 60_000;

const STATUS_ICONS: Record<string, string> = {
  all: 'format-list-bulleted',
  online: 'check-circle-outline',
  stale: 'clock-alert-outline',
  offline: 'cloud-off-outline',
  unknown: 'help-circle-outline',
};

function firstParam(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value || '').trim().slice(0, 200);
}

export function NativeComputersScreen() {
  const params = useLocalSearchParams<{ q?: string | string[] }>();
  const initialQuery = firstParam(params.q);
  const { user, hasPermission } = useAuth();
  const key = `${user?.id}:${hasPermission('computers.read')}:${hasPermission('computers.read_all')}:${initialQuery}`;
  return <ComputersContent key={key} initialQuery={initialQuery} />;
}

function ComputerSearch({ query, onSearch, offline, tokens }: {
  query: string;
  onSearch: (value: string) => void;
  offline: boolean;
  tokens: FluentTokens;
}) {
  const [draft, setDraft] = useState(query);
  const term = draft.trim().slice(0, 200);
  useEffect(() => {
    if (term === query) return;
    const timer = setTimeout(() => onSearch(term), 450);
    return () => clearTimeout(timer);
  }, [term, query, onSearch]);

  return (
    <View style={[styles.searchBox, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}>
      <MaterialCommunityIcons name="magnify" size={21} color={tokens.iconMuted} />
      <TextInput
        testID="native-computers-search"
        value={draft}
        onChangeText={setDraft}
        editable={!offline}
        autoCorrect={false}
        placeholder="Имя, IP, MAC или сотрудник"
        placeholderTextColor={tokens.textTertiary}
        accessibilityLabel="Поиск компьютеров"
        returnKeyType="search"
        onSubmitEditing={() => onSearch(term)}
        style={[styles.searchInput, { color: tokens.textPrimary }]}
      />
      {draft ? (
        <Pressable onPress={() => { setDraft(''); onSearch(''); }} accessibilityRole="button" accessibilityLabel="Очистить поиск" style={styles.iconButton}>
          <MaterialCommunityIcons name="close" size={19} color={tokens.iconMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

function ComputersContent({ initialQuery }: { initialQuery: string }) {
  const { hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const emptyListInset = useNativeBottomNavInset();
  const canRead = hasPermission('computers.read');
  const canReadAll = hasPermission('computers.read_all');
  const [items, setItems] = useState<ComputerRecord[]>([]);
  const [summary, setSummary] = useState<ComputersSummary | null>(null);
  const [query, setQuery] = useState(initialQuery);
  const [scope, setScope] = useState<ComputerScope>('selected');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [status, setStatus] = useState<'' | ComputerStatus>('');
  const [changedOnly, setChangedOnly] = useState(false);
  const [hideVm172, setHideVm172] = useState(true);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [summaryError, setSummaryError] = useState('');
  const filters = useMemo(() => ({ scope, q: query, status, changedOnly, hideVm172 }),
    [scope, query, status, changedOnly, hideVm172]);
  const loadedFilters = useRef<typeof filters | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const focusedRef = useRef(false);
  const activeRef = useRef(AppState.currentState === 'active');
  const itemCountRef = useRef(0);
  itemCountRef.current = items.length;

  const clearResults = useCallback(() => {
    setItems([]);
    setTotal(0);
    setHasMore(false);
    setSummary(null);
    setSummaryError('');
    loadedFilters.current = null;
  }, []);

  const finishLoading = useCallback(() => {
    busyRef.current = false;
    setLoading(false);
    setRefreshing(false);
    setLoadingMore(false);
  }, []);

  const load = useCallback(async ({ reset = true, refresh = false, silent = false } = {}) => {
    if (!canRead || offlineMode) {
      abortRef.current?.abort();
      finishLoading();
      return;
    }
    if (busyRef.current && !reset) return;
    const sameFilters = loadedFilters.current === filters;
    // Pagination shares the current query's signal so it can proceed while
    // statistics are pending. A new query cancels both requests.
    if (reset) {
      abortRef.current?.abort();
      abortRef.current = new AbortController();
      if (!sameFilters) clearResults();
    }
    const signal = abortRef.current?.signal;
    if (!signal || signal.aborted || (!reset && !sameFilters)) return;
    const denyAccess = () => {
      // Invalidate both requests before a late response can repopulate the screen.
      abortRef.current?.abort();
      clearResults();
      finishLoading();
      setError('Нет доступа к компьютерам выбранной базы.');
    };
    busyRef.current = true;
    const offset = reset ? 0 : itemCountRef.current;
    if (refresh) setRefreshing(true);
    else if (!silent && reset) setLoading(true);
    else if (!reset) setLoadingMore(true);
    if (!silent) setError('');
    if (reset) {
      setSummaryError('');
      void getComputersSummary({ ...filters, signal }).then((result) => {
        if (!signal.aborted) setSummary(result);
      }, (cause) => {
        if (signal.aborted) return;
        if (isComputerAccessDenied(cause)) return denyAccess();
        setSummary(null);
        setSummaryError(formatApiError(cause, 'Сводка компьютеров недоступна.'));
      });
    }
    const refreshCount = reset && sameFilters && !refresh ? itemCountRef.current : 0;
    try {
      const limit = Math.min(500, Math.max(PAGE_SIZE, refreshCount));
      let page = await searchComputers({ ...filters, signal, limit, offset });
      while (!signal.aborted && page.has_more && page.items.length < refreshCount) {
        const next = await searchComputers({ ...filters, signal, limit: Math.min(500, refreshCount - page.items.length), offset: page.items.length });
        if (!next.items.length) break;
        page = { ...next, items: [...page.items, ...next.items] };
      }
      if (signal.aborted) return;
      loadedFilters.current = filters;
      setItems((current) => (reset ? page.items : mergeComputerPage(current, page.items)));
      setTotal(page.total);
      setHasMore(page.has_more && page.items.length > 0);
      setError('');
    } catch (cause) {
      if (signal.aborted) return;
      if (isComputerAccessDenied(cause)) return denyAccess();
      setError(formatApiError(cause, 'Не удалось загрузить список компьютеров.'));
    } finally {
      if (!signal.aborted) finishLoading();
    }
  }, [canRead, clearResults, filters, finishLoading, offlineMode]);

  useEffect(() => {
    return () => {
      busyRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!canRead) {
      setLoading(false);
      return;
    }
    void load({ reset: true });
  }, [canRead, load]);

  useFocusEffect(useCallback(() => {
    focusedRef.current = true;
    const timer = setInterval(() => {
      if (!focusedRef.current || !activeRef.current || busyRef.current || offlineMode) return;
      void load({ reset: true, silent: true });
    }, AUTO_REFRESH_MS);
    return () => {
      focusedRef.current = false;
      clearInterval(timer);
    };
  }, [load, offlineMode]));

  useEffect(() => {
    activeRef.current = AppState.currentState === 'active';
    const subscription = AppState.addEventListener('change', (nextState) => {
      const wasActive = activeRef.current;
      activeRef.current = nextState === 'active';
      if (wasActive || !activeRef.current || !focusedRef.current || busyRef.current || offlineMode) return;
      void load({ reset: true, silent: true });
    });
    return () => subscription.remove();
  }, [load, offlineMode]);

  const openDetail = useCallback((computer: ComputerRecord) => {
    if (!computer.mac_address) {
      setError('Карточка недоступна: у компьютера не указан MAC-адрес.');
      return;
    }
    router.push({
      pathname: '/(shell)/computers/[macAddress]',
      params: { macAddress: computer.mac_address, scope, q: computer.hostname },
    } as never);
  }, [scope]);

  const refreshList = useCallback(() => {
    void load({ reset: true, refresh: true });
  }, [load]);

  const loadNextPage = useCallback(() => {
    if (hasMore && !busyRef.current) void load({ reset: false });
  }, [hasMore, load]);

  const renderComputer = useCallback(({ item }: ListRenderItemInfo<ComputerRecord>) => (
    <NativeComputerCard computer={item} tokens={tokens} onPress={openDetail} />
  ), [openDetail, tokens]);

  const summaryCards = useMemo(() => [
    { label: 'Всего', value: summary?.total || 0, color: tokens.accentText },
    { label: 'В сети', value: summary?.statuses.online || 0, color: tokens.success },
    { label: 'Давно', value: summary?.statuses.stale || 0, color: tokens.warning },
    { label: 'Не в сети', value: summary?.statuses.offline || 0, color: tokens.error },
  ], [summary, tokens]);

  if (!canRead) {
    return (
      <AccountScreenScaffold title="Компьютеры" tokens={tokens}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Для раздела нужно право computers.read.">{null}</AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  const header = (
    <View style={styles.headerContent}>
      {offlineMode ? <Text accessibilityRole="alert" style={[styles.notice, { color: tokens.warning }]}>Автономный режим: уже загруженный список остаётся на экране, обновление недоступно.</Text> : null}
      {error ? <Text accessibilityRole="alert" style={[styles.notice, { color: tokens.error }]}>{error}</Text> : null}
      {summary ? (
        <View style={[styles.totals, { backgroundColor: tokens.panelSolid }]}>
          {summaryCards.map(card => (
            <View key={card.label} style={styles.metric} accessible accessibilityLabel={`${card.label}: ${card.value}`}>
              <Text style={[heading, { color: card.color, fontSize: 21 }]}>{card.value}</Text>
              <Text style={{ color: tokens.textSecondary, textAlign: 'center', fontSize: 13 }}>{card.label}</Text>
            </View>
          ))}
        </View>
      ) : summaryError && !error ? (
        <Text accessibilityRole="alert" style={[styles.notice, { color: tokens.warning }]}>{summaryError}</Text>
      ) : null}
      <ComputerSearch query={query} onSearch={setQuery} offline={offlineMode} tokens={tokens} />
      <NativeTabPicker
        options={COMPUTER_STATUS_OPTIONS.map((option) => ({
          value: option.id || 'all',
          label: option.label,
          icon: STATUS_ICONS[option.id || 'all'],
        }))}
        selected={status || 'all'}
        onSelect={(value) => setStatus(value === 'all' ? '' : value as ComputerStatus)}
        tokens={tokens}
        testIDPrefix="native-computers-status"
        title="Статус компьютера"
      />
      <View>
        <NativeFilterButton
          testID="native-computers-filters"
          count={[scope === 'all', changedOnly, hideVm172].filter(Boolean).length}
          tokens={tokens}
          onPress={() => setFiltersOpen(true)}
        />
      </View>
      <View style={styles.countRow}>
        <Text accessibilityLiveRegion="polite" style={[styles.count, { color: tokens.textSecondary }]}>Найдено: {total}</Text>
        <Pressable
          onPress={refreshList}
          disabled={offlineMode || loading}
          accessibilityRole="button"
          accessibilityLabel="Обновить список"
          accessibilityState={{ disabled: offlineMode || loading }}
          style={styles.iconButton}
        >
          <MaterialCommunityIcons name="refresh" size={20} color={tokens.accentText} />
        </Pressable>
      </View>
      {loading && items.length === 0 ? <View style={styles.loading}><ActivityIndicator color={tokens.accentText} /><Text style={[styles.emptyText, { color: tokens.textSecondary }]}>Загружаем компьютеры…</Text></View> : null}
      {!loading && error && items.length === 0 ? (
        <Pressable testID="native-computers-retry" onPress={() => { void load({ reset: true }); }} disabled={offlineMode} accessibilityRole="button" style={[styles.retry, { backgroundColor: tokens.primary, opacity: offlineMode ? 0.5 : 1 }]}>
          <Text style={styles.retryText}>Повторить</Text>
        </Pressable>
      ) : null}
    </View>
  );

  return (
    <AccountScreenScaffold
      title="Компьютеры"
      tokens={tokens}
      scroll={false}
      contentUnderNav
    >
      <FlatList
        initialNumToRender={4}
        maxToRenderPerBatch={3}
        windowSize={5}
        testID="native-computers-list"
        data={items}
        keyExtractor={(item) => item.mac_address || item.hostname}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={items.length ? [styles.list, { paddingBottom: emptyListInset }] : [styles.emptyList, { paddingBottom: emptyListInset }]}
        ListHeaderComponent={header}
        ListEmptyComponent={!loading && !error ? <Text style={[styles.emptyText, { color: tokens.textSecondary }]}>{query ? 'По запросу ничего не найдено.' : 'В выбранной базе пока нет данных от агентов.'}</Text> : null}
        renderItem={renderComputer}
        refreshing={refreshing}
        onRefresh={refreshList}
        onEndReached={loadNextPage}
        onEndReachedThreshold={0.35}
        ListFooterComponent={loadingMore ? <ActivityIndicator color={tokens.accentText} style={styles.footerLoader} /> : null}
      />
      <NativeFilterSheet
        visible={filtersOpen}
        title="Фильтры компьютеров"
        tokens={tokens}
        onClose={() => setFiltersOpen(false)}
        onReset={() => { setScope('selected'); setChangedOnly(false); setHideVm172(true); }}
        sections={[
          ...(canReadAll ? [{
            kind: 'options' as const,
            key: 'scope',
            title: 'База',
            selected: scope,
            onSelect: (value: string) => setScope(value as ComputerScope),
            testIDPrefix: 'native-computers-scope',
            options: [
              { value: 'selected', label: 'Моя база' },
              { value: 'all', label: 'Все базы' },
            ],
          }] : []),
          {
            kind: 'toggles' as const,
            key: 'flags',
            title: 'Список',
            items: [
              { key: 'changed', label: 'С изменениями', value: changedOnly, onToggle: () => setChangedOnly((value) => !value), testID: 'native-computers-filter-changed' },
              { key: 'vm172', label: 'Скрыть ПК только с IP 172.16–31.*', value: hideVm172, onToggle: () => setHideVm172((value) => !value), testID: 'native-computers-filter-vm172' },
            ],
          },
        ]}
      />
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  iconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  headerContent: { gap: 9, paddingBottom: 10 },
  totals: { flexDirection: 'row', flexWrap: 'wrap', borderRadius: 19, paddingVertical: 12, rowGap: 10 },
  metric: { flexBasis: '25%', flexGrow: 1, alignItems: 'center', paddingHorizontal: 3, gap: 3 },
  notice: { fontSize: 12, lineHeight: 17, fontWeight: '700' },
  searchBox: { minHeight: 48, borderRadius: 13, borderWidth: 1, paddingLeft: 12, flexDirection: 'row', alignItems: 'center', gap: 8 },
  searchInput: { flex: 1, minHeight: 46, fontSize: 15 },

  countRow: { minHeight: 38, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  count: { fontSize: 12, fontWeight: '700' },
  loading: { minHeight: 120, alignItems: 'center', justifyContent: 'center', gap: 9 },
  retry: { alignSelf: 'flex-start', minHeight: 42, borderRadius: 12, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center' },
  retryText: { color: '#fff', fontSize: 13, fontWeight: '800' },
  list: { gap: 9, paddingBottom: 8 },
  emptyList: { flexGrow: 1 },
  emptyText: { textAlign: 'center', fontSize: 14, lineHeight: 20 },
  footerLoader: { paddingVertical: 18 },
});
