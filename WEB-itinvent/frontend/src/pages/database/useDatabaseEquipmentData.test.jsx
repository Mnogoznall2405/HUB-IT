import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { equipmentAPI } from '../../api/client';
import { buildCacheKey, getOrFetchSWR } from '../../lib/swrCache';
import { DATA_MODE_CONSUMABLES, DATA_MODE_EQUIPMENT } from './equipmentModel';
import { useDatabaseEquipmentData } from './useDatabaseEquipmentData';

vi.mock('../../api/client', () => ({
  equipmentAPI: {
    getTypes: vi.fn(),
    getStatuses: vi.fn(),
    getBranchesList: vi.fn(),
    getAllEquipmentGrouped: vi.fn(),
    getAllConsumablesGrouped: vi.fn(),
    getCurrentActs: vi.fn(),
  },
}));

vi.mock('../../lib/swrCache', () => ({
  buildCacheKey: vi.fn((...parts) => parts.join('|')),
  getOrFetchSWR: vi.fn(async (_cacheKey, fetcher) => ({ data: await fetcher() })),
}));

const firstItem = { INV_NO: '1001', MODEL_NAME: 'OptiPlex' };
const secondItem = { INV_NO: '2001', MODEL_NAME: 'LaserJet' };

const createProps = (overrides = {}) => ({
  dataMode: DATA_MODE_EQUIPMENT,
  selectedBranch: '',
  getDbCacheScope: vi.fn(() => 'main'),
  staleTimeMs: 1234,
  pageLimit: 2,
  prefetchPages: 1,
  ...overrides,
});

