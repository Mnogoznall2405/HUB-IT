import { act, render, screen, waitFor } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

import SharedDocuments from './SharedDocuments';
import { synchronizeBrowserAccount } from '../../lib/browserAccountSession';

// jsdom lacks WebCrypto; the portal only ever runs where crypto.subtle exists.
if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
}

const assistantApi = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('../../api/http', () => ({ apiClient: assistantApi, default: assistantApi }));

const myFilesApiMock = vi.hoisted(() => ({ uploadFile: vi.fn() }));
vi.mock('../../api/myFiles', () => ({ myFilesAPI: myFilesApiMock }));

// The mail draft dialog is a heavyweight lazy tree; the contract under test here is
// strictly that it is mounted with the exact verified pin, never its internals.
vi.mock('./SavedDocumentMailDraft', () => ({
  default: (props) => <div data-testid={`${props.channel}-draft-stub`} data-file-id={props.fileId} data-sha256={props.sha256} />,
}));

const USER_ID = 7;
const SESSION_ID = `ses_${'d'.repeat(26)}`;
const CONTENT = new Uint8Array([104, 101, 108, 108, 111]);

const trustedClick = (element) => {
  act(() => {
    Simulate.click(element, { nativeEvent: { isTrusted: true } });
  });
};

const flush = async () => {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
    }
  });
};

const hexDigest = async (bytes) => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.slice().buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

const historyRows = (sha256, fileName = 'report.pdf', size = CONTENT.length) => ([
  { type: 'idle', outcome: 'succeeded' },
  {
    type: 'assistant',
    id: 'msg_doc1',
    content: [{
      type: 'tool',
      id: 'tool-1',
      executed: false,
      name: 'docs_create_pdf',
      state: {
        status: 'completed',
        content: [{
          type: 'text',
          text: JSON.stringify({
            valid: true,
            reopenedOk: true,
            path: `output/${fileName}`,
            sizeBytes: size,
            sha256,
            download: { type: 'file', name: fileName },
          }),
        }],
      },
    }],
  },
]);

const createController = (overrides = {}) => ({
  listSharedDocuments: vi.fn(async () => []),
  readSharedDocument: vi.fn(async () => CONTENT.slice()),
  ...overrides,
});

const renderSurface = (controller) => render(
  <SharedDocuments getController={() => controller} sessionId={SESSION_ID} userId={USER_ID} />,
);

const openDialog = async () => {
  trustedClick(screen.getByRole('button', { name: 'Документы диалога' }));
  await flush();
};

