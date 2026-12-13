import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { useLocalSearchParams } from 'expo-router';
import { Alert } from 'react-native';
import * as mailApi from '../../api/mailApi';
import * as mailboxApi from '../../api/mailMailboxesApi';
import { NativeMailFoldersScreen } from './NativeMailFoldersScreen';

let mockPermissions = ['mail.access'];
let mockOfflineMode = false;

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    offlineMode: mockOfflineMode,
    hasPermission: (permission: string) => mockPermissions.includes(permission),
  }),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'system' } }),
}));

jest.mock('../../api/mailMailboxesApi', () => ({ listMailboxes: jest.fn() }));
jest.mock('../../api/mailApi', () => ({
  getMailFolderTree: jest.fn(),
  createMailFolder: jest.fn(),
  renameMailFolder: jest.fn(),
  deleteMailFolder: jest.fn(),
  setMailFolderFavorite: jest.fn(),
}));

const customFolder = {
  id: 'custom-projects',
  label: 'Проекты',
  scope: 'mailbox',
  unread: 2,
  is_favorite: false,
  can_rename: true,
  can_delete: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPermissions = ['mail.access'];
  mockOfflineMode = false;
  (useLocalSearchParams as jest.Mock).mockReturnValue({ mailboxId: 'box-1' });
  (mailboxApi.listMailboxes as jest.Mock).mockResolvedValue([
    { id: 'box-1', label: 'Рабочая почта', is_primary: true, is_active: true },
  ]);
  (mailApi.getMailFolderTree as jest.Mock).mockResolvedValue({
    items: [
      { id: 'inbox', label: 'Входящие', well_known_key: 'inbox', scope: 'mailbox' },
      customFolder,
    ],
  });
  (mailApi.createMailFolder as jest.Mock).mockResolvedValue(customFolder);
  (mailApi.renameMailFolder as jest.Mock).mockResolvedValue(customFolder);
  (mailApi.deleteMailFolder as jest.Mock).mockResolvedValue({ ok: true });
  (mailApi.setMailFolderFavorite as jest.Mock).mockResolvedValue({ ...customFolder, is_favorite: true });
});

it('creates a root and nested custom folder through the native dialog', async () => {
  const view = await render(<NativeMailFoldersScreen />);
  await waitFor(() => expect(view.getByTestId('native-mail-managed-folder-custom-projects')).toBeTruthy());

  await act(async () => {
    fireEvent.press(view.getByTestId('native-mail-folder-create'));
  });
  await waitFor(() => expect(view.getByTestId('native-mail-folder-dialog')).toBeTruthy());
  await act(async () => {
    fireEvent.changeText(view.getByTestId('native-mail-folder-name'), 'Новая папка');
  });
  await act(async () => {
    fireEvent.press(view.getByTestId('native-mail-folder-save'));
  });
  await waitFor(() => expect(mailApi.createMailFolder).toHaveBeenCalledWith({
    mailboxId: 'box-1',
    name: 'Новая папка',
    parentFolderId: '',
    scope: 'mailbox',
  }));
  await waitFor(() => expect(view.getByText('Папка создана.')).toBeTruthy());

  await act(async () => {
    fireEvent.press(view.getByTestId('native-mail-folder-child-custom-projects'));
  });
  await waitFor(() => expect(view.getByTestId('native-mail-folder-dialog')).toBeTruthy());
  await act(async () => {
    fireEvent.changeText(view.getByTestId('native-mail-folder-name'), '2026');
  });
  await act(async () => {
    fireEvent.press(view.getByTestId('native-mail-folder-save'));
  });
  await waitFor(() => expect(mailApi.createMailFolder).toHaveBeenLastCalledWith({
    mailboxId: 'box-1',
    name: '2026',
    parentFolderId: 'custom-projects',
    scope: 'mailbox',
  }));
});

it('renames and toggles favorite for a custom folder', async () => {
  const view = await render(<NativeMailFoldersScreen />);
  await waitFor(() => expect(view.getByTestId('native-mail-folder-rename-custom-projects')).toBeTruthy());

  await act(async () => {
    fireEvent.press(view.getByTestId('native-mail-folder-rename-custom-projects'));
  });
  await waitFor(() => expect(view.getByTestId('native-mail-folder-dialog')).toBeTruthy());
  await act(async () => {
    fireEvent.changeText(view.getByTestId('native-mail-folder-name'), 'Важные проекты');
  });
  await act(async () => {
    fireEvent.press(view.getByTestId('native-mail-folder-save'));
  });
  await waitFor(() => expect(mailApi.renameMailFolder).toHaveBeenCalledWith('custom-projects', 'box-1', 'Важные проекты'));

  fireEvent.press(view.getByTestId('native-mail-folder-favorite-custom-projects'));
  await waitFor(() => expect(mailApi.setMailFolderFavorite).toHaveBeenCalledWith('custom-projects', true, 'box-1'));
});

it('requires destructive confirmation before deleting a custom folder', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
    buttons?.find((button) => button.style === 'destructive')?.onPress?.();
  });
  const view = await render(<NativeMailFoldersScreen />);
  await waitFor(() => expect(view.getByTestId('native-mail-folder-delete-custom-projects')).toBeTruthy());

  fireEvent.press(view.getByTestId('native-mail-folder-delete-custom-projects'));

  expect(alert).toHaveBeenCalledWith(
    'Удалить папку «Проекты»?',
    expect.stringContaining('нельзя отменить'),
    expect.any(Array),
  );
  await waitFor(() => expect(mailApi.deleteMailFolder).toHaveBeenCalledWith('custom-projects', 'box-1'));
  alert.mockRestore();
});

