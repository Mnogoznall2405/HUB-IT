import { createRef, useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import * as Print from 'expo-print';
import { Alert, Share, StyleSheet } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import * as databaseApi from '../../api/databaseApi';
import * as equipmentCatalog from '../../cache/nativeEquipmentCatalogSnapshot';
import * as snapshotCache from '../../cache/nativeSnapshotCache';
import { pickNativeDatabaseActPdf } from '../../database/nativeDatabaseActUpload';
import { downloadEquipmentAct } from '../../database/nativeDatabaseFiles';
import { NativeDatabaseQrScannerModal } from '../../components/database/NativeDatabaseQrScannerModal';
import * as motion from '../../components/ui/useMotionActive';
import { NativeEquipmentActions, type NativeEquipmentActionsHandle } from '../../components/database/NativeEquipmentActions';
import { nativeDatabaseListSignature, updateNativeEquipmentDetailSnapshot } from '../../database/nativeDatabaseSnapshot';
import { getFluentTokens } from '../../theme/fluentTokens';
import { NativeDatabaseScreen } from './NativeDatabaseScreen';
import { NativeEquipmentDetailScreen } from './NativeEquipmentDetailScreen';

let mockPermissions = ['database.read'];
let mockOfflineMode = false;
let mockInventoryUserId = 17;
let mockRole = 'user';
const mockCheckServer = jest.fn();
const mockBattery = jest.fn(async () => 'restricted');

jest.mock('../../auth/AuthContext', () => ({
  useServerCheck: () => ({ ok: false, at: Date.now(), ms: 15 }),
  useAuth: () => ({
    checkServerNow: mockCheckServer,
    offlineMode: mockOfflineMode,
    user: { id: mockInventoryUserId, role: mockRole },
    hasPermission: (permission: string) => mockPermissions.includes(permission),
  }),
}));

jest.mock('../../network/batteryOptimization', () => ({
  getBatteryOptimizationState: () => mockBattery(),
  openBatteryOptimizationSettings: jest.fn(),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'system' } }),
}));


jest.mock('../../api/databaseApi', () => ({
  EquipmentWorkValidationError: class extends Error {},
  getCurrentDatabase: jest.fn(),
  listEquipment: jest.fn(),
  listConsumables: jest.fn(),
  listAvailableDatabases: jest.fn(),
  searchEquipment: jest.fn(),
  searchEquipmentActs: jest.fn(),
  switchDatabase: jest.fn(),
  touchRecentEquipmentCard: jest.fn(),
  getEquipment: jest.fn(),
  getEquipmentActs: jest.fn(),
  getEquipmentByInvNos: jest.fn(),
  getEquipmentHistory: jest.fn(),
  getEquipmentWorkHistories: jest.fn(),
  updateEquipment: jest.fn(),
  updateConsumableQuantity: jest.fn(),
  consumeConsumableStock: jest.fn(),
  listCompatiblePrinterModels: jest.fn(),
  listRecentEquipmentCards: jest.fn(),
  listRecentEquipmentActs: jest.fn(),
  touchRecentEquipmentAct: jest.fn(),
  deleteConsumable: jest.fn(),
  createEquipment: jest.fn(),
  createConsumable: jest.fn(),
  listEquipmentBranches: jest.fn(),
  listEquipmentLocations: jest.fn(),
  listEquipmentTypes: jest.fn(),
  listEquipmentStatuses: jest.fn(),
  listEquipmentModels: jest.fn(),
  searchEquipmentOwners: jest.fn(),
  listEquipmentOwnerDepartments: jest.fn(),
  getConsumableById: jest.fn(),
  submitEquipmentTransfer: jest.fn(),
  getEquipmentTransferJob: jest.fn(),
  transferEquipmentToDatabase: jest.fn(),
  emailDbTransferAct: jest.fn(),
  deleteEquipment: jest.fn(),
  recordEquipmentWork: jest.fn(),
  sendEquipmentTransferActsEmail: jest.fn(),
  parseUploadedEquipmentAct: jest.fn(),
  getUploadedEquipmentActDraft: jest.fn(),
  commitUploadedEquipmentAct: jest.fn(),
}));

jest.mock('../../database/nativeDatabaseFiles', () => ({ downloadEquipmentAct: jest.fn(), downloadGeneratedTransferAct: jest.fn(), downloadDbTransferAct: jest.fn() }));
jest.mock('../../database/nativeDatabaseActUpload', () => ({
  ...jest.requireActual('../../database/nativeDatabaseActUpload'),
  pickNativeDatabaseActPdf: jest.fn(),
}));
jest.mock('../../files/nativeAttachmentDownloads', () => ({ openNativeFile: jest.fn() }));

jest.mock('react-native-safe-area-context', () => {
  const React = require('react');
  const actual = jest.requireActual('react-native-safe-area-context');
  const insets = { top: 24, bottom: 0, left: 0, right: 0 };
  return {
    ...actual,
    SafeAreaInsetsContext: React.createContext(insets),
    initialWindowMetrics: { insets, frame: { x: 0, y: 0, width: 0, height: 0 } },
    useSafeAreaInsets: () => insets,
  };
});
jest.mock('../../cache/nativeSnapshotCache', () => ({
  readNativeCollectionSnapshot: jest.fn(),
  readNativeCollectionSnapshots: jest.fn(async () => []),
  writeNativeCollectionSnapshot: jest.fn(async () => true),
  readNativeEntitySnapshot: jest.fn(),
  writeNativeEntitySnapshot: jest.fn(async () => true),
  readNativeSnapshot: jest.fn(),
  writeNativeSnapshot: jest.fn(async () => true),
}));
jest.mock('../../cache/nativeEquipmentCatalogSnapshot', () => ({
  readNativeEquipmentCatalogSnapshot: jest.fn(),
  findNativeEquipmentCatalogItem: jest.fn(),
  invalidateNativeEquipmentCatalogCache: jest.fn(),
  patchNativeEquipmentCatalogItem: jest.fn(async () => true),
}));
let mockQrScanData = 'INV_NO: INV-1';

jest.mock('expo-camera', () => {
  const React = require('react');
  const { Pressable } = require('react-native');
  return {
    CameraView: ({ onBarcodeScanned, testID }: { onBarcodeScanned?: (result: { data: string; type: string; bounds: object; cornerPoints: never[] }) => void; testID?: string }) => React.createElement(Pressable, {
      testID,
      onPress: () => onBarcodeScanned?.({ data: mockQrScanData, type: 'qr', bounds: {}, cornerPoints: [] }),
    }),
    useCameraPermissions: () => [{ granted: true, canAskAgain: true }, jest.fn()],
  };
});

jest.mock('expo-print', () => ({ printAsync: jest.fn(async () => undefined) }));

const params = useLocalSearchParams as jest.Mock;
const equipment = {
  revision: '421',
  inv_no: 'INV-1',
  serial_no: 'SN-1',
  hw_serial_no: '',
  part_no: '',
  type_name: 'Системный блок',
  model_name: 'OptiPlex',
  vendor_name: 'Dell',
  status_name: 'В работе',
  employee_name: 'Иванов И.И.',
  employee_dept: 'ИТ',
  employee_email: 'ivanov@example.com',
  branch_no: 1,
  branch_name: 'Главный офис',
  loc_no: 2,
  location_name: 'Кабинет 12',
  ip_address: '10.0.0.7',
  mac_address: '',
  network_name: '',
  domain_name: '',
  description: '',
  hub_db_id: '',
  hub_db_name: '',
  raw: { INV_NO: 'INV-1' },
};

beforeEach(() => {
  mockInventoryUserId = 17;
  jest.clearAllMocks();
  mockPermissions = ['database.read'];
  mockOfflineMode = false;
  mockRole = 'user';
  mockQrScanData = 'INV_NO: INV-1';
  params.mockReturnValue({});
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockResolvedValue(null);
  (snapshotCache.readNativeCollectionSnapshots as jest.Mock).mockResolvedValue([]);
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue(null);
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue(null);
  (equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock).mockResolvedValue(null);
  (equipmentCatalog.findNativeEquipmentCatalogItem as jest.Mock).mockImplementation(
    async (userId: number, databaseId: string, invNo: string, maxAgeMs?: number) => {
      const snapshot = await (equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock)(userId, databaseId, maxAgeMs);
      if (!snapshot) return null;
      const normalized = String(invNo || '').trim().toLocaleUpperCase('ru-RU');
      return (snapshot.data.equipment as typeof equipment[]).find(
        (item) => item.inv_no.trim().toLocaleUpperCase('ru-RU') === normalized,
      ) ?? null;
    },
  );
  (databaseApi.listAvailableDatabases as jest.Mock).mockResolvedValue([{ id: 'ITINVENT', name: 'Основная' }]);
  (databaseApi.getCurrentDatabase as jest.Mock).mockResolvedValue({ id: 'ITINVENT', name: 'Основная', locked: false });
  (databaseApi.searchEquipment as jest.Mock).mockResolvedValue({ equipment: [equipment], total: 1, page: 1, pages: 1 });
  (databaseApi.listEquipment as jest.Mock).mockResolvedValue({ equipment: [equipment], total: 1, page: 1, pages: 1 });
  (databaseApi.searchEquipmentActs as jest.Mock).mockResolvedValue({ acts: [], total: 0, truncated: false });
  (databaseApi.listConsumables as jest.Mock).mockResolvedValue({
    consumables: [{ id: 11, inv_no: 'C-11', type_name: 'Картридж', model_name: 'HP 12A', qty: 3, branch_name: 'Главный офис', location_name: 'Склад', part_no: '', description: '', raw: {} }],
    total: 1,
    truncated: false,
  });
  (databaseApi.getEquipment as jest.Mock).mockResolvedValue(equipment);
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({ equipment: [], not_found: [] });
  (databaseApi.getEquipmentActs as jest.Mock).mockResolvedValue({ acts: [{ doc_no: 7, doc_number: 'A-7', has_file: false, items: [], type_name: 'Передача', branch_name: '', location_name: '', employee_name: '', raw: {} }], total: 1 });
  (databaseApi.getEquipmentHistory as jest.Mock).mockResolvedValue({ history: [{ CH_COMMENT: 'Передача', CH_DATE: '2026-08-24T10:00:00+05:00' }], total: 1 });
  (databaseApi.getEquipmentWorkHistories as jest.Mock).mockResolvedValue({
    histories: [{ kind: 'cleaning', count: 2, last_date: '2026-08-20', time_ago_str: '4 дн. назад' }],
    unavailable: [],
    failed: [],
  });
  (databaseApi.touchRecentEquipmentCard as jest.Mock).mockResolvedValue(undefined);
  (databaseApi.updateEquipment as jest.Mock).mockResolvedValue({ ...equipment, serial_no: 'SN-NEW' });
  (databaseApi.updateConsumableQuantity as jest.Mock).mockResolvedValue({ qty_old: 3, qty_new: 5 });
  (databaseApi.consumeConsumableStock as jest.Mock).mockResolvedValue({ qty_old: 3, qty_new: 2 });
  (databaseApi.listCompatiblePrinterModels as jest.Mock).mockResolvedValue([]);
  (databaseApi.listRecentEquipmentCards as jest.Mock).mockResolvedValue([]);
  (databaseApi.listRecentEquipmentActs as jest.Mock).mockResolvedValue([]);
  (databaseApi.listEquipmentBranches as jest.Mock).mockResolvedValue([{ id: 1, name: 'Главный офис' }]);
  (databaseApi.listEquipmentLocations as jest.Mock).mockResolvedValue([{ id: 2, name: 'Кабинет 12' }]);
  (databaseApi.listEquipmentTypes as jest.Mock).mockResolvedValue([]);
  (databaseApi.listEquipmentStatuses as jest.Mock).mockResolvedValue([]);
  (databaseApi.listEquipmentModels as jest.Mock).mockResolvedValue([]);
  (databaseApi.searchEquipmentOwners as jest.Mock).mockResolvedValue([]);
  (databaseApi.listEquipmentOwnerDepartments as jest.Mock).mockResolvedValue(['ИТ', 'Склад']);
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue({ success_count: 1, failed_count: 0, failed: [], retry_inv_nos: [], acts: [], job_status: 'done' });
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue({ success_count: 0, failed_count: 0, failed: [], retry_inv_nos: [], acts: [], job_status: 'done' });
  (databaseApi.sendEquipmentTransferActsEmail as jest.Mock).mockResolvedValue({ success_count: 1, failed_count: 0, errors: [] });
  (databaseApi.deleteEquipment as jest.Mock).mockResolvedValue(undefined);
  (databaseApi.transferEquipmentToDatabase as jest.Mock).mockResolvedValue({
    target_db: 'MSK',
    act_doc_no: '9001',
    replayed: false,
    summary: { ok: 2, total: 2, failed: 0 },
    items: [
      { inv_no: 'INV-1', inv_no_old: 'INV-1', inv_no_new: 'T-1', status: 'ok', message: '' },
      { inv_no: 'INV-2', inv_no_old: 'INV-2', inv_no_new: 'T-2', status: 'ok', message: '' },
    ],
    acts: [{ act_id: '1', db_id: 'MSK', file_no: 41, doc_no: 9001, file_name: 'act-9001.pdf' }],
    created_refs: [],
    task_id: '',
    task_error: '',
    act_error: '',
    acts_error: '',
  });
  (databaseApi.emailDbTransferAct as jest.Mock).mockResolvedValue(undefined);
  (databaseApi.deleteConsumable as jest.Mock).mockResolvedValue(undefined);
  (databaseApi.recordEquipmentWork as jest.Mock).mockResolvedValue(undefined);
  (databaseApi.parseUploadedEquipmentAct as jest.Mock).mockResolvedValue({
    draft_id: 'draft-1', file_name: 'signed.pdf', from_employee: 'Иванов', to_employee: 'Петров',
    doc_date: '2026-08-25 10:00:00', equipment_inv_nos: ['1'], resolved_items: [], warnings: [],
  });
  (databaseApi.commitUploadedEquipmentAct as jest.Mock).mockResolvedValue({
    success: true, doc_no: 77, doc_number: 'A-77', file_no: 88, linked_item_ids: [1], linked_inv_nos: ['1'],
    message: 'Акт записан', reminder_pending_groups: 0,
  });
  (pickNativeDatabaseActPdf as jest.Mock).mockResolvedValue({
    uri: 'file:///cache/signed.pdf', name: 'signed.pdf', mimeType: 'application/pdf', size: 2048,
  });
});

afterEach(() => {
  jest.useRealTimers();
});

it('searches equipment and opens the native detail route', async () => {
  params.mockReturnValue({ q: 'INV-1' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('OptiPlex')).toBeTruthy(), { timeout: 10_000 });
  expect(databaseApi.searchEquipment).toHaveBeenCalledWith('INV-1', 1, 50, 'ITINVENT');
  fireEvent.press(view.getByTestId('native-equipment-INV-1'));
  expect(router.push).toHaveBeenCalledWith({
    pathname: '/(shell)/database/[invNo]',
    params: { invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' },
  });
}, 30_000);

it('browses equipment without forcing a search query', async () => {
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('OptiPlex')).toBeTruthy());
  expect(databaseApi.listEquipment).toHaveBeenCalledWith(1, 50, 'ITINVENT');
});

it('refreshes the inventory list when the screen regains focus', async () => {
  let focused = true;
  const focus = jest.spyOn(require('expo-router') as typeof import('expo-router'), 'useFocusEffect')
    .mockImplementation((callback: () => void | (() => void)) => {
      useEffect(() => focused ? callback() : undefined, [callback, focused]);
    });
  try {
    const view = await render(<NativeDatabaseScreen />);
    await waitFor(() => expect(databaseApi.listEquipment).toHaveBeenCalledTimes(1));
    focused = false;
    await view.rerender(<NativeDatabaseScreen />);
    focused = true;
    await view.rerender(<NativeDatabaseScreen />);
    await waitFor(() => expect(databaseApi.listEquipment).toHaveBeenCalledTimes(2));
  } finally {
    focus.mockRestore();
  }
});

it('stores the database bootstrap and equipment list after an online load', async () => {
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('OptiPlex')).toBeTruthy());

  expect(snapshotCache.writeNativeSnapshot).toHaveBeenCalledWith(
    'database-bootstrap',
    17,
    expect.objectContaining({
      currentDatabase: expect.objectContaining({ id: 'ITINVENT' }),
      databases: [expect.objectContaining({ id: 'ITINVENT' })],
    }),
  );
  expect(snapshotCache.writeNativeCollectionSnapshot).toHaveBeenCalledWith(
    'database-inbox',
    17,
    expect.any(String),
    expect.objectContaining({
      equipment: [expect.objectContaining({ inv_no: 'INV-1' })],
      total: 1,
    }),
  );
});

it('does not let duplicate end events supersede the first page of a new search', async () => {
  const page = { equipment: [equipment], total: 2, page: 1, pages: 2 };
  const found = { ...equipment, inv_no: 'NEW-1', model_name: 'New result' };
  jest.mocked(databaseApi.listEquipment).mockResolvedValueOnce(page);
  let finish!: (value: typeof page) => void;
  jest.mocked(databaseApi.searchEquipment).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = await render(<NativeDatabaseScreen />);
  await view.findByTestId('native-equipment-INV-1');
  await fireEvent.changeText(view.getByTestId('native-database-search'), 'new');
  await waitFor(() => expect(databaseApi.searchEquipment).toHaveBeenCalledWith('new', 1, 50, 'ITINVENT'));
  const end = view.getByTestId('native-database-results').props.onEndReached;
  await act(async () => { end(); end(); });
  await act(async () => { finish({ equipment: [found], total: 1, page: 1, pages: 1 }); });
  expect(databaseApi.searchEquipment).toHaveBeenCalledTimes(1);
  expect(view.getByTestId('native-equipment-NEW-1')).toBeTruthy();
  expect(view.queryByTestId('native-equipment-INV-1')).toBeNull();
});

it('requests the next equipment page once and preserves unique inventory numbers', async () => {
  const next = { ...equipment, inv_no: 'INV-2', model_name: 'Next page' };
  jest.mocked(databaseApi.listEquipment)
    .mockResolvedValueOnce({ equipment: [equipment], total: 2, page: 1, pages: 2 })
    .mockResolvedValue({ equipment: [equipment, next, next], total: 2, page: 2, pages: 2 });
  const view = await render(<NativeDatabaseScreen />);
  await view.findByTestId('native-equipment-INV-1');
  const end = view.getByTestId('native-database-results').props.onEndReached;
  await act(async () => { end(); end(); });
  expect(databaseApi.listEquipment).toHaveBeenCalledTimes(2);
  expect(view.getByTestId('native-database-results').props.data.map((item: typeof equipment) => item.inv_no))
    .toEqual(['INV-1', 'INV-2']);
});

it('keeps a manually selected database when background bootstrap finishes late', async () => {
  const first = { id: 'ITINVENT', name: 'Основная', locked: false };
  const second = { id: 'MSK-ITINVENT', name: 'Москва', locked: false };
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValueOnce({
    savedAt: 1, data: { databases: [first, second], currentDatabase: first },
  });
  let complete!: (value: typeof first) => void;
  jest.mocked(databaseApi.getCurrentDatabase).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  jest.mocked(databaseApi.listAvailableDatabases).mockResolvedValueOnce([first, second]);
  jest.mocked(databaseApi.switchDatabase).mockResolvedValueOnce(second);
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-header-selector'));
  await fireEvent.press(await view.findByTestId('native-database-option-MSK-ITINVENT'));
  await waitFor(() => expect(databaseApi.listEquipment).toHaveBeenLastCalledWith(1, 50, second.id));
  await act(async () => { complete(first); });
  expect(view.getByTestId('native-database-header-selector').props.accessibilityLabel).toContain('Москва');
  expect(databaseApi.listEquipment).toHaveBeenCalledTimes(2);
  expect(snapshotCache.writeNativeSnapshot).toHaveBeenLastCalledWith('database-bootstrap', 17,
    expect.objectContaining({ currentDatabase: second }));
});

it('keeps the current list usable if switching databases fails during a refresh', async () => {
  const first = { id: 'ITINVENT', name: 'Основная' };
  const second = { id: 'MSK-ITINVENT', name: 'Москва' };
  jest.mocked(databaseApi.listAvailableDatabases).mockResolvedValueOnce([first, second]);
  jest.mocked(databaseApi.switchDatabase).mockRejectedValueOnce(new Error('Switch failed'));
  const view = await render(<NativeDatabaseScreen />);
  await view.findByTestId('native-equipment-INV-1');
  let finish!: (page: databaseApi.EquipmentPage) => void;
  jest.mocked(databaseApi.listEquipment).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => { view.getByTestId('native-database-results').props.onRefresh(); });
  await fireEvent.press(view.getByTestId('native-database-header-selector'));
  await fireEvent.press(await view.findByTestId('native-database-option-MSK-ITINVENT'));
  await act(async () => { finish({ equipment: [equipment], total: 1, page: 1, pages: 1 }); });
  expect(view.getByTestId('native-database-results', { includeHiddenElements: true }).props.refreshing).toBe(false);
  expect(view.getByTestId('native-database-header-selector', { includeHiddenElements: true }).props.accessibilityLabel)
    .toContain('Основная');
});

it('restores the offline database choice and its catalog on a fresh mount without a server switch', async () => {
  mockOfflineMode = true;
  const databases = [{ id: 'ITINVENT', name: 'Основная' }, { id: 'MSK-ITINVENT', name: 'Москва' }];
  let stored = JSON.stringify({ databases, currentDatabase: { ...databases[0], locked: false } });
  jest.mocked(snapshotCache.readNativeSnapshot).mockImplementation(async () => ({ savedAt: 1, data: JSON.parse(stored) }));
  jest.mocked(snapshotCache.writeNativeSnapshot).mockImplementationOnce(async (scope, owner, data) => {
    if (scope === 'database-bootstrap' && owner === 17) stored = JSON.stringify(data);
    return true;
  });
  (equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock).mockImplementation(async (_user, databaseId) => ({
    savedAt: 2, data: { databaseId, equipment: [{ ...equipment, model_name: `Model ${databaseId}` }], total: 1 },
  }));
  const first = await render(<NativeDatabaseScreen />);
  await first.findByText('Model ITINVENT');
  await fireEvent.press(first.getByTestId('native-database-header-selector'));
  await fireEvent.press(await first.findByTestId('native-database-option-MSK-ITINVENT'));
  await first.findByText('Model MSK-ITINVENT');
  await first.unmount();
  const restored = await render(<NativeDatabaseScreen />);
  expect(await restored.findByText('Model MSK-ITINVENT')).toBeTruthy();
  expect(restored.queryByText('Model ITINVENT')).toBeNull();
  expect(databaseApi.switchDatabase).not.toHaveBeenCalled();
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
});

it('opens the cached equipment list offline without calling the database API', async () => {
  mockOfflineMode = true;
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      signature: expect.any(String),
      mode: 'equipment',
      query: '',
      equipment: [equipment],
      consumables: [],
      acts: [],
      total: 1,
      page: 1,
      pages: 1,
    },
  });

  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('OptiPlex')).toBeTruthy());

  expect(databaseApi.listAvailableDatabases).not.toHaveBeenCalled();
  expect(databaseApi.getCurrentDatabase).not.toHaveBeenCalled();
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
});

it('opens the complete local equipment catalog offline instead of only the first cached page', async () => {
  mockOfflineMode = true;
  const secondEquipment = { ...equipment, inv_no: 'INV-2', model_name: 'ThinkCentre' };
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      signature: '', databaseId: 'ITINVENT', mode: 'equipment', query: '',
      equipment: [equipment], consumables: [], acts: [], total: 2, page: 1, pages: 1,
    },
  });
  (equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 2,
    data: { databaseId: 'ITINVENT', equipment: [equipment, secondEquipment], total: 2 },
  });

  const view = await render(<NativeDatabaseScreen />);

  await waitFor(() => expect(view.getByText('ThinkCentre')).toBeTruthy());
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
});

it('searches the open offline catalog without timers or repeated storage reads and picks up a refetch', async () => {
  mockOfflineMode = true;
  const currentDatabase = { id: 'ITINVENT', name: 'Основная', locked: false };
  const other = { ...equipment, inv_no: 'INV-2', model_name: 'ThinkCentre', employee_name: 'Петров П.П.' };
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1, data: { currentDatabase, databases: [currentDatabase] },
  });
  const read = equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock;
  read.mockResolvedValue({ savedAt: 2, data: { databaseId: currentDatabase.id, equipment: [equipment, other], total: 2 } });
  const view = await render(<NativeDatabaseScreen />);
  await view.findByText('ThinkCentre');
  const field = view.getByTestId('native-database-search');
  await fireEvent.changeText(field, 'пЕтрОв');
  expect(view.queryByText('OptiPlex')).toBeNull();
  expect(view.getByText('ThinkCentre')).toBeTruthy();
  await fireEvent.changeText(field, 'INV-1');
  expect(view.getByText('OptiPlex')).toBeTruthy();
  expect(view.queryByText('ThinkCentre')).toBeNull();
  await fireEvent.changeText(field, '');
  expect(view.getByText('ThinkCentre')).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
  expect(snapshotCache.readNativeCollectionSnapshot).not.toHaveBeenCalled();
  const moved = { ...equipment, employee_name: 'Сидоров', model_name: 'Latitude' };
  read.mockResolvedValue({ savedAt: 3, data: { databaseId: currentDatabase.id, equipment: [other, moved], total: 2 } });
  await act(async () => { view.getByTestId('native-database-results').props.onRefresh(); });
  expect(view.queryByText('OptiPlex')).toBeNull();
  expect(view.getByText('ThinkCentre')).toBeTruthy();
  await fireEvent.changeText(field, 'Latitude');
  expect(view.getByText('Latitude')).toBeTruthy();
  expect(view.queryByText('ThinkCentre')).toBeNull();
  expect(databaseApi.searchEquipment).not.toHaveBeenCalled();
});

it('hides the open catalog immediately when the next account has no saved inventory', async () => {
  mockOfflineMode = true;
  const currentDatabase = { id: 'ITINVENT', name: 'Основная', locked: false };
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValueOnce({
    savedAt: 1, data: { currentDatabase, databases: [currentDatabase] },
  });
  (equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock).mockResolvedValueOnce({
    savedAt: 2, data: { databaseId: currentDatabase.id, equipment: [equipment], total: 1 },
  });
  const view = await render(<NativeDatabaseScreen />);
  await view.findByText('OptiPlex');
  mockInventoryUserId = 18;
  await view.rerender(<NativeDatabaseScreen />);
  expect(view.queryByText('OptiPlex')).toBeNull();
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
});

