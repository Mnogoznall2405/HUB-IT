import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { Dimensions, Keyboard, Platform, StyleSheet, type KeyboardEvent } from 'react-native';
import type { TestInstance } from 'test-renderer';
import { createOpenCodeSession, OPEN_CODE_PATH } from '../../api/mobileOpenCode';
import { MobileOpenCodeScreen } from './MobileOpenCodeScreen';

const mockApiPost = jest.fn();
const mockTokenState = {
  generation: 1,
  refresh: 'refresh-secret',
  device: 'device-one',
  sessionUserId: 7,
};
const mockAuthState = {
  user: { id: 7, username: 'admin', role: 'admin', permissions: ['chat.ai.sandbox'] },
  permissions: ['chat.ai.sandbox'],
  offlineMode: false,
  appLockPendingUnlock: false,
  hasPermission: (permission: string) => mockAuthState.permissions.includes(permission),
};

jest.mock('../../api/config', () => ({
  API_V1_BASE: 'https://hub.example.test/api/v1',
  HUB_WEB_ORIGIN: 'https://hub.example.test',
  MOBILE_AUTH_HEADER: 'X-Auth-Client',
  MOBILE_AUTH_VALUE: 'mobile',
  CLIENT_DEVICE_HEADER: 'X-Client-Device-ID',
}));

jest.mock('../../api/client', () => ({
  __esModule: true,
  default: { post: (...args: unknown[]) => mockApiPost(...args) },
  getAuthenticatedAccessToken: jest.fn(async () => 'access-secret'),
  withMobileAuthHeaders: (device?: string | null) => ({
    'X-Auth-Client': 'mobile',
    ...(device ? { 'X-Client-Device-ID': device } : {}),
  }),
}));

let mockTokenListener: ((token: string | null) => void) | undefined;

let mockFocused = true;
const mockExit = jest.fn();
jest.mock('expo-router', () => ({
  useIsFocused: () => mockFocused,
  router: { canGoBack: () => false, replace: (target: string) => mockExit(target) },
}));

jest.mock('../../auth/tokenStore', () => ({
  subscribeAccessTokenChanges: jest.fn((listener: (token: string | null) => void) => {
    mockTokenListener = listener;
    return () => { mockTokenListener = undefined; };
  }),
  getSessionGeneration: jest.fn(() => mockTokenState.generation),
  getRefreshToken: jest.fn(async () => mockTokenState.refresh),
  getClientDeviceId: jest.fn(async () => mockTokenState.device),
  getSessionUserId: jest.fn(async () => mockTokenState.sessionUserId),
}));

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => mockAuthState,
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'light' } }),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 24, right: 0, bottom: 16, left: 0 }),
}));

jest.mock('react-native-webview', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    __esModule: true,
    WebView: React.forwardRef((props: object, ref: unknown) => React.createElement(View, { ...props, ref })),
  };
});

const ORIGIN = 'https://hub.example.test';
const OPEN_CODE_URL = `${ORIGIN}${OPEN_CODE_PATH}`;
const codeA = 'a'.repeat(43);
const codeB = 'b'.repeat(43);
const bootstrapFor = (code: string) => `/api/v1/auth/mobile-web-session/bootstrap#code=${code}`;
const bootstrapUrlFor = (code: string) => `${ORIGIN}${bootstrapFor(code)}`;
const bootstrapReply = (code: string) => ({ data: { bootstrap_path: bootstrapFor(code) } });
const hashless = (url: string) => url.split('#')[0];

function resetState() {
  mockApiPost.mockReset();
  mockTokenListener = undefined;
  mockFocused = true;
  mockTokenState.generation = 1;
  mockTokenState.refresh = 'refresh-secret';
  mockTokenState.device = 'device-one';
  mockTokenState.sessionUserId = 7;
  mockAuthState.user = { id: 7, username: 'admin', role: 'admin', permissions: ['chat.ai.sandbox'] };
  mockAuthState.permissions = ['chat.ai.sandbox'];
  mockAuthState.offlineMode = false;
  mockAuthState.appLockPendingUnlock = false;
}

const hidden = { includeHiddenElements: true };

async function renderConnected(code = codeA) {
  mockApiPost.mockResolvedValueOnce(bootstrapReply(code));
  const view = await render(<MobileOpenCodeScreen />);
  await waitFor(() => expect(view.getByTestId('mobile-opencode-webview', hidden)).toBeTruthy());
  const webview = view.getByTestId('mobile-opencode-webview', hidden);
  return { view, webview, bootstrapUrl: bootstrapUrlFor(code) };
}

async function navigateTop(webview: TestInstance, url: string) {
  await fireEvent(webview, 'loadStart', { nativeEvent: { url } });
  await fireEvent(webview, 'navigationStateChange', { url });
}

