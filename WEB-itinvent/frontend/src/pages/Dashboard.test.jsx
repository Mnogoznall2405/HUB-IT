import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userId: 1,
  hasPermission: vi.fn(() => true),
  getDashboard: vi.fn(),
  getHubUnread: vi.fn(),
  getChatUnread: vi.fn(),
  getMailUnread: vi.fn(),
  getDocflowSummary: vi.fn(),
  savePreferences: vi.fn(),
}));

vi.mock('../api/hubDashboard', () => ({
  hubDashboardAPI: {
    getDashboard: (...args) => mocks.getDashboard(...args),
  },
}));

vi.mock('../api/hubNotifications', () => ({
  hubNotificationsAPI: { getUnreadCounts: () => mocks.getHubUnread() },
}));

vi.mock('../api/chatNotifications', () => ({
  chatNotificationsAPI: {
    getUnreadSummary: (...args) => mocks.getChatUnread(...args),
  },
}));

vi.mock('../api/mailNotifications', () => ({
  mailNotificationsAPI: {
    getUnreadCount: (...args) => mocks.getMailUnread(...args),
  },
}));

vi.mock('../api/docflow', () => ({
  docflowAPI: {
    getInboxSummary: (...args) => mocks.getDocflowSummary(...args),
  },
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: mocks.userId,
      username: 'ivanov',
      full_name: 'Иван Иванов',
      role: 'operator',
    },
    hasPermission: mocks.hasPermission,
  }),
}));

const preferences = {
  dashboard_sections: ['attention', 'tasks', 'communication', 'news'],
  dashboard_mobile_sections: ['urgent', 'tasks', 'announcements'],
};

vi.mock('../contexts/PreferencesContext', async () => {
  const actual = await vi.importActual('../contexts/PreferencesContext');
  return {
    ...actual,
    usePreferences: () => ({
      preferences,
      savePreferences: mocks.savePreferences,
    }),
  };
});

vi.mock('../components/layout/MainLayout', () => ({
  default: ({ children }) => <div data-testid="main-layout">{children}</div>,
}));

vi.mock('../components/layout/PageShell', () => ({
  default: ({ children }) => <div data-testid="page-shell">{children}</div>,
}));

vi.mock('../lib/chatFeature', () => ({
  CHAT_FEATURE_ENABLED: true,
}));

vi.mock('../lib/chatSocket', () => ({
  CHAT_SOCKET_UNREAD_SUMMARY_EVENT: 'chat-ws-unread-summary',
}));

vi.mock('../lib/hubRealtimeSocket', () => ({
  hubRealtimeSocket: { retain: () => () => undefined },
  HUB_REALTIME_CONNECTED_EVENT: 'hub-realtime-connected',
  HUB_REALTIME_DASHBOARD_EVENT: 'hub-realtime-dashboard-invalidated',
  HUB_REALTIME_DOCFLOW_EVENT: 'hub-realtime-docflow-changed',
  HUB_REALTIME_MAIL_EVENT: 'hub-realtime-mail-changed',
  HUB_REALTIME_NOTIFICATION_EVENT: 'hub-realtime-notification-created',
  HUB_REALTIME_TASK_EVENT: 'hub-realtime-task-changed',
}));

import Dashboard, { getFirstName, getGreeting } from './Dashboard';

const tasks = [
  {
    id: 'overdue-1',
    title: 'Просроченная задача',
    status: 'in_progress',
    due_at: '2025-01-01T08:00:00Z',
    is_overdue: true,
    has_unread_comments: false,
  },
  {
    id: 'review-1',
    title: 'Задача на проверке',
    status: 'review',
    due_at: '2027-01-02T08:00:00Z',
    created_by_user_id: 1,
    is_overdue: false,
    has_unread_comments: false,
  },
  {
    id: 'comment-1',
    title: 'Задача с комментарием',
    status: 'in_progress',
    due_at: '2027-01-03T08:00:00Z',
    is_overdue: false,
    has_unread_comments: true,
  },
];

