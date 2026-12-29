import { act, fireEvent, render } from '@testing-library/react-native';
import { Dimensions } from 'react-native';
import { createContext } from 'react';
import { router } from 'expo-router';
import * as dashboardFormat from '../../dashboard/dashboardFormat';
import { NativeMenuScreen } from './NativeMenuScreen';
import { openPortalPath } from '../../navigation/moduleRegistry';
import { hasPendingMobileUpdate } from '../../updates/useMobileUpdater';

const mockInstallUpdate = jest.fn(async () => undefined);
const mockOpenInstallerSettings = jest.fn(async () => undefined);
const mockUpdaterState = {
  status: 'current',
  currentVersion: '1.1.20',
  currentBuild: '22',
  feed: null as null | { version: string; versionCode: number; sizeBytes: number },
  progress: 0,
  bytesWritten: 0,
  totalBytes: 0,
  message: '',
  canOpenInstallerSettings: false,
};
const mockUpdateContext = createContext(mockUpdaterState);

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 7, username: 'kozlovskii_me', full_name: 'Максим Козловский', role: 'admin' },
    hasPermission: () => true,
    logout: jest.fn(async () => undefined),
  }),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));

jest.mock('../../navigation/useNativeBottomNavInset', () => ({
  useNativeBottomNavInset: () => 72,
}));

jest.mock('../../navigation/moduleRegistry', () => ({
  openPortalPath: jest.fn(),
}));

jest.mock('../../updates/useMobileUpdater', () => ({
  ...jest.requireActual('../../updates/useMobileUpdater'),
  useMobileUpdater: () => ({
    state: require('react').useContext(mockUpdateContext),
    installUpdate: mockInstallUpdate,
    openInstallerSettings: mockOpenInstallerSettings,
  }),
}));