async function postMessage(webview: TestInstance, payload: unknown, url: string) {
  await fireEvent(webview, 'message', { nativeEvent: { data: JSON.stringify(payload), url } });
}

beforeEach(resetState);

it('changes the particle sphere at the actual phase transition and removes it when the session is ready', async () => {
  const { view, webview } = await renderConnected();
  expect(view.getByTestId('opencode-sphere-bootstrap')).toBeTruthy();
  await navigateTop(webview, OPEN_CODE_URL);
  expect(view.getByTestId('opencode-sphere-opencode')).toBeTruthy();
  await postMessage(webview, { type: 'hubit-opencode-ready', userId: 7 }, 'https://other.example.test/');
  expect(view.getByTestId('opencode-sphere-opencode')).toBeTruthy();
  await postMessage(webview, { type: 'hubit-opencode-ready', userId: 7 }, ORIGIN);
  expect(view.queryByTestId(/^opencode-sphere-/)).toBeNull();
  expect(view.getByTestId('mobile-opencode-webview').props.pointerEvents).toBe('auto');
});

it('creates a fresh one-time session, accepts an Android origin-only bridge event and reveals only the matching account', async () => {
  const { view, webview, bootstrapUrl } = await renderConnected();

  expect(mockApiPost).toHaveBeenCalledTimes(1);
  expect(mockApiPost.mock.calls[0][0]).toBe('/auth/mobile-web-session');
  expect(mockApiPost.mock.calls[0][1]).toEqual({ refresh_token: mockTokenState.refresh, next_path: OPEN_CODE_PATH });
  expect(mockApiPost.mock.calls[0][2].headers).toEqual({ 'X-Auth-Client': 'mobile', 'X-Client-Device-ID': 'device-one' });
  expect(webview.props.source.uri).toBe(bootstrapUrl);
  expect(webview.props.source.uri).not.toContain('refresh-secret');
  expect(webview.props.source.uri).not.toContain('access-secret');

  await navigateTop(webview, hashless(bootstrapUrl));
  await postMessage(webview, { type: 'hubit-mobile-web-session-ready', next_path: OPEN_CODE_PATH }, ORIGIN);
  await waitFor(() => {
    expect(view.getByTestId('mobile-opencode-webview', hidden).props.source.uri).toBe(OPEN_CODE_URL);
  });

  const current = view.getByTestId('mobile-opencode-webview', hidden);
  await fireEvent(current, 'navigationStateChange', { url: hashless(bootstrapUrl) });
  await navigateTop(current, OPEN_CODE_URL);
  await postMessage(current, { type: 'hubit-opencode-ready', userId: 7 }, `${ORIGIN}/`);
  await waitFor(() => expect(view.queryByText('Открываем OpenCode…')).toBeNull());
  expect(view.queryByLabelText('Примеры запросов и действия OpenCode')).toBeNull();
  expect(view.getByTestId('mobile-opencode-webview').props.pointerEvents).toBe('auto');
});

it('uses the full Android viewport and restores only the system inset after typing', async () => {
  const os = Platform.OS;
  const listener = jest.spyOn(Keyboard, 'addListener');
  try {
    Platform.OS = 'android';
    const { view } = await renderConnected();
    const layout = () => StyleSheet.flatten(view.getByTestId('mobile-opencode-screen').props.style);
    expect(layout()).toMatchObject({ paddingTop: 24, paddingBottom: 16 });
    const emit = async (event: 'keyboardDidShow' | 'keyboardDidHide', screenY = 0) => {
      const callback = listener.mock.calls.find(([name]) => name === event)?.[1];
      await act(async () => { callback?.({ endCoordinates: { screenY, height: 640 - screenY } } as KeyboardEvent); });
    };
    await emit('keyboardDidShow', 380);
    expect(layout()).toMatchObject({ maxHeight: 380, paddingBottom: 0 });
    await emit('keyboardDidShow', 316);
    expect(layout().maxHeight).toBe(316);
    await emit('keyboardDidHide');
    expect(layout().paddingBottom).toBe(16);
    expect(layout().maxHeight).toBeUndefined();
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  } finally {
    listener.mockRestore();
    Platform.OS = os;
  }
});

