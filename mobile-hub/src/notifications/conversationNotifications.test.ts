import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { dismissConversationNotifications } from './conversationNotifications';

jest.mock('expo-notifications', () => ({
  getPresentedNotificationsAsync: jest.fn(),
  dismissNotificationAsync: jest.fn(async () => undefined),
}));

it.each(['android', 'ios'] as const)('clears only the opened thread from the %s notification center', async os => {
  const platform = jest.replaceProperty(Platform, 'OS', os);
  const notification = (id: string, conversationId: string) => {
    const data = { conversation_id: conversationId };
    return { request: {
      identifier: id,
      content: os === 'ios' ? {} : { data },
      trigger: { type: 'push', payload: os === 'ios' ? data : undefined },
    } } as Notifications.Notification;
  };
  try {
    jest.mocked(Notifications.getPresentedNotificationsAsync).mockResolvedValueOnce([
      notification('first', 'active'), notification('second', 'other'), notification('third', 'active'),
    ]);
    await dismissConversationNotifications('active');
    expect(jest.mocked(Notifications.dismissNotificationAsync).mock.calls).toEqual([['first'], ['third']]);
  } finally { platform.restore(); }
});