const announcements = [
  {
    id: 'ann-1',
    title: 'Обязательное сообщение',
    preview: 'Нужно подтвердить ознакомление',
    is_ack_pending: true,
    updated_at: '2026-06-22T08:00:00Z',
  },
  {
    id: 'ann-2',
    title: 'Обычная новость',
    preview: 'Короткий текст новости',
    is_ack_pending: false,
    updated_at: '2026-06-21T08:00:00Z',
  },
];

function installMatchMedia(mobile = false) {
  window.matchMedia = vi.fn().mockImplementation((query) => ({
    matches: mobile && query.includes('max-width:599.95px'),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function LocationProbe() {
  const location = useLocation();
  return (
    <div data-testid="location" data-location-state={JSON.stringify(location.state || {})}>
      {`${location.pathname}${location.search}`}
    </div>
  );
}

function renderDashboard(initialEntry = '/dashboard', mobile = false) {
  installMatchMedia(mobile);
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/dashboard" element={<><Dashboard /><LocationProbe /></>} />
        <Route path="/feed" element={<LocationProbe />} />
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Dashboard greeting helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('extracts the given name from surname-first Russian FIO', () => {
    expect(getFirstName({ full_name: 'Козловский Максим Евгеньевич' })).toBe('Максим');
    expect(getFirstName({ full_name: 'Иван Иванов' })).toBe('Иван');
    expect(getFirstName({ first_name: 'Анна', full_name: 'Смирнова Анна Олеговна' })).toBe('Анна');
  });

  it('changes the greeting for morning, daytime, and evening', () => {
    expect(getGreeting(new Date(2026, 5, 22, 9, 0))).toBe('Доброе утро');
    expect(getGreeting(new Date(2026, 5, 22, 14, 0))).toBe('Добрый день');
    expect(getGreeting(new Date(2026, 5, 22, 20, 0))).toBe('Добрый вечер');
  });
});

describe('Dashboard today page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userId = 1;
    preferences.dashboard_sections = ['attention', 'tasks', 'communication', 'news'];
    preferences.dashboard_mobile_sections = ['urgent', 'tasks', 'announcements'];
    mocks.hasPermission.mockReturnValue(true);
    mocks.getDashboard.mockResolvedValue({
      announcements: { items: announcements, total: announcements.length },
      my_tasks: { items: tasks, total: tasks.length },
      unread_counts: { notifications_unread_total: 2 },
      summary: {},
    });
    mocks.getChatUnread.mockResolvedValue({ messages_unread_total: 3 });
    mocks.getHubUnread.mockResolvedValue({ notifications_unread_total: 0 });
    mocks.getMailUnread.mockResolvedValue({ unread_count: 4 });
    mocks.getDocflowSummary.mockResolvedValue({
      status: 'available',
      count: 3,
      truncated: false,
      as_of: '2026-07-29T08:00:00Z',
    });
    mocks.savePreferences.mockResolvedValue({
      dashboard_sections: ['attention', 'tasks', 'communication'],
    });
  });

  it('renders a personal today screen with attention first and one shared section order', async () => {
    renderDashboard();

    expect(await screen.findByTestId('dashboard-today-header')).toHaveTextContent('Иван');
    expect(screen.getByTestId('dashboard-section-attention')).toBeInTheDocument();
    expect(screen.getAllByText('Просроченная задача').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Задача на проверке').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Задача с комментарием').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Обязательное сообщение').length).toBeGreaterThan(0);

    const sections = screen.getByTestId('dashboard-sections');
    expect(sections).toHaveAttribute('data-dashboard-order', 'attention,tasks,communication,news');
    expect(sections).toHaveAttribute('data-layout', 'desktop-focus');
    expect(within(sections).getByTestId('dashboard-section-tasks')).toBeInTheDocument();
    expect(within(sections).getByTestId('dashboard-section-communication')).toBeInTheDocument();
    expect(within(sections).getByTestId('dashboard-section-news')).toBeInTheDocument();
    expect(screen.getAllByTestId('dashboard-task-status-dot')).toHaveLength(3);
    expect(screen.getAllByTestId('dashboard-task-row')[0]).toHaveTextContent('Просрочено');
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('shows the day and chat as soon as ready even if mail is still loading and then fails', async () => {
    let rejectMail;
    mocks.getMailUnread.mockImplementationOnce(() => new Promise((_, reject) => { rejectMail = reject; }));
    renderDashboard();

    expect(await screen.findByText('Обязательное сообщение')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Обновить главную' })).toBeEnabled();
    expect(screen.getByLabelText('Чат: 3')).toBeInTheDocument();
    expect(screen.queryByText('Новых писем нет')).toBeNull();
    await act(async () => { rejectMail(new Error('mail unavailable')); });
    expect(screen.getByLabelText('Почта: нет данных')).toBeInTheDocument();
    expect(screen.getByText('Обязательное сообщение')).toBeInTheDocument();
  });

  it('distinguishes a missing mail snapshot from zero and marks the last known count on failure', async () => {
    mocks.getMailUnread
      .mockResolvedValueOnce({ state: 'unknown', unread_count: 0, as_of: null })
      .mockResolvedValueOnce({ state: 'ok', unread_count: 5 })
      .mockResolvedValueOnce({ state: 'error', unread_count: 0, as_of: null })
      .mockResolvedValueOnce({ state: 'ok', unread_count: 0 });
    renderDashboard();
    await screen.findByLabelText('Почта: нет данных');
    expect(screen.queryByText('Новых писем нет')).toBeNull();
    const refresh = screen.getByRole('button', { name: 'Обновить главную' });
    fireEvent.click(refresh);
    await screen.findByLabelText('Почта: 5');
    window.dispatchEvent(new CustomEvent('hub-realtime-mail-changed'));
    await screen.findByText('Данные устарели');
    expect(screen.getByLabelText('Почта: 5')).toBeInTheDocument();
    expect(screen.queryByText('Новых писем нет')).toBeNull();
    fireEvent.click(refresh);
    await screen.findByText('Новых писем нет');
    expect(screen.queryByText('Данные устарели')).toBeNull();
  });

  it('waits for a slow mail request before replaying changes and never shows its obsolete count', async () => {
    const first = Promise.withResolvers();
    const latest = Promise.withResolvers();
    // Forced reads share the same SWR promise until the first request settles.
    let active = true;
    mocks.getMailUnread.mockImplementation(() => active ? first.promise : latest.promise);
    renderDashboard();
    await screen.findByLabelText('Чат: 3');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-mail-changed'));
      await new Promise(resolve => setTimeout(resolve, 220));
      window.dispatchEvent(new CustomEvent('hub-realtime-mail-changed'));
      active = false;
      first.resolve({ unread_count: 77 });
    });
    expect(screen.queryByLabelText('Почта: 77')).toBeNull();
    await act(async () => { latest.resolve({ unread_count: 6 }); });
    await screen.findByLabelText('Почта: 6');
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(2);
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
  });

  it('keeps inbox counters independent of each other and the day across realtime updates', async () => {
    let resolveChat;
    mocks.getChatUnread.mockImplementationOnce(() => new Promise(resolve => { resolveChat = resolve; }));
    renderDashboard();
    await screen.findByLabelText('Почта: 4');
    mocks.getMailUnread.mockResolvedValueOnce({ unread_count: 0 });
    window.dispatchEvent(new CustomEvent('hub-realtime-mail-changed'));
    await screen.findByLabelText('Почта: 0');
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
    await act(async () => { resolveChat({ messages_unread_total: 6 }); });
    expect(screen.getByLabelText('Чат: 6')).toBeInTheDocument();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', { detail: { messages_unread_total: 0 } }));
    });
    await screen.findByLabelText('Чат: 0');
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(2);
  });

  it('prefers the latest chat summary to a delayed request and checks the API for incomplete events', async () => {
    const first = Promise.withResolvers();
    mocks.getChatUnread.mockReturnValueOnce(first.promise);
    renderDashboard();
    await screen.findByLabelText('Почта: 4');
    await act(async () => {
      for (const count of [2, 9]) {
        window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', { detail: { messages_unread_total: count } }));
      }
      first.resolve({ messages_unread_total: 5 });
    });
    await screen.findByLabelText('Чат: 9');
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', { detail: {} }));
    await screen.findByLabelText('Чат: 3');
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(2);
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
  });

  it('reconciles cleared mentions when chat decreases without loading the entire day', async () => {
    renderDashboard();
    await screen.findByLabelText('Уведомления: 2');
    await act(async () => {
      for (const count of [2, 0]) {
        window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', { detail: { messages_unread_total: count } }));
      }
    });
    expect(screen.getByLabelText('Чат: 0')).toBeInTheDocument();
    await screen.findByLabelText('Уведомления: 0');
    expect(mocks.getHubUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Обязательное сообщение')).toBeInTheDocument();
  });

  it('ignores a late mention count after a newer dashboard refresh', async () => {
    const old = Promise.withResolvers();
    mocks.getHubUnread.mockReturnValueOnce(old.promise);
    renderDashboard();
    await screen.findByLabelText('Уведомления: 2');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', { detail: { messages_unread_total: 1 } }));
    });
    await waitFor(() => expect(mocks.getHubUnread).toHaveBeenCalledTimes(1));
    mocks.getDashboard.mockResolvedValueOnce({ unread_counts: { notifications_unread_total: 5 } });
    fireEvent.click(screen.getByLabelText('Обновить главную'));
    await screen.findByLabelText('Уведомления: 5');
    await act(async () => { old.resolve({ notifications_unread_total: 0 }); });
    expect(screen.getByLabelText('Уведомления: 5')).toBeInTheDocument();
  });

  it('reconciles mentions if the socket beats the initial chat response', async () => {
    const first = Promise.withResolvers();
    mocks.getChatUnread.mockReturnValueOnce(first.promise);
    renderDashboard();
    await screen.findByLabelText('Уведомления: 2');
    expect(mocks.getHubUnread).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-connected'));
      window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', { detail: { messages_unread_total: 0 } }));
      first.resolve({ messages_unread_total: 3 });
    });
    await screen.findByLabelText('Уведомления: 0');
    expect(screen.getByLabelText('Чат: 0')).toBeInTheDocument();
    expect(mocks.getHubUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(1);
  });

  it('keeps newer counts and day cards when a late counter and a failed silent refresh follow', async () => {
    let resolveOld;
    mocks.getChatUnread.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    renderDashboard();
    await screen.findByText('Обязательное сообщение');
    fireEvent.click(screen.getByRole('button', { name: 'Обновить главную' }));
    await screen.findByLabelText('Чат: 3');
    await act(async () => { resolveOld({ messages_unread_total: 77 }); });
    expect(screen.getByLabelText('Чат: 3')).toBeInTheDocument();

    mocks.getDashboard.mockRejectedValueOnce(new Error('hub down'));
    mocks.getChatUnread.mockRejectedValueOnce(new Error('chat down'));
    mocks.getMailUnread.mockResolvedValueOnce({ unread_count: 7 });
    window.dispatchEvent(new CustomEvent('hub-realtime-dashboard-invalidated'));
    await screen.findByLabelText('Почта: 7');
    expect(mocks.getDashboard).toHaveBeenCalledTimes(3);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(3);
    expect(screen.getByLabelText('Чат: 3')).toBeInTheDocument();
    expect(screen.getByText('Данные устарели')).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', { detail: { messages_unread_total: 3 } }));
    });
    expect(screen.queryByText('Данные устарели')).toBeNull();
    expect(screen.getByText('Обязательное сообщение')).toBeInTheDocument();
    expect(screen.queryByText('hub down')).toBeNull();
  });

  it('offers retry instead of an empty day when realtime supersedes the first load and fails', async () => {
    let resolveOld;
    mocks.getDashboard
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockRejectedValueOnce(new Error('hub down'));
    renderDashboard();
    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed'));
    expect(await screen.findByText('hub down')).toBeInTheDocument();
    expect(screen.queryByText('Всё спокойно')).toBeNull();
    expect(screen.queryByText('Открытых задач нет')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await screen.findByText('Обязательное сообщение');
    await act(async () => { resolveOld({ announcements: { items: [] } }); });
    expect(screen.getByText('Обязательное сообщение')).toBeInTheDocument();
    expect(screen.queryByText('hub down')).toBeNull();
  });

  it('discards the previous account data and pending counters when switching accounts', async () => {
    let resolveOld;
    mocks.getMailUnread.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const page = () => <MemoryRouter><Dashboard /></MemoryRouter>;
    const view = render(page());
    await screen.findByText('Обязательное сообщение');
    window.dispatchEvent(new CustomEvent('hub-realtime-mail-changed'));
    mocks.userId = 2;
    mocks.getDashboard.mockRejectedValueOnce(new Error('hub down'));
    view.rerender(page());
    expect(screen.queryByText('Обязательное сообщение')).toBeNull();
    await screen.findByText('hub down');
    await act(async () => { resolveOld({ unread_count: 77 }); });
    expect(screen.getByLabelText('Почта: 4')).toBeInTheDocument();
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(2);
  });

  it('silently reconciles dashboard and docflow counters after realtime invalidation', async () => {
    renderDashboard();

    await screen.findByTestId('dashboard-today-header');
    await waitFor(() => {
      expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
      expect(mocks.getDocflowSummary).toHaveBeenCalledTimes(1);
    });

    window.dispatchEvent(new CustomEvent('hub-realtime-docflow-changed'));

    await waitFor(() => {
      expect(mocks.getDashboard).toHaveBeenCalledTimes(2);
      expect(mocks.getDocflowSummary).toHaveBeenCalledTimes(2);
    });
  });

  it('coalesces task, mail and docflow changes in one window without reloading chat', async () => {
    renderDashboard();
    await screen.findByTestId('dashboard-today-header');
    await waitFor(() => expect(mocks.getDocflowSummary).toHaveBeenCalledTimes(1));

    mocks.getDashboard.mockResolvedValueOnce({
      my_tasks: { items: [{ ...tasks[0], title: 'Задача после обновления' }], total: 1 },
    });
    mocks.getMailUnread.mockResolvedValueOnce({ unread_count: 7 });
    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed'));
    window.dispatchEvent(new CustomEvent('hub-realtime-mail-changed'));
    window.dispatchEvent(new CustomEvent('hub-realtime-docflow-changed'));
    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed'));

    await screen.findAllByText('Задача после обновления');
    await screen.findByLabelText('Почта: 7');
    expect(mocks.getDocflowSummary).toHaveBeenCalledTimes(2);
    expect(mocks.getDashboard).toHaveBeenCalledTimes(2);
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(2);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate requests when the realtime socket connects right after mount', async () => {
    renderDashboard();

    await waitFor(() => {
      expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
      expect(mocks.getDocflowSummary).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent('hub-realtime-connected'));
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.getDocflowSummary).toHaveBeenCalledTimes(1);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(1);
  });

  it('reconciles older inbox counts on reconnect even just after a task update', async () => {
    renderDashboard();
    await screen.findByLabelText('Почта: 4');
    const later = Date.now() + 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      mocks.getDashboard.mockResolvedValueOnce({
        my_tasks: { items: [{ ...tasks[0], title: 'Изменение перед подключением' }], total: 1 },
      });
      window.dispatchEvent(new CustomEvent('hub-realtime-task-changed'));
      await screen.findAllByText('Изменение перед подключением');
      mocks.getMailUnread.mockResolvedValueOnce({ unread_count: 7 });
      window.dispatchEvent(new CustomEvent('hub-realtime-connected'));
      await screen.findByLabelText('Почта: 7');
      expect(mocks.getDashboard).toHaveBeenCalledTimes(2);
      expect(mocks.getChatUnread).toHaveBeenCalledTimes(2);
      expect(mocks.getMailUnread).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('refreshes tasks without requesting channels or letting an older dashboard overwrite them', async () => {
    let resolveOld;
    mocks.getDashboard.mockReset();
    mocks.getDashboard
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValue({
        announcements: { items: [], total: 0 },
        my_tasks: { items: [{ ...tasks[0], id: 'new-1', title: 'Новая задача' }], total: 1 },
        unread_counts: {},
        summary: {},
      });
    renderDashboard();
    await waitFor(() => expect(mocks.getDashboard).toHaveBeenCalledTimes(1));

    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed'));
    expect((await screen.findAllByText('Новая задача')).length).toBeGreaterThan(0);
    expect(mocks.getDashboard).toHaveBeenCalledTimes(2);
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getDocflowSummary).toHaveBeenCalledTimes(1);

    resolveOld({
      announcements: { items: [], total: 0 },
      my_tasks: { items: [{ ...tasks[0], id: 'old-1', title: 'Устаревшая задача' }], total: 1 },
      unread_counts: {},
      summary: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(screen.queryByText('Устаревшая задача')).toBeNull();
    expect(screen.getAllByText('Новая задача').length).toBeGreaterThan(0);
  });

  it('uses the same content model on mobile without tabs or swipe views', async () => {
    renderDashboard('/dashboard', true);

    expect(await screen.findByTestId('dashboard-today-header')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByTestId('dashboard-mobile-swipe-region')).toBeNull();
    expect(screen.getByTestId('dashboard-sections')).toHaveAttribute(
      'data-dashboard-order',
      'attention,tasks,communication,news',
    );
    expect(screen.getByTestId('dashboard-sections')).toHaveAttribute('data-layout', 'mobile-feed');
    expect(screen.getByTestId('dashboard-primary-action')).toHaveTextContent('Создать задачу');
    expect(screen.getByRole('button', { name: 'Открыть чат' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Написать письмо' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('dashboard-primary-action'));
    expect(await screen.findByTestId('location')).toHaveTextContent('/tasks?create=1');
  });

  it('keeps the dashboard source and focus target when opening a task', async () => {
    renderDashboard();

    const taskTitle = await screen.findAllByText('Просроченная задача');
    fireEvent.click(taskTitle[0].closest('button'));

    const location = await screen.findByTestId('location');
    expect(location).toHaveTextContent('/tasks?task=overdue-1');
    expect(JSON.parse(location.getAttribute('data-location-state'))).toMatchObject({
      taskReturnTo: '/dashboard',
      taskReturnLabel: 'Назад на главную',
      taskReturnFocusId: 'dashboard-attention-task-overdue-1',
    });
  });

  it('restores dashboard scroll and task focus after returning from the card', async () => {
    window.scrollTo = vi.fn();
    renderDashboard({
      pathname: '/dashboard',
      state: {
        taskRestoreFocusId: 'dashboard-attention-task-overdue-1',
        taskRestoreScrollY: 240,
      },
    });

    const taskTitle = await screen.findAllByText('Просроченная задача');
    const taskButton = taskTitle[0].closest('button');
    await waitFor(() => expect(taskButton).toHaveFocus());
    expect(window.scrollTo).toHaveBeenCalledWith({ top: 240, behavior: 'auto' });
  });

  it('collapses attention into a calm status bar when no action is required', async () => {
    mocks.getDashboard.mockResolvedValueOnce({
      announcements: { items: [], total: 0 },
      my_tasks: { items: [], total: 0 },
      unread_counts: { notifications_unread_total: 0 },
      summary: {},
    });

    renderDashboard();

    const attention = await screen.findByTestId('dashboard-section-attention');
    expect(attention).toHaveAttribute('data-state', 'calm');
    expect(attention).toHaveTextContent('Всё спокойно');
    expect(screen.queryByText('Требует внимания')).toBeNull();
  });

  it('keeps tasks first and expands the secondary column when tasks are hidden', async () => {
    preferences.dashboard_sections = ['attention', 'news', 'communication'];

    renderDashboard();

    await screen.findByTestId('dashboard-today-header');
    const sections = screen.getByTestId('dashboard-sections');
    expect(sections).toHaveAttribute('data-dashboard-order', 'attention,news,communication');
    expect(sections).toHaveAttribute('data-layout', 'desktop-full');
    expect(screen.queryByTestId('dashboard-section-tasks')).toBeNull();

    const secondary = screen.getByTestId('dashboard-secondary-column');
    const news = within(secondary).getByTestId('dashboard-section-news');
    const communication = within(secondary).getByTestId('dashboard-section-communication');
    expect(news.compareDocumentPosition(communication) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('normalizes a legacy mixed order into tasks first while preserving the secondary order', async () => {
    preferences.dashboard_sections = ['attention', 'news', 'tasks', 'communication'];

    renderDashboard();

    const sections = await screen.findByTestId('dashboard-sections');
    expect(sections).toHaveAttribute('data-dashboard-order', 'attention,tasks,news,communication');
    expect(sections.firstElementChild).toHaveAttribute('data-testid', 'dashboard-section-tasks');
  });

  it('only loads mail and chat when the inbox is shown and never reloads day cards for that toggle', async () => {
    const page = () => <MemoryRouter><Dashboard /></MemoryRouter>;
    preferences.dashboard_sections = ['attention', 'tasks', 'news'];
    const view = render(page());
    await screen.findByText('Обязательное сообщение');
    expect(screen.queryByTestId('dashboard-section-communication')).toBeNull();
    expect(mocks.getMailUnread).not.toHaveBeenCalled();
    expect(mocks.getChatUnread).not.toHaveBeenCalled();

    preferences.dashboard_sections = ['attention', 'tasks', 'communication', 'news'];
    view.rerender(page());
    await screen.findByLabelText('Почта: 4');
    expect(screen.getByLabelText('Чат: 3')).toBeInTheDocument();
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.getHubUnread).not.toHaveBeenCalled();

    preferences.dashboard_sections = ['attention', 'tasks', 'news'];
    view.rerender(page());
    fireEvent.click(screen.getByRole('button', { name: 'Обновить главную' }));
    await waitFor(() => expect(mocks.getDashboard).toHaveBeenCalledTimes(2));
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
  });

  it('checks mentions on reopening only if a chat update arrived while the inbox was hidden', async () => {
    const page = () => <MemoryRouter><Dashboard /></MemoryRouter>;
    const view = render(page());
    await screen.findByLabelText('Уведомления: 2');
    preferences.dashboard_sections = ['attention', 'tasks', 'news'];
    view.rerender(page());
    await act(async () => {
      window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', { detail: { messages_unread_total: 0 } }));
      await new Promise(resolve => setTimeout(resolve, 220));
    });
    expect(mocks.getHubUnread).not.toHaveBeenCalled();
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);
    preferences.dashboard_sections = ['attention', 'tasks', 'communication', 'news'];
    view.rerender(page());
    await screen.findByLabelText('Уведомления: 0');
    expect(mocks.getHubUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
  });

  it('rechecks mentions when hiding the inbox interrupted the previous read', async () => {
    const stale = Promise.withResolvers();
    mocks.getHubUnread.mockReturnValueOnce(stale.promise);
    const page = () => <MemoryRouter><Dashboard /></MemoryRouter>;
    const view = render(page());
    await screen.findByLabelText('Уведомления: 2');
    window.dispatchEvent(new CustomEvent('chat-ws-unread-summary', { detail: { messages_unread_total: 0 } }));
    await waitFor(() => expect(mocks.getHubUnread).toHaveBeenCalledTimes(1));

    preferences.dashboard_sections = ['attention', 'tasks', 'news'];
    view.rerender(page());
    preferences.dashboard_sections = ['attention', 'tasks', 'communication', 'news'];
    view.rerender(page());
    await screen.findByLabelText('Почта: 4');
    expect(mocks.getHubUnread).toHaveBeenCalledTimes(2);
    await act(async () => { stale.resolve({ notifications_unread_total: 2 }); });
    expect(screen.getByLabelText('Уведомления: 0')).toBeInTheDocument();
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
  });

  it('keeps a pending realtime update when the inbox is hidden during the debounce', async () => {
    const page = () => <MemoryRouter><Dashboard /></MemoryRouter>;
    const view = render(page());
    await screen.findByLabelText('Почта: 4');
    mocks.getDashboard.mockResolvedValueOnce({
      my_tasks: { items: [{ ...tasks[0], title: 'Новый срок задачи' }], total: 1 },
    });
    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed'));
    window.dispatchEvent(new CustomEvent('hub-realtime-mail-changed'));
    preferences.dashboard_sections = ['attention', 'tasks', 'news'];
    view.rerender(page());
    expect((await screen.findAllByText('Новый срок задачи')).length).toBeGreaterThan(0);
    expect(mocks.getMailUnread).toHaveBeenCalledTimes(1);
    expect(mocks.getChatUnread).toHaveBeenCalledTimes(1);

    mocks.getMailUnread.mockResolvedValueOnce({ unread_count: 7 });
    preferences.dashboard_sections = ['attention', 'tasks', 'communication', 'news'];
    view.rerender(page());
    await screen.findByLabelText('Почта: 7');
    expect(mocks.getDashboard).toHaveBeenCalledTimes(2);
  });

  it('filters task and communication blocks by permissions', async () => {
    mocks.hasPermission.mockImplementation((permission) => (
      permission === 'dashboard.read'
    ));

    renderDashboard();

    await screen.findByTestId('dashboard-today-header');
    expect(screen.queryByTestId('dashboard-section-tasks')).toBeNull();
    expect(screen.queryByTestId('dashboard-section-communication')).toBeNull();
    expect(screen.getByTestId('dashboard-section-news')).toBeInTheDocument();
    expect(mocks.getChatUnread).not.toHaveBeenCalled();
    expect(mocks.getMailUnread).not.toHaveBeenCalled();
  });

  it('saves a canonical shared dashboard configuration', async () => {
    renderDashboard();

    await screen.findByTestId('dashboard-today-header');
    fireEvent.click(screen.getByRole('button', { name: 'Настроить главную' }));
    fireEvent.click(screen.getByRole('button', { name: 'Скрыть Последние новости' }));
    fireEvent.click(screen.getByTestId('dashboard-customize-save'));

    await waitFor(() => {
      expect(mocks.savePreferences).toHaveBeenCalledWith({
        dashboard_sections: ['attention', 'tasks', 'communication'],
      });
    });
  });

  it('offers the HUB introduction once and stops after the user dismisses or opens it', async () => {
    window.localStorage.removeItem('hubit.about-promo.dismissed.v1.1');
    const first = renderDashboard();

    expect(await screen.findByTestId('about-hub-promo')).toHaveTextContent('Что умеет HUB');
    fireEvent.click(screen.getByRole('button', { name: /Скрыть подсказку/ }));
    expect(screen.queryByTestId('about-hub-promo')).toBeNull();
    first.unmount();

    renderDashboard();
    await screen.findByTestId('dashboard-today-header');
    expect(screen.queryByTestId('about-hub-promo')).toBeNull();

    window.localStorage.removeItem('hubit.about-promo.dismissed.v1.1');
    cleanup();
    renderDashboard();
    fireEvent.click(await screen.findByRole('button', { name: 'Посмотреть' }));
    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/settings/about');
    });
    expect(window.localStorage.getItem('hubit.about-promo.dismissed.v1.1')).toBe('1');
  });

  it('redirects legacy announcement deep links to the feed route', async () => {
    renderDashboard('/dashboard?announcement=ann-1');

    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('/feed?post=ann-1');
    });
  });

  it('shows a single error alert and no false calm state when the hub load fails', async () => {
    mocks.getDashboard.mockReset();
    mocks.getDashboard.mockRejectedValue(new Error('hub down'));
    renderDashboard();

    expect(await screen.findByText('hub down')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('dashboard-section-attention')).toBeNull());
    expect(screen.queryByText('Всё спокойно')).toBeNull();

    mocks.getDashboard.mockResolvedValue({
      announcements: { items: [], total: 0 },
      my_tasks: { items: [], total: 0 },
      unread_counts: {},
      summary: {},
    });
    fireEvent.click(screen.getByRole('button', { name: 'Обновить главную' }));

    await waitFor(() => expect(screen.getByTestId('dashboard-section-attention')).toHaveAttribute('data-state', 'calm'));
    expect(within(screen.getByTestId('dashboard-section-attention')).getByText('Всё спокойно')).toBeInTheDocument();
  });
});
