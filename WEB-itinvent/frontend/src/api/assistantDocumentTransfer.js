/* global crypto, window, File, btoa */
/**
 * Verified upload of an OpenCode-saved document copy into «Мои файлы».
 *
 * Only a native receipt id or a user-picked File can supply the bytes. The
 * portal never supplies a path, and uploads only the snapshot it digested.
 */

import { apiClient } from './http';
import { myFilesAPI } from './myFiles';
import { myFilesRetentionOptions } from './myFilesRetention';

// Mirrors desktop/Hub.Desktop/Interop/OpenCodeDocumentSavedEvent.cs ReceiptFileName exactly.
const RECEIPT_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,94}(?: \([1-9][0-9]?\))?\.(?:docx|xlsx|pptx|pdf|txt|csv|tsv|eml)$/;
const RECEIPT_SESSION_ID = /^ses_[A-Za-z0-9]{26}$/;
// Mirrors OpenCodeApiPolicy.IsMessageId: total length 5..80, i.e. msg_ + 1..76 ASCII alnum.
const RECEIPT_MESSAGE_ID = /^msg_[A-Za-z0-9]{1,76}$/;
// Mirrors OpenCodeDocumentAction.IsToolId: 1..128 ASCII letters/digits plus -_.:
const RECEIPT_TOOL_ID = /^[A-Za-z0-9\-_.:]{1,128}$/;
const RECEIPT_SHA256 = /^[0-9a-fA-F]{64}$/;
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

// Stock composer photo originals. Exactly these raster formats ride the broker
// upload path — pinned by extension, never sniffed, never the caller-supplied type.
export const MAIL_IMAGE_MIME = Object.freeze({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
});

// Static extension -> MIME mapping. Never the browser/caller-supplied type: the
// backend derives the Office preview kind from the stored MIME, so it must be
// pinned to the validated receipt extension.
const RECEIPT_MIME_TYPES = Object.freeze({
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  eml: 'message/rfc822',
});

export const ERR_DOCUMENT_MISMATCH = 'ERR_DOCUMENT_MISMATCH';
export const ERR_COPY_UNAVAILABLE = 'ERR_COPY_UNAVAILABLE';
export const ERR_RECEIPT_INVALID = 'ERR_RECEIPT_INVALID';
export const ERR_RETENTION_INVALID = 'ERR_RETENTION_INVALID';
export const ERR_SESSION_CHANGED = 'ERR_SESSION_CHANGED';
export const ERR_UPLOAD_ABORTED_BEFORE_SEND = 'ERR_UPLOAD_ABORTED_BEFORE_SEND';
export const ERR_UPLOAD_DENIED = 'ERR_UPLOAD_DENIED';
export const ERR_UPLOAD_UNCERTAIN = 'ERR_UPLOAD_UNCERTAIN';

const transferError = (code, message) => Object.assign(new Error(message), { code });

/**
 * Strictly validate a host `opencode.documentSaved` event payload and copy only the
 * allowlisted metadata. Returns null for anything malformed or addressed to another
 * instance — callers must silently ignore those events.
 */
export function validateSavedDocumentReceipt(data, instanceId) {
  if (!data || typeof data !== 'object') return null;
  if (data.version !== 1 || data.type !== 'opencode.documentSaved') return null;
  if (!instanceId || data.instanceId !== instanceId) return null;
  const { sessionId, messageId, toolId, fileName, size, sha256 } = data;
  if (typeof sessionId !== 'string' || !RECEIPT_SESSION_ID.test(sessionId)) return null;
  if (typeof messageId !== 'string' || !RECEIPT_MESSAGE_ID.test(messageId)) return null;
  if (typeof toolId !== 'string' || !RECEIPT_TOOL_ID.test(toolId)) return null;
  if (typeof fileName !== 'string' || !RECEIPT_FILE_NAME.test(fileName)) return null;
  if (!Number.isInteger(size) || size < 1 || size > MAX_DOCUMENT_BYTES) return null;
  if (typeof sha256 !== 'string' || !RECEIPT_SHA256.test(sha256)) return null;
  const receipt = { sessionId, messageId, toolId, fileName, size, sha256: sha256.toLowerCase() };
  if (data.receiptId === undefined) return receipt;
  if (typeof data.receiptId !== 'string' || !/^[0-9a-f]{32}$/.test(data.receiptId)) return null;
  return { ...receipt, instanceId, receiptId: data.receiptId };
}