it('filters the cached equipment list locally while offline', async () => {
  mockOfflineMode = true;
  const secondEquipment = { ...equipment, inv_no: 'INV-2', model_name: 'ThinkCentre', employee_name: 'Петров П.П.' };
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, signature: string) => (
      JSON.parse(signature).query === ''
        ? {
          savedAt: 1,
          data: {
            signature,
            mode: 'equipment',
            query: '',
            equipment: [equipment, secondEquipment],
            consumables: [],
            acts: [],
            total: 2,
            page: 1,
            pages: 1,
          },
        }
        : null
    ),
  );

  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('ThinkCentre')).toBeTruthy());
  fireEvent.changeText(view.getByTestId('native-database-search'), 'Иванов');
  await waitFor(() => expect(view.queryByText('ThinkCentre')).toBeNull(), { timeout: 2_000 });
  expect(view.getByText('OptiPlex')).toBeTruthy();
  expect(databaseApi.searchEquipment).not.toHaveBeenCalled();
});

it('keeps QR navigation available offline because parsing does not require a server', async () => {
  mockOfflineMode = true;
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      signature: '', databaseId: 'ITINVENT', mode: 'equipment', query: '',
      equipment: [equipment], consumables: [], acts: [], total: 1, page: 1, pages: 1,
    },
  });
  (Clipboard.getStringAsync as jest.Mock).mockResolvedValue('INV_NO: INV-1');

  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-more')).toBeTruthy());
  await fireEvent.press(view.getByTestId('native-database-more'));
  expect(view.getByTestId('native-database-paste-qr')).toBeTruthy();
  fireEvent.press(view.getByTestId('native-database-paste-qr'));

  await waitFor(() => expect(router.push).toHaveBeenCalledWith({
    pathname: '/(shell)/database/[invNo]',
    params: { invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' },
  }));
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
});

it('promotes a cached equipment-list item for native QR detail navigation offline', async () => {
  mockOfflineMode = true;
  let promotedDetail: unknown = null;
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockImplementationOnce(async (
    _scope: string,
    _userId: number,
    _key: string,
    data: unknown,
  ) => {
    promotedDetail = data;
  });
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      signature: '', databaseId: 'ITINVENT', mode: 'equipment', query: '',
      equipment: [equipment], consumables: [], acts: [], total: 1, page: 1, pages: 1,
    },
  });

  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-qr-camera')); });

  await waitFor(() => expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.objectContaining({
      databaseId: 'ITINVENT',
      equipment: expect.objectContaining({ inv_no: 'INV-1' }),
      loadedTabs: [],
    }),
  ));
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
  expect(router.push).toHaveBeenCalledWith({
    pathname: '/(shell)/database/[invNo]',
    params: { invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' },
  });

  await view.unmount();
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({ savedAt: 1, data: promotedDetail });
  const detail = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(detail.getAllByText('OptiPlex').length).toBeGreaterThan(0));
  expect(detail.getByText('Инв. № INV-1')).toBeTruthy();
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
});

it('keeps an existing full detail snapshot when opening the same equipment from QR offline', async () => {
  mockOfflineMode = true;
  const storedDetail = {
    databaseId: 'ITINVENT',
    equipment,
    acts: [{ doc_no: 7, doc_number: 'A-7', has_file: false, items: [], type_name: 'Передача', branch_name: '', location_name: '', employee_name: '', raw: {} }],
    history: [{ CH_COMMENT: 'Передача', CH_DATE: '2026-08-24T10:00:00+05:00' }],
    workHistory: [{ kind: 'cleaning', count: 2, last_date: '2026-08-20', time_ago_str: '4 дн. назад' }],
    unavailableWorkKinds: ['battery'],
    loadedTabs: ['works', 'acts', 'history'],
  };
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (
      key === 'ITINVENT:INV-1' ? { savedAt: 1, data: storedDetail } : null
    ),
  );
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      signature: '', databaseId: 'ITINVENT', mode: 'equipment', query: '',
      equipment: [equipment], consumables: [], acts: [], total: 1, page: 1, pages: 1,
    },
  });

  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-qr-camera')); });

  await waitFor(() => expect(router.push).toHaveBeenCalledWith({
    pathname: '/(shell)/database/[invNo]',
    params: { invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' },
  }));
  expect(snapshotCache.readNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
  );
  expect(snapshotCache.writeNativeEntitySnapshot).not.toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.anything(),
  );
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();

  await view.unmount();
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'acts' });
  const detail = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(detail.getByText('Акт A-7')).toBeTruthy());
  expect(detail.getByText('Инв. № INV-1')).toBeTruthy();
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
  expect(databaseApi.getEquipmentActs).not.toHaveBeenCalled();
});

it('keeps the inventory toolbar and equipment card readable without icon-only primary actions', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('OptiPlex')).toBeTruthy());

  expect(StyleSheet.flatten(view.getByTestId('native-database-header-selector').props.style).minHeight).toBeGreaterThanOrEqual(44);
  expect(view.getByTestId('native-database-header-selector').props.accessibilityLabel).toContain('Основная');
  expect(view.getByText('Добавить')).toBeTruthy();
  expect(view.queryByText('Обновить')).toBeNull();
  await fireEvent.press(view.getByTestId('native-database-more'));
  expect(view.getByText('Обновить')).toBeTruthy();
  expect(view.getByText(/Инв\. № INV-1/)).toBeTruthy();
  expect(view.getByText('OptiPlex').props.numberOfLines).toBe(2);
  expect(view.getByTestId('native-database-scan-qr').props.accessibilityLabel).toBe('Сканировать инвентарный QR-код камерой');
  expect(view.getByTestId('native-database-refresh').props.accessibilityLabel).toBe('Обновить результаты');
});

it('selects the database from a header sheet instead of a horizontal page strip', async () => {
  (databaseApi.listAvailableDatabases as jest.Mock).mockResolvedValueOnce([
    { id: 'ITINVENT', name: 'Основная' },
    { id: 'MSK-ITINVENT', name: 'Москва' },
  ]);
  (databaseApi.switchDatabase as jest.Mock).mockResolvedValueOnce({
    id: 'MSK-ITINVENT',
    name: 'Москва',
    locked: false,
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-header-selector')).toBeTruthy());

  expect(view.queryByText('База данных')).toBeNull();
  await act(async () => {
    fireEvent.press(view.getByTestId('native-database-header-selector'));
  });
  expect(view.getByTestId('native-database-picker-sheet')).toBeTruthy();
  expect(view.getByText('Выберите базу')).toBeTruthy();

  await act(async () => {
    fireEvent.press(view.getByTestId('native-database-option-MSK-ITINVENT'));
  });

  await waitFor(() => expect(databaseApi.switchDatabase).toHaveBeenCalledWith('MSK-ITINVENT'));
  await waitFor(() => expect(view.getByTestId('native-database-header-selector').props.accessibilityLabel).toContain('Москва'));
  expect(view.queryByTestId('native-database-picker-sheet')).toBeNull();
});

it('hides recent cards while the user is searching so results stay in focus', async () => {
  (databaseApi.listRecentEquipmentCards as jest.Mock).mockResolvedValueOnce([{
    db_id: 'ITINVENT',
    inv_no: 'RECENT-1',
    last_action_label: 'Открыта',
    snapshot: { ...equipment, inv_no: 'RECENT-1', model_name: 'Недавний компьютер' },
  }]);
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('Недавние')).toBeTruthy());
  expect(view.queryByText('Недавний компьютер')).toBeNull();
  await fireEvent.press(view.getByLabelText('Недавние карточки'));
  expect(view.getByText('Недавний компьютер')).toBeTruthy();

  await act(async () => { fireEvent.changeText(view.getByTestId('native-database-search'), 'Dell'); });

  expect(view.queryByText('Недавний компьютер')).toBeNull();
  expect(view.queryByText('Недавние')).toBeNull();
});

it('accepts the established inventory QR payload from the clipboard', async () => {
  (Clipboard.getStringAsync as jest.Mock).mockResolvedValueOnce('INV_NO: INV-1');
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-more')).toBeTruthy());
  await fireEvent.press(view.getByTestId('native-database-more'));
  expect(view.getByTestId('native-database-paste-qr')).toBeTruthy();
  await act(async () => { fireEvent.press(view.getByTestId('native-database-paste-qr')); });
  await waitFor(() => expect(router.push).toHaveBeenCalledWith({
    pathname: '/(shell)/database/[invNo]',
    params: { invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' },
  }));
});

it('scans the established inventory QR payload with the native camera', async () => {
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-qr-camera')); });
  await waitFor(() => expect(router.push).toHaveBeenCalledWith({
    pathname: '/(shell)/database/[invNo]',
    params: { invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' },
  }));
  expect(view.queryByTestId('native-database-qr-camera')).toBeNull();
});

it('does not expose a whole-section web fallback', async () => {
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-results')).toBeTruthy());
  expect(view.queryByTestId('native-database-open-web')).toBeNull();
});

it('loads and filters the native read-only consumables list', async () => {
  params.mockReturnValue({ mode: 'consumables', q: '12A' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('HP 12A')).toBeTruthy());
  expect(databaseApi.listConsumables).toHaveBeenCalledWith({
    onlyPositiveQty: true,
    limit: 1000,
    databaseId: 'ITINVENT',
  });
  expect(view.getByText('3 шт.')).toBeTruthy();
});

it('prints a consumable QR label from the list with database.read only', async () => {
  params.mockReturnValue({ mode: 'consumables' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-consumable-print-qr-11')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-print-qr-11')); });
  await waitFor(() => expect(Print.printAsync).toHaveBeenCalledTimes(1));
  const html = (Print.printAsync as jest.Mock).mock.calls[0][0].html as string;
  expect(html).toContain('<svg');
  expect(html).toContain('HP 12A');
  expect(html).toContain('size: 56mm 50mm');
  expect(databaseApi.updateConsumableQuantity).not.toHaveBeenCalled();
  expect(databaseApi.consumeConsumableStock).not.toHaveBeenCalled();
});

it('prints the QR label from the scanned consumable card without database.write', async () => {
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue({
    id: 4821, inv_no: 'C-4821', type_name: 'Картридж', model_name: 'HP 12A', qty: 2,
    branch_name: 'Склад', location_name: '', part_no: '', description: '', raw: {},
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'https://hubit.zsgp.ru/database?consumable=4821&db_id=ITINVENT');
  await waitFor(() => expect(view.getByTestId('native-consumable-scan-print-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-scan-print-qr')); });
  await waitFor(() => expect(Print.printAsync).toHaveBeenCalledTimes(1));
  const html = (Print.printAsync as jest.Mock).mock.calls[0][0].html as string;
  expect(html).toContain('<svg');
  expect(html).toContain('HP 12A');
  expect(databaseApi.updateConsumableQuantity).not.toHaveBeenCalled();
  expect(databaseApi.consumeConsumableStock).not.toHaveBeenCalled();
});

it('prints the selected consumables to one A4 sheet without mutating stock', async () => {
  (databaseApi.listConsumables as jest.Mock).mockResolvedValue({
    consumables: [
      { id: 11, inv_no: 'C-11', type_name: 'Картридж', model_name: 'HP 12A', qty: 3, branch_name: 'Главный офис', location_name: 'Склад', part_no: '', description: '', raw: {} },
      { id: 12, inv_no: 'C-12', type_name: 'Картридж', model_name: 'Samsung MLT-D111', qty: 1, branch_name: 'Главный офис', location_name: 'Склад', part_no: '', description: '', raw: {} },
    ],
    total: 2,
    truncated: false,
  });
  params.mockReturnValue({ mode: 'consumables' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-consumable-11')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-select-mode')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-select-11')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-select-12')); });
  await waitFor(() => expect(view.getByTestId('native-consumable-qr-selection')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-qr-print-a4')); });
  await waitFor(() => expect(Print.printAsync).toHaveBeenCalledTimes(1));
  const html = (Print.printAsync as jest.Mock).mock.calls[0][0].html as string;
  expect((html.match(/<svg/g) || []).length).toBe(2);
  expect(html).toContain('size: A4');
  expect(databaseApi.updateConsumableQuantity).not.toHaveBeenCalled();
  expect(databaseApi.consumeConsumableStock).not.toHaveBeenCalled();
});

it('caps batch selection even when checkbox presses batch against a stale snapshot', async () => {
  const qrPrintModule = jest.requireActual('../../database/nativeConsumableQrPrint') as { CONSUMABLE_QR_BATCH_LIMIT: number };
  const realLimit = qrPrintModule.CONSUMABLE_QR_BATCH_LIMIT;
  qrPrintModule.CONSUMABLE_QR_BATCH_LIMIT = 3;
  try {
    (databaseApi.listConsumables as jest.Mock).mockResolvedValue({
      consumables: Array.from({ length: 6 }, (_, index) => ({
        id: index + 1, inv_no: `C-${index + 1}`, type_name: 'Картридж',
        model_name: `Картридж ${index + 1}`, qty: 1,
        branch_name: 'Офис', location_name: 'Склад', part_no: '', description: '', raw: {},
      })),
      total: 6,
      truncated: false,
    });
    params.mockReturnValue({ mode: 'consumables' });
    const view = await render(<NativeDatabaseScreen />);
    await waitFor(() => expect(view.getByTestId('native-consumable-1')).toBeTruthy());
    await act(async () => { fireEvent.press(view.getByTestId('native-consumable-select-mode')); });
    await act(async () => {
      for (let id = 1; id <= 5; id += 1) {
        fireEvent.press(view.getByTestId(`native-consumable-select-${id}`));
      }
    });
    await waitFor(() => expect(view.getByText('Выбрано: 3')).toBeTruthy());
    await act(async () => { fireEvent.press(view.getByTestId('native-consumable-select-6')); });
    await waitFor(() => expect(view.getByText('Можно выбрать не больше 3 расходников для печати QR.')).toBeTruthy());
    await act(async () => { fireEvent.press(view.getByTestId('native-consumable-qr-print-a4')); });
    await waitFor(() => expect(Print.printAsync).toHaveBeenCalledTimes(1));
    const html = (Print.printAsync as jest.Mock).mock.calls[0][0].html as string;
    expect((html.match(/<svg/g) || []).length).toBe(3);
  } finally {
    qrPrintModule.CONSUMABLE_QR_BATCH_LIMIT = realLimit;
  }
});

it('does not open the print dialog when database.read is revoked while the QR page builds', async () => {
  params.mockReturnValue({ mode: 'consumables' });
  const qrCode = jest.requireActual<{ toString: (text: string, options?: unknown) => Promise<string> }>('qrcode');
  const realToString = qrCode.toString.bind(qrCode);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const qrSpy = jest.spyOn(qrCode, 'toString').mockImplementation(async (text: string, options?: unknown) => {
    await gate;
    return realToString(text, options);
  });
  try {
    const view = await render(<NativeDatabaseScreen />);
    await waitFor(() => expect(view.getByTestId('native-consumable-print-qr-11')).toBeTruthy());
    await act(async () => { fireEvent.press(view.getByTestId('native-consumable-print-qr-11')); });
    await waitFor(() => expect(qrSpy).toHaveBeenCalled());
    mockPermissions = [];
    await act(async () => { view.rerender(<NativeDatabaseScreen />); });
    await act(async () => { release(); });
    expect(Print.printAsync).not.toHaveBeenCalled();
  } finally {
    qrSpy.mockRestore();
  }
});

it('does not open the print dialog when a database switch starts while the QR page builds', async () => {
  (databaseApi.listAvailableDatabases as jest.Mock).mockResolvedValue([
    { id: 'ITINVENT', name: 'Основная' },
    { id: 'MSK-ITINVENT', name: 'Москва' },
  ]);
  let releaseSwitch!: (value: { id: string; name: string; locked: boolean }) => void;
  (databaseApi.switchDatabase as jest.Mock).mockImplementation(
    () => new Promise((done) => { releaseSwitch = done; }),
  );
  params.mockReturnValue({ mode: 'consumables' });
  const qrCode = jest.requireActual<{ toString: (text: string, options?: unknown) => Promise<string> }>('qrcode');
  const realToString = qrCode.toString.bind(qrCode);
  let releaseQr!: () => void;
  const gate = new Promise<void>((resolve) => { releaseQr = resolve; });
  const qrSpy = jest.spyOn(qrCode, 'toString').mockImplementation(async (text: string, options?: unknown) => {
    await gate;
    return realToString(text, options);
  });
  try {
    const view = await render(<NativeDatabaseScreen />);
    await waitFor(() => expect(view.getByTestId('native-consumable-print-qr-11')).toBeTruthy());
    await act(async () => { fireEvent.press(view.getByTestId('native-consumable-print-qr-11')); });
    await waitFor(() => expect(qrSpy).toHaveBeenCalled());
    // The switch begins before React commits `switchingDatabase` — the
    // synchronous generation bump in changeDatabase is what vetoes the print.
    await act(async () => { fireEvent.press(view.getByTestId('native-database-header-selector')); });
    await act(async () => { fireEvent.press(view.getByTestId('native-database-option-MSK-ITINVENT')); });
    await waitFor(() => expect(databaseApi.switchDatabase).toHaveBeenCalledWith('MSK-ITINVENT'));
    await act(async () => { releaseQr(); });
    expect(Print.printAsync).not.toHaveBeenCalled();
    await act(async () => { releaseSwitch({ id: 'MSK-ITINVENT', name: 'Москва', locked: false }); });
  } finally {
    qrSpy.mockRestore();
  }
});

it('does not open the print dialog when the session changes while the QR page builds', async () => {
  params.mockReturnValue({ mode: 'consumables' });
  const qrCode = jest.requireActual<{ toString: (text: string, options?: unknown) => Promise<string> }>('qrcode');
  const realToString = qrCode.toString.bind(qrCode);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const qrSpy = jest.spyOn(qrCode, 'toString').mockImplementation(async (text: string, options?: unknown) => {
    await gate;
    return realToString(text, options);
  });
  const tokenStore = jest.requireActual<typeof import('../../auth/tokenStore')>('../../auth/tokenStore');
  let generation = 0;
  const genSpy = jest.spyOn(tokenStore, 'getSessionGeneration').mockImplementation(() => generation);
  try {
    const view = await render(<NativeDatabaseScreen />);
    await waitFor(() => expect(view.getByTestId('native-consumable-print-qr-11')).toBeTruthy());
    await act(async () => { fireEvent.press(view.getByTestId('native-consumable-print-qr-11')); });
    await waitFor(() => expect(qrSpy).toHaveBeenCalled());
    generation = 1;
    await act(async () => { release(); });
    expect(Print.printAsync).not.toHaveBeenCalled();
  } finally {
    qrSpy.mockRestore();
    genSpy.mockRestore();
  }
});

it('updates consumable quantity natively with database.write', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ mode: 'consumables' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('HP 12A')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-edit-11')); });
  await waitFor(() => expect(view.getByTestId('native-consumable-quantity-input')).toBeTruthy());
  await act(async () => { fireEvent.changeText(view.getByTestId('native-consumable-quantity-input'), '5'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-quantity-save')); });
  await waitFor(() => expect(databaseApi.updateConsumableQuantity).toHaveBeenCalledWith(
    expect.objectContaining({ id: 11, inv_no: 'C-11' }),
    5,
    'ITINVENT',
  ));
});

it('starts only one act download for two immediate presses', async () => {
  params.mockReturnValue({ mode: 'acts' });
  (databaseApi.searchEquipmentActs as jest.Mock).mockResolvedValueOnce({
    acts: [{
      doc_no: 7,
      doc_number: 'A-7',
      has_file: true,
      items: [{ item_id: 1, inv_no: 'INV-1', serial_no: 'SN-1', model_name: 'OptiPlex' }],
      type_name: 'Передача',
      branch_name: '',
      location_name: '',
      employee_name: '',
      raw: {},
    }],
    total: 1,
    truncated: false,
  });
  (downloadEquipmentAct as jest.Mock).mockReturnValueOnce(new Promise(() => undefined));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-act-file-7')).toBeTruthy());

  await act(async () => {
    fireEvent.press(view.getByTestId('native-equipment-act-file-7'));
    fireEvent.press(view.getByTestId('native-equipment-act-file-7'));
  });

  expect(downloadEquipmentAct).toHaveBeenCalledTimes(1);
});

it('loads detail first and lazy-loads acts only after selecting the tab', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  expect(databaseApi.getEquipment).toHaveBeenCalledWith('INV-1', 'ITINVENT');
  expect(databaseApi.getEquipmentActs).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.press(view.getByTestId('native-equipment-tab-acts'));
  });
  await waitFor(() => expect(databaseApi.getEquipmentActs).toHaveBeenCalledWith('INV-1', 'ITINVENT'));
  await waitFor(() => expect(view.getByText('Акт A-7')).toBeTruthy());
});

it('refuses implicit database switching for equipment opened from local search', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'MSK-ITINVENT', fromLocalSearch: '1' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Текущая база изменилась. Повторите поиск.')).toBeTruthy());
  expect(view.getByText('Карточка недоступна')).toBeTruthy();
  expect(databaseApi.switchDatabase).not.toHaveBeenCalled();
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
});

it('opens an offline local-search hit from the exact saved equipment list without network or switching', async () => {
  mockOfflineMode = true;
  params.mockReturnValue({ invNo: '00-А/7', databaseId: 'ITINVENT', fromLocalSearch: '1' });
  const signature = nativeDatabaseListSignature('ITINVENT', 'equipment', '');
  const wrongDatabaseRow = {
    ...equipment,
    inv_no: '00-А/7',
    model_name: 'WrongDatabaseModel',
    hub_db_id: 'MSK-ITINVENT',
    raw: { INV_NO: '00-А/7' },
  };
  const savedRow = {
    ...equipment,
    inv_no: '00-А/7',
    model_name: 'SavedSearchModel',
    hub_db_id: 'ITINVENT',
    raw: { INV_NO: '00-А/7' },
  };
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockImplementation(async (scope: string, _userId: number, key: string) => (
    scope === 'database-inbox' && key === signature ? {
      key,
      savedAt: 1,
      data: {
        signature,
        databaseId: 'ITINVENT',
        mode: 'equipment',
        query: '',
        equipment: [wrongDatabaseRow, savedRow],
        consumables: [],
        acts: [],
        total: 2,
        page: 1,
        pages: 1,
      },
    } : null
  ));
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getAllByText('SavedSearchModel').length).toBeGreaterThan(0));
  expect(view.queryByText('WrongDatabaseModel')).toBeNull();
  expect(snapshotCache.readNativeCollectionSnapshot).toHaveBeenCalledWith('database-inbox', 17, signature);
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
  expect(databaseApi.switchDatabase).not.toHaveBeenCalled();
});
it('prints the equipment QR label from the card overflow menu', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-menu')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-print-qr')); });
  await waitFor(() => expect(Print.printAsync).toHaveBeenCalledTimes(1));
  const html = (Print.printAsync as jest.Mock).mock.calls[0][0].html as string;
  expect(html).toContain('<svg');
  expect(html).toContain('Инв. № INV-1');
  expect(html).toContain('OptiPlex');
});

it('shows an alert error when QR label printing fails', async () => {
  (Print.printAsync as jest.Mock).mockRejectedValueOnce('printer unavailable');
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-menu')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-print-qr')); });
  await waitFor(() => expect(view.getByText('Не удалось напечатать QR-этикетку.')).toBeTruthy());
});

it('refreshes the equipment card when the screen regains focus', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  let focused = true;
  const focus = jest.spyOn(require('expo-router') as typeof import('expo-router'), 'useFocusEffect')
    .mockImplementation((callback: () => void | (() => void)) => {
      useEffect(() => focused ? callback() : undefined, [callback, focused]);
    });
  try {
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(databaseApi.getEquipment).toHaveBeenCalledTimes(1));
    focused = false;
    await view.rerender(<NativeEquipmentDetailScreen />);
    focused = true;
    await view.rerender(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(databaseApi.getEquipment).toHaveBeenCalledTimes(2));
  } finally {
    focus.mockRestore();
  }
});

it('stores an opened equipment card and its loaded tabs for offline use', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.objectContaining({ equipment: expect.objectContaining({ inv_no: 'INV-1' }) }),
  );

  fireEvent.press(view.getByTestId('native-equipment-tab-acts'));
  await waitFor(() => expect(view.getByText('Акт A-7')).toBeTruthy());
  expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenLastCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.objectContaining({
      acts: [expect.objectContaining({ doc_no: 7 })],
      loadedTabs: expect.arrayContaining(['acts']),
    }),
  );
});

it('opens a cached equipment card and cached tab offline without network calls', async () => {
  mockOfflineMode = true;
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'acts' });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment,
      acts: [{ doc_no: 7, doc_number: 'A-7', has_file: false, items: [], type_name: 'Передача', branch_name: '', location_name: '', employee_name: '', raw: {} }],
      history: [],
      workHistory: [],
      unavailableWorkKinds: [],
      loadedTabs: ['acts'],
    },
  });

  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await waitFor(() => expect(view.getByText('Акт A-7')).toBeTruthy());

  expect(databaseApi.getCurrentDatabase).not.toHaveBeenCalled();
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
  expect(databaseApi.getEquipmentActs).not.toHaveBeenCalled();
});

it('opens any equipment card from the complete offline catalog without a prior detail visit', async () => {
  mockOfflineMode = true;
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue(null);
  (equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 2,
    data: { databaseId: 'ITINVENT', equipment: [equipment], total: 1 },
  });

  const view = await render(<NativeEquipmentDetailScreen />);

  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  expect(view.queryByText(/ещё не сохранена/)).toBeNull();
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
});

it('lazy-loads service history and exposes native recording actions', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => {
    fireEvent.press(view.getByTestId('native-equipment-tab-works'));
  });
  await waitFor(() => expect(databaseApi.getEquipmentWorkHistories).toHaveBeenCalledWith(equipment, ['cleaning', 'component'], 'ITINVENT'));
  expect(view.getAllByText('Чистка компьютера').length).toBeGreaterThan(0);
  expect(view.getByTestId('native-equipment-record-work-cleaning')).toBeTruthy();
});

it('edits allowlisted equipment fields natively with database.write', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => {
    fireEvent.press(view.getByTestId('native-equipment-edit'));
  });
  await waitFor(() => expect(view.getByTestId('native-equipment-edit-serial_no')).toBeTruthy());
  await act(async () => {
    fireEvent.changeText(view.getByTestId('native-equipment-edit-serial_no'), 'SN-NEW');
  });
  await waitFor(() => expect(view.getByTestId('native-equipment-edit-serial_no').props.value).toBe('SN-NEW'));
  await act(async () => {
    fireEvent.press(view.getByTestId('native-equipment-edit-save'));
  });
  await waitFor(() => expect(databaseApi.updateEquipment).toHaveBeenCalledWith(
    'INV-1',
    expect.objectContaining({ serial_no: 'SN-NEW' }),
    'ITINVENT',
    '421',
  ));
});

it('does not copy cached acts from another catalog when opening an unqualified inventory number', async () => {
  params.mockReturnValue({ invNo: 'INV-1' });
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1, data: { currentDatabase: { id: 'OLD' } },
  });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _user: number, key: string) => key === 'OLD:INV-1' ? {
      savedAt: 1, data: {
        databaseId: 'OLD', equipment, loadedTabs: ['acts'],
        acts: [{ doc_no: 99, doc_number: 'OLD-99', items: [] }],
      },
    } : null,
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details', 17, 'ITINVENT:INV-1', expect.objectContaining({ acts: [] }),
  ));
  await fireEvent.press(view.getByTestId('native-equipment-tab-acts'));
  expect(await view.findByText('Акт A-7')).toBeTruthy();
  expect(view.queryByText('Акт OLD-99')).toBeNull();
  expect(databaseApi.getEquipmentActs).toHaveBeenCalledWith('INV-1', 'ITINVENT');
});

