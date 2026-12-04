import type { MyFileRecord } from '../api/myFilesApi';
import {
  buildMyFilePublicUrl,
  formatMyFileSize,
  formatMyFilesUploadSubmitLabel,
  isMyFileExpiringSoon,
  isMyFileProcessing,
  isMyFileReady,
  myFileIcon,
  myFilesRetentionExtensionDisabledOptions,
  nativeMyFilePreviewKind,
  myFileStatusLabel,
  normalizeMyFilesRetention,
} from './nativeMyFilesModel';

const file = (overrides: Partial<MyFileRecord> = {}) => ({
  id: 'f-1',
  original_file_name: 'report.pdf',
  download_file_name: '',
  mime_type: 'application/pdf',
  download_mime_type: 'application/pdf',
  original_size_bytes: 1024,
  stored_size_bytes: 900,
  saved_size_bytes: 124,
  retention_days: 7,
  folder_id: null,
  status: 'ready',
  storage_mode: 'stored',
  error_text: '',
  security_scan_status: 'clean',
  preview_kind: 'pdf',
  preview_available: true,
  preview_status: 'ready',
  preview_max_bytes: 0,
  is_shared: false,
  is_favorite: false,
  share_expires_at: null,
  created_at: null,
  updated_at: null,
  expires_at: null,
  ...overrides,
} satisfies MyFileRecord);

it('formats sizes and maps status/type metadata', () => {
  expect(formatMyFileSize(1536)).toBe('1.5 КБ');
  expect(myFileIcon(file())).toBe('file-pdf-box');
  expect(myFileStatusLabel(file({ status: 'scanning' }))).toBe('Проверка безопасности');
  expect(isMyFileProcessing(file({ status: 'processing' }))).toBe(true);
});

it('keeps the server retention allowlist', () => {
  expect(normalizeMyFilesRetention(30)).toBe(30);
  expect(normalizeMyFilesRetention(0)).toBe(0);
  for (const invalid of [14, null, undefined, '', NaN, 1.5]) {
    expect(() => normalizeMyFilesRetention(invalid)).toThrow('Выберите допустимый срок');
  }
});

it('builds only a trusted public HUB path', () => {
  expect(buildMyFilePublicUrl('token-1', 'https://hubit.example')).toBe('https://hubit.example/shared-files/token-1');
  expect(() => buildMyFilePublicUrl('../escape', 'https://hubit.example')).toThrow('Некорректная');
  expect(() => buildMyFilePublicUrl('token-1', 'http://hubit.example')).toThrow('HTTPS');
});

it('allows only clean bounded native previews without executable markup rendering', () => {
  expect(nativeMyFilePreviewKind(file())).toBe('pdf');
  expect(nativeMyFilePreviewKind(file({
    original_file_name: 'photo.png', download_file_name: 'photo.png', mime_type: 'image/png',
    download_mime_type: 'image/png', preview_kind: 'image',
  }))).toBe('image');
  expect(nativeMyFilePreviewKind(file({
    original_file_name: 'notes.html', download_file_name: 'notes.html', mime_type: 'text/html',
    download_mime_type: 'text/html', preview_kind: 'unsupported', preview_available: false,
    preview_status: 'unsupported', original_size_bytes: 120,
  }))).toBe('text');
  expect(nativeMyFilePreviewKind(file({ security_scan_status: 'pending' }))).toBeNull();
  expect(nativeMyFilePreviewKind(file({
    original_file_name: 'vector.svg', download_file_name: 'vector.svg', mime_type: 'image/svg+xml',
    download_mime_type: 'image/svg+xml', preview_kind: 'image',
  }))).toBeNull();
  expect(nativeMyFilePreviewKind(file({
    original_file_name: 'large.txt', download_file_name: 'large.txt', mime_type: 'text/plain',
    download_mime_type: 'text/plain', preview_kind: 'unsupported', preview_available: false,
    preview_status: 'unsupported', original_size_bytes: 2 * 1024 * 1024,
  }))).toBeNull();
});

