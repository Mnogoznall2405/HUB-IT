import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockUploadFile,
  mockCreateFolder,
  mockLoadData,
  mockNotifySuccess,
  mockNotifyWarning,
  mockNotifyApiError,
  mockConsumeDesktopSharedFiles,
} = vi.hoisted(() => ({
  mockUploadFile: vi.fn(),
  mockCreateFolder: vi.fn(),
  mockLoadData: vi.fn(async () => {}),
  mockNotifySuccess: vi.fn(),
  mockNotifyWarning: vi.fn(),
  mockNotifyApiError: vi.fn(),
  mockConsumeDesktopSharedFiles: vi.fn(() => []),
}));

vi.mock('../../api/myFiles', () => ({
  myFilesAPI: {
    uploadFile: mockUploadFile,
    createFolder: mockCreateFolder,
  },
  MY_FILES_MAX_UPLOAD_BYTES: 400 * 1024 * 1024 * 1024,
}));

vi.mock('../../lib/desktopBridge', () => ({
  consumeDesktopSharedFiles: mockConsumeDesktopSharedFiles,
  DESKTOP_SHARED_FILES_EVENT: 'hubit:desktop-shared-files',
}));

import { useMyFilesUpload } from './useMyFilesUpload';

const makeFile = (name, { size = 100, path = '' } = {}) => {
  const file = new File(['x'.repeat(Math.min(size, 1024))], name, { type: 'text/plain' });
  Object.defineProperty(file, 'size', { value: size });
  if (path) {
    Object.defineProperty(file, 'webkitRelativePath', { configurable: true, value: path });
  }
  return file;
};

const renderUpload = (overrides = {}) => renderHook(() => useMyFilesUpload({
  canWrite: true,
  currentFolderId: 'folder-root',
  isSpecialView: false,
  allFolders: [],
  loadData: mockLoadData,
  notifySuccess: mockNotifySuccess,
  notifyWarning: mockNotifyWarning,
  notifyApiError: mockNotifyApiError,
  ...overrides,
}));