it('ignores a delayed detail refresh after saving a cached card', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({
    savedAt: 123, data: { databaseId: 'ITINVENT', equipment, loadedTabs: [] },
  });
  let finish!: (row: typeof equipment) => void;
  (databaseApi.getEquipment as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  (databaseApi.updateEquipment as jest.Mock).mockResolvedValueOnce({ ...equipment, serial_no: 'MY-DRAFT', revision: '422' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await fireEvent.press(await view.findByTestId('native-equipment-edit'));
  await fireEvent.changeText(await view.findByTestId('native-equipment-edit-serial_no'), 'MY-DRAFT');
  await fireEvent.press(view.getByTestId('native-equipment-edit-save'));
  await act(async () => { finish(equipment); });
  await fireEvent.press(await view.findByTestId('native-equipment-edit'));
  expect((await view.findByTestId('native-equipment-edit-serial_no')).props.value).toBe('MY-DRAFT');
  expect(equipmentCatalog.patchNativeEquipmentCatalogItem).toHaveBeenLastCalledWith(
    17, 'ITINVENT', expect.objectContaining({ revision: '422' }),
  );
});

it('keeps unsaved changes visible after another employee changes the card', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.updateEquipment as jest.Mock).mockRejectedValueOnce({ response: { status: 412 } });
  const view = await render(<NativeEquipmentDetailScreen />);
  await fireEvent.press(await view.findByTestId('native-equipment-edit'));
  await fireEvent.changeText(await view.findByTestId('native-equipment-edit-serial_no'), 'MY-DRAFT');
  await fireEvent.press(view.getByTestId('native-equipment-edit-save'));
  expect(await view.findByText(/Карточка уже изменена/)).toBeTruthy();
  expect(view.getByTestId('native-equipment-edit-serial_no').props.value).toBe('MY-DRAFT');
  expect(databaseApi.updateEquipment).toHaveBeenCalledTimes(1);
});

it('does not load database data without database.read', async () => {
  mockPermissions = [];
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('Нет доступа')).toBeTruthy());
  expect(databaseApi.getCurrentDatabase).not.toHaveBeenCalled();
  expect(databaseApi.searchEquipment).not.toHaveBeenCalled();
});

const pickTransferDepartment = async (view: Awaited<ReturnType<typeof render>>, name: string) => {
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-department')); });
  await waitFor(() => expect(view.getByTestId(`native-transfer-department-option-${name}`)).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId(`native-transfer-department-option-${name}`)); });
};

const fillEmployeeManually = async (
  view: Awaited<ReturnType<typeof render>>,
  name: string,
  fieldTestID = 'native-transfer-employee',
  department?: string,
) => {
  await act(async () => { fireEvent.press(view.getByTestId(fieldTestID)); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-search')).toBeTruthy());
  await act(async () => { fireEvent.changeText(view.getByTestId('native-owner-picker-search'), name); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-manual')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-owner-picker-manual')); });
  if (department) await pickTransferDepartment(view, department);
};

it('transfers one equipment card natively with a stable operation id', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-transfer-owner')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-employee')).toBeTruthy());
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await waitFor(() => expect(view.getByText('Петров П.П.')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'owner',
    expect.objectContaining({
      inv_nos: ['INV-1'],
      new_employee: 'Петров П.П.',
      new_employee_dept: 'ИТ',
      operation_id: expect.any(String),
    }),
    'ITINVENT',
  ));
});

it('selects several cards and sends one server-supported bulk transfer request', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const secondEquipment = { ...equipment, inv_no: 'INV-2', model_name: 'Latitude', raw: { INV_NO: 'INV-2' } };
  (databaseApi.listEquipment as jest.Mock).mockResolvedValueOnce({ equipment: [equipment, secondEquipment], total: 2, page: 1, pages: 1 });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await waitFor(() => expect(view.getByTestId('native-database-selection')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-INV-2')); });
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'owner',
    expect.objectContaining({ inv_nos: ['INV-1', 'INV-2'], new_employee: 'Петров П.П.', new_employee_dept: 'ИТ', operation_id: expect.any(String) }),
    'ITINVENT',
  ));
});

it('records bulk maintenance once per selected card with per-item payloads', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const second = { ...equipment, inv_no: 'INV-2', model_name: 'Latitude', raw: { INV_NO: 'INV-2' } };
  (databaseApi.listEquipment as jest.Mock).mockResolvedValueOnce({ equipment: [equipment, second], total: 2, page: 1, pages: 1 });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-INV-2')); });
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-record-work-cleaning')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Чистка компьютера записана: 2 из 2.')).toBeTruthy());
  // Как в вебе: один вызов на каждый инвентарный номер, у каждого свои карточка и operation_id.
  expect(databaseApi.recordEquipmentWork).toHaveBeenCalledTimes(2);
  const calls = (databaseApi.recordEquipmentWork as jest.Mock).mock.calls.map((call) => call[0]);
  expect(calls[0]).toEqual(expect.objectContaining({ kind: 'cleaning', equipment, databaseId: 'ITINVENT' }));
  expect(calls[1]).toEqual(expect.objectContaining({ kind: 'cleaning', equipment: second, databaseId: 'ITINVENT' }));
  expect(calls[0].operationId).toEqual(expect.any(String));
  expect(calls[1].operationId).toEqual(expect.any(String));
  expect(calls[0].operationId).not.toBe(calls[1].operationId);
  expect(calls[0].operationId).toContain('INV-1');
  expect(calls[1].operationId).toContain('INV-2');
});

it('reports a partial bulk maintenance failure without clearing the selection', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const second = { ...equipment, inv_no: 'INV-2', model_name: 'Latitude', raw: { INV_NO: 'INV-2' } };
  (databaseApi.listEquipment as jest.Mock).mockResolvedValueOnce({ equipment: [equipment, second], total: 2, page: 1, pages: 1 });
  (databaseApi.recordEquipmentWork as jest.Mock)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('Отказ сервера'));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-INV-2')); });
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-record-work-cleaning')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText(/Записано: 1 из 2/)).toBeTruthy());
  expect(view.getByText(/INV-2: Отказ сервера/)).toBeTruthy();
  expect(view.queryByText(/записана/)).toBeNull();
  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть операцию')); });
  // Частичная ошибка не считается успехом: выбор не снимается.
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
});

it('hides bulk equipment deletion without database.delete_equipment', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await waitFor(() => expect(view.getByText('Выбрано: 1')).toBeTruthy());
  expect(view.queryByTestId('native-database-bulk-delete')).toBeNull();
});

it('deletes selected cards one DELETE per item and keeps failures selected', async () => {
  mockPermissions = ['database.read', 'database.write', 'database.delete_equipment'];
  const second = { ...equipment, inv_no: 'INV-2', model_name: 'Latitude', raw: { INV_NO: 'INV-2' } };
  (databaseApi.listEquipment as jest.Mock).mockResolvedValueOnce({ equipment: [equipment, second], total: 2, page: 1, pages: 1 });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({ equipment: [], not_found: ['INV-1'] });
  (databaseApi.deleteEquipment as jest.Mock)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce({ response: { status: 409, data: { detail: 'Нельзя удалить: связаны акты (acts=2), история (history=3)' } }, isAxiosError: true });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-INV-2')); });
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-delete')); });
  await waitFor(() => expect(view.getByText(/Удалить выбранные карточки \(2\)/)).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(databaseApi.deleteEquipment).toHaveBeenCalledTimes(2));
  expect(databaseApi.deleteEquipment).toHaveBeenNthCalledWith(1, 'INV-1', 'ITINVENT', { revision: '421' });
  expect(databaseApi.deleteEquipment).toHaveBeenNthCalledWith(2, 'INV-2', 'ITINVENT', { revision: '421' });
  await waitFor(() => expect(view.getByText(/Удалено: 1 из 2/)).toBeTruthy());
  // Без database.delete_equipment_history повтор с историей не предлагается.
  expect(view.queryByTestId('native-database-bulk-delete-with-history')).toBeNull();
  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть операцию')); });
  // Удалённая карточка уходит из списка, ошибочная остаётся выбранной.
  await waitFor(() => expect(view.getByText('Выбрано: 1')).toBeTruthy());
  expect(view.queryByTestId('native-equipment-INV-1')).toBeNull();
  expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy();
});

it('offers with_history retry for 409-blocked deletes with the history permission', async () => {
  mockPermissions = ['database.read', 'database.write', 'database.delete_equipment', 'database.delete_equipment_history'];
  const second = { ...equipment, inv_no: 'INV-2', model_name: 'Latitude', raw: { INV_NO: 'INV-2' } };
  (databaseApi.listEquipment as jest.Mock).mockResolvedValueOnce({ equipment: [equipment, second], total: 2, page: 1, pages: 1 });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({ equipment: [], not_found: ['INV-1', 'INV-2'] });
  (databaseApi.deleteEquipment as jest.Mock)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce({ response: { status: 409, data: { detail: 'Нельзя удалить: связаны акты (acts=2), история (history=3)' } }, isAxiosError: true })
    .mockResolvedValueOnce(undefined);
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-INV-2')); });
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-delete')); });
  await waitFor(() => expect(view.getByText(/Удалить выбранные карточки \(2\)/)).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  // 409 только у INV-2: повтор предлагается ровно для этой карточки.
  await waitFor(() => expect(view.getByText(/Удалено: 1 из 2/)).toBeTruthy());
  const retry = view.getByTestId('native-database-bulk-delete-with-history');
  await act(async () => { fireEvent.press(retry); });
  await waitFor(() => expect(databaseApi.deleteEquipment).toHaveBeenCalledTimes(3));
  expect(databaseApi.deleteEquipment).toHaveBeenNthCalledWith(3, 'INV-2', 'ITINVENT', { withHistory: true, revision: '421' });
  // Все позиции удалены — диалог закрывается сам, выделение снимается.
  await waitFor(() => expect(view.queryByTestId('native-database-selection')).toBeNull());
});

it('sends the cross-database transfer payload for all selected cards', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.listAvailableDatabases as jest.Mock).mockResolvedValue([
    { id: 'ITINVENT', name: 'Основная' },
    { id: 'MSK', name: 'Филиал' },
  ]);
  const second = { ...equipment, inv_no: 'INV-2', model_name: 'Latitude', raw: { INV_NO: 'INV-2' } };
  (databaseApi.listEquipment as jest.Mock).mockResolvedValueOnce({ equipment: [equipment, second], total: 2, page: 1, pages: 1 });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({ equipment: [], not_found: ['INV-1', 'INV-2'] });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-INV-2')); });
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-db-transfer')); });
  await waitFor(() => expect(view.getByTestId('native-dbtransfer-owner')).toBeTruthy());
  await fillEmployeeManually(view, 'Сидоров С.С.', 'native-dbtransfer-owner');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  // Тот же POST /equipment/transfer/to-db, что в веб-диалоге: один запрос на весь набор.
  await waitFor(() => expect(databaseApi.transferEquipmentToDatabase).toHaveBeenCalledWith(
    expect.objectContaining({
      inv_nos: ['INV-1', 'INV-2'],
      target_db: 'MSK',
      target_owner_no: null,
      new_owner_name: 'Сидоров С.С.',
      target_branch_no: null,
      target_loc_no: null,
      task_assignee_user_ids: null,
      task_due_at: null,
      comment: null,
      operation_id: expect.any(String),
    }),
    'ITINVENT',
  ));
  await waitFor(() => expect(view.getByText(/Перенос завершён: 2 из 2/)).toBeTruthy());
  expect(view.getByTestId('native-dbtransfer-act-41')).toBeTruthy();
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  // Перенесённые карточки уходят из текущей базы — список примиряется одним батч-чтением.
  await waitFor(() => expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledWith(['INV-1', 'INV-2'], 'ITINVENT'));
  await waitFor(() => expect(view.queryByTestId('native-database-selection')).toBeNull());
  expect(view.queryByTestId('native-equipment-INV-1')).toBeNull();
  expect(view.queryByTestId('native-equipment-INV-2')).toBeNull();
});

it('hides the cross-database action when no other database is available', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await waitFor(() => expect(view.getByText('Выбрано: 1')).toBeTruthy());
  expect(view.queryByTestId('native-database-bulk-db-transfer')).toBeNull();
});

it('substitutes a new employee from the ITINVENT owner directory search', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.searchEquipmentOwners as jest.Mock).mockResolvedValue([
    { owner_no: 2900, name: 'Козлов К.К.', department: 'ИТ', email: 'kozlov@example.com' },
    { owner_no: 42, name: 'Петров П.П.', department: 'ИТ', email: 'petrov@example.com' },
  ]);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-employee')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-employee')); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-search')).toBeTruthy());
  await act(async () => { fireEvent.changeText(view.getByTestId('native-owner-picker-search'), 'Козл'); });
  await waitFor(() => expect(databaseApi.searchEquipmentOwners).toHaveBeenCalledWith('Козл', 20, 'ITINVENT'));
  await waitFor(() => expect(view.getByTestId('native-owner-picker-option-2900')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-owner-picker-option-2900')); });
  await waitFor(() => expect(view.getByText('Козлов К.К.')).toBeTruthy());
  expect(view.queryByTestId('native-transfer-pick-department')).toBeNull();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'owner',
    expect.objectContaining({
      inv_nos: ['INV-1'],
      new_employee: 'Козлов К.К.',
      new_employee_no: 2900,
      new_employee_dept: 'ИТ',
      operation_id: expect.any(String),
    }),
    'ITINVENT',
  ));
});

it('drops the picked owner id when the employee name is entered manually', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.searchEquipmentOwners as jest.Mock).mockResolvedValue([
    { owner_no: 42, name: 'Петров П.П.', department: 'ИТ', email: '' },
  ]);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-employee')); });
  await act(async () => { fireEvent.changeText(view.getByTestId('native-owner-picker-search'), 'Петр'); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-option-42')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-owner-picker-option-42')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-employee')); });
  await act(async () => { fireEvent.changeText(view.getByTestId('native-owner-picker-search'), 'Иванов Тест'); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-manual')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-owner-picker-manual')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(view.getByText('Выберите отдел нового сотрудника из списка.')).toBeTruthy());
  expect(databaseApi.submitEquipmentTransfer).not.toHaveBeenCalled();
  await pickTransferDepartment(view, 'Склад');
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalled());
  const payload = (databaseApi.submitEquipmentTransfer as jest.Mock).mock.calls[0][1];
  expect(payload.new_employee).toBe('Иванов Тест');
  expect(payload.new_employee_no).toBeUndefined();
  expect(payload.new_employee_dept).toBe('Склад');
});

it('blocks a manual transfer until a department is picked, then sends it without an owner id', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-employee')).toBeTruthy());
  await fillEmployeeManually(view, 'Петров П.П.');
  await waitFor(() => expect(view.getByTestId('native-transfer-pick-department')).toBeTruthy());
  expect(databaseApi.listEquipmentOwnerDepartments).toHaveBeenCalledWith('ITINVENT');

  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(view.getByText('Выберите отдел нового сотрудника из списка.')).toBeTruthy());
  expect(databaseApi.submitEquipmentTransfer).not.toHaveBeenCalled();

  await pickTransferDepartment(view, 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'owner',
    expect.objectContaining({
      inv_nos: ['INV-1'],
      new_employee: 'Петров П.П.',
      new_employee_dept: 'ИТ',
      operation_id: expect.any(String),
    }),
    'ITINVENT',
  ));
  expect((databaseApi.submitEquipmentTransfer as jest.Mock).mock.calls[0][1].new_employee_no).toBeUndefined();
});

it('blocks the manual path when departments fail but a picked owner still transfers', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.listEquipmentOwnerDepartments as jest.Mock).mockRejectedValue(new Error('down'));
  (databaseApi.searchEquipmentOwners as jest.Mock).mockResolvedValue([
    { owner_no: 2900, name: 'Козлов К.К.', department: 'ИТ', email: '' },
  ]);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.');
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(view.getByText(/Не удалось загрузить список отделов/)).toBeTruthy());
  expect(databaseApi.submitEquipmentTransfer).not.toHaveBeenCalled();

  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-employee')); });
  await act(async () => { fireEvent.changeText(view.getByTestId('native-owner-picker-search'), 'Козл'); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-option-2900')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-owner-picker-option-2900')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'owner',
    expect.objectContaining({ new_employee_no: 2900, new_employee_dept: 'ИТ' }),
    'ITINVENT',
  ));
});

it.each(['Петров <script>', ` ${'А'.repeat(101)} `])(
  'rejects the invalid manual employee name %j without calling the transfer endpoint',
  async (name) => {
    mockPermissions = ['database.read', 'database.write'];
    params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
    await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
    await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
    await fillEmployeeManually(view, name, 'native-transfer-employee', 'ИТ');
    await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
    await waitFor(() => expect(view.getByText(/Некорректное ФИО/)).toBeTruthy());
    expect(databaseApi.submitEquipmentTransfer).not.toHaveBeenCalled();
  },
);

it('requires a branch and a location for an owner transfer', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.getEquipment as jest.Mock).mockResolvedValue({ ...equipment, loc_no: null });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(view.getByText(/филиал и размещение/i)).toBeTruthy());
  expect(databaseApi.submitEquipmentTransfer).not.toHaveBeenCalled();
});

it('picks branch and location from searchable sheets for a location transfer', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.listEquipmentBranches as jest.Mock).mockResolvedValue([
    { id: 5, name: 'Филиал B' },
    { id: 6, name: 'Филиал C' },
  ]);
  (databaseApi.listEquipmentLocations as jest.Mock).mockResolvedValue([
    { id: 9, name: 'Склад B' },
    { id: 10, name: 'Кабинет 404' },
  ]);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-location')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-pick-branch')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-branch')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-branch-option-5')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-branch-option-5')); });
  await waitFor(() => expect(view.getByText('Филиал B')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-location')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-location-search')).toBeTruthy());
  await act(async () => { fireEvent.changeText(view.getByTestId('native-transfer-location-search'), 'Склад'); });
  await waitFor(() => expect(view.queryByTestId('native-transfer-location-option-10')).toBeNull());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-location-option-9')); });
  await waitFor(() => expect(view.getByText('Склад B')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'location',
    expect.objectContaining({
      inv_nos: ['INV-1'],
      branch_no: 5,
      loc_no: 9,
      operation_id: expect.any(String),
    }),
    'ITINVENT',
  ));
});

it('opens and submits an act-only transfer without loading placement directories', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-act-only')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'act-only',
    expect.objectContaining({ inv_nos: ['INV-1'], issuer_employee: 'Иванов И.И.' }),
    'ITINVENT',
  ));
  expect(databaseApi.listEquipmentBranches).not.toHaveBeenCalled();
  expect(databaseApi.listEquipmentLocations).not.toHaveBeenCalled();
  expect(databaseApi.listEquipmentOwnerDepartments).not.toHaveBeenCalled();
});

it('reloads only locations when the branch changes and clears stale options', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.listEquipmentBranches as jest.Mock).mockResolvedValue([
    { id: 1, name: 'Филиал A' },
    { id: 5, name: 'Филиал B' },
  ]);
  let finishLocations5: ((value: { id: number; name: string }[]) => void) | null = null;
  (databaseApi.listEquipmentLocations as jest.Mock).mockImplementation((branchNo: unknown) => (
    branchNo === 5 || branchNo === '5'
      ? new Promise((resolve) => { finishLocations5 = resolve; })
      : Promise.resolve([{ id: 2, name: 'Склад A' }])
  ));
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-location')); });
  await waitFor(() => expect(databaseApi.listEquipmentBranches).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(databaseApi.listEquipmentLocations).toHaveBeenCalledWith(1, 'ITINVENT'));

  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-branch')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-branch-option-5')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-branch-option-5')); });
  await waitFor(() => expect(databaseApi.listEquipmentLocations).toHaveBeenCalledWith(5, 'ITINVENT'));
  expect(databaseApi.listEquipmentBranches).toHaveBeenCalledTimes(1);

  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-location')); });
  expect(view.queryByTestId('native-transfer-location-search')).toBeNull();
  await act(async () => { finishLocations5?.([{ id: 9, name: 'Склад B' }]); });
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-location')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-location-option-9')).toBeTruthy());
  expect(view.queryByTestId('native-transfer-location-option-2')).toBeNull();
});

it('ignores a late location response from the previously selected branch', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.listEquipmentBranches as jest.Mock).mockResolvedValue([
    { id: 1, name: 'Филиал A' },
    { id: 5, name: 'Филиал B' },
  ]);
  let finishLocations1: ((value: { id: number; name: string }[]) => void) | null = null;
  (databaseApi.listEquipmentLocations as jest.Mock).mockImplementation((branchNo: unknown) => (
    branchNo === 5 || branchNo === '5'
      ? Promise.resolve([{ id: 9, name: 'Склад B' }])
      : new Promise((resolve) => { finishLocations1 = resolve; })
  ));
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-location')); });
  await waitFor(() => expect(databaseApi.listEquipmentLocations).toHaveBeenCalledWith(1, 'ITINVENT'));

  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-branch')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-branch-option-5')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-branch-option-5')); });
  await waitFor(() => expect(databaseApi.listEquipmentLocations).toHaveBeenCalledWith(5, 'ITINVENT'));

  await act(async () => { finishLocations1?.([{ id: 2, name: 'Склад A' }]); });
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-location')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-location-option-9')).toBeTruthy());
  expect(view.queryByTestId('native-transfer-location-option-2')).toBeNull();
  expect(databaseApi.listEquipmentBranches).toHaveBeenCalledTimes(1);
});

it('resolves the act issuer against the ITINVENT owner directory', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.searchEquipmentOwners as jest.Mock).mockResolvedValue([
    { owner_no: 7, name: 'Сидоров С.С.', department: 'Склад', email: '' },
  ]);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-act-only')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-issuer')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-issuer')); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-search')).toBeTruthy());
  await act(async () => { fireEvent.changeText(view.getByTestId('native-owner-picker-search'), 'Сидор'); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-option-7')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-owner-picker-option-7')); });
  await waitFor(() => expect(view.getByText('Сидоров С.С.')).toBeTruthy());
  expect(view.queryByTestId('native-transfer-pick-department')).toBeNull();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'act-only',
    expect.objectContaining({
      inv_nos: ['INV-1'],
      issuer_employee: 'Сидоров С.С.',
      issuer_owner_no: 7,
      operation_id: expect.any(String),
    }),
    'ITINVENT',
  ));
});

const transferResultWithAct = {
  success_count: 1,
  failed_count: 0,
  failed: [],
  retry_inv_nos: [],
  acts: [{ act_id: 'act-1', old_employee: 'Иванов И.И.', new_employee: 'Петров П.П.', equipment_count: 1, file_name: 'act-1.pdf', file_type: 'pdf' as const }],
  job_status: 'done' as const,
};

const runOwnerTransferToResult = async (view: Awaited<ReturnType<typeof render>>) => {
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-act-act-1')).toBeTruthy());
};

it('shows the transfer result with acts and sends them to the new employee by email', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(transferResultWithAct);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await runOwnerTransferToResult(view);
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  expect(view.getByText('Иванов И.И. (1)')).toBeTruthy();
  expect(view.getByTestId('native-transfer-email-send')).toBeTruthy();

  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-email-mode-new')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-email-send')); });
  await waitFor(() => expect(databaseApi.sendEquipmentTransferActsEmail).toHaveBeenCalledWith(
    expect.objectContaining({ act_ids: ['act-1'], mode: 'new' }),
    'ITINVENT',
  ));
});

it('sends transfer acts to a recipient picked from the owner sheet', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(transferResultWithAct);
  (databaseApi.searchEquipmentOwners as jest.Mock).mockResolvedValue([
    { owner_no: 2900, name: 'Козлов К.К.', department: 'ИТ', email: 'kozlov@example.com' },
  ]);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await runOwnerTransferToResult(view);

  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-email-mode-employee')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-email-recipient')); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-search')).toBeTruthy());
  await act(async () => { fireEvent.changeText(view.getByTestId('native-owner-picker-search'), 'Козл'); });
  await waitFor(() => expect(view.getByTestId('native-owner-picker-option-2900')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-owner-picker-option-2900')); });
  await waitFor(() => expect(view.getByText(/Козлов К\.К\./)).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-email-send')); });
  await waitFor(() => expect(databaseApi.sendEquipmentTransferActsEmail).toHaveBeenCalledWith(
    expect.objectContaining({ act_ids: ['act-1'], mode: 'employee', owner_no: 2900 }),
    'ITINVENT',
  ));
});

it('does not show the email block after a location-only transfer', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(transferResultWithAct);
  (databaseApi.listEquipmentBranches as jest.Mock).mockResolvedValue([{ id: 5, name: 'Филиал B' }]);
  (databaseApi.listEquipmentLocations as jest.Mock).mockResolvedValue([{ id: 9, name: 'Склад B' }]);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-location')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-branch')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-branch-option-5')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-branch-option-5')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-pick-location')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-location-option-9')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-location-option-9')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-action-confirm')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  expect(view.getByTestId('native-transfer-act-act-1')).toBeTruthy();
  expect(view.queryByTestId('native-transfer-email-send')).toBeNull();
});

it('retries only the failed positions from the transfer result', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock)
    .mockResolvedValueOnce({
      success_count: 0,
      failed_count: 1,
      failed: [{ inv_no: 'INV-1', error: 'Ошибка сервера' }],
      retry_inv_nos: ['INV-1'],
      acts: [],
      job_status: 'done',
    })
    .mockResolvedValue({ ...transferResultWithAct, failed_count: 0 });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-retry-failed')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-retry-failed')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(2));
  const retryCalls = (databaseApi.submitEquipmentTransfer as jest.Mock).mock.calls;
  expect(retryCalls[1][1].inv_nos).toEqual(['INV-1']);
  expect(retryCalls[1][1].operation_id).toEqual(expect.any(String));
  expect(retryCalls[1][1].operation_id).not.toBe(retryCalls[0][1].operation_id);
  await waitFor(() => expect(view.getByTestId('native-transfer-act-act-1')).toBeTruthy());
});

const queuedJobResult = {
  job_id: 'job-1', job_status: 'queued', job_status_text: 'В очереди',
  success_count: 0, failed_count: 0, failed: [], retry_inv_nos: [], acts: [],
};
const processingJobResult = { ...queuedJobResult, job_status: 'processing', job_status_text: 'Формируются документы' };
const doneJobResult = { ...transferResultWithAct, job_id: 'job-1' };
const networkError = { code: 'ERR_NETWORK', isAxiosError: true };

const openOwnerModalWithManualEmployee = async (view: Awaited<ReturnType<typeof render>>) => {
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-employee')).toBeTruthy());
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
};

const advanceJobPoll = async (ms = 1300) => {
  await act(async () => { await jest.advanceTimersByTimeAsync(ms); });
};

