import { Linking, Platform } from 'react-native';
import {
  APP_LOCK_TIMEOUT_OPTIONS,
  getAppLockSettings,
  setAppLockSettings,
} from '../auth/biometricAuth';
import type { HubUser } from '../api/types';
import {
  getNativeSnapshotInventory,
  getRequiredNativeOfflineScopes,
} from '../cache/nativeSnapshotInventory';
import {
  clearDiagnosticEvents,
  getDiagnosticEvents,
  getReleaseHealthSnapshot,
  shareDiagnosticReport,
} from '../diagnostics/diagnostics';
import { getChatSendTimingSummary } from '../diagnostics/chatSendTiming';
import { getUiTimingSummary } from '../diagnostics/uiTiming';
import { getApiInflightSummary } from '../diagnostics/apiInflight';
import { getAndroidProcessHealthSnapshot } from '../diagnostics/androidProcessHealth';
import { buildDiagnosticSummary } from '../diagnostics/diagnosticSummary';
import {
  clearNativeDatabaseFileCache,
  getNativeDatabaseFileCacheSize,
} from '../database/nativeDatabaseFiles';
import {
  clearNativeFeedFileCache,
  getNativeFeedFileCacheSize,
} from '../feed/nativeFeedFiles';
import {
  clearAttachmentCache,
  getAttachmentCacheSize,
} from '../files/nativeAttachmentDownloads';
import { syncPendingNotificationReplies } from '../lifecycle/mobileBackgroundSync';
import { clearNativeMailCache, getNativeMailCacheSize } from '../mail/nativeMailFiles';
import {
  openAndroidNotificationChannelSettings,
  syncNativePushToken,
} from '../notifications/nativePush';
import { getPendingChatReplyCount } from '../notifications/pendingNotificationReplies';
import { performPortalHaptic } from '../native/haptics';
import { getNativeConnectivitySnapshot } from '../network/nativeConnectivity';
import { drainOfflineCommandQueue, getOfflineCommandCount } from '../offline/offlineCommandQueue';
import { createNativeOfflineReadOnlyError, isNativeOfflineReadOnly } from '../offline/nativeOfflinePolicy';
import { readNativeOfflineCoverage } from '../offline/nativeOfflineCoverage';
import {
  prepareNativeOfflineData,
  type OfflinePreparationProgressListener,
} from '../offline/nativeOfflinePreparation';
import {
  clearNativeMyFilesCache,
  getNativeMyFilesCacheSize,
} from '../myFiles/nativeMyFilesTransfers';
import {
  clearNativeDocflowCache,
  getNativeDocflowCacheSize,
} from '../docflow/nativeDocflowFiles';
import { shareNativeText } from '../share/nativeOutgoingShare';
import { openAndroidBackgroundSettings } from '../system/androidBackgroundSettings';
import { clearNativeTaskFileCache, getNativeTaskFileCacheSize } from '../tasks/nativeTaskFiles';
import { clearNativeImageCache } from '../files/nativeImageCache';
import { clearNativeKbCache, getNativeKbCacheSize } from '../help/nativeKbFiles';
import { clearNativeWarehouse1cCache, getNativeWarehouse1cCacheSize } from '../warehouse1c/nativeWarehouse1cFiles';
import type { MobileUpdateFeed } from '../updates/mobileUpdate';
import type { MobileUpdaterState } from '../updates/useMobileUpdater';
import type { NativeCommandName } from './nativeCommandContract';

export type NativeCommandUpdater = {
  state: MobileUpdaterState;
  checkForUpdate: () => Promise<MobileUpdaterState>;
  installUpdate: (feed?: MobileUpdateFeed | null) => Promise<MobileUpdaterState>;
  openInstallerSettings: () => Promise<void>;
};

export type NativeCommandDeps = {
  user: HubUser | null;
  biometricEnabled: boolean;
  enableBiometrics: () => Promise<void>;
  skipBiometrics: () => Promise<void>;
  updater: NativeCommandUpdater;
};

export type NativeCommandExecutionOptions = {
  onOfflinePreparationProgress?: OfflinePreparationProgressListener;
};

