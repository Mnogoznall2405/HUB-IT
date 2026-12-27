import { File } from 'expo-file-system';
import { getSessionGeneration } from '../auth/tokenStore';
import {
  cancelMyFileUploadSession,
  completeMyFileUploadSession,
  createMyFileDownloadGrant,
  createMyFileUploadSession,
  getMyFileUploadSession,
  listMyFiles,
  uploadMyFileChunk,
} from '../api/myFilesApi';
import { downloadAuthenticatedFile } from '../files/authenticatedFileDownload';
import { getNativeMyFilesOfflineFile } from './nativeMyFilesOfflineStore';
import {
  clearNativeMyFilesCache,
  downloadNativeMyFile,
  downloadNativeMyFilePreview,
  readNativeMyFileTextPreview,
  resolveMyFileDownloadGrantUrl,
  resolveMyFilePreviewContentUrl,
  uploadNativeMyFile,
} from './nativeMyFilesTransfers';

const mockFiles = new Map<string, { size: number; text?: string; mtime?: number }>();

jest.mock('expo-file-system', () => {
  class MockDirectory {
    uri: string;
    constructor(parent: string | { uri: string }, ...segments: string[]) {
      const base = typeof parent === 'string' ? parent : parent.uri;
      this.uri = [base.replace(/\/$/, ''), ...segments].join('/');
    }
    create() {}
    list() {
      const prefix = `${this.uri}/`;
      return [...mockFiles.keys()]
        .filter((uri) => uri.startsWith(prefix) && !uri.slice(prefix.length).includes('/'))
        .map((uri) => new MockFile(uri));
    }
  }
  class MockFile {
    uri: string;
    constructor(parent: string | { uri: string }, ...segments: string[]) {
      const base = typeof parent === 'string' ? parent : parent.uri;
      this.uri = segments.length ? [base.replace(/\/$/, ''), ...segments].join('/') : base;
    }
    get exists() { return mockFiles.has(this.uri); }
    get size() { return mockFiles.get(this.uri)?.size || 0; }
    get name() { return this.uri.split('/').pop() || ''; }
    get type() { return 'application/octet-stream'; }
    get lastModified() { return 1; }
    get creationTime() { return 1; }
    get modificationTime() { return mockFiles.get(this.uri)?.mtime ?? 1; }
    async text() { return mockFiles.get(this.uri)?.text || ''; }
    slice(start?: number, end?: number) {
      const size = Math.max(0, Math.min(this.size, end ?? this.size) - Math.max(0, start ?? 0));
      return { size } as Blob;
    }
    open() {
      const file = this;
      return {
        offset: 0,
        readBytes(length: number) {
          return new Uint8Array(Math.max(0, Math.min(Number(length) || 0, file.size - Number(this.offset) || 0)));
        },
        close() {},
      };
    }
    create() { if (!mockFiles.has(this.uri)) mockFiles.set(this.uri, { size: 0, text: '' }); }
    write(content: string | Uint8Array) {
      const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
      mockFiles.set(this.uri, { size: text.length, text });
    }
    delete() { mockFiles.delete(this.uri); }
    createUploadTask() { throw new Error('not implemented'); }
    static downloadFileAsync = jest.fn();
  }
  return {
    Directory: MockDirectory,
    File: MockFile,
    FileMode: { ReadOnly: 'r' },
    Paths: { cache: 'file:///cache', document: 'file:///document' },
    UploadType: { BINARY_CONTENT: 0 },
  };
});