const assertAccountCurrent = (accountSession, userId) => {
  if (!accountSession || accountSession.userKey !== String(userId) || !accountSession.isCurrent()) {
    throw transferError(ERR_SESSION_CHANGED, 'Сессия изменилась. Повторите действие в своём аккаунте.');
  }
};

// The signal is checked after the digest, before any byte reaches the wire: an abort
// landing here is still a safe cancellation because nothing was sent yet.
const throwIfAbortedBeforeSend = (signal) => {
  if (!signal?.aborted) return;
  try {
    if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
  } catch {
    // Normalized below either way: callers need the pre-send marker, not a bare AbortError.
  }
  throw transferError(ERR_UPLOAD_ABORTED_BEFORE_SEND, 'Загрузка отменена до отправки.');
};

/**
 * Input guards shared by every consumer of a local-history document candidate: the
 * archived ids, name, size and digest must satisfy the exact native receipt envelope
 * before anything is asked of the host. `.eml` artifacts are excluded because the
 * archive flow never produces mail.
 */
export const isLocalHistoryDocument = (document) => {
  const {
    sessionId, messageId, toolId, fileName, size, sha256,
  } = document ?? {};
  return typeof sessionId === 'string' && RECEIPT_SESSION_ID.test(sessionId)
    && typeof messageId === 'string' && RECEIPT_MESSAGE_ID.test(messageId)
    && typeof toolId === 'string' && RECEIPT_TOOL_ID.test(toolId)
    && typeof fileName === 'string' && RECEIPT_FILE_NAME.test(fileName) && !fileName.endsWith('.eml')
    && Number.isInteger(size) && size >= 1 && size <= MAX_DOCUMENT_BYTES
    && typeof sha256 === 'string' && RECEIPT_SHA256.test(sha256);
};

export const sha256Hex = async (bytes) => toHex(await crypto.subtle.digest('SHA-256', bytes));

const toHex = (buffer) => [...new Uint8Array(buffer)]
  .map((byte) => byte.toString(16).padStart(2, '0'))
  .join('');

function readSavedCopy({ receiptId, instanceId, size }, signal) {
  const host = window.chrome?.webview;
  const unavailable = () => transferError(ERR_COPY_UNAVAILABLE,
    'Не удалось проверить копию на компьютере. Выберите сохранённый файл вручную.');
  throwIfAbortedBeforeSend(signal);
  if (!host?.releaseBuffer || !host?.postMessage) throw unavailable();
  const requestId = `copy_${crypto.randomUUID()}`;
  return new Promise((resolve, reject) => {
    const matches = (data) => data?.version === 1 && data.type === 'opencode.savedCopy'
      && data.instanceId === instanceId && data.receiptId === receiptId && data.requestId === requestId;
    const cleanup = () => {
      window.clearTimeout(timer);
      host.removeEventListener('sharedbufferreceived', receive);
      host.removeEventListener('message', failed);
      signal?.removeEventListener('abort', abort);
    };
    const fail = () => { cleanup(); reject(unavailable()); };
    const abort = () => {
      cleanup();
      reject(transferError(ERR_UPLOAD_ABORTED_BEFORE_SEND, 'Загрузка отменена.'));
    };
    const failed = (event) => { if (matches(event.data)) fail(); };
    const receive = (event) => {
      if (!matches(event.additionalData)) return;
      cleanup();
      let buffer;
      try {
        buffer = event.getBuffer();
        if (buffer.byteLength !== size) throw unavailable();
        resolve(buffer.slice(0));
      } catch {
        reject(unavailable());
      } finally {
        if (buffer) host.releaseBuffer(buffer);
      }
    };
    const timer = window.setTimeout(fail, 15000);
    try {
      signal?.addEventListener('abort', abort, { once: true });
      host.addEventListener('message', failed);
      host.addEventListener('sharedbufferreceived', receive);
      host.postMessage({ type: 'opencode.readSaved', version: 1, instanceId, requestId, receiptId });
    } catch {
      fail();
    }
  });
}

