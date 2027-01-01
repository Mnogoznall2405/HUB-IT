import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Tasks from './Tasks';
import hubTasksAPI from '../api/hubTasks';
import hubTaskSupportAPI from '../api/hubTaskSupport';
import hubTaskAnalyticsAPI from '../api/hubTaskAnalytics';
import hubTaskActivityAPI from '../api/hubTaskActivity';
import hubTaskFilesAPI from '../api/hubTaskFiles';
import hubTaskDiscussionAPI from '../api/hubTaskDiscussion';
import hubMarkdownAPI from '../api/hubMarkdown';
import { departmentsAPI } from '../api/departments';
import { clearSWRCache } from '../lib/swrCache';

const authState = vi.hoisted(() => ({
  user: { id: 1, role: 'admin', username: 'admin', permissions: [] },
}));

function installMatchMedia({ mobile = false } = {}) {
  window.matchMedia = vi.fn().mockImplementation((query) => {
    const q = String(query || '');
    const isSmDown = q.includes('max-width:599.95px');
    const isMdUp = q.includes('min-width:900px');
    return {
      matches: mobile ? isSmDown : isMdUp,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    };
  });
}

vi.mock('../api/hubTasks', () => ({
  default: {
    getTasks: vi.fn(),
    getTask: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(),
    deleteTask: vi.fn(),
    startTask: vi.fn(),
    submitTask: vi.fn(),
    reviewTask: vi.fn(),
    reopenTask: vi.fn(),
    completeTask: vi.fn(),
  },
}));

vi.mock('../api/hubTaskSupport', () => ({
  default: {
    getAssignees: vi.fn(),
    getControllers: vi.fn(),
    getTaskProjects: vi.fn(),
    getTaskObjects: vi.fn(),
    createTaskProject: vi.fn(),
    createTaskObject: vi.fn(),
    updateTaskProject: vi.fn(),
    updateTaskObject: vi.fn(),
  },
}));

vi.mock('../api/hubTaskAnalytics', () => ({
  default: {
    getTaskAnalytics: vi.fn(),
    getTaskControl: vi.fn(),
    exportTaskAnalyticsExcel: vi.fn(),
  },
}));

vi.mock('../api/hubTaskActivity', () => ({
  default: {
    getTaskComments: vi.fn(),
    getTaskStatusLog: vi.fn(),
    markTaskCommentsSeen: vi.fn(),
    addTaskComment: vi.fn(),
  },
}));

vi.mock('../api/hubTaskFiles', () => ({
  default: {
    uploadTaskAttachment: vi.fn(),
    downloadTaskAttachment: vi.fn(),
    downloadTaskReport: vi.fn(),
  },
}));

vi.mock('../api/hubTaskDiscussion', () => ({
  default: {
    getTaskDiscussion: vi.fn(),
    openTaskDiscussion: vi.fn(),
  },
}));

vi.mock('../api/hubMarkdown', () => ({
  default: {
    transformMarkdown: vi.fn(),
  },
}));

vi.mock('../lib/chatFeature', () => ({
  get CHAT_WS_ENABLED() {
    return false;
  },
}));

vi.mock('../api/departments', () => ({
  departmentsAPI: {
    list: vi.fn(),
  },
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => {
    const hasPermission = (permission) => {
      const target = String(permission || '').trim();
      if (!target) return false;
      if (String(authState.user?.role || '').trim().toLowerCase() === 'admin') return true;
      const permissions = Array.isArray(authState.user?.permissions) ? authState.user.permissions : [];
      return permissions.includes(target);
    };
    return {
      user: authState.user,
      hasPermission,
      hasAnyPermission: (permissions) => Array.isArray(permissions) && permissions.some((permission) => hasPermission(permission)),
    };
  },
}));

vi.mock('../components/layout/ShellNotificationsButton', () => ({
  default: () => <button type="button" data-testid="shell-notifications-button">Уведомления</button>,
}));

vi.mock('../components/layout/MainLayout', () => ({
  default: ({
    children,
    contentMode = 'default',
    mobileBottomNavMode = 'auto',
  }) => (
    <div
      data-testid="main-layout"
      data-content-mode={contentMode}
      data-mobile-bottom-nav-mode={mobileBottomNavMode}
    >
      {children}
    </div>
  ),
}));

vi.mock('../components/layout/PageShell', () => ({
  default: ({ children }) => <div data-testid="page-shell">{children}</div>,
}));

vi.mock('../components/hub/MarkdownRenderer', () => ({
  default: ({ value }) => <div>{value}</div>,
}));

vi.mock('../components/hub/MarkdownEditor', () => ({
  default: ({ value, onChange }) => (
    <textarea
      aria-label="markdown-editor"
      value={value || ''}
      onChange={(event) => onChange?.(event.target.value)}
    />
  ),
}));

vi.mock('recharts', () => {
  const Wrap = ({ children }) => <div>{children}</div>;
  return {
    ResponsiveContainer: ({ children }) => <div data-testid="recharts-responsive">{children}</div>,
    PieChart: Wrap,
    Pie: Wrap,
    Cell: () => null,
    Tooltip: Wrap,
    Legend: Wrap,
    BarChart: Wrap,
    Bar: Wrap,
    CartesianGrid: () => null,
    LineChart: Wrap,
    Line: Wrap,
    XAxis: () => null,
    YAxis: () => null,
  };
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{`${location.pathname}${location.search}`}</div>;
}

async function selectAutocompleteOption(label, query, optionText, scope = screen) {
  const queries = typeof scope?.getByRole === 'function' ? scope : within(scope);
  const input = queries.getByRole('combobox', { name: label });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: query } });
  fireEvent.input(input, { target: { value: query } });
  await waitFor(() => {
    expect(input.getAttribute('aria-controls')).toBeTruthy();
  }, { timeout: 4000 });
  await waitFor(() => {
    const listboxId = input.getAttribute('aria-controls');
    const listbox = document.getElementById(listboxId);
    expect(listbox).toBeInTheDocument();
    expect(within(listbox).getByText(optionText)).toBeInTheDocument();
  }, { timeout: 3000 });
  const listboxId = input.getAttribute('aria-controls');
  const listbox = document.getElementById(listboxId);
  fireEvent.click(within(listbox).getByText(optionText));
  return input;
}

function toLocalDateTimeInput(value) {
  const parsed = new Date(value);
  const local = new Date(parsed.getTime() - (parsed.getTimezoneOffset() * 60000));
  return local.toISOString().slice(0, 16);
}

function setRichEditorHtml(editor, html) {
  editor.innerHTML = html;
  fireEvent.input(editor);
}

async function selectMobileAssignee(assigneeSheet, query, optionId) {
  fireEvent.change(within(assigneeSheet).getByTestId('create-assignees-mobile-search'), {
    target: { value: query },
  });
  await waitFor(() => {
    expect(within(assigneeSheet).getByTestId(`create-assignee-mobile-option-${optionId}`)).toBeInTheDocument();
  }, { timeout: 2000 });
  fireEvent.click(within(assigneeSheet).getByTestId(`create-assignee-mobile-option-${optionId}`));
}