jest.mock('../api/myFilesApi', () => ({
  ...jest.requireActual('../api/myFilesApi'),
  createMyFileDownloadGrant: jest.fn(),
  createMyFileUploadSession: jest.fn(),
  getMyFileUploadSession: jest.fn(),
  listMyFiles: jest.fn(),
  uploadMyFileChunk: jest.fn(),
  completeMyFileUploadSession: jest.fn(),
  cancelMyFileUploadSession: jest.fn(),
}));
jest.mock('./nativeMyFilesOfflineStore', () => ({
  getNativeMyFilesOfflineFile: jest.fn(),
}));
jest.mock('../auth/tokenStore', () => ({
  ...jest.requireActual('../auth/tokenStore'),
  getSessionGeneration: jest.fn(() => 0),
}));
jest.mock('../files/authenticatedFileDownload', () => ({
  downloadAuthenticatedFile: jest.fn(),
}));

beforeEach(() => {
  mockFiles.clear();
  jest.clearAllMocks();
  jest.mocked(getNativeMyFilesOfflineFile).mockResolvedValue(null);
  jest.mocked(getSessionGeneration).mockReturnValue(0);
});

it('accepts only an exact relative one-time My Files grant path', () => {
  const url = resolveMyFileDownloadGrantUrl('/my-files/download-grant/token_1234567890123456');
  expect(url).toContain('/api/v1/my-files/download-grant/token_1234567890123456');
  expect(() => resolveMyFileDownloadGrantUrl('https://evil.example/file')).toThrow('недопустимую');
  expect(() => resolveMyFileDownloadGrantUrl('/my-files/public/token/download')).toThrow('недопустимую');
});

it('builds preview content only on the trusted authenticated API origin', () => {
  expect(resolveMyFilePreviewContentUrl('file/1')).toContain('/api/v1/my-files/file%2F1/preview/content');
  expect(() => resolveMyFilePreviewContentUrl('')).toThrow('Не выбран');
});

it('renders text as inert plain content and replaces null bytes', async () => {
  const file = { exists: true, size: 12, text: jest.fn().mockResolvedValue('<script>bad()</script>\0') };
  await expect(readNativeMyFileTextPreview(file as never)).resolves.toBe('<script>bad()</script>�');
});

const myFileItem = {
  id: 'f-1',
  original_file_name: 'report.pdf',
  download_file_name: 'report.pdf',
  mime_type: 'application/pdf',
  download_mime_type: 'application/pdf',
  original_size_bytes: 1024,
  stored_size_bytes: 1024,
  saved_size_bytes: 0,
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
  expires_at: null,
} as never;

