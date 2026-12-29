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
const COPY = '/my-files/assistant-copy';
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
const installUploadFlow = (actionType = 'office.mail.send', reuse = false) => {
  const reserved = new Map();
  let counter = 0;
  assistantApi.post.mockImplementation(async (url, body, config) => {
    if (url === COPY) {
      const probe = config.params.probe_only === true;
      if (probe && !reuse) return { status: 204 };
      const sha256 = config.headers['X-Content-SHA256'];
      if (probe ? body != null : body.byteLength !== config.params.file_size || await hexDigest(body) !== sha256) {
        throw new Error('Unverified document');
      }
      return { status: 200, data: {
        id: 'file-' + (++counter), original_size_bytes: config.params.file_size, sha256, status: 'ready',
        original_file_name: decodeURIComponent(config.headers['X-File-Name']), retention_days: probe ? 30 : 7,
      } };
    }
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
    if (url === ATTACH_URL) return { data: { ...attachReply.data, action_type: actionType } };
    throw new Error(`unexpected POST ${url}`);
  });
  assistantApi.put.mockImplementation(async (url) => {
    const match = /upload-sessions\/(file-\d+)\/chunks/.exec(url);
    return { data: { file_id: match ? match[1] : 'file-1', ranges: [[0, 1024 * 1024]], uploaded_bytes: 1024 * 1024 } };
  });
};

