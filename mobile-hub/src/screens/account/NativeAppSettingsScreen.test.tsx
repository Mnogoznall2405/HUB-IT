import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { Alert, Platform } from 'react-native';
import { router } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import { CHAT_OUTBOX_STORAGE_KEY, resetNativeChatOutboxRowsCache } from '../../chat/nativeChatStorageQueue';
import { createNativeChatOutbox } from '../../chat/nativeChatOutbox';
import { NativeAppSettingsScreen, SETTINGS_STATE_TIMEOUT_MS } from './NativeAppSettingsScreen';

jest.setTimeout(20_000);

const mockExecute = jest.fn();
let mockOfflineMode = false;
let mockRestricted = false;
let mockDisconnected = false;
let mockChatAccess = true;
let mockDeniedPermissions: string[] = [];
const mockNativeUpdaterState = {
  status: 'current',
  currentVersion: '1.1.20',
  currentBuild: '22',
  feed: null as null | { version: string; versionCode: number; sizeBytes: number },
  progress: 0,
  bytesWritten: 0,
  totalBytes: 0,
  message: 'Установлена актуальная версия HUB-IT.',
  canOpenInstallerSettings: false,
};

const mockCheckServerNow = jest.fn(async () => true);

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, role: 'user' },
    offlineMode: mockOfflineMode,
    connectivityOffline: mockDisconnected,
    sessionNetworkRestricted: mockRestricted,
    hasPermission: (permission: string) => !mockDeniedPermissions.includes(permission) && (permission !== 'chat.read' || mockChatAccess),
    checkServerNow: mockCheckServerNow,
  }),
}));

jest.mock('../../native/useNativeCommands', () => ({
  useNativeCommands: () => ({ execute: mockExecute, updater: { state: mockNativeUpdaterState } }),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'system' } }),
}));

