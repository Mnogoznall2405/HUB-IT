import ChatSidebarDesktopHeader from '../chat/ChatSidebarDesktopHeader';
import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WINDOWS_NOTIFICATIONS_ENABLED_KEY,
  WINDOWS_NOTIFICATIONS_EXPLICITLY_SET_KEY,
  WINDOWS_NOTIFICATIONS_PERMISSION_BANNER_DISMISSED_KEY,
} from '../../lib/windowsNotifications';

const {
  mockHasPermission,
  mockNavigate,
  mockNotifyInfo,
  mockNotifyWarning,
  mockNotifyApiError,
  mockToastHistory,
  mockClearToastHistory,
  mockMarkHubNotificationsSeen,
  mockApiGet,
  mockApiPost,
  mockGetChatUnreadSummary,
  mockGetUnreadCount,
  mockGetNotificationFeed,
  mockGetMessages,
  mockMarkMailAsRead,
  mockMarkAllMailRead,
  mockGetNotificationPreferences,
  mockCreateChatSystemNotification,
  mockGetChatNotificationState,
  mockSyncChatPushSubscription,
  mockClaimChatMessageNotification,
  mockShouldSkipChatPushForegroundNotification,
  mockNotificationSurfaceVisible,
  mockLocation,
  mockChatSocketRetain,
  mockChatSocketSubscribeInbox,
  mockChatSocketUnsubscribeInbox,
  mockChatSocketGetConnectionState,
  mockIsChatConversationMuted,
  mockHubRealtimeRetain,
  mockHubRealtimeRelease,
  mockHubRealtimeIsStable,
  mockPreferences,
  mockPrefetchRouteByPath,
  mockPlayChatMessageSound,
} = vi.hoisted(() => ({
  mockHasPermission: vi.fn(() => true),
  mockNavigate: vi.fn(),
  mockNotifyInfo: vi.fn(),
  mockNotifyWarning: vi.fn(),
  mockNotifyApiError: vi.fn(),
  mockToastHistory: [],
  mockClearToastHistory: vi.fn(),
  mockMarkHubNotificationsSeen: vi.fn(),
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn(),
  mockGetChatUnreadSummary: vi.fn(),
  mockGetUnreadCount: vi.fn(),
  mockGetNotificationFeed: vi.fn(),
  mockGetMessages: vi.fn(),
  mockMarkMailAsRead: vi.fn(),
  mockMarkAllMailRead: vi.fn(),
  mockGetNotificationPreferences: vi.fn(),
  mockCreateChatSystemNotification: vi.fn(),
  mockGetChatNotificationState: vi.fn(),
  mockSyncChatPushSubscription: vi.fn(),
  mockClaimChatMessageNotification: vi.fn((messageId) => Boolean(String(messageId || '').trim())),
  mockShouldSkipChatPushForegroundNotification: vi.fn(() => false),
  mockNotificationSurfaceVisible: vi.fn(() => false),
  mockLocation: { pathname: '/dashboard', search: '' },
  mockChatSocketRetain: vi.fn(() => vi.fn()),
  mockChatSocketSubscribeInbox: vi.fn(),
  mockChatSocketUnsubscribeInbox: vi.fn(),
  mockChatSocketGetConnectionState: vi.fn(() => 'disconnected'),
  mockIsChatConversationMuted: vi.fn(() => false),
  mockHubRealtimeRelease: vi.fn(),
  mockHubRealtimeRetain: vi.fn(),
  mockHubRealtimeIsStable: vi.fn(() => false),
  mockPrefetchRouteByPath: vi.fn(async () => {}),
  mockPlayChatMessageSound: vi.fn(),
  mockPreferences: {
    mobile_bottom_nav_items: ['/dashboard', '/tasks', '/chat', '/mail'],
  },
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
    useLocation: () => mockLocation,
  };
});

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'admin', role: 'admin' },
    logout: vi.fn(),
    hasPermission: mockHasPermission,
  }),
}));

vi.mock('../../contexts/NotificationContext', () => ({
  useNotification: () => ({
    notifyApiError: mockNotifyApiError,
    notifyInfo: mockNotifyInfo,
    notifyWarning: mockNotifyWarning,
    toastHistory: mockToastHistory,
    clearToastHistory: mockClearToastHistory,
    hasSeenHubNotification: vi.fn(() => false),
    markHubNotificationsSeen: mockMarkHubNotificationsSeen,
  }),
}));

vi.mock('../../contexts/PreferencesContext', () => ({
  usePreferences: () => ({
    preferences: mockPreferences,
  }),
}));

vi.mock('../../api/client', () => ({
  default: {
    get: mockApiGet,
    post: mockApiPost,
  },
  chatAPI: {
    getUnreadSummary: mockGetChatUnreadSummary,
  },
  mailAPI: {
    getUnreadCount: mockGetUnreadCount,
    getNotificationFeed: mockGetNotificationFeed,
    getMessages: mockGetMessages,
    markAsRead: mockMarkMailAsRead,
    markAllRead: mockMarkAllMailRead,
  },
  settingsAPI: {
    getNotificationPreferences: mockGetNotificationPreferences,
  },
}));

vi.mock('../../api/database', () => ({
  databaseAPI: {
    getAvailableDatabases: async () => (await mockApiGet('/database/list')).data,
    getCurrentDatabase: async () => (await mockApiGet('/database/current')).data,
    switchDatabase: async (databaseId) => (await mockApiPost('/database/switch', { database_id: databaseId })).data,
  },
}));

const mockChatFeature = vi.hoisted(() => ({ CHAT_WS_ENABLED: true }));
vi.mock('../../lib/chatFeature', () => mockChatFeature);

vi.mock('../../lib/chatSocket', () => ({
  chatSocket: {
    retain: mockChatSocketRetain,
    subscribeInbox: mockChatSocketSubscribeInbox,
    unsubscribeInbox: mockChatSocketUnsubscribeInbox,
    getConnectionState: mockChatSocketGetConnectionState,
    isDesktopActiveElsewhere: () => false,
  },
  CHAT_SOCKET_MESSAGE_CREATED_EVENT: 'chat-ws-message-created',
  CHAT_SOCKET_STATUS_EVENT: 'chat-ws-status',
  CHAT_SOCKET_UNREAD_SUMMARY_EVENT: 'chat-ws-unread-summary',
  isChatConversationMuted: mockIsChatConversationMuted,
}));

vi.mock('../../lib/hubRealtimeSocket', () => ({
  hubRealtimeSocket: {
    retain: mockHubRealtimeRetain,
    isStableConnection: mockHubRealtimeIsStable,
  },
  HUB_REALTIME_ENABLED: true,
  HUB_REALTIME_RELAX_POLLING_ENABLED: true,
  HUB_REALTIME_CONNECTED_EVENT: 'hub-realtime-connected',
  HUB_REALTIME_STABLE_EVENT: 'hub-realtime-stable',
  HUB_REALTIME_STATUS_EVENT: 'hub-realtime-status',
  HUB_REALTIME_MAIL_EVENT: 'hub-realtime-mail-changed',
  HUB_REALTIME_NOTIFICATION_EVENT: 'hub-realtime-notification-created',
}));

vi.mock('../../lib/chatNotifications', () => {
  const ordinary = new Set([
    'chat.message_received',
    'chat.file_shared',
    'chat.task_shared',
    'chat.message_forwarded',
  ]);
  const isLegacyOrdinaryChatHubNotification = (item) => (
    String(item?.entity_type || '').trim().toLowerCase() === 'chat'
    && ordinary.has(String(item?.event_type || '').trim().toLowerCase())
  );
  return {
    buildChatNotificationRoute: ({ conversationId, messageId, conversationKind, taskId } = {}) => {
      if (String(conversationKind || '').trim().toLowerCase() === 'task' && taskId) {
        const query = new URLSearchParams({
          task: String(taskId),
          task_detail_view: 'discussion',
        });
        if (messageId) query.set('message', messageId);
        return `/tasks?${query.toString()}`;
      }
      const query = new URLSearchParams();
      if (conversationId) query.set('conversation', conversationId);
      if (messageId) query.set('message', messageId);
      const q = query.toString();
      return q ? `/chat?${q}` : '/chat';
    },
    claimChatMessageNotification: mockClaimChatMessageNotification,
    createChatSystemNotification: mockCreateChatSystemNotification,
    filterHubBellNotifications: (items, { ordinaryReadVisible = true } = {}) => {
      const list = Array.isArray(items) ? items : [];
      if (ordinaryReadVisible) return list;
      return list.filter((item) => !isLegacyOrdinaryChatHubNotification(item));
    },
    getChatNotificationState: mockGetChatNotificationState,
    isNotificationSurfaceVisible: mockNotificationSurfaceVisible,
    isLegacyOrdinaryChatHubNotification,
    resolveOrdinaryChatHubReadVisible: (flags) => {
      if (flags && typeof flags === 'object' && Object.prototype.hasOwnProperty.call(flags, 'ordinary_read_visible')) {
        return Boolean(flags.ordinary_read_visible);
      }
      return true;
    },
    refreshChatNotificationState: vi.fn(),
    resolveChatNotificationSenderName: (message) => (
      String(message?.sender?.full_name || message?.sender_name || 'Коллега').trim() || 'Коллега'
    ),
    setChatForegroundDiagnostic: vi.fn(),
    setChatSocketStatus: vi.fn(),
    shouldDeliverExternalChatViaPushOnly: vi.fn((state) => Boolean(state?.backgroundCapable || state?.pushSubscribed)),
    shouldSkipChatPushForegroundNotification: mockShouldSkipChatPushForegroundNotification,
    syncActiveChatConversationToServiceWorker: vi.fn(),
    syncChatPushSubscription: mockSyncChatPushSubscription,
  };
});

vi.mock('../chat/chatHelpers', () => ({
  getMessagePreview: (message) => String(message?.body || '').trim() || 'Preview',
}));

vi.mock('../../lib/chatMessageSound', () => ({
  playChatMessageSound: mockPlayChatMessageSound,
}));

vi.mock('../../lib/swrCache', () => ({
  getOrFetchSWR: vi.fn(async (_key, fetcher) => ({ data: await fetcher() })),
  buildCacheKey: (...parts) => parts.join(':'),
}));

vi.mock('../../lib/routeLoaders', () => ({
  prefetchRouteByPath: mockPrefetchRouteByPath,
}));

vi.mock('./ToastHistoryList', () => ({
  default: () => <div data-testid="toast-history-list" />,
}));

import MainLayout, { MainLayoutInner } from './MainLayout';
import { MainLayoutRouteContext, MainLayoutShellContext } from './MainLayoutShellContext';

const HUB_POLL_UNREAD_COUNTS = {
  notifications_unread_total: 1,
  announcements_unread: 0,
  announcements_ack_pending: 0,
  tasks_open_total: 1,
  tasks_open: 1,
  tasks_new: 1,
  tasks_assignee_open: 1,
  tasks_created_open: 0,
  tasks_controller_open: 0,
  tasks_review_required: 0,
  tasks_overdue: 0,
  tasks_with_unread_comments: 0,
};

const HUB_POLL_NEW_ITEM = {
  id: 'hub-1',
  title: 'Новая задача',
  body: 'Добавление данных',
  entity_type: 'task',
  entity_id: 'task-1',
  created_at: '2026-03-21T10:00:02Z',
  unread: 1,
};

const HUB_POLL_LEGACY_ITEM = {
  id: 'hub-read-legacy',
  title: 'Read legacy item',
  body: 'Should not stay in bell inbox',
  entity_type: 'task',
  entity_id: 'task-read',
  created_at: '2026-03-21T09:55:00Z',
  unread: 0,
};

