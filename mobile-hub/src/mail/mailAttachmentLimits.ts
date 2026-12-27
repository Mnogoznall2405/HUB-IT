import { getMailAttachmentLimits } from '../api/mailApi';

export type MailAttachmentLimits = {
  max_files: number;
  max_file_bytes: number;
  max_total_bytes: number;
};

const MIB = 1024 * 1024;

export const DEFAULT_MAIL_LIMITS: MailAttachmentLimits = {
  max_files: 50,
  max_file_bytes: 15 * MIB,
  max_total_bytes: 25 * MIB,
};

function validCount(value: unknown, maximum: number): number | null {
  if (typeof value !== 'number') return null;
  const count = value;
  if (!Number.isSafeInteger(count) || count <= 0 || count > maximum) return null;
  return count;
}

// The server expresses byte limits in whole MiB (MAIL_MAX_FILE_SIZE_MB /
// MAIL_MAX_TOTAL_SIZE_MB) — reject anything else as a malformed or partial payload.
function validMibBytes(value: unknown, maximumMib: number): number | null {
  if (typeof value !== 'number') return null;
  const bytes = value;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes % MIB !== 0) return null;
  if (bytes / MIB > maximumMib) return null;
  return bytes;
}

export async function loadMailAttachmentLimits(): Promise<MailAttachmentLimits> {
  try {
    const data = (await getMailAttachmentLimits()) as Partial<MailAttachmentLimits> | null;
    const maxFiles = validCount(data?.max_files, 50);
    const maxFileBytes = validMibBytes(data?.max_file_bytes, 200);
    const maxTotalBytes = validMibBytes(data?.max_total_bytes, 500);
    return {
      max_files: maxFiles ?? DEFAULT_MAIL_LIMITS.max_files,
      max_file_bytes: maxFileBytes ?? DEFAULT_MAIL_LIMITS.max_file_bytes,
      max_total_bytes: maxTotalBytes ?? DEFAULT_MAIL_LIMITS.max_total_bytes,
    };
  } catch {
    // Old server without the endpoint or offline: the defaults match the shipped policy.
    return DEFAULT_MAIL_LIMITS;
  }
}

function mibLabel(bytes: number): string {
  return String(Math.round(bytes / MIB));
}

/** Counts only regular (non-inline) attachments, but inline bytes still
 * consume the shared total — the server applies the same accounting. Files
 * with unknown sizes cannot be judged here; the server stays authoritative. */
export function checkMailAttachmentLimits(
  files: readonly { size?: number | null; is_inline?: boolean; name: string }[],
  limits: MailAttachmentLimits,
): void {
  const regular = files.filter((file) => !file.is_inline);
  if (regular.length > limits.max_files) {
    if (limits.max_files === 1) throw new Error('К письму можно прикрепить только один файл');
    throw new Error(`К письму можно прикрепить не больше ${limits.max_files} файлов`);
  }
  let total = 0;
  for (const file of files) {
    const size = Number(file.size);
    if (!Number.isFinite(size) || size <= 0) continue;
    if (size > limits.max_file_bytes) {
      throw new Error(`Файл «${file.name}» превышает ${mibLabel(limits.max_file_bytes)} МБ`);
    }
    total += size;
  }
  if (total > limits.max_total_bytes) {
    throw new Error(`Общий размер вложений превышает ${mibLabel(limits.max_total_bytes)} МБ`);
  }
}
