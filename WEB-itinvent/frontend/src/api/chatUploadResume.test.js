import { File as NodeFile } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createUploadSession: vi.fn(),
  uploadFileChunk: vi.fn(),
  getUploadSession: vi.fn(),
  completeUploadSession: vi.fn(),
  cancelUploadSession: vi.fn(),
  multipartPost: vi.fn(),
  MockCanceledError: class extends Error {
    constructor(message) {
      super(message || 'Canceled');
      this.name = 'CanceledError';
      this.code = 'ERR_CANCELED';
    }
  },
}));

vi.mock('axios', () => ({
  default: { CanceledError: mocks.MockCanceledError },
}));

vi.mock('./http', () => ({
  default: { post: mocks.multipartPost },
}));

vi.mock('./chatUploadSessions', () => ({
  chatUploadSessionsAPI: {
    createUploadSession: mocks.createUploadSession,
    uploadFileChunk: mocks.uploadFileChunk,
    getUploadSession: mocks.getUploadSession,
    completeUploadSession: mocks.completeUploadSession,
    cancelUploadSession: mocks.cancelUploadSession,
  },
}));

import { chatFileUploadsAPI } from './chatFileUploads';
import { chatUploadResumeStoragePrefix } from './chatUploadResume';

const CHUNK = 2 * 1024 * 1024;
const SIZE = 4 * 1024 * 1024;

class MemoryStorage {
  constructor() { this.map = new Map(); }
  get length() { return this.map.size; }
  key(index) { return Array.from(this.map.keys())[index] ?? null; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(String(key), String(value)); }
  removeItem(key) { this.map.delete(key); }
  clear() { this.map.clear(); }
}

const makeFile = (name = 'secret-video.bin', fill = 7) => {
  const bytes = new Uint8Array(SIZE);
  bytes.fill(fill);
  bytes[0] = 1;
  bytes[SIZE - 1] = 9;
  return new NodeFile([bytes], name, { type: 'application/octet-stream' });
};

const sessionFor = (file, {
  sessionId = 'session-1',
  fileId = 'file-1',
  receivedChunks = [],
  status = 'pending',
  fileName = file.name,
  mimeType = file.type,
  mediaKind = null,
  durationSeconds = null,
} = {}) => ({
  session_id: sessionId,
  chunk_size_bytes: CHUNK,
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  status,
  files: [{
    file_id: fileId,
    file_name: fileName,
    mime_type: mimeType,
    media_kind: mediaKind,
    duration_seconds: durationSeconds,
    size: file.size,
    original_size: file.size,
    transfer_encoding: 'identity',
    chunk_count: Math.ceil(file.size / CHUNK),
    received_bytes: Math.min(file.size, receivedChunks.length * CHUNK),
    received_chunks: receivedChunks,
  }],
});

const send = (file, options = {}) => chatFileUploadsAPI.sendFiles('conversation-1', [file], {
  body: 'caption text',
  resumeUserId: 'user-1',
  client_message_id: `client-${Math.random()}`,
  uploadAttempt: {},
  ...options,
});

const failFirstAfterChunkZero = async (file, options = {}, createdSession = null) => {
  mocks.createUploadSession.mockResolvedValueOnce(createdSession || sessionFor(file));
  mocks.uploadFileChunk.mockImplementation(async (_sessionId, _fileId, chunkIndex) => {
    if (chunkIndex === 0) return { received_chunks: [0] };
    const error = new Error('conflict');
    error.response = { status: 409 };
    throw error;
  });
  await expect(send(file, options)).rejects.toMatchObject({ message: 'conflict' });
  expect(mocks.createUploadSession).toHaveBeenCalledTimes(1);
};

const uploadAllSuccessfully = () => {
  mocks.uploadFileChunk.mockImplementation(async (_sessionId, _fileId, chunkIndex) => ({ received_chunks: [chunkIndex] }));
  mocks.completeUploadSession.mockResolvedValue({ id: 'message-1' });
};

const storageValues = () => {
  const storage = globalThis.localStorage;
  const values = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (String(key).startsWith(chatUploadResumeStoragePrefix)) values.push([key, storage.getItem(key)]);
  }
  return values;
};

