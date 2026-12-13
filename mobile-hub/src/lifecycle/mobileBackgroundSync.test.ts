import * as BackgroundTask from 'expo-background-task';
import * as tokenStore from '../auth/tokenStore';
import { syncNativePushToken } from '../notifications/nativePush';
import { reconcileNativeBadge } from '../notifications/notificationBadge';
import { drainPendingChatReplies } from '../notifications/pendingNotificationReplies';
import { drainNativeChatOutboxInBackground } from '../chat/nativeChatBackgroundDrain';
import { drainOfflineCommandQueue } from '../offline/offlineCommandQueue';
import { refreshNativeReadCaches } from '../offline/nativeReadCacheRefresh';
import { refreshStaleNativeOfflineData } from '../offline/nativeOfflineBackgroundRefresh';
import { runMobileBackgroundSync } from './mobileBackgroundSync';

jest.mock('../notifications/nativePush', () => ({
  syncNativePushToken: jest.fn(async () => ({ status: 'registered', message: 'ok' })),
}));
jest.mock('../notifications/notificationBadge', () => ({
  reconcileNativeBadge: jest.fn(async () => 0),
}));
jest.mock('../notifications/pendingNotificationReplies', () => ({
  drainPendingChatReplies: jest.fn(async () => ({ remaining: 0, sent: [], discarded: [] })),
}));
jest.mock('../offline/offlineCommandQueue', () => ({
  drainOfflineCommandQueue: jest.fn(async () => 0),
}));
jest.mock('../offline/nativeReadCacheRefresh', () => ({
  refreshNativeReadCaches: jest.fn(async () => ({ refreshed: [], failed: [] })),
}));
jest.mock('../offline/nativeOfflineBackgroundRefresh', () => ({
  refreshStaleNativeOfflineData: jest.fn(async () => ({ preparedModules: [], failedModules: [] })),
}));
jest.mock('../notifications/notificationActionFeedback', () => ({
  showReplySent: jest.fn(async () => undefined),
  showReplyFailed: jest.fn(async () => undefined),
}));
jest.mock('../chat/nativeChatBackgroundDrain', () => ({
  drainNativeChatOutboxInBackground: jest.fn(async () => undefined),
}));

it('uses the active session owner and runs only safe background synchronization', async () => {
  jest.spyOn(tokenStore, 'getSessionUserId').mockResolvedValueOnce(7);
  jest.spyOn(tokenStore, 'getCachedSessionUser').mockResolvedValueOnce({
    id: 7,
    username: 'mobile-test',
    role: 'viewer',
    permissions: ['address_book.read', 'database.read'],
  });

  await expect(runMobileBackgroundSync()).resolves.toBe(BackgroundTask.BackgroundTaskResult.Success);

  expect(drainPendingChatReplies).toHaveBeenCalledWith(7);
  expect(drainOfflineCommandQueue).toHaveBeenCalledWith(7);
  expect(syncNativePushToken).toHaveBeenCalledWith({ requestPermission: false });
  expect(reconcileNativeBadge).toHaveBeenCalledTimes(1);
  expect(refreshNativeReadCaches).toHaveBeenCalledWith({
    userId: 7,
    permissions: ['address_book.read', 'database.read'],
  });
  expect(refreshStaleNativeOfflineData).toHaveBeenCalledWith({
    userId: 7,
    permissions: ['address_book.read', 'database.read'],
    isAdmin: false,
  });
  expect(drainNativeChatOutboxInBackground).not.toHaveBeenCalled();
});

it('stops the background wake when the account changes during the first cache pass', async () => {
  jest.clearAllMocks();
  let generation = 10;
  const session = jest.spyOn(tokenStore, 'getSessionGeneration').mockImplementation(() => generation);
  jest.spyOn(tokenStore, 'getSessionUserId').mockResolvedValueOnce(7);
  jest.spyOn(tokenStore, 'getCachedSessionUser').mockResolvedValueOnce({
    id: 7, username: 'mobile-test', role: 'user', permissions: ['tasks.read'],
  });
  jest.mocked(refreshNativeReadCaches).mockImplementationOnce(async () => {
    generation++;
    return { refreshed: [], failed: [] };
  });
  try {
    await runMobileBackgroundSync();
    expect(refreshNativeReadCaches).toHaveBeenCalledTimes(1);
    expect(refreshStaleNativeOfflineData).not.toHaveBeenCalled();
  } finally { session.mockRestore(); }
});

it('drains the native chat outbox only when the session user may write chat', async () => {
  jest.spyOn(tokenStore, 'getSessionUserId').mockResolvedValueOnce(7);
  jest.spyOn(tokenStore, 'getCachedSessionUser').mockResolvedValueOnce({
    id: 7,
    username: 'mobile-test',
    role: 'user',
    permissions: ['chat.read', 'chat.write'],
  });

  await expect(runMobileBackgroundSync()).resolves.toBe(BackgroundTask.BackgroundTaskResult.Success);
  expect(drainNativeChatOutboxInBackground).toHaveBeenCalledWith(7);
});
