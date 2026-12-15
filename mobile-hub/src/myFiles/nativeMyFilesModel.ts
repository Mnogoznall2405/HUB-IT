import { russianDateFormat } from '../utils/formatTime';
import type { MyFileRecord } from '../api/myFilesApi';
import { API_V1_BASE } from '../api/config';

export const MY_FILES_RETENTION_OPTIONS = [1, 3, 7, 10, 30, 0] as const;
// Uploads go through chunked /my-files/upload-sessions: this client-side sanity
// bound matches the backend quota ceiling (my_files_service.USER_QUOTA_MAX_BYTES).
// The effective bound is the user's storage quota, enforced at reservation.
export const MY_FILES_MAX_FILE_BYTES = 400 * 1024 * 1024 * 1024;
export const MY_FILES_TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;
export const MY_FILES_ACTIVE_STATUSES = new Set(['uploading', 'queued', 'scanning', 'processing']);

export type NativeMyFilePreviewKind = 'image' | 'pdf' | 'text';

export type MyFileIconName =
  | 'archive-outline'
  | 'code-tags'
  | 'file-document-outline'
  | 'file-excel-outline'
  | 'file-image-outline'
  | 'file-music-outline'
  | 'file-outline'
  | 'file-pdf-box'
  | 'file-video-outline';

export function myFileName(item: MyFileRecord): string {
  return item.download_file_name || item.original_file_name || 'file.bin';
}

export function myFileMimeType(item: MyFileRecord): string {
  return item.download_mime_type || item.mime_type || 'application/octet-stream';
}

