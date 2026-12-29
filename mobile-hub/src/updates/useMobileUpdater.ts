import * as Application from 'expo-application';
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import { useAuth } from '../auth/AuthContext';
import { recordReleaseHealthMetric } from '../diagnostics/diagnostics';
import {
  fetchMobileUpdateFeed,
  getMobileUpdateErrorMessage,
  isMobileUpdateAvailable,
  isMobileUpdateRequired,
  MOBILE_UPDATE_PACKAGE_NAME,
  MobileUpdateError,
  type MobileUpdateFeed,
} from './mobileUpdate';
import {
  clearMobileUpdateDownload,
  downloadAndInstallMobileUpdate,
  hasBackgroundUpdateSupport,
  inspectMobileUpdateDownload,
  inspectBackgroundWork,
  installPreparedMobileUpdate,
  openUnknownSourcesSettings,
  pauseMobileUpdateDownload,
  startBackgroundMobileUpdate,
  verificationProgress,
  type MobileUpdateProgress,
} from './mobileUpdateInstaller';

export const MOBILE_UPDATE_AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export type MobileUpdaterState = {
  status: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'paused' | 'verifying' | 'ready' | 'installing' | 'error';
  checkFailed?: boolean;
  backgroundState?: 'queued' | 'running';
  currentVersion: string;
  currentBuild: string;
  feed: MobileUpdateFeed | null;
  progress: number;
  bytesWritten: number;
  totalBytes: number;
  message: string;
  canOpenInstallerSettings: boolean;
  required: boolean;
  lastCheckedAt: number | null;
};

const installedVersion = String(Application.nativeApplicationVersion || '0.0.0').trim();
const installedBuild = String(Application.nativeBuildVersion || '').trim();

function initialState(): MobileUpdaterState {
  return {
    status: 'idle',
    currentVersion: installedVersion,
    currentBuild: installedBuild,
    feed: null,
    progress: 0,
    bytesWritten: 0,
    totalBytes: 0,
    message: 'Проверьте, доступна ли новая версия.',
    canOpenInstallerSettings: false,
    required: false,
    lastCheckedAt: null,
  };
}

function isBusy(status: MobileUpdaterState['status']): boolean {
  return status === 'downloading' || status === 'verifying' || status === 'installing';
}

export function hasPendingMobileUpdate(state: MobileUpdaterState): boolean {
  if (!state.feed) return false;
  try {
    return isMobileUpdateAvailable(state.currentVersion, state.feed, state.currentBuild);
  } catch {
    return false;
  }
}

export function shouldAutoCheckMobileUpdate(input: {
  now: number;
  lastCheckedAt: number;
  hasUser: boolean;
  offline: boolean;
  status: MobileUpdaterState['status'];
}): boolean {
  return input.hasUser
    && !input.offline
    && !isBusy(input.status)
    && input.status !== 'paused'
    && input.status !== 'ready'
    && input.status !== 'checking'
    && input.now - input.lastCheckedAt >= MOBILE_UPDATE_AUTO_CHECK_INTERVAL_MS;
}

function progressMessage(feed: MobileUpdateFeed, phase: MobileUpdateProgress['phase']): string {
  if (phase === 'downloading') return `Скачиваем версию ${feed.version}…`;
  if (phase === 'verifying') return 'Сверяем контрольную сумму файла (SHA-256)…';
  return 'Открываем системный установщик Android…';
}

const BACKGROUND_QUEUED_MESSAGE = 'Ожидаем сеть или запуск загрузки Android. Приложение можно свернуть.';
const BACKGROUND_RUNNING_MESSAGE = 'Загрузка продолжится, если свернуть приложение.';
const BACKGROUND_WAITING_MESSAGE = 'Ждём данные от сервера. Загрузка продолжится автоматически.';
const PROGRESS_INTERVAL_MS = 250;
const STALL_MS = 4000;

