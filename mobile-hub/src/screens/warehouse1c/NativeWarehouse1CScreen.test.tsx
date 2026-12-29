import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { useLocalSearchParams } from 'expo-router';
import { useEffect } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import * as warehouseApi from '../../api/warehouse1cApi';
import { NativeWarehouse1CScreen } from './NativeWarehouse1CScreen';

let mockPermissions = ['warehouse_1c.read'];
let mockOfflineMode = false;
let mockUser: { role: string } | null = { role: 'user' };

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: mockUser,
    offlineMode: mockOfflineMode,
    hasPermission: (permission: string) => mockPermissions.includes(permission),
  }),
}));
jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'system' } }),
}));
jest.mock('../../api/warehouse1cApi', () => {
  const actual = jest.requireActual('../../api/warehouse1cApi');
  return {
    ...actual,
    getWarehouse1CBalances: jest.fn(),
    getWarehouse1CCatalogStatus: jest.fn(),
    getWarehouse1CDismissedWarehouses: jest.fn(),
    getWarehouse1CMovementDetail: jest.fn(),
    getWarehouse1CMovements: jest.fn(),
    searchWarehouse1CCatalog: jest.fn(),
    syncWarehouse1CCatalog: jest.fn(),
  };
});
jest.mock('../../warehouse1c/nativeWarehouse1cFiles', () => ({
  downloadNativeWarehouse1cFile: jest.fn(),
  downloadNativeWarehouse1cPreview: jest.fn(),
}));
jest.mock('../../files/nativeAttachmentDownloads', () => ({
  openNativeFile: jest.fn(async () => undefined),
  shareNativeFile: jest.fn(async () => undefined),
}));

const mockedParams = useLocalSearchParams as jest.Mock;
const initialAppState = AppState.currentState;

afterEach(() => {
  AppState.currentState = initialAppState;
  jest.restoreAllMocks();
});

function deferNext(request: jest.Mock) {
  let finish!: (result: unknown) => void;
  request.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  return finish;
}

const status: warehouseApi.Warehouse1CCatalogStatus = {
  status: 'ok',
  nomenclature_count: 120,
  warehouses_count: 7,
  updated_at: '2026-08-24T10:00:00Z',
  age_seconds: 600,
  stale_after_seconds: 7200,
  nomenclature_truncated: false,
  warehouses_truncated: false,
  sync_in_progress: false,
  complete: true,
  source: 'app_db_indexed_snapshot',
};

const balance: warehouseApi.Warehouse1CBalance = {
  nomenclatureRef: 'nom-1', nomenclatureCode: 'M-1', nomenclatureName: 'Монитор',
  characteristicName: '', seriesRef: '', seriesName: '', seriesNumber: '',
  warehouseRef: 'wh-1', warehouseName: 'Склад Иванов',
  qtyBalance: 2, costBalance: 100, costAccountingBalance: 90, avgPrice: 50,
  batchStatusName: '', costMethodName: '',
  torg12Number: '', torg12Date: '', invoiceNumber: '', invoiceDate: '',
};

const movementMeta: warehouseApi.Warehouse1CListMeta = {
  status: 'ok', returned: 1, total: 1, hasMore: false, truncated: false,
  asOf: '', source: 'live_1c', incompleteReason: '', nextCursor: '', ambiguousWarehouses: null,
};

const movement: warehouseApi.Warehouse1CMovement = {
  registrarRef: 'reg-1', registrarName: 'Перемещение товаров', registrarNumber: '77',
  registrarDate: '2026-09-01T00:00:00Z', period: '2026-09-01T00:00:00Z',
  isTransfer: true, canOpenDetail: true,
  transferFromWarehouseName: 'Склад А', transferToWarehouseName: 'Склад Б', warehouseName: '',
  qtyStart: 1, qtyIn: 3, qtyOut: 1, qtyEnd: 5,
  costStart: 0, costIn: 0, costOut: 0, costEnd: 0,
  costAccountingStart: 0, costAccountingIn: 0, costAccountingOut: 0, costAccountingEnd: 0,
  avgPriceStart: 0, avgPriceEnd: 0,
  torg12Number: '', torg12Date: '', invoiceNumber: '', invoiceDate: '',
};