describe('NativeAppSettingsScreen', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(Platform, 'OS');

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(Platform, 'OS', originalPlatform);
  });

  beforeEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
    mockOfflineMode = false;
    mockRestricted = false;
    mockDisconnected = false;
    mockChatAccess = true;
    mockDeniedPermissions = [];
    mockExecute.mockReset();
    mockCheckServerNow.mockReset();
    mockCheckServerNow.mockResolvedValue(true);
    Object.assign(mockNativeUpdaterState, {
      status: 'current',
      currentVersion: '1.1.20',
      currentBuild: '22',
      feed: null,
      progress: 0,
      bytesWritten: 0,
      totalBytes: 0,
      message: 'Установлена актуальная версия HUB-IT.',
      canOpenInstallerSettings: false,
    });
    mockExecute.mockImplementation(async (command: string) => {
      if (command === 'update.getState') return { ...mockNativeUpdaterState };
      if (command === 'offline.getState') {
        return {
          pendingReplies: 0,
          pendingCommands: 0,
          fileCacheBytes: 0,
          snapshotReady: true,
          snapshotScopes: ['mail-inbox', 'mail-message-details', 'task-details', 'address-book'],
          snapshotLastSyncAt: Date.now(),
          offlineCoverage: [
            {
              moduleId: 'addressBook',
              status: 'complete',
              availableStatus: 'complete',
              loaded: 2692,
              total: 2692,
              unit: 'сотрудников',
              revision: 1,
              savedAt: '2026-09-04T06:00:00.000Z',
              lastAttemptAt: '2026-09-04T06:00:00.000Z',
              errorCode: null,
              errorMessage: null,
            },
          ],
        };
      }
      if (command === 'diagnostics.getState') return { eventCount: 0 };
      if (command === 'network.getState') return { connected: true, online: true };
      if (command === 'offline.prepareNative') {
        return { preparedModules: ['Главная', 'Лента', 'Задачи', 'Почта'], failedModules: [] };
      }
      return {};
    });
  });

  it('keeps offline settings accessible on iOS without querying the APK updater', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    const view = await render(<NativeAppSettingsScreen />);
    expect(view.queryByTestId('native-settings-app-updates')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
    expect(mockExecute.mock.calls.map(([command]) => command)).toContain('offline.getState');
    expect(mockExecute.mock.calls.map(([command]) => command)).not.toContain('update.getState');
  });

  it.each(['offline.getState', 'diagnostics.getState', 'network.getState', 'update.getState'])('keeps actions available while %s is pending', async (pendingCommand) => {
    const original = mockExecute.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    mockExecute.mockImplementation((command: string, ...args: unknown[]) => command === pendingCommand
      ? new Promise(resolve => { finish = resolve; }) : original(command, ...args));
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Обновления APK' }));
    expect(view.getByTestId('native-app-check-update').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(view.getByTestId('native-app-check-update'));
    expect(mockExecute).toHaveBeenCalledWith('update.check', {}, {});
    await fireEvent.press(view.getByTestId('account-subpage-back'));
    await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
    expect(view.getByTestId('native-app-check-network').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(view.getByText('Сохранить для офлайна'));
    expect(mockExecute).toHaveBeenCalledWith('offline.prepareNative', expect.any(Object), expect.any(Object));
    await act(async () => { finish({}); });
  });

  it('times out a state read, permits retry and ignores its late result', async () => {
    jest.useFakeTimers();
    try {
      const original = mockExecute.getMockImplementation()!;
      let finish!: (value: unknown) => void;
      mockExecute.mockImplementation((command: string, ...args: unknown[]) => command === 'offline.getState'
        ? new Promise(resolve => { finish = resolve; }) : original(command, ...args));
      const view = await render(<NativeAppSettingsScreen />);
      await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
      await act(async () => { jest.advanceTimersByTime(SETTINGS_STATE_TIMEOUT_MS); });
      expect(view.getByText(/Проверка заняла слишком много времени/)).toBeTruthy();
      mockExecute.mockImplementation(original);
      await fireEvent.press(view.getByText('Повторить проверку: Офлайн-данные'));
      await waitFor(() => expect(view.getByText(/2692 из 2692 сотрудников/)).toBeTruthy());
      await act(async () => { finish({ snapshotReady: false, offlineCoverage: [] }); });
      expect(view.getByText(/2692 из 2692 сотрудников/)).toBeTruthy();
      expect(view.queryByText(/Проверка заняла слишком много времени/)).toBeNull();
      await view.unmount();
    } finally { jest.useRealTimers(); }
  });

  it('does not let an initial offline read overwrite completed preparation', async () => {
    const original = mockExecute.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    mockExecute.mockImplementation((command: string, ...args: unknown[]) => command === 'offline.getState'
      ? new Promise(resolve => { finish = resolve; }) : original(command, ...args));
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
    mockExecute.mockImplementation((command: string) => command === 'offline.prepareNative'
      ? Promise.resolve({ snapshotReady: true, snapshotScopes: ['dashboard'], preparedModules: ['Главная'], failedModules: [] }) : original(command));
    await fireEvent.press(view.getByText('Сохранить для офлайна'));
    await act(async () => { finish({ snapshotReady: false, snapshotMissingScopes: ['mail-inbox'] }); });
    await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
    expect(view.getByTestId('native-offline-readiness')).toHaveTextContent('Сохранено для офлайн-просмотра: главная.');
  });

  it('shows only actionable own-account messages, keeps the queue intact and updates without scanning snapshots', async () => {
    const row = (id: string, state: string, userId = 1) => ({
      userId, message: { id: `pending:${id}`, client_message_id: id, conversation_id: 'a',
        body_text: 'private-message', sender_user_id: userId },
      delivery: { version: 1, state, attempts: 1, notBefore: 0 },
    });
    const blob = JSON.stringify([row('a', 'paused'), row('b', 'retry'), row('c', 'confirmed'),
      row('d', 'cancelled'), row('e', 'queued', 2)]);
    await SecureStore.setItemAsync(CHAT_OUTBOX_STORAGE_KEY, blob);
    resetNativeChatOutboxRowsCache();
    const view = await render(<NativeAppSettingsScreen initialSection="offline" />);
    expect(await view.findByText('Сообщения чата: 2')).toBeTruthy();
    expect(view.getByText('Ждут автоповтора: 1')).toBeTruthy();
    expect(view.getByText('Требуют ручной проверки: 1')).toBeTruthy();
    expect(view.queryByText(/private-message/)).toBeNull();
    expect(await SecureStore.getItemAsync(CHAT_OUTBOX_STORAGE_KEY)).toBe(blob);
    await act(async () => { await createNativeChatOutbox(1, 'a').cancelDelivery('b'); });
    expect(await view.findByText('Сообщения чата: 1')).toBeTruthy();
    expect(mockExecute.mock.calls.filter(([name]) => name === 'offline.getState')).toHaveLength(1);
    await fireEvent.press(view.getByText('Открыть очередь чата'));
    expect(router.push).toHaveBeenCalledWith('/(shell)/chat/outbox');
    expect(view.queryByText('Синхронизация')).toBeNull();
    await SecureStore.deleteItemAsync(CHAT_OUTBOX_STORAGE_KEY);
    resetNativeChatOutboxRowsCache();
  });

  it('does not present unreadable queues as empty or expose a restricted chat', async () => {
    mockChatAccess = false;
    const key = 'hubit_offline_command_queue_v1';
    await SecureStore.setItemAsync(key, 'unreadable');
    const view = await render(<NativeAppSettingsScreen initialSection="offline" />);
    expect(await view.findByText('Часть очередей недоступна.')).toBeTruthy();
    expect(view.getByText('Отметки прочтения: —')).toBeTruthy();
    expect(view.queryByText('Открыть очередь чата')).toBeNull();
    expect(await SecureStore.getItemAsync(key)).toBe('unreadable');
    await SecureStore.deleteItemAsync(key);
  await fireEvent.press(view.getByText('Проверить очереди'));
    expect(await view.findByText('Очередь пуста')).toBeTruthy();
    expect(view.queryByText('Часть очередей недоступна.')).toBeNull();
  });

  it('opens offline readiness directly and prevents queue retries without a connection', async () => {
    mockOfflineMode = true;
    const view = await render(<NativeAppSettingsScreen initialSection="offline" />);
    await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
    expect(await view.findByTestId('native-offline-readiness')).toHaveTextContent(/список писем/);
    const retry = view.getByRole('button', { name: 'Повторить отправку' });
    expect(retry).toBeDisabled();
    await fireEvent.press(retry);
    expect(mockExecute.mock.calls.some(([name]) => name === 'offline.retryQueues')).toBe(false);
    mockOfflineMode = false;
    await view.rerender(<NativeAppSettingsScreen initialSection="offline" />);
    expect(view.getByRole('button', { name: 'Повторить отправку' })).toBeEnabled();
    mockExecute.mockResolvedValueOnce({ pendingReplies: 1, pendingCommands: 2 });
    await fireEvent.press(view.getByRole('button', { name: 'Повторить отправку' }));
    expect(mockExecute.mock.calls.filter(([name]) => name === 'offline.retryQueues')).toHaveLength(1);
    expect(view.getByText('В очереди ответов и отметок осталось: 3.')).toBeTruthy();
    expect(view.queryByText('Готово.')).toBeNull();
  });

  it('shows the exact native sections available without a network', async () => {
    const baseImplementation = mockExecute.getMockImplementation();
    mockExecute.mockImplementation(async (command: string, payload?: unknown, executionOptions?: Record<string, unknown>) => {
      const base = await baseImplementation?.(command, payload, executionOptions);
      if (command === 'offline.getState') {
        const state = base as { snapshotScopes: string[]; offlineCoverage: Array<Record<string, unknown>> };
        return {
          ...state,
          snapshotScopes: [...state.snapshotScopes, 'database-bootstrap', 'database-inbox', 'database-catalog'],
          offlineCoverage: [
            ...state.offlineCoverage,
            {
              moduleId: 'database',
              status: 'complete',
              availableStatus: 'complete',
              loaded: 3100,
              total: 3100,
              unit: 'записей',
              revision: 1,
              savedAt: '2026-09-04T06:00:00.000Z',
              lastAttemptAt: '2026-09-04T06:00:00.000Z',
              errorCode: null,
              errorMessage: null,
            },
          ],
        };
      }
      return base;
    });
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
    await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));

    await waitFor(() => {
      expect(view.getByTestId('native-offline-readiness')).toHaveTextContent(
        'Сохранено для офлайн-просмотра: список писем, письма, задачи, адресная книга, базы инвентаря, список инвентаря, полный каталог инвентаря.',
      );
    });
    expect(view.getByText(/Последняя синхронизация:/)).toBeTruthy();
    expect(view.getByText(
      'Кнопка сохраняет стандартные списки. В каталог оборудования входят только текстовые данные. Фотографии и вложения не скачиваются.',
    )).toBeTruthy();
    expect(view.getByText('Только текстовые данные, без фотографий.')).toBeTruthy();
    expect(view.getByText(/2692 из 2692 сотрудников/)).toBeTruthy();
  });

  it('shows partial offline readiness and the exact missing sections', async () => {
    mockExecute.mockImplementation(async (command: string) => {
      if (command === 'update.getState') return { ...mockNativeUpdaterState };
      if (command === 'offline.getState') {
        return {
          pendingReplies: 0,
          pendingCommands: 0,
          fileCacheBytes: 0,
          snapshotReady: false,
          snapshotScopes: ['mail-inbox'],
          snapshotMissingScopes: ['tasks-inbox', 'address-book'],
          snapshotLastSyncAt: Date.now(),
        };
      }
      if (command === 'diagnostics.getState') return { eventCount: 0 };
      if (command === 'network.getState') return { connected: true, online: true };
      return {};
    });

    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
    await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));

    await waitFor(() => {
      expect(view.getByTestId('native-offline-readiness')).toHaveTextContent(
        'Сохранено частично: список писем. Не хватает: список задач, адресная книга.',
      );
    });
  });

  it('prepares native offline data from the settings screen', async () => {
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));

    await waitFor(() => expect(view.getByText('Сохранить для офлайна')).toBeTruthy());
    await fireEvent.press(view.getByText('Сохранить для офлайна'));

    await waitFor(() => {
      expect(mockExecute).toHaveBeenCalledWith('offline.prepareNative', expect.objectContaining({
        dashboard: true,
        feed: true,
        tasks: true,
        mail: true,
        docflow: true,
        addressBook: true,
        database: true,
        myFiles: true,
        companyStructure: true,
      }), expect.objectContaining({
        onOfflinePreparationProgress: expect.any(Function),
      }));
    });
    expect(view.getByText('Списки обновлены.')).toBeTruthy();
  });

  it('shows progress only on the command being executed', async () => {
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
    await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
    await waitFor(() => expect(view.getByTestId('native-offline-readiness')).toBeTruthy());

    let resolveNetwork: ((value: { connected: boolean; online: boolean }) => void) | undefined;
    mockExecute.mockImplementation((command: string) => {
      if (command === 'network.getState') {
        return new Promise((resolve) => {
          resolveNetwork = resolve;
        });
      }
      return Promise.resolve({});
    });

    await fireEvent.press(view.getByTestId('native-app-check-network'));

    await waitFor(() => {
      expect(view.getByTestId('native-app-check-network').props.accessibilityState).toEqual(
        expect.objectContaining({ busy: true, disabled: true }),
      );
    });
    await fireEvent.press(view.getByTestId('account-subpage-back'));
    await fireEvent.press(view.getByRole('button', { name: 'Обновления APK' }));
    expect(view.getByTestId('native-app-check-update').props.accessibilityState).toEqual(
      expect.objectContaining({ busy: false, disabled: false }),
    );

    await act(async () => {
      resolveNetwork?.({ connected: true, online: true });
    });
  });

  it('shows live offline preparation progress and loaded item counts', async () => {
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
    await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
    await waitFor(() => expect(view.getByTestId('native-offline-readiness')).toBeTruthy());

    let reportProgress: ((event: Record<string, unknown>) => void) | undefined;
    let resolvePreparation: ((value: Record<string, unknown>) => void) | undefined;
    mockExecute.mockImplementation((command: string, _payload: unknown, executionOptions?: Record<string, unknown>) => {
      if (command !== 'offline.prepareNative') return Promise.resolve({});
      reportProgress = executionOptions?.onOfflinePreparationProgress as typeof reportProgress;
      reportProgress?.({ key: 'dashboard', label: 'Главная', status: 'loading', completedModules: 0, totalModules: 2 });
      reportProgress?.({ key: 'dashboard', label: 'Главная', status: 'completed', loaded: 1, total: 1, unit: 'экран', completedModules: 1, totalModules: 2 });
      reportProgress?.({ key: 'addressBook', label: 'Адресная книга', status: 'loading', completedModules: 1, totalModules: 2 });
      return new Promise((resolve) => { resolvePreparation = resolve; });
    });

    await act(async () => {
      fireEvent.press(view.getByText('Сохранить для офлайна'));
    });

    await waitFor(() => {
      expect(view.getByTestId('native-offline-preparation-progress').props.accessibilityValue).toEqual({ min: 0, max: 100, now: 50 });
    });
    expect(view.getByText('Проверено 1 из 2 разделов · Готово 1 из 2')).toBeTruthy();
    expect(view.getAllByText('Адресная книга').length).toBeGreaterThan(0);
    expect(view.getByText('Загружается…')).toBeTruthy();

    await act(async () => {
      reportProgress?.({ key: 'addressBook', label: 'Адресная книга', status: 'completed', loaded: 2_700, total: 2_700, unit: 'сотрудников', completedModules: 2, totalModules: 2 });
      resolvePreparation?.({
        preparedModules: ['Главная', 'Адресная книга'],
        failedModules: [],
        snapshotReady: true,
        snapshotMissingScopes: [],
      });
    });

    await waitFor(() => expect(view.getByText('Проверено 2 из 2 разделов · Готово 2 из 2')).toBeTruthy());
    expect(view.getByText('2700 из 2700 сотрудников')).toBeTruthy();
  });

  it('shows the concrete safe stage when address-book preparation fails', async () => {
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
    await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
    await waitFor(() => expect(view.getByTestId('native-offline-readiness')).toBeTruthy());

    mockExecute.mockImplementation((command: string, _payload: unknown, executionOptions?: Record<string, unknown>) => {
      if (command !== 'offline.prepareNative') return Promise.resolve({});
      const reportProgress = executionOptions?.onOfflinePreparationProgress as ((event: Record<string, unknown>) => void) | undefined;
      reportProgress?.({
        key: 'addressBook',
        label: 'Адресная книга',
        status: 'failed',
        completedModules: 1,
        totalModules: 1,
        errorCode: 'address-book-storage',
        errorMessage: 'Не удалось записать защищённый кэш',
      });
      return Promise.resolve({
        preparedModules: [],
        failedModules: ['Адресная книга'],
        snapshotReady: false,
        snapshotMissingScopes: ['address-book'],
      });
    });

    await act(async () => {
      fireEvent.press(view.getByText('Сохранить для офлайна'));
    });

    await waitFor(() => expect(view.getByText('Не удалось записать защищённый кэш')).toBeTruthy());
  });

  it('shows the actual check result without a generic completion banner', async () => {
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Обновления APK' }));
    mockExecute.mockResolvedValueOnce({ ...mockNativeUpdaterState, message: 'Установлена последняя версия.' });
    await fireEvent.press(view.getByTestId('native-app-check-update'));
    expect(await view.findByText('Установлена последняя версия.')).toBeTruthy();
    expect(view.queryByText('Готово.')).toBeNull();
  });

  it('shows verified bytes separately and hides the check action during verification', async () => {
    Object.assign(mockNativeUpdaterState, {
      status: 'verifying', message: 'Проверяем файл…',
      feed: { version: '1.1.21', versionCode: 23, sizeBytes: 64 * 1024 * 1024 },
      progress: 0.25, bytesWritten: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024,
    });
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Обновления APK' }));
    expect(view.getByRole('progressbar', { name: 'Проверка APK' }).props.accessibilityValue.now).toBe(25);
    expect(view.getByText('25% · 16.0 МБ из 64.0 МБ')).toBeTruthy();
    expect(view.queryByTestId('native-app-check-update')).toBeNull();
    expect(view.queryByText('Установить')).toBeNull();
  });

  it('reflects the shared APK download progress from the menu updater', async () => {
    Object.assign(mockNativeUpdaterState, {
      status: 'downloading',
      feed: { version: '1.1.21', versionCode: 23, sizeBytes: 64 * 1024 * 1024 },
      progress: 0.5,
      bytesWritten: 32 * 1024 * 1024,
      totalBytes: 64 * 1024 * 1024,
      message: 'Скачиваем версию 1.1.21…',
    });
    const view = await render(<NativeAppSettingsScreen />);
    await fireEvent.press(view.getByRole('button', { name: 'Обновления APK' }));

    expect(view.getByTestId('native-app-update-progress')).toBeTruthy();
    expect(view.getByText('50% · 32.0 МБ из 64.0 МБ')).toBeTruthy();
  });

