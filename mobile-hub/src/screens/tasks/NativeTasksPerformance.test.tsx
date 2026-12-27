import { readNativeCollectionSnapshot } from '../../cache/nativeSnapshotCache';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as taskApi from '../../api/taskApi';
import type { HubTask } from '../../api/taskApi';
import { NativeTasksInboxScreen } from './NativeTasksInboxScreen';

const mockTaskRowRender = jest.fn();
let mockOfflineMode = false;

jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
  useLocalSearchParams: () => ({}),
  usePathname: () => '/tasks',
}));

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'ivanov', role: 'user' },
    offlineMode: mockOfflineMode,
    hasPermission: (permission: string) => permission === 'tasks.read',
  }),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));

jest.mock('../../api/taskApi', () => ({
  getTasksPage: jest.fn(),
  searchTaskAssignees: jest.fn(),
  searchTaskControllers: jest.fn(),
}));

jest.mock('../../api/departmentsApi', () => ({
  listDepartments: jest.fn(),
}));

jest.mock('../../cache/nativeSnapshotCache', () => ({
  ...jest.requireActual('../../cache/nativeSnapshotCache'),
  readNativeCollectionSnapshot: jest.fn(async () => null),
  writeNativeCollectionSnapshot: jest.fn(async () => undefined),
}));

jest.mock('../../realtime/hubRealtimeSocket', () => ({
  hubRealtimeSocket: {
    onTaskChanged: jest.fn(() => jest.fn()),
    on: jest.fn(() => jest.fn()),
  },
}));

jest.mock('../../components/tasks/NativeTaskRow', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return {
    NativeTaskRow: React.memo(({ task }: { task: { id: string; title: string } }) => {
      mockTaskRowRender(task.id);
      return React.createElement(Text, null, task.title);
    }),
  };
});

const tasks: HubTask[] = Array.from({ length: 30 }, (_, index) => ({
  id: `task-${index}`,
  title: `Task ${String(index).padStart(2, '0')}`,
  status: 'in_progress',
  priority: 'normal',
  created_by_full_name: 'Author',
  updated_at: '2026-09-02T10:00:00+05:00',
}));

const mockedApi = taskApi as jest.Mocked<typeof taskApi>;
beforeEach(() => { jest.clearAllMocks(); mockedApi.getTasksPage.mockReset(); mockOfflineMode = false; });

it('preserves visible tasks when a refresh fails before connectivity updates', async () => {
  mockedApi.getTasksPage.mockResolvedValueOnce({ items: tasks, total: tasks.length, limit: 40, offset: 0 });
  const view = await render(<NativeTasksInboxScreen />);
  await view.findByText('Task 00');
  mockedApi.getTasksPage.mockRejectedValueOnce(new Error('Connection lost'));
  await act(async () => { await view.getByTestId('native-tasks-list').props.onRefresh(); });
  expect(view.getByText('Task 00')).toBeTruthy();
});

it('clears the previous scope when the offline filter has no saved snapshot', async () => {
  mockedApi.getTasksPage.mockResolvedValueOnce({ items: tasks, total: tasks.length, limit: 40, offset: 0 });
  const view = await render(<NativeTasksInboxScreen />);
  await view.findByText('Task 00');
  mockOfflineMode = true; await view.rerender(<NativeTasksInboxScreen />);
  await fireEvent.press(view.getByTestId('native-task-list-filters-toggle'));
  await fireEvent.press(view.getByTestId('native-task-view-creator'));
  await fireEvent.press(view.getByTestId('native-task-apply-filters'));
  await waitFor(() => expect(view.queryByText('Task 00')).toBeNull());
  expect(mockedApi.getTasksPage).toHaveBeenCalledTimes(1);
});

it('does not rerender mounted task rows for a draft keystroke or refresh spinner', async () => {
  mockedApi.getTasksPage
    .mockResolvedValueOnce({ items: tasks, total: tasks.length, limit: 40, offset: 0 })
    .mockReturnValueOnce(new Promise(() => undefined));

  const view = await render(<NativeTasksInboxScreen />);
  await waitFor(() => expect(view.getByText('Task 00')).toBeTruthy());
  mockTaskRowRender.mockClear();

  await fireEvent.press(view.getByTestId('native-task-search-toggle'));
  await fireEvent.changeText(view.getByTestId('native-tasks-search'), 't');
  const draftTypingRenders = mockTaskRowRender.mock.calls.length;
  mockTaskRowRender.mockClear();

  await act(async () => {
    view.getByTestId('native-tasks-list').props.onRefresh();
  });
  const refreshSpinnerRenders = mockTaskRowRender.mock.calls.length;

  expect({ draftTypingRenders, refreshSpinnerRenders }).toEqual({
    draftTypingRenders: 0,
    refreshSpinnerRenders: 0,
  });
});