it('polls the queued transfer job through a transient network error until it is done', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock)
    .mockRejectedValueOnce(networkError)
    .mockResolvedValueOnce(processingJobResult)
    .mockResolvedValue(doneJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);

  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);
  await advanceJobPoll();
  await advanceJobPoll();
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(3);
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenLastCalledWith('job-1', 'ITINVENT');
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
  expect(databaseApi.getEquipment).toHaveBeenCalledTimes(2);
});

it('resets the consecutive error streak on a successful poll', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock)
    .mockRejectedValueOnce(networkError)
    .mockRejectedValueOnce(networkError)
    .mockResolvedValueOnce(processingJobResult)
    .mockRejectedValueOnce(networkError)
    .mockRejectedValueOnce(networkError)
    .mockResolvedValue(doneJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  for (let step = 0; step < 4; step += 1) await advanceJobPoll();
  await advanceJobPoll(2600);
  await advanceJobPoll(2600);
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(6);
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('stops after three consecutive poll errors and resumes the same job from «Проверить статус»', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockRejectedValue(networkError);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  for (let step = 0; step < 3; step += 1) await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(3);
  await advanceJobPoll(60_000);
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(3);
  expect(view.getByText(/обновить статус/i)).toBeTruthy();
  expect(view.getByText('Проверить статус')).toBeTruthy();

  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(doneJobResult);
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(4);
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenLastCalledWith('job-1', 'ITINVENT');
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('stops polling immediately on a permanent HTTP error without blind retries', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockRejectedValue({
    response: { status: 403, data: { detail: 'Недостаточно прав' } },
    isAxiosError: true,
  });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);
  await advanceJobPoll(60_000);
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);
  expect(view.getByText('Недостаточно прав')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('keeps the pending job after a polling timeout so the same job can be checked later', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(processingJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll(4 * 1200 + 240 * 2500);
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(240);
  expect(view.getByText(/дольше обычного/i)).toBeTruthy();
  expect(view.getByText('Проверить статус')).toBeTruthy();

  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(doneJobResult);
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenLastCalledWith('job-1', 'ITINVENT');
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
}, 30_000);

it('stops polling and never reports a change after the screen unmounts', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(processingJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);

  await act(async () => { view.unmount(); });
  await advanceJobPoll(60_000);
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);
  expect(databaseApi.getEquipment).toHaveBeenCalledTimes(1);
});

it('keeps the pending job when the modal closes and resumes it on the next action open', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(processingJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);

  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть операцию')); });
  await advanceJobPoll(10_000);
  expect(view.queryByTestId('native-transfer-employee')).toBeNull();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);

  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-location')); });
  await waitFor(() => expect(view.getByText('Проверить статус')).toBeTruthy());
  expect(view.getByTestId('native-transfer-employee').props.accessibilityState.disabled).toBe(true);

  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(doneJobResult);
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenLastCalledWith('job-1', 'ITINVENT');
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it.each([408, 429, 503])('recovers a transient HTTP %s poll error and completes the same job', async (status) => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock)
    .mockRejectedValueOnce({ response: { status }, isAxiosError: true })
    .mockResolvedValue(doneJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  await advanceJobPoll();
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(2);
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('keeps a terminal failed job pending so checking status never resubmits', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock)
    .mockResolvedValueOnce({ ...queuedJobResult, job_status: 'failed', job_error: 'Отказ сервера' })
    .mockResolvedValue(doneJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);
  expect(view.getByText('Отказ сервера')).toBeTruthy();
  expect(view.getByText('Проверить статус')).toBeTruthy();

  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть операцию')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-location')); });
  await waitFor(() => expect(view.getByText('Проверить статус')).toBeTruthy());
  expect(view.queryByText('Выполнить')).toBeNull();

  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenLastCalledWith('job-1', 'ITINVENT');
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('keeps a failed POST result with a known job as a GET-only pending job', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue({
    job_id: 'job-9', job_status: 'failed', job_error: 'Отказ сервера',
    success_count: 0, failed_count: 1, failed: [{ inv_no: 'INV-1', error: 'Отказ' }], retry_inv_nos: [], acts: [],
  });
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue({ ...doneJobResult, job_id: 'job-9' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  expect(databaseApi.getEquipmentTransferJob).not.toHaveBeenCalled();
  expect(view.getByText('Отказ сервера')).toBeTruthy();
  expect(view.getByText('Проверить статус')).toBeTruthy();

  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenLastCalledWith('job-9', 'ITINVENT');
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('keeps polling when a processing response omits job_id', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock)
    .mockResolvedValueOnce({ job_status: 'processing', job_status_text: 'Формируются документы' })
    .mockResolvedValue(doneJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);
  expect(view.queryByText('Перемещено: 1, ошибок: 0')).toBeNull();

  await advanceJobPoll();
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(2);
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('stops with an explanatory error when the job status is missing', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock)
    .mockResolvedValueOnce({ success_count: 0, failed_count: 0, failed: [], retry_inv_nos: [], acts: [] })
    .mockResolvedValue(doneJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  expect(view.getByText(/Неожиданный статус задания/)).toBeTruthy();
  expect(view.getByText('Проверить статус')).toBeTruthy();
  expect(view.queryByText('Перемещено: 1, ошибок: 0')).toBeNull();
  expect(databaseApi.getEquipment).toHaveBeenCalledTimes(1);

  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  await act(async () => {});
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(2);
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('submits the job only once when confirm is pressed twice in the same turn', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(doneJobResult);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => {
    fireEvent.press(view.getByTestId('native-equipment-action-confirm'));
    fireEvent.press(view.getByTestId('native-equipment-action-confirm'));
  });
  await advanceJobPoll();
  await act(async () => {});
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
});

it('drops an in-flight poll response after unmount without side effects', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  let resolveGet: (value: unknown) => void = () => undefined;
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockImplementation(
    () => new Promise((resolve) => { resolveGet = resolve; }),
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);

  await act(async () => { view.unmount(); });
  await act(async () => { resolveGet(processingJobResult); });
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);
  expect(databaseApi.getEquipment).toHaveBeenCalledTimes(1);
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('drops an in-flight poll response after close and keeps the pending job', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  let resolveGet: (value: unknown) => void = () => undefined;
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockImplementation(
    () => new Promise((resolve) => { resolveGet = resolve; }),
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await openOwnerModalWithManualEmployee(view);

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);

  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть операцию')); });
  await act(async () => { resolveGet(processingJobResult); });
  await act(async () => {});
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenCalledTimes(1);
  expect(view.queryByTestId('native-transfer-employee')).toBeNull();

  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(doneJobResult);
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await waitFor(() => expect(view.getByText('Проверить статус')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  await act(async () => {});
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('keeps the completed result when the change callback fails', async () => {
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(doneJobResult);
  const ref = createRef<NativeEquipmentActionsHandle>();
  const view = await render(
    <NativeEquipmentActions
      ref={ref}
      equipment={equipment}
      databaseId="ITINVENT"
      canWrite
      canDeleteEquipment={false}
      offline={false}
      surface="general"
      tokens={getFluentTokens('light')}
      onChanged={jest.fn().mockRejectedValue(new Error('refresh failed'))}
      onDeleted={jest.fn()}
    />,
  );
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  await act(async () => {});
  expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy();
  expect(view.getByText(/не удалось обновить данные/)).toBeTruthy();
  expect(view.getByTestId('native-transfer-act-act-1')).toBeTruthy();
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it('keeps the pending job scoped to its database and frozen selection across rerenders', async () => {
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(queuedJobResult);
  (databaseApi.getEquipmentTransferJob as jest.Mock).mockResolvedValue(processingJobResult);
  const ref = createRef<NativeEquipmentActionsHandle>();
  const other = { ...equipment, inv_no: 'INV-9', model_name: 'ThinkCentre', raw: { INV_NO: 'INV-9' } };
  const common = {
    canWrite: true,
    canDeleteEquipment: false,
    offline: false,
    surface: 'general' as const,
    tokens: getFluentTokens('light'),
    onChanged: jest.fn(),
    onDeleted: jest.fn(),
  };
  const view = await render(<NativeEquipmentActions ref={ref} equipment={equipment} databaseId="ITINVENT" {...common} />);
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');

  jest.useFakeTimers();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenLastCalledWith('job-1', 'ITINVENT');

  await act(async () => {
    view.rerender(
      <NativeEquipmentActions
        ref={ref}
        equipment={other}
        targets={[other, { ...equipment, inv_no: 'INV-8', raw: { INV_NO: 'INV-8' } }]}
        databaseId="MSK-ITINVENT"
        {...common}
      />,
    );
  });
  expect(view.getByText('Инв. № INV-1')).toBeTruthy();
  expect(view.queryByText('Выбрано карточек: 2')).toBeNull();

  await advanceJobPoll();
  expect(databaseApi.getEquipmentTransferJob).toHaveBeenLastCalledWith('job-1', 'ITINVENT');
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
});

it.each([{ id: 98765 }, { employee_name: 'Новый владелец' }, { hub_db_id: 'OTHER' }])(
  'blocks deletion if compact row changed before confirmation (%j)', async change => {
    const ref = createRef<NativeEquipmentActionsHandle>();
    const row = { ...equipment, id: 1, employee_name: '' };
    (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValueOnce({ equipment: [{ ...row, ...change }], not_found: [] });
    const view = await render(
      <NativeEquipmentActions ref={ref} equipment={{ ...row, revision: undefined }} databaseId="ITINVENT"
        canWrite canDeleteEquipment offline={false} surface="general"
        tokens={getFluentTokens('light')} onChanged={jest.fn()} onDeleted={jest.fn()} />
    );
    await act(async () => { ref.current?.open('delete'); });
    await fireEvent.press(view.getByTestId('native-equipment-action-confirm'));
    expect(databaseApi.deleteEquipment).not.toHaveBeenCalled();
  },
);

it('pins the revision of a compact list item before deletion and rejects a conflicting write', async () => {
  const ref = createRef<NativeEquipmentActionsHandle>();
  const onDeleted = jest.fn();
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValueOnce({ equipment: [equipment], not_found: [] });
  (databaseApi.deleteEquipment as jest.Mock).mockRejectedValueOnce({ response: { status: 412 } });
  const card = (revision?: string) => (
    <NativeEquipmentActions ref={ref} equipment={{ ...equipment, revision }} databaseId="ITINVENT"
      canWrite canDeleteEquipment canDeleteEquipmentHistory offline={false} surface="general"
      tokens={getFluentTokens('light')} onChanged={jest.fn()} onDeleted={onDeleted} />
  );
  const view = await render(card());
  await act(async () => { ref.current?.open('delete'); });
  expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledWith(['INV-1'], 'ITINVENT');
  await view.rerender(card('422'));
  await fireEvent.press(view.getByTestId('native-equipment-action-confirm'));
  expect(databaseApi.deleteEquipment).toHaveBeenCalledWith('INV-1', 'ITINVENT', { revision: '421' });
  expect(await view.findByText(/Карточка изменилась/)).toBeTruthy();
  expect(view.queryByTestId('native-equipment-delete-with-history')).toBeNull();
  expect(onDeleted).not.toHaveBeenCalled();
});

it.each(['lookup', 'confirmation', 'first request'])(
  'cancels the deletion plan when the session changes during %s', async phase => {
    let generation = 10;
    const store = jest.requireActual<typeof import('../../auth/tokenStore')>('../../auth/tokenStore');
    const session = jest.spyOn(store, 'getSessionGeneration').mockImplementation(() => generation);
    try {
      const ref = createRef<NativeEquipmentActionsHandle>();
      const second = { ...equipment, inv_no: 'INV-2' };
      const targets = [equipment, second];
      const onChanged = jest.fn();
      const onDeleted = jest.fn();
      if (phase === 'lookup') {
        (databaseApi.getEquipmentByInvNos as jest.Mock).mockImplementationOnce(async () => {
          generation++;
          return { equipment: targets, not_found: [] };
        });
      }
      const remove = databaseApi.deleteEquipment as jest.Mock;
      if (phase === 'first request') {
        remove.mockImplementationOnce(async () => {
          generation++;
          throw new Error('Сессия изменена');
        });
      }
      const view = await render(<NativeEquipmentActions ref={ref} equipment={equipment}
        targets={phase === 'lookup' ? targets.map(item => ({ ...item, revision: undefined })) : targets}
        databaseId="ITINVENT" canWrite canDeleteEquipment offline={false} surface="general"
        tokens={getFluentTokens('light')} onChanged={onChanged} onDeleted={onDeleted} />);
      await act(async () => { ref.current?.open('delete'); });
      if (phase !== 'lookup') {
        const button = view.getByTestId('native-equipment-action-confirm');
        if (phase === 'confirmation') generation++;
        await fireEvent.press(button);
      }
      expect(remove).toHaveBeenCalledTimes(phase === 'first request' ? 1 : 0);
      expect(view.queryByTestId('native-equipment-action-confirm')).toBeNull();
      expect(onChanged).not.toHaveBeenCalled();
      expect(onDeleted).not.toHaveBeenCalled();
    } finally { session.mockRestore(); }
  },
);

it('drops confirmation if a different catalog has the same inventory number and revision', async () => {
  const ref = createRef<NativeEquipmentActionsHandle>();
  const card = (databaseId: string) => (
    <NativeEquipmentActions ref={ref} equipment={equipment} databaseId={databaseId}
      canWrite canDeleteEquipment offline={false} surface="general"
      tokens={getFluentTokens('light')} onChanged={jest.fn()} onDeleted={jest.fn()} />
  );
  const view = await render(card('A'));
  await act(async () => { ref.current?.open('delete'); });
  expect(view.getByTestId('native-equipment-action-confirm')).toBeTruthy();
  await view.rerender(card('B'));
  expect(view.queryByTestId('native-equipment-action-confirm')).toBeNull();
  expect(databaseApi.deleteEquipment).not.toHaveBeenCalled();
});

it('drops a bulk work run when the database scope changes mid-flight', async () => {
  const second = { ...equipment, inv_no: 'INV-2', raw: { INV_NO: 'INV-2' } };
  let releaseFirst: (value: unknown) => void = () => undefined;
  (databaseApi.recordEquipmentWork as jest.Mock)
    .mockImplementationOnce(() => new Promise((done) => { releaseFirst = done; }))
    .mockResolvedValue(undefined);
  const onChanged = jest.fn();
  const onDeleted = jest.fn();
  const ref = createRef<NativeEquipmentActionsHandle>();
  const common = {
    canWrite: true,
    canDeleteEquipment: false,
    offline: false,
    surface: 'general' as const,
    tokens: getFluentTokens('light'),
    onChanged,
    onDeleted,
  };
  const view = await render(
    <NativeEquipmentActions ref={ref} equipment={equipment} targets={[equipment, second]} databaseId="ITINVENT" {...common} />,
  );
  await act(async () => { ref.current?.open('cleaning'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.recordEquipmentWork).toHaveBeenCalledTimes(1));
  // База сменилась, пока первая позиция была в полёте: дальше не идём и результат не применяем.
  await act(async () => {
    view.rerender(
      <NativeEquipmentActions ref={ref} equipment={equipment} targets={[equipment, second]} databaseId="MSK" {...common} />,
    );
  });
  await act(async () => { releaseFirst(undefined); });
  expect(databaseApi.recordEquipmentWork).toHaveBeenCalledTimes(1);
  expect(onChanged).not.toHaveBeenCalled();
  expect(onDeleted).not.toHaveBeenCalled();
  expect(view.queryByText(/записана/)).toBeNull();
});

it('blocks bulk work and deletion while offline', async () => {
  const ref = createRef<NativeEquipmentActionsHandle>();
  const view = await render(
    <NativeEquipmentActions
      ref={ref}
      equipment={equipment}
      targets={[equipment, { ...equipment, inv_no: 'INV-2', raw: { INV_NO: 'INV-2' } }]}
      databaseId="ITINVENT"
      canWrite
      canDeleteEquipment
      allowWorkActions
      offline
      surface="general"
      tokens={getFluentTokens('light')}
      onChanged={jest.fn()}
      onDeleted={jest.fn()}
    />,
  );
  expect(view.getByTestId('native-equipment-record-work-cleaning').props.accessibilityState.disabled).toBeTruthy();
  expect(view.getByTestId('native-equipment-delete').props.accessibilityState.disabled).toBeTruthy();
  await act(async () => { ref.current?.open('delete'); });
  await waitFor(() => expect(view.getByTestId('native-equipment-action-confirm')).toBeTruthy());
  const confirm = view.getByTestId('native-equipment-action-confirm');
  expect(confirm.props.accessibilityState.disabled).toBeTruthy();
  await act(async () => { fireEvent.press(confirm); });
  expect(databaseApi.deleteEquipment).not.toHaveBeenCalled();
  await act(async () => { ref.current?.open('cleaning'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  expect(databaseApi.recordEquipmentWork).not.toHaveBeenCalled();
});

it('applies the top safe-area inset to the action modal header', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-actions-open')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-employee')).toBeTruthy());
  const modalRoot = view.getByLabelText('Закрыть операцию').parent?.parent;
  expect(StyleSheet.flatten(modalRoot?.props.style)?.paddingTop).toBe(24);
});

it('picks, recognizes, verifies and commits a signed PDF act natively', async () => {
  const numbers = Array.from({ length: 21 }, (_, i) => String(i + 1));
  (databaseApi.parseUploadedEquipmentAct as jest.Mock).mockResolvedValueOnce({
    draft_id: 'draft-1', file_name: 'signed.pdf', from_employee: 'Иванов', to_employee: 'Петров',
    doc_date: '2026-08-25 10:00:00', equipment_inv_nos: numbers, warnings: [],
    resolved_items: numbers.map(inv_no => ({ inv_no, item_id: Number(inv_no), model_name: 'Принтер ' + inv_no })),
  });
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ mode: 'acts' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-upload-act')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-upload-act')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-act-pick')); });
  await waitFor(() => expect(view.getByText('signed.pdf')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-act-parse')); });
  await waitFor(() => expect(view.getByTestId('native-database-act-inventory').props.value).toBe(numbers.join(', ')));
  expect(databaseApi.parseUploadedEquipmentAct).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'signed.pdf' }),
    { manualMode: false, databaseId: 'ITINVENT' },
  );
  expect(view.getByText(/Принтер 21/)).toBeTruthy();
  const inventory = view.getByTestId('native-database-act-inventory');
  await fireEvent.changeText(inventory, '1, 77O');
  expect(view.getByText(/Исправьте инвентарные номера: 77O/)).toBeTruthy();
  expect(view.queryByText(/Принтер 21/)).toBeNull();
  expect(view.getByTestId('native-database-act-verify')).toBeDisabled();
  expect(view.getByTestId('native-database-act-commit')).toBeDisabled();
  expect(databaseApi.commitUploadedEquipmentAct).not.toHaveBeenCalled();
  await fireEvent.changeText(inventory, '1');
  expect(view.getByText(/К записи: 1/)).toBeTruthy();
  await act(async () => { fireEvent.press(view.getByTestId('native-database-act-verify')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-act-commit')); });
  await waitFor(() => expect(databaseApi.commitUploadedEquipmentAct).toHaveBeenCalledWith(
    expect.objectContaining({ draft_id: 'draft-1', equipment_inv_nos: ['1'] }),
    'ITINVENT',
  ));
  await waitFor(() => expect(view.getByText('Акт записан')).toBeTruthy());
});

it('records supported maintenance natively', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'works' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-record-work-cleaning')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-record-work-cleaning')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.recordEquipmentWork).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'cleaning',
    equipment,
    databaseId: 'ITINVENT',
  })));
});

it('keeps destructive equipment deletion behind database.delete_equipment and confirms it explicitly', async () => {
  mockPermissions = ['database.read', 'database.delete_equipment'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-menu')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-menu')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-delete')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-delete')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.deleteEquipment).toHaveBeenCalledWith('INV-1', 'ITINVENT', { revision: '421' }));
});

it('deletes a consumable only with database.delete', async () => {
  mockPermissions = ['database.read', 'database.delete'];
  params.mockReturnValue({ mode: 'consumables' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-consumable-delete-11')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-delete-11')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-delete-confirm')); });
  await waitFor(() => expect(databaseApi.deleteConsumable).toHaveBeenCalledWith(11, 'ITINVENT'));
});

it('adds a consumable from server directories without opening web', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ mode: 'consumables' });
  (databaseApi.listEquipmentBranches as jest.Mock).mockResolvedValue([{ id: 1, name: 'Филиал A' }]);
  (databaseApi.listEquipmentLocations as jest.Mock).mockResolvedValue([{ id: 2, name: 'Склад A' }]);
  (databaseApi.listEquipmentTypes as jest.Mock).mockResolvedValue([{ type_no: 4, type_name: 'Картридж', ci_type: 4 }]);
  (databaseApi.createConsumable as jest.Mock).mockResolvedValue({ success: true, inv_no: 'C-12', message: 'Добавлен' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-create')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-create')); });
  await waitFor(() => expect(view.getByText('Филиал A')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Филиал A')); });
  await waitFor(() => expect(view.getByText('Склад A')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Склад A')); });
  await act(async () => { fireEvent.press(view.getByText('Картридж')); });
  await act(async () => { fireEvent.changeText(view.getByTestId('native-create-model'), 'HP 59A'); });
  await act(async () => { fireEvent.changeText(view.getByTestId('native-create-quantity'), '3'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-create-save')); });
  await waitFor(() => expect(databaseApi.createConsumable).toHaveBeenCalledWith(expect.objectContaining({
    branch_no: 1,
    loc_no: 2,
    type_no: 4,
    qty: 3,
    model_name: 'HP 59A',
  }), 'ITINVENT'));
});

it('selects equipment through a visible button and cancels selection without navigation', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy());
  await fireEvent.press(view.getByTestId('native-database-select'));
  await fireEvent.press(view.getByTestId('native-equipment-INV-1'));
  expect(view.getByText('Выбрано: 1')).toBeTruthy();
  expect(router.push).not.toHaveBeenCalled();
  await fireEvent.press(view.getByTestId('native-database-selection-clear'));
  expect(view.queryByTestId('native-database-selection')).toBeNull();
  expect(view.getByTestId('native-database-select').props.accessibilityState.selected).toBe(false);
});

it('late equipment A must not replace equipment B', async () => {
  let finishA: (value: any) => void = () => {};
  params.mockReturnValue({invNo:'A',databaseId:'ITINVENT'});
  (databaseApi.getEquipment as jest.Mock).mockImplementation((id: string) => id === 'A' ? new Promise(resolve => {finishA=resolve;}) : Promise.resolve({...equipment,inv_no:'B',serial_no:'SERIAL-B'}));
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(databaseApi.getEquipment).toHaveBeenCalledWith('A','ITINVENT'));
  params.mockReturnValue({invNo:'B',databaseId:'ITINVENT'});
  await view.rerender(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('SERIAL-B')).toBeTruthy());
  await act(async () => {finishA({...equipment,inv_no:'A',serial_no:'SERIAL-A'});});
  expect(view.queryByText('SERIAL-B')).toBeTruthy();
});

it('offline navigation to uncached equipment must clear prior card', async () => {
  params.mockReturnValue({invNo:'INV-1',databaseId:'ITINVENT'});
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('SN-1')).toBeTruthy());
  mockOfflineMode=true;
  params.mockReturnValue({invNo:'UNCACHED',databaseId:'ITINVENT'});
  await view.rerender(<NativeEquipmentDetailScreen />);
  await act(async () => {});
  expect(view.queryByText('SN-1')).toBeNull();
});

it('copies the serial number via the icon and a long press on the row', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-field-serial-copy')).toBeTruthy());

  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-field-serial-copy')); });
  await waitFor(() => expect(Clipboard.setStringAsync).toHaveBeenCalledWith('SN-1'));
  await waitFor(() => expect(view.getByTestId('native-toast')).toBeTruthy());
  expect(view.getByTestId('native-toast').props.children).toBe('Серийный номер скопирован');

  (Clipboard.setStringAsync as jest.Mock).mockClear();
  await act(async () => { fireEvent(view.getByTestId('native-equipment-field-serial'), 'longPress'); });
  await waitFor(() => expect(Clipboard.setStringAsync).toHaveBeenCalledWith('SN-1'));
});

it('renders an empty field without a copy affordance', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-section-device-empty-toggle')).toBeTruthy());
  expect(view.queryByTestId('native-equipment-field-part')).toBeNull();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-section-device-empty-toggle')); });
  const field = view.getByTestId('native-equipment-field-part');
  expect(field.props.accessible).toBe(true);
  expect(field.props.accessibilityLabel).toContain('не указано');
  expect(view.queryByTestId('native-equipment-field-part-copy')).toBeNull();
});

it('shows a failure toast when the clipboard rejects the value', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (Clipboard.setStringAsync as jest.Mock).mockRejectedValueOnce(new Error('denied'));
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-field-serial-copy')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-field-serial-copy')); });
  await waitFor(() => expect(view.getByTestId('native-toast')).toBeTruthy());
  expect(view.getByTestId('native-toast').props.children).toBe('Не удалось скопировать');
});

it('copies the inventory number from the header pill', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-copy-inv')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-copy-inv')); });
  await waitFor(() => expect(Clipboard.setStringAsync).toHaveBeenCalledWith('INV-1'));
  await waitFor(() => expect(view.getByTestId('native-toast').props.children).toBe('Инвентарный номер скопирован'));
});

it('copies the model name from the header copy icon', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-copy-title')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-copy-title')); });
  await waitFor(() => expect(Clipboard.setStringAsync).toHaveBeenCalledWith('OptiPlex'));
  await waitFor(() => expect(view.getByTestId('native-toast').props.children).toBe('Модель скопирована'));
});

it('copies the model name via long press on the title', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-title')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-title'), 'longPress'); });
  await waitFor(() => expect(Clipboard.setStringAsync).toHaveBeenCalledWith('OptiPlex'));
  await waitFor(() => expect(view.getByTestId('native-toast').props.children).toBe('Модель скопирована'));
});

it('copies the derived title when the model name is empty', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.getEquipment as jest.Mock).mockResolvedValue({ ...equipment, model_name: '' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-copy-title')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-copy-title')); });
  await waitFor(() => expect(Clipboard.setStringAsync).toHaveBeenCalledWith('Системный блок'));
  await waitFor(() => expect(view.getByTestId('native-toast').props.children).toBe('Модель скопирована'));
});

it('keeps field copying available in offline mode', async () => {
  mockOfflineMode = true;
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment,
      acts: [],
      history: [],
      workHistory: [],
      unavailableWorkKinds: [],
      loadedTabs: [],
    },
  });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-field-serial-copy')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-field-serial-copy')); });
  await waitFor(() => expect(Clipboard.setStringAsync).toHaveBeenCalledWith('SN-1'));
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
});

it('copies the employee name via long press in offline mode without opening the warehouse sheet', async () => {
  mockOfflineMode = true;
  mockPermissions = ['database.read', 'warehouse_1c.read'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment,
      acts: [],
      history: [],
      workHistory: [],
      unavailableWorkKinds: [],
      loadedTabs: [],
    },
  });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-employee-compare')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-employee-compare'), 'longPress'); });
  await waitFor(() => expect(Clipboard.setStringAsync).toHaveBeenCalledWith('Иванов И.И.'));
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-employee-compare')); });
  expect(view.queryByTestId('native-employee-compare-sheet')).toBeNull();
});

