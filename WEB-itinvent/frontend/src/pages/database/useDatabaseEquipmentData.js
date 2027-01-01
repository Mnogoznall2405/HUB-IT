import { useCallback, useEffect, useRef, useState } from 'react';

import { equipmentAPI } from '../../api/client';
import { buildCacheKey, getOrFetchSWR } from '../../lib/swrCache';
import {
  DATA_MODE_CONSUMABLES,
  DATA_MODE_EQUIPMENT,
  mergeCurrentActsIntoGrouped,
} from './equipmentModel';
import {
  countGroupedItems,
  filterGroupedByBranch,
  mergeGroupedEquipment,
} from './databaseListModel';
import { normalizeDatabaseText, normalizeGroupedDatabaseData } from './textEncoding';

export const DATABASE_EQUIPMENT_PAGE_LIMIT = 1000;
export const DATABASE_EQUIPMENT_PREFETCH_PAGES = 1;
export const DATABASE_SWR_STALE_TIME_MS = 30_000;

const LOAD_MORE_RETRY_DELAY_MS = 5000;

const createEmptyModeSnapshot = () => ({
  allEquipment: {},
  equipment: {},
  total: 0,
  serverTotal: 0,
  loadedCount: 0,
  nextEquipmentPage: null,
  equipmentPagesTotal: 1,
  initialLoadDone: false,
});

const buildModeSnapshot = ({
  allEquipment,
  equipment,
  total,
  serverTotal,
  loadedCount,
  nextEquipmentPage,
  equipmentPagesTotal,
  initialLoadDone,
}) => ({
  allEquipment,
  equipment,
  total,
  serverTotal,
  loadedCount,
  nextEquipmentPage,
  equipmentPagesTotal,
  initialLoadDone,
});

