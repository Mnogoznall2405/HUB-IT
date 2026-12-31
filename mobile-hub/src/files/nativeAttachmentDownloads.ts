import { Directory, File, Paths } from 'expo-file-system';
import * as IntentLauncher from 'expo-intent-launcher';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';
import filePreview from '../../modules/hubit-file-preview';
import type { ChatAttachment } from '../api/types';
import { getSessionGeneration, getSessionUserId } from '../auth/tokenStore';
import { isNativeOfflineReadOnly } from '../offline/nativeOfflinePolicy';
import { downloadAuthenticatedFile } from './authenticatedFileDownload';
import type { AuthenticatedFileDownloadOptions } from './authenticatedFileDownload';
import {
  resolveTrustedAttachmentUrl,
  resolveTrustedChatMediaUrl,
  fitNativeFileName,
  sanitizeNativeFileName,
  selectCacheEvictions,
} from './filePolicy';

const ANDROID_VIEW_ACTION = 'android.intent.action.VIEW';
const FLAG_GRANT_READ_URI_PERMISSION = 0x00000001;
// v2 invalidates files that older builds could leave partially downloaded.
const CACHE_DIRECTORY_NAME = 'hubit-attachments-v2';
const CACHE_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const CACHE_CLEANUP_SIZE_DELTA_BYTES = 16 * 1024 * 1024;
const CHAT_MEDIA_MAX_PARALLEL_DOWNLOADS = 3;
type ChatMediaDownloadEntry = {
  promise: Promise<File>;
  controller: AbortController;
  signals: Set<AbortSignal>;
  hasUnsignaledSubscriber: boolean;
};
const chatMediaDownloads = new Map<string, ChatMediaDownloadEntry>();
const queuedChatMediaDownloads: Array<() => void> = [];
let lastAttachmentCacheCleanupAt = 0;
let attachmentCacheBytesAddedSinceCleanup = 0;
let activeChatMediaDownloads = 0;
let attachmentCacheGeneration = 0;

export type NativeTransferProgress = {
  loaded: number;
  total: number | null;
  progress: number | null;
};

export function isDownloadedAttachmentSizeValid(
  downloadedSize: number,
  responseTotalBytes: number | null,
): boolean {
  const actual = Math.max(0, Number(downloadedSize || 0));
  const responseTotal = Math.max(0, Number(responseTotalBytes || 0));
  return responseTotal <= 0 || actual === responseTotal;
}

function attachmentCacheDirectory(): Directory {
  const directory = new Directory(Paths.document, CACHE_DIRECTORY_NAME);
  directory.create({ intermediates: true, idempotent: true });
  return directory;
}

async function attachmentCacheFile(fileName: string): Promise<File> {
  const userId = Number(await getSessionUserId());
  if (!Number.isInteger(userId) || userId <= 0) throw new Error('Сессия истекла. Войдите снова');
  return new File(attachmentCacheDirectory(), fitNativeFileName(`${userId}-${fileName}`));
}

function cacheEntries(files: File[]) {
  return files.map((entry) => ({
    uri: entry.uri,
    size: Math.max(0, Number(entry.size || 0)),
    modifiedAt: Number(entry.lastModified || entry.creationTime || 0),
  }));
}

export function cleanupAttachmentCache(preserveUri?: string): void {
  const directory = attachmentCacheDirectory();
  const files = directory.list()
    .filter((entry): entry is File => entry instanceof File && entry.exists);
  const evictions = new Set(selectCacheEvictions(cacheEntries(files), {
    preserveUri,
    maxAgeMs: Number.POSITIVE_INFINITY,
  }));
  for (const entry of files) {
    if (evictions.has(entry.uri) && entry.exists) entry.delete();
  }
  lastAttachmentCacheCleanupAt = Date.now();
  attachmentCacheBytesAddedSinceCleanup = 0;
}

function maintainAttachmentCache(preserveUri?: string, addedBytes = 0): void {
  attachmentCacheBytesAddedSinceCleanup = Math.min(
    Number.MAX_SAFE_INTEGER,
    attachmentCacheBytesAddedSinceCleanup + Math.max(0, Number(addedBytes || 0)),
  );
  const now = Date.now();
  const intervalElapsed = lastAttachmentCacheCleanupAt <= 0
    || now < lastAttachmentCacheCleanupAt
    || now - lastAttachmentCacheCleanupAt >= CACHE_CLEANUP_INTERVAL_MS;
  if (!intervalElapsed && attachmentCacheBytesAddedSinceCleanup < CACHE_CLEANUP_SIZE_DELTA_BYTES) return;
  try {
    cleanupAttachmentCache(preserveUri);
  } catch {
    // Cache maintenance must never block an otherwise valid media hit/download.
    lastAttachmentCacheCleanupAt = now;
    attachmentCacheBytesAddedSinceCleanup = 0;
  }
}