beforeEach(() => {
  jest.clearAllMocks();
  AppState.currentState = 'active';
  mockPermissions = ['warehouse_1c.read'];
  mockOfflineMode = false;
  mockUser = { role: 'user' };
  mockedParams.mockReturnValue({});
  (warehouseApi.getWarehouse1CCatalogStatus as jest.Mock).mockResolvedValue(status);
  (warehouseApi.syncWarehouse1CCatalog as jest.Mock).mockResolvedValue(status);
  (warehouseApi.searchWarehouse1CCatalog as jest.Mock).mockResolvedValue([
    { ref: 'nom-1', code: 'M-1', name: 'Монитор' },
  ]);
  (warehouseApi.getWarehouse1CBalances as jest.Mock).mockResolvedValue({
    items: [balance],
    meta: { status: 'ok', returned: 1, total: 1, hasMore: false, truncated: false, asOf: '', source: 'live_1c', incompleteReason: '', nextCursor: '', ambiguousWarehouses: null },
  });
  (warehouseApi.getWarehouse1CMovements as jest.Mock).mockResolvedValue({
    items: [movement],
    meta: movementMeta,
  });
  (warehouseApi.getWarehouse1CDismissedWarehouses as jest.Mock).mockResolvedValue({
    items: [],
    meta: { status: 'ok', returned: 0, total: 0, hasMore: false, truncated: false, asOf: '', source: 'zup', incompleteReason: '', nextCursor: '', ambiguousWarehouses: null },
  });
  (warehouseApi.getWarehouse1CMovementDetail as jest.Mock).mockResolvedValue({
    registrarRef: 'reg-1', registrarName: 'Перемещение товаров', registrarNumber: '77',
    registrarDate: '2026-09-01T00:00:00Z', documentTitle: 'Перемещение между складами',
    isTransfer: true, transferFromWarehouseName: 'Склад А', transferToWarehouseName: 'Склад Б',
    warehouseName: '', counterpartyName: '', comment: '',
    files: [{ ref: 'f-1', name: 'акт.pdf', size: 2048, contentType: 'application/pdf' }],
    filesStatus: 'ok', filesMessage: '',
  });
});

it('formats supporting document dates only for the expanded balance', async () => {
  const formatted = jest.spyOn(Date.prototype, 'toLocaleDateString');
  const items = Array.from({ length: 30 }, (_, index) => ({
    ...balance, nomenclatureRef: String(index), nomenclatureName: 'Монитор ' + index,
    torg12Date: '2026-09-01', invoiceDate: '2026-09-01',
    torg12Number: 'Т-65', invoiceNumber: 'С-98',
  }));
  (warehouseApi.getWarehouse1CBalances as jest.Mock).mockResolvedValueOnce({
    items, meta: { ...movementMeta, total: items.length, returned: items.length },
  });
  const view = await render(<NativeWarehouse1CScreen />);
  await fireEvent.press(view.getByTestId('native-warehouse-1c-balances-search'));
  await view.findByText('Монитор 0');
  const beforeExpansion = formatted.mock.calls.length;
  expect(view.queryByText(/Т-65/)).toBeNull();
  await fireEvent.press(view.getByText('Монитор 0'));
  expect(view.getByLabelText('Движения по Монитор 0')).toBeTruthy();
  expect(warehouseApi.getWarehouse1CBalances).toHaveBeenCalledTimes(1);
  expect(view.getByText(/ТОРГ-12: Т-65.*СФ: С-98/)).toBeTruthy();
  expect(formatted.mock.calls.length).toBeGreaterThan(beforeExpansion);
  expect(beforeExpansion).toBe(0);
});

it('restores an interrupted movement detail without reloading the list or repeating completed work', async () => {
  const listener = jest.spyOn(AppState, 'addEventListener');
  const request = warehouseApi.getWarehouse1CMovementDetail as jest.Mock;
  const finish = deferNext(request);
  mockedParams.mockReturnValue({ tab: 'movements', nomenclatureRef: 'nom-1' });
  const view = await render(<NativeWarehouse1CScreen />);
  const change = listener.mock.calls.find(([event]) => event === 'change')![1] as (state: AppStateStatus) => void;
  await fireEvent.press(await view.findByLabelText('Открыть документ № 77'));
  await act(async () => { change('background'); change('active'); });
  expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);
  await view.findByText('акт.pdf');
  await act(async () => { finish(null); change('background'); change('active'); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(warehouseApi.getWarehouse1CMovements).toHaveBeenCalledTimes(1);
  expect(view.getByText('акт.pdf')).toBeTruthy();
});

it('loads balances after picking filters and pressing search', async () => {
  const view = await render(<NativeWarehouse1CScreen />);
  expect(view.getByTestId('native-warehouse-1c-balances-search')).toBeTruthy();
  await fireEvent.changeText(view.getByTestId('native-warehouse-1c-balances-query'), 'монитор');
  await fireEvent.press(view.getByTestId('native-warehouse-1c-balances-search'));
  await waitFor(() => expect(view.getByText('Монитор')).toBeTruthy());
  expect(warehouseApi.getWarehouse1CBalances).toHaveBeenCalledWith(expect.objectContaining({
    query: 'монитор', limit: 200,
  }));
  expect(view.getByText(/Склад Иванов/)).toBeTruthy();
  await view.unmount();
});

it('keeps the catalog search behind the catalog segment', async () => {
  const view = await render(<NativeWarehouse1CScreen />);
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-current'));
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-catalog'));
  await waitFor(() => expect(view.getByText(/Каталог актуален/)).toBeTruthy());
  await fireEvent.changeText(view.getByTestId('native-warehouse-1c-search'), ' мон ');
  await waitFor(() => expect(view.getByText('Монитор')).toBeTruthy());
  expect(warehouseApi.searchWarehouse1CCatalog).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'nomenclature', query: 'мон', limit: 30,
  }));
  await view.unmount();
});