describe('SharedDocuments', () => {
  let contentSha;

  beforeAll(async () => {
    contentSha = await hexDigest(CONTENT);
  });

  beforeEach(() => {
    localStorage.setItem('user', JSON.stringify({ id: USER_ID }));
    synchronizeBrowserAccount(String(USER_ID));
    myFilesApiMock.uploadFile.mockReset().mockImplementation(async ({ file, retentionDays }) => ({
      id: 'file-1',
      original_size_bytes: file.size,
      original_file_name: file.name,
      retention_days: retentionDays,
    }));
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:mock') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  });

  it('lists verified candidates with name, size and digest prefix only after a user click', async () => {
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
    });
    renderSurface(controller);
    expect(controller.listSharedDocuments).not.toHaveBeenCalled();
    await openDialog();
    expect(controller.listSharedDocuments).toHaveBeenCalledWith(SESSION_ID);
    expect(await screen.findByText('report.pdf')).toBeTruthy();
    expect(screen.getByText(new RegExp(contentSha.slice(0, 12)))).toBeTruthy();
    expect(screen.getByText(/5 Б/)).toBeTruthy();
  });

  it('an unverifiable history shows the empty state and never offers actions', async () => {
    const controller = createController({
      listSharedDocuments: vi.fn(async () => [
        { type: 'idle', outcome: 'succeeded' },
        { type: 'assistant', id: 'msg_doc1', error: true, content: [] },
      ]),
    });
    renderSurface(controller);
    await openDialog();
    expect(await screen.findByText(/В последних 32 событиях диалога нет проверенных документов/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Скачать' })).toBeNull();
  });

  it('downloads exact verified bytes through an anchored object URL', async () => {
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderSurface(controller);
    await openDialog();
    await screen.findByText('report.pdf');
    const download = screen.getByRole('button', { name: 'Скачать' });
    expect(download.href).toBeUndefined();
    trustedClick(download);
    await flush();
    expect(controller.readSharedDocument).toHaveBeenCalledTimes(1);
    const [doc] = controller.readSharedDocument.mock.calls[0];
    expect(doc).toMatchObject({
      sessionId: SESSION_ID, messageId: 'msg_doc1', toolId: 'tool-1', fileName: 'report.pdf',
    });
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();
  });

  it('a digest mismatch produces no download and no upload, only the mismatch notice', async () => {
    const tampered = new Uint8Array([104, 101, 108, 108, 112]);
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
      readSharedDocument: vi.fn(async () => tampered),
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderSurface(controller);
    await openDialog();
    await screen.findByText('report.pdf');
    trustedClick(screen.getByRole('button', { name: 'Скачать' }));
    await flush();
    expect(await screen.findByText(/не совпал с проверенным описанием/)).toBeTruthy();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    expect(myFilesApiMock.uploadFile).not.toHaveBeenCalled();
    clickSpy.mockRestore();
  });

  it('a malformed byte count (size mismatch) is denied the same way', async () => {
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
      readSharedDocument: vi.fn(async () => new Uint8Array([1, 2])),
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderSurface(controller);
    await openDialog();
    await screen.findByText('report.pdf');
    trustedClick(screen.getByRole('button', { name: 'Скачать' }));
    await flush();
    expect(await screen.findByText(/не совпал с проверенным описанием/)).toBeTruthy();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    clickSpy.mockRestore();
  });

  it('a failed retrieval never reaches the digest stage at all', async () => {
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
      readSharedDocument: vi.fn(async () => null),
    });
    renderSurface(controller);
    await openDialog();
    await screen.findByText('report.pdf');
    trustedClick(screen.getByRole('button', { name: 'Скачать' }));
    await flush();
    expect(await screen.findByText(/Не удалось получить файл/)).toBeTruthy();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('save stores the exact verified bytes once and only then offers the explicit draft', async () => {
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
    });
    renderSurface(controller);
    await openDialog();
    await screen.findByText('report.pdf');
    trustedClick(screen.getByRole('button', { name: 'Сохранить в Мои файлы на 7 дней' }));
    await flush();
    expect(myFilesApiMock.uploadFile).toHaveBeenCalledTimes(1);
    const call = myFilesApiMock.uploadFile.mock.calls[0][0];
    expect(call.file.name).toBe('report.pdf');
    expect(call.file.size).toBe(CONTENT.length);
    expect(call.retentionDays).toBe(7);
    const draft = await screen.findByTestId('mail-draft-stub');
    expect(draft.getAttribute('data-file-id')).toBe('file-1');
    expect(draft.getAttribute('data-sha256')).toBe(contentSha);
    // The same verified pin — exact file id and digest — feeds the chat share card.
    const chatDraft = await screen.findByTestId('chat-draft-stub');
    expect(chatDraft.getAttribute('data-file-id')).toBe('file-1');
    expect(chatDraft.getAttribute('data-sha256')).toBe(contentSha);
    // The save button is replaced: no duplicate write path remains for the row.
    expect(screen.queryByRole('button', { name: 'Сохранить в Мои файлы на 7 дней' })).toBeNull();
  });

  it('a synthetic click never triggers retrieval', async () => {
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
    });
    renderSurface(controller);
    await openDialog();
    await screen.findByText('report.pdf');
    const download = screen.getByRole('button', { name: 'Скачать' });
    // fireEvent.click carries no isTrusted truth — the action must stay inert.
    act(() => {
      Simulate.click(download, { nativeEvent: { isTrusted: false } });
    });
    await flush();
    expect(controller.readSharedDocument).not.toHaveBeenCalled();
  });

  it('readers are never invoked for an inert missing controller', async () => {
    render(<SharedDocuments getController={() => null} sessionId={SESSION_ID} userId={USER_ID} />);
    trustedClick(screen.getByRole('button', { name: 'Документы диалога' }));
    await flush();
    expect(screen.queryByText('report.pdf')).toBeNull();
  });

  it('an uncertain upload outcome disables saving for good and the warning survives close and reopen', async () => {
    myFilesApiMock.uploadFile.mockReset().mockRejectedValue(
      Object.assign(new Error('uncertain'), { code: 'ERR_UPLOAD_UNCERTAIN' }),
    );
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
    });
    renderSurface(controller);
    await openDialog();
    await screen.findByText('report.pdf');
    trustedClick(screen.getByRole('button', { name: 'Сохранить в Мои файлы на 7 дней' }));
    await flush();
    expect(await screen.findByText(/Не удалось подтвердить сохранение/)).toBeTruthy();

    // Close and reopen: the row is still visible, the warning persists and the save
    // button stays disabled — no automatic retry path exists.
    trustedClick(screen.getAllByRole('button', { name: 'Закрыть' }).at(-1));
    // The modal exit transition keeps the trigger aria-hidden for a moment.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Документы диалога' })).toBeTruthy());
    trustedClick(screen.getByRole('button', { name: 'Документы диалога' }));
    await flush();
    await screen.findByText('report.pdf');
    expect(screen.getByText(/Не удалось подтвердить сохранение/)).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Сохранить в Мои файлы на 7 дней' });
    expect(save.disabled).toBe(true);
    trustedClick(save);
    await flush();
    expect(myFilesApiMock.uploadFile).toHaveBeenCalledTimes(1);
    // The download path stays available for the same document.
    expect(screen.getByRole('button', { name: 'Скачать' }).disabled).toBe(false);
  });

  it('a changed user never reads or acts through the stale surface', async () => {
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
    });
    // The authenticated browser account is a different user than the surface owner.
    synchronizeBrowserAccount('99');
    localStorage.setItem('user', JSON.stringify({ id: 99 }));
    renderSurface(controller);
    trustedClick(screen.getByRole('button', { name: 'Документы диалога' }));
    await flush();
    expect(controller.listSharedDocuments).not.toHaveBeenCalled();
    expect(screen.queryByText('report.pdf')).toBeNull();
  });
  it('shows composer uploads in choose mode and never the false empty message', async () => {
    const controller = createController({ listSharedDocuments: vi.fn(async () => []) });
    const onChoose = vi.fn();
    const onChooseUpload = vi.fn();
    const uploads = [{
      key: 'input/abababababababababababababababab.pdf',
      fileName: 'Отчёт QA.pdf',
      size: 3,
      extension: 'pdf',
      mime: 'application/pdf',
      file: new File([new Uint8Array([65, 66, 67])], 'Отчёт QA.pdf', { type: 'application/pdf' }),
      inputId: 'msg_x',
      sessionId: SESSION_ID,
    }];
    render(
      <SharedDocuments getController={() => controller} sessionId={SESSION_ID} userId={USER_ID}
        onChoose={onChoose} uploads={uploads} onChooseUpload={onChooseUpload} />,
    );
    trustedClick(screen.getByRole('button', { name: 'Выбрать документ диалога' }));
    await flush();
    expect(screen.queryByText(/нет проверенных документов/)).toBeNull();
    expect(screen.getByText('Отчёт QA.pdf')).toBeTruthy();
    expect(screen.queryByText(/input\//)).toBeNull();
    const choose = await screen.findByRole('button', { name: 'Прикрепить к письму: Отчёт QA.pdf · 1' });
    trustedClick(choose);
    expect(onChooseUpload).toHaveBeenCalledTimes(1);
    expect(onChooseUpload.mock.calls[0][1].fileName).toBe('Отчёт QA.pdf');
    // The generated-document attach path never fires for an upload row.
    expect(onChoose).not.toHaveBeenCalled();
    await flush();
  });

});
