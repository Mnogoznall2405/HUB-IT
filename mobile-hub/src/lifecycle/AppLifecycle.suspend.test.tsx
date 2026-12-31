import { act, render } from '@testing-library/react-native';
import { setBadgeCountAsync } from 'expo-notifications';
import { usePathname } from 'expo-router';
import React from 'react';
import { AppState } from 'react-native';
import { getUnreadSummary, markConversationRead } from '../api/chatApi';
import { markMailMessageRead } from '../api/mailApi';
import { getMailUnreadSnapshot, getNotificationUnreadCounts } from '../api/notificationApi';
import type { HubUser } from '../api/types';
import { setActiveNativeChatConversationId } from '../chat/chatActiveConversation';
import { chatSocket } from '../chat/chatSocket';
import { HubBottomNav } from '../components/layout/HubBottomNav';
import { clearNativeUnreadSnapshotCacheForTests } from '../notifications/nativeUnreadSnapshot';
import * as readQueue from '../offline/offlineCommandQueue';
import { refreshNativeReadCaches } from '../offline/nativeReadCacheRefresh';
import { refreshStaleNativeOfflineData } from '../offline/nativeOfflineBackgroundRefresh';
import { hubRealtimeSocket } from '../realtime/hubRealtimeSocket';
import { AppLifecycle } from './AppLifecycle';
import { syncPendingNotificationReplies } from './mobileBackgroundSync';

let mockUser: HubUser | null = null;
let mockOfflineMode = false;
const mockHasPermission = (permission: string) => Boolean(mockUser?.permissions?.includes(permission));

jest.mock('../auth/AuthContext', () => ({
  useAuth: () => ({ user: mockUser, offlineMode: mockOfflineMode, hasPermission: mockHasPermission }),
}));

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
jest.mock('../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark', mobile_bottom_nav_items: ['/menu'] } }),
}));
jest.mock('../updates/useMobileUpdater', () => ({
  useMobileUpdater: () => ({ state: { status: 'idle' } }),
  hasPendingMobileUpdate: () => false,
}));

jest.mock('../chat/chatSocket', () => ({
  chatSocket: {
    on: jest.fn(() => jest.fn()),
    connect: jest.fn(async () => undefined),
    disconnect: jest.fn(),
    resume: jest.fn(async () => undefined),
    suspend: jest.fn(),
  },
}));

jest.mock('../realtime/hubRealtimeSocket', () => ({
  hubRealtimeSocket: {
    connect: jest.fn(async () => undefined),
    disconnect: jest.fn(),
    resume: jest.fn(async () => undefined),
    suspend: jest.fn(),
    on: jest.fn(() => jest.fn()),
    onTaskChanged: jest.fn(() => jest.fn()),
    onMailChanged: jest.fn(() => jest.fn()),
  },
}));

jest.mock('../notifications/nativePush', () => ({
  ensureAndroidNotificationChannels: jest.fn(async () => undefined),
  handlePushTokenRotation: jest.fn(async () => undefined),
  syncNativePushToken: jest.fn(async () => undefined),
  HUBIT_CHAT_MARK_READ_ACTION: 'CHAT_MARK_READ',
  HUBIT_CHAT_REPLY_ACTION: 'CHAT_REPLY',
  HUBIT_CHAT_RETRY_REPLY_ACTION: 'CHAT_RETRY_REPLY',
  HUBIT_MAIL_MARK_READ_ACTION: 'MAIL_MARK_READ',
}));

jest.mock('../api/chatApi', () => ({
  getUnreadSummary: jest.fn(async () => ({ messages_unread_total: 3 })),
  markConversationRead: jest.fn(async () => true),
}));
jest.mock('../api/mailApi', () => ({ markMailMessageRead: jest.fn(async () => undefined) }));
jest.mock('../api/notificationApi', () => ({
  getNotificationUnreadCounts: jest.fn(async () => ({ notifications_unread_total: 1 })),
  getMailUnreadSnapshot: jest.fn(async () => ({ unread_count: 4, state: 'ok' })),
}));

jest.mock('../notifications/notificationActions', () => ({
  processNotificationAction: jest.fn(async () => ({ kind: 'open' })),
}));

jest.mock('../notifications/notificationBackgroundTask', () => ({
  handleNotificationBackgroundTask: jest.fn(async () => undefined),
}));