it('keeps selectable only on the multiline description value', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.getEquipment as jest.Mock).mockResolvedValue({ ...equipment, description: 'Тестовое описание устройства' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-field-serial')).toBeTruthy());
  const serialValue = within(view.getByTestId('native-equipment-field-serial')).getByText('SN-1');
  expect(serialValue.props.selectable).toBeFalsy();
  const descriptionValue = within(view.getByTestId('native-equipment-field-description')).getByText('Тестовое описание устройства');
  expect(descriptionValue.props.selectable).toBe(true);
});

it('summarizes last maintenance on the card tab via a background works load', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Обслуживание')).toBeTruthy());
  await waitFor(() => expect(view.getByText(/20\.08\.2026/)).toBeTruthy());
  expect(view.getByText(/4 дн\. назад/)).toBeTruthy();
  expect(view.getByText('нет записей')).toBeTruthy();
  expect(databaseApi.getEquipmentWorkHistories).toHaveBeenCalledWith(equipment, ['cleaning', 'component'], 'ITINVENT');
});

it('opens the works tab from the maintenance link without a second request', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText(/20\.08\.2026/)).toBeTruthy());
  expect((databaseApi.getEquipmentWorkHistories as jest.Mock).mock.calls.length).toBe(1);
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-all-works')); });
  await waitFor(() => expect(view.queryByTestId('native-equipment-all-works')).toBeNull());
  expect((databaseApi.getEquipmentWorkHistories as jest.Mock).mock.calls.length).toBe(1);
});

it('hides the maintenance summary when the background works load fails', async () => {
  (databaseApi.getEquipmentWorkHistories as jest.Mock).mockRejectedValue(new Error('service down'));
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await waitFor(() => expect(view.queryByText('Обслуживание')).toBeNull());
  expect(view.queryByText(/Не удалось|ещё не сохранена/)).toBeNull();
});

it('restores the maintenance summary offline from the snapshot only', async () => {
  mockOfflineMode = true;
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment,
      acts: [],
      history: [],
      workHistory: [{ kind: 'cleaning', count: 2, last_date: '2026-08-20', time_ago_str: '4 дн. назад' }],
      unavailableWorkKinds: [],
      loadedTabs: ['works'],
    },
  });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Обслуживание')).toBeTruthy());
  await waitFor(() => expect(view.getByText(/20\.08\.2026/)).toBeTruthy());
  expect(databaseApi.getEquipmentWorkHistories).not.toHaveBeenCalled();
});

it('keeps save disabled until the draft changes and confirms cancel with changes', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-edit-serial_no')).toBeTruthy());
  expect(view.getByTestId('native-equipment-edit-save').props.accessibilityState.disabled).toBe(true);
  await act(async () => { fireEvent.changeText(view.getByTestId('native-equipment-edit-serial_no'), 'SN-NEW'); });
  await waitFor(() => expect(view.getByTestId('native-equipment-edit-save').props.accessibilityState.disabled).toBe(false));
  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть редактирование')); });
  await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Отменить изменения?', expect.any(String), expect.any(Array)));
  alertSpy.mockRestore();
});

it('blocks saving an invalid IP address without calling updateEquipment', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-edit-ip_address')).toBeTruthy());
  await act(async () => { fireEvent.changeText(view.getByTestId('native-equipment-edit-ip_address'), '999.1.1.1'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit-save')); });
  await waitFor(() => expect(view.getByText(/четыре числа 0–255/)).toBeTruthy());
  expect(databaseApi.updateEquipment).not.toHaveBeenCalled();
});

it('picks a model through the searchable picker sheet', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.getEquipment as jest.Mock).mockResolvedValue({ ...equipment, type_no: 4, model_no: 7 });
  (databaseApi.listEquipmentTypes as jest.Mock).mockResolvedValue([{ type_no: 4, type_name: 'Системный блок', ci_type: 1 }]);
  (databaseApi.listEquipmentModels as jest.Mock).mockResolvedValue([
    { model_no: 7, model_name: 'OptiPlex 7010', type_no: 4 },
    { model_no: 8, model_name: 'ThinkCentre M720', type_no: 4 },
  ]);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-edit-pick-model')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit-pick-model')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-picker-search')).toBeTruthy());
  await act(async () => { fireEvent.changeText(view.getByTestId('native-equipment-picker-search'), 'think'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-picker-option-8')); });
  await waitFor(() => expect(view.getByText('ThinkCentre M720')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit-save')); });
  await waitFor(() => expect(databaseApi.updateEquipment).toHaveBeenCalledWith('INV-1', expect.objectContaining({ model_no: 8 }), 'ITINVENT', '421'));
});

it('persists the saved card to the offline snapshot and catalog patch (MB-14)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const updated = { ...equipment, serial_no: 'SN-NEW' };
  (databaseApi.updateEquipment as jest.Mock).mockResolvedValue(updated);
  let persisted: { databaseId?: string; equipment?: { serial_no?: string }; loadedTabs?: unknown[] } | null = null;
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue(null);
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: unknown, _user: unknown, _key: unknown, data: typeof persisted) => { persisted = data; return true; },
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockClear();
  persisted = null;

  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-edit-serial_no')).toBeTruthy());
  await act(async () => { fireEvent.changeText(view.getByTestId('native-equipment-edit-serial_no'), 'SN-NEW'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit-save')); });
  await waitFor(() => expect(databaseApi.updateEquipment).toHaveBeenCalledWith(
    'INV-1', expect.objectContaining({ serial_no: 'SN-NEW' }), 'ITINVENT', '421',
  ));

  await waitFor(() => expect(equipmentCatalog.patchNativeEquipmentCatalogItem).toHaveBeenCalledWith(17, 'ITINVENT', updated));
  await waitFor(() => expect(persisted?.equipment?.serial_no).toBe('SN-NEW'));
  const snapshotWrite = (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mock.calls.find(
    ([scope]) => scope === 'database-item-details',
  );
  expect(snapshotWrite?.[1]).toBe(17);
});

it('copies the whole card from the overflow menu', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-menu')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-menu')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-copy-all')); });
  await waitFor(() => expect(Clipboard.setStringAsync).toHaveBeenCalledWith(expect.stringContaining('INV-1')));
  const copied = String((Clipboard.setStringAsync as jest.Mock).mock.calls[0][0]);
  expect(copied).toContain('OptiPlex');
  expect(copied).toContain('Системный блок');
  await waitFor(() => expect(view.getByTestId('native-toast').props.children).toBe('Карточка скопирована'));
});

it('shares the card text and stays quiet when the share sheet is dismissed', async () => {
  const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction', activityType: null });
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-menu')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-menu')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-share')); });
  await waitFor(() => expect(share).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('INV-1') })));

  share.mockRejectedValueOnce(new Error('dismissed'));
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-menu')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-share')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-share')); });
  await waitFor(() => expect(share).toHaveBeenCalledTimes(2));
  expect(view.queryByTestId('native-toast')).toBeNull();
  share.mockRestore();
});

it('hides the edit button and the actions sheet without database.write', async () => {
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  expect(view.queryByTestId('native-equipment-edit')).toBeNull();
  expect(view.queryByTestId('native-equipment-actions-open')).toBeNull();
});

it('hides the delete item in the overflow menu without database.delete_equipment', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-menu')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-menu')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-copy-all')).toBeTruthy());
  expect(view.queryByTestId('native-equipment-delete')).toBeNull();
});

it('refreshes the maintenance summary after recording work from the bottom bar', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  let persisted: { databaseId?: string; equipment?: { description?: string }; workHistory?: Array<{ time_ago_str?: string }> } | null = null;
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(async () => (persisted ? { savedAt: 1, data: persisted } : null));
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockImplementation(async (_scope: unknown, _user: unknown, _key: unknown, data: typeof persisted) => { persisted = data; });
  (databaseApi.getEquipment as jest.Mock)
    .mockResolvedValueOnce(equipment)
    .mockResolvedValue({ ...equipment, description: 'Новое описание' });
  (databaseApi.getEquipmentWorkHistories as jest.Mock)
    .mockResolvedValueOnce({ histories: [{ kind: 'cleaning', count: 2, last_date: '2026-08-20', time_ago_str: '4 дн. назад' }], unavailable: [], failed: [] })
    .mockResolvedValue({ histories: [{ kind: 'cleaning', count: 3, last_date: '2026-09-30', time_ago_str: 'сегодня' }], unavailable: [], failed: [] });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText(/4 дн\. назад/)).toBeTruthy());
  const callsBefore = (databaseApi.getEquipmentWorkHistories as jest.Mock).mock.calls.length;
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-record-work-cleaning')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-record-work-cleaning')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.recordEquipmentWork).toHaveBeenCalledWith(expect.objectContaining({ kind: 'cleaning' })));
  await waitFor(() => expect((databaseApi.getEquipmentWorkHistories as jest.Mock).mock.calls.length).toBeGreaterThan(callsBefore));
  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть операцию')); });
  await waitFor(() => expect(view.getByText(/сегодня/)).toBeTruthy());
  const saved = persisted as { equipment?: { description?: string }; workHistory?: Array<{ time_ago_str?: string }> } | null;
  expect(saved?.equipment?.description).toBe('Новое описание');
  expect(saved?.workHistory?.[0]?.time_ago_str).toBe('сегодня');
});

it('does not reload work history after a transfer from the bottom bar', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText(/4 дн\. назад/)).toBeTruthy());
  const callsBefore = (databaseApi.getEquipmentWorkHistories as jest.Mock).mock.calls.length;
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-actions-open')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-transfer-owner')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-transfer-owner')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-employee')).toBeTruthy());
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'owner',
    expect.objectContaining({ inv_nos: ['INV-1'], new_employee: 'Петров П.П.' }),
    'ITINVENT',
  ));
  await waitFor(() => expect(databaseApi.getEquipment).toHaveBeenCalledTimes(2));
  expect((databaseApi.getEquipmentWorkHistories as jest.Mock).mock.calls.length).toBe(callsBefore);
});

it('does not block an unrelated edit when the stored IP is already invalid', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (databaseApi.getEquipment as jest.Mock).mockResolvedValue({ ...equipment, ip_address: 'DHCP, 10.0.0.7' });
  (databaseApi.listEquipmentStatuses as jest.Mock).mockResolvedValue([{ status_no: 9, status_name: 'На складе' }]);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-edit-pick-status')).toBeTruthy());
  expect(view.queryByText(/IP-адрес: четыре числа/)).toBeNull();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit-pick-status')); });
  await waitFor(() => expect(view.getByTestId('native-equipment-picker-option-9')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-picker-option-9')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-edit-save')); });
  await waitFor(() => expect(databaseApi.updateEquipment).toHaveBeenCalledWith(
    'INV-1',
    expect.objectContaining({ status_no: 9 }),
    'ITINVENT',
    '421',
  ));
});

it('opens the QR scanner once when the database screen is opened with scan=1', async () => {
  params.mockReturnValue({ scan: '1' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  await waitFor(() => expect(router.setParams).toHaveBeenCalledWith({ scan: undefined }));
});

it('does not open the QR scanner from scan=1 without database.read', async () => {
  mockPermissions = [];
  params.mockReturnValue({ scan: '1' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('Нет доступа')).toBeTruthy());
  expect(view.queryByTestId('native-database-qr-camera')).toBeNull();
});

const scanQr = async (view: Awaited<ReturnType<typeof render>>, data: string) => {
  mockQrScanData = data;
  await act(async () => { fireEvent.press(view.getByTestId('native-database-qr-camera')); });
};

it('checks battery restrictions only in photo mode and serializes manual server probes', async () => {
  mockPermissions = ['database.read', 'database.write'];
  let finish!: (ok: boolean) => void;
  mockCheckServer.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  const start = await view.findByTestId('native-scan-photo-mode-start');
  expect(mockBattery).not.toHaveBeenCalled();
  await fireEvent.press(start);
  expect(await view.findByTestId('native-scan-photo-battery')).toBeTruthy();
  expect(view.getByTestId('native-scan-photo-link-text').props.children).toContain('Сервер не ответил');
  const button = () => view.getByTestId('native-scan-photo-check-link');
  await act(async () => { await fireEvent.press(button()); await fireEvent.press(button()); });
  expect(mockCheckServer).toHaveBeenCalledTimes(1);
  expect(button()).toBeDisabled();
  await act(async () => { finish(false); });
  expect(button()).toBeEnabled();
});

it('stops the QR sweep on pause and leaves the camera usable when motion is disabled', async () => {
  const active = jest.spyOn(motion, 'useMotionActive').mockImplementation((enabled = true) => enabled);
  try {
    const scanner = (paused: boolean) => (
      <NativeDatabaseQrScannerModal
        visible tokens={getFluentTokens('dark')} cameraPaused={paused} onClose={jest.fn()} onScanned={jest.fn()}
      />
    );
    const view = await render(scanner(false));
    await fireEvent(view.getByTestId('native-qr-beam-bounds'), 'layout', { nativeEvent: { layout: { height: 185 } } });
    expect(view.getByTestId('native-qr-sweep')).toBeTruthy();
    await view.rerender(scanner(true));
    expect(view.queryByTestId('native-qr-sweep')).toBeNull();
    active.mockReturnValue(false);
    await view.rerender(scanner(false));
    expect(view.getByTestId('native-database-qr-camera')).toBeTruthy();
    expect(view.queryByTestId('native-qr-beam-bounds')).toBeNull();
  } finally {
    active.mockRestore();
  }
});

it('distinguishes a decoded QR from a write-off and clears the highlight on an invalid code', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await scanQr(view, 'INV_NO: INV-1');
  expect(view.getByText('QR распознан')).toBeTruthy();
  expect(view.queryByText('Списано 1 шт.')).toBeNull();
  await scanQr(view, 'INV_NO: -');
  expect(view.queryByText('QR распознан')).toBeNull();
  expect(view.getByText(/QR-код не содержит/)).toBeTruthy();
  expect(databaseApi.consumeConsumableStock).not.toHaveBeenCalled();
  expect(databaseApi.recordEquipmentWork).not.toHaveBeenCalled();
});

it('keeps the smart scanner open after the first QR and opens the card from the scan card', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());

  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());
  expect(view.getByTestId('native-scan-batch-open')).toBeTruthy();
  expect(view.getByTestId('native-scan-batch-more')).toBeTruthy();
  expect(view.getByTestId('native-database-qr-camera')).toBeTruthy();

  await act(async () => { fireEvent.press(view.getByTestId('native-scan-batch-open')); });
  await waitFor(() => expect(router.push).toHaveBeenCalledWith({
    pathname: '/(shell)/database/[invNo]',
    params: { invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' },
  }));
});

it('collects two different QRs and submits both inv_nos through the shared transfer actions', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue({
    ...transferResultWithAct,
    success_count: 2,
    acts: [{ act_id: 'act-9', old_employee: 'Иванов И.И.', new_employee: 'Петров П.П.', equipment_count: 2, file_name: 'act-9.pdf', file_type: 'pdf' }],
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());

  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());
  await scanQr(view, 'https://hubit.zsgp.ru/database?inv_no=INV-2&db_id=ITINVENT');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  expect(view.getByTestId('native-scan-batch-actions').props.accessibilityLabel).toBe('Действия для 2 позиций');

  await act(async () => { fireEvent.press(view.getByTestId('native-scan-batch-actions')); });
  await waitFor(() => expect(view.getByTestId('native-database-scan-batch')).toBeTruthy());
  expect(view.queryByTestId('native-database-qr-camera')).toBeNull();
  expect(view.getByTestId('native-database-scan-batch-row-INV-1')).toBeTruthy();
  expect(view.getByTestId('native-database-scan-batch-row-INV-2')).toBeTruthy();

  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-batch-transfer-owner')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-employee')).toBeTruthy());
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-batch-action-confirm')); });
  await waitFor(() => expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledWith(
    'owner',
    expect.objectContaining({ inv_nos: ['INV-2', 'INV-1'], new_employee: 'Петров П.П.', operation_id: expect.any(String) }),
    'ITINVENT',
  ));
  // Панель и результат остаются видимыми до явного закрытия.
  await waitFor(() => expect(view.getByTestId('native-transfer-act-act-9')).toBeTruthy());
  expect(view.getByTestId('native-transfer-email-send')).toBeTruthy();
  expect(view.getByTestId('native-database-scan-batch')).toBeTruthy();
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(view.queryByTestId('native-database-scan-batch')).toBeNull());
});

it('does not duplicate a repeated QR, highlights it and removes rows via ✕', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });

  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());

  await scanQr(view, 'https://hubit.zsgp.ru/database?inv_no=INV-2&db_id=ITINVENT');
  await waitFor(() => expect(view.getByTestId('native-toast')).toBeTruthy());
  expect(view.getByTestId('native-toast').props.children).toBe('Уже в списке');
  expect(view.getByText('Выбрано: 2')).toBeTruthy();

  await act(async () => { fireEvent.press(view.getByTestId('native-scan-batch-remove-INV-2')); });
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());
});

it('opens the consumable card and resets a one-item batch on a consumable QR (Ш5-7)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue({
    id: 4821, inv_no: 'C-4821', type_name: 'Картридж', model_name: 'HP 12A', qty: 2,
    branch_name: 'Склад', location_name: '', part_no: '', description: '', raw: {},
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());

  await scanQr(view, 'https://hubit.zsgp.ru/database?consumable=4821&db_id=ITINVENT');
  await waitFor(() => expect(databaseApi.getConsumableById).toHaveBeenCalledWith(4821, 'ITINVENT'));
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());
  await waitFor(() => expect(view.getByText('HP 12A')).toBeTruthy());
  expect(view.queryByTestId('native-scan-batch-card')).toBeNull();
});

// ===== Режим пары «расходник ↔ МФУ» в одном сканере =====

const pairConsumable = { id: 4821, inv_no: 'C-4821', type_name: 'Картридж', model_name: 'HP 12A', qty: 2, branch_name: 'Склад', location_name: '', part_no: '', description: '', raw: {} };
const pairMfu = { ...equipment, inv_no: 'INV-9', type_name: 'МФУ', model_name: 'HP LaserJet M404', serial_no: 'SN-M404' };
const pairConsumableQr = 'https://hubit.zsgp.ru/database?consumable=4821&db_id=ITINVENT';

const mockPairApi = () => {
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...pairMfu, inv_no: invNo }));
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue(pairConsumable);
  (databaseApi.recordEquipmentWork as jest.Mock).mockResolvedValue({ qty_new: 1 });
};

it('reserves one pending slot per QR kind without losing the complementary scan', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  let resolveItem!: (item: typeof pairConsumable) => void;
  (databaseApi.getConsumableById as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { resolveItem = resolve; }));
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, pairConsumableQr);
  await scanQr(view, pairConsumableQr.replace('4821', '4822'));
  expect(databaseApi.getConsumableById).toHaveBeenCalledTimes(1);
  await scanQr(view, 'INV_NO: INV-9');
  expect(await view.findByText(/HP LaserJet M404.*INV-9/)).toBeTruthy();
  await act(async () => { resolveItem(pairConsumable); });
  expect(await view.findByTestId('native-consumable-scan-consume')).toBeTruthy();
  expect(view.queryByTestId('native-pair-panel')).toBeNull();
});

it('ignores a delayed scan from a cancelled pair even if another pair has started', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  let resolveItem!: (item: typeof pairConsumable) => void;
  (databaseApi.getConsumableById as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { resolveItem = resolve; }));
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, pairConsumableQr);
  await fireEvent.press(view.getByTestId('native-pair-cancel'));
  await fireEvent.press(view.getByTestId('native-pair-mode-start'));
  await act(async () => { resolveItem(pairConsumable); });
  expect(view.getByText('Сканируйте QR расходника')).toBeTruthy();
  expect(view.queryByText('HP 12A')).toBeNull();
});

it('completes a consumable→MFU pair inside one scanner session', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-pair-mode-start')); });
  await waitFor(() => expect(view.getByTestId('native-pair-panel')).toBeTruthy());
  expect(view.getByText('Сканируйте QR расходника')).toBeTruthy();
  expect(view.getByText('Сканируйте QR МФУ')).toBeTruthy();

  await scanQr(view, pairConsumableQr);
  await waitFor(() => expect(databaseApi.getConsumableById).toHaveBeenCalledWith(4821, 'ITINVENT'));
  // Сканер остаётся открыт, слот расходника заполнен.
  expect(view.getByTestId('native-database-qr-camera')).toBeTruthy();
  await waitFor(() => expect(view.getByText('HP 12A')).toBeTruthy());

  await scanQr(view, 'INV_NO: INV-9');
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());
  await waitFor(() => expect(view.getByText('HP LaserJet M404')).toBeTruthy());
  expect(view.queryByTestId('native-pair-panel')).toBeNull();

  await act(async () => { fireEvent.press(view.getByTestId('native-consumable-scan-consume')); });
  await waitFor(() => expect(databaseApi.recordEquipmentWork).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'cartridge',
    databaseId: 'ITINVENT',
    equipment: expect.objectContaining({ inv_no: 'INV-9' }),
    consumable: expect.objectContaining({ id: 4821 }),
  })));
});

it.each(['Отмена', 'Закрыть карточку расходника'])('dismisses the scanned pair via %s without writing stock', async label => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, pairConsumableQr);
  await scanQr(view, 'INV_NO: INV-9');
  await fireEvent.press(await view.findByRole('button', { name: label }));
  expect(view.queryByTestId('native-consumable-scan-consume')).toBeNull();
  expect(databaseApi.recordEquipmentWork).not.toHaveBeenCalled();
  expect(databaseApi.consumeConsumableStock).not.toHaveBeenCalled();
  await fireEvent.press(view.getByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  expect(view.getByText('Сканируйте QR расходника')).toBeTruthy();
  expect(view.getByText('Сканируйте QR МФУ')).toBeTruthy();
});

it('waits for one confirmed QR write-off before closing and shows the actual remaining stock', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  let finish!: (value: { qty_new: number }) => void;
  (databaseApi.recordEquipmentWork as jest.Mock).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, pairConsumableQr);
  await scanQr(view, 'INV_NO: INV-9');
  const submit = await view.findByTestId('native-consumable-scan-consume');
  expect(databaseApi.recordEquipmentWork).not.toHaveBeenCalled();
  await fireEvent.press(submit);
  await fireEvent.press(submit);
  expect(databaseApi.recordEquipmentWork).toHaveBeenCalledTimes(1);
  expect(view.getByText('Списываем…')).toBeTruthy();
  expect(view.getByRole('button', { name: 'Отмена' })).toBeDisabled();
  expect(view.queryByText('Списано 1 шт.')).toBeNull();
  expect(view.queryByTestId('native-write-off-success')).toBeNull();
  await act(async () => { finish({ qty_new: 0 }); });
  expect(view.getByTestId('native-write-off-success')).toBeTruthy();
  expect(view.queryByTestId('native-consumable-scan-consume')).toBeNull();
  expect(view.getByText('Списано 1 шт.')).toBeTruthy();
  expect(view.getByText('Остаток 0 шт.')).toBeTruthy();
  expect(view.getByText(/HP 12A.*HP LaserJet M404.*INV-9/)).toBeTruthy();
  await fireEvent.press(view.getByLabelText('Скрыть результат списания'));
  expect(view.queryByText('Списано 1 шт.')).toBeNull();
});

it('completes an MFU→consumable pair in the reversed order', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-pair-mode-start')); });
  await waitFor(() => expect(view.getByTestId('native-pair-panel')).toBeTruthy());

  await scanQr(view, 'INV_NO: INV-9');
  await waitFor(() => expect(databaseApi.getEquipment).toHaveBeenCalledWith('INV-9', 'ITINVENT'));
  expect(view.getByTestId('native-database-qr-camera')).toBeTruthy();
  await waitFor(() => expect(view.getByText(/HP LaserJet M404/)).toBeTruthy());

  await scanQr(view, pairConsumableQr);
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());
  await waitFor(() => expect(view.getByText('HP 12A')).toBeTruthy());
  expect(view.getByText('HP LaserJet M404')).toBeTruthy();
});

it.each(['Drum Cartridge', 'Расходник'])('requires a printer for a drum QR outside pair mode (%s)', async type_name => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const drum = { ...pairConsumable, type_name, model_name: '013R00688' };
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue(drum);
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await scanQr(view, pairConsumableQr);
  const submit = await view.findByTestId('native-consumable-scan-consume');
  expect(view.getByText('Фотобарабан')).toBeTruthy();
  expect(submit).toBeDisabled();
  await fireEvent.press(view.getByTestId('native-scan-mfu-qr'));
  mockQrScanData = 'INV_NO: INV-9';
  await fireEvent.press(await view.findByTestId('native-database-qr-camera', { includeHiddenElements: true }));
  await view.findByText(pairMfu.model_name);
  await fireEvent.press(await view.findByTestId('native-consumable-scan-consume'));
  expect(databaseApi.recordEquipmentWork).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'component', componentType: 'photoconductor', consumable: drum,
  }));
  expect(databaseApi.consumeConsumableStock).not.toHaveBeenCalled();
});

it('keeps a confirmed write-off separate from a missing balance and reads only the scanned database', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const paper = { ...pairConsumable, type_name: 'Бумага', model_name: 'A4' };
  let release!: (item: typeof paper) => void;
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValueOnce(paper)
    .mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  (databaseApi.consumeConsumableStock as jest.Mock).mockResolvedValueOnce({});
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await scanQr(view, pairConsumableQr.replace('ITINVENT', 'MSK-ITINVENT'));
  expect(await view.findByText(/MSK-ITINVENT/)).toBeTruthy();
  await fireEvent.press(view.getByTestId('native-consumable-scan-consume'));
  expect(await view.findByText('Списано 1 шт.')).toBeTruthy();
  expect(view.queryByTestId('native-consumable-scan-consume')).toBeNull();
  expect(view.getByText('Уточняем остаток…')).toBeTruthy();
  expect(view.getByText(/MSK-ITINVENT/)).toBeTruthy();
  expect(databaseApi.getConsumableById).toHaveBeenLastCalledWith(4821, 'MSK-ITINVENT');
  await act(async () => { release({ ...paper, qty: 7 }); });
  expect(await view.findByText('Остаток 7 шт.')).toBeTruthy();
  expect(databaseApi.consumeConsumableStock).toHaveBeenCalledTimes(1);
});