it('distinguishes attempted, partial and ready modules and retries only incomplete modules', async () => {
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
  await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
  await waitFor(() => expect(view.getByTestId('native-offline-readiness')).toBeTruthy());
  mockExecute.mockImplementation((command: string, payload: Record<string, unknown>, options?: Record<string, unknown>) => {
    if (command !== 'offline.prepareNative') return Promise.resolve({});
    const report = options?.onOfflinePreparationProgress as (event: Record<string, unknown>) => void;
    if (payload.dashboard) {
      report({ key: 'dashboard', label: 'Главная', status: 'completed', complete: true, loaded: 1, total: 1, completedModules: 1, totalModules: 3 });
      report({ key: 'mail', label: 'Почта', status: 'completed', complete: false, loaded: 20, total: 100, completedModules: 2, totalModules: 3 });
      report({ key: 'addressBook', label: 'Адресная книга', status: 'failed', completedModules: 3, totalModules: 3 });
      return Promise.resolve({ preparedModules: ['Главная'], failedModules: ['Адресная книга'], snapshotReady: false });
    }
    report({ key: 'mail', label: 'Почта', status: 'completed', complete: true, loaded: 100, total: 100, completedModules: 1, totalModules: 2 });
    report({ key: 'addressBook', label: 'Адресная книга', status: 'completed', complete: true, loaded: 100, total: 100, completedModules: 2, totalModules: 2 });
    return Promise.resolve({ preparedModules: ['Почта', 'Адресная книга'], failedModules: [], snapshotReady: true });
  });
  await fireEvent.press(view.getByText('Сохранить для офлайна'));
  await waitFor(() => expect(view.getByText('Проверено 3 из 3 разделов · Готово 1 из 3')).toBeTruthy());
  expect(view.getByText('Частично: 20 из 100')).toBeTruthy();
  expect(view.getByTestId('native-offline-preparation-progress').props.accessibilityValue.now).toBe(33);
  await fireEvent.press(view.getByTestId('native-offline-retry-incomplete'));
  await waitFor(() => expect(view.getByText('Проверено 3 из 3 разделов · Готово 3 из 3')).toBeTruthy());
  const calls = mockExecute.mock.calls.filter(([command]) => command === 'offline.prepareNative');
  expect(calls[1][1]).toEqual(expect.objectContaining({ dashboard: false, mail: true, addressBook: true, tasks: false, feed: false }));
  expect(view.queryByTestId('native-offline-retry-incomplete')).toBeNull();
});

