import * as Notifications from 'expo-notifications';
import { router, usePathname } from 'expo-router';
import { useEffect, useRef } from 'react';
import { Alert, AppState, Platform } from 'react-native';
import { useAuth } from '../auth/AuthContext';
import { clearDateFormats } from '../utils/formatTime';
import { getSessionGeneration } from '../auth/tokenStore';
import { getActiveNativeChatConversationId } from '../chat/chatActiveConversation';
import { chatSocket } from '../chat/chatSocket';
import {
  ensureAndroidNotificationChannels,
  handlePushTokenRotation,
  HUBIT_CHAT_MARK_READ_ACTION,
  HUBIT_CHAT_REPLY_ACTION,
  HUBIT_CHAT_RETRY_REPLY_ACTION,
  HUBIT_MAIL_MARK_READ_ACTION,
  HUBIT_MAIL_REPLY_ACTION,
  syncNativePushToken,
} from '../notifications/nativePush';
import { clearNativeBadge, reconcileNativeBadge } from '../notifications/notificationBadge';
import { processNotificationAction } from '../notifications/notificationActions';
import { handleNotificationBackgroundTask } from '../notifications/notificationBackgroundTask';
import {
  notificationOpenHrefFromResponse,
  rememberNotificationDestination,
} from '../notifications/notificationNavigation';
import { runPendingLogoutCleanup } from '../auth/pendingLogoutCleanup';
import { runPendingBiometricRevocation } from '../auth/pendingBiometricRevocation';
import { watchReadQueue } from '../offline/watchReadQueue';
import { refreshStaleNativeOfflineData } from '../offline/nativeOfflineBackgroundRefresh';
import { refreshNativeReadCaches } from '../offline/nativeReadCacheRefresh';
import { hubRealtimeSocket } from '../realtime/hubRealtimeSocket';
import {
  ensureMobileBackgroundSyncRegistered,
  syncPendingNotificationReplies,
  unregisterMobileBackgroundSync,
} from './mobileBackgroundSync';

function scheduleAfterInitialRender(callback: () => void): () => void {
  let cancelled = false;
  let secondFrame: number | null = null;
  let idleCallback: number | null = null;
  const firstFrame = requestAnimationFrame(() => {
    secondFrame = requestAnimationFrame(() => {
      if (cancelled) return;
      if (typeof globalThis.requestIdleCallback === 'function') {
        idleCallback = globalThis.requestIdleCallback(() => {
          if (!cancelled) callback();
        }, { timeout: 1_500 });
      } else {
        callback();
      }
    });
  });
  return () => {
    cancelled = true;
    cancelAnimationFrame(firstFrame);
    if (secondFrame !== null) cancelAnimationFrame(secondFrame);
    if (idleCallback !== null && typeof globalThis.cancelIdleCallback === 'function') {
      globalThis.cancelIdleCallback(idleCallback);
    }
  };
}

Notifications.setNotificationHandler({
  handleNotification: async (notification) => {
    // The conversation on screen already shows the message: no banner, sound
    // or drawer entry for it (the open thread marks it read itself).
    const data = notification.request.content.data as Record<string, unknown> | undefined;
    const conversationId = String(data?.conversation_id || data?.conversationId || '').trim();
    const viewing = AppState.currentState === 'active'
      && Boolean(conversationId)
      && conversationId === getActiveNativeChatConversationId();
    return {
      shouldShowBanner: !viewing,
      shouldShowList: !viewing,
      shouldPlaySound: !viewing,
      shouldSetBadge: false,
    };
  },
});

const handledResponseKeys = new Set<string>();
const handledResponseOrder: string[] = [];

function claimNotificationResponse(response: Notifications.NotificationResponse): boolean {
  const key = [
    response.notification.request.identifier,
    response.actionIdentifier,
    response.userText || '',
  ].join('|');
  if (handledResponseKeys.has(key)) return false;
  handledResponseKeys.add(key);
  handledResponseOrder.push(key);
  if (handledResponseOrder.length > 64) {
    const oldest = handledResponseOrder.shift();
    if (oldest) handledResponseKeys.delete(oldest);
  }
  return true;
}

function notificationActionRunsWithoutNavigation(
  response: Notifications.NotificationResponse,
): boolean {
  const action = String(response.actionIdentifier || '').trim();
  return [
    HUBIT_CHAT_REPLY_ACTION,
    HUBIT_CHAT_MARK_READ_ACTION,
    HUBIT_CHAT_RETRY_REPLY_ACTION,
    HUBIT_MAIL_MARK_READ_ACTION,
    HUBIT_MAIL_REPLY_ACTION,
  ].includes(action);
}