export function formatMyFileSize(value: unknown): string {
  let size = Math.max(0, Number(value) || 0);
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 || index === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

export function formatMyFileDate(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!text) return '—';
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return text;
  return russianDateFormat({
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}

export function myFileStatusLabel(item: MyFileRecord): string {
  if (item.security_scan_status === 'blocked') return 'Заблокирован проверкой безопасности';
  if (item.status === 'ready') {
    if (item.security_scan_status === 'error') return 'Готов · проверка безопасности недоступна';
    if (item.security_scan_status === 'skipped') return 'Готов · проверка безопасности пропущена';
    if (item.security_scan_status !== 'clean') return 'Готов · проверка безопасности не подтверждена';
    return 'Готов';
  }
  if (item.status === 'uploading') return 'Загрузка';
  if (item.status === 'queued') return 'В очереди';
  if (item.status === 'scanning') return 'Проверка безопасности';
  if (item.status === 'processing') return 'Сжатие';
  if (item.status === 'failed') return item.error_text || 'Ошибка обработки';
  return item.status || 'Неизвестно';
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

const SAFE_RASTER_IMAGE_MIME_TYPES = new Set([
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

const SAFE_TEXT_EXTENSIONS = new Set([
  'conf', 'css', 'csv', 'htm', 'html', 'ini', 'js', 'json', 'jsx', 'log', 'md',
  'ps1', 'py', 'sql', 'ts', 'tsx', 'txt', 'xml', 'yaml', 'yml',
]);

export function nativeMyFilePreviewKind(item: MyFileRecord): NativeMyFilePreviewKind | null {
  if (!isMyFileReady(item) || item.security_scan_status !== 'clean') return null;
  const mime = myFileMimeType(item).toLowerCase().split(';', 1)[0].trim();
  const extension = extensionOf(myFileName(item));
  if (
    item.preview_available
    && item.preview_status === 'ready'
    && item.preview_kind === 'image'
    && SAFE_RASTER_IMAGE_MIME_TYPES.has(mime)
  ) return 'image';
  if (
    item.preview_available
    && item.preview_status === 'ready'
    && (item.preview_kind === 'pdf' || item.preview_kind === 'office_pdf')
  ) return 'pdf';
  if (
    item.original_size_bytes > 0
    && item.original_size_bytes <= MY_FILES_TEXT_PREVIEW_MAX_BYTES
    && (mime.startsWith('text/') || SAFE_TEXT_EXTENSIONS.has(extension))
  ) return 'text';
  return null;
}

export function myFileIcon(item: MyFileRecord): MyFileIconName {
  const mime = myFileMimeType(item).toLowerCase();
  const extension = extensionOf(myFileName(item).toLowerCase());
  if (mime.startsWith('image/')) return 'file-image-outline';
  if (mime.startsWith('video/')) return 'file-video-outline';
  if (mime.startsWith('audio/')) return 'file-music-outline';
  if (mime.includes('pdf') || extension === 'pdf') return 'file-pdf-box';
  if (['xls', 'xlsx', 'csv', 'ods'].includes(extension)) return 'file-excel-outline';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'zst'].includes(extension)) return 'archive-outline';
  if (['js', 'jsx', 'ts', 'tsx', 'py', 'ps1', 'sql', 'json', 'xml', 'html', 'css', 'md'].includes(extension)) return 'code-tags';
  if (mime.startsWith('text/') || ['doc', 'docx', 'rtf', 'odt', 'txt', 'log'].includes(extension)) return 'file-document-outline';
  return 'file-outline';
}

export function isMyFileReady(item: MyFileRecord): boolean {
  return item.status === 'ready' && item.security_scan_status !== 'blocked';
}

export function isMyFileProcessing(item: MyFileRecord): boolean {
  return MY_FILES_ACTIVE_STATUSES.has(item.status);
}

export function normalizeMyFilesRetention(value: unknown): number {
  if (typeof value !== 'number' || !MY_FILES_RETENTION_OPTIONS.includes(value as never)) {
    throw new Error('Выберите допустимый срок хранения файла');
  }
  return value;
}

export function formatMyFilesRetentionLabel(days: number, pluralize: (n: number, forms: [string, string, string]) => string): string {
  if (Number(days) === 0) return 'Навсегда';
  return `${days} ${pluralize(days, ['день', 'дня', 'дней'])}`;
}

/** Mirror of the backend expiring=1 filter and web matchesExpiringSoon: a
 * finite retention whose deadline is within 72h or already passed (the
 * sweeper may not have claimed the row yet). */
export const MY_FILES_EXPIRING_SOON_WINDOW_MS = 72 * 3_600_000;

export function isMyFileExpiringSoon(item: MyFileRecord, now: number = Date.now()): boolean {
  if (!(Number(item?.retention_days) > 0)) return false;
  const target = new Date(String(item?.expires_at || '')).getTime();
  if (!Number.isFinite(target)) return false;
  return target <= now + MY_FILES_EXPIRING_SOON_WINDOW_MS;
}

/**
 * Retention options that an extension must not offer: anything that would
 * shorten the current longest deadline, and any finite term when one of the
 * files is already non-expiring (a forever file can never become finite).
 * Mirrors web MyFilesRetentionDialog and the backend would_shorten guard.
 */
export function myFilesRetentionExtensionDisabledOptions(
  files: readonly MyFileRecord[],
  now: number = Date.now(),
): number[] {
  const finiteOptions = MY_FILES_RETENTION_OPTIONS.filter((days) => days > 0);
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return [];
  const latestExpiry = Math.max(0, ...list.map((file) => Date.parse(String(file.expires_at || '')) || 0));
  const hasForeverFile = list.some((file) => Number(file.retention_days) === 0);
  return finiteOptions.filter((days) => hasForeverFile || now + days * 86_400_000 < latestExpiry);
}

/** Human-readable label for the per-file error codes of POST /my-files/retention. */
export function myFileRetentionErrorLabel(code: string): string {
  switch (String(code || '')) {
    case 'not_found': return 'файл не найден';
    case 'library_files_do_not_expire': return 'файлы общих папок не удаляются автоматически';
    case 'already_deleted': return 'файл уже удалён';
    case 'quota_exceeded': return 'недостаточно места в квоте';
    case 'would_shorten': return 'новый срок короче текущего';
    default: return String(code || '') || 'ошибка сервера';
  }
}

/** «Загрузить N файл/файла/файлов на X день/дня/дней» or «… навсегда». */
export function formatMyFilesUploadSubmitLabel(
  fileCount: number,
  retentionDays: number | null,
  pluralize: (n: number, forms: [string, string, string]) => string,
): string {
  const count = Math.max(0, Math.trunc(Number(fileCount) || 0));
  if (!count) return 'Загрузить файлы';
  const filesWord = pluralize(count, ['файл', 'файла', 'файлов']);
  if (retentionDays === null) return `Загрузить ${count} ${filesWord}`;
  if (Number(retentionDays) === 0) return `Загрузить ${count} ${filesWord} навсегда`;
  const daysWord = pluralize(retentionDays, ['день', 'дня', 'дней']);
  return `Загрузить ${count} ${filesWord} на ${retentionDays} ${daysWord}`;
}

export function buildMyFilePublicUrl(token: string, trustedOrigin: string): string {
  const normalizedToken = String(token || '').trim();
  if (!normalizedToken || normalizedToken.length > 512 || /[/?#\\]/.test(normalizedToken)) {
    throw new Error('Некорректная публичная ссылка');
  }
  const trusted = new URL(trustedOrigin);
  if (trusted.protocol !== 'https:') throw new Error('Публичная ссылка должна использовать HTTPS');
  const origin = trusted.origin;
  return new URL(`/shared-files/${encodeURIComponent(normalizedToken)}`, `${origin}/`).toString();
}

export function buildMyFilePublicFolderUrl(token: string, trustedOrigin: string): string {
  const normalizedToken = String(token || '').trim();
  if (!normalizedToken || normalizedToken.length > 512 || /[/?#\\]/.test(normalizedToken)) {
    throw new Error('Некорректная публичная ссылка');
  }
  const trusted = new URL(trustedOrigin);
  if (trusted.protocol !== 'https:') throw new Error('Публичная ссылка должна использовать HTTPS');
  const origin = trusted.origin;
  return new URL(`/shared-folders/${encodeURIComponent(normalizedToken)}`, `${origin}/`).toString();
}

export function buildMyFileDownloadGrantUrl(downloadPath: string): string {
  const path = String(downloadPath || '').trim();
  if (!path) return '';
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  const base = API_V1_BASE.replace(/\/$/, '');
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}
