import { act, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import useTasksPageController from './useTasksPageController';
import hubTasksAPI from '../../api/hubTasks';
import hubTaskActivityAPI from '../../api/hubTaskActivity';
import hubTaskSupportAPI from '../../api/hubTaskSupport';
import { departmentsAPI } from '../../api/departments';
import { clearSWRCache } from '../../lib/swrCache';

vi.mock('../../api/hubTasks', () => ({
  default: {
    getTasks: vi.fn(),
    getTask: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(),
    deleteTask: vi.fn(),
    startTask: vi.fn(),
    submitTask: vi.fn(),
    reviewTask: vi.fn(),
    completeTask: vi.fn(),
    reopenTask: vi.fn(),
  },
}));

vi.mock('../../api/hubTaskSupport', () => ({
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

vi.mock('../../api/hubTaskAnalytics', () => ({
  default: {
    getTaskAnalytics: vi.fn(),
    exportTaskAnalyticsExcel: vi.fn(),
  },
}));

vi.mock('../../api/hubTaskActivity', () => ({
  default: {
    getTaskComments: vi.fn(),
    getTaskStatusLog: vi.fn(),
    markTaskCommentsSeen: vi.fn(),
    addTaskComment: vi.fn(),
  },
}));

vi.mock('../../api/hubTaskFiles', () => ({
  default: {
    uploadTaskAttachment: vi.fn(),
    downloadTaskAttachment: vi.fn(),
    downloadTaskReport: vi.fn(),
  },
}));

vi.mock('../../api/hubTaskDiscussion', () => ({
  default: {
    openTaskDiscussion: vi.fn(),
  },
}));

vi.mock('../../api/hubMarkdown', () => ({
  default: {
    transformMarkdown: vi.fn(),
  },
}));

vi.mock('../../api/departments', () => ({
  departmentsAPI: {
    list: vi.fn(),
  },
}));

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, role: 'admin', username: 'admin' },
    hasPermission: () => true,
    hasAnyPermission: () => true,
  }),
}));

