import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { useLocalSearchParams } from 'expo-router';
import { useEffect } from 'react';
import { Alert, AppState } from 'react-native';
import * as myFilesApi from '../../api/myFilesApi';
import * as snapshotCache from '../../cache/nativeSnapshotCache';
import { openNativeFile, shareNativeFile } from '../../files/nativeAttachmentDownloads';
import * as transfers from '../../myFiles/nativeMyFilesTransfers';
import * as offlineStore from '../../myFiles/nativeMyFilesOfflineStore';
import { shareNativeText } from '../../share/nativeOutgoingShare';
import { NativeMyFilesScreen } from './NativeMyFilesScreen';

jest.setTimeout(20_000);

let mockPermissions = ['my_files.read', 'my_files.write', 'my_files.share'];
let mockOfflineMode = false;
let mockUserId = 17;
const mockedUseLocalSearchParams = useLocalSearchParams as jest.Mock;

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    offlineMode: mockOfflineMode,
    user: { id: mockUserId },
    hasPermission: (permission: string) => mockPermissions.includes(permission),
  }),
}));
jest.mock('../../preferences/PreferencesContext', () => ({ usePreferences: () => ({ preferences: { theme_mode: 'system' } }) }));
jest.mock('../../share/nativeOutgoingShare', () => ({ shareNativeText: jest.fn() }));
jest.mock('../../files/nativeAttachmentDownloads', () => ({ openNativeFile: jest.fn(), shareNativeFile: jest.fn() }));
jest.mock('../../myFiles/nativeMyFilesTransfers', () => ({
  downloadNativeMyFile: jest.fn(),
  downloadNativeMyFilePreview: jest.fn(),
  hasPendingMyFileUploadReservation: jest.fn(async () => false),
  pickNativeMyFiles: jest.fn(),
  pickNativeMyFilesFolder: jest.fn(),
  readNativeMyFileTextPreview: jest.fn(),
  uploadNativeMyFile: jest.fn(),
}));
jest.mock('../../myFiles/nativeMyFilesOfflineStore', () => ({
  listNativeMyFilesOffline: jest.fn(async () => []),
  getNativeMyFilesOfflineFile: jest.fn(),
  getNativeMyFilesOfflineIds: jest.fn(),
  pinNativeMyFileOffline: jest.fn(),
  removeNativeMyFileOffline: jest.fn(async () => undefined),
}));
jest.mock('../../api/myFilesApi', () => ({
  listMyFileLibraries: jest.fn(),
  listMyFiles: jest.fn(),
  listMyFileFolders: jest.fn(),
  listMyFilesTrash: jest.fn(),
  createMyFileFolder: jest.fn(),
  updateMyFileFolder: jest.fn(),
  deleteMyFileFolder: jest.fn(),
  updateMyFile: jest.fn(),
  restoreMyFile: jest.fn(),
  restoreMyFileFolder: jest.fn(),
  purgeMyFile: jest.fn(),
  purgeMyFileFolder: jest.fn(),
  emptyMyFilesTrash: jest.fn(),
  createMyFileFolderShare: jest.fn(),
  revokeMyFileFolderShare: jest.fn(),
  createMyFileFolderArchiveGrant: jest.fn(),
  getMyFilesQuota: jest.fn(),
  createMyFileShare: jest.fn(),
  getMyFilePreview: jest.fn(),
  revokeMyFileShare: jest.fn(),
  deleteMyFile: jest.fn(),
  updateMyFilesRetention: jest.fn(),
}));
jest.mock('../../cache/nativeSnapshotCache', () => ({
  readNativeCollectionSnapshot: jest.fn(async () => null),
  writeNativeCollectionSnapshot: jest.fn(async () => true),
  readNativeSnapshot: jest.fn(),
  writeNativeSnapshot: jest.fn(async () => true),
  readNativeEntitySnapshot: jest.fn(),
  writeNativeEntitySnapshot: jest.fn(async () => true),
}));

const readyFile = {
  id: 'f-1', original_file_name: 'report.pdf', download_file_name: 'report.pdf',
  mime_type: 'application/pdf', download_mime_type: 'application/pdf', original_size_bytes: 1024,
  stored_size_bytes: 900, saved_size_bytes: 124, retention_days: 7, folder_id: null, status: 'ready', storage_mode: 'stored',
  error_text: '', security_scan_status: 'clean', preview_kind: 'pdf', preview_available: true,
  preview_status: 'ready', preview_max_bytes: 0, is_shared: false, is_favorite: false, share_expires_at: null,
  created_at: null, updated_at: null, expires_at: '2026-09-01T10:00:00Z',
};

const listPayload = (items: unknown[] = [], folders: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  items,
  folders,
  breadcrumbs: [],
  folder: null,
  ...extra,
});

async function pressAndFlush(target: Parameters<typeof fireEvent.press>[0]): Promise<void> {
  await act(async () => {
    fireEvent.press(target);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedUseLocalSearchParams.mockReturnValue({});
  mockPermissions = ['my_files.read', 'my_files.write', 'my_files.share'];
  mockOfflineMode = false;
  mockUserId = 17;
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue(null);
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue(null);
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([readyFile]));
  (myFilesApi.getMyFilesQuota as jest.Mock).mockResolvedValue({ used_bytes: 1024, limit_bytes: 5 * 1024 ** 3, remaining_bytes: 5 * 1024 ** 3 - 1024 });
  (myFilesApi.createMyFileShare as jest.Mock).mockResolvedValue({ token: 'public-token', expires_at: readyFile.expires_at });
  (myFilesApi.getMyFilePreview as jest.Mock).mockResolvedValue({ preview_kind: 'pdf', source_filename: 'report.pdf', pdf_filename: 'report.pdf' });
  (transfers.downloadNativeMyFile as jest.Mock).mockResolvedValue({ uri: 'file://report.pdf' });
  (transfers.downloadNativeMyFilePreview as jest.Mock).mockResolvedValue({ file: { uri: 'file://preview.pdf' }, mimeType: 'application/pdf' });
  (transfers.readNativeMyFileTextPreview as jest.Mock).mockResolvedValue('plain text');
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValue([]);
  (transfers.pickNativeMyFilesFolder as jest.Mock).mockResolvedValue(null);
  (offlineStore.getNativeMyFilesOfflineFile as jest.Mock).mockResolvedValue(null);
  (offlineStore.getNativeMyFilesOfflineIds as jest.Mock).mockResolvedValue(new Set());
  (offlineStore.pinNativeMyFileOffline as jest.Mock).mockResolvedValue({ uri: 'file://offline/report.pdf' });
  (myFilesApi.listMyFileFolders as jest.Mock).mockResolvedValue([]);
  (myFilesApi.listMyFilesTrash as jest.Mock).mockResolvedValue({ items: [], folders: [] });
});