/**
 * Verified pending-attachment preparation for a document the local assistant already
 * generated: ask the native relay to save a copy (`action: 'save'`), accept only the
 * authoritative native receipt, read the exact bytes back through the bounded shared
 * buffer and digest them before handing an inert File to the caller. Nothing is
 * uploaded anywhere here — the chat send confirmation remains the only way bytes
 * leave the machine, and «Мои файлы» is never involved.
 *
 * The local path is never inspected, cached or exposed: the receipt carries metadata
 * only, and the read is keyed by the native receipt id, never by a model-supplied name.
 */
export async function prepareLocalHistoryFile({
  document, instanceId, accountSession, userId, signal,
}) {
  assertAccountCurrent(accountSession, userId);
  throwIfAbortedBeforeSend(signal);
  const {
    sessionId, messageId, toolId, fileName, size, sha256,
  } = document ?? {};
  if (!isLocalHistoryDocument(document)
    || typeof instanceId !== 'string' || !/^[0-9a-f]{32}$/.test(instanceId)) {
    throw transferError(ERR_RECEIPT_INVALID, 'Недействительный документ.');
  }

  const host = window.chrome?.webview;
  const unavailable = () => transferError(ERR_COPY_UNAVAILABLE,
    'Не удалось сохранить копию на компьютере. Повторите попытку.');
  if (!host?.postMessage || !host?.addEventListener) throw unavailable();

  const requestId = `save_${crypto.randomUUID()}`;
  const receipt = await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      host.removeEventListener('message', listen);
      signal?.removeEventListener('abort', abort);
    };
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    // The saved file name may gain a native dedup ' (n)' suffix: same stem, same extension.
    const nameMatches = (candidate) => {
      if (candidate === fileName) return true;
      const stem = fileName.slice(0, fileName.lastIndexOf('.'));
      const ext = fileName.slice(fileName.lastIndexOf('.'));
      return candidate.startsWith(`${stem} (`) && candidate.endsWith(`)${ext}`);
    };
    // Mirrors DesktopBridgeProtocol: the cancel is its own correlated message carrying
    // the target request id, never the target's id as its own.
    const cancelSave = () => {
      try {
        host.postMessage({
          type: 'opencode.cancel', version: 1, instanceId, requestId: `cancel_${requestId}`, targetRequestId: requestId,
        });
      } catch {
        // Best effort: settling above is already terminal for this preparation.
      }
    };
    const abort = () => {
      finish(null, transferError(ERR_UPLOAD_ABORTED_BEFORE_SEND, 'Операция отменена.'));
      cancelSave();
    };
    const listen = (event) => {
      const data = event?.data;
      if (!data || data.version !== 1) return;
      // Response envelopes correlate by the unguessable request id alone: the native
      // contract never adds the instance id to them. Only documentSaved carries it.
      if (data.type === 'opencode.error' && data.requestId === requestId) {
        finish(null, unavailable());
        return;
      }
      if (data.type === 'opencode.responseStart' && data.requestId === requestId && data.status !== 200) {
        finish(null, unavailable());
        return;
      }
      if (data.type === 'opencode.documentSaved') {
        if (data.instanceId !== instanceId) return;
        const parsed = validateSavedDocumentReceipt(data, instanceId);
        if (!parsed?.receiptId) return;
        if (parsed.sessionId !== sessionId || parsed.messageId !== messageId || parsed.toolId !== toolId
          || parsed.size !== size || parsed.sha256 !== sha256.toLowerCase() || !nameMatches(parsed.fileName)) return;
        finish(parsed);
        return;
      }
      // A completed save request without the authoritative receipt proves nothing was saved.
      if (data.type === 'opencode.responseEnd' && data.requestId === requestId) {
        finish(null, unavailable());
      }
    };
    const timer = window.setTimeout(() => {
      // Settle first so the listener is gone before the best-effort cancel is posted.
      finish(null, unavailable());
      cancelSave();
    }, 20000);
    try {
      signal?.addEventListener('abort', abort, { once: true });
      // Register the listener before posting so no native answer can be missed.
      host.addEventListener('message', listen);
      host.postMessage({
        type: 'opencode.apiRequest',
        version: 1,
        instanceId,
        requestId,
        method: 'POST',
        path: `/api/session/${sessionId}/hub-document`,
        headers: { 'content-type': 'application/json' },
        bodyBase64: btoa(JSON.stringify({ messageId, toolId, action: 'save' })),
      });
    } catch {
      finish(null, unavailable());
    }
  });

  const bytes = await readSavedCopy(receipt, signal);
  if (bytes.byteLength !== size || await sha256Hex(bytes) !== sha256.toLowerCase()) {
    throw transferError(ERR_DOCUMENT_MISMATCH, 'Документ изменился.');
  }
  assertAccountCurrent(accountSession, userId);
  throwIfAbortedBeforeSend(signal);
  return new File([bytes], fileName, { type: RECEIPT_MIME_TYPES[fileName.split('.').pop()] });
}

