import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  Directory,
  DownloadTask,
  File,
  FileMode,
  Paths,
  type DownloadPauseState,
} from 'expo-file-system';
import * as IntentLauncher from 'expo-intent-launcher';
import * as SecureStore from 'expo-secure-store';
import { AppState, Platform } from 'react-native';
import HubitDeviceHealthModule from '../../modules/hubit-device-health';
import {
  MOBILE_UPDATE_PACKAGE_NAME,
  MobileUpdateError,
  type MobileUpdateFeed,
} from './mobileUpdate';

const APK_MIME_TYPE = 'application/vnd.android.package-archive';
const ANDROID_VIEW_ACTION = 'android.intent.action.VIEW';
const FLAG_GRANT_READ_URI_PERMISSION = 0x00000001;
const HASH_CHUNK_BYTES = 128 * 1024;
const HASH_SLICE_MS = 8;
const DOWNLOAD_STATE_KEY = 'hubit_mobile_update_download_v1';

export type MobileUpdateProgress = {
  phase: 'downloading' | 'verifying' | 'installing';
  progress: number;
  bytesWritten: number;
  totalBytes: number;
};

export type MobileUpdateDownloadSnapshot = {
  kind: 'empty' | 'paused' | 'ready' | 'queued' | 'running';
  bytesWritten: number;
  totalBytes: number;
};

type StoredDownloadState = {
  schemaVersion: 1;
  status: 'paused' | 'ready';
  version: string;
  versionCode: number | null;
  sizeBytes: number;
  sha256: string;
  fileUri: string;
  resumeData?: string;
};

type ActiveDownload = {
  feed: MobileUpdateFeed;
  file: File;
  task: DownloadTask;
};

let activeDownload: ActiveDownload | null = null;

export function sha256HexFromChunks(chunks: Iterable<Uint8Array>): string {
  const hash = sha256.create();
  for (const chunk of chunks) hash.update(chunk);
  return bytesToHex(hash.digest());
}

type VerificationListener = (checked: number) => void;

async function verifyUpdateFile(
  file: File,
  feed: MobileUpdateFeed,
  staged: boolean,
  onVerifying?: VerificationListener,
): Promise<void> {
  if (!file.exists || file.size !== feed.sizeBytes) throw new MobileUpdateError('download_size');
  onVerifying?.(0);
  const native = HubitDeviceHealthModule;
  if (Platform.OS === 'android' && native?.hashUpdateAsync) {
    const subscription = onVerifying && native.addListener('onUpdateVerification', event => {
      if (event.sha256 === feed.sha256 && event.checked > 0 && event.checked < feed.sizeBytes) {
        onVerifying(event.checked);
      }
    });
    try {
      const digest = await native.hashUpdateAsync(feed.version, feed.sha256, feed.sizeBytes, staged);
      validateDownloadedUpdate(file.size, digest, feed);
    } finally {
      subscription?.remove();
    }
    return;
  }
  validateDownloadedUpdate(file.size, await hashUpdateFile(file, onVerifying), feed);
}

async function hashUpdateFile(file: File, onVerifying?: VerificationListener): Promise<string> {
  const hash = sha256.create();
  const handle = file.open(FileMode.ReadOnly);
  try {
    // Yield to gestures and the progress UI even on slower devices.
    let lastReport = performance.now();
    let deadline = lastReport + HASH_SLICE_MS;
    while (handle.offset !== null && handle.size !== null && handle.offset < handle.size) {
      const remaining = handle.size - handle.offset;
      const chunk = handle.readBytes(Math.min(HASH_CHUNK_BYTES, remaining));
      if (!chunk.length) throw new MobileUpdateError('download_size');
      hash.update(chunk);
      const now = performance.now();
      if (now - lastReport >= 100 && handle.offset !== null && handle.offset < handle.size) {
        onVerifying?.(handle.offset);
        lastReport = now;
      }
      if (now >= deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        deadline = performance.now() + HASH_SLICE_MS;
      }
    }
    return bytesToHex(hash.digest());
  } finally {
    handle.close();
  }
}

export function validateDownloadedUpdate(
  actualSize: number,
  actualSha256: string,
  feed: MobileUpdateFeed,
): void {
  if (actualSize !== feed.sizeBytes) throw new MobileUpdateError('download_size');
  if (actualSha256.toLowerCase() !== feed.sha256) throw new MobileUpdateError('download_hash');
}

function updateDirectory(): Directory {
  const directory = new Directory(Paths.cache, 'hubit-updates');
  directory.create({ intermediates: true, idempotent: true });
  return directory;
}

function updateDestination(feed: MobileUpdateFeed): File {
  return new File(updateDirectory(), `HUB-IT-Mobile-${feed.version}.apk`);
}