const uploadPosts = () => assistantApi.post.mock.calls.filter(([url]) => url === COPY || url === SESSIONS || url.endsWith('/complete'));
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
  it.each(['office.mail.send', 'office.task.create', 'helpdesk.request.create'])(
    'attaches the exact uploaded bytes once without confirming %s', async (actionType) => {
    installUploadFlow(actionType);
    const file = new File([CONTENT], 'Отчёт QA.pdf', { type: 'application/pdf' });
    const controller = {
      claimMailUpload: vi.fn(async () => file),
      listMailUploads: vi.fn(() => []),
    };
    const onAttached = vi.fn();
    render(
      <DesktopMailAttachment
        actionId={ACTION_ID} actionType={actionType}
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
    expect(controller.claimMailUpload.mock.calls[0][3]).toBe(actionType);
    const sessionPosts = assistantApi.post.mock.calls.filter(([url]) => url === SESSIONS);
    expect(sessionPosts).toHaveLength(1);
    expect(sessionPosts[0][1]).toMatchObject({ file_name: 'Отчёт QA.pdf', file_size: CONTENT.length, retention_days: 7 });
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toMatchObject({ file_id: 'file-1', sha256: contentSha });
    expect(onAttached).toHaveBeenCalledWith('act-bound-2');
    // Automation never confirms the card.
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it('stops before uploading if the action is revoked after selection', async () => {
    const file = new File([CONTENT], 'report.pdf', { type: 'application/pdf' });
    const controller = {
      claimMailUpload: vi.fn(async () => file), listMailUploads: () => [], canAttachDocument: () => false,
    };
    render(<DesktopMailAttachment actionId={ACTION_ID} bindingId={BINDING}
      opencodeSessionId={OC_SESSION} userId={USER_ID} getSharedController={() => controller} />);
    await flush();
    expect(controller.claimMailUpload).toHaveBeenCalledTimes(1);
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('rejects a mail-only format before copying the original into My Files for a task', async () => {
    const file = new File([CONTENT], 'report.csv', { type: 'text/csv' });
    const controller = { claimMailUpload: vi.fn(async () => file), listMailUploads: () => [] };
    render(<DesktopMailAttachment actionType="helpdesk.request.create" actionId={ACTION_ID}
      bindingId={BINDING} opencodeSessionId={OC_SESSION} userId={USER_ID}
      getSharedController={() => controller} />);
    await flush();
    expect(screen.getByText(/Для задачи или заявки/)).toBeVisible();
    expect(assistantApi.post).not.toHaveBeenCalled();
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

  const reportRows = (docs, { actionId = ACTION_ID, closeOutcome = 'succeeded',
    actionType = 'office.mail.send', tool = 'office.action.mail_send_draft' } = {}) => {
    const nonce = 'ab12cd34';
    const inner = JSON.stringify({
      ok: true,
      tool_id: tool,
      mcp_trust: { nonce },
      data: {
        action_card: {
          action_type: actionType,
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
      name: 'hub_' + tool.replaceAll('.', '_'),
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

  it.each(['verified', 'wrong hash', 'different turn', 'two outputs', 'no hint', 'manual first'])(
    'automatic edited document pickup %s', async (kind) => {
      const doc = { fileName: 'order.xlsx', size: CONTENT.length, sha256: contentSha };
      const rows = reportRows([doc]);
      const [draft, edit] = rows[1].content;
      draft.state.input = { attach_edited: kind !== 'no hint' };
      edit.name = 'docs_edit_xlsx';
      rows[1].content = [draft];
      rows.splice(2, 0, { type: 'assistant', id: 'msg_edited', content: [edit] });
      if (kind === 'different turn') rows.unshift({ type: 'idle', outcome: 'succeeded' }, rows.at(-1));
      if (kind === 'two outputs') rows[2].content.push(reportDocPart({ ...doc, fileName: 'b.xlsx' }, 2));
      const controller = {
        listReportDocuments: vi.fn(async () => rows),
        readSharedDocument: vi.fn(async () => kind === 'wrong hash' ? CONTENT2 : CONTENT),
        canAttachDocument: () => true,
      };
      installUploadFlow('office.mail.send');
      const { onAttached } = renderBundlePanel({ getSharedController: () => controller,
        getReportController: () => controller, requiredCount: 1 });
      if (kind === 'manual first') trustedClick(screen.getByTestId('desktop-mail-attachment-input'));
      await flush();
      expect(attachPosts()).toHaveLength(kind === 'verified' ? 1 : 0);
      expect(uploadPosts()).toHaveLength(kind === 'verified' ? 2 : 0); // probe and save
      if (kind === 'verified') expect(onAttached).toHaveBeenCalledTimes(1);
      expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
    },
  );

  it('leaves verified outputs selectable without choosing one for sibling drafts', async () => {
    const doc = { fileName: 'order.xlsx', size: CONTENT.length, sha256: contentSha };
    const rows = reportRows([doc]);
    delete rows.at(-1).metadata; // OpenCode also returns plain user turns without metadata.
    const sibling = reportRows([], { actionId: '00000000-0000-4000-8000-0123456789ab' });
    rows[1].content.push(sibling[1].content[0]);
    const controller = { listReportDocuments: vi.fn(async () => rows), readSharedDocument: vi.fn() };
    renderBundlePanel({ getReportController: () => controller, requiredCount: 1 });
    await flush();
    expect(screen.getByText(/order.xlsx/)).toBeTruthy();
    expect(controller.readSharedDocument).not.toHaveBeenCalled();
    expect(uploadPosts()).toHaveLength(0);
  });

  it.each([
    ['office.task.create', 'office.action.task_create_draft'],
    ['office.mail.send', 'office.action.mail_send_draft'],
  ])('offers the final verified Excel from an older page for %s without sending it', async (actionType, tool) => {
    const rows = reportRows([], { actionType, tool });
    const first = { fileName: 'draft.xlsx', size: CONTENT.length, sha256: contentSha };
    const last = { fileName: 'final.xlsx', size: CONTENT2.length, sha256: content2Sha };
    const edit = reportDocPart(last, 2);
    edit.name = 'docs_edit_xlsx';
    edit.state.input = { path: 'output/draft.xlsx', outputPath: 'output/final.xlsx' };
    rows.push({ type: 'idle', outcome: 'succeeded' },
      ...Array.from({ length: 30 }, (_, i) => ({ type: 'assistant', id: 'msg_a' + i, content: [] })),
      { type: 'assistant', id: 'msg_done', content: [edit] },
      { type: 'assistant', id: 'msg_base', content: [reportDocPart(first, 1)] },
      { type: 'user', id: 'msg_start', text: 'Создай таблицу' });
    const controller = {
      listReportDocuments: vi.fn(async () => ({ rows, complete: true })),
      readSharedDocument: vi.fn(async () => CONTENT2),
    };
    installUploadFlow(actionType);
    renderBundlePanel({ actionType, requiredCount: 1, documents: [], getReportController: () => controller });
    await flush();
    expect(screen.queryByText('draft.xlsx')).toBeNull();
    const pick = screen.getByRole('checkbox', { name: /final.xlsx/ });
    expect(pick.checked).toBe(false);
    expect(assistantApi.post).not.toHaveBeenCalled();
    fireEvent.click(pick);
    trustedClick(screen.getByRole('button', { name: 'Прикрепить выбранные' }));
    await flush();
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1].sha256).toBe(content2Sha);
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it.each(['named source', 'different input', 'foreign output'])('retains the initial file for %s', async (kind) => {
    const first = { fileName: 'draft.xlsx', size: CONTENT.length, sha256: contentSha };
    const last = { fileName: 'final.xlsx', size: CONTENT2.length, sha256: content2Sha };
    const rows = reportRows([]);
    const edit = reportDocPart(last, 2);
    edit.name = 'docs_edit_xlsx';
    edit.state.input = { path: kind === 'different input' ? 'input/draft.xlsx' : 'output/draft.xlsx',
      outputPath: kind === 'foreign output' ? 'output/other.xlsx' : 'output/final.xlsx' };
    rows.push({ type: 'idle', outcome: 'succeeded' },
      { type: 'assistant', id: 'msg_done', content: [edit] },
      { type: 'assistant', id: 'msg_base', content: [reportDocPart(first, 1)] },
      { type: 'user', id: 'msg_start', text: kind === 'named source' ? 'Сохрани draft.xlsx и final.xlsx' : 'Создай таблицу' });
    const controller = { listReportDocuments: vi.fn(async () => rows) };
    renderBundlePanel({ requiredCount: 1, documents: [], getReportController: () => controller });
    await flush();
    expect(screen.getByRole('checkbox', { name: /draft.xlsx/ }).checked).toBe(false);
    expect(screen.getByRole('checkbox', { name: /final.xlsx/ }).checked).toBe(false);
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it.each(['source prompt', 'final reply', 'new request', 'other filename'])(
    'keeps the requested numbered original and the verified final accessible after paging for %s', async (reference) => {
      const first = { fileName: 'report (1).xlsx', size: CONTENT.length, sha256: contentSha };
      const last = { fileName: 'report (2).xlsx', size: CONTENT2.length, sha256: content2Sha };
      const rows = reportRows([]);
      const name = '«REPORT (1).xlsx»';
      if (reference === 'new request') rows[2].metadata.displayText = 'Приложи ' + name;
      const edit = reportDocPart(last, 2);
      edit.name = 'docs_edit_xlsx';
      edit.state.input = { path: 'output/' + first.fileName, outputPath: 'output/' + last.fileName };
      rows.push({ type: 'idle', outcome: 'succeeded' },
        { type: 'assistant', id: 'msg_reply', content: [{ type: 'text',
          text: reference === 'final reply' ? 'Готовы ' + name + ' и report (2).xlsx' : 'Готов report (2).xlsx' }] },
        ...Array.from({ length: 30 }, (_, i) => ({ type: 'assistant', id: 'msg_a' + i, content: [] })),
        { type: 'assistant', id: 'msg_edit', content: [edit] },
        { type: 'assistant', id: 'msg_create', content: [reportDocPart(first, 1)] },
        { type: 'user', id: 'msg_source', text: reference === 'source prompt' ? 'Сохрани ' + name : 'Сводка по other-report (1).xlsx' });
      const controller = {
        listReportDocuments: vi.fn(async () => ({ rows, complete: true })),
        readSharedDocument: vi.fn(async (doc) => doc.fileName === first.fileName ? CONTENT : CONTENT2),
      };
      installUploadFlow();
      renderBundlePanel({ requiredCount: 1, documents: [], getReportController: () => controller });
      await flush();
      const original = screen.queryByRole('checkbox', { name: /report \(1\)\.xlsx/ });
      const final = screen.getByRole('checkbox', { name: /report \(2\)\.xlsx/ });
      expect(final.checked).toBe(false);
      if (reference === 'other filename') expect(original).toBeNull();
      else expect(original?.checked).toBe(false);
      expect(assistantApi.post).not.toHaveBeenCalled();
      const chooseOriginal = reference === 'new request';
      fireEvent.click(chooseOriginal ? original : final);
      trustedClick(screen.getByRole('button', { name: 'Прикрепить выбранные' }));
      await flush();
      expect(attachPosts()).toHaveLength(1);
      expect(attachPosts()[0][1].sha256).toBe(chooseOriginal ? contentSha : content2Sha);
      expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
    },
  );

  const previousRows = (options = {}) => {
    const rows = reportRows([], options);
    rows[1].content[0].state.input = { attach_previous: true };
    rows[2].metadata = { displayText: 'Приложи эту таблицу' };
    const doc = { fileName: 'svodka.xlsx', size: CONTENT.length, sha256: contentSha };
    return [...rows, { type: 'idle', outcome: 'succeeded' },
      { type: 'assistant', id: 'msg_earlier', content: [reportDocPart(doc, 0)] },
      { type: 'user', id: 'msg_first', text: 'Создай таблицу' }];
  };

  it.each([
    'Отправь письмо о встрече', 'Отправь текст, файл прикреплять не надо',
    'Создай заявку, не работает приложение', 'Отправь ему PDF', 'Прикрепи документ Word',
    'Создай заявку о проблеме с файлом', 'Что с файлом?', 'Помоги с этой таблицей', 'Отправь письмо про svodka.xlsx', 'Приложи таблицу в CSV',
    'Приложи другой файл', 'Приложи скриншот', 'Приложи лог errors.zip', 'Как прикрепить файл?',
    'Прикрепи файл с компьютера', 'Прикрепи фото', "Don't attach the file", 'Приложи файл scan.pdf',
    'Направь письмо, таблицу не прикладывай', 'Не отправляй эту таблицу',
    'Напиши, что в таблице', 'Отправь письмо про таблицу', 'Отправь эту таблицу без файла',
    'Отправь эту таблицу, но ничего не прикрепляй', 'Прикрепи файл из почты',
  ])('does not trust an erroneous history hint for %s', async (displayText) => {
    const rows = previousRows();
    rows[2].metadata = { displayText };
    const bridge = {
      listReportDocuments: vi.fn(async () => rows), readSharedDocument: vi.fn(async () => CONTENT),
      canAttachDocument: () => true,
    };
    renderBundlePanel({ getSharedController: () => bridge, getReportController: () => bridge, requiredCount: 1 });
    await flush();
    expect(bridge.readSharedDocument).not.toHaveBeenCalled();
    expect(uploadPosts()).toHaveLength(0);
  });

  it.each([
    ['office.mail.send', 'office.action.mail_send_draft'],
    ['office.mail.reply', 'office.action.mail_reply_draft'],
    ['office.task.create', 'office.action.task_create_draft'],
    ['helpdesk.request.create', 'helpdesk.request_draft'],
    ['office.mail.send', 'helpdesk.request_draft'],
  ])('attaches the sole requested prior result once to %s via %s', async (actionType, tool) => {
    const rows = previousRows({ actionType, tool });
    if (actionType === 'helpdesk.request.create') rows[2].metadata.displayText = 'Создай заявку с этим файлом';
    const bridge = {
      listReportDocuments: vi.fn(async () => rows), readSharedDocument: vi.fn(async () => CONTENT),
      canAttachDocument: () => true,
    };
    installUploadFlow(actionType);
    const { onAttached } = renderBundlePanel({ actionType, getSharedController: () => bridge,
      getReportController: () => bridge, requiredCount: 1 });
    await flush();
    expect(bridge.readSharedDocument.mock.calls[0]?.[0].messageId).toBe('msg_earlier');
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1].sha256).toBe(contentSha);
    expect(onAttached).toHaveBeenCalledOnce();
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  const previousPair = (displayText, { actionType = 'office.mail.send', tool, count = 1, chain = false } = {}) => {
    const rows = previousRows({ actionType, tool });
    rows[2].metadata.displayText = displayText;
    const peer = reportDocPart({ fileName: chain ? 'final.xlsx' : 'order (1).docx',
      size: CONTENT2.length, sha256: content2Sha }, 1);
    peer.name = chain ? 'docs_edit_xlsx' : 'docs_create_docx';
    if (chain) peer.state.input = { path: 'output/svodka.xlsx', outputPath: 'output/final.xlsx' };
    rows.splice(4, 0, { type: 'assistant', id: 'msg_next', content: [peer] });
    if (count === 2) rows[1].content[0].state.input = { requires_attachment: true, required_attachment_count: 2 };
    const bridge = {
      listReportDocuments: vi.fn(async () => rows), canAttachDocument: () => true,
      readSharedDocument: vi.fn(async (doc) => doc.fileName === 'svodka.xlsx' ? CONTENT : CONTENT2),
    };
    return { rows, bridge, show: () => renderBundlePanel({ actionType, requiredCount: count, documents: [],
      getSharedController: () => bridge, getReportController: () => bridge }) };
  };

  it.each([
    ['Прикрепи svodka.xlsx из предыдущего сообщения.', false],
    ['Прикрепи эту таблицу.', true],
    ['Прикрепи final.xlsx.', true],
  ])('keeps the original creation name from selecting a temporary workbook for %s', async (text, automatic) => {
    const { rows, bridge, show } = previousPair(text, { chain: true });
    rows.at(-1).text = 'Создай файл Excel svodka.xlsx с формулой в A2.';
    show();
    await flush();
    if (automatic) {
      expect(bridge.readSharedDocument.mock.calls.map(([doc]) => doc.fileName)).toEqual(['final.xlsx']);
      expect(attachPosts()).toHaveLength(1);
      expect(attachPosts()[0][1].sha256).toBe(content2Sha);
    } else {
      expect(bridge.readSharedDocument).not.toHaveBeenCalled();
      expect(assistantApi.post).not.toHaveBeenCalled();
      expect(screen.queryByRole('checkbox', { name: /svodka.xlsx/ })).toBeNull();
      expect(screen.getByRole('checkbox', { name: /final.xlsx/ }).checked).toBe(false);
    }
  });

  it('never restores draft bytes for a pair of separately requested documents', async () => {
    const { rows, bridge, show } = previousPair('Прикрепи два документа svodka.xlsx и order.docx', { chain: true, count: 2 });
    rows.at(-1).text = 'Создай файл svodka.xlsx';
    const other = reportDocPart({ fileName: 'order.docx', size: CONTENT3.length, sha256: content3Sha }, 2);
    other.name = 'docs_create_docx';
    rows.push({ type: 'idle', outcome: 'succeeded' }, { type: 'assistant', id: 'msg_word', content: [other] },
      { type: 'user', id: 'msg_order', text: 'Создай order.docx' });
    show();
    await flush();
    expect(bridge.readSharedDocument).not.toHaveBeenCalled();
    expect(assistantApi.post).not.toHaveBeenCalled();
    expect(screen.queryByRole('checkbox', { name: /svodka.xlsx/ })).toBeNull();
    expect(screen.getByRole('checkbox', { name: /final.xlsx/ }).checked).toBe(false);
    expect(screen.getByRole('checkbox', { name: /order.docx/ }).checked).toBe(false);
  });

  it.each(['keep original', 'two names', 'both in answer', 'edit', 'upload', 'unrelated', 'later original', 'template'])(
    'keeps the named source available when creation is not a single deliverable (%s)', async (kind) => {
      const { rows, bridge, show } = previousPair(kind === 'later original' ? 'Покажи исходник svodka.xlsx' : 'Выбери файл', { chain: true });
      const prompt = rows.at(-1);
      prompt.text = 'Создай файл svodka.xlsx';
      if (kind === 'keep original') prompt.text += ', оставь также исходную версию';
      if (kind === 'two names') prompt.text += ' и final.xlsx';
      if (kind === 'both in answer') rows[4].content.push({ type: 'text', text: 'Готовы svodka.xlsx и final.xlsx' });
      if (kind === 'edit') prompt.text = 'Исправь svodka.xlsx';
      if (kind === 'template') rows[5].content[0].state.input = { templatePath: 'output/template.xlsx' };
      if (kind === 'upload') prompt.metadata = { attachments: [{ name: 'source.xlsx' }] };
      if (kind === 'unrelated') rows[4].content[0].state.input.path = 'output/other.xlsx';
      show();
      await flush();
      expect(bridge.readSharedDocument).not.toHaveBeenCalled();
      expect(screen.getByRole('checkbox', { name: /svodka.xlsx/ }).checked).toBe(false);
      expect(screen.getByRole('checkbox', { name: /final.xlsx/ }).checked).toBe(false);
      expect(assistantApi.post).not.toHaveBeenCalled();
    },
  );

  it.each([' ', '  ', '\u00a0'])('rejects a stale file after a more recent upload (separator %j)', async (space) => {
    const { rows, bridge, show } = previousPair('Прикрепи файл svodka.xlsx из' + space + 'предыдущего сообщения.');
    rows.splice(3, 0, { type: 'idle', outcome: 'succeeded' },
      { type: 'user', id: 'msg_later', metadata: { attachments: [{ name: 'svodka.xlsx' }] } });
    installUploadFlow('office.mail.send');
    show();
    await flush();
    expect(bridge.readSharedDocument).not.toHaveBeenCalled();
    expect(attachPosts()).toHaveLength(0);
    expect(screen.getByRole('checkbox', { name: /svodka.xlsx/ })).toBeTruthy();
  });

  it.each([
    ['Прикрепи «ORDER (1).docx» к письму, но не отправляй.', false, 'order (1).docx'],
    ['Создай черновик письма и приложи svodka.xlsx.', false, 'svodka.xlsx'],
    ['Подготовь письмо. Прикрепи файл svodka.xlsx из предыдущего сообщения. Только карточка подтверждения, не отправляй.', false, 'svodka.xlsx'],
    ['Прикрепи svodka.xlsx, который мы создали в этом чате. Покажи карточку, задачу не создавай.', false, 'svodka.xlsx'],
    ['Приложи эту таблицу', true, 'final.xlsx'],
    ['Прикрепи svodka.xlsx', true, 'svodka.xlsx'],
    ['Прикрепи final.xlsx', true, 'final.xlsx'],
    ['Подготовь карточку задачи „Сверка“. Описание „Проверить итог в таблице“. Исполнитель и контролёр — я сам. '
      + 'Название проекта „Новый проект-тест“. Прикрепи только svodka.xlsx из этого диалога. '
      + 'Задачу не создавай, нужна только карточка для подтверждения.', false, 'svodka.xlsx'],
  ])('binds only the requested verified result for %s', async (prompt, chain, name) => {
    const { bridge, show } = previousPair(prompt, { chain });
    installUploadFlow('office.mail.send', true);
    const { onAttached } = show();
    await flush();
    expect(bridge.readSharedDocument.mock.calls.map(([doc]) => doc.fileName)).toEqual([name]);
    expect(uploadPosts()).toHaveLength(1);
    expect(uploadPosts()[0]).toMatchObject([COPY, null, { params: { probe_only: true, retention_days: 7 },
      headers: { 'X-File-Name': encodeURIComponent(name) } }]);
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1].sha256).toBe(name === 'svodka.xlsx' ? contentSha : content2Sha);
    expect(onAttached).toHaveBeenCalledOnce();
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it.each([
    ['office.mail.send', 'office.action.mail_send_draft', 'Создай черновик, прикрепи файлы svodka.xlsx и order (1).docx. Не отправляй.'],
    ['office.task.create', 'office.action.task_create_draft', 'Подготовь задачу и приложи к ней svodka.xlsx, order (1).docx'],
    ['office.mail.send', 'office.action.mail_send_draft', 'Подготовь в HUB карточку письма на lab@example.org. Тема „Проверка“, '
      + 'текст „Прилагаю таблицу и отчёт“. Прикрепи ровно два итоговых документа из предыдущих сообщений, '
      + 'svodka.xlsx и order (1).docx. Без промежуточных версий. Не отправляй, только покажи карточку.'],
  ])('checks both prior outputs before one ordered attachment to %s', async (actionType, tool, prompt) => {
    const { rows, bridge, show } = previousPair(prompt, { actionType, tool, count: 2 });
    rows.splice(5, 0, { type: 'user', id: 'msg_second', text: 'Создай приказ' }, { type: 'idle', outcome: 'succeeded' });
    installUploadFlow(actionType);
    const { onAttached } = show();
    await flush();
    expect(bridge.readSharedDocument.mock.calls.map(([doc]) => doc.fileName)).toEqual(['svodka.xlsx', 'order (1).docx']);
    expect(bridge.readSharedDocument.mock.invocationCallOrder[1]).toBeLessThan(assistantApi.post.mock.invocationCallOrder[0]);
    expect(attachPosts()).toHaveLength(1);
    expect(attachPosts()[0][1]).toEqual({
      file_id: 'file-1', sha256: contentSha, binding_id: BINDING, opencode_session_id: OC_SESSION,
      additional_documents: [{ file_id: 'file-2', sha256: content2Sha }],
    });
    expect(onAttached).toHaveBeenCalledOnce();
    expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
  });

  it.each(['office.mail.send', 'office.task.create'])(
    'reuses final reports after Excel and Word retries across turns for %s without uploading again', async (actionType) => {
      const task = actionType === 'office.task.create';
      const rows = reportRows([], { actionType, tool: task ? 'office.action.task_create_draft' : 'office.action.mail_send_draft' });
      rows[1].content[0].state.input = task ? { attach_previous: true } : { requires_attachment: true, required_attachment_count: 2 };
      rows[2].metadata.displayText = task
        ? 'Прикрепи только plan_final.xlsx из этого диалога. Задачу не создавай, нужна только карточка для подтверждения.'
        : 'Прикрепи ровно два итоговых документа из предыдущих сообщений, plan_final.xlsx и brief.docx. Без промежуточных версий. Не отправляй, только покажи карточку.';
      for (const ext of ['docx', 'xlsx']) {
        const word = ext === 'docx';
        const interim = word ? 'base2_v2.docx' : 'plan.xlsx';
        const final = word ? 'brief.docx' : 'plan_final.xlsx';
        const bytes = word ? CONTENT2 : CONTENT;
        const create = reportDocPart({ fileName: interim, size: 9, sha256: 'b'.repeat(64) }, 2);
        create.name = 'docs_create_' + ext;
        create.state.input = { path: 'output/' + interim };
        const edit = reportDocPart({ fileName: final, size: bytes.length, sha256: word ? content2Sha : contentSha }, 3);
        edit.name = 'docs_edit_' + ext;
        edit.state.input = { path: 'output/' + interim, outputPath: 'output/' + final };
        const fail = { type: 'tool', id: 'tool_retry', name: word ? create.name : edit.name,
          state: { status: 'error', error: { type: 'tool.execution' },
            input: word ? { path: 'output/base2.docx' } : { path: 'output/plan.xlsx', outputPath: 'output/plan.xlsx' } } };
        rows.push({ type: 'idle', outcome: 'succeeded' },
          ...[edit, ...(word ? [create, fail] : [fail, create])].map((part, i) => ({
            type: 'assistant', id: 'msg_' + ext + i, content: [part],
          })),
          { type: 'user', id: 'msg_' + ext, text: 'Создай файл ' + (word ? final : interim) });
      }
      const bridge = {
        canAttachDocument: () => true, listReportDocuments: vi.fn(async () => rows),
        readSharedDocument: vi.fn(async (doc) => doc.fileName === 'brief.docx' ? CONTENT2 : CONTENT),
      };
      installUploadFlow(actionType, true);
      renderBundlePanel({ actionType, documents: [], requiredCount: task ? 1 : 2,
        getSharedController: () => bridge, getReportController: () => bridge });
      await flush();
      expect(bridge.readSharedDocument.mock.calls.map(([doc]) => doc.fileName))
        .toEqual(task ? ['plan_final.xlsx'] : ['plan_final.xlsx', 'brief.docx']);
      expect(uploadPosts()).toHaveLength(task ? 1 : 2);
      expect(uploadPosts().every(([url, body, config]) => url === COPY && !body && config.params.probe_only)).toBe(true);
      expect(attachPosts()).toHaveLength(1);
      expect(assistantApi.post.mock.calls.some(([url]) => url.includes('/confirm'))).toBe(false);
    },
  );

  it.each(['recovered', 'failed last', 'unrelated error', 'missing receipt', 'stale earlier file'])(
    'attaches named final files across creation retries only after verified recovery (%s)', async (mode) => {
      const { rows, bridge, show } = previousPair('Прикрепи два итоговых документа svodka.xlsx и order (1).docx.', { count: 2 });
      rows[4].content[0].state.input = { path: 'output/order (1).docx' };
      const failed = { type: 'tool', id: 'tool_attempt', name: mode === 'unrelated error' ? 'docs_edit_xlsx' : 'docs_create_docx',
        state: mode === 'missing receipt' ? { status: 'completed' }
          : { status: 'error', error: { type: 'tool.execution' }, input: { path: 'output/old.docx' } } };
      if (mode === 'stale earlier file') {
        // The successful retry created a different report. The previous one
        // named in the failed write must not be used as its replacement.
        rows[2].metadata.displayText = 'Прикрепи два итоговых документа svodka.xlsx и otchet.xlsx.';
        rows[4].content[0] = reportDocPart({ fileName: 'otchet.xlsx', size: CONTENT2.length, sha256: content2Sha }, 1);
        rows[4].content[0].state.input = { path: 'output/otchet.xlsx' };
        failed.name = 'docs_create_xlsx';
        failed.state.input.path = 'output/svodka.xlsx';
      }
      rows.splice(mode === 'failed last' ? 4 : 5, 0, { type: 'assistant', id: 'msg_retry', content: [failed] });
      installUploadFlow('office.mail.send');
      show();
      await flush();
      expect(bridge.readSharedDocument).toHaveBeenCalledTimes(mode === 'recovered' ? 2 : 0);
      expect(attachPosts()).toHaveLength(mode === 'recovered' ? 1 : 0);
    },
  );

  it.each([
    ['Прикрепи оба файла svodka.xlsx', 1], ['Прикрепи svodka.xlsx. Приложи ещё файл.', 1],
    ['Текст „Уже готово. Прикрепи svodka.xlsx. Спасибо“', 1], ['Прикрепи svodka.xlsx. Но без файла.', 1],
    ['Не прикрепляй svodka.xlsx', 1], ['Не отправляй svodka.xlsx', 1],
    ['Подготовь письмо про svodka.xlsx', 1], ['В тексте напиши «Приложи svodka.xlsx»', 1],
    ['Прикрепи файл с компьютера svodka.xlsx', 1], ['Прикрепи other-svodka.xlsx', 1],
    ['Приложи svodka.xlsx и другой документ', 1], ['Приложи эти файлы', 2],
    ['Прикрепи svodka.xlsx и order (1).docx', 1], ['Прикрепи svodka.xlsx и svodka.xlsx', 2],
    ['Оставь svodka.xlsx и приложи order (1).docx', 2], ['Приложи svodka.xlsx или order (1).docx', 2],
    ['Приложи svodka.xlsx и other.docx', 2], ['Приложи svodka.xlsx и order (1).docx, но без вложений', 2],
  ])('keeps the previous files manual for %s', async (prompt, count) => {
    const { bridge, show } = previousPair(prompt, { count });
    show();
    await flush();
    expect(bridge.readSharedDocument).not.toHaveBeenCalled();
    expect(assistantApi.post).not.toHaveBeenCalled();
    expect(screen.getAllByRole('checkbox').filter((box) => box.checked)).toHaveLength(0);
  });

  it('does not silently use the predecessor if a named final file conflicts with its receipt chain', async () => {
    const { bridge, show } = previousPair('Прикрепи итоговый файл svodka.xlsx. Без промежуточных версий.', { chain: true });
    show();
    await flush();
    expect(bridge.readSharedDocument).not.toHaveBeenCalled();
    expect(assistantApi.post).not.toHaveBeenCalled();
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  });

  it('does not attach a partial pair after losing the grant between two writes', async () => {
    const { bridge, show } = previousPair('Прикрепи svodka.xlsx и order (1).docx', { count: 2 });
    bridge.canAttachDocument = () => !uploadPosts().length;
    installUploadFlow('office.mail.send', true);
    show();
    await flush();
    expect(uploadPosts()).toHaveLength(1);
    expect(attachPosts()).toHaveLength(0);
    expect(screen.getByText(/уже есть svodka.xlsx/)).toBeTruthy();
  });

  it('refuses a new upload if attachment rights change during the reuse lookup', async () => {
    const { bridge, show } = previousPair('Прикрепи svodka.xlsx');
    installUploadFlow('office.mail.send');
    assistantApi.post.mockImplementationOnce(async () => {
      bridge.canAttachDocument = () => false;
      return { status: 204 };
    });
    show();
    await flush();
    expect(assistantApi.post).toHaveBeenCalledTimes(1);
    expect(assistantApi.post.mock.calls[0][1]).toBeNull();
    expect(attachPosts()).toHaveLength(0);
  });

  it.each(['same name', 'inactive hint', 'wrong count', 'invalid receipt', 'manual', 'revoked', 'changed bytes', 'clipped'])(
    'never falls back to one file when a requested pair is unsafe (%s)', async (kind) => {
      const { rows, bridge, show } = previousPair('Прикрепи svodka.xlsx и order (1).docx', { count: 2 });
      const draft = rows[1].content[0].state;
      if (kind === 'same name') rows[5].content.push(reportDocPart({ fileName: 'SVODKA.xlsx', size: CONTENT3.length, sha256: content3Sha }, 3));
      if (kind === 'inactive hint') draft.input.attach_previous = false;
      if (kind === 'wrong count') draft.input.required_attachment_count = 1;
      if (kind === 'invalid receipt') rows[4].content[0].state.status = 'failed';
      if (kind === 'changed bytes') bridge.readSharedDocument.mockResolvedValue(CONTENT);
      if (kind === 'clipped') bridge.listReportDocuments.mockResolvedValue({ rows, complete: false });
      if (kind === 'revoked') bridge.canAttachDocument = () => bridge.readSharedDocument.mock.calls.length < 2;
      show();
      if (kind === 'manual') trustedClick(screen.getByTestId('desktop-mail-attachment-input'));
      await flush();
      expect(assistantApi.post).not.toHaveBeenCalled();
      if (['revoked', 'changed bytes'].includes(kind)) expect(bridge.readSharedDocument).toHaveBeenCalledTimes(2);
      else expect(bridge.readSharedDocument).not.toHaveBeenCalled();
    },
  );

  it.each(['two versions', 'new upload', 'stale card', 'automation', 'interrupted', 'partial',
    'different name', 'wrong hash', 'manual', 'failed edit', 'no request', 'other source', 'negation'])(
    'does not automatically copy previous bytes on %s', async (kind) => {
      const rows = previousRows();
      if (kind === 'two versions') rows[4].content.push(reportDocPart({
        fileName: 'svodka.xlsx', size: CONTENT2.length, sha256: content2Sha }, 2));
      if (kind === 'new upload') rows[2].metadata.attachments = [{ name: 'new.pdf' }];
      if (kind === 'stale card') rows.unshift({ type: 'idle', outcome: 'succeeded' }, rows[2]);
      if (kind === 'automation') rows[5].metadata = { automation: true };
      if (kind === 'interrupted') rows[3].outcome = 'interrupted';
      if (kind === 'partial') while (rows.length < 32) rows.push({ type: 'assistant', content: [] });
      if (kind === 'different name') rows[2].metadata.displayText = 'Приложи другую книгу report.xlsx';
      if (kind === 'failed edit') rows[1].content.push({ type: 'tool', name: 'docs_edit_xlsx', state: { status: 'failed' } });
      if (kind === 'no request') rows[2].metadata.displayText = 'Напиши письмо о встрече';
      if (kind === 'other source') rows[1].content[0].state.input.file_ref = 'unrelated';
      if (kind === 'negation') rows[2].metadata.displayText = 'Напиши письмо, но не прикрепляй файл';
      const bridge = {
        listReportDocuments: vi.fn(async () => rows), canAttachDocument: () => true,
        readSharedDocument: vi.fn(async () => kind === 'wrong hash' ? CONTENT2 : CONTENT),
      };
      renderBundlePanel({ getSharedController: () => bridge, getReportController: () => bridge, requiredCount: 1 });
      if (kind === 'manual') trustedClick(screen.getByTestId('desktop-mail-attachment-input'));
      await flush();
      expect(uploadPosts()).toHaveLength(0);
      expect(attachPosts()).toHaveLength(0);
      if (kind === 'wrong hash') {
        expect(screen.getByText('Не удалось проверить файл из диалога. Выберите вложение вручную.')).toBeTruthy();
      }
      if (kind === 'two versions') {
        expect(screen.getByText('Какой файл прикрепить?')).toBeTruthy();
        expect(bridge.readSharedDocument).not.toHaveBeenCalled();
        const choices = screen.getAllByRole('checkbox', { name: /svodka.xlsx/ });
        expect(choices).toHaveLength(2);
        expect(choices.every((el) => !el.checked)).toBe(true);
        bridge.readSharedDocument.mockResolvedValue(CONTENT2);
        fireEvent.click(choices[1]);
        trustedClick(screen.getByRole('button', { name: 'Прикрепить выбранные' }));
        await flush();
        expect(attachPosts()[0][1].sha256).toBe(content2Sha);
      }
    },
  );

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
