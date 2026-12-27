import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AppState, Text, type AppStateStatus } from 'react-native';
import * as authApi from '../api/authApi';
import apiClient from '../api/client';
import * as nativeConnectivity from '../network/nativeConnectivity';
import * as biometricAuth from './biometricAuth';
import * as tokenStore from './tokenStore';
import { AuthProvider, useAuth, useServerCheck, type ServerCheck } from './AuthContext';
import { AppLockGate } from './AppLockGate';
import { endMobileSession } from './logout';

type ConnectivitySnapshot = {
  available: boolean;
  online: boolean;
  connected: boolean;
  transport: 'none' | 'wifi' | 'vpn';
  metered: boolean;
  changedAtMs: number;
};

const mockConnectivityListeners = new Set<(snapshot: ConnectivitySnapshot) => void>();
const mockAppStateListeners = new Set<(state: AppStateStatus) => void>();
const mockAppLockUnlock = jest.fn(async () => undefined);

function emitConnectivity(snapshot: ConnectivitySnapshot) {
  mockConnectivityListeners.forEach((listener) => listener(snapshot));
}

function emitAppState(state: AppStateStatus) {
  mockAppStateListeners.forEach((listener) => listener(state));
}

const OFFLINE_SNAPSHOT: ConnectivitySnapshot = {
  available: true,
  online: false,
  connected: false,
  transport: 'none',
  metered: false,
  changedAtMs: 10,
};

const WIFI_SNAPSHOT: ConnectivitySnapshot = {
  available: true,
  online: true,
  connected: true,
  transport: 'wifi',
  metered: false,
  changedAtMs: 11,
};

const TRANSPORT_ERROR = Object.assign(new Error('Network Error'), {
  isAxiosError: true,
  code: 'ERR_NETWORK',
  response: undefined,
});

jest.mock('../network/nativeConnectivity', () => ({
  getNativeConnectivitySnapshot: jest.fn(async () => ({
    available: false,
    online: false,
    connected: false,
    transport: 'none',
    metered: false,
    changedAtMs: 0,
  })),
  subscribeNativeConnectivity: jest.fn((listener) => {
    mockConnectivityListeners.add(listener);
    return { remove: jest.fn(() => mockConnectivityListeners.delete(listener)) };
  }),
}));

jest.mock('../api/authApi', () => ({
  fetchMe: jest.fn(),
  login: jest.fn(),
  startTwoFactorSetup: jest.fn(),
  verifyTwoFactorSetup: jest.fn(),
  verifyTwoFactorLogin: jest.fn(),
  renewMobileBiometricSession: jest.fn(),
  enrollMobileBiometricSession: jest.fn(),
  revokeMobileBiometricSession: jest.fn(async () => undefined),
}));

jest.mock('./tokenStore', () => ({
  getSessionGeneration: () => 1,
  getAccessToken: async () => null,
  getClientDeviceId: async () => null,
  hasSession: jest.fn(async () => true),
  getRefreshToken: jest.fn(async () => null),
  getSessionUserId: jest.fn(async () => 7),
  getCachedSessionUser: jest.fn(async () => null),
  setCachedSessionUser: jest.fn(async () => undefined),
  setSessionUserId: jest.fn(async () => undefined),
  setTokens: jest.fn(async () => undefined),
  setClientDeviceId: jest.fn(async () => undefined),
  clearTokens: jest.fn(async () => undefined),
  markSessionDeactivated: jest.fn(async () => undefined),
  readSessionDeactivationMark: jest.fn(async () => false),
  isSessionDeactivationMarked: jest.fn(() => false),
  clearDeactivatedTokens: jest.fn(async () => true),
}));

jest.mock('./biometricAuth', () => ({
  BiometricUnavailableError: class BiometricUnavailableError extends Error {},
  isBiometricLoginEnabled: jest.fn(async () => true),
  getBiometricLoginUserId: jest.fn(async () => 7),
  getAppLockSettings: jest.fn(async () => ({ enabled: false, timeoutSeconds: 60 })),
  shouldLockAfterBackground: jest.fn(() => false),
  subscribeAppLockSettings: jest.fn(() => jest.fn()),
  unlockBiometricAppLock: () => mockAppLockUnlock(),
  unlockBiometricLogin: jest.fn(),
  disableBiometricLogin: jest.fn(async () => undefined),
  enableBiometricLogin: jest.fn(),
}));

jest.mock('../chat/chatSocket', () => ({
  chatSocket: { disconnect: jest.fn() },
}));

jest.mock('./logout', () => ({
  endMobileSession: jest.fn(async () => undefined),
}));

jest.mock('./sessionEvents', () => ({
  subscribeSessionExpired: jest.fn(() => () => undefined),
}));

jest.mock('expo-screen-capture', () => ({
  allowScreenCaptureAsync: jest.fn(async () => undefined),
  preventScreenCaptureAsync: jest.fn(async () => undefined),
}));

