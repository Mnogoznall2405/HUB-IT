import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import { getMailAttachmentPreview, type MailAttachment, type MailUploadFile } from '../api/mailApi';
import { API_V1_BASE } from '../api/config';
import { getSessionUserId } from '../auth/tokenStore';
import { downloadAuthenticatedFile } from '../files/authenticatedFileDownload';
import { fitNativeFileName, sanitizeNativeFileName, selectCacheEvictions, validateUploadFile } from '../files/filePolicy';
import {
  getNativeMailAttachmentKind,
  resolveNativeMailAttachmentMimeType,
} from './nativeMailAttachmentVisual';

export const MAIL_UPLOAD_MAX_FILES = 10;
export const MAIL_UPLOAD_MAX_FILE_BYTES = 15 * 1024 * 1024;
export const MAIL_UPLOAD_MAX_TOTAL_BYTES = 25 * 1024 * 1024;
export const MAIL_IMAGE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
export const MAIL_INLINE_IMAGE_DATA_MAX_BYTES = 4 * 1024 * 1024;
const MAIL_IMAGE_PREVIEW_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAIL_INLINE_IMAGE_DATA_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAIL_IMAGE_PREVIEW_MAX_FILES = 8;

export function validateMailUploadFiles(files: MailUploadFile[]): MailUploadFile[] {
  if (files.length > MAIL_UPLOAD_MAX_FILES) {
    throw new Error(`К письму можно прикрепить не больше ${MAIL_UPLOAD_MAX_FILES} файлов`);
  }
  const normalized = files.map((file) => {
    const policy = validateUploadFile({ name: file.name, mimeType: file.mimeType, size: file.size });
    if (policy.size > MAIL_UPLOAD_MAX_FILE_BYTES) {
      throw new Error(`Файл «${policy.name}» превышает 15 МБ`);
    }
    return { ...file, name: policy.name, mimeType: policy.mimeType || 'application/octet-stream', size: policy.size };
  });
  const total = normalized.reduce((sum, file) => sum + file.size, 0);
  if (total > MAIL_UPLOAD_MAX_TOTAL_BYTES) throw new Error('Общий размер вложений превышает 25 МБ');
  return normalized;
}

export async function pickMailAttachments(existing: MailUploadFile[] = []): Promise<MailUploadFile[]> {
  const result = await DocumentPicker.getDocumentAsync({
    copyToCacheDirectory: true,
    multiple: true,
    type: '*/*',
  });
  if (result.canceled) return existing;
  const added = (result.assets || []).map((asset) => {
    const local = new File(asset.uri);
    return {
      uri: asset.uri,
      name: asset.name,
      mimeType: asset.mimeType || local.type || 'application/octet-stream',
      size: Number(asset.size || local.size || 0),
    };
  });
  return validateMailUploadFiles([...existing, ...added]);
}

const MAIL_CACHE_DIRECTORY_NAME = 'hubit-mail-v3';
const LEGACY_MAIL_CACHE_DIRECTORY_NAMES = ['hubit-mail-v2'] as const;
const MAIL_CACHE_KEY_PREFIX_LENGTH = 64;
let legacyMailCachesCleared = false;

// The previous truncated key collided for same-named attachments in one mailbox.
// Keep a short readable prefix for debugging and append a hash of the full identity.
export function stableMailCacheHash(value: string): string {
  let hash = 2166136261;
  for (const character of String(value || '')) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(36);
}

export function buildMailCacheKey({
  messageId,
  reference = '',
  mailboxId = '',
}: {
  messageId: string;
  reference?: string;
  mailboxId?: string;
}): string {
  const identity = `${String(messageId || '').trim()}\u0000${String(reference || '').trim()}`;
  const safePrefix = identity.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, MAIL_CACHE_KEY_PREFIX_LENGTH);
  const hashIdentity = mailboxId ? JSON.stringify([mailboxId, identity]) : identity;
  return `${safePrefix}-${stableMailCacheHash(hashIdentity)}`;
}
function clearLegacyMailCaches(): void {
  for (const directoryName of LEGACY_MAIL_CACHE_DIRECTORY_NAMES) {
    try {
      const legacyDirectory = new Directory(Paths.document, directoryName);
      if (legacyDirectory.exists) legacyDirectory.delete();
    } catch {
      // Legacy cache cleanup must never block a valid attachment open.
    }
  }
}