function readyToInstallMessage(version: string): string {
  return `Версия ${version} скачана и проверена. Нажмите «Установить».`;
}

function cachedDownloadMessage(
  kind: 'empty' | 'paused' | 'ready' | 'queued' | 'running',
  version: string,
): string {
  if (kind === 'paused') return 'Загрузка приостановлена. Нажмите «Продолжить».';
  if (kind === 'ready') return `Версия ${version} уже скачана и проверена. Нажмите «Установить».`;
  if (kind === 'queued') return BACKGROUND_QUEUED_MESSAGE;
  if (kind === 'running') return BACKGROUND_RUNNING_MESSAGE;
  return `Доступна версия ${version}.`;
}

export type MobileUpdaterController = ReturnType<typeof useMobileUpdaterController>;

export function useMobileUpdaterController() {
  const [state, setState] = useState<MobileUpdaterState>(initialState);
  const stateRef = useRef(state);
  const mountedRef = useRef(true);
  const checkInFlightRef = useRef<Promise<MobileUpdaterState> | null>(null);
  const installerStartedRef = useRef(false);
  const installInFlightRef = useRef(false);
  const reopenAfterSettingsRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updateState = useCallback((
    next: MobileUpdaterState | ((current: MobileUpdaterState) => MobileUpdaterState),
  ) => {
    const resolved = typeof next === 'function' ? next(stateRef.current) : next;
    stateRef.current = resolved;
    if (mountedRef.current) setState(resolved);
    return resolved;
  }, []);

  const checkForUpdate = useCallback(async () => {
    if (checkInFlightRef.current) return checkInFlightRef.current;
    if (isBusy(stateRef.current.status)) return stateRef.current;

    const operation = (async () => {
      const checkedAt = Date.now();
      updateState((current) => ({
        ...current,
        status: 'checking',
        checkFailed: false,
        message: 'Проверяем обновления…',
        canOpenInstallerSettings: false,
      }));
      try {
        if (Platform.OS !== 'android' || Application.applicationId !== MOBILE_UPDATE_PACKAGE_NAME) {
          throw new MobileUpdateError('android_only');
        }
        const feed = await fetchMobileUpdateFeed();
        const sdkVersion = Number(Platform.Version);
        if (Number.isFinite(sdkVersion) && sdkVersion < feed.minSdk) {
          throw new MobileUpdateError('android_version');
        }
        const available = isMobileUpdateAvailable(installedVersion, feed, installedBuild);
        const required = isMobileUpdateRequired(installedBuild, feed);
        if (!available) {
          await clearMobileUpdateDownload();
          return updateState({
            ...initialState(),
            status: 'current',
            feed,
            lastCheckedAt: checkedAt,
            message: 'Установлена актуальная версия HUB-IT.',
          });
        }

        const cached = await inspectMobileUpdateDownload(feed, checked => {
          updateState(current => ({
            ...current, feed, required, status: 'verifying',
            ...verificationProgress(feed, checked),
            message: progressMessage(feed, 'verifying'),
          }));
        });
        const backgroundKind = cached.kind === 'queued' || cached.kind === 'running' ? cached.kind : undefined;
        // WorkManager downloads survive process restarts: a check that finds
        // one already running attaches to it instead of starting over.
        const status = backgroundKind
          ? 'downloading'
          : cached.kind === 'paused'
            ? 'paused'
            : cached.kind === 'ready' ? 'ready' : 'available';
        return updateState({
          ...initialState(),
          status,
          backgroundState: backgroundKind,
          feed,
          required,
          progress: cached.totalBytes > 0 ? cached.bytesWritten / cached.totalBytes : 0,
          bytesWritten: cached.bytesWritten,
          totalBytes: cached.totalBytes,
          lastCheckedAt: checkedAt,
          message: required && status === 'available'
            ? `Эта сборка больше не совместима с сервером. Установите HUB-IT ${feed.version}.`
            : cachedDownloadMessage(cached.kind, feed.version),
        });
      } catch (error) {
        return updateState((current) => ({
          ...current,
          // Never install from the last successful feed after a failed refresh.
          status: 'error',
          checkFailed: true,
          lastCheckedAt: checkedAt,
          message: getMobileUpdateErrorMessage(error),
        }));
      }
    })();
    checkInFlightRef.current = operation;
    try {
      return await operation;
    } finally {
      checkInFlightRef.current = null;
    }
  }, [updateState]);

  const applyProgress = useCallback((feed: MobileUpdateFeed, progress: MobileUpdateProgress) => {
    installerStartedRef.current = progress.phase === 'installing';
    updateState((current) => ({
      ...current,
      feed,
      status: progress.phase,
      progress: progress.progress,
      bytesWritten: progress.bytesWritten,
      totalBytes: progress.totalBytes,
      message: progressMessage(feed, progress.phase),
      canOpenInstallerSettings: false,
    }));
  }, [updateState]);

  const installUpdate = useCallback(async (feedOverride?: MobileUpdateFeed | null) => {
    const current = stateRef.current;
    const feed = feedOverride || current.feed;
    if (!feed || isBusy(current.status) || installInFlightRef.current) return current;
    if (current.checkFailed) return checkForUpdate();
    if (feed !== current.feed || !hasPendingMobileUpdate(current)) return current;
    if (current.status === 'checking' || checkInFlightRef.current) return current;
    const prepared = current.status === 'ready' || current.canOpenInstallerSettings;
    installInFlightRef.current = true;
    installerStartedRef.current = false;
    // The busy state is latched synchronously — before the first await — so
    // a double tap or a concurrent check can never start a second download.
    updateState((latest) => ({
      ...latest,
      feed,
      status: prepared ? 'verifying' : 'downloading',
      progress: latest.status === 'paused' ? latest.progress : 0,
      bytesWritten: latest.status === 'paused' ? latest.bytesWritten : 0,
      totalBytes: feed.sizeBytes,
      message: progressMessage(feed, prepared ? 'verifying' : 'downloading'),
      canOpenInstallerSettings: false,
    }));
    try {
      if (prepared) {
        await installPreparedMobileUpdate(feed, (progress) => applyProgress(feed, progress));
      } else if (hasBackgroundUpdateSupport()) {
        const started = await startBackgroundMobileUpdate(feed, checked =>
          applyProgress(feed, verificationProgress(feed, checked)));
        if (started.kind === 'ready') {
          return updateState((latest) => ({
            ...latest,
            feed,
            status: 'ready',
            backgroundState: undefined,
            progress: 1,
            bytesWritten: feed.sizeBytes,
            totalBytes: feed.sizeBytes,
            message: readyToInstallMessage(feed.version),
            canOpenInstallerSettings: false,
          }));
        }
        return updateState((latest) => ({
          ...latest,
          feed,
          status: 'downloading',
          backgroundState: started.kind === 'queued' ? 'queued' : 'running',
          progress: started.totalBytes > 0 ? started.bytesWritten / started.totalBytes : 0,
          bytesWritten: started.bytesWritten,
          totalBytes: started.totalBytes,
          message: started.kind === 'queued' ? BACKGROUND_QUEUED_MESSAGE : BACKGROUND_RUNNING_MESSAGE,
          canOpenInstallerSettings: false,
        }));
      } else {
        await downloadAndInstallMobileUpdate(feed, (progress) => applyProgress(feed, progress));
      }
      void recordReleaseHealthMetric('update_installer_opened');
      // Android may resume the app before the activity promise resolves.
      if (stateRef.current.status === 'ready') return stateRef.current;
      return updateState((latest) => ({
        ...latest,
        feed,
        status: 'installing',
        backgroundState: undefined,
        progress: 1,
        bytesWritten: feed.sizeBytes,
        totalBytes: feed.sizeBytes,
        message: 'Подтвердите обновление в системном установщике Android.',
        canOpenInstallerSettings: false,
      }));
    } catch (error) {
      if (error instanceof MobileUpdateError && error.code === 'download_ready') {
        // The download finished but the app was already backgrounded: the
        // verified APK stays ready and only a fresh tap opens the installer.
        return updateState((latest) => ({
          ...latest,
          feed,
          status: 'ready',
          backgroundState: undefined,
          progress: 1,
          bytesWritten: feed.sizeBytes,
          totalBytes: feed.sizeBytes,
          message: readyToInstallMessage(feed.version),
          canOpenInstallerSettings: false,
        }));
      }
      if (error instanceof MobileUpdateError && error.code === 'download_paused') {
        const cached = await inspectMobileUpdateDownload(feed);
        return updateState((latest) => ({
          ...latest,
          feed,
          status: 'paused',
          progress: cached.totalBytes > 0 ? cached.bytesWritten / cached.totalBytes : latest.progress,
          bytesWritten: cached.bytesWritten,
          totalBytes: cached.totalBytes,
          message: 'Загрузка приостановлена. Нажмите «Продолжить».',
          canOpenInstallerSettings: false,
        }));
      }
      void recordReleaseHealthMetric('update_flow_failed');
      return updateState((latest) => ({
        ...latest,
        feed,
        status: 'error',
        backgroundState: undefined,
        message: getMobileUpdateErrorMessage(error),
        canOpenInstallerSettings: installerStartedRef.current,
      }));
    } finally {
      installInFlightRef.current = false;
    }
  }, [applyProgress, checkForUpdate, updateState]);

  const pauseUpdate = useCallback(async () => {
    if (stateRef.current.status !== 'downloading' || stateRef.current.backgroundState) {
      // WorkManager downloads are process-independent: offline must not
      // suspend them, and the legacy pause control does not apply.
      return stateRef.current;
    }
    try {
      const paused = await pauseMobileUpdateDownload();
      if (!paused) return stateRef.current;
      return updateState((current) => ({
        ...current,
        status: 'paused',
        progress: paused.totalBytes > 0 ? paused.bytesWritten / paused.totalBytes : current.progress,
        bytesWritten: paused.bytesWritten,
        totalBytes: paused.totalBytes,
        message: 'Загрузка приостановлена. Нажмите «Продолжить».',
      }));
    } catch (error) {
      return updateState((current) => ({
        ...current,
        status: 'error',
        message: getMobileUpdateErrorMessage(error),
      }));
    }
  }, [updateState]);

  const openInstallerSettings = useCallback(async () => {
    try {
      reopenAfterSettingsRef.current = true;
      await openUnknownSourcesSettings();
    } catch (error) {
      reopenAfterSettingsRef.current = false;
      updateState((current) => ({
        ...current,
        status: 'error',
        message: getMobileUpdateErrorMessage(error),
        canOpenInstallerSettings: false,
      }));
    }
  }, [updateState]);

  const handleAppBecameActive = useCallback(async () => {
    const current = stateRef.current;
    if (reopenAfterSettingsRef.current && current.feed) {
      reopenAfterSettingsRef.current = false;
      return installUpdate(current.feed);
    }
    if (current.status === 'installing' && current.feed) {
      return updateState({
        ...current,
        status: 'ready',
        message: 'Установка не завершена. Нажмите «Установить», чтобы открыть установщик снова.',
      });
    }
    return current;
  }, [installUpdate, updateState]);

  // Keep the same polling effect alive while adopting a completed file.
  const backgroundActive = (state.status === 'downloading' || state.status === 'verifying')
    && Boolean(state.backgroundState) && Boolean(state.feed);
  const backgroundFeed = state.feed;

  useEffect(() => {
    if (!backgroundActive || !backgroundFeed) return undefined;
    const feed = backgroundFeed;
    let cancelled = false;
    let syncing = false;
    let failures = 0;
    let lastChange = Date.now();
    let lastPoll = 0;
    const sync = async () => {
      if (cancelled || syncing || AppState.currentState !== 'active') return;
      syncing = true;
      lastPoll = Date.now();
      try {
        // Only the native job is queried while polling: the full inspect
        // (SecureStore + directory scan) belongs to the initial feed check.
        const snapshot = await inspectBackgroundWork(feed, checked => {
          const latest = stateRef.current;
          if (cancelled || latest.feed !== feed || !latest.backgroundState) return;
          applyProgress(feed, verificationProgress(feed, checked));
        });
        if (cancelled) return;
        failures = 0;
        const latest = stateRef.current;
        if (latest.feed !== feed || !latest.backgroundState) return;
        if (!snapshot || snapshot.kind === 'empty') {
          // No job at all (e.g. cache eviction): stop polling and leave an
          // explicit retry; the downloaded byte count stays visible.
          updateState({
            ...latest,
            status: 'available',
            backgroundState: undefined,
            message: 'Фоновая загрузка остановлена. Нажмите «Обновить», чтобы повторить.',
          });
        } else if (snapshot.kind === 'ready') {
          updateState({
            ...latest,
            status: 'ready',
            backgroundState: undefined,
            progress: 1,
            bytesWritten: feed.sizeBytes,
            totalBytes: feed.sizeBytes,
            message: readyToInstallMessage(feed.version),
            canOpenInstallerSettings: false,
          });
        } else if (snapshot.kind === 'paused') {
          // Worker failed: explicit retry with the partial count preserved.
          updateState({
            ...latest,
            status: 'paused',
            backgroundState: undefined,
            progress: snapshot.totalBytes > 0 ? snapshot.bytesWritten / snapshot.totalBytes : latest.progress,
            bytesWritten: snapshot.bytesWritten,
            totalBytes: snapshot.totalBytes,
            message: 'Загрузка приостановлена. Нажмите «Продолжить».',
          });
        } else {
          const changed = latest.backgroundState !== snapshot.kind || latest.bytesWritten !== snapshot.bytesWritten;
          if (changed) lastChange = Date.now();
          const message = snapshot.kind === 'queued' ? BACKGROUND_QUEUED_MESSAGE
            : snapshot.bytesWritten === snapshot.totalBytes ? 'Завершаем запись файла…'
            : Date.now() - lastChange >= STALL_MS ? BACKGROUND_WAITING_MESSAGE : BACKGROUND_RUNNING_MESSAGE;
          if (!changed && latest.message === message) return;
          updateState({
            ...latest,
            backgroundState: snapshot.kind,
            progress: snapshot.bytesWritten / feed.sizeBytes,
            bytesWritten: snapshot.bytesWritten,
            totalBytes: feed.sizeBytes,
            message,
          });
        }
      } catch (error) {
        if (cancelled) return;
        const latest = stateRef.current;
        if (latest.feed !== feed || !latest.backgroundState) return;
        if (latest.status === 'verifying' || (error instanceof MobileUpdateError
          && (error.code === 'download_hash' || error.code === 'download_size'))) {
          // Failed adoption or integrity check: require explicit retry.
          updateState({
            ...latest,
            status: 'error',
            backgroundState: undefined,
            message: getMobileUpdateErrorMessage(error),
          });
          return;
        }
        failures += 1;
        if (failures >= 3) {
          updateState({
            ...latest,
            status: 'error',
            backgroundState: undefined,
            message: getMobileUpdateErrorMessage(error),
          });
        }
      } finally {
        syncing = false;
      }
    };
    void sync();
    const interval = setInterval(() => {
      // Fast transfers need intermediate samples. Back off during network waits and retries.
      const now = Date.now();
      if ((failures || lastPoll - lastChange >= STALL_MS) && now - lastPoll < 1500) return;
      void sync();
    }, PROGRESS_INTERVAL_MS);
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') void sync();
    });
    return () => {
      cancelled = true;
      clearInterval(interval);
      subscription?.remove?.();
    };
  }, [applyProgress, backgroundActive, backgroundFeed, updateState]);

  return useMemo(() => ({
    state,
    checkForUpdate,
    installUpdate,
    pauseUpdate,
    openInstallerSettings,
    handleAppBecameActive,
  }), [checkForUpdate, handleAppBecameActive, installUpdate, openInstallerSettings, pauseUpdate, state]);
}

