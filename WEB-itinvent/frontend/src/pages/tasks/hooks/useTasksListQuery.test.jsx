import { renderHook, waitFor, act } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import useTasksListQuery from './useTasksListQuery';
import hubTasksAPI from '../../../api/hubTasks';
import { departmentsAPI } from '../../../api/departments';
import { clearSWRCache } from '../../../lib/swrCache';

const { mockGetTasks } = vi.hoisted(() => ({ mockGetTasks: vi.fn() }));

vi.mock('../../../api/hubTasks', () => ({ default: { getTasks: mockGetTasks } }));
vi.mock('../../../api/hubTaskSupport', () => ({
  default: {
    getControllers: vi.fn(),
    getTaskProjects: vi.fn(),
    getTaskObjects: vi.fn(),
    getAssignees: vi.fn(),
  },
}));
vi.mock('../../../api/departments', () => ({ departmentsAPI: { list: vi.fn() } }));

const TASKS = [
  { id: 't1', title: 'Активная с дедлайном', status: 'in_progress', due_at: '2099-01-01T10:00:00Z', updated_at: '2026-09-16T10:00:00Z' },
  { id: 't2', title: 'Активная без дедлайна', status: 'new', updated_at: '2026-09-16T11:00:00Z' },
  { id: 't3', title: 'Завершённая', status: 'done', updated_at: '2026-09-16T12:00:00Z' },
];

