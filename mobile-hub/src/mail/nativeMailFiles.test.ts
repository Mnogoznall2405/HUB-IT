import { getMailAttachmentLimits } from '../api/mailApi';
import {
  checkMailAttachmentLimits,
  DEFAULT_MAIL_LIMITS,
  loadMailAttachmentLimits,
} from './mailAttachmentLimits';
import {
  MAIL_UPLOAD_MAX_FILE_BYTES,
  buildMailCacheKey,
  canPreviewMailAttachment,
  stableMailCacheHash,
  validateDownloadedMailAttachment,
  validateMailUploadFiles,
} from './nativeMailFiles';

jest.mock('../api/mailApi', () => ({
  getMailAttachmentLimits: jest.fn(),
  getMailAttachmentPreview: jest.fn(),
}));

const mockedGetLimits = getMailAttachmentLimits as jest.Mock;

const smallFile = (index: number) => ({
  uri: `file:///file-${index}.txt`,
  name: `file-${index}.txt`,
  mimeType: 'text/plain',
  size: 128,
});

const longMessageId = (suffix: string) => `AAMkAGQzZDJlMTBmLWQxYzYtNDU5NS1hZjdkLWRhNzFmNGVjMTY2Zg${suffix}`;
const longReference = (suffix: string) => `att2_AAMkAD${'X'.repeat(180)}${suffix}`;

it('keeps same-named attachments in different cache entries', () => {
  const first = buildMailCacheKey({
    messageId: longMessageId('AAAAA'),
    reference: longReference('one'),
  });
  const second = buildMailCacheKey({
    messageId: longMessageId('AAAAA'),
    reference: longReference('two'),
  });

  expect(first).not.toBe(second);
});

it('keeps same-named attachments from different messages in different cache entries', () => {
  const first = buildMailCacheKey({
    messageId: longMessageId('AAAAA'),
    reference: longReference('same'),
  });
  const second = buildMailCacheKey({
    messageId: longMessageId('BBBBB'),
    reference: longReference('same'),
  });

  expect(first).not.toBe(second);
});

it('reuses the same cache key for the same message and attachment', () => {
  const args = { messageId: longMessageId('AAAAA'), reference: longReference('same') };

  expect(buildMailCacheKey(args)).toBe(buildMailCacheKey({ ...args }));
});

it('produces a bounded file-system-safe cache key', () => {
  const key = buildMailCacheKey({
    messageId: `${longMessageId('A')}/${'B'.repeat(400)}`,
    reference: `${longReference('C')}==`,
  });

  expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(key.length).toBeLessThanOrEqual(80);
  expect(stableMailCacheHash('same')).toBe(stableMailCacheHash('same'));
  expect(stableMailCacheHash('same')).not.toBe(stableMailCacheHash('other'));
});

it('accepts a mail batch inside the backend 10 files / 15 MB / 25 MB contract', () => {
  expect(validateMailUploadFiles([
    { uri: 'file:///one.pdf', name: 'one.pdf', mimeType: 'application/pdf', size: 1024 },
    { uri: 'file:///two.jpg', name: 'two.jpg', mimeType: 'image/jpeg', size: 2048 },
  ])).toHaveLength(2);
});

it('accepts a non-empty downloaded attachment when Exchange metadata has a different size', () => {
  expect(() => validateDownloadedMailAttachment({ exists: true, size: 4097 }, 4096)).not.toThrow();
  expect(() => validateDownloadedMailAttachment({ exists: true, size: 0 }, 4096)).toThrow();
});

it('offers server PDF preview only for the Office formats supported by the backend', () => {
  expect(canPreviewMailAttachment({ name: 'report.docx' })).toBe(true);
  expect(canPreviewMailAttachment({ name: 'budget.bin', content_type: 'application/vnd.ms-excel' })).toBe(true);
  expect(canPreviewMailAttachment({ name: 'archive.zip', content_type: 'application/zip' })).toBe(false);
});