jest.mock('../native/haptics', () => ({
  hapticError: jest.fn(async () => undefined),
  hapticSuccess: jest.fn(async () => undefined),
}));

jest.mock('../accessibility/useReducedMotion', () => ({
  useReducedMotion: () => true,
}));

const cachedUser = {
  id: 7,
  username: 'mobile-test',
  role: 'viewer',
  permissions: ['dashboard.read'],
};

let currentAuth: ReturnType<typeof useAuth> | null = null;

function Probe() {
  currentAuth = useAuth();
  return (
    <>
      <Text>{currentAuth.loading ? 'loading' : currentAuth.user?.username || 'locked'}</Text>
      <Text testID="offline-mode">{currentAuth.offlineMode ? 'offline' : 'online'}</Text>
      <Text testID="restore-state">{currentAuth.sessionRestoreState}</Text>
      <Text testID="conn-offline">{currentAuth.connectivityOffline ? 'offline' : 'online'}</Text>
      <Text testID="net-restricted">{currentAuth.sessionNetworkRestricted ? 'restricted' : 'allowed'}</Text>
      <Text testID="app-lock-pending">{currentAuth.appLockPendingUnlock ? 'pending' : 'clear'}</Text>
    </>
  );
}

async function settleAttempts() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('AuthProvider offline session', () => {
  const originalState = Object.getOwnPropertyDescriptor(AppState, 'currentState');

  beforeEach(() => {
    currentAuth = null;
    mockConnectivityListeners.clear();
    mockAppStateListeners.clear();
    mockAppLockUnlock.mockClear();
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
      mockAppStateListeners.add(listener);
      return { remove: jest.fn(() => mockAppStateListeners.delete(listener)) };
    });
    jest.mocked(tokenStore.hasSession).mockResolvedValue(true);
    jest.mocked(tokenStore.getRefreshToken).mockResolvedValue(null);
    jest.mocked(tokenStore.getSessionUserId).mockResolvedValue(7);
    jest.mocked(tokenStore.getCachedSessionUser).mockResolvedValue(cachedUser);
    jest.mocked(biometricAuth.isBiometricLoginEnabled).mockResolvedValue(true);
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue({
      available: false,
      online: false,
      connected: false,
      transport: 'none',
      metered: false,
      changedAtMs: 0,
    });
    jest.mocked(authApi.fetchMe).mockReset();
    jest.mocked(tokenStore.clearTokens).mockClear();
    jest.mocked(tokenStore.setCachedSessionUser).mockClear();
    jest.mocked(tokenStore.markSessionDeactivated).mockClear();
    jest.mocked(tokenStore.readSessionDeactivationMark).mockResolvedValue(false);
    jest.mocked(tokenStore.isSessionDeactivationMarked).mockReturnValue(false);
    jest.mocked(tokenStore.clearDeactivatedTokens).mockClear();
    jest.mocked(endMobileSession).mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalState) Object.defineProperty(AppState, 'currentState', originalState);
    jest.useRealTimers();
  });

  it('opens the cached session instantly on a dead network and validates it in the background', async () => {
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue(OFFLINE_SNAPSHOT);
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);

    const view = await render(<AuthProvider><Probe /></AuthProvider>);

    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(view.getByTestId('conn-offline').props.children).toBe('offline');
    expect(view.getByTestId('restore-state').props.children).toBe('checking');
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();
  });

  it('opens the cached session instantly when only a refresh token is stored', async () => {
    jest.mocked(tokenStore.hasSession).mockResolvedValue(false);
    jest.mocked(tokenStore.getRefreshToken).mockResolvedValue('stored-refresh');
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue(OFFLINE_SNAPSHOT);
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);

    const view = await render(<AuthProvider><Probe /></AuthProvider>);

    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
  });

  it('replaces the cached identity and permissions after the background check succeeds', async () => {
    const freshUser = { ...cachedUser, permissions: ['dashboard.read', 'tasks.read'] };
    let resolveFetch: ((user: typeof freshUser) => void) | undefined;
    jest.mocked(authApi.fetchMe).mockImplementationOnce(() => new Promise((resolve) => {
      resolveFetch = resolve;
    }));

    const view = await render(<AuthProvider><Probe /></AuthProvider>);

    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(currentAuth?.hasPermission('tasks.read')).toBe(false);

    await act(async () => resolveFetch?.(freshUser));
    await waitFor(() => expect(view.getByTestId('offline-mode').props.children).toBe('online'));
    expect(currentAuth?.hasPermission('tasks.read')).toBe(true);
    expect(view.getByTestId('restore-state').props.children).toBe('idle');
    expect(tokenStore.setCachedSessionUser).toHaveBeenCalledWith(freshUser);
  });

  it('retries on every reachable connectivity event and reconnects after a transport change', async () => {
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('mobile-test')).toBeTruthy());
    await settleAttempts();
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);

    for (let attempt = 2; attempt <= 4; attempt += 1) {
      await act(async () => emitConnectivity({
        ...WIFI_SNAPSHOT,
        changedAtMs: 10 + attempt,
      }));
      await waitFor(() => expect(authApi.fetchMe).toHaveBeenCalledTimes(attempt));
      await settleAttempts();
    }
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();

    // The same connected state over a new transport (VPN on) is a fresh signal.
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    await act(async () => emitConnectivity({
      ...WIFI_SNAPSHOT,
      transport: 'vpn',
      changedAtMs: 30,
    }));
    await waitFor(() => expect(view.getByTestId('offline-mode').props.children).toBe('online'));
    expect(authApi.fetchMe).toHaveBeenCalledTimes(5);
  });

  it('retries immediately when the app returns to the foreground', async () => {
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('mobile-test')).toBeTruthy());
    await settleAttempts();
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);

    await act(async () => emitAppState('background'));
    await act(async () => emitAppState('active'));
    await waitFor(() => expect(authApi.fetchMe).toHaveBeenCalledTimes(2));
  });

  it('leaves a stuck «no network» state on return to the app when the "back online" event was missed', async () => {
    jest.useFakeTimers();
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByTestId('offline-mode').props.children).toBe('online');

    // Wi-Fi drops while the screen is locked (outside the recent-success grace).
    await act(async () => { await jest.advanceTimersByTimeAsync(9_000); });
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    await act(async () => emitConnectivity(OFFLINE_SNAPSHOT));
    expect(view.getByTestId('conn-offline').props.children).toBe('offline');

    // Android reconnects, but the app never receives the event.
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue({
      ...WIFI_SNAPSHOT,
      changedAtMs: 50,
    });
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    await act(async () => emitAppState('background'));
    await act(async () => emitAppState('active'));
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });

    expect(view.getByTestId('conn-offline').props.children).toBe('online');
    expect(view.getByTestId('offline-mode').props.children).toBe('online');
  });

  it('probes the server on its own while only the physical layer says offline', async () => {
    jest.useFakeTimers();
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    await act(async () => { await jest.advanceTimersByTimeAsync(9_000); });
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    await act(async () => emitConnectivity(OFFLINE_SNAPSHOT));
    expect(view.getByTestId('conn-offline').props.children).toBe('offline');

    // No event, no foreground change: the periodic probe alone gets the app back.
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
    expect(view.getByTestId('conn-offline').props.children).toBe('online');
  });

  it('«Проверить связь» (checkServerNow) обновляет useAuth только при выходе из офлайна', async () => {
    jest.useFakeTimers();
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue(OFFLINE_SNAPSHOT);
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    const authRenders: boolean[] = [];
    const checkRenders: (ServerCheck | null)[] = [];
    const AuthConsumer = React.memo(function AuthConsumer() {
      authRenders.push(useAuth().offlineMode);
      return null;
    });
    const CheckConsumer = React.memo(function CheckConsumer() {
      checkRenders.push(useServerCheck());
      return null;
    });
    const view = await render(<AuthProvider><Probe /><AuthConsumer /><CheckConsumer /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');

    async function check(ok: boolean) {
      authRenders.length = 0;
      checkRenders.length = 0;
      jest.mocked(authApi.fetchMe).mockImplementationOnce(async () => {
        jest.advanceTimersByTime(17);
        if (!ok) throw TRANSPORT_ERROR;
        return cachedUser;
      });
      await act(async () => { await expect(currentAuth!.checkServerNow()).resolves.toBe(ok); });
      expect(checkRenders).toEqual([{ at: Date.now(), ok, ms: 17 }]);
      return authRenders.slice();
    }

    const offlineFailure = await check(false);
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');

    const recovery = await check(true);
    expect(view.getByTestId('offline-mode').props.children).toBe('online');
    const onlineSuccess = await check(true);
    const onlineFailure = await check(false);
    expect(view.getByTestId('offline-mode').props.children).toBe('online');
    expect({ offlineFailure, recovery, onlineSuccess, onlineFailure }).toEqual({
      offlineFailure: [], recovery: [false], onlineSuccess: [], onlineFailure: [],
    });
  });

  it('confirms a burst of task transport errors once and recovers without an Android network event', async () => {
    jest.useFakeTimers();
    const fetchMe = jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await settleAttempts();
    fetchMe.mockClear().mockRejectedValue(TRANSPORT_ERROR);
    const failRequest = (code: string) => apiClient.get('/hub/tasks', {
      adapter: async config => { throw Object.assign(new Error(code), { code, config }); },
    }).catch(error => error.code);
    await act(async () => {
      expect(await failRequest('ERR_CANCELED')).toBe('ERR_CANCELED');
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(fetchMe).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.all([failRequest('ERR_NETWORK'), failRequest('ETIMEDOUT')]);
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(view.getByTestId('conn-offline').props.children).toBe('online');
    // One confirmation and the existing recovery controller's first attempt.
    expect(fetchMe).toHaveBeenCalledTimes(2);
    let recover!: (value: typeof cachedUser) => void;
    fetchMe.mockImplementationOnce(() => new Promise(resolve => { recover = resolve; }));
    await act(async () => { await jest.advanceTimersByTimeAsync(2000); });
    const manual = currentAuth!.checkServerNow();
    await act(async () => {
      recover(cachedUser);
      await expect(manual).resolves.toBe(true);
    });
    expect(view.getByTestId('offline-mode').props.children).toBe('online');
    expect(fetchMe).toHaveBeenCalledTimes(3);
  });

  it('shares a foreground probe across screens and rechecks a failed result on resume', async () => {
    jest.useFakeTimers();
    const fetchMe = jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    await render(<AuthProvider><Probe /></AuthProvider>);
    await settleAttempts();
    let fail!: (error: Error) => void;
    fetchMe.mockClear().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    const manual = currentAuth!.checkServerNow();
    expect(fetchMe).toHaveBeenCalledTimes(1);
    await act(async () => {
      emitAppState('background');
      fail(TRANSPORT_ERROR);
      await expect(manual).resolves.toBe(false);
    });
    await act(async () => { await jest.advanceTimersByTimeAsync(90_000); });
    expect(fetchMe).toHaveBeenCalledTimes(1);
    await act(async () => { emitAppState('active'); await jest.advanceTimersByTimeAsync(0); });
    expect(fetchMe).toHaveBeenCalledTimes(2);
    expect(currentAuth!.offlineMode).toBe(false);
  });

  it('cuts off a hung shared check and ignores its late result after recovery', async () => {
    jest.useFakeTimers();
    const fetchMe = jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    await render(<AuthProvider><Probe /></AuthProvider>);
    await settleAttempts();
    let finish!: (value: typeof cachedUser) => void;
    fetchMe.mockClear().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    const check = currentAuth!.checkServerNow();
    await act(async () => { await jest.advanceTimersByTimeAsync(5000); });
    await expect(check).resolves.toBe(false);
    expect(fetchMe.mock.calls[0][0]?.signal?.aborted).toBe(true);
    expect(currentAuth!.offlineMode).toBe(false);
    await act(async () => { finish({ ...cachedUser, id: 88 }); });
    expect(currentAuth!.user?.id).toBe(7);
    expect(fetchMe).toHaveBeenCalledTimes(2);
  });

  it('detects a restored API within ten seconds after a minute of transport failures on a live network', async () => {
    jest.useFakeTimers();
    const fetchMe = jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    await render(<AuthProvider><Probe /></AuthProvider>);
    await settleAttempts();
    fetchMe.mockRejectedValue(TRANSPORT_ERROR);
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(currentAuth!.offlineMode).toBe(true);
    await act(async () => { await jest.advanceTimersByTimeAsync(65_000); });
    fetchMe.mockClear().mockResolvedValue(cachedUser);
    await act(async () => { await jest.advanceTimersByTimeAsync(10_000); });
    expect(currentAuth!.offlineMode).toBe(false);
    expect(fetchMe).toHaveBeenCalledTimes(1);
  });

  it('keeps retrying once a minute after the short backoff is exhausted', async () => {
    jest.useFakeTimers();
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);

    // Failed attempts reschedule at 2 → 5 → 15 → 30 → 60 → 60 s.
    await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(2);
    await act(async () => { await jest.advanceTimersByTimeAsync(5_000); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(3);
    await act(async () => { await jest.advanceTimersByTimeAsync(15_000); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(4);
    await act(async () => { await jest.advanceTimersByTimeAsync(30_000); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(5);
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(6);
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(7);
  });

  it('stops the retry timer in the background and resumes on return', async () => {
    jest.useFakeTimers();
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);

    await act(async () => emitAppState('background'));
    await act(async () => { await jest.advanceTimersByTimeAsync(120_000); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);

    await act(async () => emitAppState('active'));
    await waitFor(() => expect(authApi.fetchMe).toHaveBeenCalledTimes(2));
  });

  it('keeps the cached identity and cache when /auth/me answers malformed data', async () => {
    // The real fetchMe validates the payload; a captive portal answering 200
    // with HTML reaches the provider exactly like this rejection.
    jest.mocked(authApi.fetchMe).mockRejectedValue(new Error('Сервер вернул некорректный профиль пользователя'));
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('mobile-test')).toBeTruthy());
    await settleAttempts();

    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(tokenStore.setCachedSessionUser).not.toHaveBeenCalled();
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();
  });

  it('keeps the session on a non-JSON 403 but expires it on a JSON 401', async () => {
    jest.mocked(authApi.fetchMe).mockRejectedValue({
      response: { status: 403, headers: { 'content-type': 'text/html' } },
    });
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('mobile-test')).toBeTruthy());
    await settleAttempts();

    // An equally coded HTML page from a proxy or WAF is not a HUB-IT refusal.
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();

    jest.mocked(authApi.fetchMe).mockRejectedValue({
      response: { status: 401, headers: { 'content-type': 'application/json' } },
    });
    await act(async () => emitConnectivity({ ...WIFI_SNAPSHOT, changedAtMs: 20 }));
    await waitFor(() => expect(view.getByText('locked')).toBeTruthy());
    expect(view.getByTestId('restore-state').props.children).toBe('expired');
    expect(tokenStore.clearTokens).toHaveBeenCalledWith({ clearOfflineData: false });
    // An ordinary JSON 401 keeps the offline data — only the deactivation
    // signal runs the full wipe.
    expect(tokenStore.markSessionDeactivated).not.toHaveBeenCalled();
    expect(endMobileSession).not.toHaveBeenCalled();
  });

  it('wipes the account locally when the background check answers 401 + user_inactive', async () => {
    jest.mocked(authApi.fetchMe).mockRejectedValue({
      isAxiosError: true,
      config: { url: '/auth/me' },
      response: {
        status: 401,
        headers: {
          'content-type': 'application/json',
          'x-hubit-auth-reason': 'user_inactive',
        },
        data: { detail: 'User is not active' },
      },
    });

    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('locked')).toBeTruthy());

    // The cached identity is dropped and the full local wipe runs through the
    // logout path — but without any server request.
    expect(view.getByTestId('restore-state').props.children).toBe('deactivated');
    expect(currentAuth?.user).toBeNull();
    expect(currentAuth?.biometricEnabled).toBe(false);
    expect(view.getByTestId('offline-mode').props.children).toBe('online');
    expect(tokenStore.markSessionDeactivated).toHaveBeenCalledTimes(1);
    expect(endMobileSession).toHaveBeenCalledWith({ contactServer: false });
    // The wipe runs inside endMobileSession — no separate expiry path.
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();
  });

  it('wipes the account on the legacy 400 «Inactive user» answer from /auth/me', async () => {
    // Servers before the C-1 rollout have no user_inactive header — the same
    // signal arrives as 400 + detail on /auth/me only.
    jest.mocked(authApi.fetchMe).mockRejectedValue({
      isAxiosError: true,
      config: { url: '/auth/me' },
      response: {
        status: 400,
        headers: { 'content-type': 'application/json' },
        data: { detail: 'Inactive user' },
      },
    });

    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('locked')).toBeTruthy());

    expect(view.getByTestId('restore-state').props.children).toBe('deactivated');
    expect(tokenStore.markSessionDeactivated).toHaveBeenCalledTimes(1);
    expect(endMobileSession).toHaveBeenCalledWith({ contactServer: false });
  });

  it('does not wipe the account on a 400 «Inactive user» from another endpoint', async () => {
    jest.mocked(authApi.fetchMe).mockRejectedValue({
      isAxiosError: true,
      config: { url: '/profile' },
      response: {
        status: 400,
        headers: { 'content-type': 'application/json' },
        data: { detail: 'Inactive user' },
      },
    });

    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('mobile-test')).toBeTruthy());
    await settleAttempts();

    // A 400 outside /auth/me is a transport anomaly — the session survives.
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(tokenStore.markSessionDeactivated).not.toHaveBeenCalled();
    expect(endMobileSession).not.toHaveBeenCalled();
  });

  it('finishes a deferred deactivation wipe on the next cold start', async () => {
    // A headless background sync may catch the user_inactive refresh rejection
    // while no UI is mounted: the persisted mark then owns the wipe at startup.
    jest.mocked(tokenStore.readSessionDeactivationMark).mockResolvedValue(true);

    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('locked')).toBeTruthy());

    expect(view.getByTestId('restore-state').props.children).toBe('deactivated');
    expect(view.queryByText('mobile-test')).toBeNull();
    expect(endMobileSession).toHaveBeenCalledWith({ contactServer: false });
    expect(authApi.fetchMe).not.toHaveBeenCalled();
  });

  it('keeps the session and reports the restriction on a JSON 403 from HUB-IT', async () => {
    // Backend check (deps.py: ensure_admin_ip_allowed): the only JSON 403 on
    // /auth/me is the admin IP allowlist — the session stays valid in the
    // office network, so the app must keep it and keep retrying.
    jest.mocked(authApi.fetchMe).mockRejectedValue({
      response: {
        status: 403,
        headers: { 'content-type': 'application/json' },
        data: { detail: 'Admin access from this IP is not allowed' },
      },
    });
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('mobile-test')).toBeTruthy());
    await settleAttempts();

    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(view.getByTestId('net-restricted').props.children).toBe('restricted');
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();
    expect(view.getByText('mobile-test')).toBeTruthy();

    // A later transport failure clears the restriction notice…
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    await act(async () => emitConnectivity({ ...WIFI_SNAPSHOT, changedAtMs: 21 }));
    await waitFor(() => expect(view.getByTestId('net-restricted').props.children).toBe('allowed'));

    // …and a recovery from an allowed network ends the offline mode.
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    await act(async () => emitConnectivity({ ...WIFI_SNAPSHOT, changedAtMs: 22 }));
    await waitFor(() => expect(view.getByTestId('offline-mode').props.children).toBe('online'));
    expect(view.getByTestId('net-restricted').props.children).toBe('allowed');
  });

  it('restores a saved login without a cached profile on reconnect, without retrying in the background', async () => {
    jest.mocked(biometricAuth.getAppLockSettings).mockResolvedValueOnce({ enabled: true, timeoutSeconds: 60 })
      .mockResolvedValueOnce({ enabled: true, timeoutSeconds: 60 });
    jest.mocked(tokenStore.getCachedSessionUser).mockResolvedValue(null);
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue(OFFLINE_SNAPSHOT);
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(currentAuth?.sessionRestoreState).toBe('unavailable'));
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue(WIFI_SNAPSHOT);
    await act(async () => { emitAppState('background'); emitConnectivity(WIFI_SNAPSHOT); });
    expect(authApi.fetchMe).not.toHaveBeenCalled();
    await act(async () => { emitAppState('active'); emitConnectivity(WIFI_SNAPSHOT); });
    expect(view.getByTestId('restore-state').props.children).toBe('idle');
    expect(currentAuth?.user?.id).toBe(cachedUser.id);
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);
    expect(currentAuth?.appLockPendingUnlock).toBe(true);
  });

  it('rejects a different identity on automatic restore without a cached profile', async () => {
    jest.mocked(tokenStore.getCachedSessionUser).mockResolvedValue(null);
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue(OFFLINE_SNAPSHOT);
    jest.mocked(authApi.fetchMe).mockResolvedValue({ ...cachedUser, id: 8 });
    await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(currentAuth?.sessionRestoreState).toBe('unavailable'));
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue(WIFI_SNAPSHOT);
    await act(async () => emitConnectivity(WIFI_SNAPSHOT));
    expect(currentAuth?.sessionRestoreState).toBe('expired');
    expect(currentAuth?.user).toBeNull();
    expect(tokenStore.setCachedSessionUser).not.toHaveBeenCalled();
  });

  it('does not wait for a dead connection after losing and regaining Wi-Fi', async () => {
    let failOld!: (error: unknown) => void;
    jest.mocked(authApi.fetchMe).mockImplementationOnce(() => new Promise((_, reject) => { failOld = reject; }))
      .mockResolvedValue(cachedUser);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(authApi.fetchMe).toHaveBeenCalledTimes(1));
    await act(async () => { emitConnectivity(OFFLINE_SNAPSHOT); emitConnectivity(WIFI_SNAPSHOT); });
    expect(view.getByTestId('offline-mode').props.children).toBe('online');
    expect(authApi.fetchMe).toHaveBeenCalledTimes(2);
    await act(async () => failOld({ response: { status: 401, headers: { 'content-type': 'application/json' }, data: {} } }));
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();
    expect(currentAuth?.user?.id).toBe(cachedUser.id);
  });

  it('preserves the stored session on a JSON 403 without a cached profile', async () => {
    jest.mocked(tokenStore.getCachedSessionUser).mockResolvedValue(null);
    jest.mocked(authApi.fetchMe).mockRejectedValue({
      response: {
        status: 403,
        headers: { 'content-type': 'application/json' },
        data: { detail: 'Admin access from this IP is not allowed' },
      },
    });
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('locked')).toBeTruthy());

    expect(view.getByTestId('restore-state').props.children).toBe('unavailable');
    expect(view.getByTestId('net-restricted').props.children).toBe('restricted');
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    await act(async () => emitConnectivity({ ...WIFI_SNAPSHOT, transport: 'vpn' }));
    expect(currentAuth?.user?.id).toBe(cachedUser.id);
    expect(currentAuth?.sessionNetworkRestricted).toBe(false);
  });

  it('ignores a cached identity whose id does not match the stored session user', async () => {
    jest.mocked(tokenStore.getSessionUserId).mockResolvedValue(8);
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue(OFFLINE_SNAPSHOT);

    const view = await render(<AuthProvider><Probe /></AuthProvider>);

    await waitFor(() => expect(view.getByText('locked')).toBeTruthy());
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(authApi.fetchMe).not.toHaveBeenCalled();
  });

  it('expires the session when the server answers a different user id', async () => {
    jest.mocked(authApi.fetchMe).mockResolvedValue({ ...cachedUser, id: 8 });
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('locked')).toBeTruthy());

    expect(tokenStore.clearTokens).toHaveBeenCalledWith({ clearOfflineData: false });
    expect(view.getByTestId('restore-state').props.children).toBe('expired');
  });

  it('does not resurrect the session when logout lands during background recovery', async () => {
    let finishFetch: ((user: typeof cachedUser) => void) | undefined;
    jest.mocked(authApi.fetchMe).mockImplementation(() => new Promise((resolve) => {
      finishFetch = resolve;
    }));
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(view.getByText('mobile-test')).toBeTruthy());

    await act(async () => { await currentAuth!.logout(); });
    await act(async () => finishFetch?.(cachedUser));

    expect(currentAuth?.user).toBeNull();
    expect(view.getByText('locked')).toBeTruthy();
  });

  it('covers the cached content with the app lock when the lock is enabled', async () => {
    jest.mocked(biometricAuth.getAppLockSettings).mockResolvedValue({
      enabled: true,
      timeoutSeconds: 60,
    });
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    let finishLock: (() => void) | undefined;
    mockAppLockUnlock.mockImplementation(() => new Promise<undefined>((resolve) => {
      finishLock = () => resolve(undefined);
    }));

    const view = await render(<AuthProvider><AppLockGate /><Probe /></AuthProvider>);

    // The lock modal mounts in the same frame as the cached shell — content is
    // present underneath but never exposed ahead of the fingerprint prompt.
    await waitFor(() => expect(view.getByTestId('app-lock-scroll')).toBeTruthy());
    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(view.getByTestId('app-lock-pending').props.children).toBe('pending');
    await waitFor(() => expect(mockAppLockUnlock).toHaveBeenCalled());

    await act(async () => finishLock?.());
    await waitFor(() => expect(view.queryByTestId('app-lock-scroll')).toBeNull());
    expect(view.getByTestId('app-lock-pending').props.children).toBe('clear');
  });

  it('abandons a suspended probe after a background resume and ignores its late resolution', async () => {
    jest.useFakeTimers();
    let resolveFirst: ((user: typeof cachedUser) => void) | undefined;
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    jest.mocked(authApi.fetchMe).mockImplementationOnce(() => new Promise((resolve) => {
      resolveFirst = resolve;
    }));

    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);
    const firstOptions = jest.mocked(authApi.fetchMe).mock.calls[0][0] as
      { timeoutMs?: number; signal?: AbortSignal };
    expect(firstOptions.signal?.aborted).toBe(false);

    // Android suspends the pending request while the app is off screen: the OS
    // keeps the socket open, so neither the timeout nor the promise fire.
    await act(async () => emitAppState('background'));
    await act(async () => { await jest.advanceTimersByTimeAsync(6_000); });
    await act(async () => emitAppState('active'));
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });

    // A fresh probe starts immediately instead of waiting on the suspended one.
    expect(authApi.fetchMe).toHaveBeenCalledTimes(2);
    expect(firstOptions.signal?.aborted).toBe(true);
    expect(view.getByTestId('offline-mode').props.children).toBe('online');

    // The abandoned attempt cannot expire the session or switch the identity
    // when the OS finally lets it resolve with a different user.
    const foreignUser = { ...cachedUser, id: 9, username: 'other-user' };
    await act(async () => resolveFirst?.(foreignUser));
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(view.getByTestId('offline-mode').props.children).toBe('online');
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();
  });

  it('aborts a never-settling foreground probe at the watchdog deadline and retries', async () => {
    jest.useFakeTimers();
    let rejectFirst: ((error: unknown) => void) | undefined;
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    jest.mocked(authApi.fetchMe).mockImplementationOnce(() => new Promise((_, reject) => {
      rejectFirst = reject;
    }));

    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);
    const firstOptions = jest.mocked(authApi.fetchMe).mock.calls[0][0] as
      { timeoutMs?: number; signal?: AbortSignal };

    // At the 5 s deadline the watchdog abandons the dead probe and queues the
    // regular 2 s retry from the existing backoff ladder.
    await act(async () => { await jest.advanceTimersByTimeAsync(5_000); });
    expect(firstOptions.signal?.aborted).toBe(true);
    await act(async () => { await jest.advanceTimersByTimeAsync(2_000); });
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(2);
    expect(view.getByTestId('offline-mode').props.children).toBe('online');

    // A late rejection from the abandoned attempt must not expire the session
    // that recovered in the meantime.
    await act(async () => rejectFirst?.(TRANSPORT_ERROR));
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(view.getByTestId('offline-mode').props.children).toBe('online');
    expect(tokenStore.clearTokens).not.toHaveBeenCalled();
  });

  it('blocks recovery probes while a terminal session teardown is pending', async () => {
    jest.useFakeTimers();
    let finishClear: (() => void) | undefined;
    jest.mocked(tokenStore.clearTokens).mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishClear = () => resolve();
    }));
    jest.mocked(authApi.fetchMe).mockResolvedValue({ ...cachedUser, id: 9 });

    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(tokenStore.clearTokens).toHaveBeenCalledWith({ clearOfflineData: false });

    // The 5 s watchdog plus a connectivity/foreground signal must not abandon
    // the attempt or start a fresh probe while the foreign-identity teardown
    // is still erasing the session.
    await act(async () => { await jest.advanceTimersByTimeAsync(6_000); });
    await act(async () => emitConnectivity({ ...WIFI_SNAPSHOT, changedAtMs: 40 }));
    await act(async () => emitAppState('background'));
    await act(async () => emitAppState('active'));
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);

    await act(async () => finishClear?.());
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByText('locked')).toBeTruthy();
    expect(view.getByTestId('restore-state').props.children).toBe('expired');
    expect(tokenStore.clearTokens).toHaveBeenCalledTimes(1);
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);
  });
  it('ignores a late foreground connectivity read when a newer offline event already applied', async () => {
    jest.useFakeTimers();
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByTestId('conn-offline').props.children).toBe('online');

    // Move beyond the recent-success grace so the next drop applies at once.
    await act(async () => { await jest.advanceTimersByTimeAsync(9_000); });

    // The network really is down already: probes fail from here on.
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);

    // The foreground re-read is slow: its answer describes the pre-offline world.
    let resolveRead!: (snapshot: ConnectivitySnapshot) => void;
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockImplementation(
      () => new Promise((resolve) => { resolveRead = resolve; }),
    );
    await act(async () => emitAppState('background'));
    await act(async () => emitAppState('active'));

    // While the read is still in flight the drop event arrives and applies.
    await act(async () => emitConnectivity({ ...OFFLINE_SNAPSHOT, changedAtMs: 60 }));
    expect(view.getByTestId('conn-offline').props.children).toBe('offline');

    await act(async () => {
      resolveRead({ ...WIFI_SNAPSHOT, changedAtMs: 61 });
      await jest.advanceTimersByTimeAsync(0);
    });
    // The stale «online» answer must not undo the newer offline event.
    expect(view.getByTestId('conn-offline').props.children).toBe('offline');

    // Only a fresh network signal reconnects the app.
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    jest.mocked(nativeConnectivity.getNativeConnectivitySnapshot).mockResolvedValue({
      ...WIFI_SNAPSHOT,
      changedAtMs: 62,
    });
    await act(async () => emitConnectivity({ ...WIFI_SNAPSHOT, changedAtMs: 63 }));
    expect(view.getByTestId('conn-offline').props.children).toBe('online');
  });

  it('does not probe the network for connectivity events while the app is in the background', async () => {
    jest.useFakeTimers();
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByText('mobile-test')).toBeTruthy();
    expect(authApi.fetchMe).toHaveBeenCalledTimes(1);

    await act(async () => emitAppState('background'));
    jest.mocked(authApi.fetchMe).mockClear();

    await act(async () => emitConnectivity({ ...WIFI_SNAPSHOT, changedAtMs: 70 }));
    await act(async () => { await jest.advanceTimersByTimeAsync(5_000); });
    expect(authApi.fetchMe).not.toHaveBeenCalled();

    await act(async () => emitAppState('active'));
    await waitFor(() => expect(authApi.fetchMe).toHaveBeenCalled());
  });

  it('stays offline when Wi-Fi returns but the server is still unreachable, until a probe succeeds', async () => {
    jest.useFakeTimers();
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    const view = await render(<AuthProvider><Probe /></AuthProvider>);
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByTestId('offline-mode').props.children).toBe('online');

    // Confirmed physical drop after the grace window: the session latches offline.
    await act(async () => { await jest.advanceTimersByTimeAsync(9_000); });
    jest.mocked(authApi.fetchMe).mockRejectedValue(TRANSPORT_ERROR);
    await act(async () => emitConnectivity({ ...OFFLINE_SNAPSHOT, changedAtMs: 60 }));
    expect(view.getByTestId('conn-offline').props.children).toBe('offline');
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    await act(async () => { await jest.advanceTimersByTimeAsync(2_500); });

    // Wi-Fi is back but every server call still fails: the user must not
    // toggle back online just from the physical layer.
    await act(async () => emitConnectivity({ ...WIFI_SNAPSHOT, changedAtMs: 61 }));
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(view.getByTestId('conn-offline').props.children).toBe('online');
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');
    await act(async () => { await jest.advanceTimersByTimeAsync(30_000); });
    expect(view.getByTestId('offline-mode').props.children).toBe('offline');

    // Only a validated session answer clears the offline mode.
    jest.mocked(authApi.fetchMe).mockResolvedValue(cachedUser);
    await act(async () => emitConnectivity({ ...WIFI_SNAPSHOT, changedAtMs: 62 }));
    await waitFor(() => expect(view.getByTestId('offline-mode').props.children).toBe('online'));
  });

});
