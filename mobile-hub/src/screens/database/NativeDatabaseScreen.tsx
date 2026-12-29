import { SlidingTabs } from '../../components/ui/SlidingTabs';
import { WriteOffSuccess } from '../../components/database/InventoryFeedback';
import { NativeSearchRow } from '../../components/ui/NativeSearchRow';
import { NativeModal as Modal } from '../../components/ui/NativeModal';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import axios from 'axios';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref, type SetStateAction } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  type ListRenderItemInfo,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  getCurrentDatabase,
  consumeConsumableStock,
  deleteConsumable,
  getConsumableById,
  listCompatiblePrinterModels,
  listRecentEquipmentCards,
  listRecentEquipmentActs,
  listAvailableDatabases,
  listConsumables,
  listEquipment,
  getEquipment,
  getEquipmentByInvNos,
  EquipmentWorkValidationError,
  recordEquipmentWork,
  searchEquipment,
  searchEquipmentActs,
  switchDatabase,
  touchRecentEquipmentAct,
  touchRecentEquipmentCard,
  updateConsumableQuantity,
  type ConsumableRecord,
  type CurrentDatabase,
  type EquipmentAct,
  type EquipmentBatch,
  type EquipmentRecord,
  type RecentEquipmentCard,
  type RecentEquipmentAct,
  type TransferResult,
} from '../../api/databaseApi';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { getSessionGeneration } from '../../auth/tokenStore';
import {
  readNativeCollectionSnapshot,
  readNativeEntitySnapshot,
  readNativeSnapshot,
  writeNativeCollectionSnapshot,
  writeNativeEntitySnapshot,
  writeNativeSnapshot,
} from '../../cache/nativeSnapshotCache';
import {
  findNativeEquipmentCatalogItem,
  readNativeEquipmentCatalogSnapshot,
  type NativeEquipmentCatalogSnapshot,
} from '../../cache/nativeEquipmentCatalogSnapshot';
import { chatKeyboardAvoidingProps } from '../../chat/chatKeyboard';
import { NativeEquipmentActCard } from '../../components/database/NativeEquipmentActCard';
import { NativeDatabaseActUploadModal } from '../../components/database/NativeDatabaseActUploadModal';
import { NativeDatabaseCreateModal } from '../../components/database/NativeDatabaseCreateModal';
import { NativeDatabaseQrScannerModal } from '../../components/database/NativeDatabaseQrScannerModal';
import { NativeDatabasePickerSheet } from '../../components/database/NativeDatabasePickerSheet';
import { NativeScanBatchPanel } from '../../components/database/NativeScanBatchPanel';
import { NativeConsumablePairPanel } from '../../components/database/NativeConsumablePairPanel';
import { NativeConsumableRow } from '../../components/database/NativeConsumableRow';
import {
  NativeEquipmentActions,
  type NativeEquipmentActionKind,
  type NativeEquipmentTransferContext,
} from '../../components/database/NativeEquipmentActions';
import { NativeEquipmentRow } from '../../components/database/NativeEquipmentRow';
import { openNativeFile } from '../../files/nativeAttachmentDownloads';
import { downloadEquipmentAct } from '../../database/nativeDatabaseFiles';
import { nativeEquipmentDestination } from '../../database/nativeDatabaseFeature';
import { buildNativeConsumableQrPrintHtml, CONSUMABLE_QR_BATCH_LIMIT, type ConsumableQrPrintFormat } from '../../database/nativeConsumableQrPrint';
import {
  detectPrinterSupply, equipmentTitle, filterConsumables, isPrinterLikeEquipment, parseInventoryQrPayload,
  PRINTER_SUPPLY_LABELS, type DatabaseViewMode, type InventoryQrPayload, type PrinterSupplyType,
} from '../../database/nativeDatabaseModel';
import { useNativeScanBatch } from '../../database/useNativeScanBatch';
import { rotateLocalPhoto } from '../../database/photoRotate';
import { logChatDevice } from '../../diagnostics/chatDeviceLog';
import { NativeFilePermissionError, pickNativeAttachment } from '../../files/nativeFilePicker';
import {
  clearCameraLaunch,
  readScanCaptureMode,
  saveCameraLaunch,
  takeCameraLaunch,
  writeScanCaptureMode,
} from '../../database/scanPhotoPrefs';
import * as ImagePicker from 'expo-image-picker';
import * as Print from 'expo-print';
import { useNativeScanPhotoSession, type ScanPhotoTarget } from '../../database/useNativeScanPhotoSession';
import type { CameraView } from 'expo-camera';
import { NativeToastHost, showNativeToast } from '../../components/nativeToast';
import {
  filterNativeActs,
  filterNativeEquipment,
  searchOfflineEquipment,
  findSavedEquipmentResult,
  readSavedEquipmentList,
  matchesEquipmentDetail,
  matchesEquipmentRecord,
  mergeNativeEquipmentRecord,
  nativeDatabaseListSignature,
  nativeEquipmentSnapshotKey,
  updateNativeEquipmentDetailSnapshot,
  type NativeDatabaseBootstrapSnapshot,
  type NativeEquipmentDetailSnapshot,
  type NativeDatabaseListSnapshot,
} from '../../database/nativeDatabaseSnapshot';
import { offlineEquipmentRecord } from '../../database/offlineEquipmentRecord';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import { reuseListRows } from '../../utils/reuseListRows';
import { AccountScreenScaffold, AccountSectionCard } from '../account/AccountChrome';
import { ScanPhotoSessionPanel } from './ScanPhotoSessionPanel';

type PairScanState = {
  active: boolean;
  consumable: ConsumableRecord | null;
  mfu: EquipmentRecord | null;
  busy: boolean;
  databaseId: string;
};

const EMPTY_PAIR_SCAN: PairScanState = { active: false, consumable: null, mfu: null, busy: false, databaseId: '' };

const PRINTER_SUPPLY_TYPES = Object.keys(PRINTER_SUPPLY_LABELS) as PrinterSupplyType[];

const SEARCH_DEBOUNCE_MS = 500;
const actKey = (act: EquipmentAct) => `a:${act.doc_no}`;
const SEARCH_LIMIT = 50;
const MFU_MODEL_LOOKUPS = 8;
const MFU_MODEL_LOOKUP_LIMIT = 8;
const MFU_SUGGESTED_LIMIT = 12;
const MFU_SEARCH_LIMIT = 20;

// QR write-off of a cartridge needs a concrete MFU unit, not just a model:
// identical models can sit in different branches, so dedupe by inv_no/id and
// surface units stored where the consumable lives first.
function mfuKey(item: EquipmentRecord): string {
  const invNo = String(item.inv_no || '').trim();
  return invNo ? `inv:${invNo}` : `id:${item.id}`;
}

function dedupeMfu(rows: EquipmentRecord[]): EquipmentRecord[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = mfuKey(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function sortMfuByStorage(rows: EquipmentRecord[], branch?: string, location?: string): EquipmentRecord[] {
  const wantBranch = String(branch || '').trim().toLowerCase();
  const wantLocation = String(location || '').trim().toLowerCase();
  return rows
    .map((row, index) => {
      const sameBranch = Boolean(wantBranch) && (row.branch_name || '').trim().toLowerCase() === wantBranch;
      const sameLocation = Boolean(wantLocation) && (row.location_name || '').trim().toLowerCase() === wantLocation;
      const rank = sameBranch && sameLocation ? 0 : sameBranch || sameLocation ? 1 : 2;
      return { row, index, rank };
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ row }) => row);
}

function mfuSubtitle(item: EquipmentRecord): string {
  return [
    item.inv_no ? `инв. ${item.inv_no}` : '',
    [item.branch_name, item.location_name].filter(Boolean).join(' · '),
    item.employee_name,
  ].filter(Boolean).join(' · ');
}

function first(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value || '').trim();
}