function removeOtherUpdateFiles(feed: MobileUpdateFeed): File {
  const directory = updateDirectory();
  const destination = new File(directory, `HUB-IT-Mobile-${feed.version}.apk`);
  for (const entry of directory.list()) {
    if (
      entry instanceof File
      && entry.extension.toLowerCase() === '.apk'
      && entry.uri !== destination.uri
    ) {
      entry.delete();
    }
  }
  return destination;
}

async function deleteStoredState(): Promise<void> {
  await SecureStore.deleteItemAsync(DOWNLOAD_STATE_KEY).catch(() => undefined);
}

async function writeStoredState(value: StoredDownloadState): Promise<void> {
  await SecureStore.setItemAsync(DOWNLOAD_STATE_KEY, JSON.stringify(value)).catch(() => undefined);
}

async function readStoredState(feed: MobileUpdateFeed, file: File): Promise<StoredDownloadState | null> {
  try {
    const raw = await SecureStore.getItemAsync(DOWNLOAD_STATE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<StoredDownloadState>;
    if (
      value.schemaVersion !== 1
      || (value.status !== 'paused' && value.status !== 'ready')
      || value.version !== feed.version
      || Number(value.versionCode || 0) !== Number(feed.versionCode || 0)
      || value.sizeBytes !== feed.sizeBytes
      || value.sha256 !== feed.sha256
      || value.fileUri !== file.uri
      || (value.status === 'paused' && !/^\d+$/.test(String(value.resumeData || '')))
    ) {
      await deleteStoredState();
      return null;
    }
    return value as StoredDownloadState;
  } catch {
    await deleteStoredState();
    return null;
  }
}

function storedState(
  status: StoredDownloadState['status'],
  feed: MobileUpdateFeed,
  file: File,
  resumeData?: string,
): StoredDownloadState {
  return {
    schemaVersion: 1,
    status,
    version: feed.version,
    versionCode: feed.versionCode,
    sizeBytes: feed.sizeBytes,
    sha256: feed.sha256,
    fileUri: file.uri,
    ...(resumeData ? { resumeData } : {}),
  };
}

function pauseState(feed: MobileUpdateFeed, file: File, resumeData: string): DownloadPauseState {
  return {
    url: feed.downloadUrl,
    fileUri: file.uri,
    isDirectory: false,
    resumeData,
  };
}

function progressSnapshot(feed: MobileUpdateFeed, bytesWritten: number) {
  // A range response may describe only the remaining bytes. The manifest covers the whole APK.
  const written = Math.max(0, Math.min(feed.sizeBytes, Number(bytesWritten || 0)));
  return { bytesWritten: written, totalBytes: feed.sizeBytes, progress: written / feed.sizeBytes };
}

export function verificationProgress(feed: MobileUpdateFeed, checked: number): MobileUpdateProgress {
  return { phase: 'verifying', ...progressSnapshot(feed, checked) };
}

async function persistPartialDownload(feed: MobileUpdateFeed, file: File): Promise<MobileUpdateDownloadSnapshot> {
  const bytesWritten = file.exists ? Math.max(0, Number(file.size || 0)) : 0;
  if (bytesWritten <= 0 || bytesWritten >= feed.sizeBytes) {
    return { kind: 'empty', bytesWritten: 0, totalBytes: feed.sizeBytes };
  }
  await writeStoredState(storedState('paused', feed, file, String(bytesWritten)));
  return { kind: 'paused', bytesWritten, totalBytes: feed.sizeBytes };
}

export function hasBackgroundUpdateSupport(): boolean {
  return Platform.OS === 'android'
    && typeof HubitDeviceHealthModule?.getUpdateWorkAsync === 'function'
    && typeof HubitDeviceHealthModule?.startUpdateWorkAsync === 'function';
}

function backgroundWorkBytes(workBytes: number, feed: MobileUpdateFeed): number {
  return Math.max(0, Math.min(feed.sizeBytes, Number(workBytes || 0)));
}

/**
 * Publishes a completed WorkManager download. Only the locally derived
 * canonical staging path is read: the URI spelling reported by the JVM
 * (file:/// vs file:/) is never trusted or compared as a string.
 */
async function adoptCompletedBackgroundUpdate(
  feed: MobileUpdateFeed,
  onVerifying?: VerificationListener,
): Promise<MobileUpdateDownloadSnapshot> {
  const staged = new File(Paths.cache, 'hubit-update-work', `${feed.sha256}.part`);
  try {
    await verifyUpdateFile(staged, feed, true, onVerifying);
  } catch (error) {
    // Only proven-corrupt staging is removed (so the next inspect does not
    // loop over the same broken bytes); unreadable files are left alone.
    if (isCorruptUpdate(error) && staged.exists) {
      staged.delete();
    }
    throw error;
  }
  const destination = removeOtherUpdateFiles(feed);
  if (destination.exists) destination.delete();
  await staged.move(destination, { overwrite: true });
  await writeStoredState(storedState('ready', feed, destination));
  return { kind: 'ready', bytesWritten: feed.sizeBytes, totalBytes: feed.sizeBytes };
}

export async function inspectBackgroundWork(
  feed: MobileUpdateFeed,
  onVerifying?: VerificationListener,
): Promise<MobileUpdateDownloadSnapshot | null> {
  if (!hasBackgroundUpdateSupport()) return null;
  // A rejected native query is a real failure the caller must see: mapping it
  // to «no work» would silently drop an in-flight download from the UI.
  const work = await HubitDeviceHealthModule!.getUpdateWorkAsync!(feed.version, feed.sha256, feed.sizeBytes);
  if (!work) return null;
  const bytesWritten = backgroundWorkBytes(work.bytesWritten, feed);
  if (work.state === 'complete') return adoptCompletedBackgroundUpdate(feed, onVerifying);
  if (work.state === 'running' || work.state === 'queued') {
    return { kind: work.state, bytesWritten, totalBytes: feed.sizeBytes };
  }
  if (work.state === 'failed') {
    // Explicit retry stays available (the user restarts the download) while
    // the partial bytes survive for the worker's range resume; no polling.
    if (bytesWritten > 0) return { kind: 'paused', bytesWritten, totalBytes: feed.sizeBytes };
    return { kind: 'empty', bytesWritten: 0, totalBytes: feed.sizeBytes };
  }
  return null;
}

export async function startBackgroundMobileUpdate(
  feed: MobileUpdateFeed,
  onVerifying?: VerificationListener,
): Promise<MobileUpdateDownloadSnapshot> {
  if (Platform.OS !== 'android') throw new MobileUpdateError('android_only');
  if (!hasBackgroundUpdateSupport()) throw new MobileUpdateError('background_unsupported');
  const work = await HubitDeviceHealthModule!.startUpdateWorkAsync!(feed.version, feed.sha256, feed.sizeBytes);
  const bytesWritten = backgroundWorkBytes(Number(work?.bytesWritten || 0), feed);
  if (work?.state === 'complete') return adoptCompletedBackgroundUpdate(feed, onVerifying);
  if (work?.state === 'running' || work?.state === 'queued') {
    return { kind: work.state, bytesWritten, totalBytes: feed.sizeBytes };
  }
  throw new MobileUpdateError('background_start_failed');
}

function isCorruptUpdate(error: unknown): boolean {
  return error instanceof MobileUpdateError && (error.code === 'download_size' || error.code === 'download_hash');
}

export async function inspectMobileUpdateDownload(
  feed: MobileUpdateFeed,
  onVerifying?: VerificationListener,
): Promise<MobileUpdateDownloadSnapshot> {
  const file = removeOtherUpdateFiles(feed);
  const saved = await readStoredState(feed, file);
  if (file.exists) {
    const readySize = Math.max(0, Number(file.size || 0));
    if (readySize === feed.sizeBytes) {
      try {
        await verifyUpdateFile(file, feed, false, onVerifying);
        await writeStoredState(storedState('ready', feed, file));
        return { kind: 'ready', bytesWritten: readySize, totalBytes: feed.sizeBytes };
      } catch (error) {
        if (!isCorruptUpdate(error)) throw error;
        if (file.exists) file.delete();
        await deleteStoredState();
        return { kind: 'empty', bytesWritten: 0, totalBytes: feed.sizeBytes };
      }
    }
  }

  if (hasBackgroundUpdateSupport()) {
    const background = await inspectBackgroundWork(feed, onVerifying);
    if (background) return background;
  }

  if (!file.exists) {
    if (saved) await deleteStoredState();
    return { kind: 'empty', bytesWritten: 0, totalBytes: feed.sizeBytes };
  }

  const size = Math.max(0, Number(file.size || 0));
  if (size > 0 && size < feed.sizeBytes) return persistPartialDownload(feed, file);
  file.delete();
  await deleteStoredState();
  return { kind: 'empty', bytesWritten: 0, totalBytes: feed.sizeBytes };
}

async function openInstaller(file: File): Promise<void> {
  await IntentLauncher.startActivityAsync(ANDROID_VIEW_ACTION, {
    data: file.contentUri,
    type: APK_MIME_TYPE,
    flags: FLAG_GRANT_READ_URI_PERMISSION,
  });
}

async function downloadMobileUpdate(
  feed: MobileUpdateFeed,
  onProgress?: (progress: MobileUpdateProgress) => void,
): Promise<File> {
  const verifying = (checked: number) => onProgress?.(verificationProgress(feed, checked));
  const cached = await inspectMobileUpdateDownload(feed, verifying);
  const destination = updateDestination(feed);
  if (cached.kind === 'ready') return destination;

  const saved = await readStoredState(feed, destination);
  const reportProgress = ({ bytesWritten }: { bytesWritten: number }) => {
    const snapshot = progressSnapshot(feed, bytesWritten);
    onProgress?.({ phase: 'downloading', ...snapshot });
  };
  const task = saved?.status === 'paused' && saved.resumeData
    ? DownloadTask.fromSavable(pauseState(feed, destination, saved.resumeData), { onProgress: reportProgress })
    : new DownloadTask(feed.downloadUrl, destination, { onProgress: reportProgress });
  activeDownload = { feed, file: destination, task };

  try {
    const initialBytes = saved?.status === 'paused' ? Number(saved.resumeData || 0) : 0;
    reportProgress({ bytesWritten: initialBytes });
    const file = saved?.status === 'paused'
      ? await task.resumeAsync()
      : await task.downloadAsync();
    if (!file) throw new MobileUpdateError('download_paused');

    await verifyUpdateFile(file, feed, false, verifying);
    await writeStoredState(storedState('ready', feed, file));
    return file;
  } catch (error) {
    if (isCorruptUpdate(error)) {
      if (destination.exists) destination.delete();
      await deleteStoredState();
      throw error;
    }
    const partial = await persistPartialDownload(feed, destination);
    if (partial.kind === 'paused') throw new MobileUpdateError('download_paused');
    throw error;
  } finally {
    task.release();
    if (activeDownload?.task === task) activeDownload = null;
  }
}

export async function pauseMobileUpdateDownload(): Promise<MobileUpdateDownloadSnapshot | null> {
  const active = activeDownload;
  if (!active || active.task.state !== 'active') return null;
  await active.task.pauseAsync();
  const saved = active.task.savable();
  const bytesWritten = Math.max(0, Number(active.file.size || 0));
  if (saved.resumeData && bytesWritten > 0) {
    await writeStoredState(storedState('paused', active.feed, active.file, saved.resumeData));
  }
  return {
    kind: bytesWritten > 0 ? 'paused' : 'empty',
    bytesWritten,
    totalBytes: active.feed.sizeBytes,
  };
}

export async function installPreparedMobileUpdate(
  feed: MobileUpdateFeed,
  onProgress?: (progress: MobileUpdateProgress) => void,
): Promise<void> {
  if (Platform.OS !== 'android') throw new MobileUpdateError('android_only');
  const destination = updateDestination(feed);
  if (!destination.exists) throw new MobileUpdateError('download_missing');
  try {
    await verifyUpdateFile(destination, feed, false, checked => onProgress?.(verificationProgress(feed, checked)));
  } catch (error) {
    if (isCorruptUpdate(error)) {
      if (destination.exists) destination.delete();
      await deleteStoredState();
    }
    throw error;
  }
  await writeStoredState(storedState('ready', feed, destination));
  if (AppState.currentState !== 'active') throw new MobileUpdateError('download_ready');
  onProgress?.({
    phase: 'installing',
    progress: 1,
    bytesWritten: feed.sizeBytes,
    totalBytes: feed.sizeBytes,
  });
  await openInstaller(destination);
}

export async function clearMobileUpdateDownload(feed?: MobileUpdateFeed | null): Promise<void> {
  if (activeDownload?.task.state === 'active') return;
  await deleteStoredState();
  const directory = updateDirectory();
  const preservedUri = feed ? updateDestination(feed).uri : '';
  for (const entry of directory.list()) {
    if (
      entry instanceof File
      && entry.extension.toLowerCase() === '.apk'
      && entry.uri !== preservedUri
    ) {
      entry.delete();
    }
  }
}

export async function openUnknownSourcesSettings(): Promise<void> {
  if (Platform.OS !== 'android') throw new MobileUpdateError('android_only');
  await IntentLauncher.startActivityAsync(
    IntentLauncher.ActivityAction.MANAGE_UNKNOWN_APP_SOURCES,
    { data: `package:${MOBILE_UPDATE_PACKAGE_NAME}` },
  );
}

export async function downloadAndInstallMobileUpdate(
  feed: MobileUpdateFeed,
  onProgress?: (progress: MobileUpdateProgress) => void,
): Promise<void> {
  if (Platform.OS !== 'android') throw new MobileUpdateError('android_only');
  const file = await downloadMobileUpdate(feed, onProgress);
  // The verified APK stays ready on disk: a backgrounded app must never
  // launch the system installer over whatever the user is doing now.
  if (AppState.currentState !== 'active') throw new MobileUpdateError('download_ready');
  onProgress?.({
    phase: 'installing',
    progress: 1,
    bytesWritten: feed.sizeBytes,
    totalBytes: feed.sizeBytes,
  });
  await openInstaller(file);
}