function clearLegacyMailCachesOnce(): void {
  if (legacyMailCachesCleared) return;
  legacyMailCachesCleared = true;
  clearLegacyMailCaches();
}

function mailCacheDirectory(): Directory {
  clearLegacyMailCachesOnce();
  const directory = new Directory(Paths.document, MAIL_CACHE_DIRECTORY_NAME);
  directory.create({ intermediates: true, idempotent: true });
  return directory;
}

export function clearNativeMailCache(): void {
  clearLegacyMailCaches();
  for (const entry of mailCacheDirectory().list()) entry.delete();
}

export function getNativeMailCacheSize(): number {
  return mailCacheDirectory().list().reduce((total, entry) => (
    entry instanceof File && entry.exists ? total + Math.max(0, Number(entry.size || 0)) : total
  ), 0);
}

// The attachment cache is server-reproducible content: bound it by age and
// total size instead of growing until logout. Eviction is throttled like the
// chat attachment cache so directory scans stay rare.
const MAIL_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAIL_CACHE_MAX_BYTES = 256 * 1024 * 1024;
const MAIL_CACHE_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const MAIL_CACHE_CLEANUP_SIZE_DELTA_BYTES = 16 * 1024 * 1024;
let lastMailCacheCleanupAt = 0;
let mailCacheBytesAddedSinceCleanup = 0;

function maintainMailCache(preserveUri?: string, addedBytes = 0): void {
  mailCacheBytesAddedSinceCleanup = Math.min(
    Number.MAX_SAFE_INTEGER,
    mailCacheBytesAddedSinceCleanup + Math.max(0, Number(addedBytes || 0)),
  );
  const now = Date.now();
  const intervalElapsed = lastMailCacheCleanupAt <= 0
    || now < lastMailCacheCleanupAt
    || now - lastMailCacheCleanupAt >= MAIL_CACHE_CLEANUP_INTERVAL_MS;
  if (!intervalElapsed && mailCacheBytesAddedSinceCleanup < MAIL_CACHE_CLEANUP_SIZE_DELTA_BYTES) return;
  try {
    const files = mailCacheDirectory().list()
      .filter((entry): entry is File => entry instanceof File && entry.exists);
    const evictions = new Set(selectCacheEvictions(
      files.map((entry) => ({
        uri: entry.uri,
        size: Math.max(0, Number(entry.size || 0)),
        modifiedAt: Number(entry.lastModified || entry.creationTime || 0),
      })),
      { preserveUri, maxAgeMs: MAIL_CACHE_MAX_AGE_MS, maxBytes: MAIL_CACHE_MAX_BYTES },
    ));
    for (const entry of files) {
      if (evictions.has(entry.uri) && entry.exists) entry.delete();
    }
  } catch {
    // Cache maintenance must never block a valid attachment open/download.
  }
  lastMailCacheCleanupAt = now;
  mailCacheBytesAddedSinceCleanup = 0;
}

async function mailCacheFile(fileName: string): Promise<File> {
  const userId = Number(await getSessionUserId());
  if (!Number.isInteger(userId) || userId <= 0) throw new Error('Сессия истекла. Войдите снова');
  return new File(mailCacheDirectory(), fitNativeFileName(`${userId}-${fileName}`));
}

function attachmentReference(attachment: MailAttachment): string {
  const value = String(attachment.download_token || attachment.id || '').trim();
  if (!value || value.length > 8_192) throw new Error('У вложения отсутствует безопасная ссылка');
  if (attachment.downloadable === false) throw new Error('Это вложение нельзя скачать');
  return value;
}

export function canPreviewMailAttachment(attachment: MailAttachment): boolean {
  const name = String(attachment.name || '').trim().toLowerCase();
  const contentType = String(attachment.content_type || '').trim().toLowerCase();
  return [
    'xls', 'xlsx', 'xlsm', 'xlt', 'xltx', 'xltm', 'ods',
    'doc', 'docx', 'docm', 'dot', 'dotx', 'rtf', 'odt',
    'ppt', 'pptx', 'pptm', 'pot', 'potx', 'potm', 'odp',
  ].some((extension) => name.endsWith(`.${extension}`)) || [
    'spreadsheetml', 'ms-excel', 'opendocument.spreadsheet',
    'wordprocessingml', 'msword', 'opendocument.text', 'rtf',
    'presentationml', 'ms-powerpoint', 'opendocument.presentation',
  ].some((marker) => contentType.includes(marker));
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error('Загрузка отменена'), { name: 'AbortError' });
}