it('uses the current shared folder role, not a stale edit permission or a personal snapshot', async () => {
  const library = { id: 'team', name: 'Проект', my_role: 'edit' };
  jest.mocked(myFilesApi.listMyFileLibraries).mockResolvedValue([library]);
  const view = await render(<NativeMyFilesScreen />);
  await view.findByText('report.pdf');
  await pressAndFlush(view.getByTestId('native-my-files-libraries'));
  const select = await view.findByTestId('native-library-team');
  jest.clearAllMocks();
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([
    { ...readyFile, original_file_name: 'team.pdf', download_file_name: 'team.pdf', library_id: 'team' },
  ], [], { library: { ...library, my_role: 'view' } }));
  await pressAndFlush(select);
  await view.findByText('team.pdf');
  expect(view.queryByText('report.pdf')).toBeNull();
  expect(view.queryByTestId('native-my-files-open-upload')).toBeNull();
  expect(view.queryByTestId('native-my-files-create-folder')).toBeNull();
  expect(snapshotCache.readNativeSnapshot).not.toHaveBeenCalled();
  expect(snapshotCache.writeNativeCollectionSnapshot).not.toHaveBeenCalled();
  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  expect(view.queryByTestId('native-my-file-save-offline-f-1')).toBeNull();
  expect(view.queryByTestId('native-my-file-share-link-f-1')).toBeNull();
});

it('uploads consecutive batches into the selected library without a personal expiry', async () => {
  const library = { id: 'team', name: 'Проект', my_role: 'edit' };
  jest.mocked(myFilesApi.listMyFileLibraries).mockResolvedValue([library]);
  const view = await render(<NativeMyFilesScreen />);
  await view.findByText('report.pdf');
  await pressAndFlush(view.getByTestId('native-my-files-libraries'));
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([], [], { library }));
  await pressAndFlush(await view.findByTestId('native-library-team'));
  await pressAndFlush(await view.findByTestId('native-my-files-open-upload'));
  expect(view.queryByTestId('native-my-files-retention-expiry')).toBeNull();
  const file = { uri: 'file://a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 };
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValue([file]);
  (transfers.uploadNativeMyFile as jest.Mock).mockResolvedValue({ ...readyFile, retention_days: 0 });
  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await pressAndFlush(view.getByTestId('native-my-files-upload'));
  expect(transfers.uploadNativeMyFile).toHaveBeenCalledWith(file, 0, expect.objectContaining({ libraryId: 'team', folderId: null }));

  const nextFile = { ...file, uri: 'file://b.txt', name: 'b.txt' };
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValueOnce([nextFile]);
  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await pressAndFlush(view.getByTestId('native-my-files-upload'));
  expect(transfers.uploadNativeMyFile).toHaveBeenNthCalledWith(
    2, nextFile, 0, expect.objectContaining({ libraryId: 'team', folderId: null }),
  );
});

it('loads quota and opens a ready file through the native viewer', async () => {
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('report.pdf')).toBeTruthy());
  expect(view.getByText(/из 5\.0 ГБ/)).toBeTruthy();
  await pressAndFlush(view.getByTestId('native-my-file-open-f-1'));
  await waitFor(() => expect(openNativeFile).toHaveBeenCalled());
  expect(transfers.downloadNativeMyFile).toHaveBeenCalledWith(readyFile, { userId: 17 });
});

it('stores file metadata and quota after an online load', async () => {
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('report.pdf')).toBeTruthy());

  expect(snapshotCache.writeNativeSnapshot).toHaveBeenCalledWith('my-files-inbox', 17, {
    items: [readyFile],
    folders: [],
    quota: expect.objectContaining({ used_bytes: 1024 }),
  });
});

it('searches file names without another API call and restores the list on clear', async () => {
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([readyFile, { ...readyFile, id: 'f-2', original_file_name: 'Отчёт.xlsx', download_file_name: 'report-export.xlsx' }]));
  const view = await render(<NativeMyFilesScreen />);
  await view.findByText('report-export.xlsx');
  const calls = (myFilesApi.listMyFiles as jest.Mock).mock.calls.length;
  await fireEvent.changeText(view.getByLabelText('Поиск файлов по названию'), 'ОТЧЁТ');
  expect(view.getByText('report-export.xlsx')).toBeTruthy();
  expect(view.queryByText('report.pdf')).toBeNull();
  expect(view.getByText('Найдено: 1 из 2')).toBeTruthy();
  await fireEvent.changeText(view.getByLabelText('Поиск файлов по названию'), 'несуществующий');
  expect(view.getByText('Ничего не найдено')).toBeTruthy();
  await fireEvent.press(view.getByLabelText('Очистить поиск файлов'));
  expect(view.getByText('report.pdf')).toBeTruthy();
  expect(view.getByText('report-export.xlsx')).toBeTruthy();
  expect(myFilesApi.listMyFiles).toHaveBeenCalledTimes(calls);
});

it('opens the cached file list offline without calling the API', async () => {
  mockOfflineMode = true;
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: {
      items: [readyFile],
      quota: { used_bytes: 1024, limit_bytes: 5 * 1024 ** 3, remaining_bytes: 5 * 1024 ** 3 - 1024 },
    },
  });

  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('report.pdf')).toBeTruthy());
  expect(myFilesApi.listMyFiles).not.toHaveBeenCalled();
  expect(myFilesApi.getMyFilesQuota).not.toHaveBeenCalled();
});

it('opens an already downloaded file offline instead of disabling the local action', async () => {
  mockOfflineMode = true;
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: { items: [readyFile], quota: null },
  });

  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-open-f-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-open-f-1'));

  expect(transfers.downloadNativeMyFile).toHaveBeenCalledWith(readyFile, { userId: 17 });
  expect(openNativeFile).toHaveBeenCalled();
});

