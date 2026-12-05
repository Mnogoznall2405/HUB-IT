import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDelete, mockGet, mockPost, mockPut } = vi.hoisted(() => ({
  mockDelete: vi.fn(),
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  mockPut: vi.fn(),
}));

vi.mock('./http', () => ({
  default: {
    get: mockGet,
    post: mockPost,
    put: mockPut,
    delete: mockDelete,
  },
  API_V1_BASE: '/api/v1',
}));

import {
  myFilesAPI,
  myFilesRetentionOptions,
} from './myFiles';

describe('myFilesAPI', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem('user', JSON.stringify({ id: 7, username: 'upload-test' }));
    mockGet.mockReset();
    mockPost.mockReset();
    mockPut.mockReset();
    mockDelete.mockReset();
    mockGet.mockResolvedValue({ data: { file_name: 'public.txt' } });
    mockPost.mockImplementation((url, payload) => Promise.resolve({
      data: url.endsWith('/complete')
        ? { id: 'queued-file', status: 'queued' }
        : {
          file_id: 'reserved-file',
          chunk_size_bytes: 8,
          uploaded_bytes: 0,
          retention_days: payload?.retention_days,
        },
    }));
    mockPut.mockImplementation((_url, chunk, options) => {
      const end = Number(options?.params?.offset || 0) + Number(chunk?.size || 0);
      return Promise.resolve({
        data: {
          file_id: 'reserved-file',
          uploaded_bytes: end,
          ranges: [[0, end]],
        },
      });
    });
    mockDelete.mockResolvedValue({ data: null });
  });

  it('uploads a file in parallel chunks and completes the session', async () => {
    const file = new File(['column_a,column_b\n1,2\n'], 'report.csv', { type: 'text/csv' });
    const onUploadProgress = vi.fn();

    await expect(myFilesAPI.uploadFile({
      file,
      retentionDays: 30,
      onUploadProgress,
    })).resolves.toEqual({ id: 'queued-file', status: 'queued' });

    expect(mockPost).toHaveBeenCalledWith(
      '/my-files/upload-sessions',
      {
        file_name: 'report.csv',
        file_size: file.size,
        retention_days: 30,
        mime_type: 'text/csv',
        folder_id: null,
        library_id: null,
      },
      { signal: expect.any(AbortSignal) },
    );
    expect(mockPut).toHaveBeenCalledTimes(Math.ceil(file.size / 8));
    expect(mockPut.mock.calls.map((call) => call[2].params.offset)).toEqual([0, 8, 16]);
    expect(mockPut.mock.calls[0][2]).toEqual(expect.objectContaining({
      headers: { 'Content-Type': 'application/octet-stream' },
      timeout: 300_000,
    }));
    expect(mockPost).toHaveBeenLastCalledWith(
      '/my-files/upload-sessions/reserved-file/complete',
      null,
      { signal: expect.any(AbortSignal), timeout: 120_000 },
    );
    expect(onUploadProgress).toHaveBeenLastCalledWith({ loaded: file.size, total: file.size });
  });

  it('recovers when a chunk was stored but its response was lost', async () => {
    const file = new File(['retry-safe'], 'retry.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 16, uploaded_bytes: 0, retention_days: 7 },
    });
    mockPut.mockRejectedValueOnce(new Error('network response lost'));
    mockGet.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', uploaded_bytes: file.size },
    });

    await expect(myFilesAPI.uploadFile({ file, retentionDays: 7 })).resolves.toEqual({ id: 'queued-file', status: 'queued' });

    expect(mockGet).toHaveBeenCalledWith(
      '/my-files/upload-sessions/reserved-file',
      { signal: expect.any(AbortSignal) },
    );
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('keeps retriable-failure sessions alive for resume instead of cancelling', async () => {
    vi.useFakeTimers();
    const file = new File(['fail-me'], 'fail.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 16, uploaded_bytes: 0, retention_days: 7 },
    });
    const networkError = Object.assign(new Error('timeout of 300000ms exceeded'), {
      response: { status: 504, data: { detail: 'Gateway timeout while writing chunk' } },
    });
    mockPut.mockRejectedValue(networkError);
    mockGet.mockRejectedValue(new Error('session status unavailable'));

    try {
      const pending = myFilesAPI.uploadFile({ file, retentionDays: 7 });
      const expectation = expect(pending).rejects.toBe(networkError);
      await vi.runAllTimersAsync();
      await expectation;

      expect(mockPut.mock.calls.length).toBeGreaterThan(1);
      expect(mockDelete).not.toHaveBeenCalled();
      const saved = JSON.parse(window.localStorage.getItem('hubit-my-files-uploads:7') || '{}');
      const resumeKey = `fail.bin|${file.size}||${file.lastModified}`;
      expect(saved[resumeKey]).toEqual(expect.objectContaining({ fileId: 'reserved-file' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects upload without an explicit term before any reservation or resume lookup', async () => {
    const file = new File(['missing'], 'missing.bin');
    await expect(myFilesAPI.uploadFile({ file })).rejects.toThrow('Выберите допустимый срок');
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('does not resume a cached reservation with a different retention', async () => {
    const file = new File(['resume-me'], 'resume.bin');
    window.localStorage.setItem('hubit-my-files-uploads:7', JSON.stringify({
      [`resume.bin|${file.size}||${file.lastModified}`]: { fileId: 'old-file', savedAt: Date.now() },
    }));
    mockGet.mockResolvedValueOnce({
      data: { file_id: 'old-file', chunk_size_bytes: 8, uploaded_bytes: 0, file_size_bytes: file.size, retention_days: 1 },
    });
    await myFilesAPI.uploadFile({ file, retentionDays: 7 });
    expect(mockPost).toHaveBeenCalledWith('/my-files/upload-sessions', expect.objectContaining({ retention_days: 7 }), expect.anything());
    expect(mockPut.mock.calls.every(([url]) => !url.includes('old-file'))).toBe(true);
  });

  it('resumes a persisted session instead of creating a new one', async () => {
    const file = new File(['resume-me'], 'resume.bin', { type: 'application/octet-stream' });
    window.localStorage.setItem('hubit-my-files-uploads:7', JSON.stringify({
      [`resume.bin|${file.size}||${file.lastModified}`]: { fileId: 'reserved-file', savedAt: Date.now() },
    }));
    mockGet.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 8, uploaded_bytes: 0, file_size_bytes: file.size, retention_days: 7 },
    });

    await expect(myFilesAPI.uploadFile({ file, retentionDays: 7 })).resolves.toEqual({ id: 'queued-file', status: 'queued' });

    expect(mockPost).not.toHaveBeenCalledWith('/my-files/upload-sessions', expect.anything(), expect.anything());
    expect(mockPut).toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem('hubit-my-files-uploads:7') || '{}')).toEqual({});
  });

  it('does not retry permanent client errors while still aborting with the real reason', async () => {
    const file = new File(['fail-me'], 'fail.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 16, uploaded_bytes: 0, retention_days: 7 },
    });
    const quotaError = Object.assign(new Error('Request failed with status code 413'), {
      response: { status: 413, data: { detail: 'Quota exceeded' } },
    });
    mockPut.mockRejectedValue(quotaError);

    await expect(myFilesAPI.uploadFile({ file, retentionDays: 7 })).rejects.toBe(quotaError);

    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockDelete).toHaveBeenCalledWith(
      '/my-files/upload-sessions/reserved-file',
      {
        params: { reason: 'Quota exceeded' },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('cancels the reservation and sends no chunks when the echo omits retention_days', async () => {
    const file = new File(['echo-missing'], 'echo.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 16, uploaded_bytes: 0 },
    });

    await expect(myFilesAPI.uploadFile({ file, retentionDays: 7 }))
      .rejects.toThrow('Сервер не подтвердил выбранный срок хранения');

    expect(mockPut).not.toHaveBeenCalled();
    expect(mockDelete).toHaveBeenCalledWith(
      '/my-files/upload-sessions/reserved-file',
      {
        params: { reason: 'Сервер не подтвердил выбранный срок хранения. Обновите приложение и повторите загрузку.' },
        signal: expect.any(AbortSignal),
      },
    );
    // A cancelled reservation must not stay resumable for the next attempt.
    expect(JSON.parse(window.localStorage.getItem('hubit-my-files-uploads:7') || '{}')).toEqual({});
  });

  it('cancels the reservation when the echo retention mismatches the chosen term', async () => {
    const file = new File(['echo-mismatch'], 'echo.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 16, uploaded_bytes: 0, retention_days: 1 },
    });

    await expect(myFilesAPI.uploadFile({ file, retentionDays: 7 }))
      .rejects.toThrow('Сервер не подтвердил выбранный срок хранения');

    expect(mockPut).not.toHaveBeenCalled();
    expect(mockDelete).toHaveBeenCalledWith(
      '/my-files/upload-sessions/reserved-file',
      {
        params: { reason: 'Сервер не подтвердил выбранный срок хранения. Обновите приложение и повторите загрузку.' },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('still cancels when the cleanup request itself fails', async () => {
    const file = new File(['echo-mismatch'], 'echo.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 16, uploaded_bytes: 0, retention_days: 1 },
    });
    mockDelete.mockRejectedValueOnce(new Error('cancel unavailable'));

    // The cancel failure must not mask the original protocol error.
    await expect(myFilesAPI.uploadFile({ file, retentionDays: 7 }))
      .rejects.toThrow('Сервер не подтвердил выбранный срок хранения');

    expect(mockDelete).toHaveBeenCalledTimes(1);
  });

  it('cancels without retrying when a chunk acknowledgement is malformed', async () => {
    const file = new File(['ack-mismatch'], 'ack.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 16, uploaded_bytes: 0, retention_days: 7 },
    });
    // The ack carries no range map, so the bytes are not verifiably confirmed.
    mockPut.mockResolvedValue({ data: { file_id: 'reserved-file', uploaded_bytes: 12 } });
    mockGet.mockResolvedValue({
      data: { file_id: 'reserved-file', uploaded_bytes: 0, ranges: [] },
    });

    await expect(myFilesAPI.uploadFile({ file, retentionDays: 7 }))
      .rejects.toThrow('Сервер подтвердил некорректный объём загрузки');

    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockDelete).toHaveBeenCalledWith(
      '/my-files/upload-sessions/reserved-file',
      {
        params: { reason: 'Сервер подтвердил некорректный объём загрузки' },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('keeps at most four chunks in flight', async () => {
    const file = new File(['x'.repeat(80)], 'big.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 8, uploaded_bytes: 0, retention_days: 7 },
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers = [];
    mockPut.mockImplementation((_url, chunk, options) => new Promise((resolve) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      resolvers.push(() => {
        inFlight -= 1;
        const end = Number(options?.params?.offset || 0) + Number(chunk?.size || 0);
        resolve({ data: { file_id: 'reserved-file', uploaded_bytes: end, ranges: [[0, end]] } });
      });
    }));

    const pending = myFilesAPI.uploadFile({ file, retentionDays: 7 });
    for (let guard = 0; guard < 100 && (resolvers.length > 0 || mockPut.mock.calls.length < 10); guard += 1) {
      resolvers.splice(0).forEach((resolve) => resolve());
      await Promise.resolve();
    }
    await pending;

    expect(mockPut).toHaveBeenCalledTimes(10);
    expect(maxInFlight).toBe(4);
    expect(mockPost).toHaveBeenLastCalledWith(
      '/my-files/upload-sessions/reserved-file/complete',
      null,
      { signal: expect.any(AbortSignal), timeout: 120_000 },
    );
  });

  it('retries a bare HTTP 400 without backend detail', async () => {
    vi.useFakeTimers();
    const file = new File(['fail-me'], 'fail.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 16, uploaded_bytes: 0, retention_days: 7 },
    });
    const droppedBody = Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400, data: {} },
    });
    mockPut.mockRejectedValueOnce(droppedBody);
    mockGet.mockResolvedValue({
      data: { file_id: 'reserved-file', uploaded_bytes: 0, ranges: [] },
    });

    try {
      const pending = myFilesAPI.uploadFile({ file, retentionDays: 7 });
      const expectation = expect(pending).resolves.toEqual({ id: 'queued-file', status: 'queued' });
      await vi.runAllTimersAsync();
      await expectation;

      expect(mockPut).toHaveBeenCalledTimes(2);
      expect(mockDelete).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a backend HTTP 400 that carries a detail', async () => {
    const file = new File(['fail-me'], 'fail.bin', { type: 'application/octet-stream' });
    mockPost.mockResolvedValueOnce({
      data: { file_id: 'reserved-file', chunk_size_bytes: 16, uploaded_bytes: 0, retention_days: 7 },
    });
    const backendError = Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400, data: { detail: 'Upload chunk is empty' } },
    });
    mockPut.mockRejectedValue(backendError);
    mockGet.mockResolvedValue({
      data: { file_id: 'reserved-file', uploaded_bytes: 0, ranges: [] },
    });

    await expect(myFilesAPI.uploadFile({ file, retentionDays: 7 })).rejects.toBe(backendError);

    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockDelete).toHaveBeenCalledWith(
      '/my-files/upload-sessions/reserved-file',
      {
        params: { reason: 'Upload chunk is empty' },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it('triggers a native download through a temporary anchor', () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const appendSpy = vi.spyOn(document.body, 'appendChild');
    try {
      expect(myFilesAPI.triggerNativeDownload('https://example.com/dl')).toBe(true);

      const anchor = appendSpy.mock.calls
        .map(([node]) => node)
        .find((node) => node?.tagName === 'A');
      expect(anchor).toBeTruthy();
      expect(anchor.getAttribute('href')).toBe('https://example.com/dl');
      expect(anchor.getAttribute('download')).toBe('');
      expect(anchor.getAttribute('rel')).toBe('noopener');
      expect(click).toHaveBeenCalledTimes(1);
      expect(anchor.isConnected).toBe(false);
      expect(document.querySelector('iframe')).toBeNull();
    } finally {
      click.mockRestore();
      appendSpy.mockRestore();
    }
  });

  it('offers thirty-day retention', () => {
    expect(myFilesRetentionOptions).toContain(30);
  });

    it('loads a public shared file without triggering the login redirect', async () => {
    await expect(myFilesAPI.getPublicFile('public-token')).resolves.toEqual({ file_name: 'public.txt' });

    expect(mockGet).toHaveBeenCalledWith('/my-files/public/public-token', {
      suppressAuthRequired: true,
    });
  });

  it('posts retention updates with stringified ids and numeric days', async () => {
    mockPost.mockResolvedValueOnce({ data: { updated: 2, errors: [] } });

    await expect(myFilesAPI.updateRetention(['a1', 42], 7)).resolves.toEqual({ updated: 2, errors: [] });
    expect(mockPost).toHaveBeenCalledWith('/my-files/retention', {
      file_ids: ['a1', '42'],
      retention_days: 7,
    });
  });

  it('passes the expiring filter as expiring=1 and omits it otherwise', async () => {
    mockGet.mockResolvedValue({ data: { items: [] } });

    await myFilesAPI.listFiles({ expiring: true });
    expect(mockGet).toHaveBeenLastCalledWith('/my-files', expect.objectContaining({
      params: expect.objectContaining({ expiring: '1' }),
    }));

    await myFilesAPI.listFiles({});
    expect(mockGet).toHaveBeenLastCalledWith('/my-files', expect.objectContaining({
      params: expect.not.objectContaining({ expiring: expect.anything() }),
    }));
  });
});