function installHubPollSequenceMock() {
  let pollCalls = 0;

  mockApiGet.mockImplementation(async (url, options = {}) => {
    const params = options?.params || {};
    if (url === '/database/list') {
      return { data: [{ id: 'default', name: 'Основная БД' }] };
    }
    if (url === '/database/current') {
      return { data: { id: 'default', name: 'Основная БД', locked: false } };
    }
    if (url === '/hub/notifications/unread-counts') {
      return {
        data: {
          ...HUB_POLL_UNREAD_COUNTS,
          notifications_unread_total: 0,
        },
      };
    }
    if (url === '/hub/notifications/poll') {
      if (params.unread_only) {
        return {
          data: {
            items: [HUB_POLL_NEW_ITEM],
            unread_counts: HUB_POLL_UNREAD_COUNTS,
          },
        };
      }
      pollCalls += 1;
      return {
        data: {
          items: pollCalls >= 2 ? [HUB_POLL_NEW_ITEM] : [HUB_POLL_LEGACY_ITEM],
          unread_counts: HUB_POLL_UNREAD_COUNTS,
        },
      };
    }
    return { data: {} };
  });
}

async function advanceHubPollInterval() {
  await act(async () => {
    vi.advanceTimersByTime(20_000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function installMatchMedia({ mobile = false, tablet = false, windowControlsOverlay = false } = {}) {
  const previousMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query) => ({
    matches: Boolean(
      (mobile && query.includes('max-width:599.95px'))
      || ((mobile || tablet) && query.includes('max-width:899.95px'))
      || (windowControlsOverlay && query.includes('display-mode: window-controls-overlay')),
    ),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
  return () => {
    window.matchMedia = previousMatchMedia;
  };
}

function mockElementHeightsByTestId(heightsByTestId) {
  const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function getBoundingClientRectMock() {
    const testId = this.getAttribute?.('data-testid');
    const height = heightsByTestId[testId];
    if (height !== undefined) {
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: height,
        width: 0,
        height,
        toJSON: () => ({}),
      };
    }
    return originalGetBoundingClientRect.call(this);
  };
  return () => {
    Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  };
}

describe('MainLayout hub Windows notifications', () => {
  let visibilityState = 'visible';
  let notificationPermission = 'granted';
  let notificationInstances = [];

  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    window.sessionStorage.clear();
    delete window.__HUBIT_MOBILE_APP__;
    delete window.__HUBIT_MOBILE_OFFLINE_SESSION__;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.localStorage.setItem(WINDOWS_NOTIFICATIONS_ENABLED_KEY, '1');
    window.localStorage.setItem(WINDOWS_NOTIFICATIONS_EXPLICITLY_SET_KEY, '1');
    visibilityState = 'hidden';
    notificationPermission = 'granted';
    notificationInstances = [];
    mockHasPermission.mockReset();
    mockHasPermission.mockImplementation(() => true);
    mockNavigate.mockReset();
    mockPrefetchRouteByPath.mockReset();
    mockPrefetchRouteByPath.mockResolvedValue(undefined);
    mockNotifyInfo.mockReset();
    mockNotifyWarning.mockReset();
    mockNotifyApiError.mockReset();
    mockToastHistory.length = 0;
    mockClearToastHistory.mockReset();
    mockMarkHubNotificationsSeen.mockReset();
    mockApiGet.mockReset();
    mockApiPost.mockReset();
    mockChatFeature.CHAT_WS_ENABLED = true;
    mockGetChatUnreadSummary.mockReset();
    mockGetUnreadCount.mockReset();
    mockGetNotificationFeed.mockReset();
    mockGetMessages.mockReset();
    mockMarkMailAsRead.mockReset();
    mockMarkAllMailRead.mockReset();
    mockGetNotificationPreferences.mockReset();
    mockCreateChatSystemNotification.mockReset();
    mockGetChatNotificationState.mockReset();
    mockClaimChatMessageNotification.mockReset();
    mockShouldSkipChatPushForegroundNotification.mockReset();
    mockNotificationSurfaceVisible.mockReset();
    mockNotificationSurfaceVisible.mockImplementation(() => visibilityState === 'visible');
    mockIsChatConversationMuted.mockReset();
    mockIsChatConversationMuted.mockReturnValue(false);
    mockPlayChatMessageSound.mockReset();
    mockSyncChatPushSubscription.mockReset();
    mockChatSocketRetain.mockClear();
    mockChatSocketSubscribeInbox.mockClear();
    mockChatSocketUnsubscribeInbox.mockClear();
    mockHubRealtimeRelease.mockReset();
    mockHubRealtimeRetain.mockReset();
    mockHubRealtimeRetain.mockReturnValue(mockHubRealtimeRelease);
    mockHubRealtimeIsStable.mockReset();
    mockHubRealtimeIsStable.mockReturnValue(false);
    mockApiPost.mockResolvedValue({ data: { ok: true } });
    mockGetChatUnreadSummary.mockResolvedValue({ messages_unread_total: 2, conversations_unread: 1 });
    mockGetMessages.mockResolvedValue({
      items: [
        {
          id: 'mail-1',
          subject: 'Unread mail subject',
          sender: 'Boss',
          body_preview: 'Please check',
          received_at: '2026-03-21T11:05:00Z',
          is_read: false,
        },
      ],
    });
    mockMarkMailAsRead.mockResolvedValue({ ok: true });
    mockMarkAllMailRead.mockResolvedValue({ ok: true, count: 1 });
    mockGetNotificationPreferences.mockResolvedValue({
      channels: {
        mail: true,
        tasks: true,
        announcements: true,
        chat: true,
      },
    });
    mockGetChatNotificationState.mockReturnValue({
      enabled: true,
      permission: 'granted',
      pushSubscribed: false,
      socketStatus: 'unknown',
    });
    mockClaimChatMessageNotification.mockImplementation((messageId) => Boolean(String(messageId || '').trim()));
    mockShouldSkipChatPushForegroundNotification.mockReturnValue(false);
    window.focus = vi.fn();
    mockLocation.pathname = '/dashboard';
    mockLocation.search = '';

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    });

    window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    window.Audio = vi.fn().mockImplementation(() => ({
      play: vi.fn().mockResolvedValue(undefined),
    }));

    class MockNotification {
      constructor(title, options) {
        this.title = title;
        this.options = options;
        this.onclick = null;
        this.close = vi.fn();
        notificationInstances.push(this);
      }
    }

    Object.defineProperty(MockNotification, 'permission', {
      configurable: true,
      get: () => notificationPermission,
    });

    MockNotification.requestPermission = vi.fn(async () => notificationPermission);
    window.Notification = MockNotification;

    mockGetUnreadCount.mockResolvedValue({ unread_count: 0 });
    mockGetNotificationFeed.mockResolvedValue({
      items: [
        {
          id: 'mail-1',
          subject: 'Unread mail subject',
          sender: 'boss@example.com',
          body_preview: 'Please check',
          received_at: '2026-03-21T11:05:00Z',
          is_read: false,
        },
      ],
      total_unread: 1,
    });
    mockApiGet.mockImplementation(async (url, options = {}) => {
      const params = options?.params || {};
      if (url === '/database/list') {
        return { data: [{ id: 'default', name: 'Основная БД' }] };
      }
      if (url === '/database/current') {
        return { data: { id: 'default', name: 'Основная БД', locked: false } };
      }
      if (url === '/hub/notifications/unread-counts') {
        return {
          data: {
            notifications_unread_total: 0,
            announcements_unread: 0,
            announcements_ack_pending: 0,
            tasks_open_total: 0,
            tasks_open: 0,
            tasks_new: 0,
            tasks_assignee_open: 0,
            tasks_created_open: 0,
            tasks_controller_open: 0,
            tasks_review_required: 0,
            tasks_overdue: 0,
            tasks_with_unread_comments: 0,
          },
        };
      }
      if (url === '/hub/notifications/poll') {
        if (params.unread_only) {
          return {
            data: {
              items: [
                {
                  id: 'hub-unread-1',
                  title: 'Unread hub item',
                  body: 'Still needs attention',
                  entity_type: 'task',
                  entity_id: 'task-2',
                  created_at: '2026-03-21T10:10:00Z',
                  unread: 1,
                },
              ],
              unread_counts: {
                notifications_unread_total: 1,
                announcements_unread: 0,
                announcements_ack_pending: 0,
                tasks_open_total: 1,
                tasks_open: 1,
                tasks_new: 1,
                tasks_assignee_open: 1,
                tasks_created_open: 0,
                tasks_controller_open: 0,
                tasks_review_required: 0,
                tasks_overdue: 0,
                tasks_with_unread_comments: 0,
              },
            },
          };
        }
        if (params.since) {
          return {
            data: {
              items: [
                {
                  id: 'hub-1',
                  title: 'Новая задача',
                  body: 'Добавление данных',
                  entity_type: 'task',
                  entity_id: 'task-1',
                  created_at: '2026-03-21T10:00:02Z',
                  unread: 1,
                },
              ],
              unread_counts: {
                notifications_unread_total: 1,
                announcements_unread: 0,
                announcements_ack_pending: 0,
                tasks_open_total: 1,
                tasks_open: 1,
                tasks_new: 1,
                tasks_assignee_open: 1,
                tasks_created_open: 0,
                tasks_controller_open: 0,
                tasks_review_required: 0,
                tasks_overdue: 0,
                tasks_with_unread_comments: 0,
              },
            },
          };
        }
        return {
          data: {
            items: [
              {
                id: 'hub-read-legacy',
                title: 'Read legacy item',
                body: 'Should not stay in bell inbox',
                entity_type: 'task',
                entity_id: 'task-read',
                created_at: '2026-03-21T09:55:00Z',
                unread: 0,
              },
            ],
            unread_counts: {
              notifications_unread_total: 1,
              announcements_unread: 0,
              announcements_ack_pending: 0,
              tasks_open_total: 1,
              tasks_open: 1,
              tasks_new: 1,
              tasks_assignee_open: 1,
              tasks_created_open: 0,
              tasks_controller_open: 0,
              tasks_review_required: 0,
              tasks_overdue: 0,
              tasks_with_unread_comments: 0,
            },
          },
        };
      }
      return { data: {} };
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    vi.useRealTimers();
  });

  it('joins a pending mount poll on connect and refreshes the open bell only once on reconnect', async () => {
    visibilityState = 'visible';
    const first = Promise.withResolvers();
    const get = mockApiGet.getMockImplementation();
    let polls = 0;
    mockApiGet.mockImplementation((url, options) => {
      if (url === '/hub/notifications/poll' && !options?.params?.unread_only && ++polls === 1) return first.promise;
      return get(url, options);
    });
    render(<MainLayout><div>Inbox</div></MainLayout>);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-connected'));
      vi.advanceTimersByTime(0);
      first.resolve({ data: { items: [], unread_counts: { notifications_unread_total: 4 } } });
    });
    expect(polls).toBe(1);
    expect(screen.getByLabelText('Открыть уведомления')).toHaveTextContent('4');
    await act(async () => { fireEvent.click(screen.getByLabelText('Открыть уведомления')); });
    mockGetNotificationFeed.mockClear();
    const before = Date.now();
    vi.setSystemTime(before + 120_000);
    try {
      await act(async () => {
        window.dispatchEvent(new CustomEvent('hub-realtime-connected'));
        vi.advanceTimersByTime(0);
      });
      expect(polls).toBe(2);
      expect(mockGetNotificationFeed).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Unread mail subject')).toBeVisible();
    } finally {
      vi.setSystemTime(before);
    }
  });

  it('updates HTTP chat once per return even when HUB is offline or waiting to retry', async () => {
    mockChatFeature.CHAT_WS_ENABLED = false;
    visibilityState = 'visible';
    const get = mockApiGet.getMockImplementation();
    let polls = 0;
    mockApiGet.mockImplementation((url, options) => {
      if (url === '/hub/notifications/poll' && ++polls === 2) {
        return Promise.reject({ response: { status: 503 } });
      }
      return get(url, options);
    });
    const chat = () => screen.getByTestId('main-layout-sidebar-chat').querySelector('.MuiBadge-badge');
    render(<MainLayout><div>Inbox</div></MainLayout>);
    await act(async () => {});
    expect(chat()).toHaveTextContent('2');
    for (const count of [3, 4]) {
      mockGetChatUnreadSummary.mockResolvedValueOnce({ messages_unread_total: count, conversations_unread: 1 });
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(chat()).toHaveTextContent(String(count));
    }
    expect(polls).toBe(2);
    expect(mockGetChatUnreadSummary).toHaveBeenCalledTimes(3);
  });

  it('keeps the active chat counter when mail access changes', async () => {
    const view = render(<MainLayout><div>Inbox</div></MainLayout>);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', {
        detail: { messages_unread_total: 8, conversations_unread: 2 },
      }));
    });
    const chat = () => screen.getByTestId('main-layout-sidebar-chat').querySelector('.MuiBadge-badge');
    expect(chat()).toHaveTextContent('8');
    mockHasPermission.mockImplementation(permission => permission !== 'mail.access');
    await act(async () => { view.rerender(<MainLayout><div>Updated</div></MainLayout>); });
    expect(screen.queryByTestId('main-layout-sidebar-mail')).toBeNull();
    expect(chat()).toHaveTextContent('8');
  });

  it('replays a burst of notification changes once after a slow poll', async () => {
    visibilityState = 'visible';
    const first = Promise.withResolvers();
    const get = mockApiGet.getMockImplementation();
    let polls = 0;
    mockApiGet.mockImplementation((url, options) => {
      if (url !== '/hub/notifications/poll') return get(url, options);
      polls += 1;
      return polls === 1 ? first.promise : Promise.resolve({
        data: { items: [], unread_counts: { notifications_unread_total: 6 } },
      });
    });
    render(<MainLayout><div>Tasks</div></MainLayout>);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-notification-created'));
      vi.advanceTimersByTime(0);
      window.dispatchEvent(new CustomEvent('hub-refresh-notifications'));
      window.dispatchEvent(new CustomEvent('hub-refresh-notifications'));
    });
    expect(polls).toBe(1);
    await act(async () => {
      first.resolve({ data: { items: [], unread_counts: { notifications_unread_total: 2 } } });
    });
    expect(screen.getByLabelText('Открыть уведомления')).toHaveTextContent('6');
    expect(polls).toBe(2);
  });

  it('keeps chat events and optimistic mail reads while other counters are still loading', async () => {
    visibilityState = 'visible';
    const mail = Promise.withResolvers();
    mockGetUnreadCount.mockReturnValueOnce(mail.promise);
    render(<MainLayout><div>Inbox</div></MainLayout>);
    await act(async () => {});
    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', {
        detail: { messages_unread_total: 8, conversations_unread: 2 },
      }));
      mail.resolve({ unread_count: 5 });
    });
    const badge = id => screen.getByTestId('main-layout-sidebar-' + id).querySelector('.MuiBadge-badge');
    expect(badge('chat')).toHaveTextContent('8');
    expect(badge('mail')).toHaveTextContent('5');
    const feed = Promise.withResolvers();
    mockGetNotificationFeed.mockReturnValueOnce(feed.promise);
    mockGetUnreadCount.mockResolvedValueOnce({ unread_count: 6 });
    await act(async () => { window.dispatchEvent(new CustomEvent('mail-list-refreshed')); });
    expect(badge('mail')).toHaveTextContent('6');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('mail-read', { detail: { phase: 'optimistic', unreadDelta: -1 } }));
      feed.resolve({ items: [] });
    });
    expect(badge('mail')).toHaveTextContent('5');
    expect(badge('chat')).toHaveTextContent('8');
  });

  it('keeps the previous mail count through an outage without replaying mail on recovery', async () => {
    visibilityState = 'visible';
    mockGetUnreadCount.mockResolvedValue({ unread_count: 5 });
    render(<MainLayout><div>Inbox</div></MainLayout>);
    await act(async () => {});
    const bell = screen.getByLabelText('Открыть уведомления');
    expect(bell).toHaveTextContent('6');
    mockGetUnreadCount.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { window.dispatchEvent(new CustomEvent('mail-list-refreshed')); });
    expect(bell).toHaveTextContent('6');
    await act(async () => { window.dispatchEvent(new CustomEvent('mail-list-refreshed')); });
    expect(bell).toHaveTextContent('6');
    expect(mockGetNotificationFeed).not.toHaveBeenCalled();
  });

  it('does not announce stale mail when a newer refresh is queued and then fails', async () => {
    visibilityState = 'visible';
    const pending = Promise.withResolvers();
    mockGetUnreadCount.mockResolvedValueOnce({ unread_count: 2 })
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('offline'));
    render(<MainLayout><div>Inbox</div></MainLayout>);
    await act(async () => {});
    const bell = screen.getByLabelText('Открыть уведомления');
    expect(bell).toHaveTextContent('3');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('mail-list-refreshed'));
      window.dispatchEvent(new CustomEvent('mail-list-refreshed'));
      pending.resolve({ unread_count: 5 });
    });
    expect(mockGetUnreadCount).toHaveBeenCalledTimes(3);
    expect(mockGetNotificationFeed).not.toHaveBeenCalled();
    expect(bell).toHaveTextContent('3');
  });

  it('refreshes mail once after changes arrive during the initial request without polling HUB again', async () => {
    visibilityState = 'visible';
    const first = Promise.withResolvers();
    mockGetUnreadCount.mockReturnValueOnce(first.promise).mockResolvedValue({ unread_count: 3 });
    render(<MainLayout><div>Inbox</div></MainLayout>);
    await act(async () => {});
    expect(screen.getByLabelText('Открыть уведомления')).toHaveTextContent('1');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('mail-list-refreshed'));
      window.dispatchEvent(new CustomEvent('mail-list-refreshed'));
    });
    expect(mockGetUnreadCount).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve({ unread_count: 4 }); });
    expect(screen.getByLabelText('Открыть уведомления')).toHaveTextContent('4');
    expect(mockGetUnreadCount).toHaveBeenCalledTimes(2);
    expect(mockGetUnreadCount).toHaveBeenLastCalledWith({ force: true });
    expect(mockApiGet.mock.calls.filter(([url]) => url.includes('/hub/notifications/'))).toHaveLength(1);
  });

  it('uses HUB realtime events to trigger the existing notification reconciliation', async () => {
    const view = render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const pollCallsBeforeEvent = mockApiGet.mock.calls.filter(
      ([url]) => url === '/hub/notifications/poll',
    ).length;

    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-notification-created'));
      vi.advanceTimersByTime(0);
      await Promise.resolve();
      await Promise.resolve();
    });

    const pollCallsAfterEvent = mockApiGet.mock.calls.filter(
      ([url]) => url === '/hub/notifications/poll',
    ).length;
    expect(mockHubRealtimeRetain).toHaveBeenCalledTimes(1);
    expect(pollCallsAfterEvent).toBeGreaterThan(pollCallsBeforeEvent);

    view.unmount();
    expect(mockHubRealtimeRelease).toHaveBeenCalledTimes(1);
  });

  it('relaxes periodic polling only after realtime becomes stable and restores it on disconnect', async () => {
    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const countPollCalls = () => mockApiGet.mock.calls.filter(
      ([url, options]) => url === '/hub/notifications/poll' && !options?.params?.unread_only,
    ).length;
    const initialPollCalls = countPollCalls();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-stable'));
      await vi.advanceTimersByTimeAsync(100_000);
      await Promise.resolve();
    });

    expect(countPollCalls()).toBe(initialPollCalls);

    await advanceHubPollInterval();
    expect(countPollCalls()).toBe(initialPollCalls + 1);

    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-status', {
        detail: { status: 'disconnected' },
      }));
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(countPollCalls()).toBe(initialPollCalls + 2);

    await advanceHubPollInterval();
    expect(countPollCalls()).toBe(initialPollCalls + 3);
  });

  it('keeps realtime for mail-only users and reconciles mail after an event', async () => {
    mockHasPermission.mockImplementation((permission) => permission === 'mail.access');
    const mailNeedsRefresh = vi.fn();
    window.addEventListener('mail-needs-refresh', mailNeedsRefresh);

    const view = render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    mockGetUnreadCount.mockClear();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-mail-changed'));
      vi.advanceTimersByTime(0);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockHubRealtimeRetain).toHaveBeenCalledTimes(1);
    expect(mockGetUnreadCount).toHaveBeenCalled();
    expect(mailNeedsRefresh).toHaveBeenCalledTimes(1);

    view.unmount();
    window.removeEventListener('mail-needs-refresh', mailNeedsRefresh);
  });

  it('consumes the notifications tray route exactly once and preserves unrelated query state', async () => {
    mockLocation.search = '?desktop_action=notifications&view=compact';

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(mockNavigate).toHaveBeenCalledWith({
      pathname: '/dashboard',
      search: '?view=compact',
    }, { replace: true });
  });

  it('opens the permission-aware command palette with Ctrl+K and navigates by keyboard', async () => {
    render(
      <MainLayout>
        <div>Content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    });
    const input = screen.getByRole('combobox', { name: 'Команда или раздел' });
    await act(async () => {
      fireEvent.change(input, { target: { value: 'Задачи' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await Promise.resolve();
    });

    expect(mockNavigate).toHaveBeenCalledWith('/tasks');
  });

  it('keeps polling in a hidden tab and opens a deep-linked system notification for new hub items', async () => {
    installHubPollSequenceMock();

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockApiGet).toHaveBeenCalledWith('/hub/notifications/poll', {
      params: {
        since: undefined,
        limit: 20,
      },
    });

    await advanceHubPollInterval();

    expect(notificationInstances).toHaveLength(1);
    expect(mockMarkHubNotificationsSeen).toHaveBeenCalledWith(['hub-1']);

    notificationInstances[0].onclick?.();
    expect(window.focus).toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/tasks?task=task-1');
  }, 10000);

  it('plays the chat message sound for new hub system notifications when chat_sound is on (R16)', async () => {
    installHubPollSequenceMock();

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await advanceHubPollInterval();

    expect(notificationInstances).toHaveLength(1);
    expect(mockPlayChatMessageSound).toHaveBeenCalledTimes(1);
  }, 10000);

  it('stays silent for new hub system notifications when chat_sound is off (R16)', async () => {
    mockGetNotificationPreferences.mockResolvedValue({
      channels: {
        mail: true,
        tasks: true,
        announcements: true,
        chat: true,
        chat_sound: false,
      },
    });
    installHubPollSequenceMock();

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await advanceHubPollInterval();

    expect(notificationInstances).toHaveLength(1);
    expect(mockPlayChatMessageSound).not.toHaveBeenCalled();
  }, 10000);

  it('does not poll hub notifications for mail-only users without dashboard access', async () => {
    mockHasPermission.mockImplementation((permission) => permission === 'mail.access');

    const view = render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(20_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    const requestedUrls = mockApiGet.mock.calls.map(([url]) => url);
    expect(requestedUrls).not.toContain('/hub/notifications/unread-counts');
    expect(requestedUrls).not.toContain('/hub/notifications/poll');
    expect(mockGetChatUnreadSummary).not.toHaveBeenCalled();
    expect(mockGetUnreadCount).toHaveBeenCalled();
  });

  it('hides page title and database selector from the main header on dashboard-like pages', async () => {
    const { container } = render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const appBar = container.querySelector('.MuiAppBar-root');
    expect(appBar).toBeTruthy();
    expect(within(appBar).queryByText('ITINVENT')).toBeNull();
    expect(within(appBar).queryByText('Центр управления')).toBeNull();
    expect(within(appBar).queryByText('Рабочая область')).toBeNull();
    expect(within(appBar).queryByText('Основная БД')).toBeNull();
    expect(within(appBar).queryByRole('combobox')).toBeNull();
  });

  it('keeps page title block without database selector on other pages', async () => {
    mockLocation.pathname = '/database';

    const { container } = render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const appBar = container.querySelector('.MuiAppBar-root');
    expect(appBar).toBeTruthy();
    expect(within(appBar).queryByText('HUB-IT')).toBeNull();
    expect(within(appBar).queryByText('Инвентарь')).not.toBeNull();
    expect(within(appBar).queryByRole('combobox')).toBeNull();
  });

  it('keeps polling task notifications for users with tasks access but without dashboard access', async () => {
    mockHasPermission.mockImplementation((permission) => permission === 'tasks.read');
    installHubPollSequenceMock();

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await advanceHubPollInterval();

    const requestedUrls = mockApiGet.mock.calls.map(([url]) => url);
    expect(requestedUrls).toContain('/hub/notifications/poll');
    expect(notificationInstances).toHaveLength(1);
  });

  it('does not refetch mail unread count on the visible mail route during hub poll bursts after the initial sync', async () => {
    visibilityState = 'visible';
    mockLocation.pathname = '/mail';

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockGetUnreadCount).toHaveBeenCalledTimes(1);

    mockGetUnreadCount.mockClear();

    // Stay strictly inside MAIL_UNREAD_REFRESH_TTL_MS (20s) — avoid the exact TTL boundary.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockApiGet).toHaveBeenCalledWith('/hub/notifications/poll', expect.any(Object));
    expect(mockGetUnreadCount).not.toHaveBeenCalled();
  });

  it('shows a chat system notification outside the active visible conversation and suppresses it inside the open chat', async () => {
    const view = render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const incomingDetail = {
      conversation_id: 'conv-2',
      payload: {
        id: 'msg-1',
        conversation_id: 'conv-2',
        body: 'Новое сообщение',
        sender: { full_name: 'Second Person' },
        is_own: false,
      },
    };

    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', { detail: incomingDetail }));
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(mockCreateChatSystemNotification).toHaveBeenCalledTimes(1);
    expect(mockCreateChatSystemNotification).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'msg-1',
      conversationId: 'conv-2',
      title: 'Second Person',
      body: 'Новое сообщение',
    }));

    const foregroundCall = mockCreateChatSystemNotification.mock.calls[0][0];
    foregroundCall.onNavigate('/chat?conversation=conv-2');
    expect(mockNavigate).toHaveBeenCalledWith('/chat?conversation=conv-2');

    mockNotifyInfo.mockClear();
    mockCreateChatSystemNotification.mockClear();
    view.unmount();
    visibilityState = 'visible';
    mockLocation.pathname = '/chat';
    mockLocation.search = '?conversation=conv-2';
    const activeConversationDetail = {
      ...incomingDetail,
      payload: {
        ...incomingDetail.payload,
        id: 'msg-2',
      },
    };

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', { detail: activeConversationDetail }));
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(mockCreateChatSystemNotification).not.toHaveBeenCalled();
  });

  it('routes task-chat notifications to the task discussion and suppresses the active embedded thread', async () => {
    const view = render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', {
        detail: {
          conversation_id: 'conv-task-1',
          payload: {
            id: 'msg-task-1',
            conversation_id: 'conv-task-1',
            conversation_kind: 'task',
            task_id: 'task-1',
            body: 'Сообщение по задаче',
            sender: { full_name: 'Коллега' },
            is_own: false,
          },
        },
      }));
      await Promise.resolve();
    });

    expect(mockCreateChatSystemNotification).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'msg-task-1',
      conversationId: 'conv-task-1',
      conversationKind: 'task',
      taskId: 'task-1',
    }));
    mockCreateChatSystemNotification.mock.calls[0][0].onNavigate(
      '/tasks?task=task-1&task_detail_view=discussion&message=msg-task-1',
    );
    expect(mockNavigate).toHaveBeenCalledWith(
      '/tasks?task=task-1&task_detail_view=discussion&message=msg-task-1',
    );

    view.unmount();
    mockCreateChatSystemNotification.mockClear();
    visibilityState = 'visible';
    mockLocation.pathname = '/tasks';
    mockLocation.search = '?task=task-1&task_detail_view=discussion';

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      window.dispatchEvent(new CustomEvent('chat-active-conversation-changed', {
        detail: { conversationId: 'conv-task-1' },
      }));
      await Promise.resolve();
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', {
        detail: {
          conversation_id: 'conv-task-1',
          payload: {
            id: 'msg-task-2',
            conversation_id: 'conv-task-1',
            conversation_kind: 'task',
            task_id: 'task-1',
            body: 'Уже открытое сообщение',
            sender: { full_name: 'Коллега' },
            is_own: false,
          },
        },
      }));
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(mockCreateChatSystemNotification).not.toHaveBeenCalled();
  });

  it('silences only the visible web assistant conversation, never a stale URL or background chat', async () => {
    visibilityState = 'visible';
    mockLocation.pathname = '/ai-agent';
    mockLocation.search = '?conversation=stale';
    render(<MainLayout><div>Web assistant</div></MainLayout>);
    const activate = (conversationId) => act(async () => {
      window.dispatchEvent(new CustomEvent('chat-active-conversation-changed', { detail: { conversationId } }));
    });
    const answer = (conversationId, id) => act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', { detail: {
        conversation_id: conversationId, payload: { id, body: 'Ответ', conversation_kind: 'ai' },
      } }));
    });
    const push = (conversationId, id) => act(async () => {
      window.dispatchEvent(new CustomEvent('itinvent:push-foreground-notification', { detail: {
        channel: 'chat', data: { conversation_id: conversationId, message_id: id, conversation_kind: 'ai' },
      } }));
    });
    await activate('current');
    await answer('current', 'm1');
    await push('current', 'm2');
    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(mockPlayChatMessageSound).not.toHaveBeenCalled();
    expect(mockCreateChatSystemNotification).not.toHaveBeenCalled();
    await answer('other', 'm3');
    await push('other', 'm4');
    expect(mockNotifyInfo).toHaveBeenCalledTimes(2);
    expect(mockPlayChatMessageSound).toHaveBeenCalledTimes(1);
    visibilityState = 'hidden';
    await answer('current', 'm5');
    expect(mockCreateChatSystemNotification).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm5' }));
    visibilityState = 'visible';
    await activate('');
    await answer('stale', 'm6');
    expect(mockNotifyInfo).toHaveBeenCalledTimes(3);
  });

  it('suppresses browser and HUB Desktop notifications for a disabled chat category', async () => {
    visibilityState = 'visible';
    mockGetNotificationPreferences.mockResolvedValue({
      channels: {
        mail: true,
        tasks: true,
        task_email: true,
        announcements: true,
        chat: true,
        chat_direct: true,
        chat_group: false,
        chat_task: true,
      },
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', {
        detail: {
          conversation_id: 'conv-muted-group',
          payload: {
            id: 'msg-muted-group',
            conversation_id: 'conv-muted-group',
            conversation_kind: 'group',
            body: 'Silent group message',
            sender: { full_name: 'Colleague' },
            is_own: false,
          },
        },
      }));
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(mockCreateChatSystemNotification).not.toHaveBeenCalled();
  });

  it('suppresses notifications for a muted conversation except when the current user is mentioned', async () => {
    mockIsChatConversationMuted.mockImplementation((conversationId) => conversationId === 'conv-muted');

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', {
        detail: {
          conversation_id: 'conv-muted',
          payload: {
            id: 'msg-muted-ordinary',
            conversation_id: 'conv-muted',
            conversation_kind: 'group',
            body: 'Ordinary message',
            sender: { full_name: 'Colleague' },
            mentioned_user_ids: [],
            is_own: false,
          },
        },
      }));
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(mockCreateChatSystemNotification).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', {
        detail: {
          conversation_id: 'conv-muted',
          payload: {
            id: 'msg-muted-mention',
            conversation_id: 'conv-muted',
            conversation_kind: 'group',
            body: '@admin please check',
            sender: { full_name: 'Colleague' },
            mentioned_user_ids: [1],
            is_own: false,
          },
        },
      }));
      await Promise.resolve();
    });

    expect(mockCreateChatSystemNotification).toHaveBeenCalledTimes(1);
    expect(mockCreateChatSystemNotification).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'msg-muted-mention',
      conversationId: 'conv-muted',
    }));
  });

  it('shows a desktop chat notification when the host window is minimized but WebView reports visible', async () => {
    visibilityState = 'visible';
    mockNotificationSurfaceVisible.mockReturnValue(false);

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', {
        detail: {
          conversation_id: 'conv-minimized',
          payload: {
            id: 'msg-minimized',
            conversation_id: 'conv-minimized',
            body: 'Message while minimized',
            sender: { full_name: 'Colleague' },
            is_own: false,
          },
        },
      }));
      await Promise.resolve();
    });

    expect(document.visibilityState).toBe('visible');
    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(mockCreateChatSystemNotification).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'msg-minimized',
      conversationId: 'conv-minimized',
    }));
  });

  it('does not create a local chat notification when push can deliver it externally', async () => {
    visibilityState = 'hidden';
    mockGetChatNotificationState.mockReturnValue({
      enabled: true,
      permission: 'granted',
      pushSubscribed: true,
      backgroundCapable: true,
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-message-created', {
        detail: {
          conversation_id: 'conv-2',
          payload: {
            id: 'msg-push-only',
            conversation_id: 'conv-2',
            body: 'Push only',
            sender: { full_name: 'Sender' },
            is_own: false,
          },
        },
      }));
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(mockCreateChatSystemNotification).not.toHaveBeenCalled();
  });

  it('shows unread-only bell inbox items and includes unread mail entries', async () => {
    const view = render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByLabelText('Открыть уведомления'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('Unread hub item')).toBeTruthy();
    expect(screen.getByText('Unread mail subject')).toBeTruthy();
    expect(screen.queryByText('Read legacy item')).toBeNull();

    // The closed drawer has no DOM, but eagerly building its cards still formats
    // every date on each shell update. Check that work between two real opens.
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Уведомления' }), { key: 'Escape' });
    expect(screen.getByText('Unread mail subject')).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(screen.queryByText('Unread mail subject')).toBeNull();

    const format = vi.spyOn(Date.prototype, 'toLocaleTimeString');
    try {
      view.rerender(<MainLayout><div>Updated page</div></MainLayout>);
      expect(screen.getByText('Updated page')).toBeInTheDocument();
      expect(format).not.toHaveBeenCalled();
      mockGetNotificationFeed.mockResolvedValueOnce({
        items: [{ id: 'mail-2', received_at: '2026-03-21T11:20:00Z', subject: 'Latest mail' }],
      });
      await act(async () => { fireEvent.click(screen.getByLabelText('Открыть уведомления')); });
      expect(screen.getByText('Latest mail')).toBeInTheDocument();
      expect(screen.queryByText('Unread mail subject')).toBeNull();
      expect(format).toHaveBeenCalled();
    } finally {
      format.mockRestore();
    }
  });

  it('does not show toast history in the notification center or badge', async () => {
    mockToastHistory.push(
      {
        id: 'toast-chat-1',
        severity: 'info',
        source: 'chat',
        title: 'Stored chat toast',
        message: 'Read chat toast should stay out',
        lastSeenAt: '2026-03-21T12:00:00Z',
      },
      {
        id: 'toast-mail-1',
        severity: 'info',
        source: 'mail',
        title: 'Stored mail toast',
        message: 'Read mail toast should stay out',
        lastSeenAt: '2026-03-21T12:01:00Z',
      },
    );
    mockGetNotificationFeed.mockResolvedValue({ items: [], total_unread: 0 });
    mockGetUnreadCount.mockResolvedValue({ unread_count: 0 });
    mockApiGet.mockImplementation(async (url, options = {}) => {
      const params = options?.params || {};
      if (url === '/database/list') {
        return { data: [{ id: 'default', name: 'РћСЃРЅРѕРІРЅР°СЏ Р‘Р”' }] };
      }
      if (url === '/database/current') {
        return { data: { id: 'default', name: 'РћСЃРЅРѕРІРЅР°СЏ Р‘Р”', locked: false } };
      }
      if (url === '/hub/notifications/unread-counts') {
        return {
          data: {
            notifications_unread_total: 0,
            announcements_unread: 0,
            announcements_ack_pending: 0,
            tasks_open_total: 0,
            tasks_open: 0,
            tasks_new: 0,
            tasks_assignee_open: 0,
            tasks_created_open: 0,
            tasks_controller_open: 0,
            tasks_review_required: 0,
            tasks_overdue: 0,
            tasks_with_unread_comments: 0,
          },
        };
      }
      if (url === '/hub/notifications/poll' && params.unread_only) {
        return { data: { items: [], unread_counts: { notifications_unread_total: 0 } } };
      }
      if (url === '/hub/notifications/poll') {
        return { data: { items: [], unread_counts: { notifications_unread_total: 0 } } };
      }
      return { data: {} };
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText('2')).toBeNull();

    fireEvent.click(screen.getByLabelText('Открыть уведомления'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('Нет непрочитанных уведомлений')).toBeTruthy();
    expect(screen.queryByText('Stored chat toast')).toBeNull();
    expect(screen.queryByText('Stored mail toast')).toBeNull();
    expect(screen.queryByText('Read chat toast should stay out')).toBeNull();
    expect(screen.queryByText('Read mail toast should stay out')).toBeNull();
  });

  it('refreshes unread hub notifications from the chat route and hides read chat items', async () => {
    visibilityState = 'visible';
    mockLocation.pathname = '/chat';
    mockLocation.search = '?conversation=conv-1';
    mockGetNotificationFeed.mockResolvedValue({ items: [], total_unread: 0 });
    mockGetUnreadCount.mockResolvedValue({ unread_count: 0 });
    mockApiGet.mockImplementation(async (url, options = {}) => {
      const params = options?.params || {};
      if (url === '/database/list') {
        return { data: [{ id: 'default', name: 'РћСЃРЅРѕРІРЅР°СЏ Р‘Р”' }] };
      }
      if (url === '/database/current') {
        return { data: { id: 'default', name: 'РћСЃРЅРѕРІРЅР°СЏ Р‘Р”', locked: false } };
      }
      if (url === '/hub/notifications/unread-counts') {
        return {
          data: {
            notifications_unread_total: 1,
            announcements_unread: 0,
            announcements_ack_pending: 0,
            tasks_open_total: 0,
            tasks_open: 0,
            tasks_new: 0,
            tasks_assignee_open: 0,
            tasks_created_open: 0,
            tasks_controller_open: 0,
            tasks_review_required: 0,
            tasks_overdue: 0,
            tasks_with_unread_comments: 0,
          },
        };
      }
      if (url === '/hub/notifications/poll' && params.unread_only) {
        return {
          data: {
            items: [
              {
                id: 'chat-read-1',
                title: 'Already read chat item',
                body: 'Old chat body',
                entity_type: 'chat',
                entity_id: 'conv-1',
                event_type: 'chat.mention',
                created_at: '2026-03-21T10:00:00Z',
                unread: 0,
              },
              {
                id: 'chat-unread-1',
                title: 'Unread chat item',
                body: 'New chat body',
                entity_type: 'chat',
                entity_id: 'conv-2',
                event_type: 'chat.mention',
                created_at: '2026-03-21T10:01:00Z',
                unread: 1,
              },
              {
                id: 'chat-ordinary-legacy',
                title: 'Legacy ordinary chat',
                body: 'Should be hidden from bell',
                entity_type: 'chat',
                entity_id: 'conv-3',
                event_type: 'chat.message_received',
                created_at: '2026-03-21T10:02:00Z',
                unread: 1,
              },
            ],
            unread_counts: { notifications_unread_total: 1 },
            hub_chat_ordinary: {
              ordinary_write_enabled: true,
              ordinary_read_visible: false,
            },
          },
        };
      }
      if (url === '/hub/notifications/poll') {
        return { data: { items: [], unread_counts: { notifications_unread_total: 1 } } };
      }
      return { data: {} };
    });

    render(
      <MainLayout>
        <ChatSidebarDesktopHeader ui={{}} workspace="chats" />
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('main-layout-shell')).toHaveAttribute('data-app-bar-height', '0');
    fireEvent.click(screen.getByRole('button', { name: 'Уведомления' }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockApiGet).toHaveBeenCalledWith('/hub/notifications/poll', expect.objectContaining({
      params: expect.objectContaining({ unread_only: true }),
    }));
    expect(screen.getByText('Unread chat item')).toBeTruthy();
    expect(screen.queryByText('Already read chat item')).toBeNull();
    expect(screen.queryByText('Legacy ordinary chat')).toBeNull();
  });

  it('refreshes an open notification center when chat unread state changes', async () => {
    let hubUnreadItems = [
      {
        id: 'chat-unread-1',
        title: 'Chat item before read',
        body: 'Needs reading',
        entity_type: 'chat',
        entity_id: 'conv-1',
        event_type: 'chat.mention',
        created_at: '2026-03-21T10:00:00Z',
        unread: 1,
      },
    ];
    let hubUnreadTotal = 1;
    mockGetNotificationFeed.mockResolvedValue({ items: [], total_unread: 0 });
    mockGetUnreadCount.mockResolvedValue({ unread_count: 0 });
    mockApiGet.mockImplementation(async (url, options = {}) => {
      const params = options?.params || {};
      if (url === '/database/list') {
        return { data: [{ id: 'default', name: 'РћСЃРЅРѕРІРЅР°СЏ Р‘Р”' }] };
      }
      if (url === '/database/current') {
        return { data: { id: 'default', name: 'РћСЃРЅРѕРІРЅР°СЏ Р‘Р”', locked: false } };
      }
      if (url === '/hub/notifications/unread-counts') {
        return {
          data: {
            notifications_unread_total: hubUnreadTotal,
            announcements_unread: 0,
            announcements_ack_pending: 0,
            tasks_open_total: 0,
            tasks_open: 0,
            tasks_new: 0,
            tasks_assignee_open: 0,
            tasks_created_open: 0,
            tasks_controller_open: 0,
            tasks_review_required: 0,
            tasks_overdue: 0,
            tasks_with_unread_comments: 0,
          },
        };
      }
      if (url === '/hub/notifications/poll' && params.unread_only) {
        return { data: { items: hubUnreadItems, unread_counts: { notifications_unread_total: hubUnreadTotal } } };
      }
      if (url === '/hub/notifications/poll') {
        return { data: { items: [], unread_counts: { notifications_unread_total: hubUnreadTotal } } };
      }
      return { data: {} };
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByLabelText('Открыть уведомления'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('Chat item before read')).toBeTruthy();

    hubUnreadItems = [];
    hubUnreadTotal = 0;

    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-unread-needs-refresh'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText('Chat item before read')).toBeNull();
    expect(screen.getByText('Нет непрочитанных уведомлений')).toBeTruthy();
  });

  it('refreshes an open notification center when mail read state changes', async () => {
    let mailItems = [
      {
        id: 'mail-1',
        subject: 'Mail item before read',
        sender: 'boss@example.com',
        body_preview: 'Please check',
        received_at: '2026-03-21T11:05:00Z',
        is_read: false,
      },
    ];
    let mailUnreadCount = 1;
    mockGetUnreadCount.mockImplementation(async () => ({ unread_count: mailUnreadCount }));
    mockGetNotificationFeed.mockImplementation(async () => ({
      items: mailItems,
      total_unread: mailUnreadCount,
    }));
    mockApiGet.mockImplementation(async (url, options = {}) => {
      const params = options?.params || {};
      if (url === '/database/list') {
        return { data: [{ id: 'default', name: 'РћСЃРЅРѕРІРЅР°СЏ Р‘Р”' }] };
      }
      if (url === '/database/current') {
        return { data: { id: 'default', name: 'РћСЃРЅРѕРІРЅР°СЏ Р‘Р”', locked: false } };
      }
      if (url === '/hub/notifications/unread-counts') {
        return {
          data: {
            notifications_unread_total: 0,
            announcements_unread: 0,
            announcements_ack_pending: 0,
            tasks_open_total: 0,
            tasks_open: 0,
            tasks_new: 0,
            tasks_assignee_open: 0,
            tasks_created_open: 0,
            tasks_controller_open: 0,
            tasks_review_required: 0,
            tasks_overdue: 0,
            tasks_with_unread_comments: 0,
          },
        };
      }
      if (url === '/hub/notifications/poll' && params.unread_only) {
        return { data: { items: [], unread_counts: { notifications_unread_total: 0 } } };
      }
      if (url === '/hub/notifications/poll') {
        return { data: { items: [], unread_counts: { notifications_unread_total: 0 } } };
      }
      return { data: {} };
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByLabelText('Открыть уведомления'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('Mail item before read')).toBeTruthy();

    mailItems = [];
    mailUnreadCount = 0;

    await act(async () => {
      window.dispatchEvent(new CustomEvent('mail-read'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText('Mail item before read')).toBeNull();
    expect(screen.getByText('Нет непрочитанных уведомлений')).toBeTruthy();
  });

  it('applies an optimistic mail unread delta without rereading a stale snapshot', async () => {
    mockHasPermission.mockImplementation((permission) => permission === 'mail.access');
    mockGetUnreadCount.mockResolvedValue({
      unread_count: 1,
      state: 'ok',
      source: 'app_snapshot',
      as_of: '2026-07-15T05:00:00+00:00',
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const mailNavigation = screen.getByTestId('main-layout-sidebar-mail');
    expect(mailNavigation.querySelector('.MuiBadge-badge')?.textContent).toBe('1');
    const callsBeforeRead = mockGetUnreadCount.mock.calls.length;

    await act(async () => {
      window.dispatchEvent(new CustomEvent('mail-read', {
        detail: {
          phase: 'optimistic',
          mode: 'messages',
          targetId: 'mail-1',
          unreadDelta: -1,
          nextIsRead: true,
        },
      }));
      window.dispatchEvent(new CustomEvent('mail-read', {
        detail: {
          phase: 'confirmed',
          mode: 'messages',
          targetId: 'mail-1',
          unreadDelta: 0,
          nextIsRead: true,
        },
      }));
      await Promise.resolve();
    });

    expect(mailNavigation.querySelector('.MuiBadge-badge')).toBeNull();
    expect(mockGetUnreadCount).toHaveBeenCalledTimes(callsBeforeRead);
  });

  it('uses a single in-app mail toast when the app is visible', async () => {
    visibilityState = 'visible';
    mockHasPermission.mockImplementation((permission) => permission === 'mail.access');
    mockGetChatNotificationState.mockReturnValue({
      enabled: true,
      permission: 'granted',
      pushSubscribed: true,
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    mockGetUnreadCount.mockResolvedValue({ unread_count: 1 });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNotifyInfo).toHaveBeenCalledWith(
      'Unread mail subject',
      expect.objectContaining({
        title: 'boss@example.com',
        channel: 'mail',
        dedupeKey: 'mail:mail-1',
      }),
    );
    expect(notificationInstances).toHaveLength(0);
  });

  it('uses the first mail unread count as a baseline without replaying existing unread messages', async () => {
    visibilityState = 'visible';
    mockHasPermission.mockImplementation((permission) => permission === 'mail.access');
    mockGetUnreadCount.mockResolvedValue({ unread_count: 1 });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(notificationInstances).toHaveLength(0);
  });

  it('creates a local browser mail notification when the push subscription is not background-capable', async () => {
    visibilityState = 'hidden';
    mockHasPermission.mockImplementation((permission) => permission === 'mail.access');
    mockGetChatNotificationState.mockReturnValue({
      enabled: true,
      permission: 'granted',
      pushSubscribed: true,
      backgroundCapable: false,
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    mockGetUnreadCount.mockResolvedValue({ unread_count: 1 });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(notificationInstances).toHaveLength(1);
    expect(notificationInstances[0].title).toBe('boss@example.com');
  });

  it('does not create a local browser mail notification when background push can deliver it', async () => {
    visibilityState = 'hidden';
    mockHasPermission.mockImplementation((permission) => permission === 'mail.access');
    mockGetChatNotificationState.mockReturnValue({
      enabled: true,
      permission: 'granted',
      pushSubscribed: true,
      backgroundCapable: true,
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    mockGetUnreadCount.mockResolvedValue({ unread_count: 1 });

    await act(async () => {
      vi.advanceTimersByTime(20_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(notificationInstances).toHaveLength(0);
  });

  it('does not create a local browser mail notification when the mail channel is disabled', async () => {
    visibilityState = 'hidden';
    mockHasPermission.mockImplementation((permission) => permission === 'mail.access');
    mockGetNotificationPreferences.mockResolvedValue({
      channels: {
        mail: false,
        tasks: true,
        announcements: true,
        chat: true,
      },
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    mockGetUnreadCount.mockResolvedValue({ unread_count: 1 });

    await act(async () => {
      window.dispatchEvent(new Event('mail-list-refreshed'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNotifyInfo).not.toHaveBeenCalled();
    expect(notificationInstances).toHaveLength(0);
  });

  it('falls back to a single local browser mail notification without push subscription and dedupes repeated refreshes', async () => {
    visibilityState = 'hidden';
    mockHasPermission.mockImplementation((permission) => permission === 'mail.access');
    mockGetChatNotificationState.mockReturnValue({
      enabled: true,
      permission: 'granted',
      pushSubscribed: false,
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    mockGetUnreadCount.mockResolvedValue({ unread_count: 1 });

    await act(async () => {
      window.dispatchEvent(new Event('mail-list-refreshed'));
      window.dispatchEvent(new Event('mail-list-refreshed'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(notificationInstances).toHaveLength(1);
    expect(notificationInstances[0].title).toBe('boss@example.com');
    expect(notificationInstances[0].options.body).toBe('Unread mail subject');
  });

  it('shows a browser notification permission banner for users without permission and enables notifications on accept', async () => {
    window.localStorage.removeItem(WINDOWS_NOTIFICATIONS_ENABLED_KEY);
    window.localStorage.removeItem(WINDOWS_NOTIFICATIONS_EXPLICITLY_SET_KEY);
    window.localStorage.removeItem(WINDOWS_NOTIFICATIONS_PERMISSION_BANNER_DISMISSED_KEY);
    notificationPermission = 'default';
    window.Notification.requestPermission = vi.fn(async () => {
      notificationPermission = 'granted';
      return 'granted';
    });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('Разрешите уведомления браузера, чтобы получать новые задачи, сообщения и почту.')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByText('Включить'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(window.Notification.requestPermission).toHaveBeenCalled();
    expect(window.localStorage.getItem(WINDOWS_NOTIFICATIONS_ENABLED_KEY)).toBe('1');
    expect(window.localStorage.getItem(WINDOWS_NOTIFICATIONS_EXPLICITLY_SET_KEY)).toBe('1');
    expect(mockSyncChatPushSubscription).toHaveBeenCalled();
    expect(screen.queryByText('Разрешите уведомления браузера, чтобы получать новые задачи, сообщения и почту.')).toBeNull();
  });

  it('hides the browser notification permission banner when the user declines', async () => {
    window.localStorage.removeItem(WINDOWS_NOTIFICATIONS_ENABLED_KEY);
    window.localStorage.removeItem(WINDOWS_NOTIFICATIONS_EXPLICITLY_SET_KEY);
    window.localStorage.removeItem(WINDOWS_NOTIFICATIONS_PERMISSION_BANNER_DISMISSED_KEY);
    notificationPermission = 'default';

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('Разрешите уведомления браузера, чтобы получать новые задачи, сообщения и почту.')).toBeTruthy();

    fireEvent.click(screen.getByText('Не сейчас'));

    expect(window.localStorage.getItem(WINDOWS_NOTIFICATIONS_PERMISSION_BANNER_DISMISSED_KEY)).toBe('1');
    expect(screen.queryByText('Разрешите уведомления браузера, чтобы получать новые задачи, сообщения и почту.')).toBeNull();
  });

  it('shows the native offline snapshot time and cache-miss state without affecting the PWA', async () => {
    window.__HUBIT_MOBILE_APP__ = true;
    window.__HUBIT_MOBILE_OFFLINE_SESSION__ = {
      user: { id: 7, username: 'mobile-test' },
      cacheKey: 'a'.repeat(64),
      readOnly: true,
    };
    window.localStorage.setItem('hubit:mobile-offline-last-sync:7', '1787400000000');
    window.sessionStorage.setItem('hubit:mobile-offline-cache-miss:7', '1787400000100');

    await act(async () => {
      render(
        <MainLayout>
          <div>Child content</div>
        </MainLayout>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole('status')).toHaveTextContent('Автономный режим');
    expect(screen.getByRole('status')).toHaveTextContent('данные на');
    expect(screen.getByRole('status')).toHaveTextContent('часть данных не загружена');
    expect(screen.getByRole('status')).toHaveTextContent('изменения отключены');
  });

  it('replaces the offline status with a brief accessible recovery confirmation', async () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    expect(screen.getByRole('status')).toHaveTextContent(
      'Нет подключения · Показываем сохранённые данные, если они доступны.',
    );
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');

    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });

    expect(screen.queryByText('Нет подключения · Показываем сохранённые данные, если они доступны.')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Подключение восстановлено · Обновляем данные.');

    act(() => {
      vi.advanceTimersByTime(4_200);
    });

    expect(screen.getByRole('status')).toHaveTextContent('Подключение восстановлено · Обновляем данные.');

    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(screen.queryByRole('status')).toBeNull();
  });

  it('uses an APK native-network event when WebView navigator.onLine is stale', async () => {
    window.__HUBIT_MOBILE_APP__ = true;
    window.__HUBIT_MOBILE_OFFLINE_SESSION__ = {
      user: { id: 7, username: 'mobile-test' },
      cacheKey: 'a'.repeat(64),
      readOnly: false,
    };
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      window.__HUBIT_MOBILE_OFFLINE_SESSION__.readOnly = true;
      window.dispatchEvent(new CustomEvent('hubit:mobile-network-state', {
        detail: { online: false, source: 'android' },
      }));
      await Promise.resolve();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Автономный режим');

    await act(async () => {
      window.__HUBIT_MOBILE_OFFLINE_SESSION__.readOnly = false;
      window.dispatchEvent(new CustomEvent('hubit:mobile-network-state', {
        detail: { online: true, source: 'android' },
      }));
      await Promise.resolve();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Подключение восстановлено');
  });

  it('ignores APK native-network events in the ordinary PWA', async () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      window.dispatchEvent(new CustomEvent('hubit:mobile-network-state', {
        detail: { online: false, source: 'android' },
      }));
      await Promise.resolve();
    });

    expect(screen.queryByText(/Автономный режим|Нет подключения/)).toBeNull();
  });

  it('auto-enables hub Windows notifications once when permission is already granted and no explicit choice exists', async () => {
    window.localStorage.removeItem(WINDOWS_NOTIFICATIONS_ENABLED_KEY);
    window.localStorage.removeItem(WINDOWS_NOTIFICATIONS_EXPLICITLY_SET_KEY);
    notificationPermission = 'granted';

    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(window.localStorage.getItem(WINDOWS_NOTIFICATIONS_ENABLED_KEY)).toBe('1');
    expect(window.localStorage.getItem(WINDOWS_NOTIFICATIONS_EXPLICITLY_SET_KEY)).toBe('1');
  });

  it('reconciles the successful part of a mixed read-all when the mail request fails', async () => {
    mockGetUnreadCount.mockResolvedValue({ unread_count: 1 });
    const get = mockApiGet.getMockImplementation();
    mockMarkAllMailRead.mockRejectedValueOnce(new Error('offline'));
    render(<MainLayout><div>Inbox</div></MainLayout>);
    await act(async () => {});
    await act(async () => { fireEvent.click(screen.getByLabelText('Открыть уведомления')); });
    expect(screen.getByText('Unread hub item')).toBeVisible();
    expect(screen.getByText('Unread mail subject')).toBeVisible();
    mockApiGet.mockImplementation((url, options) => url === '/hub/notifications/poll'
      ? Promise.resolve({ data: { items: [], unread_counts: { notifications_unread_total: 0 } } })
      : get(url, options));
    await act(async () => { fireEvent.click(screen.getByText('Прочитать все')); });
    expect(screen.queryByText('Unread hub item')).toBeNull();
    expect(screen.getByText('Unread mail subject')).toBeVisible();
    expect(screen.getByLabelText('Открыть уведомления')).toHaveTextContent('1');
    expect(mockNotifyWarning).toHaveBeenCalledWith(expect.stringMatching(/почт|пис[ье]м/i));
  });

  it('marks all bell inbox items as read for hub and mail', async () => {
    mockGetUnreadCount.mockResolvedValue({ unread_count: 1 });
    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByLabelText('Открыть уведомления'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    mockGetUnreadCount.mockResolvedValue({ unread_count: 0 });
    mockGetNotificationFeed.mockResolvedValue({ items: [] });
    mockApiGet.mockResolvedValue({ data: { items: [], unread_counts: { notifications_unread_total: 0 } } });
    fireEvent.click(screen.getByText('Прочитать все'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockApiPost).toHaveBeenCalledWith('/hub/notifications/read-all');
    expect(mockMarkAllMailRead).toHaveBeenCalledWith({ folder: 'inbox', folder_scope: 'current' });
    expect(screen.getByText('Нет непрочитанных уведомлений')).toBeVisible();
    expect(screen.getByTestId('main-layout-sidebar-mail').querySelector('.MuiBadge-badge')).toBeNull();
  });

  it('opens a mail notification as a deep link and marks it read', async () => {
    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByLabelText('Открыть уведомления'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByText('Unread mail subject'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockMarkMailAsRead).toHaveBeenCalledWith('mail-1', '');
    expect(mockNavigate).toHaveBeenCalledWith('/mail?folder=inbox&message=mail-1');
  });

  it('gives OpenCode the full content height without the portal header or spacer', async () => {
    mockLocation.pathname = '/ai-agent';
    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('main-layout-shell')).toHaveStyle({ height: '100dvh', overflow: 'hidden' });
    expect(screen.queryByTestId('main-layout-app-bar')).toBeNull();
    expect(screen.queryByTestId('main-layout-top-spacer')).toBeNull();
    expect(screen.getByTestId('main-layout-sidebar-dashboard')).toBeInTheDocument();
    expect(screen.getByTestId('main-layout-content')).toHaveStyle({
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
    });
  });

  it('creates a measured top spacer for the fixed header', async () => {
    render(
      <MainLayout>
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const shell = screen.getByTestId('main-layout-shell');
    const spacer = screen.getByTestId('main-layout-top-spacer');

    expect(screen.getByTestId('main-layout-app-bar')).toBeInTheDocument();
    expect(spacer).toHaveStyle({ height: 'var(--app-shell-top-offset)' });
    expect(shell.style.getPropertyValue('--app-shell-top-offset')).toBe(
      'calc(var(--app-shell-safe-top-offset) + var(--app-shell-banner-offset) + var(--app-shell-measured-header-offset))',
    );
    expect(shell.style.getPropertyValue('--app-shell-measured-header-offset')).toBe('var(--app-shell-header-offset)');
  });

  it('uses the measured AppBar height when it is larger than the default shell offset', async () => {
    const restoreRects = mockElementHeightsByTestId({
      'main-layout-app-bar': 88,
      'main-layout-top-banner': 0,
    });

    try {
      render(
        <MainLayout>
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const shell = screen.getByTestId('main-layout-shell');
      expect(shell).toHaveAttribute('data-app-bar-height', '88');
      expect(shell.style.getPropertyValue('--app-shell-measured-header-offset')).toBe('88px');
    } finally {
      restoreRects();
    }
  });

  it('keeps window-controls-overlay header space based on the measured AppBar box', async () => {
    const restoreMatchMedia = installMatchMedia({ windowControlsOverlay: true });
    const restoreRects = mockElementHeightsByTestId({
      'main-layout-app-bar': 96,
      'main-layout-top-banner': 0,
    });

    try {
      render(
        <MainLayout>
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const shell = screen.getByTestId('main-layout-shell');
      expect(shell).toHaveAttribute('data-app-bar-height', '96');
      expect(shell.style.getPropertyValue('--app-shell-measured-header-offset')).toBe('96px');
    } finally {
      restoreRects();
      restoreMatchMedia();
    }
  });

  it('does not reserve AppBar space when the header is hidden', async () => {
    render(
      <MainLayout headerMode="hidden">
        <div>Child content</div>
      </MainLayout>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const shell = screen.getByTestId('main-layout-shell');
    expect(screen.queryByTestId('main-layout-app-bar')).toBeNull();
    expect(screen.queryByTestId('main-layout-top-spacer')).toBeNull();
    expect(shell).toHaveAttribute('data-app-bar-height', '0');
    expect(shell.style.getPropertyValue('--app-shell-measured-header-offset')).toBe('0px');
  });

  it('reserves a safe top inset for regular mobile pages with a hidden header', async () => {
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      render(
        <MainLayout headerMode="hidden">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('main-layout-top-spacer')).toHaveStyle({
        height: 'max(var(--app-shell-top-offset), 10px)',
      });
    } finally {
      restoreMobileMatchMedia();
    }
  });

  it('uses edge-to-edge mobile content mode only on phones', async () => {
    mockLocation.pathname = '/mail';
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      const { unmount } = render(
        <MainLayout headerMode="hidden" contentMode="edge-to-edge-mobile">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const mobileMain = screen.getByTestId('main-layout-content');
      expect(mobileMain).toHaveAttribute('data-content-mode', 'edge-to-edge-mobile');
      expect(mobileMain).toHaveAttribute('data-edge-to-edge-mobile', 'true');

      unmount();
    } finally {
      restoreMobileMatchMedia();
    }

    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });

    try {
      render(
        <MainLayout headerMode="hidden" contentMode="edge-to-edge-mobile">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const desktopMain = screen.getByTestId('main-layout-content');
      expect(desktopMain).toHaveAttribute('data-content-mode', 'edge-to-edge-mobile');
      expect(desktopMain).toHaveAttribute('data-edge-to-edge-mobile', 'false');
    } finally {
      restoreDesktopMatchMedia();
    }
  });

  it('renders headerInlineContent in the default AppBar and supports edge-to-edge desktop content', async () => {
    mockLocation.pathname = '/mail';
    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });

    try {
      render(
        <MainLayout contentMode="edge-to-edge" headerInlineContent={<div data-testid="mail-header-slot">mailbox</div>}>
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('main-layout-header-inline')).toHaveTextContent('mailbox');
      expect(screen.getByTestId('main-layout-content')).toHaveAttribute('data-content-mode', 'edge-to-edge');
      expect(screen.getByTestId('main-layout-content')).toHaveAttribute('data-edge-to-edge-mobile', 'false');
    } finally {
      restoreDesktopMatchMedia();
    }
  });

  it('keeps the shell context value stable across identical unread updates and switches the database once', async () => {
    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });
    mockApiGet.mockImplementation(async (url) => {
      if (url === '/database/list') {
        return { data: [{ id: 'default', name: 'Основная БД' }, { id: 'second', name: 'Вторая БД' }] };
      }
      if (url === '/database/current') {
        return { data: { id: 'default', name: 'Основная БД', locked: false } };
      }
      if (url === '/hub/notifications/unread-counts') {
        return { data: { notifications_unread_total: 0 } };
      }
      if (url === '/hub/notifications/poll') {
        return { data: { items: [], unread_counts: { notifications_unread_total: 0 } } };
      }
      return { data: {} };
    });
    const shellSnapshots = [];
    let shellApi = null;
    function ShellProbe() {
      const shell = React.useContext(MainLayoutShellContext);
      shellApi = shell;
      React.useEffect(() => {
        shellSnapshots.push(shell);
      }, [shell]);
      return <div>Probe content</div>;
    }
    const dispatchUnreadSummary = (messagesUnreadTotal, conversationsUnread) => window.dispatchEvent(
      new CustomEvent('chat-ws-unread-summary', {
        detail: {
          messages_unread_total: messagesUnreadTotal,
          conversations_unread: conversationsUnread,
        },
      }),
    );

    try {
      render(
        <MainLayout>
          <ShellProbe />
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(shellSnapshots.length).toBeGreaterThan(0);
      const initialShell = shellSnapshots.at(-1);
      const initialSnapshotCount = shellSnapshots.length;

      // A summary identical to the current state must not produce a new shell value.
      await act(async () => {
        dispatchUnreadSummary(0, 0);
        await Promise.resolve();
      });
      expect(shellSnapshots.at(-1)).toBe(initialShell);
      expect(shellSnapshots).toHaveLength(initialSnapshotCount);

      // A changed summary renders once and updates the /chat badge; shell value stays the same object.
      await act(async () => {
        dispatchUnreadSummary(7, 2);
        await Promise.resolve();
      });
      const chatNav = screen.getByTestId('main-layout-sidebar-chat');
      expect(chatNav.querySelector('.MuiBadge-badge')?.textContent).toBe('7');
      expect(shellSnapshots.at(-1)).toBe(initialShell);

      // Repeating the same summary is a no-op: no extra render, same shell value.
      await act(async () => {
        dispatchUnreadSummary(7, 2);
        await Promise.resolve();
      });
      expect(shellSnapshots.at(-1)).toBe(initialShell);
      expect(chatNav.querySelector('.MuiBadge-badge')?.textContent).toBe('7');

      // Switching to the same database is a no-op; selecting another one switches exactly once.
      await act(async () => {
        await shellApi.onDatabaseChange({ target: { value: 'default' } });
        await Promise.resolve();
      });
      expect(mockApiPost.mock.calls.filter(([url]) => url === '/database/switch')).toHaveLength(0);
      await act(async () => {
        await shellApi.onDatabaseChange({ target: { value: 'second' } });
        await Promise.resolve();
      });
      expect(mockApiPost.mock.calls.filter(([url]) => url === '/database/switch')).toHaveLength(1);
      expect(mockApiPost).toHaveBeenCalledWith('/database/switch', { database_id: 'second' });
      expect(window.localStorage.getItem('selected_database')).toBe('second');
    } finally {
      restoreDesktopMatchMedia();
    }
  });
});

describe('MainLayout mobile bottom navigation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockHasPermission.mockReset();
    mockHasPermission.mockImplementation(() => true);
    mockNavigate.mockReset();
    mockPrefetchRouteByPath.mockReset();
    mockPrefetchRouteByPath.mockResolvedValue(undefined);
    mockApiGet.mockReset();
    mockGetChatUnreadSummary.mockReset();
    mockGetUnreadCount.mockReset();
    mockLocation.pathname = '/tasks';
    mockLocation.search = '';
    mockPreferences.mobile_bottom_nav_items = ['/dashboard', '/tasks', '/chat', '/mail'];
    mockApiGet.mockImplementation(async (url) => {
      if (url === '/database/list') {
        return { data: [{ id: 'default', name: 'Основная БД' }] };
      }
      if (url === '/database/current') {
        return { data: { id: 'default', name: 'Основная БД', locked: false } };
      }
      if (url === '/hub/notifications/unread-counts') {
        return {
          data: {
            notifications_unread_total: 0,
            tasks_open_total: 4,
            tasks_open: 4,
          },
        };
      }
      return { data: {} };
    });
    mockGetChatUnreadSummary.mockResolvedValue({ messages_unread_total: 0, conversations_unread: 0 });
    mockGetUnreadCount.mockResolvedValue({ unread_count: 0 });
  });

  afterEach(() => {
    delete window.__HUBIT_MOBILE_NATIVE_SHELL__;
    vi.useRealTimers();
  });

  it('hides the global app bar on phones even with default headerMode', async () => {
    mockLocation.pathname = '/settings';
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      render(
        <MainLayout>
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.queryByTestId('main-layout-app-bar')).toBeNull();
    } finally {
      restoreMobileMatchMedia();
    }
  });

  it('renders the mobile bottom bar with active tab and task badge', async () => {
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      render(
        <MainLayout mobileBottomNavMode="auto">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.runOnlyPendingTimersAsync();
      });

      expect(screen.getByTestId('main-layout-mobile-bottom-nav')).toBeInTheDocument();
      expect(within(screen.getByTestId('main-layout-mobile-bottom-nav')).getAllByRole('button')).toHaveLength(5);
      expect(screen.getByTestId('main-layout-mobile-bottom-nav-dashboard')).toBeInTheDocument();
      expect(screen.getByTestId('main-layout-mobile-bottom-nav-tasks')).toHaveClass('Mui-selected');
      expect(within(screen.getByTestId('main-layout-mobile-bottom-nav-tasks')).getByText('4')).toBeInTheDocument();
    } finally {
      restoreMobileMatchMedia();
    }
  });

  it('hides the mobile bottom bar when mobileBottomNavMode is hidden', async () => {
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      render(
        <MainLayout mobileBottomNavMode="hidden">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('main-layout-mobile-bottom-nav')).toHaveAttribute('data-mobile-bottom-nav-hidden', 'true');
    } finally {
      restoreMobileMatchMedia();
    }
  });

  it('does not render the mobile bottom bar on desktop', async () => {
    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });

    try {
      render(
        <MainLayout mobileBottomNavMode="auto">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.queryByTestId('main-layout-mobile-bottom-nav')).toBeNull();
    } finally {
      restoreDesktopMatchMedia();
    }
  });

  it('hides configured tabs without permission and still shows menu', async () => {
    mockHasPermission.mockImplementation((permission) => (
      permission !== 'tasks.read'
      && permission !== 'chat.read'
      && permission !== 'mail.access'
    ));
    mockLocation.pathname = '/menu';
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      render(
        <MainLayout mobileBottomNavMode="auto">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('main-layout-mobile-bottom-nav')).toBeInTheDocument();
      expect(screen.getByTestId('main-layout-mobile-bottom-nav-menu')).toBeInTheDocument();
      expect(screen.queryByTestId('main-layout-mobile-bottom-nav-tasks')).toBeNull();
      expect(screen.queryByTestId('main-layout-mobile-bottom-nav-chat')).toBeNull();
      expect(screen.queryByTestId('main-layout-mobile-bottom-nav-mail')).toBeNull();
    } finally {
      restoreMobileMatchMedia();
    }
  });

  it('marks the active mobile tab from the current route', async () => {
    mockLocation.pathname = '/chat';
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      render(
        <MainLayout mobileBottomNavMode="auto">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('main-layout-mobile-bottom-nav-chat')).toHaveClass('Mui-selected');
    } finally {
      restoreMobileMatchMedia();
    }
  });

  it('uses the personalized four items in system order', async () => {
    mockPreferences.mobile_bottom_nav_items = ['/statistics', '/database', '/tickets', '/address-book'];
    mockLocation.pathname = '/database';
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      render(
        <MainLayout mobileBottomNavMode="auto">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const nav = screen.getByTestId('main-layout-mobile-bottom-nav');
      const buttons = within(nav).getAllByRole('button');
      expect(buttons.map((button) => button.getAttribute('data-testid'))).toEqual([
        'main-layout-mobile-bottom-nav-tickets',
        'main-layout-mobile-bottom-nav-address-book',
        'main-layout-mobile-bottom-nav-database',
        'main-layout-mobile-bottom-nav-statistics',
        'main-layout-mobile-bottom-nav-menu',
      ]);
      expect(screen.getByTestId('main-layout-mobile-bottom-nav-database')).toHaveClass('Mui-selected');
    } finally {
      restoreMobileMatchMedia();
    }
  });

  it('hides the web bottom bar in native shell but keeps the CSS height variable', async () => {
    window.__HUBIT_MOBILE_NATIVE_SHELL__ = { bottomNav: 'native', bottomNavHeight: 64 };
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      render(
        <MainLayout mobileBottomNavMode="auto">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.queryByTestId('main-layout-mobile-bottom-nav')).toBeNull();
      expect(screen.getByTestId('main-layout-shell').style.getPropertyValue('--app-shell-mobile-bottom-nav-height'))
        .toBe('calc(64px + env(safe-area-inset-bottom, 0px))');
    } finally {
      restoreMobileMatchMedia();
    }
  });

  it('marks menu active for an accessible route outside the pinned items', async () => {
    mockLocation.pathname = '/settings';
    const restoreMobileMatchMedia = installMatchMedia({ mobile: true });

    try {
      render(
        <MainLayout mobileBottomNavMode="auto">
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('main-layout-mobile-bottom-nav-menu')).toHaveClass('Mui-selected');
    } finally {
      restoreMobileMatchMedia();
    }
  });
});

describe('MainLayout desktop account navigation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    mockHasPermission.mockReset();
    mockHasPermission.mockImplementation(() => true);
    mockNavigate.mockReset();
    mockApiGet.mockReset();
    mockGetChatUnreadSummary.mockReset();
    mockGetUnreadCount.mockReset();
    mockLocation.pathname = '/dashboard';
    mockLocation.search = '';
    mockPreferences.mobile_bottom_nav_items = ['/dashboard', '/tasks', '/chat', '/mail'];
    mockApiGet.mockImplementation(async (url) => {
      if (url === '/database/list') return { data: [{ id: 'default', name: 'Основная БД' }] };
      if (url === '/database/current') return { data: { id: 'default', name: 'Основная БД', locked: false } };
      if (url === '/hub/notifications/unread-counts') return { data: { notifications_unread_total: 0 } };
      return { data: {} };
    });
    mockGetChatUnreadSummary.mockResolvedValue({ messages_unread_total: 0, conversations_unread: 0 });
    mockGetUnreadCount.mockResolvedValue({ unread_count: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Д2-5 (п. 5): на /chat меню портала — узкая полоса иконок на любой ширине
  // desktop, включая 600–900 px; шапка портала заменяется шапкой чата.
  it('collapses the portal navigation into the icon rail on the narrow desktop chat viewport', async () => {
    const restore = installMatchMedia({ tablet: true });
    mockLocation.pathname = '/chat';
    mockLocation.search = '';
    try {
      render(<MainLayout><div>Chat content</div></MainLayout>);
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('main-layout-app-bar')).toBeNull();
      expect(screen.getByTestId('main-layout-sidebar-chat')).toBeInTheDocument();
      expect(screen.queryByText('Главная')).toBeNull();
      expect(screen.queryByText('Задачи')).toBeNull();
    } finally {
      restore();
    }
  });

  it('keeps shell actions when the sidebar is not persistently visible: task split', async () => {
    const restore = installMatchMedia({ tablet: false });
    mockLocation.pathname = '/chat';
    mockLocation.search = '?task_layout=split';
    try {
      render(<MainLayout><div>Chat content</div></MainLayout>);
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId('main-layout-app-bar')).toBeInTheDocument();
      expect(screen.getByLabelText('Открыть уведомления')).toBeInTheDocument();
    } finally {
      restore();
    }
  });

  it('prefetches a route on hover or keyboard focus before the click navigation', async () => {
    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });
    try {
      render(
        <MainLayout>
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const chat = screen.getByTestId('main-layout-sidebar-chat');
      fireEvent.mouseEnter(chat);
      expect(mockPrefetchRouteByPath).toHaveBeenCalledWith('/chat');
      mockPrefetchRouteByPath.mockClear();
      fireEvent.focus(chat);
      expect(mockPrefetchRouteByPath).toHaveBeenCalledWith('/chat');

      fireEvent.click(chat);
      expect(mockPrefetchRouteByPath).toHaveBeenCalledWith('/chat');
    } finally {
      restoreDesktopMatchMedia();
    }
  });

  it('persists the tools group state', async () => {
    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });
    try {
      render(
        <MainLayout>
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const toggle = screen.getByTestId('main-layout-sidebar-tools-toggle-desktop');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(window.localStorage.getItem('sidebar_tools_expanded')).toBe('false');
    } finally {
      restoreDesktopMatchMedia();
    }
  });

  it('opens the account menu and navigates to profile', async () => {
    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });
    try {
      render(
        <MainLayout>
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      fireEvent.click(screen.getByTestId('main-layout-account-button-desktop'));
      expect(screen.getByRole('menuitem', { name: 'Администрирование' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Профиль' }));
      expect(mockNavigate).toHaveBeenCalledWith('/profile');
    } finally {
      restoreDesktopMatchMedia();
    }
  });

  it('restores the compact icon rail from local storage', async () => {
    window.localStorage.setItem('sidebar_collapsed', 'true');
    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });
    try {
      render(
        <MainLayout>
          <div>Child content</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.queryByTestId('main-layout-account-button-mobile')).toBeNull();
      expect(screen.getByRole('button', { name: 'Развернуть боковое меню' })).toBeInTheDocument();
      expect(screen.getByTestId('main-layout-account-button-desktop')).toHaveAttribute('aria-label', 'Открыть меню профиля');
    } finally {
      restoreDesktopMatchMedia();
    }
  });

  it('collapses the portal navigation into an icon rail on the desktop chat route and opens the full drawer via the shell', async () => {
    mockLocation.pathname = '/chat';
    mockLocation.search = '';
    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });
    let shellApi = null;
    function ShellProbe() {
      shellApi = React.useContext(MainLayoutShellContext);
      return <div>Chat content</div>;
    }
    try {
      render(
        <MainLayout>
          <ShellProbe />
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Д1: на /chat постоянное меню — узкая полоса иконок без текстовых подписей.
      expect(screen.queryByText('Задачи')).toBeNull();
      expect(screen.queryByText('Главная')).toBeNull();
      expect(screen.getByTestId('main-layout-sidebar-chat')).toBeInTheDocument();

      // Полная навигация открывается поверх по кнопке ☰ (shell.openDrawer).
      await act(async () => {
        shellApi.openDrawer();
        await Promise.resolve();
      });
      expect(screen.getByText('Главная')).toBeInTheDocument();
      expect(screen.getByText('Задачи')).toBeInTheDocument();
    } finally {
      restoreDesktopMatchMedia();
    }
  });

  it('registers shell props with the route context and renders children without the chrome', async () => {
    const register = vi.fn();
    const unregister = vi.fn();
    const routeCtx = { register, unregister };

    const view = render(
      <MainLayoutRouteContext.Provider value={routeCtx}>
        <MainLayout headerMode="integrated" pageTitle="T">
          <div data-testid="route-shell-child">child</div>
        </MainLayout>
      </MainLayoutRouteContext.Provider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(register).toHaveBeenCalled();
    const registeredProps = register.mock.calls.at(-1)[0];
    expect(registeredProps).toEqual(expect.objectContaining({
      headerMode: 'integrated',
      pageTitle: 'T',
    }));
    expect(Object.keys(registeredProps).sort()).toEqual([
      'contentMode',
      'headerInlineContent',
      'headerMode',
      'mobileBottomNavMode',
      'mobileBottomNavTransitionMs',
      'pageTitle',
      'showDatabaseSelector',
    ]);
    // The page yields to the shared route shell: children render, chrome does not.
    expect(screen.getByTestId('route-shell-child')).toBeInTheDocument();
    expect(screen.queryByTestId('main-layout-shell')).toBeNull();
    expect(screen.queryByTestId('main-layout-sidebar-dashboard')).toBeNull();

    view.unmount();
    expect(unregister).toHaveBeenCalledWith(registeredProps);
  });

  it('still renders the shell chrome when no route shell provider is present', async () => {
    const restoreDesktopMatchMedia = installMatchMedia({ mobile: false });
    try {
      render(
        <MainLayout>
          <div data-testid="route-shell-child">child</div>
        </MainLayout>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId('main-layout-shell')).toBeInTheDocument();
      expect(screen.getByTestId('route-shell-child')).toBeInTheDocument();
    } finally {
      restoreDesktopMatchMedia();
    }
  });
});

describe('MainLayoutInner bare (headless) mode for hubBare routes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    mockLocation.pathname = '/chat';
    mockLocation.search = '';
    mockApiGet.mockReset();
    mockApiGet.mockResolvedValue({ data: {} });
    mockGetChatUnreadSummary.mockResolvedValue({ messages_unread_total: 0, conversations_unread: 0 });
    mockGetUnreadCount.mockResolvedValue({ unread: 0 });
    mockGetNotificationFeed.mockResolvedValue({ items: [] });
    mockGetMessages.mockResolvedValue({ items: [] });
    mockGetNotificationPreferences.mockResolvedValue({ channels: {} });
    mockHubRealtimeRetain.mockReturnValue(mockHubRealtimeRelease);
    mockNotificationSurfaceVisible.mockReturnValue(false);
    mockIsChatConversationMuted.mockReturnValue(false);
    mockGetChatNotificationState.mockReturnValue({
      enabled: true,
      permission: 'granted',
      pushSubscribed: false,
      socketStatus: 'unknown',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function ShellProbeButton() {
    const shell = React.useContext(MainLayoutShellContext);
    return <button type="button" data-testid="probe-open-drawer" onClick={shell.openDrawer}>menu</button>;
  }

  it('keeps notification polling and a working menu drawer without page chrome', async () => {
    render(
      <MainLayoutInner bare headerMode="hidden">
        <ShellProbeButton />
      </MainLayoutInner>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Runtime still works: a realtime notification event triggers a poll
    // even though no chrome is rendered.
    const pollCallsBeforeEvent = mockApiGet.mock.calls.filter(
      ([url]) => url === '/hub/notifications/poll',
    ).length;
    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-notification-created'));
      vi.advanceTimersByTime(0);
      await Promise.resolve();
      await Promise.resolve();
    });
    const pollCallsAfterEvent = mockApiGet.mock.calls.filter(
      ([url]) => url === '/hub/notifications/poll',
    ).length;
    expect(pollCallsAfterEvent).toBeGreaterThan(pollCallsBeforeEvent);
    // No AppBar.
    expect(screen.queryByTestId('main-layout-app-bar')).toBeNull();
    expect(screen.getByTestId('main-layout-content')).toBeInTheDocument();

    // openDrawer from shell context opens the menu overlay.
    fireEvent.click(screen.getByTestId('probe-open-drawer'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector('.MuiDrawer-root .MuiDrawer-paper')).not.toBeNull();
  });
});