it('rejects an individual oversized or executable mail attachment', () => {
  expect(() => validateMailUploadFiles([
    { uri: 'file:///large.pdf', name: 'large.pdf', mimeType: 'application/pdf', size: MAIL_UPLOAD_MAX_FILE_BYTES + 1 },
  ])).toThrow('15 МБ');
  expect(() => validateMailUploadFiles([
    { uri: 'file:///run.exe', name: 'run.exe', mimeType: 'application/x-msdownload', size: 128 },
  ])).toThrow('нельзя отправить');
});

describe('MAIL-50 attachment count and dynamic limits', () => {
  beforeEach(() => jest.clearAllMocks());

  it('accepts 11 and 50 small files under the raised default count', () => {
    expect(validateMailUploadFiles(Array.from({ length: 11 }, (_, index) => smallFile(index)))).toHaveLength(11);
    expect(validateMailUploadFiles(Array.from({ length: 50 }, (_, index) => smallFile(index)))).toHaveLength(50);
  });

  it('rejects 51 files under the default count and names the actual limit', () => {
    expect(() => validateMailUploadFiles(Array.from({ length: 51 }, (_, index) => smallFile(index))))
      .toThrow('не больше 50 файлов');
  });

  it('applies a smaller server-configured count', () => {
    const limits = { ...DEFAULT_MAIL_LIMITS, max_files: 2 };
    expect(validateMailUploadFiles([smallFile(1), smallFile(2)], limits)).toHaveLength(2);
    expect(() => validateMailUploadFiles([smallFile(1), smallFile(2), smallFile(3)], limits))
      .toThrow('не больше 2 файлов');
  });

  it('enforces per-file and total byte boundaries including inline bytes', () => {
    const atFileLimit = { uri: 'file:///big.pdf', name: 'big.pdf', mimeType: 'application/pdf', size: DEFAULT_MAIL_LIMITS.max_file_bytes };
    expect(validateMailUploadFiles([atFileLimit])).toHaveLength(1);
    expect(() => validateMailUploadFiles([{ ...atFileLimit, size: DEFAULT_MAIL_LIMITS.max_file_bytes + 1 }])).toThrow('15 МБ');
    const entries = [
      { name: 'a.bin', size: 14 * 1024 * 1024 },
      { name: 'inline.png', size: 12 * 1024 * 1024, is_inline: true },
    ];
    expect(() => checkMailAttachmentLimits(entries, DEFAULT_MAIL_LIMITS)).toThrow('25 МБ');
    // Inline images do not consume the count even though their bytes count toward the total.
    expect(() => checkMailAttachmentLimits(
      [...Array.from({ length: 50 }, (_, index) => ({ name: `f${index}.bin`, size: 100 })), { name: 'i.png', size: 100, is_inline: true }],
      DEFAULT_MAIL_LIMITS,
    )).not.toThrow();
  });

  it('falls back to the shipped defaults when the server payload is malformed or unreachable', async () => {
    mockedGetLimits.mockResolvedValueOnce({ max_files: 999, max_file_bytes: 123, max_total_bytes: 'big' });
    await expect(loadMailAttachmentLimits()).resolves.toEqual(DEFAULT_MAIL_LIMITS);
    mockedGetLimits.mockResolvedValueOnce({ max_files: 7, max_file_bytes: 2 * 1024 * 1024, max_total_bytes: 3 * 1024 * 1024 });
    await expect(loadMailAttachmentLimits()).resolves.toEqual({
      max_files: 7,
      max_file_bytes: 2 * 1024 * 1024,
      max_total_bytes: 3 * 1024 * 1024,
    });
    mockedGetLimits.mockResolvedValueOnce({ max_files: true });
    await expect(loadMailAttachmentLimits()).resolves.toEqual(DEFAULT_MAIL_LIMITS);
    mockedGetLimits.mockRejectedValueOnce(new Error('network down'));
    await expect(loadMailAttachmentLimits()).resolves.toEqual(DEFAULT_MAIL_LIMITS);
  });
});