/**
 * Verify the picked file against the receipt (name, size, SHA-256 of the exact bytes)
 * and upload those same bytes to the personal «Мои файлы» root. No retries: when the
 * network outcome is unknown the caller must not silently re-send — the file may
 * already exist server-side. Only a verified server rejection (definite 403) is
 * mapped to an explicit denial.
 */
export async function uploadVerifiedAssistantDocument({
  file, receipt, retentionDays, signal, accountSession, userId,
}) {
  // Parse receipt before use: the component already validated it against its
  // instanceId, here we re-check the immutable shape so a tampered object can
  // never reach the wire.
  const parsed = receipt;
  if (!parsed || typeof parsed.fileName !== 'string' || !RECEIPT_FILE_NAME.test(parsed.fileName)
    || !Number.isInteger(parsed.size) || parsed.size < 1 || parsed.size > MAX_DOCUMENT_BYTES
    || typeof parsed.sha256 !== 'string' || !RECEIPT_SHA256.test(parsed.sha256)) {
    throw transferError(ERR_RECEIPT_INVALID, 'Сведения о сохранённом документе недействительны.');
  }
  if (!myFilesRetentionOptions.includes(Number(retentionDays))) {
    throw transferError(ERR_RETENTION_INVALID, 'Недопустимый срок хранения.');
  }

  assertAccountCurrent(accountSession, userId);

  if (file ? file.name !== parsed.fileName || file.size !== parsed.size : !parsed.receiptId) {
    throw transferError(ERR_DOCUMENT_MISMATCH, 'Выбранный файл не совпадает с сохранённой копией.');
  }

  const bytes = file ? await file.arrayBuffer() : await readSavedCopy(parsed, signal);
  if (bytes.byteLength !== parsed.size) {
    throw transferError(ERR_DOCUMENT_MISMATCH, 'Выбранный файл не совпадает с сохранённой копией.');
  }
  assertAccountCurrent(accountSession, userId);

  const digest = toHex(await crypto.subtle.digest('SHA-256', bytes));
  if (digest !== parsed.sha256.toLowerCase()) {
    throw transferError(ERR_DOCUMENT_MISMATCH, 'Выбранный файл не совпадает с сохранённой копией.');
  }
  assertAccountCurrent(accountSession, userId);
  throwIfAbortedBeforeSend(signal);

  return uploadDigestedAssistantDocument({
    bytes, fileName: parsed.fileName, retentionDays, signal, accountSession, userId,
  });
}