it('saves a file persistently for offline use and can remove only the local copy', async () => {
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-more-f-1')).toBeTruthy());

  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  await pressAndFlush(view.getByTestId('native-my-file-save-offline-f-1'));

  await waitFor(() => expect(offlineStore.pinNativeMyFileOffline).toHaveBeenCalledWith(
    17,
    readyFile,
    expect.objectContaining({ uri: 'file://report.pdf' }),
  ));
  await waitFor(() => expect(view.getByText('Офлайн')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  await pressAndFlush(view.getByTestId('native-my-file-remove-offline-f-1'));
  await waitFor(() => expect(offlineStore.removeNativeMyFileOffline).toHaveBeenCalledWith(17, 'f-1'));
  await waitFor(() => expect(view.queryByText('Офлайн')).toBeNull());
});

it('uses cached preview metadata offline without requesting a new preview grant', async () => {
  mockOfflineMode = true;
  const previewMetadata = { preview_kind: 'pdf', source_filename: 'report.pdf', pdf_filename: 'report.pdf' };
  (snapshotCache.readNativeSnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: { items: [readyFile], quota: null },
  });
  (snapshotCache.readNativeEntitySnapshot as jest.Mock).mockResolvedValue({
    savedAt: 1,
    data: { preview: previewMetadata },
  });

  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-preview-f-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-preview-f-1'));

  expect(myFilesApi.getMyFilePreview).not.toHaveBeenCalled();
  expect(transfers.downloadNativeMyFilePreview).toHaveBeenCalledWith(readyFile, previewMetadata);
});

it('creates a public link only with share permission and opens Android share', async () => {
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-more-f-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  await pressAndFlush(view.getByTestId('native-my-file-share-link-f-1'));
  await waitFor(() => expect(shareNativeText).toHaveBeenCalledWith(expect.objectContaining({ url: expect.stringContaining('/shared-files/public-token') })));
  expect(myFilesApi.createMyFileShare).toHaveBeenCalledWith('f-1', false);
});

it('uses the authenticated server preview for PDF without putting credentials in a URL', async () => {
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-preview-f-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-preview-f-1'));
  await waitFor(() => expect(myFilesApi.getMyFilePreview).toHaveBeenCalledWith('f-1'));
  expect(transfers.downloadNativeMyFilePreview).toHaveBeenCalledWith(
    readyFile,
    expect.objectContaining({ preview_kind: 'pdf' }),
  );
  expect(openNativeFile).toHaveBeenCalledWith(expect.objectContaining({ uri: 'file://preview.pdf' }), 'application/pdf');
});

it('shows a downloaded raster preview in an accessible native modal', async () => {
  const imageFile = {
    ...readyFile,
    original_file_name: 'photo.png',
    download_file_name: 'photo.png',
    mime_type: 'image/png',
    download_mime_type: 'image/png',
    preview_kind: 'image',
  };
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([imageFile]));
  (myFilesApi.getMyFilePreview as jest.Mock).mockResolvedValue({ preview_kind: 'image', source_filename: 'photo.png' });
  (transfers.downloadNativeMyFilePreview as jest.Mock).mockResolvedValue({ file: { uri: 'file://preview.png' }, mimeType: 'image/png' });
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-preview-f-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-preview-f-1'));
  await waitFor(() => expect(view.getByTestId('native-my-file-preview-image')).toBeTruthy());
  fireEvent.press(view.getByTestId('native-my-file-preview-close'));
  await waitFor(() => expect(view.queryByTestId('native-my-file-preview-image')).toBeNull());
});

it('renders small clean text as inert native text instead of HTML or JavaScript', async () => {
  const textFile = {
    ...readyFile,
    original_file_name: 'notes.html',
    download_file_name: 'notes.html',
    mime_type: 'text/html',
    download_mime_type: 'text/html',
    original_size_bytes: 64,
    preview_kind: 'unsupported',
    preview_available: false,
    preview_status: 'unsupported',
  };
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([textFile]));
  (transfers.downloadNativeMyFile as jest.Mock).mockResolvedValue({ uri: 'file://notes.html' });
  (transfers.readNativeMyFileTextPreview as jest.Mock).mockResolvedValue('<script>bad()</script>');
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-preview-f-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-preview-f-1'));
  await waitFor(() => expect(view.getByTestId('native-my-file-preview-text')).toBeTruthy());
  expect(view.getByText('<script>bad()</script>')).toBeTruthy();
  expect(myFilesApi.getMyFilePreview).not.toHaveBeenCalled();
});

it('offers public-link rotation only after confirmation and reports its expiry', async () => {
  jest.spyOn(Alert, 'alert');
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([{ ...readyFile, is_shared: true, share_expires_at: readyFile.expires_at }]));
  (myFilesApi.createMyFileShare as jest.Mock).mockResolvedValue({ token: 'rotated-token', expires_at: readyFile.expires_at });
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText(/Публичная ссылка действует до/)).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  fireEvent.press(view.getByTestId('native-my-file-rotate-link-f-1'));
  expect(Alert.alert).toHaveBeenCalledWith(
    'Создать новую ссылку?',
    expect.stringContaining('Предыдущая публичная ссылка сразу перестанет работать'),
    expect.arrayContaining([expect.objectContaining({ text: 'Создать новую', onPress: expect.any(Function) })]),
  );
  expect(myFilesApi.createMyFileShare).not.toHaveBeenCalled();
});

