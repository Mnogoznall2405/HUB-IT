import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

import SavedDocumentTransfer from './SavedDocumentTransfer';
import { synchronizeBrowserAccount } from '../../lib/browserAccountSession';

// jsdom does not implement WebCrypto digest; the portal runs in real browsers/WebView2
// where crypto.subtle exists, so pin the Node implementation for the boundary test.
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
}
// jsdom 26 still lacks Blob.arrayBuffer; every supported portal browser/WebView2 has it
// natively. Polyfill through jsdom's working FileReader so the test exercises real File
// instances and the real digest of their exact bytes.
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

const INSTANCE = '0123456789abcdef0123456789abcdef';
const USER_ID = 7;

const trustedClick = (element) => {
  act(() => {
    Simulate.click(element, { nativeEvent: { isTrusted: true } });
  });
};

// jsdom's FileReader (behind the test-only arrayBuffer polyfill) completes on a
// macrotask, so a microtask-only flush would never finish the digest. Real timer
// iterations inside act cover both.
const flush = async () => {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
    }
  });
};

function installWebViewHost() {
  const listeners = new Set();
  const buffers = new Set();
  Object.defineProperty(window, 'chrome', {
    configurable: true,
    value: {
      webview: {
        postMessage: vi.fn(),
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
    emit(data) {
      act(() => listeners.forEach((listener) => listener({ data })));
    },
    deliver(command, bytes) {
      const additionalData = { ...command, type: 'opencode.savedCopy' };
      act(() => buffers.forEach((listener) => listener({ additionalData, getBuffer: () => bytes.buffer })));
    },
  };
}

const CONTENT = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const TAMPERED = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);

const hexDigest = async (bytes) => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

let contentSha = '';

const makeReceipt = (overrides = {}) => ({
  version: 1,
  type: 'opencode.documentSaved',
  instanceId: INSTANCE,
  sessionId: `ses_${'a'.repeat(26)}`,
  messageId: `msg_${'b'.repeat(26)}`,
  toolId: 'tool-1',
  fileName: 'report.docx',
  size: CONTENT.length,
  sha256: contentSha,
  ...overrides,
});

const renderPanel = (readDocumentMail) => render(
  <SavedDocumentTransfer instanceId={INSTANCE} userId={USER_ID} readDocumentMail={readDocumentMail} />,
);

const renderSession = (initialId) => {
  const panel = (activeSessionId) => (
    <SavedDocumentTransfer instanceId={INSTANCE} userId={USER_ID} activeSessionId={activeSessionId} />
  );
  const { rerender } = render(panel(initialId));
  return (id) => rerender(panel(id));
};

const rowKey = (receipt) => [receipt.sessionId, receipt.messageId, receipt.toolId, receipt.sha256].join('|');

const pickFile = (receipt, bytes, name = 'report.docx') => {
  const input = screen.getByTestId(`saved-document-input-${rowKey(receipt)}`);
  const file = new File([bytes], name);
  fireEvent.change(input, { target: { files: [file] } });
};

const saveButton = () => screen.getByRole('button', { name: /^Сохранить в Мои файлы/ });

const sessions = '/my-files/upload-sessions';
const reservation = () => ({
  data: {
    file_id: 'file-1', exclusive: true, file_size_bytes: CONTENT.length, chunk_size_bytes: 16,
    uploaded_bytes: 0, ranges: [], complete: false, retention_days: 7,
  },
});

beforeEach(() => {
  assistantApi.put.mockReset().mockResolvedValue({
    data: { file_id: 'file-1', ranges: [[0, CONTENT.length]], uploaded_bytes: CONTENT.length },
  });
  assistantApi.delete.mockReset().mockResolvedValue({ data: null });
});

describe('SavedDocumentTransfer', () => {
  beforeAll(async () => {
    contentSha = await hexDigest(CONTENT);
  });

  beforeEach(() => {
    assistantApi.post.mockReset();
    assistantApi.post.mockImplementation(async (url) => url === sessions ? reservation() : uploadResolution());
    localStorage.setItem('user', JSON.stringify({ id: USER_ID }));
  });

  it('ignores wrong-instance, malformed and plain window events without any action', async () => {
    const host = installWebViewHost();
    renderPanel();

    host.emit(makeReceipt({ instanceId: 'other-instance' }));
    host.emit(makeReceipt({ sha256: 'not-hex' }));
    host.emit(makeReceipt({ fileName: 'report.exe' }));
    host.emit({ ...makeReceipt(), version: 2 });
    // A window message event is never a trusted host channel even with a valid shape.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: makeReceipt() }));
    });
    await flush();

    expect(screen.queryByText(/report\.docx/)).toBeNull();
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('ignores cross-request and late native buffers and rechecks the digest before reserving space', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt({ receiptId: 'a'.repeat(32) });
    const bridge = window.chrome.webview;
    renderPanel();
    host.emit(receipt);
    fireEvent.click(saveButton());
    expect(bridge.postMessage).not.toHaveBeenCalled();
    expect(document.querySelector('input[type=file]')).toBeNull();
    trustedClick(saveButton());
    const [first] = bridge.postMessage.mock.calls[0];
    fireEvent.click(screen.getByRole('button', { name: /Отменить загрузку/ }));
    await screen.findByText('Загрузка отменена.');
    trustedClick(saveButton());
    const [current] = bridge.postMessage.mock.calls[1];
    host.deliver(first, CONTENT);
    host.deliver({ ...current, instanceId: 'b'.repeat(32) }, CONTENT);
    host.deliver(current, TAMPERED);
    await screen.findByText(/не совпадает с сохранённой копией/);
    expect(assistantApi.post).not.toHaveBeenCalled();
    expect(bridge.releaseBuffer).toHaveBeenCalledTimes(1);
    expect(document.querySelector('input[type=file]')).toBeTruthy();
  });

  it('clears a mismatched selection so the same file can be picked again without sending', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    renderPanel();
    host.emit(receipt);

    expect(screen.getByText(/report\.docx/)).toBeTruthy();
    const input = () => screen.getByTestId(`saved-document-input-${rowKey(receipt)}`);
    const wrongFile = new File([TAMPERED], receipt.fileName);
    fireEvent.change(input(), { target: { files: [wrongFile] } });
    // File selection alone must never send.
    await flush();
    expect(assistantApi.post).not.toHaveBeenCalled();

    trustedClick(saveButton());
    await flush();

    expect(assistantApi.post).not.toHaveBeenCalled();
    expect(screen.getByText(/не совпадает с сохранённой копией/)).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    // Dispatching change unconditionally would mask a stale native selection.
    expect(input().files).toHaveLength(0);
    fireEvent.change(input(), { target: { files: [wrongFile] } });
    expect(saveButton().disabled).toBe(false);
    expect(screen.queryByText(/не совпадает с сохранённой копией/)).toBeNull();
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('keeps identical-name and size revisions distinct through mismatch, upload and receipt replay', async () => {
    const host = installWebViewHost();
    const first = makeReceipt();
    const second = makeReceipt({ sha256: await hexDigest(TAMPERED) });
    renderPanel();
    host.emit({ ...first, sha256: first.sha256.toUpperCase() });
    pickFile(first, CONTENT);
    host.emit(second);

    const revision = (receipt) => {
      const fingerprint = `SHA-256: ${receipt.sha256.slice(0, 12)}…`;
      const row = within(screen.getByRole('group', { name: `report.docx, ${fingerprint}` }));
      expect(row.getByText(fingerprint)).toBeVisible();
      return row;
    };
    const save = (receipt) => revision(receipt).getByRole('button', {
      name: new RegExp(`^Сохранить в Мои файлы.*report\\.docx.*${receipt.sha256.slice(0, 12)}`),
    });

    expect(save(first).disabled).toBe(false);
    expect(save(second).disabled).toBe(true);
    pickFile(second, CONTENT);
    trustedClick(save(second));
    await revision(second).findByText(/не совпадает с сохранённой копией/);
    expect(assistantApi.post).not.toHaveBeenCalled();
    expect(assistantApi.put).not.toHaveBeenCalled();
    expect(save(first).disabled).toBe(false);
    expect(save(second).disabled).toBe(true);

    trustedClick(save(first));
    await revision(first).findByText(/поставлен в очередь на проверку/);
    host.emit(first);
    host.emit(second);
    expect(await revision(first).findByRole('button', { name: 'Подготовить письмо' })).toBeVisible();
    expect(revision(second).getByRole('status')).toHaveTextContent(/не совпадает с сохранённой копией/);
    expect(assistantApi.post.mock.calls.map(([url]) => url)).toEqual([sessions, `${sessions}/file-1/complete`]);
    expect(assistantApi.put).toHaveBeenCalledTimes(1);
  });

  it('uploads exactly once on a trusted click and never repeats on duplicate receipt or second click', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);

    // Synthetic clicks are not user gestures and must not send.
    fireEvent.click(saveButton());
    await flush();
    expect(assistantApi.post).not.toHaveBeenCalled();

    trustedClick(saveButton());
    // Re-entrancy: a second click while the first upload is still in flight is ignored.
    trustedClick(saveButton());
    await flush();

    expect(assistantApi.post.mock.calls.map(([url]) => url)).toEqual([sessions, `${sessions}/file-1/complete`]);
    expect(assistantApi.post.mock.calls[0][1]).toMatchObject({
      file_name: 'report.docx',
      file_size: CONTENT.length,
      retention_days: 7,
      exclusive: true,
      mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    expect(assistantApi.put).toHaveBeenCalledTimes(1);
    const [path, chunk, options] = assistantApi.put.mock.calls[0];
    expect(path).toBe(`${sessions}/file-1/chunks`);
    expect(options.params.offset).toBe(0);
    expect([...new Uint8Array(await chunk.arrayBuffer())]).toEqual([...CONTENT]);
    expect(screen.getByText(/поставлен в очередь на проверку/)).toBeTruthy();

    // A repeated identical receipt must not reset completion or add a row.
    host.emit(receipt);
    await flush();
    expect(screen.getAllByTestId(/^saved-document-row-/).length).toBe(1);

    // A completed upload exposes the two destinations, not a duplicate-save action.
    expect(screen.queryByRole('button', { name: /^Сохранить в Мои файлы/ })).toBeNull();
    expect(await screen.findByRole('button', { name: 'Подготовить письмо' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Подготовить сообщение' })).toBeTruthy();
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
  });

  it('keeps a late upload completion and portalled mail form in their original conversation', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    let complete;
    assistantApi.post.mockResolvedValueOnce(reservation())
      .mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const switchTo = renderSession(receipt.sessionId);
    host.emit(receipt);
    pickFile(receipt, CONTENT);
    trustedClick(saveButton());
    await waitFor(() => expect(complete).toBeTypeOf('function'));

    switchTo(`ses_${'b'.repeat(26)}`);
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Сохранить в Мои файлы/ })).toBeNull();
    act(() => complete(uploadResolution()));
    await flush();
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Подготовить/ })).toBeNull();

    switchTo(receipt.sessionId);
    expect(screen.getByText(/поставлен в очередь на проверку/)).toBeVisible();
    fireEvent.click(await screen.findByRole('button', { name: 'Подготовить письмо' }));
    fireEvent.change(screen.getByLabelText(/^Тема/), { target: { value: 'Только для A' } });
    switchTo(null);
    expect(screen.queryByTestId('saved-document-mail-form')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('region')).toBeNull();
    switchTo(receipt.sessionId);
    expect(screen.getByLabelText(/^Тема/)).toHaveValue('Только для A');
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
  });

  it('queues receipts from other conversations without exposing them or losing a manual selection', async () => {
    const host = installWebViewHost();
    const a = makeReceipt();
    const b = makeReceipt({ sessionId: `ses_${'b'.repeat(26)}`, fileName: 'other.docx' });
    const switchTo = renderSession(a.sessionId);
    host.emit(a);
    pickFile(a, CONTENT);
    const picker = screen.getByLabelText(/^Выберите сохранённый файл:/);
    const file = picker.files[0];
    host.emit(b);
    expect(saveButton()).toHaveAccessibleName(/report\.docx/);
    expect(screen.queryByRole('group', { name: /other\.docx/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Свернуть' }));
    fireEvent.click(screen.getByRole('button', { name: 'Показать (1)' }));

    switchTo(b.sessionId);
    expect(saveButton()).toHaveAccessibleName(/other\.docx/);
    expect(picker).toBeDisabled();
    switchTo(null);
    expect(screen.queryByRole('region')).toBeNull();
    switchTo(a.sessionId);
    expect(screen.getByLabelText(/^Выберите сохранённый файл:/).files[0]).toBe(file);
    expect(saveButton()).toBeEnabled();
    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('releases a late reservation on cancellation, without dispatching any bytes', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    let finish;
    assistantApi.post.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);
    trustedClick(saveButton());
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: /Отменить загрузку report.docx/ }));
    finish(reservation());
    expect(await screen.findByText('Загрузка отменена.')).toBeTruthy();
    expect(assistantApi.put).not.toHaveBeenCalled();
    expect(assistantApi.delete).toHaveBeenCalledWith(`${sessions}/file-1`, expect.anything());
    expect(assistantApi.post).toHaveBeenCalledTimes(1);
    expect(saveButton().disabled).toBe(false);
  });

  it('does not write into or cancel a legacy reservation without an exclusive echo', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    assistantApi.post.mockResolvedValueOnce({ data: { ...reservation().data, exclusive: undefined } });
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);
    trustedClick(saveButton());
    expect(await screen.findByText(/Не удалось подтвердить сохранение/)).toBeTruthy();
    expect(assistantApi.put).not.toHaveBeenCalled();
    expect(assistantApi.delete).not.toHaveBeenCalled();
    expect(assistantApi.post).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the browser account switches while the digest is pending', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);

    act(() => {
      Simulate.click(saveButton(), { nativeEvent: { isTrusted: true } });
      // Account switch lands before the async digest continuation runs.
      synchronizeBrowserAccount('other-user');
    });
    await flush();

    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('unmounting aborts an in-flight upload without completing it', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    let resolvePost;
    assistantApi.post.mockImplementation(
      () => new Promise((resolve) => { resolvePost = resolve; }),
    );
    const view = renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);

    trustedClick(saveButton());
    await flush();
    expect(assistantApi.post).toHaveBeenCalledTimes(1);

    view.unmount();
    // Late completion after unmount must not update anything or throw.
    resolvePost?.(reservation());
    await flush();
    expect(assistantApi.delete).toHaveBeenCalledWith(`${sessions}/file-1`, expect.anything());
    expect(assistantApi.post).toHaveBeenCalledTimes(1);
  });

  it('accepts short host message ids within the native 1..76 alnum bound', async () => {
    const host = installWebViewHost();
    renderPanel();
    host.emit(makeReceipt({ messageId: 'msg_ab' }));
    expect(screen.getByText(/report\.docx/)).toBeTruthy();
    // Beyond the native bound the receipt is not a host shape and must be ignored.
    host.emit(makeReceipt({ messageId: `msg_${'c'.repeat(77)}`, fileName: 'other.docx' }));
    await flush();
    expect(screen.queryByText(/other\.docx/)).toBeNull();
  });

  it('renders a visible keyboard-operable file input wrapped in its own label', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    renderPanel();
    host.emit(receipt);

    const input = screen.getByTestId(`saved-document-input-${rowKey(receipt)}`);
    expect(input.type).toBe('file');
    expect(input.hasAttribute('hidden')).toBe(false);
    // No span pseudo-button: the input itself takes focus and sits inside its label.
    const label = input.closest('label');
    expect(label).toBeTruthy();
    expect(label.textContent).toContain('Выберите сохранённый файл');
    act(() => input.focus());
    expect(document.activeElement).toBe(input);
  });

  it('maps a definite server 403 to an explicit locked denial without retry', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    assistantApi.post.mockRejectedValue({ response: { status: 403, data: {} } });
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);

    trustedClick(saveButton());
    await flush();

    expect(assistantApi.post).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Нет прав на сохранение в «Мои файлы».')).toBeTruthy();
    // Locked outcome: even a trusted click cannot resend.
    trustedClick(saveButton());
    await flush();
    expect(assistantApi.post).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch when unmounted while the digest is still pending', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    const view = renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);

    act(() => {
      Simulate.click(saveButton(), { nativeEvent: { isTrusted: true } });
      // Unmount aborts controllers synchronously, before the macrotask digest completes.
      view.unmount();
    });
    await flush();

    expect(assistantApi.post).not.toHaveBeenCalled();
  });

  it('does not abort a healthy upload on a no-change account event', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    // Establish the owner first so the second same-account synchronize is a no-op
    // generation-wise but still dispatches the browser account event.
    synchronizeBrowserAccount(String(USER_ID));
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);

    trustedClick(saveButton());
    act(() => {
      synchronizeBrowserAccount(String(USER_ID));
    });
    await flush();

    expect(assistantApi.post).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/поставлен в очередь на проверку/)).toBeTruthy();
  });

  it('never resurrects an evicted completed row when its receipt repeats', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);
    trustedClick(saveButton());
    await flush();
    expect(screen.getByText(/поставлен в очередь на проверку/)).toBeTruthy();

    // Fill the panel with 8 fresh receipts: the completed row is the oldest non-busy
    // one and gets evicted.
    for (let index = 0; index < 8; index += 1) {
      host.emit(makeReceipt({ messageId: `msg_${'d'.repeat(25)}${index}` }));
    }
    await flush();
    expect(screen.getAllByTestId(/^saved-document-row-/).length).toBe(8);
    expect(screen.queryByTestId(`saved-document-row-${rowKey(receipt)}`)).toBeNull();

    // The repeated receipt of the evicted completed upload must stay invisible
    // (bounded terminal ledger) instead of coming back blank and re-uploadable.
    host.emit(receipt);
    await flush();
    expect(screen.queryByTestId(`saved-document-row-${rowKey(receipt)}`)).toBeNull();
    expect(screen.getAllByTestId(/^saved-document-row-/).length).toBe(8);
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
  });
});
const DRAFT_URL = '/chat/ai/actions/saved-document/mail-draft';

