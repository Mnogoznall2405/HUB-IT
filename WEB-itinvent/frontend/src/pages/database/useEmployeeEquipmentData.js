/* global AbortController console */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { equipmentSearchAPI } from '../../api/equipmentSearch';
import { warehouse1cAPI } from '../../api/warehouse1c';
import { isBalancesMetaIncomplete } from './employeeCompareModel';
import { resolveWarehouseErrorMessage } from './warehouse1cShared';

// Mirrors backend EMPLOYEE_WAREHOUSE_MATCH_LIMIT: a candidate list this long may be
// truncated, so it stays ambiguous and is never summed.
const SUMMABLE_CANDIDATES_LIMIT = 20;
// Several 1C warehouses of one person are loaded a few at a time: the 1C queue is shared.
const CANDIDATE_LOAD_CONCURRENCY = 3;

// Owns all remote state of the employee equipment dialog: Hub equipment list,
// the matched/candidate 1C warehouse with balances, and lazy warehouse
// movements. `resetView` is invoked whenever the dialog (re)opens or closes so
// the caller can clear its local filter state in the same pass.
export default function useEmployeeEquipmentData({
  open,
  ownerNo,
  employeeName,
  warehouseRef = '',
  branchNo,
  resolveInventoryBranch = false,
  canViewWarehouse1C = false,
  allowCrossDatabase = false,
  resetView,
}) {
  const [route, setRoute] = useState({});
  const [hubItems, setHubItems] = useState([]);
  const [hubLoading, setHubLoading] = useState(false);
  const [hubError, setHubError] = useState('');
  const [hubWarning, setHubWarning] = useState('');

  const [warehouseLoading, setWarehouseLoading] = useState(false);
  const [warehouseBalancesLoading, setWarehouseBalancesLoading] = useState(false);
  const [warehouseError, setWarehouseError] = useState('');
  const [warehouseStatus, setWarehouseStatus] = useState('');
  const [warehouseInfo, setWarehouseInfo] = useState(null);
  const [warehouseCandidates, setWarehouseCandidates] = useState([]);
  const [warehouseBalances, setWarehouseBalances] = useState([]);
  const [warehouseBalancesMeta, setWarehouseBalancesMeta] = useState(null);
  const [warehouseTab, setWarehouseTab] = useState('balances');
  const [warehouseMovements, setWarehouseMovements] = useState([]);
  const [warehouseMovementsMeta, setWarehouseMovementsMeta] = useState(null);
  const [movementsLoading, setMovementsLoading] = useState(false);
  const [movementsError, setMovementsError] = useState('');
  const [movementsLoaded, setMovementsLoaded] = useState(false);
  const [movementsDateFrom, setMovementsDateFrom] = useState('');
  const [movementsDateTo, setMovementsDateTo] = useState('');
  const [warehouseLoaded, setWarehouseLoaded] = useState(false);
  // Ambiguous match: balances of every candidate warehouse, loaded on expand.
  const [candidateBalances, setCandidateBalances] = useState({});
  const candidateSessionRef = useRef(null);
  // Movements request identity: bumped on every new load and on every employee/warehouse
  // reset, so a late answer for a previous employee/period never writes into the current view.
  const movementsSeqRef = useRef(0);
  const movementsInFlightRef = useRef(false);
  const [employmentStatus, setEmploymentStatus] = useState('');
  const [employmentLabel, setEmploymentLabel] = useState('');

  const resetWarehouseState = useCallback(() => {
    setWarehouseLoading(false);
    setWarehouseBalancesLoading(false);
    setWarehouseError('');
    setWarehouseStatus('');
    setWarehouseInfo(null);
    setWarehouseCandidates([]);
    setWarehouseBalances([]);
    setWarehouseBalancesMeta(null);
    setWarehouseTab('balances');
    setWarehouseMovements([]);
    setWarehouseMovementsMeta(null);
    setMovementsLoading(false);
    setMovementsError('');
    setMovementsLoaded(false);
    setMovementsDateFrom('');
    setMovementsDateTo('');
    setWarehouseLoaded(false);
    candidateSessionRef.current = null;
    movementsSeqRef.current += 1;
    movementsInFlightRef.current = false;
    setCandidateBalances({});
    setEmploymentStatus('');
    setEmploymentLabel('');
  }, []);

  useEffect(() => {
    const canLoadHub = Boolean(ownerNo);
    const canLoadWarehouse = Boolean(canViewWarehouse1C && (employeeName || warehouseRef));
    if (!open || (!canLoadHub && !canLoadWarehouse)) {
      setHubItems([]);
      setHubError('');
      setHubWarning('');
      setHubLoading(false);
      resetView?.();
      resetWarehouseState();
      return undefined;
    }

    const controller = new AbortController();
    const { signal } = controller;
    setHubLoading(canLoadHub);
    setHubError('');
    setHubWarning('');
    setHubItems([]);
    resetView?.();
    resetWarehouseState();

    // A name search may have no selected branch. Resolve it from the authorized items first.
    const resolveBranch = resolveInventoryBranch && !branchNo && !allowCrossDatabase;
    let currentBranch = branchNo;
    let currentWarehouseRef = warehouseRef;
    let routeError = '';
    setRoute({ branchNo });
    const hubPromise = canLoadHub
      ? equipmentSearchAPI.getEmployeeEquipment(ownerNo, {
          employeeName,
          allDatabases: allowCrossDatabase,
        })
          .then((data) => {
            if (signal.aborted) return;
            const items = Array.isArray(data)
              ? data
              : (Array.isArray(data?.equipment) ? data.equipment : null);
            if (items === null) {
              throw new Error('Malformed employee equipment response');
            }
            const selected = items.find(row => Number(row.branch_no ?? row.BRANCH_NO) === Number(branchNo));
            const sources = new Set(items.map(row => row.one_c_source).filter(Boolean));
            const source = selected?.one_c_source || (resolveBranch && sources.size === 1 ? [...sources][0] : null);
            if (canLoadWarehouse && resolveBranch && sources.size > 1) {
              routeError = 'У сотрудника оборудование в двух базах 1С. Откройте сотрудника из строки нужного филиала.';
            }
            const projects = new Set(items.filter(r => r.one_c_source === 'bsbf')
              .map(r => Number(r.branch_no ?? r.BRANCH_NO)).filter(Boolean));
            if (canLoadWarehouse && resolveBranch && source === 'bsbf' && projects.size > 1) {
              routeError = 'У сотрудника оборудование в нескольких проектах. Откройте строку нужного филиала.';
            }
            if (resolveBranch && source && !routeError) {
              const first = items.find(row => row.one_c_source === source);
              currentBranch = first.branch_no ?? first.BRANCH_NO;
              // An unscoped search can only supply a reference from the legacy catalog.
              if (source === 'bsbf') currentWarehouseRef = '';
            }
            setRoute(prev => ({ branchNo: currentBranch, source: prev.source || source }));
            setHubItems(items);
            // Cross-DB lookups report per-DB failures — surface them so a
            // partial list isn't mistaken for the complete picture.
            const dbErrors = Array.isArray(data?.db_errors) ? data.db_errors : [];
            setHubWarning(dbErrors.length
              ? `Не удалось получить данные из баз: ${dbErrors.join(', ')} — список может быть неполным.`
              : '');
          })
          .catch((err) => {
            if (signal.aborted) return;
            if (resolveBranch) routeError = 'Не удалось определить филиал для сверки с 1С.';
            console.error('Failed to load employee equipment:', err);
            setHubError('Не удалось загрузить оборудование сотрудника из Хаба.');
            setHubItems([]);
          })
          .finally(() => {
            if (!signal.aborted) setHubLoading(false);
          })
      : Promise.resolve();

    let warehousePromise = Promise.resolve();
    if (canLoadWarehouse) {
      setWarehouseLoading(true);
      warehousePromise = (resolveBranch ? hubPromise : Promise.resolve()).then(() => {
        if (signal.aborted) return null;
        if (routeError) throw new Error(routeError);
        return warehouse1cAPI.getEmployeeWarehouse({
          employeeName, warehouseRef: currentWarehouseRef, loadBalances: false, signal,
          ...(currentBranch ? { branchNo: currentBranch } : {}),
        });
      })
        .then((data) => {
          if (signal.aborted) return;
          if (data?.source_base) setRoute((prev) => ({ ...prev, source: data.source_base }));
          setWarehouseStatus(data?.status || '');
          setWarehouseInfo(data?.warehouse || null);
          const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
          // Bind the queue to the response that supplied its warehouse refs, including
          // the branch resolved from Hub. A later render may already target another owner.
          candidateSessionRef.current = { employeeName, branchNo: currentBranch, signal, candidates, requested: new Set() };
          setWarehouseCandidates(candidates);
          setWarehouseBalances(Array.isArray(data?.balances) ? data.balances : []);
          setWarehouseBalancesMeta(data?.balances_meta || null);
          setEmploymentStatus(data?.employment_status || '');
          setEmploymentLabel(data?.employment_label || '');
          setWarehouseLoaded(true);
          setWarehouseLoading(false);

          const matchedWarehouseRef = data?.status === 'matched' ? data?.warehouse?.ref : '';
          if (!matchedWarehouseRef) return;
          setWarehouseBalancesLoading(true);
          return warehouse1cAPI.getEmployeeWarehouse({
            employeeName,
            warehouseRef: matchedWarehouseRef,
            ...(currentBranch ? { branchNo: currentBranch } : {}),
            loadBalances: true,
            signal,
          })
            .then((balancesData) => {
              if (signal.aborted) return;
              setWarehouseBalances(Array.isArray(balancesData?.balances) ? balancesData.balances : []);
              setWarehouseBalancesMeta(balancesData?.balances_meta || null);
              if (balancesData?.employment_status || balancesData?.employment_label) {
                setEmploymentStatus(balancesData.employment_status || '');
                setEmploymentLabel(balancesData.employment_label || '');
              }
            })
            .catch((err) => {
              if (signal.aborted) return;
              console.error('Failed to load employee warehouse balances from 1C:', err);
              setWarehouseError(resolveWarehouseErrorMessage(
                err,
                'Склад найден, но не удалось получить его остатки из 1С.',
              ));
            })
            .finally(() => {
              if (!signal.aborted) setWarehouseBalancesLoading(false);
            });
        })
        .catch((err) => {
          if (signal.aborted) return;
          console.error('Failed to load employee warehouse from 1C:', err);
          setWarehouseError(routeError || resolveWarehouseErrorMessage(err, 'Не удалось получить данные склада из 1С.'));
          setWarehouseStatus('');
          setWarehouseInfo(null);
          setWarehouseCandidates([]);
          setWarehouseBalances([]);
          setWarehouseBalancesMeta(null);
          setEmploymentStatus('');
          setEmploymentLabel('');
          setWarehouseLoaded(true);
        })
        .finally(() => {
          if (!signal.aborted) setWarehouseLoading(false);
        });
    }

    void hubPromise;
    void warehousePromise;

    return () => {
      controller.abort();
      movementsSeqRef.current += 1;
    };
  }, [open, ownerNo, employeeName, warehouseRef, branchNo, resolveInventoryBranch, canViewWarehouse1C, allowCrossDatabase, resetView, resetWarehouseState]);

  const loadWarehouseMovements = useCallback(async (cursor = '', dateFrom, dateTo) => {
    const ref = warehouseInfo?.ref;
    if (!canViewWarehouse1C || !ref) return;
    // "Load more" appends to the current page: a second click while one is in flight would
    // either duplicate or reorder pages, so it is ignored until the first one lands.
    if (cursor && movementsInFlightRef.current) return;

    movementsSeqRef.current += 1;
    const seq = movementsSeqRef.current;
    movementsInFlightRef.current = true;
    setMovementsLoading(true);
    setMovementsError('');
    try {
      const data = await warehouse1cAPI.getWarehouseMovements({
        branchNo: route.branchNo,
        warehouseRef: ref,
        limit: 100,
        cursor,
        dateFrom: dateFrom ?? movementsDateFrom,
        dateTo: dateTo ?? movementsDateTo,
      });
      if (seq !== movementsSeqRef.current) return;
      const items = Array.isArray(data?.items) ? data.items : [];
      setWarehouseMovements((prev) => (cursor ? [...prev, ...items] : items));
      setWarehouseMovementsMeta(data || null);
      setMovementsLoaded(true);
    } catch (err) {
      if (seq !== movementsSeqRef.current) return;
      console.error('Failed to load warehouse movements from 1C:', err);
      setMovementsError(resolveWarehouseErrorMessage(err, 'Не удалось загрузить перемещения склада из 1С.'));
      setMovementsLoaded(true);
    } finally {
      if (seq === movementsSeqRef.current) {
        movementsInFlightRef.current = false;
        setMovementsLoading(false);
      }
    }
  }, [canViewWarehouse1C, route.branchNo, warehouseInfo?.ref, movementsDateFrom, movementsDateTo]);

  const handleLoadMoreMovements = useCallback((cursor) => {
    void loadWarehouseMovements(cursor || '');
  }, [loadWarehouseMovements]);

  const handleMovementsDatesChange = useCallback((from, to) => {
    setMovementsDateFrom(from);
    setMovementsDateTo(to);
    setWarehouseMovements([]);
    setWarehouseMovementsMeta(null);
    setMovementsLoaded(true);
    void loadWarehouseMovements('', from, to);
  }, [loadWarehouseMovements]);

  useEffect(() => {
    if (
      warehouseTab === 'movements'
      && warehouseInfo?.ref
      && !movementsLoaded
      && !movementsLoading
    ) {
      void loadWarehouseMovements();
    }
  }, [warehouseTab, warehouseInfo?.ref, movementsLoaded, movementsLoading, loadWarehouseMovements]);

  const loadCandidateBalances = useCallback((candidateRef) => {
    const ref = String(candidateRef || '');
    const session = candidateSessionRef.current;
    if (!ref || !session || session.signal.aborted || !session.candidates.some(candidate => candidate?.ref === ref)) {
      return Promise.resolve();
    }
    // Loaded or in flight: expanding again must not refetch; a failure retries.
    if (session.requested.has(ref)) return Promise.resolve();
    session.requested.add(ref);
    setCandidateBalances((prev) => ({ ...prev, [ref]: { loading: true, error: '', rows: [], meta: null } }));
    return warehouse1cAPI.getEmployeeWarehouse({
      employeeName: session.employeeName, branchNo: session.branchNo, signal: session.signal,
      warehouseRef: ref, loadBalances: true,
    })
      .then((data) => {
        if (session.signal.aborted) return;
        setCandidateBalances((prev) => ({
          ...prev,
          [ref]: {
            loading: false,
            error: '',
            rows: Array.isArray(data?.balances) ? data.balances : [],
            meta: data?.balances_meta || null,
          },
        }));
      })
      .catch((err) => {
        if (session.signal.aborted) return;
        console.error('Failed to load candidate warehouse balances from 1C:', err);
        session.requested.delete(ref);
        setCandidateBalances((prev) => ({
          ...prev,
          [ref]: {
            loading: false,
            error: resolveWarehouseErrorMessage(err, 'Не удалось получить остатки склада из 1С.'),
            rows: [],
            meta: null,
          },
        }));
      });
  }, []);

  // One person with several 1C warehouses (one per object): the Hub equipment is compared
  // with the sum of all of them, like the backend summary does.
  const summableCandidates = useMemo(() => (
    warehouseStatus === 'ambiguous'
    && warehouseCandidates.length > 0
    && warehouseCandidates.length < SUMMABLE_CANDIDATES_LIMIT
      ? warehouseCandidates
      : []
  ), [warehouseStatus, warehouseCandidates]);

  useEffect(() => {
    if (!open || !canViewWarehouse1C || summableCandidates.length === 0) return undefined;
    let cancelled = false;
    const queue = summableCandidates.map((candidate) => candidate?.ref).filter(Boolean);
    const worker = async () => {
      while (!cancelled && queue.length) {
        await loadCandidateBalances(queue.shift());
      }
    };
    void Promise.all(
      Array.from({ length: Math.min(CANDIDATE_LOAD_CONCURRENCY, queue.length) }, worker),
    );
    return () => { cancelled = true; };
  }, [open, canViewWarehouse1C, summableCandidates, loadCandidateBalances]);

  // Summed balances exist only when every candidate loaded completely: a partial sum
  // must not look like a smaller warehouse.
  const summedCandidates = useMemo(() => {
    if (summableCandidates.length === 0) return null;
    const rows = [];
    let oldestAsOf = null;
    for (const candidate of summableCandidates) {
      const state = candidateBalances[candidate?.ref];
      if (!state || state.loading || state.error || isBalancesMetaIncomplete(state.meta)) return null;
      rows.push(...state.rows);
      const asOf = state.meta?.as_of ?? state.meta?.asOf;
      if (Number.isFinite(Date.parse(asOf)) && (oldestAsOf === null || Date.parse(asOf) < Date.parse(oldestAsOf))) {
        oldestAsOf = asOf;
      }
    }
    return { balances: rows, meta: { status: 'ok', ...(oldestAsOf ? { as_of: oldestAsOf } : {}) } };
  }, [summableCandidates, candidateBalances]);

  // Either request can finish first. Filter against the confirmed warehouse source
  // even when the owner has no equipment in the branch that opened the dialog.
  const comparedItems = useMemo(() => {
    if (!canViewWarehouse1C || allowCrossDatabase || !route.source) return hubItems;
    return hubItems.filter(row => {
      if (row.one_c_source && row.one_c_source !== route.source) return false;
      const branch = row.branch_no ?? row.BRANCH_NO;
      return route.source !== 'bsbf' || !route.branchNo || !branch || Number(branch) === Number(route.branchNo);
    });
  }, [hubItems, canViewWarehouse1C, allowCrossDatabase, route.source, route.branchNo]);

  return {
    route: { ...route, mixed: comparedItems.length !== hubItems.length },
    summedCandidateBalances: summedCandidates?.balances ?? null,
    summedCandidateMeta: summedCandidates?.meta ?? null,
    hubItems: comparedItems,
    hubLoading,
    hubError,
    hubWarning,
    warehouseLoading,
    warehouseBalancesLoading,
    warehouseError,
    warehouseStatus,
    warehouseInfo,
    warehouseCandidates,
    warehouseBalances,
    warehouseBalancesMeta,
    warehouseTab,
    setWarehouseTab,
    warehouseMovements,
    warehouseMovementsMeta,
    movementsLoading,
    movementsError,
    movementsLoaded,
    movementsDateFrom,
    movementsDateTo,
    warehouseLoaded,
    employmentStatus,
    employmentLabel,
    candidateBalances,
    loadCandidateBalances,
    handleMovementsDatesChange,
    handleLoadMoreMovements,
  };
}