it('streams picked files with the selected retention and refreshes the list', async () => {
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValue([{ uri: 'file://a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 }]);
  (transfers.uploadNativeMyFile as jest.Mock).mockResolvedValue({ ...readyFile, id: 'f-2', status: 'queued' });
  const view = await render(<NativeMyFilesScreen />);
  expect(view.queryByTestId('native-my-files-upload')).toBeNull();
  await pressAndFlush(view.getByTestId('native-my-files-open-upload'));
  // Submit stays disabled while nothing is staged or the retention is unset.
  expect(view.getByTestId('native-my-files-upload').props.accessibilityState.disabled).toBe(true);
  await pressAndFlush(view.getByTestId('native-my-files-upload'));
  expect(transfers.pickNativeMyFiles).not.toHaveBeenCalled();
  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await waitFor(() => expect(transfers.pickNativeMyFiles).toHaveBeenCalled());
  await waitFor(() => expect(view.getByTestId('native-my-files-pending-list')).toBeTruthy());
  // Files staged, but the term is still missing: submit must not fire.
  expect(view.getByTestId('native-my-files-upload').props.accessibilityState.disabled).toBe(true);
  await pressAndFlush(view.getByTestId('native-my-files-upload'));
  expect(transfers.uploadNativeMyFile).not.toHaveBeenCalled();
  await pressAndFlush(view.getByText('7 дней'));
  expect(view.getByTestId('native-my-files-upload').props.accessibilityState.disabled).toBe(false);
  expect(view.getByText('Загрузить 1 файл на 7 дней')).toBeTruthy();
  await pressAndFlush(view.getByTestId('native-my-files-upload'));
  await waitFor(() => expect(transfers.uploadNativeMyFile).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'a.txt' }),
    7,
    expect.objectContaining({ signal: expect.anything(), onProgress: expect.any(Function) }),
  ));
  await waitFor(() => expect(view.getByText(/Файлов добавлено в очередь: 1/)).toBeTruthy());
});

it('uploads picked files in parallel and keeps the list refresh', async () => {
  const picked = [
    { uri: 'file://a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 },
    { uri: 'file://b.txt', name: 'b.txt', mimeType: 'text/plain', size: 10 },
    { uri: 'file://c.txt', name: 'c.txt', mimeType: 'text/plain', size: 10 },
  ];
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValue(picked);
  const pending: { name: string; resolve: (value: unknown) => void }[] = [];
  (transfers.uploadNativeMyFile as jest.Mock).mockImplementation((file: { name: string }) =>
    new Promise((resolve) => { pending.push({ name: file.name, resolve }); }));
  const view = await render(<NativeMyFilesScreen />);
  await pressAndFlush(view.getByTestId('native-my-files-open-upload'));
  await pressAndFlush(view.getByText('1 день'));
  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await waitFor(() => expect(view.getByTestId('native-my-files-pending-list')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-files-upload'));
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(transfers.uploadNativeMyFile).toHaveBeenCalledTimes(2);
  await act(async () => {
    pending.forEach((entry) => entry.resolve({ ...readyFile, status: 'queued' }));
    await Promise.resolve();
  });
  await waitFor(() => expect(pending).toHaveLength(3));
  await act(async () => {
    pending[2].resolve({ ...readyFile, status: 'queued' });
    await Promise.resolve();
  });
  await waitFor(() => expect(view.getByText(/Файлов добавлено в очередь: 3/)).toBeTruthy());
});

it('packs a selected Android folder as ZIP and uploads the resulting archive', async () => {
  (transfers.pickNativeMyFilesFolder as jest.Mock).mockResolvedValue({
    uri: 'file://folder.zip', name: 'Проект.zip', mimeType: 'application/zip', size: 120,
  });
  (transfers.uploadNativeMyFile as jest.Mock).mockResolvedValue({ ...readyFile, id: 'f-folder', status: 'queued' });
  const view = await render(<NativeMyFilesScreen />);
  await pressAndFlush(view.getByTestId('native-my-files-open-upload'));
  await pressAndFlush(view.getByText('1 день'));
  await pressAndFlush(view.getByTestId('native-my-files-add-folder'));
  await waitFor(() => expect(view.getByTestId('native-my-files-pending-list')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-files-upload'));
  await waitFor(() => expect(transfers.uploadNativeMyFile).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'Проект.zip', mimeType: 'application/zip' }),
    1,
    expect.objectContaining({ signal: expect.anything(), onProgress: expect.any(Function) }),
  ));
});

it('extends the file retention through the sheet with disabled shortening options', async () => {
  const expiresSoon = new Date(Date.now() + 5 * 86_400_000).toISOString();
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([
    { ...readyFile, retention_days: 7, expires_at: expiresSoon },
  ]));
  (myFilesApi.updateMyFilesRetention as jest.Mock).mockResolvedValue({
    updated: 1,
    results: [{ file_id: 'f-1', ok: true, expires_at: '2026-10-01T00:00:00Z', retention_days: 30 }],
  });
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-more-f-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  await pressAndFlush(view.getByTestId('native-my-file-retention-action-f-1'));
  // 1 и 3 дня сокращают текущий 5-дневный срок — недоступны; «Навсегда» доступно всегда.
  expect(view.getByTestId('native-my-files-retention-sheet-1').props.accessibilityState.disabled).toBe(true);
  expect(view.getByTestId('native-my-files-retention-sheet-3').props.accessibilityState.disabled).toBe(true);
  expect(view.getByTestId('native-my-files-retention-sheet-0').props.accessibilityState.disabled).toBeFalsy();
  // Ничего не предвыбрано: подтверждение недоступно до выбора срока.
  expect(view.getByTestId('native-my-files-retention-confirm').props.accessibilityState.disabled).toBe(true);
  await pressAndFlush(view.getByTestId('native-my-files-retention-sheet-30'));
  expect(view.getByTestId('native-my-files-retention-confirm').props.accessibilityState.disabled).toBe(false);
  await pressAndFlush(view.getByTestId('native-my-files-retention-confirm'));
  await waitFor(() => expect(myFilesApi.updateMyFilesRetention).toHaveBeenCalledWith(['f-1'], 30));
  await waitFor(() => expect(view.getByText('Срок хранения продлён.')).toBeTruthy());
});

it('surfaces per-file retention errors instead of a success notice', async () => {
  (myFilesApi.updateMyFilesRetention as jest.Mock).mockResolvedValue({
    updated: 0,
    results: [{ file_id: 'f-1', ok: false, error: 'would_shorten' }],
  });
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-more-f-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  await pressAndFlush(view.getByTestId('native-my-file-retention-action-f-1'));
  await pressAndFlush(view.getByTestId('native-my-files-retention-sheet-0'));
  await pressAndFlush(view.getByTestId('native-my-files-retention-confirm'));
  await waitFor(() => expect(view.getByText(/новый срок короче текущего/)).toBeTruthy());
  expect(view.queryByText('Срок хранения продлён.')).toBeNull();
});

it('requests the expiring filter from the server and post-filters client-side', async () => {
  const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([
    { ...readyFile, id: 'f-1', original_file_name: 'report.pdf', download_file_name: 'report.pdf', retention_days: 1, expires_at: soon },
    { ...readyFile, id: 'f-2', original_file_name: 'archive.zip', download_file_name: 'archive.zip', retention_days: 30, expires_at: null },
  ]));
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('archive.zip')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-files-expiring-filter'));
  await waitFor(() => expect(myFilesApi.listMyFiles).toHaveBeenLastCalledWith(expect.objectContaining({ expiring: true })));
  // Клиентская страховка: файл без близкого срока скрыт, даже если сервер вернул всё подряд.
  await waitFor(() => expect(view.queryByText('archive.zip')).toBeNull());
  expect(view.getByText('report.pdf')).toBeTruthy();
});