it('marks a written copy as failed when final inventory cannot read its scope', async () => {
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
  await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
  await waitFor(() => expect(view.getByTestId('native-offline-readiness')).toBeTruthy());
  mockExecute.mockImplementation((command: string, _payload: unknown, options?: Record<string, unknown>) => {
    if (command !== 'offline.prepareNative') return Promise.resolve({});
    const report = options?.onOfflinePreparationProgress as (event: Record<string, unknown>) => void;
    report({ key: 'addressBook', label: 'Адресная книга', status: 'completed', complete: true, loaded: 100, total: 100, completedModules: 1, totalModules: 1 });
    return Promise.resolve({ preparedModules: ['Адресная книга'], failedModules: [], snapshotReady: false, snapshotMissingScopes: ['address-book'] });
  });
  await fireEvent.press(view.getByText('Сохранить для офлайна'));
  await waitFor(() => expect(view.getByText('Проверено 1 из 1 разделов · Готово 0 из 1')).toBeTruthy());
  expect(view.getByText('Копия не прошла итоговую проверку. Повторите подготовку.')).toBeTruthy();
  expect(view.getByTestId('native-offline-retry-incomplete')).toBeTruthy();
});

it('never claims success for a partial module even when snapshotReady is true and hides retry while preparing', async () => {
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
  await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
  await waitFor(() => expect(view.getByTestId('native-offline-readiness')).toBeTruthy());
  let resolvePreparation!: (value: unknown) => void;
  mockExecute.mockImplementation((command: string, _payload: unknown, options?: Record<string, unknown>) => {
    if (command !== 'offline.prepareNative') return Promise.resolve({});
    const report = options?.onOfflinePreparationProgress as (event: Record<string, unknown>) => void;
    report({ key: 'mail', label: 'Почта', status: 'completed', complete: false, loaded: 20, total: 100, completedModules: 1, totalModules: 1 });
    return new Promise((resolve) => { resolvePreparation = resolve; });
  });
  await act(async () => {
    fireEvent.press(view.getByText('Сохранить для офлайна'));
  });
  await waitFor(() => expect(view.getByText('Частично: 20 из 100')).toBeTruthy());
  expect(view.queryByTestId('native-offline-retry-incomplete')).toBeNull();
  await act(async () => {
    resolvePreparation({ preparedModules: ['Почта'], failedModules: [], snapshotReady: true, snapshotMissingScopes: [] });
  });
  await waitFor(() => expect(view.getByText('Часть разделов не готова. Проверьте список ниже.')).toBeTruthy());
  expect(view.queryByText('Списки обновлены.')).toBeNull();
  expect(view.getByTestId('native-offline-retry-incomplete')).toBeTruthy();
});

