import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import * as authApi from '../api/authApi';
import {
  isDefinitiveAuthRejection,
  isNetworkRestrictedRejection,
  isUserDeactivatedRejection,
  subscribeApiTransportFailure,
  warmApiConnection,
} from '../api/client';
import type { HubUser, LoginResponse, TwoFactorSetupResponse } from '../api/types';
import * as tokenStore from './tokenStore';
import { subscribeSessionExpired } from './sessionEvents';
import { chatSocket } from '../chat/chatSocket';
import { endMobileSession } from './logout';
import {
  getNativeConnectivitySnapshot,
  subscribeNativeConnectivity,
} from '../network/nativeConnectivity';
import { createDeferredOfflineConnectivityController } from '../network/nativeConnectivityGrace';
import { logChatDevice } from '../diagnostics/chatDeviceLog';
import { setNativeOfflineReadOnly } from '../offline/nativeOfflinePolicy';
import { bumpNativeChatThreadHistoryGeneration } from '../chat/nativeChatThreadHistory';
import {
  disableBiometricLogin,
  enableBiometricLogin,
  getAppLockSettings,
  getBiometricLoginUserId,
  isBiometricLoginEnabled,
  unlockBiometricLogin,
} from './biometricAuth';
import {
  clearPendingBiometricRevocation,
  rememberPendingBiometricRevocation,
} from './pendingBiometricRevocation';

export type ServerCheck = { at: number; ok: boolean; ms: number };

export type BiometricUnlockResult = {
  user: HubUser;
  offline: boolean;
};

type AuthContextValue = {
  user: HubUser | null;
  loading: boolean;
  sessionRestoreState: 'idle' | 'checking' | 'unavailable' | 'expired' | 'deactivated';
  retrySessionRestore: () => void;
  loginChallengeId: string | null;
  /** Drops a pending 2FA login challenge so the guard stops forcing /two-factor. */
  resetLoginChallenge: () => void;
  biometricEnabled: boolean;
  biometricEnrollmentAvailable: boolean;
  offlineMode: boolean;
  /** Android reports no usable network at the physical layer. */
  connectivityOffline: boolean;
  /** Manual «Проверить связь»: probes HUB-IT now; resolves true when it answered. */
  checkServerNow: () => Promise<boolean>;
  /** HUB-IT answered JSON 403: the session is valid but this network is not allowed. */
  sessionNetworkRestricted: boolean;
  vpnActive: boolean;
  offlineCacheKey: string | null;
  /** App lock is armed for the cold start and still waits for the fingerprint. */
  appLockPendingUnlock: boolean;
  markAppLockUnlocked: () => void;
  /** `setup` while native 2FA enrollment is in progress. */
  login: (username: string, password: string) => Promise<LoginResponse>;
  startTwoFactorSetup: () => Promise<TwoFactorSetupResponse>;
  verifyTwoFactorSetup: (code: string) => Promise<string[]>;
  verifyTwoFactor: (code: string, isBackup?: boolean) => Promise<void>;
  enableBiometrics: () => Promise<void>;
  skipBiometrics: () => Promise<void>;
  unlockOfflineCache: () => Promise<string>;
  unlockWithBiometrics: () => Promise<BiometricUnlockResult>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  completeAboutOnboarding: () => Promise<void>;
  hasPermission: (permission: string) => boolean;
};

const AuthContext = createContext<AuthContextValue | null>(null);
const ServerCheckContext = createContext<ServerCheck | null>(null);
const SESSION_RESTORE_RETRY_DELAY_MS = 400;
const SESSION_RESTORE_TIMEOUT_MS = 5_000;
const SESSION_RESTORE_ATTEMPT_TIMEOUT_MS = 4_000;
const SESSION_RECOVERY_ATTEMPT_TIMEOUT_MS = 5_000;
const FOREGROUND_CHECK_INTERVAL_MS = 60_000;
const API_OUTAGE_FAST_RETRY_WINDOW_MS = 120_000;
const API_OUTAGE_RETRY_CAP_MS = 10_000;

function isTransportFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true;
  return !('response' in error) || (error as { response?: unknown }).response == null;
}

// Short enum-like token for the device log: HTTP status or axios error code, never a message.
function probeErrorToken(error: unknown): string {
  const status = Number((error as { response?: { status?: unknown } })?.response?.status || 0);
  if (status) return `http${status}`;
  const code = String((error as { code?: unknown })?.code || 'none');
  return code.replace(/[^a-zA-Z0-9_.:+-]/g, '').slice(0, 32) || 'none';
}