async function authenticatedMailDownload(
  sourceUrl: string,
  destination: File,
  options: { signal?: AbortSignal } = {},
): Promise<File> {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') {
    throw new Error('Нативное скачивание доступно только в приложении');
  }
  checkCancelled(options.signal);
  const downloaded = await downloadAuthenticatedFile(sourceUrl, destination, {
    idempotent: true,
    signal: options.signal,
  });
  maintainMailCache(downloaded.uri, downloaded.size);
  return downloaded;
}

export function validateDownloadedMailAttachment(
  file: Pick<File, 'exists' | 'size'>,
  expectedSize = 0,
): void {
  void expectedSize;
  if (!file.exists || Number(file.size || 0) <= 0) {
    throw new Error('Сервер вернул пустой файл вложения');
  }
}

function mailAttachmentDownloadName(attachment: MailAttachment): string {
  const safeName = sanitizeNativeFileName(attachment.name || 'mail-file');
  const contentType = String(attachment.content_type || '').trim().toLowerCase();
  if (contentType === 'message/rfc822' && !safeName.toLowerCase().endsWith('.eml')) {
    return `${safeName}.eml`;
  }
  return safeName;
}

function mailEndpointUrl(path: string, mailboxId: string): string {
  const query = new URLSearchParams();
  if (mailboxId) query.set('mailbox_id', mailboxId);
  return `${API_V1_BASE}${path}${query.size ? `?${query.toString()}` : ''}`;
}

export async function downloadMailMessageSource(
  messageId: string,
  mailboxId: string,
  suggestedName: string,
  options: { signal?: AbortSignal } = {},
): Promise<File> {
  const id = String(messageId || '').trim();
  if (!id || id.length > 8_192) throw new Error('Не указано письмо');
  checkCancelled(options.signal);
  const baseName = sanitizeNativeFileName(String(suggestedName || 'message').replace(/\.eml$/i, ''));
  const key = buildMailCacheKey({ messageId: id, mailboxId });
  const destination = await mailCacheFile(`${key}-${baseName}.eml`);
  return authenticatedMailDownload(
    mailEndpointUrl(`/mail/messages/${encodeURIComponent(id)}/eml`, mailboxId),
    destination,
    options,
  );
}

export async function downloadMailAttachmentPreviewPdf(
  messageId: string,
  mailboxId: string,
  attachment: MailAttachment,
  options: {
    signal?: AbortSignal;
    maxAttempts?: number;
    wait?: (milliseconds: number) => Promise<void>;
  } = {},
): Promise<File> {
  if (!canPreviewMailAttachment(attachment)) throw new Error('Для этого типа файла PDF-предпросмотр недоступен');
  const id = String(messageId || '').trim();
  if (!id || id.length > 8_192) throw new Error('Не указано письмо');
  const reference = attachmentReference(attachment);
  const attempts = Math.max(1, Math.min(12, Number(options.maxAttempts || 6)));
  const wait = options.wait || ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  let metadata: Awaited<ReturnType<typeof getMailAttachmentPreview>> = {};
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    checkCancelled(options.signal);
    metadata = await getMailAttachmentPreview(id, reference, mailboxId);
    checkCancelled(options.signal);
    const status = String(metadata.status || '').trim().toLowerCase();
    if (status === 'ready') break;
    if (status === 'failed') throw new Error(String(metadata.detail || 'Сервер не смог подготовить PDF-предпросмотр'));
    if (attempt < attempts - 1) {
      await wait(Math.max(100, Math.min(2_000, Number(metadata.retry_after_ms || 500))));
    }
  }
  if (String(metadata.status || '').trim().toLowerCase() !== 'ready') {
    throw new Error('Предпросмотр ещё готовится. Повторите через несколько секунд');
  }
  const baseName = sanitizeNativeFileName(
    String(metadata.pdf_filename || attachment.name || 'preview').replace(/\.[^.]+$/i, ''),
  );
  const key = buildMailCacheKey({ messageId: id, reference, mailboxId });
  const destination = await mailCacheFile(`${key}-${baseName}.pdf`);
  return authenticatedMailDownload(
    mailEndpointUrl(
      `/mail/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(reference)}/preview/pdf`,
      mailboxId,
    ),
    destination,
    options,
  );
}