function installMatchMedia() {
  window.matchMedia = window.matchMedia || vi.fn().mockImplementation(() => ({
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

describe('useTasksListQuery view-model gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSWRCache();
    installMatchMedia();
    mockGetTasks.mockReset().mockResolvedValue({ items: TASKS, total: 3, meta: {} });
    hubTasksAPI.getTasks = mockGetTasks;
    departmentsAPI.list.mockResolvedValue({ items: [] });
  });

  const stableSetError = vi.fn();
  const setup = (pageMode, query = '') => ({
    setError: stableSetError,
    debouncedQ: query,
    viewMode: 'my',
    statusFilter: '',
    dueState: '',
    assigneeFilter: '',
    controllerFilter: '',
    departmentFilter: '',
    hasAttachments: false,
    unreadCommentsOnly: false,
    focusMode: 'all',
    dateSortDirection: 'desc',
    pageMode,
  });

  it('computes only the active page-mode view model and skips the others', async () => {
    const { result } = renderHook(
      ({ pageMode, query = '' }) => useTasksListQuery(setup(pageMode, query)),
      { initialProps: { pageMode: 'list' } },
    );

    await waitFor(() => expect(result.current.taskItems).toHaveLength(3));

    expect(result.current.taskListSections.active.items.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(result.current.taskListSections.completed.items.map((t) => t.id)).toEqual(['t3']);
    expect(result.current.calendarPayload.days).toEqual([]);
    expect(result.current.ganttPayload.rows).toEqual([]);
    expect(result.current.calendarPayload.noDueCount).toBe(0);
    expect(result.current.deadlineBuckets).toEqual([]);
  });

  it('builds deadline buckets only in deadlines mode', async () => {
    const { result, rerender } = renderHook(
      ({ pageMode, query = '' }) => useTasksListQuery(setup(pageMode, query)),
      { initialProps: { pageMode: 'deadlines' } },
    );

    await waitFor(() => expect(result.current.taskItems).toHaveLength(3));
    expect(result.current.deadlineBuckets.length).toBeGreaterThan(0);
    expect(result.current.deadlineBuckets.flatMap((b) => b.items.map((t) => t.id))).toContain('t1');
    expect(result.current.taskListSections.active.items).toEqual([]);

    rerender({ pageMode: 'list' });
    expect(result.current.deadlineBuckets).toEqual([]);
  });

  it('keeps three pages and stops at the last record even after the first page leaves the window', async () => {
    const rows = Array.from({ length: 451 }, (_, index) => ({ ...TASKS[0], id: String(index) }));
    mockGetTasks.mockImplementation(async ({ offset, limit }) => ({
      items: rows.slice(offset, offset + limit), total: rows.length, offset,
    }));
    const { result } = renderHook(() => useTasksListQuery(setup('list')));
    await waitFor(() => expect(result.current.taskItems).toHaveLength(150));
    for (const end of [300, 450, 451]) {
      expect(result.current.hasMoreTasks).toBe(true);
      await act(async () => { await result.current.loadMoreTasks(); });
      await waitFor(() => expect(result.current.taskItems.at(-1)?.id).toBe(String(end - 1)));
    }
    expect(result.current.hasMoreTasks).toBe(false);
    expect(result.current.taskItems.map(t => t.id)).toEqual(rows.slice(1).map(t => t.id));
    expect(mockGetTasks.mock.calls.map(([params]) => params.offset)).toEqual([0, 150, 300, 450]);
  });

  it('retries the same failed page and never skips items after a short page', async () => {
    mockGetTasks.mockResolvedValueOnce({ items: [TASKS[0]], total: 3 })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: TASKS.slice(1), total: 3 });
    const { result } = renderHook(() => useTasksListQuery(setup('list')));
    await waitFor(() => expect(result.current.hasMoreTasks).toBe(true));
    await act(async () => { await result.current.loadMoreTasks(); });
    await waitFor(() => expect(stableSetError).toHaveBeenCalledWith('offline'));
    await act(async () => { await result.current.loadMoreTasks(); });
    await waitFor(() => expect(result.current.hasMoreTasks).toBe(false));
    expect(mockGetTasks.mock.calls.map(([params]) => params.offset)).toEqual([0, 1, 1]);
    expect(result.current.taskItems.map(t => t.id)).toEqual(['t1', 't2', 't3']);
  });

  it('does not append to the previous project when the new filter fails', async () => {
    mockGetTasks.mockResolvedValueOnce({ items: [TASKS[0]], total: 3 })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [TASKS[1]], total: 1 });
    const { result, rerender } = renderHook(projectFilter => useTasksListQuery({ ...setup('list'), projectFilter }),
      { initialProps: 'first' });
    await waitFor(() => expect(result.current.hasMoreTasks).toBe(true));
    rerender('second');
    await waitFor(() => expect(stableSetError).toHaveBeenCalledWith('offline'));
    expect(result.current.taskItems).toEqual([]);
    expect(result.current.hasMoreTasks).toBe(false);
    await act(async () => { await result.current.reloadTasks(); });
    expect(result.current.taskItems.map(t => t.id)).toEqual(['t2']);
    expect(mockGetTasks.mock.calls.map(([params]) => params.offset)).toEqual([0, 0, 0]);
  });

  it('keeps a detail update that arrives before the list without losing other rows', async () => {
    let finishRead;
    mockGetTasks.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const { result } = renderHook(() => useTasksListQuery(setup('list')));
    await waitFor(() => expect(finishRead).toBeDefined());
    act(() => { result.current.patchTaskItem('t1', { title: 'Новый заголовок' }); });
    await act(async () => { finishRead({ items: TASKS, total: 3 }); });
    await waitFor(() => expect(result.current.taskItems).toHaveLength(3));
    expect(result.current.taskItems[0].title).toBe('Новый заголовок');
  });

  it('does not reinsert a task that left the status filter while reloading', async () => {
    const active = { ...TASKS[0], status: 'new' };
    mockGetTasks.mockResolvedValueOnce({ items: [active], total: 1 });
    const { result } = renderHook(() => useTasksListQuery({ ...setup('list'), statusFilter: 'new' }));
    await waitFor(() => expect(result.current.taskItems).toHaveLength(1));
    let finishRead;
    mockGetTasks.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    act(() => { void result.current.reloadTasks(); });
    await waitFor(() => expect(finishRead).toBeDefined());
    act(() => { result.current.reconcileRealtimeTask('t1', { ...active, status: 'done' }); });
    await act(async () => { finishRead({ items: [active], total: 1 }); });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.taskItems).toEqual([]);
    expect(result.current.tasksTotal).toBe(0);
  });

  it('uses the refreshed first page when a cached result has expired', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      const first = renderHook(() => useTasksListQuery(setup('list')));
      await waitFor(() => expect(first.result.current.taskItems).toHaveLength(3));
      first.unmount();
      clock.mockReturnValue(Date.now() + 16_000);
      mockGetTasks.mockResolvedValueOnce({ items: [TASKS[1]], total: 1 });
      const second = renderHook(() => useTasksListQuery(setup('list')));
      await waitFor(() => expect(second.result.current.taskItems.map(t => t.id)).toEqual(['t2']));
    } finally {
      clock.mockRestore();
    }
  });

  it('does not send q to the network for a single-character query', async () => {
    const { result, rerender } = renderHook(
      ({ pageMode, query = '' }) => useTasksListQuery(setup(pageMode, query)),
      { initialProps: { pageMode: 'list' } },
    );

    await waitFor(() => expect(result.current.taskItems).toHaveLength(3));
    const callsBeforeGibberish = mockGetTasks.mock.calls.length;

    rerender({ pageMode: 'list', query: 'a' });

    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(mockGetTasks.mock.calls.length).toBe(callsBeforeGibberish);

    await act(async () => {
      rerender({ pageMode: 'list', query: 'ab' });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    await waitFor(() => {
      const lastCall = mockGetTasks.mock.calls[mockGetTasks.mock.calls.length - 1]?.[0];
      expect(lastCall.q).toBe('ab');
    });
  });

  it('caches the departments directory between mounts (SWR, zero refetch in TTL)', async () => {
    clearSWRCache();
    vi.mocked(departmentsAPI.list).mockReset();
    vi.mocked(departmentsAPI.list).mockClear();
    vi.mocked(departmentsAPI.list).mockResolvedValue({ items: [{ id: 'd1', name: 'Отдел' }] });

    const first = renderHook(() => useTasksListQuery(setup('list')));
    await waitFor(() => expect(first.result.current.departments).toHaveLength(1));

    const second = renderHook(() => useTasksListQuery(setup('list')));
    await waitFor(() => expect(second.result.current.departments).toHaveLength(1));

    expect(departmentsAPI.list).toHaveBeenCalledTimes(1);
  });
});