const MobileUpdaterContext = createContext<MobileUpdaterController | null>(null);

export function MobileUpdateProvider({ children }: { children: ReactNode }) {
  const updater = useMobileUpdaterController();
  const { user, offlineMode } = useAuth();
  const {
    state: updaterState,
    checkForUpdate,
    pauseUpdate,
    handleAppBecameActive,
  } = updater;
  const lastAutoCheckAtRef = useRef(0);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const pausedByOfflineRef = useRef(false);
  const prevOfflineRef = useRef(offlineMode);

  const autoCheck = useCallback(() => {
    if (Platform.OS !== 'android' || AppState.currentState !== 'active') return;
    const now = Date.now();
    const lastCheckedAt = Math.max(lastAutoCheckAtRef.current, updaterState.lastCheckedAt || 0);
    if (!shouldAutoCheckMobileUpdate({
      now,
      lastCheckedAt,
      hasUser: Boolean(user),
      offline: offlineMode,
      status: updaterState.status,
    })) return;
    lastAutoCheckAtRef.current = now;
    void checkForUpdate();
  }, [checkForUpdate, offlineMode, updaterState.lastCheckedAt, updaterState.status, user]);

  useEffect(() => {
    if (Platform.OS !== 'android' || !user?.id || offlineMode) return;
    autoCheck();
    const timer = setInterval(autoCheck, MOBILE_UPDATE_AUTO_CHECK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [autoCheck, offlineMode, user?.id]);

  useEffect(() => {
    // WorkManager downloads are process-independent and network-constrained
    // natively: offline must neither pause them nor record resume evidence.
    if (!offlineMode || hasBackgroundUpdateSupport()) return;
    if (updaterState.status === 'downloading' && !updaterState.backgroundState) {
      pausedByOfflineRef.current = true;
    }
    void pauseUpdate();
  }, [offlineMode, pauseUpdate, updaterState.status, updaterState.backgroundState]);

  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = offlineMode;
    if (Platform.OS !== 'android' || !wasOffline || offlineMode || !user) return;
    if (isBusy(updaterState.status)) return;
    if (updaterState.status === 'ready') return;
    if (updaterState.status === 'paused') {
      // Only a pause this provider caused on the offline transition resumes
      // on its own, and only while the app is active — never a manual pause.
      if (pausedByOfflineRef.current && AppState.currentState === 'active') {
        pausedByOfflineRef.current = false;
        void updater.installUpdate();
      }
      return;
    }
    // Reconnected: sync once even when the last feed check failed inside the
    // throttle window.
    lastAutoCheckAtRef.current = 0;
    void checkForUpdate();
  }, [offlineMode, user, updaterState.status, checkForUpdate, updater]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const becameActive = appStateRef.current !== 'active' && nextState === 'active';
      appStateRef.current = nextState;
      if (!becameActive) return;
      void handleAppBecameActive().finally(autoCheck);
    });
    return () => subscription.remove();
  }, [autoCheck, handleAppBecameActive]);

  return createElement(MobileUpdaterContext.Provider, { value: updater }, children);
}

export function useMobileUpdater(): MobileUpdaterController {
  const updater = useContext(MobileUpdaterContext);
  if (!updater) throw new Error('useMobileUpdater must be used inside MobileUpdateProvider');
  return updater;
}