it('follows iPhone keyboard frame changes and preserves the viewport for a floating iPad keyboard', async () => {
  const os = Platform.OS;
  const listener = jest.spyOn(Keyboard, 'addListener');
  try {
    Platform.OS = 'ios';
    const { view } = await renderConnected();
    const layout = () => StyleSheet.flatten(view.getByTestId('mobile-opencode-screen').props.style);
    const height = Dimensions.get('window').height;
    const frame = listener.mock.calls.find(([key]) => key === 'keyboardWillChangeFrame')?.[1];
    const emit = async (screenY: number, size: number) => {
      await act(async () => { frame?.({ endCoordinates: { screenY, height: size } } as KeyboardEvent); });
    };
    expect(layout().paddingBottom).toBe(16);
    await emit(height - 280, 280);
    expect(layout()).toMatchObject({ maxHeight: height - 280, paddingBottom: 0 });
    await emit(height - 330, 330);
    expect(layout().maxHeight).toBe(height - 330);
    await emit(100, 160);
    expect(layout().maxHeight).toBeUndefined();
    expect(layout().paddingBottom).toBe(16);
    await fireEvent.press(view.getByLabelText('Назад из OpenCode'));
    expect(mockExit).toHaveBeenCalledWith('/(shell)/menu');
    expect(mockApiPost).toHaveBeenCalledTimes(1);
  } finally {
    listener.mockRestore();
    Platform.OS = os;
  }
});

it('rejects external, login, portal, file and top-level GUI navigation while allowing the exact bootstrap and shared subframe', async () => {
  const { webview, bootstrapUrl } = await renderConnected();
  const should = webview.props.onShouldStartLoadWithRequest;
  const gui = `${ORIGIN}/opencode-gui/?hubShared=1&hubUserKey=u7`;

  expect(should({ url: bootstrapUrl, isTopFrame: true })).toBe(true);
  expect(should({ url: hashless(bootstrapUrl), isTopFrame: true })).toBe(true);
  expect(should({ url: OPEN_CODE_URL, isTopFrame: true })).toBe(true);
  expect(should({ url: gui, isTopFrame: undefined })).toBe(false);
  expect(should({ url: gui, isTopFrame: false })).toBe(true);
  expect(should({ url: gui, isTopFrame: true })).toBe(false);
  expect(should({ url: `${ORIGIN}/opencode-gui/?hubShared=0`, isTopFrame: false })).toBe(false);
  expect(should({ url: 'https://evil.example.test/mobile/opencode', isTopFrame: true })).toBe(false);
  expect(should({ url: `https://user:pw@hub.example.test${OPEN_CODE_PATH}`, isTopFrame: true })).toBe(false);
  expect(should({ url: `https://user@hub.example.test${OPEN_CODE_PATH}`, isTopFrame: true })).toBe(false);
  expect(should({ url: 'blob:https://hub.example.test/9f1b2c3d-0000-4000-8000-000000000000', isTopFrame: true })).toBe(false);
  expect(should({ url: `${ORIGIN}/login`, isTopFrame: true })).toBe(false);
  expect(should({ url: `${ORIGIN}/dashboard`, isTopFrame: true })).toBe(false);
  expect(should({ url: 'file:///android_asset/index.html', isTopFrame: true })).toBe(false);
  expect(should({ url: 'content://com.android.externalstorage/documents/1', isTopFrame: true })).toBe(false);
});

it('supports the stock bootstrap location.replace fallback when the bridge message is missed', async () => {
  const { view, webview, bootstrapUrl } = await renderConnected();
  await navigateTop(webview, hashless(bootstrapUrl));
  await fireEvent(webview, 'navigationStateChange', { url: OPEN_CODE_URL });
  await postMessage(webview, { type: 'hubit-opencode-ready', userId: 7 }, ORIGIN);
  await waitFor(() => expect(view.queryByText('Открываем OpenCode…')).toBeNull());
});

it('fails closed on a mismatched ready account and waits for a manual retry', async () => {
  const { view, webview, bootstrapUrl } = await renderConnected();
  await navigateTop(webview, hashless(bootstrapUrl));
  await postMessage(webview, { type: 'hubit-mobile-web-session-ready', next_path: OPEN_CODE_PATH }, ORIGIN);
  await waitFor(() => {
    expect(view.getByTestId('mobile-opencode-webview', hidden).props.source.uri).toBe(OPEN_CODE_URL);
  });
  const current = view.getByTestId('mobile-opencode-webview', hidden);
  await navigateTop(current, OPEN_CODE_URL);
  await postMessage(current, { type: 'hubit-opencode-ready', userId: 8 }, ORIGIN);
  await waitFor(() => expect(view.getByText('Не удалось подключиться')).toBeTruthy());
  expect(view.queryByTestId('mobile-opencode-webview', hidden)).toBeNull();
  expect(mockApiPost).toHaveBeenCalledTimes(1);
});

it('expires a stalled bootstrap and manual retry uses a fresh code', async () => {
  jest.useFakeTimers();
  try {
    mockApiPost.mockResolvedValueOnce(bootstrapReply(codeA)).mockResolvedValueOnce(bootstrapReply(codeB));
    const view = await render(<MobileOpenCodeScreen />);
    await waitFor(() => expect(view.getByTestId('mobile-opencode-webview', hidden)).toBeTruthy());
    expect(view.getByTestId('mobile-opencode-webview', hidden).props.source.uri).toContain(codeA);

    await waitFor(() => expect(view.getByText('Не удалось подключиться')).toBeTruthy(), { timeout: 40_000 });

    await fireEvent.press(view.getByLabelText('Повторить'));
    await waitFor(() => {
      expect(view.getByTestId('mobile-opencode-webview', hidden).props.source.uri).toContain(codeB);
    });
    expect(mockApiPost).toHaveBeenCalledTimes(2);
    expect(view.getByTestId('mobile-opencode-webview', hidden).props.source.uri).not.toContain(codeA);
  } finally {
    jest.useRealTimers();
  }
});

