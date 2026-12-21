import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockGetEditorConfig,
  mockGetViewConfig,
  mockListCollaborators,
  mockSetCollaborators,
  mockListVersions,
  mockRestoreVersion,
  mockDownloadVersion,
  mockSetVersionPin,
  mockGetUsers,
  mockListGroups,
  mockListGroupMembers,
  mockListFolderCollaborators,
  mockSetFolderCollaborators,
  mockRequestCheckpoint,
} = vi.hoisted(() => ({
  mockGetEditorConfig: vi.fn(),
  mockGetViewConfig: vi.fn(),
  mockListCollaborators: vi.fn(),
  mockSetCollaborators: vi.fn(),
  mockListVersions: vi.fn(),
  mockRestoreVersion: vi.fn(),
  mockDownloadVersion: vi.fn(),
  mockGetUsers: vi.fn(),
  mockListGroups: vi.fn(),
  mockListGroupMembers: vi.fn(),
  mockListFolderCollaborators: vi.fn(),
  mockSetFolderCollaborators: vi.fn(),
  mockRequestCheckpoint: vi.fn(),
  mockSetVersionPin: vi.fn(),
}));

vi.mock('../../api/myFilesOffice', () => ({
  myFilesOfficeAPI: {
    getEditorConfig: mockGetEditorConfig,
    getViewConfig: mockGetViewConfig,
    listCollaborators: mockListCollaborators,
    setCollaborators: mockSetCollaborators,
    listVersions: mockListVersions,
    restoreVersion: mockRestoreVersion,
    downloadVersion: mockDownloadVersion,
    setVersionPin: mockSetVersionPin,
    listGroups: mockListGroups,
    listGroupMembers: mockListGroupMembers,
    listFolderCollaborators: mockListFolderCollaborators,
    setFolderCollaborators: mockSetFolderCollaborators,
    requestCheckpoint: mockRequestCheckpoint,
  },
}));

vi.mock('../../api/chatDirectory', () => ({
  default: { getUsers: mockGetUsers },
}));

import MyFilesCollaboratorsDialog from './MyFilesCollaboratorsDialog';
import MyFilesOfficeEditorDialog from './MyFilesOfficeEditorDialog';
import MyFilesVersionsDialog from './MyFilesVersionsDialog';