it('moves from a balance row to the movements segment and queries movements', async () => {
  const view = await render(<NativeWarehouse1CScreen />);
  await fireEvent.changeText(view.getByTestId('native-warehouse-1c-balances-query'), 'монитор');
  await fireEvent.press(view.getByTestId('native-warehouse-1c-balances-search'));
  await waitFor(() => expect(view.getByLabelText(/Показать детали/)).toBeTruthy());
  expect(view.getByText('Монитор').props.numberOfLines).toBe(1);
  await fireEvent.press(view.getByLabelText(/Показать детали/));
  await waitFor(() => expect(view.getByText('Движения по позиции')).toBeTruthy());
  expect(view.getByText('Монитор').props.numberOfLines).toBeUndefined();
  expect(view.getByText('Монитор').props.selectable).toBe(true);
  expect(view.getByText(/Склад Иванов/).props.numberOfLines).toBeUndefined();
  expect(view.getByText(/Склад Иванов/).props.selectable).toBe(true);
  await fireEvent.press(view.getByText('Движения по позиции'));
  await waitFor(() => expect(warehouseApi.getWarehouse1CMovements).toHaveBeenCalledWith(expect.objectContaining({
    nomenclatureRef: 'nom-1', warehouseRef: 'wh-1',
  })));
  await waitFor(() => expect(view.getByText(/Перемещение товаров|№ 77/)).toBeTruthy());
  expect(warehouseApi.getWarehouse1CMovements).toHaveBeenCalledTimes(1);
  await view.unmount();
});

it.each(['позиция', 'склад', 'период'])('drops rows and a late next page when changing %s', async (filter) => {
  mockedParams.mockReturnValue({ tab: 'movements', nomenclatureRef: 'nom-1', warehouseRef: 'wh-1' });
  const request = warehouseApi.getWarehouse1CMovements as jest.Mock;
  const page = { items: [movement], meta: { ...movementMeta, total: 2, hasMore: true, nextCursor: 'old-cursor' } };
  request.mockResolvedValueOnce(page);
  const finish = deferNext(request);
  const view = await render(<NativeWarehouse1CScreen />);
  await fireEvent.press(await view.findByTestId('native-warehouse-1c-movements-more'));
  expect(request.mock.calls[1][0].cursor).toBe('old-cursor');
  if (filter === 'период') {
    await fireEvent.press(view.getByTestId('native-warehouse-1c-movements-filters'));
    await fireEvent.press(view.getByTestId('native-warehouse-1c-period-30'));
    request.mockResolvedValueOnce({ items: [{ ...movement, registrarNumber: '78' }], meta: movementMeta });
    await fireEvent.press(view.getByTestId('native-warehouse-1c-filters-apply'));
    await view.findByText(/№ 78/);
    expect(request.mock.calls[2][0].cursor).toBe('');
  } else {
    await fireEvent.press(view.getByLabelText(`Сбросить ${filter}`));
  }
  expect(request.mock.calls[1][0].signal.aborted).toBe(true);
  expect(view.queryByText(/№ 77/)).toBeNull();
  await act(async () => { finish(page); });
  expect(view.queryByText(/№ 77/)).toBeNull();
  expect(view.queryByTestId('native-warehouse-1c-movements-more')).toBeNull();
  expect(request).toHaveBeenCalledTimes(filter === 'период' ? 3 : 2);
  await view.unmount();
});

