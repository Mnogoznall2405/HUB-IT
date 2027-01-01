import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import useEmployeeEquipmentData from './useEmployeeEquipmentData';

const getEmployeeWarehouse = vi.fn();
const getWarehouseMovements = vi.fn();

vi.mock('../../api/equipmentSearch', () => ({
  equipmentSearchAPI: { getEmployeeEquipment: vi.fn().mockResolvedValue([]) },
}));
vi.mock('../../api/warehouse1c', () => ({
  warehouse1cAPI: {
    getEmployeeWarehouse: (...args) => getEmployeeWarehouse(...args),
    getWarehouseMovements: (...args) => getWarehouseMovements(...args),
  },
}));

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

const renderData = (employeeName) => renderHook(
  (props) => useEmployeeEquipmentData({
    open: true, ownerNo: 0, canViewWarehouse1C: true, ...props,
  }),
  { initialProps: { employeeName } },
);

describe('useEmployeeEquipmentData warehouse movements', () => {
  beforeEach(() => {
    getEmployeeWarehouse.mockReset();
    getWarehouseMovements.mockReset();
    getEmployeeWarehouse.mockImplementation(async ({ employeeName }) => ({
      status: 'matched',
      warehouse: { ref: `ref-${employeeName}` },
      balances: [],
    }));
  });

  it('never pairs a new employee with old candidate refs and stops the queue on a switch', async () => {
    const late = deferred();
    const candidates = ['old-1', 'old-2', 'old-3', 'old-4'].map(ref => ({ ref }));
    getEmployeeWarehouse.mockImplementation(({ employeeName, warehouseRef }) => {
      if (warehouseRef) return late.promise;
      return Promise.resolve(employeeName === 'A' ? { status: 'ambiguous', candidates } : { status: 'not_found' });
    });
    const { result, rerender } = renderData('A');
    await waitFor(() => expect(getEmployeeWarehouse).toHaveBeenCalledTimes(4));
    rerender({ employeeName: 'B', branchNo: 10 });
    await waitFor(() => expect(result.current.warehouseStatus).toBe('not_found'));
    expect(getEmployeeWarehouse.mock.calls.map(([params]) => [params.employeeName, params.warehouseRef])).toEqual([
      ['A', ''], ['A', 'old-1'], ['A', 'old-2'], ['A', 'old-3'], ['B', ''],
    ]);
    for (const [params] of getEmployeeWarehouse.mock.calls.slice(1, 4)) expect(params.signal.aborted).toBe(true);
    await act(async () => late.resolve({ balances: [{ qty_balance: 9 }], balances_meta: { status: 'ok' } }));
    expect(result.current.candidateBalances).toEqual({});
    expect(getEmployeeWarehouse).toHaveBeenCalledTimes(5);
  });

  it('aborts the old lookup on branch change and the pending balance on loss of access', async () => {
    const lookup = deferred();
    const balances = deferred();
    getEmployeeWarehouse.mockReturnValueOnce(lookup.promise)
      .mockResolvedValueOnce({ status: 'matched', warehouse: { ref: 'wh-10' }, source_base: 'bsbf' })
      .mockReturnValueOnce(balances.promise);
    const { result, rerender } = renderData('A');
    await waitFor(() => expect(getEmployeeWarehouse).toHaveBeenCalledTimes(1));
    rerender({ employeeName: 'A', branchNo: 10 });
    await waitFor(() => expect(result.current.warehouseBalancesLoading).toBe(true));
    const [old, current, stock] = getEmployeeWarehouse.mock.calls.map(([params]) => params);
    expect(old.signal?.aborted).toBe(true);
    expect([current.branchNo, stock.branchNo]).toEqual([10, 10]);
    expect(stock.signal.aborted).toBe(false);
    rerender({ employeeName: 'A', branchNo: 10, canViewWarehouse1C: false });
    expect(stock.signal.aborted).toBe(true);
    await act(async () => {
      lookup.resolve({ status: 'matched', warehouse: { ref: 'wrong' } });
      balances.resolve({ balances: [{ qty_balance: 9 }] });
    });
    expect(result.current.warehouseInfo).toBeNull();
    expect(result.current.warehouseBalances).toEqual([]);
    expect(getEmployeeWarehouse).toHaveBeenCalledTimes(3);
  });

  it('does not write the previous employee\'s late movements into the new employee view', async () => {
    const late = deferred();
    getWarehouseMovements.mockReturnValueOnce(late.promise);
    const { result, rerender } = renderData('A');
    await waitFor(() => expect(result.current.warehouseInfo?.ref).toBe('ref-A'));

    act(() => { result.current.handleMovementsDatesChange('2026-01-01', '2026-01-31'); });
    expect(result.current.movementsLoading).toBe(true);

    rerender({ employeeName: 'B' });
    await waitFor(() => expect(result.current.warehouseInfo?.ref).toBe('ref-B'));
    await act(async () => { late.resolve({ items: [{ id: 'from-A' }] }); await late.promise; });

    expect(result.current.warehouseMovements).toEqual([]);
    expect(result.current.movementsLoaded).toBe(false);
    expect(result.current.movementsLoading).toBe(false);
  });

  it('keeps the newest date range when an older request answers last', async () => {
    const first = deferred();
    const second = deferred();
    getWarehouseMovements.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderData('A');
    await waitFor(() => expect(result.current.warehouseInfo?.ref).toBe('ref-A'));

    act(() => { result.current.handleMovementsDatesChange('2026-01-01', '2026-01-31'); });
    act(() => { result.current.handleMovementsDatesChange('2026-02-01', '2026-02-28'); });
    await act(async () => { second.resolve({ items: [{ id: 'feb' }] }); await second.promise; });
    await act(async () => { first.resolve({ items: [{ id: 'jan' }] }); await first.promise; });

    expect(result.current.warehouseMovements).toEqual([{ id: 'feb' }]);
    expect(result.current.movementsLoading).toBe(false);
  });
});