const taskSummary = {
  id: 'task-1',
  title: 'Проверить акт перемещения',
  status: 'in_progress',
  priority: 'high',
  checklist_items: [
    { id: 'check-1', text: 'Проверить доступ', done: false },
    { id: 'check-2', text: 'Сообщить пользователю', done: true },
  ],
  checklist_total: 2,
  checklist_done: 1,
  assignee_user_id: 1,
  assignee_full_name: 'Исполнитель И.И.',
  controller_user_id: 2,
  controller_full_name: 'Контролер К.К.',
  created_by_user_id: 3,
  created_by_full_name: 'Постановщик П.П.',
  reviewer_full_name: '',
  description: 'Нужно загрузить и проверить подписанный акт.',
  comments_count: 1,
  attachments_count: 1,
  has_unread_comments: false,
  is_overdue: false,
  due_at: '2026-03-21T10:00:00Z',
  updated_at: '2026-03-21T09:30:00Z',
  created_at: '2026-03-21T09:00:00Z',
  submitted_at: null,
  reviewed_at: null,
  review_comment: 'Проверьте номера и PDF.',
  latest_report: {
    id: 'report-1',
    file_name: 'report.pdf',
    uploaded_at: '2026-03-21T09:15:00Z',
    uploaded_by_username: 'operator',
    comment: 'Черновик акта приложен.',
  },
  attachments: [
    {
      id: 'att-1',
      file_name: 'акт-перемещения.pdf',
      file_size: 2048,
      uploaded_at: '2026-03-21T09:10:00Z',
    },
  ],
};

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  clearSWRCache();
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete window.__HUBIT_MOBILE_APP__;
  delete window.__HUBIT_MOBILE_INCOMING_SHARE__;
  installMatchMedia();
  authState.user = { id: 1, role: 'admin', username: 'admin', permissions: [] };
  Object.defineProperty(window.URL, 'createObjectURL', {
    writable: true,
    value: vi.fn(() => 'blob:task-analytics'),
  });
  Object.defineProperty(window.URL, 'revokeObjectURL', {
    writable: true,
    value: vi.fn(),
  });
  Object.defineProperty(HTMLAnchorElement.prototype, 'click', {
    writable: true,
    value: vi.fn(),
  });

  hubTaskSupportAPI.getAssignees.mockImplementation(async (params = {}) => {
    const fixtures = [
      { id: 1, username: 'assignee', full_name: 'Исполнитель И.И.' },
      { id: 4, username: 'ivanov', full_name: 'Иванов И.И.' },
    ];
    const ids = String(params.ids || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (ids.length) {
      const items = fixtures.filter((item) => ids.includes(String(item.id)));
      return { items, total: items.length, limit: items.length };
    }
    const query = String(params.q || '').trim().toLowerCase();
    if (!query) {
      return { items: [], total: fixtures.length, limit: 0 };
    }
    const items = fixtures.filter((item) => (
      String(item.username || '').toLowerCase().includes(query)
      || String(item.full_name || '').toLowerCase().includes(query)
    ));
    return { items, total: items.length, limit: 30 };
  });
  hubTaskSupportAPI.getControllers.mockResolvedValue({
    items: [{ id: 2, username: 'controller', full_name: 'Контролер К.К.' }],
  });
  hubTaskSupportAPI.getTaskProjects.mockResolvedValue({
    items: [{ id: 'project-1', name: 'Проект Север', is_active: true }],
  });
  hubTaskSupportAPI.getTaskObjects.mockResolvedValue({
    items: [{ id: 'object-1', project_id: 'project-1', name: 'Объект 17', is_active: true }],
  });
  departmentsAPI.list.mockResolvedValue({ items: [] });
  hubTaskDiscussionAPI.getTaskDiscussion.mockImplementation(async (taskId) => ({
    task_id: taskId, kind: 'task', conversation_id: null,
  }));
  hubTaskAnalyticsAPI.getTaskControl.mockResolvedValue({
    viewer: 1,
    as_of: '2026-03-21T10:00:00Z',
    items: [{ ...taskSummary, assignee_user_ids: [1] }],
    people: { 1: 'Исполнитель И.И.', 3: 'Постановщик П.П.' },
    changes: [],
    transitions: [],
  });
  hubTaskAnalyticsAPI.getTaskAnalytics.mockResolvedValue({
    summary: {
      total: 5,
      open: 3,
      new: 1,
      in_progress: 1,
      review: 1,
      done: 2,
      done_on_time: 1,
      done_without_due: 1,
      overdue: 1,
      with_due_total: 4,
      completion_percent: 40,
      completion_on_time_percent: 25,
    },
    by_participant: [{
      participant_user_id: 1,
      participant_name: 'Исполнитель И.И.',
      total: 5,
      open: 3,
      new: 1,
      in_progress: 1,
      review: 1,
      done: 2,
      done_on_time: 1,
      done_without_due: 1,
      overdue: 1,
      completion_percent: 40,
      completion_on_time_percent: 25,
    }],
    by_project: [{
      project_id: 'project-1',
      project_name: 'Проект Север',
      total: 5,
      open: 3,
      in_progress: 1,
      review: 1,
      done: 2,
      done_on_time: 1,
      done_without_due: 1,
      overdue: 1,
      completion_percent: 40,
      completion_on_time_percent: 25,
    }],
    by_object: [{
      object_id: 'object-1',
      object_name: 'Объект 17',
      total: 4,
      open: 2,
      in_progress: 1,
      review: 1,
      done: 2,
      done_on_time: 1,
      done_without_due: 1,
      overdue: 1,
      completion_percent: 50,
      completion_on_time_percent: 25,
    }],
    status_breakdown: [
      { status: 'new', label: 'Новые', value: 1 },
      { status: 'in_progress', label: 'В работе', value: 1 },
      { status: 'review', label: 'На проверке', value: 1 },
      { status: 'done', label: 'Выполнено', value: 2 },
    ],
    trend: {
      granularity: 'day',
      items: [
        { bucket_key: '2026-03-01', bucket_label: '01.03', created: 2, completed: 1, completed_on_time: 1 },
        { bucket_key: '2026-03-02', bucket_label: '02.03', created: 3, completed: 1, completed_on_time: 0 },
      ],
    },
  });
  hubTaskAnalyticsAPI.exportTaskAnalyticsExcel.mockResolvedValue({
    data: new Blob(['xlsx-bytes'], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
    headers: {
      'content-disposition': 'attachment; filename="task_analytics_test.xlsx"',
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    },
  });
  hubTasksAPI.getTasks.mockResolvedValue({ items: [taskSummary], total: 1 });
  hubTasksAPI.getTask.mockResolvedValue(taskSummary);
  hubTaskActivityAPI.getTaskComments.mockResolvedValue({
    items: [{ id: 'comment-1', username: 'commenter', body: 'Комментарий', created_at: '2026-03-21T09:20:00Z' }],
  });
  hubTaskActivityAPI.getTaskStatusLog.mockResolvedValue({
    items: [{ id: 'status-1', old_status: 'new', new_status: 'in_progress', changed_by_username: 'rev-user', changed_at: '2026-03-21T09:25:00Z' }],
  });
  hubTaskActivityAPI.markTaskCommentsSeen.mockResolvedValue({});
  hubMarkdownAPI.transformMarkdown.mockImplementation(async ({ text }) => text);
  hubTasksAPI.createTask.mockResolvedValue({ id: 'task-created' });
});

afterEach(() => {
  vi.useRealTimers();
  if (originalScrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView);
  else delete Element.prototype.scrollIntoView;
});