it('renders the diagnostic summary sections and refreshes them on demand', async () => {
  const original = mockExecute.getMockImplementation()!;
  const diagnosticState = {
    eventCount: 2,
    summary: {
      schemaVersion: 1,
      sections: [
        { id: 'network', title: 'Сеть и API', lines: ['Запросы: 2 выполняются.'] },
        { id: 'android', title: 'Завершения Android', lines: ['История недоступна.'] },
      ],
    },
    releaseHealth: { queueDepth: { total: 3 } },
  };
  let finishDiag!: () => void;
  let diagSeen = 0;
  mockExecute.mockImplementation((command: string, ...args: unknown[]) => {
    if (command !== 'diagnostics.getState') return original(command, ...args);
    diagSeen += 1;
    return diagSeen === 1
      ? new Promise((resolve) => { finishDiag = () => resolve(diagnosticState); })
      : Promise.resolve(diagnosticState);
  });

  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Диагностика' }));

  // While the read is pending the refresh control keeps its accessible name
  // and is marked busy/disabled, so it cannot trigger a duplicate call.
  const diagCalls = () => mockExecute.mock.calls.filter(([command]) => command === 'diagnostics.getState').length;
  const pendingRefresh = view.getByRole('button', { name: 'Обновить сводку' });
  expect(pendingRefresh.props.accessibilityState).toEqual({ busy: true, disabled: true });
  expect(diagCalls()).toBe(1);

  await act(async () => finishDiag());
  expect(view.getByTestId('diagnostic-summary-network')).toBeTruthy();
  expect(view.getByTestId('diagnostic-summary-android')).toBeTruthy();
  expect(view.getByRole('header', { name: 'Сеть и API' })).toBeTruthy();
  expect(view.getByRole('header', { name: 'Завершения Android' })).toBeTruthy();
  expect(view.getByText('Запросы: 2 выполняются.')).toBeTruthy();
  expect(view.getByText('История недоступна.')).toBeTruthy();
  expect(view.getByText('В очереди офлайн-действий: 3.')).toBeTruthy();

  // The share action must stay reachable before the destructive clear.
  const orderedButtons = view.getAllByRole('button', {
    name: /Поделиться отчётом|Обновить сводку|Очистить диагностику/,
  });
  const shareIndex = orderedButtons.indexOf(view.getByRole('button', { name: 'Поделиться отчётом' }));
  expect(shareIndex).toBeGreaterThanOrEqual(0);
  expect(shareIndex).toBeLessThan(orderedButtons.indexOf(view.getByRole('button', { name: 'Очистить диагностику' })));
  expect(view.getByRole('button', { name: 'Поделиться отчётом' }).props.accessibilityState.disabled).toBe(false);

  await fireEvent.press(view.getByRole('button', { name: 'Обновить сводку' }));
  await waitFor(() => expect(diagCalls()).toBe(2));
});

