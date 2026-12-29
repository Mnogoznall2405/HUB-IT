import { act, renderHook } from '@testing-library/react-native';
import { AppState, Platform, type AppStateStatus } from 'react-native';

const mockFetchMobileUpdateFeed = jest.fn();
const mockDownloadAndInstall = jest.fn();
const mockOpenUnknownSourcesSettings = jest.fn();
const mockInspectDownload = jest.fn();
const mockInstallPrepared = jest.fn();
const mockPauseDownload = jest.fn();
const mockClearDownload = jest.fn();
const mockStartBackground = jest.fn();
const mockInspectBackground = jest.fn();
const mockHasBackgroundSupport = jest.fn();

jest.mock('../auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 1 }, offlineMode: false }) }));

jest.mock('expo-application', () => ({
  applicationId: 'ru.zsgp.hubit.mobile',
  nativeApplicationVersion: '1.1.3',
  nativeBuildVersion: '5',
}));

jest.mock('./mobileUpdate', () => {
  const actual = jest.requireActual('./mobileUpdate');
  return {
    ...actual,
    fetchMobileUpdateFeed: (...args: unknown[]) => mockFetchMobileUpdateFeed(...args),
  };
});

jest.mock('./mobileUpdateInstaller', () => ({
  verificationProgress: jest.requireActual('./mobileUpdateInstaller').verificationProgress,
  downloadAndInstallMobileUpdate: (...args: unknown[]) => mockDownloadAndInstall(...args),
  openUnknownSourcesSettings: (...args: unknown[]) => mockOpenUnknownSourcesSettings(...args),
  inspectMobileUpdateDownload: (...args: unknown[]) => mockInspectDownload(...args),
  installPreparedMobileUpdate: (...args: unknown[]) => mockInstallPrepared(...args),
  pauseMobileUpdateDownload: (...args: unknown[]) => mockPauseDownload(...args),
  clearMobileUpdateDownload: (...args: unknown[]) => mockClearDownload(...args),
  startBackgroundMobileUpdate: (...args: unknown[]) => mockStartBackground(...args),
  inspectBackgroundWork: (...args: unknown[]) => mockInspectBackground(...args),
  hasBackgroundUpdateSupport: () => mockHasBackgroundSupport(),
}));

import { MobileUpdateError, parseMobileUpdateManifest } from './mobileUpdate';
import {
  MOBILE_UPDATE_AUTO_CHECK_INTERVAL_MS,
  MobileUpdateProvider,
  useMobileUpdater,
  shouldAutoCheckMobileUpdate,
  useMobileUpdaterController,
} from './useMobileUpdater';

const feed = parseMobileUpdateManifest({
  schema_version: 1,
  channel: 'preview',
  version: '1.1.4',
  published_at: '2026-08-22T18:00:00Z',
  relative_path: 'mobile/preview/1.1.4/HUB-IT-Mobile-Preview-1.1.4.apk',
  size_bytes: 102_954_017,
  sha256: 'a'.repeat(64),
  package_name: 'ru.zsgp.hubit.mobile',
  min_sdk: 24,
});

const originalPlatform = Object.getOwnPropertyDescriptor(Platform, 'OS');

describe('useMobileUpdater', () => {
  beforeEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    mockFetchMobileUpdateFeed.mockReset();
    mockDownloadAndInstall.mockReset();
    mockOpenUnknownSourcesSettings.mockReset();
    mockInspectDownload.mockReset();
    mockInstallPrepared.mockReset();
    mockPauseDownload.mockReset();
    mockClearDownload.mockReset();
    mockStartBackground.mockReset();
    mockInspectBackground.mockReset();
    mockInspectBackground.mockResolvedValue(null);
    mockHasBackgroundSupport.mockReset();
    mockHasBackgroundSupport.mockReturnValue(false);
    mockFetchMobileUpdateFeed.mockResolvedValue(feed);
    mockInspectDownload.mockResolvedValue({ kind: 'empty', bytesWritten: 0, totalBytes: feed.sizeBytes });
    mockDownloadAndInstall.mockImplementation(async (_feed, onProgress) => {
      onProgress({ phase: 'downloading', progress: 0.5, bytesWritten: 50, totalBytes: 100 });
      onProgress({ phase: 'verifying', progress: 1, bytesWritten: 100, totalBytes: 100 });
      onProgress({ phase: 'installing', progress: 1, bytesWritten: 100, totalBytes: 100 });
    });
  });

  afterAll(() => {
    if (originalPlatform) Object.defineProperty(Platform, 'OS', originalPlatform);
  });

  it('moves from feed check to download, integrity verification and Android installer', async () => {
    const { result } = await renderHook(() => useMobileUpdaterController());

    await act(async () => {
      await result.current.checkForUpdate();
    });
    expect(result.current.state.status).toBe('available');
    expect(result.current.state.feed?.version).toBe('1.1.4');

    await act(async () => {
      await result.current.installUpdate();
    });
    expect(mockDownloadAndInstall).toHaveBeenCalledWith(feed, expect.any(Function));
    expect(result.current.state.status).toBe('installing');
    expect(result.current.state.message).toContain('системном установщике Android');
  });

  it('throttles automatic foreground checks for thirty minutes', () => {
    expect(shouldAutoCheckMobileUpdate({
      now: MOBILE_UPDATE_AUTO_CHECK_INTERVAL_MS - 1,
      lastCheckedAt: 0,
      hasUser: true,
      offline: false,
      status: 'current',
    })).toBe(false);
    expect(shouldAutoCheckMobileUpdate({
      now: MOBILE_UPDATE_AUTO_CHECK_INTERVAL_MS,
      lastCheckedAt: 0,
      hasUser: true,
      offline: false,
      status: 'current',
    })).toBe(true);
    expect(shouldAutoCheckMobileUpdate({
      now: MOBILE_UPDATE_AUTO_CHECK_INTERVAL_MS * 2,
      lastCheckedAt: 0,
      hasUser: true,
      offline: true,
      status: 'current',
    })).toBe(false);
  });

  it('checks again during a long foreground session and skips the background', async () => {
    jest.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(AppState, 'currentState');
    try {
      Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
      const { unmount } = await renderHook(() => useMobileUpdater(), { wrapper: MobileUpdateProvider });
      expect(mockFetchMobileUpdateFeed).toHaveBeenCalledTimes(1);
      await act(async () => { await jest.advanceTimersByTimeAsync(MOBILE_UPDATE_AUTO_CHECK_INTERVAL_MS); });
      expect(mockFetchMobileUpdateFeed).toHaveBeenCalledTimes(2);
      Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'background' });
      await act(async () => { await jest.advanceTimersByTimeAsync(MOBILE_UPDATE_AUTO_CHECK_INTERVAL_MS); });
      expect(mockFetchMobileUpdateFeed).toHaveBeenCalledTimes(2);
      await unmount();
    } finally {
      if (original) Object.defineProperty(AppState, 'currentState', original);
      jest.useRealTimers();
    }
  });

  it('does not get stuck installing when Android resumes before the installer promise resolves', async () => {
    const { result } = await renderHook(() => useMobileUpdaterController());
    await act(async () => { await result.current.checkForUpdate(); });
    mockDownloadAndInstall.mockImplementationOnce(async (_feed, progress) => {
      progress({ phase: 'installing', progress: 1, bytesWritten: feed.sizeBytes, totalBytes: feed.sizeBytes });
      await result.current.handleAppBecameActive();
    });
    await act(async () => { await result.current.installUpdate(); });
    expect(result.current.state.status).toBe('ready');
    expect(result.current.state.message).toContain('Установка не завершена');
  });

  it('keeps a partial APK available for an explicit resume after a network interruption', async () => {
    const { result } = await renderHook(() => useMobileUpdaterController());
    await act(async () => {
      await result.current.checkForUpdate();
    });
    mockDownloadAndInstall.mockRejectedValueOnce(new MobileUpdateError('download_paused'));
    mockInspectDownload.mockResolvedValueOnce({
      kind: 'paused',
      bytesWritten: 40,
      totalBytes: 100,
    });

    await act(async () => {
      await result.current.installUpdate();
    });

    expect(result.current.state.status).toBe('paused');
    expect(result.current.state.bytesWritten).toBe(40);
    expect(result.current.state.message).toContain('Продолжить');
  });

  it('reopens a previously verified APK without downloading it again', async () => {
    mockInspectDownload.mockResolvedValueOnce({
      kind: 'ready',
      bytesWritten: feed.sizeBytes,
      totalBytes: feed.sizeBytes,
    });
    const { result } = await renderHook(() => useMobileUpdaterController());
    await act(async () => {
      await result.current.checkForUpdate();
    });
    expect(result.current.state.status).toBe('ready');

    await act(async () => {
      await result.current.installUpdate();
    });

    expect(mockInstallPrepared).toHaveBeenCalledWith(feed, expect.any(Function));
    expect(mockDownloadAndInstall).not.toHaveBeenCalled();
  });
  it('offers a new download when the APK disappears while Android settings are open', async () => {
    const { result } = await renderHook(() => useMobileUpdaterController());
    mockDownloadAndInstall.mockImplementationOnce(async (_feed, progress) => {
      progress({ phase: 'installing', progress: 1, bytesWritten: feed.sizeBytes, totalBytes: feed.sizeBytes });
      throw new Error('installer unavailable');
    });
    await act(async () => {
      await result.current.checkForUpdate();
      await result.current.installUpdate();
    });
    expect(result.current.state.canOpenInstallerSettings).toBe(true);
    mockInstallPrepared.mockRejectedValueOnce(new MobileUpdateError('download_missing'));
    await act(async () => {
      await result.current.openInstallerSettings();
      await result.current.handleAppBecameActive();
    });
    expect(result.current.state).toMatchObject({ status: 'error', canOpenInstallerSettings: false });
    await act(async () => { await result.current.installUpdate(); });
    expect(mockDownloadAndInstall).toHaveBeenCalledTimes(2);
  });

  it('runs only one download for two simultaneous install taps', async () => {
    const { result } = await renderHook(() => useMobileUpdaterController());
    await act(async () => {
      await result.current.checkForUpdate();
    });
    expect(result.current.state.status).toBe('available');
    // Defer the progress callbacks past the first tick: the busy state must be
    // latched synchronously, before the installer even starts reporting.
    mockDownloadAndInstall.mockImplementationOnce(async (_feed, onProgress) => {
      await Promise.resolve();
      onProgress({ phase: 'downloading', progress: 0.5, bytesWritten: 50, totalBytes: 100 });
      onProgress({ phase: 'installing', progress: 1, bytesWritten: 100, totalBytes: 100 });
    });

    await act(async () => {
      const first = result.current.installUpdate();
      const second = result.current.installUpdate();
      await Promise.all([first, second]);
    });

    expect(mockDownloadAndInstall).toHaveBeenCalledTimes(1);
  });

  it('queues native background work without invoking the foreground installer', async () => {
    mockHasBackgroundSupport.mockReturnValue(true);
    mockStartBackground.mockResolvedValue({
      kind: 'queued',
      bytesWritten: 0,
      totalBytes: feed.sizeBytes,
    });
    mockInspectBackground.mockResolvedValue({
      kind: 'queued',
      bytesWritten: 0,
      totalBytes: feed.sizeBytes,
    });
    const { result } = await renderHook(() => useMobileUpdaterController());
    await act(async () => {
      await result.current.checkForUpdate();
    });

    await act(async () => {
      await result.current.installUpdate();
    });

    expect(mockStartBackground).toHaveBeenCalledTimes(1);
    expect(mockStartBackground).toHaveBeenCalledWith(feed, expect.any(Function));
    expect(mockDownloadAndInstall).not.toHaveBeenCalled();
    expect(mockInstallPrepared).not.toHaveBeenCalled();
    expect(result.current.state.status).toBe('downloading');
    expect(result.current.state.backgroundState).toBe('queued');
    expect(result.current.state.message).toContain('свернуть');
  });

  it('marks a completed background download ready and installs only after a fresh tap', async () => {
    jest.useFakeTimers();
    const originalCurrentState = Object.getOwnPropertyDescriptor(AppState, 'currentState');
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
    try {
      mockHasBackgroundSupport.mockReturnValue(true);
      mockStartBackground.mockResolvedValue({
        kind: 'running',
        bytesWritten: 10,
        totalBytes: feed.sizeBytes,
      });
      const { result } = await renderHook(() => useMobileUpdaterController());
      await act(async () => {
        await result.current.checkForUpdate();
      });
      // The work only exists after the install tap enqueues it: before that
      // point the inspect mock must keep reporting an empty download.
      mockInspectBackground.mockResolvedValue({
        kind: 'running',
        bytesWritten: 10,
        totalBytes: feed.sizeBytes,
      });
      await act(async () => {
        await result.current.installUpdate();
      });
      expect(result.current.state.status).toBe('downloading');

      let finishVerification!: () => void;
      mockInspectBackground.mockImplementationOnce((_feed, verifying) => {
        verifying(0);
        verifying(5000);
        return new Promise(resolve => {
          finishVerification = () => resolve({ kind: 'ready', bytesWritten: feed.sizeBytes, totalBytes: feed.sizeBytes });
        });
      });
      await act(async () => { await jest.advanceTimersByTimeAsync(1_600); });
      expect(result.current.state.status).toBe('verifying');
      expect(result.current.state.bytesWritten).toBe(5000);
      expect(result.current.state.progress).toBe(5000 / feed.sizeBytes);
      expect(mockInstallPrepared).not.toHaveBeenCalled();
      await act(async () => { finishVerification(); });

      expect(result.current.state.status).toBe('ready');
      expect(result.current.state.message).toContain('Нажмите «Установить»');
      expect(mockInstallPrepared).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.installUpdate();
      });
      expect(mockInstallPrepared).toHaveBeenCalledTimes(1);
    } finally {
      if (originalCurrentState) Object.defineProperty(AppState, 'currentState', originalCurrentState);
      jest.useRealTimers();
    }
  });

  it('reports real intermediate bytes, a stalled transfer and resumed progress without extrapolation', async () => {
    jest.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(AppState, 'currentState');
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
    try {
      const running = (bytesWritten: number) => ({ kind: 'running', bytesWritten, totalBytes: feed.sizeBytes });
      mockHasBackgroundSupport.mockReturnValue(true);
      mockInspectDownload.mockResolvedValue(running(0));
      mockInspectBackground.mockResolvedValue(running(0));
      const { result, unmount } = await renderHook(() => useMobileUpdaterController());
      await act(async () => { await result.current.checkForUpdate(); });
      for (const bytes of [1024, 4096, 65536]) {
        mockInspectBackground.mockResolvedValue(running(bytes));
        await act(async () => { await jest.advanceTimersByTimeAsync(250); });
        expect(result.current.state.bytesWritten).toBe(bytes);
        expect(result.current.state.progress).toBe(bytes / feed.sizeBytes);
      }
      await act(async () => { await jest.advanceTimersByTimeAsync(5000); });
      expect(result.current.state.message).toContain('Ждём данные');
      expect(result.current.state.bytesWritten).toBe(65536);
      mockInspectBackground.mockResolvedValue(running(90000));
      await act(async () => { await jest.advanceTimersByTimeAsync(1500); });
      expect(result.current.state.bytesWritten).toBe(90000);
      expect(result.current.state.message).not.toContain('Ждём данные');
      await unmount();
    } finally {
      if (original) Object.defineProperty(AppState, 'currentState', original);
      jest.useRealTimers();
    }
  });

  it('suspends background polling while the app is not active and resyncs on return', async () => {
    jest.useFakeTimers();
    const originalCurrentState = Object.getOwnPropertyDescriptor(AppState, 'currentState');
    const appStateListeners: Array<(state: AppStateStatus) => void> = [];
    const addEventListenerSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation((type, listener) => {
      if (type === 'change') appStateListeners.push(listener);
      return { remove: jest.fn() };
    });
    try {
      Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
      mockHasBackgroundSupport.mockReturnValue(true);
      mockStartBackground.mockResolvedValue({
        kind: 'running',
        bytesWritten: 10,
        totalBytes: feed.sizeBytes,
      });
      mockInspectBackground.mockResolvedValue({
        kind: 'running',
        bytesWritten: 10,
        totalBytes: feed.sizeBytes,
      });
      const { result } = await renderHook(() => useMobileUpdaterController());
      await act(async () => {
        await result.current.checkForUpdate();
      });
      await act(async () => {
        await result.current.installUpdate();
      });
      expect(result.current.state.status).toBe('downloading');

      mockInspectBackground.mockClear();
      Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'background' });
      await act(async () => {
        appStateListeners.forEach((listener) => listener('background'));
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(6_000);
      });
      expect(mockInspectBackground).not.toHaveBeenCalled();

      Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
      await act(async () => {
        appStateListeners.forEach((listener) => listener('active'));
      });
      expect(mockInspectBackground).toHaveBeenCalled();
    } finally {
      addEventListenerSpy.mockRestore();
      if (originalCurrentState) Object.defineProperty(AppState, 'currentState', originalCurrentState);
      jest.useRealTimers();
    }
  });

  it('attaches to already running background work on check without re-enqueueing', async () => {
    mockHasBackgroundSupport.mockReturnValue(true);
    mockInspectDownload.mockResolvedValue({
      kind: 'running',
      bytesWritten: 40,
      totalBytes: feed.sizeBytes,
    });
    mockInspectBackground.mockResolvedValue({
      kind: 'running',
      bytesWritten: 40,
      totalBytes: feed.sizeBytes,
    });
    const { result } = await renderHook(() => useMobileUpdaterController());
    await act(async () => {
      await result.current.checkForUpdate();
    });

    expect(result.current.state.status).toBe('downloading');
    expect(result.current.state.backgroundState).toBe('running');
    expect(result.current.state.bytesWritten).toBe(40);
    expect(mockStartBackground).not.toHaveBeenCalled();
    expect(mockDownloadAndInstall).not.toHaveBeenCalled();
  });

  it('checks again instead of downloading a cached version after a failed refresh', async () => {
    mockHasBackgroundSupport.mockReturnValue(true);
    const { result } = await renderHook(() => useMobileUpdaterController());
    await act(async () => { await result.current.checkForUpdate(); });
    mockFetchMobileUpdateFeed.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { await result.current.checkForUpdate(); });
    expect(result.current.state.checkFailed).toBe(true);
    await act(async () => { await result.current.installUpdate(); });
    expect(mockFetchMobileUpdateFeed).toHaveBeenCalledTimes(3);
    expect(mockStartBackground).not.toHaveBeenCalled();
    expect(result.current.state.status).toBe('available');
  });

  it('leaves an explicit retryable state when background work cannot start', async () => {
    mockHasBackgroundSupport.mockReturnValue(true);
    mockStartBackground.mockRejectedValueOnce(new Error('work manager unavailable'));
    const { result } = await renderHook(() => useMobileUpdaterController());
    await act(async () => {
      await result.current.checkForUpdate();
    });

    await act(async () => {
      await result.current.installUpdate();
    });
    expect(result.current.state.status).toBe('error');
    expect(mockDownloadAndInstall).not.toHaveBeenCalled();

    mockStartBackground.mockResolvedValue({
      kind: 'queued',
      bytesWritten: 0,
      totalBytes: feed.sizeBytes,
    });
    mockInspectBackground.mockResolvedValue({
      kind: 'queued',
      bytesWritten: 0,
      totalBytes: feed.sizeBytes,
    });
    await act(async () => {
      await result.current.installUpdate();
    });
    expect(mockStartBackground).toHaveBeenCalledTimes(2);
    expect(result.current.state.status).toBe('downloading');
  });

  it('ignores an install tap while a feed check is in flight', async () => {
    mockHasBackgroundSupport.mockReturnValue(true);
    mockInspectDownload.mockResolvedValue({ kind: 'empty', bytesWritten: 0, totalBytes: feed.sizeBytes });
    let resolveFeed!: (value: typeof feed) => void;
    mockFetchMobileUpdateFeed.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFeed = resolve; }),
    );
    const { result } = await renderHook(() => useMobileUpdaterController());
    let check!: Promise<unknown>;
    await act(async () => {
      check = result.current.checkForUpdate();
    });
    expect(result.current.state.status).toBe('checking');

    await act(async () => {
      await result.current.installUpdate(feed);
    });
    expect(mockStartBackground).not.toHaveBeenCalled();
    expect(mockDownloadAndInstall).not.toHaveBeenCalled();

    await act(async () => {
      resolveFeed(feed);
      await check;
    });
    expect(result.current.state.status).toBe('available');
  });

  it('surfaces a digest mismatch from polling as a retryable error instead of looping', async () => {
    jest.useFakeTimers();
    const originalCurrentState = Object.getOwnPropertyDescriptor(AppState, 'currentState');
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
    try {
      mockHasBackgroundSupport.mockReturnValue(true);
      mockStartBackground.mockResolvedValue({
        kind: 'running',
        bytesWritten: 10,
        totalBytes: feed.sizeBytes,
      });
      mockInspectBackground.mockResolvedValue({
        kind: 'running',
        bytesWritten: 10,
        totalBytes: feed.sizeBytes,
      });
      const { result } = await renderHook(() => useMobileUpdaterController());
      await act(async () => {
        await result.current.checkForUpdate();
      });
      await act(async () => {
        await result.current.installUpdate();
      });
      expect(result.current.state.status).toBe('downloading');

      mockInspectBackground.mockRejectedValue(new MobileUpdateError('download_hash'));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_600);
      });

      expect(result.current.state.status).toBe('error');
      expect(result.current.state.backgroundState).toBeUndefined();
      expect(result.current.state.message).toContain('Проверка APK не пройдена');
    } finally {
      if (originalCurrentState) Object.defineProperty(AppState, 'currentState', originalCurrentState);
      jest.useRealTimers();
    }
  });

});