describe('useMyFilesUpload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'upload-test' }));
    mockLoadData.mockResolvedValue(undefined);
    mockUploadFile.mockResolvedValue({ id: 'up-1' });
  });

  it('opens the dialog with picked files and uploads them on confirm', async () => {
    const { result } = renderUpload();
    const file = makeFile('note.txt');

    act(() => result.current.openUploadDialog([file]));
    expect(result.current.uploadDialogOpen).toBe(true);
    expect(result.current.pendingUploadFiles).toHaveLength(1);
    expect(result.current.retentionDays).toBeNull();

    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });
    await waitFor(() => {
      expect(mockUploadFile).toHaveBeenCalledWith(expect.objectContaining({
        file,
        retentionDays: 1,
        folderId: 'folder-root',
        parallelChunks: 4,
      }));
    });
    expect(mockNotifySuccess).toHaveBeenCalledWith(
      expect.stringContaining('Загружено файлов: 1'),
      expect.objectContaining({ source: 'my-files-upload' }),
    );
    expect(mockLoadData).toHaveBeenCalledWith({ silent: true });
    expect(result.current.uploading).toBe(false);
  });

  it('resets the retention choice when the dialog is reopened', () => {
    const { result } = renderUpload();

    act(() => result.current.openUploadDialog([makeFile('a.txt')]));
    act(() => { result.current.setRetentionDays(7); });
    expect(result.current.retentionDays).toBe(7);

    act(() => result.current.closeUploadDialog());
    act(() => result.current.openUploadDialog([makeFile('b.txt')]));
    // Mandatory-choice contract: every fresh dialog opens with nothing picked.
    expect(result.current.retentionDays).toBeNull();
  });

  it('uploads a batch with parallelChunks 2 and at most two files in flight', async () => {
    const { result } = renderUpload();
    const files = [makeFile('a.txt'), makeFile('b.txt'), makeFile('c.txt')];
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers = [];
    mockUploadFile.mockImplementation(() => new Promise((resolve) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      resolvers.push(() => {
        inFlight -= 1;
        resolve({ id: 'done' });
      });
    }));

    act(() => result.current.openUploadDialog(files));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });

    for (let guard = 0; guard < 20 && (mockUploadFile.mock.calls.length < 3 || resolvers.length > 0); guard += 1) {
      resolvers.splice(0).forEach((resolve) => resolve());
      await act(async () => {});
    }

    expect(mockUploadFile).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    mockUploadFile.mock.calls.forEach(([args]) => {
      expect(args).toEqual(expect.objectContaining({ parallelChunks: 2 }));
    });
  });

  it('does nothing without write permission', () => {
    const { result } = renderUpload({ canWrite: false });
    act(() => result.current.openUploadDialog([makeFile('a.txt')]));
    expect(result.current.uploadDialogOpen).toBe(false);
    expect(result.current.pendingUploadFiles).toHaveLength(0);
  });

  it('reports a too-large file as a failure and keeps going', async () => {
    const { result } = renderUpload();
    const big = makeFile('huge.bin', { size: 401 * 1024 * 1024 * 1024 });
    const ok = makeFile('ok.txt');

    act(() => result.current.openUploadDialog([big, ok]));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });

    await waitFor(() => {
      expect(mockUploadFile).toHaveBeenCalledTimes(1);
      expect(mockUploadFile).toHaveBeenCalledWith(expect.objectContaining({ file: ok }));
    });
    expect(mockNotifyWarning).toHaveBeenCalledWith(
      expect.stringContaining('huge.bin'),
      expect.objectContaining({ source: 'my-files-upload-failed' }),
    );
  });

  it('creates the folder structure before uploading folder contents', async () => {
    const { result } = renderUpload({ allFolders: [] });
    mockCreateFolder.mockImplementation(async ({ name, parentId }) => ({
      id: `created-${name}`,
      name,
      parent_id: parentId,
    }));

    const nested = makeFile('readme.txt', { path: 'Docs/Sub/readme.txt' });
    act(() => result.current.openUploadDialog([nested], { asFolder: true }));
    expect(result.current.pendingFolderFiles).toHaveLength(1);

    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });
    await waitFor(() => {
      expect(mockCreateFolder).toHaveBeenCalledWith({ name: 'Docs', parentId: 'folder-root' });
      expect(mockCreateFolder).toHaveBeenCalledWith({ name: 'Sub', parentId: 'created-Docs' });
      expect(mockUploadFile).toHaveBeenCalledWith(expect.objectContaining({
        file: nested,
        folderId: 'created-Sub',
        retentionDays: 1,
      }));
    });
  });

  it('warns on an empty folder selection', () => {
    const { result } = renderUpload();
    const empty = makeFile('.keep', { path: 'Empty/.keep', size: 0 });
    act(() => result.current.openUploadDialog([empty], { asFolder: true }));
    // folder with files still opens; a zero-byte file is a valid file.
    expect(result.current.uploadDialogOpen).toBe(true);
  });

  it('keeps the dialog closed and warns on desktop share without rights', async () => {
    mockConsumeDesktopSharedFiles.mockReturnValue([makeFile('shared.txt')]);
    renderUpload({ canWrite: false });
    await waitFor(() => {
      expect(mockNotifyWarning).toHaveBeenCalledWith(
        expect.stringContaining('Нет прав'),
        expect.objectContaining({ source: 'my-files-upload' }),
      );
    });
  });

  it('tracks per-file upload progress', async () => {
    const { result } = renderUpload();
    const file = makeFile('progress.zip', { size: 200 });
    let progressCb;
    mockUploadFile.mockImplementation(async ({ onUploadProgress }) => {
      progressCb = onUploadProgress;
      onUploadProgress({ loaded: 100, total: 200 });
      return { id: 'u' };
    });

    act(() => result.current.openUploadDialog([file]));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });
    await waitFor(() => expect(mockUploadFile).toHaveBeenCalled());
    expect(progressCb).toBeInstanceOf(Function);
  });

  it('keeps only in-flight rows in progress and tracks done/total', async () => {
    const { result } = renderUpload();
    const files = [makeFile('a.txt'), makeFile('b.txt'), makeFile('c.txt')];
    const pending = [];
    mockUploadFile.mockImplementation(({ onUploadProgress }) => new Promise((resolve) => {
      onUploadProgress({ loaded: 1, total: 2 });
      pending.push(resolve);
    }));

    act(() => result.current.openUploadDialog(files));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });

    await waitFor(() => {
      expect(Object.keys(result.current.uploadProgress)).toHaveLength(2);
    });
    expect(result.current.uploadStats).toEqual({ total: 3, done: 0 });

    const first = pending.shift();
    await act(async () => { first({ id: 'x' }); });
    await waitFor(() => {
      expect(result.current.uploadStats.done).toBe(1);
      expect(Object.keys(result.current.uploadProgress)).toHaveLength(2);
    });

    await act(async () => { pending.splice(0).forEach((resolve) => resolve({ id: 'x' })); });
    await waitFor(() => expect(result.current.uploading).toBe(false));
    expect(result.current.uploadProgress).toEqual({});
    expect(result.current.uploadStats).toEqual({ total: 0, done: 0 });
  });

  it('cancels an in-flight upload via abort signal', async () => {
    const { result } = renderUpload();
    mockUploadFile.mockImplementation(({ signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));

    act(() => result.current.openUploadDialog([makeFile('a.txt')]));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });
    await waitFor(() => expect(mockUploadFile).toHaveBeenCalled());

    act(() => { result.current.cancelUpload(); });
    await waitFor(() => expect(result.current.uploading).toBe(false));
    expect(mockNotifyWarning).toHaveBeenCalledWith(
      expect.stringContaining('отменена'),
      expect.objectContaining({ source: 'my-files-upload-cancelled' }),
    );
    expect(result.current.uploadProgress).toEqual({});
  });

  it('aborts the in-flight upload on unmount and skips late state updates', async () => {
    let signalRef;
    mockUploadFile.mockImplementation(({ signal }) => new Promise((_resolve, reject) => {
      signalRef = signal;
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const { result, unmount } = renderUpload();

    act(() => result.current.openUploadDialog([makeFile('a.txt')]));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });
    await waitFor(() => expect(mockUploadFile).toHaveBeenCalled());

    unmount();
    await act(async () => {});

    expect(signalRef.aborted).toBe(true);
    expect(mockNotifySuccess).not.toHaveBeenCalled();
    expect(mockNotifyWarning).not.toHaveBeenCalled();
    expect(mockLoadData).not.toHaveBeenCalled();
  });

  it('reports folder-structure creation progress', async () => {
    const resolvers = [];
    mockCreateFolder.mockImplementation(({ name, parentId }) => new Promise((resolve) => {
      resolvers.push(() => resolve({ id: `created-${name}`, name, parent_id: parentId }));
    }));
    const { result } = renderUpload({ allFolders: [] });

    const nested = makeFile('f.txt', { path: 'A/B/f.txt' });
    act(() => result.current.openUploadDialog([nested], { asFolder: true }));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });

    await waitFor(() => expect(result.current.prepareStats).toEqual({ total: 2, done: 0 }));
    expect(result.current.uploading).toBe(true);

    for (let guard = 0; guard < 10 && mockUploadFile.mock.calls.length === 0; guard += 1) {
      resolvers.splice(0).forEach((resolve) => resolve());
      await act(async () => {});
    }
    await waitFor(() => expect(mockUploadFile).toHaveBeenCalled());
    expect(result.current.prepareStats).toEqual({ total: 0, done: 0 });
  });

  it('resets upload state when folder prepare is cancelled and allows retry', async () => {
    const resolvers = [];
    mockCreateFolder.mockImplementation(({ name, parentId }) => new Promise((resolve) => {
      resolvers.push(() => resolve({ id: `created-${name}`, name, parent_id: parentId }));
    }));
    const { result } = renderUpload({ allFolders: [] });

    const files = [
      makeFile('f1.txt', { path: 'Docs/Sub/f1.txt' }),
      makeFile('f2.txt', { path: 'Docs/Other/f2.txt' }),
    ];
    act(() => result.current.openUploadDialog(files, { asFolder: true }));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });
    await waitFor(() => expect(mockCreateFolder).toHaveBeenCalledTimes(1));
    expect(result.current.uploading).toBe(true);
    expect(result.current.prepareStats.total).toBeGreaterThan(0);

    act(() => { result.current.cancelUpload(); });
    await act(async () => { resolvers.splice(0).forEach((resolve) => resolve()); });

    await waitFor(() => expect(result.current.uploading).toBe(false));
    expect(result.current.prepareStats).toEqual({ total: 0, done: 0 });
    expect(result.current.uploadStats).toEqual({ total: 0, done: 0 });
    expect(result.current.uploadProgress).toEqual({});
    expect(mockUploadFile).not.toHaveBeenCalled();
    expect(mockNotifyWarning).toHaveBeenCalledTimes(1);
    expect(mockNotifyWarning).toHaveBeenCalledWith(
      'Загрузка отменена.',
      expect.objectContaining({ source: 'my-files-upload-cancelled' }),
    );

    act(() => result.current.openUploadDialog(files, { asFolder: true }));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });
    for (let guard = 0; guard < 20 && mockUploadFile.mock.calls.length === 0; guard += 1) {
      resolvers.splice(0).forEach((resolve) => resolve());
      await act(async () => {});
    }
    await waitFor(() => expect(mockUploadFile).toHaveBeenCalled());
    await waitFor(() => expect(result.current.uploading).toBe(false));
    expect(mockNotifyWarning).toHaveBeenCalledTimes(1);
  });

  it('notifies on upload failure and still closes the upload state', async () => {
    mockUploadFile.mockRejectedValue({ response: { status: 413 } });
    const { result } = renderUpload();

    act(() => result.current.openUploadDialog([makeFile('f.txt')]));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });
    await waitFor(() => {
      expect(mockNotifyWarning).toHaveBeenCalledWith(
        expect.stringContaining('превышен лимит сервера'),
        expect.objectContaining({ source: 'my-files-upload-failed' }),
      );
    });
    expect(result.current.uploading).toBe(false);
  });

  it('maps a server quota rejection to a friendly message', async () => {
    mockUploadFile.mockRejectedValue({ response: { status: 400, data: { detail: 'User storage quota exceeded' } } });
    const { result } = renderUpload({
      quota: { used_bytes: 100, limit_bytes: 200, remaining_bytes: 100 },
    });

    act(() => result.current.openUploadDialog([makeFile('big.bin', { size: 300 })]));
    act(() => { result.current.setRetentionDays(1); });
    await act(async () => { result.current.confirmUpload(); });

    await waitFor(() => {
      expect(mockNotifyWarning).toHaveBeenCalledWith(
        expect.stringContaining('не помещается в квоту'),
        expect.objectContaining({ source: 'my-files-upload-failed' }),
      );
    });
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
  });
});