jest.mock('../offline/nativeReadCacheRefresh', () => ({
  refreshNativeReadCaches: jest.fn(async () => ({ refreshed: [], failed: [] })),
}));
jest.mock('../offline/nativeOfflineBackgroundRefresh', () => ({
  refreshStaleNativeOfflineData: jest.fn(async () => ({ preparedModules: [], failedModules: [] })),
}));

jest.mock('./mobileBackgroundSync', () => ({
  ensureMobileBackgroundSyncRegistered: jest.fn(async () => undefined),
  syncPendingNotificationReplies: jest.fn(async () => undefined),
  unregisterMobileBackgroundSync: jest.fn(async () => undefined),
}));

const signedInUser: HubUser = {
  id: 7,
  username: 'mobile-test',
  role: 'viewer',
  permissions: ['tasks.read'],
};

type AppStateListener = (state: string) => void;

function captureAppStateListener() {
  let listener: AppStateListener | undefined;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((type, handler) => {
    if (type === 'change') listener = handler as AppStateListener;
    return { remove: jest.fn() };
  });
  return () => listener;
}

// Deliver to every subscriber: a single-listener mock would hide duplicate refreshes.
function emitHubEvent(type: string) {
  if (type === 'task') jest.mocked(hubRealtimeSocket.onTaskChanged).mock.calls.forEach(([fn]) => fn({}));
  if (type === 'mail') jest.mocked(hubRealtimeSocket.onMailChanged).mock.calls.forEach(([fn]) => fn({}));
  for (const [name, fn] of jest.mocked(hubRealtimeSocket.on).mock.calls) {
    if (name === type) fn({});
  }
}