const uploadResolution = () => Promise.resolve({
  data: {
    id: 'file-1',
    original_file_name: 'report.docx',
    original_size_bytes: CONTENT.length,
    retention_days: 7,
  },
});

describe('SavedDocumentTransfer mail draft', () => {
  beforeAll(async () => {
    contentSha = await hexDigest(CONTENT);
  });

  beforeEach(() => {
    assistantApi.post.mockReset();
    assistantApi.get.mockReset();
    assistantApi.get.mockResolvedValue({ data: { items: [] } });
    localStorage.setItem('user', JSON.stringify({ id: USER_ID }));
    synchronizeBrowserAccount(String(USER_ID));
  });

  const uploadFixture = async (host, receipt, draftImpl, readDocumentMail) => {
    assistantApi.post.mockImplementation((url, body) => {
      if (url === sessions) return reservation();
      if (url === `${sessions}/file-1/complete`) return uploadResolution();
      return draftImpl(url, body);
    });
    renderPanel(readDocumentMail);
    host.emit(receipt);
    pickFile(receipt, CONTENT);
    trustedClick(saveButton());
    await flush();
    expect(screen.getByText(/поставлен в очередь на проверку/)).toBeTruthy();
    await screen.findByRole('button', { name: 'Подготовить письмо' });
  };

  const fillAndGetForm = () => {
    fireEvent.change(screen.getByLabelText('Кому', { exact: false }), { target: { value: '  boss@example.com  ' } });
    fireEvent.change(screen.getByLabelText('Тема', { exact: false }), { target: { value: '  Тема письма ' } });
    fireEvent.change(screen.getByLabelText('Текст письма', { exact: false }), { target: { value: ' Текст письма  ' } });
    return screen.getByTestId('saved-document-mail-form');
  };

  const openNamedMail = async () => {
    const suggestion = async () => ({ surname: 'иванов', subject: 'Приказ', body: 'Согласуйте приказ.' });
    await uploadFixture(installWebViewHost(), makeReceipt(), vi.fn(), suggestion);
    trustedClick(screen.getByRole('button', { name: 'Подготовить письмо' }));
    await flush();
    expect(assistantApi.get).toHaveBeenCalledWith('/mail/contacts', expect.objectContaining({ params: { q: 'иванов' } }));
  };

  const contact = { name: 'Иванов Артём', email: 'artem@example.com', source: 'exchange_gal' };

  it('allows a directory retry without overwriting edits or keeping a previous account’s address', async () => {
    assistantApi.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ data: { items: [contact] } });
    await openNamedMail();
    expect(screen.getByText(/Справочник недоступен/)).toBeVisible();
    fireEvent.change(screen.getByLabelText(/Тема/), { target: { value: 'Моя тема' } });
    trustedClick(screen.getByRole('button', { name: 'Повторить поиск' }));
    await flush();
    expect(screen.getByLabelText(/Кому/)).toHaveValue(contact.email);
    expect(screen.getByLabelText(/Тема/)).toHaveValue('Моя тема');
    expect(screen.getByText(/Получатель из справочника: Иванов Артём/)).toBeVisible();
    act(() => synchronizeBrowserAccount('other-user'));
    expect(screen.queryByDisplayValue(contact.email)).toBeNull();
    expect(screen.queryByText(/Иванов Артём/)).toBeNull();
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
  });

  it('requires a choice for namesakes and never submits a draft by choosing one', async () => {
    assistantApi.get.mockResolvedValue({ data: { items: [
      contact, { name: 'Павел Иванов', email: 'pavel@example.com', source: 'itinvent_users' },
      { ...contact, name: 'Павел Ивановский', email: 'other@example.com' },
    ] } });
    await openNamedMail();
    const to = screen.getByLabelText(/Кому/);
    expect(to).toHaveValue('');
    expect(screen.queryByText(/other@example/)).toBeNull();
    expect(screen.getByRole('button', { name: /Иванов Артём.*artem@example/ })).toBeEnabled();
    trustedClick(screen.getByRole('button', { name: /Павел Иванов.*pavel@example/ }));
    expect(to).toHaveValue('pavel@example.com');
    expect(to).toHaveFocus();
    expect(screen.getByLabelText(/Тема/)).toHaveValue('Приказ');
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
    fireEvent.change(to, { target: { value: 'manual@example.com' } });
    expect(screen.queryByText(/Павел Иванов/)).toBeNull();
  });

  it.each([
    [], [{ ...contact, source: 'unknown' }], [{ ...contact, name: 'Иванова Мария' }],
    [{ ...contact, name: 'Иванов \u202eАртём' }], [{ ...contact, email: 'bad address' }],
    [contact, { ...contact, source: 'unknown' }],
  ].map((items) => [items]))('does not silently choose a partial or unverifiable match: %j', async (items) => {
    assistantApi.get.mockResolvedValue({ data: { items } });
    await openNamedMail();
    expect(screen.getByLabelText(/Кому/)).toHaveValue('');
    expect(screen.getByLabelText(/Текст письма/)).toHaveValue('Согласуйте приказ.');
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
  });

  it.each(['typed', 'subject', 'closed', 'switched'])('ignores late contacts after the user %s', async (what) => {
    let finish;
    assistantApi.get.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await openNamedMail();
    const signal = assistantApi.get.mock.calls[0][1].signal;
    if (what === 'typed') {
      fireEvent.change(screen.getByLabelText(/Кому/), { target: { value: 'manual@example.com' } });
    } else if (what === 'subject') {
      fireEvent.change(screen.getByLabelText(/Тема/), { target: { value: 'Моя тема' } });
    } else if (what === 'closed') {
      fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    } else {
      act(() => synchronizeBrowserAccount('other-user'));
    }
    expect(signal.aborted).toBe(true);
    finish({ data: { items: [contact] } });
    await flush();
    expect(screen.queryByDisplayValue(contact.email)).toBeNull();
    if (what === 'typed') expect(screen.getByLabelText(/Кому/)).toHaveValue('manual@example.com');
    if (what === 'subject') expect(screen.getByLabelText(/Тема/)).toHaveValue('Моя тема');
  });

  it.each(['edited', 'closed', 'switched'])('discards a delayed suggestion when the form was %s', async (change) => {
    let finish;
    const lookup = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    await uploadFixture(installWebViewHost(), makeReceipt(), vi.fn(), lookup);
    trustedClick(screen.getByRole('button', { name: 'Подготовить письмо' }));
    await flush();
    expect(lookup).toHaveBeenCalledTimes(1);
    if (change === 'edited') {
      fireEvent.change(screen.getByLabelText(/Тема/), { target: { value: 'Моя тема' } });
    } else if (change === 'closed') {
      fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
      await waitFor(() => expect(screen.queryByTestId('saved-document-mail-form')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'Подготовить письмо' }));
    } else {
      act(() => synchronizeBrowserAccount('other-user'));
    }
    finish({ to: 'late@example.com', subject: 'Поздний ответ', body: 'Текст' });
    await flush();
    expect(screen.getByLabelText(/Кому/)).toHaveValue('');
    expect(screen.getByLabelText(/Тема/)).toHaveValue(change === 'edited' ? 'Моя тема' : '');
    expect(screen.getByLabelText(/Текст письма/)).toHaveValue('');
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
  });

  it('keeps the form open on 409, then creates exactly one card with exact typed values', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    const draftRequests = [];
    let draftAttempts = 0;
    await uploadFixture(host, receipt, (url, body) => {
      expect(url).toBe(DRAFT_URL);
      draftAttempts += 1;
      draftRequests.push(body);
      if (draftAttempts === 1) {
        return Promise.reject({ response: { status: 409, data: { detail: 'conflict' } } });
      }
      return Promise.resolve({
        data: { id: 'act-1', status: 'pending', conversation_id: 'conv 1', message_id: 'msg/1' },
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Подготовить письмо' }));
    await flush();
    // Dialog opening alone is pure local UI: no HTTP beyond the upload.
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Письмо с вложением')).toBeTruthy();
    expect(screen.getByText(/Вложение: report\.docx/)).toBeTruthy();

    const form = fillAndGetForm();
    await flush();
    // Typing never sends anything either.
    expect(assistantApi.post).toHaveBeenCalledTimes(2);

    // First explicit submit: the definite 409 keeps the form open and retryable.
    act(() => { Simulate.submit(form, { nativeEvent: { isTrusted: true } }); });
    await flush();
    expect(draftAttempts).toBe(1);
    expect(screen.getByText(/ещё не готов, изменён или недоступен/)).toBeTruthy();
    expect(screen.getByTestId('saved-document-mail-form')).toBeTruthy();

    assistantApi.get.mockResolvedValue({ data: { items: [{ message_id: 'msg/1', action_card: {
      id: 'act-1', status: 'pending', conversation_id: 'conv 1', message_id: 'msg/1', action_type: 'office.mail.send',
      preview: { title: 'Отправка письма', mail: { to: ['boss@example.com'], subject: 'Тема письма', body: 'Текст письма',
        saved_document: { file_name: 'report.docx', sha256: contentSha } } },
    } }] } });
    // Explicit new submit with a concurrent duplicate in the same tick: one request.
    act(() => {
      Simulate.submit(form, { nativeEvent: { isTrusted: true } });
      Simulate.submit(form, { nativeEvent: { isTrusted: true } });
    });
    await flush();
    expect(draftAttempts).toBe(2);
    expect(draftRequests[1]).toEqual({
      file_id: 'file-1',
      sha256: contentSha,
      to: 'boss@example.com',
      subject: 'Тема письма',
      body: 'Текст письма',
    });

    const review = await screen.findByTestId('chat-ai-action-card', {}, { timeout: 8000 });
    expect(review).toHaveTextContent('boss@example.com');
    expect(review).toHaveTextContent('Текст письма');
    expect(review).toHaveTextContent(contentSha.slice(0, 12));
    fireEvent.click(within(review).getByRole('button', { name: 'Подтвердить и отправить' }));
    expect(screen.queryByRole('button', { name: 'Подготовить письмо' })).toBeNull();

    // Creation and synthetic clicks must never confirm.
    expect(assistantApi.post.mock.calls.every(([url]) => !String(url).includes('confirm'))).toBe(true);
    expect(assistantApi.post).toHaveBeenCalledTimes(4);
  });

  it.each(['resolve', 'reject'])('discards the in-flight response when the account switches before resolution (%s)', async (outcome) => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    let resolveDraft;
    let rejectDraft;
    await uploadFixture(host, receipt, () => new Promise((resolve, reject) => { resolveDraft = resolve; rejectDraft = reject; }));

    fireEvent.click(screen.getByRole('button', { name: 'Подготовить письмо' }));
    await flush();
    const form = fillAndGetForm();
    act(() => {
      Simulate.submit(form, { nativeEvent: { isTrusted: true } });
      synchronizeBrowserAccount('other-user');
    });
    if (outcome === 'resolve') {
      resolveDraft?.({
        data: { id: 'act-1', status: 'pending', conversation_id: 'conv-1', message_id: 'msg-1' },
      });
    } else {
      rejectDraft(new Error('aborted'));
    }
    await flush();

    expect(screen.queryByText(/возможно, она уже создана/)).toBeNull();
    expect(screen.getByLabelText(/Кому/)).toHaveValue('');
    expect(screen.queryByTestId('chat-ai-action-card')).toBeNull();
    expect(assistantApi.get).not.toHaveBeenCalled();
  });
});

