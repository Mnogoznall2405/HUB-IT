/* global window, File, Blob, FileReader, atob, AbortController */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

import {
  ERR_DOCUMENT_MISMATCH,
  ERR_RECEIPT_INVALID,
  ERR_UPLOAD_ABORTED_BEFORE_SEND,
  prepareLocalHistoryFile,
} from './assistantDocumentTransfer';

// jsdom does not implement WebCrypto digest; pin the Node implementation as in the
// SavedDocumentTransfer boundary tests.
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
}
if (typeof Blob !== 'undefined' && typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function arrayBuffer() {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(this);
    });
  };
}

const assistantApi = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('./http', () => ({ apiClient: assistantApi, default: assistantApi }));
vi.mock('./myFiles', () => ({ myFilesAPI: { uploadFile: vi.fn() } }));

const INSTANCE = '0123456789abcdef0123456789abcdef';
const USER_ID = 7;
const SESSION_ID = `ses_${'a'.repeat(26)}`;
const MESSAGE_ID = `msg_${'b'.repeat(20)}`;
const CONTENT = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const TAMPERED = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);

const hexDigest = async (bytes) => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

let contentSha = '';

const accountSession = () => ({ userKey: String(USER_ID), isCurrent: () => true });

function installWebViewHost() {
  const listeners = new Set();
  const buffers = new Set();
  const postMessage = vi.fn();
  Object.defineProperty(window, 'chrome', {
    configurable: true,
    value: {
      webview: {
        postMessage,
        releaseBuffer: vi.fn(),
        addEventListener: vi.fn((type, listener) => {
          if (type === 'message') listeners.add(listener);
          if (type === 'sharedbufferreceived') buffers.add(listener);
        }),
        removeEventListener: vi.fn((type, listener) => {
          listeners.delete(listener);
          buffers.delete(listener);
        }),
      },
    },
  });
  return {
    postMessage,
    emit(data) {
      listeners.forEach((listener) => listener({ data }));
    },
    deliver(command, bytes) {
      const additionalData = { ...command, type: 'opencode.savedCopy' };
      buffers.forEach((listener) => listener({ additionalData, getBuffer: () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }));
    },
    listenerCount: () => listeners.size,
  };
}

const makeDocument = (overrides = {}) => ({
  sessionId: SESSION_ID,
  messageId: MESSAGE_ID,
  toolId: 'tool-1',
  fileName: 'report.docx',
  size: CONTENT.length,
  sha256: contentSha,
  ...overrides,
});

const saveRequestPosted = (host) => host.postMessage.mock.calls
  .map(([message]) => message)
  .find((message) => message.type === 'opencode.apiRequest');

const answerSave = (host, document, receiptOverrides = {}) => {
  const request = saveRequestPosted(host);
  host.emit({
    version: 1,
    type: 'opencode.documentSaved',
    instanceId: INSTANCE,
    sessionId: document.sessionId,
    messageId: document.messageId,
    toolId: document.toolId,
    fileName: document.fileName,
    size: document.size,
    sha256: document.sha256,
    receiptId: 'e'.repeat(32),
    ...receiptOverrides,
  });
  return request;
};

const answerCopy = (host, bytes) => {
  const read = host.postMessage.mock.calls
    .map(([message]) => message)
    .find((message) => message.type === 'opencode.readSaved');
  host.deliver(read, bytes);
};