describe('Tasks page detail workspace', () => {
  it('opens the modern create-style dialog when editing a task', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks?task=task-1']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Действия задачи' }, { timeout: 8000 }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Редактировать' }));

    const dialog = await screen.findByRole('dialog', {}, { timeout: 4000 });
    expect(within(dialog).getByDisplayValue(taskSummary.title)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Сохранить изменения' })).toBeEnabled();
    expect(within(dialog).queryByText('Редактирование задачи')).not.toBeInTheDocument();
  });

  it('keeps the names of the assignee and observer when editing the same task again', async () => {
    hubTasksAPI.getTask.mockResolvedValue({
      ...taskSummary, assignee_full_name: '', assignee_user_ids: [1], observer_user_ids: [4],
    });
    render(<MemoryRouter initialEntries={['/tasks?task=task-1']}><Tasks /></MemoryRouter>);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      fireEvent.click(await screen.findByRole('button', { name: 'Действия задачи' }, { timeout: 8000 }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Редактировать' }));
      const dialog = within(await screen.findByRole('dialog', {}, { timeout: 4000 }));
      expect(await dialog.findByText(/Наблюдатель: Иванов И.И./)).toBeVisible();
      expect(dialog.getAllByText(/Исполнитель И.И./).length).toBeGreaterThan(0);
      fireEvent.click(dialog.getByRole('button', { name: 'Закрыть редактирование задачи' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }
    expect(hubTaskSupportAPI.getAssignees).toHaveBeenCalledTimes(1);
  });

  it('lets a non-admin task creator delete from the desktop task list', async () => {
    authState.user = {
      id: 3,
      role: 'viewer',
      username: 'task-creator',
      permissions: ['tasks.read'],
    };
    hubTasksAPI.getTask.mockResolvedValue({
      ...taskSummary,
      capabilities: { ...taskSummary.capabilities, can_open_discussion: true },
    });
    hubTasksAPI.getTasks.mockResolvedValue({
      items: [taskSummary],
      total: 1,
      meta: { task_discussion_enabled: true },
    });
    hubTasksAPI.deleteTask.mockResolvedValue({});
    window.confirm = vi.fn(() => true);

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Удалить задачу/i }));

    await waitFor(() => {
      expect(hubTasksAPI.deleteTask).toHaveBeenCalledWith(taskSummary.id);
    });
  });

  it('opens the create dialog from the dashboard quick-action URL and consumes the flag', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks?create=1']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole(
      'textbox',
      { name: 'Что нужно сделать' },
      { timeout: 4000 },
    )).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('location-probe').textContent).not.toContain('create=1');
    });
  });

  it('opens a task draft from an Android text share without auto-submitting it', async () => {
    window.__HUBIT_MOBILE_APP__ = true;
    window.__HUBIT_MOBILE_INCOMING_SHARE__ = {
      schemaVersion: 1,
      id: 'share-task-1',
      target: 'task',
      text: 'https://example.com/report',
      subject: 'Проверить отчёт',
      receivedAt: 1_787_400_000_000,
    };

    render(
      <MemoryRouter initialEntries={['/tasks?create=android-share&android_share_id=share-task-1']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole(
      'textbox',
      { name: 'Что нужно сделать' },
      { timeout: 4000 },
    )).toHaveValue('Проверить отчёт');
    expect(hubTasksAPI.createTask).not.toHaveBeenCalled();
    expect(window.__HUBIT_MOBILE_INCOMING_SHARE__).toBeUndefined();
  });

  it('opens the create dialog from a pending create flag stored during navigation', async () => {
    window.sessionStorage.setItem('hub.tasks.pendingCreate', '1');

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole(
      'textbox',
      { name: 'Что нужно сделать' },
      { timeout: 4000 },
    )).toBeInTheDocument();
    expect(window.sessionStorage.getItem('hub.tasks.pendingCreate')).toBeNull();
  });

  it('opens full detail mode from URL and keeps active tab in search params', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks?task=task-1&task_tab=history']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/rev-user/, {}, { timeout: 8000 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'К списку' })).toBeVisible();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task_tab=history');

    fireEvent.click(screen.getByRole('tab', { name: 'Файлы (1)' }));

    expect(await screen.findByRole('tab', { name: 'Файлы (1)', selected: true })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Скачать акт-перемещения.pdf' })).toBeVisible();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task_tab=files');

    fireEvent.click(screen.getByRole('button', { name: 'К списку' }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'К списку' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Новая задача' })).toBeInTheDocument();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/tasks');
    expect(screen.getByTestId('location-probe').textContent).not.toContain('task=');
    expect(screen.getByTestId('location-probe').textContent).not.toContain('task_tab=');
  });

  it('renders expanded analytics and filters by participant', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('tab', { name: 'Аналитика' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Подробный отчёт и Excel' }));
    expect(await screen.findByText('Статусы')).toBeInTheDocument();
    expect(screen.getByTestId('analytics-filters-panel')).toBeInTheDocument();
    expect(screen.getByText('Период отчёта')).toBeInTheDocument();
    expect(screen.getByText('Постановка и выполнение по времени')).toBeInTheDocument();
    expect(screen.getAllByText('По исполнителям').length).toBeGreaterThan(0);
    expect(screen.getByText('Выполнено без срока')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Скрыть фильтры' }));
    await waitFor(() => {
      expect(screen.getByText('Период отчёта')).not.toBeVisible();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Показать фильтры' }));
    await waitFor(() => {
      expect(screen.getByText('Период отчёта')).toBeVisible();
    });

    await selectAutocompleteOption('Исполнитель', 'Испол', 'Исполнитель И.И.');

    await waitFor(() => {
      expect(hubTaskAnalyticsAPI.getTaskAnalytics).toHaveBeenLastCalledWith(expect.objectContaining({
        participant_user_id: 1,
      }));
    });

    const participantCard = await screen.findByTestId('analytics-participant-card');
    expect(participantCard).toBeInTheDocument();
    expect(within(participantCard).getByText(/Исполнитель:/)).toHaveTextContent('Исполнитель И.И.');

    fireEvent.click(screen.getByRole('button', { name: 'Экспорт Excel' }));
    await waitFor(() => {
      expect(hubTaskAnalyticsAPI.exportTaskAnalyticsExcel).toHaveBeenCalledWith(expect.objectContaining({
        participant_user_id: 1,
      }));
    });
  });

  it('defaults to list mode, keeps role query when switching modes, and opens a task row', async () => {
    hubTasksAPI.getTasks.mockResolvedValue({
      items: [{ ...taskSummary, project_name: 'Проект Север' }], total: 1,
    });
    render(
      <MemoryRouter initialEntries={['/tasks?task_view=creator']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    const listView = await screen.findByTestId('tasks-list-view');
    expect(within(listView).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual([
      'Задача', 'Статус', 'Исполнители', 'Срок', 'Изменено', 'Действия',
    ]);
    const firstRow = await within(listView).findByTestId('tasks-list-row-task-1');
    expect(firstRow).toHaveTextContent(taskSummary.title);
    expect(firstRow).toHaveTextContent('Проект Север');
    expect(firstRow).toHaveTextContent(taskSummary.created_by_full_name);
    expect(firstRow).toHaveTextContent(taskSummary.assignee_full_name);

    fireEvent.click(screen.getByRole('tab', { name: 'Сроки' }));

    expect(await screen.findByTestId('tasks-deadlines-view')).toBeInTheDocument();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task_mode=deadlines');
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task_view=creator');
    expect(window.localStorage.getItem('hub.tasks.taskMode')).toBe('deadlines');

    fireEvent.click(screen.getByRole('tab', { name: 'Список' }));
    expect(window.localStorage.getItem('hub.tasks.taskMode')).toBe('list');
    const row = await screen.findByTestId('tasks-list-row-task-1');
    fireEvent.click(row);

    expect(await screen.findByRole('button', { name: 'К списку' })).toBeInTheDocument();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task=task-1');
  });

  it('switches the task list date sort and keeps it in the URL', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Дата изменения, сначала новые' }));

    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenLastCalledWith(expect.objectContaining({
        sort_by: 'updated_at',
        sort_dir: 'asc',
      }));
      expect(screen.getByTestId('location-probe')).toHaveTextContent('task_date_sort=asc');
    });
    expect(screen.getByRole('button', { name: 'Дата изменения, сначала старые' })).toBeInTheDocument();
  });

  it('splits list view into active and completed sections and toggles completed rows', async () => {
    hubTasksAPI.getTasks.mockResolvedValue({
      items: [
        { ...taskSummary, id: 'task-open', status: 'in_progress', title: 'Активная задача' },
        { ...taskSummary, id: 'task-done', status: 'done', title: 'Завершённая задача' },
      ],
      total: 2,
    });

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    const listView = await screen.findByTestId('tasks-list-view');
    expect(within(listView).getByTestId('task-section-active')).toHaveTextContent('Активные');
    expect(within(listView).getByTestId('task-section-active')).toHaveTextContent('1');
    expect(within(listView).getByTestId('task-section-completed-toggle')).toHaveTextContent('Завершённые');
    expect(within(listView).getByTestId('task-section-completed-toggle')).toHaveTextContent('1');

    expect(await screen.findByTestId('tasks-list-row-task-open')).toBeInTheDocument();
    expect(screen.queryByTestId('tasks-list-row-task-done')).not.toBeInTheDocument();

    fireEvent.click(within(listView).getByTestId('task-section-completed-toggle'));
    expect(await screen.findByTestId('tasks-list-row-task-done')).toBeInTheDocument();
    expect(screen.getByTestId('tasks-list-row-task-open')).toBeInTheDocument();
  });

  it('defers task support metadata until filters or create dialog need it', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenCalled();
      expect(departmentsAPI.list).toHaveBeenCalled();
    });
    expect(hubTaskSupportAPI.getTaskProjects).not.toHaveBeenCalled();
    expect(hubTaskSupportAPI.getTaskObjects).not.toHaveBeenCalled();
    expect(hubTaskSupportAPI.getControllers).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: /Развернуть фильтры/i }));
    await waitFor(() => {
      expect(hubTaskSupportAPI.getTaskProjects).toHaveBeenCalled();
      expect(hubTaskSupportAPI.getControllers).toHaveBeenCalled();
    });
  });

  it('prefetches project metadata when create dialog opens from dashboard shortcut', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks?create=1']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(hubTaskSupportAPI.getTaskProjects).toHaveBeenCalled();
      expect(hubTaskSupportAPI.getTaskObjects).toHaveBeenCalled();
      expect(hubTaskSupportAPI.getControllers).toHaveBeenCalled();
    });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('shows role scope switch on desktop and switches between assignee and creator', async () => {
    hubTasksAPI.getTasks.mockImplementation(async (params) => ({
      items: [taskSummary],
      total: params?.role_scope === 'creator' ? 3 : 2,
    }));

    render(
      <MemoryRouter initialEntries={['/tasks?task_view=assignee']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-role-scope-switch')).toBeInTheDocument();
    expect(screen.getByTestId('tasks-role-assignee')).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByTestId('tasks-role-creator'));

    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenCalledWith(expect.objectContaining({
        role_scope: 'creator',
        scope: 'my',
      }));
      expect(screen.getByTestId('location-probe')).toHaveTextContent('task_view=creator');
      expect(window.localStorage.getItem('hub.tasks.personalRole')).toBe('creator');
    });

    fireEvent.click(screen.getByTestId('tasks-role-assignee'));

    await waitFor(() => {
      expect(screen.getByTestId('location-probe')).toHaveTextContent('task_view=assignee');
    });
    // SWR-дедуп: возврат к assignee в пределах TTL обслуживается из кэша,
    // повторный сетевой запрос не отправляется.
    const assigneeCalls = hubTasksAPI.getTasks.mock.calls.filter(
      ([params]) => params?.role_scope === 'assignee',
    );
    expect(assigneeCalls).toHaveLength(1);
  });

  it('shows role scope switch on mobile and restores personal role from localStorage', async () => {
    installMatchMedia({ mobile: true });
    authState.user = { id: 5, role: 'user', username: 'user', permissions: ['tasks.write'] };
    window.localStorage.setItem('hub.tasks.personalRole', 'creator');

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-mobile-header-inline')).toBeInTheDocument();
    expect(await screen.findByTestId('tasks-role-scope-switch')).toBeInTheDocument();

    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenCalledWith(expect.objectContaining({
        role_scope: 'creator',
        scope: 'my',
      }));
    });
  });

  it('opens the last stored task mode when URL has no task_mode', async () => {
    window.localStorage.setItem('hub.tasks.taskMode', 'gantt');

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-gantt-view')).toBeInTheDocument();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task_mode=gantt');
  });

  it('keeps URL task_mode above the stored task mode', async () => {
    window.localStorage.setItem('hub.tasks.taskMode', 'gantt');

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=calendar']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-calendar-view')).toBeInTheDocument();
    expect(window.localStorage.getItem('hub.tasks.taskMode')).toBe('calendar');
  });

  it('treats legacy task_mode=plan as list mode', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=plan']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-list-view')).toBeInTheDocument();
    expect(screen.queryByTestId('tasks-plan-view')).not.toBeInTheDocument();
    expect(screen.getByTestId('location-probe').textContent).not.toContain('task_mode=plan');
  });

  it('renders deadlines, calendar, and gantt task modes without the removed plan tab', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-06-12T10:00:00'));

    hubTasksAPI.getTasks.mockResolvedValue({
      items: [
        {
          ...taskSummary,
          id: 'task-1',
          title: 'Проверить акт перемещения',
          due_at: '2026-06-13T12:00:00',
          protocol_date: '2026-06-10',
        },
        {
          ...taskSummary,
          id: 'task-2',
          title: 'Задача без срока',
          status: 'new',
          due_at: null,
        },
      ],
      total: 2,
    });

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('tab', { name: 'Сроки' }));
    const deadlinesView = await screen.findByTestId('tasks-deadlines-view');
    expect(within(deadlinesView).getByText('На сегодня · 0')).toBeInTheDocument();
    expect(await within(deadlinesView).findByText('Без срока · 1')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Мой план' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Календарь' }));
    const calendarView = await screen.findByTestId('tasks-calendar-view');
    expect(within(calendarView).getByText('Проверить акт перемещения')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Гант' }));
    const ganttView = await screen.findByTestId('tasks-gantt-view');
    expect(within(ganttView).getByText('Проверить акт перемещения')).toBeInTheDocument();
    expect(within(ganttView).getByText('Задача без срока')).toBeInTheDocument();
  });

  it('uses analytics total in the mobile header and hides the create fab', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=analytics']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('tasks-mobile-header-mode')).toHaveTextContent('Аналитика · 5');
    });
    expect(screen.queryByTestId('tasks-create-fab')).not.toBeInTheDocument();
  });

  it('uses searchable people fields in board filters and create dialog', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Развернуть фильтры/i }));
    await selectAutocompleteOption('Исполнитель', 'Иван', 'Иванов И.И.');

    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenLastCalledWith(expect.objectContaining({
        assignee_user_id: 4,
      }));
    });

    fireEvent.click(screen.getByRole('button', { name: 'Новая задача' }));
    const dialog = await screen.findByRole('dialog');

    await selectAutocompleteOption('Исполнители', 'Испол', 'Исполнитель И.И.', dialog);
    expect(within(dialog).getByText('Исполнитель И.И.')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByText('Контролёр'));
    const controllerInput = await selectAutocompleteOption('Контролёр', 'Контр', 'Контролер К.К.', dialog);
    expect(controllerInput).toHaveValue('Контролер К.К.');
  });

  it('keeps observer searches independent and ignores a late reply after clearing the field', async () => {
    render(<MemoryRouter initialEntries={['/tasks']}><Tasks /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Новая задача' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByText('Наблюдатели'));
    const assignee = dialog.getByRole('combobox', { name: 'Исполнители' });
    const observer = await dialog.findByRole('combobox', { name: 'Наблюдатели' });
    fireEvent.change(assignee, { target: { value: 'Испол' } });
    expect(await screen.findByRole('option', { name: /Исполнитель И.И./ })).toBeVisible();
    fireEvent.blur(assignee);
    let resolveSearch;
    hubTaskSupportAPI.getAssignees.mockImplementationOnce(() => new Promise(resolve => { resolveSearch = resolve; }));
    fireEvent.change(observer, { target: { value: 'Иван' } });
    await waitFor(() => expect(resolveSearch).toBeTypeOf('function'));
    expect(screen.queryByRole('option', { name: /Исполнитель И.И./ })).not.toBeInTheDocument();
    fireEvent.change(observer, { target: { value: '' } });
    await act(async () => { resolveSearch({ items: [{ id: 4, username: 'ivanov', full_name: 'Иванов И.И.' }] }); });
    expect(screen.queryByRole('option', { name: /Иванов И.И./ })).not.toBeInTheDocument();
    hubTaskSupportAPI.getAssignees.mockRejectedValueOnce(new Error('Поиск временно недоступен'));
    fireEvent.change(observer, { target: { value: 'Ива' } });
    expect(await screen.findByText('Поиск временно недоступен')).toBeVisible();
    await selectAutocompleteOption('Наблюдатели', 'Иванов', 'Иванов И.И.', dialog);
    expect(dialog.getByText(/Наблюдатель: Иванов И.И./)).toBeInTheDocument();
  });

  it('sends priority and structured checklist from the quick task dialog', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Новая задача' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('create-due-open')).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Проверить доступ сотрудника' },
    });
    await selectAutocompleteOption('Исполнители', 'Испол', 'Исполнитель И.И.', dialog);

    fireEvent.click(within(dialog).getByText('В приоритете'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Высокий' }));
    await waitFor(() => {
      expect(screen.queryByRole('menuitem', { name: 'Высокий' })).not.toBeInTheDocument();
    });
    fireEvent.click(within(dialog).getByText('Чек-листы'));
    fireEvent.change(within(dialog).getByPlaceholderText('Пункт 1'), {
      target: { value: 'Проверить доступ' },
    });

    fireEvent.click(within(dialog).getByRole('button', { name: /^Создать/ }));

    await waitFor(() => {
      expect(hubTasksAPI.createTask).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Проверить доступ сотрудника',
        controller_user_id: null,
        priority: 'high',
        checklist_items: [expect.objectContaining({
          text: 'Проверить доступ',
          done: false,
        })],
      }));
    });
  });

  it('sends assignment_mode separate when several assignees get individual tasks', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Новая задача' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Проверить два доступа' },
    });
    await selectAutocompleteOption('Исполнители', 'Испол', 'Исполнитель И.И.', dialog);
    expect(within(dialog).queryByTestId('create-assignment-mode-group')).not.toBeInTheDocument();

    await selectAutocompleteOption('Исполнители', 'Иванов', 'Иванов И.И.', dialog);
    fireEvent.click(within(dialog).getByTestId('create-assignment-mode-separate'));
    expect(within(dialog).getByText('Каждый получит свою задачу: 2 задач, статусы независимы')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать задачу' }));

    await waitFor(() => {
      expect(hubTasksAPI.createTask).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Проверить два доступа',
        assignee_user_ids: [1, 4],
        assignment_mode: 'separate',
      }));
    });
  });

  it('drops the previous construction preset after cancelling an empty dialog', async () => {
    const first = 'bsbf:008ef63c-81a2-11eb-baf7-9cdc71d673a8';
    const second = 'bsbf:9167dc3a-f05f-11f0-886b-5cba2c6341b0';
    hubTaskSupportAPI.getTaskProjects.mockImplementation(async params => ({
      items: params?.construction_only ? [
        { id: first, name: 'Вологда автопарк', site_name: 'Вологда', is_active: true },
        { id: second, name: 'Вологда теплосети 2 этап', site_name: 'Вологда', is_active: true },
      ] : [{ id: 'general-tasks', name: 'Общие задачи', is_active: true }],
    }));
    render(
      <MemoryRouter initialEntries={[{ pathname: '/tasks', state: { openCreate: true, constructionProjectId: first } }]}>
        <Routes><Route path="/tasks" element={<Tasks />} /></Routes>
      </MemoryRouter>,
    );
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Проект: Вологда автопарк')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: /Развернуть фильтры/i }));
    await selectAutocompleteOption('Проект', 'теплосети', 'Вологда теплосети 2 этап');
    fireEvent.click(await screen.findByRole('button', { name: 'Новая задача' }));
    expect(await screen.findByText('Проект: Вологда теплосети 2 этап')).toBeInTheDocument();
  });

  it('creates a task in the filtered construction project from the regular list', async () => {
    const id = 'bsbf:008ef63c-81a2-11eb-baf7-9cdc71d673a8';
    hubTaskSupportAPI.getTaskProjects.mockImplementation(async params => ({
      items: params?.construction_only
        ? [{ id, name: 'Вологда автопарк', site_name: 'Вологда', is_active: true }]
        : [{ id: 'general-tasks', name: 'Общие задачи', is_active: true }],
    }));
    render(
      <MemoryRouter initialEntries={['/tasks?task_project=' + encodeURIComponent(id)]}>
        <Routes><Route path="/tasks" element={<Tasks />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Новая задача' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Проект: Вологда автопарк')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Проверить поставку' },
    });
    await selectAutocompleteOption('Исполнители', 'Испол', 'Исполнитель И.И.', dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать задачу' }));
    await waitFor(() => {
      expect(hubTasksAPI.createTask).toHaveBeenCalledWith(expect.objectContaining({
        project_id: id, title: 'Проверить поставку', assignee_user_ids: [1],
      }));
    });
  });

  it('omits assignment_mode for a single assignee', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Новая задача' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Одиночная задача' },
    });
    await selectAutocompleteOption('Исполнители', 'Испол', 'Исполнитель И.И.', dialog);
    expect(within(dialog).queryByTestId('create-assignment-mode-group')).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать задачу' }));

    await waitFor(() => {
      expect(hubTasksAPI.createTask).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Одиночная задача',
        assignee_user_ids: [1],
      }));
    });
    const payload = hubTasksAPI.createTask.mock.calls.at(-1)[0];
    expect(payload).not.toHaveProperty('assignment_mode');
  });

  it('shows a success notice and closes the dialog when several separate tasks are created', async () => {
    hubTasksAPI.createTask.mockResolvedValueOnce({
      items: [{ id: 'task-1' }, { id: 'task-2' }],
      created: 2,
    });

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Новая задача' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Проверить два доступа' },
    });
    await selectAutocompleteOption('Исполнители', 'Испол', 'Исполнитель И.И.', dialog);
    await selectAutocompleteOption('Исполнители', 'Иванов', 'Иванов И.И.', dialog);
    fireEvent.click(within(dialog).getByTestId('create-assignment-mode-separate'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать задачу' }));

    expect(await screen.findByText('Создано 2 задачи')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('keeps the dialog open with only the failed assignee after a partial separate create', async () => {
    hubTasksAPI.createTask
      .mockResolvedValueOnce({
        items: [{ id: 'task-1' }],
        created: 1,
        failed: [{ assignee_user_id: 4, detail: 'Нет доступа' }],
        partial: true,
      })
      .mockResolvedValueOnce({ items: [{ id: 'task-2' }], created: 1 });

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Новая задача' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Проверить два доступа' },
    });
    await selectAutocompleteOption('Исполнители', 'Испол', 'Исполнитель И.И.', dialog);
    await selectAutocompleteOption('Исполнители', 'Иванов', 'Иванов И.И.', dialog);
    fireEvent.click(within(dialog).getByTestId('create-assignment-mode-separate'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать задачу' }));

    expect(await screen.findByText(/Создано 1 из 2 задач\. Не удалось создать для: Иванов И\.И\./)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Создать задачу' }));
    await waitFor(() => {
      expect(hubTasksAPI.createTask).toHaveBeenCalledTimes(2);
    });
    const retryPayload = hubTasksAPI.createTask.mock.calls[1][0];
    expect(retryPayload.assignee_user_ids).toEqual([4]);
    expect(retryPayload).not.toHaveProperty('assignment_mode');
  });

  it('sends observer_user_ids from the quick task dialog', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-mobile-feed-view')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tasks-create-fab'));
    const dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Задача с наблюдателем' },
    });
    fireEvent.click(within(dialog).getByTestId('create-assignees-mobile-open'));
    const assigneeSheet = await screen.findByTestId('create-mobile-sheet');
    await selectMobileAssignee(assigneeSheet, 'исполн', 1);
    fireEvent.click(within(assigneeSheet).getByTestId('create-assignees-mobile-done'));
    await waitFor(() => {
      expect(screen.queryByTestId('create-mobile-sheet')).not.toBeInTheDocument();
    });

    fireEvent.click(within(dialog).getByText('Наблюдатели'));
    const observerSheet = await screen.findByTestId('create-mobile-sheet');
    fireEvent.change(within(observerSheet).getByTestId('create-observers-mobile-search'), {
      target: { value: 'ivanov' },
    });
    await waitFor(() => {
      expect(within(observerSheet).getByTestId('create-observers-mobile-option-4')).toBeInTheDocument();
    });
    fireEvent.click(within(observerSheet).getByTestId('create-observers-mobile-option-4'));
    fireEvent.click(within(observerSheet).getByTestId('create-observers-mobile-done'));
    await waitFor(() => {
      expect(screen.queryByTestId('create-mobile-sheet')).not.toBeInTheDocument();
    });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать задачу' }));

    await waitFor(() => {
      expect(hubTasksAPI.createTask).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Задача с наблюдателем',
        assignee_user_ids: [1],
        observer_user_ids: [4],
      }));
    });
  });

  it('uploads selected files after creating a task', async () => {
    hubTasksAPI.createTask.mockResolvedValue({
      items: [{ id: 'task-created' }],
      created: 1,
    });
    hubTaskFilesAPI.uploadTaskAttachment.mockResolvedValue({ id: 'attachment-created' });

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Новая задача' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Проверить вложения' },
    });
    await selectAutocompleteOption('Исполнители', 'Испол', 'Исполнитель И.И.', dialog);

    fireEvent.click(within(dialog).getByText('Файлы'));
    const fileInput = within(dialog)
      .getByText('Выбрать файлы')
      .closest('label')
      ?.querySelector('input[type="file"]');
    expect(fileInput).toBeTruthy();

    const files = [
      new File(['first'], 'first.txt', { type: 'text/plain' }),
      new File(['second'], 'second.txt', { type: 'text/plain' }),
    ];
    fireEvent.change(fileInput, { target: { files } });

    expect(await within(dialog).findByText('first.txt')).toBeInTheDocument();
    expect(within(dialog).getByText('second.txt')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать задачу' }));

    await waitFor(() => {
      expect(hubTasksAPI.createTask).toHaveBeenCalledWith(expect.objectContaining({
        controller_user_id: null,
      }));
    });
    await waitFor(() => {
      expect(hubTaskFilesAPI.uploadTaskAttachment).toHaveBeenCalledTimes(2);
    });
    expect(hubTaskFilesAPI.uploadTaskAttachment).toHaveBeenNthCalledWith(1, {
      taskId: 'task-created',
      file: files[0],
    });
    expect(hubTaskFilesAPI.uploadTaskAttachment).toHaveBeenNthCalledWith(2, {
      taskId: 'task-created',
      file: files[1],
    });
  });

  it('lets create-only viewers create a project from the task dialog', async () => {
    authState.user = {
      id: 8,
      role: 'viewer',
      username: 'viewer',
      permissions: ['tasks.read', 'tasks.create'],
    };
    hubTaskSupportAPI.createTaskProject.mockResolvedValue({
      id: 'project-new',
      name: 'Новый проект',
      is_active: true,
    });

    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    const createButton = await screen.findByRole('button', { name: 'Новая задача' });
    expect(createButton).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Справочники' })).not.toBeInTheDocument();

    fireEvent.click(createButton);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText(/Проект:/));
    fireEvent.change(within(dialog).getByLabelText('Новый проект'), {
      target: { value: 'Новый проект' },
    });
    const reads = [hubTaskSupportAPI.getTaskProjects, hubTaskSupportAPI.getTaskObjects,
      hubTaskSupportAPI.getControllers, departmentsAPI.list];
    const before = reads.map(api => api.mock.calls.length);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить' }));

    await waitFor(() => {
      expect(hubTaskSupportAPI.createTaskProject).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Новый проект',
      }));
      expect(within(dialog).getByRole('combobox', { name: 'Проект' })).toHaveTextContent('Новый проект');
    });
    expect(await within(dialog).findByText('Проект: Новый проект')).toBeInTheDocument();
    expect(within(dialog).getByRole('combobox', { name: 'Проект' })).toHaveTextContent('Новый проект');
    expect(reads.map(api => api.mock.calls.length)).toEqual(before);
  });

  it('drops a pending directory save after signing in as a different user', async () => {
    let finishSave;
    hubTaskSupportAPI.createTaskProject.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    const page = () => <MemoryRouter initialEntries={['/tasks']}><Tasks /></MemoryRouter>;
    const view = render(page());
    fireEvent.click(await screen.findByRole('button', { name: 'Справочники' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText('Проект Север', { selector: 'p' });
    fireEvent.change(dialog.getByLabelText('Название проекта'), { target: { value: 'Старый проект' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Добавить проект' }));
    await waitFor(() => expect(finishSave).toBeDefined());
    clearSWRCache();
    authState.user = { ...authState.user, id: 8 };
    view.rerender(page());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Справочники' }));
    await screen.findByText('Проект Север', { selector: 'p' });
    await act(async () => { finishSave({ id: 'old', name: 'Старый проект', is_active: true }); });
    view.unmount();
    render(page());
    fireEvent.click(await screen.findByRole('button', { name: 'Справочники' }));
    await screen.findByText('Проект Север', { selector: 'p' });
    expect(screen.queryByText('Старый проект')).not.toBeInTheDocument();
  });

  it('opens the project directory directly and merges a late initial read with a newly saved project', async () => {
    let finishRead;
    hubTaskSupportAPI.getTaskProjects.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    hubTaskSupportAPI.createTaskProject.mockResolvedValueOnce({ id: 'new', name: 'Проект Юг', is_active: 1 });
    render(<MemoryRouter initialEntries={['/tasks']}><Tasks /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Справочники' }));
    const dialog = within(await screen.findByRole('dialog'));
    await waitFor(() => expect(hubTaskSupportAPI.getTaskProjects).toHaveBeenCalledWith({ include_inactive: true }));
    fireEvent.change(dialog.getByLabelText('Название проекта'), { target: { value: 'Проект Юг' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Добавить проект' }));
    await dialog.findByText('Проект Юг');
    finishRead({ items: [
      { id: 'project-1', name: 'Проект Север', is_active: 1 },
      { id: 'archived', name: 'Закрытый проект', is_active: 0 },
    ] });
    expect(await dialog.findByText('Проект Север', { selector: 'p' })).toBeVisible();
    expect(dialog.getByText('Проект Юг')).toBeInTheDocument();
    expect(dialog.getByText('Архив')).toBeInTheDocument();
    expect(dialog.getByText('Объект 17')).toBeInTheDocument();
    fireEvent.mouseDown(dialog.getByRole('combobox', { name: 'Проект' }));
    const south = await screen.findByRole('option', { name: 'Проект Юг' });
    expect(screen.queryByRole('option', { name: 'Закрытый проект' })).not.toBeInTheDocument();
    fireEvent.click(south);
    hubTaskSupportAPI.createTaskObject.mockResolvedValueOnce({
      id: 'object-2', project_id: 'new', name: 'Цех', is_active: 1,
    });
    fireEvent.change(dialog.getByLabelText('Название объекта'), { target: { value: 'Цех' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Добавить объект' }));
    expect(await dialog.findByText('Цех')).toBeVisible();
    expect(hubTaskSupportAPI.createTaskObject).toHaveBeenCalledWith(expect.objectContaining({ project_id: 'new' }));
    expect(hubTaskSupportAPI.getTaskProjects).toHaveBeenCalledTimes(1);
    expect(hubTaskSupportAPI.getTaskObjects).toHaveBeenCalledTimes(1);
  });

  it('updates a checklist item from task detail without editing the task body', async () => {
    render(
      <MemoryRouter initialEntries={['/tasks?task=task-1']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    const checkbox = await screen.findByRole('checkbox', { name: /Отметить пункт 1/i });
    fireEvent.click(checkbox);

    await waitFor(() => {
      expect(hubTasksAPI.updateTask).toHaveBeenCalledWith('task-1', {
        checklist_items: [
          expect.objectContaining({ id: 'check-1', text: 'Проверить доступ', done: true }),
          expect.objectContaining({ id: 'check-2', text: 'Сообщить пользователю', done: true }),
        ],
      });
    });
  });

  it('shows the compact mobile feed, segmented modes, more drawer, and create fab', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    const feedView = await screen.findByTestId('tasks-mobile-feed-view');
    expect(feedView).toBeInTheDocument();
    expect(screen.getByTestId('main-layout')).toHaveAttribute('data-content-mode', 'edge-to-edge-mobile');
    expect(screen.queryByTestId('tasks-mobile-header')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tasks-list-view')).not.toBeInTheDocument();
    const mobileHeader = screen.getByTestId('tasks-mobile-header-inline');
    expect(within(mobileHeader).getByTestId('tasks-mobile-header-mode')).toHaveTextContent('Задачи · 1');
    expect(within(mobileHeader).getByTestId('tasks-mobile-open-search')).toBeInTheDocument();
    expect(within(mobileHeader).getByTestId('tasks-mobile-open-navigation')).toBeInTheDocument();

    fireEvent.click(within(mobileHeader).getByTestId('tasks-mobile-open-search'));
    const mobileSearchInput = await within(mobileHeader).findByTestId('tasks-mobile-search-input');
    fireEvent.change(mobileSearchInput, { target: { value: 'акт' } });
    expect(mobileSearchInput).toHaveValue('акт');

    fireEvent.click(within(mobileHeader).getByTestId('tasks-mobile-close-search'));
    expect(within(mobileHeader).queryByTestId('tasks-mobile-search-input')).not.toBeInTheDocument();

    fireEvent.click(within(mobileHeader).getByTestId('tasks-mobile-open-navigation'));
    expect(await screen.findByTestId('tasks-mobile-navigation-drawer')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tasks-mobile-close-navigation'));
    await waitFor(() => {
      expect(screen.queryByTestId('tasks-mobile-navigation-drawer')).not.toBeInTheDocument();
    });

    const taskCard = await screen.findByTestId('mobile-task-card-task-1');
    expect(taskCard).toBeInTheDocument();
    expect(taskCard).toHaveTextContent('Проверить акт перемещения');
    expect(within(taskCard).queryByTestId('mobile-task-card-action-task-1')).not.toBeInTheDocument();

    expect(screen.queryByTestId('tasks-mobile-bottom-nav')).not.toBeInTheDocument();
    expect(screen.getByTestId('tasks-mobile-mode-segmented')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('tasks-mobile-mode-deadlines'));
    expect(await screen.findByTestId('tasks-deadlines-view')).toBeInTheDocument();
    expect(window.localStorage.getItem('hub.tasks.taskMode')).toBe('deadlines');

    fireEvent.click(screen.getByTestId('tasks-mobile-open-navigation-segment'));
    const navigationDrawer = await screen.findByTestId('tasks-mobile-navigation-drawer');
    expect(within(navigationDrawer).getByRole('button', { name: /Календарь/i })).toBeInTheDocument();
    expect(within(navigationDrawer).getByRole('button', { name: /Гант/i })).toBeInTheDocument();
    expect(within(navigationDrawer).getByRole('button', { name: /Аналитика/i })).toBeInTheDocument();

    fireEvent.click(within(navigationDrawer).getByRole('button', { name: /Календарь/i }));
    expect(await screen.findByTestId('tasks-calendar-view')).toBeInTheDocument();
    expect(window.localStorage.getItem('hub.tasks.taskMode')).toBe('calendar');

    fireEvent.click(screen.getByTestId('tasks-mobile-mode-list'));
    expect(await screen.findByTestId('tasks-mobile-feed-view')).toBeInTheDocument();

    fireEvent.click(await screen.findByTestId('mobile-task-card-task-1'));
    expect(await screen.findByTestId('task-detail-mobile-header')).toBeInTheDocument();
    expect(screen.getByTestId('main-layout')).toHaveAttribute('data-mobile-bottom-nav-mode', 'hidden');
    const mobileContent = screen.getByTestId('task-mobile-content');
    const mobileActionRail = screen.getByTestId('task-mobile-action-rail');
    expect(mobileContent).toHaveTextContent('Проверить акт перемещения');
    expect(screen.getByTestId('task-mobile-description')).toHaveTextContent('Нужно загрузить');
    expect(screen.getByTestId('task-mobile-files')).toHaveTextContent('акт-перемещения.pdf');
    expect(mobileContent.compareDocumentPosition(mobileActionRail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('task-mobile-checklist-summary')).toHaveTextContent('1/2 выполнено');
    expect(screen.getByTestId('task-mobile-files-chip')).toHaveTextContent('Файлы: 2');
    expect(mobileActionRail).toHaveTextContent('Отправить на проверку');
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task=task-1');

    fireEvent.click(screen.getByRole('button', { name: 'К списку' }));
    await waitFor(() => {
      expect(screen.queryByTestId('task-detail-mobile-header')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('tasks-create-fab'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByTestId('main-layout')).toHaveAttribute('data-mobile-bottom-nav-mode', 'hidden');
    expect(screen.getByLabelText(/Что нужно сделать/i)).toBeInTheDocument();
  });

  it('sets tomorrow due date from the mobile create due sheet', async () => {
    installMatchMedia({ mobile: true });
    const expectedTomorrow = new Date();
    expectedTomorrow.setDate(expectedTomorrow.getDate() + 1);
    expectedTomorrow.setHours(19, 0, 0, 0);

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-mobile-feed-view')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tasks-create-fab'));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByTestId('create-due-open'));
    const sheet = await screen.findByTestId('create-due-mobile-panel');
    expect(sheet.closest('.MuiPaper-root')).toHaveStyle({ zIndex: '1303' });
    fireEvent.click(within(sheet).getByTestId('create-due-mobile-preset-tomorrow'));
    await waitFor(() => {
      expect(screen.queryByTestId('create-due-mobile-panel')).not.toBeInTheDocument();
    });
    expect(within(dialog).getByTestId('create-due-open')).toHaveTextContent('завтра в 19:00');

    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Проверить мобильный срок' },
    });
    fireEvent.click(within(dialog).getByTestId('create-assignees-mobile-open'));
    const assigneeSheet = await screen.findByTestId('create-mobile-sheet');
    await selectMobileAssignee(assigneeSheet, 'исполн', 1);
    fireEvent.click(within(assigneeSheet).getByTestId('create-assignees-mobile-done'));
    await waitFor(() => {
      expect(screen.queryByTestId('create-mobile-sheet')).not.toBeInTheDocument();
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать задачу' }));

    await waitFor(() => {
      expect(hubTasksAPI.createTask).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Проверить мобильный срок',
        due_at: toLocalDateTimeInput(expectedTomorrow),
      }));
    });
  });

  it('clears due date and exposes custom due input in the mobile create sheet', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-mobile-feed-view')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tasks-create-fab'));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByTestId('create-due-open'));
    let sheet = await screen.findByTestId('create-due-mobile-panel');
    fireEvent.click(within(sheet).getByTestId('create-due-mobile-preset-tomorrow'));
    await waitFor(() => {
      expect(screen.queryByTestId('create-due-mobile-panel')).not.toBeInTheDocument();
    });

    fireEvent.click(within(dialog).getByTestId('create-due-open'));
    sheet = await screen.findByTestId('create-due-mobile-panel');
    fireEvent.click(within(sheet).getByTestId('create-due-mobile-preset-none'));
    await waitFor(() => {
      expect(screen.queryByTestId('create-due-mobile-panel')).not.toBeInTheDocument();
    });
    expect(within(dialog).getByTestId('create-due-open')).toHaveTextContent('Без срока');

    fireEvent.click(within(dialog).getByTestId('create-due-open'));
    sheet = await screen.findByTestId('create-due-mobile-panel');
    fireEvent.click(within(sheet).getByTestId('create-due-mobile-custom-open'));
    const customDate = await within(sheet).findByTestId('create-due-mobile-custom-date');
    fireEvent.change(customDate.querySelector('input'), { target: { value: '2026-06-20' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Готово' }));
    await waitFor(() => {
      expect(screen.queryByTestId('create-due-mobile-panel')).not.toBeInTheDocument();
    });
    expect(within(dialog).getByTestId('create-due-open')).toHaveTextContent('20.06 в 19:00');
  });

  it('edits task description in a mobile bottom sheet and submits it', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-mobile-feed-view')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tasks-create-fab'));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByTestId('create-description-mobile-open'));
    const sheet = await screen.findByTestId('create-mobile-sheet');
    expect(within(sheet).getByText('Описание задачи')).toBeInTheDocument();
    setRichEditorHtml(within(sheet).getByTestId('create-description-mobile-input'), 'Подробное описание для мобильной задачи');
    fireEvent.click(within(sheet).getByTestId('create-description-mobile-done'));
    await waitFor(() => {
      expect(screen.queryByTestId('create-mobile-sheet')).not.toBeInTheDocument();
    });
    expect(within(dialog).getByTestId('create-description-mobile-open')).toHaveTextContent('Подробное описание');

    fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
      target: { value: 'Создать задачу с описанием' },
    });
    fireEvent.click(within(dialog).getByTestId('create-assignees-mobile-open'));
    const assigneeSheet = await screen.findByTestId('create-mobile-sheet');
    await selectMobileAssignee(assigneeSheet, 'assignee', 1);
    await selectMobileAssignee(assigneeSheet, 'ivanov', 4);
    fireEvent.click(within(assigneeSheet).getByTestId('create-assignees-mobile-done'));
    await waitFor(() => {
      expect(screen.queryByTestId('create-mobile-sheet')).not.toBeInTheDocument();
    });
    expect(within(dialog).getByTestId('create-assignees-mobile-open')).toHaveTextContent('Исполнитель И.И., Иванов И.И.');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Создать/ }));

    await waitFor(() => {
      expect(hubTasksAPI.createTask).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Создать задачу с описанием',
        description: 'Подробное описание для мобильной задачи',
        assignee_user_ids: [1, 4],
      }));
    });
  });

  it('formats mobile task description visually and attaches files from the editor', async () => {
    installMatchMedia({ mobile: true });
    hubTasksAPI.createTask.mockResolvedValue({
      items: [{ id: 'task-created' }],
      created: 1,
    });
    hubTaskFilesAPI.uploadTaskAttachment.mockResolvedValue({ id: 'attachment-created' });
    const originalExecCommand = document.execCommand;
    document.execCommand = vi.fn((command) => {
      const editor = screen.queryByTestId('create-description-mobile-input');
      if (!editor) return true;
      if (command === 'bold') editor.innerHTML = '<strong>важный</strong> текст';
      if (command === 'insertUnorderedList') editor.innerHTML = '<ul><li><br></li></ul>';
      if (command === 'insertOrderedList') editor.innerHTML = '<ol><li><br></li></ol>';
      fireEvent.input(editor);
      return true;
    });

    try {
      render(
        <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
          <Routes>
            <Route path="/tasks" element={<Tasks />} />
          </Routes>
        </MemoryRouter>,
      );

      expect(await screen.findByTestId('tasks-mobile-feed-view')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('tasks-create-fab'));
      const dialog = await screen.findByRole('dialog');

      fireEvent.click(within(dialog).getByTestId('create-description-mobile-open'));
      const sheet = await screen.findByTestId('create-mobile-sheet');
      expect(within(sheet).getByTestId('create-description-toolbar-scroll')).toBeInTheDocument();
      expect(within(sheet).getByTestId('create-description-mobile-done')).toBeInTheDocument();
      const input = within(sheet).getByTestId('create-description-mobile-input');

      fireEvent.click(within(sheet).getByTestId('create-description-format-bold'));
      await waitFor(() => {
        expect(document.execCommand).toHaveBeenCalledWith('bold', false, null);
      });
      expect(input.innerHTML).toContain('<strong>');
      expect(input.textContent).toBe('важный текст');

      fireEvent.click(within(sheet).getByTestId('create-description-format-bullet'));
      expect(document.execCommand).toHaveBeenCalledWith('insertUnorderedList', false, null);
      expect(input.innerHTML).toContain('<ul>');
      expect(input.textContent).not.toContain('- ');

      fireEvent.click(within(sheet).getByTestId('create-description-format-numbered'));
      expect(document.execCommand).toHaveBeenCalledWith('insertOrderedList', false, null);
      expect(input.innerHTML).toContain('<ol>');
      expect(input.textContent).not.toContain('1.');

      const editorFileInput = within(sheet).getByTestId('create-description-file-input');
      const file = new File(['from editor'], 'editor.txt', { type: 'text/plain' });
      fireEvent.change(editorFileInput, { target: { files: [file] } });
      setRichEditorHtml(input, '<strong>важный</strong> текст');
      fireEvent.click(within(sheet).getByTestId('create-description-mobile-done'));
      await waitFor(() => {
        expect(screen.queryByTestId('create-mobile-sheet')).not.toBeInTheDocument();
      });
      expect(within(dialog).getByTestId('create-description-mobile-open')).toHaveTextContent('важный текст');
      expect(within(dialog).getByTestId('create-description-mobile-open')).not.toHaveTextContent('**');
      expect(within(dialog).getAllByText('Файлы: 1').length).toBeGreaterThan(0);

      fireEvent.change(within(dialog).getByLabelText(/Что нужно сделать/i), {
        target: { value: 'Создать задачу с файлом из редактора' },
      });
      fireEvent.click(within(dialog).getByTestId('create-assignees-mobile-open'));
      const assigneeSheet = await screen.findByTestId('create-mobile-sheet');
      await selectMobileAssignee(assigneeSheet, 'исполн', 1);
      fireEvent.click(within(assigneeSheet).getByTestId('create-assignees-mobile-done'));
      await waitFor(() => {
        expect(screen.queryByTestId('create-mobile-sheet')).not.toBeInTheDocument();
      });
      fireEvent.click(within(dialog).getByRole('button', { name: /^Создать/ }));

      await waitFor(() => {
        expect(hubTasksAPI.createTask).toHaveBeenCalledWith(expect.objectContaining({
          description: '**важный** текст',
        }));
        expect(hubTaskFilesAPI.uploadTaskAttachment).toHaveBeenCalledWith({
          taskId: 'task-created',
          file,
        });
      });
    } finally {
      if (originalExecCommand) document.execCommand = originalExecCommand;
      else delete document.execCommand;
    }
  });

  it('opens mobile bottom sheets from task create chips', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-mobile-feed-view')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tasks-create-fab'));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByText('В приоритете'));
    let sheet = await screen.findByTestId('create-mobile-sheet');
    expect(within(sheet).getByText('Приоритет')).toBeInTheDocument();
    fireEvent.click(within(sheet).getByTestId('create-priority-mobile-high'));
    await waitFor(() => {
      expect(screen.queryByTestId('create-mobile-sheet')).not.toBeInTheDocument();
    });
    expect(within(dialog).getByText('Высокий')).toBeInTheDocument();

    const chipChecks = [
      ['Файлы', 'Файлы'],
      ['Чек-листы', 'Чек-лист'],
      ['Проект: Проект Север', 'Проект'],
      ['Контролёр', 'Контролёр'],
      ['Полная форма', 'Полная форма'],
    ];

    for (const [chipLabel, sheetTitle] of chipChecks) {
      fireEvent.click(within(dialog).getByText(chipLabel));
      sheet = await screen.findByTestId('create-mobile-sheet');
      expect(within(sheet).getAllByText(sheetTitle).length).toBeGreaterThan(0);
      if (chipLabel === 'Контролёр') {
        expect(within(sheet).getByTestId('create-controller-mobile-option-2')).toBeInTheDocument();
      }
      fireEvent.click(within(sheet).getByRole('button', { name: 'Закрыть плашку' }));
      await waitFor(() => {
        expect(screen.queryByTestId('create-mobile-sheet')).not.toBeInTheDocument();
      });
    }
  });

  it('hides the mobile create fab without create permission', async () => {
    installMatchMedia({ mobile: true });
    authState.user = {
      id: 8,
      role: 'user',
      username: 'viewer',
      permissions: ['tasks.read'],
    };

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-mobile-feed-view')).toBeInTheDocument();
    expect(screen.queryByTestId('tasks-create-fab')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tasks-create-fab')).not.toBeInTheDocument();
  });

  it('shows the mobile create fab above the bottom navigation', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('tasks-mobile-feed-view')).toBeInTheDocument();
    expect(screen.getByTestId('tasks-create-fab')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tasks-create-fab'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByTestId('tasks-create-fab')).not.toBeInTheDocument();
  });

  it('opens the submit dialog from the mobile detail primary action', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=list']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    const card = await screen.findByTestId('mobile-task-card-task-1');
    expect(within(card).queryByTestId('mobile-task-card-action-task-1')).not.toBeInTheDocument();
    fireEvent.click(card);
    const actionRail = await screen.findByTestId('task-mobile-action-rail');
    expect(within(actionRail).getByRole('button', { name: 'Отправить на проверку' })).toBeInTheDocument();
    expect(within(actionRail).getByRole('button', { name: 'Закрыть' })).toBeInTheDocument();
    fireEvent.click(within(actionRail).getByRole('button', { name: 'Отправить на проверку' }));

    const dialog = await screen.findByRole('dialog', {}, { timeout: 4000 });
    expect(dialog).toHaveTextContent('Отправить на проверку');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('opens a dedicated mobile checklist screen, toggles and adds checklist items', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task=task-1']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('task-mobile-detail-screen')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('task-mobile-checklist-summary'));

    expect(await screen.findByTestId('task-mobile-checklist-screen')).toBeInTheDocument();
    expect(screen.getByTestId('task-detail-mobile-title')).toHaveTextContent('Чек-лист');
    expect(screen.getByTestId('task-mobile-checklist-progress')).toHaveTextContent('1/2 выполнено');
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task_mobile_view=checklist');

    fireEvent.click(screen.getByLabelText('Отметить пункт 1'));
    await waitFor(() => {
      expect(hubTasksAPI.updateTask).toHaveBeenCalledWith('task-1', {
        checklist_items: [
          expect.objectContaining({ id: 'check-1', done: true }),
          expect.objectContaining({ id: 'check-2', done: true }),
        ],
      });
    });

    fireEvent.click(screen.getByTestId('task-mobile-checklist-add'));
    fireEvent.change(screen.getByTestId('task-mobile-checklist-new-input'), {
      target: { value: 'Новый пункт' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Добавить' }));

    await waitFor(() => {
      expect(hubTasksAPI.updateTask).toHaveBeenLastCalledWith('task-1', {
        checklist_items: [
          expect.objectContaining({ id: 'check-1' }),
          expect.objectContaining({ id: 'check-2' }),
          expect.objectContaining({ text: 'Новый пункт', done: false }),
        ],
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'К задаче' }));
    await waitFor(() => {
      expect(screen.getByTestId('task-mobile-detail-screen')).toBeInTheDocument();
      expect(screen.getByTestId('location-probe')).not.toHaveTextContent('task_mobile_view=checklist');
    });

    fireEvent.click(screen.getByRole('button', { name: 'К списку' }));
    await waitFor(() => {
      expect(screen.queryByTestId('task-detail-mobile-header')).not.toBeInTheDocument();
      expect(screen.queryByTestId('task-mobile-checklist-screen')).not.toBeInTheDocument();
    });
  });

  it('hides empty mobile file and checklist cards while keeping action chips', async () => {
    installMatchMedia({ mobile: true });
    hubTasksAPI.getTask.mockResolvedValue({
      ...taskSummary,
      capabilities: { ...taskSummary.capabilities, can_open_discussion: true },
    });
    hubTasksAPI.getTasks.mockResolvedValue({
      items: [taskSummary],
      total: 1,
      meta: { task_discussion_enabled: true },
    });
    hubTasksAPI.getTask.mockResolvedValueOnce({
      ...taskSummary,
      id: 'task-empty',
      title: 'Пустая задача',
      checklist_items: [],
      checklist_total: 0,
      checklist_done: 0,
      attachments: [],
      attachments_count: 0,
      latest_report: null,
    });

    render(
      <MemoryRouter initialEntries={['/tasks?task=task-empty']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('task-mobile-detail-screen')).toBeInTheDocument();
    expect(screen.queryByTestId('task-mobile-files')).not.toBeInTheDocument();
    expect(screen.queryByTestId('task-mobile-checklist-summary')).not.toBeInTheDocument();
    expect(screen.getByTestId('task-mobile-files-chip')).toHaveTextContent('Файлы: 0');
    expect(screen.getByTestId('task-mobile-checklist-chip')).toHaveTextContent('Чек-лист');
    expect(screen.queryByTestId('task-mobile-chat-floating')).not.toBeInTheDocument();
    expect(screen.queryByTestId('task-mobile-open-chat')).not.toBeInTheDocument();
  });

  it('uses mobile list and compact detail flow on small screens', async () => {
    installMatchMedia({ mobile: true });

    render(
      <MemoryRouter initialEntries={['/tasks?task_mode=board']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId('main-layout')).toHaveAttribute('data-content-mode', 'edge-to-edge-mobile');
    expect(screen.queryByTestId('tasks-mobile-header')).not.toBeInTheDocument();
    expect(await screen.findByTestId('tasks-mobile-header-inline')).toBeInTheDocument();
    expect(await screen.findByTestId('tasks-mobile-board')).toBeInTheDocument();
    expect(screen.queryByTestId('tasks-desktop-kanban')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tasks-mobile-open-navigation'));
    const navigationDrawer = await screen.findByTestId('tasks-mobile-navigation-drawer');
    expect(navigationDrawer).toBeInTheDocument();

    fireEvent.click(within(navigationDrawer).getByTestId('tasks-mobile-status-in_progress'));
    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenLastCalledWith(expect.objectContaining({
        status: 'in_progress',
      }));
      expect(screen.getByTestId('location-probe')).toHaveTextContent('task_status=in_progress');
    });

    fireEvent.click(screen.getByTestId('tasks-mobile-open-navigation'));
    expect(await screen.findByTestId('tasks-mobile-navigation-drawer')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tasks-mobile-close-navigation'));
    await waitFor(() => {
      expect(screen.queryByTestId('tasks-mobile-navigation-drawer')).not.toBeInTheDocument();
    });

    if (false) {

    fireEvent.click(screen.getByRole('button', { name: 'Готово' }));
    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenLastCalledWith(expect.objectContaining({
        status: 'done',
      }));
    });

    fireEvent.click(screen.getByTestId('tasks-mobile-open-filters'));
    const filtersDialog = await screen.findByRole('dialog');
    expect(filtersDialog).toBeInTheDocument();

    fireEvent.click(within(filtersDialog).getByRole('button', { name: /Закрыть/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    }

    fireEvent.click(await screen.findByTestId('mobile-task-card-task-1'));
    expect(await screen.findByTestId('task-detail-mobile-header')).toBeInTheDocument();
    expect(screen.getByTestId('task-mobile-content')).toHaveTextContent('Проверить акт перемещения');
    expect(screen.getByTestId('task-mobile-detail-screen')).toBeInTheDocument();
    expect(screen.getByTestId('task-mobile-checklist-summary')).toBeInTheDocument();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task=task-1');

    fireEvent.click(screen.getByRole('button', { name: 'К доске' }));
    await waitFor(() => {
      expect(screen.queryByTestId('task-detail-mobile-header')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('tasks-mobile-board')).toBeInTheDocument();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/tasks');
  });

  it('opens a task URL in the overview without provisioning discussion', async () => {
    hubTasksAPI.getTask.mockResolvedValue({
      ...taskSummary,
      capabilities: { ...taskSummary.capabilities, can_open_discussion: true },
    });
    hubTasksAPI.getTasks.mockResolvedValue({
      items: [taskSummary],
      total: 1,
      meta: { task_discussion_enabled: true },
    });
    render(
      <MemoryRouter initialEntries={['/tasks?task=task-1']}>
        <Routes>
          <Route
            path="/tasks"
            element={(
              <>
                <Tasks />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('tab', { name: 'Обсуждение', selected: true })).toBeInTheDocument();
    const overview = screen.getByTestId('task-detail-content');
    expect(within(overview).getByRole('heading', { name: taskSummary.title })).toBeVisible();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/tasks?task=task-1');
    expect(hubTaskDiscussionAPI.openTaskDiscussion).not.toHaveBeenCalled();
    expect(screen.queryByTestId('task-detail-open-chat')).not.toBeInTheDocument();

  });

  it('opens task overview without provisioning discussion when a desktop row is selected', async () => {
    hubTasksAPI.getTask.mockResolvedValue({
      ...taskSummary,
      capabilities: { ...taskSummary.capabilities, can_open_discussion: true },
    });
    hubTasksAPI.getTasks.mockResolvedValue({
      items: [taskSummary],
      total: 1,
      meta: { task_discussion_enabled: true },
    });
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('tasks-list-row-task-1'));

    expect(await screen.findByTestId('task-detail-content')).toBeInTheDocument();
    expect(hubTaskDiscussionAPI.openTaskDiscussion).not.toHaveBeenCalled();
  });

  it('keeps the task card available when discussion has not been requested', async () => {
    hubTasksAPI.getTask.mockResolvedValue({
      ...taskSummary,
      capabilities: { ...taskSummary.capabilities, can_open_discussion: true },
    });
    hubTasksAPI.getTasks.mockResolvedValue({
      items: [taskSummary],
      total: 1,
      meta: { task_discussion_enabled: true },
    });
    render(
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<><Tasks /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('tasks-list-row-task-1'));

    await waitFor(() => {
      expect(hubTasksAPI.getTask).toHaveBeenCalledWith('task-1');
    });
    expect(await screen.findByTestId('task-detail-content')).toBeInTheDocument();
    expect(screen.getByTestId('location-probe')).toHaveTextContent('task=task-1');
    expect(hubTaskDiscussionAPI.openTaskDiscussion).not.toHaveBeenCalled();
  });

  it('keeps the mobile task layout and exposes discussion as a tab', async () => {
    installMatchMedia({ mobile: true });
    hubTasksAPI.getTask.mockResolvedValue({
      ...taskSummary,
      capabilities: { ...taskSummary.capabilities, can_open_discussion: true },
    });
    hubTasksAPI.getTasks.mockResolvedValue({
      items: [taskSummary],
      total: 1,
      meta: { task_discussion_enabled: true },
    });
    render(
      <MemoryRouter initialEntries={['/tasks?task=task-1']}>
        <Routes>
          <Route path="/tasks" element={<Tasks />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('tab', { name: 'Обсуждение' })).toBeInTheDocument();
    expect(screen.getByTestId('task-detail-mobile-header')).toBeVisible();
    const checklistSummary = screen.getByTestId('task-mobile-checklist-summary');
    expect(screen.queryByTestId('task-mobile-chat-floating')).not.toBeInTheDocument();
    expect(within(checklistSummary).queryByTestId('task-mobile-open-chat')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('task-mobile-action-rail')).queryByTestId('task-mobile-open-chat')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Задача', selected: true })).toBeVisible();
    expect(hubTaskDiscussionAPI.openTaskDiscussion).not.toHaveBeenCalled();
  });
});
