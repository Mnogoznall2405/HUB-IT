import { act, render, waitFor } from '@testing-library/react-native';
import * as myFilesApi from '../../api/myFilesApi';
import { readNativeCollectionSnapshot } from '../../cache/nativeSnapshotCache';
import type { MyFileRecord } from '../../api/myFilesApi';
import { NativeMyFilesScreen } from './NativeMyFilesScreen';

const mockMyFileCardRender = jest.fn();

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 17 },
    offlineMode: false,
    hasPermission: () => true,
  }),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));

jest.mock('../../api/myFilesApi', () => ({
  listMyFiles: jest.fn(),
  getMyFilesQuota: jest.fn(),
  createMyFileShare: jest.fn(),
  getMyFilePreview: jest.fn(),
  revokeMyFileShare: jest.fn(),
  deleteMyFile: jest.fn(),
}));

jest.mock('../../cache/nativeSnapshotCache', () => ({
  readNativeSnapshot: jest.fn(async () => null),
  readNativeCollectionSnapshot: jest.fn(async () => null),
  writeNativeCollectionSnapshot: jest.fn(async () => true),
  writeNativeSnapshot: jest.fn(async () => true),
  readNativeEntitySnapshot: jest.fn(async () => null),
  writeNativeEntitySnapshot: jest.fn(async () => true),
}));

jest.mock('../../myFiles/nativeMyFilesOfflineStore', () => ({
  getNativeMyFilesOfflineFile: jest.fn(async () => null),
  getNativeMyFilesOfflineIds: jest.fn(async () => new Set()),
  pinNativeMyFileOffline: jest.fn(),
  removeNativeMyFileOffline: jest.fn(),
}));

jest.mock('../../myFiles/nativeMyFilesTransfers', () => ({
  downloadNativeMyFile: jest.fn(),
  downloadNativeMyFilePreview: jest.fn(),
  pickNativeMyFiles: jest.fn(async () => []),
  pickNativeMyFilesFolder: jest.fn(async () => null),
  readNativeMyFileTextPreview: jest.fn(),
  uploadNativeMyFile: jest.fn(),
}));

jest.mock('../../components/myFiles/NativeMyFileCard', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return {
    NativeMyFileCard: React.memo(({ item }: { item: MyFileRecord }) => {
      mockMyFileCardRender(item.id);
      return React.createElement(Text, null, item.original_file_name);
    }),
  };
});

const files = Array.from({ length: 30 }, (_, index) => ({
  id: `file-${index}`,
  original_file_name: `File ${String(index).padStart(2, '0')}.pdf`,
  download_file_name: `File ${String(index).padStart(2, '0')}.pdf`,
  mime_type: 'application/pdf',
  download_mime_type: 'application/pdf',
  original_size_bytes: 1024,
  stored_size_bytes: 900,
  saved_size_bytes: 124,
  retention_days: 7,
  folder_id: null,
  status: 'ready',
  storage_mode: 'stored',
  error_text: '',
  security_scan_status: 'clean',
  preview_kind: 'pdf',
  preview_available: true,
  preview_status: 'ready',
  preview_max_bytes: 0,
  is_shared: false,
  is_favorite: false,
  share_expires_at: null,
  created_at: null,
  updated_at: null,
  expires_at: '2026-09-08T10:00:00Z',
})) as MyFileRecord[];

const mockedApi = myFilesApi as jest.Mocked<typeof myFilesApi>;

beforeEach(() => {
  jest.clearAllMocks();
  mockedApi.listMyFiles.mockResolvedValue({ items: files, folders: [], breadcrumbs: [], folder: null });
  mockedApi.getMyFilesQuota.mockResolvedValue({
    used_bytes: files.length * 1024,
    limit_bytes: 5 * 1024 ** 3,
    remaining_bytes: 5 * 1024 ** 3 - files.length * 1024,
  });
});

it.each([200, 500])('shows a 300 ms live list without waiting for a %i ms disk read', async diskMs => {
  jest.useFakeTimers();
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  (readNativeCollectionSnapshot as jest.Mock).mockImplementationOnce(async () => {
    await delay(diskMs);
    return { data: { items: [{ ...files[0], original_file_name: 'Сохранённая копия.pdf' }], quota: null } };
  });
  mockedApi.listMyFiles.mockImplementationOnce(async () => {
    await delay(300);
    return { items: files, folders: [], breadcrumbs: [], folder: null };
  });
  try {
    const view = await render(<NativeMyFilesScreen />);
    let openedAt = 0;
    for (let elapsed = 100; elapsed <= 800; elapsed += 100) {
      await act(async () => { await jest.advanceTimersByTimeAsync(100); });
      if (elapsed === 200 && diskMs === 200) expect(view.getByText('Сохранённая копия.pdf')).toBeTruthy();
      if (!openedAt && view.queryByText('File 09.pdf')) openedAt = elapsed;
    }
    expect(view.getByText('File 09.pdf')).toBeTruthy();
    expect(view.queryByText('Сохранённая копия.pdf')).toBeNull();
    expect(mockedApi.listMyFiles).toHaveBeenCalledTimes(1);
    expect(mockedApi.getMyFilesQuota).toHaveBeenCalledTimes(1);
    expect(openedAt).toBe(300);
  } finally { jest.useRealTimers(); }
});

it('does not rerender mounted file cards for a refresh spinner', async () => {
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('File 09.pdf')).toBeTruthy());
  mockMyFileCardRender.mockClear();

  mockedApi.listMyFiles.mockReturnValueOnce(new Promise(() => undefined));
  await act(async () => {
    view.getByTestId('native-my-files-list').props.onRefresh();
  });
  const refreshSpinnerRenders = mockMyFileCardRender.mock.calls.length;

  expect(refreshSpinnerRenders).toBe(0);
});