it('updates only the changed task after a successful refresh of 30 records', async () => {
  const page = { items: tasks, total: tasks.length, limit: 40, offset: 0 };
  mockedApi.getTasksPage.mockResolvedValueOnce(page);
  const view = await render(<NativeTasksInboxScreen />);
  await view.findByText('Task 00');
  mockTaskRowRender.mockClear();

  mockedApi.getTasksPage.mockResolvedValueOnce({
    ...page,
    items: tasks.map((task, index) => ({ ...task, title: index === 0 ? 'Edited task' : task.title })),
  });
  await act(async () => { view.getByTestId('native-tasks-list').props.onRefresh(); });
  expect(await view.findByText('Edited task')).toBeTruthy();
  expect(mockTaskRowRender.mock.calls).toEqual([['task-0']]);
});

it('respects nearest deadline even when a later task has unread comments', async () => {
  const page = {
    items: [
      { ...tasks[0], title: 'Later', due_at: '2099-06-20T12:00:00Z', has_unread_comments: true },
      { ...tasks[1], title: 'Sooner', due_at: '2099-06-10T12:00:00Z' },
    ],
    total: 2, limit: 40, offset: 0,
  };
  mockedApi.getTasksPage.mockResolvedValue(page);
  const view = await render(<NativeTasksInboxScreen />);
  await view.findByText('Later');
  const titles = () => view.getAllByText(/^(Later|Sooner)$/).map(node => node.props.children);
  expect(titles()).toEqual(['Later', 'Sooner']);
  await fireEvent.press(view.getByTestId('native-task-sort-due'));
  await waitFor(() => expect(titles()).toEqual(['Sooner', 'Later']));
  await fireEvent.press(view.getByTestId('native-task-sort-due'));
  await waitFor(() => expect(titles()).toEqual(['Later', 'Sooner']));
});

it.each(['deadlines', 'gantt'])('does not mount all 40 undated tasks at once in %s', async mode => {
  const items = Array.from({ length: 40 }, (_, i) => ({ ...tasks[0], id: String(i), title: 'Undated ' + i }));
  mockedApi.getTasksPage.mockResolvedValue({ items, total: items.length, limit: 40, offset: 0 });
  const view = await render(<NativeTasksInboxScreen />);
  await view.findByText('Undated 0');
  await fireEvent.press(view.getByTestId('native-task-page-mode-current'));
  mockTaskRowRender.mockClear();
  await fireEvent.press(view.getByTestId('native-task-page-mode-' + mode));
  expect(await view.findByText('Undated 0')).toBeTruthy();
  expect(mockTaskRowRender.mock.calls.length).toBeLessThan(items.length);
});

it('uses the loaded page when switching between views sorted by deadline', async () => {
  mockedApi.getTasksPage.mockResolvedValue({ items: tasks, total: tasks.length, offset: 0, limit: 40 });
  const view = await render(<NativeTasksInboxScreen />);
  await view.findByText('Task 00');
  for (const mode of ['deadlines', 'calendar', 'gantt']) {
    await fireEvent.press(view.getByTestId('native-task-page-mode-current'));
    await fireEvent.press(view.getByTestId('native-task-page-mode-' + mode));
    expect(await view.findByTestId('native-tasks-' + mode)).toBeTruthy();
  }
  expect(mockedApi.getTasksPage).toHaveBeenCalledTimes(2);
  expect(mockedApi.getTasksPage).toHaveBeenLastCalledWith(expect.objectContaining({ sort_by: 'due_at' }));
});

it('opens live tasks without waiting for storage and ignores a late cached page', async () => {
  let finish!: () => void;
  (readNativeCollectionSnapshot as jest.Mock).mockImplementationOnce((_scope, _owner, signature) =>
    new Promise(resolve => {
      finish = () => resolve({ data: { signature, page: { items: [{ ...tasks[0], title: 'Outdated' }], total: 1 } } });
    }));
  mockedApi.getTasksPage.mockResolvedValueOnce({ items: tasks, total: tasks.length, limit: 40, offset: 0 });
  const view = await render(<NativeTasksInboxScreen />);
  expect(await view.findByText('Task 00')).toBeTruthy();
  await act(async () => { finish(); });
  expect(view.queryByText('Outdated')).toBeNull();
  expect(mockedApi.getTasksPage).toHaveBeenCalledTimes(1);
});

it('falls back to the saved task list if the live page fails before storage resolves', async () => {
  let finish!: () => void;
  (readNativeCollectionSnapshot as jest.Mock).mockImplementationOnce((_scope, _owner, signature) =>
    new Promise(resolve => {
      finish = () => resolve({ data: { signature, page: { items: tasks, total: tasks.length } } });
    }));
  mockedApi.getTasksPage.mockRejectedValueOnce(new Error('Network down'));
  const view = await render(<NativeTasksInboxScreen />);
  expect(mockedApi.getTasksPage).toHaveBeenCalledTimes(1);
  await act(async () => { finish(); });
  expect(await view.findByText('Task 00')).toBeTruthy();
  expect(view.getByText('Нет подключения. Показаны сохранённые задачи.')).toBeTruthy();
});
