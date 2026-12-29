import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  getGroupsAccessStatus,
  listGroupsAccessGroups,
  type GroupsAccessGroup,
  type GroupsAccessStatus,
} from '../../api/groupsAccessApi';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { NativeGroupsAccessGroupCard } from '../../components/groupsAccess/NativeGroupsAccessCards';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { useWorkspaceTokens } from '../../theme/workspaceTokens';
import { NativeActionSheet } from '../../components/ui/NativeActionSheet';
import { NativeSearchRow } from '../../components/ui/NativeSearchRow';
import { NativeAppliedChip } from '../../components/ui/NativeFilterControls';
import { NativeFilterSheet } from '../../components/ui/NativeFilterSheet';
import { reuseListRows } from '../../utils/reuseListRows';
import { AccountScreenScaffold, AccountSectionCard } from '../account/AccountChrome';

const PAGE_SIZE = 40;

function formatDateTime(value: string): string {
  if (!value) return 'Нет данных';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('ru-RU');
}

export function NativeGroupsAccessScreen() {
  const { hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const emptyListInset = useNativeBottomNavInset();
  const canRead = hasPermission('groups_access.read');
  const [branch, setBranch] = useState('');
  const [infoOpen, setInfoOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [queryDraft, setQueryDraft] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<GroupsAccessStatus | null>(null);
  const [groups, setGroups] = useState<GroupsAccessGroup[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [refreshRevision, setRefreshRevision] = useState(0);
  const requestRef = useRef(0);
  const nextPageRef = useRef<{ page: number; branch: string; query: string } | null>(null);
  const mainAbortRef = useRef<AbortController | null>(null);
  const statusAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const focusedRef = useRef(false);
  const firstFocusRef = useRef(true);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(queryDraft.replace(/\s+/g, ' ').trim().slice(0, 200)), 300);
    return () => clearTimeout(timer);
  }, [queryDraft]);

  useEffect(() => {
    if (!canRead || offlineMode) return;
    statusAbortRef.current?.abort();
    const controller = new AbortController();
    statusAbortRef.current = controller;
    setStatusError('');
    void getGroupsAccessStatus({ signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setStatus(result);
    }).catch((cause) => {
      if (!controller.signal.aborted) setStatusError(formatApiError(cause, 'Не удалось получить состояние снимка AD.'));
    });
    return () => controller.abort();
  }, [canRead, offlineMode, refreshRevision]);

  useEffect(() => {
    nextPageRef.current = null;
    if (!canRead || offlineMode) {
      requestRef.current += 1;
      mainAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
      setLoading(false);
      setRefreshing(false);
      setLoadingMore(false);
      return;
    }
    const requestId = ++requestRef.current;
    mainAbortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    setLoadingMore(false);
    const controller = new AbortController();
    mainAbortRef.current = controller;
    setLoading(true);
    setError('');
    setPage(1);
    void listGroupsAccessGroups({ branch, q: query, page: 1, limit: PAGE_SIZE, signal: controller.signal }).then((result) => {
      if (requestId !== requestRef.current || controller.signal.aborted) return;
      setGroups(current => reuseListRows(current, result.items, group => group.dn));
      setTotal(result.total);
      nextPageRef.current = result.has_more ? { page: 2, branch, query } : null;
    }).catch((cause) => {
      if (requestId === requestRef.current && !controller.signal.aborted) {
        setError(formatApiError(cause, 'Не удалось загрузить список папок и групп.'));
      }
    }).finally(() => {
      if (requestId === requestRef.current && !controller.signal.aborted) {
        setLoading(false);
        setRefreshing(false);
      }
    });
    return () => controller.abort();
  }, [branch, canRead, offlineMode, query, refreshRevision]);

  const branches = useMemo(() => {
    const values = status?.branches || [];
    return [...new Set(values.filter(Boolean))];
  }, [status?.branches]);

  const refresh = useCallback(() => {
    if (offlineMode) return;
    requestRef.current += 1;
    nextPageRef.current = null;
    setRefreshing(true);
    setRefreshRevision((value) => value + 1);
  }, [offlineMode]);

  useFocusEffect(useCallback(() => {
    focusedRef.current = true;
    if (firstFocusRef.current) firstFocusRef.current = false;
    else refresh();
    return () => {
      focusedRef.current = false;
      nextPageRef.current = null;
      requestRef.current += 1;
      mainAbortRef.current?.abort();
      statusAbortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [refresh]));

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') {
        nextPageRef.current = null;
        requestRef.current += 1;
        mainAbortRef.current?.abort();
        statusAbortRef.current?.abort();
        loadMoreAbortRef.current?.abort();
        return;
      }
      if (focusedRef.current) refresh();
    });
    return () => subscription.remove();
  }, [refresh]);

  const loadMore = useCallback(async () => {
    // Multiple end events can arrive before React commits the appended rows.
    const cursor = nextPageRef.current;
    const nextPage = page + 1;
    if (loading || loadingMore || offlineMode || !canRead || cursor?.page !== nextPage ||
        cursor.branch !== branch || cursor.query !== query) return;
    nextPageRef.current = null;
    setLoadingMore(true);
    const baseRequestId = requestRef.current;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    try {
      const result = await listGroupsAccessGroups({ branch, q: query, page: nextPage, limit: PAGE_SIZE, signal: controller.signal });
      if (controller.signal.aborted || baseRequestId !== requestRef.current) return;
      setGroups((current) => {
        const byDn = new Map(current.map((item) => [item.dn, item]));
        result.items.forEach((item) => byDn.set(item.dn, item));
        return [...byDn.values()];
      });
      setTotal(result.total);
      setPage(nextPage);
      nextPageRef.current = result.has_more ? { page: nextPage + 1, branch, query } : null;
    } catch (cause) {
      if (!controller.signal.aborted && baseRequestId === requestRef.current) {
        nextPageRef.current = cursor;
        setError(formatApiError(cause, 'Не удалось загрузить следующую страницу.'));
      }
    } finally {
      if (baseRequestId === requestRef.current) {
        setLoadingMore(false);
      }
    }
  }, [branch, canRead, loading, loadingMore, offlineMode, page, query]);

  if (!canRead) {
    return (
      <AccountScreenScaffold title="Доступ к папкам" tokens={tokens}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Для раздела нужно право groups_access.read.">{null}</AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  const header = (
    <View style={styles.header}>
      {offlineMode ? <Text accessibilityRole="alert" style={[styles.notice, { color: tokens.warning }]}>Автономный режим: снимок AD не сохраняется на устройстве.</Text> : null}
      {error ? <Text accessibilityRole="alert" style={[styles.notice, { color: tokens.error }]}>{error}</Text> : null}
      {statusError ? <Text accessibilityRole="alert" style={[styles.notice, { color: tokens.error }]}>{statusError}</Text> : null}
      {status?.error ? <Text accessibilityRole="alert" style={[styles.notice, { color: tokens.warning }]}>Последняя синхронизация: {status.error}</Text> : null}
      <NativeSearchRow
        tokens={tokens}
        testID="native-groups-access-search"
        value={queryDraft}
        onChangeText={setQueryDraft}
        onClear={() => { setQueryDraft(''); setQuery(''); }}
        editable={!offlineMode}
        placeholder="Папка, путь или группа"
        accessibilityLabel="Поиск папки или группы доступа"
        filter={branches.length ? {
          testID: 'native-groups-access-filters', count: branch ? 1 : 0, onPress: () => setFiltersOpen(true),
        } : undefined}
      />
      {branch ? (
        <View style={styles.appliedRow}>
          <NativeAppliedChip label={`Филиал: ${branch}`} tokens={tokens} onRemove={() => setBranch('')} />
        </View>
      ) : null}
      <View style={styles.results}>
        <Text accessibilityLiveRegion="polite" style={[styles.count, { color: tokens.textSecondary }]}>Найдено: {total}</Text>
        <Text style={[styles.timestamp, { color: tokens.textSecondary }]}>Снимок AD: {formatDateTime(status?.last_sync_at || '')}</Text>
      </View>
      {loading && groups.length === 0 ? <View style={styles.loading}><ActivityIndicator color={tokens.accentText} /></View> : null}
      {!loading && error && groups.length === 0 ? <Pressable testID="native-groups-access-retry" onPress={refresh} disabled={offlineMode} accessibilityRole="button" style={[styles.primaryAction, { backgroundColor: tokens.primary, opacity: offlineMode ? 0.5 : 1 }]}><Text style={styles.primaryActionText}>Повторить</Text></Pressable> : null}
    </View>
  );

  return (
    <AccountScreenScaffold title="Доступ к папкам" tokens={tokens} scroll={false} contentUnderNav rightAction={(
      <Pressable accessibilityRole="button" accessibilityLabel="О данных доступа" onPress={() => setInfoOpen(true)} style={styles.infoButton}>
        <MaterialCommunityIcons name="information-outline" size={23} color={tokens.iconMuted} />
      </Pressable>
    )}>
      {infoOpen ? (
        <NativeActionSheet title="О данных доступа" tokens={tokens} onClose={() => setInfoOpen(false)}>
          <Text style={[styles.description, { color: tokens.textSecondary }]}>
            Здесь можно найти папку и посмотреть права группы. Состав групп, экспорт в Excel и синхронизация недоступны в мобильном приложении.
          </Text>
          <View style={[styles.summary, { borderColor: tokens.borderSoft }]}>
            <View style={styles.summaryCounts}>
              <View style={styles.summaryCell}>
                <Text style={[styles.summaryValue, { color: tokens.textPrimary }]}>{status?.summary.group_count ?? '—'}</Text>
                <Text style={[styles.summaryLabel, { color: tokens.textSecondary }]}>групп</Text>
              </View>
              <View style={styles.summaryCell}>
                <Text style={[styles.summaryValue, { color: tokens.textPrimary }]}>{status?.summary.user_count ?? '—'}</Text>
                <Text style={[styles.summaryLabel, { color: tokens.textSecondary }]}>сотрудников</Text>
              </View>
            </View>
            <View style={[styles.summaryTimestamp, { borderTopColor: tokens.borderSoft }]}>
              <Text style={[styles.summaryLabel, { color: tokens.textSecondary }]}>Обновление снимка AD</Text>
              <Text selectable style={[styles.summaryDate, { color: tokens.textPrimary }]}>{formatDateTime(status?.last_sync_at || '')}</Text>
            </View>
          </View>
        </NativeActionSheet>
      ) : null}
      <FlatList
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={7}
        testID="native-groups-access-groups-list"
        data={groups}
        keyExtractor={(item) => item.dn}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={groups.length ? [styles.list, { paddingBottom: emptyListInset }] : [styles.emptyList, { paddingBottom: emptyListInset }]}
        ListHeaderComponent={header}
        ListEmptyComponent={!loading && !error && !offlineMode ? <Text style={[styles.emptyText, { color: tokens.textSecondary }]}>По выбранным фильтрам ничего не найдено.</Text> : null}
        ListFooterComponent={loadingMore ? <ActivityIndicator style={styles.footer} color={tokens.accentText} /> : null}
        renderItem={({ item }) => <NativeGroupsAccessGroupCard group={item} tokens={tokens} />}
        onEndReached={() => { void loadMore(); }}
        onEndReachedThreshold={0.45}
        refreshing={refreshing}
        onRefresh={refresh}
      />
      <NativeFilterSheet
        visible={filtersOpen}
        title="Фильтр по филиалу"
        tokens={tokens}
        onClose={() => setFiltersOpen(false)}
        onReset={() => setBranch('')}
        sections={[{
          kind: 'options' as const,
          key: 'branch',
          title: 'Филиал',
          selected: branch,
          onSelect: setBranch,
          testIDPrefix: 'native-groups-access-branch',
          options: [{ value: '', label: 'Все филиалы' }, ...branches.map((item) => ({ value: item, label: item }))],
        }]}
      />
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  header: { gap: 9, paddingBottom: 10 },
  notice: { fontSize: 12, lineHeight: 17, fontWeight: '700' },
  infoButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  results: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: 6 },
  timestamp: { fontSize: 12, lineHeight: 17 },
  description: { fontSize: 15, lineHeight: 22 },
  summary: { borderWidth: 1, borderRadius: 16, padding: 12, gap: 12 },
  summaryCounts: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  summaryTimestamp: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12, gap: 4 },
  summaryCell: { flexGrow: 1, flexBasis: 120, minWidth: 0, alignItems: 'center', justifyContent: 'center' },
  summaryValue: { fontSize: 18, lineHeight: 23, fontWeight: '900' },
  summaryDate: { fontSize: 14, lineHeight: 20, fontWeight: '600' },
  summaryLabel: { fontSize: 13, lineHeight: 19 },
  appliedRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  count: { fontSize: 12, fontWeight: '700' },
  loading: { minHeight: 86, alignItems: 'center', justifyContent: 'center' },
  list: { gap: 9, paddingBottom: 8 },
  emptyList: { flexGrow: 1 },
  emptyText: { paddingVertical: 22, textAlign: 'center', fontSize: 13, lineHeight: 19 },
  footer: { paddingVertical: 18 },
  primaryAction: { minHeight: 44, borderRadius: 12, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  primaryActionText: { color: '#fff', fontSize: 13, fontWeight: '800' },
});