it.each([
  { tab: 'balances', api: warehouseApi.getWarehouse1CBalances, result: /Склад Иванов/ },
  { tab: 'movements', api: warehouseApi.getWarehouse1CMovements, result: /№ 77/ },
  { tab: 'dismissed', api: warehouseApi.getWarehouse1CDismissedWarehouses, result: /Склады уволенных сотрудников не найдены/ },
])('resumes only interrupted $tab requests in the active, focused screen', async ({ tab, api, result }) => {
  let focused = true;
  const router = jest.requireMock<typeof import('expo-router')>('expo-router');
  jest.spyOn(router, 'useFocusEffect').mockImplementation(function useTestFocus(callback) {
    useEffect(() => focused ? callback() : undefined, [callback, focused]);
  });
  const listener = jest.spyOn(AppState, 'addEventListener');
  mockedParams.mockReturnValue(tab === 'movements' ? { tab, nomenclatureRef: 'nom-1' } : { tab });
  const request = api as jest.Mock;
  const finish = deferNext(request);
  const view = await render(<NativeWarehouse1CScreen />);
  if (tab === 'balances') {
    await fireEvent.changeText(view.getByTestId('native-warehouse-1c-balances-query'), 'монитор');
    await fireEvent.press(view.getByTestId('native-warehouse-1c-balances-search'));
  }
  const change = listener.mock.calls.find(([event]) => event === 'change')![1] as (state: AppStateStatus) => void;
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => { change('background'); });
  expect(request.mock.calls[0][0].signal.aborted).toBe(true);
  focused = false;
  await view.rerender(<NativeWarehouse1CScreen />);
  await act(async () => { change('active'); });
  expect(request).toHaveBeenCalledTimes(1);
  focused = true;
  await view.rerender(<NativeWarehouse1CScreen />);
  await view.findByText(result);
  if (tab === 'balances') expect(request.mock.calls[1][0].query).toBe('монитор');
  await act(async () => { finish({ items: [], meta: null }); });
  await act(async () => { change('background'); });
  await act(async () => { change('active'); });
  expect(request).toHaveBeenCalledTimes(2);
  expect(view.getByText(result)).toBeTruthy();
  await view.unmount();
});

it('disables offline refresh and loads dismissed on the first reconnect', async () => {
  mockedParams.mockReturnValue({ tab: 'movements', nomenclatureRef: 'nom-1' });
  const view = await render(<NativeWarehouse1CScreen />);
  await view.findByText(/№ 77/);
  mockOfflineMode = true;
  await view.rerender(<NativeWarehouse1CScreen />);
  expect(view.getByTestId('native-warehouse-1c-movements-list').props.refreshControl).toBeFalsy();
  expect(view.getByText(/№ 77/)).toBeTruthy();
  expect(view.queryByLabelText('Открыть документ № 77')).toBeNull();
  expect(warehouseApi.getWarehouse1CMovementDetail).not.toHaveBeenCalled();
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-current'));
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-dismissed'));
  expect(view.getByTestId('native-warehouse-1c-dismissed-list').props.refreshControl).toBeFalsy();
  expect(warehouseApi.getWarehouse1CDismissedWarehouses).not.toHaveBeenCalled();
  mockOfflineMode = false;
  await view.rerender(<NativeWarehouse1CScreen />);
  await waitFor(() => expect(warehouseApi.getWarehouse1CDismissedWarehouses).toHaveBeenCalledTimes(1));
  expect(warehouseApi.getWarehouse1CMovements).toHaveBeenCalledTimes(1);
  await view.unmount();
});

it('opens the movement document sheet and lists attached files', async () => {
  const view = await render(<NativeWarehouse1CScreen />);
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-current'));
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-movements'));
  await fireEvent.press(view.getByTestId('native-warehouse-1c-movements-filters'));
  await fireEvent.press(view.getByTestId('native-warehouse-1c-filter-nomenclature'));
  await fireEvent.changeText(view.getByTestId('native-warehouse-1c-picker-search'), 'мон');
  await waitFor(() => expect(view.getByLabelText('Выбрать Монитор')).toBeTruthy());
  await fireEvent.press(view.getByLabelText('Выбрать Монитор'));
  await fireEvent.press(view.getByTestId('native-warehouse-1c-filters-apply'));
  await waitFor(() => expect(view.getByText(/№ 77/)).toBeTruthy());
  await fireEvent.press(view.getByLabelText('Открыть документ № 77'));
  await waitFor(() => expect(view.getByText('акт.pdf')).toBeTruthy());
  expect(warehouseApi.getWarehouse1CMovementDetail).toHaveBeenCalledWith('reg-1', expect.anything());
  await view.unmount();
});

it('lazy-loads dismissed warehouses on the dismissed segment', async () => {
  const view = await render(<NativeWarehouse1CScreen />);
  expect(warehouseApi.getWarehouse1CDismissedWarehouses).not.toHaveBeenCalled();
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-current'));
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-dismissed'));
  await waitFor(() => expect(warehouseApi.getWarehouse1CDismissedWarehouses).toHaveBeenCalled());
  await waitFor(() => expect(view.getByText('Склады уволенных сотрудников не найдены.')).toBeTruthy());
  await view.unmount();
});