// The receipt is already verified by the shared runtime reader. Ask for the
// employee's existing snapshot before uploading. Only an explicit miss permits
// a write, and a lost response must never trigger the normal upload path.
async function assistantCopy({ bytes, fileName, digest, retentionDays, accountSession, userId, signal, canSave }) {
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-File-Name': encodeURIComponent(fileName),
    'X-Content-SHA256': digest,
  };
  const path = '/my-files/assistant-copy';
  const params = { file_size: bytes.byteLength, retention_days: retentionDays };
  const assertCurrent = () => {
    assertAccountCurrent(accountSession, userId);
    throwIfAbortedBeforeSend(signal);
    if (canSave && !canSave()) throw transferError(ERR_UPLOAD_DENIED, 'Право прикрепления отозвано.');
  };
  let reply;
  for (let attempt = 0; ; attempt++) {
    assertCurrent();
    try {
      reply = await apiClient.post(path, null, { signal, headers, params: { ...params, probe_only: true } });
      if (reply.status === 204) {
        assertCurrent();
        reply = await apiClient.post(path, new Uint8Array(bytes), { signal, headers, params });
      }
      break;
    } catch (error) {
      // Only a definite refusal before reservation can be retried. Probe again
      // in case a competing export has just completed the very same file.
      if (error?.response?.status !== 409 || attempt >= 2) throw error;
      await new Promise((resolve) => { setTimeout(resolve, 150 * (attempt + 1)); });
    }
  }
  if (reply.status !== 200 || reply.data?.sha256 !== digest
    || !['ready', 'queued', 'scanning', 'processing'].includes(reply.data?.status)) {
    throw transferError(ERR_UPLOAD_UNCERTAIN, 'Не удалось подтвердить сохранение. Проверьте «Мои файлы».');
  }
  return reply.data;
}

/**
 * Shared transport/metadata tail of the verified upload: everything after the exact
 * bytes are known and digested. One exclusive single-chain upload of the same byte
 * snapshot, a pinned extension-derived MIME, strict reply validation and the
 * unknown-outcome mapping. Callers must have verified the bytes before this point;
 * nothing here re-reads or alters them.
 */
export async function uploadDigestedAssistantDocument({
  bytes, fileName, retentionDays, signal, accountSession, userId, sharedDigest, canSave,
}) {
  if (!myFilesRetentionOptions.includes(Number(retentionDays))) {
    throw transferError(ERR_RETENTION_INVALID, 'Недопустимый срок хранения.');
  }
  assertAccountCurrent(accountSession, userId);
  throwIfAbortedBeforeSend(signal);

  const extension = String(fileName).slice(String(fileName).lastIndexOf('.') + 1).toLowerCase();
  const contentType = MAIL_IMAGE_MIME[extension] || RECEIPT_MIME_TYPES[extension] || 'application/octet-stream';

  const reusable = sharedDigest && RECEIPT_SHA256.test(sharedDigest) && RECEIPT_FILE_NAME.test(fileName)
    && extension !== 'eml' && bytes.byteLength <= MAX_DOCUMENT_BYTES && retentionDays === 7;
  let data;
  try {
    data = reusable ? await assistantCopy({
      bytes, fileName, digest: sharedDigest, retentionDays, accountSession, userId, signal, canSave,
    }) : await myFilesAPI.uploadFile({
      file: new File([bytes], fileName, { type: contentType }),
      retentionDays,
      accountSession,
      exclusive: true,
      parallelChunks: 1,
      signal,
    });
  } catch (error) {
    if (error?.code === 'ERR_UPLOAD_CANCELLED' || error?.code === 'ERR_CANCELED' || error?.name === 'AbortError') throw error;
    // A verified server rejection is not an unknown outcome: a definite 403 means the
    // file was never stored and the denial can be shown explicitly.
    if (error?.code === ERR_UPLOAD_DENIED || error?.response?.status === 403) {
      throw transferError(ERR_UPLOAD_DENIED, 'Нет прав на сохранение в «Мои файлы».');
    }
    // Any other failure after the request may have started means the outcome is
    // unknown: the upload could already be spooled server-side. Never retry blindly.
    const detail = error?.response?.data?.detail;
    throw transferError(
      ERR_UPLOAD_UNCERTAIN,
      typeof detail === 'string' && detail
        ? detail
        : 'Не удалось подтвердить сохранение. Проверьте «Мои файлы» перед повторной попыткой.',
    );
  }

  try {
    assertAccountCurrent(accountSession, userId);
  } catch {
    // The request already completed server-side; losing the account race here must not
    // be reported as a clean pre-send cancellation.
    throw transferError(ERR_UPLOAD_UNCERTAIN, 'Не удалось подтвердить сохранение. Проверьте «Мои файлы» перед повторной попыткой.');
  }

  const validReply = data && typeof data.id === 'string' && data.id.length > 0
    && Number(data.original_size_bytes) === bytes.byteLength
    && data.original_file_name === fileName
    && (Number(data.retention_days) === Number(retentionDays)
      || (reusable && (Number(data.retention_days) > retentionDays || data.retention_days === 0)));
  if (!validReply) {
    // The server answered but the stored metadata does not echo the verified file:
    // treat the outcome as uncertain rather than reporting success.
    throw transferError(ERR_UPLOAD_UNCERTAIN, 'Не удалось подтвердить сохранение. Проверьте «Мои файлы».');
  }
  return data;
}

