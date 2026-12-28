import { act, fireEvent, render, screen } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

import DesktopMailAttachment from './DesktopMailAttachment';
import { ReviewMail } from './AssistantReview';

// jsdom lacks WebCrypto and Blob.arrayBuffer; the portal only ever runs where both
// exist natively, so the tests pin the Node implementations to exercise real digests.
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
vi.mock('../../api/http', () => ({ apiClient: assistantApi, default: assistantApi }));

const USER_ID = 7;
const BINDING = 'u7:g42';
const OC_SESSION = `ses_${'a'.repeat(26)}`;
const ACTION_ID = 'act-waiting-1';
const CONTENT = new Uint8Array([5, 4, 3, 2, 1, 0, 9, 8]);
const CONTENT2 = new Uint8Array([11, 12, 13, 14, 15, 16, 17]);
const CONTENT3 = new Uint8Array([21, 22, 23, 24]);
const SESSIONS = '/my-files/upload-sessions';
const ATTACH_URL = `/chat/ai/actions/desktop/${ACTION_ID}/attach-document`;

const hexDigest = async (bytes) => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};
let contentSha = '';
let content2Sha = '';
let content3Sha = '';

const trustedClick = (element) => {
  act(() => {
    Simulate.click(element, { nativeEvent: { isTrusted: true } });
  });
};

// FileReader-backed arrayBuffer completes on a macrotask; real timer iterations cover it.
const flush = async () => {
  await act(async () => {
    // Sequential multi-file digests and uploads chain several macrotasks per file.
    for (let index = 0; index < 30; index += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
    }
  });
};

const savedDocument = {
  fileId: 'file-saved-1',
  sha256: 'ab'.repeat(32),
  fileName: 'приказ.docx',
  size: 2048,
  sessionId: OC_SESSION,
  instanceId: 'instance-1',
};

const attachReply = {
  data: {
    id: 'act-bound-2',
    status: 'pending',
    conversation_id: 'agent-conv',
    message_id: 'msg-1',
    action_type: 'office.mail.send',
  },
};

const conflictError = () => Object.assign(new Error('conflict'), { response: { status: 409, data: { detail: 'Файл ещё не готов, изменён или недоступен. Проверьте его в Моих файлах.' } } });

const renderPanel = (onAttached = vi.fn(), documents = [savedDocument]) => {
  const view = render(
    <DesktopMailAttachment
      actionId={ACTION_ID}
      bindingId={BINDING}
      opencodeSessionId={OC_SESSION}
      userId={USER_ID}
      documents={documents}
      onAttached={onAttached}
    />,
  );
  return { ...view, onAttached };
};

const pickFile = (bytes, name = 'приказ.docx') => {
  const input = screen.getByTestId('desktop-mail-attachment-input');
  fireEvent.change(input, { target: { files: [new File([bytes], name)] } });
};

const pickFiles = (entries) => {
  const input = screen.getByTestId('desktop-mail-attachment-input');
  fireEvent.change(input, { target: { files: entries.map(([bytes, name]) => new File([bytes], name)) } });
};

const uploadButton = () => screen.getByRole('button', { name: /Сохранить в «Мои файлы» на 7 дней и прикрепить|Повторить прикрепление/ });

// Upload-session mock honoring the exact size/name of each individual request.
// Reservations allocate sequential ids file-1, file-2, file-3 in call order.
const installUploadFlow = () => {
  const reserved = new Map();
  let counter = 0;
  assistantApi.post.mockImplementation(async (url, body) => {
    if (url === SESSIONS) {
      counter += 1;
      const id = `file-${counter}`;
      reserved.set(id, body);
      return {
        data: {
          file_id: id, exclusive: true, file_size_bytes: body.file_size, chunk_size_bytes: 1024,
          uploaded_bytes: 0, ranges: [], complete: false, retention_days: 7,
        },
      };
    }
    const complete = /^\/my-files\/upload-sessions\/(file-\d+)\/complete$/.exec(url);
    if (complete) {
      const body0 = reserved.get(complete[1]) || {};
      return {
        data: {
          id: complete[1],
          original_file_name: body0.file_name,
          original_size_bytes: body0.file_size,
          retention_days: 7,
        },
      };
    }
    if (url === ATTACH_URL) return attachReply;
    throw new Error(`unexpected POST ${url}`);
  });
  assistantApi.put.mockImplementation(async (url) => {
    const match = /upload-sessions\/(file-\d+)\/chunks/.exec(url);
    return { data: { file_id: match ? match[1] : 'file-1', ranges: [[0, 1024 * 1024]], uploaded_bytes: 1024 * 1024 } };
  });
};