it('hides restricted module metrics when permission is revoked', async () => {
  mockDeniedPermissions = ['address_book.read'];
  const original = mockExecute.getMockImplementation()!;
  mockExecute.mockImplementation(async (command: string, ...args: unknown[]) => {
    if (command !== 'offline.getState') return original(command, ...args);
    const base = await original(command, ...args) as Record<string, unknown>;
    return { ...base, snapshotScopes: ['mail-inbox', 'mail-message-details', 'task-details', 'address-book'] };
  });
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
  await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
  await waitFor(() => expect(view.getByTestId('native-offline-readiness')).toBeTruthy());
  expect(view.queryByText(/2692 из 2692 сотрудников/)).toBeNull();
  expect(view.queryByTestId('native-offline-coverage-addressBook')).toBeNull();
  const readiness = view.getByTestId('native-offline-readiness');
  expect(readiness).not.toHaveTextContent(/адресная книга/);
  expect(readiness).toHaveTextContent(/список писем/);
});

it('does not treat stale complete inventory as ready when scopes are missing', async () => {
  mockExecute.mockImplementation(async (command: string) => {
    if (command === 'update.getState') return { ...mockNativeUpdaterState };
    if (command === 'offline.getState') {
      return {
        pendingReplies: 0,
        pendingCommands: 0,
        fileCacheBytes: 0,
        snapshotReady: true,
        snapshotScopes: ['address-book'],
        snapshotMissingScopes: ['mail-inbox'],
        snapshotLastSyncAt: Date.now(),
        offlineCoverage: [
          {
            moduleId: 'addressBook',
            status: 'complete',
            availableStatus: 'complete',
            loaded: 100,
            total: 100,
            unit: 'сотрудников',
            revision: 1,
            savedAt: '2026-09-04T06:00:00.000Z',
            lastAttemptAt: '2026-09-04T06:00:00.000Z',
            errorCode: null,
            errorMessage: null,
          },
        ],
      };
    }
    if (command === 'diagnostics.getState') return { eventCount: 0 };
    if (command === 'network.getState') return { connected: true, online: true };
    return {};
  });
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
  await fireEvent.press(view.getByRole('button', { name: 'Что доступно без сети' }));
  await waitFor(() => expect(view.getByTestId('native-offline-readiness')).toBeTruthy());
  expect(view.queryByText('Списки сохранены')).toBeNull();
  expect(view.getByTestId('native-offline-readiness')).toHaveTextContent(/Не хватает: список писем/);
});

