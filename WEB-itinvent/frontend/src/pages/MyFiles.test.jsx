import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockListFiles,
  mockListFolders,
  mockCreateFolder,
  mockUpdateFolder,
  mockDeleteFolder,
  mockUpdateFile,
  mockGetQuota,
  mockUploadFile,
  mockDownloadFile,
  mockCreateDownloadGrant,
  mockBuildDownloadGrantUrl,
  mockTriggerNativeDownload,
  mockGetPreviewMeta,
  mockDownloadPreviewContent,
  mockDownloadPreviewSource,
  mockCreateShare,
  mockRevokeShare,
  mockDeleteFile,
  mockBuildPublicUrl,
  mockListTrash,
  mockRestoreFile,
  mockRestoreFolder,
  mockPurgeFile,
  mockPurgeFolder,
  mockEmptyTrash,
  mockNotifySuccess,
  mockNotifyWarning,
  mockNotifyApiError,
  mockCollectDataTransferFiles,
  mockListLibraries,
  mockCopyFile,
  mockMoveFileToLibrary,
  mockUpdateRetention,
  mockCreateSelectionShare,
  mockRevokeSelectionShare,
  mockOfficeStatus,
  mockCreateBlank,
  mockAuthUser,
} = vi.hoisted(() => ({
  mockAuthUser: { current: { id: 7, username: 'files-test' } },
  mockListFiles: vi.fn(),
  mockListFolders: vi.fn(),
  mockCreateFolder: vi.fn(),
  mockUpdateFolder: vi.fn(),
  mockDeleteFolder: vi.fn(),
  mockUpdateFile: vi.fn(),
  mockGetQuota: vi.fn(),
  mockUploadFile: vi.fn(),
  mockDownloadFile: vi.fn(),
  mockCreateDownloadGrant: vi.fn(),
  mockBuildDownloadGrantUrl: vi.fn(),
  mockTriggerNativeDownload: vi.fn(),
  mockGetPreviewMeta: vi.fn(),
  mockDownloadPreviewContent: vi.fn(),
  mockDownloadPreviewSource: vi.fn(),
  mockCreateShare: vi.fn(),
  mockRevokeShare: vi.fn(),
  mockDeleteFile: vi.fn(),
  mockBuildPublicUrl: vi.fn(),
  mockListTrash: vi.fn(),
  mockRestoreFile: vi.fn(),
  mockRestoreFolder: vi.fn(),
  mockPurgeFile: vi.fn(),
  mockPurgeFolder: vi.fn(),
  mockEmptyTrash: vi.fn(),
  mockNotifySuccess: vi.fn(),
  mockNotifyWarning: vi.fn(),
  mockNotifyApiError: vi.fn(),
  mockCollectDataTransferFiles: vi.fn(),
  mockListLibraries: vi.fn(),
  mockCopyFile: vi.fn(),
  mockMoveFileToLibrary: vi.fn(),
  mockUpdateRetention: vi.fn(),
  mockCreateSelectionShare: vi.fn(),
  mockRevokeSelectionShare: vi.fn(),
  mockOfficeStatus: vi.fn(),
  mockCreateBlank: vi.fn(),
}));

vi.mock('../lib/myFilesFolderZip', async () => {
  const actual = await vi.importActual('../lib/myFilesFolderZip');
  return {
    ...actual,
    collectDataTransferFiles: mockCollectDataTransferFiles,
  };
});

vi.mock('../api/myFiles', () => ({
  // Mirrors RETENTION_OPTIONS in the real module, «Навсегда» (0) included.
  myFilesRetentionOptions: [1, 3, 7, 10, 30, 0],
  MY_FILES_MAX_UPLOAD_BYTES: 400 * 1024 * 1024 * 1024,
  formatMyFilesRetentionLabel: (days) => (Number(days) === 0 ? 'Навсегда' : `${days} дн.`),
  myFilesAPI: {
    listFiles: mockListFiles,
    listFolders: mockListFolders,
    createFolder: mockCreateFolder,
    updateFolder: mockUpdateFolder,
    deleteFolder: mockDeleteFolder,
    updateFile: mockUpdateFile,
    getQuota: mockGetQuota,
    uploadFile: mockUploadFile,
    downloadFile: mockDownloadFile,
    createDownloadGrant: mockCreateDownloadGrant,
    buildDownloadGrantUrl: mockBuildDownloadGrantUrl,
    triggerNativeDownload: mockTriggerNativeDownload,
    getPreviewMeta: mockGetPreviewMeta,
    downloadPreviewContent: mockDownloadPreviewContent,
    downloadPreviewSource: mockDownloadPreviewSource,
    createShare: mockCreateShare,
    revokeShare: mockRevokeShare,
    deleteFile: mockDeleteFile,
    buildPublicUrl: mockBuildPublicUrl,
    listTrash: mockListTrash,
    restoreFile: mockRestoreFile,
    restoreFolder: mockRestoreFolder,
    purgeFile: mockPurgeFile,
    purgeFolder: mockPurgeFolder,
    emptyTrash: mockEmptyTrash,
    copyFile: mockCopyFile,
    moveFileToLibrary: mockMoveFileToLibrary,
    updateRetention: mockUpdateRetention,
    createSelectionShare: mockCreateSelectionShare,
    revokeSelectionShare: mockRevokeSelectionShare,
    buildPublicFolderUrl: (token) => `https://hub.example/shared-folders/${token}`,
  },
}));

vi.mock('../api/myFilesLibraries', () => ({
  myFilesLibrariesAPI: {
    list: mockListLibraries,
  },
}));

vi.mock('../components/myFiles/MyFilesLibraryDialog', () => ({
  default: ({ open, library }) => (open ? <div data-testid="library-dialog">{library ? library.name : 'новая'}</div> : null),
}));

vi.mock('../api/myFilesOffice', () => ({
  myFilesOfficeAPI: {
    getStatus: mockOfficeStatus,
    createBlank: mockCreateBlank,
  },
}));

vi.mock('../components/myFiles/MyFilesOfficeEditorDialog', () => ({
  default: ({ open, file }) => (open ? <div data-testid="office-editor">{file?.original_file_name}</div> : null),
}));

vi.mock('../contexts/NotificationContext', () => ({
  useNotification: () => ({
    notifySuccess: mockNotifySuccess,
    notifyWarning: mockNotifyWarning,
    notifyApiError: mockNotifyApiError,
  }),
}));

vi.mock('../components/layout/MainLayout', () => ({
  default: ({ children }) => <div data-testid="main-layout">{children}</div>,
}));

vi.mock('../components/layout/PageShell', () => ({
  default: ({ children }) => <div data-testid="page-shell">{children}</div>,
}));

vi.mock('../components/documentPreview/DocumentPreviewDialog', () => ({
  default: ({ open, title, kind, onClose }) => (
    open ? <div data-testid="document-preview-dialog">{title}:{kind}<button onClick={onClose}>Close preview</button></div> : null
  ),
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: mockAuthUser.current,
    hasPermission: () => true,
  }),
}));

const theme = createTheme();

const readyFile = {
  id: 'file-1',
  original_file_name: 'report.txt',
  download_file_name: 'report.txt',
  mime_type: 'text/plain',
  download_mime_type: 'text/plain',
  original_size_bytes: 1200,
  stored_size_bytes: 900,
  saved_size_bytes: 300,
  retention_days: 10,
  status: 'ready',
  storage_mode: 'stored',
  error_text: '',
  is_shared: false,
  created_at: '2026-06-03T09:00:00+00:00',
  updated_at: '2026-06-03T09:00:00+00:00',
  expires_at: '2026-06-13T09:00:00+00:00',
};

function renderPage(entry = '/') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ThemeProvider theme={theme}>
        <MyFiles />
      </ThemeProvider>
    </MemoryRouter>,
  );
}

import MyFiles from './MyFiles';

