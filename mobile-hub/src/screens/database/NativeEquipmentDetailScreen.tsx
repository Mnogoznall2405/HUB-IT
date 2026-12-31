import { SlidingTabs } from '../../components/ui/SlidingTabs';
import { NativeModal as Modal } from '../../components/ui/NativeModal';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { SafeAreaInsetsContext, initialWindowMetrics } from 'react-native-safe-area-context';
import * as Print from 'expo-print';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, KeyboardAvoidingView, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import {
  getCurrentDatabase,
  getEquipment,
  getEquipmentActs,
  getEquipmentHistory,
  getEquipmentWorkHistories,
  listEquipmentBranches,
  listEquipmentLocations,
  listEquipmentModels,
  listEquipmentStatuses,
  listEquipmentTypes,
  searchEquipmentOwners,
  switchDatabase,
  touchRecentEquipmentCard,
  updateEquipment,
  type EquipmentAct,
  type EquipmentDirectoryOption,
  type EquipmentModelOption,
  type EquipmentOwnerOption,
  type EquipmentRecord,
  type EquipmentStatusOption,
  type EquipmentTypeOption,
  type EquipmentUpdatePayload,
  type EquipmentWorkHistory,
  type EquipmentWorkKind,
} from '../../api/databaseApi';
import { formatApiError } from '../../api/formatError';
import { useAuth } from '../../auth/AuthContext';
import { getSessionGeneration } from '../../auth/tokenStore';
import {
  readNativeEntitySnapshot,
  readNativeSnapshot,
  writeNativeEntitySnapshot,
} from '../../cache/nativeSnapshotCache';
import { findNativeEquipmentCatalogItem, patchNativeEquipmentCatalogItem } from '../../cache/nativeEquipmentCatalogSnapshot';
import { chatKeyboardAvoidingProps } from '../../chat/chatKeyboard';
import { openExternalUrl } from '../../addressBook/messengerLinks';
import { NativeActionSheetDivider, NativeActionSheetItem, NativeEquipmentActionBar } from '../../components/database/NativeEquipmentActionBar';
import { NativeCopyableField, copyNativeFieldValue } from '../../components/database/NativeCopyableField';
import { NativeEquipmentActCard } from '../../components/database/NativeEquipmentActCard';
import { NativeEquipmentActions, type NativeEquipmentActionsHandle } from '../../components/database/NativeEquipmentActions';
import { NativeEquipmentOptionPicker, type NativeEquipmentPickerOption } from '../../components/database/NativeEquipmentOptionPicker';
import { NativeEquipmentPhotosSection } from '../../components/database/NativeEquipmentPhotosSection';
import { NativeEquipmentDescriptionField, NativeEquipmentSection } from '../../components/database/NativeEquipmentSection';
import { NativeEquipmentWorkHistoryCard } from '../../components/database/NativeEquipmentWorkHistoryCard';
import { NativeToastHost } from '../../components/nativeToast';
import { NativeEmployeeCompareSheet } from '../../components/warehouse1c/NativeEmployeeCompareSheet';
import { downloadEquipmentAct } from '../../database/nativeDatabaseFiles';
import { InventoryIcon } from '../../components/database/InventoryFeedback';
import {
  equipmentIcon,
  equipmentLocation,
  equipmentOwner,
  equipmentShareText,
  equipmentStatusTone,
  equipmentTitle,
  equipmentWorkKindLabel,
  equipmentWorkKinds,
  formatDatabaseDate,
  historyDate,
  historyDescription,
  historyTitle,
  isPrinterLikeEquipment,
  validateEquipmentDraft,
  type EquipmentDetailTab,
  type EquipmentStatusTone,
} from '../../database/nativeDatabaseModel';
import { nativeEquipmentDestination } from '../../database/nativeDatabaseFeature';
import { buildNativeEquipmentQrPrintHtml } from '../../database/nativeEquipmentQrPrint';
import {
  findSavedEquipmentResult,
  matchesEquipmentDetail,
  matchesEquipmentRecord,
  nativeEquipmentSnapshotKey,
  readSavedEquipmentList,
  updateNativeEquipmentDetailSnapshot,
  type NativeDatabaseBootstrapSnapshot,
  type NativeEquipmentDetailSnapshot,
} from '../../database/nativeDatabaseSnapshot';
import { openNativeFile } from '../../files/nativeAttachmentDownloads';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens } from '../../theme/workspaceTokens';
import {
  AccountField,
  AccountLoading,
  AccountScreenScaffold,
  AccountSectionCard,
} from '../account/AccountChrome';
import { goBackOrReplace } from '../account/accountBack';

// Display-only wrapping: long unbroken serial/token runs get zero-width break
// opportunities every 8 chars; clipboard and accessibility keep the raw value.
function breakLongTokens(value: string): string {
  return String(value || '').replace(/[^\s\u200b-]{8}(?=[^\s\u200b-])/gu, '$&\u200b');
}

function first(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value || '').trim();
}

function asDetailTab(value: string): EquipmentDetailTab {
  return value === 'works' || value === 'acts' || value === 'photos' || value === 'history' ? value : 'general';
}

function statusToneColor(tone: EquipmentStatusTone, tokens: ReturnType<typeof useWorkspaceTokens>): string {
  if (tone === 'success') return tokens.success;
  if (tone === 'info') return tokens.primary;
  if (tone === 'warning') return tokens.warning;
  if (tone === 'danger') return tokens.error;
  return tokens.textSecondary;
}

export function NativeEquipmentDetailScreen() {
  const params = useLocalSearchParams<{ invNo?: string | string[]; databaseId?: string | string[]; fromLocalSearch?: string | string[] }>();
  const { user, hasPermission } = useAuth();
  return <EquipmentDetailContent key={JSON.stringify([user?.id, first(params.invNo), first(params.databaseId), first(params.fromLocalSearch), hasPermission('database.read')])} />;
}

