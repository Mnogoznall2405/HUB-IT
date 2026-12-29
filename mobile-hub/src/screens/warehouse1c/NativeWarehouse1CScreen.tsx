import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import { openNativeFile, shareNativeFile } from '../../files/nativeAttachmentDownloads';
import {
  getWarehouse1CBalances,
  getWarehouse1CDismissedWarehouses,
  getWarehouse1CMovementDetail,
  getWarehouse1CMovements,
  type Warehouse1CBalance,
  type Warehouse1CCatalogItem,
  type Warehouse1CDismissedWarehouse,
  type Warehouse1CListMeta,
  type Warehouse1CMovement,
  type Warehouse1CMovementDetail,
  type Warehouse1CMovementFile,
} from '../../api/warehouse1cApi';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { isAdminUser } from '../../navigation/mobileNavItems';
import { NativeWarehouse1CBalancesPanel } from '../../components/warehouse1c/NativeWarehouse1CBalancesPanel';
import { NativeWarehouse1CCatalogPanel } from '../../components/warehouse1c/NativeWarehouse1CCatalogPanel';
import { NativeWarehouse1CDismissedPanel } from '../../components/warehouse1c/NativeWarehouse1CDismissedPanel';
import { NativeWarehouse1CMovementDetailSheet } from '../../components/warehouse1c/NativeWarehouse1CMovementDetailSheet';
import {
  movementPeriodDates,
  NativeWarehouse1CMovementsPanel,
  type Warehouse1cMovementPeriod,
} from '../../components/warehouse1c/NativeWarehouse1CMovementsPanel';
import { NativeWarehouse1CPickerSheet } from '../../components/warehouse1c/NativeWarehouse1CPickerSheet';
import { NativeTabPicker } from '../../components/ui/NativeTabPicker';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens } from '../../theme/workspaceTokens';
import {
  downloadNativeWarehouse1cFile,
  downloadNativeWarehouse1cPreview,
} from '../../warehouse1c/nativeWarehouse1cFiles';
import { AccountScreenScaffold, AccountSectionCard } from '../account/AccountChrome';

const BALANCES_LIMIT = 200;
const MOVEMENTS_LIMIT = 100;

type Warehouse1cTab = 'balances' | 'movements' | 'dismissed' | 'catalog';
type PickerTarget = 'balNom' | 'balWh' | 'movNom' | 'movWh';
type BalanceFilters = {
  nomenclature: Warehouse1CCatalogItem | null;
  warehouse: Warehouse1CCatalogItem | null;
  query: string;
};

const TAB_OPTIONS: { value: Warehouse1cTab; label: string; icon: string }[] = [
  { value: 'balances', label: 'Остатки', icon: 'package-variant' },
  { value: 'movements', label: 'Движения', icon: 'swap-horizontal' },
  { value: 'dismissed', label: 'Уволенные', icon: 'account-off-outline' },
  { value: 'catalog', label: 'Каталог', icon: 'book-open-variant-outline' },
];

function normalizeTab(value: unknown): Warehouse1cTab {
  const tab = String(value || '').trim().toLowerCase();
  return (TAB_OPTIONS.some((option) => option.value === tab) ? tab : 'balances') as Warehouse1cTab;
}

function singleParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? String(value[0] || '') : String(value || '');
}

function prefillItem(refValue: string | string[] | undefined, nameValue: string | string[] | undefined): Warehouse1CCatalogItem | null {
  const ref = singleParam(refValue).trim();
  if (!ref || ref === '00000000-0000-0000-0000-000000000000') return null;
  return { ref: ref.slice(0, 64), code: '', name: singleParam(nameValue).trim().slice(0, 500) };
}