function useDebouncedCommit(value: string, onCommit: (value: string) => void, immediate = false) {
  useEffect(() => {
    if (immediate) {
      onCommit(value);
      return;
    }
    const timer = setTimeout(() => onCommit(value), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value, onCommit, immediate]);
}

function useDebouncedValue(value: string): string {
  const [debounced, setDebounced] = useState(value);
  useDebouncedCommit(value, setDebounced);
  return debounced;
}

function DatabaseSearchHeader({ initialQuery, onCommit, replaceRef, mode, offline, tokens, scanAction, children }: {
  initialQuery: string;
  offline: boolean;
  onCommit: (query: string) => void;
  replaceRef: Ref<(query: string) => void>;
  mode: DatabaseViewMode;
  tokens: FluentTokens;
  scanAction: ReactNode;
  children: (emptyQuery: boolean) => ReactNode;
}) {
  const [query, setQuery] = useState(initialQuery);
  const trimmed = query.trim();
  useDebouncedCommit(trimmed, onCommit, offline);
  useImperativeHandle(replaceRef, () => setQuery, []);

  // Only the visibility of recent cards depends on the draft, not its text.
  const emptyQuery = !trimmed;
  const controls = useMemo(() => children(emptyQuery), [children, emptyQuery]);
  return (
    <>
      <View style={styles.searchRow}>
        <View style={styles.searchBox}>
          <NativeSearchRow
            tokens={tokens}
            onClear={() => setQuery('')}
            testID="native-database-search"
            value={query}
            onChangeText={setQuery}
            editable
            placeholder={mode === 'acts' ? 'Номер акта или сотрудник' : mode === 'consumables' ? 'Модель, P/N, размещение' : 'Инв. №, S/N, модель, сотрудник'}
            accessibilityLabel={mode === 'acts' ? 'Поиск актов' : mode === 'consumables' ? 'Фильтр расходников' : 'Поиск оборудования'}
          />
        </View>
        {scanAction}
      </View>
      {controls}
    </>
  );
}

type TransferChangeQueue = {
  userId: number;
  databaseId: string;
  refreshInvNos: Set<string>;
  dirtyInvNos: Set<string>;
  invalidatedTabs: Set<'acts' | 'history'>;
};

function normalizedInvKey(value: unknown): string {
  return String(value || '').trim().toLocaleUpperCase('ru-RU');
}

function equipmentRowsEqual(a: EquipmentRecord, b: EquipmentRecord): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as Array<keyof EquipmentRecord>);
  for (const key of keys) {
    if (key === 'raw') continue;
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function NativeDatabaseScreen() {
  const { user, hasPermission } = useAuth();
  return <DatabaseContent key={`${user?.id}:${hasPermission('database.read')}`} />;
}

function DatabaseContent() {
  const { width, fontScale, height: windowHeight } = useWindowDimensions();
  const stackModeTabs = (width - 32) / Math.max(fontScale, 1) < 300;
  const params = useLocalSearchParams<{
    q?: string | string[];
    mode?: string | string[];
    consumable?: string | string[];
    databaseId?: string | string[];
    scan?: string | string[];
    pairMfu?: string | string[];
  }>();
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const emptyListInset = useNativeBottomNavInset();
  const accentColor = tokens.scheme === 'dark' ? tokens.primaryLight : tokens.primary;
  const allowed = hasPermission('database.read');
  const canWrite = hasPermission('database.write');
  const canDelete = hasPermission('database.delete');
  // Как в вебе: удаление карточек оборудования — отдельное право database.delete_equipment.
  const canDeleteEquipment = hasPermission('database.delete_equipment');
  const canDeleteEquipmentHistory = hasPermission('database.delete_equipment_history');
  const routeQuery = first(params.q);
  const [debouncedQuery, setDebouncedQuery] = useState(routeQuery);
  const replaceDraftRef = useRef<((query: string) => void) | null>(null);
  const replaceSearch = useCallback((next: string) => {
    replaceDraftRef.current?.(next);
    setDebouncedQuery(next);
  }, []);
  useEffect(() => { replaceSearch(routeQuery); }, [replaceSearch, routeQuery]);
  const initialMode = first(params.mode);
  const [mode, setMode] = useState<DatabaseViewMode>(initialMode === 'acts' || initialMode === 'consumables' ? initialMode : 'equipment');
  const [databases, setDatabases] = useState<Awaited<ReturnType<typeof listAvailableDatabases>>>([]);
  const [currentDatabase, setCurrentDatabase] = useState<CurrentDatabase | null>(null);
  const [equipment, setEquipment] = useState<EquipmentRecord[]>([]);
  const [consumables, setConsumables] = useState<ConsumableRecord[]>([]);
  const [acts, setActs] = useState<EquipmentAct[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMoreEquipment, setHasMoreEquipment] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [bootstrapReady, setBootstrapReady] = useState(false);
  const [switchingDatabase, setSwitchingDatabase] = useState('');
  const [databasePickerOpen, setDatabasePickerOpen] = useState(false);
  const [busyAct, setBusyAct] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [quantityItem, setQuantityItem] = useState<ConsumableRecord | null>(null);
  const [quantityDraft, setQuantityDraft] = useState('');
  const [quantityBusy, setQuantityBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteItem, setDeleteItem] = useState<ConsumableRecord | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [recentCards, setRecentCards] = useState<RecentEquipmentCard[]>([]);
  const [recentActs, setRecentActs] = useState<RecentEquipmentAct[]>([]);
  const [selectedInvNos, setSelectedInvNos] = useState<Set<string>>(() => new Set());
  const [uploadActOpen, setUploadActOpen] = useState(false);
  const [qrScannerOpen, setQrScannerOpen] = useState(false);
  const [scanCard, setScanCard] = useState<ConsumableRecord | null>(null);
  const [scanCardBusy, setScanCardBusy] = useState(false);
  const [receipt, setReceipt] = useState<{
    detail: string; itemId: number; databaseId?: string; qty: number | null | undefined;
  } | null>(null);
  const [receiptHidden, setReceiptHidden] = useState(false);
  const scanBody = useRef<ScrollView>(null);
  const [scanCardPrinters, setScanCardPrinters] = useState<string[] | null>(null);
  const [scanCardMfu, setScanCardMfu] = useState<EquipmentRecord | null>(null);
  const [supplyType, setSupplyType] = useState<PrinterSupplyType | null>(null);
  const [editingSupplyType, setEditingSupplyType] = useState(false);
  const [consumeError, setConsumeError] = useState<{ message: string; retryId?: string } | null>(null);
  const consumeInFlight = useRef(false);
  const retryId = consumeError?.retryId;
  const selectionLocked = scanCardBusy || Boolean(retryId);
  const requiresMfu = supplyType !== null;
  const consumeDisabled = scanCardBusy || offlineMode || !scanCard || (scanCard.qty <= 0 && !retryId)
    || (requiresMfu && !scanCardMfu);
  const [scanCardMfuSuggested, setScanCardMfuSuggested] = useState<EquipmentRecord[]>([]);
  const [scanCardMfuQuery, setScanCardMfuQuery] = useState('');
  const [scanCardMfuResults, setScanCardMfuResults] = useState<EquipmentRecord[] | 'error' | null>(null);
  const [mfuSearchAttempt, setMfuSearchAttempt] = useState(0);
  const mfuQuery = scanCardMfuQuery.trim();
  const debouncedMfuQuery = useDebouncedValue(mfuQuery);
  const choosingMfu = Boolean(scanCard && canWrite && requiresMfu && !offlineMode && !scanCardMfu);
  const [scanCardDbId, setScanCardDbId] = useState('');
  const otherDatabase = scanCardDbId && scanCardDbId !== currentDatabase?.id
    ? databases.find(item => item.id === scanCardDbId)?.name || scanCardDbId : '';
  const closeScanCard = () => {
    if (scanCardBusy || consumeInFlight.current) return;
    setScanCard(null);
    setScanCardDbId('');
  };
  useEffect(() => {
    setReceipt(null);
  }, [currentDatabase?.id, mode, user?.id]);
  useEffect(() => {
    if (qrScannerOpen || scanCard || quantityItem || deleteItem) setReceipt(null);
  }, [qrScannerOpen, scanCard, quantityItem, deleteItem]);
  // A missing qty_new must never turn a completed write into a retry.
  useEffect(() => {
    if (!receipt || receipt.qty !== undefined) return;
    let active = true;
    void getConsumableById(receipt.itemId, receipt.databaseId).catch(() => null).then(item => {
      if (!active) return;
      const qty = item?.qty ?? null;
      setReceipt(current => current === receipt ? { ...current, qty } : current);
      if (qty !== null && receipt.databaseId === currentDatabase?.id) {
        setConsumables(rows => rows.map(row => row.id === receipt.itemId ? { ...row, qty } : row));
      }
    });
    return () => { active = false; };
  }, [receipt, currentDatabase?.id]);
  const [selectedConsumableIds, setSelectedConsumableIds] = useState<Set<number>>(() => new Set());
  const [consumableSelectionOpen, setConsumableSelectionOpen] = useState(false);
  const [qrPrintBusy, setQrPrintBusy] = useState(false);
  const qrPrintBusyRef = useRef(false);
  const canPrintQrRef = useRef(false);
  // Пара «расходник ↔ МФУ»: сканер в этом режиме собирает оба QR в любом
  // порядке и открывает карточку расходника уже с выбранной МФУ.
  const [pairScan, setPairScan] = useState<PairScanState>(EMPTY_PAIR_SCAN);
  // Зеркало состояния пары: запрос по QR длится дольше кадра, и за это время
  // режим могут отменить — актуальное значение читаем из ref, не из замыкания.
  const pairScanRef = useRef<PairScanState>(pairScan);
  const pendingPair = useRef(new Set<'consumable' | 'mfu'>());
  const setPairScanTracked = useCallback((next: SetStateAction<PairScanState>) => {
    // Replacing a pair invalidates both lookups; a slot update keeps its partner alive.
    if (typeof next !== 'function') pendingPair.current = new Set();
    pairScanRef.current = typeof next === 'function' ? next(pairScanRef.current) : next;
    setPairScan(pairScanRef.current);
  }, []);
  const [pairScanExpanded, setPairScanExpanded] = useState(true);
  const [scanBatchExpanded, setScanBatchExpanded] = useState(true);
  const [scanBatchOpen, setScanBatchOpen] = useState(false);
  const [scanDupHighlight, setScanDupHighlight] = useState('');
  const scanDupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [quantityDatabaseId, setQuantityDatabaseId] = useState('');
  const requestRef = useRef(0);
  const listRequestRef = useRef<number | null>(null);
  const listFocusLoadedRef = useRef(false);
  const equipmentPageRef = useRef(1);
  const equipmentRowsRef = useRef<EquipmentRecord[]>([]);
  const totalRef = useRef(0);
  const busyActRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const qrScopeRef = useRef({ userId: 0, databaseId: '' });
  const databaseSwitchGenerationRef = useRef(0);
  const viewScopeRef = useRef({ userId: 0, databaseId: '', mode: 'equipment' as DatabaseViewMode, query: '' });
  const bulkChangesRef = useRef<TransferChangeQueue | null>(null);
  const scanChangesRef = useRef<TransferChangeQueue | null>(null);
  const reconcileSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; reconcileSeqRef.current += 1; };
  }, []);
  useEffect(() => {
    qrScopeRef.current = { userId: Number(user?.id || 0), databaseId: currentDatabase?.id || '' };
  }, [user?.id, currentDatabase?.id]);
  // Re-evaluated every render so a revoked database.read or a database switch
  // that started mid-build still vetoes the print dialog before it opens.
  canPrintQrRef.current = allowed && !switchingDatabase;
  const contentQuery = mode === 'consumables' ? '' : debouncedQuery;
  useEffect(() => {
    viewScopeRef.current = {
      userId: Number(user?.id || 0),
      databaseId: currentDatabase?.id || '',
      mode,
      query: contentQuery,
    };
  }, [user?.id, currentDatabase?.id, mode, contentQuery]);
  useEffect(() => {
    equipmentRowsRef.current = equipment;
    totalRef.current = total;
  }, [equipment, total]);
  const visibleConsumables = useMemo(
    () => filterConsumables(consumables, debouncedQuery),
    [consumables, debouncedQuery],
  );
  const selectedConsumables = useMemo(
    () => visibleConsumables.filter((item) => selectedConsumableIds.has(item.id)),
    [selectedConsumableIds, visibleConsumables],
  );
  // A new user, database or tab must never inherit the previous owner's picks.
  useEffect(() => {
    setSelectedConsumableIds(new Set());
    setConsumableSelectionOpen(false);
  }, [user?.id, currentDatabase?.id, mode]);
  useEffect(() => {
    setSelectedConsumableIds((current) => {
      if (!current.size) return current;
      const visibleIds = new Set(visibleConsumables.map((item) => item.id));
      const next = new Set([...current].filter((id) => visibleIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [visibleConsumables]);
  const selectedEquipment = useMemo(
    () => equipment.filter((item) => selectedInvNos.has(item.inv_no)),
    [equipment, selectedInvNos],
  );
  const [selectionRequested, setSelectionRequested] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const selectionMode = selectionRequested || selectedEquipment.length > 0;

  useEffect(() => {
    setSelectedInvNos(new Set());
    setSelectionRequested(false);
  }, [currentDatabase?.id, mode]);

  useEffect(() => {
    const visible = new Set(equipment.map((item) => item.inv_no));
    setSelectedInvNos((current) => {
      const next = new Set([...current].filter((invNo) => visible.has(invNo)));
      return next.size === current.size ? current : next;
    });
  }, [equipment]);

  const bootstrap = useCallback(async (currentRequest: () => boolean) => {
    if (!allowed) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    const userId = Number(user?.id || 0);
    let cached = false;
    if (userId) {
      const snapshot = await readNativeSnapshot<NativeDatabaseBootstrapSnapshot>('database-bootstrap', userId);
      if (!currentRequest()) return;
      if (snapshot) {
        cached = true;
        setDatabases(snapshot.data.databases);
        setCurrentDatabase(snapshot.data.currentDatabase);
        setBootstrapReady(true);
        setLoading(false);
      }
    }
    if (offlineMode) {
      if (!cached) setError('Нет подключения и сохранённых данных инвентаря.');
      setLoading(false);
      return;
    }
    try {
      const [available, current] = await Promise.all([
        listAvailableDatabases(),
        getCurrentDatabase(),
      ]);
      if (!currentRequest()) return;
      setDatabases(available);
      setCurrentDatabase(current);
      setBootstrapReady(true);
      if (userId) {
        void writeNativeSnapshot<NativeDatabaseBootstrapSnapshot>('database-bootstrap', userId, {
          databases: available,
          currentDatabase: current,
        });
      }
    } catch (cause) {
      if (!currentRequest()) return;
      if (!cached) setError(formatApiError(cause, 'Не удалось загрузить доступные базы данных.'));
      else setNotice('Показаны сохранённые данные. Обновить список баз не удалось.');
    } finally {
      if (currentRequest()) setLoading(false);
    }
  }, [allowed, offlineMode, user?.id]);

  useEffect(() => {
    let active = true;
    const generation = databaseSwitchGenerationRef.current;
    void bootstrap(() => active && generation === databaseSwitchGenerationRef.current);
    return () => { active = false; };
  }, [bootstrap]);

  useEffect(() => {
    if (!currentDatabase?.id || offlineMode) return;
    let active = true;
    void Promise.all([
      listRecentEquipmentCards(8, currentDatabase.id),
      listRecentEquipmentActs(8, currentDatabase.id),
    ]).then(([cards, actItems]) => {
      if (!active) return;
      setRecentCards(cards);
      setRecentActs(actItems);
    }).catch(() => {
      if (!active) return;
      setRecentCards([]);
      setRecentActs([]);
    });
    return () => { active = false; };
  }, [currentDatabase?.id, offlineMode]);

  // Reuse the complete catalog only during one focused visit. Returning from
  // a detail card must revalidate the manifest and pick up patched rows.
  const openCatalog = useRef<NativeEquipmentCatalogSnapshot | null>(null);
  useFocusEffect(useCallback(() => () => {
    openCatalog.current = null;
    requestRef.current += 1;
  }, [allowed, offlineMode, mode, user?.id, currentDatabase?.id]));

  const loadContent = useCallback(async (refresh = false, append = false, reuseCatalog = false) => {
    if (!allowed || !bootstrapReady || !currentDatabase?.id) return;
    // FlatList can fire twice before React commits loadingMore, even during a new search.
    if (append && (offlineMode || listRequestRef.current === requestRef.current)) return;
    const requestId = ++requestRef.current;
    listRequestRef.current = requestId;
    if (refresh) setRefreshing(true);
    else if (append) setLoadingMore(true);
    else setLoading(true);
    setError('');
    setNotice('');
    const userId = Number(user?.id || 0);
    const signature = nativeDatabaseListSignature(currentDatabase.id, mode, contentQuery);
    const current = () => requestId === requestRef.current;
    let cached = false;
    if (!append && offlineMode && mode === 'equipment' && userId) {
      const catalog = reuseCatalog && openCatalog.current
        ? openCatalog.current
        : (await readNativeEquipmentCatalogSnapshot(userId, currentDatabase.id).catch(() => null))?.data;
      if (!current()) return;
      openCatalog.current = catalog ?? null;
      if (catalog) {
        const rows = await searchOfflineEquipment(catalog.equipment, contentQuery, current);
        if (!current()) return;
        cached = true;
        setEquipment(rows);
        setConsumables([]);
        setActs([]);
        setTotal(contentQuery ? rows.length : catalog.total);
        equipmentPageRef.current = 1;
        setHasMoreEquipment(false);
      }
    }
    if (!cached && !append && userId) {
      let snapshot = await readNativeCollectionSnapshot<NativeDatabaseListSnapshot>(
        'database-inbox',
        userId,
        signature,
      );
      let fallback = false;
      if (!current()) return;
      if (!snapshot && offlineMode && contentQuery) {
        snapshot = await readNativeCollectionSnapshot<NativeDatabaseListSnapshot>(
          'database-inbox',
          userId,
          nativeDatabaseListSignature(currentDatabase.id, mode, ''),
        );
        fallback = Boolean(snapshot);
      }
      if (requestId !== requestRef.current) return;
      if (snapshot) {
        cached = true;
        const cachedEquipment = fallback
          ? filterNativeEquipment(snapshot.data.equipment, contentQuery)
          : snapshot.data.equipment;
        const cachedActs = fallback
          ? filterNativeActs(snapshot.data.acts, contentQuery)
          : snapshot.data.acts;
        setEquipment(mode === 'equipment' ? cachedEquipment : []);
        setConsumables(mode === 'consumables' ? snapshot.data.consumables : []);
        setActs(previous => mode === 'acts' ? reuseListRows(previous, cachedActs, actKey) : []);
        setTotal(fallback
          ? (mode === 'equipment' ? cachedEquipment.length : mode === 'acts' ? cachedActs.length : snapshot.data.consumables.length)
          : snapshot.data.total);
        equipmentPageRef.current = snapshot.data.page || 1;
        setHasMoreEquipment(false);
        setLoading(false);
      }
    }
    if (offlineMode) {
      if (requestId === requestRef.current) {
        listRequestRef.current = null;
        if (!cached) setError('Нет подключения и сохранённых данных для этого раздела.');
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
      return;
    }
    try {
      if (mode === 'equipment') {
        const targetPage = append ? equipmentPageRef.current + 1 : 1;
        const result = debouncedQuery.length >= 2
          ? await searchEquipment(debouncedQuery, targetPage, SEARCH_LIMIT, currentDatabase.id)
          : await listEquipment(targetPage, SEARCH_LIMIT, currentDatabase.id);
        if (requestId !== requestRef.current) return;
        setEquipment((current) => {
          if (!append) return result.equipment;
          const seen = new Set(current.map(item => item.inv_no));
          const next = [...current];
          for (const item of result.equipment) {
            if (seen.has(item.inv_no)) continue;
            seen.add(item.inv_no);
            next.push(item);
          }
          return next;
        });
        equipmentPageRef.current = result.page;
        setHasMoreEquipment(result.page < result.pages);
        setConsumables([]);
        setActs([]);
        setTotal(result.total);
        if (!append && userId) {
          void writeNativeCollectionSnapshot<NativeDatabaseListSnapshot>('database-inbox', userId, signature, {
            signature,
            databaseId: currentDatabase.id,
            mode,
            query: contentQuery,
            equipment: result.equipment.map(offlineEquipmentRecord),
            consumables: [],
            acts: [],
            total: result.total,
            page: result.page,
            pages: result.pages,
          });
        }
      } else if (mode === 'consumables') {
        const result = await listConsumables({
          onlyPositiveQty: true,
          limit: 1000,
          databaseId: currentDatabase.id,
        });
        if (requestId !== requestRef.current) return;
        setConsumables(result.consumables);
        setHasMoreEquipment(false);
        setEquipment([]);
        setActs([]);
        setTotal(result.total);
        if (result.truncated) setNotice('Показаны первые 1000 позиций с положительным остатком. Уточните фильтр.');
        if (userId) {
          void writeNativeCollectionSnapshot<NativeDatabaseListSnapshot>('database-inbox', userId, signature, {
            signature,
            databaseId: currentDatabase.id,
            mode,
            query: '',
            equipment: [],
            consumables: result.consumables,
            acts: [],
            total: result.total,
            page: 1,
            pages: 1,
            truncated: result.truncated,
          });
        }
      } else {
        const result = await searchEquipmentActs(debouncedQuery, SEARCH_LIMIT, currentDatabase.id);
        if (requestId !== requestRef.current) return;
        setActs(previous => reuseListRows(previous, result.acts, actKey));
        setHasMoreEquipment(false);
        setEquipment([]);
        setConsumables([]);
        setTotal(result.total);
        if (result.truncated) setNotice('Показаны первые 50 актов. Уточните запрос.');
        if (userId) {
          void writeNativeCollectionSnapshot<NativeDatabaseListSnapshot>('database-inbox', userId, signature, {
            signature,
            databaseId: currentDatabase.id,
            mode,
            query: contentQuery,
            equipment: [],
            consumables: [],
            acts: result.acts,
            total: result.total,
            page: 1,
            pages: 1,
            truncated: result.truncated,
          });
        }
      }
    } catch (cause) {
      if (requestId === requestRef.current) {
        if (cached) setNotice('Показаны сохранённые данные. Обновить их не удалось.');
        else {
          setError(formatApiError(cause, mode === 'acts' ? 'Не удалось загрузить акты.' : mode === 'consumables' ? 'Не удалось загрузить расходники.' : 'Не удалось найти оборудование.'));
          // A failed filter/mode switch must not keep the previous scope's
          // rows and offset — onEndReached would otherwise append the new
          // scope's page 2 onto a stale list.
          if (!append) {
            setEquipment([]);
            setConsumables([]);
            setActs([]);
            setTotal(0);
            equipmentPageRef.current = 1;
            setHasMoreEquipment(false);
          }
        }
      }
    } finally {
      if (requestId === requestRef.current) {
        listRequestRef.current = null;
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    }
  }, [allowed, bootstrapReady, contentQuery, currentDatabase?.id, mode, offlineMode, user?.id]);

  // Focus-scoped: mount loads the section; returning from a pushed card/edit
  // screen refreshes silently (refresh flag keeps the list visible).
  useFocusEffect(useCallback(() => {
    const returning = listFocusLoadedRef.current;
    listFocusLoadedRef.current = true;
    void loadContent(returning, false, true);
  }, [loadContent]));

  const changeDatabase = useCallback(async (databaseId: string) => {
    if (!databaseId || databaseId === currentDatabase?.id || currentDatabase?.locked || switchingDatabase) return false;
    databaseSwitchGenerationRef.current += 1;
    setSwitchingDatabase(databaseId);
    setError('');
    try {
      const local = databases.find((database) => database.id === databaseId);
      if (offlineMode && !local) return false;
      const selected = offlineMode && local ? { ...local, locked: false } : await switchDatabase(databaseId);
      // Until the switch succeeds, the old list still owns its pending refresh.
      requestRef.current += 1;
      setCurrentDatabase(selected);
      const userId = Number(user?.id || 0);
      if (userId) {
        const generation = databaseSwitchGenerationRef.current;
        void writeNativeSnapshot<NativeDatabaseBootstrapSnapshot>('database-bootstrap', userId, {
          databases,
          currentDatabase: selected,
        }).then((saved) => {
          if (!saved && offlineMode && mountedRef.current && generation === databaseSwitchGenerationRef.current) {
            setNotice('Не удалось сохранить выбор базы. После перезапуска проверьте выбранную базу.');
          }
        });
      }
      replaceSearch('');
      setEquipment([]);
      equipmentPageRef.current = 1;
      setHasMoreEquipment(false);
      setConsumables([]);
      setActs([]);
      setTotal(0);
      return true;
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось переключить базу данных.'));
      return false;
    } finally {
      setSwitchingDatabase('');
    }
  }, [currentDatabase?.id, currentDatabase?.locked, databases, offlineMode, replaceSearch, switchingDatabase, user?.id]);

  const openEquipment = useCallback((item: EquipmentRecord | string) => {
    const invNo = typeof item === 'string' ? item : item.inv_no;
    const snapshot = typeof item === 'string' ? null : item;
    if (!invNo) return;
    if (snapshot && !offlineMode) void touchRecentEquipmentCard(invNo, snapshot, 'view', currentDatabase?.id).catch(() => undefined);
    router.push(nativeEquipmentDestination(invNo, 'general', currentDatabase?.id) as never);
  }, [currentDatabase?.id, offlineMode]);

  const openConsumableFromQr = useCallback(async (payload: InventoryQrPayload) => {
    setQrScannerOpen(false);
    setError('');
    if (!payload.itemId) {
      setError('QR-код расходника не содержит ID позиции.');
      return;
    }
    if (offlineMode) {
      setError('В автономном режиме карточка расходника недоступна — нужна сеть.');
      return;
    }
    const targetDatabaseId = payload.databaseId || currentDatabase?.id || '';
    setScanCardBusy(true);
    setConsumeError(null);
    setScanCardPrinters(null);
    setScanCardMfu(null);
    setScanCardMfuSuggested([]);
    setScanCardMfuQuery('');
    setScanCardMfuResults(null);
    try {
      const item = await getConsumableById(payload.itemId, targetDatabaseId || undefined);
      if (!item) {
        setError(`Расходник с ID ${payload.itemId} не найден.`);
        return;
      }
      setSupplyType(detectPrinterSupply(item));
      setEditingSupplyType(false);
      setScanCard(item);
      setScanCardDbId(targetDatabaseId);
    } catch (cause) {
      setError(formatApiError(cause, `Не удалось открыть расходник с ID ${payload.itemId}.`));
    } finally {
      setScanCardBusy(false);
    }
  }, [currentDatabase?.id, offlineMode]);

  const deepScan = first(params.scan);
  const deepScanRef = useRef(false);
  useEffect(() => {
    if (deepScan !== '1') {
      deepScanRef.current = false;
      return;
    }
    if (deepScanRef.current || !allowed) return;
    deepScanRef.current = true;
    setQrScannerOpen(true);
    router.setParams({ scan: undefined });
  }, [deepScan, allowed]);

  const deepConsumable = first(params.consumable);
  const deepDatabaseId = first(params.databaseId);
  const deepConsumableRef = useRef('');
  useEffect(() => {
    const signature = `${deepConsumable}|${deepDatabaseId}`;
    if (!deepConsumable || deepConsumableRef.current === signature) return;
    deepConsumableRef.current = signature;
    void openConsumableFromQr({
      kind: 'consumable',
      itemId: Number(deepConsumable),
      inventoryNumber: '',
      databaseId: deepDatabaseId,
    });
  }, [deepConsumable, deepDatabaseId, openConsumableFromQr]);

  // Дип-линк «Списать расходник» из карточки МФУ: открывает сканер в режиме
  // пары с уже выбранной МФУ — остаётся отсканировать QR расходника.
  const deepPairMfu = first(params.pairMfu);
  const deepPairMfuRef = useRef(false);
  useEffect(() => {
    if (!deepPairMfu) {
      deepPairMfuRef.current = false;
      return;
    }
    if (deepPairMfuRef.current || !allowed) return;
    deepPairMfuRef.current = true;
    router.setParams({ pairMfu: undefined });
    if (!canWrite || offlineMode) {
      setError('Списание расходника доступно только онлайн и с правом записи.');
      return;
    }
    const targetDatabaseId = deepDatabaseId || currentDatabase?.id || '';
    setPairScanTracked({ active: true, consumable: null, mfu: null, busy: true, databaseId: targetDatabaseId });
    const pending = pendingPair.current;
    pending.add('mfu');
    setPairScanExpanded(true);
    setQrScannerOpen(true);
    void getEquipment(deepPairMfu, targetDatabaseId || undefined)
      .then((record) => {
        if (!mountedRef.current || pending !== pendingPair.current) return;
        if (!record || !isPrinterLikeEquipment(record)) {
          setPairScanTracked(EMPTY_PAIR_SCAN);
          setQrScannerOpen(false);
          setError(record
            ? `${record.model_name || 'Позиция'} (инв. ${deepPairMfu}) — не МФУ/принтер, списание расходника недоступно.`
            : `МФУ с инв. № ${deepPairMfu} не найдена в этой базе.`);
          return;
        }
        pending.delete('mfu');
        setPairScanTracked(prev => ({ ...prev, mfu: record, busy: pending.size > 0 }));
      })
      .catch((cause) => {
        if (!mountedRef.current || pending !== pendingPair.current) return;
        setPairScanTracked(EMPTY_PAIR_SCAN);
        setQrScannerOpen(false);
        setError(formatApiError(cause, `Не удалось открыть МФУ с инв. № ${deepPairMfu}.`));
      });
  }, [allowed, canWrite, currentDatabase?.id, deepDatabaseId, deepPairMfu, offlineMode, setPairScanTracked]);

  // Reset the MFU picker whenever the scan card closes or a new one opens.
  useEffect(() => {
    if (scanCard) return;
    setConsumeError(null);
    setSupplyType(null);
    setEditingSupplyType(false);
    setScanCardMfu(null);
    setScanCardMfuSuggested([]);
    setScanCardMfuQuery('');
    setScanCardMfuResults(null);
  }, [scanCard]);

  // Compatible printer models -> concrete inventory units the user picks from.
  const cartridgeModel = supplyType === 'cartridge' ? scanCard?.model_name : null;
  useEffect(() => {
    if (!cartridgeModel) {
      setScanCardPrinters(null);
      setScanCardMfuSuggested([]);
      return;
    }
    let cancelled = false;
    void listCompatiblePrinterModels(cartridgeModel, scanCardDbId || undefined)
      .then(models => { if (!cancelled) setScanCardPrinters(models); })
      .catch(() => { if (!cancelled) setScanCardPrinters([]); });
    return () => { cancelled = true; };
  }, [cartridgeModel, scanCardDbId]);

  useEffect(() => {
    if (!choosingMfu || !scanCard || !cartridgeModel || !Array.isArray(scanCardPrinters)) return undefined;
    if (!scanCardPrinters.length) {
      setScanCardMfuSuggested([]);
      return undefined;
    }
    let cancelled = false;
    const dbId = scanCardDbId || currentDatabase?.id;
    void Promise.all(
      scanCardPrinters.slice(0, MFU_MODEL_LOOKUPS).map((model) =>
        searchEquipment(model, 1, MFU_MODEL_LOOKUP_LIMIT, dbId, 'model')
          .then((page) => page.equipment)
          .catch(() => [] as EquipmentRecord[]),
      ),
    ).then((groups) => {
      if (cancelled) return;
      const rows = sortMfuByStorage(
        dedupeMfu(groups.flat()).filter(isPrinterLikeEquipment),
        scanCard.branch_name,
        scanCard.location_name,
      );
      setScanCardMfuSuggested(rows.slice(0, MFU_SUGGESTED_LIMIT));
    });
    return () => { cancelled = true; };
  }, [choosingMfu, scanCard, scanCardDbId, scanCardPrinters, currentDatabase?.id, cartridgeModel]);

  // Free search covers model / inv_no / serial / branch / location so an
  // incomplete compatibility table never blocks a legitimate write-off.
  useEffect(() => {
    setScanCardMfuResults(null);
    if (!choosingMfu || !mfuQuery || mfuQuery !== debouncedMfuQuery) return;
    let cancelled = false;
    void searchEquipment(mfuQuery, 1, MFU_SEARCH_LIMIT, scanCardDbId || currentDatabase?.id)
      .then((page) => {
        if (!cancelled) {
          setScanCardMfuResults(dedupeMfu(page.equipment).filter(isPrinterLikeEquipment));
        }
      })
      .catch(() => {
        if (!cancelled) setScanCardMfuResults('error');
      });
    return () => { cancelled = true; };
  }, [choosingMfu, mfuQuery, debouncedMfuQuery, mfuSearchAttempt, scanCardDbId, currentDatabase?.id]);

  const consumeFromScanCard = useCallback(async () => {
    if (!scanCard || consumeDisabled || !canWrite || consumeInFlight.current) return;
    consumeInFlight.current = true;
    setEditingSupplyType(false);
    setScanCardBusy(true);
    setError('');
    const targetDatabaseId = scanCardDbId || currentDatabase?.id;
    // A retry belongs to the current card, even if the stock refresh shows a deduction.
    const operationId = retryId || `consume-${scanCard.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    try {
      let nextQty: number | undefined;
      const name = scanCard.model_name || scanCard.part_no || scanCard.type_name || 'Расходник';
      let detail = name;
      if (supplyType && scanCardMfu) {
        const supplyModel = scanCard.model_name?.trim() || scanCard.part_no?.trim() || scanCard.inv_no || `ID ${scanCard.id}`;
        const supplyName = supplyType === 'printer_consumable'
          ? scanCard.type_name?.trim() || PRINTER_SUPPLY_LABELS[supplyType]
          : PRINTER_SUPPLY_LABELS[supplyType];
        const result = await recordEquipmentWork({
          kind: supplyType === 'cartridge' ? 'cartridge' : 'component',
          componentType: supplyType,
          componentName: supplyName,
          componentModel: supplyModel,
          equipment: scanCardMfu,
          consumable: scanCard,
          databaseId: targetDatabaseId,
          operationId,
        });
        nextQty = result?.qty_new;
        detail = `${name} → ${scanCardMfu.model_name || 'МФУ'}${scanCardMfu.inv_no ? ` · инв. ${scanCardMfu.inv_no}` : ''}`;
      } else {
        const result = await consumeConsumableStock(scanCard, 1, targetDatabaseId, { operationId });
        nextQty = result.qty_new;
      }
      setConsumeError(null);
      setScanCard(null);
      setScanCardDbId('');
      const qty = typeof nextQty === 'number' && Number.isFinite(nextQty) ? nextQty : undefined;
      setReceiptHidden(false);
      setReceipt({
        detail: otherDatabase ? `${otherDatabase} · ${detail}` : detail,
        itemId: scanCard.id, databaseId: targetDatabaseId, qty,
      });
      if (targetDatabaseId === currentDatabase?.id && qty !== undefined) {
        setConsumables((current) => current.map((item) => (item.id === scanCard.id ? { ...item, qty } : item)));
      }
    } catch (cause) {
      const response = axios.isAxiosError(cause) ? cause.response : undefined;
      const status = response?.status;
      // A server can return 400 while writing history after the stock checkpoint.
      const rejected = cause instanceof EquipmentWorkValidationError
        || response?.headers?.['x-consumable-outcome'] === 'rejected'
        || status === 401 || status === 403 || status === 404 || status === 422;
      setConsumeError({
        message: formatApiError(cause, 'Не удалось списать расходник.'),
        // Rejection of a later retry cannot rule out a successful first request.
        retryId: retryId || (rejected ? undefined : operationId),
      });
      scanBody.current?.scrollTo({ y: 0, animated: false });
      if (cause instanceof EquipmentWorkValidationError) return;
      // Stock may already have been deducted before a history-write failure —
      // resync the displayed qty so the card never shows a stale remainder.
      await getConsumableById(scanCard.id, targetDatabaseId || undefined)
        .then((fresh) => {
          if (!fresh) return;
          setScanCard(current => current === scanCard ? { ...current, qty: fresh.qty } : current);
          if (targetDatabaseId === currentDatabase?.id) {
            setConsumables((current) => current.map((item) => (item.id === fresh.id ? { ...item, qty: fresh.qty } : item)));
          }
        })
        .catch(() => undefined);
    } finally {
      consumeInFlight.current = false;
      setScanCardBusy(false);
    }
  }, [canWrite, consumeDisabled, currentDatabase?.id, otherDatabase, retryId, scanCard, scanCardDbId, scanCardMfu, supplyType]);

  // Офлайн-поиск техники по инв. номеру. Каждый источник читается независимо:
  // сбой одного кэша не должен закрывать остальные — иначе рабочий снимок не найдётся.
  const findCachedEquipment = useCallback(async (invNo: string, targetDatabaseId: string): Promise<EquipmentRecord | null> => {
    const normalizedInvNo = invNo.trim().toLocaleUpperCase('ru-RU');
    const userId = Number(user?.id || 0);
    if (userId && targetDatabaseId) {
      const detail = await readNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
        'database-item-details',
        userId,
        nativeEquipmentSnapshotKey(targetDatabaseId, invNo),
      ).catch(() => null);
      if (matchesEquipmentDetail(detail?.data, targetDatabaseId, normalizedInvNo)) {
        return detail!.data.equipment;
      }
    }
    let cachedEquipment = targetDatabaseId === currentDatabase?.id
      ? equipment.find((item) => matchesEquipmentRecord(item, targetDatabaseId, normalizedInvNo))
      : undefined;
    if (!cachedEquipment && userId && targetDatabaseId) {
      // Список по умолчанию (без поискового запроса) — проверенный снимок первой страницы.
      const listData = await readSavedEquipmentList(userId, targetDatabaseId).catch(() => null);
      if (listData) {
        cachedEquipment = listData.equipment.find(
          (item) => matchesEquipmentRecord(item, targetDatabaseId, normalizedInvNo),
        );
      }
      if (!cachedEquipment) {
        // Уже открытый каталог этой базы читаем из памяти: большие каталоги не перечитываем с диска.
        const openMatch = openCatalog.current?.databaseId === targetDatabaseId
          ? openCatalog.current.equipment.find((item) => matchesEquipmentRecord(item, targetDatabaseId, normalizedInvNo))
          : undefined;
        if (openMatch) cachedEquipment = openMatch;
      }
      if (!cachedEquipment) {
        const catalogItem = await findNativeEquipmentCatalogItem(userId, targetDatabaseId, invNo).catch(() => null);
        if (matchesEquipmentRecord(catalogItem ?? undefined, targetDatabaseId, normalizedInvNo)) cachedEquipment = catalogItem ?? undefined;
      }
      if (!cachedEquipment) {
        // Отфильтрованная страница результатов: именно ту строку пользователь видел перед офлайном.
        const pageItem = await findSavedEquipmentResult(userId, targetDatabaseId, invNo).catch(() => null);
        if (matchesEquipmentRecord(pageItem ?? undefined, targetDatabaseId, normalizedInvNo)) cachedEquipment = pageItem ?? undefined;
      }
    }
    return cachedEquipment ?? null;
  }, [currentDatabase?.id, equipment, user?.id]);

  const openEquipmentFromQr = useCallback(async (payload: InventoryQrPayload) => {
    setQrScannerOpen(false);
    setError('');
    if (payload.kind === 'consumable') {
      await openConsumableFromQr(payload);
      return;
    }
    const targetDatabaseId = payload.databaseId || currentDatabase?.id || '';
    const userId = Number(user?.id || 0);
    const scopeIsCurrent = () => mountedRef.current
      && qrScopeRef.current.userId === userId
      && qrScopeRef.current.databaseId === (currentDatabase?.id || '');
    if (offlineMode && userId && targetDatabaseId) {
      const existing = await readNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
        'database-item-details',
        userId,
        nativeEquipmentSnapshotKey(targetDatabaseId, payload.inventoryNumber),
      ).catch(() => null);
      if (!scopeIsCurrent()) return;
      if (!matchesEquipmentDetail(existing?.data, targetDatabaseId, payload.inventoryNumber)) {
        const cachedEquipment = await findCachedEquipment(payload.inventoryNumber, targetDatabaseId);
        if (!scopeIsCurrent()) return;
        if (cachedEquipment && matchesEquipmentRecord(cachedEquipment, targetDatabaseId, payload.inventoryNumber)) {
          await writeNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
            'database-item-details',
            userId,
            nativeEquipmentSnapshotKey(targetDatabaseId, payload.inventoryNumber),
            {
              databaseId: targetDatabaseId,
              equipment: cachedEquipment,
              acts: [],
              history: [],
              workHistory: [],
              unavailableWorkKinds: [],
              loadedTabs: [],
            },
          ).catch(() => false);
        }
      }
    }
    if (!scopeIsCurrent()) return;
    router.push(nativeEquipmentDestination(
      payload.inventoryNumber,
      'general',
      targetDatabaseId,
    ) as never);
  }, [currentDatabase?.id, findCachedEquipment, offlineMode, openConsumableFromQr, user?.id]);

  const resolveEquipmentForScan = useCallback(async (invNo: string, targetDatabaseId: string): Promise<EquipmentRecord | null> => {
    if (!offlineMode) {
      try {
        return await getEquipment(invNo, targetDatabaseId || currentDatabase?.id);
      } catch (cause) {
        // «Не найдено» — только HTTP 404; прочие сбои не должны выглядеть как
        // «номера нет»: хук вернёт kind 'error', позиция не добавится.
        if (axios.isAxiosError(cause) && cause.response?.status === 404) return null;
        throw cause;
      }
    }
    return findCachedEquipment(invNo, targetDatabaseId);
  }, [currentDatabase?.id, findCachedEquipment, offlineMode]);

  const presentConsumableCard = useCallback((item: ConsumableRecord, targetDatabaseId: string, mfu: EquipmentRecord | null = null) => {
    setScanCard(item);
    setScanCardDbId(targetDatabaseId);
    setScanCardMfu(mfu);
    setScanCardPrinters(null);
    setScanCardMfuSuggested([]);
    setScanCardMfuQuery('');
    setScanCardMfuResults(null);
    setConsumeError(null);
  }, []);

  const finishPairScan = useCallback((consumable: ConsumableRecord, mfu: EquipmentRecord | null, targetDatabaseId: string) => {
    setPairScanTracked(EMPTY_PAIR_SCAN);
    setQrScannerOpen(false);
    // Пара начата из открытой карточки — просто подставляем МФУ в неё.
    if (scanCard && scanCard.id === consumable.id) {
      setScanCardMfu(mfu);
      return;
    }
    setSupplyType(detectPrinterSupply(consumable) ?? 'printer_consumable');
    setEditingSupplyType(false);
    presentConsumableCard(consumable, targetDatabaseId, mfu);
  }, [presentConsumableCard, scanCard, setPairScanTracked]);

  // Завершение пары — эффектом, а не внутри handlePairScan: два разных QR
  // могут резолвиться почти одновременно, и замыкание второго не увидело бы
  // слот, только что заполненный первым.
  useEffect(() => {
    if (!pairScan.active || !pairScan.consumable || !pairScan.mfu) return;
    finishPairScan(pairScan.consumable, pairScan.mfu, pairScan.databaseId);
  }, [finishPairScan, pairScan]);

  const handlePairScan = useCallback(async (payload: InventoryQrPayload) => {
    if (!pairScanRef.current.active) return;
    if (!canWrite || offlineMode) return;
    const pending = pendingPair.current;
    const slot = payload.kind === 'consumable' ? 'consumable' : 'mfu';
    if (pending.has(slot)) return;
    const current = () => mountedRef.current && pending === pendingPair.current;
    const { consumable, mfu, databaseId: pairDatabaseId } = pairScanRef.current;
    // Пара собирается по одной базе — QR с чужим db_id отклоняем, как в batch-режиме.
    if (pairDatabaseId && payload.databaseId && payload.databaseId !== pairDatabaseId) {
      const name = databases.find((item) => item.id === payload.databaseId)?.name || payload.databaseId;
      showNativeToast(`QR из другой базы: ${name}. Пара собирается по одной базе`);
      return;
    }
    const targetDatabaseId = payload.databaseId || pairDatabaseId || scanCardDbId || currentDatabase?.id || '';
    if (payload.kind === 'consumable') {
      if (consumable) {
        showNativeToast('Расходник уже выбран — сканируйте QR МФУ');
        return;
      }
      if (!payload.itemId) {
        showNativeToast('QR расходника не содержит ID позиции');
        return;
      }
      pending.add('consumable');
      setPairScanTracked((prev) => ({ ...prev, busy: true, databaseId: targetDatabaseId }));
      try {
        const item = await getConsumableById(payload.itemId, targetDatabaseId || undefined);
        if (!current()) return;
        if (!item) {
          showNativeToast('Расходник не найден в этой базе');
          return;
        }
        const mfuAlreadySet = Boolean(pairScanRef.current.mfu);
        setPairScanTracked((prev) => ({ ...prev, consumable: item, databaseId: targetDatabaseId }));
        if (!mfuAlreadySet) {
          try { await Haptics.selectionAsync(); } catch { /* Haptics are optional feedback. */ }
          if (current() && !pairScanRef.current.mfu) showNativeToast('Расходник выбран — теперь сканируйте QR МФУ');
        }
      } catch (cause) {
        if (!current()) return;
        showNativeToast(formatApiError(cause, 'Не удалось открыть расходник по QR.'));
      } finally {
        pending.delete('consumable');
        if (current()) setPairScanTracked(prev => ({ ...prev, busy: pending.size > 0 }));
      }
      return;
    }
    if (mfu) {
      showNativeToast('МФУ уже выбрана — сканируйте QR расходника');
      return;
    }
    pending.add('mfu');
    setPairScanTracked((prev) => ({ ...prev, busy: true, databaseId: targetDatabaseId }));
    try {
      const record = await resolveEquipmentForScan(payload.inventoryNumber, targetDatabaseId);
      if (!current()) return;
      if (!record) {
        showNativeToast('Оборудование не найдено в этой базе');
        return;
      }
      if (!isPrinterLikeEquipment(record)) {
        showNativeToast(`${record.model_name || 'Позиция'} — не МФУ/принтер`);
        return;
      }
      const consumableAlreadySet = Boolean(pairScanRef.current.consumable);
      setPairScanTracked((prev) => ({ ...prev, mfu: record, databaseId: targetDatabaseId }));
      if (!consumableAlreadySet) {
        try { await Haptics.selectionAsync(); } catch { /* Haptics are optional feedback. */ }
        if (current() && !pairScanRef.current.consumable) showNativeToast('МФУ выбрана — теперь сканируйте QR расходника');
      }
    } catch (cause) {
      if (!current()) return;
      showNativeToast(formatApiError(cause, 'Не удалось открыть оборудование по QR.'));
    } finally {
      pending.delete('mfu');
      if (current()) setPairScanTracked(prev => ({ ...prev, busy: pending.size > 0 }));
    }
  }, [canWrite, currentDatabase?.id, databases, offlineMode, resolveEquipmentForScan, scanCardDbId, setPairScanTracked]);

  // Закрытие сканера сбрасывает незавершённую пару. Переход open→closed
  // определяем по qrScannerWasOpenRef — иначе сброс сработал бы на маунте и
  // стёр бы пару, установленную дип-линком pairMfu в этом же рендере.
  useEffect(() => {
    if (!qrScannerOpen && qrScannerWasOpenRef.current) setPairScanTracked(EMPTY_PAIR_SCAN);
  }, [qrScannerOpen, setPairScanTracked]);

  const openMfuScannerForCard = useCallback(() => {
    if (!scanCard || offlineMode || !canWrite) return;
    setPairScanTracked({ active: true, consumable: scanCard, mfu: null, busy: false, databaseId: scanCardDbId });
    setPairScanExpanded(true);
    setQrScannerOpen(true);
  }, [canWrite, offlineMode, scanCard, scanCardDbId, setPairScanTracked]);

  const {
    items: scanBatchItems,
    readyItems: scanBatchReadyItems,
    add: scanBatchAdd,
    remove: scanBatchRemove,
    clear: scanBatchClear,
    keepOnly: scanBatchKeepOnly,
  } = useNativeScanBatch({
    userId: Number(user?.id || 0),
    databaseId: currentDatabase?.id || '',
    offlineMode,
    resolveEquipment: resolveEquipmentForScan,
  });

  // «Быстрые фото»: QR выбирает технику, затвор снимает кадр той же камерой,
  // отправка идёт фоновой очередью.
  const scanCameraRef = useRef<CameraView | null>(null);
  const [scanPhotoCapturing, setScanPhotoCapturing] = useState(false);
  // Кадр ждёт подтверждения, пока его не повернули/приняли/переснимут.
  const [scanPhotoPreviewOn, setScanPhotoPreviewOn] = useState(true);
  // «Обычная» камера телефона даёт тот же кадр, что виден в видоискателе; камера
  // сканера снимает с неё же, но в другом масштабе. По умолчанию — обычная.
  const [scanCaptureMode, setScanCaptureMode] = useState<'system' | 'scanner'>('system');
  // Пока открыта системная камера, камера сканера отпущена: иначе Android её не отдаст.
  const [scanCameraPaused, setScanCameraPaused] = useState(false);
  const [scanPendingShot, setScanPendingShot] = useState<{ uri: string; target: ScanPhotoTarget; busy: boolean } | null>(null);
  const scanPhoto = useNativeScanPhotoSession({
    databaseId: currentDatabase?.id || '',
    offlineMode,
    resolveEquipment: resolveEquipmentForScan,
  });
  const { stop: scanPhotoStop } = scanPhoto;
  const scanPhotoEnqueueRef = useRef(scanPhoto.enqueue);
  scanPhotoEnqueueRef.current = scanPhoto.enqueue;

  // Выбранный способ съёмки переживает перезапуск приложения.
  useEffect(() => {
    let cancelled = false;
    void readScanCaptureMode().then((mode) => { if (!cancelled) setScanCaptureMode(mode); });
    return () => { cancelled = true; };
  }, []);

  // Android мог выгрузить приложение, пока была открыта системная камера: снимок
  // забираем после перезапуска и ставим в очередь к той технике, для которой он снимался.
  const sessionUserId = Number(user?.id || 0);
  useEffect(() => {
    if (!(sessionUserId > 0)) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const pending = await ImagePicker.getPendingResultAsync();
        const asset = pending && 'assets' in pending && !pending.canceled ? pending.assets?.[0] : null;
        const launch = await takeCameraLaunch(sessionUserId);
        if (cancelled || !asset?.uri || !launch) return;
        logChatDevice('scan_photo_restored', { mode: 'system' });
        const accepted = scanPhotoEnqueueRef.current(
          { uri: asset.uri, name: asset.fileName || `scan-${Date.now()}.jpg`, mimeType: asset.mimeType || 'image/jpeg' },
          launch.target,
        );
        showNativeToast(accepted
          ? `Снимок передан на сохранение: инв. № ${launch.target.invNo}`
          : 'Не удалось поставить восстановленный снимок в очередь');
      } catch {
        // Восстановление необязательно: без него потеряется только снимок убитой съёмки.
      }
    })();
    return () => { cancelled = true; };
  }, [sessionUserId]);

  useEffect(() => {
    if (!qrScannerOpen) scanPhotoStop();
  }, [qrScannerOpen, scanPhotoStop]);
  useEffect(() => {
    if (!scanPhoto.active) setScanPendingShot(null);
  }, [scanPhoto.active]);

  // Ш5-8: каждое открытие сканера (кнопка QR, ярлык scan=1) начинается с пустого
  // списка. Сброс — при переходе closed→open, до первого считанного кода.
  const qrScannerWasOpenRef = useRef(false);
  const consumablePromptOpenRef = useRef(false);
  useEffect(() => {
    if (qrScannerOpen && !qrScannerWasOpenRef.current) {
      scanBatchClear();
      setScanBatchExpanded(true);
      setScanBatchOpen(false);
      consumablePromptOpenRef.current = false;
    }
    qrScannerWasOpenRef.current = qrScannerOpen;
  }, [qrScannerOpen, scanBatchClear]);

  const handlePhotoScan = useCallback(async (payload: InventoryQrPayload) => {
    const result = await scanPhoto.selectTarget(payload);
    if (!mountedRef.current) return;
    if (result.kind === 'selected') {
      try { await Haptics.selectionAsync(); } catch { /* Haptics are optional feedback. */ }
      return;
    }
    if (result.kind === 'consumable') showNativeToast('В режиме фото сканируйте QR техники');
    else if (result.kind === 'offline') showNativeToast('Фото сохраняются офлайн и уйдут при связи');
    else if (result.kind === 'missing') {
      showNativeToast(offlineMode
        ? `Нет в сохранённых данных: инв. № ${result.invNo}. Сохраните оборудование при наличии сети.`
        : `Техника с инв. № ${result.invNo} не найдена`);
    }
    else if (result.kind === 'error') showNativeToast('Нет связи с сервером — отсканируйте ещё раз');
  }, [offlineMode, scanPhoto]);

  const handleScanPhotoCapture = useCallback(async () => {
    const camera = scanCameraRef.current;
    const targetAtShot = scanPhoto.target;
    if (!camera || !targetAtShot || scanPhotoCapturing) return;
    setScanPhotoCapturing(true);
    try {
      const shot = await camera.takePictureAsync({ quality: 0.8 });
      if (!shot?.uri) return;
      logChatDevice('scan_photo_shot', { mode: 'scanner', w: shot.width, h: shot.height });
      try { await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); } catch { /* Haptics are optional feedback. */ }
      if (scanPhotoPreviewOn) {
        setScanPendingShot({ uri: shot.uri, target: targetAtShot, busy: false });
      } else {
        scanPhoto.enqueue({ uri: shot.uri, name: `scan-${Date.now()}.jpg`, mimeType: 'image/jpeg' }, targetAtShot);
      }
    } catch {
      logChatDevice('scan_photo_fail', { mode: 'scanner' });
      showNativeToast('Не удалось сделать снимок');
    } finally {
      if (mountedRef.current) setScanPhotoCapturing(false);
    }
  }, [scanPhoto, scanPhotoCapturing, scanPhotoPreviewOn]);

  // Снимок штатной камерой телефона: правильный кадр и зум. Дальше — тот же путь,
  // что у снимка со сканера (проверка кадра → очередь отправки).
  const handleScanSystemCapture = useCallback(async () => {
    const targetAtShot = scanPhoto.target;
    if (!targetAtShot || scanPhotoCapturing) return;
    setScanPhotoCapturing(true);
    setScanCameraPaused(true);
    await saveCameraLaunch(sessionUserId, targetAtShot);
    try {
      const file = await pickNativeAttachment('camera');
      await clearCameraLaunch();
      if (!file) {
        logChatDevice('scan_photo_cancel', { mode: 'system' });
        return;
      }
      logChatDevice('scan_photo_shot', { mode: 'system', kb: Math.round(file.size / 1024) });
      try { await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); } catch { /* Haptics are optional feedback. */ }
      if (!mountedRef.current) return;
      if (scanPhotoPreviewOn) {
        setScanPendingShot({ uri: file.uri, target: targetAtShot, busy: false });
      } else {
        scanPhoto.enqueue({ uri: file.uri, name: file.name || `scan-${Date.now()}.jpg`, mimeType: file.mimeType || 'image/jpeg' }, targetAtShot);
      }
    } catch (error) {
      logChatDevice('scan_photo_fail', { mode: 'system' });
      showNativeToast(error instanceof NativeFilePermissionError
        ? 'Разрешите приложению доступ к камере'
        : 'Не удалось сделать снимок');
    } finally {
      if (mountedRef.current) {
        setScanCameraPaused(false);
        setScanPhotoCapturing(false);
      }
    }
  }, [scanPhoto, scanPhotoCapturing, scanPhotoPreviewOn, sessionUserId]);

  const handleToggleScanCaptureMode = useCallback(() => {
    const next = scanCaptureMode === 'system' ? 'scanner' : 'system';
    setScanCaptureMode(next);
    void writeScanCaptureMode(next);
  }, [scanCaptureMode]);

  const handleScanShotRotate = useCallback(async (degrees: number) => {
    const shot = scanPendingShot;
    if (!shot || shot.busy) return;
    setScanPendingShot({ ...shot, busy: true });
    try {
      const turned = await rotateLocalPhoto(shot.uri, degrees);
      if (mountedRef.current) setScanPendingShot({ ...shot, uri: turned.uri, busy: false });
    } catch {
      showNativeToast('Не удалось повернуть кадр');
      if (mountedRef.current) setScanPendingShot({ ...shot, busy: false });
    }
  }, [scanPendingShot]);

  // Двойное нажатие «принять» не должно ставить один кадр в очередь дважды.
  const acceptedShotRef = useRef<typeof scanPendingShot>(null);
  const handleScanShotAccept = useCallback(() => {
    const shot = scanPendingShot;
    if (!shot || shot.busy || shot === acceptedShotRef.current) return;
    if (!scanPhoto.enqueue({ uri: shot.uri, name: `scan-${Date.now()}.jpg`, mimeType: 'image/jpeg' }, shot.target)) {
      showNativeToast('Не удалось поставить снимок в очередь');
      return;
    }
    acceptedShotRef.current = shot;
    setScanPendingShot(null);
  }, [scanPendingShot, scanPhoto]);

  const handleScannerScan = useCallback(async (payload: InventoryQrPayload) => {
    if (scanPhoto.active) {
      // Затвор нажат или кадр ждёт подтверждения: новый QR не должен увести
      // цель у уже снятого кадра — скан просто игнорируем.
      if (scanPhotoCapturing || scanPendingShot) return;
      await handlePhotoScan(payload);
      return;
    }
    if (pairScan.active) {
      await handlePairScan(payload);
      return;
    }
    if (consumablePromptOpenRef.current) return;
    if (!canWrite) {
      await openEquipmentFromQr(payload);
      return;
    }
    if (payload.kind === 'consumable') {
      const openConsumable = () => {
        scanBatchClear();
        void openConsumableFromQr(payload);
      };
      if (scanBatchItems.length >= 2) {
        const dismissPrompt = () => { consumablePromptOpenRef.current = false; };
        consumablePromptOpenRef.current = true;
        Alert.alert(
          `Список из ${scanBatchItems.length} позиций сбросится. Открыть расходник?`,
          undefined,
          [
            { text: 'Отмена', style: 'cancel', onPress: dismissPrompt },
            { text: 'Открыть', onPress: () => { dismissPrompt(); openConsumable(); } },
          ],
          { onDismiss: dismissPrompt },
        );
        return;
      }
      openConsumable();
      return;
    }
    const result = await scanBatchAdd(payload);
    if (result.kind === 'cancelled' || !mountedRef.current) return;
    if (result.kind === 'added') {
      try { await Haptics.selectionAsync(); } catch { /* Haptics are optional feedback. */ }
      setScanBatchExpanded(true);
      return;
    }
    if (result.kind === 'duplicate') {
      setScanDupHighlight(result.invNo);
      if (scanDupTimerRef.current) clearTimeout(scanDupTimerRef.current);
      scanDupTimerRef.current = setTimeout(() => setScanDupHighlight(''), 1_000);
      setScanBatchExpanded(true);
      showNativeToast('Уже в списке');
      return;
    }
    if (result.kind === 'different-database') {
      const name = databases.find((item) => item.id === result.databaseId)?.name || result.databaseId;
      showNativeToast(`Другая база: ${name}. Список собирается по одной базе`);
      return;
    }
    if (result.kind === 'limit') showNativeToast('Не больше 100 за раз');
    if (result.kind === 'error') showNativeToast('Нет связи с сервером — отсканируйте ещё раз');
  }, [canWrite, databases, handlePairScan, handlePhotoScan, openConsumableFromQr, openEquipmentFromQr, pairScan.active, scanBatchAdd, scanBatchClear, scanBatchItems.length, scanPhoto.active, scanPhotoCapturing, scanPendingShot]);

  const requestScannerClose = useCallback(() => {
    const closeAndReset = () => {
      setQrScannerOpen(false);
      scanBatchClear();
    };
    // Неудавшиеся фото закрытием сканера не отбрасываются: они остаются в общей
    // очереди и уйдут сами при связи; удалить их можно только явным «Отбросить» в панели.
    if (canWrite && scanBatchItems.length >= 2) {
      Alert.alert(
        `Список из ${scanBatchItems.length} позиций сбросится. Закрыть?`,
        undefined,
        [
          { text: 'Отмена', style: 'cancel' },
          { text: 'Закрыть', onPress: closeAndReset },
        ],
      );
      return;
    }
    closeAndReset();
  }, [canWrite, scanBatchClear, scanBatchItems.length, scanPhoto]);

  const requestScanBatchDiscard = useCallback(() => {
    const discard = () => {
      scanBatchClear();
      setScanBatchOpen(false);
    };
    if (scanBatchItems.length >= 2) {
      Alert.alert(
        `Список из ${scanBatchItems.length} позиций сбросится. Отменить?`,
        undefined,
        [
          { text: 'Назад', style: 'cancel' },
          { text: 'Отменить', onPress: discard },
        ],
      );
      return;
    }
    discard();
  }, [scanBatchClear, scanBatchItems.length]);

  const recordTransferChange = useCallback((
    queueRef: { current: TransferChangeQueue | null },
    kind: NativeEquipmentActionKind,
    result?: TransferResult,
    context?: NativeEquipmentTransferContext,
  ) => {
    const removing = kind === 'delete' || kind === 'db-transfer';
    if (!removing && kind !== 'owner' && kind !== 'location' && kind !== 'act-only') return;
    if (!result || !((result.success_count || 0) > 0 || result.acts.length > 0)) return;
    const userId = Number(user?.id || 0);
    const databaseId = context?.databaseId || currentDatabase?.id || '';
    if (!userId || !databaseId) return;
    let queue = queueRef.current;
    if (!queue || queue.userId !== userId || queue.databaseId !== databaseId) {
      queue = { userId, databaseId, refreshInvNos: new Set(), dirtyInvNos: new Set(), invalidatedTabs: new Set() };
      queueRef.current = queue;
    }
    for (const invNo of context?.invNos || []) {
      const normalized = String(invNo || '').trim();
      if (normalized) queue.dirtyInvNos.add(normalized);
    }
    if (kind === 'act-only') {
      queue.invalidatedTabs.add('acts');
      return;
    }
    queue.invalidatedTabs.add('history');
    if (kind === 'owner' || removing) queue.invalidatedTabs.add('acts');
    if ((result.success_count || 0) > 0) {
      for (const invNo of context?.invNos || []) {
        const normalized = String(invNo || '').trim();
        if (normalized) queue.refreshInvNos.add(normalized);
      }
    }
  }, [currentDatabase?.id, user?.id]);

  const persistReconciledEquipment = useCallback((
    userId: number,
    databaseId: string,
    query: string,
    rows: EquipmentRecord[],
    nextTotal: number,
    page: number,
    pages: number,
  ) => {
    if (!userId) return;
    const signature = nativeDatabaseListSignature(databaseId, 'equipment', query);
    void writeNativeCollectionSnapshot<NativeDatabaseListSnapshot>('database-inbox', userId, signature, {
      signature,
      databaseId,
      mode: 'equipment',
      query,
      equipment: rows.map(offlineEquipmentRecord),
      consumables: [],
      acts: [],
      total: nextTotal,
      page,
      pages,
    });
  }, []);

  const flushTransferChanges = useCallback((queue: TransferChangeQueue | null) => {
    if (!queue || (!queue.refreshInvNos.size && !queue.dirtyInvNos.size)) return;
    const seq = ++reconcileSeqRef.current;
    const refreshInvNos = [...queue.refreshInvNos];
    const dirtyInvNos = [...queue.dirtyInvNos];
    const dirtyTabs = [...queue.invalidatedTabs];
    const flushScope = { ...viewScopeRef.current };
    const affectsView = flushScope.userId === queue.userId
      && flushScope.databaseId === queue.databaseId
      && flushScope.mode === 'equipment';
    const viewLease = affectsView ? ++requestRef.current : -1;
    if (affectsView) {
      setLoading(false);
      setRefreshing(false);
      setLoadingMore(false);
    }
    const userAlive = () => mountedRef.current
      && reconcileSeqRef.current === seq
      && qrScopeRef.current.userId === queue.userId;
    const viewAlive = () => affectsView
      && userAlive()
      && requestRef.current === viewLease
      && viewScopeRef.current.userId === flushScope.userId
      && viewScopeRef.current.databaseId === flushScope.databaseId
      && viewScopeRef.current.mode === flushScope.mode
      && viewScopeRef.current.query === flushScope.query;
    void (async () => {
      let batch: EquipmentBatch | null = null;
      let batchFailed = false;
      if (refreshInvNos.length) {
        try {
          batch = await getEquipmentByInvNos(refreshInvNos, queue.databaseId);
        } catch {
          batchFailed = true;
        }
        if (!userAlive()) return;
      }
      const requested = new Set(refreshInvNos.map(normalizedInvKey));
      const freshRows = new Map(
        (batch?.equipment || [])
          .filter((row) => requested.has(normalizedInvKey(row.inv_no)))
          .map((row) => [normalizedInvKey(row.inv_no), row]),
      );
      const missing = new Set(
        (batch?.not_found || [])
          .map(normalizedInvKey)
          .filter((inv) => requested.has(inv)),
      );
      await Promise.all(dirtyInvNos.map(async (invNo) => {
        try {
          await updateNativeEquipmentDetailSnapshot(queue.userId, queue.databaseId, invNo, {
            equipment: freshRows.get(normalizedInvKey(invNo)),
            invalidatedTabs: dirtyTabs,
            isCurrent: userAlive,
          });
        } catch {}
      }));
      if (!refreshInvNos.length) return;
      if (!viewAlive()) return;
      if (batchFailed || !batch) {
        setNotice('Перемещение завершено, но не удалось обновить карточки. Обновите список.');
        return;
      }
      try {
        if (flushScope.query.length >= 2) {
          const windowPages = Math.max(1, equipmentPageRef.current);
          const rows: EquipmentRecord[] = [];
          let lastPage = 0;
          let lastTotal = 0;
          let lastPages = 0;
          for (let page = 1; page <= windowPages; page += 1) {
            if (!viewAlive()) return;
            const result = await searchEquipment(flushScope.query, page, SEARCH_LIMIT, queue.databaseId);
            if (!viewAlive()) return;
            lastPage = page;
            lastTotal = result.total;
            lastPages = result.pages;
            for (const row of result.equipment) {
              if (!rows.some((seen) => seen.inv_no === row.inv_no)) rows.push(row);
            }
            if (page >= result.pages) break;
          }
          if (!viewAlive()) return;
          const oldByInv = new Map(equipmentRowsRef.current.map((row) => [normalizedInvKey(row.inv_no), row]));
          const next = rows.map((row) => {
            const old = oldByInv.get(normalizedInvKey(row.inv_no));
            return old && equipmentRowsEqual(old, row) ? old : row;
          });
          setEquipment(next);
          equipmentRowsRef.current = next;
          equipmentPageRef.current = lastPage;
          setHasMoreEquipment(lastPage < lastPages);
          setTotal(lastTotal);
          totalRef.current = lastTotal;
          persistReconciledEquipment(queue.userId, queue.databaseId, flushScope.query, next, lastTotal, lastPage, lastPages);
          return;
        }
        const previous = equipmentRowsRef.current;
        let removed = 0;
        const next: EquipmentRecord[] = [];
        for (const item of previous) {
          const key = normalizedInvKey(item.inv_no);
          if (missing.has(key)) {
            removed += 1;
            continue;
          }
          const fresh = freshRows.get(key);
          next.push(fresh ? mergeNativeEquipmentRecord(item, fresh) : item);
        }
        const nextTotal = Math.max(0, totalRef.current - removed);
        setEquipment(next);
        equipmentRowsRef.current = next;
        if (removed) {
          setTotal(nextTotal);
          totalRef.current = nextTotal;
        }
        persistReconciledEquipment(
          queue.userId,
          queue.databaseId,
          flushScope.query,
          next,
          nextTotal,
          equipmentPageRef.current,
          Math.max(equipmentPageRef.current, Math.ceil(nextTotal / SEARCH_LIMIT)),
        );
      } catch {
        if (viewAlive()) setNotice('Перемещение завершено, но не удалось обновить карточки. Обновите список.');
      }
    })();
  }, [persistReconciledEquipment]);

  const handleScanBatchClosed = useCallback((result: TransferResult | null) => {
    const queue = scanChangesRef.current;
    scanChangesRef.current = null;
    if (result) {
      if (result.failed_count) scanBatchKeepOnly(result.retry_inv_nos);
      else {
        scanBatchClear();
        setScanBatchOpen(false);
      }
    }
    flushTransferChanges(queue);
  }, [flushTransferChanges, scanBatchClear, scanBatchKeepOnly]);

  useEffect(() => () => {
    if (scanDupTimerRef.current) clearTimeout(scanDupTimerRef.current);
  }, []);

  const toggleEquipmentSelection = useCallback((invNo: string) => {
    setSelectedInvNos((current) => {
      const next = new Set(current);
      if (next.has(invNo)) next.delete(invNo);
      else next.add(invNo);
      return next;
    });
  }, []);

  const openActFile = useCallback(async (act: EquipmentAct) => {
    if (busyActRef.current !== null) return;
    busyActRef.current = act.doc_no;
    const session = getSessionGeneration();
    const lease = requestRef.current;
    const usable = () => mountedRef.current
      && getSessionGeneration() === session
      && requestRef.current === lease
      && qrScopeRef.current.databaseId === (currentDatabase?.id || '');
    setBusyAct(act.doc_no);
    setError('');
    try {
      const firstItem = act.items[0];
      const file = await downloadEquipmentAct(act.doc_no, {
        itemId: firstItem?.item_id,
        invNo: firstItem?.inv_no,
        fileName: `act-${act.doc_number || act.doc_no}.pdf`,
        databaseId: currentDatabase?.id,
        cacheOnly: offlineMode,
      });
      if (!usable()) return;
      await openNativeFile(file, 'application/pdf');
      if (!offlineMode) void touchRecentEquipmentAct(act, 'file', currentDatabase?.id).catch(() => undefined);
    } catch (cause) {
      if (!usable()) return;
      setError(formatApiError(cause, 'Не удалось открыть файл акта.'));
    } finally {
      busyActRef.current = null;
      setBusyAct(null);
    }
  }, [currentDatabase?.id, offlineMode]);

  const saveQuantity = useCallback(async () => {
    if (!quantityItem || quantityBusy || offlineMode) return;
    const draft = quantityDraft.trim();
    // Number('') === 0 — an empty field must not silently zero the stock.
    const qty = draft ? Number(draft) : Number.NaN;
    if (!Number.isInteger(qty) || qty < 0) {
      setError('Количество должно быть целым неотрицательным числом.');
      return;
    }
    setQuantityBusy(true);
    setError('');
    try {
      await updateConsumableQuantity(quantityItem, qty, quantityDatabaseId || currentDatabase?.id);
      setConsumables((current) => current.map((item) => item.id === quantityItem.id ? { ...item, qty } : item));
      setQuantityItem(null);
      setNotice('Остаток расходника обновлён.');
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось изменить остаток расходника.'));
    } finally {
      setQuantityBusy(false);
    }
  }, [currentDatabase?.id, offlineMode, quantityBusy, quantityDatabaseId, quantityDraft, quantityItem]);

  const pasteInventoryCode = useCallback(async () => {
    const payload = parseInventoryQrPayload(await Clipboard.getStringAsync());
    if (!payload) {
      setError('В буфере нет поддерживаемого инвентарного QR-кода.');
      return;
    }
    await openEquipmentFromQr(payload);
  }, [openEquipmentFromQr]);

  const confirmDeleteConsumable = useCallback(async () => {
    if (!deleteItem || deleteBusy || offlineMode || !canDelete) return;
    setDeleteBusy(true);
    setError('');
    try {
      await deleteConsumable(deleteItem.id, currentDatabase?.id);
      setConsumables((current) => current.filter((item) => item.id !== deleteItem.id));
      setDeleteItem(null);
      setNotice('Расходник удалён.');
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось удалить расходник.'));
    } finally {
      setDeleteBusy(false);
    }
  }, [canDelete, currentDatabase?.id, deleteBusy, deleteItem, offlineMode]);

  const listLength = mode === 'equipment' ? equipment.length : mode === 'consumables' ? visibleConsumables.length : acts.length;
  const displayTotal = mode === 'consumables' ? visibleConsumables.length : total;
  const emptyMessage = useMemo(() => {
    if (loading) return '';
    if (mode === 'equipment') return debouncedQuery ? 'По вашему запросу оборудование не найдено.' : 'В этой базе пока нет оборудования.';
    if (mode === 'consumables') return debouncedQuery ? 'По вашему запросу расходники не найдены.' : 'В этой базе нет расходников с положительным остатком.';
    return debouncedQuery ? 'По вашему запросу ничего не найдено.' : 'В этой базе пока нет доступных актов.';
  }, [debouncedQuery, loading, mode]);

  const handleEquipmentPress = useCallback((item: EquipmentRecord) => {
    if (selectionMode) toggleEquipmentSelection(item.inv_no);
    else openEquipment(item);
  }, [openEquipment, selectionMode, toggleEquipmentSelection]);

  const handleEquipmentLongPress = useCallback((item: EquipmentRecord) => {
    toggleEquipmentSelection(item.inv_no);
  }, [toggleEquipmentSelection]);

  const renderEquipmentRow = useCallback(({ item }: ListRenderItemInfo<EquipmentRecord>) => (
    <NativeEquipmentRow
      item={item}
      tokens={tokens}
      selectionMode={selectionMode}
      selected={selectedInvNos.has(item.inv_no)}
      onLongPress={canWrite && !offlineMode ? handleEquipmentLongPress : undefined}
      onPress={handleEquipmentPress}
    />
  ), [canWrite, handleEquipmentLongPress, handleEquipmentPress, offlineMode, selectedInvNos, selectionMode, tokens]);

  const editConsumableQuantity = useCallback((item: ConsumableRecord, databaseId?: string) => {
    setQuantityItem(item);
    setQuantityDraft(String(item.qty));
    setQuantityDatabaseId(databaseId ?? currentDatabase?.id ?? '');
  }, [currentDatabase?.id]);

  const requestConsumableDelete = useCallback((item: ConsumableRecord) => {
    setDeleteItem(item);
  }, []);

  const printConsumableQr = useCallback(async (
    items: readonly ConsumableRecord[],
    databaseId: string,
    format: ConsumableQrPrintFormat,
  ) => {
    if (qrPrintBusyRef.current || switchingDatabase || !allowed || !items.length) return;
    const lease = getSessionGeneration();
    const switchLease = databaseSwitchGenerationRef.current;
    const scope = qrScopeRef.current;
    qrPrintBusyRef.current = true;
    setQrPrintBusy(true);
    setError('');
    try {
      const html = await buildNativeConsumableQrPrintHtml(items, databaseId, format);
      // A logout/account or database switch while the page was being built
      // must not open the system print dialog against the stale scope.
      if (!mountedRef.current || lease !== getSessionGeneration()
        || switchLease !== databaseSwitchGenerationRef.current
        || !canPrintQrRef.current
        || qrScopeRef.current.userId !== scope.userId
        || qrScopeRef.current.databaseId !== scope.databaseId) return;
      await Print.printAsync({ html });
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось напечатать QR расходника.'));
    } finally {
      qrPrintBusyRef.current = false;
      setQrPrintBusy(false);
    }
  }, [allowed, switchingDatabase]);

  const printConsumableQrLabel = useCallback((item: ConsumableRecord) => {
    void printConsumableQr([item], currentDatabase?.id || '', 'label');
  }, [currentDatabase?.id, printConsumableQr]);

  const printScanCardQr = useCallback(() => {
    if (!scanCard) return;
    void printConsumableQr([scanCard], scanCardDbId || currentDatabase?.id || '', 'label');
  }, [currentDatabase?.id, printConsumableQr, scanCard, scanCardDbId]);

  const toggleConsumableSelection = useCallback((item: ConsumableRecord) => {
    if (!selectedConsumableIds.has(item.id) && selectedConsumableIds.size >= CONSUMABLE_QR_BATCH_LIMIT) {
      setError(`Можно выбрать не больше ${CONSUMABLE_QR_BATCH_LIMIT} расходников для печати QR.`);
      return;
    }
    setError('');
    setSelectedConsumableIds((current) => {
      // Batched presses can bypass the outer stale-closure check, so the cap
      // is enforced again against the freshest state inside the updater.
      if (!current.has(item.id) && current.size >= CONSUMABLE_QR_BATCH_LIMIT) return current;
      const next = new Set(current);
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
      return next;
    });
  }, [selectedConsumableIds]);

  const renderConsumableRow = useCallback(({ item }: ListRenderItemInfo<ConsumableRecord>) => (
    <NativeConsumableRow
      item={item}
      tokens={tokens}
      onPrintQr={printConsumableQrLabel}
      onSelect={consumableSelectionOpen ? toggleConsumableSelection : undefined}
      selected={selectedConsumableIds.has(item.id)}
      onEditQuantity={canWrite && !offlineMode ? editConsumableQuantity : undefined}
      onDelete={canDelete && !offlineMode ? requestConsumableDelete : undefined}
    />
  ), [canDelete, canWrite, consumableSelectionOpen, editConsumableQuantity, offlineMode, printConsumableQrLabel, requestConsumableDelete, selectedConsumableIds, toggleConsumableSelection, tokens]);

  const renderEquipmentAct = useCallback(({ item }: ListRenderItemInfo<EquipmentAct>) => (
    <NativeEquipmentActCard
      act={item}
      tokens={tokens}
      fileBusy={busyAct === item.doc_no}
      onOpenEquipment={openEquipment}
      onOpenFile={openActFile}
    />
  ), [busyAct, openActFile, openEquipment, tokens]);

  if (!allowed) {
    return (
      <AccountScreenScaffold title="Инвентарь" tokens={tokens}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Для раздела нужно право database.read.">{null}</AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  return (
    <>
    <AccountScreenScaffold
      title="Инвентарь"
      tokens={tokens}
      scroll={false}
      contentUnderNav
      rightAction={(
        <Pressable
          testID="native-database-header-selector"
          onPress={() => setDatabasePickerOpen(true)}
          disabled={databases.length === 0}
          accessibilityRole="button"
          accessibilityLabel={`Выбрать базу данных. Сейчас: ${currentDatabase?.name || currentDatabase?.id || 'не выбрана'}`}
          accessibilityState={{ expanded: databasePickerOpen, disabled: databases.length === 0 }}
          style={({ pressed }) => [
            styles.headerDatabaseSelector,
            {
              backgroundColor: tokens.panelInset,
              borderColor: tokens.borderSoft,
              opacity: databases.length === 0 ? 0.55 : pressed ? 0.88 : 1,
            },
          ]}
        >
          {switchingDatabase ? (
            <ActivityIndicator size="small" color={accentColor} />
          ) : (
            <MaterialCommunityIcons name="database-outline" size={17} color={accentColor} />
          )}
          <Text numberOfLines={1} style={[styles.headerDatabaseText, { color: tokens.textPrimary }]}>
            {currentDatabase?.name || currentDatabase?.id || 'База'}
          </Text>
          <MaterialCommunityIcons name={databasePickerOpen ? 'chevron-up' : 'chevron-down'} size={18} color={tokens.iconMuted} />
        </Pressable>
      )}
    >
      {offlineMode ? <Text accessibilityRole="alert" style={[styles.warning, { color: tokens.warning }]}>Автономный режим: показаны сохранённые данные, изменения недоступны.</Text> : null}
      {error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
      {notice ? <Text accessibilityLiveRegion="polite" style={[styles.notice, { color: tokens.textSecondary }]}>{notice}</Text> : null}
      {receipt && !receiptHidden ? (
        <View style={[styles.receipt, { backgroundColor: tokens.panelSolid, borderColor: tokens.border, borderLeftColor: tokens.success, borderLeftWidth: 3 }]}>
          <WriteOffSuccess color={tokens.success} />
          <View style={styles.scanGrow} accessible accessibilityLiveRegion="polite">
            <View style={styles.receiptHeading}>
              <Text style={[styles.dialogButtonText, { color: tokens.success }]}>Списано 1 шт.</Text>
              <Text style={[styles.scanCardCompatText, { color: tokens.textPrimary }]}>
                {receipt.qty === undefined ? 'Уточняем остаток…' : receipt.qty === null ? 'Остаток не получен' : `Остаток ${receipt.qty} шт.`}
              </Text>
            </View>
            <Text numberOfLines={3} style={[styles.scanMeta, { color: tokens.textSecondary }]}>{receipt.detail}</Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="Скрыть результат списания"
            style={styles.scanCardMfuClear} onPress={() => setReceiptHidden(true)}>
            <MaterialCommunityIcons name="close" size={20} color={tokens.textSecondary} />
          </Pressable>
        </View>
      ) : null}

      <SlidingTabs
        options={[['equipment', 'Оборудование'], ['consumables', 'Расходники'], ['acts', 'Акты']] as const}
        selected={mode} onSelect={setMode} testIDPrefix="native-database-mode"
        style={[styles.modeTabs, stackModeTabs && styles.modeTabsStacked, { backgroundColor: tokens.panelInset }]}
        tabStyle={[styles.modeTab, stackModeTabs && styles.modeTabStacked]} labelStyle={styles.modeText}
        highlight={tokens.panelSolid} radius={10} activeColor={accentColor} textColor={tokens.textSecondary}
      />

      <DatabaseSearchHeader
        initialQuery={debouncedQuery}
        offline={offlineMode}
        onCommit={setDebouncedQuery}
        replaceRef={replaceDraftRef}
        mode={mode}
        tokens={tokens}
        scanAction={(
          <Pressable
            testID="native-database-scan-qr"
            onPress={() => setQrScannerOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Сканировать инвентарный QR-код камерой"
            style={[styles.searchAction, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}
          >
            <MaterialCommunityIcons name="qrcode-scan" size={22} color={accentColor} />
          </Pressable>
        )}
      >
        {(emptyQuery) => <>
      <View testID="native-database-toolbar" style={styles.toolbar}>
          <View style={styles.countRow}>
            <Text accessibilityLiveRegion="polite" style={[styles.count, { color: tokens.textSecondary }]}>
              {mode === 'acts' ? `Актов: ${displayTotal}` : mode === 'consumables' ? `Расходников: ${displayTotal}` : `Найдено: ${displayTotal}`}
            </Text>
            {emptyQuery && !selectionMode && mode !== 'consumables' && (mode === 'acts' ? recentActs.length : recentCards.length) ? (
              <Pressable accessibilityRole="button" accessibilityLabel="Недавние карточки" accessibilityState={{ expanded: recentOpen }} onPress={() => setRecentOpen(!recentOpen)} style={styles.recentToggle}>
                <Text style={[styles.recentLabel, { color: tokens.textSecondary }]}>Недавние</Text>
                <MaterialCommunityIcons name={recentOpen ? 'chevron-up' : 'chevron-down'} size={20} color={tokens.iconMuted} />
              </Pressable>
            ) : null}
          </View>
          {canWrite && mode !== 'acts' ? (
            <Pressable testID="native-database-create" onPress={() => setCreateOpen(true)} disabled={offlineMode} accessibilityRole="button" accessibilityLabel={mode === 'consumables' ? 'Добавить расходник' : 'Добавить оборудование'} accessibilityState={{ disabled: offlineMode }} style={({ pressed }) => [styles.resultAction, styles.toolbarAction, { backgroundColor: tokens.panelInset, borderColor: tokens.border, opacity: offlineMode ? 0.5 : pressed ? 0.75 : 1 }]}>
              <MaterialCommunityIcons name="plus" size={19} color={accentColor} />
              <Text style={[styles.resultActionText, { color: accentColor }]}>Добавить</Text>
            </Pressable>
          ) : null}
          {canWrite && mode === 'acts' ? (
            <Pressable testID="native-database-upload-act" onPress={() => setUploadActOpen(true)} disabled={offlineMode} accessibilityRole="button" accessibilityLabel="Загрузить подписанный PDF-акт" accessibilityState={{ disabled: offlineMode }} style={({ pressed }) => [styles.resultAction, styles.toolbarAction, { backgroundColor: tokens.panelInset, borderColor: tokens.border, opacity: offlineMode ? 0.5 : pressed ? 0.75 : 1 }]}>
              <MaterialCommunityIcons name="file-upload-outline" size={19} color={accentColor} />
              <Text style={[styles.resultActionText, { color: accentColor }]}>Загрузить</Text>
            </Pressable>
          ) : null}
          {canWrite && !offlineMode && mode === 'equipment' ? <Pressable testID="native-database-select" accessibilityRole="button" accessibilityState={{ selected: selectionMode }} onPress={() => { setSelectionRequested(!selectionMode); setSelectedInvNos(new Set()); }} style={({ pressed }) => [styles.resultAction, styles.toolbarAction, { borderColor: tokens.border, opacity: pressed ? 0.75 : 1 }]}><Text style={[styles.resultActionText, { color: accentColor }]}>{selectionMode ? 'Отмена' : 'Выбрать'}</Text></Pressable> : null}
          {mode === 'consumables' ? (
            <Pressable testID="native-consumable-select-mode" accessibilityRole="button" accessibilityState={{ selected: consumableSelectionOpen }} onPress={() => { setConsumableSelectionOpen(!consumableSelectionOpen); setSelectedConsumableIds(new Set()); }} style={({ pressed }) => [styles.resultAction, styles.toolbarAction, { borderColor: tokens.border, opacity: pressed ? 0.75 : 1 }]}>
              <Text style={[styles.resultActionText, { color: accentColor }]}>{consumableSelectionOpen ? 'Отмена' : 'Выбрать QR'}</Text>
            </Pressable>
          ) : null}
          <Pressable testID="native-database-more" accessibilityRole="button" accessibilityLabel="Ещё действия с инвентарём" accessibilityState={{ expanded: moreOpen }} onPress={() => setMoreOpen(!moreOpen)} style={({ pressed }) => [styles.resultAction, styles.moreAction, { borderColor: tokens.border, backgroundColor: moreOpen ? tokens.panelInset : 'transparent', opacity: pressed ? 0.75 : 1 }]}>
            <MaterialCommunityIcons name="dots-horizontal" size={22} color={accentColor} />
          </Pressable>
      </View>

      {moreOpen ? <View style={styles.countActions}>
        <Pressable
          testID="native-database-paste-qr"
          onPress={() => { void pasteInventoryCode(); }}
          accessibilityRole="button"
          accessibilityLabel="Вставить инвентарный QR-код из буфера"
          style={[styles.resultAction, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}
        >
          <MaterialCommunityIcons name="content-paste" size={21} color={accentColor} /><Text style={[styles.resultActionText, { color: accentColor }]}>Вставить QR</Text>
        </Pressable>
          <Pressable testID="native-database-refresh" onPress={() => { void loadContent(true); }} disabled={loading || offlineMode} accessibilityRole="button" accessibilityLabel="Обновить результаты" accessibilityState={{ disabled: loading || offlineMode }} style={[styles.resultAction, { borderColor: tokens.border, opacity: loading || offlineMode ? 0.5 : 1 }]}>
            <MaterialCommunityIcons name="refresh" size={19} color={accentColor} />
            <Text style={[styles.resultActionText, { color: accentColor }]}>Обновить</Text>
          </Pressable>
      </View> : null}
      {mode === 'consumables' && consumableSelectionOpen && selectedConsumables.length > 0 ? (
        <View testID="native-consumable-qr-selection" style={styles.countActions}>
          <Text accessibilityLiveRegion="polite" style={[styles.count, { color: tokens.textSecondary }]}>Выбрано: {selectedConsumables.length}</Text>
          <Pressable
            testID="native-consumable-qr-print-label"
            disabled={qrPrintBusy}
            accessibilityRole="button"
            accessibilityLabel="Печать QR на этикетках 56 на 50 мм"
            accessibilityState={{ disabled: qrPrintBusy }}
            onPress={() => { void printConsumableQr(selectedConsumables, currentDatabase?.id || '', 'label'); }}
            style={[styles.resultAction, { backgroundColor: tokens.panelSolid, borderColor: tokens.border, opacity: qrPrintBusy ? 0.5 : 1 }]}
          >
            <Text style={[styles.resultActionText, { color: accentColor }]}>56×50</Text>
          </Pressable>
          <Pressable
            testID="native-consumable-qr-print-small"
            disabled={qrPrintBusy}
            accessibilityRole="button"
            accessibilityLabel="Печать QR на этикетках 28 на 25 мм"
            accessibilityState={{ disabled: qrPrintBusy }}
            onPress={() => { void printConsumableQr(selectedConsumables, currentDatabase?.id || '', 'label_small'); }}
            style={[styles.resultAction, { backgroundColor: tokens.panelSolid, borderColor: tokens.border, opacity: qrPrintBusy ? 0.5 : 1 }]}
          >
            <Text style={[styles.resultActionText, { color: accentColor }]}>28×25</Text>
          </Pressable>
          <Pressable
            testID="native-consumable-qr-print-a4"
            disabled={qrPrintBusy}
            accessibilityRole="button"
            accessibilityLabel="Печать QR сеткой 6 на 6 на листе A4"
            accessibilityState={{ disabled: qrPrintBusy }}
            onPress={() => { void printConsumableQr(selectedConsumables, currentDatabase?.id || '', 'a4'); }}
            style={[styles.resultAction, { backgroundColor: tokens.panelSolid, borderColor: tokens.border, opacity: qrPrintBusy ? 0.5 : 1 }]}
          >
            <Text style={[styles.resultActionText, { color: accentColor }]}>A4 6×6</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Отменить выбор расходников"
            onPress={() => { setConsumableSelectionOpen(false); setSelectedConsumableIds(new Set()); }}
            style={styles.resultAction}
          >
            <Text style={[styles.resultActionText, { color: tokens.textSecondary }]}>Отмена</Text>
          </Pressable>
        </View>
      ) : null}
      {emptyQuery && !selectionMode && mode !== 'consumables' && (mode === 'acts' ? recentActs.length : recentCards.length) && recentOpen ? (
        <View style={styles.recentSection}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.recentStrip}
              accessibilityLabel="Недавно открытые карточки"
              accessibilityHint="Проведите в сторону, чтобы увидеть остальные карточки"
            >
              {(mode === 'acts' ? recentActs : recentCards).map((recent) => 'doc_no' in recent ? (
                <Pressable
                  key={`${recent.db_id}:${recent.doc_no}`}
                  testID={`native-database-recent-act-${recent.doc_no}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Открыть недавний акт ${recent.doc_number || recent.doc_no}`}
                  onPress={() => { if (recent.snapshot) void openActFile(recent.snapshot); }}
                  disabled={!recent.snapshot}
                  style={[styles.recentCard, { backgroundColor: tokens.panelSolid, borderColor: tokens.border, opacity: recent.snapshot ? 1 : 0.55 }]}
                >
                  <Text numberOfLines={2} style={[styles.recentTitle, { color: tokens.textPrimary }]}>Акт {recent.doc_number || recent.doc_no}</Text>
                  <Text numberOfLines={1} style={[styles.recentMeta, { color: tokens.textSecondary }]}>{recent.last_action_label || 'Просмотрено'}</Text>
                </Pressable>
              ) : (
                <Pressable
                  key={`${recent.db_id}:${recent.inv_no}`}
                  testID={`native-database-recent-${recent.inv_no}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Открыть недавнюю карточку ${recent.inv_no}`}
                  onPress={() => openEquipment(recent.snapshot || recent.inv_no)}
                  style={[styles.recentCard, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}
                >
                  <Text numberOfLines={2} style={[styles.recentTitle, { color: tokens.textPrimary }]}>{recent.snapshot?.model_name || `Инв. № ${recent.inv_no}`}</Text>
                  <Text numberOfLines={1} style={[styles.recentMeta, { color: tokens.textSecondary }]}>{recent.last_action_label || 'Просмотрено'}</Text>
                </Pressable>
              ))}
            </ScrollView>
        </View>
      ) : null}

        </>}
      </DatabaseSearchHeader>

      {loading && listLength === 0 ? (
        <View style={styles.loading}><ActivityIndicator color={accentColor} /></View>
      ) : mode === 'equipment' ? (
        <FlatList
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={7}
          testID="native-database-results"
          data={equipment}
          keyExtractor={(item) => `e:${item.inv_no}`}
          keyboardShouldPersistTaps="handled"
          refreshing={refreshing}
          onRefresh={() => { void loadContent(true); }}
          onEndReached={() => { if (hasMoreEquipment && !loadingMore && !loading && !refreshing && !switchingDatabase) void loadContent(false, true); }}
          onEndReachedThreshold={0.35}
          contentContainerStyle={equipment.length ? [styles.listContent, { paddingBottom: emptyListInset }] : [styles.emptyContent, { paddingBottom: emptyListInset }]}
          ListEmptyComponent={<Text style={[styles.empty, { color: tokens.textSecondary }]}>{emptyMessage}</Text>}
          ListFooterComponent={loadingMore ? <ActivityIndicator style={styles.footer} color={accentColor} /> : null}
          renderItem={renderEquipmentRow}
        />
      ) : mode === 'consumables' ? (
        <FlatList
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={7}
          testID="native-database-results"
          data={visibleConsumables}
          keyExtractor={(item) => `c:${item.id}`}
          keyboardShouldPersistTaps="handled"
          refreshing={refreshing}
          onRefresh={() => { void loadContent(true); }}
          contentContainerStyle={visibleConsumables.length ? [styles.listContent, { paddingBottom: emptyListInset }] : [styles.emptyContent, { paddingBottom: emptyListInset }]}
          ListEmptyComponent={<Text style={[styles.empty, { color: tokens.textSecondary }]}>{emptyMessage}</Text>}
          renderItem={renderConsumableRow}
        />
      ) : (
        <FlatList
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={7}
          testID="native-database-results"
          data={acts}
          keyExtractor={actKey}
          keyboardShouldPersistTaps="handled"
          refreshing={refreshing}
          onRefresh={() => { void loadContent(true); }}
          contentContainerStyle={acts.length ? [styles.listContent, { paddingBottom: emptyListInset }] : [styles.emptyContent, { paddingBottom: emptyListInset }]}
          ListEmptyComponent={<Text style={[styles.empty, { color: tokens.textSecondary }]}>{emptyMessage}</Text>}
          renderItem={renderEquipmentAct}
        />
      )}
      {mode === 'equipment' && selectedEquipment.length > 0 ? (
        <View testID="native-database-selection" style={[styles.selectionPanel, { backgroundColor: tokens.panelInset, borderColor: tokens.border, paddingBottom: emptyListInset }]}>
          <View style={styles.selectionHeader}>
            <Text accessibilityLiveRegion="polite" style={[styles.selectionTitle, { color: tokens.textPrimary }]}>Выбрано: {selectedEquipment.length}</Text>
            <Pressable testID="native-database-selection-clear" accessibilityRole="button" accessibilityLabel="Снять выбор со всех карточек" onPress={() => { setSelectedInvNos(new Set()); setSelectionRequested(false); }} style={styles.selectionClear}>
              <MaterialCommunityIcons name="close" size={19} color={tokens.iconMuted} />
              <Text style={[styles.selectionClearText, { color: tokens.textSecondary }]}>Снять</Text>
            </Pressable>
          </View>
          <ScrollView style={styles.selectionActions} keyboardShouldPersistTaps="handled">
            <NativeEquipmentActions
              equipment={selectedEquipment[0]}
              targets={selectedEquipment}
              databaseId={currentDatabase?.id}
              databases={databases}
              canWrite={canWrite}
              canDeleteEquipment={canDeleteEquipment}
              canDeleteEquipmentHistory={canDeleteEquipmentHistory}
              allowWorkActions
              offline={offlineMode}
              surface="general"
              tokens={tokens}
              testIDPrefix="native-database-bulk"
              onChanged={(kind, result, context) => recordTransferChange(bulkChangesRef, kind, result, context)}
              onClosed={(result) => {
                const queue = bulkChangesRef.current;
                bulkChangesRef.current = null;
                if (result && !result.failed_count) {
                  setSelectedInvNos(new Set());
                  setSelectionRequested(false);
                }
                flushTransferChanges(queue);
              }}
              onDeleted={(invNos) => {
                setNotice(invNos.length > 1 ? `Удалено карточек: ${invNos.length}.` : `Оборудование ${invNos[0]} удалено.`);
              }}
            />
          </ScrollView>
        </View>
      ) : null}

      <NativeDatabasePickerSheet
        visible={databasePickerOpen}
        subtitle="Инвентарь и поиск переключатся на выбранную базу"
        options={databases}
        currentId={currentDatabase?.id}
        locked={Boolean(currentDatabase?.locked)}
        switching={Boolean(switchingDatabase)}
        switchingId={switchingDatabase || null}
        accentColor={accentColor}
        tokens={tokens}
        onClose={() => setDatabasePickerOpen(false)}
        onSelect={(database) => {
          void changeDatabase(database.id).then((changed) => {
            if (changed) setDatabasePickerOpen(false);
          });
        }}
      />
      <Modal
        visible={Boolean(quantityItem)}
        transparent
        animationType="fade"
        onRequestClose={() => { if (!quantityBusy) setQuantityItem(null); }}
        accessibilityViewIsModal
      >
        <KeyboardAvoidingView style={styles.modalBackdrop} {...chatKeyboardAvoidingProps()}>
          <View style={[styles.quantityDialog, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}> 
            <Text accessibilityRole="header" style={[styles.quantityTitle, { color: tokens.textPrimary }]}>Остаток расходника</Text>
            <Text numberOfLines={2} style={[styles.quantityDescription, { color: tokens.textSecondary }]}>{quantityItem?.model_name || quantityItem?.type_name || quantityItem?.inv_no}</Text>
            <TextInput
              testID="native-consumable-quantity-input"
              value={quantityDraft}
              onChangeText={setQuantityDraft}
              editable={!quantityBusy}
              keyboardType="number-pad"
              accessibilityLabel="Новое количество"
              style={[styles.quantityInput, { color: tokens.textPrimary, borderColor: tokens.border, backgroundColor: tokens.pageBg }]}
            />
            <View style={styles.dialogActions}>
              <Pressable disabled={quantityBusy} accessibilityRole="button" onPress={() => setQuantityItem(null)} style={styles.dialogButton}><Text style={[styles.dialogButtonText, { color: tokens.textSecondary }]}>Отмена</Text></Pressable>
              <Pressable testID="native-consumable-quantity-save" disabled={quantityBusy || !quantityDraft.trim()} accessibilityRole="button" accessibilityState={{ disabled: quantityBusy || !quantityDraft.trim() }} onPress={() => { void saveQuantity(); }} style={[styles.dialogButton, { backgroundColor: tokens.primary }]}>
                {quantityBusy ? <ActivityIndicator size="small" color="#fff" /> : <Text style={[styles.dialogButtonText, { color: '#fff' }]}>Сохранить</Text>}
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
      <Modal
        visible={Boolean(deleteItem)}
        transparent
        animationType="fade"
        onRequestClose={() => { if (!deleteBusy) setDeleteItem(null); }}
        accessibilityViewIsModal
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.quantityDialog, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}> 
            <Text accessibilityRole="header" style={[styles.quantityTitle, { color: tokens.error }]}>Удалить расходник?</Text>
            <Text style={[styles.quantityDescription, { color: tokens.textSecondary }]}>{deleteItem?.model_name || deleteItem?.type_name || deleteItem?.inv_no}</Text>
            <Text style={[styles.deleteHint, { color: tokens.textSecondary }]}>Удаление необратимо. Сервер отклонит запрос, если позиция связана с другими данными.</Text>
            <View style={styles.dialogActions}>
              <Pressable disabled={deleteBusy} accessibilityRole="button" onPress={() => setDeleteItem(null)} style={styles.dialogButton}><Text style={[styles.dialogButtonText, { color: tokens.textSecondary }]}>Отмена</Text></Pressable>
              <Pressable testID="native-consumable-delete-confirm" disabled={deleteBusy} accessibilityRole="button" accessibilityState={{ disabled: deleteBusy }} onPress={() => { void confirmDeleteConsumable(); }} style={[styles.dialogButton, { backgroundColor: tokens.error }]}> 
                {deleteBusy ? <ActivityIndicator size="small" color="#fff" /> : <Text style={[styles.dialogButtonText, { color: '#fff' }]}>Удалить</Text>}
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
      <Modal
        visible={Boolean(scanCard) || scanCardBusy}
        transparent
        animationType="fade"
        onRequestClose={closeScanCard}
        accessibilityViewIsModal
      >
        <KeyboardAvoidingView style={[styles.modalBackdrop, styles.scanBackdrop]} {...chatKeyboardAvoidingProps()}>
          <View style={[styles.scanDialog, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}>
            {scanCard ? (
              <>
                <View style={[styles.scanHeader, { borderColor: tokens.borderSoft }]}>
                  <Text accessibilityRole="header" style={[styles.scanHeading, { color: tokens.textPrimary }]}>
                    {!canWrite || offlineMode ? 'Расходник' : consumeDisabled || retryId ? 'Списание расходника' : 'Подтвердите списание'}
                  </Text>
                  <Pressable accessibilityRole="button" accessibilityLabel="Закрыть карточку расходника"
                    disabled={scanCardBusy} onPress={closeScanCard} style={styles.scanCardMfuClear}>
                    <MaterialCommunityIcons name="close" size={24} color={tokens.iconMuted} />
                  </Pressable>
                </View>
                <ScrollView ref={scanBody} style={{ flexGrow: 0 }} contentContainerStyle={styles.scanBody}
                  keyboardShouldPersistTaps="handled">
                  {consumeError ? (
                    <Text accessibilityRole="alert" accessibilityLiveRegion="assertive"
                      style={[styles.scanProblem, { backgroundColor: tokens.errorSoft, color: tokens.error }]}>
                      {consumeError.message}
                      {retryId ? ' Повторите запрос в этой карточке. Новое сканирование начнёт отдельное списание.' : ''}
                    </Text>
                  ) : null}
                  <Text style={[styles.quantityTitle, { color: tokens.textPrimary }]}>
                    {scanCard.model_name || scanCard.part_no || scanCard.type_name || 'Расходник'}
                  </Text>
                  <Text style={[styles.scanMeta, { color: tokens.textSecondary }]}>
                    {[otherDatabase, scanCard.inv_no ? `Инв. № ${scanCard.inv_no}` : `ID ${scanCard.id}`,
                      !supplyType || !canWrite ? scanCard.type_name : null,
                      scanCard.branch_name, scanCard.location_name].filter(Boolean).join(' · ')}
                  </Text>
                  <View style={[styles.scanStock, { backgroundColor: tokens.panelInset }]}>
                    <View style={styles.scanGrow}>
                      <Text style={[styles.scanCardCompatTitle, { color: tokens.textSecondary }]}>В наличии</Text>
                      <Text style={[styles.scanCardQty, { color: scanCard.qty > 0 ? tokens.textPrimary : tokens.error }]}>
                        {scanCard.qty} шт.
                      </Text>
                    </View>
                    {canWrite && !offlineMode && !retryId && scanCard.qty > 0 ? (
                      <>
                        <MaterialCommunityIcons name="arrow-right" size={20} color={tokens.iconMuted} />
                        <View style={styles.scanGrow}>
                          <Text style={[styles.scanCardCompatTitle, { color: tokens.textSecondary }]}>После списания</Text>
                          <Text style={[styles.scanCardQty, { color: accentColor }]}>{scanCard.qty - 1} шт.</Text>
                        </View>
                      </>
                    ) : null}
                  </View>
                  {canWrite && !requiresMfu ? (
                    <Pressable accessibilityRole="button" disabled={selectionLocked || offlineMode} onPress={() => setSupplyType('printer_consumable')} style={styles.dialogButton}>
                      <Text style={[styles.dialogButtonText, { color: accentColor }]}>Установить в МФУ</Text>
                    </Pressable>
                  ) : null}
                  {canWrite && supplyType ? (
                    <View style={styles.scanCardMfu}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Изменить тип расходника"
                        accessibilityState={{ expanded: editingSupplyType }}
                        disabled={selectionLocked}
                        onPress={() => setEditingSupplyType(value => !value)}
                        style={[styles.scanCardMfuInputRow, { minHeight: 44 }]}
                      >
                        <Text style={[styles.scanCardCompatText, { flex: 1, color: tokens.textPrimary }]}>
                          {PRINTER_SUPPLY_LABELS[supplyType]}
                        </Text>
                        <Text style={[styles.dialogButtonText, { color: accentColor }]}>{editingSupplyType ? 'Свернуть' : 'Изменить'}</Text>
                      </Pressable>
                      {editingSupplyType ? (
                        <View style={styles.componentOptions}>
                          {PRINTER_SUPPLY_TYPES.map(type => {
                            const selected = supplyType === type;
                            return (
                              <Pressable key={type} accessibilityRole="radio" accessibilityState={{ checked: selected }}
                                disabled={selectionLocked} onPress={() => {
                                  setSupplyType(type);
                                  setEditingSupplyType(false);
                                }}
                                style={[styles.dialogButton, { backgroundColor: selected ? accentColor : tokens.panelInset }]}>
                                <Text style={[styles.dialogButtonText, { color: selected ? '#fff' : tokens.textPrimary }]}>{PRINTER_SUPPLY_LABELS[type]}</Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                  {canWrite && requiresMfu ? (
                    <View style={styles.scanCardMfu}>
                      <Text style={[styles.scanCardCompatTitle, { color: tokens.textSecondary }]}>МФУ для списания</Text>
                      {scanCardMfu ? (
                        <View style={[styles.scanCardMfuSelected, { borderColor: accentColor, backgroundColor: tokens.panelInset }]}>
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Text style={[styles.scanCardCompatText, { color: tokens.textPrimary }]}>{scanCardMfu.model_name || 'МФУ'}</Text>
                            <Text style={[styles.deleteHint, { color: tokens.textSecondary, marginTop: 2 }]}>{mfuSubtitle(scanCardMfu)}</Text>
                          </View>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="Выбрать другую МФУ"
                            disabled={selectionLocked}
                            onPress={() => setScanCardMfu(null)}
                            style={styles.scanCardMfuClear}
                          >
                            <MaterialCommunityIcons color={tokens.textSecondary} name="pencil-outline" size={20} />
                          </Pressable>
                        </View>
                      ) : (
                        <>
                          <View style={styles.scanCardMfuInputRow}>
                            <TextInput
                              accessibilityLabel="Поиск МФУ"
                              editable={!scanCardBusy}
                              onChangeText={setScanCardMfuQuery}
                              placeholder="Модель, инв. №, серийник или локация"
                              placeholderTextColor={tokens.textTertiary}
                              style={[styles.scanCardMfuInput, styles.scanCardMfuInputFlex, { backgroundColor: tokens.pageBg, borderColor: tokens.border, color: tokens.textPrimary }]}
                              value={scanCardMfuQuery}
                            />
                            <Pressable
                              testID="native-scan-mfu-qr"
                              accessibilityRole="button"
                              accessibilityLabel="Сканировать QR МФУ"
                              disabled={scanCardBusy || offlineMode}
                              onPress={openMfuScannerForCard}
                              style={[styles.scanCardMfuScan, { borderColor: tokens.border, backgroundColor: tokens.panelInset }]}
                            >
                              <MaterialCommunityIcons name="qrcode-scan" size={20} color={accentColor} />
                            </Pressable>
                          </View>
                          {(() => {
                            if (offlineMode) {
                              return <Text style={[styles.deleteHint, { color: tokens.textSecondary }]}>Для поиска МФУ нужна сеть.</Text>;
                            }
                            const rows = mfuQuery ? scanCardMfuResults : scanCardMfuSuggested;
                            if (rows === null || (mfuQuery && mfuQuery !== debouncedMfuQuery)) {
                              return <Text style={[styles.deleteHint, { color: tokens.textSecondary }]}>Ищем МФУ…</Text>;
                            }
                            if (rows === 'error') {
                              return (
                                <View>
                                  <Text accessibilityRole="alert" style={[styles.deleteHint, { color: tokens.error }]}>
                                    Не удалось загрузить список МФУ.
                                  </Text>
                                  <Pressable
                                    accessibilityLabel="Повторить поиск МФУ"
                                    accessibilityRole="button"
                                    style={styles.dialogButton}
                                    onPress={() => setMfuSearchAttempt(attempt => attempt + 1)}>
                                    <Text style={[styles.dialogButtonText, { color: accentColor }]}>Повторить поиск МФУ</Text>
                                  </Pressable>
                                </View>
                              );
                            }
                            if (!rows.length) {
                              return (
                                <Text style={[styles.deleteHint, { color: tokens.textTertiary }]}>
                                  {mfuQuery
                                    ? 'МФУ не найдены — уточните запрос.'
                                    : 'Выберите МФУ через поиск — без неё списание недоступно.'}
                                </Text>
                              );
                            }
                            return (
                              <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled style={styles.scanCardMfuList}>
                                {!mfuQuery ? (
                                  <Text style={[styles.deleteHint, { color: tokens.textTertiary, marginBottom: 4 }]}>Подходящие МФУ:</Text>
                                ) : null}
                                {rows.map((mfu) => (
                                  <Pressable
                                    accessibilityRole="button"
                                    disabled={scanCardBusy}
                                    key={mfuKey(mfu)}
                                    onPress={() => { Keyboard.dismiss(); setScanCardMfu(mfu); }}
                                    style={({ pressed }) => [
                                      styles.scanCardMfuRow,
                                      { backgroundColor: tokens.panelInset, borderColor: tokens.borderSoft, opacity: pressed ? 0.7 : 1 },
                                    ]}
                                  >
                                    <Text style={[styles.scanCardCompatText, { color: tokens.textPrimary }]}>{mfu.model_name || 'МФУ'}</Text>
                                    <Text style={[styles.deleteHint, { color: tokens.textSecondary, marginTop: 1 }]}>{mfuSubtitle(mfu)}</Text>
                                  </Pressable>
                                ))}
                              </ScrollView>
                            );
                          })()}
                        </>
                      )}
                    </View>
                  ) : null}
                  {supplyType === 'cartridge' && scanCard.model_name ? (
                    <View style={styles.scanCardCompat}>
                      <Text style={[styles.scanCardCompatTitle, { color: tokens.textSecondary }]}>Совместимые модели</Text>
                      {scanCardPrinters === null ? (
                        <Text style={[styles.scanMeta, { color: tokens.textTertiary }]}>Проверяем совместимость…</Text>
                      ) : scanCardPrinters.length ? (
                        <Text style={[styles.scanCardCompatText, { color: tokens.textPrimary }]}>
                          {scanCardPrinters.join(', ')}
                        </Text>
                      ) : (
                        <Text style={[styles.scanMeta, { color: tokens.textTertiary }]}>Нет данных о совместимости.</Text>
                      )}
                    </View>
                  ) : null}
                  <View style={styles.scanTools}>
                    <Pressable
                      testID="native-consumable-scan-print-qr"
                      disabled={scanCardBusy || qrPrintBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Печать QR расходника"
                      accessibilityState={{ disabled: scanCardBusy || qrPrintBusy }}
                      onPress={printScanCardQr}
                      style={styles.scanTool}
                    >
                      <Text style={[styles.dialogButtonText, { color: accentColor }]}>Печать QR</Text>
                    </Pressable>
                    {canWrite ? (
                      <Pressable
                        disabled={selectionLocked || offlineMode}
                        accessibilityRole="button"
                        accessibilityLabel={`Установить остаток ${scanCard.model_name || 'расходника'}`}
                        onPress={() => {
                          const target = scanCard;
                          const targetDatabaseId = scanCardDbId;
                          closeScanCard();
                          editConsumableQuantity(target, targetDatabaseId || undefined);
                        }}
                        style={styles.scanTool}
                      >
                        <Text style={[styles.dialogButtonText, { color: accentColor }]}>Изменить остаток</Text>
                      </Pressable>
                    ) : null}
                  </View>
                </ScrollView>
                <View style={[styles.scanFooter, { borderColor: tokens.borderSoft }]}>
                  <Pressable disabled={scanCardBusy} accessibilityRole="button" onPress={closeScanCard}
                    style={[styles.scanAction, { backgroundColor: tokens.panelInset, opacity: scanCardBusy ? 0.55 : 1 }]}>
                    <Text style={[styles.dialogButtonText, { color: tokens.textPrimary }]}>
                      {canWrite && !offlineMode && !retryId ? 'Отмена' : 'Закрыть'}
                    </Text>
                  </Pressable>
                  {canWrite && !offlineMode ? (
                    <Pressable
                      testID="native-consumable-scan-consume"
                      disabled={consumeDisabled}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: consumeDisabled, busy: scanCardBusy }}
                      accessibilityLabel={scanCardBusy ? 'Списываем…' : retryId ? 'Повторить запрос' : `Списать 1 штуку ${scanCard.model_name || 'расходника'}`}
                      onPress={() => { void consumeFromScanCard(); }}
                      style={[styles.scanAction, styles.scanPrimary, { backgroundColor: tokens.primary, opacity: consumeDisabled && !scanCardBusy ? 0.55 : 1 }]}
                    >
                      {scanCardBusy ? <ActivityIndicator size="small" color="#fff" /> : null}
                      <Text accessibilityLiveRegion="polite" style={[styles.dialogButtonText, styles.scanSubmitText]}>
                        {scanCardBusy ? 'Списываем…' : retryId ? 'Повторить запрос' : 'Списать 1 шт.'}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </>
            ) : (
              <View style={styles.scanCardCenter}>
                <ActivityIndicator color={accentColor} />
              </View>
            )}
          </View>
        </KeyboardAvoidingView>
      </Modal>
      <NativeDatabaseCreateModal
        visible={createOpen}
        initialKind={mode === 'consumables' ? 'consumable' : 'equipment'}
        databaseId={currentDatabase?.id}
        tokens={tokens}
        onClose={() => setCreateOpen(false)}
        onCreated={async (message, createdInvNo) => {
          setNotice(message);
          await loadContent(true);
          if (createdInvNo && mode === 'equipment') openEquipment(createdInvNo);
        }}
      />
      <NativeDatabaseActUploadModal
        visible={uploadActOpen}
        databaseId={currentDatabase?.id}
        offline={offlineMode}
        tokens={tokens}
        onClose={() => setUploadActOpen(false)}
        onCommitted={async (message) => {
          setNotice(message);
          await loadContent(true);
          if (currentDatabase?.id) {
            const latest = await listRecentEquipmentActs(8, currentDatabase.id).catch(() => []);
            setRecentActs(latest);
          }
        }}
      />
      {scanBatchOpen && scanBatchItems.length ? (
        <View testID="native-database-scan-batch" style={[styles.selectionPanel, { backgroundColor: tokens.panelInset, borderColor: tokens.border, paddingBottom: emptyListInset }]}>
          <View style={styles.selectionHeader}>
            <Text accessibilityLiveRegion="polite" style={[styles.selectionTitle, { color: tokens.textPrimary }]}>Выбрано: {scanBatchItems.length}</Text>
            <Pressable
              testID="native-database-scan-batch-cancel"
              accessibilityRole="button"
              accessibilityLabel="Отменить список сканированных"
              onPress={requestScanBatchDiscard}
              style={styles.selectionClear}
            >
              <MaterialCommunityIcons name="close" size={19} color={tokens.iconMuted} />
              <Text style={[styles.selectionClearText, { color: tokens.textSecondary }]}>Отменить</Text>
            </Pressable>
          </View>
          <ScrollView style={styles.selectionList} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
            {scanBatchItems.map((item) => (
              <View key={item.invNo} testID={`native-database-scan-batch-row-${item.invNo}`} style={[styles.scanBatchRow, { borderColor: tokens.borderSoft }]}>
                <View style={styles.scanBatchRowText}>
                  <Text numberOfLines={1} style={[styles.scanBatchRowTitle, { color: tokens.textPrimary }]}>
                    {item.equipment ? equipmentTitle(item.equipment) : `Инв. № ${item.invNo}`}
                  </Text>
                  <Text numberOfLines={1} style={[styles.scanBatchRowMeta, { color: item.equipment ? tokens.textSecondary : tokens.error }]}>
                    {item.equipment
                      ? `Инв. № ${item.invNo}${item.equipment.employee_name ? ` · ${item.equipment.employee_name}` : ''}`
                      : (item.status === 'offline-missing' ? 'Нет данных офлайн' : 'Не найдено')}
                  </Text>
                </View>
                <Pressable
                  testID={`native-database-scan-batch-remove-${item.invNo}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Убрать ${item.invNo} из списка`}
                  hitSlop={8}
                  onPress={() => scanBatchRemove(item.invNo)}
                  style={styles.scanBatchRowRemove}
                >
                  <MaterialCommunityIcons name="close" size={18} color={tokens.iconMuted} />
                </Pressable>
              </View>
            ))}
          </ScrollView>
          {offlineMode ? (
            <Text style={[styles.scanBatchOffline, { color: tokens.textSecondary }]}>Нужна сеть</Text>
          ) : null}
          {scanBatchReadyItems.length ? (
            <ScrollView style={styles.selectionActions} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
              <NativeEquipmentActions
                equipment={scanBatchReadyItems[0].equipment!}
                targets={scanBatchReadyItems.map((item) => item.equipment!)}
                databaseId={scanBatchItems[0]?.databaseId}
                canWrite={canWrite}
                canDeleteEquipment={false}
                offline={offlineMode}
                surface="general"
                tokens={tokens}
                testIDPrefix="native-database-scan-batch"
                onChanged={(kind, result, context) => recordTransferChange(scanChangesRef, kind, result, context)}
                onClosed={handleScanBatchClosed}
                onDeleted={() => undefined}
              />
            </ScrollView>
          ) : null}
        </View>
      ) : null}
      <NativeDatabaseQrScannerModal
        visible={qrScannerOpen}
        tokens={tokens}
        continuous={canWrite}
        cameraRef={scanCameraRef}
        cameraPaused={scanCameraPaused}
        photoMode={scanPhoto.active}
        fitPhotoFrame={scanPhoto.active && scanCaptureMode === 'scanner'}
        overlay={canWrite ? (
          scanPhoto.active ? (
            // Панель внизу камеры: при крупном шрифте она выше половины экрана —
            // ограничиваем высоту и даём прокрутку, видоискатель остаётся видимым.
            <ScrollView
              style={{ maxHeight: Math.round(windowHeight * 0.55), flexGrow: 0 }}
              contentContainerStyle={{ flexGrow: 0 }}
              keyboardShouldPersistTaps="handled"
            >
            <ScanPhotoSessionPanel
              tokens={tokens}
              title={scanPhoto.target?.title || ''}
              invNo={scanPhoto.target?.invNo || ''}
              uploaded={scanPhoto.uploadedCount}
              pending={scanPhoto.pendingCount}
              failed={scanPhoto.failedCount}
              saving={scanPhoto.savingCount}
              lastError={scanPhoto.lastError}
              offline={offlineMode}
              capturing={scanPhotoCapturing || Boolean(scanPendingShot)}
              preview={scanPendingShot ? { uri: scanPendingShot.uri, busy: scanPendingShot.busy } : null}
              previewEnabled={scanPhotoPreviewOn}
              onTogglePreview={() => setScanPhotoPreviewOn((current) => !current)}
              onPreviewRotate={(degrees) => { void handleScanShotRotate(degrees); }}
              onPreviewAccept={handleScanShotAccept}
              onPreviewRetake={() => setScanPendingShot(null)}
              onCapture={() => {
                if (scanCaptureMode === 'system') void handleScanSystemCapture();
                else void handleScanPhotoCapture();
              }}
              captureMode={scanCaptureMode}
              onToggleCaptureMode={handleToggleScanCaptureMode}
              // Без скобок сюда попадал объект события вместо цели — повтор молча не срабатывал.
              onRetry={() => scanPhoto.retryFailed()}
              onDiscardFailed={() => {
                const doomed = scanPhoto.target;
                if (!doomed) return;
                Alert.alert(
                  'Удалить незагруженные фото?',
                  'Снимки, которые не удалось отправить, будут удалены с устройства без возможности восстановления.',
                  [
                    { text: 'Отмена', style: 'cancel' },
                    { text: 'Удалить', style: 'destructive', onPress: () => scanPhoto.discardFailed(doomed) },
                  ],
                );
              }}
              onExit={scanPhoto.stop}
            />
            </ScrollView>
          ) : pairScan.active ? (
            <NativeConsumablePairPanel
              tokens={tokens}
              consumable={pairScan.consumable}
              mfu={pairScan.mfu}
              busy={pairScan.busy}
              expanded={pairScanExpanded}
              onChooseMfu={() => {
                if (pairScan.consumable) finishPairScan(pairScan.consumable, null, pairScan.databaseId);
              }}
              onToggleExpanded={() => setPairScanExpanded((value) => !value)}
              onCancel={() => setPairScanTracked(EMPTY_PAIR_SCAN)}
            />
          ) : (
            <View>
              <Pressable
                testID="native-scan-photo-mode-start"
                accessibilityRole="button"
                accessibilityLabel="Режим быстрых фото по QR"
                onPress={() => {
                  scanBatchClear();
                  scanPhoto.start();
                }}
                style={[styles.pairModeButton, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderStrong }]}
              >
                <MaterialCommunityIcons name="camera-burst" size={18} color={accentColor} />
                <Text style={[styles.pairModeButtonText, { color: tokens.textPrimary }]}>Быстрые фото по QR</Text>
              </Pressable>
              {offlineMode ? null : (
                <Pressable
                  testID="native-pair-mode-start"
                  accessibilityRole="button"
                  accessibilityLabel="Режим списания расходника в МФУ"
                  onPress={() => {
                    scanBatchClear();
                    setPairScanExpanded(true);
                    setPairScanTracked({ active: true, consumable: null, mfu: null, busy: false, databaseId: currentDatabase?.id || '' });
                  }}
                  style={[styles.pairModeButton, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderStrong }]}
                >
                  <MaterialCommunityIcons name="swap-horizontal" size={18} color={accentColor} />
                  <Text style={[styles.pairModeButtonText, { color: tokens.textPrimary }]}>Списание расходника в МФУ</Text>
                </Pressable>
              )}
              <NativeScanBatchPanel
                tokens={tokens}
                items={scanBatchItems}
                expanded={scanBatchExpanded}
                highlightInvNo={scanDupHighlight}
                offline={offlineMode}
                onToggleExpanded={() => setScanBatchExpanded((value) => !value)}
                onOpen={(item) => {
                  if (scanBatchItems.length === 1) scanBatchClear();
                  void openEquipmentFromQr({ inventoryNumber: item.invNo, databaseId: item.databaseId });
                }}
                onCollapse={() => setScanBatchExpanded(false)}
                onRemove={scanBatchRemove}
                onActions={() => {
                  if (offlineMode || !scanBatchReadyItems.length) return;
                  setQrScannerOpen(false);
                  setScanBatchOpen(true);
                }}
              />
            </View>
          )
        ) : null}
        onClose={requestScannerClose}
        onScanned={handleScannerScan}
      />
    </AccountScreenScaffold>
    <NativeToastHost muted={qrScannerOpen} />
    </>
  );
}

const styles = StyleSheet.create({
  headerAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  headerDatabaseSelector: { minHeight: 44, maxWidth: 184, borderRadius: 12, borderWidth: 1, paddingHorizontal: 9, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 6 },
  headerDatabaseText: { flexShrink: 1, fontSize: 12, lineHeight: 16, fontWeight: '800' },
  warning: { marginBottom: 7, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  error: { marginBottom: 7, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  notice: { marginBottom: 7, fontSize: 12, lineHeight: 17, fontWeight: '600' },
  recentSection: { marginBottom: 4 },
  recentToggle: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
  selectionActions: { maxHeight: 150 },
  recentLabel: { flexShrink: 1, fontSize: 12, lineHeight: 17, fontWeight: '800' },
  recentStrip: { gap: 8, paddingRight: 20, paddingBottom: 2 },
  recentCard: { width: 184, minHeight: 68, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 9, justifyContent: 'center' },
  recentTitle: { fontSize: 13, lineHeight: 17, fontWeight: '800' },
  recentMeta: { marginTop: 3, fontSize: 11, lineHeight: 15 },
  modeTabs: { minHeight: 48, borderRadius: 12, padding: 3, flexDirection: 'row', alignItems: 'stretch', marginBottom: 9 },
  modeTabsStacked: { flexDirection: 'column' },
  modeTabStacked: { flex: 0 },
  modeTab: { flex: 1, minHeight: 42, borderRadius: 10, paddingHorizontal: 4, paddingVertical: 7, alignItems: 'center', justifyContent: 'center' },
  modeText: { flexShrink: 1, textAlign: 'center', fontSize: 13, lineHeight: 17, fontWeight: '800' },
  searchRow: { flexDirection: 'row', alignItems: 'stretch', gap: 7 },
  searchBox: { flex: 1, minWidth: 0 },
  searchAction: { width: 48, minHeight: 48, borderRadius: 13, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  toolbar: { marginVertical: 6, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'stretch', gap: 8 },
  toolbarAction: { flexGrow: 1, paddingHorizontal: 8, minWidth: 0 },
  moreAction: { width: 44, paddingHorizontal: 0, marginLeft: 'auto' },
  countRow: { flexGrow: 1, alignSelf: 'center', minHeight: 28, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  count: { flexGrow: 1, fontSize: 12, lineHeight: 17, fontWeight: '700', fontVariant: ['tabular-nums'] },
  countActions: { marginTop: 8, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  resultAction: { minHeight: 44, maxWidth: '100%', borderRadius: 11, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 },
  resultActionText: { flexShrink: 1, textAlign: 'center', fontSize: 12, lineHeight: 16, fontWeight: '800' },
  selectionPanel: { borderWidth: 1, borderRadius: 14, padding: 11, marginTop: 9 },
  selectionList: { maxHeight: 168 },

  scanBatchRow: { minHeight: 44, borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: 5, flexDirection: 'row', alignItems: 'center' },
  scanBatchRowText: { flex: 1, minWidth: 0 },
  scanBatchRowTitle: { fontSize: 13, lineHeight: 17, fontWeight: '800' },
  scanBatchRowMeta: { marginTop: 1, fontSize: 11, lineHeight: 15, fontWeight: '600' },
  scanBatchRowRemove: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  scanBatchOffline: { marginTop: 4, fontSize: 12, lineHeight: 16, fontWeight: '700', textAlign: 'right' },
  selectionHeader: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  selectionTitle: { fontSize: 14, fontWeight: '900' },
  selectionClear: { minHeight: 44, paddingHorizontal: 8, flexDirection: 'row', alignItems: 'center', gap: 5 },
  selectionClearText: { fontSize: 12, fontWeight: '800' },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  listContent: { paddingBottom: 8 },
  emptyContent: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  empty: { textAlign: 'center', fontSize: 14, lineHeight: 20 },
  footer: { paddingVertical: 16 },

  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.42)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  quantityDialog: { width: '100%', maxWidth: 420, borderWidth: 1, borderRadius: 18, padding: 18 },
  quantityTitle: { fontSize: 18, fontWeight: '900' },
  quantityDescription: { marginTop: 5, fontSize: 13, lineHeight: 18 },
  deleteHint: { marginTop: 9, fontSize: 12, lineHeight: 17 },
  quantityInput: { minHeight: 50, marginTop: 16, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, fontSize: 18, fontWeight: '800' },
  receipt: { flexDirection: 'row', alignItems: 'center', gap: 9, borderRadius: 14, borderWidth: 1, paddingLeft: 12, paddingRight: 4, paddingVertical: 9, marginBottom: 10 },
  receiptHeading: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 12, rowGap: 2, alignItems: 'center' },
  scanBackdrop: { paddingHorizontal: 16, paddingVertical: 12 },
  scanDialog: { width: '100%', maxWidth: 460, maxHeight: '100%', borderWidth: 1, borderRadius: 20, overflow: 'hidden' },
  scanHeader: { flexDirection: 'row', alignItems: 'center', paddingLeft: 16, paddingRight: 6, paddingVertical: 5, borderBottomWidth: 1 },
  scanHeading: { flex: 1, fontSize: 17, fontWeight: '800' },
  scanBody: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 6 },
  scanMeta: { fontSize: 12, lineHeight: 17, marginTop: 3 },
  scanProblem: { fontSize: 13, lineHeight: 18, fontWeight: '600', padding: 10, borderRadius: 10, marginBottom: 12 },
  scanStock: { marginTop: 12, borderRadius: 12, padding: 12, flexDirection: 'row', alignItems: 'center', gap: 12 },
  scanGrow: { flex: 1, minWidth: 0 },
  scanCardQty: { marginTop: 3, fontSize: 20, fontWeight: '900', fontVariant: ['tabular-nums'] },
  scanTools: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 20, marginTop: 8 },
  scanTool: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 2 },
  scanFooter: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, padding: 12, borderTopWidth: 1 },
  scanAction: { flexGrow: 1, flexBasis: 90, alignItems: 'center', justifyContent: 'center', minHeight: 48, borderRadius: 12, paddingHorizontal: 8, paddingVertical: 8 },
  scanPrimary: { flexGrow: 2, flexBasis: 140, flexDirection: 'row', gap: 6 },
  scanSubmitText: { color: '#fff', textAlign: 'center', flexShrink: 1 },
  scanCardCenter: { alignItems: 'center', justifyContent: 'center', paddingVertical: 24 },
  scanCardCompat: { marginTop: 10, gap: 4 },
  scanCardCompatText: { fontSize: 13, lineHeight: 18, fontWeight: '700' },
  scanCardCompatTitle: { fontSize: 12, lineHeight: 16, fontWeight: '700' },
  scanCardMfu: { marginTop: 10, gap: 6 },
  scanCardMfuInput: { minHeight: 44, borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, fontSize: 14 },
  scanCardMfuInputRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  scanCardMfuInputFlex: { flex: 1, minWidth: 0 },
  scanCardMfuScan: { width: 46, height: 46, borderRadius: 10, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  pairModeButton: { minHeight: 46, marginHorizontal: 12, marginBottom: 8, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  pairModeButtonText: { fontSize: 13, fontWeight: '800' },
  scanCardMfuList: { maxHeight: 190, flexGrow: 0 },
  scanCardMfuRow: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, marginBottom: 6 },
  scanCardMfuSelected: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1.5, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8 },
  scanCardMfuClear: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  componentOptions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  dialogActions: { marginTop: 18, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 9 },
  dialogButton: { minWidth: 104, minHeight: 46, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14 },
  dialogButtonText: { fontSize: 13, fontWeight: '900' },
});