function EquipmentDetailContent() {
  const params = useLocalSearchParams<{
    invNo?: string | string[];
    databaseId?: string | string[];
    fromLocalSearch?: string | string[];
    tab?: string | string[];
  }>();
  const invNo = first(params.invNo);
  const requestedDatabaseId = first(params.databaseId);
  const fromLocalSearch = first(params.fromLocalSearch) === '1';
  const { user, hasPermission, offlineMode, checkServerNow } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const allowed = hasPermission('database.read');
  const requestRef = useRef(0);
  const detailFocusLoadedRef = useRef(false);
  const tabRequests = useRef(new Map<EquipmentDetailTab, number>());
  const appliedDetailSnapshotRef = useRef('');
  const detailWriteChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const queueDetailSnapshotWrite = useCallback((task: () => Promise<void>) => {
    const next = detailWriteChainRef.current.then(task, task);
    detailWriteChainRef.current = next;
    return next;
  }, []);
  const canWrite = hasPermission('database.write');
  const canViewWarehouse1C = hasPermission('warehouse_1c.read');
  // Как в вебе: отдельное право database.delete_equipment, а не только роль admin.
  const canDeleteEquipment = hasPermission('database.delete_equipment');
  const canDeleteEquipmentHistory = hasPermission('database.delete_equipment_history');
  const [tab, setTab] = useState<EquipmentDetailTab>(asDetailTab(first(params.tab)));
  const [databaseId, setDatabaseId] = useState(requestedDatabaseId);
  const currentDatabaseRef = useRef(requestedDatabaseId);
  const [equipment, setEquipment] = useState<EquipmentRecord | null>(null);
  const equipmentRef = useRef<EquipmentRecord | null>(null);
  useEffect(() => { equipmentRef.current = equipment; }, [equipment]);
  const [acts, setActs] = useState<EquipmentAct[]>([]);
  const [history, setHistory] = useState<Record<string, unknown>[]>([]);
  const [workHistory, setWorkHistory] = useState<EquipmentWorkHistory[]>([]);
  const [unavailableWorkKinds, setUnavailableWorkKinds] = useState<EquipmentWorkKind[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [tabLoading, setTabLoading] = useState(false);
  const [loadedTabs, setLoadedTabs] = useState<Set<EquipmentDetailTab>>(new Set());
  const [invalidatedTabs, setInvalidatedTabs] = useState<Set<'acts' | 'history'>>(new Set());
  const [worksSummaryFailed, setWorksSummaryFailed] = useState(false);
  const [busyAct, setBusyAct] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [tabError, setTabError] = useState('');
  const [editOpen, setEditOpen] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editConflict, setEditConflict] = useState(false);
  const [editError, setEditError] = useState('');
  const editSource = useRef<{ databaseId: string; invNo: string; revision: string; session: number } | null>(null);
  useEffect(() => () => { editSource.current = null; }, [requestedDatabaseId, invNo]);
  const [editDraft, setEditDraft] = useState<EquipmentUpdatePayload>({});
  const [initialDraft, setInitialDraft] = useState<EquipmentUpdatePayload | null>(null);
  const [pickerKind, setPickerKind] = useState<'status' | 'type' | 'model' | 'branch' | 'location' | null>(null);
  const [editModelsBusy, setEditModelsBusy] = useState(false);
  const [editLocationsBusy, setEditLocationsBusy] = useState(false);
  const [editOptionsBusy, setEditOptionsBusy] = useState(false);
  const [editBranches, setEditBranches] = useState<EquipmentDirectoryOption[]>([]);
  const [editLocations, setEditLocations] = useState<EquipmentDirectoryOption[]>([]);
  const [editTypes, setEditTypes] = useState<EquipmentTypeOption[]>([]);
  const [editModels, setEditModels] = useState<EquipmentModelOption[]>([]);
  const [editStatuses, setEditStatuses] = useState<EquipmentStatusOption[]>([]);
  const [ownerQuery, setOwnerQuery] = useState('');
  const [ownerOptions, setOwnerOptions] = useState<EquipmentOwnerOption[]>([]);
  const [employeeCompareOpen, setEmployeeCompareOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [qrPrinting, setQrPrinting] = useState(false);
  const [photosReloadKey, setPhotosReloadKey] = useState(0);
  const [detailSource, setDetailSource] = useState<'detail' | 'list' | null>(null);
  const [checkBusy, setCheckBusy] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const checkingRef = useRef(false);
  const actionsRef = useRef<NativeEquipmentActionsHandle>(null);
  const { width, fontScale } = useWindowLayout();
  const insets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const compact = width / Math.max(fontScale, 1) < 360;

  const checkConnection = useCallback(async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setCheckBusy(true);
    try {
      const online = await checkServerNow();
      setCheckFailed(!online);
    } catch {
      setCheckFailed(true);
    } finally {
      checkingRef.current = false;
      setCheckBusy(false);
    }
  }, [checkServerNow]);
  useEffect(() => { if (!offlineMode) setCheckFailed(false); }, [offlineMode]);

  const applyCachedDetail = useCallback((snapshot: NativeEquipmentDetailSnapshot, keepEquipment = false) => {
    currentDatabaseRef.current = snapshot.databaseId;
    setDatabaseId(snapshot.databaseId);
    if (!(keepEquipment && equipmentRef.current)) {
      equipmentRef.current = snapshot.equipment;
      setEquipment(snapshot.equipment);
    }
    setActs(snapshot.acts || []);
    setHistory(snapshot.history || []);
    setWorkHistory(snapshot.workHistory || []);
    setUnavailableWorkKinds(snapshot.unavailableWorkKinds || []);
    setLoadedTabs(new Set(snapshot.loadedTabs || []));
    setInvalidatedTabs(new Set(snapshot.invalidatedTabs || []));
  }, []);

  const ensureDatabase = useCallback(async (): Promise<string> => {
    const current = await getCurrentDatabase();
    if (!requestedDatabaseId || current.id === requestedDatabaseId) return current.id;
    if (current.locked) throw new Error(`Для пользователя закреплена база ${current.name}`);
    if (fromLocalSearch) throw new Error('Текущая база изменилась. Повторите поиск.');
    const switched = await switchDatabase(requestedDatabaseId);
    return switched.id;
  }, [fromLocalSearch, requestedDatabaseId]);

  const loadEquipment = useCallback(async (refresh = false) => {
    const lease = ++requestRef.current;
    const session = getSessionGeneration();
    const current = () => requestRef.current === lease && session === getSessionGeneration();
    if (!allowed || !invNo) {
      setLoading(false);
      return;
    }
    if (refresh) setRefreshing(true);
    else setLoading(true);
    setError('');
    const userId = Number(user?.id || 0);
    let cached: NativeEquipmentDetailSnapshot | null = null;
    let cachedDatabaseId = requestedDatabaseId;
    // A bare inventory number is not unique across catalogs. Only use the
    // last saved selection offline, never to guess the active server catalog.
    if (!cachedDatabaseId && !offlineMode) {
      try {
        cachedDatabaseId = await ensureDatabase();
      } catch (cause) {
        if (current()) {
          setError(formatApiError(cause, 'Не удалось определить каталог оборудования.'));
          setLoading(false);
          setRefreshing(false);
        }
        return;
      }
      if (!current()) return;
    } else if (!cachedDatabaseId && userId) {
      const bootstrap = await readNativeSnapshot<NativeDatabaseBootstrapSnapshot>('database-bootstrap', userId).catch(() => null);
      if (!current()) return;
      cachedDatabaseId = bootstrap?.data.currentDatabase.id || '';
    }
    if (currentDatabaseRef.current && currentDatabaseRef.current !== cachedDatabaseId) {
      tabRequests.current.clear();
      appliedDetailSnapshotRef.current = '';
      currentDatabaseRef.current = '';
      equipmentRef.current = null;
      editSource.current = null;
      setEditOpen(false);
      setDatabaseId('');
      setEquipment(null);
      setActs([]);
      setHistory([]);
      setWorkHistory([]);
      setUnavailableWorkKinds([]);
      setLoadedTabs(new Set());
      setInvalidatedTabs(new Set());
      setTabLoading(false);
      setTabError('');
      setWorksSummaryFailed(false);
    }
    if (userId && cachedDatabaseId) {
      const snapshot = await readNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
        'database-item-details',
        userId,
        nativeEquipmentSnapshotKey(cachedDatabaseId, invNo),
      ).catch(() => null);
      if (!current()) return;
      if (snapshot && matchesEquipmentDetail(snapshot.data, cachedDatabaseId, invNo)) {
        cached = snapshot.data;
        appliedDetailSnapshotRef.current = `${nativeEquipmentSnapshotKey(cachedDatabaseId, invNo)}@${snapshot.savedAt}`;
        setDetailSource('detail');
        applyCachedDetail(snapshot.data);
        setLoading(false);
      }
      if (!cached) {
        let catalogItem = await findNativeEquipmentCatalogItem(userId, cachedDatabaseId, invNo).catch(() => null);
        if (!current()) return;
        if (!matchesEquipmentRecord(catalogItem ?? undefined, cachedDatabaseId, invNo)) catalogItem = null;
        if (!catalogItem && (offlineMode || fromLocalSearch)) {
          const list = await readSavedEquipmentList(userId, cachedDatabaseId).catch(() => null);
          if (!current()) return;
          catalogItem = list?.equipment.find((item) => matchesEquipmentRecord(item, cachedDatabaseId, invNo)) ?? null;
        }
        if (!catalogItem && offlineMode) {
          catalogItem = await findSavedEquipmentResult(userId, cachedDatabaseId, invNo).catch(() => null);
          if (!current()) return;
        }
        if (catalogItem) {
          cached = {
            databaseId: cachedDatabaseId,
            equipment: catalogItem,
            acts: [],
            history: [],
            workHistory: [],
            unavailableWorkKinds: [],
            loadedTabs: [],
          };
          setDetailSource('list');
          applyCachedDetail(cached);
          setLoading(false);
        }
      }
    }
    if (offlineMode) {
      if (!cached) setError('Нет подключения, и эта карточка ещё не сохранена на устройстве.');
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      const activeDatabaseId = requestedDatabaseId ? await ensureDatabase() : cachedDatabaseId;
      if (!current()) return;
      if (!activeDatabaseId || activeDatabaseId !== cachedDatabaseId) throw new Error('Каталог изменился. Откройте карточку заново.');
      const result = await getEquipment(invNo, activeDatabaseId);
      if (!current()) return;
      currentDatabaseRef.current = activeDatabaseId;
      setDatabaseId(activeDatabaseId);
      setDetailSource('detail');
      equipmentRef.current = result;
      setEquipment(result);
      void touchRecentEquipmentCard(invNo, result, 'view', activeDatabaseId).catch(() => undefined);
      if (userId) {
        // The fresh row also feeds the offline list/catalog so returning to the
        // list does not show a stale status while the detail snapshot is newer.
        void patchNativeEquipmentCatalogItem(userId, activeDatabaseId, result).catch(() => undefined);
        const snapshotKey = nativeEquipmentSnapshotKey(activeDatabaseId, invNo);
        await queueDetailSnapshotWrite(async () => {
          const storedLatest = (await readNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
            'database-item-details',
            userId,
            snapshotKey,
          ))?.data;
          if (!current()) return;
          const latest = matchesEquipmentDetail(storedLatest, activeDatabaseId, invNo) ? storedLatest : null;
          const preserved = latest || cached;
          await writeNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
            'database-item-details',
            userId,
            snapshotKey,
            {
              databaseId: activeDatabaseId,
              equipment: result,
              acts: preserved?.acts || [],
              history: preserved?.history || [],
              workHistory: preserved?.workHistory || [],
              unavailableWorkKinds: preserved?.unavailableWorkKinds || [],
              loadedTabs: preserved?.loadedTabs || [],
              invalidatedTabs: preserved?.invalidatedTabs,
            },
          ).catch(() => undefined);
        });
      }
    } catch (cause) {
      if (!current()) return;
      if (cached) setError('Показана сохранённая карточка. Обновить данные не удалось.');
      else setError(formatApiError(cause, 'Не удалось открыть карточку оборудования.'));
    } finally {
      if (current()) { setLoading(false); setRefreshing(false); }
    }
  }, [allowed, applyCachedDetail, ensureDatabase, fromLocalSearch, invNo, offlineMode, queueDetailSnapshotWrite, requestedDatabaseId, user?.id]);

  // Focus-scoped: mount loads the card; returning from a stacked screen
  // (edit form, photo viewer) refreshes it silently via refresh mode.
  useFocusEffect(useCallback(() => {
    const returning = detailFocusLoadedRef.current;
    detailFocusLoadedRef.current = true;
    void loadEquipment(returning);
    return () => { requestRef.current += 1; tabRequests.current.clear(); };
  }, [loadEquipment]));

  const loadTab = useCallback(async (target: EquipmentDetailTab, force = false, silent = false) => {
    if (!allowed || !invNo || !databaseId || databaseId !== currentDatabaseRef.current
      || target === 'general' || target === 'photos' || (target === 'works' && !equipment)
      || (!force && loadedTabs.has(target) && !invalidatedTabs.has(target as 'acts' | 'history'))) return;
    const lease = requestRef.current;
    const tabLease = (tabRequests.current.get(target) || 0) + 1;
    tabRequests.current.set(target, tabLease);
    const current = () => lease === requestRef.current && databaseId === currentDatabaseRef.current
      && tabRequests.current.get(target) === tabLease;
    if (!silent) {
      setTabLoading(true);
      setTabError('');
    }
    const userId = Number(user?.id || 0);
    const snapshotKey = nativeEquipmentSnapshotKey(databaseId || requestedDatabaseId, invNo);
    let cached: NativeEquipmentDetailSnapshot | null = null;
    if (userId && snapshotKey !== ':') {
      const snapshot = await readNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
        'database-item-details',
        userId,
        snapshotKey,
      ).catch(() => null);
      if (!current()) return;
      if (snapshot && matchesEquipmentDetail(snapshot.data, databaseId || requestedDatabaseId, invNo)) {
        cached = snapshot.data;
        if (snapshot.data.loadedTabs.includes(target as 'works' | 'acts' | 'history')) {
          const applyKey = `${snapshotKey}@${snapshot.savedAt}`;
          if (appliedDetailSnapshotRef.current !== applyKey) {
            appliedDetailSnapshotRef.current = applyKey;
            applyCachedDetail(snapshot.data, true);
          }
          if (!silent) setTabLoading(false);
          const dirty = (snapshot.data.invalidatedTabs || []).includes(target as 'acts' | 'history')
            || invalidatedTabs.has(target as 'acts' | 'history');
          if (offlineMode) {
            if (dirty && !silent) {
              setTabError('Показаны сохранённые данные — вкладка обновится при подключении к сети.');
            }
            return;
          }
          if (silent && !force) return;
        }
      }
    }
    if (offlineMode) {
      if (!silent) {
        setTabError('Эта вкладка ещё не сохранена. Откройте её один раз при наличии интернета.');
        setTabLoading(false);
      } else if (target === 'works') {
        setWorksSummaryFailed(true);
      }
      return;
    }
    try {
      let nextActs = cached?.acts || acts;
      let nextHistory = cached?.history || history;
      let nextWorkHistory = cached?.workHistory || workHistory;
      let nextUnavailable = cached?.unavailableWorkKinds || unavailableWorkKinds;
      if (target === 'acts') {
        const result = await getEquipmentActs(invNo, databaseId);
        if (!current()) return;
        setActs(result.acts);
        nextActs = result.acts;
      } else if (target === 'history') {
        const result = await getEquipmentHistory(invNo, databaseId);
        if (!current()) return;
        setHistory(result.history);
        nextHistory = result.history;
      } else if (equipment) {
        const result = await getEquipmentWorkHistories(equipment, equipmentWorkKinds(equipment), databaseId);
        if (!current()) return;
        setWorkHistory(result.histories);
        setUnavailableWorkKinds(result.unavailable);
        nextWorkHistory = result.histories;
        nextUnavailable = result.unavailable;
        if (result.failed.length && !silent) {
          setTabError(`Часть истории не загрузилась: ${result.failed.map(equipmentWorkKindLabel).join(', ')}.`);
        }
      }
      setLoadedTabs((current) => new Set(current).add(target));
      if (target === 'works') setWorksSummaryFailed(false);
      setInvalidatedTabs((current) => {
        const next = new Set(current);
        next.delete(target as 'acts' | 'history');
        return next;
      });
      if (userId) {
        await queueDetailSnapshotWrite(async () => {
          const storedLatest = (await readNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
            'database-item-details',
            userId,
            snapshotKey,
          ))?.data;
          if (!current()) return;
          const latest = matchesEquipmentDetail(storedLatest, databaseId || requestedDatabaseId, invNo) ? storedLatest : null;
          const baseEquipment = equipmentRef.current ?? latest?.equipment ?? equipment;
          if (!baseEquipment) return;
          const remainingInvalidated = new Set(latest ? (latest.invalidatedTabs || []) : [...invalidatedTabs]);
          remainingInvalidated.delete(target as 'acts' | 'history');
          await writeNativeEntitySnapshot<NativeEquipmentDetailSnapshot>(
            'database-item-details',
            userId,
            snapshotKey,
            {
              databaseId,
              equipment: baseEquipment,
              acts: target === 'acts' ? nextActs : (latest?.acts ?? nextActs),
              history: target === 'history' ? nextHistory : (latest?.history ?? nextHistory),
              workHistory: target === 'works' ? nextWorkHistory : (latest?.workHistory ?? nextWorkHistory),
              unavailableWorkKinds: target === 'works' ? nextUnavailable : (latest?.unavailableWorkKinds ?? nextUnavailable),
              loadedTabs: [...new Set([
                ...(latest?.loadedTabs || cached?.loadedTabs || [...loadedTabs].filter(
                  (value): value is 'works' | 'acts' | 'history' => value !== 'general',
                )),
                target as 'works' | 'acts' | 'history',
              ])],
              ...(remainingInvalidated.size ? { invalidatedTabs: [...remainingInvalidated] } : {}),
            },
          ).catch(() => undefined);
        });
      }
    } catch (cause) {
      if (!current()) return;
      if (!silent) setTabError(formatApiError(cause, target === 'acts' ? 'Не удалось загрузить акты.' : target === 'works' ? 'Не удалось загрузить историю обслуживания.' : 'Не удалось загрузить историю.'));
      else if (target === 'works') setWorksSummaryFailed(true);
    } finally {
      if (current() && !silent) setTabLoading(false);
    }
  }, [acts, allowed, applyCachedDetail, databaseId, equipment, history, invNo, invalidatedTabs, loadedTabs, offlineMode, queueDetailSnapshotWrite, requestedDatabaseId, unavailableWorkKinds, user?.id, workHistory]);

  const lastTabLoadKeyRef = useRef('');
  const resolvedTabDatabaseId = databaseId || requestedDatabaseId;
  useEffect(() => {
    if (tab === 'general') {
      lastTabLoadKeyRef.current = '';
      return;
    }
    if (!resolvedTabDatabaseId || (tab === 'works' && !equipment)) return;
    const loadKey = `${tab}@${resolvedTabDatabaseId}@${offlineMode ? 'offline' : 'online'}`;
    if (lastTabLoadKeyRef.current === loadKey) return;
    lastTabLoadKeyRef.current = loadKey;
    void loadTab(tab);
  }, [loadTab, tab, resolvedTabDatabaseId, offlineMode, equipment]);

  // Silent background prefetch for the "Обслуживание" summary on the card tab.
  useEffect(() => {
    if (tab === 'works' || !equipment || !equipmentWorkKinds(equipment).length) return;
    void loadTab('works', false, true);
  }, [equipment, loadTab, tab]);

  const refresh = useCallback(async () => {
    await loadEquipment(true);
    if (tab === 'photos') setPhotosReloadKey((value) => value + 1);
    else if (tab !== 'general') await loadTab(tab, true);
  }, [loadEquipment, loadTab, tab]);

  const openActFile = useCallback(async (act: EquipmentAct) => {
    if (busyAct !== null) return;
    const lease = requestRef.current;
    const session = getSessionGeneration();
    const usable = () => requestRef.current === lease && getSessionGeneration() === session;
    setBusyAct(act.doc_no);
    setTabError('');
    try {
      const firstItem = act.items[0];
      const file = await downloadEquipmentAct(act.doc_no, {
        itemId: firstItem?.item_id,
        invNo: firstItem?.inv_no || invNo,
        fileName: `act-${act.doc_number || act.doc_no}.pdf`,
        databaseId,
        cacheOnly: offlineMode,
      });
      if (!usable()) return;
      await openNativeFile(file, 'application/pdf');
    } catch (cause) {
      if (!usable()) return;
      setTabError(formatApiError(cause, 'Не удалось открыть файл акта.'));
    } finally {
      setBusyAct(null);
    }
  }, [busyAct, databaseId, invNo, offlineMode]);

  const goBack = useCallback(() => goBackOrReplace('/(shell)/database'), []);

  const copyAllCard = useCallback(() => {
    if (!equipment) return;
    setMenuOpen(false);
    void copyNativeFieldValue(equipmentShareText(equipment), 'Карточка скопирована');
  }, [equipment]);

  const copyModelTitle = useCallback(() => {
    if (!equipment) return;
    void copyNativeFieldValue(String(equipment.model_name || '').trim() || equipmentTitle(equipment), 'Модель скопирована');
  }, [equipment]);

  const shareCard = useCallback(() => {
    if (!equipment) return;
    setMenuOpen(false);
    void Share.share({ message: equipmentShareText(equipment), title: equipmentTitle(equipment) }).catch(() => undefined);
  }, [equipment]);

  const printEquipmentQr = useCallback(async () => {
    if (!equipment || qrPrinting) return;
    setQrPrinting(true);
    setMenuOpen(false);
    setError('');
    try {
      const html = await buildNativeEquipmentQrPrintHtml(equipment, databaseId || requestedDatabaseId);
      await Print.printAsync({ html });
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось напечатать QR-этикетку.'));
    } finally {
      setQrPrinting(false);
    }
  }, [equipment, qrPrinting, databaseId, requestedDatabaseId]);

  const requestDelete = useCallback(() => {
    setMenuOpen(false);
    actionsRef.current?.open('delete');
  }, []);

  const consumeConsumableForEquipment = useCallback(() => {
    if (!equipment) return;
    setMenuOpen(false);
    router.push({
      pathname: '/(shell)/database',
      params: { pairMfu: equipment.inv_no, databaseId: databaseId || requestedDatabaseId },
    } as never);
  }, [databaseId, equipment, requestedDatabaseId]);

  const openEditor = useCallback(() => {
    if (!equipment || !canWrite || offlineMode) return;
    if (!equipment.revision || !databaseId) {
      Alert.alert('Обновите карточку', 'Для редактирования нужна актуальная версия карточки.', [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Обновить', onPress: () => { void loadEquipment(true); } },
      ]);
      return;
    }
    // A background refresh must never attach a newer revision to this draft.
    editSource.current = { databaseId, invNo: equipment.inv_no, revision: equipment.revision, session: getSessionGeneration() };
    setEditError('');
    setEditConflict(false);
    const draft: EquipmentUpdatePayload = {
      serial_no: equipment.serial_no,
      hw_serial_no: equipment.hw_serial_no,
      part_no: equipment.part_no,
      ip_address: equipment.ip_address,
      mac_address: equipment.mac_address,
      network_name: equipment.network_name,
      description: equipment.description,
      status_no: equipment.status_no ?? null,
      empl_no: equipment.empl_no ?? null,
      branch_no: equipment.branch_no ?? null,
      loc_no: equipment.loc_no ?? null,
      type_no: equipment.type_no ?? null,
      model_no: equipment.model_no ?? null,
    };
    setEditDraft(draft);
    setInitialDraft(draft);
    setOwnerQuery(equipment.employee_name || '');
    setOwnerOptions(equipment.empl_no ? [{
      owner_no: equipment.empl_no,
      name: equipment.employee_name,
      department: equipment.employee_dept,
      email: equipment.employee_email,
    }] : []);
    setEditOpen(true);
  }, [canWrite, databaseId, equipment, loadEquipment, offlineMode]);

  useEffect(() => {
    if (!offlineMode) return;
    setEditOptionsBusy(false);
    setEditLocationsBusy(false);
    setEditModelsBusy(false);
  }, [offlineMode]);

  useEffect(() => {
    if (!editOpen || offlineMode) return;
    let active = true;
    setEditOptionsBusy(true);
    void Promise.all([
      listEquipmentBranches(databaseId),
      listEquipmentTypes(1, databaseId),
      listEquipmentStatuses(databaseId),
    ]).then(([branches, types, statuses]) => {
      if (!active) return;
      setEditBranches(branches);
      setEditTypes(types);
      setEditStatuses(statuses);
    }).catch((cause) => {
      if (active) setError(formatApiError(cause, 'Не удалось загрузить справочники редактирования.'));
    }).finally(() => { if (active) setEditOptionsBusy(false); });
    return () => { active = false; };
  }, [databaseId, editOpen, offlineMode]);

  useEffect(() => {
    if (!editOpen || offlineMode || editDraft.branch_no === null || editDraft.branch_no === undefined) return;
    let active = true;
    setEditLocationsBusy(true);
    void listEquipmentLocations(editDraft.branch_no, databaseId)
      .then((items) => { if (active) setEditLocations(items); })
      .catch(() => { if (active) setEditLocations([]); })
      .finally(() => { if (active) setEditLocationsBusy(false); });
    return () => { active = false; };
  }, [databaseId, editDraft.branch_no, editOpen, offlineMode]);

  useEffect(() => {
    if (!editOpen || offlineMode || !editDraft.type_no) {
      setEditModels([]);
      return;
    }
    let active = true;
    setEditModelsBusy(true);
    void listEquipmentModels(editDraft.type_no, 1, databaseId)
      .then((items) => { if (active) setEditModels(items); })
      .catch(() => { if (active) setEditModels([]); })
      .finally(() => { if (active) setEditModelsBusy(false); });
    return () => { active = false; };
  }, [databaseId, editDraft.type_no, editOpen, offlineMode]);

  useEffect(() => {
    if (!editOpen || offlineMode || ownerQuery.trim().length < 2) return;
    let active = true;
    const timer = setTimeout(() => {
      void searchEquipmentOwners(ownerQuery, 20, databaseId)
        .then((items) => { if (active) setOwnerOptions(items); })
        .catch(() => { if (active) setOwnerOptions([]); });
    }, 350);
    return () => { active = false; clearTimeout(timer); };
  }, [databaseId, editOpen, offlineMode, ownerQuery]);

  const editDirty = useMemo(() => {
    if (!initialDraft) return false;
    const keys = new Set([...Object.keys(editDraft), ...Object.keys(initialDraft)] as Array<keyof EquipmentUpdatePayload>);
    for (const key of keys) {
      const next = editDraft[key] == null ? '' : String(editDraft[key] as string | number);
      const base = initialDraft[key] == null ? '' : String(initialDraft[key] as string | number);
      if (next !== base) return true;
    }
    return false;
  }, [editDraft, initialDraft]);
  const editErrors = useMemo(() => {
    const errors = validateEquipmentDraft(editDraft);
    if (initialDraft) {
      (['ip_address', 'mac_address'] as const).forEach((key) => {
        const next = editDraft[key] == null ? '' : String(editDraft[key] as string | number);
        const base = initialDraft[key] == null ? '' : String(initialDraft[key] as string | number);
        if (next === base) delete errors[key];
      });
    }
    return errors;
  }, [editDraft, initialDraft]);

  const requestCloseEditor = useCallback(() => {
    if (editBusy) return;
    if (!editDirty) {
      setEditOpen(false);
      return;
    }
    Alert.alert('Отменить изменения?', 'Несохранённые правки будут потеряны.', [
      { text: 'Остаться', style: 'cancel' },
      { text: 'Отменить', style: 'destructive', onPress: () => setEditOpen(false) },
    ]);
  }, [editBusy, editDirty]);

  const saveEditor = useCallback(async () => {
    const source = editSource.current;
    if (!equipment || !source || editBusy || editConflict || offlineMode || !editDirty) return;
    const current = () => source === editSource.current && getSessionGeneration() === source.session
      && currentDatabaseRef.current === source.databaseId;
    if (!current() || source.databaseId !== databaseId || source.invNo !== equipment.inv_no) {
      setEditConflict(true);
      return;
    }
    if (editErrors.ip_address || editErrors.mac_address) return;
    setEditBusy(true);
    setEditError('');
    setError('');
    try {
      const updated = await updateEquipment(source.invNo, editDraft, source.databaseId, source.revision);
      if (!current()) return;
      // A GET started while the cached card was editable may still contain the previous revision.
      requestRef.current += 1;
      tabRequests.current.clear();
      setLoading(false);
      setRefreshing(false);
      setTabLoading(false);
      equipmentRef.current = updated;
      setEquipment(updated);
      setEditOpen(false);
      const userId = Number(user?.id || 0);
      if (userId) {
        // The saved row must reach both offline layers now: leaving for
        // offline right after saving must not resurrect the pre-edit card.
        void patchNativeEquipmentCatalogItem(userId, databaseId, updated).catch(() => undefined);
        void queueDetailSnapshotWrite(async () => {
          if (getSessionGeneration() !== source.session) return;
          await updateNativeEquipmentDetailSnapshot(userId, databaseId, invNo, { equipment: updated });
        }).catch(() => undefined);
      }
    } catch (cause) {
      if (!current()) return;
      if ((cause as { response?: { status?: number } })?.response?.status === 412) {
        setEditConflict(true);
      } else {
        setEditError(formatApiError(cause, 'Не удалось сохранить карточку оборудования.'));
      }
    } finally {
      setEditBusy(false);
    }
  }, [databaseId, editBusy, editConflict, editDirty, editDraft, editErrors, equipment, invNo, offlineMode, queueDetailSnapshotWrite, user?.id]);

  const saveDisabled = editBusy || editConflict || !editDirty || offlineMode;

  const pickerConfig = useMemo((): {
    title: string;
    options: NativeEquipmentPickerOption[];
    selected: number | string | null;
    loading: boolean;
    onSelect: (id: number | string) => void;
  } => {
    switch (pickerKind) {
      case 'status':
        return {
          title: 'Статус',
          options: editStatuses.map((item) => ({ id: item.status_no, name: item.status_name })),
          selected: editDraft.status_no ?? null,
          loading: editOptionsBusy,
          onSelect: (id) => setEditDraft((current) => ({ ...current, status_no: Number(id) })),
        };
      case 'type':
        return {
          title: 'Тип',
          options: editTypes.map((item) => ({ id: item.type_no, name: item.type_name })),
          selected: editDraft.type_no ?? null,
          loading: editOptionsBusy,
          onSelect: (id) => setEditDraft((current) => ({ ...current, type_no: Number(id), model_no: null })),
        };
      case 'model':
        return {
          title: 'Модель',
          options: editModels.map((item) => ({ id: item.model_no, name: item.model_name })),
          selected: editDraft.model_no ?? null,
          loading: editModelsBusy,
          onSelect: (id) => setEditDraft((current) => ({ ...current, model_no: Number(id) })),
        };
      case 'branch':
        return {
          title: 'Филиал',
          options: editBranches,
          selected: editDraft.branch_no ?? null,
          loading: editOptionsBusy,
          onSelect: (id) => setEditDraft((current) => ({ ...current, branch_no: id, loc_no: null })),
        };
      case 'location':
        return {
          title: 'Размещение',
          options: editLocations,
          selected: editDraft.loc_no ?? null,
          loading: editLocationsBusy,
          onSelect: (id) => setEditDraft((current) => ({ ...current, loc_no: id })),
        };
      default:
        return { title: '', options: [], selected: null, loading: false, onSelect: () => undefined };
    }
  }, [editBranches, editDraft.branch_no, editDraft.loc_no, editDraft.model_no, editDraft.status_no, editDraft.type_no, editLocations, editLocationsBusy, editModels, editModelsBusy, editOptionsBusy, editStatuses, editTypes, pickerKind]);

  if (!allowed) {
    return (
      <AccountScreenScaffold title="Карточка оборудования" tokens={tokens} onBack={goBack}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Для раздела нужно право database.read.">{null}</AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  return (
    <>
    <AccountScreenScaffold
      title={equipment ? (
        <Pressable
          testID="native-equipment-title"
          onLongPress={copyModelTitle}
          accessibilityRole="header"
          accessibilityLabel={equipmentTitle(equipment)}
          accessibilityHint="Долгое нажатие — скопировать модель"
          style={styles.headerTitle}
        >
          <Text numberOfLines={2} style={[styles.heroTitle, { color: tokens.textPrimary }]}>{equipmentTitle(equipment)}</Text>
        </Pressable>
      ) : 'Карточка оборудования'}
      tokens={tokens}
      onBack={goBack}
      refreshing={refreshing}
      onRefresh={() => { void refresh(); }}
      rightAction={equipment ? (
        <View style={styles.headerActions}>
          <Pressable
            testID="native-equipment-copy-title"
            accessibilityRole="button"
            accessibilityLabel={`Скопировать модель: ${String(equipment.model_name || '').trim() || equipmentTitle(equipment)}`}
            onPress={copyModelTitle}
            onLongPress={copyModelTitle}
            style={styles.headerAction}
          >
            <MaterialCommunityIcons name="content-copy" size={19} color={tokens.iconMuted} />
          </Pressable>
          <Pressable
            testID="native-equipment-menu"
            accessibilityRole="button"
            accessibilityLabel="Меню карточки оборудования"
            onPress={() => setMenuOpen(true)}
            style={styles.headerAction}
          >
            <MaterialCommunityIcons name="dots-vertical" size={22} color={tokens.textPrimary} />
          </Pressable>
        </View>
      ) : undefined}
      footer={equipment && canWrite && !offlineMode ? (
        <NativeEquipmentActionBar
          tokens={tokens}
          offline={offlineMode}
          workKinds={equipmentWorkKinds(equipment)}
          onEdit={openEditor}
          onOpenAction={(kind) => actionsRef.current?.open(kind)}
        />
      ) : undefined}
    >
      {offlineMode ? (
        <View style={[styles.offlineNote, { backgroundColor: tokens.panelInset }]}>
          <View style={styles.offlineNoteBody}>
            <MaterialCommunityIcons name="wifi-off" size={16} color={tokens.warning} />
            <Text accessibilityRole="alert" style={[styles.offlineNoteText, { color: tokens.textSecondary }]}>
              {equipment
                ? (detailSource === 'list' ? 'Данные из списка · Только чтение' : 'Сохранённая карточка · Только чтение')
                : 'Автономный режим: доступны только уже загруженные данные.'}
            </Text>
          </View>
          <Pressable
            testID="native-equipment-check-connection"
            accessibilityRole="button"
            accessibilityLabel="Проверить связь"
            accessibilityState={{ disabled: checkBusy, busy: checkBusy }}
            disabled={checkBusy}
            onPress={() => { void checkConnection(); }}
            style={({ pressed }) => [styles.checkConnection, { borderColor: tokens.border, opacity: checkBusy ? 0.6 : pressed ? 0.75 : 1 }]}
          >
            {checkBusy
              ? <ActivityIndicator size="small" color={tokens.accentText} />
              : <Text style={[styles.checkConnectionText, { color: tokens.accentText }]}>Проверить связь</Text>}
          </Pressable>
          {checkFailed ? (
            <Text accessibilityLiveRegion="polite" style={[styles.checkFailedText, { color: tokens.textSecondary }]}>Сервер пока недоступен. Повторим проверку автоматически.</Text>
          ) : null}
        </View>
      ) : null}
      {error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
      {loading && !equipment ? <AccountLoading tokens={tokens} /> : null}
      {!loading && !equipment ? (
        <AccountSectionCard tokens={tokens} title="Карточка недоступна" description="Проверьте инвентарный номер или обновите страницу.">
          {offlineMode ? null : (
            <Pressable onPress={() => { void loadEquipment(); }} accessibilityRole="button" style={[styles.retry, { borderColor: tokens.border }]}>
              <Text style={{ color: tokens.accentText, fontWeight: '800' }}>Повторить</Text>
            </Pressable>
          )}
        </AccountSectionCard>
      ) : null}

      {equipment ? (
        <>
          <View style={[styles.hero, { backgroundColor: tokens.panelSolid }]}>
            <View style={styles.heroRow}>
              {compact ? null : <InventoryIcon icon={equipmentIcon(equipment)} size={36} />}
              <Text style={[styles.heroMeta, { color: tokens.textSecondary }]}>
                {[equipment.vendor_name, equipment.type_name].filter(Boolean).join(' · ') || 'Производитель и тип не указаны'}
              </Text>
              <View
                accessible
                accessibilityLabel={`Статус: ${equipment.status_name || 'не указан'}`}
                style={[styles.pill, { backgroundColor: tokens.panelInset }]}
              >
                <View style={[styles.statusDot, { backgroundColor: statusToneColor(equipmentStatusTone(equipment.status_name), tokens) }]} />
                <Text style={[styles.pillText, { color: tokens.textSecondary, flexShrink: 1 }]}>{equipment.status_name || 'Статус не указан'}</Text>
              </View>
            </View>
            <View style={styles.pillRow}>
              <Pressable
                testID="native-equipment-copy-inv"
                accessibilityRole="button"
                accessibilityLabel={`Инвентарный номер ${equipment.inv_no}. Нажмите, чтобы скопировать`}
                onPress={() => { void copyNativeFieldValue(equipment.inv_no, 'Инвентарный номер скопирован'); }}
                style={({ pressed }) => [styles.invPill, compact && styles.invPillCompact, { backgroundColor: tokens.accentSoft, opacity: pressed ? 0.75 : 1 }]}
              >
                <Text style={[styles.invNo, { color: tokens.accentText, flexShrink: 1, minWidth: 0 }]}>Инв. № {equipment.inv_no}</Text>
                <MaterialCommunityIcons name="content-copy" size={14} color={tokens.accentText} />
              </Pressable>
              {equipment.serial_no ? (
                <Pressable
                  testID="native-equipment-copy-serial"
                  accessibilityRole="button"
                  accessibilityLabel={`Серийный номер ${equipment.serial_no}. Нажмите, чтобы скопировать`}
                  onPress={() => { void copyNativeFieldValue(equipment.serial_no, 'Серийный номер скопирован'); }}
                  style={({ pressed }) => [styles.invPill, compact && styles.invPillCompact, { backgroundColor: tokens.accentSoft, opacity: pressed ? 0.75 : 1 }]}
                >
                  <Text style={[styles.invNo, { color: tokens.accentText, flexShrink: 1, minWidth: 0 }]}>S/N {breakLongTokens(equipment.serial_no)}</Text>
                  <MaterialCommunityIcons name="content-copy" size={14} color={tokens.accentText} />
                </Pressable>
              ) : null}
            </View>
          </View>

          <SlidingTabs
            options={[
              ['general', 'Карточка'], ['works', 'Работы'],
              ['acts', `Акты${loadedTabs.has('acts') ? ` ${acts.length}` : ''}`],
              ['photos', 'Фото'],
              ['history', `История${loadedTabs.has('history') ? ` ${history.length}` : ''}`],
            ] as const}
            selected={tab} testIDPrefix="native-equipment-tab"
            onSelect={value => {
              if (value === tab) return;
              setTabError('');
              setTabLoading(false);
              for (const key of tabRequests.current.keys()) tabRequests.current.set(key, (tabRequests.current.get(key) || 0) + 1);
              setTab(value);
            }}
            style={[styles.tabs, { backgroundColor: tokens.panelInset }]} tabStyle={styles.tab} labelStyle={styles.tabText}
            highlight={tokens.panelSolid} radius={10} activeColor={tokens.primary} textColor={tokens.textSecondary}
          />

          {tab === 'general' ? (
            <>
              <NativeEquipmentSection tokens={tokens} title="Устройство" sectionKey="device" alwaysShow items={[
                { key: 'model', empty: !String(equipment.model_name || '').trim(), node: <NativeCopyableField tokens={tokens} label="Модель" value={equipment.model_name} copyLabel="Модель" copiedMessage="Модель скопирована" testID="native-equipment-field-model" /> },
                { key: 'type', empty: !String(equipment.type_name || '').trim(), node: <NativeCopyableField tokens={tokens} label="Тип" value={equipment.type_name} copyLabel="Тип" testID="native-equipment-field-type" /> },
                { key: 'vendor', empty: !String(equipment.vendor_name || '').trim(), node: <NativeCopyableField tokens={tokens} label="Производитель" value={equipment.vendor_name} copyLabel="Производитель" testID="native-equipment-field-vendor" /> },
                { key: 'serial', empty: !String(equipment.serial_no || '').trim(), node: <NativeCopyableField tokens={tokens} label="Серийный номер" value={equipment.serial_no} copyLabel="Серийный номер" testID="native-equipment-field-serial" /> },
                { key: 'hw-serial', empty: !String(equipment.hw_serial_no || '').trim(), node: <NativeCopyableField tokens={tokens} label="Аппаратный S/N" value={equipment.hw_serial_no} copyLabel="Аппаратный S/N" testID="native-equipment-field-hw-serial" /> },
                { key: 'part', empty: !String(equipment.part_no || '').trim(), node: <NativeCopyableField tokens={tokens} label="Part number" value={equipment.part_no} copyLabel="Part number" testID="native-equipment-field-part" /> },
              ]} />
              <NativeEquipmentSection tokens={tokens} title="Сотрудник и размещение" sectionKey="employee" items={[
                {
                  key: 'employee',
                  empty: !String(equipment.employee_name || '').trim(),
                  node: canViewWarehouse1C && equipment.employee_name ? (
                    <Pressable
                      testID="native-equipment-employee-compare"
                      accessibilityRole="button"
                      accessibilityLabel={`Сотрудник: ${equipmentOwner(equipment)}. Открыть склад сотрудника в Хабе и 1С`}
                      accessibilityHint="Долгое нажатие — скопировать ФИО сотрудника"
                      accessibilityState={{ disabled: offlineMode }}
                      onPress={() => { if (!offlineMode) setEmployeeCompareOpen(true); }}
                      onLongPress={() => { void copyNativeFieldValue(equipment.employee_name, 'Сотрудник скопирован'); }}
                      style={({ pressed }) => [styles.employeeCompareRow, { borderBottomColor: tokens.borderSoft }, { opacity: offlineMode ? 0.5 : pressed ? 0.75 : 1 }]}
                    >
                      <View style={styles.employeeCompareText}>
                        <Text style={[styles.employeeCompareLabel, { color: tokens.textSecondary }]}>Сотрудник</Text>
                        <View style={styles.employeeCompareValueRow}>
                          <Text style={[styles.employeeCompareValue, { color: tokens.textPrimary }]}>{equipmentOwner(equipment)}</Text>
                          <Pressable
                            testID="native-equipment-employee-copy"
                            accessibilityRole="button"
                            accessibilityLabel="Скопировать: Сотрудник"
                            onPress={() => { void copyNativeFieldValue(equipment.employee_name, 'Сотрудник скопирован'); }}
                            onLongPress={() => { void copyNativeFieldValue(equipment.employee_name, 'Сотрудник скопирован'); }}
                            style={styles.inlineCopyButton}
                          >
                            <MaterialCommunityIcons name="content-copy" size={18} color={tokens.iconMuted} />
                          </Pressable>
                        </View>
                        <Text style={[styles.employeeCompareHint, { color: tokens.accentText }]}>Склад в Хабе и в 1С</Text>
                      </View>
                      <MaterialCommunityIcons name="chevron-right" size={20} color={tokens.iconMuted} />
                    </Pressable>
                  ) : (
                    <NativeCopyableField tokens={tokens} label="Сотрудник" value={equipmentOwner(equipment)} copyLabel="Сотрудник" copyValue={equipment.employee_name} testID="native-equipment-field-employee" />
                  ),
                },
                { key: 'dept', empty: !String(equipment.employee_dept || '').trim(), node: <NativeCopyableField tokens={tokens} label="Отдел" value={equipment.employee_dept} copyLabel="Отдел" testID="native-equipment-field-dept" /> },
                {
                  key: 'email',
                  empty: !String(equipment.employee_email || '').trim(),
                  node: (
                    <NativeCopyableField
                      tokens={tokens}
                      label="E-mail"
                      value={equipment.employee_email}
                      copyLabel="E-mail"
                      testID="native-equipment-field-email"
                      trailing={(
                        <Pressable
                          testID="native-equipment-field-email-mailto"
                          accessibilityRole="button"
                          accessibilityLabel={`Написать письмо: ${equipment.employee_email}`}
                          onPress={() => { void openExternalUrl(`mailto:${String(equipment.employee_email || '').trim()}`); }}
                          style={styles.inlineCopyButton}
                        >
                          <MaterialCommunityIcons name="email-outline" size={18} color={tokens.iconMuted} />
                        </Pressable>
                      )}
                    />
                  ),
                },
                { key: 'location', empty: !String(equipment.branch_name || '').trim() && !String(equipment.location_name || '').trim(), node: <NativeCopyableField tokens={tokens} label="Размещение" value={equipmentLocation(equipment)} copyLabel="Размещение" copiedMessage="Размещение скопировано" copyValue={[equipment.branch_name, equipment.location_name].filter(Boolean).join(' · ')} testID="native-equipment-field-location" /> },
              ]} />
              {equipmentWorkKinds(equipment).length && !worksSummaryFailed ? (
                <AccountSectionCard tokens={tokens} title="Обслуживание">
                  {loadedTabs.has('works')
                    ? equipmentWorkKinds(equipment).map((kind) => {
                        const entry = workHistory.find((item) => item.kind === kind);
                        const value = entry?.last_date
                          ? `${formatDatabaseDate(entry.last_date)}${entry.time_ago_str ? ` · ${entry.time_ago_str}` : ''}`
                          : 'нет записей';
                        return (
                          <View key={kind} style={styles.maintenanceRow}>
                            <Text style={[styles.maintenanceKind, { color: tokens.textSecondary }]}>{equipmentWorkKindLabel(kind)}</Text>
                            <Text style={[styles.maintenanceValue, { color: tokens.textPrimary }]}>{value}</Text>
                          </View>
                        );
                      })
                    : <Text style={[styles.maintenanceValue, { color: tokens.textSecondary }]}>Загрузка…</Text>}
                  <Pressable
                    testID="native-equipment-all-works"
                    accessibilityRole="button"
                    accessibilityLabel="Все работы"
                    onPress={() => setTab('works')}
                    style={({ pressed }) => [styles.maintenanceLink, { opacity: pressed ? 0.7 : 1 }]}
                  >
                    <Text style={[styles.maintenanceLinkText, { color: tokens.accentText }]}>Все работы →</Text>
                  </Pressable>
                </AccountSectionCard>
              ) : null}
              <NativeEquipmentSection tokens={tokens} title="Сеть" sectionKey="network" items={[
                { key: 'network', empty: !String(equipment.network_name || '').trim(), node: <NativeCopyableField tokens={tokens} label="Сетевое имя" value={equipment.network_name} copyLabel="Сетевое имя" copiedMessage="Сетевое имя скопировано" testID="native-equipment-field-network" /> },
                { key: 'ip', empty: !String(equipment.ip_address || '').trim(), node: <NativeCopyableField tokens={tokens} label="IP-адрес" value={equipment.ip_address} copyLabel="IP-адрес" testID="native-equipment-field-ip" /> },
                { key: 'mac', empty: !String(equipment.mac_address || '').trim(), node: <NativeCopyableField tokens={tokens} label="MAC-адрес" value={equipment.mac_address} copyLabel="MAC-адрес" testID="native-equipment-field-mac" /> },
                { key: 'domain', empty: !String(equipment.domain_name || '').trim(), node: <NativeCopyableField tokens={tokens} label="Домен" value={equipment.domain_name} copyLabel="Домен" testID="native-equipment-field-domain" /> },
              ]} />
              <NativeEquipmentSection tokens={tokens} title="Описание" sectionKey="description" items={[
                { key: 'description', empty: !String(equipment.description || '').trim(), node: <NativeEquipmentDescriptionField tokens={tokens} value={equipment.description} testID="native-equipment-field-description" /> },
              ]} />
              <NativeEquipmentSection tokens={tokens} title="Служебное" sectionKey="service" items={[
                { key: 'created', empty: !String(equipment.date_create || '').trim(), node: <AccountField tokens={tokens} label="Создано" value={formatDatabaseDate(equipment.date_create)} /> },
                { key: 'modified', empty: !String(equipment.date_last_modify || '').trim(), node: <AccountField tokens={tokens} label="Изменено" value={formatDatabaseDate(equipment.date_last_modify)} /> },
                { key: 'changed_by', empty: !String(equipment.changed_by || '').trim(), node: <AccountField tokens={tokens} label="Изменил" value={equipment.changed_by || '—'} /> },
              ]} />
            </>
          ) : null}

          {tab !== 'general' ? (
            <View>
              {tabError ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{tabError}</Text> : null}
              {tabLoading ? <View style={styles.tabLoading}><ActivityIndicator color={tokens.accentText} /></View> : null}
              {!tabLoading && tab === 'acts' ? (
                acts.length ? acts.map((act) => (
                  <NativeEquipmentActCard
                    key={act.doc_no}
                    act={act}
                    tokens={tokens}
                    fileBusy={busyAct === act.doc_no}
                    onOpenEquipment={(targetInvNo) => router.push(nativeEquipmentDestination(targetInvNo, 'general', databaseId) as never)}
                    onOpenFile={act.has_file ? () => { void openActFile(act); } : undefined}
                  />
                )) : (offlineMode && !loadedTabs.has('acts')
                  ? null
                  : <EmptyTab tokens={tokens} label="Для оборудования нет связанных актов." onRetry={offlineMode ? undefined : () => { void loadTab('acts', true); }} />)
              ) : null}
              {!tabLoading && tab === 'works' ? (
                <View>
                  {unavailableWorkKinds.length ? (
                    <Text accessibilityLiveRegion="polite" style={[styles.workNotice, { color: tokens.textSecondary }]}>
                      Не указан серийный номер — недоступно: {unavailableWorkKinds.map(equipmentWorkKindLabel).join(', ')}.
                    </Text>
                  ) : null}
                  {workHistory.length ? workHistory.map((entry) => (
                    <NativeEquipmentWorkHistoryCard key={entry.kind} history={entry} tokens={tokens} />
                  )) : (
                    offlineMode && !loadedTabs.has('works') ? null : (
                      <AccountSectionCard
                        tokens={tokens}
                        title="История обслуживания пуста"
                        description={equipmentWorkKinds(equipment).length ? 'Для оборудования пока нет доступных записей.' : 'Для этого типа оборудования сервисные сценарии не определены.'}
                      >
                        {offlineMode ? null : (
                          <Pressable onPress={() => { void loadTab('works', true); }} accessibilityRole="button" style={[styles.retry, { borderColor: tokens.border }]}>
                            <Text style={{ color: tokens.accentText, fontWeight: '800' }}>Обновить</Text>
                          </Pressable>
                        )}
                      </AccountSectionCard>
                    )
                  )}
                  <NativeEquipmentActions
                    equipment={equipment}
                    databaseId={databaseId}
                    canWrite={canWrite}
                    canDeleteEquipment={false}
                    offline={offlineMode}
                    surface="works"
                    tokens={tokens}
                    onChanged={() => loadTab('works', true)}
                    onDeleted={goBack}
                  />
                </View>
              ) : null}
              {!tabLoading && tab === 'photos' ? (
                Number(equipment.id) > 0 || (offlineMode && canWrite && matchesEquipmentRecord(equipment, databaseId, invNo)) ? (
                  <NativeEquipmentPhotosSection
                    key={JSON.stringify([user?.id, databaseId, equipment.id])}
                    itemId={Number(equipment.id) > 0 ? Number(equipment.id) : 0}
                    invNo={equipment.inv_no}
                    serialNo={String(equipment.serial_no || '')}
                    resolveOnReconnect={!(Number(equipment.id) > 0)}
                    databaseId={databaseId}
                    canWrite={canWrite && matchesEquipmentRecord(equipment, databaseId, invNo)}
                    offline={offlineMode}
                    tokens={tokens}
                    reloadKey={photosReloadKey}
                  />
                ) : (
                  <EmptyTab tokens={tokens} label="Идентификатор оборудования недоступен — фотографии не загружены." onRetry={offlineMode ? undefined : () => { void loadEquipment(true); }} />
                )
              ) : null}
              {!tabLoading && tab === 'history' ? (
                history.length ? history.map((row, index) => (
                  <View key={`${historyDate(row)}:${index}`} style={[styles.historyCard, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
                    <View style={styles.historyTitleRow}>
                      <MaterialCommunityIcons name="history" size={20} color={tokens.accentText} />
                      <Text style={[styles.historyTitle, { color: tokens.textPrimary }]}>{historyTitle(row)}</Text>
                    </View>
                    <Text style={[styles.historyDescription, { color: tokens.textSecondary }]}>{historyDescription(row)}</Text>
                    <Text style={[styles.historyDate, { color: tokens.textTertiary }]}>{historyDate(row)}</Text>
                  </View>
                )) : (offlineMode && !loadedTabs.has('history')
                  ? null
                  : <EmptyTab tokens={tokens} label="История перемещений пуста." onRetry={offlineMode ? undefined : () => { void loadTab('history', true); }} />)
              ) : null}
            </View>
          ) : null}
          <NativeEquipmentActions
            ref={actionsRef}
            equipment={equipment}
            databaseId={databaseId}
            canWrite={canWrite}
            canDeleteEquipment={canDeleteEquipment}
            canDeleteEquipmentHistory={canDeleteEquipmentHistory}
            offline={offlineMode}
            surface="general"
            triggers="none"
            tokens={tokens}
            onChanged={async (kind, _result, context) => {
              const dirtyTabs: Array<'acts' | 'history'> = kind === 'owner'
                ? ['acts', 'history']
                : kind === 'location' ? ['history'] : kind === 'act-only' ? ['acts'] : [];
              const userId = Number(user?.id || 0);
              const targetDatabaseId = context?.databaseId || databaseId || requestedDatabaseId;
              const detailLease = requestRef.current;
              const detailSession = getSessionGeneration();
              if (dirtyTabs.length && userId && invNo && targetDatabaseId) {
                setInvalidatedTabs((current) => new Set([...current, ...dirtyTabs]));
                await updateNativeEquipmentDetailSnapshot(userId, targetDatabaseId, invNo, {
                  invalidatedTabs: dirtyTabs,
                  isCurrent: () => requestRef.current === detailLease
                    && getSessionGeneration() === detailSession
                    && Number(user?.id || 0) === userId,
                }).catch(() => undefined);
              }
              await loadEquipment(true);
              if (tab === 'acts' || tab === 'history') {
                if (dirtyTabs.includes(tab)) await loadTab(tab, true);
              }
              if (equipmentWorkKinds(equipment).includes(kind as EquipmentWorkKind)) {
                await loadTab('works', true, tab !== 'works');
              }
            }}
            onDeleted={goBack}
          />
        </>
      ) : null}
      <Modal
        visible={editOpen}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={requestCloseEditor}
        accessibilityViewIsModal
      >
        <KeyboardAvoidingView style={[styles.editor, { backgroundColor: tokens.pageBg }]} {...chatKeyboardAvoidingProps()}>
          <View style={[styles.editorHeader, { borderBottomColor: tokens.borderSoft }]}>
            <Pressable accessibilityRole="button" accessibilityLabel="Закрыть редактирование" disabled={editBusy} onPress={requestCloseEditor} style={[styles.editorHeaderAction, compact && styles.editorHeaderActionCompact]}>
              <Text style={[styles.editorHeaderButton, { color: tokens.textSecondary }]}>Отмена</Text>
            </Pressable>
            {compact ? null : <Text accessibilityRole="header" style={[styles.editorTitle, { color: tokens.textPrimary }]}>Редактирование</Text>}
            <Pressable testID="native-equipment-edit-save" accessibilityRole="button" accessibilityLabel="Сохранить карточку" accessibilityState={{ disabled: saveDisabled }} disabled={saveDisabled} onPress={() => { void saveEditor(); }} style={[styles.editorHeaderAction, compact && styles.editorHeaderActionCompact]}>
              {editBusy ? <ActivityIndicator size="small" color={tokens.accentText} /> : <Text style={[styles.editorHeaderButton, { color: saveDisabled ? tokens.textTertiary : tokens.primary }]}>Сохранить</Text>}
            </Pressable>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.editorContent}>
            {editError ? <Text accessibilityRole="alert" style={{ color: tokens.error }}>{editError}</Text> : null}
            {editConflict ? (
              <View>
                <Text accessibilityRole="alert" style={{ color: tokens.warning }}>
                  Карточка уже изменена. Ваши правки остались в форме. Скопируйте нужные данные перед обновлением.
                </Text>
                <Pressable accessibilityRole="button" disabled={offlineMode} onPress={() => {
                  Alert.alert('Загрузить новую версию?', 'Несохранённые правки будут потеряны.', [
                    { text: 'Остаться', style: 'cancel' },
                    { text: 'Обновить', style: 'destructive', onPress: () => {
                      setEditOpen(false);
                      void loadEquipment(true);
                    } },
                  ]);
                }} style={{ minHeight: 44, justifyContent: 'center' }}>
                  <Text style={{ color: tokens.accentText }}>Загрузить новую версию</Text>
                </Pressable>
              </View>
            ) : null}
            {compact ? <Text accessibilityRole="header" style={[styles.editorTitleInContent, { color: tokens.textPrimary }]}>Редактирование</Text> : null}
            {offlineMode ? <Text accessibilityRole="alert" style={[styles.editorOfflineNote, { color: tokens.warning }]}>Нет сети. Изменения можно сохранить после подключения.</Text> : null}
            <Text style={[styles.editorHint, { color: tokens.textSecondary }]}>Инв. № {equipment?.inv_no}. Все справочные значения проверяются сервером текущей базы.</Text>
            {editOptionsBusy ? <ActivityIndicator style={styles.editorOptionsLoading} color={tokens.accentText} /> : null}
            <EditorPickerRow
              testID="native-equipment-edit-pick-status"
              label="Статус"
              value={pickerValueLabel(editStatuses.map((item) => ({ id: item.status_no, name: item.status_name })), editDraft.status_no, equipment?.status_name)}
              disabled={editBusy}
              onPress={() => setPickerKind('status')}
              tokens={tokens}
            />
            <EditorPickerRow
              testID="native-equipment-edit-pick-type"
              label="Тип"
              value={pickerValueLabel(editTypes.map((item) => ({ id: item.type_no, name: item.type_name })), editDraft.type_no, equipment?.type_name)}
              disabled={editBusy}
              onPress={() => setPickerKind('type')}
              tokens={tokens}
            />
            <EditorPickerRow
              testID="native-equipment-edit-pick-model"
              label="Модель"
              value={pickerValueLabel(editModels.map((item) => ({ id: item.model_no, name: item.model_name })), editDraft.model_no, equipment?.model_name)}
              hint={editDraft.type_no ? undefined : 'Сначала выберите тип'}
              disabled={editBusy || !editDraft.type_no}
              onPress={() => setPickerKind('model')}
              tokens={tokens}
            />
            <EditorPickerRow
              testID="native-equipment-edit-pick-branch"
              label="Филиал"
              value={pickerValueLabel(editBranches, editDraft.branch_no, equipment?.branch_name)}
              disabled={editBusy}
              onPress={() => setPickerKind('branch')}
              tokens={tokens}
            />
            <EditorPickerRow
              testID="native-equipment-edit-pick-location"
              label="Размещение"
              value={pickerValueLabel(editLocations, editDraft.loc_no, equipment?.location_name)}
              hint={editDraft.branch_no ? undefined : 'Сначала выберите филиал'}
              disabled={editBusy || !editDraft.branch_no}
              onPress={() => setPickerKind('location')}
              tokens={tokens}
            />
            <View style={styles.editorField}>
              <Text style={[styles.editorLabel, { color: tokens.textSecondary }]}>Сотрудник</Text>
              <TextInput
                testID="native-equipment-edit-owner-search"
                value={ownerQuery}
                onChangeText={setOwnerQuery}
                editable={!editBusy}
                accessibilityLabel="Поиск сотрудника"
                placeholder="ФИО сотрудника"
                placeholderTextColor={tokens.textTertiary}
                style={[styles.editorInput, { color: tokens.textPrimary, backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}
              />
              {ownerOptions.map((owner) => {
                const selected = owner.owner_no === editDraft.empl_no;
                return (
                  <Pressable
                    key={owner.owner_no}
                    testID={`native-equipment-edit-owner-${owner.owner_no}`}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    onPress={() => { setEditDraft((current) => ({ ...current, empl_no: owner.owner_no })); setOwnerQuery(owner.name); }}
                    style={[styles.ownerOption, { backgroundColor: selected ? tokens.selected : tokens.panelSolid, borderColor: selected ? tokens.primary : tokens.border }]}
                  >
                    <Text style={[styles.ownerName, { color: tokens.textPrimary }]}>{owner.name}</Text>
                    {owner.department ? <Text style={[styles.ownerMeta, { color: tokens.textSecondary }]}>{owner.department}</Text> : null}
                  </Pressable>
                );
              })}
            </View>
            {([
              ['serial_no', 'Серийный номер'],
              ['hw_serial_no', 'Аппаратный S/N'],
              ['part_no', 'Part number'],
              ['ip_address', 'IP-адрес'],
              ['mac_address', 'MAC-адрес'],
              ['network_name', 'Сеть'],
              ['description', 'Описание'],
            ] as Array<[keyof EquipmentUpdatePayload, string]>).map(([key, label]) => (
              <View key={key} style={styles.editorField}>
                <Text style={[styles.editorLabel, { color: tokens.textSecondary }]}>{label}</Text>
                <TextInput
                  testID={`native-equipment-edit-${key}`}
                  value={String(editDraft[key] || '')}
                  onChangeText={(value) => setEditDraft((current) => ({ ...current, [key]: value }))}
                  editable={!editBusy}
                  multiline={key === 'description'}
                  accessibilityLabel={label}
                  placeholder={label}
                  placeholderTextColor={tokens.textTertiary}
                  autoCapitalize={key === 'mac_address' ? 'characters' : key === 'ip_address' ? 'none' : 'sentences'}
                  autoCorrect={key === 'ip_address' || key === 'mac_address' ? false : undefined}
                  keyboardType={key === 'ip_address' ? 'numbers-and-punctuation' : 'default'}
                  style={[styles.editorInput, key === 'description' && styles.editorTextarea, { color: tokens.textPrimary, backgroundColor: tokens.panelSolid, borderColor: editErrors[key as 'ip_address' | 'mac_address'] ? tokens.error : tokens.border }]}
                />
                {editErrors[key as 'ip_address' | 'mac_address'] ? (
                  <Text accessibilityRole="alert" style={[styles.editorFieldError, { color: tokens.error }]}>{editErrors[key as 'ip_address' | 'mac_address']}</Text>
                ) : null}
              </View>
            ))}
          </ScrollView>
          <NativeEquipmentOptionPicker
            visible={pickerKind !== null}
            title={pickerConfig.title}
            options={pickerConfig.options}
            selectedId={pickerConfig.selected}
            loading={pickerConfig.loading}
            tokens={tokens}
            onSelect={(id) => { pickerConfig.onSelect(id); setPickerKind(null); }}
            onClose={() => setPickerKind(null)}
          />
        </KeyboardAvoidingView>
      </Modal>
      <NativeEmployeeCompareSheet
        visible={employeeCompareOpen}
        ownerNo={equipment?.empl_no ?? null}
        employeeName={equipment?.employee_name || ''}
        databaseId={databaseId}
        canViewWarehouse1C={canViewWarehouse1C}
        offline={offlineMode}
        tokens={tokens}
        onClose={() => setEmployeeCompareOpen(false)}
      />
      <Modal visible={menuOpen} transparent animationType="slide" onRequestClose={() => setMenuOpen(false)}>
        <View style={styles.menuRoot}>
          <Pressable accessibilityRole="button" accessibilityLabel="Закрыть меню карточки" style={styles.menuScrim} onPress={() => setMenuOpen(false)} />
          <View style={[styles.menuSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderStrong }]}>
            <ScrollView contentContainerStyle={{
              paddingBottom: (insets?.bottom || 0) + 12,
              paddingHorizontal: Math.max(14, insets?.left || 0, insets?.right || 0),
            }}>
              <NativeActionSheetItem testID="native-equipment-copy-all" icon="content-copy" label="Скопировать всё" onPress={copyAllCard} tokens={tokens} />
              <NativeActionSheetItem testID="native-equipment-share" icon="share-variant-outline" label="Поделиться" onPress={shareCard} tokens={tokens} />
              <NativeActionSheetItem testID="native-equipment-print-qr" icon="qrcode" label="Печать QR-этикетки" onPress={() => { void printEquipmentQr(); }} tokens={tokens} disabled={qrPrinting} />
              {canWrite && !offlineMode && equipment && isPrinterLikeEquipment(equipment) ? (
                <>
                  <NativeActionSheetDivider tokens={tokens} />
                  <NativeActionSheetItem
                    testID="native-equipment-consume-consumable"
                    icon="qrcode-scan"
                    label="Списать расходник по QR"
                    onPress={consumeConsumableForEquipment}
                    tokens={tokens}
                  />
                </>
              ) : null}
              {canDeleteEquipment ? <NativeActionSheetDivider tokens={tokens} /> : null}
              {canDeleteEquipment ? (
                <NativeActionSheetItem
                  testID="native-equipment-delete"
                  icon="delete-outline"
                  label="Удалить карточку"
                  danger
                  disabled={offlineMode}
                  onPress={requestDelete}
                  tokens={tokens}
                />
              ) : null}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </AccountScreenScaffold>
    <NativeToastHost />
    </>
  );
}

function pickerValueLabel(items: Array<{ id: number | string; name: string }>, selected: number | string | null | undefined, fallback?: string): string {
  const found = items.find((item) => String(item.id) === String(selected ?? ''));
  if (found) return found.name;
  return selected == null ? '' : (fallback || '');
}

function EditorPickerRow({ label, value, hint, disabled, onPress, tokens, testID }: {
  label: string;
  value: string;
  hint?: string;
  disabled?: boolean;
  onPress: () => void;
  tokens: ReturnType<typeof useWorkspaceTokens>;
  testID: string;
}) {
  return (
    <View style={styles.editorField}>
      <Text style={[styles.editorLabel, { color: tokens.textSecondary }]}>{label}</Text>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${value || 'не выбрано'}`}
        accessibilityState={{ disabled: Boolean(disabled) }}
        disabled={disabled}
        onPress={onPress}
        style={[styles.editorPickerRow, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }, disabled && { opacity: 0.5 }]}
      >
        <Text style={[styles.editorPickerValue, { color: value ? tokens.textPrimary : tokens.textTertiary }]}>{value || 'Не выбрано'}</Text>
        <MaterialCommunityIcons name="chevron-down" size={20} color={tokens.iconMuted} />
      </Pressable>
      {hint ? <Text style={[styles.editorFieldHint, { color: tokens.textSecondary }]}>{hint}</Text> : null}
    </View>
  );
}

function EmptyTab({ tokens, label, onRetry }: { tokens: ReturnType<typeof useWorkspaceTokens>; label: string; onRetry?: () => void }) {
  return (
    <AccountSectionCard tokens={tokens} title={label}>
      {onRetry ? (
        <Pressable onPress={onRetry} accessibilityRole="button" style={[styles.retry, { borderColor: tokens.border }]}>
          <Text style={{ color: tokens.accentText, fontWeight: '800' }}>Обновить</Text>
        </Pressable>
      ) : null}
    </AccountSectionCard>
  );
}

const styles = StyleSheet.create({
  headerAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  employeeCompareRow: { minHeight: 48, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  employeeCompareText: { flex: 1, minWidth: 0 },
  employeeCompareLabel: { fontSize: 12, fontWeight: '600' },
  employeeCompareValueRow: { marginTop: 2, flexDirection: 'row', alignItems: 'center', gap: 4, minWidth: 0 },
  employeeCompareValue: { flexShrink: 1, fontSize: 15, fontWeight: '700' },
  employeeCompareHint: { marginTop: 2, fontSize: 12, fontWeight: '700' },
  maintenanceRow: { paddingVertical: 8, flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  maintenanceKind: { flexShrink: 1, minWidth: 0, fontSize: 13, fontWeight: '600' },
  maintenanceValue: { flex: 1, minWidth: 0, fontSize: 13, fontWeight: '700', textAlign: 'right' },
  maintenanceLink: { minHeight: 44, justifyContent: 'center' },
  maintenanceLinkText: { fontSize: 13, fontWeight: '800' },
  warning: { fontSize: 12, lineHeight: 17, fontWeight: '700' },
  offlineNote: { marginBottom: 4, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 7, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  offlineNoteBody: { flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0, flexGrow: 1, flexShrink: 1, flexBasis: 175 },
  offlineNoteText: { flex: 1, fontSize: 12, lineHeight: 16, fontWeight: '700' },
  checkFailedText: { width: '100%', fontSize: 11, lineHeight: 15, fontWeight: '600' },
  checkConnection: { minHeight: 44, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  checkConnectionText: { fontSize: 13, fontWeight: '800' },
  error: { fontSize: 12, lineHeight: 17, fontWeight: '700' },
  workNotice: { marginBottom: 8, fontSize: 12, lineHeight: 17, fontWeight: '600' },
  retry: { minHeight: 44, borderWidth: 1, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { minHeight: 44, justifyContent: 'center' },
  headerActions: { flexDirection: 'row' },
  heroTitle: { fontFamily: 'Manrope', fontSize: 19, lineHeight: 25, fontWeight: '800' },
  hero: { gap: 8, padding: 10, borderRadius: 16 },
  heroRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  invNo: { fontSize: 13, fontWeight: '900' },
  invPill: { flexGrow: 1, justifyContent: 'space-between', maxWidth: '100%', minHeight: 44, borderRadius: 9, paddingHorizontal: 9, paddingVertical: 4, flexDirection: 'row', alignItems: 'center', gap: 6 },
  invPillCompact: { width: '100%' },
  inlineCopyButton: { width: 44, height: 44, flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
  heroMeta: { flexGrow: 1, flexShrink: 1, flexBasis: 112, fontSize: 14, fontWeight: '600' },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 2 },
  pill: { maxWidth: '100%', minHeight: 34, borderRadius: 9, paddingHorizontal: 9, flexDirection: 'row', alignItems: 'center', gap: 6 },
  statusDot: { width: 8, height: 8, borderRadius: 4 },
  pillText: { fontSize: 12, fontWeight: '800' },
  tabs: { minHeight: 46, borderRadius: 12, padding: 3, flexDirection: 'row', flexWrap: 'wrap' },
  tab: { flexGrow: 1, flexBasis: 'auto', minHeight: 44, borderRadius: 10, paddingHorizontal: 7, paddingVertical: 8, alignItems: 'center', justifyContent: 'center' },
  tabText: { fontSize: 12, fontWeight: '800' },
  tabLoading: { minHeight: 140, alignItems: 'center', justifyContent: 'center' },
  webAction: { minHeight: 74, borderWidth: 1, borderRadius: 14, padding: 12, flexDirection: 'row', gap: 10, alignItems: 'center' },
  webActionBody: { flex: 1 },
  webActionTitle: { fontSize: 14, fontWeight: '800' },
  webActionText: { marginTop: 3, fontSize: 11, lineHeight: 16 },
  menuRoot: { flex: 1, justifyContent: 'flex-end' },
  menuScrim: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0,0,0,0.48)' },
  menuSheet: { width: '100%', maxWidth: 640, alignSelf: 'center', maxHeight: '72%', borderTopLeftRadius: 22, borderTopRightRadius: 22, borderWidth: 1, paddingTop: 8 },
  editor: { flex: 1 },
  editorHeader: { minHeight: 58, borderBottomWidth: 1, paddingHorizontal: 8, flexDirection: 'row', alignItems: 'center' },
  editorHeaderAction: { width: 88, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  editorHeaderActionCompact: { flex: 1, width: 'auto' },
  editorTitleInContent: { marginBottom: 10, fontSize: 16, fontWeight: '900' },
  editorOfflineNote: { marginBottom: 10, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  editorHeaderButton: { fontSize: 13, fontWeight: '800' },
  editorTitle: { flex: 1, textAlign: 'center', fontSize: 16, fontWeight: '900' },
  editorContent: { padding: 16, paddingBottom: 40 },
  editorHint: { marginBottom: 14, fontSize: 12, lineHeight: 17 },
  editorOptionsLoading: { marginBottom: 12 },
  editorField: { marginBottom: 12 },
  editorLabel: { marginBottom: 5, fontSize: 12, fontWeight: '800' },
  editorPickerRow: { minHeight: 48, borderWidth: 1, borderRadius: 11, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  editorPickerValue: { flex: 1, minWidth: 0, fontSize: 15, fontWeight: '600' },
  editorFieldHint: { marginTop: 4, fontSize: 12, lineHeight: 16, fontWeight: '600' },
  editorFieldError: { marginTop: 4, fontSize: 12, lineHeight: 16, fontWeight: '700' },
  editorChoices: { gap: 8, paddingBottom: 2 },
  editorChoice: { minHeight: 44, maxWidth: 260, borderWidth: 1, borderRadius: 22, paddingHorizontal: 13, justifyContent: 'center' },
  editorChoiceText: { fontSize: 12, fontWeight: '800' },
  editorInput: { minHeight: 48, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 },
  editorTextarea: { minHeight: 104, textAlignVertical: 'top' },
  ownerOption: { minHeight: 48, borderWidth: 1, borderRadius: 11, paddingHorizontal: 11, paddingVertical: 8, marginTop: 7 },
  ownerName: { fontSize: 13, fontWeight: '800' },
  ownerMeta: { marginTop: 2, fontSize: 11 },
  historyCard: { borderWidth: 1, borderRadius: 14, padding: 12, marginBottom: 8 },
  historyTitleRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  historyTitle: { flex: 1, fontSize: 14, fontWeight: '800' },
  historyDescription: { marginTop: 7, fontSize: 12, lineHeight: 17 },
  historyDate: { marginTop: 6, fontSize: 11 },
});
