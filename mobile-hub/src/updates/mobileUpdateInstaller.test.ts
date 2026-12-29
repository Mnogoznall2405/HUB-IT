import { Platform } from 'react-native';

const mockGetUpdateWork = jest.fn();
const mockStartUpdateWork = jest.fn();

jest.mock('expo-file-system', () => {
  const store = new Map<string, Uint8Array>();
  const norm = (parts: unknown[]): string => {
    let out = '';
    for (const part of parts) {
      if (part == null) continue;
      let raw = typeof part === 'string' ? part : String((part as { uri?: string }).uri ?? part);
      if (!out) {
        out = raw.replace(/\/+$/, '');
        continue;
      }
      raw = raw.replace(/^\/+/, '').replace(/\/+$/, '');
      if (raw) out += `/${raw}`;
    }
    return out;
  };
  class File {
    uri: string;

    constructor(...parts: unknown[]) {
      this.uri = norm(parts);
    }

    get exists() {
      return store.has(this.uri);
    }

    get size() {
      return store.get(this.uri)?.length ?? 0;
    }

    get extension() {
      const match = /\.[^./]+$/.exec(this.uri);
      return match ? match[0] : '';
    }

    get contentUri() {
      return `content://mock/${this.uri}`;
    }

    open() {
      let offset = 0;
      const data = () => store.get(this.uri) ?? new Uint8Array(0);
      return {
        get offset() {
          return offset < data().length ? offset : null;
        },
        get size() {
          return data().length;
        },
        readBytes: (count: number) => {
          const slice = data().slice(offset, offset + count);
          offset += slice.length;
          return slice;
        },
        close: () => undefined,
      };
    }

    delete() {
      store.delete(this.uri);
    }

    move(target: unknown) {
      const destination = typeof target === 'string'
        ? target
        : String((target as { uri?: string }).uri ?? target);
      const bytes = store.get(this.uri);
      if (bytes) store.set(destination, bytes);
      store.delete(this.uri);
    }
  }
  class Directory {
    uri: string;

    constructor(...parts: unknown[]) {
      this.uri = norm(parts);
    }

    create() {
      return undefined;
    }

    list() {
      const prefix = `${this.uri}/`;
      const entries: File[] = [];
      for (const key of store.keys()) {
        if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
          entries.push(new File(key));
        }
      }
      return entries;
    }
  }
  return {
    Directory,
    File,
    FileMode: { ReadOnly: 'r' },
    Paths: { cache: 'file:///cache' },
    DownloadTask: jest.fn(),
    __store: store,
  };
});

jest.mock('expo-intent-launcher', () => ({
  ActivityAction: { MANAGE_UNKNOWN_APP_SOURCES: 'android.settings.MANAGE_UNKNOWN_APP_SOURCES' },
  startActivityAsync: jest.fn(),
}));

jest.mock('../../modules/hubit-device-health', () => ({
  __esModule: true,
  default: {
    getUpdateWorkAsync: (...args: unknown[]) => mockGetUpdateWork(...args),
    startUpdateWorkAsync: (...args: unknown[]) => mockStartUpdateWork(...args),
  },
}));

import {
  inspectMobileUpdateDownload,
  installPreparedMobileUpdate,
  sha256HexFromChunks,
  startBackgroundMobileUpdate,
  validateDownloadedUpdate,
} from './mobileUpdateInstaller';
import { MobileUpdateError, parseMobileUpdateManifest } from './mobileUpdate';

const fsStore = (jest.requireMock('expo-file-system') as { __store: Map<string, Uint8Array> }).__store;

const feed = parseMobileUpdateManifest({
  schema_version: 1,
  channel: 'preview',
  version: '1.2.0',
  published_at: '2026-08-22T18:00:00Z',
  relative_path: 'mobile/preview/1.2.0/HUB-IT-Mobile-Preview-1.2.0.apk',
  size_bytes: 3,
  sha256: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81',
  package_name: 'ru.zsgp.hubit.mobile',
  min_sdk: 24,
});

const partUri = `file:///cache/hubit-update-work/${feed.sha256}.part`;
const destinationUri = `file:///cache/hubit-updates/HUB-IT-Mobile-${feed.version}.apk`;
const originalPlatform = Object.getOwnPropertyDescriptor(Platform, 'OS');

describe('mobile update installer integrity', () => {
  it('computes the same SHA-256 across bounded chunks', () => {
    expect(sha256HexFromChunks([
      Uint8Array.from([1]),
      Uint8Array.from([2, 3]),
    ])).toBe(feed.sha256);
  });

  it('requires both the exact APK size and SHA-256', () => {
    expect(() => validateDownloadedUpdate(3, feed.sha256, feed)).not.toThrow();
    expect(() => validateDownloadedUpdate(4, feed.sha256, feed)).toThrow(MobileUpdateError);
    expect(() => validateDownloadedUpdate(3, '0'.repeat(64), feed)).toThrow(MobileUpdateError);
  });
});