it('disables folder mutations in offline mode', async () => {
  mockOfflineMode = true;
  const view = await render(<NativeMailFoldersScreen />);
  await waitFor(() => expect(view.getByText('Автономный режим: управление папками недоступно.')).toBeTruthy());
  expect(view.getByTestId('native-mail-folder-create').props.accessibilityState.disabled).toBe(true);
});

it('does not load protected folders without mail.access', async () => {
  mockPermissions = [];
  const view = await render(<NativeMailFoldersScreen />);
  await waitFor(() => expect(view.getByText('Нет доступа')).toBeTruthy());
  expect(mailApi.getMailFolderTree).not.toHaveBeenCalled();
});

it('opening mail folders offline must not start remote loads',async()=>{
  mockOfflineMode=true;
  const view = await render(<NativeMailFoldersScreen />);
  await act(async()=>{});
  expect(mailApi.getMailFolderTree).not.toHaveBeenCalled();
  expect(view.queryByText('Пользовательских папок нет')).toBeNull();
});


it('clears the previous mailbox immediately while switching and retries only the selected tree', async () => {
  const secondFolder = { ...customFolder, id: 'second-projects', label: 'Вторые проекты' };
  let rejectSecond!: (cause: Error) => void;
  (mailboxApi.listMailboxes as jest.Mock).mockResolvedValue([
    { id: 'box-1', label: 'Рабочая почта', is_primary: true, is_active: true },
    { id: 'box-2', label: 'Архивная почта', is_primary: false, is_active: true },
  ]);
  (mailApi.getMailFolderTree as jest.Mock).mockImplementation((mailboxId: string) => {
    if (mailboxId === 'box-2') return new Promise((_resolve, reject) => { rejectSecond = reject; });
    return Promise.resolve({ items: [customFolder] });
  });
  const view = await render(<NativeMailFoldersScreen />);
  await waitFor(() => expect(view.getByTestId('native-mail-managed-folder-custom-projects')).toBeTruthy());

  await act(async () => {
    fireEvent.press(view.getByTestId('native-mail-folders-mailbox-box-2'));
  });

  expect(view.queryByTestId('native-mail-managed-folder-custom-projects')).toBeNull();
  await act(async () => { rejectSecond(new Error('synthetic switch failure')); });
  expect(await view.findByText('Повторить загрузку')).toBeTruthy();
  (mailApi.getMailFolderTree as jest.Mock).mockImplementation((mailboxId: string) => Promise.resolve({
    items: [mailboxId === 'box-2' ? secondFolder : customFolder],
  }));
  await act(async () => {
    fireEvent.press(view.getByLabelText('Повторить загрузку'));
  });
  expect(await view.findByTestId('native-mail-managed-folder-second-projects')).toBeTruthy();
  expect(view.queryByTestId('native-mail-managed-folder-custom-projects')).toBeNull();
  expect(mailApi.getMailFolderTree).toHaveBeenLastCalledWith('box-2');
});

it('resolves the default mailbox once without a repeated mailbox list request', async () => {
  (useLocalSearchParams as jest.Mock).mockReturnValue({});
  const view = await render(<NativeMailFoldersScreen />);

  await waitFor(() => expect(view.getByTestId('native-mail-managed-folder-custom-projects')).toBeTruthy());
  expect(mailboxApi.listMailboxes).toHaveBeenCalledTimes(1);
  expect(mailApi.getMailFolderTree).toHaveBeenCalledTimes(1);
  expect(mailApi.getMailFolderTree).toHaveBeenCalledWith('box-1');
});

it('ignores a deferred delete confirmation after switching mailboxes', async () => {
  let destructive!: () => void;
  const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
    destructive = buttons?.find((button) => button.style === 'destructive')?.onPress || (() => undefined);
  });
  (mailboxApi.listMailboxes as jest.Mock).mockResolvedValue([
    { id: 'box-1', label: 'Рабочая почта', is_primary: true, is_active: true },
    { id: 'box-2', label: 'Архивная почта', is_primary: false, is_active: true },
  ]);
  (mailApi.getMailFolderTree as jest.Mock).mockImplementation((mailboxId: string) => Promise.resolve({
    items: [{ ...customFolder, id: `${mailboxId}-projects`, label: `${mailboxId} проекты` }],
  }));
  const view = await render(<NativeMailFoldersScreen />);
  await waitFor(() => expect(view.getByTestId('native-mail-folder-delete-box-1-projects')).toBeTruthy());

  fireEvent.press(view.getByTestId('native-mail-folder-delete-box-1-projects'));
  expect(alert).toHaveBeenCalled();
  await act(async () => {
    fireEvent.press(view.getByTestId('native-mail-folders-mailbox-box-2'));
  });
  await waitFor(() => expect(view.getByTestId('native-mail-managed-folder-box-2-projects')).toBeTruthy());
  const treeCallsBefore = (mailApi.getMailFolderTree as jest.Mock).mock.calls.length;

  await act(async () => { destructive(); });

  expect(mailApi.deleteMailFolder).not.toHaveBeenCalled();
  expect((mailApi.getMailFolderTree as jest.Mock).mock.calls.length).toBe(treeCallsBefore);
  alert.mockRestore();
});
