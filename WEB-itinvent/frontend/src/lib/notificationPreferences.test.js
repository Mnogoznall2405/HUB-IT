import { describe, expect, it, vi } from 'vitest';

import {
  dispatchNotificationPreferencesChanged,
  isNotificationChannelEnabled,
  normalizeNotificationPreferences,
  NOTIFICATION_PREFERENCES_CHANGED_EVENT,
} from './notificationPreferences';

describe('notificationPreferences', () => {
  it('normalizes the existing server channel model without inventing Desktop settings', () => {
    expect(normalizeNotificationPreferences({
      mail: false,
      tasks: true,
      task_email: false,
      announcements: false,
      my_files: false,
      chat: true,
      ignored: false,
    })).toEqual({
      mail: false,
      tasks: true,
      task_email: false,
      announcements: false,
      my_files: false,
      chat: true,
      chat_direct: true,
      chat_group: true,
      chat_task: true,
      chat_ai: true,
      chat_sound: true,
    });
  });

  it.each([
    [{ channel: 'mail' }, 'mail'],
    [{ channel: 'task' }, 'tasks'],
    [{ channel: 'feed' }, 'announcements'],
    [{ channel: 'my_files' }, 'my_files'],
    [{ channel: 'chat' }, 'chat'],
    [{ channel: 'mention' }, 'chat'],
    [{ channel: 'chat', conversation_kind: 'direct' }, 'chat_direct'],
    [{ channel: 'chat', conversation_kind: 'group' }, 'chat_group'],
    [{ channel: 'chat', conversation_kind: 'ai' }, 'chat_ai'],
    [{ channel: 'chat_ai' }, 'chat_ai'],
    [{ channel: 'mention', conversation_kind: 'task' }, 'chat_task'],
    [{ entity_type: 'task' }, 'tasks'],
    [{ entity_type: 'announcement' }, 'announcements'],
    [{ entity_type: 'my_file_expiry' }, 'my_files'],
  ])('maps %j to the existing %s preference', (notification, disabledKey) => {
    const preferences = normalizeNotificationPreferences({ [disabledKey]: false });
    expect(isNotificationChannelEnabled(notification, preferences)).toBe(false);
  });

  it('keeps ticket and scan enabled until the server model exposes those channels', () => {
    const preferences = normalizeNotificationPreferences({
      mail: false,
      tasks: false,
      announcements: false,
      my_files: false,
      chat: false,
    });
    expect(isNotificationChannelEnabled({ channel: 'ticket' }, preferences)).toBe(true);
    expect(isNotificationChannelEnabled({ channel: 'scan' }, preferences)).toBe(true);
  });

  it('broadcasts only the normalized server preferences', () => {
    const listener = vi.fn();
    window.addEventListener(NOTIFICATION_PREFERENCES_CHANGED_EVENT, listener);

    dispatchNotificationPreferencesChanged({ mail: false, extra: 'secret' });

    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0][0].detail).toEqual({
      mail: false,
      tasks: true,
      task_email: true,
      announcements: true,
      my_files: true,
      chat: true,
      chat_direct: true,
      chat_group: true,
      chat_task: true,
      chat_ai: true,
      chat_sound: true,
    });
    window.removeEventListener(NOTIFICATION_PREFERENCES_CHANGED_EVENT, listener);
  });

  it('inherits a legacy disabled chat switch for all new chat categories', () => {
    expect(normalizeNotificationPreferences({ chat: false })).toEqual(expect.objectContaining({
      chat: false,
      chat_direct: false,
      chat_group: false,
      chat_task: false,
      chat_ai: false,
    }));
  });
});