describe('background update work', () => {
  beforeEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    mockGetUpdateWork.mockReset();
    mockStartUpdateWork.mockReset();
    fsStore.clear();
  });

  afterAll(() => {
    if (originalPlatform) Object.defineProperty(Platform, 'OS', originalPlatform);
  });

  it('counts only this digest and blocks installation if the cached APK changed after download', async () => {
    fsStore.set(partUri, Uint8Array.from([1, 2, 3]));
    mockGetUpdateWork.mockResolvedValue({ state: 'complete', bytesWritten: 3 });
    const native = jest.requireMock('../../modules/hubit-device-health').default;
    const installer = jest.requireMock('expo-intent-launcher').startActivityAsync;
    const remove = jest.fn();
    const counts: number[] = [];
    let report!: (event: { sha256: string; checked: number }) => void;
    native.addListener = (_: string, listener: typeof report) => {
      report = listener;
      return { remove };
    };
    native.hashUpdateAsync = async (_version: string, _hash: string, _size: number, staged: boolean) => {
      report({ sha256: '0'.repeat(64), checked: 1 });
      report({ sha256: feed.sha256, checked: 2 });
      return sha256HexFromChunks([fsStore.get(staged ? partUri : destinationUri)!]);
    };
    try {
      await inspectMobileUpdateDownload(feed, checked => counts.push(checked));
      expect(counts).toEqual([0, 2]);
      fsStore.set(destinationUri, Uint8Array.from([3, 2, 1]));
      await expect(installPreparedMobileUpdate(feed)).rejects.toMatchObject({ code: 'download_hash' });
      expect(installer).not.toHaveBeenCalled();
      expect(fsStore.has(destinationUri)).toBe(false);
      expect(remove).toHaveBeenCalledTimes(2);
    } finally {
      delete native.hashUpdateAsync;
      delete native.addListener;
    }
  });

  it('adopts a completed native download only after size and SHA-256 verification', async () => {
    fsStore.set(partUri, Uint8Array.from([1, 2, 3]));
    // The JVM-side URI spelling (file:/…) must not matter: the app derives
    // the staging path locally instead of trusting the reported string.
    mockGetUpdateWork.mockResolvedValue({
      state: 'complete',
      bytesWritten: 3,
      fileUri: `file:/cache/hubit-update-work/${feed.sha256}.part`,
    });

    const snapshot = await inspectMobileUpdateDownload(feed);

    expect(snapshot.kind).toBe('ready');
    expect(snapshot.bytesWritten).toBe(3);
    expect(fsStore.has(destinationUri)).toBe(true);
    expect(fsStore.has(partUri)).toBe(false);
  });

  it('never publishes native bytes that fail integrity and clears only its own staging', async () => {
    fsStore.set(partUri, Uint8Array.from([9, 9, 9]));
    mockGetUpdateWork.mockResolvedValue({ state: 'complete', bytesWritten: 3 });

    await expect(inspectMobileUpdateDownload(feed)).rejects.toMatchObject({ code: 'download_hash' });

    expect(fsStore.has(destinationUri)).toBe(false);
    expect(fsStore.has(partUri)).toBe(false);
  });

  it.each(['queued', 'running'] as const)('does not promote %s work to ready', async (state) => {
    fsStore.set(partUri, Uint8Array.from([1, 2, 3]));
    mockGetUpdateWork.mockResolvedValue({ state, bytesWritten: 1 });

    const snapshot = await inspectMobileUpdateDownload(feed);

    expect(snapshot.kind).toBe(state);
    expect(snapshot.bytesWritten).toBe(1);
    expect(fsStore.has(destinationUri)).toBe(false);
    expect(fsStore.has(partUri)).toBe(true);
  });

  it('keeps a failed native download explicitly retryable without dropping partial bytes', async () => {
    mockGetUpdateWork.mockResolvedValue({ state: 'failed', bytesWritten: 2 });

    const snapshot = await inspectMobileUpdateDownload(feed);

    expect(snapshot.kind).toBe('paused');
    expect(snapshot.bytesWritten).toBe(2);
  });

  it('starts native work with feed coordinates and maps the queued state', async () => {
    mockStartUpdateWork.mockResolvedValue({ state: 'queued', bytesWritten: 0 });

    const snapshot = await startBackgroundMobileUpdate(feed);

    expect(mockStartUpdateWork).toHaveBeenCalledWith(feed.version, feed.sha256, feed.sizeBytes);
    expect(snapshot.kind).toBe('queued');
  });

  it('rejects a failed native start instead of installing anything', async () => {
    mockStartUpdateWork.mockResolvedValue({ state: 'failed', bytesWritten: 0 });

    await expect(startBackgroundMobileUpdate(feed)).rejects.toThrow();
  });
});