it('updates the inventory after the receipt is dismissed during a balance lookup', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ mode: 'consumables' });
  const paper = { ...pairConsumable, id: 11, inv_no: 'C-11', type_name: 'Бумага', model_name: 'A4', qty: 3 };
  (databaseApi.listConsumables as jest.Mock).mockResolvedValue({ consumables: [paper], total: 1, truncated: false });
  let release!: (item: typeof paper) => void;
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValueOnce(paper)
    .mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  (databaseApi.consumeConsumableStock as jest.Mock).mockResolvedValueOnce({});
  const view = await render(<NativeDatabaseScreen />);
  await view.findByText('3 шт.');
  await fireEvent.press(view.getByTestId('native-database-scan-qr'));
  await scanQr(view, pairConsumableQr.replace('4821', '11'));
  await fireEvent.press(await view.findByTestId('native-consumable-scan-consume'));
  await fireEvent.press(await view.findByLabelText('Скрыть результат списания'));
  await act(async () => { release({ ...paper, qty: 1 }); });
  expect(await view.findByText('1 шт.')).toBeTruthy();
  expect(view.queryByText('Списано 1 шт.')).toBeNull();
  expect(databaseApi.consumeConsumableStock).toHaveBeenCalledTimes(1);
});

it('keeps stock-only consumption available for an ordinary supply outside pair mode', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const paper = { ...pairConsumable, type_name: 'Бумага', model_name: 'A4' };
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue(paper);
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await scanQr(view, pairConsumableQr);
  await fireEvent.press(await view.findByTestId('native-consumable-scan-consume'));
  expect(databaseApi.consumeConsumableStock).toHaveBeenCalledWith(paper, 1, 'ITINVENT', expect.objectContaining({ operationId: expect.any(String) }));
  expect(databaseApi.recordEquipmentWork).not.toHaveBeenCalled();
  expect(view.queryByTestId('native-consumable-scan-consume')).toBeNull();
  expect(await view.findByText('Списано 1 шт.')).toBeTruthy();
  expect(view.getByText('Остаток 2 шт.')).toBeTruthy();
});

it.each([
  ['Ролик подачи бумаги', 'QA-R42', 'printer_consumable'],
  ['Расходник', 'Fuser Kit', 'fuser'],
  ['Тонер', 'Waste Toner Container', 'waste_toner'],
  ['Расходник', 'Transfer Belt', 'transfer_belt'],
  ['Драм-картридж', 'DR-100', 'photoconductor'],
  ['Комплект обслуживания', '', 'printer_consumable'],
])('pairs any supply with a printer and waits for confirmation (%s %s)', async (type_name, model_name, expectedType) => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const item = { ...pairConsumable, type_name, model_name, part_no: 'PART-42' };
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue(item);
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, pairConsumableQr);
  await scanQr(view, 'INV_NO: INV-9');
  const submit = await view.findByTestId('native-consumable-scan-consume');
  expect(databaseApi.recordEquipmentWork).not.toHaveBeenCalled();
  expect(submit).toBeEnabled();
  await fireEvent.press(submit);
  expect(databaseApi.recordEquipmentWork).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'component', componentType: expectedType, componentModel: model_name || item.part_no,
    equipment: expect.objectContaining({ inv_no: 'INV-9' }), consumable: item,
    ...(expectedType === 'printer_consumable' ? { componentName: type_name } : {}),
  }));
  expect(databaseApi.consumeConsumableStock).not.toHaveBeenCalled();
});

it('hides stale printer matches and retries a failed search without losing the consumable', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await scanQr(view, pairConsumableQr);
  const input = await view.findByLabelText('Поиск МФУ');
  const search = databaseApi.searchEquipment as jest.Mock;
  let resolveLate!: (page: { equipment: typeof pairMfu[] }) => void;
  const late = new Promise(resolve => { resolveLate = resolve; });
  const lastMfu = { ...pairMfu, inv_no: 'INV-11', model_name: 'HP LaserJet M405' };
  search.mockResolvedValueOnce({ equipment: [pairMfu] })
    .mockReturnValueOnce(late)
    .mockRejectedValueOnce(new Error('Сеть недоступна'))
    .mockResolvedValueOnce({ equipment: [lastMfu] });
  await fireEvent.changeText(input, 'INV-9');
  await view.findByText(pairMfu.model_name);
  await fireEvent.changeText(input, 'INV-10');
  expect(view.queryByText(pairMfu.model_name)).toBeNull();
  await waitFor(() => expect(search).toHaveBeenCalledWith('INV-10', 1, expect.any(Number), 'ITINVENT'));
  await fireEvent.changeText(input, 'INV-11');
  const retry = await view.findByLabelText('Повторить поиск МФУ');
  expect(view.queryByText(/МФУ не найдены/)).toBeNull();
  await fireEvent.press(retry);
  await view.findByText(lastMfu.model_name);
  await act(async () => { resolveLate({ equipment: [pairMfu] }); });
  expect(view.queryByText(pairMfu.model_name)).toBeNull();
  await fireEvent.press(view.getByText(lastMfu.model_name));
  expect(databaseApi.recordEquipmentWork).not.toHaveBeenCalled();
  await fireEvent.press(view.getByTestId('native-consumable-scan-consume'));
  expect(databaseApi.recordEquipmentWork).toHaveBeenCalledWith(expect.objectContaining({
    equipment: lastMfu, consumable: pairConsumable,
  }));
});

it('skips inventory suggestions when the printer QR already completed the pair', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  (databaseApi.listCompatiblePrinterModels as jest.Mock).mockResolvedValue(['LaserJet', 'WorkCentre']);
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, pairConsumableQr);
  await scanQr(view, 'INV_NO: INV-9');
  await view.findByText('LaserJet, WorkCentre');
  expect(databaseApi.searchEquipment).not.toHaveBeenCalled();
  await fireEvent.press(view.getByLabelText('Выбрать другую МФУ'));
  await waitFor(() => expect(databaseApi.searchEquipment).toHaveBeenCalledTimes(2));
});

it('starts a new stock write-off after closing and rescanning an item with a lost response', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const paper = { ...pairConsumable, type_name: 'Бумага', model_name: 'A4' };
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue(paper);
  const consume = databaseApi.consumeConsumableStock as jest.Mock;
  consume.mockRejectedValueOnce(new Error('Нет ответа'));
  const view = await render(<NativeDatabaseScreen />);
  const scanAndConsume = async () => {
    await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
    await scanQr(view, pairConsumableQr);
    await fireEvent.press(await view.findByTestId('native-consumable-scan-consume'));
  };
  await scanAndConsume();
  await fireEvent.press(await view.findByText('Закрыть'));
  await scanAndConsume();
  expect(consume).toHaveBeenCalledTimes(2);
  expect(consume.mock.calls[1][3].operationId).not.toBe(consume.mock.calls[0][3].operationId);
});

it.each([
  ['local validation', new databaseApi.EquipmentWorkValidationError('В карточке не указан серийный номер')],
  ['server rejection before deduction', {
    isAxiosError: true,
    response: { status: 400, headers: { 'x-consumable-outcome': 'rejected' } },
  }],
])('allows correcting a printer selection after %s', async (_, failure) => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  (databaseApi.recordEquipmentWork as jest.Mock).mockRejectedValueOnce(failure);
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, pairConsumableQr);
  await scanQr(view, 'INV_NO: INV-9');
  await fireEvent.press(await view.findByTestId('native-consumable-scan-consume'));
  expect(view.getByLabelText('Изменить тип расходника')).toBeEnabled();
  await fireEvent.press(view.getByLabelText('Выбрать другую МФУ'));
  expect(view.getByLabelText('Поиск МФУ')).toBeEnabled();
});

it.each([
  ['lost response', new Error('Нет ответа')],
  ['HTTP 400 during history write', { isAxiosError: true, response: { status: 400 } }],
])('retries the same paired write-off after a deduction and %s', async (_, failure) => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const item = { ...pairConsumable, qty: 3 };
  (databaseApi.getConsumableById as jest.Mock)
    .mockResolvedValueOnce(item)
    .mockResolvedValueOnce({ ...item, qty: 2 });
  const recordWork = databaseApi.recordEquipmentWork as jest.Mock;
  recordWork.mockRejectedValueOnce(failure).mockResolvedValueOnce({ qty_new: 2 });
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, pairConsumableQr);
  await scanQr(view, 'INV_NO: INV-9');
  await fireEvent.press(await view.findByTestId('native-consumable-scan-consume'));
  await view.findByText('2 шт.');
  expect(view.queryByText('Списано 1 шт.')).toBeNull();
  expect(view.getByLabelText('Изменить тип расходника')).toBeDisabled();
  expect(view.getByLabelText('Выбрать другую МФУ')).toBeDisabled();
  await fireEvent.press(view.getByTestId('native-consumable-scan-consume'));
  await waitFor(() => expect(recordWork).toHaveBeenCalledTimes(2));
  expect(recordWork.mock.calls[1][0].operationId).toBe(recordWork.mock.calls[0][0].operationId);
  expect(await view.findByText('Остаток 2 шт.')).toBeTruthy();
  expect(view.queryByTestId('native-consumable-scan-consume')).toBeNull();
  await fireEvent.press(view.getByTestId('native-database-scan-qr'));
  expect(view.queryByText('Списано 1 шт.')).toBeNull();
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, pairConsumableQr);
  await scanQr(view, 'INV_NO: INV-9');
  await fireEvent.press(await view.findByTestId('native-consumable-scan-consume'));
  await waitFor(() => expect(recordWork).toHaveBeenCalledTimes(3));
  expect(recordWork.mock.calls[2][0].operationId).not.toBe(recordWork.mock.calls[0][0].operationId);
});

it('allows correcting a numeric catalog item to a cartridge after scanning the printer first', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const item = { ...pairConsumable, type_name: 'Расходник', model_name: '012345' };
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue(item);
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  await scanQr(view, 'INV_NO: INV-9');
  await scanQr(view, pairConsumableQr);
  await fireEvent.press(await view.findByLabelText('Изменить тип расходника'));
  await fireEvent.press(view.getByText('Картридж'));
  expect(databaseApi.recordEquipmentWork).not.toHaveBeenCalled();
  await fireEvent.press(view.getByTestId('native-consumable-scan-consume'));
  expect(databaseApi.recordEquipmentWork).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'cartridge', consumable: item, equipment: expect.objectContaining({ inv_no: 'INV-9' }),
  }));
});

it.each(['printer-first', 'drum-first', 'manual'])('records a scanned drum as a component only after selection and confirmation (%s)', async order => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const drum = { ...pairConsumable, type_name: order === 'manual' ? 'Drum Cartridge' : 'Расходник', model_name: '013R00688' };
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue(drum);
  const view = await render(<NativeDatabaseScreen />);
  await fireEvent.press(await view.findByTestId('native-database-scan-qr'));
  await fireEvent.press(await view.findByTestId('native-pair-mode-start'));
  if (order === 'printer-first') await scanQr(view, 'INV_NO: INV-9');
  await scanQr(view, pairConsumableQr);
  if (order === 'drum-first') await scanQr(view, 'INV_NO: INV-9');
  if (order === 'manual') {
    await fireEvent.press(await view.findByText('Выбрать МФУ вручную'));
    (databaseApi.searchEquipment as jest.Mock).mockResolvedValue({ equipment: [pairMfu] });
    await fireEvent.changeText(view.getByLabelText('Поиск МФУ'), 'INV-9');
    await fireEvent.press(await view.findByText(pairMfu.model_name));
  }
  const submit = await view.findByTestId('native-consumable-scan-consume');
  expect(view.getByText('Фотобарабан')).toBeTruthy();
  expect(submit).toBeEnabled();
  expect(databaseApi.recordEquipmentWork).not.toHaveBeenCalled();
  await fireEvent.press(submit);
  expect(databaseApi.recordEquipmentWork).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'component',
    componentType: 'photoconductor',
    componentName: 'Фотобарабан',
    databaseId: 'ITINVENT',
    equipment: expect.objectContaining({ inv_no: 'INV-9' }),
    consumable: expect.objectContaining({ model_name: '013R00688' }),
  }));
  expect(databaseApi.consumeConsumableStock).not.toHaveBeenCalled();
});

it('rejects a non-printer QR in the MFU slot and keeps pair mode', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  (databaseApi.getEquipment as jest.Mock).mockResolvedValue(equipment);
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-pair-mode-start')); });

  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(view.getByTestId('native-toast').props.children).toContain('не МФУ/принтер'));
  expect(view.getByTestId('native-database-qr-camera')).toBeTruthy();
  expect(view.getByTestId('native-pair-panel')).toBeTruthy();
});

it('scans the MFU QR from the open consumable card', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, pairConsumableQr);
  await waitFor(() => expect(view.getByText('HP 12A')).toBeTruthy());

  await act(async () => { fireEvent.press(view.getByTestId('native-scan-mfu-qr')); });
  // Пока открыты обе RN-Modal (карточка + сканер), их поддеревья считаются
  // скрытыми для запросов — поэтому нужен includeHiddenElements.
  const hidden = { includeHiddenElements: true } as const;
  await waitFor(() => expect(screen.getByTestId('native-pair-panel', hidden)).toBeTruthy());
  mockQrScanData = 'INV_NO: INV-9';
  await act(async () => { fireEvent.press(screen.getByTestId('native-database-qr-camera', hidden)); });
  await waitFor(() => expect(screen.queryByTestId('native-database-qr-camera', hidden)).toBeNull());
  // Карточка осталась открыта, МФУ подставлена — «Списать 1» активна.
  await waitFor(() => expect(screen.getByText('HP LaserJet M404', hidden)).toBeTruthy());
  await act(async () => { fireEvent.press(screen.getByTestId('native-consumable-scan-consume', hidden)); });
  await waitFor(() => expect(databaseApi.recordEquipmentWork).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'cartridge',
    equipment: expect.objectContaining({ inv_no: 'INV-9' }),
  })));
});

it('starts the pair scanner from the MFU card menu and via the pairMfu deep link', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockResolvedValue(pairMfu);
  params.mockReturnValue({ invNo: 'INV-9', databaseId: 'ITINVENT' });
  const detail = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(detail.getByTestId('native-equipment-menu')).toBeTruthy());
  await act(async () => { fireEvent.press(detail.getByTestId('native-equipment-menu')); });
  await act(async () => { fireEvent.press(detail.getByTestId('native-equipment-consume-consumable')); });
  expect(router.push).toHaveBeenCalledWith(expect.objectContaining({
    pathname: '/(shell)/database',
    params: expect.objectContaining({ pairMfu: 'INV-9', databaseId: 'ITINVENT' }),
  }));

  // Дип-линк открывает сканер в режиме пары с уже выбранной МФУ.
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue(pairConsumable);
  params.mockReturnValue({ pairMfu: 'INV-9', databaseId: 'ITINVENT' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  await waitFor(() => expect(view.getByTestId('native-pair-panel')).toBeTruthy());
  await waitFor(() => expect(view.getByText(/HP LaserJet M404/)).toBeTruthy());
  await scanQr(view, pairConsumableQr);
  await waitFor(() => expect(view.getByText('HP 12A')).toBeTruthy());
});

it('exits pair mode on cancel and returns to normal batch scanning', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-pair-mode-start')); });
  await waitFor(() => expect(view.getByTestId('native-pair-panel')).toBeTruthy());

  // Первый слот заполнен — «передумал» сбрасывает пару, сканер остаётся открыт.
  await scanQr(view, pairConsumableQr);
  await waitFor(() => expect(view.getByText('HP 12A')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-pair-cancel')); });
  expect(view.queryByTestId('native-pair-panel')).toBeNull();
  expect(view.getByTestId('native-database-qr-camera')).toBeTruthy();
  expect(view.getByTestId('native-pair-mode-start')).toBeTruthy();

  // Дальше скан работает как обычно — оборудование уходит в batch-список.
  await scanQr(view, 'INV_NO: INV-9');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());
  expect(view.queryByTestId('native-pair-panel')).toBeNull();
  expect(databaseApi.getConsumableById).toHaveBeenCalledTimes(1);
});

it('resets an unfinished pair when the scanner is closed and reopened', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockPairApi();
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-pair-mode-start')); });
  await scanQr(view, pairConsumableQr);
  await waitFor(() => expect(view.getByText('HP 12A')).toBeTruthy());

  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть сканер QR-кода')); });
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());

  // Повторное открытие — обычный режим, «хвоста» прошлой пары нет.
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  expect(view.queryByTestId('native-pair-panel')).toBeNull();
  expect(view.getByTestId('native-pair-mode-start')).toBeTruthy();
});

it('asks «Открыть расходник?» over a 2+ item batch; «Отмена» keeps the list (Ш5-7)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  (databaseApi.getConsumableById as jest.Mock).mockResolvedValue({
    id: 4821, inv_no: 'C-4821', type_name: 'Картридж', model_name: 'HP 12A', qty: 2,
    branch_name: 'Склад', location_name: '', part_no: '', description: '', raw: {},
  });
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());

  await scanQr(view, 'https://hubit.zsgp.ru/database?consumable=4821&db_id=ITINVENT');
  expect(alertSpy).toHaveBeenCalledWith(
    'Список из 2 позиций сбросится. Открыть расходник?',
    undefined,
    expect.arrayContaining([
      expect.objectContaining({ text: 'Отмена' }),
      expect.objectContaining({ text: 'Открыть' }),
    ]),
    expect.objectContaining({ onDismiss: expect.any(Function) }),
  );
  // Пока вопрос висит — сканер и список на месте, карточка не открыта.
  expect(view.getByTestId('native-database-qr-camera')).toBeTruthy();
  expect(view.getByText('Выбрано: 2')).toBeTruthy();
  expect(databaseApi.getConsumableById).not.toHaveBeenCalled();

  const buttons = alertSpy.mock.calls.at(-1)?.[2] as Array<{ text: string; onPress?: () => void }>;
  await act(async () => { buttons.find((button) => button.text === 'Открыть')?.onPress?.(); });
  await waitFor(() => expect(databaseApi.getConsumableById).toHaveBeenCalledWith(4821, 'ITINVENT'));
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());
  expect(view.queryByText('Выбрано: 2')).toBeNull();
  alertSpy.mockRestore();
});

it('ignores repeated consumable scans while «Открыть расходник?» is open (Ш5-11)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());

  // Карточка расходника остаётся в кадре — повторный скан не должен плодить Alert.
  await scanQr(view, 'https://hubit.zsgp.ru/database?consumable=4821&db_id=ITINVENT');
  await scanQr(view, 'https://hubit.zsgp.ru/database?consumable=4822&db_id=ITINVENT');
  expect(alertSpy).toHaveBeenCalledTimes(1);
  expect(databaseApi.getConsumableById).not.toHaveBeenCalled();
  expect(view.getByText('Выбрано: 2')).toBeTruthy();

  // «Отмена» сбрасывает блокировку — следующий скан снова задаёт вопрос.
  const buttons = alertSpy.mock.calls.at(-1)?.[2] as Array<{ text: string; onPress?: () => void }>;
  await act(async () => { buttons.find((button) => button.text === 'Отмена')?.onPress?.(); });
  await scanQr(view, 'https://hubit.zsgp.ru/database?consumable=4823&db_id=ITINVENT');
  expect(alertSpy).toHaveBeenCalledTimes(2);
  alertSpy.mockRestore();
});

it('still rejects equipment from a foreign database while the batch list is non-empty', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());

  await scanQr(view, 'https://hubit.zsgp.ru/database?inv_no=INV-9&db_id=OBJ-ITINVENT');
  await waitFor(() => expect(view.getByTestId('native-toast')).toBeTruthy());
  expect(view.getByTestId('native-toast').props.children).toBe('Другая база: OBJ-ITINVENT. Список собирается по одной базе');
  expect(databaseApi.getEquipment).not.toHaveBeenCalledWith('INV-9', 'OBJ-ITINVENT');
});

it('marks unresolved scans as Не найдено and keeps them out of Действия', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => (
    invNo === 'INV-404'
      ? Promise.reject({ response: { status: 404 }, isAxiosError: true })
      : Promise.resolve({ ...equipment, inv_no: invNo })
  ));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });

  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-404');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  expect(view.getByText('Не найдено')).toBeTruthy();
  expect(view.getByTestId('native-scan-batch-actions').props.accessibilityLabel).toBe('Действия для 1 позиций');
});

it('enforces the 100 item limit with a toast', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });

  for (let index = 0; index < 100; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await scanQr(view, `INV_NO: LIM-${index}`);
  }
  await waitFor(() => expect(view.getByText('Выбрано: 100')).toBeTruthy());

  await scanQr(view, 'INV_NO: LIM-over');
  await waitFor(() => expect(view.getByTestId('native-toast')).toBeTruthy());
  expect(view.getByTestId('native-toast').props.children).toBe('Не больше 100 за раз');
}, 60_000);

it('adds offline rows from snapshots and disables Действия without network', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockOfflineMode = true;
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      signature: '', databaseId: 'ITINVENT', mode: 'equipment', query: '',
      equipment: [equipment, { ...equipment, inv_no: 'INV-2' }], consumables: [], acts: [], total: 2, page: 1, pages: 1,
    },
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });

  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
  expect(view.getByText('Нужна сеть')).toBeTruthy();
  expect(view.getByTestId('native-scan-batch-actions').props.accessibilityState?.disabled).toBe(true);
});

it('prefers a fresher detail snapshot over catalog data for an offline scan', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockOfflineMode = true;
  const staleItem = { ...equipment, employee_name: 'Старый Владелец' };
  const freshItem = { ...equipment, employee_name: 'Новый Владелец' };
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      signature: '', databaseId: 'ITINVENT', mode: 'equipment', query: '',
      equipment: [staleItem], consumables: [], acts: [], total: 1, page: 1, pages: 1,
    },
  });
  (equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: { databaseId: 'ITINVENT', equipment: [staleItem], total: 1 },
  });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (
      key === 'ITINVENT:INV-1'
        ? {
          savedAt: 3,
          data: {
            databaseId: 'ITINVENT', equipment: freshItem,
            acts: [], history: [], workHistory: [], unavailableWorkKinds: [], loadedTabs: [],
          },
        }
        : null
    ),
  );

  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(
    within(view.getByTestId('native-scan-batch-card')).getByText(/Новый Владелец/),
  ).toBeTruthy());
  expect(within(view.getByTestId('native-scan-batch-card')).queryByText(/Старый Владелец/)).toBeNull();
  expect(equipmentCatalog.findNativeEquipmentCatalogItem).not.toHaveBeenCalled();
});

it('resolves an offline scan through the catalog index when no detail snapshot exists', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockOfflineMode = true;
  const catalogOnlyItem = { ...equipment, inv_no: 'INV-9', employee_name: 'Каталог Владелец' };
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock)
    .mockResolvedValueOnce({
      savedAt: 1,
      data: { databaseId: 'ITINVENT', equipment: [equipment], total: 1 },
    })
    .mockResolvedValue({
      savedAt: 1,
      data: { databaseId: 'ITINVENT', equipment: [equipment, catalogOnlyItem], total: 2 },
    });

  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-9');
  await waitFor(() => expect(view.getByText(/Каталог Владелец/)).toBeTruthy());
  expect(equipmentCatalog.findNativeEquipmentCatalogItem).toHaveBeenCalledWith(
    17, 'ITINVENT', 'INV-9',
  );
});

it('offline photo scan resolves a filtered page hit without id and enables the shutter without network', async () => {
  mockOfflineMode = true;
  mockPermissions = ['database.read', 'database.write'];
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  // Отфильтрованная страница выдачи: строка без id — основная масса офлайн-кэша.
  const querySignature = JSON.stringify({ databaseId: 'ITINVENT', mode: 'equipment', query: 'INV-9' });
  (snapshotCache.readNativeCollectionSnapshots as jest.Mock).mockResolvedValue([{
    key: querySignature,
    savedAt: 1,
    data: {
      signature: querySignature,
      databaseId: 'ITINVENT',
      mode: 'equipment',
      query: 'INV-9',
      equipment: [{ ...equipment, id: null, inv_no: 'INV-9' }],
    },
  }]);

  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  const start = await view.findByTestId('native-scan-photo-mode-start');
  await act(async () => { fireEvent.press(start); });

  await scanQr(view, 'INV_NO: INV-9');
  // Цель из офлайн-кэша без id выбрана: затвор доступен, сервер не спрашивали.
  await waitFor(() => expect(view.getByText(/Инв\. № INV-9/)).toBeTruthy());
  const shutter = view.getByTestId('native-scan-photo-shutter');
  expect(shutter.props.accessibilityState?.disabled).toBe(false);
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();

  // Другой неизвестный QR снимает цель: затвор снова недоступен.
  await scanQr(view, 'INV_NO: UNKNOWN-77');
  await waitFor(() => expect(
    view.getByTestId('native-scan-photo-shutter').props.accessibilityState?.disabled,
  ).toBe(true));
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
});

it('offline detail photos tab allows captures for a cached id-less card of a writer', async () => {
  mockOfflineMode = true;
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-9', databaseId: 'ITINVENT', tab: 'photos' });
  const cachedItem = { ...equipment, id: null, inv_no: 'INV-9' };
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (
      key === 'ITINVENT:INV-9' ? {
        savedAt: 1,
        data: {
          databaseId: 'ITINVENT',
          equipment: cachedItem,
          acts: [], history: [], workHistory: [], unavailableWorkKinds: [], loadedTabs: [],
        },
      } : null
    ),
  );

  const detail = await render(<NativeEquipmentDetailScreen />);
  // Карточка без id из кэша: снимать можно, серверный список не запрашивается.
  await waitFor(() => expect(detail.getByTestId('native-equipment-photos-add')).toBeTruthy());
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
});

it('keeps the legacy single-scan behavior without database.write', async () => {
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(router.push).toHaveBeenCalledWith({
    pathname: '/(shell)/database/[invNo]',
    params: { invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' },
  }));
  expect(view.queryByTestId('native-scan-batch-card')).toBeNull();
  expect(view.queryByTestId('native-database-scan-batch')).toBeNull();
  // Без права записи режим быстрых фото недоступен вовсе.
  expect(view.queryByTestId('native-scan-photo-mode-start')).toBeNull();
});

it('keeps only retry_inv_nos after a partial batch transfer error', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue({
    success_count: 1,
    failed_count: 1,
    failed: [{ inv_no: 'INV-1', error: 'Ошибка сервера' }],
    retry_inv_nos: ['INV-1'],
    acts: [],
    job_status: 'done',
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-scan-batch-actions')); });
  await waitFor(() => expect(view.getByTestId('native-database-scan-batch')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-batch-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-batch-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(view.queryByTestId('native-database-scan-batch-row-INV-2')).toBeNull());
  expect(view.getByTestId('native-database-scan-batch-row-INV-1')).toBeTruthy();
});

it('does not restore a saved batch after the screen remounts (Ш5-8)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (
      key === 'scan-batch:ITINVENT'
        ? { savedAt: 1, data: { items: [{ invNo: 'INV-7', databaseId: 'ITINVENT', equipment, status: 'ready' }] } }
        : null
    ),
  );
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  expect(view.queryByTestId('native-database-scan-batch-open')).toBeNull();
  expect(view.queryByText(/INV-7/)).toBeNull();

  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  expect(view.queryByTestId('native-scan-batch-card')).toBeNull();

  await scanQr(view, 'INV_NO: INV-9');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());
  expect(view.getByText(/Инв\. № INV-9/)).toBeTruthy();
  expect(view.queryByText(/INV-7/)).toBeNull();
});

