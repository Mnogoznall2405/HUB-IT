import { fireEvent, render, waitFor } from '@testing-library/react-native';
import * as api from '../../api/notificationApi';
import { NativeNotificationsSettingsScreen } from './NativeNotificationsSettingsScreen';

let mockOffline = false;
const mockExecute = jest.fn(async () => ({ status: 'registered' }));
jest.mock('../../auth/AuthContext', () => ({ useAuth: () => ({ offlineMode: mockOffline }) }));
jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));
jest.mock('../../native/useNativeCommands', () => ({ useNativeCommands: () => ({ execute: mockExecute }) }));
jest.mock('../../api/notificationApi', () => ({
  getNotificationPreferences: jest.fn(),
  updateNotificationPreferences: jest.fn(),
}));

const enabledChannels = {
  mail: true,
  tasks: true,
  docflow: true,
  task_email: true,
  announcements: true,
  my_files: true,
  chat: true,
  chat_direct: true,
  chat_group: true,
  chat_task: true,
  chat_ai: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockOffline = false;
  (api.getNotificationPreferences as jest.Mock).mockResolvedValue({ channels: enabledChannels });
  (api.updateNotificationPreferences as jest.Mock).mockImplementation(async (patch: Record<string, boolean>) => ({
    channels: { ...enabledChannels, ...patch },
  }));
});

function channelSwitch(view: Awaited<ReturnType<typeof render>>, label: string) {
  return view.getByRole('switch', { name: label });
}

describe('NativeNotificationsSettingsScreen', () => {
  it('shows the My Files expiry channel and saves only my_files', async () => {
    const view = await render(<NativeNotificationsSettingsScreen />);

    const filesSwitch = await waitFor(() => channelSwitch(view, 'Мои файлы'));
    expect(filesSwitch).toBeChecked();
    expect(view.getByText('Истечение срока хранения файлов')).toBeTruthy();

    await fireEvent(filesSwitch, 'valueChange', false);

    await waitFor(() => {
      expect(api.updateNotificationPreferences).toHaveBeenCalledWith({ my_files: false });
    });
    expect(filesSwitch).not.toBeChecked();
    expect(channelSwitch(view, 'Лента компании')).toBeChecked();
    await view.unmount();
  });

  it('shows the ИИ-агенты toggle and saves only chat_ai', async () => {
    const view = await render(<NativeNotificationsSettingsScreen />);

    const aiSwitch = await waitFor(() => channelSwitch(view, 'ИИ-агенты'));
    expect(aiSwitch).toBeChecked();

    await fireEvent(aiSwitch, 'valueChange', false);

    await waitFor(() => {
      expect(api.updateNotificationPreferences).toHaveBeenCalledWith({ chat_ai: false });
    });
    expect(aiSwitch).not.toBeChecked();
    // Other chat categories stay enabled.
    expect(channelSwitch(view, 'Личные сообщения')).toBeChecked();
    await view.unmount();
  });

  it('master chat switch turns chat_ai off optimistically', async () => {
    (api.updateNotificationPreferences as jest.Mock).mockResolvedValue({
      channels: { ...enabledChannels, chat: false, chat_direct: false, chat_group: false, chat_task: false, chat_ai: false },
    });
    const view = await render(<NativeNotificationsSettingsScreen />);

    const master = await waitFor(() => channelSwitch(view, 'Получать уведомления о чатах'));
    await fireEvent(master, 'valueChange', false);

    await waitFor(() => {
      expect(api.updateNotificationPreferences).toHaveBeenCalledWith({ chat: false });
    });
    expect(channelSwitch(view, 'ИИ-агенты')).not.toBeChecked();
    await view.unmount();
  });
});