function installMatchMedia() {
  window.matchMedia = vi.fn().mockImplementation(() => ({
    matches: false,
    media: '',
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

function taskChanged(operation = 'updated') {
  window.dispatchEvent(new CustomEvent('hub-realtime-task-changed', {
    detail: { payload: { task_id: 'task-1', operation } },
  }));
}

async function renderSelectedTask() {
  const task = { id: 'task-1', title: 'Монтаж', status: 'new' };
  hubTasksAPI.getTasks.mockResolvedValue({ items: [task], total: 1 });
  hubTasksAPI.getTask.mockResolvedValue(task);
  hubTaskActivityAPI.getTaskComments.mockResolvedValue({ items: [] });
  const { result } = renderHook(() => useTasksPageController(), {
    wrapper: ({ children }) => (
      <MemoryRouter initialEntries={['/tasks?task=task-1&task_tab=comments']}>{children}</MemoryRouter>
    ),
  });
  await waitFor(() => expect(hubTaskActivityAPI.getTaskComments).toHaveBeenCalledWith(task.id));
  hubTasksAPI.getTask.mockClear();
  hubTasksAPI.getTasks.mockClear();
  return result;
}

describe('useTasksPageController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSWRCache();
    installMatchMedia();
    hubTasksAPI.getTasks.mockResolvedValue({ items: [], total: 0, meta: {} });
    hubTaskSupportAPI.getControllers.mockResolvedValue({ items: [] });
    hubTaskSupportAPI.getTaskProjects.mockResolvedValue({ items: [] });
    hubTaskSupportAPI.getTaskObjects.mockResolvedValue({ items: [] });
    departmentsAPI.list.mockResolvedValue({ items: [] });
  });

  it('initializes with list page mode and empty tasks', async () => {
    const { result } = renderHook(() => useTasksPageController(), {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={['/tasks']}>{children}</MemoryRouter>
      ),
    });

    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenCalled();
    });

    expect(result.current.pageMode).toBe('list');
    expect(result.current.taskItems).toEqual([]);
    expect(result.current.boardFiltersPanelProps).toBeDefined();
    expect(result.current.mobileNavigationDrawerProps).toBeNull();
  });

  it('derives the list discussion labels from the server meta flag', async () => {
    hubTasksAPI.getTasks.mockResolvedValue({ items: [], total: 0, meta: { task_discussion_enabled: true } });
    const { result } = renderHook(() => useTasksPageController(), {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={['/tasks']}>{children}</MemoryRouter>
      ),
    });

    await waitFor(() => {
      expect(result.current.taskDiscussionChatEnabled).toBe(true);
    });
    expect(result.current.boardFiltersPanelProps.taskDiscussionChatEnabled).toBe(true);
  });

  it('keeps the list discussion labels off without the server meta flag', async () => {
    const { result } = renderHook(() => useTasksPageController(), {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={['/tasks']}>{children}</MemoryRouter>
      ),
    });

    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenCalled();
    });
    expect(result.current.taskDiscussionChatEnabled).toBe(false);
    expect(result.current.boardFiltersPanelProps.taskDiscussionChatEnabled).toBe(false);
  });

  it('loads the list with the date sort direction from the URL', async () => {
    const { result } = renderHook(() => useTasksPageController(), {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={['/tasks?task_date_sort=asc']}>{children}</MemoryRouter>
      ),
    });

    await waitFor(() => {
      expect(hubTasksAPI.getTasks).toHaveBeenCalledWith(expect.objectContaining({
        sort_by: 'updated_at',
        sort_dir: 'asc',
      }));
    });

    expect(result.current.dateSortDirection).toBe('asc');
  });

  it('reloads the whole list after a list-composition realtime event (created)', async () => {
    renderHook(() => useTasksPageController(), {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={['/tasks']}>{children}</MemoryRouter>
      ),
    });

    await waitFor(() => expect(hubTasksAPI.getTasks).toHaveBeenCalled());
    hubTasksAPI.getTasks.mockClear();

    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed', {
      detail: {
        type: 'tasks.task.created',
        payload: { event_id: 'task-event-2', task_id: 'task-new', operation: 'created' },
      },
    }));

    await waitFor(() => expect(hubTasksAPI.getTasks).toHaveBeenCalled());
  });

  it('patches a single task on updated event without reloading the whole list', async () => {
    const { result } = renderHook(() => useTasksPageController(), {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={['/tasks']}>{children}</MemoryRouter>
      ),
    });

    hubTasksAPI.getTask.mockResolvedValue({ id: 'task-1', title: 'Изменённая задача', status: 'review' });
    await waitFor(() => expect(hubTasksAPI.getTasks).toHaveBeenCalled());
    hubTasksAPI.getTasks.mockClear();

    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed', {
      detail: {
        type: 'tasks.task.updated',
        payload: { event_id: 'task-event-1', task_id: 'task-1', operation: 'updated' },
      },
    }));

    await waitFor(() => expect(hubTasksAPI.getTask).toHaveBeenCalledWith('task-1'));
    expect(hubTasksAPI.getTasks).not.toHaveBeenCalled();
  });

  it('updates the open card, visible comments and list row from one realtime detail read', async () => {
    const result = await renderSelectedTask();
    hubTasksAPI.getTask.mockResolvedValue({
      id: 'task-1', title: 'Готово', description: 'Файл приложен', status: 'review', has_unread_comments: true,
    });
    hubTaskActivityAPI.getTaskComments.mockResolvedValueOnce({ items: [{ id: 'new-comment' }] });
    taskChanged();
    await waitFor(() => expect(result.current.detailsComments[0]?.id).toBe('new-comment'));
    expect(result.current.detailsTask.description).toBe('Файл приложен');
    expect(result.current.taskItems[0].title).toBe('Готово');
    expect(result.current.taskItems[0]).not.toHaveProperty('description');
    expect(hubTasksAPI.getTask).toHaveBeenCalledTimes(1);
    expect(hubTasksAPI.getTasks).not.toHaveBeenCalled();
    expect(hubTaskActivityAPI.markTaskCommentsSeen).not.toHaveBeenCalled();
    await act(async () => { await result.current.markVisibleCommentsSeen(); });
    expect(hubTaskActivityAPI.markTaskCommentsSeen).toHaveBeenCalledWith('task-1', 'new-comment');
  });

  it('does not replace a reopened card or row with an earlier realtime response for the same id', async () => {
    const result = await renderSelectedTask();
    const earlier = Promise.withResolvers();
    hubTasksAPI.getTask.mockReturnValueOnce(earlier.promise)
      .mockResolvedValueOnce({ id: 'task-2', title: 'Проверка' })
      .mockResolvedValueOnce({ id: 'task-1', title: 'Повторное открытие' });
    taskChanged();
    await waitFor(() => expect(hubTasksAPI.getTask).toHaveBeenCalledTimes(1));
    await act(async () => { result.current.openTaskDetails({ id: 'task-2' }); });
    await waitFor(() => expect(result.current.detailsTask?.title).toBe('Проверка'));
    await act(async () => { result.current.openTaskDetails({ id: 'task-1' }); });
    await waitFor(() => expect(result.current.detailsTask?.title).toBe('Повторное открытие'));
    await act(async () => { earlier.resolve({ id: 'task-1', title: 'Старый ответ' }); });
    expect(result.current.detailsTask.title).toBe('Повторное открытие');
    expect(result.current.taskItems[0].title).toBe('Повторное открытие');
    expect(hubTasksAPI.getTask).toHaveBeenCalledTimes(3);
  });

  it('ignores a superseded detail response until the next event has updated both views', async () => {
    const result = await renderSelectedTask();
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    hubTasksAPI.getTask.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    taskChanged();
    await waitFor(() => expect(hubTasksAPI.getTask).toHaveBeenCalledTimes(1));
    taskChanged();
    await act(async () => { first.resolve({ id: 'task-1', title: 'Промежуточный ответ' }); });
    expect(result.current.detailsTask.title).toBe('Монтаж');
    expect(result.current.taskItems[0].title).toBe('Монтаж');
    await act(async () => { second.resolve({ id: 'task-1', title: 'Актуальный ответ' }); });
    await waitFor(() => expect(result.current.detailsTask.title).toBe('Актуальный ответ'));
    expect(result.current.taskItems[0].title).toBe('Актуальный ответ');
    expect(hubTasksAPI.getTask).toHaveBeenCalledTimes(2);
  });

  it('closes a task deleted during a realtime read without requesting it again', async () => {
    const result = await renderSelectedTask();
    const pending = Promise.withResolvers();
    hubTasksAPI.getTask.mockReturnValueOnce(pending.promise);
    taskChanged();
    await waitFor(() => expect(hubTasksAPI.getTask).toHaveBeenCalledTimes(1));
    hubTasksAPI.getTasks.mockResolvedValueOnce({ items: [], total: 0 });
    taskChanged('deleted');
    await act(async () => { pending.resolve({ id: 'task-1', title: 'Уже удалено' }); });
    await waitFor(() => expect(result.current.detailsOpen).toBe(false));
    expect(result.current.detailsTask).toBeNull();
    expect(result.current.taskItems).toEqual([]);
    expect(hubTasksAPI.getTask).toHaveBeenCalledTimes(1);
    expect(hubTasksAPI.getTasks).toHaveBeenCalledTimes(1);
  });

  it('clears inaccessible details if the fallback read also denies access', async () => {
    const result = await renderSelectedTask();
    const denied = { response: { status: 403, data: { detail: 'Доступ к задаче закрыт' } } };
    hubTasksAPI.getTask.mockRejectedValueOnce(denied).mockRejectedValueOnce(denied);
    taskChanged();
    await waitFor(() => expect(result.current.error).toBe('Доступ к задаче закрыт'));
    expect(result.current.detailsTask).toBeNull();
    expect(result.current.detailsLoading).toBe(false);
    expect(hubTasksAPI.getTask).toHaveBeenCalledTimes(2);
  });

  it('ignores the old page after a task leaves the status filter during initial load', async () => {
    let finishRead;
    hubTasksAPI.getTasks.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }))
      .mockResolvedValueOnce({ items: [{ id: 'keep', status: 'new' }], total: 1 });
    hubTasksAPI.getTask.mockResolvedValueOnce({ id: 'left', status: 'done' });
    const { result } = renderHook(() => useTasksPageController(), {
      wrapper: ({ children }) => <MemoryRouter initialEntries={['/tasks?task_status=new']}>{children}</MemoryRouter>,
    });
    await waitFor(() => expect(finishRead).toBeDefined());
    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed', {
      detail: {
        type: 'tasks.task.updated',
        payload: { event_id: 'changed-status', task_id: 'left', operation: 'updated' },
      },
    }));
    await waitFor(() => expect(hubTasksAPI.getTask).toHaveBeenCalledWith('left'));
    await act(async () => { finishRead({ items: [{ id: 'left', status: 'new' }], total: 1 }); });
    await waitFor(() => expect(result.current.taskItems.map(item => item.id)).toEqual(['keep']));
  });

  it('loads names for large groups without exceeding the directory query limit', async () => {
    const ids = Array.from({ length: 205 }, (_, i) => 1000000000 + i);
    const task = { id: 'team', title: 'Проверка', assignee_user_ids: ids.slice(0, 100), observer_user_ids: ids.slice(100) };
    hubTasksAPI.getTask.mockResolvedValueOnce(task);
    hubTaskSupportAPI.getAssignees.mockImplementation(async ({ ids: value }) => {
      if (value.length > 2000) throw new Error('Слишком длинный запрос');
      return { items: value.split(',').map(id => ({ id, full_name: 'Участник ' + id })) };
    });
    const { result } = renderHook(() => useTasksPageController(), {
      wrapper: ({ children }) => <MemoryRouter initialEntries={['/tasks']}>{children}</MemoryRouter>,
    });
    await act(async () => { result.current.openEditTask(task); });
    await waitFor(() => expect(result.current.selectedEditObservers.at(-1)?.full_name).toBe('Участник ' + ids.at(-1)));
    expect(result.current.selectedEditAssignees[0].full_name).toBe('Участник ' + ids[0]);
    expect(hubTaskSupportAPI.getAssignees.mock.calls.flatMap(([p]) => p.ids.split(','))).toEqual(ids.map(String));
  });

  it('surfaces unknown realtime payloads as a full list refresh', async () => {
    renderHook(() => useTasksPageController(), {
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={['/tasks']}>{children}</MemoryRouter>
      ),
    });

    await waitFor(() => expect(hubTasksAPI.getTasks).toHaveBeenCalled());
    hubTasksAPI.getTasks.mockClear();

    window.dispatchEvent(new CustomEvent('hub-realtime-task-changed', {
      detail: { type: 'tasks.task.updated', payload: {} },
    }));

    await waitFor(() => expect(hubTasksAPI.getTasks).toHaveBeenCalled());
  });
});
