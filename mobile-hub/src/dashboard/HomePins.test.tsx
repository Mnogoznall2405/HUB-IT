import { fireEvent, render, waitFor, act } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';
import { NativeMenuScreen } from '../screens/menu/NativeMenuScreen';
import { openPortalPath } from '../navigation/moduleRegistry';
import { PreferencesProvider } from '../preferences/PreferencesContext';
import * as settingsApi from '../api/settingsApi';
import { getFluentTokens } from '../theme/fluentTokens';
import { HomePins } from './HomePins';

let mockUserId = 4101;
let mockDeniedPermissions: string[] = [];

jest.mock('../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: mockUserId, username: 'pin-user', full_name: 'Тест Пинов', role: 'user' },
    offlineMode: true,
    hasPermission: (permission: string) => !mockDeniedPermissions.includes(permission),
    logout: jest.fn(async () => undefined),
  }),
}));

jest.mock('../api/settingsApi', () => ({
  getMySettings: jest.fn(),
  updateMySettings: jest.fn(),
}));

jest.mock('../navigation/moduleRegistry', () => ({ openPortalPath: jest.fn() }));
jest.mock('../navigation/useNativeBottomNavInset', () => ({ useNativeBottomNavInset: () => 0 }));
jest.mock('../updates/useMobileUpdater', () => ({
  ...jest.requireActual('../updates/useMobileUpdater'),
  useMobileUpdater: () => ({
    state: { status: 'current', feed: null, progress: 0, bytesWritten: 0, totalBytes: 0, message: '', canOpenInstallerSettings: false },
    installUpdate: jest.fn(async () => undefined),
    openInstallerSettings: jest.fn(async () => undefined),
    checkForUpdate: jest.fn(async () => undefined),
  }),
}));

const tokens = getFluentTokens('light');
const pinKey = (userId: number) => `hubit_user_preferences_cache_u${userId}_home_pins`;
const secureStore = jest.mocked(SecureStore);
const realGetImplementation = secureStore.getItemAsync.getMockImplementation();
const realSetImplementation = secureStore.setItemAsync.getMockImplementation();

function Harness() {
  return (
    <PreferencesProvider>
      <NativeMenuScreen />
      <HomePins tokens={tokens} />
    </PreferencesProvider>
  );
}

async function renderHarness() {
  const view = await render(<Harness />);
  await waitFor(() => expect(view.getByText('Звезда закрепляет раздел на главной.')).toBeTruthy());
  await waitFor(() => expect(view.getByLabelText('На главной: Адресная книга').props.accessibilityState.disabled).toBe(false));
  return view;
}

beforeEach(() => {
  mockUserId += 17;
  mockDeniedPermissions = [];
  jest.clearAllMocks();
  if (realGetImplementation) secureStore.getItemAsync.mockImplementation(realGetImplementation);
  if (realSetImplementation) secureStore.setItemAsync.mockImplementation(realSetImplementation);
});

