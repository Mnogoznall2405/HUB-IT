const mockFiles = new Map<string, string>();
const mockDownloadAuthenticatedFile = jest.fn(async (_url: string, destination: { write: (value: string) => void; uri: string; size: number }, _options?: unknown) => {
  destination.write('cached attachment bytes');
  return destination;
});

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(),
}));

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
    get size() { return mockFiles.get(this.uri)?.length || 0; }
    get lastModified() { return 1; }
    write(value: string) { mockFiles.set(this.uri, value); }
    delete() { mockFiles.delete(this.uri); }
  }

  return {
    Directory: MockDirectory,
    File: MockFile,
    Paths: { cache: 'file:///cache', document: 'file:///document' },
  };
});

jest.mock('../auth/tokenStore', () => ({
  getSessionUserId: jest.fn(async () => 7),
}));

jest.mock('../files/authenticatedFileDownload', () => ({
  downloadAuthenticatedFile: (sourceUrl: string, destination: never, options?: unknown) => mockDownloadAuthenticatedFile(sourceUrl, destination, options),
}));

jest.mock('../api/mailApi', () => ({
  getMailAttachmentPreview: jest.fn(),
}));

import { getMailAttachmentPreview } from '../api/mailApi';
import { downloadMailAttachment, downloadMailAttachmentPreviewPdf } from './nativeMailFiles';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  mockFiles.clear();
  jest.clearAllMocks();
});

it('reuses a non-empty cached attachment in cacheOnly mode without another download', async () => {
  const attachment = { id: 'att-1', name: 'scan.pdf', content_type: 'application/pdf', size: 23 };

  const downloaded = await downloadMailAttachment('message-1', 'box-1', attachment);
  const cached = await downloadMailAttachment('message-1', 'box-1', attachment, { cacheOnly: true });

  expect(mockDownloadAuthenticatedFile).toHaveBeenCalledTimes(1);
  expect(cached.uri).toBe(downloaded.uri);
});

it('cacheOnly rejects a missing attachment without network fallback', async () => {
  await expect(downloadMailAttachment('message-1', 'box-1', { id: 'missing', name: 'missing.pdf' }, { cacheOnly: true }))
    .rejects.toThrow('Файл не сохранён на устройстве. Подключитесь к сети.');
  expect(mockDownloadAuthenticatedFile).not.toHaveBeenCalled();
});

it('cacheOnly never reuses the same attachment identity from another mailbox', async () => {
  const attachment = { id: 'shared-att', name: 'same.pdf', content_type: 'application/pdf', size: 23 };

  const first = await downloadMailAttachment('message-1', 'box-1', attachment);
  await expect(downloadMailAttachment('message-1', 'box-2', attachment, { cacheOnly: true }))
    .rejects.toThrow('Файл не сохранён на устройстве. Подключитесь к сети.');
  expect(mockDownloadAuthenticatedFile).toHaveBeenCalledTimes(1);

  const second = await downloadMailAttachment('message-1', 'box-2', attachment);
  expect(second.uri).not.toBe(first.uri);
  expect(mockDownloadAuthenticatedFile).toHaveBeenCalledTimes(2);
});

it('keeps newer same-name bytes when an older competing transfer fails afterwards', async () => {
  const attachment = { id: 'same-race', name: 'race.pdf', content_type: 'application/pdf', size: 18 };
  const olderTransfer = deferred<never>();
  mockDownloadAuthenticatedFile.mockImplementationOnce(() => olderTransfer.promise);

  const olderPromise = downloadMailAttachment('message-1', 'box-1', attachment);
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
  expect(mockDownloadAuthenticatedFile).toHaveBeenCalledTimes(1);

  mockDownloadAuthenticatedFile.mockImplementationOnce(async (_url: string, destination: { write: (value: string) => void; uri: string; size: number }) => {
    destination.write('newer valid bytes');
    return destination;
  });
  const newer = await downloadMailAttachment('message-1', 'box-1', attachment);
  expect(mockFiles.get(newer.uri)).toBe('newer valid bytes');

  olderTransfer.reject(new Error('older transfer failed'));
  await expect(olderPromise).rejects.toThrow('older transfer failed');
  const cached = await downloadMailAttachment('message-1', 'box-1', attachment, { cacheOnly: true });

  expect(cached.uri).toBe(newer.uri);
  expect(mockFiles.get(cached.uri)).toBe('newer valid bytes');
  expect(mockDownloadAuthenticatedFile).toHaveBeenCalledTimes(2);
});

it('stops preview polling after abort during the wait without another metadata request', async () => {
  const controller = new AbortController();
  const waitTurn = deferred<void>();
  (getMailAttachmentPreview as jest.Mock).mockResolvedValue({ status: 'processing', retry_after_ms: 500 });

  const pending = downloadMailAttachmentPreviewPdf(
    'message-1',
    'box-1',
    { id: 'sheet-1', name: 'report.xlsx', content_type: 'application/vnd.ms-excel' },
    { signal: controller.signal, wait: () => waitTurn.promise, maxAttempts: 4 },
  );
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
  expect(getMailAttachmentPreview).toHaveBeenCalledTimes(1);

  controller.abort();
  waitTurn.resolve(undefined);
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(getMailAttachmentPreview).toHaveBeenCalledTimes(1);
  expect(mockDownloadAuthenticatedFile).not.toHaveBeenCalled();
});
