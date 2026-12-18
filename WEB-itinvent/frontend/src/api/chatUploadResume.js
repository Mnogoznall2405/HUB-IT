const CHAT_UPLOAD_RESUME_PREFIX = 'hubit.chat.upload.v1:';
export const CHAT_UPLOAD_RESUME_MIN_BYTES = 4 * 1024 * 1024;
export const CHAT_UPLOAD_RESUME_MAX_ENTRIES = 32;

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

const normalizeText = (value) => String(value || '').trim();
const isResumeStamp = (value) => /^[0-9a-f]{64}$/.test(normalizeText(value));

const abortIfNeeded = (signal) => {
  if (!signal?.aborted) return;
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  const error = new Error('Chat upload resume identity aborted');
  error.name = 'AbortError';
  throw error;
};

const toHex = (buffer) => Array.from(new Uint8Array(buffer))
  .map((byte) => byte.toString(16).padStart(2, '0'))
  .join('');

const storageOrNull = () => {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
};

const parseExpiryMs = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(normalizeText(value));
  return Number.isFinite(parsed) ? parsed : 0;
};

const readEntries = (storage) => {
  const entries = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!normalizeText(key).startsWith(CHAT_UPLOAD_RESUME_PREFIX)) continue;
    let value = null;
    try {
      value = JSON.parse(storage.getItem(key) || 'null');
    } catch {
      value = null;
    }
    entries.push({ key, value });
  }
  return entries;
};

export const pruneChatUploadResumeStorage = (storage = storageOrNull(), now = Date.now()) => {
  if (!storage) return;
  try {
    const valid = [];
    readEntries(storage).forEach(({ key, value }) => {
      const expiresMs = parseExpiryMs(value?.expiresAt);
      const sessionId = normalizeText(value?.sessionId);
      const fileId = normalizeText(value?.fileId);
      const stamp = normalizeText(value?.stamp);
      if (!sessionId || !fileId || !isResumeStamp(stamp) || expiresMs <= now) {
        storage.removeItem(key);
        return;
      }
      valid.push({ key, savedAt: Number(value?.savedAt || 0), expiresMs });
    });
    valid.sort((a, b) => a.savedAt - b.savedAt);
    while (valid.length > CHAT_UPLOAD_RESUME_MAX_ENTRIES) {
      const oldest = valid.shift();
      storage.removeItem(oldest.key);
    }
  } catch {
    // Disabled or denied storage disables persistence but never the upload itself.
  }
};

export const readChatUploadResumeRecord = (context) => {
  const storage = storageOrNull();
  if (!storage || !context?.key) return null;
  pruneChatUploadResumeStorage(storage);
  try {
    const value = JSON.parse(storage.getItem(`${CHAT_UPLOAD_RESUME_PREFIX}${context.key}`) || 'null');
    const sessionId = normalizeText(value?.sessionId);
    const fileId = normalizeText(value?.fileId);
    const stamp = normalizeText(value?.stamp);
    if (!sessionId || !fileId || !isResumeStamp(stamp) || parseExpiryMs(value?.expiresAt) <= Date.now()) return null;
    return { sessionId, fileId, expiresAt: normalizeText(value?.expiresAt), stamp };
  } catch {
    return null;
  }
};

export const writeChatUploadResumeRecord = (context, { sessionId, fileId, expiresAt, stamp }) => {
  const storage = storageOrNull();
  if (!storage || !context?.key || !normalizeText(sessionId) || !normalizeText(fileId) || !isResumeStamp(stamp)) return;
  try {
    storage.setItem(`${CHAT_UPLOAD_RESUME_PREFIX}${context.key}`, JSON.stringify({
      sessionId: normalizeText(sessionId),
      fileId: normalizeText(fileId),
      expiresAt: normalizeText(expiresAt),
      stamp: normalizeText(stamp),
      savedAt: Date.now(),
    }));
    pruneChatUploadResumeStorage(storage);
  } catch {
    // Disabled or denied storage disables persistence but never the upload itself.
  }
};

export const clearChatUploadResumeRecord = (context, { sessionId } = {}) => {
  const storage = storageOrNull();
  if (!storage || !context?.key) return;
  try {
    const key = `${CHAT_UPLOAD_RESUME_PREFIX}${context.key}`;
    if (sessionId) {
      const value = JSON.parse(storage.getItem(key) || 'null');
      if (normalizeText(value?.sessionId) !== normalizeText(sessionId)) return;
    }
    storage.removeItem(key);
  } catch {
    // Ignore cleanup failures.
  }
};