describe('chat upload resume', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(globalThis, 'crypto', {
      value: webcrypto,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      value: new MemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  it('reselecting the same large file after reload resumes only the missing chunk', async () => {
    const file = makeFile();
    await failFirstAfterChunkZero(file);
    expect(mocks.uploadFileChunk.mock.calls.map((call) => call[2])).toEqual([0, 1]);
    const persisted = storageValues();
    expect(persisted).toHaveLength(1);
    expect(persisted[0][0]).toMatch(new RegExp(`^${chatUploadResumeStoragePrefix}[0-9a-f]{64}$`));
    expect(persisted[0][1]).not.toContain(file.name);
    expect(persisted[0][1]).not.toContain('caption text');
    expect(persisted[0][1]).not.toContain('user-1');

    uploadAllSuccessfully();
    mocks.getUploadSession.mockResolvedValue(sessionFor(file, { receivedChunks: [0] }));
    const message = await send(file, { client_message_id: 'different-client-id' });

    expect(message).toEqual({ id: 'message-1' });
    expect(mocks.createUploadSession).toHaveBeenCalledTimes(1);
    expect(mocks.getUploadSession).toHaveBeenCalledWith('session-1', expect.objectContaining({ signal: undefined }));
    expect(mocks.uploadFileChunk.mock.calls.map((call) => call[2])).toEqual([0, 1, 1]);
    expect(mocks.completeUploadSession).toHaveBeenCalledTimes(1);
    expect(storageValues()).toHaveLength(0);
  });


  it('resumes with server-canonical file name and MIME metadata', async () => {
    const file = makeFile();
    const canonical = (overrides = {}) => sessionFor(file, {
      fileName: 'canonical-video.mp4',
      mimeType: 'video/mp4',
      ...overrides,
    });
    await failFirstAfterChunkZero(file, {}, canonical());
    expect(mocks.uploadFileChunk.mock.calls.map((call) => call[2])).toEqual([0, 1]);

    uploadAllSuccessfully();
    mocks.getUploadSession.mockResolvedValueOnce(canonical({ receivedChunks: [0] }));
    await expect(send(file, { client_message_id: 'reload-client-id' })).resolves.toEqual({ id: 'message-1' });

    expect(mocks.createUploadSession).toHaveBeenCalledTimes(1);
    expect(mocks.uploadFileChunk.mock.calls.map((call) => call[2])).toEqual([0, 1, 1]);
    expect(storageValues()).toHaveLength(0);
  });

  it('rejects changed server metadata for the same session and file ids', async () => {
    const file = makeFile();
    await failFirstAfterChunkZero(file);
    mocks.getUploadSession.mockResolvedValueOnce(sessionFor(file, {
      receivedChunks: [0],
      fileName: 'canonical-video.mp4',
      mimeType: 'video/mp4',
    }));

    await expect(send(file)).rejects.toMatchObject({
      message: 'Chat upload resume session conflicts with the selected file',
    });
    expect(mocks.createUploadSession).toHaveBeenCalledTimes(1);
    expect(mocks.uploadFileChunk.mock.calls.map((call) => call[2])).toEqual([0, 1]);
    expect(mocks.multipartPost).not.toHaveBeenCalled();
  });

  it('rejects a malformed null reconciliation response without creating another session', async () => {
    const file = makeFile();
    await failFirstAfterChunkZero(file);
    mocks.getUploadSession.mockResolvedValueOnce(null);

    await expect(send(file)).rejects.toMatchObject({ message: 'Chat upload session response is invalid' });
    expect(mocks.createUploadSession).toHaveBeenCalledTimes(1);
    expect(mocks.multipartPost).not.toHaveBeenCalled();
  });

  it('normalizes a string thrown by signal.throwIfAborted during fingerprinting', async () => {
    const file = makeFile();
    const signal = {
      aborted: true,
      throwIfAborted() { throw 'chat-unmount'; },
    };

    await expect(send(file, { signal })).rejects.toMatchObject({
      name: 'CanceledError',
      code: 'ERR_CANCELED',
    });
    expect(mocks.createUploadSession).not.toHaveBeenCalled();
  });

  it.each([
    ['different tail bytes', () => makeFile('secret-video.bin', 8), {}, 'user-1'],
    ['different caption', () => makeFile(), { body: 'changed caption' }, 'user-1'],
    ['different account', () => makeFile(), {}, 'user-2'],
  ])('does not resume with %s', async (_label, makeNext, optionOverride, userId) => {
    const file = makeFile();
    await failFirstAfterChunkZero(file);
    uploadAllSuccessfully();
    const nextFile = makeNext();
    mocks.createUploadSession.mockResolvedValueOnce(sessionFor(nextFile, { sessionId: 'session-2', fileId: 'file-2' }));

    await send(nextFile, { ...optionOverride, resumeUserId: userId });

    expect(mocks.createUploadSession).toHaveBeenCalledTimes(2);
    expect(mocks.getUploadSession).not.toHaveBeenCalled();
  });

  it('does not create a replacement or multipart transfer when reconciliation is forbidden', async () => {
    const file = makeFile();
    await failFirstAfterChunkZero(file);
    const error = new Error('forbidden');
    error.response = { status: 403 };
    mocks.getUploadSession.mockRejectedValue(error);

    await expect(send(file)).rejects.toMatchObject({ message: 'forbidden' });
    expect(mocks.createUploadSession).toHaveBeenCalledTimes(1);
    expect(mocks.multipartPost).not.toHaveBeenCalled();
    expect(storageValues()).toHaveLength(1);
  });


  it('reconciles a completed prior session without reuploading chunks', async () => {
    const file = makeFile();
    mocks.createUploadSession.mockResolvedValueOnce(sessionFor(file));
    uploadAllSuccessfully();
    const lostCompletion = new Error('network lost');
    mocks.completeUploadSession.mockReset();
    mocks.completeUploadSession.mockRejectedValueOnce(lostCompletion);

    await expect(send(file)).rejects.toMatchObject({ message: 'network lost' });
    expect(storageValues()).toHaveLength(1);
    expect(mocks.uploadFileChunk.mock.calls.map((call) => call[2])).toEqual([0, 1]);

    mocks.completeUploadSession.mockResolvedValueOnce({ id: 'message-recovered' });
    mocks.getUploadSession.mockResolvedValueOnce(sessionFor(file, {
      receivedChunks: [0, 1],
      status: 'completed',
    }));

    await expect(send(file, { client_message_id: 'new-random-id' })).resolves.toEqual({ id: 'message-recovered' });
    expect(mocks.createUploadSession).toHaveBeenCalledTimes(1);
    expect(mocks.uploadFileChunk).toHaveBeenCalledTimes(2);
    expect(mocks.completeUploadSession).toHaveBeenCalledTimes(2);
    expect(mocks.completeUploadSession).toHaveBeenLastCalledWith('session-1', expect.anything());
    expect(storageValues()).toHaveLength(0);
  });


  it('same-runtime completion retry clears resume state without reuploading', async () => {
    const file = makeFile();
    const uploadAttempt = {};
    mocks.createUploadSession.mockResolvedValueOnce(sessionFor(file));
    uploadAllSuccessfully();
    mocks.completeUploadSession.mockReset();
    mocks.completeUploadSession.mockRejectedValueOnce(new Error('completion response lost'));

    await expect(send(file, { uploadAttempt })).rejects.toMatchObject({ message: 'completion response lost' });
    expect(uploadAttempt.completeSessionId).toBe('session-1');
    expect(storageValues()).toHaveLength(1);
    expect(mocks.uploadFileChunk.mock.calls.map((call) => call[2])).toEqual([0, 1]);

    mocks.completeUploadSession.mockResolvedValueOnce({ id: 'message-completion-retry' });
    await expect(send(file, { uploadAttempt, client_message_id: 'retry-client-id' }))
      .resolves.toEqual({ id: 'message-completion-retry' });

    expect(mocks.createUploadSession).toHaveBeenCalledTimes(1);
    expect(mocks.getUploadSession).not.toHaveBeenCalled();
    expect(mocks.uploadFileChunk).toHaveBeenCalledTimes(2);
    expect(mocks.completeUploadSession).toHaveBeenCalledTimes(2);
    expect(storageValues()).toHaveLength(0);
    expect(uploadAttempt.resumeSession).toBeUndefined();
  });

  it('clears a missing session and creates a fresh one', async () => {
    const file = makeFile();
    await failFirstAfterChunkZero(file);
    const error = new Error('missing');
    error.response = { status: 404 };
    mocks.getUploadSession.mockRejectedValueOnce(error);
    uploadAllSuccessfully();
    mocks.createUploadSession.mockResolvedValueOnce(sessionFor(file, { sessionId: 'session-2', fileId: 'file-2' }));

    const message = await send(file);

    expect(message).toEqual({ id: 'message-1' });
    expect(mocks.createUploadSession).toHaveBeenCalledTimes(2);
    expect(mocks.uploadFileChunk.mock.calls.slice(2).map((call) => call[2])).toEqual([0, 1]);
  });

  it('explicit cancellation removes only the matching resume record', async () => {
    const file = makeFile();
    mocks.createUploadSession.mockResolvedValueOnce(sessionFor(file));
    const controller = new AbortController();
    mocks.uploadFileChunk.mockImplementation((_sessionId, _fileId, _chunkIndex, _chunk, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.code = 'ERR_CANCELED';
        reject(error);
      }, { once: true });
    }));

    const pending = send(file, { signal: controller.signal });
    await vi.waitFor(() => expect(mocks.uploadFileChunk).toHaveBeenCalled());
    expect(storageValues()).toHaveLength(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'ERR_CANCELED' });

    expect(mocks.cancelUploadSession).toHaveBeenCalledWith('session-1');
    expect(storageValues()).toHaveLength(0);
  });


  it('chat-unmount abort keeps the resumable session and skips server cancellation', async () => {
    const file = makeFile();
    mocks.createUploadSession.mockResolvedValueOnce(sessionFor(file));
    const controller = new AbortController();
    mocks.uploadFileChunk.mockImplementation((_sessionId, _fileId, _chunkIndex, _chunk, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new Error('unmounted');
        error.code = 'ERR_CANCELED';
        reject(error);
      }, { once: true });
    }));

    const pending = send(file, { signal: controller.signal });
    await vi.waitFor(() => expect(mocks.uploadFileChunk).toHaveBeenCalled());
    expect(storageValues()).toHaveLength(1);
    controller.abort('chat-unmount');
    await expect(pending).rejects.toMatchObject({ code: 'ERR_CANCELED' });

    expect(mocks.cancelUploadSession).not.toHaveBeenCalled();
    expect(storageValues()).toHaveLength(1);
  });

  it('storage-disabled browsers still complete a normal upload', async () => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const file = makeFile();
    mocks.createUploadSession.mockResolvedValueOnce(sessionFor(file));
    uploadAllSuccessfully();

    await expect(send(file)).resolves.toEqual({ id: 'message-1' });
    expect(mocks.completeUploadSession).toHaveBeenCalledWith('session-1', expect.anything());
  });
});