it('stages files before upload and supports removing them from the list', async () => {
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValue([{ uri: 'file://a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 }]);
  const view = await render(<NativeMyFilesScreen />);
  await pressAndFlush(view.getByTestId('native-my-files-open-upload'));
  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await waitFor(() => expect(view.getByText('a.txt')).toBeTruthy());
  await pressAndFlush(view.getByText('1 день'));
  expect(view.getByText('Загрузить 1 файл на 1 день')).toBeTruthy();
  await pressAndFlush(view.getByTestId('native-my-files-pending-remove-0'));
  await waitFor(() => expect(view.queryByText('a.txt')).toBeNull());
  expect(view.getByText('Загрузить файлы')).toBeTruthy();
  expect(view.getByTestId('native-my-files-upload').props.accessibilityState.disabled).toBe(true);
});

it('deduplicates repeated picks by exact name+size despite fresh cache URIs', async () => {
  (transfers.pickNativeMyFiles as jest.Mock)
    .mockResolvedValueOnce([
      { uri: 'file://cache/first-uuid/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 },
      { uri: 'file://cache/duplicate-in-one-pick/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 },
      { uri: 'file://cache/larger/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 11 },
    ])
    .mockResolvedValueOnce([{ uri: 'file://cache/second-uuid/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 }]);
  const view = await render(<NativeMyFilesScreen />);
  await pressAndFlush(view.getByTestId('native-my-files-open-upload'));

  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await waitFor(() => expect(view.getByTestId('native-my-files-pending-remove-1')).toBeTruthy());
  expect(view.getByTestId('native-my-files-pending-remove-0')).toBeTruthy();
  // Same name with another size is a distinct fingerprint and remains staged.
  expect(view.getByTestId('native-my-files-pending-remove-1')).toBeTruthy();
  expect(view.queryByTestId('native-my-files-pending-remove-2')).toBeNull();

  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await waitFor(() => expect(transfers.pickNativeMyFiles).toHaveBeenCalledTimes(2));

  expect(view.getByTestId('native-my-files-pending-remove-0')).toBeTruthy();
  expect(view.getByTestId('native-my-files-pending-remove-1')).toBeTruthy();
  expect(view.queryByTestId('native-my-files-pending-remove-2')).toBeNull();
});

it('keeps retriable upload failures staged and retries with the same picker URIs', async () => {
  const picked = { uri: 'file://cache/upload-uuid/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 };
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValue([picked]);
  (transfers.uploadNativeMyFile as jest.Mock)
    .mockRejectedValueOnce(Object.assign(new Error('Network Error'), { isAxiosError: true, code: 'ERR_NETWORK' }))
    .mockResolvedValueOnce({ ...readyFile, id: 'f-retry', status: 'queued' });
  const view = await render(<NativeMyFilesScreen />);
  await pressAndFlush(view.getByTestId('native-my-files-open-upload'));
  await pressAndFlush(view.getByText('7 дней'));
  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await waitFor(() => expect(view.getByTestId('native-my-files-pending-list')).toBeTruthy());

  await pressAndFlush(view.getByTestId('native-my-files-upload'));

  await waitFor(() => expect(view.getByTestId('native-my-files-upload-retry-state')).toBeTruthy());
  expect(view.getByText('a.txt')).toBeTruthy();
  expect(view.getByText('Повторить')).toBeTruthy();

  await pressAndFlush(view.getByTestId('native-my-files-upload'));

  await waitFor(() => expect(transfers.uploadNativeMyFile).toHaveBeenCalledTimes(2));
  expect(transfers.uploadNativeMyFile).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ uri: picked.uri, name: picked.name, size: picked.size }),
    7,
    expect.objectContaining({ signal: expect.anything(), onProgress: expect.any(Function) }),
  );
  await waitFor(() => expect(view.getByText(/Файлов добавлено в очередь: 1/)).toBeTruthy());
  expect(view.queryByTestId('native-my-files-pending-list')).toBeNull();
});

it('clears staged files after user cancellation instead of offering retry', async () => {
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValue([{ uri: 'file://cache/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 }]);
  (transfers.uploadNativeMyFile as jest.Mock).mockImplementationOnce(
    (_file: unknown, _retention: number, options: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('Upload aborted'), { name: 'AbortError' }));
      }, { once: true });
    }),
  );
  const view = await render(<NativeMyFilesScreen />);
  await pressAndFlush(view.getByTestId('native-my-files-open-upload'));
  await pressAndFlush(view.getByText('7 дней'));
  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await waitFor(() => expect(view.getByTestId('native-my-files-pending-list')).toBeTruthy());

  await pressAndFlush(view.getByTestId('native-my-files-upload'));
  await waitFor(() => expect(view.getByText('Отмена')).toBeTruthy());
  await pressAndFlush(view.getByText('Отмена'));

  await waitFor(() => expect(view.getByText(/Загрузка отменена/)).toBeTruthy());
  expect(view.queryByTestId('native-my-files-pending-list')).toBeNull();
  expect(view.queryByTestId('native-my-files-upload-retry-state')).toBeNull();
  expect(view.queryByText('Повторить')).toBeNull();
});

it('clears staged files after a non-retriable protocol failure instead of offering retry', async () => {
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValue([{ uri: 'file://cache/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 }]);
  (transfers.uploadNativeMyFile as jest.Mock).mockRejectedValueOnce(
    Object.assign(new Error('server broke the upload contract'), { isMyFileUploadProtocolError: true }),
  );
  const view = await render(<NativeMyFilesScreen />);
  await pressAndFlush(view.getByTestId('native-my-files-open-upload'));
  await pressAndFlush(view.getByText('7 дней'));
  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await waitFor(() => expect(view.getByTestId('native-my-files-pending-list')).toBeTruthy());

  await pressAndFlush(view.getByTestId('native-my-files-upload'));

  await waitFor(() => expect(view.getByText(/server broke the upload contract/)).toBeTruthy());
  expect(view.queryByTestId('native-my-files-pending-list')).toBeNull();
  expect(view.queryByTestId('native-my-files-upload-retry-state')).toBeNull();
  expect(view.queryByText('Повторить')).toBeNull();
});

it('activates the expiring filter when the screen is opened with the deep-link param', async () => {
  mockedUseLocalSearchParams.mockReturnValue({ expiring: '1' });
  const view = await render(<NativeMyFilesScreen />);

  await waitFor(() => expect(view.getByTestId('native-my-files-expiring-filter').props.accessibilityState.selected).toBe(true));
  await waitFor(() => expect(myFilesApi.listMyFiles).toHaveBeenLastCalledWith(expect.objectContaining({ expiring: true })));
});

it('does not load data without read permission or expose a web fallback', async () => {
  mockPermissions = [];
  const denied = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(denied.getByText('Нет доступа')).toBeTruthy());
  expect(myFilesApi.listMyFiles).not.toHaveBeenCalled();
  await denied.unmount();

  mockPermissions = ['my_files.read'];
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-files-list')).toBeTruthy());
  expect(view.queryByTestId('native-my-files-open-web')).toBeNull();
});

it('polls without rereading the cache, skips overlapping polls and stops on blur', async () => {
  jest.useFakeTimers();
  const initialState = AppState.currentState;
  AppState.currentState = 'active';
  let focused = true;
  const focus = jest.spyOn(require('expo-router') as typeof import('expo-router'), 'useFocusEffect').mockImplementation((callback) => {
    useEffect(() => focused ? callback() : undefined, [callback, focused]);
  });
  try {
    (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([{ ...readyFile, status: 'processing' }]));
    const view = await render(<NativeMyFilesScreen />);
    await waitFor(() => expect(myFilesApi.listMyFiles).toHaveBeenCalledTimes(1));
    await act(async () => { jest.advanceTimersByTime(4_000); });
    expect(myFilesApi.listMyFiles).toHaveBeenCalledTimes(2);
    expect(snapshotCache.readNativeSnapshot).toHaveBeenCalledTimes(1);
    let finish: (value: unknown) => void = () => {};
    (myFilesApi.listMyFiles as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => { jest.advanceTimersByTime(4_000); });
    await act(async () => { jest.advanceTimersByTime(12_000); });
    expect(myFilesApi.listMyFiles).toHaveBeenCalledTimes(3);
    focused = false;
    await view.rerender(<NativeMyFilesScreen />);
    await act(async () => { finish(listPayload([{ ...readyFile, original_file_name: 'obsolete.pdf', download_file_name: 'obsolete.pdf' }])); jest.advanceTimersByTime(12_000); });
    expect(myFilesApi.listMyFiles).toHaveBeenCalledTimes(3);
    expect(view.queryByText('obsolete.pdf')).toBeNull();
    await act(async () => { jest.advanceTimersByTime(3_900); });
    focused = true;
    await view.rerender(<NativeMyFilesScreen />);
    await act(async () => { jest.advanceTimersByTime(100); });
    expect(myFilesApi.listMyFiles).toHaveBeenCalledTimes(4);
    await act(async () => { jest.advanceTimersByTime(3_900); });
    expect(myFilesApi.listMyFiles).toHaveBeenCalledTimes(5);
    await view.unmount();
  } finally { focus.mockRestore(); AppState.currentState = initialState; jest.useRealTimers(); }
});

it('does not let an older response overwrite an explicit refresh', async () => {
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('report.pdf')).toBeTruthy());
  let finish: (value: unknown) => void = () => {};
  (myFilesApi.listMyFiles as jest.Mock)
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(listPayload([{ ...readyFile, original_file_name: 'new.pdf', download_file_name: 'new.pdf' }]));
  await act(async () => { fireEvent(view.getByTestId('native-my-files-list'), 'refresh'); });
  await act(async () => { fireEvent(view.getByTestId('native-my-files-list'), 'refresh'); });
  await waitFor(() => expect(view.getByText('new.pdf')).toBeTruthy());
  await act(async () => { finish(listPayload([{ ...readyFile, original_file_name: 'obsolete.pdf', download_file_name: 'obsolete.pdf' }])); });
  expect(view.getByText('new.pdf')).toBeTruthy();
  expect(view.queryByText('obsolete.pdf')).toBeNull();
});

it('expands and collapses the full filename without loading data again', async () => {
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('report.pdf')).toBeTruthy());
  expect(view.queryByTestId('native-my-file-expand-f-1')).toBeNull();
  const nameMeasure = view.getByTestId('native-my-file-name-measure-f-1', { includeHiddenElements: true });
  fireEvent(nameMeasure, 'textLayout', { nativeEvent: { lines: [{}, {}, {}] } });
  const calls = (myFilesApi.listMyFiles as jest.Mock).mock.calls.length;
  const expander = await waitFor(() => view.getByTestId('native-my-file-expand-f-1'));
  await fireEvent.press(expander);
  expect(view.getByTestId('native-my-file-expand-f-1').props.accessibilityState.expanded).toBe(true);
  await fireEvent.press(view.getByTestId('native-my-file-expand-f-1'));
  expect(view.getByTestId('native-my-file-expand-f-1').props.accessibilityState.expanded).toBe(false);
  expect(myFilesApi.listMyFiles).toHaveBeenCalledTimes(calls);
  await view.unmount();
});

it('does not offer download or sharing for a blocked file reported as ready', async () => {
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([{ ...readyFile, security_scan_status: 'blocked' }]));
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('Заблокирован проверкой безопасности')).toBeTruthy());
  expect(view.queryByTestId('native-my-file-open-f-1')).toBeNull();
  expect(view.queryByTestId('native-my-file-share-file-f-1')).toBeNull();
  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  expect(view.queryByTestId('native-my-file-save-offline-f-1')).toBeNull();
  expect(view.queryByTestId('native-my-file-share-link-f-1')).toBeNull();
  expect(view.getByTestId('native-my-file-delete-f-1')).toBeTruthy();
  await view.unmount();
});

