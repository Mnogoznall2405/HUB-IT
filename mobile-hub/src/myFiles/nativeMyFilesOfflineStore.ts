import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import type { MyFileRecord } from '../api/myFilesApi';
import {
  deleteEncryptedNativeSnapshot,
  hasEncryptedNativeSnapshot,
  readEncryptedNativeSnapshot,
  writeEncryptedNativeSnapshot,
} from '../cache/nativeSnapshotStorage';
import { sanitizeNativeFileName } from '../files/filePolicy';

const OFFLINE_DIRECTORY_NAME = 'hubit-my-files-offline';
const OFFLINE_MANIFEST_SCOPE = 'my-files-offline-manifest';
const OFFLINE_DISK_RESERVE_BYTES = 128 * 1024 * 1024;
const MAX_OFFLINE_ENTRIES = 500;

type OfflineFileEntry = {
  fileId: string;
  localName: string;
  fileName: string;
  mimeType: string;
  size: number;
  serverUpdatedAt: string;
  expiresAt: string;
  storedAt: number;
  record?: MyFileRecord;
};

type OfflineFileManifest = {
  version: 1;
  userId: number;
  entries: OfflineFileEntry[];
};

const writeLocks = new Map<number, Promise<void>>();

function normalizedUserId(userId: number): number | null {
  const value = Number(userId || 0);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function expectedFileSize(item: MyFileRecord): number {
  return Math.max(0, Number(
    item.storage_mode === 'optimized_media' ? item.stored_size_bytes : item.original_size_bytes,
  ));
}

function fileExpiryMs(value: string | null | undefined): number {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function safeFileId(fileId: string): string {
  const normalized = String(fileId || '').trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 160);
  if (!normalized) throw new Error('Не выбран файл для офлайн-доступа');
  return normalized;
}

function stableFileIdHash(fileId: string): string {
  let hash = 2166136261;
  for (const character of String(fileId || '')) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(36);
}

function offlineLocalName(fileId: string, fileName: string): string {
  const safeName = sanitizeNativeFileName(fileName);
  const dot = safeName.lastIndexOf('.');
  const extension = dot > 0
    ? `.${safeName.slice(dot + 1).replace(/[^A-Za-z0-9]/g, '').slice(0, 16)}`
    : '';
  return `${safeFileId(fileId).slice(0, 96)}-${stableFileIdHash(fileId)}${extension === '.' ? '' : extension}`;
}

function offlineRootDirectory(): Directory {
  return new Directory(Paths.document, OFFLINE_DIRECTORY_NAME);
}

function offlineUserDirectory(userId: number, create = false): Directory {
  const directory = new Directory(offlineRootDirectory(), `user-${userId}`);
  if (create) directory.create({ intermediates: true, idempotent: true });
  return directory;
}

function offlineFile(userId: number, localName: string): File {
  return new File(offlineUserDirectory(userId), localName);
}

function emptyManifest(userId: number): OfflineFileManifest {
  return { version: 1, userId, entries: [] };
}

function normalizeEntry(value: unknown): OfflineFileEntry | null {
  const raw = value as Partial<OfflineFileEntry>;
  const fileId = String(raw?.fileId || '').trim();
  const localName = String(raw?.localName || '').trim();
  const fileName = String(raw?.fileName || '').trim();
  const size = Math.max(0, Number(raw?.size || 0));
  const storedAt = Number(raw?.storedAt || 0);
  if (
    !fileId
    || !localName
    || localName.includes('/')
    || localName.includes('\\')
    || !fileName
    || !Number.isFinite(size)
    || size <= 0
    || !Number.isFinite(storedAt)
    || storedAt <= 0
  ) return null;
  return {
    fileId,
    localName,
    fileName,
    mimeType: String(raw.mimeType || 'application/octet-stream'),
    size,
    serverUpdatedAt: String(raw.serverUpdatedAt || ''),
    expiresAt: String(raw.expiresAt || ''),
    storedAt,
    record: raw.record && raw.record.id === fileId ? raw.record : undefined,
  };
}

class ManifestReadError extends Error {}

async function readManifest(userId: number): Promise<OfflineFileManifest> {
  try {
    const raw = await readEncryptedNativeSnapshot(OFFLINE_MANIFEST_SCOPE, userId);
    if (!raw) {
      // `null` covers transient bridge/key/read failures too — only a proven
      // absence may be treated as an empty manifest, otherwise a failed read
      // followed by pin/remove would erase every pinned entry.
      if (await hasEncryptedNativeSnapshot(OFFLINE_MANIFEST_SCOPE, userId)) {
        throw new ManifestReadError('Не удалось прочитать индекс офлайн-копий файлов');
      }
      return emptyManifest(userId);
    }
    const parsed = JSON.parse(raw) as Partial<OfflineFileManifest>;
    if (parsed.version !== 1 || parsed.userId !== userId || !Array.isArray(parsed.entries)) {
      await deleteEncryptedNativeSnapshot(OFFLINE_MANIFEST_SCOPE, userId).catch(() => undefined);
      return emptyManifest(userId);
    }
    const entries: OfflineFileEntry[] = [];
    const ids = new Set<string>();
    for (const value of parsed.entries) {
      const entry = normalizeEntry(value);
      if (!entry || ids.has(entry.fileId)) continue;
      ids.add(entry.fileId);
      entries.push(entry);
    }
    return { version: 1, userId, entries: entries.slice(0, MAX_OFFLINE_ENTRIES) };
  } catch (error) {
    if (error instanceof ManifestReadError) throw error;
    await deleteEncryptedNativeSnapshot(OFFLINE_MANIFEST_SCOPE, userId).catch(() => undefined);
    return emptyManifest(userId);
  }
}

async function writeManifest(manifest: OfflineFileManifest): Promise<void> {
  if (!manifest.entries.length) {
    await deleteEncryptedNativeSnapshot(OFFLINE_MANIFEST_SCOPE, manifest.userId);
    return;
  }
  const stored = await writeEncryptedNativeSnapshot(
    OFFLINE_MANIFEST_SCOPE,
    manifest.userId,
    JSON.stringify(manifest),
  );
  if (!stored) throw new Error('Не удалось сохранить офлайн-копию файла');
}

async function withWriteLock<T>(userId: number, operation: () => Promise<T>): Promise<T> {
  const previous = writeLocks.get(userId) || Promise.resolve();
  let resolveResult: (value: T | PromiseLike<T>) => void;
  let rejectResult: (reason?: unknown) => void;
  const result = new Promise<T>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const current = previous.catch(() => undefined).then(async () => {
    try {
      resolveResult(await operation());
    } catch (error) {
      rejectResult(error);
    }
  }).finally(() => {
    if (writeLocks.get(userId) === current) writeLocks.delete(userId);
  });
  writeLocks.set(userId, current);
  return result;
}

function entryMatchesItem(entry: OfflineFileEntry, item: MyFileRecord): boolean {
  const expectedSize = expectedFileSize(item);
  const expiresAt = fileExpiryMs(entry.expiresAt);
  const itemUpdatedAt = String(item.updated_at || '').trim();
  return entry.fileId === item.id
    && (!expectedSize || entry.size === expectedSize)
    && (!expiresAt || expiresAt > Date.now())
    // A same-size edit (e.g. an ONLYOFFICE save) keeps the byte count but
    // bumps updated_at — a pinned copy with another timestamp is stale.
    && (!itemUpdatedAt || entry.serverUpdatedAt === itemUpdatedAt);
}

function entryFileIsValid(userId: number, entry: OfflineFileEntry): boolean {
  const file = offlineFile(userId, entry.localName);
  return file.exists && file.size === entry.size;
}

/** The pinned manifest is independent of the last visited server folder. */
export async function listNativeMyFilesOffline(userId: number): Promise<MyFileRecord[]> {
  const owner = normalizedUserId(userId);
  if (!owner || Platform.OS === 'web') return [];
  const entries = await checkedOfflineEntries(owner);
  return entries.map(entry => ({
    id: entry.fileId,
    original_file_name: String(entry.record?.original_file_name || entry.fileName),
    download_file_name: entry.fileName,
    mime_type: entry.mimeType,
    download_mime_type: entry.mimeType,
    original_size_bytes: entry.size,
    stored_size_bytes: entry.size,
    saved_size_bytes: 0,
    retention_days: Number(entry.record?.retention_days || 0),
    folder_id: entry.record?.folder_id ? String(entry.record.folder_id) : null,
    status: 'ready', storage_mode: 'stored', error_text: '',
    security_scan_status: String(entry.record?.security_scan_status || 'unknown'),
    preview_kind: '', preview_available: false, preview_status: '', preview_max_bytes: 0,
    is_shared: false, is_favorite: false, share_expires_at: null,
    created_at: entry.record?.created_at ? String(entry.record.created_at) : null,
    updated_at: entry.serverUpdatedAt || null,
    expires_at: entry.expiresAt || null,
  }));
}

export async function getNativeMyFilesOfflineFile(
  userId: number,
  item: MyFileRecord,
): Promise<File | null> {
  const owner = normalizedUserId(userId);
  if (!owner || Platform.OS === 'web') return null;
  const manifest = await readManifest(owner).catch(() => null);
  if (!manifest) return null;
  const entry = manifest.entries.find((candidate) => candidate.fileId === item.id);
  if (!entry) return null;
  if (entryMatchesItem(entry, item) && entryFileIsValid(owner, entry)) {
    return offlineFile(owner, entry.localName);
  }
  await removeNativeMyFileOffline(owner, item.id);
  return null;
}

export async function getNativeMyFilesOfflineIds(
  userId: number,
  items: readonly MyFileRecord[],
): Promise<Set<string>> {
  const owner = normalizedUserId(userId);
  if (!owner || Platform.OS === 'web' || !items.length) return new Set();
  const entries = await checkedOfflineEntries(owner, new Map(items.map(item => [item.id, item])));
  return new Set(entries.map(entry => entry.fileId));
}

async function checkedOfflineEntries(
  owner: number,
  visible?: ReadonlyMap<string, MyFileRecord>,
): Promise<OfflineFileEntry[]> {
  return withWriteLock(owner, async () => {
    const manifest = await readManifest(owner).catch(() => null);
    if (!manifest) return [];
    const valid: OfflineFileEntry[] = [];
    const removed = new Set<string>();
    for (const entry of manifest.entries) {
      const item = visible?.get(entry.fileId);
      // Only the full offline list needs filesystem probes across all folders.
      if (visible && !item) continue;
      const current = item
        ? entryMatchesItem(entry, item)
        : !entry.expiresAt || fileExpiryMs(entry.expiresAt) > Date.now();
      if (current && entryFileIsValid(owner, entry)) {
        valid.push(entry);
      } else {
        removed.add(entry.fileId);
        const file = offlineFile(owner, entry.localName);
        if (file.exists) file.delete();
      }
    }
    if (removed.size) {
      await writeManifest({ ...manifest, entries: manifest.entries.filter(entry => !removed.has(entry.fileId)) });
    }
    return valid;
  });
}

export async function pinNativeMyFileOffline(
  userId: number,
  item: MyFileRecord,
  source: File,
): Promise<File> {
  const owner = normalizedUserId(userId);
  if (!owner || Platform.OS === 'web') throw new Error('Офлайн-копия доступна только в приложении');
  if (!source.exists || source.size <= 0) throw new Error('Файл пустой или недоступен');
  const expectedSize = expectedFileSize(item);
  if (expectedSize && source.size !== expectedSize) {
    throw new Error('Скачанный файл имеет неверный размер');
  }
  const expiresAtMs = fileExpiryMs(item.expires_at);
  if (expiresAtMs && expiresAtMs <= Date.now()) throw new Error('Срок хранения файла истёк');

  return withWriteLock(owner, async () => {
    const manifest = await readManifest(owner);
    const existing = manifest.entries.find((entry) => entry.fileId === item.id);
    if (existing && entryMatchesItem(existing, item) && entryFileIsValid(owner, existing)) {
      // Контент совпадает — но переименование/срок могли измениться: запись
      // обновляем, иначе офлайн-копия навсегда отдаёт старое имя.
      const visibleFileName = sanitizeNativeFileName(item.download_file_name || item.original_file_name || 'file.bin');
      const serverUpdatedAt = String(item.updated_at || '');
      const expiresAt = String(item.expires_at || '');
      const mimeType = String(item.download_mime_type || item.mime_type || existing.mimeType);
      if (existing.fileName !== visibleFileName
        || existing.serverUpdatedAt !== serverUpdatedAt
        || existing.expiresAt !== expiresAt
        || existing.mimeType !== mimeType
        || existing.record !== item) {
        const updated: OfflineFileEntry = {
          ...existing,
          fileName: visibleFileName,
          mimeType,
          serverUpdatedAt,
          expiresAt,
          record: item,
        };
        await writeManifest({
          ...manifest,
          entries: manifest.entries.map((entry) => (entry.fileId === item.id ? updated : entry)),
        });
      }
      return offlineFile(owner, existing.localName);
    }
    if (!existing && manifest.entries.length >= MAX_OFFLINE_ENTRIES) {
      throw new Error('Достигнут лимит офлайн-файлов. Удалите ненужные копии');
    }
    const available = Number(Paths.availableDiskSpace || 0);
    if (Number.isFinite(available) && available > 0 && source.size + OFFLINE_DISK_RESERVE_BYTES > available) {
      throw new Error('Недостаточно свободного места для офлайн-копии');
    }

    const directory = offlineUserDirectory(owner, true);
    const visibleFileName = sanitizeNativeFileName(item.download_file_name || item.original_file_name || 'file.bin');
    const localName = offlineLocalName(item.id, visibleFileName);
    const destination = new File(directory, localName);
    const temporary = new File(directory, `${localName}.partial`);
    if (temporary.exists) temporary.delete();
    try {
      await source.copy(temporary, { overwrite: true });
      if (!temporary.exists || temporary.size !== source.size) {
        throw new Error('Офлайн-копия файла повреждена');
      }
      await temporary.move(destination, { overwrite: true });
      const entry: OfflineFileEntry = {
        fileId: item.id,
        localName,
        fileName: visibleFileName,
        mimeType: String(item.download_mime_type || item.mime_type || 'application/octet-stream'),
        size: source.size,
        serverUpdatedAt: String(item.updated_at || ''),
        expiresAt: String(item.expires_at || ''),
        storedAt: Date.now(),
        record: item,
      };
      await writeManifest({
        version: 1,
        userId: owner,
        entries: [entry, ...manifest.entries.filter((candidate) => candidate.fileId !== item.id)],
      });
      if (existing && existing.localName !== localName) {
        const previous = offlineFile(owner, existing.localName);
        if (previous.exists) previous.delete();
      }
      return destination;
    } catch (error) {
      if (temporary.exists) temporary.delete();
      if (destination.exists) destination.delete();
      throw error;
    }
  });
}

export async function removeNativeMyFileOffline(userId: number, fileId: string): Promise<void> {
  const owner = normalizedUserId(userId);
  const normalizedFileId = String(fileId || '').trim();
  if (!owner || !normalizedFileId || Platform.OS === 'web') return;
  await withWriteLock(owner, async () => {
    const manifest = await readManifest(owner);
    const removed = manifest.entries.filter((entry) => entry.fileId === normalizedFileId);
    for (const entry of removed) {
      const file = offlineFile(owner, entry.localName);
      if (file.exists) file.delete();
    }
    await writeManifest({
      ...manifest,
      entries: manifest.entries.filter((entry) => entry.fileId !== normalizedFileId),
    });
  });
}

export async function clearNativeMyFilesOffline(userId: number): Promise<void> {
  const owner = normalizedUserId(userId);
  if (!owner || Platform.OS === 'web') return;
  await withWriteLock(owner, async () => {
    const directory = offlineUserDirectory(owner);
    if (directory.exists) directory.delete();
    await deleteEncryptedNativeSnapshot(OFFLINE_MANIFEST_SCOPE, owner);
  });
}