it('closes the scanner with one item without asking and resets the list (Ш5-8)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());

  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть сканер QR-кода')); });
  expect(alertSpy).not.toHaveBeenCalled();
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());
  expect(view.queryByText('Выбрано: 1')).toBeNull();

  // Повторное открытие — пустой список, новый QR становится первой позицией.
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  expect(view.queryByTestId('native-scan-batch-card')).toBeNull();
  await scanQr(view, 'INV_NO: INV-5');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());
  expect(view.getByText(/Инв\. № INV-5/)).toBeTruthy();
  expect(view.queryByText(/INV-1/)).toBeNull();
  alertSpy.mockRestore();
});

it('ignores a late scan resolution after the scanner was closed and reopened', async () => {
  mockPermissions = ['database.read', 'database.write'];
  let release: (value: typeof equipment | null) => void = () => undefined;
  (databaseApi.getEquipment as jest.Mock).mockImplementation(
    () => new Promise((done) => { release = done; }),
  );
  const hapticsSpy = jest.spyOn(Haptics, 'selectionAsync').mockResolvedValue(undefined);
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(databaseApi.getEquipment).toHaveBeenCalledWith('INV-1', 'ITINVENT'));

  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть сканер QR-кода')); });
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());

  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());

  await act(async () => { release({ ...equipment, inv_no: 'INV-1' }); });
  expect(view.queryByTestId('native-scan-batch-card')).toBeNull();
  expect(view.queryByTestId('native-toast')).toBeNull();
  expect(hapticsSpy).not.toHaveBeenCalled();
  hapticsSpy.mockRestore();
});

it('asks before closing the scanner with 2+ items and «Закрыть» resets the list (Ш5-8)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());

  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть сканер QR-кода')); });
  expect(alertSpy).toHaveBeenCalledWith(
    'Список из 2 позиций сбросится. Закрыть?',
    undefined,
    expect.arrayContaining([
      expect.objectContaining({ text: 'Отмена' }),
      expect.objectContaining({ text: 'Закрыть' }),
    ]),
  );
  // Пока вопрос висит — сканер и список на месте.
  expect(view.getByTestId('native-database-qr-camera')).toBeTruthy();
  expect(view.getByText('Выбрано: 2')).toBeTruthy();

  const buttons = alertSpy.mock.calls.at(-1)?.[2] as Array<{ text: string; onPress?: () => void }>;
  await act(async () => { buttons.find((button) => button.text === 'Закрыть')?.onPress?.(); });
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());
  expect(view.queryByText('Выбрано: 2')).toBeNull();

  // Повторное открытие начинается с пустого списка.
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  expect(view.queryByTestId('native-scan-batch-list')).toBeNull();
  alertSpy.mockRestore();
});

it('shows scanner toasts inside the open modal and does not duplicate them after close (Ш5-7)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());

  // Тот же инв. номер через другой QR — дубль по списку, а не по dedup-карте кадров.
  await scanQr(view, 'https://hubit.zsgp.ru/database?inv_no=INV-1&db_id=ITINVENT');
  await waitFor(() => expect(view.getByTestId('native-toast')).toBeTruthy());
  const scannerModal = view.getByTestId('native-qr-scanner-modal');
  expect(within(scannerModal).getByTestId('native-toast').props.children).toBe('Уже в списке');
  // Внешний хост заглушён — тост в дереве ровно один.
  expect(view.getAllByTestId('native-toast')).toHaveLength(1);

  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть сканер QR-кода')); });
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());
  expect(view.queryByTestId('native-toast')).toBeNull();
});

it('«Отменить» on the batch panel resets the list, asking first at 2+ items (Ш5-8)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());

  // «Действия (N)» закрывает сканер и открывает панель, список не сбрасывается.
  await act(async () => { fireEvent.press(view.getByTestId('native-scan-batch-actions')); });
  await waitFor(() => expect(view.getByTestId('native-database-scan-batch')).toBeTruthy());
  expect(view.getByTestId('native-database-scan-batch-row-INV-1')).toBeTruthy();

  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-batch-cancel')); });
  expect(alertSpy).toHaveBeenCalledWith(
    'Список из 2 позиций сбросится. Отменить?',
    undefined,
    expect.arrayContaining([expect.objectContaining({ text: 'Отменить' })]),
  );
  expect(view.getByTestId('native-database-scan-batch-row-INV-1')).toBeTruthy();

  const buttons = alertSpy.mock.calls.at(-1)?.[2] as Array<{ text: string; onPress?: () => void }>;
  await act(async () => { buttons.find((button) => button.text === 'Отменить')?.onPress?.(); });
  await waitFor(() => expect(view.queryByTestId('native-database-scan-batch')).toBeNull());

  // Список пуст — новое открытие сканера начинается с нуля.
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  expect(view.queryByTestId('native-scan-batch-list')).toBeNull();
  alertSpy.mockRestore();
});

it('clears the leftover batch when the scanner reopens via scan=1 (Ш5-8)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  params.mockReturnValue({ scan: '1' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());

  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  // «Действия» закрывает сканер и открывает панель — список нарочно сохраняется.
  await act(async () => { fireEvent.press(view.getByTestId('native-scan-batch-actions')); });
  await waitFor(() => expect(view.getByTestId('native-database-scan-batch')).toBeTruthy());

  params.mockReturnValue({});
  await act(async () => { view.rerender(<NativeDatabaseScreen />); });
  params.mockReturnValue({ scan: '1' });
  await act(async () => { view.rerender(<NativeDatabaseScreen />); });

  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  expect(view.queryByTestId('native-scan-batch-list')).toBeNull();
  expect(view.queryByTestId('native-database-scan-batch')).toBeNull();
  await scanQr(view, 'INV_NO: INV-6');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());
  expect(view.getByText(/Инв\. № INV-6/)).toBeTruthy();
});

it('adds the bottom nav inset to the selection and scan batch panels (Ш5-6)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('OptiPlex')).toBeTruthy());

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await waitFor(() => expect(view.getByTestId('native-database-selection')).toBeTruthy());
  // inset = bottomNavMetrics(fontScale).contentHeight (≥64) + max(insets.bottom, 9)
  const selectionPadding = StyleSheet.flatten(view.getByTestId('native-database-selection').props.style)?.paddingBottom ?? 0;
  expect(selectionPadding).toBeGreaterThanOrEqual(66);

  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-8');
  await scanQr(view, 'INV_NO: INV-9');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-scan-batch-actions')); });
  await waitFor(() => expect(view.getByTestId('native-database-scan-batch')).toBeTruthy());
  const batchPadding = StyleSheet.flatten(view.getByTestId('native-database-scan-batch').props.style)?.paddingBottom ?? 0;
  expect(batchPadding).toBeGreaterThanOrEqual(66);
});

it('reopens the scanner when scan=1 arrives again on the same mounted screen (Ш4-1)', async () => {
  params.mockReturnValue({ scan: '1' });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());

  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть сканер QR-кода')); });
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());

  // the app consumed the param, then the launcher delivers scan=1 again
  params.mockReturnValue({});
  await act(async () => { view.rerender(<NativeDatabaseScreen />); });
  params.mockReturnValue({ scan: '1' });
  await act(async () => { view.rerender(<NativeDatabaseScreen />); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  await waitFor(() => expect(router.setParams).toHaveBeenCalledWith({ scan: undefined }));
});

it('shows «Не найдено» for an online 404 scan and keeps the row visible (Ш5-1)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockRejectedValue({ response: { status: 404 }, isAxiosError: true });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());

  await scanQr(view, 'INV_NO: INV-404');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());
  expect(view.getByText('Не найдено')).toBeTruthy();
});

it('does not add a row on network failure and adds it when the same code is rescanned (Ш5-1)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock)
    .mockRejectedValueOnce({ code: 'ERR_NETWORK', isAxiosError: true })
    .mockImplementation(async (invNo: string) => ({ ...equipment, inv_no: invNo }));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());

  const nowSpy = jest.spyOn(Date, 'now');
  try {
    let now = 1_000_000;
    nowSpy.mockImplementation(() => now);
    await scanQr(view, 'INV_NO: INV-ERR');
    await waitFor(() => expect(view.getByTestId('native-toast').props.children).toBe('Нет связи с сервером — отсканируйте ещё раз'));
    expect(view.queryByTestId('native-scan-batch-card')).toBeNull();
    expect(view.queryByText('INV-ERR')).toBeNull();

    now += 2_000;
    await scanQr(view, 'INV_NO: INV-ERR');
    await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());
  } finally {
    nowSpy.mockRestore();
  }
});

it('clears the batch when «Открыть» is used on the single-item card (Ш5-3)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await waitFor(() => expect(view.getByTestId('native-scan-batch-card')).toBeTruthy());

  await act(async () => { fireEvent.press(view.getByTestId('native-scan-batch-open')); });
  await waitFor(() => expect(router.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/(shell)/database/[invNo]' })));
  await waitFor(() => expect(view.queryByTestId('native-database-qr-camera')).toBeNull());
  expect(view.queryByText('Выбрано: 1')).toBeNull();

  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());
  expect(view.queryByTestId('native-scan-batch-card')).toBeNull();
});

it('fires each code at most once while two labels alternate in frame (Ш5-4)', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await waitFor(() => expect(view.getByTestId('native-database-qr-camera')).toBeTruthy());

  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'INV_NO: INV-2');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  expect(view.queryByText('Уже в списке')).toBeNull();
});

it('point-refreshes transferred rows after Done without reloading loaded pages', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const second = { ...equipment, inv_no: 'INV-2', model_name: 'Latitude', employee_name: 'Сидоров С.С.', raw: { INV_NO: 'INV-2' } };
  const third = { ...equipment, inv_no: 'INV-3', model_name: 'ThinkPad', raw: { INV_NO: 'INV-3' } };
  (databaseApi.listEquipment as jest.Mock)
    .mockResolvedValueOnce({ equipment: [equipment, second], total: 3, page: 1, pages: 3 })
    .mockResolvedValueOnce({ equipment: [third], total: 3, page: 2, pages: 3 })
    .mockResolvedValue({ equipment: [], total: 3, page: 3, pages: 3 });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({
    equipment: [{ ...equipment, employee_name: 'Петров П.П.' }],
    not_found: [],
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy());
  await act(async () => { view.getByTestId('native-database-results').props.onEndReached(); });
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-3')).toBeTruthy());
  (databaseApi.listEquipment as jest.Mock).mockClear();

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  expect(databaseApi.getEquipmentByInvNos).not.toHaveBeenCalled();

  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledTimes(1));
  expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledWith(['INV-1'], 'ITINVENT');
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
  await waitFor(() => expect(view.getByText(/Петров П\.П\./)).toBeTruthy());
  expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy();
  expect(view.getByTestId('native-equipment-INV-3')).toBeTruthy();

  await act(async () => { view.getByTestId('native-database-results').props.onEndReached(); });
  await waitFor(() => expect(databaseApi.listEquipment).toHaveBeenCalledWith(3, 50, 'ITINVENT'));
});

it('does not touch the list or batch endpoint when the bulk transfer modal is cancelled', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByText('OptiPlex')).toBeTruthy());
  (databaseApi.listEquipment as jest.Mock).mockClear();
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-employee')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByLabelText('Закрыть операцию')); });
  await waitFor(() => expect(view.queryByTestId('native-transfer-employee')).toBeNull());
  expect(databaseApi.submitEquipmentTransfer).not.toHaveBeenCalled();
  expect(databaseApi.getEquipmentByInvNos).not.toHaveBeenCalled();
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
  expect(view.getByText('Выбрано: 1')).toBeTruthy();
});

it('reconciles scanned batch targets with one scoped read after Done', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.getEquipment as jest.Mock).mockImplementation((invNo: string) => Promise.resolve({ ...equipment, inv_no: invNo }));
  const second = { ...equipment, inv_no: 'INV-2', model_name: 'Latitude', raw: { INV_NO: 'INV-2' } };
  (databaseApi.listEquipment as jest.Mock).mockResolvedValue({ equipment: [equipment, second], total: 2, page: 1, pages: 1 });
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue({
    ...transferResultWithAct,
    success_count: 2,
    acts: [{ act_id: 'act-9', old_employee: 'Иванов И.И.', new_employee: 'Петров П.П.', equipment_count: 2, file_name: 'act-9.pdf', file_type: 'pdf' as const }],
  });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({
    equipment: [{ ...equipment, employee_name: 'Петров П.П.' }, { ...second, employee_name: 'Петров П.П.' }],
    not_found: [],
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-database-scan-qr')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-qr')); });
  await scanQr(view, 'INV_NO: INV-1');
  await scanQr(view, 'https://hubit.zsgp.ru/database?inv_no=INV-2&db_id=ITINVENT');
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  (databaseApi.listEquipment as jest.Mock).mockClear();

  await act(async () => { fireEvent.press(view.getByTestId('native-scan-batch-actions')); });
  await waitFor(() => expect(view.getByTestId('native-database-scan-batch')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-batch-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-scan-batch-action-confirm')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-act-act-9')).toBeTruthy());
  expect(view.getByTestId('native-transfer-email-send')).toBeTruthy();
  expect(view.getByTestId('native-database-scan-batch')).toBeTruthy();
  expect(databaseApi.getEquipmentByInvNos).not.toHaveBeenCalled();

  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(view.queryByTestId('native-database-scan-batch')).toBeNull());
  await waitFor(() => expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledTimes(1));
  expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledWith(expect.arrayContaining(['INV-1', 'INV-2']), 'ITINVENT');
  expect((databaseApi.getEquipmentByInvNos as jest.Mock).mock.calls[0][0]).toHaveLength(2);
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
  await waitFor(() => expect(view.getAllByText(/Петров П\.П\./)).toHaveLength(2));
});

it('skips the point refresh and keeps failed items after a zero-success transfer', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue({
    success_count: 0,
    failed_count: 1,
    failed: [{ inv_no: 'INV-1', error: 'Ошибка сервера' }],
    retry_inv_nos: ['INV-1'],
    acts: [],
    job_status: 'done',
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy());
  (databaseApi.listEquipment as jest.Mock).mockClear();

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 0, ошибок: 1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(view.queryByTestId('native-transfer-employee')).toBeNull());
  expect(databaseApi.getEquipmentByInvNos).not.toHaveBeenCalled();
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
  expect(view.getByText('Выбрано: 1')).toBeTruthy();
});

it('marks only cached acts dirty after an act-only result without any list reads', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (
      key === 'ITINVENT:INV-1'
        ? {
            savedAt: 1,
            data: {
              databaseId: 'ITINVENT',
              equipment,
              acts: [{ doc_no: 7, doc_number: 'A-7' }],
              history: [],
              workHistory: [],
              unavailableWorkKinds: [],
              loadedTabs: ['acts'],
            },
          }
        : null
    ),
  );
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy());
  (databaseApi.listEquipment as jest.Mock).mockClear();

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-act-only')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-issuer')).toBeTruthy());
  await fillEmployeeManually(view, 'Сидоров С.С.', 'native-transfer-issuer');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Подготовлено позиций: 1, ошибок: 0')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(view.queryByTestId('native-transfer-issuer')).toBeNull());
  await waitFor(() => expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.objectContaining({
      invalidatedTabs: ['acts'],
      acts: [{ doc_no: 7, doc_number: 'A-7' }],
      loadedTabs: ['acts'],
    }),
  ));
  expect(databaseApi.getEquipmentByInvNos).not.toHaveBeenCalled();
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
  expect(databaseApi.searchEquipment).not.toHaveBeenCalled();
});

it('coalesces partial bulk retries into one batch read and reposts only failed targets', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const second = { ...equipment, inv_no: 'INV-2', model_name: 'Latitude', raw: { INV_NO: 'INV-2' } };
  (databaseApi.listEquipment as jest.Mock).mockResolvedValue({ equipment: [equipment, second], total: 2, page: 1, pages: 1 });
  (databaseApi.submitEquipmentTransfer as jest.Mock)
    .mockResolvedValueOnce({
      success_count: 1,
      failed_count: 1,
      failed: [{ inv_no: 'INV-2', error: 'Ошибка сервера' }],
      retry_inv_nos: ['INV-2'],
      acts: [{ act_id: 'act-1', old_employee: 'Иванов И.И.', new_employee: 'Петров П.П.', equipment_count: 1, file_name: 'act-1.pdf', file_type: 'pdf' as const }],
      job_status: 'done',
    })
    .mockResolvedValue({ ...transferResultWithAct });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({
    equipment: [{ ...equipment, employee_name: 'Петров П.П.' }, { ...second, employee_name: 'Петров П.П.' }],
    not_found: [],
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy());
  (databaseApi.listEquipment as jest.Mock).mockClear();

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-INV-2')); });
  await waitFor(() => expect(view.getByText('Выбрано: 2')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-transfer-retry-failed')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(2);
  expect((databaseApi.submitEquipmentTransfer as jest.Mock).mock.calls[1][1].inv_nos).toEqual(['INV-2']);

  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledTimes(1));
  expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledWith(expect.arrayContaining(['INV-1', 'INV-2']), 'ITINVENT');
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
  await waitFor(() => expect(view.getAllByText(/Петров П\.П\./)).toHaveLength(2));
});

it('re-reads the loaded filtered window from the server after a transfer', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ q: 'Иванов' });
  const ivanov5 = { ...equipment, inv_no: 'INV-5', model_name: 'Latitude', raw: { INV_NO: 'INV-5' } };
  const ivanov6 = { ...equipment, inv_no: 'INV-6', model_name: 'ThinkPad', raw: { INV_NO: 'INV-6' } };
  const ivanov7 = { ...equipment, inv_no: 'INV-7', model_name: 'ProBook', raw: { INV_NO: 'INV-7' } };
  (databaseApi.searchEquipment as jest.Mock)
    .mockResolvedValueOnce({ equipment: [equipment, ivanov5], total: 4, page: 1, pages: 3 })
    .mockResolvedValueOnce({ equipment: [ivanov6], total: 4, page: 2, pages: 3 })
    .mockResolvedValueOnce({ equipment: [equipment, ivanov7], total: 3, page: 1, pages: 3 })
    .mockResolvedValueOnce({ equipment: [ivanov6], total: 3, page: 2, pages: 3 })
    .mockResolvedValue({ equipment: [], total: 3, page: 3, pages: 3 });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({
    equipment: [{ ...ivanov5, employee_name: 'Петров П.П.' }],
    not_found: [],
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-5')).toBeTruthy());
  await act(async () => { view.getByTestId('native-database-results').props.onEndReached(); });
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-6')).toBeTruthy());

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-5'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });

  await waitFor(() => expect(databaseApi.searchEquipment).toHaveBeenCalledTimes(4));
  expect(databaseApi.searchEquipment).toHaveBeenNthCalledWith(3, 'Иванов', 1, 50, 'ITINVENT');
  expect(databaseApi.searchEquipment).toHaveBeenNthCalledWith(4, 'Иванов', 2, 50, 'ITINVENT');
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-7')).toBeTruthy());
  expect(view.queryByTestId('native-equipment-INV-5')).toBeNull();
  expect(view.getByTestId('native-equipment-INV-6')).toBeTruthy();
  expect(view.getByText('Найдено: 3')).toBeTruthy();

  await act(async () => { view.getByTestId('native-database-results').props.onEndReached(); });
  await waitFor(() => expect(databaseApi.searchEquipment).toHaveBeenCalledTimes(5));
  expect(databaseApi.searchEquipment).toHaveBeenNthCalledWith(5, 'Иванов', 3, 50, 'ITINVENT');
});

it('reconciles a wildcard query through server reads, not local filtering', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ q: 'Ив%' });
  const moved = { ...equipment, inv_no: 'INV-5', employee_name: 'Сидоров С.С.', raw: { INV_NO: 'INV-5' } };
  (databaseApi.searchEquipment as jest.Mock)
    .mockResolvedValueOnce({ equipment: [equipment, moved], total: 2, page: 1, pages: 1 })
    .mockResolvedValueOnce({ equipment: [equipment], total: 1, page: 1, pages: 1 });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({
    equipment: [{ ...moved, employee_name: 'Петров П.П.' }],
    not_found: [],
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-5')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-5'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(databaseApi.searchEquipment).toHaveBeenCalledTimes(2));
  expect(databaseApi.searchEquipment).toHaveBeenNthCalledWith(2, 'Ив%', 1, 50, 'ITINVENT');
  await waitFor(() => expect(view.queryByTestId('native-equipment-INV-5')).toBeNull());
});

it('drops a deferred reconcile when the query changed while the batch read was pending', async () => {
  mockPermissions = ['database.read', 'database.write'];
  let releaseBatch: (value: { equipment: typeof equipment[]; not_found: string[] }) => void = () => undefined;
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockImplementation(
    () => new Promise((done) => { releaseBatch = done; }),
  );
  let releaseSearch: (value: { equipment: typeof equipment[]; total: number; page: number; pages: number }) => void = () => undefined;
  const kozlov = { ...equipment, inv_no: 'INV-9', model_name: 'ProBook', employee_name: 'Козлов К.К.', raw: { INV_NO: 'INV-9' } };
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledTimes(1));

  (databaseApi.searchEquipment as jest.Mock).mockImplementation(
    () => new Promise((done) => { releaseSearch = done; }),
  );
  await act(async () => { fireEvent.changeText(view.getByTestId('native-database-search'), 'Козл'); });
  await waitFor(() => expect(databaseApi.searchEquipment).toHaveBeenCalledWith('Козл', 1, 50, 'ITINVENT'));

  (snapshotCache.writeNativeCollectionSnapshot as jest.Mock).mockClear();
  await act(async () => { releaseBatch({ equipment: [{ ...equipment, employee_name: 'Петров П.П.' }], not_found: [] }); });
  await act(async () => undefined);
  expect(view.queryByText(/Петров П\.П\./)).toBeNull();
  expect(snapshotCache.writeNativeCollectionSnapshot).not.toHaveBeenCalled();
  expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.objectContaining({ equipment: expect.objectContaining({ employee_name: 'Петров П.П.' }) }),
  );
  expect(view.queryByTestId('native-equipment-INV-9')).toBeNull();

  await act(async () => { releaseSearch({ equipment: [kozlov], total: 1, page: 1, pages: 1 }); });
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-9')).toBeTruthy());
  expect(view.queryByText(/Петров П\.П\./)).toBeNull();
});

it('keeps the newly selected database load alive while a stale batch resolves', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.listAvailableDatabases as jest.Mock).mockResolvedValue([
    { id: 'ITINVENT', name: 'Основная' },
    { id: 'MSK-ITINVENT', name: 'Москва' },
  ]);
  (databaseApi.switchDatabase as jest.Mock).mockResolvedValue({ id: 'MSK-ITINVENT', name: 'Москва', locked: false });
  let releaseBatch: (value: { equipment: typeof equipment[]; not_found: string[] }) => void = () => undefined;
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockImplementation(
    () => new Promise((done) => { releaseBatch = done; }),
  );
  const mskEquipment = { ...equipment, inv_no: 'INV-MSK', model_name: 'ThinkCentre', employee_name: 'Сидоров С.С.', raw: { INV_NO: 'INV-MSK' } };
  let releaseList: (value: { equipment: typeof equipment[]; total: number; page: number; pages: number }) => void = () => undefined;
  (databaseApi.listEquipment as jest.Mock).mockImplementation((page: number, _limit: number, databaseId?: string) => (
    databaseId === 'MSK-ITINVENT'
      ? new Promise((done) => { releaseList = done; })
      : Promise.resolve({ equipment: [equipment], total: 1, page: 1, pages: 1 })
  ));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy());
  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledTimes(1));

  await act(async () => { fireEvent.press(view.getByTestId('native-database-header-selector')); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-option-MSK-ITINVENT')); });
  await waitFor(() => expect(databaseApi.switchDatabase).toHaveBeenCalledWith('MSK-ITINVENT'));
  await waitFor(() => expect(databaseApi.listEquipment).toHaveBeenCalledWith(1, 50, 'MSK-ITINVENT'));

  await act(async () => { releaseBatch({ equipment: [{ ...equipment, employee_name: 'Петров П.П.' }], not_found: [] }); });
  await act(async () => undefined);
  expect(view.queryByText(/Петров П\.П\./)).toBeNull();

  await act(async () => { releaseList({ equipment: [mskEquipment], total: 1, page: 1, pages: 1 }); });
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-MSK')).toBeTruthy());
  expect(view.queryByTestId('native-equipment-INV-1')).toBeNull();
});

it('stops the filtered window reread when the query changes mid-window', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ q: 'Иванов' });
  const ivanov5 = { ...equipment, inv_no: 'INV-5', model_name: 'ThinkPad', raw: { INV_NO: 'INV-5' } };
  const ivanov6 = { ...equipment, inv_no: 'INV-6', model_name: 'EliteBook', raw: { INV_NO: 'INV-6' } };
  const ivanov7 = { ...equipment, inv_no: 'INV-7', model_name: 'ProBook', raw: { INV_NO: 'INV-7' } };
  const petrov = { ...equipment, inv_no: 'INV-9', model_name: 'ProDesk', employee_name: 'Петров П.П.', raw: { INV_NO: 'INV-9' } };
  let releaseWindowPage: (value: { equipment: typeof equipment[]; total: number; page: number; pages: number }) => void = () => undefined;
  let ivanovSearchCalls = 0;
  (databaseApi.searchEquipment as jest.Mock).mockImplementation((query: string, page: number) => {
    if (query === 'Иванов') {
      ivanovSearchCalls += 1;
      if (page === 1) return Promise.resolve({ equipment: [equipment, ivanov5], total: 5, page: 1, pages: 3 });
      if (page === 2) {
        return ivanovSearchCalls >= 5
          ? new Promise((done) => { releaseWindowPage = done; })
          : Promise.resolve({ equipment: [ivanov6], total: 5, page: 2, pages: 3 });
      }
      return Promise.resolve({ equipment: [ivanov7], total: 5, page: 3, pages: 3 });
    }
    return Promise.resolve({ equipment: [petrov], total: 1, page: 1, pages: 1 });
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-5')).toBeTruthy());
  await act(async () => { view.getByTestId('native-database-results').props.onEndReached(); });
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-6')).toBeTruthy());
  await act(async () => { view.getByTestId('native-database-results').props.onEndReached(); });
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-7')).toBeTruthy());

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-5'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(
    (databaseApi.searchEquipment as jest.Mock).mock.calls.filter(
      (call) => call[0] === 'Иванов' && call[1] === 2,
    ).length,
  ).toBe(2));

  await act(async () => { fireEvent.changeText(view.getByTestId('native-database-search'), 'Петр'); });
  await waitFor(() => expect(databaseApi.searchEquipment).toHaveBeenCalledWith('Петр', 1, 50, 'ITINVENT'));
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-9')).toBeTruthy());

  await act(async () => { releaseWindowPage({ equipment: [ivanov6], total: 5, page: 2, pages: 3 }); });
  await act(async () => undefined);
  expect(ivanovSearchCalls).toBe(5);
  expect((databaseApi.searchEquipment as jest.Mock).mock.calls.filter(
    (call) => call[0] === 'Иванов' && call[1] === 3,
  ).length).toBe(1);
  expect(view.getByTestId('native-equipment-INV-9')).toBeTruthy();
  expect(view.queryByTestId('native-equipment-INV-5')).toBeNull();
});