describe('My Files co-editing dialogs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListGroups.mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    delete window.DocsAPI;
    vi.useRealTimers();
  });

  it('grants a whole folder to a colleague with a chosen role and saves it through the folder endpoint', async () => {
    mockListFolderCollaborators.mockResolvedValue({ items: [] });
    mockGetUsers.mockResolvedValue({ items: [{ id: 9, username: 'petrov', full_name: 'Петров Пётр' }] });
    mockSetFolderCollaborators.mockResolvedValue({ items: [] });
    const onClose = vi.fn();

    render(<MyFilesCollaboratorsDialog open folder={{ id: 'fo1', name: 'Проект' }} onClose={onClose} onShareLink={vi.fn()} />);

    await screen.findByText('Прямые приглашения не добавлены.');
    expect(screen.getByText(/в том числе добавленные позже/)).toBeInTheDocument();
    expect(screen.queryByTestId('my-files-collaborators-copy-link')).not.toBeInTheDocument();
    const input = screen.getByLabelText('Добавить пользователя');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'петр' } });
    fireEvent.click(await screen.findByText('Петров Пётр (petrov)', {}, { timeout: 2000 }));
    fireEvent.click(screen.getByTestId('my-files-collaborators-save'));

    await waitFor(() => expect(mockSetFolderCollaborators).toHaveBeenCalledWith('fo1', [{ user_id: 9, role: 'edit' }]));
    expect(mockSetCollaborators).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it('adds a found colleague to the existing collaborators and saves the whole list', async () => {
    mockListCollaborators.mockResolvedValue({ items: [{ user_id: 5, username: 'ivanov', full_name: 'Иванов Иван', role: 'comment' }] });
    mockGetUsers.mockResolvedValue({ items: [{ id: 9, username: 'petrov', full_name: 'Петров Пётр' }] });
    mockSetCollaborators.mockResolvedValue({ items: [] });
    const onClose = vi.fn();

    render(<MyFilesCollaboratorsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={onClose} />);

    await screen.findByText('Иванов Иван');
    const input = screen.getByLabelText('Добавить пользователя');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'петр' } });
    await waitFor(() => expect(mockGetUsers).toHaveBeenCalledWith({ q: 'петр', limit: 20 }));
    fireEvent.click(await screen.findByText('Петров Пётр (petrov)', {}, { timeout: 2000 }));
    fireEvent.click(screen.getByTestId('my-files-collaborators-save'));

    await waitFor(() => expect(mockSetCollaborators).toHaveBeenCalledWith('f1', [
      { user_id: 5, role: 'comment' },
      { user_id: 9, role: 'edit' },
    ]));
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it('blocks saving while a disabled account keeps its invitation until it is explicitly removed', async () => {
    mockListCollaborators.mockResolvedValue({
      items: [
        { user_id: 5, username: 'ivanov', full_name: 'Иванов Иван', role: 'edit', is_active: false },
        { user_id: 6, username: 'petrova', full_name: 'Петрова Анна', role: 'view', is_active: true },
      ],
    });
    mockSetCollaborators.mockResolvedValue({ items: [] });
    const onClose = vi.fn();

    render(<MyFilesCollaboratorsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={onClose} />);

    await screen.findByText('Иванов Иван');
    expect(screen.getByTestId('my-files-collaborator-inactive-5')).toHaveTextContent('Учётная запись отключена');
    expect(screen.getByTestId('my-files-collaborators-inactive-warning')).toBeInTheDocument();
    // The disabled account shows its role as plain text — no picker to fiddle with.
    expect(screen.queryByLabelText('Роль: Иванов Иван (ivanov)')).not.toBeInTheDocument();
    // The active colleague keeps a working picker.
    expect(screen.getByLabelText('Роль: Петрова Анна (petrova)')).toBeInTheDocument();

    const save = screen.getByTestId('my-files-collaborators-save');
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(mockSetCollaborators).not.toHaveBeenCalled();

    // Explicit removal is the only way through: afterwards the payload carries
    // just the active member, and nothing auto-filters the list meanwhile.
    fireEvent.click(screen.getByLabelText('Убрать Иванов Иван (ivanov)'));
    await waitFor(() => expect(screen.getByTestId('my-files-collaborators-save')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('my-files-collaborators-save'));

    await waitFor(() => expect(mockSetCollaborators).toHaveBeenCalledWith('f1', [{ user_id: 6, role: 'view' }]));
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it('counts a role-only change as unsaved work and saves the new role', async () => {
    mockListCollaborators.mockResolvedValue({
      items: [{ user_id: 5, username: 'ivanov', full_name: 'Иванов Иван', role: 'view', is_active: true }],
    });
    mockSetCollaborators.mockResolvedValue({ items: [] });

    render(<MyFilesCollaboratorsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);

    await screen.findByText('Иванов Иван');
    expect(screen.queryByTestId('my-files-collaborators-changes')).not.toBeInTheDocument();

    fireEvent.mouseDown(screen.getByLabelText('Роль: Иванов Иван (ivanov)'));
    fireEvent.click(await screen.findByRole('option', { name: /Комментарии/ }));

    expect(await screen.findByTestId('my-files-collaborators-changes')).toHaveTextContent('изменено ролей: 1');
    fireEvent.click(screen.getByTestId('my-files-collaborators-save'));

    await waitFor(() => expect(mockSetCollaborators).toHaveBeenCalledWith('f1', [{ user_id: 5, role: 'comment' }]));
  });

  it('adds the members of a chosen group once and keeps people already on the list', async () => {
    mockListCollaborators.mockResolvedValue({ items: [{ user_id: 5, username: 'ivanov', full_name: 'Иванов Иван' }] });
    mockListGroups.mockResolvedValue({ items: [{ id: 'it', name: 'ИТ-отдел', members_count: 2 }] });
    mockListGroupMembers.mockResolvedValue({ items: [
      { user_id: 5, username: 'ivanov', full_name: 'Иванов Иван' },
      { user_id: 7, username: 'sidorov', full_name: 'Сидоров Сидор' },
    ] });
    mockSetCollaborators.mockResolvedValue({ items: [] });

    render(<MyFilesCollaboratorsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);

    await screen.findByText('Иванов Иван');
    fireEvent.mouseDown(await screen.findByLabelText('Добавить группу целиком'));
    fireEvent.click(await screen.findByText('ИТ-отдел (2)'));
    fireEvent.click(screen.getByTestId('my-files-collaborators-add-group'));
    await screen.findByText('Сидоров Сидор');
    fireEvent.click(screen.getByTestId('my-files-collaborators-save'));

    await waitFor(() => expect(mockSetCollaborators).toHaveBeenCalledWith('f1', [
      { user_id: 5, role: 'edit' },
      { user_id: 7, role: 'edit' },
    ]));
  });

  it('hands the file to the page when the owner asks for the one shared link', async () => {
    mockListCollaborators.mockResolvedValue({ items: [] });
    const onShareLink = vi.fn();
    const file = { id: 'f1', original_file_name: 'plan.docx' };

    render(<MyFilesCollaboratorsDialog open file={file} onClose={vi.fn()} onShareLink={onShareLink} />);

    fireEvent.click(await screen.findByTestId('my-files-collaborators-copy-link'));
    expect(onShareLink).toHaveBeenCalledWith(file);
  });

  it('lists the history like Google Docs: the current version first, grouped by day, with the author of each', async () => {
    const now = new Date();
    const earlier = new Date(now.getFullYear() - 1, 2, 5, 9, 30).toISOString();
    mockListVersions.mockResolvedValue({
      items: [{
        id: 'v1', version_no: 1, size_bytes: 2048, replaced_by: 'petrov', replaced_at: now.toISOString(), author: 'ivanov', authored_at: earlier,
      }],
      current: { author: 'petrov', authored_at: now.toISOString(), size_bytes: 4096 },
    });

    render(<MyFilesVersionsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);

    const current = await screen.findByTestId('my-files-version-current');
    expect(current).toHaveTextContent('Текущая версия');
    expect(current).toHaveTextContent('petrov');
    expect(screen.getByText('Сегодня')).toBeTruthy();
    expect(screen.getByTestId('my-files-version-1')).toHaveTextContent('ivanov');
    expect(screen.getByText(/5 марта \d{4}/)).toBeTruthy();
    expect(screen.queryByTestId('my-files-version-download-current')).toBeNull();
  });

  it('shows the server reason when a version cannot be restored and keeps the dialog open', async () => {
    mockListVersions.mockResolvedValue({
      items: [{ id: 'v1', version_no: 1, size_bytes: 2048, replaced_by: 'petrov', replaced_at: '2026-11-02T10:00:00Z' }],
    });
    mockRestoreVersion.mockRejectedValue({ response: { data: { detail: 'Файл занят' } } });
    const onClose = vi.fn();

    render(<MyFilesVersionsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={onClose} />);

    fireEvent.click(await screen.findByTestId('my-files-version-restore-1'));

    expect(await screen.findByText('Файл занят')).toBeTruthy();
    expect(mockRestoreVersion).toHaveBeenCalledWith('f1', 'v1');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('saves a retired version under the file name sent by the server', async () => {
    mockListVersions.mockResolvedValue({
      items: [{ id: 'v1', version_no: 1, size_bytes: 2048, replaced_by: 'petrov', replaced_at: '2026-11-02T10:00:00Z' }],
    });
    mockDownloadVersion.mockResolvedValue({
      data: new Blob(['old']),
      headers: { 'content-disposition': "attachment; filename*=UTF-8''plan%20(%D0%B2%D0%B5%D1%80%D1%81%D0%B8%D1%8F%201).docx" },
    });
    URL.createObjectURL = vi.fn(() => 'blob:version');
    URL.revokeObjectURL = vi.fn();
    const saved = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordDownload() {
      saved.push(this.download);
    });

    render(<MyFilesVersionsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('my-files-version-download-1'));

    await waitFor(() => expect(saved).toEqual(['plan (версия 1).docx']));
    expect(mockDownloadVersion).toHaveBeenCalledWith('f1', 'v1');
    click.mockRestore();
  });

  it('pins a version through the accessible toggle and shows the pinned label after success', async () => {
    mockListVersions.mockResolvedValue({
      items: [{ id: 'v1', version_no: 1, size_bytes: 2048, replaced_by: 'petrov', replaced_at: '2026-11-02T10:00:00Z', pinned: false }],
      can_pin: true,
    });
    mockSetVersionPin.mockResolvedValue(undefined);

    render(<MyFilesVersionsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);

    const toggle = await screen.findByRole('button', { name: 'Закрепить версию 1' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('Закреплена')).not.toBeInTheDocument();
    fireEvent.click(toggle);

    await waitFor(() => expect(mockSetVersionPin).toHaveBeenCalledWith('f1', 'v1', true));
    expect(await screen.findByTestId('my-files-version-pinned-1')).toHaveTextContent('Закреплена');
    expect(screen.getByRole('button', { name: 'Открепить версию 1' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the pinned label when unpinning fails', async () => {
    mockListVersions.mockResolvedValue({
      items: [{ id: 'v1', version_no: 1, size_bytes: 2048, replaced_by: 'petrov', replaced_at: '2026-11-02T10:00:00Z', pinned: true }],
      can_pin: true,
    });
    mockSetVersionPin.mockRejectedValue({ response: { data: { detail: 'Version not found' } } });

    render(<MyFilesVersionsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Открепить версию 1' }));

    await waitFor(() => expect(mockSetVersionPin).toHaveBeenCalledWith('f1', 'v1', false));
    expect(await screen.findByText('Version not found')).toBeInTheDocument();
    // Неудача не снимает признак: версия по-прежнему числится закреплённой.
    expect(screen.getByTestId('my-files-version-pinned-1')).toHaveTextContent('Закреплена');
    expect(screen.getByRole('button', { name: 'Открепить версию 1' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows no pin control when the server does not grant can_pin', async () => {
    mockListVersions.mockResolvedValue({
      items: [{ id: 'v1', version_no: 1, size_bytes: 2048, replaced_by: 'petrov', replaced_at: '2026-11-02T10:00:00Z', pinned: true }],
    });

    render(<MyFilesVersionsDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);

    await screen.findByTestId('my-files-version-1');
    // «Закреплена» остаётся информационной меткой, но управлять закреплением нельзя.
    expect(screen.getByTestId('my-files-version-pinned-1')).toHaveTextContent('Закреплена');
    expect(screen.queryByRole('button', { name: /^(Закрепить|Открепить) версию/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('my-files-version-pin-1')).not.toBeInTheDocument();
  });

  it('falls back to the isolated viewer when the editing session is refused with 403', async () => {
    // Role separation contract, client side: a view-role user opening the editor
    // endpoint is refused by the backend; the dialog must degrade to the isolated
    // read-only viewer surface instead of an error - and the editing frame with its
    // session key must never mount.
    const destroyEditor = vi.fn();
    const DocEditor = vi.fn(() => ({ destroyEditor }));
    window.DocsAPI = { DocEditor };
    mockGetEditorConfig.mockRejectedValue({ response: { status: 403 } });
    mockGetViewConfig.mockResolvedValue({
      config: { documentType: 'word', document: { key: 'view-f1-blob1' }, token: 'signed-view' },
      role: 'view',
      public_path: '/onlyoffice',
    });

    render(<MyFilesOfficeEditorDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);

    await screen.findByTestId('my-files-office-viewonly');
    expect(screen.queryByTestId('my-files-office-editor')).not.toBeInTheDocument();
    // Exactly one frame mounts, and it carries the ISOLATED viewer configuration -
    // never a session key, never editing credentials.
    await waitFor(() => expect(DocEditor).toHaveBeenCalledTimes(1));
    const [, options] = DocEditor.mock.calls[0];
    expect(options).toMatchObject({ token: 'signed-view', document: { key: 'view-f1-blob1' } });
    expect(String(options.document.key)).not.toMatch(/^k1/);
  });

  it('clears the viewer fallback when a different file opens as an editing session', async () => {
    // The hook is reused across files inside one dialog mount. A viewer fallback
    // earned for file A must never stick to file B: the editing host has to be back
    // in the DOM before the SDK mounts into it, or the editor silently never starts.
    const destroyEditor = vi.fn();
    const DocEditor = vi.fn(() => ({ destroyEditor }));
    window.DocsAPI = { DocEditor };
    mockGetEditorConfig.mockRejectedValueOnce({ response: { status: 403 } });
    mockGetViewConfig.mockResolvedValue({
      config: { documentType: 'word', document: { key: 'view-f1-blob1' }, token: 'signed-view' },
      role: 'view',
      public_path: '/onlyoffice',
    });

    const { rerender } = render(
      <MyFilesOfficeEditorDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />,
    );
    await screen.findByTestId('my-files-office-viewonly');

    // File B: the user is an editor here - the session config succeeds.
    mockGetEditorConfig.mockResolvedValue({
      config: { documentType: 'word', document: { key: 'k2' }, token: 'signed-edit' },
      role: 'edit',
      capabilities: {},
      public_path: '/onlyoffice',
    });
    rerender(<MyFilesOfficeEditorDialog open file={{ id: 'f2', original_file_name: 'other.docx' }} onClose={vi.fn()} />);

    await screen.findByTestId('my-files-office-editor');
    expect(screen.queryByTestId('my-files-office-viewonly')).not.toBeInTheDocument();
    // The viewer frame for file A is a DocEditor instance too; the meaningful assertion
    // is that file B's editing session - and only it - mounts with the editing credentials.
    await waitFor(() => {
      const editMounts = DocEditor.mock.calls.filter(([, opts]) => opts?.document?.key === 'k2');
      expect(editMounts).toHaveLength(1);
    });
    const editMount = DocEditor.mock.calls.find(([, opts]) => opts?.document?.key === 'k2');
    expect(editMount[1]).toMatchObject({ token: 'signed-edit' });
  });

  it('keeps the access error when both the session and the viewer surface are refused', async () => {
    // A 403 that is NOT the view-role case (no read access at all) must not be masked:
    // the viewer fallback fails identically and the honest error surfaces.
    const DocEditor = vi.fn(() => ({ destroyEditor: vi.fn() }));
    window.DocsAPI = { DocEditor };
    mockGetEditorConfig.mockRejectedValue({ response: { status: 403 } });
    mockGetViewConfig.mockRejectedValue({ response: { status: 404 } });

    render(<MyFilesOfficeEditorDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);

    await screen.findByText(/Доступ к документу изменён или файл больше недоступен/);
    expect(screen.queryByTestId('my-files-office-viewonly')).not.toBeInTheDocument();
    expect(DocEditor).not.toHaveBeenCalled();
  });

  it('starts the editor with the server config and destroys it when the dialog closes', async () => {
    const destroyEditor = vi.fn();
    const DocEditor = vi.fn(() => ({ destroyEditor }));
    window.DocsAPI = { DocEditor };
    mockGetEditorConfig.mockResolvedValue({
      config: { documentType: 'word', token: 'signed', document: { key: 'k1' } },
      role: 'collaborator',
      public_path: '/onlyoffice',
    });

    const { rerender } = render(
      <MyFilesOfficeEditorDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />,
    );

    await waitFor(() => expect(DocEditor).toHaveBeenCalled());
    const [targetId, options] = DocEditor.mock.calls[0];
    expect(targetId).toBe('office-editor-f1');
    expect(options).toMatchObject({ token: 'signed', document: { key: 'k1' }, width: '100%', height: '100%' });

    rerender(<MyFilesOfficeEditorDialog open={false} file={null} onClose={vi.fn()} />);
    await waitFor(() => expect(destroyEditor).toHaveBeenCalled());
  });

  it('checkpoints unsaved changes on the configured interval only after real edits', async () => {
    vi.useFakeTimers();
    const destroyEditor = vi.fn();
    let events = {};
    const DocEditor = vi.fn((id, options) => { events = options.events; return { destroyEditor }; });
    window.DocsAPI = { DocEditor };
    mockGetEditorConfig.mockResolvedValue({
      config: { documentType: 'word', token: 'signed', document: { key: 'k1' } },
      role: 'owner',
      public_path: '/onlyoffice',
      checkpoint_interval_sec: 60,
    });
    mockRequestCheckpoint.mockResolvedValue({ result: 'requested' });

    render(<MyFilesOfficeEditorDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(DocEditor).toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(mockRequestCheckpoint).not.toHaveBeenCalled();

    act(() => {
      events.onDocumentStateChange({ data: true });
      events.onDocumentStateChange({ data: false });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(mockRequestCheckpoint).toHaveBeenCalledTimes(1);
    expect(mockRequestCheckpoint).toHaveBeenCalledWith('f1');
  });

  it('tells the user when the document server cannot be reached', async () => {
    mockGetEditorConfig.mockRejectedValue({ response: { data: { detail: 'Совместное редактирование не настроено' } } });

    render(<MyFilesOfficeEditorDialog open file={{ id: 'f1', original_file_name: 'plan.docx' }} onClose={vi.fn()} />);

    expect(await screen.findByText('Совместное редактирование не настроено')).toBeTruthy();
  });
});