describe('HomePins', () => {
  it('pins offline modules, navigates, reorders and restores local order independently of bottom navigation', async () => {
    const preferencesKey = `hubit_user_preferences_cache_u${mockUserId}`;
    const preferencesEnvelope = JSON.stringify({
      user_id: mockUserId,
      preferences: { mobile_bottom_nav_items: ['/tasks', '/chat'] },
    });
    await SecureStore.setItemAsync(preferencesKey, preferencesEnvelope);
    const view = await renderHarness();
    const search = view.getByLabelText('Поиск по меню');
    await fireEvent.changeText(search, 'инвентарь');
    expect(view.getByLabelText('На главной: Инвентарь')).toBeTruthy();
    await fireEvent.changeText(search, '');

    await fireEvent.press(view.getByLabelText('На главной: Адресная книга'));
    await waitFor(async () => expect(JSON.parse(await SecureStore.getItemAsync(pinKey(mockUserId)) || '[]')).toEqual(['/address-book']));
    await fireEvent.press(view.getByLabelText('На главной: Инвентарь'));
    await waitFor(async () => expect(JSON.parse(await SecureStore.getItemAsync(pinKey(mockUserId)) || '[]')).toEqual(['/address-book', '/database']));
    expect(settingsApi.getMySettings).not.toHaveBeenCalled();
    expect(settingsApi.updateMySettings).not.toHaveBeenCalled();

    expect((await view.findAllByLabelText(/Открыть избранное:/)).map((node) => node.props.accessibilityLabel)).toEqual([
      'Открыть избранное: Адресная книга',
      'Открыть избранное: Инвентарь',
    ]);
    await fireEvent.press(view.getByLabelText('Открыть избранное: Инвентарь'));
    expect(openPortalPath).toHaveBeenCalledWith('/database');

    await fireEvent.press(view.getByLabelText('Изменить'));
    await fireEvent.press(view.getByLabelText('Поднять Инвентарь'));
    await waitFor(async () => expect(JSON.parse(await SecureStore.getItemAsync(pinKey(mockUserId)) || '[]')).toEqual(['/database', '/address-book']));

    await view.unmount();
    const reopened = await renderHarness();
    expect((await reopened.findAllByLabelText(/Открыть избранное:/)).map((node) => node.props.accessibilityLabel)).toEqual([
      'Открыть избранное: Инвентарь',
      'Открыть избранное: Адресная книга',
    ]);
    expect(await SecureStore.getItemAsync(preferencesKey)).toBe(preferencesEnvelope);

    await fireEvent.press(reopened.getByLabelText('Изменить'));
    await fireEvent.press(reopened.getByLabelText('Убрать с главной: Инвентарь'));
    await fireEvent.press(reopened.getByLabelText('Убрать с главной: Адресная книга'));
    await waitFor(async () => expect(JSON.parse(await SecureStore.getItemAsync(pinKey(mockUserId)) || '[]')).toEqual([]));
    expect(reopened.queryByText('Избранное')).toBeNull();
    await reopened.unmount();
    const emptyReopen = await renderHarness();
    expect(emptyReopen.queryByText('Избранное')).toBeNull();
  });

  it('hides revoked or unknown entries while preserving their stored order', async () => {
    const stored = ['/unknown-path', '/menu', '/dashboard', '/database', '/address-book'];
    await SecureStore.setItemAsync(pinKey(mockUserId), JSON.stringify(stored));
    const view = await renderHarness();
    await waitFor(() => expect(view.getByLabelText('Открыть избранное: Адресная книга')).toBeTruthy());
    expect(view.queryByLabelText('Открыть избранное: /unknown-path')).toBeNull();

    mockDeniedPermissions = ['dashboard.read'];
    await view.rerender(<Harness />);
    expect(view.queryByLabelText('Открыть избранное: Адресная книга')).toBeNull();
    expect(view.queryByLabelText('На главной: Адресная книга')).toBeNull();
    expect(JSON.parse(await SecureStore.getItemAsync(pinKey(mockUserId)) || '[]')).toEqual(stored);

    mockDeniedPermissions = [];
    await view.rerender(<Harness />);
    await waitFor(() => expect(view.getByLabelText('Открыть избранное: Адресная книга')).toBeTruthy());
    expect(view.getByLabelText('На главной: Адресная книга')).toBeTruthy();
    expect(JSON.parse(await SecureStore.getItemAsync(pinKey(mockUserId)) || '[]')).toEqual(stored);
  });

  it('treats corrupt local pins as empty without writing or disturbing unrelated preferences', async () => {
    const preferencesKey = `hubit_user_preferences_cache_u${mockUserId}`;
    const preferencesEnvelope = JSON.stringify({
      user_id: mockUserId,
      preferences: { mobile_bottom_nav_items: ['/mail', '/chat'] },
    });
    await SecureStore.setItemAsync(preferencesKey, preferencesEnvelope);
    await SecureStore.setItemAsync(pinKey(mockUserId), '{corrupt');
    secureStore.setItemAsync.mockClear();

    const view = await renderHarness();
    await waitFor(() => expect(view.getByLabelText('На главной: Адресная книга').props.accessibilityState.disabled).toBe(false));
    expect(view.queryByText('Избранное')).toBeNull();
    expect(secureStore.setItemAsync).not.toHaveBeenCalled();
    expect(await SecureStore.getItemAsync(preferencesKey)).toBe(preferencesEnvelope);

    await fireEvent.press(view.getByLabelText('На главной: Адресная книга'));
    await waitFor(async () => expect(JSON.parse(await SecureStore.getItemAsync(pinKey(mockUserId)) || '[]')).toEqual(['/address-book']));
    expect(await SecureStore.getItemAsync(preferencesKey)).toBe(preferencesEnvelope);
  });

  it('does not publish a stale pending read after the account changes', async () => {
    const firstUser = mockUserId;
    const secondUser = mockUserId + 1000;
    await SecureStore.setItemAsync(pinKey(firstUser), JSON.stringify(['/address-book']));
    await SecureStore.setItemAsync(pinKey(secondUser), JSON.stringify(['/database']));
    let releaseRead!: (value: string | null) => void;
    const pendingRead = new Promise<string | null>((resolve) => { releaseRead = resolve; });
    let delayed = true;
    secureStore.getItemAsync.mockImplementation(async (key: string) => {
      if (delayed && key === pinKey(firstUser)) return pendingRead;
      return realGetImplementation?.(key) ?? null;
    });

    const view = await render(<Harness />);
    mockUserId = secondUser;
    await view.rerender(<Harness />);
    await waitFor(() => expect(view.getByLabelText('Открыть избранное: Инвентарь')).toBeTruthy());
    expect(view.queryByLabelText('Открыть избранное: Адресная книга')).toBeNull();
    delayed = false;
    await act(async () => releaseRead(JSON.stringify(['/address-book'])));
    await waitFor(() => expect(view.getByLabelText('На главной: Адресная книга').props.accessibilityState.disabled).toBe(false));
    expect(view.getByLabelText('Открыть избранное: Инвентарь')).toBeTruthy();
    expect(view.queryByLabelText('Открыть избранное: Адресная книга')).toBeNull();
    expect(JSON.parse(await SecureStore.getItemAsync(pinKey(secondUser)) || '[]')).toEqual(['/database']);
  });

  it('blocks writes after a rejected read and retries the read', async () => {
    let failRead = true;
    secureStore.getItemAsync.mockImplementation(async (key: string) => {
      if (failRead && key === pinKey(mockUserId)) throw new Error('read failed');
      return realGetImplementation?.(key) ?? null;
    });
    const view = await render(<Harness />);

    expect(await view.findByText('Не удалось прочитать избранное.')).toBeTruthy();
    expect(view.getByLabelText('На главной: Адресная книга').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('На главной: Адресная книга'));
    expect(JSON.parse(await realGetImplementation?.(pinKey(mockUserId)) || '[]')).toEqual([]);

    failRead = false;
    await fireEvent.press(view.getByLabelText('Повторить чтение'));
    await waitFor(() => expect(view.getByLabelText('На главной: Адресная книга').props.accessibilityState.disabled).toBe(false));
    await fireEvent.press(view.getByLabelText('На главной: Адресная книга'));
    await waitFor(async () => expect(JSON.parse(await realGetImplementation?.(pinKey(mockUserId)) || '[]')).toEqual(['/address-book']));
  });

  it('keeps the retryable prior selection and error after a rejected save', async () => {
    await SecureStore.setItemAsync(pinKey(mockUserId), JSON.stringify(['/address-book']));
    let failWrite = true;
    secureStore.setItemAsync.mockImplementation(async (key: string, value: string) => {
      if (failWrite && key === pinKey(mockUserId)) throw new Error('write failed');
      return realSetImplementation?.(key, value);
    });
    const view = await renderHarness();

    await fireEvent.press(view.getByLabelText('На главной: Инвентарь'));
    expect(await view.findByText('Не удалось сохранить избранное. Повторите действие.')).toBeTruthy();
    expect(JSON.parse(await realGetImplementation?.(pinKey(mockUserId)) || '[]')).toEqual(['/address-book']);
    expect(view.getByLabelText('На главной: Инвентарь').props.accessibilityState.checked).toBe(false);

    failWrite = false;
    await fireEvent.press(view.getByLabelText('На главной: Инвентарь'));
    await waitFor(async () => expect(JSON.parse(await realGetImplementation?.(pinKey(mockUserId)) || '[]')).toEqual(['/address-book', '/database']));
  });
});