it('distinguishes connectivity loss, network policy and restored access without losing offline navigation', async () => {
  mockOfflineMode = true;
  mockDisconnected = true;
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByTestId('native-settings-app-network'));
  expect(view.getByText(/Повторим проверку, когда сеть вернётся/)).toBeTruthy();
  mockDisconnected = false;
  mockRestricted = true;
  await view.rerender(<NativeAppSettingsScreen />);
  expect(view.getByText(/Подключитесь к разрешённой сети/)).toBeTruthy();
  mockRestricted = false;
  mockOfflineMode = false;
  await view.rerender(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByText('Проверить снова'));
  expect(mockCheckServerNow).toHaveBeenCalledTimes(1);
  expect(await view.findAllByText('Связь подтверждена')).not.toHaveLength(0);
  await fireEvent.press(view.getByText('Сохранённые разделы'));
  expect(await view.findByTestId('native-offline-coverage')).toBeTruthy();
});

it('allows a new connection check after timeout and ignores the late result of the first one', async () => {
  jest.useFakeTimers();
  try {
    let finish!: (value: boolean) => void;
    mockCheckServerNow.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    const view = await render(<NativeAppSettingsScreen initialSection="network" />);
    expect(mockExecute).not.toHaveBeenCalledWith('update.getState');
    expect(mockExecute).not.toHaveBeenCalledWith('diagnostics.getState');
    await fireEvent.press(view.getByText('Проверить снова'));
    await act(async () => { jest.advanceTimersByTime(SETTINGS_STATE_TIMEOUT_MS); });
    expect(view.getByText(/Сервер не ответил вовремя/)).toBeTruthy();
    await fireEvent.press(view.getByText('Проверить снова'));
    await act(async () => { finish(false); });
    expect(view.queryByText('Сервер пока недоступен.')).toBeNull();
    expect(view.getByText('Можно работать с данными сервера.')).toBeTruthy();
    expect(mockCheckServerNow).toHaveBeenCalledTimes(2);
    await view.unmount();
  } finally {
    jest.useRealTimers();
  }
});