function chatMediaAbortError(): Error {
  return Object.assign(new Error('Загрузка медиа отменена'), { name: 'AbortError' });
}

function chatCacheMiss(): Error {
  return Object.assign(
    new Error('Файл не сохранён на устройстве. Подключитесь к сети.'),
    { code: 'CHAT_CACHE_MISS' },
  );
}

// Expo Android surfaces a storage outage as 'response has status: 503' without
// exposing Retry-After; 3s matches the storage contract. Exactly one retry,
// inside the existing shared transfer so concurrent callers still coalesce.
async function downloadChatFile(sourceUrl: string, destination: File, options: AuthenticatedFileDownloadOptions, assertCurrent: () => void): Promise<File> {
  try {
    return await downloadAuthenticatedFile(sourceUrl, destination, options);
  } catch (error) {
    const message = String((error as { message?: unknown })?.message || '');
    if (!/(?:\bstatus(?: code)?[:\s]+|\bHTTP\s+)503\b/i.test(message) && (error as { response?: { status?: number } })?.response?.status !== 503) throw error;
    assertCurrent();
    if (isNativeOfflineReadOnly()) throw chatCacheMiss();
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(chatMediaAbortError()); };
      const timer = setTimeout(() => {
        options.signal?.removeEventListener('abort', abort);
        resolve();
      }, 3000);
      options.signal?.addEventListener('abort', abort, { once: true });
    });
    assertCurrent();
    if (isNativeOfflineReadOnly()) throw chatCacheMiss();
    return downloadAuthenticatedFile(sourceUrl, destination, options);
  }
}

function drainChatMediaDownloadQueue(): void {
  while (
    activeChatMediaDownloads < CHAT_MEDIA_MAX_PARALLEL_DOWNLOADS
    && queuedChatMediaDownloads.length > 0
  ) {
    queuedChatMediaDownloads.shift()?.();
  }
}

function withChatMediaDownloadSlot<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let queued = true;
    const start = () => {
      if (!queued) return;
      queued = false;
      signal?.removeEventListener('abort', cancelQueued);
      if (signal?.aborted) {
        reject(chatMediaAbortError());
        return;
      }
      activeChatMediaDownloads += 1;
      void operation().then(resolve, reject).finally(() => {
        activeChatMediaDownloads = Math.max(0, activeChatMediaDownloads - 1);
        drainChatMediaDownloadQueue();
      });
    };
    const cancelQueued = () => {
      if (!queued) return;
      queued = false;
      const index = queuedChatMediaDownloads.indexOf(start);
      if (index >= 0) queuedChatMediaDownloads.splice(index, 1);
      reject(chatMediaAbortError());
    };
    if (signal?.aborted) {
      queued = false;
      reject(chatMediaAbortError());
      return;
    }
    signal?.addEventListener('abort', cancelQueued, { once: true });
    queuedChatMediaDownloads.push(start);
    drainChatMediaDownloadQueue();
  });
}

export function clearAttachmentCache(): void {
  attachmentCacheGeneration += 1;
  const directory = attachmentCacheDirectory();
  for (const entry of directory.list()) entry.delete();
  lastAttachmentCacheCleanupAt = Date.now();
  attachmentCacheBytesAddedSinceCleanup = 0;
}

export function getAttachmentCacheSize(): number {
  const directory = attachmentCacheDirectory();
  const files = directory.list()
    .filter((entry): entry is File => entry instanceof File && entry.exists);
  return cacheEntries(files).reduce((sum, entry) => sum + entry.size, 0);
}

function downloadFileName(attachment: ChatAttachment): string {
  const safeName = sanitizeNativeFileName(attachment.file_name || 'hubit-file');
  const safeId = String(attachment.id || 'file').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  return `${safeId}-${safeName}`;
}