async function openNotificationResponse(
  response: Notifications.NotificationResponse,
  { navigate = true }: { navigate?: boolean } = {},
): Promise<void> {
  if (!claimNotificationResponse(response)) return;
  const actionRunsWithoutNavigation = notificationActionRunsWithoutNavigation(response);
  if (navigate && !actionRunsWithoutNavigation) {
    router.navigate(notificationOpenHrefFromResponse(response) as never);
  }
  try {
    if (actionRunsWithoutNavigation) {
      await handleNotificationBackgroundTask(response);
    } else {
      await processNotificationAction(response);
      void reconcileNativeBadge({ force: true }).catch(() => undefined);
    }
  } catch (error) {
    Alert.alert(
      'Не удалось выполнить действие',
      error instanceof Error ? error.message : 'Откройте HUB-IT и повторите действие.',
    );
  } finally {
    void Notifications.clearLastNotificationResponseAsync().catch(() => undefined);
  }
}

const CHAT_TAB_IDLE_MS = 45_000;

export function AppLifecycle() {
  const { user, offlineMode, hasPermission } = useAuth();
  const pathname = usePathname();
  const canReadChat = Boolean(user && hasPermission('chat.read'));
  const nativeChatActive = canReadChat && pathname.startsWith('/chat');
  const chatStarted = useRef(false);
  const userRef = useRef(user);
  const offlineModeRef = useRef(offlineMode);
  const previousOfflineModeRef = useRef(offlineMode);
  const activeRef = useRef(AppState.currentState === 'active');
  const readQueueRef = useRef<ReturnType<typeof watchReadQueue> | null>(null);
  const pendingNotificationResponseRef = useRef<Notifications.NotificationResponse | null>(null);
  userRef.current = user;
  offlineModeRef.current = offlineMode;

  useEffect(() => {
    if (!user || offlineMode) return;
    const queue = watchReadQueue(user.id, () =>
      activeRef.current && !offlineModeRef.current && userRef.current?.id === user.id);
    readQueueRef.current = queue;
    return () => {
      readQueueRef.current = null;
      queue.dispose();
    };
  }, [offlineMode, user?.id]);

  const cachePass = useRef<{ controller: AbortController; generation: number } | null>(null);
  const permissionsKey = JSON.stringify([...(user?.permissions || [])].sort());
  useEffect(() => () => {
    cachePass.current?.controller.abort();
    cachePass.current = null;
  }, [offlineMode, user?.id, user?.role, permissionsKey]);

  const refreshReadCaches = () => {
    const currentUser = userRef.current;
    if (!currentUser || offlineModeRef.current) return;
    const generation = getSessionGeneration();
    if (cachePass.current?.generation === generation) return;
    cachePass.current?.controller.abort();
    const controller = new AbortController();
    cachePass.current = { controller, generation };
    const options = {
      userId: currentUser.id,
      permissions: currentUser.permissions || [],
      signal: controller.signal,
    };
    void (async () => {
      await refreshNativeReadCaches(options);
      if (controller.signal.aborted || generation !== getSessionGeneration()) return;
      await refreshStaleNativeOfflineData({
        ...options,
        isAdmin: String(currentUser.role || '').trim().toLowerCase() === 'admin',
      });
    })().catch(() => undefined).finally(() => {
      if (cachePass.current?.controller === controller) cachePass.current = null;
    });
  };

  useEffect(() => {
    if (Platform.OS === 'web') return undefined;
    void ensureAndroidNotificationChannels().catch(() => undefined);

    const deliverResponse = (response: Notifications.NotificationResponse) => {
      if (!userRef.current) {
        if (!notificationActionRunsWithoutNavigation(response)) {
          rememberNotificationDestination(response);
        }
        pendingNotificationResponseRef.current = response;
        return;
      }
      void openNotificationResponse(response);
    };

    const tokenSubscription = Notifications.addPushTokenListener((token) => {
      void handlePushTokenRotation(token);
    });
    const responseSubscription = Notifications.addNotificationResponseReceivedListener(deliverResponse);
    const receivedSubscription = Notifications.addNotificationReceivedListener(() => {
      void reconcileNativeBadge({ force: true });
    });
    void Notifications.getLastNotificationResponseAsync().then((response) => {
      if (response) deliverResponse(response);
    }).catch(() => undefined);

    return () => {
      tokenSubscription.remove();
      responseSubscription.remove();
      receivedSubscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!user) {
      chatSocket.disconnect({ reconnect: false, clearSubscriptions: true });
      hubRealtimeSocket.disconnect();
      void clearNativeBadge();
      void unregisterMobileBackgroundSync();
      // Отложенный тап по уведомлению ушедшего пользователя не должен
      // открывать его чат/задачу после входа другого.
      pendingNotificationResponseRef.current = null;
      // An offline logout may have left the server session/push registration
      // alive; replay it once a launch reaches this effect with connectivity.
      void runPendingLogoutCleanup();
      return;
    }
    const pending = pendingNotificationResponseRef.current;
    if (pending) {
      pendingNotificationResponseRef.current = null;
      void openNotificationResponse(pending, { navigate: false });
    }

    const initialReadQueue = readQueueRef.current;
    return scheduleAfterInitialRender(() => {
      if (userRef.current?.id !== user.id) return;
      void ensureMobileBackgroundSyncRegistered();
      void syncNativePushToken({ requestPermission: false });
      void initialReadQueue?.drain();
      void syncPendingNotificationReplies(user.id);
      void runPendingBiometricRevocation(user.id);
      refreshReadCaches();
    });
    // По id, не по объекту: refreshUser() отдаёт новый объект и не должен
    // сносить сокеты/подписки (WS-1).
  }, [user?.id]);

  useEffect(() => {
    if (Platform.OS === 'web') return undefined;
    if (!user || offlineMode) {
      hubRealtimeSocket.disconnect();
      return undefined;
    }
    void hubRealtimeSocket.connect();
    return () => hubRealtimeSocket.disconnect();
  }, [offlineMode, user?.id]);

  useEffect(() => {
    const wasOffline = previousOfflineModeRef.current;
    previousOfflineModeRef.current = offlineMode;
    // Connectivity is back: replay queued logouts even while another account
    // is signed in — the deferred record carries only its own refresh token.
    if (wasOffline && !offlineMode) void runPendingLogoutCleanup();
    if (!user || !wasOffline || offlineMode) return;
    void readQueueRef.current?.drain();
    void syncPendingNotificationReplies(user.id);
    void runPendingBiometricRevocation(user.id);
    refreshReadCaches();
  }, [offlineMode, user?.id]);

  // Never carry a retained connection across accounts or a loss of access.
  useEffect(() => () => {
    chatStarted.current = false;
    chatSocket.disconnect({ reconnect: false, clearSubscriptions: true });
  }, [canReadChat, user?.id]);

  useEffect(() => {
    if (nativeChatActive) {
      chatStarted.current = true;
      void chatSocket.connect();
      return;
    }
    // A short visit to another tab should not force a second inbox reload
    // on reconnect in addition to the ordinary refresh on focus.
    if (!chatStarted.current) return;
    const timer = setTimeout(() => {
      chatStarted.current = false;
      chatSocket.disconnect({ reconnect: false, clearSubscriptions: true });
    }, CHAT_TAB_IDLE_MS);
    return () => clearTimeout(timer);
  }, [nativeChatActive, canReadChat, user?.id]);

  useEffect(() => {
    // W12: sockets survive brief backgrounding (file pickers, camera,
    // permission dialogs, notification shade — 'inactive' is ignored; on
    // 'background' the suspend is deferred and cancelled on return).
    const SUSPEND_DELAY_MS = 45_000;
    let suspendTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelSuspend = () => {
      if (suspendTimer !== null) { clearTimeout(suspendTimer); suspendTimer = null; }
    };
    const subscription = AppState.addEventListener('change', (nextState) => {
      activeRef.current = nextState === 'active';
      if (activeRef.current) clearDateFormats();
      if (!activeRef.current) readQueueRef.current?.cancel();
      const currentUser = userRef.current;
      if (!currentUser) return;
      if (nextState === 'active') {
        cancelSuspend();
        void runPendingLogoutCleanup();
        void syncNativePushToken({ requestPermission: false });
        void reconcileNativeBadge({ force: true });
        void readQueueRef.current?.drain();
        void syncPendingNotificationReplies(currentUser.id);
        void runPendingBiometricRevocation(currentUser.id);
        refreshReadCaches();
        if (chatStarted.current) void chatSocket.resume();
        void hubRealtimeSocket.resume();
      } else if (nextState === 'background') {
        cancelSuspend();
        suspendTimer = setTimeout(() => {
          suspendTimer = null;
          hubRealtimeSocket.suspend();
          if (chatStarted.current) chatSocket.suspend();
        }, SUSPEND_DELAY_MS);
      }
    });
    return () => { cancelSuspend(); subscription.remove(); };
    // По id, не по объекту: refreshUser() заменяет объект и отменял бы
    // suspend-таймер, оставляя сокеты открытыми в фоне.
  }, [user?.id]);

  return null;
}