it('reports an unreachable server honestly instead of fake success', async () => {
  mockCheckServerNow.mockResolvedValue(false);
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
  await fireEvent.press(view.getByTestId('native-app-check-network'));
  expect(await view.findByText('Сервер пока недоступен.')).toBeTruthy();
  expect(view.queryByText('Готово.')).toBeNull();
  expect(view.queryByText('Связь с HUB-IT есть.')).toBeNull();
  expect(mockCheckServerNow).toHaveBeenCalled();
});

it('reports a reachable server after a real probe', async () => {
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
  await fireEvent.press(view.getByTestId('native-app-check-network'));
  expect(await view.findByText('Связь с HUB-IT есть.')).toBeTruthy();
});

it('clears the file cache only after explicit destructive confirmation', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
  await waitFor(() => expect(view.getByTestId('native-offline-clear-cache')).toBeTruthy());
  await fireEvent.press(view.getByTestId('native-offline-clear-cache'));
  expect(alertSpy).toHaveBeenCalledTimes(1);
  const [title, message, buttons] = alertSpy.mock.calls[0];
  expect(title).toBe('Очистить кэш файлов?');
  expect(String(message)).toMatch(/Без сети скачанные файлы могут стать недоступны/);
  expect(mockExecute.mock.calls.some(([name]) => name === 'offline.clearFileCache')).toBe(false);
  const cancel = (buttons as Array<{ text: string; style?: string; onPress?: () => void }>).find((button) => button.text === 'Отмена');
  const confirm = (buttons as Array<{ text: string; style?: string; onPress?: () => void }>).find((button) => button.text === 'Очистить');
  expect(cancel?.style).toBe('cancel');
  expect(confirm?.style).toBe('destructive');
  await act(async () => { cancel?.onPress?.(); });
  expect(mockExecute.mock.calls.some(([name]) => name === 'offline.clearFileCache')).toBe(false);
  const original = mockExecute.getMockImplementation()!;
  mockExecute.mockImplementation((command: string, ...args: unknown[]) => command === 'offline.clearFileCache'
    ? new Promise(() => {}) : original(command, ...args));
  await act(async () => { confirm?.onPress?.(); });
  expect(mockExecute.mock.calls.filter(([name]) => name === 'offline.clearFileCache')).toHaveLength(1);
  await act(async () => { confirm?.onPress?.(); });
  expect(mockExecute.mock.calls.filter(([name]) => name === 'offline.clearFileCache')).toHaveLength(1);
  alertSpy.mockRestore();
});

it('ignores preparation progress arriving after the command finished', async () => {
  const view = await render(<NativeAppSettingsScreen />);
  await fireEvent.press(view.getByRole('button', { name: 'Офлайн-данные' }));
  let reportProgress: ((event: Record<string, unknown>) => void) | undefined;
  mockExecute.mockImplementation((command: string, _payload: unknown, options?: Record<string, unknown>) => {
    if (command !== 'offline.prepareNative') return Promise.resolve({});
    reportProgress = options?.onOfflinePreparationProgress as typeof reportProgress;
    reportProgress?.({ key: 'dashboard', label: 'Главная', status: 'completed', complete: true, loaded: 1, total: 1, completedModules: 1, totalModules: 1 });
    return Promise.resolve({ preparedModules: ['Главная'], failedModules: [], snapshotReady: true, snapshotMissingScopes: [] });
  });
  await act(async () => {
    fireEvent.press(view.getByText('Сохранить для офлайна'));
  });
  await waitFor(() => expect(view.getByText('Проверено 1 из 1 разделов · Готово 1 из 1')).toBeTruthy());
  await act(async () => {
    reportProgress?.({ key: 'mail', label: 'Почта', status: 'loading', completedModules: 1, totalModules: 3 });
  });
  expect(view.queryByText(/Проверено 1 из 3 разделов/)).toBeNull();
  expect(view.getByText('Проверено 1 из 1 разделов · Готово 1 из 1')).toBeTruthy();
});
});