export function useDatabaseEquipmentData({
  enabled = true,
  dataMode,
  selectedBranch,
  getDbCacheScope,
  setFilteredData,
  staleTimeMs = DATABASE_SWR_STALE_TIME_MS,
  pageLimit = DATABASE_EQUIPMENT_PAGE_LIMIT,
  prefetchPages = DATABASE_EQUIPMENT_PREFETCH_PAGES,
  notifyDatabaseError,
}) {
  const initialLoadStartedRef = useRef(false);
  const dataModeRef = useRef(dataMode);
  const generationRef = useRef(0);
  const loadingMoreRef = useRef(null);
  const loadMoreRetryAtRef = useRef(0);
  const currentScopeRef = useRef(getDbCacheScope);
  currentScopeRef.current = getDbCacheScope;
  const modeSnapshotsRef = useRef({
    [DATA_MODE_EQUIPMENT]: null,
    [DATA_MODE_CONSUMABLES]: null,
  });
  // During a list load reserve each ID once. When restoring a tab, only
  // trust act statuses already committed to the snapshot's actual rows.
  const currentActsRequestedRef = useRef(new Set());
  // Last server data_version observed per db scope; a newer version on any
  // subsequent response means someone else mutated the data meanwhile.
  const seenDataVersionRef = useRef({});
  const [dataVersionStale, setDataVersionStale] = useState(false);
  const [comparisonRevision, setComparisonRevision] = useState(0);
  const bumpComparisonRevision = useCallback(() => {
    setComparisonRevision((prev) => prev + 1);
  }, []);

  // Point-refresh call sites already applied fresh rows: advance the baseline
  // silently so the next list page doesn't nag about our own mutation.
  const notifyDataVersion = useCallback((version, { scope = null } = {}) => {
    const next = Number(version);
    if (!Number.isFinite(next) || next <= 0) return;
    const resolvedScope = scope ?? currentScopeRef.current();
    const seen = seenDataVersionRef.current[resolvedScope];
    if (seen === undefined || next > seen) {
      seenDataVersionRef.current[resolvedScope] = next;
      if (seen !== undefined) bumpComparisonRevision();
    }
  }, [bumpComparisonRevision]);

  // List loads are the staleness witness: a newer version than the baseline
  // means the loaded pages predate someone else's mutation.
  const handleListDataVersion = useCallback((version, { clearStale = false, scope = null } = {}) => {
    const next = Number(version);
    if (!Number.isFinite(next) || next <= 0) return;
    const resolvedScope = scope ?? currentScopeRef.current();
    const seen = seenDataVersionRef.current[resolvedScope];
    if (clearStale) {
      setDataVersionStale(false);
    } else if (seen !== undefined && next > seen) {
      setDataVersionStale(true);
    }
    if (seen === undefined || next > seen) {
      seenDataVersionRef.current[resolvedScope] = next;
      if (seen !== undefined) bumpComparisonRevision();
    }
  }, [bumpComparisonRevision]);

  const [initialLoading, setInitialLoading] = useState(true);
  const [modeLoading, setModeLoading] = useState(false);
  const [equipmentTypes, setEquipmentTypes] = useState([]);
  const [branches, setBranches] = useState([]);
  const [statuses, setStatuses] = useState([]);
  const [equipment, setEquipment] = useState({});
  const [allEquipment, setAllEquipment] = useState({});
  const [total, setTotal] = useState(0);
  const [serverTotal, setServerTotal] = useState(0);
  const [loadedCount, setLoadedCount] = useState(0);
  const [nextEquipmentPage, setNextEquipmentPage] = useState(null);
  const [equipmentPagesTotal, setEquipmentPagesTotal] = useState(1);
  const [loadingMoreEquipment, setLoadingMoreEquipment] = useState(false);
  const [initialLoadDone, setInitialLoadDone] = useState(false);

  useEffect(() => {
    dataModeRef.current = dataMode;
  }, [dataMode]);

  const persistCurrentModeSnapshot = useCallback(() => {
    if (!initialLoadDone) return;
    modeSnapshotsRef.current[dataModeRef.current] = buildModeSnapshot({
      allEquipment,
      equipment,
      total,
      serverTotal,
      loadedCount,
      nextEquipmentPage,
      equipmentPagesTotal,
      initialLoadDone,
    });
  }, [
    allEquipment,
    equipment,
    total,
    serverTotal,
    loadedCount,
    nextEquipmentPage,
    equipmentPagesTotal,
    initialLoadDone,
  ]);

  const applyModeSnapshot = useCallback((snapshot) => {
    if (!snapshot) return;
    setAllEquipment(snapshot.allEquipment);
    setEquipment(snapshot.equipment);
    setTotal(snapshot.total);
    setServerTotal(snapshot.serverTotal);
    setLoadedCount(snapshot.loadedCount);
    setNextEquipmentPage(snapshot.nextEquipmentPage);
    setEquipmentPagesTotal(snapshot.equipmentPagesTotal);
    setInitialLoadDone(snapshot.initialLoadDone);
  }, []);

  const fetchEquipmentTypes = useCallback(async ({ force = false } = {}) => {
    const scope = getDbCacheScope();
    try {
      const cacheKey = buildCacheKey('equipment-types', scope);
      const { data: response } = await getOrFetchSWR(
        cacheKey,
        () => equipmentAPI.getTypes(),
        { staleTimeMs, force }
      );
      const normalized = (Array.isArray(response) ? response : []).map((item) => {
        if (!item || typeof item !== 'object') return item;
        return {
          ...item,
          type_name: normalizeDatabaseText(item.type_name),
          TYPE_NAME: normalizeDatabaseText(item.TYPE_NAME),
        };
      });
      if (scope !== currentScopeRef.current()) return;
      setEquipmentTypes(normalized);
    } catch (error) {
      if (scope === currentScopeRef.current()) console.error('Error fetching types:', error);
    }
  }, [getDbCacheScope, staleTimeMs]);

  const fetchStatuses = useCallback(async ({ force = false } = {}) => {
    const scope = getDbCacheScope();
    try {
      const cacheKey = buildCacheKey('equipment-statuses', scope);
      const { data: response } = await getOrFetchSWR(
        cacheKey,
        () => equipmentAPI.getStatuses(),
        { staleTimeMs, force }
      );
      const normalized = (Array.isArray(response) ? response : []).map((item) => {
        if (!item || typeof item !== 'object') return item;
        return {
          ...item,
          status_name: normalizeDatabaseText(item.status_name),
          STATUS_NAME: normalizeDatabaseText(item.STATUS_NAME),
        };
      });
      if (scope !== currentScopeRef.current()) return;
      setStatuses(normalized);
    } catch (error) {
      if (scope === currentScopeRef.current()) console.error('Error fetching statuses:', error);
    }
  }, [getDbCacheScope, staleTimeMs]);

  const fetchBranches = useCallback(async ({ force = false } = {}) => {
    const scope = getDbCacheScope();
    try {
      const cacheKey = buildCacheKey('equipment-branches-list', scope);
      const { data } = await getOrFetchSWR(
        cacheKey,
        () => equipmentAPI.getBranchesList(),
        { staleTimeMs, force }
      );
      const normalized = (Array.isArray(data) ? data : []).map((item) => {
        if (!item || typeof item !== 'object') return item;
        return {
          ...item,
          branch_name: normalizeDatabaseText(item.branch_name),
          BRANCH_NAME: normalizeDatabaseText(item.BRANCH_NAME),
        };
      });
      if (scope !== currentScopeRef.current()) return;
      setBranches(normalized);
    } catch (error) {
      if (scope === currentScopeRef.current()) console.error('Error fetching branches:', error);
    }
  }, [getDbCacheScope, staleTimeMs]);

  const fetchEquipmentGroupedPage = useCallback(async (page, { force = false, mode = dataModeRef.current } = {}) => {
    const safePage = Math.max(1, Number(page || 1));
    const requestScope = getDbCacheScope();
    const groupedCacheKey = mode === DATA_MODE_CONSUMABLES ? 'consumables-grouped' : 'equipment-grouped';
    const cacheKey = buildCacheKey(
      groupedCacheKey,
      requestScope,
      safePage,
      pageLimit
    );
    const { data } = await getOrFetchSWR(
      cacheKey,
      () => (
        mode === DATA_MODE_CONSUMABLES
          ? equipmentAPI.getAllConsumablesGrouped({ page: safePage, limit: pageLimit })
          : equipmentAPI.getAllEquipmentGrouped({ page: safePage, limit: pageLimit })
      ),
      { staleTimeMs, force }
    );
    return {
      ...(data || {}),
      grouped: normalizeGroupedDatabaseData(data?.grouped || {}),
    };
  }, [getDbCacheScope, pageLimit, staleTimeMs]);

  // Lazy batch for the "current act" column: the list endpoint no longer runs
  // the heavy enrich CTE; visible rows fetch acts in one call and merge in.
  const loadCurrentActsForGrouped = useCallback((groupedData, isCurrent, { restoring = false } = {}) => {
    if (!groupedData || typeof equipmentAPI.getCurrentActs !== 'function') return;

    const requested = currentActsRequestedRef.current;
    const freshIds = [];
    Object.values(groupedData).forEach((locations) => {
      Object.values(locations || {}).forEach((items) => {
        (items || []).forEach((item) => {
          const id = Number(item?.ID ?? item?.id);
          if (!Number.isFinite(id) || requested.has(id)) return;
          requested.add(id);
          if (!restoring || item.current_act_available == null) freshIds.push(id);
        });
      });
    });
    if (!freshIds.length) return;

    void (async () => {
      for (let start = 0; start < freshIds.length; start += DATABASE_EQUIPMENT_PAGE_LIMIT) {
        if (!isCurrent()) return;
        const batch = freshIds.slice(start, start + DATABASE_EQUIPMENT_PAGE_LIMIT);
        try {
          const response = await equipmentAPI.getCurrentActs(batch);
          if (!isCurrent()) return;
          const actsByItemId = {};
          (response?.items || []).forEach((entry) => {
            if (entry?.item_id != null) actsByItemId[entry.item_id] = entry;
          });
          if (!Object.keys(actsByItemId).length) continue;
          const merge = (prev) => (isCurrent() ? mergeCurrentActsIntoGrouped(prev, actsByItemId) : prev);
          setAllEquipment(merge);
          setFilteredData?.((prev) => (prev == null ? prev : merge(prev)));
        } catch (error) {
          batch.forEach(id => requested.delete(id));
          if (isCurrent()) console.error('Error fetching current acts:', error);
        }
      }
    })();
  }, [setFilteredData]);

  const loadMoreEquipmentPages = useCallback(({
    startPage = null,
    maxPages = 1,
    force = false,
    totalPagesOverride = null,
    mode = dataModeRef.current,
  } = {}) => {
    const resolvedTotalPages = Number(totalPagesOverride || equipmentPagesTotal || 1);
    const initialPage = startPage ?? nextEquipmentPage;
    if (!initialPage || initialPage > resolvedTotalPages || loadingMoreRef.current !== null) return undefined;
    if (Date.now() < loadMoreRetryAtRef.current) return undefined;
    const generation = generationRef.current;
    const scope = getDbCacheScope();
    const isCurrent = () => generation === generationRef.current
      && mode === dataModeRef.current && scope === currentScopeRef.current();
    loadingMoreRef.current = generation;

    setLoadingMoreEquipment(true);
    return (async () => {
      let cursor = initialPage;
      let loadedPagesInRun = 0;
      let mergedChunk = {};
      let latestServerTotal = serverTotal;

      while (cursor <= resolvedTotalPages && loadedPagesInRun < Math.max(1, maxPages)) {
        const pageResult = await fetchEquipmentGroupedPage(cursor, { force, mode });
        if (!isCurrent()) return;
        handleListDataVersion(pageResult.data_version, { scope });
        mergedChunk = mergeGroupedEquipment(mergedChunk, pageResult.grouped || {});
        latestServerTotal = Number(pageResult.total || latestServerTotal || 0);
        cursor += 1;
        loadedPagesInRun += 1;
      }

      if (loadedPagesInRun > 0) {
        setAllEquipment((prev) => {
          if (!isCurrent()) return prev;
          const nextGrouped = mergeGroupedEquipment(prev, mergedChunk);
          setLoadedCount(countGroupedItems(nextGrouped));
          return nextGrouped;
        });
        if (mode === DATA_MODE_EQUIPMENT) {
          loadCurrentActsForGrouped(mergedChunk, isCurrent);
        }
      }

      setServerTotal(latestServerTotal || 0);
      setNextEquipmentPage(cursor <= resolvedTotalPages ? cursor : null);
    })().catch((error) => {
      if (isCurrent()) {
        loadMoreRetryAtRef.current = Date.now() + LOAD_MORE_RETRY_DELAY_MS;
        console.error('Error loading additional equipment pages:', error);
      }
    }).finally(() => {
      if (loadingMoreRef.current === generation) loadingMoreRef.current = null;
      if (isCurrent()) setLoadingMoreEquipment(false);
    });
  }, [
    nextEquipmentPage,
    equipmentPagesTotal,
    getDbCacheScope,
    serverTotal,
    fetchEquipmentGroupedPage,
    handleListDataVersion,
    loadCurrentActsForGrouped,
  ]);

  const fetchAllEquipment = useCallback(async ({
    force = false,
    mode = dataModeRef.current,
    selectedBranchOverride = selectedBranch,
  } = {}) => {
    const generation = ++generationRef.current;
    const scope = getDbCacheScope();
    const isCurrent = () => generation === generationRef.current
      && mode === dataModeRef.current && scope === currentScopeRef.current();
    loadingMoreRef.current = null;
    setLoadingMoreEquipment(false);
    try {
      const firstPageResult = await fetchEquipmentGroupedPage(1, { force, mode });
      if (!isCurrent()) return;
      handleListDataVersion(firstPageResult.data_version, { clearStale: force, scope });
      const firstGrouped = firstPageResult.grouped || {};
      const firstLoadedCount = countGroupedItems(firstGrouped);
      const totalFromServer = Number(firstPageResult.total || firstLoadedCount || 0);
      const pagesFromServer = Math.max(
        1,
        Number(firstPageResult.pages || Math.ceil((totalFromServer || 0) / pageLimit) || 1)
      );
      const filtered = filterGroupedByBranch(firstGrouped, selectedBranchOverride);
      const filteredCount = countGroupedItems(filtered);

      setAllEquipment(firstGrouped);
      setEquipment(filtered);
      setLoadedCount(firstLoadedCount);
      setTotal(filteredCount);
      setServerTotal(totalFromServer || firstLoadedCount);
      setEquipmentPagesTotal(pagesFromServer);
      setNextEquipmentPage(pagesFromServer > 1 ? 2 : null);
      setInitialLoadDone(true);
      if (force) bumpComparisonRevision();
      if (mode === DATA_MODE_EQUIPMENT) {
        currentActsRequestedRef.current = new Set();
        loadCurrentActsForGrouped(firstGrouped, isCurrent);
      }

      modeSnapshotsRef.current[mode] = buildModeSnapshot({
        allEquipment: firstGrouped,
        equipment: filtered,
        total: filteredCount,
        serverTotal: totalFromServer || firstLoadedCount,
        loadedCount: firstLoadedCount,
        nextEquipmentPage: pagesFromServer > 1 ? 2 : null,
        equipmentPagesTotal: pagesFromServer,
        initialLoadDone: true,
      });

      if (pagesFromServer > 1 && prefetchPages > 0) {
        void loadMoreEquipmentPages({
          startPage: 2,
          maxPages: prefetchPages,
          force,
          totalPagesOverride: pagesFromServer,
          mode,
        });
      }
    } catch (error) {
      if (isCurrent()) {
        console.error('Error fetching equipment:', error);
        notifyDatabaseError?.(
          error?.response?.data?.detail || 'Не удалось загрузить данные базы. Повторите попытку.'
        );
      }
    } finally {
      if (isCurrent()) setModeLoading(false);
    }
  }, [
    notifyDatabaseError,
    fetchEquipmentGroupedPage,
    handleListDataVersion,
    loadMoreEquipmentPages,
    loadCurrentActsForGrouped,
    pageLimit,
    prefetchPages,
    selectedBranch,
    getDbCacheScope,
    bumpComparisonRevision,
  ]);

  const refreshCurrentDbData = useCallback(async ({ force = false } = {}) => {
    const generation = generationRef.current;
    const scope = getDbCacheScope();
    await Promise.all([
      fetchEquipmentTypes({ force }),
      fetchStatuses({ force }),
      fetchBranches({ force }),
    ]);
    if (generation === generationRef.current && scope === currentScopeRef.current()) {
      await fetchAllEquipment({ force, mode: dataModeRef.current });
    }
  }, [fetchEquipmentTypes, fetchStatuses, fetchBranches, fetchAllEquipment, getDbCacheScope]);

  const resetEquipmentData = useCallback(() => {
    generationRef.current += 1;
    loadingMoreRef.current = null;
    currentActsRequestedRef.current = new Set();
    loadMoreRetryAtRef.current = 0;
    setInitialLoadDone(false);
    setEquipment({});
    setAllEquipment({});
    setTotal(0);
    setServerTotal(0);
    setLoadedCount(0);
    setEquipmentPagesTotal(1);
    setNextEquipmentPage(null);
    setLoadingMoreEquipment(false);
    setModeLoading(false);
    setDataVersionStale(false);
  }, []);

  const resetAllModeData = useCallback(() => {
    modeSnapshotsRef.current = {
      [DATA_MODE_EQUIPMENT]: null,
      [DATA_MODE_CONSUMABLES]: null,
    };
    resetEquipmentData();
  }, [resetEquipmentData]);

  const switchDataMode = useCallback(async (nextMode) => {
    const currentMode = dataModeRef.current;
    if (nextMode === currentMode) return;

    persistCurrentModeSnapshot();

    dataModeRef.current = nextMode;
    generationRef.current += 1;
    loadingMoreRef.current = null;
    setLoadingMoreEquipment(false);

    currentActsRequestedRef.current = new Set();
    loadMoreRetryAtRef.current = 0;
    const cachedSnapshot = modeSnapshotsRef.current[nextMode];
    if (cachedSnapshot?.initialLoadDone) {
      applyModeSnapshot(cachedSnapshot);
      if (nextMode === DATA_MODE_EQUIPMENT) {
        const generation = generationRef.current;
        const scope = getDbCacheScope();
        loadCurrentActsForGrouped(cachedSnapshot.allEquipment, () => (
          generation === generationRef.current && scope === currentScopeRef.current()
        ), { restoring: true });
      }
      setModeLoading(false);
      return;
    }

    setModeLoading(true);
    applyModeSnapshot(createEmptyModeSnapshot());
    await fetchAllEquipment({ force: false, mode: nextMode });
  }, [applyModeSnapshot, fetchAllEquipment, getDbCacheScope, loadCurrentActsForGrouped, persistCurrentModeSnapshot]);

  useEffect(() => {
    if (!initialLoadDone) return;

    const filtered = filterGroupedByBranch(allEquipment, selectedBranch);
    setEquipment(filtered);
    setTotal(countGroupedItems(filtered));
  }, [selectedBranch, allEquipment, initialLoadDone]);

  useEffect(() => {
    if (!initialLoadDone) return;
    modeSnapshotsRef.current[dataModeRef.current] = buildModeSnapshot({
      allEquipment,
      equipment,
      total,
      serverTotal,
      loadedCount,
      nextEquipmentPage,
      equipmentPagesTotal,
      initialLoadDone,
    });
  }, [
    allEquipment,
    equipment,
    total,
    serverTotal,
    loadedCount,
    nextEquipmentPage,
    equipmentPagesTotal,
    initialLoadDone,
  ]);

  useEffect(() => {
    if (!enabled || initialLoadStartedRef.current) return;
    initialLoadStartedRef.current = true;
    void (async () => {
      setInitialLoading(true);
      try {
        await Promise.all([
          fetchEquipmentTypes(),
          fetchStatuses(),
          fetchBranches(),
          fetchAllEquipment({ force: false, mode: dataModeRef.current }),
        ]);
      } finally {
        setInitialLoading(false);
      }
    })();
  }, [enabled, fetchEquipmentTypes, fetchStatuses, fetchBranches, fetchAllEquipment]);

  return {
    initialLoading,
    modeLoading,
    loading: initialLoading,
    equipmentTypes,
    branches,
    statuses,
    equipment,
    allEquipment,
    total,
    serverTotal,
    loadedCount,
    nextEquipmentPage,
    equipmentPagesTotal,
    loadingMoreEquipment,
    initialLoadDone,
    dataVersionStale,
    comparisonRevision,
    notifyDataVersion,
    setAllEquipment,
    setLoadedCount,
    setServerTotal,
    setTotal,
    loadMoreEquipmentPages,
    fetchAllEquipment,
    refreshCurrentDbData,
    resetEquipmentData,
    resetAllModeData,
    switchDataMode,
  };
}

export default useDatabaseEquipmentData;