describe('NativeMenuScreen', () => {
  beforeEach(() => {
    Object.assign(mockUpdaterState, {
      status: 'current',
      feed: null,
      progress: 0,
      bytesWritten: 0,
      totalBytes: 0,
      message: '',
      canOpenInstallerSettings: false,
    });
  });

  it('uses profile-first grouped rows instead of the old app grid', async () => {
    const view = await render(<NativeMenuScreen />);

    expect(view.getByText('Максим Козловский')).toBeTruthy();
    expect(view.getByText('Аккаунт')).toBeTruthy();
    expect(view.getByText('Работа')).toBeTruthy();
    expect(view.getByText('Инструменты')).toBeTruthy();
    expect(view.getByText('Система')).toBeTruthy();
    expect(view.queryByTestId('mobile-menu-app-grid')).toBeNull();
  });

  it('keeps native account and module navigation available', async () => {
    const view = await render(<NativeMenuScreen />);

    await fireEvent.press(view.getByLabelText('Открыть настройки'));
    expect(router.push).toHaveBeenCalledWith('/(shell)/menu/settings');

    await fireEvent.press(view.getByLabelText('Открыть Задачи'));
    expect(openPortalPath).toHaveBeenCalledWith('/tasks');
  });

  it('finds modules or offline settings locally and clears a failed search', async () => {
    const view = await render(<NativeMenuScreen />);
    const search = view.getByLabelText('Поиск по меню');
    await fireEvent.changeText(search, '  ЗаДаЧ ');
    expect(view.queryByTestId('mobile-menu-profile-card')).toBeNull();
    expect(view.getByLabelText('Открыть Задачи')).toBeTruthy();
    expect(view.queryByLabelText('Открыть настройки')).toBeNull();
    await fireEvent.changeText(search, 'нет-такого-раздела');
    expect(view.getByText(/Раздел не найден/)).toBeTruthy();
    await fireEvent.changeText(search, 'без сети');
    await fireEvent.press(view.getByLabelText('Офлайн-данные и очередь отправки'));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/(shell)/menu/settings/app', params: { section: 'offline' } });
    await fireEvent.press(view.getByLabelText('Очистить поиск'));
    expect(view.getByTestId('mobile-menu-profile-card')).toBeTruthy();
    expect(view.getByLabelText('Открыть настройки')).toBeTruthy();
  });

  it('finds the visible drive name and account and assistant actions', async () => {
    const view = await render(<NativeMenuScreen />);
    const search = view.getByLabelText('Поиск по меню');
    await fireEvent.changeText(search, 'Мой диск');
    expect(view.getByLabelText('Открыть Мои файлы')).toBeTruthy();
    await fireEvent.changeText(search, 'OpenCode');
    expect(view.getByLabelText('Открыть OpenCode')).toBeTruthy();
    await fireEvent.changeText(search, 'Профиль');
    expect(view.getByTestId('mobile-menu-profile-card')).toBeTruthy();
    await fireEvent.changeText(search, 'Выйти');
    expect(view.getByTestId('mobile-menu-action-logout')).toBeTruthy();
  });

  it('shows the compact update action only when a newer APK is available', async () => {
    Object.assign(mockUpdaterState, {
      status: 'available',
      feed: { version: '1.1.21', versionCode: 23, sizeBytes: 64 * 1024 * 1024 },
      totalBytes: 64 * 1024 * 1024,
    });
    expect(hasPendingMobileUpdate(mockUpdaterState as never)).toBe(true);
    const view = await render(<NativeMenuScreen />);

    expect(view.getByTestId('mobile-menu-update')).toBeTruthy();
    expect(view.getByText('Версия 1.1.21 · 64 МБ')).toBeTruthy();
    await fireEvent.press(view.getByTestId('mobile-menu-update'));
    expect(mockInstallUpdate).toHaveBeenCalled();
  });

  it('keeps menu search and profile stable as the keyboard moves, and reflows for a different width', async () => {
    const original = Dimensions.get('window');
    const subtitle = jest.spyOn(dashboardFormat, 'getAccountSubtitle');
    const normal = { ...original, width: 400, fontScale: 1, height: 800 };
    try {
      Dimensions.set({ window: normal });
      const view = await render(<NativeMenuScreen />);
      await fireEvent.changeText(view.getByLabelText('Поиск по меню'), 'Профиль');
      subtitle.mockClear();
      for (const height of [720, 600, 480, 600, 720, 800]) {
        await act(async () => { Dimensions.set({ window: { ...normal, height } }); });
      }
      const repeats = subtitle.mock.calls.length;
      subtitle.mockClear();
      await act(async () => { Dimensions.set({ window: { ...normal, width: 245 } }); });
      expect(subtitle).toHaveBeenCalled();
      expect(view.getByLabelText('Поиск по меню').props.value).toBe('Профиль');
      expect(view.getByTestId('mobile-menu-profile-card')).toBeTruthy();
      expect(repeats).toBe(0);
    } finally {
      await act(async () => { Dimensions.set({ window: original }); });
      subtitle.mockRestore();
    }
  });

  it('updates download progress without rebuilding the profile on every tick', async () => {
    const subtitle = jest.spyOn(dashboardFormat, 'getAccountSubtitle');
    try {
      const menu = <NativeMenuScreen />;
      const renderProgress = (mb: number) => (
        <mockUpdateContext.Provider value={{
          ...mockUpdaterState, status: 'downloading', progress: mb / 16,
          feed: { version: '1.1.21', versionCode: 23, sizeBytes: 16 * 1024 * 1024 },
          bytesWritten: mb * 1024 * 1024, totalBytes: 16 * 1024 * 1024,
        }}>{menu}</mockUpdateContext.Provider>
      );
      const view = await render(renderProgress(0));
      expect(subtitle).toHaveBeenCalled();
      subtitle.mockClear();
      for (let mb = 1; mb <= 12; mb++) await view.rerender(renderProgress(mb));
      expect(view.getByText('75% · 12 МБ из 16 МБ')).toBeTruthy();
      expect(view.getByTestId('mobile-menu-update')).toBeDisabled();
      expect(subtitle).not.toHaveBeenCalled();
    } finally { subtitle.mockRestore(); }
  });

  it('labels the second progress bar as verification before install', async () => {
    Object.assign(mockUpdaterState, {
      status: 'verifying',
      feed: { version: '1.1.21', versionCode: 23, sizeBytes: 64 * 1024 * 1024 },
      progress: 0.999, bytesWritten: 64 * 1024 * 1024 - 1, totalBytes: 64 * 1024 * 1024,
    });
    const view = await render(<NativeMenuScreen />);
    expect(view.getByTestId('mobile-menu-update-progress').props.accessibilityValue.now).toBe(99);
    expect(view.getByText(/Проверка APK · 99%/)).toBeTruthy();
    expect(view.getByTestId('mobile-menu-update')).toBeDisabled();
  });

  it('shows resumable download progress without losing the partial APK', async () => {
    Object.assign(mockUpdaterState, {
      status: 'paused',
      feed: { version: '1.1.21', versionCode: 23, sizeBytes: 64 * 1024 * 1024 },
      progress: 0.25,
      bytesWritten: 16 * 1024 * 1024,
      totalBytes: 64 * 1024 * 1024,
    });
    const view = await render(<NativeMenuScreen />);

    expect(view.getByTestId('mobile-menu-update-progress')).toBeTruthy();
    expect(view.getByText('25% · 16 МБ из 64 МБ')).toBeTruthy();
    expect(view.getByText('Продолжить')).toBeTruthy();

    await fireEvent.press(view.getByTestId('mobile-menu-update'));
    expect(mockInstallUpdate).toHaveBeenCalled();
  });
});