it.each([
  ['offline', { offlineMode: true, permissions: ['chat.ai.sandbox'] }],
  ['without sandbox permission', { offlineMode: false, permissions: [] }],
])('does not exchange tokens while %s', async (_label, patch) => {
  mockAuthState.offlineMode = patch.offlineMode;
  mockAuthState.permissions = patch.permissions;
  const view = await render(<MobileOpenCodeScreen />);
  await waitFor(() => expect(view.queryByTestId('mobile-opencode-webview', hidden)).toBeNull());
  expect(mockApiPost).not.toHaveBeenCalled();
});

it('does not exchange a web session when the stored session belongs to another account', async () => {
  mockTokenState.sessionUserId = 8;
  await expect(createOpenCodeSession(7, new AbortController().signal)).rejects.toThrow('Session changed');
  expect(mockApiPost).not.toHaveBeenCalled();
});

it('rejects a pending exchange when the session generation changes before it resolves', async () => {
  let resolvePost: (value: unknown) => void = () => {};
  mockApiPost.mockImplementation(() => new Promise((resolve) => { resolvePost = resolve; }));
  const pending = createOpenCodeSession(7, new AbortController().signal);
  await waitFor(() => expect(mockApiPost).toHaveBeenCalled());
  mockTokenState.generation = 2;
  resolvePost(bootstrapReply(codeA));
  await expect(pending).rejects.toThrow('Invalid session');
});

it.each(['logout', 'lock', 'changed generation', 'web expiry', 'reload'])('hides a previously verified conversation on %s', async (reason) => {
  const { view, webview, bootstrapUrl } = await renderConnected();
  await navigateTop(webview, hashless(bootstrapUrl));
  await navigateTop(webview, OPEN_CODE_URL);
  await postMessage(webview, { type: 'hubit-opencode-ready', userId: 7 }, ORIGIN);
  expect(view.getByTestId('mobile-opencode-webview')).toBeTruthy();
  await act(async () => { mockTokenListener?.('rotated'); });
  expect(view.getByTestId('mobile-opencode-webview')).toBeTruthy();
  if (reason === 'lock') {
    mockAuthState.appLockPendingUnlock = true;
    await view.rerender(<MobileOpenCodeScreen />);
  } else if (reason === 'web expiry') {
    await postMessage(webview, { type: 'hubit-opencode-session-ended' }, ORIGIN);
  } else if (reason === 'reload') {
    await fireEvent(webview, 'loadStart', { nativeEvent: { url: OPEN_CODE_URL } });
  } else {
    if (reason === 'changed generation') mockTokenState.generation++;
    await act(async () => { mockTokenListener?.(reason === 'logout' ? null : 'another'); });
  }
  expect(view.queryByTestId('mobile-opencode-webview', hidden)).toBeNull();
  expect(mockApiPost).toHaveBeenCalledTimes(1);
});

it.each(['//other.test/', '/dashboard', bootstrapFor(codeA) + '&next=/dashboard'])('rejects a malformed exchange path: %s', async (bootstrap_path) => {
  mockApiPost.mockResolvedValueOnce({ data: { bootstrap_path } });
  await expect(createOpenCodeSession(7, new AbortController().signal)).rejects.toThrow('Invalid session');
});

it('closes the old WebView when switching to mail and exchanges a fresh code on return', async () => {
  const { view, webview, bootstrapUrl } = await renderConnected();
  await navigateTop(webview, hashless(bootstrapUrl));
  await navigateTop(webview, OPEN_CODE_URL);
  await postMessage(webview, { type: 'hubit-opencode-ready', userId: 7 }, ORIGIN);
  expect(view.getByTestId('mobile-opencode-webview')).toBeTruthy();
  mockFocused = false;
  await view.rerender(<MobileOpenCodeScreen />);
  expect(view.queryByTestId('mobile-opencode-webview', hidden)).toBeNull();
  expect(mockApiPost).toHaveBeenCalledTimes(1);
  mockApiPost.mockResolvedValueOnce(bootstrapReply(codeB));
  mockFocused = true;
  await view.rerender(<MobileOpenCodeScreen />);
  await waitFor(() => expect(view.getByTestId('mobile-opencode-webview', hidden).props.source.uri).toBe(bootstrapUrlFor(codeB)));
  expect(view.getByText('Открываем OpenCode…')).toBeTruthy();
});
