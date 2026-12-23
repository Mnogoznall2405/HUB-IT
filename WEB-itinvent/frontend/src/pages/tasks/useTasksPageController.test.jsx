import { renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import useTasksPageController from './useTasksPageController';
import hubTasksAPI from '../../api/hubTasks';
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