it.each(['failed', 'blocked'])('allows removing an existing local copy of a %s file', async (state) => {
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([{ ...readyFile, status: state === 'failed' ? 'failed' : 'ready', security_scan_status: state === 'blocked' ? 'blocked' : 'clean' }]));
  (offlineStore.getNativeMyFilesOfflineIds as jest.Mock).mockResolvedValue(new Set(['f-1']));
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-more-f-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  await pressAndFlush(view.getByTestId('native-my-file-remove-offline-f-1'));
  expect(offlineStore.removeNativeMyFileOffline).toHaveBeenCalledWith(17, 'f-1');
  expect(myFilesApi.deleteMyFile).not.toHaveBeenCalled();
  await view.unmount();
});

it('does not report a list failure when only quota loading failed', async () => {
  (myFilesApi.listMyFiles as jest.Mock).mockResolvedValue(listPayload([]));
  (myFilesApi.getMyFilesQuota as jest.Mock).mockRejectedValue(new Error('Synthetic quota failure'));
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('Файлов пока нет')).toBeTruthy());
  expect(view.queryByText('Список не загрузился')).toBeNull();
  await view.unmount();
});

it('shows an actual list failure and clears it after retry succeeds', async () => {
  (myFilesApi.listMyFiles as jest.Mock).mockRejectedValueOnce(new Error('Synthetic list failure')).mockResolvedValue(listPayload());
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('Список не загрузился')).toBeTruthy());
  await fireEvent.press(view.getByLabelText('Обновить список файлов'));
  await waitFor(() => expect(view.getByText('Файлов пока нет')).toBeTruthy());
  expect(view.queryByText('Список не загрузился')).toBeNull();
  await view.unmount();
});