const buildFileMeta = (file) => ({
  fileName: normalizeText(file?.fileName || file?.transferFile?.name || file?.file?.name) || 'file.bin',
  mimeType: normalizeText(file?.mimeType || file?.transferFile?.type || file?.file?.type),
  mediaKind: normalizeText(file?.mediaKind).toLowerCase(),
  durationSeconds: file?.durationSeconds === undefined ? null : Number(file.durationSeconds || 0),
  size: Math.max(0, Number(file?.size ?? file?.transferFile?.size ?? 0)),
  originalSize: Math.max(0, Number(file?.originalSize ?? file?.file?.size ?? file?.transferFile?.size ?? 0)),
  transferEncoding: normalizeText(file?.transferEncoding) === 'gzip' ? 'gzip' : 'identity',
});

export const prepareChatUploadResumeContext = async ({
  conversationId,
  file,
  body = '',
  replyTo = '',
  userId,
  signal,
}) => {
  const transferFile = file?.transferFile || file?.file || null;
  const normalizedUserId = normalizeText(userId);
  if (
    !transferFile
    || typeof transferFile.slice !== 'function'
    || typeof transferFile.arrayBuffer !== 'function'
    || Number(transferFile.size || 0) < CHAT_UPLOAD_RESUME_MIN_BYTES
    || !normalizedUserId
    || !globalThis.crypto?.subtle
    || !textEncoder
  ) {
    return null;
  }

  const fileMeta = buildFileMeta({ ...file, transferFile });
  const parts = [];
  for (let offset = 0; offset < transferFile.size; offset += CHAT_UPLOAD_RESUME_MIN_BYTES) {
    abortIfNeeded(signal);
    const digest = await globalThis.crypto.subtle.digest(
      'SHA-256',
      await transferFile.slice(offset, offset + CHAT_UPLOAD_RESUME_MIN_BYTES).arrayBuffer(),
    );
    parts.push(toHex(digest));
  }
  abortIfNeeded(signal);
  const identity = JSON.stringify([
    normalizedUserId,
    normalizeText(conversationId),
    normalizeText(body),
    normalizeText(replyTo),
    fileMeta,
    parts,
  ]);
  const fingerprint = await globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(identity));
  return {
    key: toHex(fingerprint),
    transferFile,
    size: fileMeta.size,
    originalSize: fileMeta.originalSize,
    transferEncoding: fileMeta.transferEncoding,
  };
};

export const chatUploadSessionStamp = async (key, session) => {
  const file = session.files[0];
  const identity = JSON.stringify([
    key,
    session.session_id,
    file.file_id,
    file.file_name,
    file.mime_type || '',
    file.media_kind || '',
    file.duration_seconds ?? null,
    file.size,
    file.original_size,
    file.transfer_encoding || 'identity',
    session.chunk_size_bytes,
    file.chunk_count,
  ]);
  return toHex(await globalThis.crypto.subtle.digest('SHA-256', textEncoder.encode(identity)));
};

export const validateChatUploadResumeSession = (session, context, record) => {
  if (!session || !context || !record) return false;
  if (normalizeText(session.session_id) !== normalizeText(record.sessionId)) return false;
  const files = Array.isArray(session.files) ? session.files : [];
  if (files.length !== 1) return false;
  const sessionFile = files[0];
  if (normalizeText(sessionFile?.file_id) !== normalizeText(record.fileId)) return false;
  const size = Math.max(0, Number(sessionFile?.size || 0));
  const chunkSize = Number(session?.chunk_size_bytes || 0);
  const chunkCount = Number(sessionFile?.chunk_count || 0);
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || !Number.isInteger(chunkCount) || chunkCount <= 0) return false;
  if (chunkCount !== Math.max(1, Math.ceil(size / chunkSize))) return false;
  const receivedChunks = Array.isArray(sessionFile?.received_chunks) ? sessionFile.received_chunks : null;
  if (!receivedChunks || receivedChunks.length > chunkCount) return false;
  if (!receivedChunks.every((value, index) => value === index)) return false;
  const receivedBytes = Number(sessionFile?.received_bytes);
  if (!Number.isInteger(receivedBytes) || receivedBytes !== Math.min(size, chunkSize * receivedChunks.length)) return false;
  return size === Number(context.size || 0)
    && Math.max(0, Number(sessionFile?.original_size || 0)) === Number(context.originalSize || 0)
    && normalizeText(sessionFile?.transfer_encoding || 'identity') === normalizeText(context.transferEncoding || 'identity');
};

export const chatUploadResumeStoragePrefix = CHAT_UPLOAD_RESUME_PREFIX;