export async function downloadMailAttachment(
  messageId: string,
  mailboxId: string,
  attachment: MailAttachment,
  options: { signal?: AbortSignal; cacheOnly?: boolean } = {},
): Promise<File> {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') {
    throw new Error('Нативное скачивание доступно только в приложении');
  }
  const normalizedMessageId = String(messageId || '').trim();
  if (!normalizedMessageId || normalizedMessageId.length > 8_192) throw new Error('Не указано письмо');
  const reference = attachmentReference(attachment);
  checkCancelled(options.signal);
  const query = new URLSearchParams();
  if (mailboxId) query.set('mailbox_id', mailboxId);
  const suffix = query.toString();
  const sourceUrl = `${API_V1_BASE}/mail/messages/${encodeURIComponent(normalizedMessageId)}/attachments/${encodeURIComponent(reference)}${suffix ? `?${suffix}` : ''}`;
  const safeName = mailAttachmentDownloadName(attachment);
  const key = buildMailCacheKey({ messageId: normalizedMessageId, reference, mailboxId });
  const destination = await mailCacheFile(`${key}-${safeName}`);
  checkCancelled(options.signal);
  const expectedSize = Math.max(0, Number(attachment.size || 0));
  // Exchange metadata size is unreliable — a non-empty cached/downloaded file
  // is trusted regardless of the declared size (see the size-mismatch test).
  if (destination.exists && Number(destination.size || 0) > 0) {
    maintainMailCache(destination.uri);
    return destination;
  }
  if (options.cacheOnly) throw new Error('Файл не сохранён на устройстве. Подключитесь к сети.');
  const downloaded = await downloadAuthenticatedFile(sourceUrl, destination, {
    idempotent: true,
    signal: options.signal,
  });
  validateDownloadedMailAttachment(downloaded, expectedSize);
  maintainMailCache(downloaded.uri, downloaded.size);
  return downloaded;
}

/**
 * Downloads images through the authenticated native channel. Regular images
 * use a local URI; CID images additionally receive a bounded data URL so the
 * sandboxed HTML document can render them without exposing auth headers.
 */
export async function hydrateNativeMailImages(
  messageId: string,
  mailboxId: string,
  attachments: MailAttachment[] = [],
  options: { signal?: AbortSignal } = {},
): Promise<MailAttachment[]> {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') return attachments;
  const result = [...attachments];
  const candidates: Array<{ attachment: MailAttachment; index: number }> = [];
  let previewBytes = 0;
  result.forEach((attachment, index) => {
    const size = Math.max(0, Number(attachment.size || 0));
    if (
      candidates.length >= MAIL_IMAGE_PREVIEW_MAX_FILES
      || getNativeMailAttachmentKind(attachment) !== 'image'
      || attachment.downloadable === false
      || /^data:image\//i.test(String(attachment.inline_data_url || attachment.inline_src || '').trim())
      || size <= 0
      || size > MAIL_IMAGE_PREVIEW_MAX_BYTES
      || previewBytes + size > MAIL_IMAGE_PREVIEW_MAX_TOTAL_BYTES
    ) return;
    candidates.push({ attachment, index });
    previewBytes += size;
  });

  let inlineDataBytes = 0;
  for (const { attachment, index } of candidates) {
    if (options.signal?.aborted) break;
    try {
      const file = await downloadMailAttachment(messageId, mailboxId, attachment, options);
      const hydrated: MailAttachment = { ...attachment, native_preview_uri: file.uri };
      if (
        (attachment.is_inline || String(attachment.content_id || '').trim())
        && !String(attachment.inline_data_url || '').trim()
        && Number(file.size || attachment.size || 0) <= MAIL_INLINE_IMAGE_DATA_MAX_BYTES
        && inlineDataBytes + Number(file.size || attachment.size || 0) <= MAIL_INLINE_IMAGE_DATA_MAX_TOTAL_BYTES
      ) {
        const contentType = resolveNativeMailAttachmentMimeType(attachment, file.type);
        if (/^image\/(?:png|jpe?g|gif|webp|bmp)$/i.test(contentType)) {
          hydrated.inline_data_url = `data:${contentType};base64,${await file.base64()}`;
          inlineDataBytes += Number(file.size || attachment.size || 0);
        }
      }
      result[index] = hydrated;
    } catch {
      // Keep the file icon/placeholder if one protected image cannot be loaded.
    }
  }
  return result;
}