describe('useDatabaseEquipmentData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    equipmentAPI.getTypes.mockResolvedValue([{ type_no: 1 }]);
    equipmentAPI.getStatuses.mockResolvedValue([{ status_no: 1 }]);
    equipmentAPI.getBranchesList.mockResolvedValue([
      { BRANCH_NO: 1, BRANCH_NAME: 'HQ' },
      { BRANCH_NO: 2, BRANCH_NAME: 'Remote' },
    ]);
    equipmentAPI.getAllEquipmentGrouped.mockImplementation(async ({ page = 1 } = {}) => {
      if (page === 1) {
        return {
          grouped: { HQ: { Office: [firstItem] } },
          total: 2,
          pages: 2,
        };
      }
      return {
        grouped: { Remote: { Stock: [secondItem] } },
        total: 2,
        pages: 2,
      };
    });
    equipmentAPI.getAllConsumablesGrouped.mockResolvedValue({
      grouped: { Consumables: { Stock: [secondItem] } },
      total: 1,
      pages: 1,
    });
    equipmentAPI.getCurrentActs.mockReset().mockResolvedValue({ items: [] });
  });

  it('lazy-loads current acts once for loaded equipment rows and merges them', async () => {
    const itemWithId = { ...firstItem, ID: 11 };
    equipmentAPI.getAllEquipmentGrouped.mockImplementation(async ({ page = 1 } = {}) => (
      page === 1
        ? { grouped: { HQ: { Office: [itemWithId] } }, total: 1, pages: 1 }
        : { grouped: {}, total: 1, pages: 1 }
    ));
    equipmentAPI.getCurrentActs.mockResolvedValue({
      items: [{ item_id: 11, available: true, doc_no: 77, doc_number: 'Акт 77', doc_date: '2026-01-05' }],
    });
    const setFilteredData = vi.fn();

    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({
      prefetchPages: 0,
      setFilteredData,
    })));

    await waitFor(() => expect(equipmentAPI.getCurrentActs).toHaveBeenCalledWith([11]));
    await waitFor(() => expect(
      result.current.allEquipment.HQ.Office[0].current_act_available
    ).toBe(true));
    expect(result.current.allEquipment.HQ.Office[0].current_act_doc_no).toBe(77);
    expect(setFilteredData).toHaveBeenCalledWith(expect.any(Function));
    // Consumables mode must not call the equipment-only acts endpoint.
    expect(equipmentAPI.getAllConsumablesGrouped).not.toHaveBeenCalled();
  });

  it('refreshes act and photo status on a replaced list even when the item id is unchanged', async () => {
    const row = { ...firstItem, ID: 11 };
    equipmentAPI.getAllEquipmentGrouped.mockResolvedValue({ grouped: { HQ: { Office: [row] } }, total: 1 });
    equipmentAPI.getCurrentActs
      .mockResolvedValueOnce({ items: [{ item_id: 11, available: true, doc_no: 77, photo_count: 2 }] })
      .mockResolvedValueOnce({ items: [{ item_id: 11, available: false, photo_count: 0 }] });
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));
    await waitFor(() => expect(result.current.allEquipment.HQ?.Office[0].current_act_doc_no).toBe(77));
    await act(async () => { await result.current.fetchAllEquipment({ force: true }); });
    expect(result.current.allEquipment.HQ.Office[0]).toMatchObject({
      current_act_available: false, current_act_doc_no: null, photo_count: 0,
    });
  });

  it('recovers interrupted act batches on return to equipment without reloading the list', async () => {
    const row = { ...firstItem, ID: 11 };
    const pending = [];
    equipmentAPI.getAllEquipmentGrouped.mockResolvedValue({ grouped: { HQ: { Office: [row] } }, total: 1 });
    equipmentAPI.getCurrentActs.mockImplementation(() => new Promise(resolve => { pending.push(resolve); }));
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => { await result.current.switchDataMode(DATA_MODE_CONSUMABLES); });
    await act(async () => { await result.current.switchDataMode(DATA_MODE_EQUIPMENT); });
    expect(equipmentAPI.getAllEquipmentGrouped).toHaveBeenCalledTimes(1);
    expect(pending).toHaveLength(2);
    await act(async () => { pending[1]({ items: [{ item_id: 11, available: true, doc_no: 78 }] }); });
    await act(async () => { pending[0]({ items: [{ item_id: 11, available: true, doc_no: 77 }] }); });
    expect(result.current.allEquipment.HQ.Office[0].current_act_doc_no).toBe(78);
    await act(async () => { await result.current.switchDataMode(DATA_MODE_CONSUMABLES); });
    await act(async () => { await result.current.switchDataMode(DATA_MODE_EQUIPMENT); });
    expect(pending).toHaveLength(2);
  });

  it('does not fetch current acts for consumables mode', async () => {
    renderHook(() => useDatabaseEquipmentData(createProps({
      dataMode: DATA_MODE_CONSUMABLES,
      prefetchPages: 0,
    })));

    await waitFor(() => expect(equipmentAPI.getAllConsumablesGrouped).toHaveBeenCalled());
    expect(equipmentAPI.getCurrentActs).not.toHaveBeenCalled();
  });

  it('loads dictionaries, first page, and prefetched next page on mount', async () => {
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps()));

    await waitFor(() => expect(result.current.loadedCount).toBe(2));
    await waitFor(() => expect(result.current.initialLoading).toBe(false));

    expect(result.current.equipmentTypes).toEqual([{ type_no: 1, type_name: '', TYPE_NAME: '' }]);
    expect(result.current.statuses).toEqual([{ status_no: 1, status_name: '', STATUS_NAME: '' }]);
    expect(result.current.branches).toHaveLength(2);
    expect(result.current.allEquipment).toEqual({
      HQ: { Office: [firstItem] },
      Remote: { Stock: [secondItem] },
    });
    expect(result.current.serverTotal).toBe(2);
    expect(result.current.nextEquipmentPage).toBeNull();
    expect(equipmentAPI.getAllEquipmentGrouped).toHaveBeenCalledWith({ page: 1, limit: 2 });
    expect(equipmentAPI.getAllEquipmentGrouped).toHaveBeenCalledWith({ page: 2, limit: 2 });
    expect(getOrFetchSWR).toHaveBeenCalledWith(
      'equipment-grouped|main|1|2',
      expect.any(Function),
      { staleTimeMs: 1234, force: false }
    );
  });

  it('starts the grouped page fetch without waiting for dictionaries', async () => {
    let resolveTypes;
    equipmentAPI.getTypes.mockImplementation(() => new Promise((resolve) => {
      resolveTypes = resolve;
    }));

    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));

    await waitFor(() => expect(equipmentAPI.getAllEquipmentGrouped).toHaveBeenCalledWith({ page: 1, limit: 2 }));
    await waitFor(() => expect(result.current.initialLoadDone).toBe(true));
    expect(result.current.initialLoading).toBe(true);

    await act(async () => { resolveTypes([{ type_no: 1 }]); });
    await waitFor(() => expect(result.current.initialLoading).toBe(false));
  });

  it('does not start the initial load until enabled', async () => {
    const { result, rerender } = renderHook(
      (props) => useDatabaseEquipmentData(props),
      { initialProps: createProps({ enabled: false, prefetchPages: 0 }) },
    );

    expect(equipmentAPI.getTypes).not.toHaveBeenCalled();
    expect(equipmentAPI.getStatuses).not.toHaveBeenCalled();
    expect(equipmentAPI.getBranchesList).not.toHaveBeenCalled();
    expect(equipmentAPI.getAllEquipmentGrouped).not.toHaveBeenCalled();
    expect(result.current.initialLoading).toBe(true);

    rerender(createProps({ enabled: true, prefetchPages: 0 }));

    await waitFor(() => expect(equipmentAPI.getAllEquipmentGrouped).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.initialLoading).toBe(false));
    expect(equipmentAPI.getAllEquipmentGrouped).toHaveBeenCalledWith({ page: 1, limit: 2 });
  });

  it('ignores pending equipment prefetch after switching to consumables', async () => {
    let finish;
    equipmentAPI.getAllEquipmentGrouped.mockImplementation(({ page }) => page === 1
      ? Promise.resolve({ grouped: { HQ: { Office: [firstItem] } }, total: 2, pages: 2 })
      : new Promise((resolve) => { finish = resolve; }));
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps()));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    await act(async () => { await result.current.switchDataMode(DATA_MODE_CONSUMABLES); });
    await act(async () => { finish({ grouped: { Remote: { Stock: [firstItem] } }, total: 2 }); });
    expect(result.current.allEquipment).toEqual({ Consumables: { Stock: [secondItem] } });
    expect(result.current.serverTotal).toBe(1);
    expect(result.current.nextEquipmentPage).toBeNull();
  });

  it('ignores a first page completed after the database is reset', async () => {
    let finish;
    equipmentAPI.getAllEquipmentGrouped.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    act(() => { result.current.resetAllModeData(); });
    await act(async () => { finish({ grouped: { HQ: { Office: [firstItem] } }, total: 1, pages: 1 }); });
    expect(result.current.allEquipment).toEqual({});
    expect(result.current.initialLoadDone).toBe(false);
  });

  it('keeps a newer refresh when an older first page finishes last', async () => {
    const pending = [];
    equipmentAPI.getAllEquipmentGrouped.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));
    await waitFor(() => expect(pending).toHaveLength(1));
    let refresh;
    act(() => { refresh = result.current.fetchAllEquipment({ force: true }); });
    await act(async () => {
      pending[1]({ grouped: { Remote: { Stock: [secondItem] } }, total: 1, pages: 1 });
      await refresh;
    });
    await act(async () => { pending[0]({ grouped: { HQ: { Office: [firstItem] } }, total: 1, pages: 1 }); });
    expect(result.current.allEquipment).toEqual({ Remote: { Stock: [secondItem] } });
  });

  it('finishes mode loading when a forced refresh supersedes a pending mode switch', async () => {
    let finish;
    equipmentAPI.getAllConsumablesGrouped.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));
    await waitFor(() => expect(result.current.initialLoadDone).toBe(true));
    let switching;
    act(() => { switching = result.current.switchDataMode(DATA_MODE_CONSUMABLES); });
    expect(result.current.modeLoading).toBe(true);
    await act(async () => { await result.current.fetchAllEquipment({ force: true }); });
    expect(result.current.modeLoading).toBe(false);
    await act(async () => {
      finish({ grouped: {}, total: 0, pages: 1, data_version: 99 });
      await switching;
    });
    expect(result.current.allEquipment.Consumables.Stock).toHaveLength(1);
    expect(result.current.dataVersionStale).toBe(false);
  });

  it('filters displayed equipment by selected branch without shrinking allEquipment', async () => {
    const { result, rerender } = renderHook((props) => useDatabaseEquipmentData(props), {
      initialProps: createProps({ prefetchPages: 0 }),
    });

    await waitFor(() => expect(result.current.initialLoadDone).toBe(true));

    rerender(createProps({ selectedBranch: 'HQ', prefetchPages: 0 }));

    await waitFor(() => expect(result.current.total).toBe(1));
    expect(result.current.equipment).toEqual({ HQ: { Office: [firstItem] } });
    expect(result.current.allEquipment).toEqual({ HQ: { Office: [firstItem] } });
  });

  it('uses consumables endpoint in consumables mode', async () => {
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({
      dataMode: DATA_MODE_CONSUMABLES,
      prefetchPages: 0,
    })));

    await waitFor(() => expect(result.current.loadedCount).toBe(1));

    expect(equipmentAPI.getAllConsumablesGrouped).toHaveBeenCalledWith({ page: 1, limit: 2 });
    expect(equipmentAPI.getAllEquipmentGrouped).not.toHaveBeenCalled();
    expect(buildCacheKey).toHaveBeenCalledWith('consumables-grouped', 'main', 1, 2);
  });

  it('restores cached mode data without refetching grouped pages', async () => {
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));

    await waitFor(() => expect(result.current.initialLoadDone).toBe(true));
    const equipmentCallsBeforeSwitch = equipmentAPI.getAllEquipmentGrouped.mock.calls.length;

    await act(async () => {
      await result.current.switchDataMode(DATA_MODE_CONSUMABLES);
    });

    await waitFor(() => expect(result.current.loadedCount).toBe(1));
    expect(equipmentAPI.getAllConsumablesGrouped).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.switchDataMode(DATA_MODE_EQUIPMENT);
    });

    expect(result.current.allEquipment).toEqual({ HQ: { Office: [firstItem] } });
    expect(equipmentAPI.getAllEquipmentGrouped.mock.calls.length).toBe(equipmentCallsBeforeSwitch);
    expect(result.current.modeLoading).toBe(false);
  });

  it('resets loaded equipment state and can force refresh', async () => {
    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));

    await waitFor(() => expect(result.current.loadedCount).toBe(1));

    act(() => {
      result.current.resetEquipmentData();
    });

    expect(result.current.loadedCount).toBe(0);
    expect(result.current.equipment).toEqual({});
    expect(result.current.nextEquipmentPage).toBeNull();

    await act(async () => {
      await result.current.refreshCurrentDbData({ force: true });
    });

    expect(getOrFetchSWR).toHaveBeenLastCalledWith(
      'equipment-grouped|main|1|2',
      expect.any(Function),
      { staleTimeMs: 1234, force: true }
    );
  });

  it('flags stale data when a later response carries a newer data_version', async () => {
    let version = 1;
    equipmentAPI.getAllEquipmentGrouped.mockImplementation(async ({ page = 1 } = {}) => (
      page === 1
        ? { grouped: { HQ: { Office: [firstItem] } }, total: 1, pages: 1, data_version: version }
        : { grouped: {}, total: 1, pages: 1, data_version: version }
    ));

    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));
    await waitFor(() => expect(result.current.loadedCount).toBe(1));
    expect(result.current.dataVersionStale).toBe(false);

    // Someone else mutated the data; the next list response reports a newer version.
    version = 2;
    await act(async () => {
      await result.current.fetchAllEquipment({ force: false, mode: DATA_MODE_EQUIPMENT });
    });
    expect(result.current.dataVersionStale).toBe(true);
  });

  it('clears the stale flag on a force refresh and tracks point-refresh versions', async () => {
    let version = 3;
    equipmentAPI.getAllEquipmentGrouped.mockImplementation(async ({ page = 1 } = {}) => (
      page === 1
        ? { grouped: { HQ: { Office: [firstItem] } }, total: 1, pages: 1, data_version: version }
        : { grouped: {}, total: 1, pages: 1, data_version: version }
    ));

    const { result } = renderHook(() => useDatabaseEquipmentData(createProps({ prefetchPages: 0 })));
    await waitFor(() => expect(result.current.loadedCount).toBe(1));

    // A point refresh (by-inv-nos) already saw the newer version — no stale nag.
    act(() => {
      result.current.notifyDataVersion(4);
    });
    version = 4;
    await act(async () => {
      await result.current.fetchAllEquipment({ force: false, mode: DATA_MODE_EQUIPMENT });
    });
    expect(result.current.dataVersionStale).toBe(false);

    // Force refresh clears the flag even when the server version advanced.
    version = 5;
    await act(async () => {
      await result.current.fetchAllEquipment({ force: true, mode: DATA_MODE_EQUIPMENT });
    });
    expect(result.current.dataVersionStale).toBe(false);
  });
});