const CHAT_DRAFT_URL = '/chat/ai/actions/saved-document/chat-draft';

describe('SavedDocumentTransfer chat draft', () => {
  beforeAll(async () => {
    contentSha = await hexDigest(CONTENT);
  });

  beforeEach(() => {
    assistantApi.post.mockReset();
    assistantApi.get.mockReset();
    assistantApi.get.mockResolvedValue({
      data: {
        items: [
          { id: 'conv-aaaa1111bbbb', title: 'Дубль', kind: 'direct' },
          { id: 'conv-cccc2222dddd', title: 'Дубль', kind: 'group' },
          { id: 'conv-ai-hidden', title: 'Assistant', kind: 'ai' },
        ],
      },
    });
    localStorage.setItem('user', JSON.stringify({ id: USER_ID }));
  });

  const uploadFixture = async (host, receipt, draftImpl) => {
    assistantApi.post.mockImplementation((url, body) => {
      if (url === sessions) return reservation();
      if (url === `${sessions}/file-1/complete`) return uploadResolution();
      return draftImpl(url, body);
    });
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);
    trustedClick(saveButton());
    await flush();
    expect(screen.getByText(/поставлен в очередь на проверку/)).toBeTruthy();
    await screen.findByRole('button', { name: 'Подготовить письмо' });
  };

  it('sends the explicitly picked exact conversation id among duplicate titles', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    const draftRequests = [];
    await uploadFixture(host, receipt, (url, body) => {
      expect(url).toBe(CHAT_DRAFT_URL);
      draftRequests.push(body);
      return Promise.resolve({
        data: { id: 'act-c1', status: 'pending', conversation_id: 'agent-conv', message_id: 'surf-1' },
      });
    });

    // The lookup fires only after the chat dialog opens — never before.
    expect(assistantApi.get).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Подготовить сообщение' }));
    await flush();
    expect(assistantApi.get).toHaveBeenCalledWith('/chat/conversations', expect.objectContaining({
      params: expect.objectContaining({ limit: 30 }),
    }));
    // Opening and typing are pure UI plus the lookup: zero draft requests so far.
    expect(assistantApi.post).toHaveBeenCalledTimes(2);

    // Both duplicate titles render with their kind and a distinct id fragment; the
    // non direct/group conversation is filtered out.
    expect(screen.getByTestId('saved-document-chat-target-conv-aaaa1111bbbb')).toBeTruthy();
    expect(screen.getByTestId('saved-document-chat-target-conv-cccc2222dddd')).toBeTruthy();
    expect(screen.queryByTestId('saved-document-chat-target-conv-ai-hidden')).toBeNull();

    // Empty selection cannot send: the submit button stays disabled and a synthetic
    // form submit is rejected client-side before any request.
    const form = screen.getByTestId('saved-document-chat-form');
    act(() => { Simulate.submit(form, { nativeEvent: { isTrusted: true } }); });
    await flush();
    expect(assistantApi.post).toHaveBeenCalledTimes(2);

    // Pick the second duplicate explicitly, type the caption, submit once.
    fireEvent.click(screen.getByTestId('saved-document-chat-target-conv-cccc2222dddd'));
    fireEvent.change(screen.getByLabelText('Подпись', { exact: false }), { target: { value: '  Смотри документ ' } });
    await flush();
    const message = (sha256) => ({ data: { items: [{ message_id: 'surf-1', action_card: {
      id: 'act-c1', status: 'pending', conversation_id: 'agent-conv', message_id: 'surf-1', action_type: 'chat.message.send',
      preview: { title: 'Сообщение', target: { label: 'Склад' }, text_preview: 'Смотри документ',
        saved_document: { file_name: 'report.docx', sha256 } },
    } }] } });
    assistantApi.get.mockResolvedValueOnce(message('0'.repeat(64))).mockResolvedValue(message(contentSha));
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
    act(() => {
      Simulate.submit(form, { nativeEvent: { isTrusted: true } });
      Simulate.submit(form, { nativeEvent: { isTrusted: true } });
    });
    await flush();

    expect(draftRequests).toHaveLength(1);
    expect(draftRequests[0]).toEqual({
      file_id: 'file-1',
      sha256: contentSha,
      conversation_id: 'conv-cccc2222dddd',
      text: 'Смотри документ',
    });

    const retry = await screen.findByRole('button', { name: 'Повторить' });
    expect(screen.queryByTestId('chat-ai-action-card')).toBeNull();
    trustedClick(retry);
    const review = await screen.findByTestId('chat-ai-action-card', {}, { timeout: 8000 });
    expect(review).toHaveTextContent('Склад');
    expect(review).toHaveTextContent(contentSha.slice(0, 12));
    expect(review).toHaveTextContent('Смотри документ');
    expect(draftRequests).toHaveLength(1);
    expect(assistantApi.post.mock.calls.every(([url]) => !String(url).includes('confirm'))).toBe(true);
    expect(assistantApi.post.mock.calls.every(([url]) => !String(url).includes('/messages'))).toBe(true);
  });

  it('drops a stale selection when the search changes or the dialog closes', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    await uploadFixture(host, receipt, () => Promise.resolve({
      data: { id: 'act-c2', status: 'pending', conversation_id: 'agent-conv', message_id: 'surf-2' },
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Подготовить сообщение' }));
    await flush();
    fireEvent.click(screen.getByTestId('saved-document-chat-target-conv-aaaa1111bbbb'));
    expect(screen.getByText(/Куда: Дубль/)).toBeTruthy();

    // Searching again invalidates the previous pick.
    fireEvent.change(screen.getByLabelText('Поиск чата', { exact: false }), { target: { value: 'другой' } });
    await flush();
    expect(screen.queryByText(/Куда: Дубль/)).toBeNull();

    // Close/reopen starts clean: no selection, no stale results.
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    // The MUI close transition aria-hides the background until the dialog unmounts.
    await waitFor(() => expect(screen.queryByTestId('saved-document-chat-form')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Подготовить сообщение' }));
    await flush();
    expect(screen.queryByText(/Куда:/)).toBeNull();
  });

  it('keeps a healthy lookup alive across a no-change account event', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    await uploadFixture(host, receipt, () => Promise.resolve({
      data: { id: 'act-c3', status: 'pending', conversation_id: 'agent-conv', message_id: 'surf-3' },
    }));

    synchronizeBrowserAccount(String(USER_ID));
    fireEvent.click(screen.getByRole('button', { name: 'Подготовить сообщение' }));
    await flush();
    expect(screen.getByTestId('saved-document-chat-target-conv-aaaa1111bbbb')).toBeTruthy();

    // A no-op same-account synchronize still dispatches the browser account event:
    // it must neither abort the lookup nor leave the loading state stuck.
    act(() => {
      synchronizeBrowserAccount(String(USER_ID));
    });
    await flush();
    expect(screen.getByTestId('saved-document-chat-target-conv-aaaa1111bbbb')).toBeTruthy();
    expect(screen.queryByText('Загружаю чаты…')).toBeNull();
  });

  it('distinguishes lookup failure from no matches and retries explicitly', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    await uploadFixture(host, receipt, () => Promise.resolve({
      data: { id: 'act-c4', status: 'pending', conversation_id: 'agent-conv', message_id: 'surf-4' },
    }));

    assistantApi.get.mockReset();
    assistantApi.get
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue({
        data: { items: [{ id: 'conv-aaaa1111bbbb', title: 'Проект', kind: 'direct' }] },
      });
    fireEvent.click(screen.getByRole('button', { name: 'Подготовить сообщение' }));
    await flush();

    // A failed lookup is not the empty state: explicit failure copy, no «no matches».
    expect(screen.getByText('Не удалось загрузить чаты.')).toBeTruthy();
    expect(screen.queryByText('Чаты не найдены.')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await flush();
    expect(assistantApi.get).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('saved-document-chat-target-conv-aaaa1111bbbb')).toBeTruthy();
    expect(screen.queryByText('Не удалось загрузить чаты.')).toBeNull();
  });
});
describe('SavedDocumentTransfer saved PDF', () => {
  const clicks = [];
  let anchor;
  beforeAll(async () => {
    contentSha = await hexDigest(CONTENT);
  });
  beforeEach(() => {
    clicks.length = 0;
    assistantApi.post.mockReset();
    assistantApi.post.mockImplementation(async (url) => (url === sessions ? reservation() : uploadResolution()));
    assistantApi.get.mockReset();
    assistantApi.get.mockResolvedValue({ data: { items: [] } });
    localStorage.setItem('user', JSON.stringify({ id: USER_ID }));
    synchronizeBrowserAccount(String(USER_ID));
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:pdf-mock');
      static revokeObjectURL = vi.fn();
    });
    anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
      clicks.push({ download: this.download, href: this.href });
    });
  });
  afterEach(() => {
    anchor.mockRestore();
    vi.unstubAllGlobals();
  });
  const pdfBlob = (type = 'application/pdf') => new Blob(['%PDF-1.4 fixture bytes'], { type });
  const pdfGet = (impl) => {
    assistantApi.get.mockImplementation((url) => (url.includes('/saved-pdf') ? impl(url) : Promise.resolve({ data: { items: [] } })));
  };
  const pdfCalls = () => assistantApi.get.mock.calls.filter(([url]) => url.includes('/saved-pdf'));
  const uploadAndOpen = async (host, receipt) => {
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT);
    trustedClick(saveButton());
    await flush();
    return screen.findByRole('button', { name: /Скачать PDF/ });
  };
  it('downloads the pinned PDF only on a trusted click, exactly once while pending', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    pdfGet(() => Promise.resolve({ data: pdfBlob() }));
    const button = await uploadAndOpen(host, receipt);
    expect(button).toBeTruthy();
    fireEvent.click(button);
    await flush();
    expect(pdfCalls()).toEqual([]);
    trustedClick(button);
    trustedClick(button);
    await flush();
    expect(pdfCalls().length).toBe(1);
    const [url, options] = pdfCalls()[0];
    expect(url).toBe('/my-files/file-1/office/saved-pdf');
    expect(options.headers['X-Document-SHA256']).toBe(contentSha);
    expect(options.responseType).toBe('blob');
    expect(clicks).toEqual([{ download: 'report.pdf', href: 'blob:pdf-mock' }]);
  });
  it.each(['notes.txt', 'scan.pdf'])('offers no PDF download for a %s receipt', async (fileName) => {
    const host = installWebViewHost();
    const receipt = makeReceipt({ fileName });
    assistantApi.post.mockImplementation(async (url) => (url === sessions ? reservation() : Promise.resolve({
      data: { id: 'file-1', original_file_name: fileName, original_size_bytes: CONTENT.length, retention_days: 7 },
    })));
    renderPanel();
    host.emit(receipt);
    pickFile(receipt, CONTENT, fileName);
    trustedClick(saveButton());
    await flush();
    expect(await screen.findByRole('button', { name: 'Подготовить письмо' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Скачать PDF/ })).toBeNull();
    expect(pdfCalls()).toEqual([]);
  });
  it('never downloads a late response after the account changed', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    let release;
    pdfGet(() => new Promise((resolve) => { release = resolve; }));
    const button = await uploadAndOpen(host, receipt);
    trustedClick(button);
    await flush();
    expect(pdfCalls().length).toBe(1);
    act(() => {
      synchronizeBrowserAccount('other-user');
    });
    act(() => release({ data: pdfBlob() }));
    await flush();
    expect(clicks).toEqual([]);
  });
  it('never downloads a late response after the row was hidden', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    let release;
    pdfGet(() => new Promise((resolve) => { release = resolve; }));
    const switchTo = renderSession(receipt.sessionId);
    host.emit(receipt);
    pickFile(receipt, CONTENT);
    trustedClick(saveButton());
    await flush();
    const button = await screen.findByRole('button', { name: /Скачать PDF/ });
    trustedClick(button);
    await flush();
    expect(pdfCalls().length).toBe(1);
    switchTo(null);
    act(() => release({ data: pdfBlob() }));
    await flush();
    expect(clicks).toEqual([]);
  });
  it('shows the changed-document copy on 409 and downloads nothing', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    pdfGet(() => Promise.reject({ response: { status: 409 } }));
    const button = await uploadAndOpen(host, receipt);
    trustedClick(button);
    await flush();
    expect(screen.getByText(/Документ изменился/)).toBeTruthy();
    expect(screen.queryByText(/поставлен в очередь на проверку/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Скачать PDF/ })).toBeNull();
    expect(clicks).toEqual([]);
  });
  it('shows the unavailable copy on 503 and downloads nothing', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    pdfGet(() => Promise.reject({ response: { status: 503 } }));
    const button = await uploadAndOpen(host, receipt);
    trustedClick(button);
    await flush();
    expect(screen.getByText(/Экспорт PDF сейчас недоступен/)).toBeTruthy();
    expect(clicks).toEqual([]);
  });
  it('rejects a non-PDF payload and downloads nothing', async () => {
    const host = installWebViewHost();
    const receipt = makeReceipt();
    pdfGet(() => Promise.resolve({ data: pdfBlob('text/plain') }));
    const button = await uploadAndOpen(host, receipt);
    trustedClick(button);
    await flush();
    expect(clicks).toEqual([]);
    expect(screen.getByText(/Не удалось получить PDF/)).toBeTruthy();
  });
});