describe('MyFiles page', () => {
  it('does not start another polling request while the previous one is pending', async () => {
    const timeoutSpy = vi.spyOn(window, 'setTimeout');
    try {
      mockListFiles.mockResolvedValue({ items: [{ ...readyFile, status: 'processing' }] });
      renderPage();
      await screen.findByText('report.txt');
      await waitFor(() => expect(timeoutSpy.mock.calls.some((call) => call[1] === 4000)).toBe(true));
      const poll = timeoutSpy.mock.calls.find((call) => call[1] === 4000)[0];
      let finish;
      mockListFiles.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      act(() => { poll(); poll(); });
      expect(mockListFiles).toHaveBeenCalledTimes(2);
      await act(async () => finish({ items: [readyFile] }));
    } finally {
      timeoutSpy.mockRestore();
    }
  });
  it('does not reopen a closed preview after its download finishes', async () => {
    let resolveDownload;
    mockDownloadPreviewContent.mockImplementationOnce(() => new Promise((resolve) => { resolveDownload = resolve; }));
    mockListFiles.mockResolvedValue({ items: [{ ...readyFile, id: 'pdf-1', download_file_name: 'report.pdf',
      mime_type: 'application/pdf', download_mime_type: 'application/pdf', preview_kind: 'pdf', preview_available: true, preview_status: 'ready' }] });
    renderPage();
    fireEvent.click(await screen.findByTestId('my-files-preview-pdf-1'));
    await waitFor(() => expect(resolveDownload).toBeTypeOf('function'));
    fireEvent.click(screen.getByText('Close preview'));
    await act(async () => resolveDownload({ data: new Blob(['pdf'], { type: 'application/pdf' }), headers: {} }));
    expect(screen.queryByTestId('document-preview-dialog')).not.toBeInTheDocument();
  });
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('user', JSON.stringify({ id: 7, username: 'files-test' }));
    mockAuthUser.current = { id: 7, username: 'files-test' };
    mockListFiles.mockReset();
    mockGetQuota.mockReset();
    mockUploadFile.mockReset();
    mockDownloadFile.mockReset();
    mockCreateDownloadGrant.mockReset();
    mockBuildDownloadGrantUrl.mockReset();
    mockTriggerNativeDownload.mockReset();
    mockGetPreviewMeta.mockReset();
    mockDownloadPreviewContent.mockReset();
    mockDownloadPreviewSource.mockReset();
    mockCreateShare.mockReset();
    mockRevokeShare.mockReset();
    mockDeleteFile.mockReset();
    mockBuildPublicUrl.mockReset();
    mockNotifySuccess.mockReset();
    mockNotifyWarning.mockReset();
    mockNotifyApiError.mockReset();
    mockCollectDataTransferFiles.mockReset();
    mockListFolders.mockReset();
    mockCreateFolder.mockReset();
    mockUpdateFolder.mockReset();
    mockDeleteFolder.mockReset();
    mockUpdateFile.mockReset();
    mockListTrash.mockReset();
    mockRestoreFile.mockReset();
    mockRestoreFolder.mockReset();
    mockPurgeFile.mockReset();
    mockPurgeFolder.mockReset();
    mockEmptyTrash.mockReset();
    mockListLibraries.mockReset();
    mockCopyFile.mockReset();
    mockUpdateRetention.mockReset();
    mockUpdateRetention.mockResolvedValue({ updated: 1, errors: [] });
    mockCreateBlank.mockReset();
    mockOfficeStatus.mockReset();
    mockOfficeStatus.mockResolvedValue({ enabled: false, editable_extensions: [] });
    mockListLibraries.mockResolvedValue({ items: [], can_manage: false });
    mockListTrash.mockResolvedValue({ items: [], folders: [] });
    mockListFiles.mockResolvedValue({ items: [] });
    mockListFolders.mockResolvedValue({ items: [] });
    mockGetQuota.mockResolvedValue({ used_bytes: 0, limit_bytes: 5 * 1024 * 1024 * 1024, remaining_bytes: 5 * 1024 * 1024 * 1024 });
    mockUploadFile.mockResolvedValue({ id: 'queued-file', status: 'queued' });
    mockCollectDataTransferFiles.mockImplementation(async (dataTransfer) => ({
      files: Array.from(dataTransfer?.files || []),
      asFolder: false,
    }));
    mockCreateDownloadGrant.mockResolvedValue({
      download_path: '/my-files/download-grant/test-token',
      expires_in_seconds: 120,
    });
    mockBuildDownloadGrantUrl.mockReturnValue('http://localhost/api/v1/my-files/download-grant/test-token');
    mockTriggerNativeDownload.mockReturnValue(true);
    mockGetPreviewMeta.mockResolvedValue({
      preview_kind: 'pdf',
      source_kind: '',
      source_filename: 'report.pdf',
      pdf_filename: 'report.pdf',
      page_count: 1,
      sheets: [],
      preview_url: '/api/v1/my-files/file-1/preview/content',
    });
    mockDownloadPreviewContent.mockResolvedValue({
      data: new Blob(['pdf'], { type: 'application/pdf' }),
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="report.pdf"',
      },
    });
    mockDownloadPreviewSource.mockResolvedValue({
      data: new Blob(['source'], { type: 'application/octet-stream' }),
      headers: {},
    });
    mockCreateShare.mockResolvedValue({ token: 'public-token', expires_at: readyFile.expires_at });
    mockBuildPublicUrl.mockReturnValue('http://localhost/shared-files/public-token');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:my-file-preview'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it('allows a file larger than the former one-gigabyte limit', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'Мой диск' });

    const file = new File(['small-test-payload'], 'archive.bin', { type: 'application/octet-stream' });
    Object.defineProperty(file, 'size', { configurable: true, value: (1024 ** 3) + 1 });
    fireEvent.change(screen.getByTestId('my-files-input'), { target: { files: [file] } });

    const dialog = await screen.findByRole('dialog');
    // Mandatory choice: nothing uploads until a retention is picked explicitly.
    expect(within(dialog).getByTestId('my-files-upload-submit')).toBeDisabled();
    fireEvent.click(within(dialog).getByTestId('my-files-retention-option-1'));
    fireEvent.click(within(dialog).getByTestId('my-files-upload-submit'));

    await waitFor(() => expect(mockUploadFile).toHaveBeenCalledWith(expect.objectContaining({ file })));
    expect(mockNotifyWarning).not.toHaveBeenCalledWith(expect.stringContaining('1 ГБ'), expect.anything());
  });

  it('keeps both batches selected and uploads them together', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'Мой диск' });
    const input = screen.getByTestId('my-files-input');
    const files = ['a.txt', 'b.txt', 'c.txt'].map((name) => new File([name], name, { type: 'text/plain' }));
    fireEvent.change(input, { target: { files: files.slice(0, 2) } });
    const dialog = await screen.findByRole('dialog');
    const picker = vi.spyOn(input, 'click');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить файлы' }));
    expect(picker).toHaveBeenCalledOnce();
    fireEvent.change(input, { target: { files: files.slice(2) } });
    fireEvent.click(within(dialog).getByTestId('my-files-retention-option-7'));
    fireEvent.click(within(dialog).getByTestId('my-files-upload-submit'));
    await waitFor(() => expect(mockUploadFile).toHaveBeenCalledTimes(3));
    expect(mockUploadFile.mock.calls.map(([args]) => args.file)).toEqual(files);
  });

  it('creates one public selection link and revokes it from the link list', async () => {
    mockListFiles.mockResolvedValue({ items: [
      { ...readyFile, can_manage_access: true },
      { ...readyFile, id: 'file-2', original_file_name: 'second.txt', can_manage_access: true },
    ] });
    mockCreateSelectionShare.mockResolvedValue({ token: 'selection-test', file_count: 2, expires_at: '2099-01-01T00:00:00Z' });
    mockRevokeSelectionShare.mockResolvedValue(undefined);
    renderPage();
    await screen.findByText('report.txt');
    fireEvent.click(screen.getByTestId('my-files-select-all'));
    fireEvent.click(await screen.findByRole('button', { name: 'Создать ссылку' }));
    const dialog = await screen.findByRole('dialog', { name: 'Публичные ссылки на файлы' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Создать ссылку' })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать ссылку' }));
    expect(await within(dialog).findByDisplayValue(/selection-test/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Копировать' })).toBeEnabled();
    expect(within(dialog).queryByText(/Доступно 0 из/)).not.toBeInTheDocument();
    expect(mockCreateSelectionShare).toHaveBeenCalledWith(['file-1', 'file-2']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отключить' }));
    const confirmRevoke = await screen.findByRole('dialog', { name: 'Отключить ссылку?' });
    fireEvent.click(within(confirmRevoke).getByRole('button', { name: 'Отключить ссылку' }));
    await within(dialog).findByText('Ссылка отключена.');
    expect(within(dialog).queryByDisplayValue(/selection-test/)).not.toBeInTheDocument();
  });

  it('requests the libraries list only once when a library view is opened', async () => {
    renderPage('/?library=lib-1');
    await screen.findByRole('heading', { name: 'Общая папка' });
    await waitFor(() => expect(mockListFiles).toHaveBeenCalledWith(expect.objectContaining({ libraryId: 'lib-1' })));
    expect(mockListLibraries).toHaveBeenCalledTimes(1);
  });

  it('drops the previous user\'s listing and reloads when the auth identity changes without unmount', async () => {
    mockListFiles.mockResolvedValue({ items: [readyFile] });
    const { rerender } = renderPage();
    await screen.findByText('report.txt');

    mockAuthUser.current = { id: 9, username: 'other-user' };
    mockListFiles.mockResolvedValue({ items: [{ ...readyFile, id: 'file-9', original_file_name: 'other.txt' }] });
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <ThemeProvider theme={theme}>
          <MyFiles />
        </ThemeProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.queryByText('report.txt')).not.toBeInTheDocument());
    await screen.findByText('other.txt');
    expect(mockListFiles.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('clears the selection and details panel when the auth identity changes', async () => {
    mockListFiles.mockResolvedValue({
      items: [readyFile, { ...readyFile, id: 'file-2', original_file_name: 'notes.txt' }],
    });
    const { rerender } = renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    await screen.findByTestId('my-files-selection-bar');
    fireEvent.click(screen.getByTestId('my-files-details-toggle'));
    await screen.findByTestId('my-files-details-panel');

    mockAuthUser.current = { id: 9, username: 'other-user' };
    mockListFiles.mockResolvedValue({ items: [] });
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <ThemeProvider theme={theme}>
          <MyFiles />
        </ThemeProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.queryByTestId('my-files-selection-bar')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByTestId('my-files-details-panel')).not.toBeInTheDocument());
  });

  it('clears the listing when access is revoked mid-session (403 on silent revalidation)', async () => {
    const timeoutSpy = vi.spyOn(window, 'setTimeout');
    try {
      mockListFiles.mockResolvedValue({ items: [{ ...readyFile, status: 'processing' }] });
      renderPage();
      await screen.findByText('report.txt');
      await waitFor(() => expect(timeoutSpy.mock.calls.some((call) => call[1] === 4000)).toBe(true));
      const poll = timeoutSpy.mock.calls.find((call) => call[1] === 4000)[0];
      const denied = new Error('forbidden');
      denied.response = { status: 403 };
      mockListFiles.mockRejectedValueOnce(denied);
      await act(async () => { poll(); });
      await waitFor(() => expect(screen.queryByText('report.txt')).not.toBeInTheDocument());
      // The revoked entry was evicted: the next load must hit the API, not the cache.
      mockListFiles.mockResolvedValue({ items: [] });
      await act(async () => { poll(); });
      await waitFor(() => expect(mockListFiles).toHaveBeenCalledTimes(2));
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('treats a dropped folder as a real folder upload', async () => {
    const nested = new File(['hello'], 'readme.txt', { type: 'text/plain' });
    Object.defineProperty(nested, 'webkitRelativePath', {
      configurable: true,
      value: 'Docs/readme.txt',
    });
    mockCollectDataTransferFiles.mockResolvedValue({
      files: [nested],
      asFolder: true,
    });

    renderPage();
    await screen.findByRole('heading', { name: 'Мой диск' });

    fireEvent.drop(screen.getByTestId('my-files-drop-zone'), {
      dataTransfer: { files: [], items: [], dropEffect: 'copy' },
      preventDefault: () => {},
    });

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('my-files-folder-structure-notice')).toHaveTextContent('Docs');
    expect(mockCollectDataTransferFiles).toHaveBeenCalled();
  });

  it('creates a real folder structure before uploading folder contents', async () => {
    renderPage();

    await screen.findByRole('heading', { name: 'Мой диск' });
    expect(screen.getByTestId('my-files-folder-input')).toBeInTheDocument();

    const nested = new File(['hello'], 'readme.txt', { type: 'text/plain' });
    Object.defineProperty(nested, 'webkitRelativePath', {
      configurable: true,
      value: 'Docs/Sub/readme.txt',
    });
    mockCreateFolder.mockImplementation(async ({ name, parentId }) => ({
      id: `created-${name}`,
      name,
      parent_id: parentId,
    }));
    fireEvent.change(screen.getByTestId('my-files-folder-input'), { target: { files: [nested] } });

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('my-files-folder-structure-notice')).toHaveTextContent('Docs');
    expect(mockUploadFile).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId('my-files-retention-option-1'));
    fireEvent.click(within(dialog).getByTestId('my-files-upload-submit'));

    await waitFor(() => {
      expect(mockCreateFolder).toHaveBeenCalledWith({ name: 'Docs', parentId: null });
      expect(mockCreateFolder).toHaveBeenCalledWith({ name: 'Sub', parentId: 'created-Docs' });
      expect(mockUploadFile).toHaveBeenCalledWith(expect.objectContaining({
        file: nested,
        folderId: 'created-Sub',
        retentionDays: 1,
        onUploadProgress: expect.any(Function),
      }));
    });
  });

  it('opens a private document preview for a ready supported file', async () => {
    mockListFiles.mockResolvedValue({
      items: [{
        ...readyFile,
        id: 'pdf-1',
        original_file_name: 'report.pdf',
        download_file_name: 'report.pdf',
        mime_type: 'application/pdf',
        download_mime_type: 'application/pdf',
        preview_kind: 'pdf',
        preview_available: true,
        preview_status: 'ready',
        preview_max_bytes: 26214400,
      }],
    });

    renderPage();

    await screen.findByText('report.pdf');
    fireEvent.click(screen.getByTestId('my-files-preview-pdf-1'));

    await waitFor(() => expect(mockGetPreviewMeta).toHaveBeenCalledWith('pdf-1'));
    expect(mockDownloadPreviewContent).toHaveBeenCalledWith('pdf-1');
    expect(mockCreateShare).not.toHaveBeenCalled();
    expect(await screen.findByTestId('document-preview-dialog')).toHaveTextContent('report.pdf:pdf');
  });

  it('marks files with co-editing and lists the ones shared with me as read-only rows', async () => {
    mockListFiles.mockResolvedValue({
      items: [
        { ...readyFile, id: 'mine-1', original_file_name: 'plan.docx', collaborators_count: 3 },
        { ...readyFile, id: 'plain-1', original_file_name: 'notes.txt' },
      ],
    });
    const { unmount } = renderPage();

    await screen.findByText('plan.docx');
    expect(screen.getByTestId('my-files-coedit-mine-1')).toHaveTextContent('совместно');
    expect(screen.queryByTestId('my-files-coedit-plain-1')).not.toBeInTheDocument();
    unmount();

    mockListFiles.mockResolvedValue({
      items: [{ ...readyFile, id: 'theirs-1', original_file_name: 'budget.xlsx', shared_with_me: true, my_role: 'comment', owner_username: 'ivanov' }],
    });
    renderPage('/?view=shared');

    await screen.findByText('budget.xlsx');
    expect(mockListFiles).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'shared' }));
    expect(screen.getByTestId('my-files-coedit-theirs-1')).toHaveTextContent('комментарии');
    expect(screen.queryByLabelText('Выбрать файл budget.xlsx')).not.toBeInTheDocument();
    expect(screen.queryByTestId('my-files-delete-theirs-1')).not.toBeInTheDocument();
  });

  it('opens a folder shared with me, browses it read-only and returns through the path', async () => {
    const sharedFolder = {
      id: 'sf-1', name: 'Проект', parent_id: null, file_count: 2, shared_with_me: true, my_role: 'comment', owner_username: 'ivanov',
    };
    mockListFiles.mockImplementation(async ({ folderId }) => (folderId
      ? {
        items: [{ ...readyFile, id: 'in-1', original_file_name: 'plan.docx', shared_with_me: true, my_role: 'comment', owner_username: 'ivanov' }],
        folders: [],
        breadcrumbs: [sharedFolder],
        folder: sharedFolder,
      }
      : { items: [], folders: [sharedFolder], breadcrumbs: [], folder: null }));
    renderPage('/?view=shared');

    await screen.findByText('Проект');
    expect(screen.getByTestId('my-files-coedit-sf-1')).toHaveTextContent('комментарии');
    expect(screen.queryByLabelText('Выбрать папку Проект')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Удалить папку Проект')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('my-files-folder-sf-1'));

    await screen.findByText('plan.docx');
    expect(mockListFiles).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'shared', folderId: 'sf-1' }));
    expect(screen.queryByText('Загрузить файлы')).not.toBeInTheDocument();
    expect(screen.queryByTestId('my-files-delete-in-1')).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('my-files-breadcrumbs')).getByText('Доступно мне'));

    await screen.findByText('Проект');
    expect(mockListFiles).toHaveBeenLastCalledWith(expect.objectContaining({ view: 'shared', folderId: null }));
  });

  const GIB = 1024 ** 3;
  const bookkeeping = {
    id: 'lib-1', name: 'Бухгалтерия', quota_bytes: 10 * GIB, used_bytes: 2 * GIB, files_count: 3, members_count: 4, my_role: 'edit',
  };

  it('browses a shared library, uploads into it and shows its own limit', async () => {
    mockListLibraries.mockResolvedValue({ items: [bookkeeping], can_manage: false });
    mockListFiles.mockImplementation(async ({ libraryId }) => (libraryId
      ? { items: [{ ...readyFile, id: 'lib-file', original_file_name: 'balance.xlsx', my_role: 'edit' }], folders: [], library: { id: 'lib-1', name: 'Бухгалтерия', my_role: 'edit' } }
      : { items: [] }));
    renderPage();

    fireEvent.click(await screen.findByTestId('my-files-library-lib-1'));

    await screen.findByText('balance.xlsx');
    expect(mockListFiles).toHaveBeenLastCalledWith(expect.objectContaining({ libraryId: 'lib-1' }));
    expect(mockListFolders).toHaveBeenLastCalledWith(expect.objectContaining({ libraryId: 'lib-1' }));
    expect(screen.getByRole('heading', { name: 'Бухгалтерия' })).toBeInTheDocument();
    expect(screen.getByTestId('my-files-library-role')).toHaveTextContent('Правка');
    expect(screen.getByTestId('my-files-quota')).toHaveTextContent('Общая папка');
    expect(screen.getByTestId('my-files-quota')).toHaveTextContent('10');
    // Personal-only controls disappear: favourites, the trash of someone else's files, library settings.
    expect(screen.queryByTestId('my-files-favorite-lib-file')).not.toBeInTheDocument();
    expect(screen.queryByTestId('my-files-library-trash')).not.toBeInTheDocument();
    expect(screen.queryByTestId('my-files-library-settings')).not.toBeInTheDocument();
    expect(screen.queryByTestId('my-files-library-actions')).not.toBeInTheDocument();

    const file = new File(['payload'], 'report.docx', { type: 'application/octet-stream' });
    fireEvent.change(screen.getByTestId('my-files-input'), { target: { files: [file] } });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('my-files-library-upload-notice')).toHaveTextContent('бессрочно');
    fireEvent.click(within(dialog).getByTestId('my-files-upload-submit'));

    await waitFor(() => expect(mockUploadFile).toHaveBeenCalledWith(expect.objectContaining({ file, libraryId: 'lib-1' })));
  });

  it('hides the retention column and its cells in a library list', async () => {
    mockListLibraries.mockResolvedValue({ items: [bookkeeping], can_manage: false });
    mockListFiles.mockResolvedValue({
      items: [{
        ...readyFile,
        id: 'lib-file',
        original_file_name: 'balance.xlsx',
        retention_days: 0,
        expires_at: null,
        my_role: 'edit',
      }],
      folders: [{ id: 'lib-folder', name: 'Архив', parent_id: null, file_count: 1 }],
      library: { id: 'lib-1', name: 'Бухгалтерия', my_role: 'edit' },
    });
    renderPage('/?library=lib-1');

    await screen.findByText('balance.xlsx');
    expect(screen.queryByTestId('my-files-sort-expires')).not.toBeInTheDocument();
    expect(screen.queryByTestId('my-files-expires-cell-lib-file')).not.toBeInTheDocument();
    // Only retention leaves the grid; the regular library columns remain.
    expect(screen.getByTestId('my-files-sort-owner')).toBeInTheDocument();
    expect(screen.getByTestId('my-files-sort-updated')).toBeInTheDocument();
    expect(screen.getByTestId('my-files-sort-size')).toBeInTheDocument();
  });

  it('resets an expiry ordering when navigating into a library', async () => {
    mockListLibraries.mockResolvedValue({ items: [bookkeeping], can_manage: false });
    mockListFiles.mockImplementation(async ({ libraryId }) => (libraryId
      ? {
        items: [{ ...readyFile, id: 'lib-file', original_file_name: 'balance.xlsx', retention_days: 0, expires_at: null, my_role: 'edit' }],
        folders: [],
        library: { id: 'lib-1', name: 'Бухгалтерия', my_role: 'edit' },
      }
      : { items: [readyFile], folders: [], breadcrumbs: [], folder: null }));
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-sort-expires'));
    await waitFor(() => {
      expect(mockListFiles.mock.calls.some(([params]) => params?.sort === 'expires')).toBe(true);
    });

    fireEvent.click(await screen.findByTestId('my-files-library-lib-1'));
    await screen.findByText('balance.xlsx');

    expect(screen.queryByTestId('my-files-sort-expires')).not.toBeInTheDocument();
    const libraryCalls = mockListFiles.mock.calls
      .map(([params]) => params)
      .filter((params) => params?.libraryId === 'lib-1');
    expect(libraryCalls.length).toBeGreaterThan(0);
    expect(libraryCalls.every((params) => params.sort === 'name')).toBe(true);

    fireEvent.click(screen.getByTestId('my-files-nav-drive'));
    await screen.findByText('report.txt');
    const lastParams = mockListFiles.mock.calls[mockListFiles.mock.calls.length - 1][0];
    // The hidden library ordering must not resurrect when the user returns.
    expect(lastParams).toEqual(expect.objectContaining({ sort: 'name' }));
  });

  it('keeps a view-only library member from changing anything', async () => {
    mockListLibraries.mockResolvedValue({ items: [{ ...bookkeeping, my_role: 'view' }], can_manage: false });
    mockListFiles.mockResolvedValue({
      items: [{ ...readyFile, id: 'lib-file', original_file_name: 'balance.xlsx', my_role: 'view' }],
      folders: [],
      library: { id: 'lib-1', name: 'Бухгалтерия', my_role: 'view' },
    });
    renderPage('/?library=lib-1');

    await screen.findByText('balance.xlsx');
    expect(screen.getByTestId('my-files-library-role')).toHaveTextContent('Просмотр');
    expect(screen.getByTestId('my-files-create-button')).toBeDisabled();
    expect(screen.getByTestId('my-files-delete-lib-file')).toBeDisabled();
    expect(screen.queryByText('Загрузить файлы')).not.toBeInTheDocument();
  });

  const libraryFolders = [{ id: 'fold-1', name: 'Дистрибутивы', parent_id: null, file_count: 2 }];

  it('lets a library manager share a folder by link', async () => {
    mockListLibraries.mockResolvedValue({ items: [{ ...bookkeeping, my_role: 'manage' }], can_manage: false });
    mockListFiles.mockResolvedValue({
      items: [], folders: libraryFolders, library: { id: 'lib-1', name: 'Бухгалтерия', my_role: 'manage' },
    });
    renderPage('/?library=lib-1');

    expect(await screen.findByTestId('my-files-share-folder-fold-1')).toBeEnabled();
  });

  it('keeps a view-only library member from sharing a folder', async () => {
    mockListLibraries.mockResolvedValue({ items: [{ ...bookkeeping, my_role: 'view' }], can_manage: false });
    mockListFiles.mockResolvedValue({
      items: [], folders: libraryFolders, library: { id: 'lib-1', name: 'Бухгалтерия', my_role: 'view' },
    });
    renderPage('/?library=lib-1');

    expect(await screen.findByTestId('my-files-share-folder-fold-1')).toBeDisabled();
  });

  it('lets a library manager open the library trash and administrators set the library up', async () => {
    mockListLibraries.mockResolvedValue({ items: [{ ...bookkeeping, my_role: 'manage' }], can_manage: true });
    mockListFiles.mockResolvedValue({
      items: [], folders: [], library: { id: 'lib-1', name: 'Бухгалтерия', my_role: 'manage' },
    });
    mockListTrash.mockResolvedValue({
      items: [{ ...readyFile, id: 'gone-1', original_file_name: 'old.xlsx', deleted_at: '2026-06-04T09:00:00+00:00' }],
      folders: [],
    });
    renderPage('/?library=lib-1');

    fireEvent.click(await screen.findByTestId('my-files-library-actions'));
    fireEvent.click(await screen.findByTestId('my-files-library-trash'));

    await screen.findByText('old.xlsx');
    expect(mockListTrash).toHaveBeenLastCalledWith(expect.objectContaining({ libraryId: 'lib-1' }));
    expect(screen.getByRole('heading', { name: 'Корзина — Бухгалтерия' })).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('my-files-empty-trash'));
    fireEvent.click(await screen.findByRole('button', { name: 'Очистить' }));
    await waitFor(() => expect(mockEmptyTrash).toHaveBeenCalledWith({ libraryId: 'lib-1' }));

    fireEvent.click(screen.getByTestId('my-files-library-lib-1'));
    fireEvent.click(await screen.findByTestId('my-files-library-actions'));
    fireEvent.click(await screen.findByTestId('my-files-library-settings'));
    expect(screen.getByTestId('library-dialog')).toHaveTextContent('Бухгалтерия');
  });

  it('lets a library manager without platform rights open the member settings', async () => {
    mockListLibraries.mockResolvedValue({ items: [{ ...bookkeeping, my_role: 'manage' }], can_manage: false });
    mockListFiles.mockResolvedValue({
      items: [], folders: [], library: { id: 'lib-1', name: 'Бухгалтерия', my_role: 'manage' },
    });
    renderPage('/?library=lib-1');

    fireEvent.click(await screen.findByTestId('my-files-library-actions'));
    fireEvent.click(await screen.findByTestId('my-files-library-settings'));
    expect(screen.getByTestId('library-dialog')).toHaveTextContent('Бухгалтерия');
  });

  it('opens the create dialog from the sidebar for administrators and hides the section from others', async () => {
    mockListLibraries.mockResolvedValue({ items: [], can_manage: true });
    const { unmount } = renderPage();

    fireEvent.click(await screen.findByTestId('my-files-library-add'));
    expect(screen.getByTestId('library-dialog')).toHaveTextContent('новая');
    unmount();

    mockListLibraries.mockResolvedValue({ items: [], can_manage: false });
    renderPage();
    await screen.findByRole('heading', { name: 'Мой диск' });
    expect(screen.queryByTestId('my-files-libraries')).not.toBeInTheDocument();
  });

  it('filters rows by search query', async () => {
    mockListFiles.mockResolvedValue({
      items: [readyFile, { ...readyFile, id: 'file-2', original_file_name: 'photo.png', download_file_name: 'photo.png' }],
      folders: [{ id: 'folder-1', name: 'Документы', parent_id: null }],
      breadcrumbs: [],
      folder: null,
    });
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.change(screen.getByTestId('my-files-search-input'), { target: { value: 'photo' } });

    // Клиентская фильтрация идёт по дебаунсированному запросу — как и серверный поиск.
    await waitFor(() => {
      expect(screen.queryByText('report.txt')).not.toBeInTheDocument();
      expect(screen.queryByTestId('my-files-folder-folder-1')).not.toBeInTheDocument();
    });
    expect(await screen.findByText('photo.png')).toBeInTheDocument();
  });

  it('sorts rows by size when the size column is clicked', async () => {
    mockListFiles.mockResolvedValue({
      items: [
        { ...readyFile, id: 'file-small', original_file_name: 'small.txt', original_size_bytes: 10 },
        { ...readyFile, id: 'file-big', original_file_name: 'big.txt', original_size_bytes: 9999 },
      ],
      folders: [],
      breadcrumbs: [],
      folder: null,
    });
    renderPage();
    await screen.findByText('small.txt');

    fireEvent.click(screen.getByTestId('my-files-sort-size'));

    const cards = screen.getAllByTestId(/^my-files-card-/);
    expect(cards[0]).toHaveAttribute('data-testid', 'my-files-card-file-small');
    expect(cards[1]).toHaveAttribute('data-testid', 'my-files-card-file-big');
  });

  it('selects all rows and bulk-deletes them', async () => {
    mockListFiles.mockResolvedValue({
      items: [readyFile],
      folders: [{ id: 'folder-1', name: 'Документы', parent_id: null }],
      breadcrumbs: [],
      folder: null,
    });
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    const bar = await screen.findByTestId('my-files-selection-bar');
    expect(bar).toHaveTextContent('Выбрано: 2');

    fireEvent.click(screen.getByTestId('my-files-bulk-delete'));
    fireEvent.click(await screen.findByTestId('my-files-confirm-action'));
    await waitFor(() => {
      expect(mockDeleteFolder).toHaveBeenCalledWith('folder-1');
      expect(mockDeleteFile).toHaveBeenCalledWith('file-1');
    });
  });

  it('bulk-moves selected rows to a chosen folder', async () => {
    mockListFiles.mockResolvedValue({
      items: [readyFile],
      folders: [],
      breadcrumbs: [],
      folder: null,
    });
    mockListFolders.mockResolvedValue({ items: [{ id: 'folder-7', name: 'Архив', parent_id: null }] });
    mockUpdateFile.mockResolvedValue({ ...readyFile, folder_id: 'folder-7' });
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    fireEvent.click(await screen.findByTestId('my-files-bulk-move'));

    const select = await screen.findByRole('combobox');
    fireEvent.mouseDown(select);
    fireEvent.click(await screen.findByRole('option', { name: 'Архив' }));
    fireEvent.click(screen.getByTestId('my-files-move-confirm'));

    await waitFor(() => expect(mockUpdateFile).toHaveBeenCalledWith('file-1', { folderId: 'folder-7' }));
  });

  it('reports the real object count when bulk delete fully succeeds', async () => {
    mockListFiles.mockResolvedValue({
      items: [readyFile],
      folders: [{ id: 'folder-1', name: 'Документы', parent_id: null }],
      breadcrumbs: [],
      folder: null,
    });
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    fireEvent.click(screen.getByTestId('my-files-bulk-delete'));
    fireEvent.click(await screen.findByTestId('my-files-confirm-action'));

    await waitFor(() => {
      expect(mockNotifySuccess).toHaveBeenCalledWith(
        'Удалено объектов: 2.',
        expect.objectContaining({ source: 'my-files-bulk-delete' }),
      );
    });
    expect(mockNotifyWarning).not.toHaveBeenCalledWith(
      expect.stringContaining('Не удалось'),
      expect.anything(),
    );
  });

  it('reports only successful deletions when part of the bulk delete fails', async () => {
    mockListFiles.mockResolvedValue({
      items: [readyFile],
      folders: [{ id: 'folder-1', name: 'Документы', parent_id: null }],
      breadcrumbs: [],
      folder: null,
    });
    mockDeleteFile.mockRejectedValue(new Error('boom'));
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    fireEvent.click(screen.getByTestId('my-files-bulk-delete'));
    fireEvent.click(await screen.findByTestId('my-files-confirm-action'));

    await waitFor(() => {
      expect(mockNotifyWarning).toHaveBeenCalledWith(
        'Удалено 1 из 2. Не удалось: файл «report.txt».',
        expect.objectContaining({ source: 'my-files-bulk-delete' }),
      );
    });
    expect(mockNotifySuccess).not.toHaveBeenCalledWith(
      expect.stringContaining('Удалено объектов'),
      expect.anything(),
    );
  });

  it('reports only successful moves when part of the bulk move fails', async () => {
    const secondFile = { ...readyFile, id: 'file-2', original_file_name: 'second.txt', download_file_name: 'second.txt' };
    mockListFiles.mockResolvedValue({
      items: [readyFile, secondFile],
      folders: [],
      breadcrumbs: [],
      folder: null,
    });
    mockListFolders.mockResolvedValue({ items: [{ id: 'folder-7', name: 'Архив', parent_id: null }] });
    mockUpdateFile.mockImplementation((id) => (
      String(id) === 'file-2'
        ? Promise.reject(new Error('boom'))
        : Promise.resolve({ ...readyFile, id, folder_id: 'folder-7' })
    ));
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    fireEvent.click(await screen.findByTestId('my-files-bulk-move'));

    const select = await screen.findByRole('combobox');
    fireEvent.mouseDown(select);
    fireEvent.click(await screen.findByRole('option', { name: 'Архив' }));
    fireEvent.click(screen.getByTestId('my-files-move-confirm'));

    await waitFor(() => {
      expect(mockNotifyWarning).toHaveBeenCalledWith(
        'Перемещено 1 из 2. Не удалось: файл «second.txt».',
        expect.objectContaining({ source: 'my-files-bulk-move' }),
      );
    });
    expect(mockNotifySuccess).not.toHaveBeenCalledWith(
      'Выбранные объекты перемещены.',
      expect.anything(),
    );
  });

  it('appends the next keyset page without duplicating the boundary row', async () => {
    mockListFiles
      .mockResolvedValueOnce({
        items: [readyFile],
        folders: [],
        breadcrumbs: [],
        folder: null,
        next_cursor: 'cursor-1',
        total: 2,
      })
      .mockResolvedValueOnce({
        items: [
          readyFile,
          { ...readyFile, id: 'file-2', original_file_name: 'second.txt', download_file_name: 'second.txt' },
        ],
        folders: [],
        breadcrumbs: [],
        folder: null,
        next_cursor: null,
        total: 2,
      });
    renderPage();
    await screen.findByText('report.txt');
    await screen.findByText('second.txt');
    expect(screen.getAllByText('report.txt')).toHaveLength(1);
    expect(mockListFiles).toHaveBeenCalledTimes(2);
    expect(mockListFiles).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'cursor-1' }));
  });

  it('select-all-N covers files past the loaded pages so bulk delete reaches them', async () => {
    const unloadedFile = { ...readyFile, id: 'file-9', original_file_name: 'unseen.bin', download_file_name: 'unseen.bin' };
    mockListFiles
      .mockResolvedValueOnce({ items: [readyFile], folders: [], breadcrumbs: [], folder: null, next_cursor: null, total: 2 })
      .mockResolvedValue({ items: [readyFile, unloadedFile], folders: [], breadcrumbs: [], folder: null, total: 2 });
    renderPage();
    await screen.findByText('report.txt');
    fireEvent.click(screen.getByTestId('my-files-select-all'));
    fireEvent.click(await screen.findByTestId('my-files-select-all-set'));
    const bar = await screen.findByTestId('my-files-selection-bar');
    await waitFor(() => expect(bar).toHaveTextContent('Выбрано: 2'));

    fireEvent.click(screen.getByTestId('my-files-bulk-delete'));
    fireEvent.click(await screen.findByTestId('my-files-confirm-action'));
    await waitFor(() => {
      expect(mockDeleteFile).toHaveBeenCalledWith('file-1');
      expect(mockDeleteFile).toHaveBeenCalledWith('file-9');
    });
  });

  it('makes the already-rendered rows inert while the next folder loads', async () => {
    let resolveFolder;
    mockListFiles.mockImplementation(({ folderId } = {}) => (folderId
      ? new Promise((resolve) => { resolveFolder = resolve; })
      : Promise.resolve({
        items: [readyFile],
        folders: [{ id: 'folder-1', name: 'Документы', parent_id: null }],
        breadcrumbs: [],
        folder: null,
      })));
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-folder-folder-1'));

    // Old rows stay on screen but become inert until the new payload lands:
    // the attribute — not just pointer-events — removes them from focus order.
    await waitFor(() => expect(screen.getByTestId('my-files-list-panel').inert).toBe(true));
    expect(screen.getByText('report.txt')).toBeInTheDocument();

    await act(async () => resolveFolder({
      items: [], folders: [], breadcrumbs: [{ id: 'folder-1', name: 'Документы' }],
      folder: { id: 'folder-1', name: 'Документы' },
    }));
    await waitFor(() => expect(screen.getByTestId('my-files-list-panel').inert).toBe(false));
  });

  it('clears rows, selection and cursor when the next page request is revoked', async () => {
    let rejectPage;
    mockListFiles
      .mockResolvedValueOnce({
        items: [readyFile], folders: [], breadcrumbs: [], folder: null,
        next_cursor: 'cursor-1', total: 2,
      })
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectPage = reject; }));
    renderPage();
    await screen.findByText('report.txt');
    fireEvent.click(screen.getByTestId('my-files-select-all'));
    await screen.findByTestId('my-files-selection-bar');
    await waitFor(() => expect(mockListFiles).toHaveBeenCalledTimes(2));

    const denied = new Error('forbidden');
    denied.response = { status: 403 };
    await act(async () => rejectPage(denied));

    // Rows already loaded may be forbidden too — everything is dropped.
    await waitFor(() => expect(screen.queryByText('report.txt')).not.toBeInTheDocument());
    expect(screen.queryByTestId('my-files-selection-bar')).not.toBeInTheDocument();
  });

  it('keeps the new folder intact when a revoked page of the previous one lands late', async () => {
    let rejectPage;
    mockListFiles.mockImplementation(({ folderId, cursor } = {}) => {
      if (folderId === 'folder-1') {
        return Promise.resolve({
          items: [{ ...readyFile, id: 'in-f1', original_file_name: 'inside.txt', download_file_name: 'inside.txt' }],
          folders: [], breadcrumbs: [{ id: 'folder-1', name: 'Папка' }],
          folder: { id: 'folder-1', name: 'Папка' }, total: 1,
        });
      }
      if (cursor) return new Promise((_, reject) => { rejectPage = reject; });
      return Promise.resolve({
        items: [readyFile],
        folders: [{ id: 'folder-1', name: 'Папка', parent_id: null }],
        breadcrumbs: [], folder: null, next_cursor: 'cursor-1', total: 3,
      });
    });
    renderPage();
    await screen.findByText('report.txt');
    // The keyset prefetch for cursor-1 is now in flight (held by rejectPage).
    await waitFor(() => expect(mockListFiles).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'cursor-1' })));

    fireEvent.click(screen.getByTestId('my-files-folder-folder-1'));
    await screen.findByText('inside.txt');

    // The previous context's page denies late — it must not wipe the folder
    // the user already navigated to.
    const denied = new Error('forbidden');
    denied.response = { status: 403 };
    await act(async () => rejectPage(denied));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

    expect(screen.getByText('inside.txt')).toBeInTheDocument();
  });

  it('ignores a stale page response after A → B → A even though the key matches', async () => {
    const pageFetches = [];
    mockListFiles.mockImplementation(({ folderId, cursor } = {}) => {
      if (folderId === 'folder-1') {
        return Promise.resolve({
          items: [{ ...readyFile, id: 'in-f1', original_file_name: 'inside.txt', download_file_name: 'inside.txt' }],
          folders: [], breadcrumbs: [{ id: 'folder-1', name: 'Папка' }],
          folder: { id: 'folder-1', name: 'Папка' }, total: 1,
        });
      }
      if (cursor) return new Promise((resolve) => pageFetches.push(resolve));
      return Promise.resolve({
        items: [readyFile],
        folders: [{ id: 'folder-1', name: 'Папка', parent_id: null }],
        breadcrumbs: [], folder: null, next_cursor: 'cursor-1', total: 3,
      });
    });
    renderPage();
    await screen.findByText('report.txt');
    // Page prefetch #1 for the root context is in flight (held by the test —
    // a fetch whose abort never reaches it, the worst stale-response case).
    await waitFor(() => expect(pageFetches).toHaveLength(1));

    fireEvent.click(screen.getByTestId('my-files-folder-folder-1'));
    await screen.findByText('inside.txt');

    fireEvent.click(screen.getByTestId('my-files-nav-drive'));
    await screen.findByText('report.txt');
    // Back on A a fresh prefetch (#2) owns the fetch slot under the same key.
    await waitFor(() => expect(pageFetches).toHaveLength(2));

    // #1 lands late: identical pageKey, but the tracked record is #2's —
    // the page must not merge and the flag must stay owned by #2.
    await act(async () => pageFetches[0]({
      items: [{ ...readyFile, id: 'stale-1', original_file_name: 'stale.txt', download_file_name: 'stale.txt' }],
      next_cursor: '', total: 4,
    }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(screen.queryByText('stale.txt')).not.toBeInTheDocument();

    // #2 still commits — the slot was never handed back by the stale fetch.
    await act(async () => pageFetches[1]({
      items: [{ ...readyFile, id: 'fresh-1', original_file_name: 'fresh.txt', download_file_name: 'fresh.txt' }],
      next_cursor: '', total: 4,
    }));
    await screen.findByText('fresh.txt');
  });

  it('does not repaint a cached recent payload that merged library documents', async () => {
    const libFile = {
      ...readyFile, id: 'lib-hit', original_file_name: 'shared.docx',
      download_file_name: 'shared.docx', library_id: 'lib-1', library_name: 'Общая',
    };
    mockListFiles.mockImplementation(({ view } = {}) => Promise.resolve(
      view === 'recent'
        ? { items: [libFile], folders: [], breadcrumbs: [], folder: null }
        : { items: [], folders: [], breadcrumbs: [], folder: null },
    ));
    renderPage('/?view=recent');
    await screen.findByText('shared.docx');

    fireEvent.click(screen.getByTestId('my-files-nav-drive'));
    await waitFor(() => expect(screen.queryByText('shared.docx')).not.toBeInTheDocument());

    let resolveRecent;
    mockListFiles.mockImplementationOnce(() => new Promise((resolve) => { resolveRecent = resolve; }));
    fireEvent.click(screen.getByTestId('my-files-nav-recent'));

    // Membership may have been revoked while away — the cached library row
    // must not repaint ahead of the revalidation response.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(screen.queryByText('shared.docx')).not.toBeInTheDocument();

    await act(async () => resolveRecent({ items: [libFile], folders: [], breadcrumbs: [], folder: null }));
    await screen.findByText('shared.docx');
  });

  it('does not repaint a cached recent payload that holds only library folders', async () => {
    const libFolder = {
      id: 'lib-fold-1', name: 'Общий архив', parent_id: null, file_count: 4,
      library_id: 'lib-1', library_name: 'Общая', my_role: 'view',
    };
    mockListFiles.mockImplementation(({ view } = {}) => Promise.resolve(
      view === 'recent'
        ? { items: [], folders: [libFolder], breadcrumbs: [], folder: null }
        : { items: [], folders: [], breadcrumbs: [], folder: null },
    ));
    renderPage('/?view=recent');
    await screen.findByText('Общий архив');

    fireEvent.click(screen.getByTestId('my-files-nav-drive'));
    await waitFor(() => expect(screen.queryByText('Общий архив')).not.toBeInTheDocument());

    let resolveRecent;
    mockListFiles.mockImplementationOnce(() => new Promise((resolve) => { resolveRecent = resolve; }));
    fireEvent.click(screen.getByTestId('my-files-nav-recent'));

    // Folder-only library hit: the cached row must still wait for revalidation.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(screen.queryByText('Общий архив')).not.toBeInTheDocument();

    await act(async () => resolveRecent({ items: [], folders: [libFolder], breadcrumbs: [], folder: null }));
    await screen.findByText('Общий архив');
  });

  it('drops an in-flight select-all payload when the folder changes first', async () => {
    let resolveAll;
    mockListFiles.mockImplementation(({ folderId, limit } = {}) => {
      if (folderId === 'folder-1') {
        return Promise.resolve({
          items: [{ ...readyFile, id: 'in-f1', original_file_name: 'inside.txt', download_file_name: 'inside.txt' }],
          folders: [], breadcrumbs: [{ id: 'folder-1', name: 'Папка' }],
          folder: { id: 'folder-1', name: 'Папка' }, total: 1,
        });
      }
      if (!limit) return new Promise((resolve) => { resolveAll = resolve; });
      return Promise.resolve({
        items: [readyFile],
        folders: [{ id: 'folder-1', name: 'Папка', parent_id: null }],
        breadcrumbs: [], folder: null, next_cursor: null, total: 3,
      });
    });
    renderPage();
    await screen.findByText('report.txt');
    fireEvent.click(screen.getByTestId('my-files-select-all'));
    fireEvent.click(await screen.findByTestId('my-files-select-all-set'));

    // Navigate before the materialization resolves, then let it land.
    fireEvent.click(screen.getByTestId('my-files-folder-folder-1'));
    await waitFor(() => expect(mockListFiles).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'folder-1' })));
    await act(async () => resolveAll({
      items: [readyFile, { ...readyFile, id: 'x-2' }, { ...readyFile, id: 'x-3' }],
      folders: [], breadcrumbs: [], folder: null, total: 3,
    }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

    // Selected ids from the previous context must not reach the new folder's bar.
    expect(screen.queryByTestId('my-files-selection-bar')).not.toBeInTheDocument();
  });

  it('switches to grid view and shows folder file counts', async () => {
    mockListFiles.mockResolvedValue({
      items: [readyFile],
      folders: [{ id: 'folder-1', name: 'Документы', parent_id: null, file_count: 3 }],
      breadcrumbs: [],
      folder: null,
    });
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-view-grid'));

    const grid = await screen.findByTestId('my-files-grid');
    expect(within(grid).getByText('Документы')).toBeInTheDocument();
    expect(within(grid).getByText('3 шт.')).toBeInTheDocument();
    expect(within(grid).getByText('report.txt')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('my-files-view-list'));
    await waitFor(() => expect(screen.queryByTestId('my-files-grid')).not.toBeInTheDocument());
  });

  it('revokes a thumbnail blob URL that resolves after the folder changed', async () => {
    Object.defineProperty(window, 'IntersectionObserver', {
      configurable: true,
      value: class {
        constructor(callback) { this.callback = callback; }
        observe(node) { this.callback([{ isIntersecting: true, target: node }]); }
        unobserve() {}
        disconnect() {}
      },
    });
    let resolveThumb;
    mockDownloadPreviewContent.mockImplementation(() => new Promise((resolve) => { resolveThumb = resolve; }));
    const imageFile = {
      ...readyFile,
      id: 'img-1',
      original_file_name: 'pic.png',
      download_file_name: 'pic.png',
      mime_type: 'image/png',
      download_mime_type: 'image/png',
      preview_kind: 'image',
      preview_available: true,
      preview_status: 'ready',
    };
    mockListFiles.mockImplementation(({ folderId } = {}) => Promise.resolve(
      folderId === 'folder-1'
        ? { items: [], folders: [], breadcrumbs: [{ id: 'folder-1', name: 'Документы' }], folder: { id: 'folder-1', name: 'Документы' } }
        : {
          items: [imageFile],
          folders: [{ id: 'folder-1', name: 'Документы', parent_id: null }],
          breadcrumbs: [],
          folder: null,
        },
    ));
    renderPage();
    await screen.findByText('pic.png');
    fireEvent.click(screen.getByTestId('my-files-view-grid'));
    await screen.findByTestId('my-files-grid');
    await waitFor(() => expect(mockDownloadPreviewContent).toHaveBeenCalledWith('img-1', { variant: 'thumb' }));

    fireEvent.click(screen.getByTestId('my-files-folder-folder-1'));
    await waitFor(() => expect(screen.queryByText('pic.png')).not.toBeInTheDocument());

    await act(async () => resolveThumb({ data: new Blob(['png'], { type: 'image/png' }), headers: {} }));

    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:my-file-preview');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('purges a trashed file after confirmation', async () => {
    mockListTrash.mockResolvedValue({ items: [{ ...readyFile, id: 'file-dead' }], folders: [] });
    render(
      <MemoryRouter initialEntries={['/?view=trash']}>
        <ThemeProvider theme={theme}>
          <MyFiles />
        </ThemeProvider>
      </MemoryRouter>,
    );
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-purge-file-dead'));
    fireEvent.click(await screen.findByTestId('my-files-confirm-action'));
    await waitFor(() => expect(mockPurgeFile).toHaveBeenCalledWith('file-dead'));
  });

  it('moves a folder into another folder via drag and drop', async () => {
    const folders = [
      { id: 'folder-1', name: 'Документы', parent_id: null },
      { id: 'folder-2', name: 'Архив', parent_id: null },
    ];
    mockListFiles.mockResolvedValue({ items: [readyFile], folders, breadcrumbs: [], folder: null });
    mockListFolders.mockResolvedValue({ items: folders });
    mockUpdateFolder.mockResolvedValue({ id: 'folder-2', parent_id: 'folder-1' });
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.drop(screen.getByTestId('my-files-folder-folder-1'), {
      dataTransfer: {
        types: ['application/x-hubit-folder'],
        getData: (type) => (type === 'application/x-hubit-folder' ? 'folder-2' : ''),
        files: [],
        items: [],
      },
    });
    await waitFor(() => expect(mockUpdateFolder).toHaveBeenCalledWith('folder-2', { parentId: 'folder-1' }));
  });

  it('rejects dropping a folder into its own subtree', async () => {
    const folders = [
      { id: 'folder-1', name: 'Документы', parent_id: null },
      { id: 'folder-2', name: 'Вложенная', parent_id: 'folder-1' },
    ];
    mockListFiles.mockResolvedValue({ items: [], folders, breadcrumbs: [], folder: null });
    mockListFolders.mockResolvedValue({ items: folders });
    renderPage();
    await screen.findByText('Документы');

    fireEvent.drop(screen.getByTestId('my-files-folder-folder-2'), {
      dataTransfer: {
        types: ['application/x-hubit-folder'],
        getData: (type) => (type === 'application/x-hubit-folder' ? 'folder-1' : ''),
        files: [],
        items: [],
      },
    });
    await waitFor(() => {
      expect(mockNotifyWarning).toHaveBeenCalledWith(
        expect.stringContaining('внутрь самой себя'),
        expect.objectContaining({ source: 'my-files-move' }),
      );
    });
    expect(mockUpdateFolder).not.toHaveBeenCalled();
  });

  it('creates a blank document only after a conscious retention choice and opens it in an editor tab once it is ready', async () => {
    mockOfficeStatus.mockResolvedValue({ enabled: true, editable_extensions: ['.docx', '.xlsx', '.pptx'] });
    const created = {
      ...readyFile, id: 'new-1', original_file_name: 'Новый документ.docx', download_file_name: 'Новый документ.docx', status: 'queued', retention_days: 7,
    };
    mockCreateBlank.mockResolvedValue(created);
    mockListFiles.mockResolvedValueOnce({ items: [] });
    mockListFiles.mockResolvedValue({ items: [{ ...created, status: 'ready' }] });
    const openTab = vi.spyOn(window, 'open').mockReturnValue({});
    renderPage();
    await waitFor(() => expect(mockOfficeStatus).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('my-files-create-button'));
    fireEvent.click(await screen.findByTestId('my-files-create-docx'));

    // Nothing is created before the user consciously picks a retention term.
    expect(mockCreateBlank).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog', { name: 'Новый документ' });
    const submit = within(dialog).getByTestId('my-files-create-document-submit');
    expect(submit).toBeDisabled();
    expect(submit.textContent).toBe('Создать');
    expect(within(dialog).queryByTestId('my-files-expiry-date')).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByTestId('my-files-retention-option-7'));

    expect(submit).toBeEnabled();
    expect(submit.textContent).toBe('Создать на 7 дней');
    expect(within(dialog).getByTestId('my-files-expiry-date')).toHaveTextContent('Документ будет удалён');
    fireEvent.click(submit);

    await waitFor(() => expect(mockCreateBlank).toHaveBeenCalledWith({
      kind: 'docx', folderId: null, libraryId: null, retentionDays: 7,
    }));
    await waitFor(() => expect(openTab).toHaveBeenCalledWith('/my-files/edit/new-1', '_blank'));
    openTab.mockRestore();
  });

  it('creates a blank document forever only when that term is picked explicitly', async () => {
    mockOfficeStatus.mockResolvedValue({ enabled: true, editable_extensions: ['.xlsx'] });
    mockCreateBlank.mockResolvedValue({ ...readyFile, id: 'new-2', status: 'queued', retention_days: 0 });
    renderPage();
    await waitFor(() => expect(mockOfficeStatus).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('my-files-create-button'));
    fireEvent.click(await screen.findByTestId('my-files-create-xlsx'));

    const dialog = await screen.findByRole('dialog', { name: 'Новая таблица' });
    const submit = within(dialog).getByTestId('my-files-create-document-submit');
    // Zero is a real choice, not a missing one: the button must enable on «Навсегда».
    fireEvent.click(within(dialog).getByTestId('my-files-retention-option-0'));
    expect(submit).toBeEnabled();
    expect(submit.textContent).toBe('Создать навсегда');
    expect(within(dialog).getByTestId('my-files-expiry-date')).toHaveTextContent('не будут удаляться автоматически');
    fireEvent.click(submit);

    await waitFor(() => expect(mockCreateBlank).toHaveBeenCalledWith({
      kind: 'xlsx', folderId: null, libraryId: null, retentionDays: 0,
    }));
  });

  it('does not create a document when the retention dialog is cancelled and resets the choice on reopen', async () => {
    mockOfficeStatus.mockResolvedValue({ enabled: true, editable_extensions: ['.docx'] });
    renderPage();
    await waitFor(() => expect(mockOfficeStatus).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('my-files-create-button'));
    fireEvent.click(await screen.findByTestId('my-files-create-docx'));
    const dialog = await screen.findByRole('dialog', { name: 'Новый документ' });
    fireEvent.click(within(dialog).getByTestId('my-files-retention-option-3'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mockCreateBlank).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('my-files-create-button'));
    fireEvent.click(await screen.findByTestId('my-files-create-docx'));
    const reopened = await screen.findByRole('dialog', { name: 'Новый документ' });
    expect(within(reopened).getByTestId('my-files-create-document-submit')).toBeDisabled();
  });

  it('creates a library document immediately without a retention choice', async () => {
    mockOfficeStatus.mockResolvedValue({ enabled: true, editable_extensions: ['.docx', '.xlsx', '.pptx'] });
    mockListLibraries.mockResolvedValue({ items: [bookkeeping], can_manage: false });
    mockListFiles.mockImplementation(async ({ libraryId }) => (libraryId
      ? { items: [], folders: [], library: { id: 'lib-1', name: 'Бухгалтерия', my_role: 'edit' } }
      : { items: [] }));
    mockCreateBlank.mockResolvedValue({ ...readyFile, id: 'lib-doc', status: 'queued', retention_days: 0 });
    renderPage('/?library=lib-1');
    await screen.findByRole('heading', { name: 'Бухгалтерия' });
    await waitFor(() => expect(mockOfficeStatus).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('my-files-create-button'));
    fireEvent.click(await screen.findByTestId('my-files-create-pptx'));

    // Library documents are kept forever by policy: no dialog, no choice, instant creation.
    expect(screen.queryByTestId('my-files-create-document-submit')).not.toBeInTheDocument();
    await waitFor(() => expect(mockCreateBlank).toHaveBeenCalledWith({
      kind: 'pptx', folderId: null, libraryId: 'lib-1', retentionDays: null,
    }));
  });

  it('falls back to the editor window when the browser blocks the new tab', async () => {
    mockOfficeStatus.mockResolvedValue({ enabled: true, editable_extensions: ['.docx'] });
    mockListFiles.mockResolvedValue({
      items: [{
        ...readyFile, id: 'shared-doc', original_file_name: 'plan.docx', download_file_name: 'plan.docx', collaborators_count: 2,
      }],
    });
    const openTab = vi.spyOn(window, 'open').mockReturnValue(null);
    renderPage();
    await waitFor(() => expect(mockOfficeStatus).toHaveBeenCalled());

    fireEvent.click(await screen.findByTestId('my-files-card-shared-doc'));

    expect(await screen.findByTestId('office-editor')).toHaveTextContent('plan.docx');
    expect(openTab).toHaveBeenCalled();
    openTab.mockRestore();
  });

  it('opens a shared document online in a new tab instead of a preview or a local application', async () => {
    mockOfficeStatus.mockResolvedValue({ enabled: true, editable_extensions: ['.docx', '.xlsx'] });
    mockListFiles.mockResolvedValue({
      items: [
        {
          ...readyFile, id: 'shared-doc', original_file_name: 'plan.docx', download_file_name: 'plan.docx', collaborators_count: 2,
        },
        {
          ...readyFile, id: 'private-doc', original_file_name: 'private.docx', download_file_name: 'private.docx',
        },
      ],
    });
    const openTab = vi.spyOn(window, 'open').mockReturnValue({});
    renderPage();
    await screen.findByText('plan.docx');
    await waitFor(() => expect(mockOfficeStatus).toHaveBeenCalled());
    await screen.findByTestId('my-files-coedit-shared-doc');

    fireEvent.click(screen.getByTestId('my-files-card-shared-doc'));

    expect(openTab).toHaveBeenCalledWith('/my-files/edit/shared-doc', '_blank');
    expect(mockGetPreviewMeta).not.toHaveBeenCalled();

    openTab.mockClear();
    fireEvent.click(screen.getByTestId('my-files-card-private-doc'));
    expect(openTab).not.toHaveBeenCalled();
    openTab.mockRestore();
  });

  it('offers new documents only when online editing is enabled', async () => {
    renderPage();
    await screen.findByTestId('my-files-create-button');

    fireEvent.click(screen.getByTestId('my-files-create-button'));

    await screen.findByTestId('my-files-create-folder-button');
    expect(screen.queryByTestId('my-files-create-docx')).not.toBeInTheDocument();
  });

  it('narrows the list with the type and date filters', async () => {
    const stamp = new Date().toISOString();
    mockListFiles.mockResolvedValue({
      items: [
        { ...readyFile, id: 'f-doc', original_file_name: 'letter.docx', download_file_name: 'letter.docx', updated_at: stamp },
        { ...readyFile, id: 'f-sheet', original_file_name: 'budget.xlsx', download_file_name: 'budget.xlsx', updated_at: stamp },
        { ...readyFile, id: 'f-old', original_file_name: 'old.xlsx', download_file_name: 'old.xlsx', updated_at: '2020-01-01T00:00:00+00:00' },
      ],
      folders: [{ id: 'folder-1', name: 'Архив 2020', parent_id: null }],
    });
    renderPage();
    await screen.findByText('letter.docx');

    fireEvent.click(screen.getByTestId('my-files-filter-type'));
    fireEvent.click(await screen.findByTestId('my-files-filter-option-sheet'));

    expect(screen.queryByText('letter.docx')).not.toBeInTheDocument();
    expect(screen.queryByTestId('my-files-folder-folder-1')).not.toBeInTheDocument();
    expect(screen.getByText('budget.xlsx')).toBeInTheDocument();
    expect(screen.getByText('old.xlsx')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('my-files-filter-date'));
    fireEvent.click(await screen.findByTestId('my-files-filter-option-today'));

    expect(screen.getByText('budget.xlsx')).toBeInTheDocument();
    expect(screen.queryByText('old.xlsx')).not.toBeInTheDocument();
  });

  it('moves selected files into a writable shared folder without requesting a copy or deletion', async () => {
    mockListLibraries.mockResolvedValue({ items: [bookkeeping], can_manage: false });
    mockListFiles.mockResolvedValue({ items: [readyFile] });
    mockListFolders.mockImplementation(async ({ libraryId } = {}) => ({
      items: libraryId ? [{ id: 'folder-10', name: 'Проекты' }] : [],
    }));
    mockMoveFileToLibrary.mockImplementation(async () => {
      mockListFiles.mockResolvedValue({ items: [] });
    });
    renderPage();
    await screen.findByText('report.txt');
    fireEvent.click(screen.getByTestId('my-files-select-all'));
    fireEvent.click(await screen.findByTestId('my-files-bulk-move'));
    fireEvent.click(await screen.findByRole('button', { name: 'В общую папку…' }));
    const dialog = await screen.findByRole('dialog', { name: /Переместить в общую папку/ });
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Общая папка' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Бухгалтерия' }));
    const folder = within(dialog).getByRole('combobox', { name: 'Куда внутри папки' });
    await waitFor(() => expect(folder).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.mouseDown(folder);
    fireEvent.click(await screen.findByRole('option', { name: 'Проекты' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Переместить' }));
    await waitFor(() => expect(screen.queryByText('report.txt')).not.toBeInTheDocument());
    expect(mockMoveFileToLibrary).toHaveBeenCalledWith('file-1', { libraryId: 'lib-1', folderId: 'folder-10' });
    expect(mockCopyFile).not.toHaveBeenCalled();
    expect(mockDeleteFile).not.toHaveBeenCalled();
  });

  it('copies a file into a library where the user may edit', async () => {
    mockListLibraries.mockResolvedValue({
      items: [bookkeeping, { ...bookkeeping, id: 'lib-2', name: 'Архив для чтения', my_role: 'view' }],
      can_manage: false,
    });
    mockListFiles.mockResolvedValue({ items: [readyFile] });
    mockCopyFile.mockResolvedValue({ ...readyFile, id: 'copy-1' });
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.contextMenu(screen.getByTestId('my-files-card-file-1'));
    fireEvent.click(await screen.findByTestId('file-action-group-organize'));
    fireEvent.click(await screen.findByTestId('file-action-copy-to'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[0]);
    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['Мой диск', 'Бухгалтерия']);
    fireEvent.click(options[1]);
    fireEvent.click(within(dialog).getByTestId('my-files-copy-submit'));

    await waitFor(() => expect(mockCopyFile).toHaveBeenCalledWith('file-1', { folderId: null, libraryId: 'lib-1' }));
    expect(mockListFolders).toHaveBeenCalledWith(expect.objectContaining({ libraryId: 'lib-1' }));
    await waitFor(() => expect(mockNotifySuccess).toHaveBeenCalledWith('Копия создана.', expect.anything()));
  });

  it('gates recent files of a library by the role in that library', async () => {
    mockListLibraries.mockResolvedValue({ items: [{ ...bookkeeping, my_role: 'view' }], can_manage: false });
    mockListFiles.mockResolvedValue({
      items: [
        { ...readyFile, id: 'mine-1', original_file_name: 'mine.txt' },
        {
          ...readyFile, id: 'lib-1-file', original_file_name: 'balance.xlsx', library_id: 'lib-1', library_name: 'Бухгалтерия', my_role: 'view',
        },
      ],
      folders: [],
    });
    renderPage('/?view=recent');
    await screen.findByText('balance.xlsx');

    expect(screen.getByTestId('my-files-delete-mine-1')).toBeEnabled();
    expect(screen.getByTestId('my-files-delete-lib-1-file')).toBeDisabled();
    expect(screen.getByTestId('my-files-favorite-mine-1')).toBeInTheDocument();
    expect(screen.queryByTestId('my-files-favorite-lib-1-file')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('my-files-card-lib-1-file')).getByText('Бухгалтерия')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Выбрать файл mine.txt'));
    // Fully writable selection alone: destructive bulk operations are available.
    expect(screen.getByTestId('my-files-bulk-delete')).toBeEnabled();

    fireEvent.click(screen.getByLabelText('Выбрать файл balance.xlsx'));
    // Mixed with a view-only library file: delete/move lock, download stays.
    expect(screen.getByTestId('my-files-bulk-move')).toBeDisabled();
    expect(screen.getByTestId('my-files-bulk-delete')).toBeDisabled();
    expect(screen.getByTestId('my-files-bulk-download')).toBeEnabled();
  });

  it('clears the selection when the type filter changes so bulk delete only touches visible files', async () => {
    mockListFiles.mockResolvedValue({
      items: [
        { ...readyFile, id: 'f-doc', original_file_name: 'letter.docx', download_file_name: 'letter.docx' },
        { ...readyFile, id: 'f-sheet', original_file_name: 'budget.xlsx', download_file_name: 'budget.xlsx' },
      ],
      folders: [],
      breadcrumbs: [],
      folder: null,
    });
    renderPage();
    await screen.findByText('letter.docx');

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    expect(await screen.findByTestId('my-files-selection-bar')).toHaveTextContent('Выбрано: 2');

    fireEvent.click(screen.getByTestId('my-files-filter-type'));
    fireEvent.click(await screen.findByTestId('my-files-filter-option-sheet'));

    await waitFor(() => expect(screen.queryByTestId('my-files-selection-bar')).not.toBeInTheDocument());
    expect(screen.queryByText('letter.docx')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    fireEvent.click(await screen.findByTestId('my-files-bulk-delete'));
    fireEvent.click(await screen.findByTestId('my-files-confirm-action'));

    await waitFor(() => expect(mockDeleteFile).toHaveBeenCalledWith('f-sheet'));
    expect(mockDeleteFile).toHaveBeenCalledTimes(1);
    expect(mockDeleteFile).not.toHaveBeenCalledWith('f-doc');
  });

  it('clears the selection when the search query changes', async () => {
    mockListFiles.mockResolvedValue({
      items: [
        readyFile,
        { ...readyFile, id: 'file-2', original_file_name: 'photo.png', download_file_name: 'photo.png' },
      ],
      folders: [],
      breadcrumbs: [],
      folder: null,
    });
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    expect(await screen.findByTestId('my-files-selection-bar')).toHaveTextContent('Выбрано: 2');

    fireEvent.change(screen.getByTestId('my-files-search-input'), { target: { value: 'photo' } });

    await waitFor(() => expect(screen.queryByTestId('my-files-selection-bar')).not.toBeInTheDocument());
    expect(screen.queryByText('report.txt')).not.toBeInTheDocument();
    expect(screen.getByText('photo.png')).toBeInTheDocument();
  });

  it('extends the retention of a finite file through the context menu dialog', async () => {
    mockListFiles.mockResolvedValue({ items: [readyFile], folders: [] });
    renderPage();
    await screen.findByText('report.txt');

    fireEvent.contextMenu(screen.getByTestId('my-files-card-file-1'));
    fireEvent.click(await screen.findByTestId('file-action-group-organize'));
    fireEvent.click(await screen.findByTestId('file-action-extend-retention'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/сейчас удалится/)).toBeInTheDocument();
    const confirm = within(dialog).getByTestId('my-files-retention-confirm');
    // Mandatory explicit choice: nothing is preselected, confirm stays disabled.
    expect(confirm).toBeDisabled();

    fireEvent.click(within(dialog).getByTestId('my-files-retention-option-7'));
    expect(confirm).toBeEnabled();
    expect(confirm).toHaveTextContent('Продлить на 7 дней');
    fireEvent.click(confirm);

    await waitFor(() => expect(mockUpdateRetention).toHaveBeenCalledWith(['file-1'], 7));
    await waitFor(() => expect(mockNotifySuccess).toHaveBeenCalledWith('Срок продлён для 1 файла.', expect.anything()));
  });

  it('hides the extend-retention menu item for forever files', async () => {
    mockListFiles.mockResolvedValue({
      items: [{
        ...readyFile, id: 'forever-1', original_file_name: 'keep.bin', download_file_name: 'keep.bin', retention_days: 0, expires_at: null,
      }],
      folders: [],
    });
    renderPage();
    await screen.findByText('keep.bin');

    fireEvent.contextMenu(screen.getByTestId('my-files-card-forever-1'));
    fireEvent.click(await screen.findByTestId('file-action-group-organize'));
    expect(screen.queryByTestId('file-action-extend-retention')).not.toBeInTheDocument();
  });

  it('does not offer bulk retention extension for forever files', async () => {
    mockListFiles.mockResolvedValue({
      items: [{
        ...readyFile, id: 'forever-1', original_file_name: 'keep.bin', download_file_name: 'keep.bin', retention_days: 0, expires_at: null,
      }],
      folders: [],
    });
    renderPage();
    await screen.findByText('keep.bin');

    fireEvent.click(screen.getByTestId('my-files-select-all'));
    expect(await screen.findByTestId('my-files-selection-bar')).toHaveTextContent('Выбрано: 1');
    expect(screen.queryByTestId('my-files-bulk-retention')).not.toBeInTheDocument();
    expect(mockUpdateRetention).not.toHaveBeenCalled();
  });

});