async function restoreUserWithRetry(
  refreshUser: (timeoutMs: number) => Promise<void>,
  totalTimeoutMs: number,
): Promise<void> {
  const deadlineAtMs = Date.now() + totalTimeoutMs;
  const remainingTimeoutMs = () => Math.max(0, Math.trunc(deadlineAtMs - Date.now()));
  // Flaky links most often fail by timeout, so every transport failure gets a
  // retry inside one total budget — instead of dropping to the login screen
  // after a single stalled attempt.
  let delayMs = SESSION_RESTORE_RETRY_DELAY_MS;
  let lastError: unknown;
  while (remainingTimeoutMs() > 0) {
    try {
      await refreshUser(Math.min(SESSION_RESTORE_ATTEMPT_TIMEOUT_MS, remainingTimeoutMs()));
      return;
    } catch (error) {
      lastError = error;
      if (!isTransportFailure(error) || remainingTimeoutMs() <= delayMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs *= 2;
    }
  }
  throw lastError;
}

async function persistLoginResult(result: LoginResponse, assertCurrent: () => void): Promise<void> {
  assertCurrent();
  if (result.client_device_id) {
    await tokenStore.setClientDeviceId(result.client_device_id);
    assertCurrent();
  }
  const access = String(result.access_token || '').trim();
  const refresh = String(result.refresh_token || '').trim();
  if (result.status === 'authenticated' && access && refresh) {
    await tokenStore.setTokens(access, refresh);
    assertCurrent();
    if (result.user?.id) await tokenStore.setSessionUserId(result.user.id);
    assertCurrent();
  }
}

function cacheSessionUserInBackground(user: HubUser): void {
  void tokenStore.setCachedSessionUser(user).catch(() => undefined);
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const authGenerationRef = useRef(0);
  const logoutPromise = useRef<Promise<void> | null>(null);
  const [user, setUser] = useState<HubUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionRestoreState, setSessionRestoreState] = useState<AuthContextValue['sessionRestoreState']>('idle');
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const restorePending = useRef(true);
  const unavailableNetwork = useRef<string | null>(null);
  const [loginChallengeId, setLoginChallengeId] = useState<string | null>(null);
  const [twoFactorSetupChallengeId, setTwoFactorSetupChallengeId] = useState<string | null>(null);
  const [biometricEnabled, setBiometricEnabled] = useState(false);
  const [biometricEnrollmentCode, setBiometricEnrollmentCode] = useState<string | null>(null);
  const [sessionOfflineMode, setSessionOfflineMode] = useState(false);
  const [connectivityOffline, setConnectivityOffline] = useState(false);
  const [sessionNetworkRestricted, setSessionNetworkRestricted] = useState(false);
  const connectivityKnownOnline = useRef(false);
  const [vpnActive, setVpnActive] = useState(false);
  const [offlineCacheKey, setOfflineCacheKey] = useState<string | null>(null);
  const [appLockPendingUnlock, setAppLockPendingUnlock] = useState(false);
  const lastApiSuccessAtRef = useRef(0);
  const foreground = useRef(AppState.currentState !== 'background' && AppState.currentState !== 'inactive');
  const [serverCheck, setServerCheck] = useState<ServerCheck | null>(null);
  const offlineMode = sessionOfflineMode || connectivityOffline;
  const userId = user ? Number(user.id) : null;

  const markAppLockUnlocked = useCallback(() => {
    setAppLockPendingUnlock(false);
  }, []);

  const markApiOnline = useCallback(() => {
    setSessionRestoreState('idle');
    lastApiSuccessAtRef.current = Date.now();
    setServerCheck(previous => previous?.ok ? previous : { at: lastApiSuccessAtRef.current, ok: true, ms: 0 });
    setSessionOfflineMode(false);
    setConnectivityOffline(false);
    setSessionNetworkRestricted(false);
    connectivityKnownOnline.current = true;
  }, []);

  useEffect(() => {
    setNativeOfflineReadOnly(offlineMode);
    return () => setNativeOfflineReadOnly(false);
  }, [offlineMode]);

  // Wi-Fi returning must never flip the app back online while the server is
  // still unreachable: a confirmed physical disconnect latches the session
  // offline flag, and only a validated session (markApiOnline) clears it.
  useEffect(() => {
    if (userId && connectivityOffline) setSessionOfflineMode(true);
  }, [userId, connectivityOffline]);

  const refreshUser = useCallback(async () => {
    const generation = authGenerationRef.current;
    const me = await authApi.fetchMe();
    if (generation !== authGenerationRef.current) return;
    setUser(me);
    markApiOnline();
    cacheSessionUserInBackground(me);
  }, [markApiOnline]);

  const completeAboutOnboarding = useCallback(async () => {
    const completed = await authApi.completeAboutOnboarding();
    setUser(completed);
    await tokenStore.setCachedSessionUser(completed).catch(() => undefined);
  }, []);

  // A deactivated account is wiped like a logout but without any server
  // request: the backend already closed the session. The mark is stored first
  // so a wipe started by headless background sync still finishes on the next
  // cold start.
  const wipeDeactivatedSession = useCallback(async () => {
    authGenerationRef.current += 1;
    restorePending.current = false;
    chatSocket.disconnect({ reconnect: false, clearSubscriptions: true });
    setUser(null);
    setLoginChallengeId(null);
    setTwoFactorSetupChallengeId(null);
    setBiometricEnrollmentCode(null);
    setBiometricEnabled(false);
    setSessionOfflineMode(false);
    setOfflineCacheKey(null);
    setAppLockPendingUnlock(false);
    setSessionNetworkRestricted(false);
    setSessionRestoreState('deactivated');
    setLoading(false);
    await tokenStore.markSessionDeactivated().catch(() => undefined);
    await endMobileSession({ contactServer: false }).catch(() => undefined);
    bumpNativeChatThreadHistoryGeneration();
  }, []);

  useEffect(() => {
    return subscribeSessionExpired(() => {
      if (tokenStore.isSessionDeactivationMarked()) {
        if (!logoutPromise.current) void wipeDeactivatedSession();
        return;
      }
      authGenerationRef.current += 1;
      restorePending.current = false;
      // An in-flight request can hit a definitive 401 while a user-initiated
      // logout is still finishing; that is not an expired session.
      if (!logoutPromise.current) setSessionRestoreState('expired');
      chatSocket.disconnect({ reconnect: false, clearSubscriptions: true });
      setUser(null);
      setLoginChallengeId(null);
      setTwoFactorSetupChallengeId(null);
      setBiometricEnrollmentCode(null);
      setSessionOfflineMode(false);
      setOfflineCacheKey(null);
      setAppLockPendingUnlock(false);
      setSessionNetworkRestricted(false);
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    const controller = createDeferredOfflineConnectivityController({
      getLastApiSuccessAt: () => lastApiSuccessAtRef.current,
      setOffline: setConnectivityOffline,
      setKnownOnline: online => { connectivityKnownOnline.current = online; },
      setVpnActive,
      recheck: getNativeConnectivitySnapshot,
    });
    // Every snapshot lands in the shareable device log: a stuck «Нет связи» is
    // diagnosed from the order of native events, foreground resyncs and probes.
    // Android шлёт событие на каждое колебание сигнала Wi-Fi: в журнал идут только
    // реальные смены состояния, иначе он вытеснит всё остальное (кольцо на 400 записей).
    let lastLoggedKey = '';
    const applyLogged = (source: string) => (snapshot: Parameters<typeof controller.apply>[0]) => {
      const key = `${snapshot.available}|${snapshot.online}|${snapshot.connected}|${snapshot.transport}`;
      if (source !== 'event' || key !== lastLoggedKey) {
        logChatDevice('net_snapshot', {
          src: source,
          avail: snapshot.available,
          online: snapshot.online,
          connected: snapshot.connected,
          transport: snapshot.transport,
        });
      }
      lastLoggedKey = key;
      controller.apply(snapshot);
    };
    // A snapshot read is slow IPC: its answer can describe a world older than
    // a connectivity event that arrived meanwhile. Epoch tickets make sure only
    // the newest read is applied — a late «online» reply must never undo a
    // newer offline event.
    let readEpoch = 0;
    const refreshPhysical = (source: string) => {
      const ticket = ++readEpoch;
      void getNativeConnectivitySnapshot().then((snapshot) => {
        if (ticket === readEpoch) applyLogged(source)(snapshot);
      }).catch(() => undefined);
    };
    refreshPhysical('start');
    const subscription = subscribeNativeConnectivity((snapshot) => {
      if (snapshot.available) ++readEpoch;
      applyLogged('event')(snapshot);
    });
    // Native events are not delivered reliably while the screen is locked or the
    // app is in the background: the «offline» flag could survive the return to
    // the app and keep every write blocked. Re-read the real state on resume.
    const appStateSubscription = AppState.addEventListener('change', (nextState) => {
      logChatDevice('app_state', { state: nextState });
      foreground.current = nextState === 'active';
      if (nextState !== 'active') return;
      warmApiConnection();
      refreshPhysical('foreground');
    });
    return () => {
      ++readEpoch;
      controller.dispose();
      subscription.remove();
      appStateSubscription.remove();
    };
  }, []);

  useEffect(() => {
    let active = true;
    const generation = authGenerationRef.current;
    const isCurrent = () => active && !logoutPromise.current && generation === authGenerationRef.current;
    const expireStartupSession = async () => {
      await tokenStore.clearTokens({ clearOfflineData: false });
      if (!isCurrent()) return;
      setUser(null);
      setSessionOfflineMode(false);
      setAppLockPendingUnlock(false);
      setSessionNetworkRestricted(false);
      setSessionRestoreState('expired');
    };
    void (async () => {
      try {
        unavailableNetwork.current = null;
        // Warm TCP+TLS while SecureStore reads run; the first authenticated
        // request then skips the handshake.
        warmApiConnection();
        const [
          biometrics,
          hasAccessSession,
          refreshToken,
          sessionUserId,
          cachedUser,
          appLock,
          initialConnectivity,
          deactivationMarked,
        ] = await Promise.all([
          isBiometricLoginEnabled(),
          tokenStore.hasSession(),
          tokenStore.getRefreshToken(),
          tokenStore.getSessionUserId(),
          tokenStore.getCachedSessionUser(),
          // A failed SecureStore read must fail closed: null means «lock
          // state unknown», which arms the gate instead of opening the app.
          getAppLockSettings().catch(() => null),
          getNativeConnectivitySnapshot(),
          tokenStore.readSessionDeactivationMark(),
        ]);
        if (!isCurrent()) return;
        if (deactivationMarked) {
          // The deactivation rejection may have been caught by headless
          // background sync: finish the local wipe now and keep the account
          // on the login screen. The cached identity is never restored.
          await wipeDeactivatedSession();
          return;
        }
        const hasSession = Boolean(hasAccessSession || refreshToken);
        // The fingerprint credential belongs to one account: a restored session
        // of a different user must not keep it (shared device, MB-03). The
        // owner lookup stays lazy — a session-free start never waits on the
        // local keystore, and login verifies ownership again on its own path.
        let effectiveBiometrics = biometrics;
        if (biometrics && hasSession) {
          const biometricUserId = await getBiometricLoginUserId().catch(() => null);
          if (!isCurrent()) return;
          if (
            biometricUserId !== null
            && sessionUserId !== null
            && Number(biometricUserId) !== Number(sessionUserId)
          ) {
            await disableBiometricLogin().catch(() => undefined);
            if (!isCurrent()) return;
            effectiveBiometrics = false;
          }
        }
        setBiometricEnabled(effectiveBiometrics);
        // Physical connectivity is owned by the subscription + epoch-read
        // effect above: duplicating it here would bypass the staleness
        // protection. The bootstrap value only gates session restore logic.
        const canReachNetwork = !initialConnectivity.available
          || initialConnectivity.connected || initialConnectivity.online;
        const cachedIdentityValid = Boolean(
          hasSession
          && cachedUser
          && sessionUserId !== null
          && Number(cachedUser.id) === Number(sessionUserId),
        );
        if (cachedIdentityValid) {
          // The saved identity opens the shell immediately — the network is
          // never awaited. /auth/me keeps validating the session in the
          // background through the recovery controller below.
          setUser(cachedUser);
          setSessionOfflineMode(true);
          setSessionRestoreState('checking');
          if (effectiveBiometrics && (appLock?.enabled ?? true)) setAppLockPendingUnlock(true);
          return;
        }
        if (!canReachNetwork) {
          setSessionOfflineMode(true);
          if (hasSession) {
            unavailableNetwork.current = '';
            setSessionRestoreState('unavailable');
          }
          return;
        }
        if (!hasSession) { setSessionRestoreState('idle'); return; }
        setSessionRestoreState('checking');
        try {
          await restoreUserWithRetry(async (timeoutMs) => {
            if (!isCurrent()) return;
            const me = await authApi.fetchMe({ timeoutMs });
            if (!isCurrent()) return;
            if (sessionUserId !== null && Number(me.id) !== Number(sessionUserId)) {
              await expireStartupSession();
              return;
            }
            setUser(me);
            // Cold start without a cached identity must arm the app lock the
            // same way the cached-identity branch above does.
            if (effectiveBiometrics && (appLock?.enabled ?? true)) setAppLockPendingUnlock(true);
            markApiOnline();
            cacheSessionUserInBackground(me);
          }, SESSION_RESTORE_TIMEOUT_MS);
        } catch (error) {
          if (!isCurrent()) return;
          if (isUserDeactivatedRejection(error)) {
            await wipeDeactivatedSession();
            return;
          }
          if (isDefinitiveAuthRejection(error)) {
            await expireStartupSession();
          } else {
            // A JSON 403 («network not allowed for this account») preserves the
            // stored session exactly like a transport failure — the user gets
            // the shell back as soon as they return to an allowed network.
            setSessionNetworkRestricted(isNetworkRestrictedRejection(error));
            unavailableNetwork.current = initialConnectivity.transport;
            setSessionRestoreState('unavailable');
            setUser(null);
            setSessionOfflineMode(true);
          }
        }
      } catch {
        if (isCurrent()) {
          setUser(null);
          setSessionRestoreState('unavailable');
        }
      } finally {
        if (isCurrent()) { restorePending.current = false; setLoading(false); }
      }
    })();
    return () => {
      active = false;
    };
  }, [markApiOnline, restoreAttempt, wipeDeactivatedSession]);

  const retrySessionRestore = useCallback(() => {
    if (restorePending.current || user || loginChallengeId || twoFactorSetupChallengeId || logoutPromise.current) return;
    restorePending.current = true;
    authGenerationRef.current += 1;
    setSessionOfflineMode(false);
    setSessionNetworkRestricted(false);
    setSessionRestoreState('checking');
    setLoading(true);
    setRestoreAttempt((attempt) => attempt + 1);
  }, [user, loginChallengeId, twoFactorSetupChallengeId]);

  // Without a cached profile the signed-in recovery loop cannot run. Reuse
  // bootstrap (including the biometric gate), never replay credentials or OTPs.
  useEffect(() => {
    if (sessionRestoreState !== 'unavailable' || unavailableNetwork.current === null || user) return;
    const generation = authGenerationRef.current;
    const resume = () => {
      if (foreground.current && generation === authGenerationRef.current) retrySessionRestore();
    };
    const network = subscribeNativeConnectivity(snapshot => {
      if (!snapshot.available) return;
      if (!snapshot.connected && !snapshot.online) {
        unavailableNetwork.current = '';
      } else if (snapshot.transport !== unavailableNetwork.current) {
        resume();
      }
    });
    const app = AppState.addEventListener('change', state => {
      if (state === 'active') resume();
    });
    return () => { network.remove(); app.remove(); };
  }, [retrySessionRestore, sessionRestoreState, user]);

  const checkDuringRecovery = useRef<(() => Promise<boolean>) | null>(null);
  // Session recovery never gives up while the app is on screen: attempts run
  // immediately, on every native connectivity event that can reach a network
  // (including transport/VPN changes), on return to the foreground and on a
  // growing timer capped at 60 s. The local session ends only on an unambiguous
  // JSON 401/403 from HUB-IT or when the server reports a different user id.
  useEffect(() => {
    // connectivityOffline alone must also recover: a missed native «network is
    // back» event would otherwise keep the app read-only until Wi-Fi is toggled.
    if (!user || !offlineMode || logoutPromise.current) return undefined;
    let disposed = false;
    const generation = authGenerationRef.current;
    const expectedUserId = userId;
    const isCurrent = () => !disposed && !logoutPromise.current && generation === authGenerationRef.current;
    const retryDelaysMs = [2_000, 5_000, 15_000, 30_000, 60_000];
    const fastRetryUntil = Date.now() + API_OUTAGE_FAST_RETRY_WINDOW_MS;
    let failedAttempts = 0;
    let inFlight = false;
    const manualChecks = new Set<(ok: boolean) => void>();
    function finishManualChecks(ok: boolean) {
      manualChecks.forEach(resolve => resolve(ok));
      manualChecks.clear();
    }
    let attemptId = 0;
    let terminalTransitionPending = false;
    let inFlightStartedAt = 0;
    let inFlightAbortController: AbortController | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let immediateRequested = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    // RN can report null/unknown before the first state event; only an
    // explicit background/inactive report may suspend recovery probing,
    // otherwise a cold start without a delivered state would never revalidate.
    let appActive = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';

    function clearRetryTimer() {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
    }

    function clearDeadlineTimer() {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }

    async function expireSessionLocally() {
      await tokenStore.clearTokens({ clearOfflineData: false });
      if (!isCurrent()) return;
      setUser(null);
      setSessionOfflineMode(false);
      setAppLockPendingUnlock(false);
      setSessionNetworkRestricted(false);
      setSessionRestoreState('expired');
    }

    function scheduleRetry(transportFailure: boolean) {
      if (!appActive || retryTimer || inFlight) return;
      const backoff = retryDelaysMs[Math.min(Math.max(failedAttempts - 1, 0), retryDelaysMs.length - 1)];
      // A server-only outage produces no Android connectivity event on recovery.
      // Bound the initial wait for active users, then resume the normal backoff.
      const fastRetry = transportFailure && connectivityKnownOnline.current
        && lastApiSuccessAtRef.current > 0 && Date.now() < fastRetryUntil;
      const delay = fastRetry ? Math.min(backoff, API_OUTAGE_RETRY_CAP_MS) : backoff;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void runAttempt();
      }, delay);
    }

    // A probe whose promise is still pending after the OS suspended the
    // process (or whose connection silently died) blocks recovery forever:
    // the single inFlight flag would reject every fresh attempt. After the
    // attempt deadline we cut the generation so the late reply lands in dead
    // code, abort the socket and let the normal backoff continue.
    function abandonStaleAttempt(reason: 'deadline' | 'resume' | 'network_change'): boolean {
      if (terminalTransitionPending) return false;
      if (!inFlight || (reason !== 'network_change' && Date.now() - inFlightStartedAt < SESSION_RECOVERY_ATTEMPT_TIMEOUT_MS)) return false;
      attemptId += 1;
      inFlight = false;
      finishManualChecks(false);
      immediateRequested = false;
      clearDeadlineTimer();
      const controller = inFlightAbortController;
      inFlightAbortController = null;
      controller?.abort();
      logChatDevice('net_probe', {
        ok: false,
        ms: Date.now() - inFlightStartedAt,
        tries: failedAttempts,
        code: reason === 'resume' ? 'stale_resume' : reason,
      });
      if (reason === 'deadline') {
        failedAttempts += 1;
        setServerCheck({ at: Date.now(), ok: false, ms: Date.now() - inFlightStartedAt });
      }
      return true;
    }

    async function runAttempt() {
      // A terminal transition (expire/wipe) is already tearing the session
      // down; no probe may start or be abandoned while it is in flight.
      if (terminalTransitionPending) return;
      // Connectivity events and stray timers must never probe the network
      // while the app is backgrounded; returning to the foreground starts a
      // fresh attempt on its own.
      if (!appActive) return;
      // A fresh run supersedes any pending backoff timer: letting it fire
      // mid-attempt would only queue a redundant immediate retry.
      clearRetryTimer();
      if (inFlight) { immediateRequested = true; return; }
      if (!isCurrent()) return;
      inFlight = true;
      immediateRequested = false;
      const ownAttemptId = ++attemptId;
      const startedAt = Date.now();
      inFlightStartedAt = startedAt;
      const controller = new AbortController();
      inFlightAbortController = controller;
      let transportFailure = false;
      deadlineTimer = setTimeout(() => {
        deadlineTimer = null;
        if (ownAttemptId !== attemptId || !appActive || !isCurrent()) return;
        abandonStaleAttempt('deadline');
        scheduleRetry(true);
      }, SESSION_RECOVERY_ATTEMPT_TIMEOUT_MS);
      try {
        const me = await authApi.fetchMe({
          timeoutMs: SESSION_RECOVERY_ATTEMPT_TIMEOUT_MS,
          signal: controller.signal,
        });
        if (!isCurrent() || ownAttemptId !== attemptId) return;
        if (Number(me.id) !== expectedUserId) {
          // A session must never silently switch to another identity.
          terminalTransitionPending = true;
          clearDeadlineTimer();
          try {
            await expireSessionLocally();
          } finally {
            terminalTransitionPending = false;
          }
          return;
        }
        logChatDevice('net_probe', { ok: true, ms: Date.now() - startedAt, tries: failedAttempts });
        setServerCheck({ at: Date.now(), ok: true, ms: Date.now() - startedAt });
        setUser(me);
        markApiOnline();
        finishManualChecks(true);
        cacheSessionUserInBackground(me);
      } catch (error) {
        if (!isCurrent() || ownAttemptId !== attemptId) return;
        logChatDevice('net_probe', {
          ok: false,
          ms: Date.now() - startedAt,
          tries: failedAttempts,
          code: probeErrorToken(error),
        });
        setServerCheck({ at: Date.now(), ok: false, ms: Date.now() - startedAt });
        if (isUserDeactivatedRejection(error)) {
          terminalTransitionPending = true;
          clearDeadlineTimer();
          try {
            await wipeDeactivatedSession();
          } finally {
            terminalTransitionPending = false;
          }
          return;
        }
        if (isDefinitiveAuthRejection(error)) {
          terminalTransitionPending = true;
          clearDeadlineTimer();
          try {
            await expireSessionLocally();
          } finally {
            terminalTransitionPending = false;
          }
          return;
        }
        // JSON 403 keeps the session: the account is fine, this network is
        // not allowed for it — report the restriction and keep retrying.
        setSessionNetworkRestricted(isNetworkRestrictedRejection(error));
        const httpStatus = (error as { response?: { status?: number } })?.response?.status;
        transportFailure = isTransportFailure(error) || [502, 503, 504].includes(httpStatus ?? 0);
        failedAttempts += 1;
      } finally {
        // A superseded attempt must not clear the flags the replacement owns.
        if (ownAttemptId === attemptId) {
          finishManualChecks(false);
          clearDeadlineTimer();
          inFlightAbortController = null;
          inFlight = false;
          if (isCurrent()) {
            if (immediateRequested) void runAttempt();
            else scheduleRetry(transportFailure);
          }
        }
      }
    }

    checkDuringRecovery.current = () => {
      if (!isCurrent() || !appActive || terminalTransitionPending) return Promise.resolve(false);
      abandonStaleAttempt('resume');
      return new Promise<boolean>(resolve => {
        manualChecks.add(resolve);
        if (!inFlight) void runAttempt();
      });
    };
    if (sessionOfflineMode) setSessionRestoreState('checking');
    void runAttempt();
    let lastTransport: string | null = null;
    const connectivitySubscription = subscribeNativeConnectivity((snapshot) => {
      if (!snapshot.available) return;
      const transport = snapshot.connected || snapshot.online ? snapshot.transport : '';
      const changed = lastTransport !== null && lastTransport !== transport;
      lastTransport = transport;
      if (!transport) return;
      abandonStaleAttempt(changed ? 'network_change' : 'resume');
      void runAttempt();
    });
    const appStateSubscription = AppState.addEventListener('change', (nextState) => {
      const wasActive = appActive;
      appActive = nextState === 'active';
      if (nextState === 'background') {
        clearRetryTimer();
        return;
      }
      if (nextState === 'active' && !wasActive) {
        abandonStaleAttempt('resume');
        void runAttempt();
      }
    });
    return () => {
      disposed = true;
      checkDuringRecovery.current = null;
      finishManualChecks(false);
      clearDeadlineTimer();
      inFlightAbortController?.abort();
      inFlightAbortController = null;
      clearRetryTimer();
      connectivitySubscription.remove();
      appStateSubscription.remove();
    };
  }, [offlineMode, markApiOnline, userId, wipeDeactivatedSession]);

  const beginAuthentication = useCallback(() => {
    if (logoutPromise.current) throw new Error('Выход ещё выполняется. Дождитесь завершения и повторите вход.');
    const generation = ++authGenerationRef.current;
    setSessionOfflineMode(false);
    return () => {
      if (generation !== authGenerationRef.current || logoutPromise.current) {
        throw new Error('Попытка входа отменена. Повторите вход.');
      }
    };
  }, []);

  // Биометрия привязана к пользователю: вход под другой учётной записью обязан
  // отключить чужой credential (на общем устройстве отпечаток A не должен
  // открывать аккаунт A после входа B через 2FA).
  const applyBiometricOwnership = useCallback(async (result: LoginResponse, assertCurrent: () => void) => {
    const signedInUserId = Number(result.user?.id || 0);
    const enrolledBiometricUserId = await getBiometricLoginUserId().catch(() => null);
    assertCurrent();
    const preserveBiometrics = Boolean(
      enrolledBiometricUserId
      && signedInUserId > 0
      && enrolledBiometricUserId === signedInUserId,
    );
    if (!preserveBiometrics) await disableBiometricLogin();
    assertCurrent();
    setBiometricEnabled(preserveBiometrics);
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    const assertCurrent = beginAuthentication();
    restorePending.current = false;
    setLoading(false);
    setSessionRestoreState('idle');
    // Re-login while an account is still active must end the previous session
    // the same way an explicit logout does (the login screen is reachable from
    // Security settings): revoke the old refresh/push/biometric registration
    // and wipe that account's caches, drafts and delivered notifications.
    const hasPreviousSession = Boolean(user)
      || Boolean(await tokenStore.getRefreshToken().catch(() => null));
    if (hasPreviousSession) {
      await endMobileSession();
      assertCurrent();
    }
    const enrolledBiometricUserIdPromise = getBiometricLoginUserId().catch(() => null);
    const result = await authApi.login(username, password);
    assertCurrent();
    setBiometricEnrollmentCode(null);
    await persistLoginResult(result, assertCurrent);
    if (result.status === '2fa_setup_required') {
      const challengeId = String(result.login_challenge_id || '').trim();
      if (!challengeId) throw new Error('Сервер не выдал запрос настройки 2FA');
      setTwoFactorSetupChallengeId(challengeId);
      setLoginChallengeId('setup');
      return result;
    }
    if (result.status === '2fa_required') {
      setTwoFactorSetupChallengeId(null);
      setLoginChallengeId(result.login_challenge_id || null);
      return result;
    }
    setLoginChallengeId(null);
    setTwoFactorSetupChallengeId(null);
    const enrolledBiometricUserId = await enrolledBiometricUserIdPromise;
    assertCurrent();
    const signedInUserId = Number(result.user?.id || 0);
    const preserveBiometrics = Boolean(
      enrolledBiometricUserId
      && signedInUserId > 0
      && enrolledBiometricUserId === signedInUserId,
    );
    if (!preserveBiometrics) await disableBiometricLogin();
    assertCurrent();
    setBiometricEnabled(preserveBiometrics);
    markApiOnline();
    setOfflineCacheKey(null);
    if (result.user) {
      setUser(result.user);
      cacheSessionUserInBackground(result.user);
    }
    else await refreshUser();
    assertCurrent();
    return result;
  }, [beginAuthentication, markApiOnline, refreshUser, user]);

  const startTwoFactorSetup = useCallback(async () => {
    if (!twoFactorSetupChallengeId) throw new Error('Запрос настройки 2FA истёк. Войдите снова');
    if (logoutPromise.current) throw new Error('Выход ещё выполняется. Дождитесь завершения и повторите вход.');
    const generation = authGenerationRef.current;
    const result = await authApi.startTwoFactorSetup(twoFactorSetupChallengeId);
    if (generation !== authGenerationRef.current || logoutPromise.current) {
      throw new Error('Запрос настройки 2FA истёк. Войдите снова');
    }
    return result;
  }, [twoFactorSetupChallengeId]);

  const verifyTwoFactorSetup = useCallback(async (code: string) => {
    const assertCurrent = beginAuthentication();
    if (!twoFactorSetupChallengeId) throw new Error('Запрос настройки 2FA истёк. Войдите снова');
    const result = await authApi.verifyTwoFactorSetup(twoFactorSetupChallengeId, code);
    await persistLoginResult(result, assertCurrent);
    await applyBiometricOwnership(result, assertCurrent);
    setBiometricEnrollmentCode(String(result.biometric_enrollment_code || '').trim() || null);
    setLoginChallengeId(null);
    setTwoFactorSetupChallengeId(null);
    markApiOnline();
    setOfflineCacheKey(null);
    if (result.user) {
      setUser(result.user);
      cacheSessionUserInBackground(result.user);
    } else await refreshUser();
    assertCurrent();
    return Array.isArray(result.backup_codes) ? result.backup_codes : [];
  }, [beginAuthentication, markApiOnline, refreshUser, twoFactorSetupChallengeId]);

  const verifyTwoFactor = useCallback(async (code: string, isBackup = false) => {
    const assertCurrent = beginAuthentication();
    if (!loginChallengeId) throw new Error('Missing login challenge');
    const result = await authApi.verifyTwoFactorLogin(loginChallengeId, isBackup
      ? { backup_code: code }
      : { totp_code: code });
    await persistLoginResult(result, assertCurrent);
    await applyBiometricOwnership(result, assertCurrent);
    setBiometricEnrollmentCode(String(result.biometric_enrollment_code || '').trim() || null);
    setLoginChallengeId(null);
    setTwoFactorSetupChallengeId(null);
    markApiOnline();
    if (result.user) {
      setUser(result.user);
      cacheSessionUserInBackground(result.user);
    }
    else await refreshUser();
    assertCurrent();
  }, [beginAuthentication, loginChallengeId, markApiOnline, refreshUser]);

  const currentSessionGuard = useCallback(() => {
    const generation = authGenerationRef.current;
    const assertCurrent = () => {
      if (generation !== authGenerationRef.current || logoutPromise.current) {
        throw new Error('Сессия изменилась. Повторите действие после входа.');
      }
    };
    assertCurrent();
    return assertCurrent;
  }, []);

  const enableBiometrics = useCallback(async () => {
    const assertCurrent = currentSessionGuard();
    if (!user) throw new Error('Сначала завершите вход');
    if (!biometricEnrollmentCode) {
      throw new Error('Для включения биометрии заново войдите в приложение и подтвердите двухфакторный код');
    }
    const renewalToken = await authApi.enrollMobileBiometricSession(biometricEnrollmentCode);
    assertCurrent();
    const credential = await enableBiometricLogin(user, renewalToken);
    assertCurrent();
    // A queued disable-time revocation must not kill the fresh credential.
    await clearPendingBiometricRevocation().catch(() => undefined);
    setBiometricEnrollmentCode(null);
    setBiometricEnabled(true);
    setSessionOfflineMode(false);
    setOfflineCacheKey(credential.offlineCacheKey);
  }, [biometricEnrollmentCode, currentSessionGuard, user]);

  const skipBiometrics = useCallback(async () => {
    const assertCurrent = currentSessionGuard();
    try {
      await authApi.revokeMobileBiometricSession();
      await clearPendingBiometricRevocation().catch(() => undefined);
    } catch {
      // Offline disable must not silently leave the server credential alive:
      // the device would keep unlocking until someone revokes it elsewhere.
      const deviceId = await tokenStore.getClientDeviceId().catch(() => null);
      if (user?.id && deviceId) {
        await rememberPendingBiometricRevocation(user.id, deviceId).catch(() => undefined);
      }
    }
    assertCurrent();
    await disableBiometricLogin();
    assertCurrent();
    setBiometricEnrollmentCode(null);
    setBiometricEnabled(false);
    setSessionOfflineMode(false);
    setOfflineCacheKey(null);
  }, [currentSessionGuard, user?.id]);

  const unlockOfflineCache = useCallback(async (): Promise<string> => {
    const assertCurrent = currentSessionGuard();
    if (!user) throw new Error('Сначала войдите в HUB-IT');
    const credential = await unlockBiometricLogin();
    assertCurrent();
    if (Number(credential.user.id) !== Number(user.id)) {
      await disableBiometricLogin();
    assertCurrent();
      setBiometricEnabled(false);
      setOfflineCacheKey(null);
      throw new Error('Офлайн-данные принадлежат другому пользователю. Войдите заново.');
    }
    setOfflineCacheKey(credential.offlineCacheKey);
    return credential.offlineCacheKey;
  }, [currentSessionGuard, user]);

  const resetLoginChallenge = useCallback(() => {
    setLoginChallengeId(null);
    setTwoFactorSetupChallengeId(null);
    setBiometricEnrollmentCode(null);
  }, []);

  const unlockWithBiometrics = useCallback(async (): Promise<BiometricUnlockResult> => {
    const assertCurrent = beginAuthentication();
    const generation = authGenerationRef.current;
    // Reachable from the startup loader now: this flow supersedes any in-flight
    // session restore, so release its pending flag and spinner state the same
    // way login() does — otherwise a failed unlock strands the manual retry.
    restorePending.current = false;
    setSessionRestoreState('idle');
    setLoading(true);
    try {
      const credential = await unlockBiometricLogin();
      assertCurrent();
      // A stale 2FA challenge from an abandoned password attempt must not
      // outlive a successful biometric unlock — the guard checks it first.
      resetLoginChallenge();
      setOfflineCacheKey(credential.offlineCacheKey);
      try {
        let currentUser: HubUser;
        if (credential.version === 2) {
          const renewed = await authApi.renewMobileBiometricSession(credential.renewalToken);
          await persistLoginResult(renewed, assertCurrent);
          currentUser = renewed.user || await authApi.fetchMe();
        } else {
          currentUser = await authApi.fetchMe();
        }
        assertCurrent();
        setUser(currentUser);
        cacheSessionUserInBackground(currentUser);
        markApiOnline();
        return { user: currentUser, offline: false };
      } catch (error: unknown) {
        assertCurrent();
        if (isUserDeactivatedRejection(error)) {
          await wipeDeactivatedSession();
          throw new Error('Учётная запись отключена. Обратитесь к администратору.');
        }
        if (isDefinitiveAuthRejection(error)) {
          await skipBiometrics();
          throw new Error('Сессия завершена. Войдите по логину и паролю.');
        }
        // A JSON response (403/400/500) is not "no connectivity": surface it
        // as a retryable failure instead of silently entering the offline
        // shell on a server-side rejection or an internal error. Only a
        // transport failure (no response at all) means the device is offline.
        if (!isTransportFailure(error)) {
          throw new Error('Сервер отклонил возобновление входа по биометрии. Повторите попытку или войдите по логину и паролю.');
        }
        // credential.user is only as fresh as the moment biometrics were
        // enabled; the session user cache is rewritten on every /auth/me and
        // carries the latest role/permissions for the offline shell.
        const cachedUser = await tokenStore.getCachedSessionUser().catch(() => null);
        const offlineUser = cachedUser && Number(cachedUser.id) === Number(credential.user.id)
          ? cachedUser
          : credential.user;
        setUser(offlineUser);
        cacheSessionUserInBackground(offlineUser);
        setSessionOfflineMode(true);
        return { user: offlineUser, offline: true };
      }
    } finally {
      if (generation === authGenerationRef.current) setLoading(false);
    }
  }, [beginAuthentication, markApiOnline, resetLoginChallenge, skipBiometrics, wipeDeactivatedSession]);

  const logout = useCallback(async () => {
    if (logoutPromise.current) return logoutPromise.current;
    authGenerationRef.current += 1;
    const pending = (async () => {
    await endMobileSession();
    bumpNativeChatThreadHistoryGeneration();
    setUser(null);
    setLoginChallengeId(null);
    setTwoFactorSetupChallengeId(null);
    setBiometricEnrollmentCode(null);
    setBiometricEnabled(false);
    setSessionOfflineMode(false);
    setOfflineCacheKey(null);
    setAppLockPendingUnlock(false);
    setSessionNetworkRestricted(false);
    // После офлайн-выхода восстановление могло застрять в «checking» — экран
    // входа показывал бы бесконечный «Проверяем сохранённый вход…».
    setSessionRestoreState('idle');
    })();
    logoutPromise.current = pending;
    try { await pending; }
    finally { if (logoutPromise.current === pending) logoutPromise.current = null; }
  }, []);

  const hasPermission = useCallback(
    (permission: string) => Boolean(user?.permissions?.includes(permission)),
    [user],
  );

  // Shared by all manual actions and the foreground monitor. Once offline,
  // the session recovery controller above owns the automatic retry schedule.
  const pendingProbe = useRef<{
    generation: number;
    controller: AbortController;
    result: Promise<boolean>;
  } | null>(null);
  const probeServer = useCallback((automatic: boolean): Promise<boolean> => {
    const startedAt = Date.now();
    const generation = authGenerationRef.current;
    if (!userId || logoutPromise.current) return Promise.resolve(false);
    if (pendingProbe.current?.generation === generation) return pendingProbe.current.result;
    const controller = new AbortController();
    const current = () => generation === authGenerationRef.current && !logoutPromise.current
      && pendingProbe.current?.controller === controller;
    const src = automatic ? 'foreground' : 'manual';
    // A suspended native request can outlive the Axios timeout on Android.
    let deadline: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => {
        reject(new Error('Server check timed out'));
        controller.abort();
      }, SESSION_RECOVERY_ATTEMPT_TIMEOUT_MS);
    });
    const result = Promise.race([
      authApi.fetchMe({ timeoutMs: SESSION_RECOVERY_ATTEMPT_TIMEOUT_MS, signal: controller.signal }),
      timeout,
    ]).then(me => {
      if (!current()) return false;
      const ms = Date.now() - startedAt;
      const ok = Number(me.id) === userId;
      logChatDevice('net_probe', { ok, ms, src });
      setServerCheck({ at: Date.now(), ok, ms });
      if (ok) markApiOnline();
      else setSessionOfflineMode(true);
      return ok;
    }).catch(error => {
      if (!current()) return false;
      const ms = Date.now() - startedAt;
      logChatDevice('net_probe', { ok: false, ms, src, code: probeErrorToken(error) });
      setServerCheck({ at: Date.now(), ok: false, ms });
      if (automatic && foreground.current) setSessionOfflineMode(true);
      return false;
    }).finally(() => {
      clearTimeout(deadline);
      if (pendingProbe.current?.controller === controller) pendingProbe.current = null;
    });
    pendingProbe.current = { generation, controller, result };
    return result;
  }, [markApiOnline, userId]);
  const checkServerNow = useCallback(() => checkDuringRecovery.current?.() ?? probeServer(false), [probeServer]);

  useEffect(() => {
    if (!userId) setServerCheck(null);
    return () => {
      pendingProbe.current?.controller.abort();
      pendingProbe.current = null;
    };
  }, [userId, offlineMode]);

  useEffect(() => {
    if (!userId || offlineMode) return;
    let timer: ReturnType<typeof setTimeout>;
    let expedited = false;
    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (foreground.current) timer = setTimeout(() => { void probeServer(true); }, delay);
    };
    const retry = serverCheck?.ok === false;
    schedule(retry ? 3_000 : FOREGROUND_CHECK_INTERVAL_MS);
    const unsubscribe = subscribeApiTransportFailure(() => {
      if (expedited || pendingProbe.current || !foreground.current) return;
      expedited = true;
      schedule(250);
    });
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') {
        clearTimeout(timer);
        return;
      }
      const age = Math.max(0, Date.now() - lastApiSuccessAtRef.current);
      schedule(retry || expedited ? 0 : Math.max(0, FOREGROUND_CHECK_INTERVAL_MS - age));
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
      unsubscribe();
    };
  }, [offlineMode, probeServer, serverCheck, userId]);

  const value = useMemo(
    () => ({
      user,
      loading,
      sessionRestoreState,
      retrySessionRestore,
      loginChallengeId,
      resetLoginChallenge,
      biometricEnabled,
      biometricEnrollmentAvailable: Boolean(biometricEnrollmentCode),
      offlineMode,
      connectivityOffline,
      checkServerNow,
      sessionNetworkRestricted,
      vpnActive,
      offlineCacheKey,
      appLockPendingUnlock,
      markAppLockUnlocked,
      login,
      startTwoFactorSetup,
      verifyTwoFactorSetup,
      verifyTwoFactor,
      enableBiometrics,
      skipBiometrics,
      unlockOfflineCache,
      unlockWithBiometrics,
      logout,
      refreshUser,
      completeAboutOnboarding,
      hasPermission,
    }),
    [
      user,
      loading,
      sessionRestoreState,
      retrySessionRestore,
      loginChallengeId,
      resetLoginChallenge,
      biometricEnabled,
      biometricEnrollmentCode,
      offlineMode,
      connectivityOffline,
      checkServerNow,
      sessionNetworkRestricted,
      vpnActive,
      offlineCacheKey,
      appLockPendingUnlock,
      markAppLockUnlocked,
      login,
      startTwoFactorSetup,
      verifyTwoFactorSetup,
      verifyTwoFactor,
      enableBiometrics,
      skipBiometrics,
      unlockOfflineCache,
      unlockWithBiometrics,
      logout,
      refreshUser,
      completeAboutOnboarding,
      hasPermission,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      <ServerCheckContext.Provider value={serverCheck}>{children}</ServerCheckContext.Provider>
    </AuthContext.Provider>
  );
}

/** Last HUB-IT reachability probe (/auth/me): when, whether it answered and how fast. */
export function useServerCheck(): ServerCheck | null {
  return useContext(ServerCheckContext);
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