// Employee-picked attachment names, unlike host receipts, may be Cyrillic: the only
// hard requirements are a single pathless printable name with an allowlisted
// document extension. The size window mirrors the saved-copy budget exactly.
// eslint-disable-next-line no-control-regex -- Reject every C0 character in user-supplied attachment names.
export const ATTACHABLE_FILE_NAME = /^[^\x00-\x1f\\/<>:"|?*\u2028\u2029]{1,150}\.(?:docx|xlsx|pptx|pdf|txt|csv|tsv|png|jpe?g|webp|gif)$/iu;
export const ATTACHABLE_MAX_BYTES = MAX_DOCUMENT_BYTES;

export function validateAttachableDocumentFile(file) {
  if (!file || typeof file.name !== 'string' || !ATTACHABLE_FILE_NAME.test(file.name) || /\p{Cf}/u.test(file.name)) return null;
  if (!Number.isInteger(file.size) || file.size < 1 || file.size > ATTACHABLE_MAX_BYTES) return null;
  return file;
}

export const ERR_DRAFT_REPLY_INVALID = 'ERR_DRAFT_REPLY_INVALID';

// Shared strict reply parser for both saved-document draft endpoints: only a real
// pending card with all four ids is a success — anything else means the outcome is
// unknown and must not be presented as created.
const parseDraftCardReply = (data) => {
  const validReply = data && typeof data.id === 'string' && data.id.length > 0
    && data.status === 'pending'
    && typeof data.conversation_id === 'string' && data.conversation_id.length > 0
    && typeof data.message_id === 'string' && data.message_id.length > 0;
  if (!validReply) {
    throw transferError(
      ERR_DRAFT_REPLY_INVALID,
      'Не удалось подтвердить создание карточки. Проверьте чат ассистента перед повторной попыткой.',
    );
  }
  return {
    id: data.id,
    status: data.status,
    conversationId: data.conversation_id,
    messageId: data.message_id,
  };
};

/**
 * Create a pending office-mail action card pinned to a verified «Мои файлы» document.
 * Exactly one request, no confirm/send endpoints — the human confirms the card in the
 * assistant chat. The reply is validated before use: a malformed answer is reported
 * as an uncertain outcome rather than success.
 */
export async function createSavedDocumentMailDraft({
  fileId, sha256, to, subject, body, signal,
}) {
  const { data } = await apiClient.post('/chat/ai/actions/saved-document/mail-draft', {
    file_id: fileId,
    sha256,
    to: String(to ?? '').trim(),
    subject: String(subject ?? '').trim(),
    body: String(body ?? '').trim(),
  }, { signal });
  return parseDraftCardReply(data);
}

/**
 * Create a pending chat-message action card pinned to a verified «Мои файлы» document,
 * targeting one exact conversation id the user explicitly picked. Exactly one request,
 * never a send endpoint: the draft endpoint itself never delivers to the target.
 */
export async function createSavedDocumentChatDraft({
  fileId, sha256, conversationId, text, signal,
}) {
  const { data } = await apiClient.post('/chat/ai/actions/saved-document/chat-draft', {
    file_id: fileId,
    sha256,
    conversation_id: String(conversationId ?? '').trim(),
    text: String(text ?? '').trim(),
  }, { signal });
  return parseDraftCardReply(data);
}