export function updaterSnapshot(state: MobileUpdaterState) {
  return {
    status: state.status,
    currentVersion: state.currentVersion,
    currentBuild: state.currentBuild,
    progress: state.progress,
    bytesWritten: state.bytesWritten,
    totalBytes: state.totalBytes,
    message: state.message,
    canOpenInstallerSettings: state.canOpenInstallerSettings,
    required: state.required,
    feed: state.feed ? {
      version: state.feed.version,
      versionCode: state.feed.versionCode,
      sizeBytes: state.feed.sizeBytes,
      changelog: state.feed.changelog,
    } : null,
  };
}

export function assertAppLockPayload(payload: Record<string, unknown>) {
  if (typeof payload.enabled !== 'boolean') throw new Error('Invalid app lock state');
  const timeoutSeconds = Number(payload.timeoutSeconds);
  if (!APP_LOCK_TIMEOUT_OPTIONS.includes(timeoutSeconds as (typeof APP_LOCK_TIMEOUT_OPTIONS)[number])) {
    throw new Error('Invalid app lock timeout');
  }
  return { enabled: payload.enabled, timeoutSeconds };
}

async function getOfflineState(user: HubUser | null) {
  if (!user) throw new Error('Authenticated user is required');
  const requiredScopes = getRequiredNativeOfflineScopes(user.permissions);
  const [pendingReplies, pendingCommands, snapshots, coverage] = await Promise.all([
    getPendingChatReplyCount(user.id).catch(() => null),
    getOfflineCommandCount(user.id, true).catch(() => null),
    getNativeSnapshotInventory(user.id, requiredScopes),
    readNativeOfflineCoverage(user.id),
  ]);
  return {
    pendingReplies,
    pendingCommands,
    fileCacheBytes: getAttachmentCacheSize()
      + getNativeMailCacheSize()
      + getNativeTaskFileCacheSize()
      + getNativeMyFilesCacheSize()
      + getNativeDocflowCacheSize()
      + getNativeFeedFileCacheSize()
      + getNativeDatabaseFileCacheSize()
      + getNativeKbCacheSize()
      + getNativeWarehouse1cCacheSize(),
    snapshotReady: snapshots.ready,
    snapshotScopes: snapshots.scopes,
    snapshotMissingScopes: snapshots.missingScopes,
    snapshotLastSyncAt: snapshots.lastSyncAt,
    offlineCoverage: coverage ? Object.values(coverage.entries) : [],
    offlineCoverageUpdatedAt: coverage?.updatedAt || null,
  };
}

async function getDiagnosticsState(user: HubUser | null) {
  const releaseHealthPromise = getReleaseHealthSnapshot();
  const [events, releaseHealth, processHealth, offline] = await Promise.all([
    getDiagnosticEvents(),
    releaseHealthPromise,
    // The build boundary scopes the exit-history window — the same inputs the
    // shareable report uses, so the screen and the export cannot disagree.
    releaseHealthPromise.then((release) => getAndroidProcessHealthSnapshot(release.currentBuildFirstSeenAt)),
    getOfflineState(user),
  ]);
  const eventCount = events.length;
  const pendingReplies = Number(offline.pendingReplies || 0);
  const pendingCommands = Number(offline.pendingCommands || 0);
  const chatSendTiming = getChatSendTimingSummary();
  const uiTiming = getUiTimingSummary();
  return {
    eventCount,
    processHealth,
    chatSendTiming,
    uiTiming,
    summary: buildDiagnosticSummary({
      releaseHealth,
      androidProcessHealth: processHealth,
      chatSendTiming,
      uiTiming,
      apiInflight: getApiInflightSummary(),
      events,
    }),
    releaseHealth: {
      ...releaseHealth,
      queueDepth: offline.pendingReplies == null || offline.pendingCommands == null ? null : {
        pendingReplies,
        pendingCommands,
        total: pendingReplies + pendingCommands,
      },
    },
  };
}