describe('prepareLocalHistoryFile', () => {
  beforeAll(async () => {
    contentSha = await hexDigest(CONTENT);
  });

  beforeEach(() => {
    assistantApi.post.mockReset();
    assistantApi.get.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(window, 'chrome', { configurable: true, value: undefined });
  });

  it('prepares a verified File from the native shared buffer with no server upload', async () => {
    const host = installWebViewHost();
    const document = makeDocument();
    const pending = prepareLocalHistoryFile({
      document, instanceId: INSTANCE, accountSession: accountSession(), userId: USER_ID,
    });
    await vi.waitFor(() => expect(saveRequestPosted(host)).toBeTruthy());
    const request = saveRequestPosted(host);
    expect(request.method).toBe('POST');
    expect(request.path).toBe(`/api/session/${SESSION_ID}/hub-document`);
    expect(JSON.parse(atob(request.bodyBase64))).toEqual({ messageId: MESSAGE_ID, toolId: 'tool-1', action: 'save' });
    expect(request.instanceId).toBe(INSTANCE);

    answerSave(host, document);
    await vi.waitFor(() => expect(
      host.postMessage.mock.calls.some(([message]) => message.type === 'opencode.readSaved'),
    ).toBe(true));
    answerCopy(host, CONTENT);

    const file = await pending;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe('report.docx');
    expect(file.size).toBe(CONTENT.length);
    expect(file.type).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    // Nothing reaches the server or «Мои файлы»: the chat send confirmation is the only egress.
    expect(assistantApi.post).not.toHaveBeenCalled();
    expect(assistantApi.get).not.toHaveBeenCalled();
    // Never inspect or expose a local path: no such key is read off the native answers.
    expect(host.listenerCount()).toBe(0);
  });

  it('accepts a native dedup suffix on the saved copy name', async () => {
    const host = installWebViewHost();
    const document = makeDocument();
    const pending = prepareLocalHistoryFile({
      document, instanceId: INSTANCE, accountSession: accountSession(), userId: USER_ID,
    });
    await vi.waitFor(() => expect(saveRequestPosted(host)).toBeTruthy());
    answerSave(host, document, { fileName: 'report (1).docx' });
    await vi.waitFor(() => expect(
      host.postMessage.mock.calls.some(([message]) => message.type === 'opencode.readSaved'),
    ).toBe(true));
    answerCopy(host, CONTENT);
    const file = await pending;
    expect(file.name).toBe('report.docx');
  });

  it('rejects corrupt bytes without any upload or read of another copy', async () => {
    const host = installWebViewHost();
    const document = makeDocument();
    const pending = prepareLocalHistoryFile({
      document, instanceId: INSTANCE, accountSession: accountSession(), userId: USER_ID,
    });
    await vi.waitFor(() => expect(saveRequestPosted(host)).toBeTruthy());
    answerSave(host, document);
    await vi.waitFor(() => expect(
      host.postMessage.mock.calls.some(([message]) => message.type === 'opencode.readSaved'),
    ).toBe(true));
    answerCopy(host, TAMPERED);
    await expect(pending).rejects.toMatchObject({ code: ERR_DOCUMENT_MISMATCH });
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('never reads a copy when the native receipt digest mismatches the artifact', async () => {
    const host = installWebViewHost();
    const document = makeDocument();
    const pending = prepareLocalHistoryFile({
      document, instanceId: INSTANCE, accountSession: accountSession(), userId: USER_ID,
    });
    await vi.waitFor(() => expect(saveRequestPosted(host)).toBeTruthy());
    answerSave(host, document, { sha256: 'f'.repeat(64) });
    host.emit({ version: 1, type: 'opencode.responseEnd', instanceId: INSTANCE, requestId: saveRequestPosted(host).requestId });
    await expect(pending).rejects.toBeTruthy();
    expect(host.postMessage.mock.calls.some(([message]) => message.type === 'opencode.readSaved')).toBe(false);
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('rejects a malformed document description before any host traffic', async () => {
    const host = installWebViewHost();
    await expect(prepareLocalHistoryFile({
      document: makeDocument({ fileName: 'evil.eml' }),
      instanceId: INSTANCE, accountSession: accountSession(), userId: USER_ID,
    })).rejects.toMatchObject({ code: ERR_RECEIPT_INVALID });
    await expect(prepareLocalHistoryFile({
      document: makeDocument({ sessionId: 'not-a-session' }),
      instanceId: INSTANCE, accountSession: accountSession(), userId: USER_ID,
    })).rejects.toMatchObject({ code: ERR_RECEIPT_INVALID });
    expect(host.postMessage).not.toHaveBeenCalled();
  });

  it('cancels before sending anything when the caller aborts first', async () => {
    installWebViewHost();
    const controller = new AbortController();
    controller.abort();
    await expect(prepareLocalHistoryFile({
      document: makeDocument(), instanceId: INSTANCE, accountSession: accountSession(), userId: USER_ID, signal: controller.signal,
    })).rejects.toMatchObject({ code: ERR_UPLOAD_ABORTED_BEFORE_SEND });
  });

  it('cancels the pending save when the caller aborts mid-flight', async () => {
    const host = installWebViewHost();
    const controller = new AbortController();
    const pending = prepareLocalHistoryFile({
      document: makeDocument(), instanceId: INSTANCE, accountSession: accountSession(), userId: USER_ID, signal: controller.signal,
    });
    await vi.waitFor(() => expect(saveRequestPosted(host)).toBeTruthy());
    controller.abort();
    await expect(pending).rejects.toBeTruthy();
    expect(assistantApi.post).not.toHaveBeenCalled();
    // The cancel is the protocol-shaped standalone message: own correlated id, the
    // aborted save as its target, never the target id as its own.
    const target = saveRequestPosted(host).requestId;
    const cancels = host.postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'opencode.cancel');
    expect(cancels).toEqual([expect.objectContaining({
      version: 1,
      instanceId: INSTANCE,
      requestId: `cancel_${target}`,
      targetRequestId: target,
    })]);
    expect(host.listenerCount()).toBe(0);
  });
});