it('distinguishes blocked and unavailable security scans from a clean ready file', () => {
  expect(myFileStatusLabel(file({ status: 'failed', security_scan_status: 'blocked', error_text: 'File blocked by security scan' }))).toBe('Заблокирован проверкой безопасности');
  expect(isMyFileReady(file({ security_scan_status: 'blocked' }))).toBe(false);
  expect(myFileStatusLabel(file({ security_scan_status: 'error' }))).toBe('Готов · проверка безопасности недоступна');
  expect(myFileStatusLabel(file({ security_scan_status: 'skipped' }))).toBe('Готов · проверка безопасности пропущена');
  expect(isMyFileReady(file({ security_scan_status: 'error' }))).toBe(true);
});

const pluralize = (n: number, forms: [string, string, string]): string => {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return forms[1];
  return forms[2];
};

it('marks only finite files expiring inside the 72h window as expiring soon', () => {
  const now = Date.parse('2026-03-01T12:00:00Z');
  const soon = Date.parse('2026-03-03T11:59:00Z');
  const later = Date.parse('2026-03-05T12:00:00Z');
  expect(isMyFileExpiringSoon(file({ retention_days: 3, expires_at: new Date(soon).toISOString() }), now)).toBe(true);
  // Already passed deadlines count: the sweeper may not have claimed the row yet.
  expect(isMyFileExpiringSoon(file({ retention_days: 1, expires_at: '2026-02-28T00:00:00Z' }), now)).toBe(true);
  expect(isMyFileExpiringSoon(file({ retention_days: 30, expires_at: new Date(later).toISOString() }), now)).toBe(false);
  expect(isMyFileExpiringSoon(file({ retention_days: 0, expires_at: null }), now)).toBe(false);
  expect(isMyFileExpiringSoon(file({ retention_days: 7, expires_at: null }), now)).toBe(false);
  expect(isMyFileExpiringSoon(file({ retention_days: 7, expires_at: 'not-a-date' }), now)).toBe(false);
});

it('disables shortening extension options but never the forever one', () => {
  const now = Date.parse('2026-03-01T12:00:00Z');
  const in5Days = new Date(now + 5 * 86_400_000).toISOString();
  const finite = file({ retention_days: 7, expires_at: in5Days });
  // 1 and 3 days end before the current 5-day deadline: disabled. 7+ extend: allowed.
  expect(myFilesRetentionExtensionDisabledOptions([finite], now)).toEqual([1, 3]);
  // A non-expiring file disables every finite term but keeps 0 selectable.
  const forever = file({ retention_days: 0, expires_at: null });
  expect(myFilesRetentionExtensionDisabledOptions([forever], now)).toEqual([1, 3, 7, 10, 30]);
  expect(myFilesRetentionExtensionDisabledOptions([], now)).toEqual([]);
  // Missing expiry means nothing is disabled.
  const undated = file({ retention_days: 7, expires_at: null });
  expect(myFilesRetentionExtensionDisabledOptions([undated], now)).toEqual([]);
});

it('pluralizes the staged upload submit label for counts and terms', () => {
  expect(formatMyFilesUploadSubmitLabel(0, 7, pluralize)).toBe('Загрузить файлы');
  expect(formatMyFilesUploadSubmitLabel(1, 7, pluralize)).toBe('Загрузить 1 файл на 7 дней');
  expect(formatMyFilesUploadSubmitLabel(2, 1, pluralize)).toBe('Загрузить 2 файла на 1 день');
  expect(formatMyFilesUploadSubmitLabel(5, 10, pluralize)).toBe('Загрузить 5 файлов на 10 дней');
  expect(formatMyFilesUploadSubmitLabel(3, 0, pluralize)).toBe('Загрузить 3 файла навсегда');
  expect(formatMyFilesUploadSubmitLabel(4, null, pluralize)).toBe('Загрузить 4 файла');
});

it.each([
  [11, 7, 'Загрузить 11 файлов на 7 дней'],
  [21, 1, 'Загрузить 21 файл на 1 день'],
  [21, 7, 'Загрузить 21 файл на 7 дней'],
])('pluralizes the upload submit matrix for %i files', (count, retention, expected) => {
  expect(formatMyFilesUploadSubmitLabel(count, retention, pluralize)).toBe(expected);
});