export function NativeWarehouse1CScreen() {
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const { width, fontScale } = useWindowLayout();
  const inlineTab = width / Math.max(1, fontScale) >= 350;
  const canRead = hasPermission('warehouse_1c.read');
  // POST /warehouse-1c/catalog/sync is admin-only on the backend
  // (get_current_admin_user) — same role gate the web page applies.
  const canSyncCatalog = canRead && isAdminUser(user);
  const params = useLocalSearchParams<{
    tab?: string | string[];
    nomenclatureRef?: string | string[];
    nomenclatureName?: string | string[];
    warehouseRef?: string | string[];
    warehouseName?: string | string[];
  }>();

  const initialTab = normalizeTab(singleParam(params.tab));
  const [tab, setTab] = useState<Warehouse1cTab>(initialTab);

  const [balNomenclature, setBalNomenclature] = useState<Warehouse1CCatalogItem | null>(
    () => (initialTab === 'balances' ? prefillItem(params.nomenclatureRef, params.nomenclatureName) : null),
  );
  const [balWarehouse, setBalWarehouse] = useState<Warehouse1CCatalogItem | null>(
    () => (initialTab === 'balances' ? prefillItem(params.warehouseRef, params.warehouseName) : null),
  );
  const [balQueryDraft, setBalQueryDraft] = useState('');
  const [balItems, setBalItems] = useState<Warehouse1CBalance[]>([]);
  const [balMeta, setBalMeta] = useState<Warehouse1CListMeta | null>(null);
  const [balLoading, setBalLoading] = useState(false);
  const [balRefreshing, setBalRefreshing] = useState(false);
  const [balError, setBalError] = useState('');
  const [balSearched, setBalSearched] = useState(false);
  const pendingBalanceRef = useRef<BalanceFilters | null>(null);
  const balGenerationRef = useRef(0);
  const balAbortRef = useRef<AbortController | null>(null);

  const [movNomenclature, setMovNomenclature] = useState<Warehouse1CCatalogItem | null>(
    () => (initialTab === 'movements' ? prefillItem(params.nomenclatureRef, params.nomenclatureName) : null),
  );
  const [movWarehouse, setMovWarehouse] = useState<Warehouse1CCatalogItem | null>(
    () => (initialTab === 'movements' ? prefillItem(params.warehouseRef, params.warehouseName) : null),
  );
  const [movPeriod, setMovPeriod] = useState<Warehouse1cMovementPeriod>('all');
  const [movItems, setMovItems] = useState<Warehouse1CMovement[]>([]);
  const [movMeta, setMovMeta] = useState<Warehouse1CListMeta | null>(null);
  const [movLoading, setMovLoading] = useState(false);
  const [movRefreshing, setMovRefreshing] = useState(false);
  const [movLoadingMore, setMovLoadingMore] = useState(false);
  const [movError, setMovError] = useState('');
  const [movSearched, setMovSearched] = useState(false);
  const movGenerationRef = useRef(0);
  const movAbortRef = useRef<AbortController | null>(null);
  // null = no request pending, '' = first page (including a deep link).
  const pendingCursorRef = useRef<string | null>(movNomenclature?.ref ? '' : null);

  const [disItems, setDisItems] = useState<Warehouse1CDismissedWarehouse[]>([]);
  const [disMeta, setDisMeta] = useState<Warehouse1CListMeta | null>(null);
  const [disLoading, setDisLoading] = useState(false);
  const [disRefreshing, setDisRefreshing] = useState(false);
  const [disError, setDisError] = useState('');
  const pendingDismissedRef = useRef(true);
  const [disExpanded, setDisExpanded] = useState<Set<string>>(new Set());
  const disGenerationRef = useRef(0);
  const disAbortRef = useRef<AbortController | null>(null);

  const [pickerTarget, setPickerTarget] = useState<PickerTarget | null>(null);
  const [detailMovement, setDetailMovement] = useState<Warehouse1CMovement | null>(null);
  const [detailData, setDetailData] = useState<Warehouse1CMovementDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [busyFileKey, setBusyFileKey] = useState('');
  const detailSequenceRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const pendingDetailRef = useRef<Warehouse1CMovement | null>(null);

  const [screen, setScreen] = useState(() => ({
    focused: false,
    active: (AppState.currentState ?? 'active') === 'active',
  }));
  const canLoad = canRead && !offlineMode && screen.focused && screen.active;

  const loadBalances = useCallback((filters: BalanceFilters = {
    nomenclature: balNomenclature, warehouse: balWarehouse, query: balQueryDraft,
  }) => {
    if (!canLoad) {
      setBalRefreshing(false);
      return;
    }
    balGenerationRef.current += 1;
    const requestId = balGenerationRef.current;
    balAbortRef.current?.abort();
    pendingBalanceRef.current = filters;
    const controller = new AbortController();
    balAbortRef.current = controller;
    setBalLoading(true);
    setBalError('');
    setBalSearched(true);
    void getWarehouse1CBalances({
      nomenclatureRef: filters.nomenclature?.ref || '',
      warehouseRef: filters.warehouse?.ref || '',
      query: filters.query,
      limit: BALANCES_LIMIT,
      signal: controller.signal,
    }).then((result) => {
      if (requestId === balGenerationRef.current && !controller.signal.aborted) {
        setBalItems(result.items);
        setBalMeta(result.meta);
      }
    }).catch((cause) => {
      if (requestId === balGenerationRef.current && !controller.signal.aborted) {
        setBalItems([]);
        setBalMeta(null);
        setBalError(formatApiError(cause, 'Не удалось загрузить остатки 1С.'));
      }
    }).finally(() => {
      if (requestId === balGenerationRef.current && !controller.signal.aborted) {
        pendingBalanceRef.current = null;
        balAbortRef.current = null;
        setBalLoading(false);
        setBalRefreshing(false);
      }
    });
  }, [balNomenclature, balQueryDraft, balWarehouse, canLoad]);

  const resetBalances = useCallback(() => {
    // Clearing the fields and loading are one action: the request carries the
    // empty filters explicitly because the state setters land only on the
    // next render — otherwise the list keeps stale filtered rows.
    setBalNomenclature(null);
    setBalWarehouse(null);
    setBalQueryDraft('');
    loadBalances({ nomenclature: null, warehouse: null, query: '' });
  }, [loadBalances]);

  const resetMovements = useCallback(() => {
    movGenerationRef.current += 1;
    movAbortRef.current?.abort();
    movAbortRef.current = null;
    pendingCursorRef.current = null;
    setMovItems([]);
    setMovMeta(null);
    setMovSearched(false);
    setMovError('');
    setMovLoading(false);
    setMovRefreshing(false);
    setMovLoadingMore(false);
  }, []);

  const loadMovements = useCallback((cursor = '') => {
    if (!canLoad || !movNomenclature?.ref) {
      // An early return after pull-to-refresh must still drop the spinner.
      setMovLoading(false);
      setMovRefreshing(false);
      setMovLoadingMore(false);
      return;
    }
    movGenerationRef.current += 1;
    const requestId = movGenerationRef.current;
    movAbortRef.current?.abort();
    pendingCursorRef.current = cursor;
    const controller = new AbortController();
    movAbortRef.current = controller;
    if (cursor) setMovLoadingMore(true);
    else setMovLoading(true);
    setMovError('');
    setMovSearched(true);
    const { dateFrom, dateTo } = movementPeriodDates(movPeriod);
    void getWarehouse1CMovements({
      nomenclatureRef: movNomenclature.ref,
      warehouseRef: movWarehouse?.ref || '',
      dateFrom,
      dateTo,
      limit: MOVEMENTS_LIMIT,
      cursor,
      signal: controller.signal,
    }).then((result) => {
      if (requestId === movGenerationRef.current && !controller.signal.aborted) {
        setMovItems((current) => (cursor ? [...current, ...result.items] : result.items));
        setMovMeta(result.meta);
      }
    }).catch((cause) => {
      if (requestId === movGenerationRef.current && !controller.signal.aborted) {
        if (!cursor) setMovItems([]);
        setMovMeta(null);
        setMovError(formatApiError(cause, 'Не удалось загрузить движения 1С.'));
      }
    }).finally(() => {
      if (requestId === movGenerationRef.current && !controller.signal.aborted) {
        pendingCursorRef.current = null;
        movAbortRef.current = null;
        setMovLoading(false);
        setMovRefreshing(false);
        setMovLoadingMore(false);
      }
    });
  }, [canLoad, movNomenclature?.ref, movPeriod, movWarehouse?.ref]);

  const loadDismissed = useCallback(() => {
    if (!canLoad) {
      setDisRefreshing(false);
      return;
    }
    disGenerationRef.current += 1;
    const requestId = disGenerationRef.current;
    disAbortRef.current?.abort();
    pendingDismissedRef.current = true;
    const controller = new AbortController();
    disAbortRef.current = controller;
    setDisLoading(true);
    setDisError('');
    void getWarehouse1CDismissedWarehouses({ signal: controller.signal }).then((result) => {
      if (requestId === disGenerationRef.current && !controller.signal.aborted) {
        setDisItems(result.items);
        setDisMeta(result.meta);
      }
    }).catch((cause) => {
      if (requestId === disGenerationRef.current && !controller.signal.aborted) {
        setDisItems([]);
        setDisMeta(null);
        setDisError(formatApiError(cause, 'Не удалось загрузить склады уволенных сотрудников.'));
      }
    }).finally(() => {
      if (requestId === disGenerationRef.current && !controller.signal.aborted) {
        pendingDismissedRef.current = false;
        disAbortRef.current = null;
        setDisLoading(false);
        setDisRefreshing(false);
      }
    });
  }, [canLoad]);

  // Cancellation releases the controller but keeps the submitted request.
  // Completed requests (including empty results and errors) are not replayed.
  useEffect(() => {
    if (!canLoad) return;
    if (tab === 'dismissed' && pendingDismissedRef.current && !disAbortRef.current) {
      loadDismissed();
    } else if (tab === 'movements' && pendingCursorRef.current !== null && !movAbortRef.current) {
      loadMovements(pendingCursorRef.current);
    } else if (tab === 'balances' && !balAbortRef.current) {
      if (pendingBalanceRef.current) loadBalances(pendingBalanceRef.current);
      else if (!balSearched && balNomenclature && initialTab === 'balances') loadBalances();
    }
  }, [balNomenclature, balSearched, canLoad, initialTab, loadBalances, loadDismissed, loadMovements, screen, tab]);

  const cancelRequests = useCallback(() => {
    balGenerationRef.current += 1;
    balAbortRef.current?.abort();
    balAbortRef.current = null;
    movGenerationRef.current += 1;
    movAbortRef.current?.abort();
    movAbortRef.current = null;
    disGenerationRef.current += 1;
    disAbortRef.current?.abort();
    disAbortRef.current = null;
    detailSequenceRef.current += 1;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    setBalLoading(false);
    setBalRefreshing(false);
    setMovLoading(false);
    setMovRefreshing(false);
    setMovLoadingMore(false);
    setDisLoading(false);
    setDisRefreshing(false);
    setDetailLoading(false);
    setBusyFileKey('');
  }, []);

  const openMovementsForBalance = useCallback((item: Warehouse1CBalance) => {
    resetMovements();
    setMovNomenclature({ ref: item.nomenclatureRef, code: item.nomenclatureCode, name: item.nomenclatureName });
    setMovWarehouse(item.warehouseRef ? { ref: item.warehouseRef, code: '', name: item.warehouseName } : null);
    pendingCursorRef.current = '';
    setTab('movements');
  }, [resetMovements]);

  const openMovementDetail = useCallback((movement: Warehouse1CMovement) => {
    if (!canLoad || !movement.canOpenDetail || !movement.registrarRef) return;
    pendingDetailRef.current = movement;
    detailSequenceRef.current += 1;
    const sequence = detailSequenceRef.current;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    setDetailMovement(movement);
    setDetailData(null);
    setDetailError('');
    setBusyFileKey('');
    setDetailLoading(true);
    void getWarehouse1CMovementDetail(movement.registrarRef, { signal: controller.signal }).then((detail) => {
      if (detailSequenceRef.current !== sequence || controller.signal.aborted) return;
      setDetailData(detail);
    }).catch((cause) => {
      if (detailSequenceRef.current !== sequence || controller.signal.aborted) return;
      setDetailError(formatApiError(cause, 'Не удалось загрузить карточку документа.'));
    }).finally(() => {
      if (detailSequenceRef.current !== sequence || controller.signal.aborted) return;
      pendingDetailRef.current = null;
      detailAbortRef.current = null;
      setDetailLoading(false);
    });
  }, [canLoad]);

  const closeMovementDetail = useCallback(() => {
    detailSequenceRef.current += 1;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    pendingDetailRef.current = null;
    setDetailMovement(null);
    setDetailData(null);
    setDetailLoading(false);
    setDetailError('');
    setBusyFileKey('');
  }, []);

  useEffect(() => {
    if (canLoad && pendingDetailRef.current && !detailAbortRef.current) {
      openMovementDetail(pendingDetailRef.current);
    }
  }, [canLoad, openMovementDetail, screen]);

  const downloadFile = useCallback(async (registrarRef: string, file: Warehouse1CMovementFile) => {
    const fileKey = file.ref || file.name;
    if (!fileKey || busyFileKey) return;
    setBusyFileKey(fileKey);
    try {
      const downloaded = await downloadNativeWarehouse1cFile(registrarRef, file);
      await shareNativeFile(downloaded, file.name || 'file.bin', file.contentType);
    } catch (cause) {
      setDetailError(formatApiError(cause, 'Не удалось скачать файл из 1С.'));
    } finally {
      setBusyFileKey('');
    }
  }, [busyFileKey]);

  const previewFile = useCallback(async (registrarRef: string, file: Warehouse1CMovementFile) => {
    const fileKey = file.ref || file.name;
    if (!fileKey || busyFileKey) return;
    setBusyFileKey(fileKey);
    try {
      const downloaded = await downloadNativeWarehouse1cPreview(registrarRef, file);
      await openNativeFile(downloaded, 'application/pdf');
    } catch (cause) {
      setDetailError(formatApiError(cause, 'Не удалось открыть файл из 1С.'));
    } finally {
      setBusyFileKey('');
    }
  }, [busyFileKey]);

  useFocusEffect(useCallback(() => {
    setScreen((current) => ({ ...current, focused: true }));
    return () => {
      setScreen((current) => ({ ...current, focused: false }));
      cancelRequests();
    };
  }, [cancelRequests]));

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (stateValue) => {
      setScreen((current) => ({ ...current, active: stateValue === 'active' }));
      if (stateValue !== 'active') {
        cancelRequests();
      }
    });
    return () => subscription.remove();
  }, [cancelRequests]);

  useEffect(() => {
    if (canRead && !offlineMode) return;
    cancelRequests();
    if (canRead) return;
    closeMovementDetail();
    setBalItems([]);
    setBalMeta(null);
    setBalSearched(false);
    setMovItems([]);
    setMovMeta(null);
    setMovSearched(false);
    if (pendingCursorRef.current) pendingCursorRef.current = '';
    setDisItems([]);
    setDisMeta(null);
    pendingDismissedRef.current = true;
  }, [canRead, cancelRequests, closeMovementDetail, offlineMode]);

  if (!canRead) {
    return (
      <AccountScreenScaffold title="Склад 1С" tokens={tokens}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Для раздела нужно право warehouse_1c.read.">{null}</AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  const pickerKind = pickerTarget === 'balWh' || pickerTarget === 'movWh' ? 'warehouses' : 'nomenclature';
  const onPickerSelect = (item: Warehouse1CCatalogItem) => {
    if (pickerTarget === 'balNom') setBalNomenclature(item);
    else if (pickerTarget === 'balWh') setBalWarehouse(item);
    else if (pickerTarget === 'movNom') {
      if (item.ref !== movNomenclature?.ref) resetMovements();
      setMovNomenclature(item);
    } else if (pickerTarget === 'movWh') {
      if (item.ref !== movWarehouse?.ref) resetMovements();
      setMovWarehouse(item);
    }
    setPickerTarget(null);
  };

  const tabPicker = (
    <NativeTabPicker
      options={TAB_OPTIONS}
      selected={tab}
      onSelect={(value) => setTab(value as Warehouse1cTab)}
      tokens={tokens}
      testIDPrefix="native-warehouse-1c-tab"
      title="Раздел склада 1С"
      style={inlineTab ? { width: Math.min(width * 0.53, 280 * Math.max(1, fontScale)) } : undefined}
    />
  );
  return (
    <AccountScreenScaffold
      title="Склад 1С"
      tokens={tokens}
      scroll={false}
      contentUnderNav={tab !== 'balances'}
      rightAction={inlineTab ? tabPicker : undefined}
    >
      {inlineTab ? null : <View style={styles.tabs}>{tabPicker}</View>}
      {tab === 'balances' ? (
        <NativeWarehouse1CBalancesPanel
          tokens={tokens}
          offline={offlineMode}
          nomenclature={balNomenclature}
          warehouse={balWarehouse}
          onPickNomenclature={() => setPickerTarget('balNom')}
          onPickWarehouse={() => setPickerTarget('balWh')}
          onClearNomenclature={() => setBalNomenclature(null)}
          onClearWarehouse={() => setBalWarehouse(null)}
          queryDraft={balQueryDraft}
          onQueryDraft={setBalQueryDraft}
          searched={balSearched}
          loading={balLoading}
          refreshing={balRefreshing}
          error={balError}
          items={balItems}
          meta={balMeta}
          onSearch={() => loadBalances()}
          onRefresh={() => { setBalRefreshing(true); loadBalances(); }}
          onResetFilters={resetBalances}
          onOpenMovements={openMovementsForBalance}
        />
      ) : null}
      {tab === 'movements' ? (
        <NativeWarehouse1CMovementsPanel
          tokens={tokens}
          offline={offlineMode}
          nomenclature={movNomenclature}
          warehouse={movWarehouse}
          period={movPeriod}
          onPickNomenclature={() => setPickerTarget('movNom')}
          onPickWarehouse={() => setPickerTarget('movWh')}
          onClearNomenclature={() => { resetMovements(); setMovNomenclature(null); }}
          onClearWarehouse={() => { resetMovements(); setMovWarehouse(null); }}
          onSelectPeriod={(period) => {
            if (period !== movPeriod) resetMovements();
            setMovPeriod(period);
          }}
          searched={movSearched}
          loading={movLoading}
          refreshing={movRefreshing}
          loadingMore={movLoadingMore}
          error={movError}
          items={movItems}
          meta={movMeta}
          onSearch={() => loadMovements()}
          onRefresh={() => { setMovRefreshing(true); loadMovements(); }}
          onLoadMore={() => { if (movMeta?.nextCursor) loadMovements(movMeta.nextCursor); }}
          onOpenDetail={openMovementDetail}
        />
      ) : null}
      {tab === 'dismissed' ? (
        <NativeWarehouse1CDismissedPanel
          tokens={tokens}
          offline={offlineMode}
          loading={disLoading}
          refreshing={disRefreshing}
          error={disError}
          items={disItems}
          meta={disMeta}
          expandedRefs={disExpanded}
          onToggle={(key) => setDisExpanded((current) => {
            const next = new Set(current);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
          })}
          onRefresh={() => { setDisRefreshing(true); loadDismissed(); }}
        />
      ) : null}
      {tab === 'catalog' ? (
        <NativeWarehouse1CCatalogPanel
          tokens={tokens}
          canRead={canRead}
          canSync={canSyncCatalog}
          offline={offlineMode}
          active={tab === 'catalog'}
        />
      ) : null}

      <NativeWarehouse1CPickerSheet
        visible={pickerTarget !== null}
        kind={pickerKind}
        tokens={tokens}
        onClose={() => setPickerTarget(null)}
        onSelect={onPickerSelect}
      />
      <NativeWarehouse1CMovementDetailSheet
        visible={detailMovement !== null}
        movement={detailMovement}
        detail={detailData}
        loading={detailLoading}
        error={detailError}
        busyFileKey={busyFileKey}
        onClose={closeMovementDetail}
        onDownloadFile={downloadFile}
        onPreviewFile={previewFile}
        tokens={tokens}
      />
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  tabs: { paddingBottom: 10 },
});