export async function downloadChatAttachment(
  attachment: ChatAttachment,
  options: {
    signal?: AbortSignal;
    cacheOnly?: boolean;
    onProgress?: (progress: NativeTransferProgress) => void;
  } = {},
): Promise<File> {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') {
    throw new Error('Нативное скачивание доступно только в приложении');
  }
  const sourceUrl = resolveTrustedAttachmentUrl(
    attachment.download_url || attachment.url || attachment.original_url || attachment.variant_urls?.original,
  );
  // Same fencing as trusted media: logout/clear while the download is in flight must not
  // leave the old session's plaintext file behind after the cache was wiped (DMOB-04).
  const cacheGeneration = attachmentCacheGeneration;
  const sessionGeneration = getSessionGeneration();
  const assertCurrent = () => {
    if (cacheGeneration !== attachmentCacheGeneration || sessionGeneration !== getSessionGeneration() || options.signal?.aborted) {
      throw chatMediaAbortError();
    }
  };
  const destination = await attachmentCacheFile(downloadFileName(attachment));
  assertCurrent();
  const metadataSize = Math.max(0, Number(attachment.file_size || 0));
  if (destination.exists && destination.size > 0) {
    options.onProgress?.({ loaded: destination.size, total: destination.size, progress: 1 });
    maintainAttachmentCache(destination.uri);
    return destination;
  }
  if (options.cacheOnly || isNativeOfflineReadOnly()) {
    throw chatCacheMiss();
  }
  if (destination.exists) destination.delete();
  maintainAttachmentCache();
  let responseTotalBytes: number | null = null;
  let published = false;
  try {
    const downloaded = await downloadChatFile(sourceUrl, destination, {
      idempotent: true,
      signal: options.signal,
      preserveSessionOnAuthFailure: true,
      onProgress: ({ bytesWritten, totalBytes }) => {
        if (totalBytes > 0) responseTotalBytes = totalBytes;
        const total = totalBytes > 0 ? totalBytes : metadataSize || null;
        options.onProgress?.({
          loaded: bytesWritten,
          total,
          progress: total ? Math.max(0, Math.min(1, bytesWritten / total)) : null,
        });
      },
    }, assertCurrent);
    published = true;
    assertCurrent();
    if (!isDownloadedAttachmentSizeValid(downloaded.size, responseTotalBytes)) {
      if (downloaded.exists) downloaded.delete();
      throw new Error('Скачанный файл имеет неверный размер');
    }
    maintainAttachmentCache(downloaded.uri, downloaded.size);
    return downloaded;
  } catch (error) {
    // The staged download cleans up its own partial files; a fulfilled competing
    // transfer may own the destination now, so only remove bytes this call
    // published when the session/cache was invalidated underneath it (logout).
    if (published && (cacheGeneration !== attachmentCacheGeneration || sessionGeneration !== getSessionGeneration()) && destination.exists) {
      destination.delete();
    }
    throw error;
  }
}

// A shared download must not be tied to the first caller's AbortSignal: later
// subscribers still need the file when the first caller aborts (unmount).
// The transfer is cancelled only once every signaled subscriber aborted and
// no unsignaled subscriber remains.
function abortOrphanedChatMediaDownload(entry: ChatMediaDownloadEntry): void {
  if (entry.signals.size === 0 && !entry.hasUnsignaledSubscriber) {
    entry.controller.abort();
  }
}

function subscribeChatMediaDownload(
  entry: ChatMediaDownloadEntry,
  signal?: AbortSignal,
): Promise<File> {
  return new Promise<File>((resolve, reject) => {
    let settled = false;
    const unsubscribe = () => {
      if (!signal) return;
      entry.signals.delete(signal);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      unsubscribe();
      abortOrphanedChatMediaDownload(entry);
      reject(chatMediaAbortError());
    };
    if (signal) {
      if (signal.aborted) {
        reject(chatMediaAbortError());
        return;
      }
      entry.signals.add(signal);
      signal.addEventListener('abort', onAbort, { once: true });
    } else {
      entry.hasUnsignaledSubscriber = true;
    }
    entry.promise.then(
      (file) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        resolve(file);
      },
      (error) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        reject(error);
      },
    );
  });
}