it.each(['unmount', 'offline'])('does not upload a late picker result after %s', async (change) => {
  let finish!: (value: unknown) => void;
  (transfers.pickNativeMyFiles as jest.Mock).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = await render(<NativeMyFilesScreen />);
  await fireEvent.press(view.getByTestId('native-my-files-open-upload'));
  await fireEvent.press(view.getByText('7 дней'));
  await fireEvent.press(view.getByTestId('native-my-files-add-files'));
  if (change === 'unmount') await view.unmount();
  else { mockOfflineMode = true; await view.rerender(<NativeMyFilesScreen />); }
  await act(async () => { finish([{ uri: 'file://synthetic.txt', name: 'synthetic.txt', size: 10, mimeType: 'text/plain' }]); });
  expect(transfers.uploadNativeMyFile).not.toHaveBeenCalled();
  if (change !== 'unmount') await view.unmount();
});

it.each(['unmount', 'account'])('does not open a delayed file after %s', async (change) => {
  let finish!: (value: unknown) => void;
  (transfers.downloadNativeMyFile as jest.Mock).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = await render(<NativeMyFilesScreen />);
  await fireEvent.press(view.getByTestId('native-my-file-open-f-1'));
  if (change === 'unmount') await view.unmount();
  else { mockUserId = 18; await view.rerender(<NativeMyFilesScreen />); }
  await act(async () => { finish({ uri: 'file://synthetic.pdf' }); });
  expect(openNativeFile).not.toHaveBeenCalled();
  if (change !== 'unmount') await view.unmount();
});

it('does not present a delayed share link after leaving the screen', async () => {
  let finish!: (value: unknown) => void;
  (myFilesApi.createMyFileShare as jest.Mock).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = await render(<NativeMyFilesScreen />);
  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  await fireEvent.press(view.getByTestId('native-my-file-share-link-f-1'));
  await view.unmount();
  await act(async () => { finish({ token: 'synthetic-public-token', expires_at: readyFile.expires_at }); });
  expect(shareNativeText).not.toHaveBeenCalled();
});

const folderA = {
  id: 'd-1', name: 'Документы', parent_id: null, file_count: 2,
  is_shared: false, is_favorite: false, created_at: null, updated_at: null,
};

it('navigates into a folder and back through breadcrumbs', async () => {
  (myFilesApi.listMyFiles as jest.Mock)
    .mockResolvedValueOnce(listPayload([readyFile], [folderA]))
    .mockResolvedValueOnce(listPayload([{ ...readyFile, id: 'f-9', original_file_name: 'inside.txt', download_file_name: 'inside.txt', folder_id: 'd-1' }], [], {
      breadcrumbs: [folderA], folder: folderA,
    }))
    .mockResolvedValue(listPayload([readyFile], [folderA]));
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-folder-d-1')).toBeTruthy());

  await pressAndFlush(view.getByTestId('native-my-folder-open-d-1'));

  await waitFor(() => expect(view.getByText('inside.txt')).toBeTruthy());
  expect(myFilesApi.listMyFiles).toHaveBeenLastCalledWith(expect.objectContaining({ folderId: 'd-1' }));
  expect(view.getByTestId('native-my-files-breadcrumb-root')).toBeTruthy();

  await pressAndFlush(view.getByTestId('native-my-files-breadcrumb-root'));

  await waitFor(() => expect(view.getByText('report.pdf')).toBeTruthy());
  expect(myFilesApi.listMyFiles).toHaveBeenLastCalledWith(expect.objectContaining({ folderId: null }));
});

it('creates a folder through the prompt sheet inside the current folder', async () => {
  (myFilesApi.listMyFiles as jest.Mock)
    .mockResolvedValueOnce(listPayload([readyFile], [], {
      breadcrumbs: [folderA], folder: folderA,
    }));
  (myFilesApi.createMyFileFolder as jest.Mock).mockResolvedValue({ ...folderA, id: 'd-9', name: 'Новая папка', parent_id: 'd-1' });
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByText('report.pdf')).toBeTruthy());

  await pressAndFlush(view.getByTestId('native-my-files-create-folder'));
  await fireEvent.changeText(view.getByTestId('native-my-files-prompt-input'), 'Новая папка');
  await pressAndFlush(view.getByTestId('native-my-files-prompt-submit'));

  await waitFor(() => expect(myFilesApi.createMyFileFolder).toHaveBeenCalledWith({ name: 'Новая папка', parentId: null }));
  await waitFor(() => expect(view.getByText('Новая папка')).toBeTruthy());
});