const uploadPosts = () => assistantApi.post.mock.calls.filter(([url]) => url === SESSIONS || url.endsWith('/complete'));
const attachPosts = () => assistantApi.post.mock.calls.filter(([url]) => url === ATTACH_URL);

beforeAll(async () => {
  contentSha = await hexDigest(CONTENT);
  content2Sha = await hexDigest(CONTENT2);
  content3Sha = await hexDigest(CONTENT3);
});

beforeEach(() => {
  assistantApi.post.mockReset();
  assistantApi.get.mockReset();
  assistantApi.put.mockReset();
  assistantApi.delete.mockReset().mockResolvedValue({ data: null });
  installUploadFlow();
  localStorage.setItem('user', JSON.stringify({ id: USER_ID }));
});

describe('DesktopMailAttachment', () => {
  it('never sends on a synthetic click; a trusted click attaches a saved document once with the exact tab scope', async () => {
    const { onAttached } = renderPanel();
    const button = screen.getByRole('button', { name: 'Прикрепить приказ.docx' });

    fireEvent.click(button);
    await flush();
    expect(assistantApi.post).not.toHaveBeenCalled();

    trustedClick(button);
    // Re-entrancy: a second click in the same flight is a no-op.
    trustedClick(button);
    await flush();

    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toEqual({
      file_id: savedDocument.fileId,
      sha256: savedDocument.sha256,
      binding_id: BINDING,
      opencode_session_id: OC_SESSION,
    });
    expect(onAttached).toHaveBeenCalledTimes(1);
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    // Attaching never confirms anything: no confirm endpoint is ever involved.
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
    // A saved-document attach uploads nothing.
    expect(uploadPosts()).toHaveLength(0);
  });

  it('sends nothing on file selection alone and rejects disallowed files before any request', async () => {
    renderPanel();
    pickFile(CONTENT);
    await flush();
    expect(assistantApi.post).not.toHaveBeenCalled();

    pickFile(CONTENT, 'evil.exe');
    await flush();
    expect(screen.getByText(/Выберите файл docx/)).toBeTruthy();
    expect(uploadButton().disabled).toBe(true);
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('uploads the exact digested snapshot once and attaches it without confirming', async () => {
    const { onAttached } = renderPanel();
    pickFile(CONTENT);
    trustedClick(uploadButton());
    await flush();

    const sessionPosts = assistantApi.post.mock.calls.filter(([url]) => url === SESSIONS);
    expect(sessionPosts).toHaveLength(1);
    expect(sessionPosts[0][1]).toMatchObject({
      file_name: 'приказ.docx',
      file_size: CONTENT.length,
      retention_days: 7,
      exclusive: true,
    });
    expect(assistantApi.put).toHaveBeenCalledTimes(1);
    const [, chunk] = assistantApi.put.mock.calls[0];
    expect([...new Uint8Array(await chunk.arrayBuffer())]).toEqual([...CONTENT]);
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toMatchObject({
      file_id: 'file-1',
      sha256: contentSha,
      binding_id: BINDING,
      opencode_session_id: OC_SESSION,
    });
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('keeps the uploaded identity on a definite 409 so an explicit retry never re-uploads', async () => {
    let attachAttempts = 0;
    const base = assistantApi.post.getMockImplementation();
    assistantApi.post.mockImplementation(async (url, body) => {
      if (url === ATTACH_URL) {
        attachAttempts += 1;
        if (attachAttempts === 1) throw conflictError();
        return attachReply;
      }
      return base(url, body);
    });
    const { onAttached } = renderPanel();
    pickFile(CONTENT);
    trustedClick(uploadButton());
    await flush();

    expect(attachPosts()).toHaveLength(1);
    expect(screen.getByText(/Файл ещё не готов/)).toBeTruthy();
    expect(uploadPosts()).toHaveLength(2); // reservation + complete, exactly once

    trustedClick(screen.getByRole('button', { name: 'Повторить прикрепление' }));
    await flush();

    expect(attachPosts()).toHaveLength(2);
    // The retry is an attach call only: the bytes are never uploaded twice.
    expect(uploadPosts()).toHaveLength(2);
    expect(assistantApi.put).toHaveBeenCalledTimes(1);
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
  });

  it('carries exactly the given tab scope, so a wrong tab can never be attached through this panel', async () => {
    const otherSession = `ses_${'b'.repeat(26)}`;
    render(
      <DesktopMailAttachment
        actionId={ACTION_ID}
        bindingId={BINDING}
        opencodeSessionId={otherSession}
        userId={USER_ID}
        documents={[savedDocument]}
        onAttached={vi.fn()}
      />,
    );
    trustedClick(screen.getByRole('button', { name: 'Прикрепить приказ.docx' }));
    await flush();
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1].opencode_session_id).toBe(otherSession);
    expect(attachPosts()[0][1].opencode_session_id).not.toBe(OC_SESSION);
    expect(attachPosts()[0][1].binding_id).toBe(BINDING);
  });

  it('locks after an unknown outcome instead of retrying blindly', async () => {
    const base = assistantApi.post.getMockImplementation();
    assistantApi.post.mockImplementation(async (url, body) => {
      if (url === ATTACH_URL) throw new Error('network down');
      return base(url, body);
    });
    const { onAttached } = renderPanel();
    trustedClick(screen.getByRole('button', { name: 'Прикрепить приказ.docx' }));
    await flush();

    expect(screen.getByText(/Не удалось подтвердить прикрепление/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Прикрепить приказ.docx' }).disabled).toBe(true);
    expect(onAttached).not.toHaveBeenCalled();
    // Locked: further trusted clicks fire no new requests.
    trustedClick(screen.getByRole('button', { name: 'Прикрепить приказ.docx' }));
    await flush();
    expect(attachPosts()).toHaveLength(1);
  });
  it('auto-attaches the exact composer-uploaded bytes once with no click and no confirm', async () => {
    const file = new File([CONTENT], 'Отчёт QA.pdf', { type: 'application/pdf' });
    const controller = {
      claimMailUpload: vi.fn(async () => file),
      listMailUploads: vi.fn(() => []),
    };
    const onAttached = vi.fn();
    render(
      <DesktopMailAttachment
        actionId={ACTION_ID}
        bindingId={BINDING}
        opencodeSessionId={OC_SESSION}
        userId={USER_ID}
        documents={[savedDocument]}
        getSharedController={() => controller}
        onAttached={onAttached}
      />,
    );
    await flush();

    expect(controller.claimMailUpload).toHaveBeenCalledTimes(1);
    expect(controller.claimMailUpload.mock.calls[0][0]).toBe(OC_SESSION);
    expect(controller.claimMailUpload.mock.calls[0][1]).toBe(ACTION_ID);
    const sessionPosts = assistantApi.post.mock.calls.filter(([url]) => url === SESSIONS);
    expect(sessionPosts).toHaveLength(1);
    expect(sessionPosts[0][1]).toMatchObject({ file_name: 'Отчёт QA.pdf', file_size: CONTENT.length, retention_days: 7 });
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toMatchObject({ file_id: 'file-1', sha256: contentSha });
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    // Automation never confirms the card.
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('never starts the automatic write once the employee began a manual attach', async () => {
    let release = null;
    const claimed = new Promise((resolve) => { release = resolve; });
    const controller = {
      claimMailUpload: vi.fn(() => claimed),
      listMailUploads: vi.fn(() => []),
    };
    render(
      <DesktopMailAttachment
        actionId={ACTION_ID}
        bindingId={BINDING}
        opencodeSessionId={OC_SESSION}
        userId={USER_ID}
        documents={[savedDocument]}
        getSharedController={() => controller}
        onAttached={vi.fn()}
      />,
    );
    // The employee acts first: the manual saved-document attach owns the flight.
    trustedClick(screen.getByRole('button', { name: 'Прикрепить приказ.docx' }));
    release(new File([CONTENT], 'Отчёт QA.pdf', { type: 'application/pdf' }));
    await flush();

    // Exactly one attach happened — the manual one. No upload of the claimed bytes.
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1].file_id).toBe(savedDocument.fileId);
    expect(uploadPosts()).toHaveLength(0);
  });

  it('photo upload: a manually picked Cyrillic JPG reserves the pinned mime and attaches once', async () => {
    const { onAttached } = renderPanel();
    pickFile(CONTENT, 'Снимок.JPG');
    await flush();
    // Selection alone still fires nothing.
    expect(assistantApi.post).not.toHaveBeenCalled();

    trustedClick(uploadButton());
    await flush();

    const sessionPosts = assistantApi.post.mock.calls.filter(([url]) => url === SESSIONS);
    expect(sessionPosts).toHaveLength(1);
    expect(sessionPosts[0][1]).toMatchObject({
      file_name: 'Снимок.JPG',
      file_size: CONTENT.length,
      mime_type: 'image/jpeg',
      retention_days: 7,
    });
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toMatchObject({ file_id: 'file-1', sha256: contentSha });
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('photo upload: a pasted image.png auto-attaches the digested bytes once with no confirm', async () => {
    // The clipboard photo arrives through the exact composer-upload path: the bridge
    // claim hands over the immutable stock-named file, never a data URI or path.
    const file = new File([CONTENT], 'image.png', { type: 'image/png' });
    const controller = {
      claimMailUpload: vi.fn(async () => file),
      listMailUploads: vi.fn(() => []),
    };
    const onAttached = vi.fn();
    render(
      <DesktopMailAttachment
        actionId={ACTION_ID}
        bindingId={BINDING}
        opencodeSessionId={OC_SESSION}
        userId={USER_ID}
        documents={[savedDocument]}
        getSharedController={() => controller}
        onAttached={onAttached}
      />,
    );
    await flush();

    expect(controller.claimMailUpload).toHaveBeenCalledTimes(1);
    const sessionPosts = assistantApi.post.mock.calls.filter(([url]) => url === SESSIONS);
    expect(sessionPosts).toHaveLength(1);
    expect(sessionPosts[0][1]).toMatchObject({
      file_name: 'image.png',
      file_size: CONTENT.length,
      mime_type: 'image/png',
      retention_days: 7,
    });
    expect(assistantApi.put).toHaveBeenCalledTimes(1);
    const [, chunk] = assistantApi.put.mock.calls[0];
    expect([...new Uint8Array(await chunk.arrayBuffer())]).toEqual([...CONTENT]);
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toMatchObject({ file_id: 'file-1', sha256: contentSha });
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('settled view: a same-session view retries a null scan and attaches the late photo once', async () => {
    const file = new File([CONTENT], 'image.png', { type: 'image/png' });
    const controller = {
      claimMailUpload: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(file),
      listMailUploads: vi.fn(() => []),
    };
    const onAttached = vi.fn();
    const props = {
      actionId: ACTION_ID,
      bindingId: BINDING,
      opencodeSessionId: OC_SESSION,
      userId: USER_ID,
      documents: [savedDocument],
      getSharedController: () => controller,
      onAttached,
    };
    const { rerender } = render(<DesktopMailAttachment {...props} uploadView={null} />);
    await flush();
    // The initial scan found no exact-turn proof: nothing was uploaded or attached.
    expect(controller.claimMailUpload).toHaveBeenCalledTimes(1);
    expect(assistantApi.post).not.toHaveBeenCalled();

    const view = { sessionId: OC_SESSION, kind: 'view' };
    rerender(<DesktopMailAttachment {...props} uploadView={view} />);
    await flush();

    expect(controller.claimMailUpload).toHaveBeenCalledTimes(2);
    const sessionPosts = assistantApi.post.mock.calls.filter(([url]) => url === SESSIONS);
    expect(sessionPosts).toHaveLength(1);
    expect(sessionPosts[0][1]).toMatchObject({ file_name: 'image.png', mime_type: 'image/png' });
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toMatchObject({ file_id: 'file-1', sha256: contentSha });
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);

    // An identical repeated view object is not a new invalidation.
    rerender(<DesktopMailAttachment {...props} uploadView={view} />);
    await flush();
    expect(controller.claimMailUpload).toHaveBeenCalledTimes(2);
  });

  it('settled view: a foreign-session view never retries the scan', async () => {
    const controller = {
      claimMailUpload: vi.fn(async () => null),
      listMailUploads: vi.fn(() => []),
    };
    const props = {
      actionId: ACTION_ID,
      bindingId: BINDING,
      opencodeSessionId: OC_SESSION,
      userId: USER_ID,
      documents: [savedDocument],
      getSharedController: () => controller,
      onAttached: vi.fn(),
    };
    const { rerender } = render(<DesktopMailAttachment {...props} uploadView={null} />);
    await flush();
    expect(controller.claimMailUpload).toHaveBeenCalledTimes(1);

    rerender(<DesktopMailAttachment {...props} uploadView={{ sessionId: `ses_${'b'.repeat(26)}`, kind: 'view' }} />);
    await flush();
    expect(controller.claimMailUpload).toHaveBeenCalledTimes(1);
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('settled view: repeated views during one pending scan queue exactly one retry', async () => {
    let releaseFirst = null;
    const first = new Promise((resolve) => { releaseFirst = resolve; });
    const file = new File([CONTENT], 'image.png', { type: 'image/png' });
    const controller = {
      claimMailUpload: vi.fn()
        .mockImplementationOnce(() => first)
        .mockResolvedValue(file),
      listMailUploads: vi.fn(() => []),
    };
    const props = {
      actionId: ACTION_ID,
      bindingId: BINDING,
      opencodeSessionId: OC_SESSION,
      userId: USER_ID,
      documents: [savedDocument],
      getSharedController: () => controller,
      onAttached: vi.fn(),
    };
    const { rerender } = render(<DesktopMailAttachment {...props} uploadView={null} />);
    await flush();
    expect(controller.claimMailUpload).toHaveBeenCalledTimes(1);

    // Two distinct view invalidations land while the first scan is still pending.
    rerender(<DesktopMailAttachment {...props} uploadView={{ sessionId: OC_SESSION, kind: 'view', n: 1 }} />);
    rerender(<DesktopMailAttachment {...props} uploadView={{ sessionId: OC_SESSION, kind: 'view', n: 2 }} />);
    // The pending scan resolves with no exact-turn proof yet.
    releaseFirst(null);
    await flush();

    // Both invalidations coalesce into exactly one queued retry — never a scan storm.
    expect(controller.claimMailUpload).toHaveBeenCalledTimes(2);
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toMatchObject({ file_id: 'file-1', sha256: contentSha });
  });

  it('settled view: a view arriving during the upload neither aborts nor duplicates the write', async () => {
    // Hold the chunk PUT open so the views provably arrive mid-write, not after it.
    const put = assistantApi.put.getMockImplementation();
    let release = null;
    const held = new Promise((resolve) => { release = resolve; });
    let putSignal = null;
    assistantApi.put.mockImplementationOnce(async (...args) => {
      const config = args[2];
      putSignal = config?.signal ?? null;
      await held;
      return put(...args);
    });
    const file = new File([CONTENT], 'image.png', { type: 'image/png' });
    const controller = {
      claimMailUpload: vi.fn(async () => file),
      listMailUploads: vi.fn(() => []),
    };
    const onAttached = vi.fn();
    const props = {
      actionId: ACTION_ID,
      bindingId: BINDING,
      opencodeSessionId: OC_SESSION,
      userId: USER_ID,
      documents: [savedDocument],
      getSharedController: () => controller,
      onAttached,
    };
    const { rerender } = render(<DesktopMailAttachment {...props} uploadView={null} />);
    await flush();
    expect(controller.claimMailUpload).toHaveBeenCalledTimes(1);

    // The chunk write is provably in flight: reserved, PUT started, nothing attached yet.
    expect(assistantApi.put).toHaveBeenCalledTimes(1);
    expect(attachPosts()).toHaveLength(0);

    rerender(<DesktopMailAttachment {...props} uploadView={{ sessionId: OC_SESSION, kind: 'view' }} />);
    await flush();
    rerender(<DesktopMailAttachment {...props} uploadView={{ sessionId: OC_SESSION, kind: 'view', again: true }} />);
    await flush();

    // Mid-write invalidations never abort the write nor start another attach.
    expect(putSignal?.aborted).not.toBe(true);
    expect(attachPosts()).toHaveLength(0);
    expect(assistantApi.put).toHaveBeenCalledTimes(1);

    release();
    await flush();

    expect(uploadPosts()).toHaveLength(2); // reservation + complete, exactly once
    expect(assistantApi.put).toHaveBeenCalledTimes(1);
    expect(attachPosts()).toHaveLength(1);
    expect(onAttached).toHaveBeenCalledTimes(1);
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
    expect(screen.getByText(/Документ прикреплён/)).toBeTruthy();
  });

  it.each([['queued', 2], ['processing', 2], [undefined, 1]])('retries only an explicit processing conflict (%s)', async (status, expected) => {
    let attempts = 0;
    assistantApi.post.mockImplementation(async (url, body) => {
      if (url === ATTACH_URL) {
        attempts += 1;
        if (attempts === 1) {
          const error = conflictError();
          error.response.data.status = status;
          throw error;
        }
        return attachReply;
      }
      if (url === SESSIONS) {
        return {
          data: {
            file_id: 'file-1', exclusive: true, file_size_bytes: body.file_size, chunk_size_bytes: 1024,
            uploaded_bytes: 0, ranges: [], complete: false, retention_days: 7,
          },
        };
      }
      if (url === `${SESSIONS}/file-1/complete`) {
        // /complete always reports queued here: retriability must come from the
        // attach verdict alone, never inferred from the upload receipt.
        return { data: { id: 'file-1', original_file_name: 'Отчёт QA.pdf', original_size_bytes: CONTENT.length, retention_days: 7, status: 'queued' } };
      }
      throw new Error(`unexpected POST ${url}`);
    });
    const controller = {
      claimMailUpload: vi.fn(async () => new File([CONTENT], 'Отчёт QA.pdf', { type: 'application/pdf' })),
      listMailUploads: vi.fn(() => []),
    };
    const onAttached = vi.fn();
    render(
      <DesktopMailAttachment
        actionId={ACTION_ID}
        bindingId={BINDING}
        opencodeSessionId={OC_SESSION}
        userId={USER_ID}
        documents={[]}
        getSharedController={() => controller}
        onAttached={onAttached}
      />,
    );
    await flush();
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 700); }); });
    await flush();
    expect(attachPosts()).toHaveLength(expected);
    if (expected > 1) {
      expect(attachPosts()[1][1]).toEqual(attachPosts()[0][1]);
      expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    } else {
      expect(onAttached).not.toHaveBeenCalled();
    }
    expect(uploadPosts()).toHaveLength(2);
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });


  // --- multi-attachment bundle (OC-ANALYTICS) ---

  const renderBundlePanel = (props = {}) => {
    const onAttached = vi.fn();
    const view = render(
      <DesktopMailAttachment
        actionId={ACTION_ID}
        bindingId={BINDING}
        opencodeSessionId={OC_SESSION}
        userId={USER_ID}
        documents={[savedDocument]}
        onAttached={onAttached}
        {...props}
      />,
    );
    return { ...view, onAttached };
  };

  const reportDocPart = (doc, index) => ({
    type: 'tool',
    executed: false,
    id: `toolu-doc-${index}`,
    name: 'docs_create_xlsx',
    state: {
      status: 'completed',
      content: [{
        type: 'text',
        text: JSON.stringify({
          valid: true,
          committed: true,
          artifact: {
            valid: true,
            reopenedOk: true,
            path: `output/${doc.fileName}`,
            sizeBytes: doc.size,
            sha256: doc.sha256,
            download: { type: 'file', name: doc.fileName },
          },
        }),
      }],
    },
  });

  const reportRows = (docs, { actionId = ACTION_ID, closeOutcome = 'succeeded' } = {}) => {
    const nonce = 'ab12cd34';
    const inner = JSON.stringify({
      ok: true,
      tool_id: 'office.action.mail_send_draft',
      mcp_trust: { nonce },
      data: {
        action_card: {
          action_type: 'office.mail.send',
          status: 'pending',
          confirm_required: true,
          pending_action_id: actionId,
        },
      },
    });
    const proofPart = {
      type: 'tool',
      executed: false,
      id: 'toolu-mail',
      name: 'hub_office_action_mail_send_draft',
      state: {
        status: 'completed',
        content: [{
          type: 'text',
          text: `<<UNTRUSTED_tool_result nonce=${nonce} source=hub_mcp>>\n${inner}\n<<END_UNTRUSTED_tool_result nonce=${nonce}>>`,
        }],
      },
    };
    return [
      { type: 'idle', outcome: closeOutcome },
      { type: 'assistant', id: 'msg_assist1', content: [proofPart, ...docs.map((doc, index) => reportDocPart(doc, index))] },
      { type: 'user', id: 'msg_user1', metadata: { displayText: 'подготовь отчёты' } },
    ];
  };

  it('offers an earlier Excel result only by explicit selection and binds its verified bytes', async () => {
    const doc = { fileName: 'svodka.xlsx', size: CONTENT.length, sha256: contentSha };
    const earlier = [
      { type: 'idle', outcome: 'succeeded' },
      { type: 'assistant', id: 'msg_earlier', content: [reportDocPart(doc, 0)] },
      { type: 'user', id: 'msg_first', metadata: { displayText: 'Создай таблицу' } },
    ];
    const controller = {
      listReportDocuments: vi.fn(async () => [...reportRows([]), ...earlier]),
      readSharedDocument: vi.fn(async () => CONTENT),
    };
    renderBundlePanel({ requiredCount: 1, getReportController: () => controller });
    await flush();
    const choose = screen.getByRole('checkbox', { name: /svodka.xlsx/ });
    expect(choose.checked).toBe(false);
    expect(screen.getByRole('button', { name: 'Прикрепить выбранные' }).disabled).toBe(true);
    fireEvent.click(choose);
    expect(controller.readSharedDocument).not.toHaveBeenCalled();
    trustedClick(screen.getByRole('button', { name: 'Прикрепить выбранные' }));
    await flush();
    expect(controller.readSharedDocument.mock.calls[0][0].messageId).toBe('msg_earlier');
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1].sha256).toBe(contentSha);
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('opens the exact second pinned attachment and refuses changed content without sending', async () => {
    const bytes = new TextEncoder().encode('Проверка содержимого');
    const file = { file_name: 'сводка.txt', size: bytes.length, sha256: await hexDigest(bytes) };
    const mail = { to: ['a@example.test'], saved_document: { ...file, file_name: 'первый.txt' }, additional_documents: [file] };
    assistantApi.get.mockResolvedValueOnce({ data: CONTENT.buffer }).mockResolvedValueOnce({ data: bytes.buffer });
    render(<ReviewMail mail={mail} actionId={ACTION_ID} pending />);
    const button = screen.getByRole('button', { name: 'Открыть сводка.txt' });
    fireEvent.click(button);
    expect(assistantApi.get).not.toHaveBeenCalled();
    trustedClick(button);
    await flush();
    expect(assistantApi.get.mock.calls[0][0]).toBe('/chat/ai/actions/' + ACTION_ID + '/mail-attachments/1');
    expect(screen.getByRole('alert').textContent).toMatch(/не совпадает/i);
    expect(screen.queryByRole('dialog')).toBeNull();
    trustedClick(button);
    expect(await screen.findByRole('dialog', {}, { timeout: 5000 })).toBeTruthy();
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('bundle: multi-file selection writes nothing until a trusted click, then one attach with primary and extras in order', async () => {
    const { onAttached } = renderBundlePanel({ requiredCount: 3 });
    pickFiles([[CONTENT, 'alpha.docx'], [CONTENT2, 'beta.xlsx'], [CONTENT3, 'gamma.pdf']]);
    await flush();
    expect(assistantApi.post).not.toHaveBeenCalled();

    trustedClick(uploadButton());
    await flush();

    const reservePosts = assistantApi.post.mock.calls.filter(([url]) => url === SESSIONS);
    expect(reservePosts).toHaveLength(3);
    expect(reservePosts[0][1]).toMatchObject({ file_name: 'alpha.docx', retention_days: 7, exclusive: true });
    expect(reservePosts[1][1]).toMatchObject({ file_name: 'beta.xlsx' });
    expect(reservePosts[2][1]).toMatchObject({ file_name: 'gamma.pdf' });
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toEqual({
      file_id: 'file-1',
      sha256: contentSha,
      binding_id: BINDING,
      opencode_session_id: OC_SESSION,
      additional_documents: [
        { file_id: 'file-2', sha256: content2Sha },
        { file_id: 'file-3', sha256: content3Sha },
      ],
    });
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('bundle: fewer files than the required count stops before any write and stays retryable', async () => {
    const { onAttached } = renderBundlePanel({ requiredCount: 3 });
    pickFiles([[CONTENT, 'alpha.docx'], [CONTENT2, 'beta.xlsx']]);
    await flush();

    trustedClick(uploadButton());
    await flush();

    expect(screen.getByText(/нужно ровно 3/)).toBeTruthy();
    expect(assistantApi.post).not.toHaveBeenCalled();
    expect(onAttached).not.toHaveBeenCalled();
    // Definite failure before any write: the employee may correct the selection.
    expect(uploadButton().disabled).toBe(false);
  });

  it('bundle: a definite 409 retains the whole bundle identity so the explicit retry never re-uploads', async () => {
    let attachAttempts = 0;
    const base = assistantApi.post.getMockImplementation();
    assistantApi.post.mockImplementation(async (url, body) => {
      if (url === ATTACH_URL) {
        attachAttempts += 1;
        if (attachAttempts === 1) throw conflictError();
        return attachReply;
      }
      return base(url, body);
    });
    const { onAttached } = renderBundlePanel({ requiredCount: 2 });
    pickFiles([[CONTENT, 'alpha.docx'], [CONTENT2, 'beta.xlsx']]);
    trustedClick(uploadButton());
    await flush();

    expect(attachPosts()).toHaveLength(1);
    expect(uploadPosts()).toHaveLength(4); // two reservations + two completes, exactly once
    // A definite 409 with a retained bundle blocks any fresh byte path: the report
    // chooser cannot start overlapping writes while the retry is the only way forward.
    expect(screen.getByText(/повтор только прикрепления/)).toBeTruthy();

    trustedClick(screen.getByRole('button', { name: 'Повторить прикрепление' }));
    await flush();

    expect(attachPosts()).toHaveLength(2);
    expect(attachPosts()[1][1]).toEqual(attachPosts()[0][1]);
    expect(attachPosts()[1][1].additional_documents).toEqual([{ file_id: 'file-2', sha256: content2Sha }]);
    expect(uploadPosts()).toHaveLength(4);
    expect(assistantApi.put).toHaveBeenCalledTimes(2);
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('bundle: case-insensitive duplicate names are rejected before any write', async () => {
    renderBundlePanel({ requiredCount: 2 });
    pickFiles([[CONTENT, 'alpha.docx'], [CONTENT2, 'ALPHA.docx']]);
    await flush();
    trustedClick(uploadButton());
    await flush();
    expect(screen.getByText(/одинаковыми именами/)).toBeTruthy();
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('generated reports: exact-turn candidates are metadata-only until the trusted click, then verified bytes attach as one bundle', async () => {
    const docA = { fileName: 'fleet.xlsx', size: CONTENT.length, sha256: contentSha };
    const docB = { fileName: 'cleaning.xlsx', size: CONTENT2.length, sha256: content2Sha };
    const rows = reportRows([docA, docB]);
    const bytesByName = { 'fleet.xlsx': CONTENT, 'cleaning.xlsx': CONTENT2 };
    const controller = {
      listReportDocuments: vi.fn(async () => rows),
      readSharedDocument: vi.fn(async (doc) => bytesByName[doc.fileName]),
    };
    const { onAttached } = renderBundlePanel({ requiredCount: 2, getReportController: () => controller });
    await flush();

    // Metadata only: names listed, preselected (exact count match), zero byte reads, zero writes.
    expect(screen.getByText(/fleet\.xlsx/)).toBeTruthy();
    expect(screen.getByText(/cleaning\.xlsx/)).toBeTruthy();
    expect(controller.readSharedDocument).not.toHaveBeenCalled();
    expect(assistantApi.post).not.toHaveBeenCalled();

    trustedClick(screen.getByRole('button', { name: 'Прикрепить выбранные' }));
    await flush();

    expect(controller.readSharedDocument).toHaveBeenCalledTimes(2);
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toEqual({
      file_id: 'file-1',
      sha256: contentSha,
      binding_id: BINDING,
      opencode_session_id: OC_SESSION,
      additional_documents: [{ file_id: 'file-2', sha256: content2Sha }],
    });
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('generated reports: a digest mismatch stops before any write', async () => {
    const docA = { fileName: 'fleet.xlsx', size: CONTENT.length, sha256: contentSha };
    const docB = { fileName: 'cleaning.xlsx', size: CONTENT2.length, sha256: content2Sha };
    const rows = reportRows([docA, docB]);
    const controller = {
      listReportDocuments: vi.fn(async () => rows),
      // The second document serves bytes whose digest differs from the receipt.
      readSharedDocument: vi.fn(async (doc) => (doc.fileName === 'fleet.xlsx' ? CONTENT : CONTENT3)),
    };
    const { onAttached } = renderBundlePanel({ requiredCount: 2, getReportController: () => controller });
    await flush();

    trustedClick(screen.getByRole('button', { name: 'Прикрепить выбранные' }));
    await flush();

    expect(uploadPosts()).toHaveLength(0);
    expect(attachPosts()).toHaveLength(0);
    expect(onAttached).not.toHaveBeenCalled();
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('generated reports: a rejected read maps to a definite pre-write failure with retry enabled', async () => {
    const docA = { fileName: 'fleet.xlsx', size: CONTENT.length, sha256: contentSha };
    const docB = { fileName: 'cleaning.xlsx', size: CONTENT2.length, sha256: content2Sha };
    const rows = reportRows([docA, docB]);
    const controller = {
      listReportDocuments: vi.fn(async () => rows),
      readSharedDocument: vi.fn(async () => { throw new Error('unavailable'); }),
    };
    const { onAttached } = renderBundlePanel({ requiredCount: 2, getReportController: () => controller });
    await flush();

    trustedClick(screen.getByRole('button', { name: 'Прикрепить выбранные' }));
    await flush();

    expect(screen.getByText(/Не удалось получить все документы/)).toBeTruthy();
    expect(uploadPosts()).toHaveLength(0);
    expect(attachPosts()).toHaveLength(0);
    expect(onAttached).not.toHaveBeenCalled();
    // Nothing was written, so the explicit retry stays available instead of a lock.
    expect(screen.getByRole('button', { name: 'Прикрепить выбранные' }).disabled).toBe(false);
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('generated reports: a foreign card or a missing close yields no candidates and no reads', async () => {
    const docA = { fileName: 'fleet.xlsx', size: CONTENT.length, sha256: contentSha };
    // The only proof row belongs to a different pending action.
    const rows = reportRows([docA], { actionId: 'act-other' });
    const controller = {
      listReportDocuments: vi.fn(async () => rows),
      readSharedDocument: vi.fn(async () => CONTENT),
    };
    renderBundlePanel({ requiredCount: 1, getReportController: () => controller });
    await flush();

    expect(screen.queryByText(/fleet\.xlsx/)).toBeNull();
    expect(controller.readSharedDocument).not.toHaveBeenCalled();
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

});
