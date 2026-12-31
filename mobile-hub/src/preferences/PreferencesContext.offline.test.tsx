import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { Platform, Pressable, Text } from 'react-native';
import { PreferencesProvider, usePreferences } from './PreferencesContext';
import { DEFAULT_PREFERENCES, normalizePreferencePayload } from './preferenceNormalizers';
import * as api from '../api/settingsApi';
import * as cache from './preferenceCache';

let mockOffline = true;
let mockRestoring = false;
let mockUser = 1;
jest.mock('../auth/AuthContext', () => ({ useAuth: () => ({ user: { id: mockUser }, offlineMode: mockOffline, loading: mockRestoring }) }));
jest.mock('../api/settingsApi', () => ({ getMySettings: jest.fn(), updateMySettings: jest.fn() }));
jest.mock('./preferenceCache', () => ({ cachePreferences: jest.fn(), readCachedPreferences: jest.fn(), readPendingPreferences: jest.fn(), writePendingPreferences: jest.fn(), readHomePins: jest.fn(async () => []), writeHomePins: jest.fn(async () => undefined) }));
function Controls() {
  const { preferences, savePreferences } = usePreferences();
  return <><Text testID="theme">{preferences.theme_mode}</Text>
    <Pressable testID="dark" onPress={() => void savePreferences({ theme_mode: 'dark' })} />
    <Pressable testID="light" onPress={() => void savePreferences({ theme_mode: 'light' })} /></>;
}
const App = () => <PreferencesProvider><Controls /></PreferencesProvider>;
beforeEach(() => {
  jest.clearAllMocks(); mockOffline = true; mockUser = 1;
  const pending = new Map<number, object>();
  jest.mocked(cache.readCachedPreferences).mockResolvedValue({ ...DEFAULT_PREFERENCES });
  jest.mocked(cache.readPendingPreferences).mockImplementation(async id => pending.get(id) || {});
  jest.mocked(cache.writePendingPreferences).mockImplementation(async (id, patch) => { pending.set(id, patch); });
  jest.mocked(cache.cachePreferences).mockResolvedValue();
  jest.mocked(api.getMySettings).mockResolvedValue({ ...DEFAULT_PREFERENCES });
  jest.mocked(api.updateMySettings).mockImplementation(async patch => normalizePreferencePayload({ ...DEFAULT_PREFERENCES, ...patch }));
});
it('persists offline preferences and synchronizes them after reconnect', async () => {
  const view = await render(<App />);
  await waitFor(() => expect(cache.readCachedPreferences).toHaveBeenCalledWith(1));
  await fireEvent.press(view.getByTestId('dark'));
  await waitFor(() => expect(cache.writePendingPreferences).toHaveBeenCalledWith(1, { theme_mode: 'dark' }));
  expect(api.updateMySettings).not.toHaveBeenCalled();
  expect(view.getByTestId('theme').props.children).toBe('dark');
  mockOffline = false; await view.rerender(<App />);
  await waitFor(() => expect(api.updateMySettings).toHaveBeenCalledWith({ theme_mode: 'dark' }));
  await waitFor(() => expect(cache.writePendingPreferences).toHaveBeenLastCalledWith(1, {}));
});
it('keeps a newer edit when an older server response finishes', async () => {
  let finish!: (value: typeof DEFAULT_PREFERENCES) => void;
  jest.mocked(api.updateMySettings).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = await render(<App />);
  await fireEvent.press(view.getByTestId('dark'));
  await waitFor(() => expect(cache.writePendingPreferences).toHaveBeenCalled());
  mockOffline = false; await view.rerender(<App />);
  await waitFor(() => expect(api.updateMySettings).toHaveBeenCalledTimes(1));
  await fireEvent.press(view.getByTestId('light'));
  await waitFor(() => expect(cache.writePendingPreferences).toHaveBeenLastCalledWith(1, { theme_mode: 'light' }));
  await act(async () => finish({ ...DEFAULT_PREFERENCES, theme_mode: 'dark' }));
  await waitFor(() => expect(api.updateMySettings).toHaveBeenLastCalledWith({ theme_mode: 'light' }));
  expect(view.getByTestId('theme').props.children).toBe('light');
});
it('does not apply a previous account response after switching users', async () => {
  let finish!: (value: typeof DEFAULT_PREFERENCES) => void;
  jest.mocked(api.getMySettings).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  mockOffline = false;
  const view = await render(<App />);
  await waitFor(() => expect(api.getMySettings).toHaveBeenCalled());
  mockUser = 2; await view.rerender(<App />);
  await act(async () => finish({ ...DEFAULT_PREFERENCES, theme_mode: 'dark' }));
  await waitFor(() => expect(cache.readCachedPreferences).toHaveBeenCalledWith(2));
  expect(view.getByTestId('theme').props.children).toBe('light');
});

it('masks the previous account preferences while the next account cache is still loading', async () => {
  const view = await render(<App />);
  await fireEvent.press(view.getByTestId('dark'));
  await waitFor(() => expect(cache.writePendingPreferences).toHaveBeenCalledWith(1, { theme_mode: 'dark' }));
  expect(view.getByTestId('theme').props.children).toBe('dark');

  let finish!: (value: typeof DEFAULT_PREFERENCES) => void;
  jest.mocked(cache.readCachedPreferences).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  mockUser = 2;
  await view.rerender(<App />);

  expect(view.getByTestId('theme').props.children).toBe('light');
  await act(async () => finish({ ...DEFAULT_PREFERENCES }));
  await waitFor(() => expect(cache.readCachedPreferences).toHaveBeenCalledWith(2));
  expect(view.getByTestId('theme').props.children).toBe('light');
});

it.each([
  ['android', 'dark', false], ['android', 'light', false], ['android', 'system', false],
  ['android', 'dark', true], ['ios', 'system', true], ['ios', 'dark', false],
] as const)('keeps the %s startup theme until the %s user cache resolves (restoring %s)', async (os, mode, restoring) => {
  const platform = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
  Object.defineProperty(Platform, 'OS', { configurable: true, value: os });
  mockUser = 0;
  mockRestoring = restoring;
  let shared!: (value: typeof DEFAULT_PREFERENCES) => void;
  let scoped!: (value: typeof DEFAULT_PREFERENCES) => void;
  jest.mocked(cache.readCachedPreferences)
    .mockImplementationOnce(() => new Promise(resolve => { shared = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { scoped = resolve; }));
  const frames: string[] = [];
  function ReadTheme() {
    frames.push(usePreferences().preferences.theme_mode);
    return null;
  }
  const screen = () => <PreferencesProvider><ReadTheme /></PreferencesProvider>;
  try {
    const view = await render(screen());
    expect(frames).toEqual(expect.arrayContaining([os === 'ios' ? 'system' : 'dark']));
    expect(frames).not.toContain('light');
    await act(async () => shared({ ...DEFAULT_PREFERENCES, theme_mode: restoring ? 'light' : mode }));
    if (restoring) expect(frames).not.toContain('light');
    expect(frames.at(-1)).toBe(mode);
    frames.length = 0;
    mockUser = 1;
    mockRestoring = false;
    await view.rerender(screen());
    await waitFor(() => expect(cache.readCachedPreferences).toHaveBeenCalledWith(1));
    expect([...new Set(frames)]).toEqual([mode]);
    await act(async () => scoped({ ...DEFAULT_PREFERENCES, theme_mode: mode }));
    expect([...new Set(frames)]).toEqual([mode]);
    await view.unmount();
  } finally { mockRestoring = false; Object.defineProperty(Platform, 'OS', platform); }
});