describe('AppLifecycle realtime and deferred socket suspend (W12)', () => {
  beforeEach(async () => {
    await readQueue.clearOfflineCommandQueue();
    jest.useFakeTimers();
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
    mockUser = signedInUser;
    mockOfflineMode = false;
    jest.mocked(usePathname).mockReturnValue('/dashboard');
    jest.clearAllMocks();
    clearNativeUnreadSnapshotCacheForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const advance = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  const retryable = { isAxiosError: true, response: { status: 503 } };

  it('keeps the chat socket across short tab changes and closes it after a full idle interval', async () => {
    mockUser = { ...signedInUser, permissions: ['chat.read'] };
    jest.mocked(usePathname).mockReturnValue('/chat');
    const view = await render(<AppLifecycle />);
    jest.mocked(chatSocket.disconnect).mockClear();
    const navigate = async (path: string) => {
      jest.mocked(usePathname).mockReturnValue(path);
      await view.rerender(<AppLifecycle />);
    };
    await navigate('/tasks');
    await advance(44_000);
    await navigate('/chat');
    await advance(2_000);
    expect(chatSocket.disconnect).not.toHaveBeenCalled();
    await navigate('/mail');
    await advance(45_000);
    expect(chatSocket.disconnect).toHaveBeenCalledTimes(1);
    expect(chatSocket.disconnect).toHaveBeenCalledWith({ reconnect: false, clearSubscriptions: true });
  });

  it.each(['user', 'permission'])('ends a retained chat connection immediately on %s change', async change => {
    mockUser = { ...signedInUser, permissions: ['chat.read'] };
    jest.mocked(usePathname).mockReturnValue('/chat');
    const view = await render(<AppLifecycle />);
    jest.mocked(usePathname).mockReturnValue('/mail');
    await view.rerender(<AppLifecycle />);
    jest.mocked(chatSocket.disconnect).mockClear();
    mockUser = change === 'user' ? { ...mockUser, id: 18 } : signedInUser;
    await view.rerender(<AppLifecycle />);
    expect(chatSocket.disconnect).toHaveBeenCalledWith({ reconnect: false, clearSubscriptions: true });
    jest.mocked(chatSocket.disconnect).mockClear();
    await advance(46_000);
    expect(chatSocket.disconnect).not.toHaveBeenCalled();
  });

  it.each(['offline', 'owner', 'permissions', 'unmount'])('stops the next background stage on %s', async change => {
    let finish!: () => void;
    jest.mocked(refreshNativeReadCaches).mockReturnValueOnce(new Promise(done => {
      finish = () => done({ refreshed: [], failed: [] });
    }));
    const view = await render(<AppLifecycle />);
    await advance(2000);
    expect(refreshNativeReadCaches).toHaveBeenCalledTimes(1);
    if (change === 'offline') mockOfflineMode = true;
    if (change === 'owner') mockUser = { ...signedInUser, id: 18 };
    if (change === 'permissions') mockUser = { ...signedInUser, permissions: [] };
    if (change === 'unmount') await view.unmount();
    else await view.rerender(<AppLifecycle />);
    await act(async () => finish());
    expect(refreshStaleNativeOfflineData).not.toHaveBeenCalled();
  });

  it('joins a foreground wake during secondary preparation without repeating the core refresh', async () => {
    let finish!: () => void;
    jest.mocked(refreshStaleNativeOfflineData).mockReturnValueOnce(new Promise(done => {
      finish = () => done({ preparedModules: [], failedModules: [] });
    }));
    const listener = captureAppStateListener();
    await render(<AppLifecycle />);
    await advance(2000);
    expect(refreshStaleNativeOfflineData).toHaveBeenCalledTimes(1);
    await act(async () => listener()?.('background'));
    await act(async () => listener()?.('active'));
    await act(async () => finish());
    expect(refreshNativeReadCaches).toHaveBeenCalledTimes(1);
    expect(refreshStaleNativeOfflineData).toHaveBeenCalledTimes(1);
    await act(async () => listener()?.('active'));
    expect(refreshNativeReadCaches).toHaveBeenCalledTimes(2);
  });

  it('bounds online read retries without moving the deadline on enqueue or drain notifications', async () => {
    const count = jest.spyOn(readQueue, 'getOfflineCommandCount');
    await render(<AppLifecycle />);
    await advance(120_000);
    expect(count).not.toHaveBeenCalled();
    jest.mocked(syncPendingNotificationReplies).mockClear();

    for (let i = 0; i < 4; i++) jest.mocked(markConversationRead).mockRejectedValueOnce(retryable);
    await readQueue.markConversationReadResilient(7, 'chat', '1');
    await advance(3_000);
    await readQueue.queueConversationRead(7, 'chat', '1');
    await advance(1_999);
    expect(markConversationRead).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(markConversationRead).toHaveBeenCalledTimes(2);
    await advance(14_999);
    expect(markConversationRead).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(markConversationRead).toHaveBeenCalledTimes(3);
    await advance(60_000);
    expect(markConversationRead).toHaveBeenCalledTimes(4);
    await advance(600_000);
    expect(markConversationRead).toHaveBeenCalledTimes(4);
    expect(count).toHaveBeenCalledTimes(3);
    expect(count).toHaveBeenCalledWith(7);
    expect(syncPendingNotificationReplies).not.toHaveBeenCalled();
  });

  it('skips offline login and foreground, drains on reconnect and resumes pending mail only on return', async () => {
    mockOfflineMode = true;
    const getListener = captureAppStateListener();
    await readQueue.queueMailMessageRead(7, 'box', '1');
    const view = await render(<AppLifecycle />);
    await advance(10_000);
    await act(async () => getListener()?.('active'));
    await advance(60_000);
    expect(markMailMessageRead).not.toHaveBeenCalled();

    jest.mocked(markMailMessageRead).mockRejectedValueOnce(retryable);
    mockOfflineMode = false;
    await view.rerender(<AppLifecycle />);
    expect(markMailMessageRead).toHaveBeenCalledTimes(1);
    await act(async () => getListener()?.('background'));
    await advance(60_000);
    expect(markMailMessageRead).toHaveBeenCalledTimes(1);
    await act(async () => getListener()?.('active'));
    expect(markMailMessageRead).toHaveBeenCalledTimes(2);
    expect(await readQueue.getOfflineCommandCount(7)).toBe(0);
    await readQueue.queueMailMessageRead(8, 'other', '2');
    await advance(120_000);
    expect(markMailMessageRead).toHaveBeenCalledTimes(2);
    expect(await readQueue.getOfflineCommandCount(8)).toBe(1);

    await readQueue.queueMailMessageRead(7, 'box', '3');
    mockUser = null;
    await view.rerender(<AppLifecycle />);
    await advance(60_000);
    expect(markMailMessageRead).toHaveBeenCalledTimes(2);
    expect(await readQueue.getOfflineCommandCount(7)).toBe(1);
  });

  const events = ['task', 'mail', 'hub.notification.created', 'hub.realtime.connected'];
  it.each([...events, 'burst'])('refreshes the launcher once for %s with hidden navigation', async (event) => {
    mockUser = { ...signedInUser, permissions: ['chat.read', 'mail.access'] };
    await render(<><AppLifecycle /><HubBottomNav currentPath="/chat" hidden /></>);
    expect(setBadgeCountAsync).toHaveBeenLastCalledWith(8);
    jest.mocked(getNotificationUnreadCounts).mockResolvedValueOnce({ notifications_unread_total: 2 });

    const sequence = event === 'burst' ? [...events, 'task'] : [event];
    for (const [index, type] of sequence.entries()) {
      if (index > 0) await act(async () => { jest.advanceTimersByTime(200); });
      await act(async () => emitHubEvent(type));
    }
    await act(async () => { jest.advanceTimersByTime(1499 - (sequence.length - 1) * 200); });
    const calls = [getNotificationUnreadCounts, getUnreadSummary, getMailUnreadSnapshot, setBadgeCountAsync];
    for (const fn of calls) expect(fn).toHaveBeenCalledTimes(1); // bootstrap only
    await act(async () => { jest.advanceTimersByTime(1); });
    expect(setBadgeCountAsync).toHaveBeenLastCalledWith(9);
    await act(async () => { jest.advanceTimersByTime(1500); });
    for (const fn of calls) expect(fn).toHaveBeenCalledTimes(2);
  });

  it('keeps sockets alive through transient inactive states and suspends after the delay', async () => {
    const getListener = captureAppStateListener();
    await render(<AppLifecycle />);
    const listener = getListener();
    expect(listener).toBeDefined();

    // 'inactive' (picker/permission dialog/notification shade) must not suspend.
    await act(async () => listener?.('inactive'));
    jest.advanceTimersByTime(60_000);
    expect(hubRealtimeSocket.suspend).not.toHaveBeenCalled();
    expect(chatSocket.suspend).not.toHaveBeenCalled();

    // 'background' suspends only after the deferral window.
    await act(async () => listener?.('background'));
    jest.advanceTimersByTime(30_000);
    expect(hubRealtimeSocket.suspend).not.toHaveBeenCalled();
    jest.advanceTimersByTime(20_000);
    expect(hubRealtimeSocket.suspend).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending suspend when the app returns before the delay', async () => {
    const getListener = captureAppStateListener();
    await render(<AppLifecycle />);
    const listener = getListener();

    await act(async () => listener?.('background'));
    jest.advanceTimersByTime(10_000);
    await act(async () => listener?.('active'));
    jest.advanceTimersByTime(120_000);

    expect(hubRealtimeSocket.suspend).not.toHaveBeenCalled();
    expect(hubRealtimeSocket.resume).toHaveBeenCalled();
    expect(setBadgeCountAsync).toHaveBeenCalledTimes(1);
    expect(setBadgeCountAsync).toHaveBeenCalledWith(8);
  });
});

// Registered once while AppLifecycle is imported; per-test mock resets would drop the call.
const registeredNotificationHandler = (jest.requireMock('expo-notifications') as {
  setNotificationHandler: jest.Mock;
}).setNotificationHandler.mock.calls[0]?.[0].handleNotification as (n: unknown) => Promise<{
  shouldShowBanner: boolean; shouldPlaySound: boolean; shouldShowList: boolean;
}>;

describe('foreground notification presentation', () => {
  const present = async (conversationId: string, appState: 'active' | 'background') => {
    const handler = registeredNotificationHandler;
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: appState });
    return handler({ request: { content: { data: { conversation_id: conversationId } } } });
  };

  afterEach(() => {
    setActiveNativeChatConversationId(null);
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
  });

  it('stays silent for the conversation that is open on screen', async () => {
    setActiveNativeChatConversationId('c-1');
    await expect(present('c-1', 'active')).resolves.toMatchObject({
      shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false,
    });
  });

  it('suppresses only the open chat when iOS delivers direct Firebase pushes', async () => {
    setActiveNativeChatConversationId('c-1');
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
    const push = (id: string) => registeredNotificationHandler({ request: {
      content: {},
      trigger: { type: 'push', payload: { conversation_id: id, aps: { alert: 'Сообщение' } } },
    } });
    await expect(push('c-1')).resolves.toMatchObject({
      shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false,
    });
    await expect(push('c-2')).resolves.toMatchObject({ shouldShowBanner: true, shouldPlaySound: true });
  });

  it('still notifies for another conversation, and for the open one while backgrounded', async () => {
    setActiveNativeChatConversationId('c-1');
    await expect(present('c-2', 'active')).resolves.toMatchObject({ shouldShowBanner: true, shouldPlaySound: true });
    await expect(present('c-1', 'background')).resolves.toMatchObject({ shouldShowBanner: true, shouldPlaySound: true });
  });
});