it('restores and permanently removes trash entries', async () => {
  jest.spyOn(Alert, 'alert');
  (myFilesApi.listMyFilesTrash as jest.Mock).mockResolvedValue({ items: [readyFile], folders: [folderA] });
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-files-list')).toBeTruthy());

  await pressAndFlush(view.getByTestId('native-my-files-view-picker'));
  await pressAndFlush(view.getByTestId('native-my-files-view-trash'));

  await waitFor(() => expect(myFilesApi.listMyFilesTrash).toHaveBeenCalled());
  await waitFor(() => expect(view.getByTestId('native-my-file-more-f-1')).toBeTruthy());

  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  await pressAndFlush(view.getByTestId('native-my-file-restore-f-1'));
  await waitFor(() => expect(myFilesApi.restoreMyFile).toHaveBeenCalledWith('f-1'));

  await pressAndFlush(view.getByTestId('native-my-folder-more-d-1'));
  await pressAndFlush(view.getByTestId('native-my-folder-purge-d-1'));
  const alertArgs = jest.mocked(Alert.alert).mock.calls.at(-1);
  const destructive = alertArgs?.[2]?.find((button) => button.style === 'destructive');
  await act(async () => { destructive?.onPress?.(); await Promise.resolve(); });
  await waitFor(() => expect(myFilesApi.purgeMyFileFolder).toHaveBeenCalledWith('d-1'));
});

it('moves a file into a picked folder', async () => {
  (myFilesApi.listMyFileFolders as jest.Mock).mockResolvedValue([folderA]);
  (myFilesApi.updateMyFile as jest.Mock).mockResolvedValue({ ...readyFile, folder_id: 'd-1' });
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-file-more-f-1')).toBeTruthy());

  await pressAndFlush(view.getByTestId('native-my-file-more-f-1'));
  await pressAndFlush(view.getByTestId('native-my-file-move-f-1'));
  await waitFor(() => expect(view.getByTestId('native-my-files-move-folder-d-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-files-move-folder-d-1'));

  await waitFor(() => expect(myFilesApi.updateMyFile).toHaveBeenCalledWith('f-1', { folderId: 'd-1' }));
});

it('uploads into the currently open folder', async () => {
  (myFilesApi.listMyFiles as jest.Mock)
    .mockResolvedValueOnce(listPayload([], [folderA]))
    .mockResolvedValue(listPayload([], [], { breadcrumbs: [folderA], folder: folderA }));
  (transfers.pickNativeMyFiles as jest.Mock).mockResolvedValue([{ uri: 'file://a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10 }]);
  (transfers.uploadNativeMyFile as jest.Mock).mockResolvedValue({ ...readyFile, id: 'f-9', folder_id: 'd-1' });
  const view = await render(<NativeMyFilesScreen />);
  await waitFor(() => expect(view.getByTestId('native-my-folder-d-1')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-folder-open-d-1'));
  await waitFor(() => expect(myFilesApi.listMyFiles).toHaveBeenLastCalledWith(expect.objectContaining({ folderId: 'd-1' })));

  await pressAndFlush(view.getByTestId('native-my-files-open-upload'));
  await pressAndFlush(view.getByText('1 день'));
  await pressAndFlush(view.getByTestId('native-my-files-add-files'));
  await waitFor(() => expect(view.getByTestId('native-my-files-pending-list')).toBeTruthy());
  await pressAndFlush(view.getByTestId('native-my-files-upload'));

  await waitFor(() => expect(transfers.uploadNativeMyFile).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'a.txt' }),
    1,
    expect.objectContaining({ folderId: 'd-1' }),
  ));
});

it('lists pinned files without a folder snapshot and uses only local open and remove actions',async()=>{
 mockOfflineMode=true;
 (offlineStore.listNativeMyFilesOffline as jest.Mock).mockResolvedValue([{...readyFile,folder_id:'nested-folder'}]);
 (offlineStore.getNativeMyFilesOfflineIds as jest.Mock).mockResolvedValue(new Set([readyFile.id]));
 (offlineStore.getNativeMyFilesOfflineFile as jest.Mock).mockResolvedValue({uri:'file:///document/offline.pdf'});
 const v=await render(<NativeMyFilesScreen/>);
 await pressAndFlush(v.getByTestId('native-my-files-view-picker'));
 await pressAndFlush(v.getByTestId('native-my-files-view-offline'));
 await waitFor(()=>expect(v.getByText('report.pdf')).toBeTruthy());
 expect(myFilesApi.listMyFiles).not.toHaveBeenCalled();
 expect(v.queryByTestId('native-my-files-open-upload')).toBeNull();
 await pressAndFlush(v.getByTestId('native-my-file-open-f-1'));
 await waitFor(()=>expect(openNativeFile).toHaveBeenCalledWith(expect.objectContaining({uri:'file:///document/offline.pdf'}),'application/pdf'));
 expect(transfers.downloadNativeMyFile).not.toHaveBeenCalled();
 await pressAndFlush(v.getByTestId('native-my-file-share-file-f-1'));
 await waitFor(()=>expect(shareNativeFile).toHaveBeenCalledWith(expect.objectContaining({uri:'file:///document/offline.pdf'}),'report.pdf','application/pdf'));
 await pressAndFlush(v.getByTestId('native-my-file-more-f-1'));
 expect(v.queryByTestId('native-my-file-delete-f-1')).toBeNull();
 expect(v.queryByTestId('native-my-file-share-link-f-1')).toBeNull();
 await pressAndFlush(v.getByTestId('native-my-file-remove-offline-f-1'));
 await waitFor(()=>expect(v.queryByText('report.pdf')).toBeNull());
 expect(myFilesApi.deleteMyFile).not.toHaveBeenCalled();
 await v.unmount();
});