export async function downloadTrustedChatMedia(
  url: string,
  cacheName: string,
  options: { forceDownload?: boolean; signal?: AbortSignal } = {},
): Promise<File> {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') {
    throw new Error('Нативное скачивание доступно только в приложении');
  }
  const cacheGeneration = attachmentCacheGeneration;
  const sessionGeneration = getSessionGeneration();
  const sourceUrl = resolveTrustedChatMediaUrl(url);
  const destination = await attachmentCacheFile(sanitizeNativeFileName(cacheName));
  if (options.signal?.aborted || cacheGeneration !== attachmentCacheGeneration || sessionGeneration !== getSessionGeneration()) {
    throw chatMediaAbortError();
  }
  if (isNativeOfflineReadOnly()) {
    if (!options.forceDownload && destination.exists && destination.size > 0) {
      maintainAttachmentCache(destination.uri);
      return destination;
    }
    throw chatCacheMiss();
  }
  // A decode-triggered refresh owns this URI until completion, even while its
  // previous cached file still exists. Share it before considering a cache hit.
  const pending = chatMediaDownloads.get(destination.uri);
  if (pending) return subscribeChatMediaDownload(pending, options.signal);
  if (destination.exists && destination.size > 0 && !options.forceDownload) {
    maintainAttachmentCache(destination.uri);
    return destination;
  }
  const controller = new AbortController();
  const sharedSignal = controller.signal;
  const assertCurrent = () => {
    if (cacheGeneration !== attachmentCacheGeneration || sessionGeneration !== getSessionGeneration() || sharedSignal.aborted) {
      throw chatMediaAbortError();
    }
  };
  assertCurrent();
  const download = withChatMediaDownloadSlot(async () => {
    assertCurrent();
    // The device may have gone offline while this transfer waited in the queue.
    if (isNativeOfflineReadOnly()) {
      throw chatCacheMiss();
    }
    const hadExisting = destination.exists && destination.size > 0;
    if (!hadExisting) {
      if (destination.exists) destination.delete();
      maintainAttachmentCache();
      try {
        const downloaded = await downloadChatFile(sourceUrl, destination, {
          idempotent: true,
          signal: sharedSignal,
          preserveSessionOnAuthFailure: true,
        }, assertCurrent);
        assertCurrent();
        maintainAttachmentCache(downloaded.uri, downloaded.size);
        return downloaded;
      } catch (error) {
        if (destination.exists) destination.delete();
        throw error;
      }
    }

    // Refresh without deleting the working original until the replacement is verified.
    const staging = await attachmentCacheFile(`pending-${sanitizeNativeFileName(cacheName)}`);
    assertCurrent();
    if (isNativeOfflineReadOnly()) {
      throw chatCacheMiss();
    }
    if (staging.exists) staging.delete();
    try {
      const downloaded = await downloadChatFile(sourceUrl, staging, {
        idempotent: true,
        signal: sharedSignal,
        preserveSessionOnAuthFailure: true,
      }, assertCurrent);
      assertCurrent();
      if (typeof downloaded.move === 'function') {
        await downloaded.move(destination, { overwrite: true });
      } else if (typeof downloaded.copy === 'function') {
        await downloaded.copy(destination, { overwrite: true });
        if (staging.exists) staging.delete();
      } else {
        throw new Error('Не удалось заменить локальную копию вложения');
      }
      try {
        assertCurrent();
      } catch (error) {
        if (destination.exists) destination.delete();
        throw error;
      }
      maintainAttachmentCache(destination.uri, destination.size);
      return destination;
    } catch (error) {
      if (staging.exists) staging.delete();
      if (destination.exists && destination.size > 0) {
        maintainAttachmentCache(destination.uri, destination.size);
      }
      throw error;
    }
  }, sharedSignal).finally(() => {
    if (chatMediaDownloads.get(destination.uri) === entry) chatMediaDownloads.delete(destination.uri);
  });
  const entry: ChatMediaDownloadEntry = {
    promise: download,
    controller,
    signals: new Set(),
    hasUnsignaledSubscriber: false,
  };
  chatMediaDownloads.set(destination.uri, entry);
  return subscribeChatMediaDownload(entry, options.signal);
}

function nativeHandoffType(file: File, mimeType?: string | null): string {
  const declared = mimeType?.split(';', 1)[0].trim().toLowerCase();
  if (declared && declared !== 'application/octet-stream' && !declared.endsWith('/*')) return declared;
  return file.type || 'application/octet-stream';
}

export async function openNativeFile(file: File, mimeType?: string | null): Promise<void> {
  if (Platform.OS === 'ios') {
    if (await filePreview?.previewAsync(file.uri)) return;
    // Expo Go has no local Quick Look module. Keep the system file handoff available.
    return shareNativeFile(file, file.name, mimeType);
  }
  if (Platform.OS !== 'android') throw new Error('Открытие файла доступно только в приложении');
  try {
    await IntentLauncher.startActivityAsync(ANDROID_VIEW_ACTION, {
      data: file.contentUri,
      type: nativeHandoffType(file, mimeType),
      flags: FLAG_GRANT_READ_URI_PERMISSION,
    });
  } catch (error) {
    const reason = error as { code?: string; message?: string } | null;
    if (reason?.code !== 'ERR_ACTIVITY_NOT_FOUND'
      && !/ActivityNotFoundException|No Activity found to handle Intent/i.test(reason?.message || '')) throw error;
    return shareNativeFile(file, file.name, mimeType);
  }
}

export async function shareNativeFile(
  file: File,
  fileName: string,
  mimeType?: string | null,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  if (!(await Sharing.isAvailableAsync())) throw new Error('Системное меню «Поделиться» недоступно');
  if (signal?.aborted) return;
  await Sharing.shareAsync(file.uri, {
    dialogTitle: `Поделиться: ${sanitizeNativeFileName(fileName)}`,
    mimeType: nativeHandoffType(file, mimeType),
  });
}
