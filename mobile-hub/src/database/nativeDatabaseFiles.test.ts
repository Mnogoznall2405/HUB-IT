const mockFiles = new Map<string, string>();
let mockOfflineReadOnly = false;

const mockDownloadAuthenticatedFile = jest.fn(async (_url: string, destination: { write: (value: string) => void; uri: string }, _options?: unknown) => {
  destination.write('cached act bytes');
  return destination;
});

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
  getSessionUserId: jest.fn(async () => 17),
}));

jest.mock('../files/authenticatedFileDownload', () => ({
  downloadAuthenticatedFile: (sourceUrl: string, destination: never, options?: unknown) => mockDownloadAuthenticatedFile(sourceUrl, destination, options),
}));

jest.mock('../offline/nativeOfflinePolicy', () => ({ isNativeOfflineReadOnly: () => mockOfflineReadOnly }));

import { downloadEquipmentAct } from './nativeDatabaseFiles';

beforeEach(() => {
  mockFiles.clear();
  mockOfflineReadOnly = false;
  jest.clearAllMocks();
});

it('returns the cached act file without network when cacheOnly is set', async () => {
  const downloaded = await downloadEquipmentAct(7, { invNo: 'INV-1', databaseId: 'ITINVENT' });
  expect(mockDownloadAuthenticatedFile).toHaveBeenCalledTimes(1);
  const cached = await downloadEquipmentAct(7, { invNo: 'INV-1', databaseId: 'ITINVENT', cacheOnly: true });
  expect(cached.uri).toBe(downloaded.uri);
  expect(mockDownloadAuthenticatedFile).toHaveBeenCalledTimes(1);
});

it('cacheOnly rejects a missing act file without network fallback', async () => {
  await expect(downloadEquipmentAct(7, { invNo: 'INV-1', databaseId: 'ITINVENT', cacheOnly: true }))
    .rejects.toThrow('Файл акта не сохранён на устройстве');
  expect(mockDownloadAuthenticatedFile).not.toHaveBeenCalled();
});

it('rejects the download offline read-only even without the explicit flag', async () => {
  mockOfflineReadOnly = true;
  await expect(downloadEquipmentAct(7, { invNo: 'INV-1', databaseId: 'ITINVENT' }))
    .rejects.toThrow('Файл акта не сохранён на устройстве');
  expect(mockDownloadAuthenticatedFile).not.toHaveBeenCalled();
});

it('still serves a previously cached act offline without network', async () => {
  const downloaded = await downloadEquipmentAct(9, { invNo: 'INV-9', databaseId: 'ITINVENT' });
  expect(mockDownloadAuthenticatedFile).toHaveBeenCalledTimes(1);
  mockOfflineReadOnly = true;
  const cached = await downloadEquipmentAct(9, { invNo: 'INV-9', databaseId: 'ITINVENT' });
  expect(cached.uri).toBe(downloaded.uri);
  expect(mockDownloadAuthenticatedFile).toHaveBeenCalledTimes(1);
});