it('does not request warehouse data without permission or while offline', async () => {
  mockPermissions = [];
  const denied = await render(<NativeWarehouse1CScreen />);
  await waitFor(() => expect(denied.getByText('Нет доступа')).toBeTruthy());
  expect(warehouseApi.getWarehouse1CBalances).not.toHaveBeenCalled();
  await denied.unmount();

  jest.clearAllMocks();
  mockPermissions = ['warehouse_1c.read'];
  mockOfflineMode = true;
  const offline = await render(<NativeWarehouse1CScreen />);
  await waitFor(() => expect(offline.getByText(/Требуется сеть/)).toBeTruthy());
  await fireEvent.press(offline.getByTestId('native-warehouse-1c-balances-search'));
  expect(warehouseApi.getWarehouse1CBalances).not.toHaveBeenCalled();
  await offline.unmount();
});

const openCatalogTab = async (view: Awaited<ReturnType<typeof render>>) => {
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-current'));
  await fireEvent.press(view.getByTestId('native-warehouse-1c-tab-catalog'));
  await waitFor(() => expect(warehouseApi.getWarehouse1CCatalogStatus).toHaveBeenCalledTimes(1));
};

it('syncs the 1C catalog once for an admin and refetches the status', async () => {
  mockUser = { role: 'admin' };
  let resolveSync: ((value: warehouseApi.Warehouse1CCatalogStatus) => void) | undefined;
  (warehouseApi.syncWarehouse1CCatalog as jest.Mock).mockImplementation(
    () => new Promise((resolve) => { resolveSync = resolve; }),
  );
  const view = await render(<NativeWarehouse1CScreen />);
  await openCatalogTab(view);

  await fireEvent.press(view.getByTestId('native-warehouse-1c-catalog-sync'));
  // A rapid second tap while the POST is in flight must not issue another one.
  await fireEvent.press(view.getByTestId('native-warehouse-1c-catalog-sync'));
  expect(warehouseApi.syncWarehouse1CCatalog).toHaveBeenCalledTimes(1);

  await act(async () => { resolveSync?.(status); });
  await waitFor(() => expect(view.getByText(/Синхронизация завершена · Номенклатура: 120 · Склады: 7/)).toBeTruthy());
  // Web parity: after the sync settles the status endpoint is queried again.
  await waitFor(() => expect(warehouseApi.getWarehouse1CCatalogStatus).toHaveBeenCalledTimes(2));
  await view.unmount();
});

it('shows the sync error and keeps the action available for a retry', async () => {
  mockUser = { role: 'admin' };
  (warehouseApi.syncWarehouse1CCatalog as jest.Mock).mockRejectedValue(new Error('bridge down'));
  const view = await render(<NativeWarehouse1CScreen />);
  await openCatalogTab(view);

  await fireEvent.press(view.getByTestId('native-warehouse-1c-catalog-sync'));
  await waitFor(() => expect(view.getByText('bridge down')).toBeTruthy());
  expect(warehouseApi.syncWarehouse1CCatalog).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(warehouseApi.getWarehouse1CCatalogStatus).toHaveBeenCalledTimes(2));

  (warehouseApi.syncWarehouse1CCatalog as jest.Mock).mockResolvedValue(status);
  await fireEvent.press(view.getByTestId('native-warehouse-1c-catalog-sync'));
  await waitFor(() => expect(warehouseApi.syncWarehouse1CCatalog).toHaveBeenCalledTimes(2));
  await view.unmount();
});

it('hides the catalog sync for non-admins and disables it offline', async () => {
  // A regular warehouse_1c.read user never sees the admin-only action.
  const view = await render(<NativeWarehouse1CScreen />);
  await openCatalogTab(view);
  expect(view.queryByTestId('native-warehouse-1c-catalog-sync')).toBeNull();
  await view.unmount();

  mockUser = { role: 'admin' };
  mockOfflineMode = true;
  const offline = await render(<NativeWarehouse1CScreen />);
  await fireEvent.press(offline.getByTestId('native-warehouse-1c-tab-current'));
  await fireEvent.press(offline.getByTestId('native-warehouse-1c-tab-catalog'));
  const syncButton = await offline.findByTestId('native-warehouse-1c-catalog-sync');
  expect(syncButton.props.accessibilityState?.disabled).toBe(true);
  await fireEvent.press(syncButton);
  expect(warehouseApi.syncWarehouse1CCatalog).not.toHaveBeenCalled();
  await offline.unmount();
});
