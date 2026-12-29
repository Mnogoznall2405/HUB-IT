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
  <SharedDocuments reuseAssistantCopy getController={() => controller} sessionId={SESSION_ID} userId={USER_ID} />,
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
    assistantApi.post.mockReset().mockResolvedValue({
      status: 200, data: { id: 'existing', original_file_name: 'report.pdf',
        original_size_bytes: CONTENT.length, sha256: contentSha, status: 'ready', retention_days: 30 },
    });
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

  it('shows only final versions and preserves independent and explicitly requested originals', async () => {
    const row = (n, name, input = {}) => {
      const file = historyRows(contentSha, name)[1];
      file.id = `msg_doc${n}`;
      const part = file.content[0];
      part.name = input.path ? 'docs_edit_xlsx' : 'docs_create_xlsx';
      part.state.input = input;
      return file;
    };
    const done = { type: 'idle', outcome: 'succeeded' };
    const controller = createController({
      listSharedDocuments: vi.fn(async () => [
        done, row(5, 'final.xlsx', { path: 'output/base1.xlsx', outputPath: 'output/final.xlsx' }),
        row(4, 'base1.xlsx'), row(3, 'separate.xlsx'), { type: 'user', text: 'Создай отчёт' },
        done, row(2, 'new.xlsx', { path: 'output/old.xlsx', outputPath: 'output/new.xlsx' }),
        row(1, 'old.xlsx'), { type: 'user', text: 'Верни old.xlsx и new.xlsx' },
        done, row(0, 'separate.xlsx'),
      ]),
    });
    renderSurface(controller);
    await openDialog();
    expect(await screen.findByText('final.xlsx')).toBeTruthy();
    expect(screen.queryByText('base1.xlsx')).toBeNull();
    expect(screen.getAllByText('separate.xlsx')).toHaveLength(1);
    expect(screen.getByText('old.xlsx')).toBeTruthy();
    expect(screen.getByText('new.xlsx')).toBeTruthy();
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

  it('offers the committed Excel copy after many edits and skips pending or oversized reports', async () => {
    const edited = (file, committed, count, id) => {
      const row = historyRows(contentSha, file)[1];
      const part = row.content[0];
      part.name = 'docs_edit_xlsx';
      part.id = id;
      const block = part.state.content[0];
      block.text = JSON.stringify({
        valid: true, committed, artifact: JSON.parse(block.text),
        report: { changes: Array.from({ length: count }, (_, index) => ({
          operation: 'setCell', target: { sheetId: 1, address: 'B' + (index + 1) },
          description: 'Changed one value while preserving the original worksheet.',
        })) },
      });
      return part;
    };
    const controller = createController({
      listSharedDocuments: vi.fn(async () => [
        { type: 'idle', outcome: 'succeeded' },
        { type: 'assistant', id: 'msg_edited', content: [
          edited('schedule.xlsx', true, 72, 'tool-1'),
          edited('pending.xlsx', false, 72, 'tool-2'),
          edited('large.xlsx', true, 1000, 'tool-3'),
        ] },
      ]),
    });
    renderSurface(controller);
    await openDialog();
    expect(await screen.findByText('schedule.xlsx')).toBeTruthy();
    expect(screen.queryByText('pending.xlsx')).toBeNull();
    expect(screen.queryByText('large.xlsx')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Скачать' })).toHaveLength(1);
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

  it('keeps the normal save route when shared actions are unavailable', async () => {
    const controller = createController({ listSharedDocuments: vi.fn(async () => historyRows(contentSha)) });
    render(<SharedDocuments getController={() => controller} sessionId={SESSION_ID} userId={USER_ID} />);
    await openDialog();
    trustedClick(await screen.findByRole('button', { name: 'Сохранить в «Мои файлы»' }));
    expect((await screen.findByTestId('mail-draft-stub')).getAttribute('data-file-id')).toBe('file-1');
    expect(assistantApi.post).not.toHaveBeenCalled();
    expect(myFilesApiMock.uploadFile).toHaveBeenCalledTimes(1);
  });

  it('reuses an existing file without uploading its bytes or resetting its retention', async () => {
    renderSurface(createController({ listSharedDocuments: vi.fn(async () => historyRows(contentSha)) }));
    await openDialog();
    trustedClick(await screen.findByRole('button', { name: 'Сохранить в «Мои файлы»' }));
    expect((await screen.findByTestId('mail-draft-stub')).getAttribute('data-file-id')).toBe('existing');
    expect(assistantApi.post).toHaveBeenCalledTimes(1);
    expect(assistantApi.post).toHaveBeenCalledWith('/my-files/assistant-copy', null, expect.objectContaining({
      params: { probe_only: true, file_size: CONTENT.length, retention_days: 7 },
      headers: expect.objectContaining({ 'X-File-Name': 'report.pdf', 'X-Content-SHA256': contentSha }),
    }));
    expect(myFilesApiMock.uploadFile).not.toHaveBeenCalled();
  });

  it.each([{ sha256: 'a'.repeat(64) }, { status: 'infected' }, { original_file_name: 'else.pdf' }])(
    'does not offer a draft after a mismatched saved copy %o', async (override) => {
      assistantApi.post.mockResolvedValueOnce({ status: 200, data: { id: 'existing', original_file_name: 'report.pdf',
        original_size_bytes: CONTENT.length, sha256: contentSha, status: 'ready', retention_days: 30, ...override } });
      renderSurface(createController({ listSharedDocuments: vi.fn(async () => historyRows(contentSha)) }));
      await openDialog();
      trustedClick(await screen.findByRole('button', { name: 'Сохранить в «Мои файлы»' }));
      expect(await screen.findByText(/Не удалось подтвердить сохранение/)).toBeTruthy();
      expect(screen.queryByTestId('mail-draft-stub')).toBeNull();
      expect(myFilesApiMock.uploadFile).not.toHaveBeenCalled();
    });

  it('rechecks after reservation contention without writing a second copy', async () => {
    assistantApi.post.mockRejectedValueOnce({ response: { status: 409 } });
    renderSurface(createController({ listSharedDocuments: vi.fn(async () => historyRows(contentSha)) }));
    await openDialog();
    trustedClick(await screen.findByRole('button', { name: 'Сохранить в «Мои файлы»' }));
    expect((await screen.findByTestId('mail-draft-stub')).getAttribute('data-file-id')).toBe('existing');
    expect(assistantApi.post.mock.calls.map(([, body]) => body)).toEqual([null, null]);
  });

  it('save stores the exact verified bytes once and only then offers the explicit draft', async () => {
    assistantApi.post.mockResolvedValueOnce({ status: 204 }).mockResolvedValueOnce({
      status: 200, data: { id: 'file-1', original_file_name: 'report.pdf',
        original_size_bytes: CONTENT.length, sha256: contentSha, status: 'queued', retention_days: 7 },
    });
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
    });
    renderSurface(controller);
    await openDialog();
    await screen.findByText('report.pdf');
    trustedClick(screen.getByRole('button', { name: 'Сохранить в «Мои файлы»' }));
    await flush();
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
    const [url, bytes, config] = assistantApi.post.mock.calls[1];
    expect(url).toBe('/my-files/assistant-copy');
    expect([...bytes]).toEqual([...CONTENT]);
    expect(config.params).toEqual({ file_size: CONTENT.length, retention_days: 7 });
    const draft = await screen.findByTestId('mail-draft-stub');
    expect(draft.getAttribute('data-file-id')).toBe('file-1');
    expect(draft.getAttribute('data-sha256')).toBe(contentSha);
    // The same verified pin — exact file id and digest — feeds the chat share card.
    const chatDraft = await screen.findByTestId('chat-draft-stub');
    expect(chatDraft.getAttribute('data-file-id')).toBe('file-1');
    expect(chatDraft.getAttribute('data-sha256')).toBe(contentSha);
    // The save button is replaced: no duplicate write path remains for the row.
    expect(screen.queryByRole('button', { name: 'Сохранить в «Мои файлы»' })).toBeNull();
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
    assistantApi.post.mockResolvedValueOnce({ status: 204 }).mockRejectedValueOnce(
      Object.assign(new Error('uncertain'), { code: 'ERR_UPLOAD_UNCERTAIN' }),
    );
    const controller = createController({
      listSharedDocuments: vi.fn(async () => historyRows(contentSha)),
    });
    renderSurface(controller);
    await openDialog();
    await screen.findByText('report.pdf');
    trustedClick(screen.getByRole('button', { name: 'Сохранить в «Мои файлы»' }));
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
    const save = screen.getByRole('button', { name: 'Сохранить в «Мои файлы»' });
    expect(save.disabled).toBe(true);
    trustedClick(save);
    await flush();
    expect(assistantApi.post).toHaveBeenCalledTimes(2);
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