function flushMicrotasks(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

it('returns a valid cached file before requesting a network download grant', async () => {
  jest.mocked(createMyFileDownloadGrant).mockResolvedValue({
    download_path: '/my-files/download-grant/token_1234567890123456',
  } as never);
  jest.mocked(File.downloadFileAsync).mockImplementation(async (_url, destination) => {
    mockFiles.set(destination.uri, { size: 1024 });
    return destination as File;
  });

  const first = await downloadNativeMyFile(myFileItem);
  const file = await downloadNativeMyFile(myFileItem);

  expect(file.uri).toBe(first.uri);
  expect(createMyFileDownloadGrant).toHaveBeenCalledTimes(1);
  expect(File.downloadFileAsync).toHaveBeenCalledTimes(1);
});

it('discards a download that finishes after the cache generation changed', async () => {
  let finishDownload!: () => void;
  jest.mocked(File.downloadFileAsync).mockImplementation(
    (_url, destination) => new Promise<File>((resolve) => {
      finishDownload = () => {
        mockFiles.set(destination.uri, { size: 1024 });
        resolve(destination as File);
      };
    }),
  );
  jest.mocked(createMyFileDownloadGrant).mockResolvedValue({
    download_path: '/my-files/download-grant/token_1234567890123456',
  } as never);

  const pending = downloadNativeMyFile(myFileItem);
  await flushMicrotasks();
  expect(File.downloadFileAsync).toHaveBeenCalledTimes(1);
  const staleUri = (jest.mocked(File.downloadFileAsync).mock.calls[0][1] as File).uri;

  clearNativeMyFilesCache();
  finishDownload();

  await expect(pending).rejects.toThrow('Сессия изменилась');
  // The stale file must be removed even though it landed after the clear.
  expect(mockFiles.has(staleUri)).toBe(false);

  // The next session downloads into its own scoped name: it neither receives
  // user A's file nor loses its own to the stale cleanup.
  jest.mocked(File.downloadFileAsync).mockImplementation(async (_url, destination) => {
    mockFiles.set(destination.uri, { size: 1024 });
    return destination as File;
  });
  const fresh = await downloadNativeMyFile(myFileItem);
  expect(fresh.exists).toBe(true);
  expect(fresh.uri).not.toBe(staleUri);
  expect(mockFiles.has(fresh.uri)).toBe(true);
});

it('fences the cache by session generation even without an explicit cache clear', async () => {
  let finishDownload!: () => void;
  jest.mocked(File.downloadFileAsync).mockImplementation(
    (_url, destination) => new Promise<File>((resolve) => {
      finishDownload = () => {
        mockFiles.set(destination.uri, { size: 1024 });
        resolve(destination as File);
      };
    }),
  );
  jest.mocked(createMyFileDownloadGrant).mockResolvedValue({
    download_path: '/my-files/download-grant/token_1234567890123456',
  } as never);

  const pending = downloadNativeMyFile(myFileItem);
  await flushMicrotasks();
  const staleUri = (jest.mocked(File.downloadFileAsync).mock.calls[0][1] as File).uri;

  // The session rotated (expired token, account switch) — no explicit
  // clearNativeMyFilesCache ran: the generation fence must still reject the
  // old download and isolate its file from the next account.
  jest.mocked(getSessionGeneration).mockReturnValue(1);
  finishDownload();

  await expect(pending).rejects.toThrow('Сессия изменилась');
  expect(mockFiles.has(staleUri)).toBe(false);

  // A request under the new session misses the old scoped name and downloads
  // into its own — it cannot be served user A's cached plaintext.
  jest.mocked(File.downloadFileAsync).mockImplementation(async (_url, destination) => {
    mockFiles.set(destination.uri, { size: 1024 });
    return destination as File;
  });
  const fresh = await downloadNativeMyFile(myFileItem);
  expect(fresh.exists).toBe(true);
  expect(fresh.uri).not.toBe(staleUri);
  expect(createMyFileDownloadGrant).toHaveBeenCalledTimes(2);
  expect(mockFiles.has(fresh.uri)).toBe(true);
});

it('discards a preview download that finishes after the cache generation changed', async () => {
  let finishPreview!: () => void;
  jest.mocked(downloadAuthenticatedFile).mockImplementation(
    (_url: string, destination: File) => new Promise<File>((resolve) => {
      finishPreview = () => {
        mockFiles.set(destination.uri, { size: 512 });
        resolve(destination);
      };
    }),
  );

  const pending = downloadNativeMyFilePreview(myFileItem, {
    preview_kind: 'pdf',
    source_filename: 'report.pdf',
  } as never);
  await flushMicrotasks();
  expect(downloadAuthenticatedFile).toHaveBeenCalledTimes(1);
  const staleUri = (jest.mocked(downloadAuthenticatedFile).mock.calls[0][1] as File).uri;

  clearNativeMyFilesCache();
  finishPreview();

  await expect(pending).rejects.toThrow('Сессия изменилась');
  expect(mockFiles.has(staleUri)).toBe(false);
});

it('prefers the persistent user-scoped offline copy over cache and network', async () => {
  const persistent = { uri: 'file:///document/hubit-my-files-offline/user-7/f-1-report.pdf', size: 1024 };
  jest.mocked(getNativeMyFilesOfflineFile).mockResolvedValue(persistent as never);

  const file = await downloadNativeMyFile({
    id: 'f-1', original_file_name: 'report.pdf', download_file_name: 'report.pdf',
    mime_type: 'application/pdf', download_mime_type: 'application/pdf', original_size_bytes: 1024,
    stored_size_bytes: 1024, saved_size_bytes: 0, retention_days: 7, folder_id: null, status: 'ready', storage_mode: 'stored',
    error_text: '', security_scan_status: 'clean', preview_kind: 'pdf', preview_available: true,
    preview_status: 'ready', preview_max_bytes: 0, is_shared: false, is_favorite: false, share_expires_at: null,
    created_at: null, updated_at: null, expires_at: null,
  }, { userId: 7 });

  expect(file).toBe(persistent);
  expect(getNativeMyFilesOfflineFile).toHaveBeenCalledWith(7, expect.objectContaining({ id: 'f-1' }));
  expect(createMyFileDownloadGrant).not.toHaveBeenCalled();
});

const uploadedFile = {
  id: 'sess-1',
  original_file_name: 'report.pdf',
  download_file_name: 'report.pdf',
  mime_type: 'application/pdf',
  download_mime_type: 'application/pdf',
  original_size_bytes: 20,
  stored_size_bytes: 0,
  saved_size_bytes: 0,
  retention_days: 7,
  status: 'queued',
  storage_mode: '',
  error_text: '',
  security_scan_status: 'pending',
  preview_kind: 'unsupported',
  preview_available: false,
  preview_status: 'unsupported',
  preview_max_bytes: 0,
  is_shared: false,
    is_favorite: false,
  share_expires_at: null,
  created_at: null,
  updated_at: null,
  expires_at: null,
};

const uploadSession = (overrides: Record<string, unknown> = {}) => ({
  file_id: 'sess-1',
  chunk_size_bytes: 8,
  uploaded_bytes: 0,
  file_size_bytes: 20,
  retention_days: 7,
  complete: false,
  ...overrides,
});

const pickedFile = { uri: 'file:///picked/report.pdf', name: 'report.pdf', mimeType: 'application/pdf', size: 20 };
const resumeMapUri = 'file:///document/hubit-my-files-upload-resume.json';

function seedResumeMap(map: Record<string, { fileId: string; savedAt: number }>): void {
  mockFiles.set(resumeMapUri, { size: 2, text: JSON.stringify(map) });
}

function readResumeMap(): Record<string, { fileId: string; savedAt: number }> {
  return JSON.parse(mockFiles.get(resumeMapUri)?.text || '{}');
}

describe('resumable upload sessions', () => {
  beforeEach(() => {
    mockFiles.set('file:///picked/report.pdf', { size: 20, mtime: 123 });
    jest.mocked(createMyFileUploadSession).mockResolvedValue(uploadSession());
    jest.mocked(getMyFileUploadSession).mockResolvedValue(uploadSession());
    jest.mocked(uploadMyFileChunk).mockImplementation(async (_id, chunk, options) =>
      uploadSession({ uploaded_bytes: options.offset + chunk.byteLength }));
    jest.mocked(completeMyFileUploadSession).mockResolvedValue(uploadedFile as never);
    jest.mocked(cancelMyFileUploadSession).mockResolvedValue(undefined);
  });

  it('fails closed and cancels the reservation when the server echoes a different retention', async () => {
    // Устаревший сервер молча игнорирует retention_days — это жёсткая ошибка,
    // файл нельзя загружать с неправильным сроком.
    jest.mocked(createMyFileUploadSession).mockResolvedValueOnce(uploadSession({ retention_days: 30 }));
    await expect(uploadNativeMyFile(pickedFile, 7, {})).rejects.toThrow('Возможно, сервер устарел');
    expect(uploadMyFileChunk).not.toHaveBeenCalled();
    expect(completeMyFileUploadSession).not.toHaveBeenCalled();
    expect(cancelMyFileUploadSession).toHaveBeenCalledWith('sess-1', expect.stringContaining('не подтвердил выбранный срок'));
    expect(readResumeMap()).toEqual({});
  });

  it('cancels the reservation without sending chunks when retention is missing from the echo', async () => {
    jest.mocked(createMyFileUploadSession).mockResolvedValueOnce(uploadSession({ retention_days: null }));
    await expect(uploadNativeMyFile(pickedFile, 7, {})).rejects.toThrow('Возможно, сервер устарел');
    expect(uploadMyFileChunk).not.toHaveBeenCalled();
    expect(completeMyFileUploadSession).not.toHaveBeenCalled();
    expect(cancelMyFileUploadSession).toHaveBeenCalledWith('sess-1', expect.stringContaining('не подтвердил выбранный срок'));
  });

  it('cancels the reservation after a malformed chunk acknowledgement', async () => {
    jest.mocked(uploadMyFileChunk).mockResolvedValueOnce(uploadSession({ uploaded_bytes: 0 }));

    await expect(uploadNativeMyFile(pickedFile, 7, {})).rejects.toThrow('некорректный объём загрузки');

    expect(uploadMyFileChunk).toHaveBeenCalledTimes(1);
    expect(completeMyFileUploadSession).not.toHaveBeenCalled();
    expect(cancelMyFileUploadSession).toHaveBeenCalledWith('sess-1', 'Сервер подтвердил некорректный объём загрузки');
    expect(readResumeMap()).toEqual({});
  });

  it('does not mask a protocol error when best-effort cancellation fails', async () => {
    jest.mocked(createMyFileUploadSession).mockResolvedValueOnce(uploadSession({ retention_days: 30 }));
    jest.mocked(cancelMyFileUploadSession).mockRejectedValueOnce(new Error('cancel unavailable'));

    await expect(uploadNativeMyFile(pickedFile, 7, {})).rejects.toThrow('Возможно, сервер устарел');
    expect(cancelMyFileUploadSession).toHaveBeenCalledWith('sess-1', expect.stringContaining('не подтвердил выбранный срок'));
  });

  it('uses the echoed file id to cancel a malformed created session before any chunk', async () => {
    jest.mocked(createMyFileUploadSession).mockResolvedValueOnce(uploadSession({ chunk_size_bytes: 0 }));

    await expect(uploadNativeMyFile(pickedFile, 7, {})).rejects.toThrow('некорректную сессию загрузки');

    expect(uploadMyFileChunk).not.toHaveBeenCalled();
    expect(cancelMyFileUploadSession).toHaveBeenCalledWith('sess-1', 'Сервер вернул некорректную сессию загрузки');
  });

  it('uploads a file in chunks and completes the session', async () => {
    const progress: Array<{ loaded: number; total: number | null; progress: number | null }> = [];

    const record = await uploadNativeMyFile(pickedFile, 7, {
      onProgress: (event) => progress.push(event),
    });

    expect(record.id).toBe('sess-1');
    expect(createMyFileUploadSession).toHaveBeenCalledWith(expect.objectContaining({
      fileName: 'report.pdf',
      fileSize: 20,
      retentionDays: 7,
      mimeType: 'application/pdf',
    }));
    expect(jest.mocked(uploadMyFileChunk).mock.calls.map((call) => call[2].offset)).toEqual([0, 8, 16]);
    expect(completeMyFileUploadSession).toHaveBeenCalledWith('sess-1', undefined);
    expect(progress.at(-1)?.progress).toBe(1);
    expect(readResumeMap()).toEqual({});
  });

  it('does not resume a reservation created with a different retention', async () => {
    seedResumeMap({ 'report.pdf|20||123': { fileId: 'old-file', savedAt: Date.now() } });
    jest.mocked(getMyFileUploadSession).mockResolvedValue(uploadSession({
      file_id: 'old-file', retention_days: 1,
    }));
    await uploadNativeMyFile(pickedFile, 7, {});
    expect(createMyFileUploadSession).toHaveBeenCalledWith(expect.objectContaining({ retentionDays: 7 }));
    expect(jest.mocked(uploadMyFileChunk).mock.calls.every(([id]) => id !== 'old-file')).toBe(true);
  });

  it('never resumes a personal upload into a different shared root', async () => {
    seedResumeMap({ 'report.pdf|20||123': { fileId: 'personal', savedAt: Date.now() } });
    jest.mocked(createMyFileUploadSession).mockResolvedValueOnce(uploadSession({ retention_days: 0 }));
    await uploadNativeMyFile(pickedFile, 0, { libraryId: 'project' });
    expect(getMyFileUploadSession).not.toHaveBeenCalled();
    expect(createMyFileUploadSession).toHaveBeenCalledWith(expect.objectContaining({ libraryId: 'project', retentionDays: 0 }));
    expect(readResumeMap()['report.pdf|20||123'].fileId).toBe('personal');
  });

  it('resumes a matching unfinished session instead of reserving a new upload', async () => {
    seedResumeMap({ 'report.pdf|20||123': { fileId: 'sess-2', savedAt: Date.now() } });
    jest.mocked(getMyFileUploadSession).mockResolvedValue(uploadSession({
      file_id: 'sess-2', uploaded_bytes: 16,
    }));

    await uploadNativeMyFile(pickedFile, 7, {});

    expect(createMyFileUploadSession).not.toHaveBeenCalled();
    expect(jest.mocked(uploadMyFileChunk).mock.calls.map((call) => call[2].offset)).toEqual([16]);
    expect(completeMyFileUploadSession).toHaveBeenCalledWith('sess-2', undefined);
  });

  it('ignores an expired resume entry and reserves a fresh session', async () => {
    seedResumeMap({ 'report.pdf|20||123': { fileId: 'stale', savedAt: Date.now() - 3 * 60 * 60 * 1000 } });

    await uploadNativeMyFile(pickedFile, 7, {});

    expect(createMyFileUploadSession).toHaveBeenCalledTimes(1);
    expect(getMyFileUploadSession).not.toHaveBeenCalledWith('stale', undefined);
  });

  it('recovers an acknowledged chunk through the session status after a transport failure', async () => {
    jest.mocked(uploadMyFileChunk)
      .mockRejectedValueOnce(Object.assign(new Error('Network Error'), { isAxiosError: true, code: 'ERR_NETWORK', response: undefined }))
      .mockImplementation(async (_id, chunk, options) => uploadSession({ uploaded_bytes: options.offset + chunk.byteLength }));
    jest.mocked(getMyFileUploadSession).mockResolvedValueOnce(uploadSession({ uploaded_bytes: 8 }));

    const record = await uploadNativeMyFile(pickedFile, 7, {});

    expect(record.id).toBe('sess-1');
    expect(jest.mocked(uploadMyFileChunk).mock.calls.map((call) => call[2].offset)).toEqual([0, 8, 16]);
    expect(cancelMyFileUploadSession).not.toHaveBeenCalled();
  });

  it('resolves a committed upload through the file list when the session endpoint rejects it', async () => {
    // Server already committed the reservation: GET /upload-sessions answers
    // "not active", and the completed file keeps the session id. Returning
    // that record must not reserve a second upload.
    seedResumeMap({ 'report.pdf|20||123': { fileId: 'sess-1', savedAt: Date.now() } });
    jest.mocked(getMyFileUploadSession).mockRejectedValue(Object.assign(new Error('Upload reservation is not active'), {
      isAxiosError: true,
      response: { status: 400, data: { detail: 'Upload reservation is not active' } },
    }));
    jest.mocked(listMyFiles).mockResolvedValue({
      items: [uploadedFile], folders: [], breadcrumbs: [], folder: null,
    } as never);

    const record = await uploadNativeMyFile(pickedFile, 7, {});

    expect(record.id).toBe('sess-1');
    expect(createMyFileUploadSession).not.toHaveBeenCalled();
    expect(completeMyFileUploadSession).not.toHaveBeenCalled();
    expect(readResumeMap()).toEqual({});
  });

  it('reserves a fresh session when the session and the file record are both gone', async () => {
    seedResumeMap({ 'report.pdf|20||123': { fileId: 'sess-gone', savedAt: Date.now() } });
    jest.mocked(getMyFileUploadSession).mockRejectedValue(Object.assign(new Error('File not found'), {
      isAxiosError: true,
      response: { status: 404, data: { detail: 'File not found' } },
    }));
    jest.mocked(listMyFiles).mockResolvedValue({
      items: [], folders: [], breadcrumbs: [], folder: null,
    } as never);

    await uploadNativeMyFile(pickedFile, 7, {});

    expect(createMyFileUploadSession).toHaveBeenCalledTimes(1);
  });

  it('reconciles a lost complete response through the file list instead of failing the upload', async () => {
    jest.mocked(completeMyFileUploadSession).mockRejectedValue(
      Object.assign(new Error('Network Error'), { isAxiosError: true, code: 'ERR_NETWORK', response: undefined }),
    );
    jest.mocked(listMyFiles).mockResolvedValue({
      items: [uploadedFile], folders: [], breadcrumbs: [], folder: null,
    } as never);

    const record = await uploadNativeMyFile(pickedFile, 7, {});

    expect(record.id).toBe('sess-1');
    expect(readResumeMap()).toEqual({});
  });

  it('keeps the failure when a lost complete response leaves no committed record', async () => {
    jest.mocked(completeMyFileUploadSession).mockRejectedValue(
      Object.assign(new Error('Network Error'), { isAxiosError: true, code: 'ERR_NETWORK', response: undefined }),
    );
    jest.mocked(listMyFiles).mockResolvedValue({
      items: [], folders: [], breadcrumbs: [], folder: null,
    } as never);

    await expect(uploadNativeMyFile(pickedFile, 7, {})).rejects.toThrow('Network Error');
    // Resume entry stays: a later retry can still reconcile or resume.
    expect(Object.keys(readResumeMap())).toHaveLength(1);
    expect(cancelMyFileUploadSession).not.toHaveBeenCalled();
  });

  it('cancels the session and clears resume after a definitive failure', async () => {
    jest.mocked(uploadMyFileChunk).mockRejectedValue(Object.assign(new Error('bad'), {
      isAxiosError: true,
      response: { status: 400, data: { detail: 'Upload chunk is invalid' } },
    }));

    await expect(uploadNativeMyFile(pickedFile, 7, {})).rejects.toThrow('bad');
    expect(cancelMyFileUploadSession).toHaveBeenCalledWith('sess-1', 'Upload chunk is invalid');
    expect(readResumeMap()).toEqual({});
  });

  it('waits for a free upload slot when the server limits concurrency', async () => {
    jest.useFakeTimers();
    jest.mocked(createMyFileUploadSession)
      .mockRejectedValueOnce(Object.assign(new Error('busy'), {
        isAxiosError: true,
        response: { status: 429, headers: { 'retry-after': '2' }, data: {} },
      }))
      .mockResolvedValueOnce(uploadSession());

    const promise = uploadNativeMyFile(pickedFile, 7, {});
    await jest.advanceTimersByTimeAsync(2_100);
    const record = await promise;
    jest.useRealTimers();

    expect(record.id).toBe('sess-1');
    expect(createMyFileUploadSession).toHaveBeenCalledTimes(2);
  });

  it('cancels the session when the upload is aborted', async () => {
    const controller = new AbortController();
    jest.mocked(uploadMyFileChunk).mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('canceled'), { isAxiosError: true, code: 'ERR_CANCELED', name: 'CanceledError' });
    });

    await expect(uploadNativeMyFile(pickedFile, 7, { signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelMyFileUploadSession).toHaveBeenCalledWith('sess-1', 'Upload cancelled');
  });
});
