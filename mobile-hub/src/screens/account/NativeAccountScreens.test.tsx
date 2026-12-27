import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import { router } from 'expo-router';
import { NativeAdminHubScreen } from './NativeAdminHubScreen';
import { NativeAppearanceSettingsScreen } from './NativeAppearanceSettingsScreen';
import { NativeSettingsHubScreen } from './NativeSettingsHubScreen';
import { DEFAULT_PREFERENCES, type UserPreferences } from '../../preferences/preferenceNormalizers';

let mockAuth: {
  user: { id: number; username: string; role: string; permissions: string[] };
  hasPermission: (permission: string) => boolean;
};

let mockPreferences: {
  preferences: UserPreferences;
  loading: boolean;
  refreshPreferences: jest.Mock;
  savePreferences: jest.Mock;
};

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => mockAuth,
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => mockPreferences,
}));

function setAdminAuth() {
  mockAuth = {
    user: { id: 1, username: 'admin', role: 'admin', permissions: [] },
    hasPermission: () => false,
  };
}

describe('native account hubs', () => {
  beforeEach(() => {
    mockPreferences = {
      preferences: { ...DEFAULT_PREFERENCES },
      loading: false,
      refreshPreferences: jest.fn(),
      savePreferences: jest.fn(async (patch: Partial<UserPreferences>) => ({
        ...DEFAULT_PREFERENCES,
        ...patch,
      })),
    };
  });

  it('shows all five personal settings sections', async () => {
    setAdminAuth();
    const view = await render(<NativeSettingsHubScreen />);
    expect(view.getByTestId('native-settings-section-appearance')).toBeTruthy();
    expect(view.getByTestId('native-settings-section-notifications')).toBeTruthy();
    expect(view.getByTestId('native-settings-section-security')).toBeTruthy();
    expect(view.getByTestId('native-settings-section-app')).toBeTruthy();
    expect(view.getByTestId('native-settings-section-about')).toBeTruthy();
  });


  it('opens the offline center directly from the settings hub', async () => {
    setAdminAuth();
    const view = await render(<NativeSettingsHubScreen />);
    const row = view.getByTestId('native-settings-section-offline');
    expect(row).toBeTruthy();
    await fireEvent.press(row);
    expect(router.push).toHaveBeenCalledWith({ pathname: '/(shell)/menu/settings/app', params: { section: 'offline' } });
  });

  it('shows only native admin sections to an admin', async () => {
    setAdminAuth();
    const view = await render(<NativeAdminHubScreen />);
    expect(view.getByTestId('native-admin-section-users')).toBeTruthy();
    expect(view.getByTestId('native-admin-section-departments')).toBeTruthy();
    expect(view.getByTestId('native-admin-section-sessions')).toBeTruthy();
    expect(view.getByTestId('native-admin-section-ad-users')).toBeTruthy();
    expect(view.getByTestId('native-admin-section-ai-bots')).toBeTruthy();
    expect(view.getByTestId('native-admin-section-system')).toBeTruthy();
  });

  it('hides Users for an operator without settings.users.manage', async () => {
    mockAuth = {
      user: {
        id: 8,
        username: 'operator',
        role: 'operator',
        permissions: ['departments.manage'],
      },
      hasPermission: (permission) => permission === 'departments.manage',
    };
    const view = await render(<NativeAdminHubScreen />);
    expect(view.getByTestId('native-admin-section-departments')).toBeTruthy();
    expect(view.queryByTestId('native-admin-section-users')).toBeNull();
    expect(view.queryByTestId('native-admin-section-system')).toBeNull();
  });
});

describe('native appearance settings', () => {
  beforeEach(() => {
    mockAuth = {
      user: {
        id: 1,
        username: 'admin',
        role: 'admin',
        permissions: ['dashboard.read', 'tasks.read', 'chat.read', 'mail.access'],
      },
      hasPermission: () => true,
    };
    mockPreferences = {
      preferences: { ...DEFAULT_PREFERENCES },
      loading: false,
      refreshPreferences: jest.fn(),
      savePreferences: jest.fn(async (patch: Partial<UserPreferences>) => ({
        ...DEFAULT_PREFERENCES,
        ...patch,
      })),
    };
  });

  it('previews and saves the explicit navigation order', async () => {
    mockPreferences.preferences.mobile_bottom_nav_items = ['/dashboard', '/tasks'];
    const view = await render(<NativeAppearanceSettingsScreen />);
    expect(within(view.getByTestId('native-nav-preview')).getByText('ИИ')).toBeTruthy();
    expect(view.getByTestId('native-nav-item-dashboard')).toBeChecked();
    expect(view.getByTestId('native-nav-move-0--1')).toBeDisabled();
    await fireEvent.press(view.getByTestId('native-nav-move-1--1'));
    expect(mockPreferences.savePreferences).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: 'Сохранить меню' }));
    await waitFor(() => expect(mockPreferences.savePreferences).toHaveBeenCalledWith({ mobile_bottom_nav_items: ['/tasks', '/dashboard'] }));
  });

  it('keeps the menu draft on failure and only offers save for an actual change', async () => {
    mockPreferences.preferences.mobile_bottom_nav_items = ['/dashboard'];
    const view = await render(<NativeAppearanceSettingsScreen />);
    const save = () => view.getByRole('button', { name: 'Сохранить меню' });
    expect(view.queryByLabelText('Сохранить меню')).toBeNull();
    await fireEvent.press(view.getByTestId('native-nav-item-dashboard'));
    expect(save()).toBeDisabled();
    expect(view.getByText('Выберите хотя бы один раздел')).toBeTruthy();
    await fireEvent.press(view.getByTestId('native-nav-item-tasks'));
    mockPreferences.savePreferences.mockRejectedValueOnce(new Error('Ошибка сохранения'));
    await fireEvent.press(save());
    expect(view.getByTestId('native-nav-item-tasks')).toBeChecked();
    expect(save()).toBeEnabled();
    await fireEvent.press(save());
    expect(mockPreferences.savePreferences).toHaveBeenLastCalledWith({ mobile_bottom_nav_items: ['/tasks'] });
    expect(await view.findByText('Нижнее меню сохранено.')).toBeTruthy();
    expect(view.queryByLabelText('Сохранить меню')).toBeNull();
  });

  it('saves the selected theme immediately', async () => {
    const view = await render(<NativeAppearanceSettingsScreen />);
    await act(async () => {
      fireEvent.press(view.getByTestId('native-theme-dark'));
    });
    await waitFor(() => {
      expect(mockPreferences.savePreferences).toHaveBeenCalledWith({ theme_mode: 'dark' });
    });
  });
});
