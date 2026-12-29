import { act, render, waitFor } from '@testing-library/react-native';
import * as notificationApi from '../../api/notificationApi';
import * as snapshots from '../../cache/nativeSnapshotCache';
import { NativeNotificationCenterScreen } from './NativeNotificationCenterScreen';

const mockNotificationRowRender = jest.fn();

jest.mock('react-native', () => {
  const React = require('react');
  const actual = jest.requireActual('react-native');
  const ActualPressable = actual.Pressable;
  Object.defineProperty(actual, 'Pressable', {
    configurable: true,
    value: React.forwardRef((props: { testID?: string }, ref: unknown) => {
      if (props.testID?.startsWith('native-notification-hub:')) {
        mockNotificationRowRender(props.testID);
      }
      return React.createElement(ActualPressable, { ...props, ref });
    }),
  });
  return actual;
});

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'notification-performance', role: 'user' },
    offlineMode: false,
    hasPermission: () => true,
  }),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));

jest.mock('../../api/notificationApi', () => ({
  pollHubNotifications: jest.fn(),
  getMailNotificationFeed: jest.fn(),
  markHubNotificationRead: jest.fn(),
  markAllHubNotificationsRead: jest.fn(),
  markAllMailNotificationsRead: jest.fn(),
}));

jest.mock('../../realtime/hubRealtimeSocket', () => ({
  hubRealtimeSocket: {
    on: jest.fn(() => jest.fn()),
    onTaskChanged: jest.fn(() => jest.fn()),
    onMailChanged: jest.fn(() => jest.fn()),
  },
}));

const items = Array.from({ length: 30 }, (_, index) => ({
  id: `hub-${index}`,
  entity_type: 'task',
  entity_id: `task-${index}`,
  title: `Notification ${String(index).padStart(2, '0')}`,
  body: 'Stable notification body',
  created_at: new Date(2026, 8, 2, 12, 0, index).toISOString(),
  unread: 1,
}));

const mockedApi = notificationApi as jest.Mocked<typeof notificationApi>;

beforeEach(() => {
  jest.clearAllMocks();
  mockedApi.pollHubNotifications.mockResolvedValue({
    items,
    unread_counts: { notifications_unread_total: items.length },
    limit: 100,
    unread_only: true,
  });
  mockedApi.getMailNotificationFeed.mockResolvedValue({
    items: [],
    total_unread: 0,
    limit: 50,
  });
});

it('does not rerender mounted notification rows for the refresh spinner', async () => {
  const view = await render(<NativeNotificationCenterScreen />);
  await waitFor(() => expect(view.getByText('Notification 29')).toBeTruthy());
  mockNotificationRowRender.mockClear();

  mockedApi.pollHubNotifications.mockReturnValueOnce(new Promise(() => undefined));
  await act(async () => {
    view.getByTestId('native-notifications-list').props.onRefresh();
  });

  expect(mockNotificationRowRender).toHaveBeenCalledTimes(0);
});

it.each([false, true])('repaints only changed notifications after a fresh response (changed: %s)', async changed => {
  const view = await render(<NativeNotificationCenterScreen />);
  await waitFor(() => expect(view.getByText('Notification 29')).toBeTruthy());
  const title = changed ? 'Новая версия' : 'Notification 29';
  mockedApi.pollHubNotifications.mockResolvedValueOnce({
    items: items.map(item => item.id === 'hub-29' ? { ...item, title } : { ...item }),
    unread_counts: { notifications_unread_total: items.length },
    limit: 100,
    unread_only: true,
  });
  mockNotificationRowRender.mockClear();
  await act(async () => { view.getByTestId('native-notifications-list').props.onRefresh(); });
  expect(mockedApi.pollHubNotifications).toHaveBeenCalledTimes(2);
  expect(view.getByText(title)).toBeTruthy();
  expect(mockNotificationRowRender).toHaveBeenCalledTimes(changed ? 1 : 0);
});

it('overlaps a 200 ms snapshot with 300 ms notification requests on opening', async () => {
  jest.useFakeTimers();
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const snapshot = jest.spyOn(snapshots, 'readNativeSnapshot').mockImplementationOnce(async () => {
    await delay(200);
    return null;
  });
  try {
    mockedApi.pollHubNotifications.mockImplementationOnce(async () => {
      await delay(300);
      return { items, unread_counts: { notifications_unread_total: items.length }, limit: 100, unread_only: true };
    });
    mockedApi.getMailNotificationFeed.mockImplementationOnce(async () => {
      await delay(300);
      return { items: [], total_unread: 0, limit: 50 };
    });
    const view = await render(<NativeNotificationCenterScreen />);
    let elapsed = 0;
    while (!view.queryByText('Notification 29') && elapsed < 600) {
      await act(async () => { jest.advanceTimersByTime(100); });
      elapsed += 100;
    }
    expect(view.getByText('Notification 29')).toBeTruthy();
    expect(mockedApi.pollHubNotifications).toHaveBeenCalledTimes(1);
    expect(mockedApi.getMailNotificationFeed).toHaveBeenCalledTimes(1);
    expect(elapsed).toBe(300);
  } finally {
    snapshot.mockRestore();
    jest.useRealTimers();
  }
});