it('does not reread the filtered window when the batch read fails', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ q: 'Иванов' });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockRejectedValue(new Error('network'));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy());

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(view.getByText('Перемещение завершено, но не удалось обновить карточки. Обновите список.')).toBeTruthy());
  expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledTimes(1);
  expect(databaseApi.searchEquipment).toHaveBeenCalledTimes(1);
  expect(view.getByText(/Иванов И\.И\./)).toBeTruthy();
});

it('ignores not_found entries outside the requested scope', async () => {
  mockPermissions = ['database.read', 'database.write'];
  const other = { ...equipment, inv_no: 'INV-2', model_name: 'ThinkPad', raw: { INV_NO: 'INV-2' } };
  (databaseApi.listEquipment as jest.Mock).mockResolvedValue({ equipment: [equipment, other], total: 2, page: 1, pages: 1 });
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockResolvedValue({
    equipment: [{ ...equipment, employee_name: 'Петров П.П.' }],
    not_found: ['INV-2', 'INV-999'],
  });
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy());

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByText('Перемещено: 1, ошибок: 0')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(view.getByText(/Петров П\.П\./)).toBeTruthy());
  expect(view.getByTestId('native-equipment-INV-2')).toBeTruthy();
});

it('keeps the list and shows a notice when the batch read fails after Done', async () => {
  mockPermissions = ['database.read', 'database.write'];
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(transferResultWithAct);
  (databaseApi.getEquipmentByInvNos as jest.Mock).mockRejectedValue(new Error('network'));
  const view = await render(<NativeDatabaseScreen />);
  await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy());
  (databaseApi.listEquipment as jest.Mock).mockClear();

  await act(async () => { fireEvent(view.getByTestId('native-equipment-INV-1'), 'longPress'); });
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-transfer-owner')); });
  await fillEmployeeManually(view, 'Петров П.П.', 'native-transfer-employee', 'ИТ');
  await act(async () => { fireEvent.press(view.getByTestId('native-database-bulk-action-confirm')); });
  await waitFor(() => expect(view.getByTestId('native-transfer-act-act-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByText('Готово')); });
  await waitFor(() => expect(view.getByText('Перемещение завершено, но не удалось обновить карточки. Обновите список.')).toBeTruthy());
  expect(databaseApi.getEquipmentByInvNos).toHaveBeenCalledTimes(1);
  expect(databaseApi.submitEquipmentTransfer).toHaveBeenCalledTimes(1);
  expect(databaseApi.listEquipment).not.toHaveBeenCalled();
  expect(databaseApi.searchEquipment).not.toHaveBeenCalled();
  expect(view.getByText(/Иванов И\.И\./)).toBeTruthy();
});

it('merges fresh rows into the cached detail without dropping loaded tabs or works', async () => {
  const stored = {
    databaseId: 'ITINVENT',
    equipment: { ...equipment, date_create: '2024-01-02', changed_by: 'admin', hub_db_id: 'ITINVENT', hub_db_name: 'Hub' },
    acts: [{ doc_no: 7, doc_number: 'A-7' }],
    history: [{ CH_COMMENT: 'Передача' }],
    workHistory: [{ kind: 'cleaning', count: 2 }],
    unavailableWorkKinds: ['component'],
    loadedTabs: ['acts', 'history', 'works'],
    invalidatedTabs: ['history'],
  };
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({ savedAt: 1, data: stored });
  await updateNativeEquipmentDetailSnapshot(17, 'ITINVENT', 'INV-1', {
    equipment: { ...equipment, employee_name: 'Петров П.П.' },
    invalidatedTabs: ['acts'],
  });
  expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.objectContaining({
      acts: [{ doc_no: 7, doc_number: 'A-7' }],
      history: [{ CH_COMMENT: 'Передача' }],
      workHistory: [{ kind: 'cleaning', count: 2 }],
      unavailableWorkKinds: ['component'],
      loadedTabs: ['acts', 'history', 'works'],
      invalidatedTabs: expect.arrayContaining(['acts', 'history']),
      equipment: expect.objectContaining({
        employee_name: 'Петров П.П.',
        date_create: '2024-01-02',
        changed_by: 'admin',
        hub_db_id: 'ITINVENT',
        hub_db_name: 'Hub',
      }),
    }),
  );
});

it('creates a minimal detail snapshot for a fresh row and no-ops without one', async () => {
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue(null);
  await updateNativeEquipmentDetailSnapshot(17, 'ITINVENT', 'INV-8', {
    equipment: { ...equipment, inv_no: 'INV-8' },
    invalidatedTabs: ['acts'],
  });
  expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-8',
    expect.objectContaining({
      equipment: expect.objectContaining({ inv_no: 'INV-8' }),
      acts: [],
      history: [],
      workHistory: [],
      loadedTabs: [],
      invalidatedTabs: ['acts'],
    }),
  );
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockClear();
  await updateNativeEquipmentDetailSnapshot(17, 'ITINVENT', 'INV-9', { invalidatedTabs: ['acts'] });
  expect(snapshotCache.writeNativeEntitySnapshot).not.toHaveBeenCalled();
});

it('shows a saved dirty acts tab offline without a request and reloads it online', async () => {
  mockOfflineMode = true;
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databases: [{ id: 'ITINVENT', name: 'Основная' }],
      currentDatabase: { id: 'ITINVENT', name: 'Основная', locked: false },
    },
  });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (
      key === 'ITINVENT:INV-1'
        ? {
            savedAt: 1,
            data: {
              databaseId: 'ITINVENT',
              equipment,
              acts: [{ doc_no: 7, doc_number: 'A-7', has_file: false, items: [], type_name: 'Передача', branch_name: '', location_name: '', employee_name: '', raw: {} }],
              history: [],
              workHistory: [],
              unavailableWorkKinds: [],
              loadedTabs: ['acts'],
              invalidatedTabs: ['acts'],
            },
          }
        : null
    ),
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-tab-acts')); });
  await waitFor(() => expect(view.getByText('Акт A-7')).toBeTruthy());
  expect(view.getByText(/обновится при появлении сети|обновится при подключении|требует обновления/i)).toBeTruthy();
  expect(databaseApi.getEquipmentActs).not.toHaveBeenCalled();
  expect(databaseApi.getEquipment).not.toHaveBeenCalled();
});

it('reloads only the dirty tab online and persists the cleared flag', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  let stored: { savedAt: number; data: unknown } | null = {
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment,
      acts: [{ doc_no: 7, doc_number: 'A-7', has_file: false, items: [], type_name: 'Передача', branch_name: '', location_name: '', employee_name: '', raw: {} }],
      history: [],
      workHistory: [],
      unavailableWorkKinds: [],
      loadedTabs: ['acts', 'history'],
      invalidatedTabs: ['acts', 'history'],
    },
  };
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (key === 'ITINVENT:INV-1' ? stored : null),
  );
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string, data: unknown) => {
      if (key === 'ITINVENT:INV-1') stored = { savedAt: (stored?.savedAt || 0) + 1, data };
      return true;
    },
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  (databaseApi.getEquipmentActs as jest.Mock).mockClear();
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockClear();
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-tab-acts')); });
  await waitFor(() => expect(databaseApi.getEquipmentActs).toHaveBeenCalledWith('INV-1', 'ITINVENT'));
  expect(databaseApi.getEquipmentHistory).not.toHaveBeenCalled();
  expect(databaseApi.getEquipmentWorkHistories).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.objectContaining({ invalidatedTabs: ['history'] }),
  ));
});

it('marks acts and history dirty after an owner transfer and reloads a visible dirty tab', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  let stored: { savedAt: number; data: unknown } | null = {
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment,
      acts: [],
      history: [{ CH_COMMENT: 'Передача', CH_DATE: '2026-08-24T10:00:00+05:00' }],
      workHistory: [],
      unavailableWorkKinds: [],
      loadedTabs: [],
    },
  };
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (key === 'ITINVENT:INV-1' ? stored : null),
  );
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string, data: unknown) => {
      if (key === 'ITINVENT:INV-1') stored = { savedAt: (stored?.savedAt || 0) + 1, data };
      return true;
    },
  );
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(transferResultWithAct);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-tab-history')); });
  await waitFor(() => expect(databaseApi.getEquipmentHistory).toHaveBeenCalledTimes(1));

  await runOwnerTransferToResult(view);
  await waitFor(() => expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.objectContaining({ invalidatedTabs: expect.arrayContaining(['acts', 'history']) }),
  ));
  await waitFor(() => expect(databaseApi.getEquipmentHistory).toHaveBeenCalledTimes(2));
  expect(databaseApi.getEquipmentWorkHistories).toHaveBeenCalledTimes(1);
});

it('skips the detail snapshot write when the caller staleness guard expires during the read', async () => {
  let releaseRead: (value: unknown) => void = () => undefined;
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    () => new Promise((done) => { releaseRead = done; }),
  );
  let current = true;
  const pending = updateNativeEquipmentDetailSnapshot(17, 'ITINVENT', 'INV-1', {
    equipment: { ...equipment, employee_name: 'Петров П.П.' },
    invalidatedTabs: ['history'],
    isCurrent: () => current,
  });
  current = false;
  releaseRead({
    savedAt: 1,
    data: { databaseId: 'ITINVENT', equipment, acts: [], history: [], workHistory: [], unavailableWorkKinds: [], loadedTabs: [] },
  });
  await pending;
  expect(snapshotCache.writeNativeEntitySnapshot).not.toHaveBeenCalled();
});

it('does not touch the detail snapshot when the caller staleness guard is already stale', async () => {
  await updateNativeEquipmentDetailSnapshot(17, 'ITINVENT', 'INV-1', {
    equipment: { ...equipment, employee_name: 'Петров П.П.' },
    isCurrent: () => false,
  });
  expect(snapshotCache.readNativeEntitySnapshot).not.toHaveBeenCalled();
  expect(snapshotCache.writeNativeEntitySnapshot).not.toHaveBeenCalled();
});

it('drops arrays from a foreign detail snapshot and rejects a mismatched fresh row', async () => {
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment: { ...equipment, inv_no: 'INV-77' },
      acts: [{ doc_no: 9, doc_number: 'A-9' }],
      history: [{ CH_COMMENT: 'Посторонняя запись' }],
      workHistory: [{ kind: 'cleaning', count: 5 }],
      unavailableWorkKinds: ['component'],
      loadedTabs: ['acts', 'history', 'works'],
      invalidatedTabs: ['history'],
    },
  });
  await updateNativeEquipmentDetailSnapshot(17, 'ITINVENT', 'INV-1', {
    equipment: { ...equipment, employee_name: 'Петров П.П.' },
    invalidatedTabs: ['acts'],
  });
  expect(snapshotCache.writeNativeEntitySnapshot).toHaveBeenCalledWith(
    'database-item-details',
    17,
    'ITINVENT:INV-1',
    expect.objectContaining({
      equipment: expect.objectContaining({ inv_no: 'INV-1', employee_name: 'Петров П.П.' }),
      acts: [],
      history: [],
      workHistory: [],
      loadedTabs: [],
      invalidatedTabs: ['acts'],
    }),
  );
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockClear();
  await updateNativeEquipmentDetailSnapshot(17, 'ITINVENT', 'INV-1', {
    equipment: { ...equipment, inv_no: 'INV-2' },
  });
  expect(snapshotCache.writeNativeEntitySnapshot).not.toHaveBeenCalled();
});

it('waits for equipment before loading a directly opened works tab', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'works' });
  let releaseEquipment: (value: typeof equipment) => void = () => undefined;
  (databaseApi.getEquipment as jest.Mock).mockImplementation(
    () => new Promise((done) => { releaseEquipment = done; }),
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await act(async () => undefined);
  expect(databaseApi.getEquipmentWorkHistories).not.toHaveBeenCalled();

  await act(async () => { releaseEquipment(equipment); });
  await waitFor(() => expect(databaseApi.getEquipmentWorkHistories).toHaveBeenCalledTimes(1));
  expect(databaseApi.getEquipmentWorkHistories).toHaveBeenCalledWith(equipment, expect.any(Array), 'ITINVENT');
});

it('waits for the resolved database before loading an initially selected acts tab', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', tab: 'acts' });
  let releaseDatabase: (value: { id: string; name: string; locked: boolean }) => void = () => undefined;
  (databaseApi.getCurrentDatabase as jest.Mock).mockImplementation(
    () => new Promise((done) => { releaseDatabase = done; }),
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await act(async () => undefined);
  expect(databaseApi.getEquipmentActs).not.toHaveBeenCalled();

  await act(async () => { releaseDatabase({ id: 'ITINVENT', name: 'Основная', locked: false }); });
  await waitFor(() => expect(databaseApi.getEquipmentActs).toHaveBeenCalledTimes(1));
  expect(databaseApi.getEquipmentActs).toHaveBeenCalledWith('INV-1', 'ITINVENT');
});

it('reloads a visible dirty acts tab once when connectivity returns', async () => {
  mockPermissions = ['database.read', 'database.write'];
  mockOfflineMode = true;
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'acts' });
  let stored: { savedAt: number; data: Record<string, unknown> } | null = {
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment,
      acts: [{ doc_no: 7, doc_number: 'A-7', has_file: false, items: [], type_name: 'Передача', branch_name: '', location_name: '', employee_name: '', raw: {} }],
      history: [],
      workHistory: [],
      unavailableWorkKinds: [],
      loadedTabs: ['acts'],
      invalidatedTabs: ['acts'],
    },
  };
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (key === 'ITINVENT:INV-1' ? stored : null),
  );
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string, data: unknown) => {
      if (key === 'ITINVENT:INV-1') stored = { savedAt: (stored?.savedAt || 0) + 1, data: data as Record<string, unknown> };
      return true;
    },
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Акт A-7')).toBeTruthy());
  expect(databaseApi.getEquipmentActs).not.toHaveBeenCalled();

  mockOfflineMode = false;
  await act(async () => { view.rerender(<NativeEquipmentDetailScreen />); });
  await waitFor(() => expect(databaseApi.getEquipmentActs).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((stored?.data.invalidatedTabs as string[] | undefined) || []).toEqual([]));
  expect(databaseApi.getEquipmentActs).toHaveBeenCalledTimes(1);
});

it('does not resurrect a cleared acts flag when a slower works read finishes later', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'acts' });
  let stored: { savedAt: number; data: Record<string, unknown> } | null = {
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment,
      acts: [{ doc_no: 7, doc_number: 'A-7', has_file: false, items: [], type_name: 'Передача', branch_name: '', location_name: '', employee_name: '', raw: {} }],
      history: [],
      workHistory: [],
      unavailableWorkKinds: [],
      loadedTabs: ['acts', 'history'],
      invalidatedTabs: ['acts', 'history'],
    },
  };
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (key === 'ITINVENT:INV-1' ? stored : null),
  );
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string, data: unknown) => {
      if (key === 'ITINVENT:INV-1') stored = { savedAt: (stored?.savedAt || 0) + 1, data: data as Record<string, unknown> };
      return true;
    },
  );
  let releaseWorks: (value: unknown) => void = () => undefined;
  (databaseApi.getEquipmentWorkHistories as jest.Mock).mockImplementation(
    () => new Promise((done) => { releaseWorks = done; }),
  );
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(databaseApi.getEquipmentWorkHistories).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((stored?.data.invalidatedTabs as string[] | undefined) || []).toEqual(['history']));
  expect(databaseApi.getEquipmentActs).toHaveBeenCalledTimes(1);

  await act(async () => {
    releaseWorks({ histories: [{ kind: 'cleaning', count: 2, last_date: '2026-08-20', time_ago_str: '4 дн. назад' }], unavailable: [], failed: [] });
  });
  await act(async () => undefined);
  expect((stored?.data.invalidatedTabs as string[] | undefined) || []).toEqual(['history']);
  expect(databaseApi.getEquipmentActs).toHaveBeenCalledTimes(1);
});

it('reloads the acts tab invalidated by a transfer done on the general tab', async () => {
  mockPermissions = ['database.read', 'database.write'];
  params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
  let stored: { savedAt: number; data: Record<string, unknown> } | null = {
    savedAt: 1,
    data: {
      databaseId: 'ITINVENT',
      equipment,
      acts: [],
      history: [],
      workHistory: [],
      unavailableWorkKinds: [],
      loadedTabs: [],
    },
  };
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string) => (key === 'ITINVENT:INV-1' ? stored : null),
  );
  (snapshotCache.writeNativeEntitySnapshot as jest.Mock).mockImplementation(
    async (_scope: string, _userId: number, key: string, data: unknown) => {
      if (key === 'ITINVENT:INV-1') stored = { savedAt: (stored?.savedAt || 0) + 1, data: data as Record<string, unknown> };
      return true;
    },
  );
  (databaseApi.submitEquipmentTransfer as jest.Mock).mockResolvedValue(transferResultWithAct);
  const view = await render(<NativeEquipmentDetailScreen />);
  await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-tab-acts')); });
  await waitFor(() => expect(databaseApi.getEquipmentActs).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(view.getByText('Акт A-7')).toBeTruthy());
  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-tab-general')); });

  await runOwnerTransferToResult(view);
  await waitFor(() => expect(((stored?.data.invalidatedTabs as string[] | undefined) || [])).toEqual(['acts', 'history']));
  await act(async () => { fireEvent.press(view.getByText('Закрыть')); });

  await act(async () => { fireEvent.press(view.getByTestId('native-equipment-tab-acts')); });
  await waitFor(() => expect(databaseApi.getEquipmentActs).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(((stored?.data.invalidatedTabs as string[] | undefined) || [])).toEqual(['history']));
  expect(databaseApi.getEquipmentWorkHistories).toHaveBeenCalledTimes(1);
});


describe('offline15 equipment offline access', () => {
  const detailSnapshot = (overrides: Record<string, unknown> = {}) => ({
    databaseId: 'ITINVENT',
    equipment,
    acts: [],
    history: [],
    workHistory: [],
    unavailableWorkKinds: [],
    loadedTabs: [],
    ...overrides,
  });
  const listSnapshotFor = (items: Array<Record<string, unknown>>, databaseId = 'ITINVENT') => ({
    savedAt: 1,
    data: {
      signature: nativeDatabaseListSignature(databaseId, 'equipment', ''),
      databaseId,
      mode: 'equipment',
      query: '',
      equipment: items,
      consumables: [],
      acts: [],
      total: items.length,
      page: 1,
      pages: 1,
    },
  });

  it('opens a direct-route card offline from the saved equipment list without network', async () => {
    mockOfflineMode = true;
    params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
    (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue(null);
    (equipmentCatalog.findNativeEquipmentCatalogItem as jest.Mock).mockResolvedValue(null);
    (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockImplementation(
      async (_scope: unknown, _user: unknown, signature: unknown) => (
        signature === nativeDatabaseListSignature('ITINVENT', 'equipment', '') ? listSnapshotFor([equipment]) : null
      ),
    );
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy(), { timeout: 10_000 });
    expect(databaseApi.getEquipment).not.toHaveBeenCalled();
    expect(databaseApi.switchDatabase).not.toHaveBeenCalled();
    expect(view.getByText('Данные из списка · Только чтение')).toBeTruthy();
  }, 30_000);

  it('matches list rows case-insensitively and skips foreign hub rows', async () => {
    mockOfflineMode = true;
    params.mockReturnValue({ invNo: 'inv-1', databaseId: 'ITINVENT' });
    (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue(null);
    (equipmentCatalog.findNativeEquipmentCatalogItem as jest.Mock).mockResolvedValue(null);
    const foreign = { ...equipment, inv_no: 'INV-1', hub_db_id: 'MSK-ITINVENT', model_name: 'Foreign model' };
    const local = { ...equipment, inv_no: 'INV-1', hub_db_id: 'ITINVENT' };
    (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockImplementation(
      async (_scope: unknown, _user: unknown, signature: unknown) => (
        signature === nativeDatabaseListSignature('ITINVENT', 'equipment', '') ? listSnapshotFor([foreign, local]) : null
      ),
    );
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy(), { timeout: 10_000 });
    expect(view.queryByText('Foreign model')).toBeNull();
    expect(databaseApi.getEquipment).not.toHaveBeenCalled();
  }, 30_000);

  it('opens a filtered offline row after restart through saved result pages without any writes', async () => {
    mockOfflineMode = true;
    const querySignature = nativeDatabaseListSignature('ITINVENT', 'equipment', '\u0418\u0432\u0430\u043d\u043e\u0432');
    (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
      savedAt: 1,
      data: { databases: [{ id: 'ITINVENT', name: '\u041e\u0441\u043d\u043e\u0432\u043d\u0430\u044f' }], currentDatabase: { id: 'ITINVENT', name: '\u041e\u0441\u043d\u043e\u0432\u043d\u0430\u044f', locked: false } },
    });
    (snapshotCache.readNativeCollectionSnapshots as jest.Mock).mockImplementation(async () => [{
      key: querySignature,
      savedAt: 2,
      data: {
        signature: querySignature,
        databaseId: 'ITINVENT',
        mode: 'equipment',
        query: '\u0418\u0432\u0430\u043d\u043e\u0432',
        equipment: [equipment],
        consumables: [],
        acts: [],
        total: 1,
        page: 1,
        pages: 1,
      },
    }]);
    (snapshotCache.readNativeCollectionSnapshot as jest.Mock).mockImplementation(
      async (_scope: unknown, _user: unknown, signature: unknown) => (
        signature === querySignature ? {
          savedAt: 2,
          data: {
            signature: querySignature,
            databaseId: 'ITINVENT',
            mode: 'equipment',
            query: '\u0418\u0432\u0430\u043d\u043e\u0432',
            equipment: [equipment],
            consumables: [],
            acts: [],
            total: 1,
            page: 1,
            pages: 1,
          },
        } : null
      ),
    );
    const view = await render(<NativeDatabaseScreen />);
    await waitFor(() => expect(view.getByTestId('native-database-search')).toBeTruthy(), { timeout: 10_000 });
    await fireEvent.changeText(view.getByTestId('native-database-search'), '\u0418\u0432\u0430\u043d\u043e\u0432');
    await waitFor(() => expect(view.getByTestId('native-equipment-INV-1')).toBeTruthy(), { timeout: 10_000 });
    await act(async () => { fireEvent.press(view.getByTestId('native-equipment-INV-1')); });
    await waitFor(() => expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/database/[invNo]',
      params: { invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'general' },
    }));
    expect(snapshotCache.writeNativeEntitySnapshot).not.toHaveBeenCalled();

    // Restart straight into the detail route: the filtered result page still
    // resolves the card offline with no catalog and no detail snapshot write.
    params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
    (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue(null);
    (equipmentCatalog.findNativeEquipmentCatalogItem as jest.Mock).mockResolvedValue(null);
    (databaseApi.getEquipment as jest.Mock).mockClear();
    const detail = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(detail.getAllByText('OptiPlex').length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(detail.getAllByText(/SN-1/).length).toBeGreaterThan(0);
    expect(databaseApi.getEquipment).not.toHaveBeenCalled();
    expect(snapshotCache.writeNativeEntitySnapshot).not.toHaveBeenCalled();
  }, 30_000);

  it('rejects a foreign-database detail snapshot on a direct route', async () => {
    mockOfflineMode = true;
    params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
    (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockImplementation(
      async (_scope: unknown, _user: unknown, key: unknown) => (
        key === 'ITINVENT:INV-1' ? { savedAt: 1, data: detailSnapshot({ databaseId: 'MSK-ITINVENT' }) } : null
      ),
    );
    (equipmentCatalog.findNativeEquipmentCatalogItem as jest.Mock).mockResolvedValue(null);
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(view.getByText(/ещё не сохранена на устройстве/)).toBeTruthy(), { timeout: 10_000 });
    expect(view.queryByText('Инв. № INV-1')).toBeNull();
    expect(databaseApi.getEquipment).not.toHaveBeenCalled();
  }, 30_000);

  it('does not read cache or API without database.read permission', async () => {
    mockPermissions = [];
    params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(view.getByText(/database\.read/)).toBeTruthy());
    expect(databaseApi.getEquipment).not.toHaveBeenCalled();
    expect(snapshotCache.readNativeEntitySnapshot).not.toHaveBeenCalled();
  });

  it('does not fetch tab history without database.read permission', async () => {
    mockPermissions = [];
    params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT', tab: 'history' });
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(view.getByText(/database\.read/)).toBeTruthy());
    expect(databaseApi.getEquipmentHistory).not.toHaveBeenCalled();
    expect(snapshotCache.readNativeEntitySnapshot).not.toHaveBeenCalled();
  });

  it('refreshes the open card when connectivity returns without stale offline data winning', async () => {
    mockOfflineMode = true;
    params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
    (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({ savedAt: 1, data: detailSnapshot() });
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy(), { timeout: 10_000 });
    expect(databaseApi.getEquipment).not.toHaveBeenCalled();
    const fresh = { ...equipment, description: 'Свежие данные' };
    (databaseApi.getEquipment as jest.Mock).mockResolvedValue(fresh);
    mockOfflineMode = false;
    await view.rerender(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(databaseApi.getEquipment).toHaveBeenCalledWith('INV-1', 'ITINVENT'), { timeout: 10_000 });
    await waitFor(() => expect(view.getByText('Свежие данные')).toBeTruthy());
  }, 30_000);

  it('shows only the not-saved note for an offline tab cache miss, no fake empty state', async () => {
    mockOfflineMode = true;
    params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
    (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({ savedAt: 1, data: detailSnapshot({ loadedTabs: [] }) });
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(view.getByText('Инв. № INV-1')).toBeTruthy(), { timeout: 10_000 });
    await act(async () => { fireEvent.press(view.getByTestId('native-equipment-tab-acts')); });
    await waitFor(() => expect(view.getByText(/ещё не сохранена/)).toBeTruthy());
    expect(view.queryByText('Для оборудования нет связанных актов.')).toBeNull();
    expect(view.queryByText('Обновить')).toBeNull();
  }, 30_000);

  it('offers a single working connectivity check on the offline card', async () => {
    mockOfflineMode = true;
    params.mockReturnValue({ invNo: 'INV-1', databaseId: 'ITINVENT' });
    (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({ savedAt: 1, data: detailSnapshot() });
    let release!: () => void;
    mockCheckServer.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    const view = await render(<NativeEquipmentDetailScreen />);
    await waitFor(() => expect(view.getByTestId('native-equipment-check-connection')).toBeTruthy(), { timeout: 10_000 });
    await act(async () => { fireEvent.press(view.getByTestId('native-equipment-check-connection')); });
    await waitFor(() => expect(view.getByTestId('native-equipment-check-connection').props.accessibilityState?.disabled).toBe(true));
    await act(async () => { release(); });
    await waitFor(() => expect(view.getByTestId('native-equipment-check-connection').props.accessibilityState?.disabled).toBeFalsy());
    expect(mockCheckServer).toHaveBeenCalledTimes(1);
  }, 30_000);
});
