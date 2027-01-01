import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useConstructionTasks } from './useConstructionTasks';

const auth = vi.hoisted(() => ({ user: {}, permissions: new Set() }));
vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: auth.user, hasPermission: key => auth.permissions.has(key) }),
}));
vi.mock('../../api/hubTasks', () => ({
  default: {
    getTasks(params, { signal }) {
      const request = Promise.withResolvers();
      requests.push({ ...request, params, signal });
      return request.promise;
    },
  },
}));
vi.mock('../../lib/hubRealtimeSocket', () => ({
  HUB_REALTIME_TASK_EVENT: 'hub-realtime-task-changed',
  HUB_REALTIME_CONNECTED_EVENT: 'hub-realtime-connected',
}));

const requests = [];
const project = { group_ref: 'A' };
const useFeed = ({ groups = [project], enabled = true } = {}) => useConstructionTasks(groups, enabled);
const page = (id, total = 1, project_id = 'bsbf:a') => ({ items: [{ id, project_id }], total });
const focus = () => window.dispatchEvent(new Event('focus'));
const changed = () => window.dispatchEvent(new CustomEvent('hub-realtime-task-changed', {
  detail: { payload: { operation: 'created', task_id: 'new' } },
}));
let visibility;

beforeEach(() => {
  vi.useFakeTimers();
  visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  auth.user = { id: 1 };
  auth.permissions = new Set(['tasks.read']);
  requests.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('keeps the second page in flight across focus and polling and skips an immediate repeat after success', async () => {
  const { result } = renderHook(useFeed);
  await act(async () => requests[0].resolve(page('first', 2)));
  expect(requests[1].params.get('offset')).toBe('1');
  act(() => { focus(); });
  act(() => vi.advanceTimersByTime(90_000));
  expect(requests).toHaveLength(2);
  expect(requests[1].signal.aborted).toBe(false);
  await act(async () => requests[1].resolve(page('second', 2)));
  act(() => { focus(); });
  expect(result.current.items.map(item => item.id)).toEqual(['first', 'second']);
  expect(requests).toHaveLength(2);
  act(() => vi.advanceTimersByTime(90_000));
  expect(requests).toHaveLength(3);
  await act(async () => requests[2].resolve(page('new')));
  expect(result.current.items[0].id).toBe('new');
});

it('coalesces task changes during a read and refreshes once on return even if the last page is still fresh', async () => {
  const { result } = renderHook(useFeed);
  act(() => { changed(); changed(); vi.advanceTimersByTime(200); });
  expect(requests).toHaveLength(1);
  await act(async () => requests[0].resolve(page('old', 2)));
  expect(result.current.items).toBeUndefined();
  expect(requests).toHaveLength(2);
  expect(requests[1].params.get('offset')).toBe('0');
  await act(async () => requests[1].resolve(page('new')));
  visibility.mockReturnValue('hidden');
  act(() => { changed(); focus(); vi.advanceTimersByTime(200); });
  expect(requests).toHaveLength(2);
  visibility.mockReturnValue('visible');
  act(() => { document.dispatchEvent(new Event('visibilitychange')); focus(); });
  expect(requests).toHaveLength(3);
  await act(async () => requests[2].resolve(page('latest')));
  expect(result.current.items[0].id).toBe('latest');
  act(() => { changed(); changed(); vi.advanceTimersByTime(200); });
  expect(requests).toHaveLength(4);
});

it('drops disabled snapshots and ignores late replies after account, project or permission changes', async () => {
  const { result, rerender } = renderHook(useFeed);
  await act(async () => requests[0].resolve(page('private')));
  rerender({ enabled: false });
  rerender({ enabled: true });
  expect(result.current.items).toBeUndefined();
  auth.user = { id: 2 };
  rerender();
  auth.permissions.add('tasks.manage_all');
  rerender();
  expect(requests[3].params.get('scope')).toBe('all');
  const next = { groups: [{ group_ref: 'B' }] };
  rerender(next);
  expect(requests[4].params.getAll('project_id')).toEqual(['bsbf:b']);
  await act(async () => {
    requests[4].resolve(page('other', 1, 'bsbf:b'));
    for (const old of requests.slice(1, 4)) old.resolve(page('late'));
  });
  expect(result.current.items[0].id).toBe('other');
  auth.permissions.delete('tasks.read');
  rerender(next);
  act(() => { changed(); focus(); vi.advanceTimersByTime(90_000); });
  expect(result.current.items).toBeUndefined();
  expect(requests).toHaveLength(5);
});

it('does not fetch or revive an old account snapshot while the browser is hidden', async () => {
  const { result, rerender } = renderHook(useFeed);
  await act(async () => requests[0].resolve(page('private')));
  visibility.mockReturnValue('hidden');
  auth.user = { id: 2 };
  rerender();
  act(() => { changed(); vi.advanceTimersByTime(90_000); });
  auth.user = { id: 1 };
  rerender();
  expect(requests).toHaveLength(1);
  expect(result.current.items).toBeUndefined();
  visibility.mockReturnValue('visible');
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(requests).toHaveLength(2);
  await act(async () => requests[1].resolve(page('current')));
  expect(result.current.items[0].id).toBe('current');
});

it('always reads on manual refresh and remount and allows immediate recovery from a failed request', async () => {
  const { result, unmount } = renderHook(useFeed);
  await act(async () => requests[0].resolve(page('old')));
  act(() => result.current.refresh());
  await act(async () => requests[1].reject(new Error('offline')));
  expect(result.current.error).toBe(true);
  act(() => { focus(); });
  await act(async () => requests[2].resolve(page('recovered')));
  expect(result.current.items[0].id).toBe('recovered');
  unmount();
  const reopened = renderHook(useFeed);
  expect(reopened.result.current.items).toBeUndefined();
  await act(async () => requests[3].resolve(page('created-on-tasks-page')));
  expect(reopened.result.current.items[0].id).toBe('created-on-tasks-page');
});