export async function executeNativeCommand(
  command: NativeCommandName,
  payload: Record<string, unknown>,
  deps: NativeCommandDeps,
  executionOptions: NativeCommandExecutionOptions = {},
): Promise<unknown> {
  const { user, biometricEnabled, enableBiometrics, skipBiometrics, updater } = deps;
  switch (command) {
    case 'notifications.getState':
      return syncNativePushToken({ requestPermission: false });
    case 'notifications.requestPermission':
      return syncNativePushToken({ requestPermission: true });
    case 'notifications.openSettings':
      await Linking.openSettings();
      return { opened: true };
    case 'notifications.openChannelSettings':
      await openAndroidNotificationChannelSettings(String(payload.channelId || ''));
      return { opened: true };
    case 'update.getState':
      return updaterSnapshot(updater.state);
    case 'update.check':
      return updaterSnapshot(await updater.checkForUpdate());
    case 'update.install': {
      let nextState = updater.state;
      if (!nextState.feed) nextState = await updater.checkForUpdate();
      if (!nextState.feed || nextState.status === 'current' || nextState.status === 'checking') {
        return updaterSnapshot(nextState);
      }
      return updaterSnapshot(await updater.installUpdate(nextState.feed));
    }
    case 'update.openInstallerSettings':
      await updater.openInstallerSettings();
      return { opened: true };
    case 'appLock.getState':
      return { ...(await getAppLockSettings()), biometricEnabled };
    case 'appLock.update':
      return { ...(await setAppLockSettings(assertAppLockPayload(payload))), biometricEnabled };
    case 'biometrics.enable':
      await enableBiometrics();
      return { ...(await getAppLockSettings()), biometricEnabled: true };
    case 'biometrics.disable':
      await skipBiometrics();
      return { enabled: false, timeoutSeconds: 60, biometricEnabled: false };
    case 'diagnostics.getState':
      return getDiagnosticsState(user);
    case 'diagnostics.share':
      await shareDiagnosticReport();
      return { ...(await getDiagnosticsState(user)), shared: true };
    case 'diagnostics.clear':
      await clearDiagnosticEvents();
      return getDiagnosticsState(user);
    case 'offline.getState':
      return getOfflineState(user);
    case 'offline.prepareNative': {
      if (!user) throw new Error('Authenticated user is required');
      const preparation = await prepareNativeOfflineData({
        userId: user.id,
        isAdmin: String(user.role || '').trim().toLowerCase() === 'admin' || payload.tasksManageAll === true,
        dashboard: payload.dashboard === true,
        feed: payload.feed === true,
        tasks: payload.tasks === true,
        chat: payload.chat === true,
        notifications: payload.notifications === true,
        mail: payload.mail === true,
        docflow: payload.docflow === true,
        addressBook: payload.addressBook === true,
        database: payload.database === true,
        myFiles: payload.myFiles === true,
        companyStructure: payload.companyStructure === true,
      }, executionOptions.onOfflinePreparationProgress);
      return { ...(await getOfflineState(user)), ...preparation };
    }
    case 'offline.retryQueues': {
      if (!user) throw new Error('Authenticated user is required');
      if (isNativeOfflineReadOnly()) throw createNativeOfflineReadOnlyError();
      const attempts = await Promise.allSettled([
        syncPendingNotificationReplies(user.id),
        drainOfflineCommandQueue(user.id),
      ]);
      const state = await getOfflineState(user);
      if (attempts.some(attempt => attempt.status === 'rejected') || state.pendingReplies == null || state.pendingCommands == null) {
        return { ...state, status: 'error', message: 'Не удалось проверить все очереди. Повторите проверку.' };
      }
      return state;
    }
    case 'offline.clearFileCache':
      await clearNativeImageCache();
      clearAttachmentCache();
      clearNativeMailCache();
      clearNativeTaskFileCache();
      clearNativeMyFilesCache();
      clearNativeDocflowCache();
      clearNativeFeedFileCache();
      clearNativeDatabaseFileCache();
      clearNativeKbCache();
      clearNativeWarehouse1cCache();
      return getOfflineState(user);
    case 'network.getState':
      if (Object.keys(payload).length > 0) throw new Error('Invalid network state payload');
      return getNativeConnectivitySnapshot();
    case 'system.openBackgroundSettings':
      if (Object.keys(payload).length > 0) throw new Error('Invalid background settings payload');
      if (Platform.OS === 'ios') {
        await Linking.openSettings();
        return { opened: true };
      }
      return openAndroidBackgroundSettings();
    case 'haptics.perform':
      return performPortalHaptic(payload);
    case 'share.text':
      return shareNativeText(payload);
    default: {
      const unreachable: never = command;
      throw new Error(`Unsupported native command: ${unreachable}`);
    }
  }
}
