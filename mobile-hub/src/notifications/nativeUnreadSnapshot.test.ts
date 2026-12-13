import * as chatApi from '../api/chatApi';
import * as notificationApi from '../api/notificationApi';
import {
  clearNativeUnreadSnapshotCacheForTests,
  getNativeUnreadSnapshot,
  nativeUnreadTotal,
} from './nativeUnreadSnapshot';

jest.mock('../api/chatApi', () => ({ getUnreadSummary: jest.fn() }));
jest.mock('../api/notificationApi', () => ({
  getNotificationUnreadCounts: jest.fn(),
  getMailUnreadSnapshot: jest.fn(),
}));

beforeEach(() => {
  clearNativeUnreadSnapshotCacheForTests();
  jest.mocked(notificationApi.getNotificationUnreadCounts).mockResolvedValue({
    notifications_unread_total: 2,
    announcements_unread: 1,
    tasks_open_total: 4,
  });
  jest.mocked(chatApi.getUnreadSummary).mockResolvedValue({
    messages_unread_total: 5,
    conversations_unread: 2,
  });
  jest.mocked(notificationApi.getMailUnreadSnapshot).mockResolvedValue({
    unread_count: 4,
    state: 'ok',
  });
});

it('shares one bootstrap snapshot between navigation and Android badge consumers', async () => {
  const first = await getNativeUnreadSnapshot();
  const second = await getNativeUnreadSnapshot();

  expect(first).toEqual(second);
  expect(notificationApi.getNotificationUnreadCounts).toHaveBeenCalledTimes(1);
  expect(chatApi.getUnreadSummary).toHaveBeenCalledTimes(1);
  expect(notificationApi.getMailUnreadSnapshot).toHaveBeenCalledTimes(1);
  expect(nativeUnreadTotal(first)).toBe(12);
});

it('bypasses the short bootstrap cache for explicit event refreshes', async () => {
  await getNativeUnreadSnapshot();
  await getNativeUnreadSnapshot({ force: true });

  expect(notificationApi.getNotificationUnreadCounts).toHaveBeenCalledTimes(2);
  expect(chatApi.getUnreadSummary).toHaveBeenCalledTimes(2);
  expect(notificationApi.getMailUnreadSnapshot).toHaveBeenCalledTimes(2);
});

it('never repopulates the next session cache or its partial fallback from a late unread request', async () => {
  let finish!: (value: Awaited<ReturnType<typeof chatApi.getUnreadSummary>>) => void;
  jest.mocked(chatApi.getUnreadSummary).mockReturnValueOnce(new Promise(done => { finish = done; }));
  const old = getNativeUnreadSnapshot();
  clearNativeUnreadSnapshotCacheForTests();
  const fresh = await getNativeUnreadSnapshot();
  finish({ messages_unread_total: 99, conversations_unread: 99 });
  await old;
  expect((await getNativeUnreadSnapshot()).chat_messages_unread_total).toBe(fresh.chat_messages_unread_total);
  jest.mocked(chatApi.getUnreadSummary).mockRejectedValueOnce(new Error('offline'));
  jest.mocked(notificationApi.getNotificationUnreadCounts).mockRejectedValueOnce(new Error('offline'));
  expect((await getNativeUnreadSnapshot({ force: true })).chat_messages_unread_total).toBe(5);
});

it('does not request unavailable modules and falls back to Hub counters', async () => {
  jest.mocked(notificationApi.getNotificationUnreadCounts).mockResolvedValueOnce({
    notifications_unread_total: 2,
    announcements_unread: 1,
    chat_messages_unread_total: 3,
    mail_unread: 6,
    mail_state: 'ok',
  });

  const snapshot = await getNativeUnreadSnapshot({
    canReadChat: false,
    canReadMail: false,
  });

  expect(chatApi.getUnreadSummary).not.toHaveBeenCalled();
  expect(notificationApi.getMailUnreadSnapshot).not.toHaveBeenCalled();
  expect(snapshot.chat_messages_unread_total).toBe(3);
  expect(snapshot.mail_unread).toBe(6);
});

it('trusts dedicated zero counters over stale hub totals', async () => {
  jest.mocked(notificationApi.getNotificationUnreadCounts).mockResolvedValueOnce({
    notifications_unread_total: 2,
    announcements_unread: 1,
    tasks_open_total: 4,
    chat_messages_unread_total: 5,
    mail_unread: 4,
  });
  jest.mocked(chatApi.getUnreadSummary).mockResolvedValueOnce({
    messages_unread_total: 0,
    conversations_unread: 0,
  });
  jest.mocked(notificationApi.getMailUnreadSnapshot).mockResolvedValueOnce({
    unread_count: 0,
    state: 'ok',
  });

  const snapshot = await getNativeUnreadSnapshot();

  expect(snapshot.chat_messages_unread_total).toBe(0);
  expect(snapshot.mail_unread).toBe(0);
  expect(nativeUnreadTotal(snapshot)).toBe(3);
});

it('marks a cold partial snapshot unsafe for badges', async () => {
  jest.mocked(notificationApi.getNotificationUnreadCounts).mockRejectedValueOnce(new Error('hub down'));

  const snapshot = await getNativeUnreadSnapshot();

  expect(snapshot.successful_sources).toBe(2);
  expect(snapshot.badge_safe).toBe(false);
});

it('distinguishes a missing mail source from a confirmed zero when the hub omits mail counts', async () => {
  jest.mocked(notificationApi.getMailUnreadSnapshot).mockRejectedValueOnce(new Error('mail offline'));
  const partial = await getNativeUnreadSnapshot();
  expect(partial.missing_mail).toBe(true);
  expect(partial.chat_messages_unread_total).toBe(5);
  jest.mocked(notificationApi.getMailUnreadSnapshot).mockResolvedValueOnce({ unread_count: 0, state: 'ok' });
  const complete = await getNativeUnreadSnapshot({ force: true });
  expect(complete.mail_unread).toBe(0);
  expect(complete.missing_mail).not.toBe(true);
});

it('keeps the last complete hub counters when only the hub source fails', async () => {
  const first = await getNativeUnreadSnapshot();
  jest.mocked(notificationApi.getNotificationUnreadCounts).mockRejectedValueOnce(new Error('hub down'));
  jest.mocked(chatApi.getUnreadSummary).mockResolvedValueOnce({
    messages_unread_total: 7,
    conversations_unread: 3,
  });
  jest.mocked(notificationApi.getMailUnreadSnapshot).mockResolvedValueOnce({
    unread_count: 6,
    state: 'ok',
  });

  const snapshot = await getNativeUnreadSnapshot({ force: true });

  expect(snapshot.badge_safe).toBe(true);
  expect(snapshot.notifications_unread_total).toBe(first.notifications_unread_total);
  expect(snapshot.tasks_open_total).toBe(first.tasks_open_total);
  expect(snapshot.chat_messages_unread_total).toBe(7);
  expect(snapshot.mail_unread).toBe(6);
});
