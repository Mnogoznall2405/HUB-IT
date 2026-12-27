import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { File, Paths } from 'expo-file-system';
import { router } from 'expo-router';
import * as taskApi from '../../api/taskApi';
import { clearNativeFormDrafts, createNativeFormDraftSession } from '../../drafts/nativeFormDrafts';
import { NativeTaskCreateScreen } from './NativeTaskCreateScreen';

const mockStore = new Map<string, string>();
jest.mock('../../cache/nativeSnapshotStorage', () => ({
  readEncryptedNativeSnapshot: jest.fn(async (scope: string, user: number) => mockStore.get(`${user}:${scope}`) || null),
  writeEncryptedNativeSnapshot: jest.fn(async (scope: string, user: number, data: string) => { mockStore.set(`${user}:${scope}`, data); return true; }),
  deleteEncryptedNativeSnapshot: jest.fn(async (scope: string, user: number) => { mockStore.delete(`${user}:${scope}`); }),
}));
const mockAuth = { user: { id: 1 }, offlineMode: false, hasPermission: () => true };
jest.mock('../../auth/AuthContext', () => ({ useAuth: () => mockAuth }));
jest.mock('../../preferences/PreferencesContext', () => ({ usePreferences: () => ({ preferences: { theme_mode: 'system' } }) }));
jest.mock('../../api/taskApi', () => ({
  getTaskProjects: jest.fn(async () => [{ id: 'project', name: 'Project' }]), getTaskObjects: jest.fn(async () => []),
  searchTaskAssignees: jest.fn(async () => [{ id: 7, full_name: 'Assignee' }]), searchTaskControllers: jest.fn(async () => []),
  createTask: jest.fn(), uploadTaskAttachment: jest.fn(),
}));
jest.mock('../../api/departmentsApi', () => ({ listDepartments: jest.fn(async () => []) }));

const draft = () => createNativeFormDraftSession(1, 'task-create');
const submitId = 'native-task-create-submit';
const form = {
  title: 'Existing created task', description: 'Preserved', dueDate: '', emailReminder: 'default', priority: 'normal',
  selectedAssigneeIds: [7], projectId: 'project', controllerId: null, observerIds: [], objectId: '', departmentId: '', visibility: 'private',
  checklistText: '', checklistItems: [], protocolDate: '2026-09-01', newProjectName: '', newObjectName: '',
};
const partial = (id: string, ...failed: number[]) => Object.assign([{ id }], {
  failed: failed.map((assignee_user_id) => ({ assignee_user_id })),
});

async function openForm() {
  const view = await render(<NativeTaskCreateScreen />);
  await waitFor(() => expect(view.getByTestId(submitId)).toBeEnabled());
  return view;
}

beforeEach(async () => {
  await clearNativeFormDrafts();
  mockAuth.offlineMode = false;
  mockAuth.user.id = 1;
  mockStore.clear();
  jest.mocked(taskApi.createTask).mockReset();
  jest.mocked(taskApi.uploadTaskAttachment).mockReset().mockResolvedValue({ id: 'attachment', file_name: 'pending.txt' });
});

it('reopens the first page and a selected search-only assignee offline without asking the server', async () => {
  const first = await openForm();
  await fireEvent.press(first.getByTestId('native-task-select-assignees'));
  jest.mocked(taskApi.searchTaskAssignees).mockResolvedValueOnce([{ id: 99, full_name: 'Антон Орлов' }]);
  await fireEvent.changeText(first.getByTestId('native-task-create-assignee-search'), 'Орлов');
  await fireEvent.press(await first.findByTestId('native-task-assignee-99'));
  await first.unmount();
  mockAuth.offlineMode = true;
  jest.mocked(taskApi.searchTaskAssignees).mockClear();
  const reopened = await render(<NativeTaskCreateScreen />);
  await fireEvent.press(await reopened.findByTestId('native-task-select-assignees'));
  expect(await reopened.findByTestId('native-task-assignees-selected')).toHaveTextContent('Выбрано: Антон Орлов');
  await reopened.findByTestId('native-task-assignee-7');
  await fireEvent.changeText(reopened.getByTestId('native-task-create-assignee-search'), 'орлов');
  expect(reopened.queryByTestId('native-task-assignee-7')).toBeNull();
  await fireEvent.press(reopened.getByTestId('native-task-assignee-99'));
  expect(reopened.queryByTestId('native-task-assignees-selected')).toBeNull();
  expect(reopened.getByTestId(submitId)).toBeDisabled();
  mockAuth.user.id = 2;
  await reopened.rerender(<NativeTaskCreateScreen />);
  await fireEvent.press(await reopened.findByTestId('native-task-select-assignees'));
  expect(reopened.queryByTestId('native-task-assignee-7')).toBeNull();
  expect(reopened.queryByTestId('native-task-assignee-99')).toBeNull();
  expect(taskApi.searchTaskAssignees).not.toHaveBeenCalled();
});

it('keeps the cached task candidates after a failed refresh but replaces them with a confirmed empty list', async () => {
  const online = await openForm();
  await online.unmount();
  jest.mocked(taskApi.searchTaskAssignees).mockRejectedValueOnce(new Error('No network'));
  const failed = await openForm();
  await failed.unmount();
  mockAuth.offlineMode = true;
  const offline = await render(<NativeTaskCreateScreen />);
  await fireEvent.press(await offline.findByTestId('native-task-select-assignees'));
  await offline.findByTestId('native-task-assignee-7');
  await offline.unmount();
  mockAuth.offlineMode = false;
  jest.mocked(taskApi.searchTaskAssignees).mockResolvedValueOnce([]);
  const empty = await openForm();
  await empty.unmount();
  mockAuth.offlineMode = true;
  const again = await render(<NativeTaskCreateScreen />);
  await fireEvent.press(await again.findByTestId('native-task-select-assignees'));
  await again.findByText('Подключитесь к сети, чтобы загрузить исполнителей.');
  expect(again.queryByTestId('native-task-assignee-7')).toBeNull();
});

it('retries a failed draft read without enabling a duplicate task or overwriting recovery data', async () => {
  await draft().write({ ...form, files: [], uploadRecovery: { taskIds: [], pending: [], creating: true } });
  const original = mockStore.get('1:form-draft-task-create')!;
  mockStore.set('1:form-draft-task-create', '{');
  const view = await render(<NativeTaskCreateScreen />);
  const retry = await view.findByText('Повторить чтение');
  expect(view.queryByTestId(submitId)).toBeNull();
  mockStore.set('1:form-draft-task-create', original);
  await fireEvent.press(retry);
  await view.findByText('Результат создания неизвестен');
  expect(view.getByTestId(submitId)).toBeDisabled();
  expect(taskApi.createTask).not.toHaveBeenCalled();
});

it('restores created task IDs and retries only remaining durable uploads after restart', async () => {
  const source = new File(Paths.cache, 'task-pending-upload'); source.write('pending attachment');
  const file = { uri: source.uri, name: 'pending.txt', size: source.size, mimeType: 'text/plain' };
  await draft().write({
    ...form, files: [file],
    uploadRecovery: { taskIds: ['already-created'], pending: [{ taskId: 'already-created', file }] },
  });
  source.delete();
  const view = await openForm();
  await fireEvent.press(view.getByTestId(submitId));
  await waitFor(() => expect(taskApi.uploadTaskAttachment).toHaveBeenCalledTimes(1));
  expect(taskApi.createTask).not.toHaveBeenCalled();
  const [taskId, upload] = jest.mocked(taskApi.uploadTaskAttachment).mock.calls[0];
  expect(taskId).toBe('already-created');
  expect(upload.uri).not.toBe(source.uri);
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith({ pathname: '/(shell)/tasks/[taskId]', params: { taskId: 'already-created' } }));
  expect(await draft().read()).toBeNull();
  await view.unmount();
});

it('commits a single partial retry before sending and blocks another after losing its response', async () => {
  await draft().write({
    ...form, files: [], uploadRecovery: { taskIds: ['first'], pending: [], needsCreate: true },
  });
  let atSend: unknown;
  let loseResponse!: (error: Error) => void;
  jest.mocked(taskApi.createTask).mockImplementationOnce(() => {
    // Read synchronously: a queued draft.read() would also see a write not awaited by submit.
    atSend = JSON.parse(mockStore.get('1:form-draft-task-create')!).state;
    return new Promise((_, reject) => { loseResponse = reject; });
  });
  const view = await openForm();
  const send = view.getByTestId(submitId);
  await act(async () => { await fireEvent.press(send); await fireEvent.press(send); });
  await waitFor(() => expect(taskApi.createTask).toHaveBeenCalledTimes(1));
  expect(atSend).toMatchObject({ uploadRecovery: { taskIds: ['first'], creating: true, needsCreate: true } });
  await act(async () => { loseResponse(new Error('response lost')); });
  await view.unmount();

  const restored = await render(<NativeTaskCreateScreen />);
  await restored.findByText('Результат создания неизвестен');
  expect(restored.getByTestId(submitId)).toBeDisabled();
  await fireEvent.press(restored.getByTestId(submitId));
  expect(taskApi.createTask).toHaveBeenCalledTimes(1);
  await restored.unmount();
});

it('keeps all created IDs and only the last failed assignee through two partial results and restart', async () => {
  await draft().write({ ...form, selectedAssigneeIds: [7, 8, 9], assignmentMode: 'separate', files: [], uploadRecovery: null });
  jest.mocked(taskApi.createTask)
    .mockResolvedValueOnce(partial('first', 8, 9))
    .mockResolvedValueOnce(partial('second', 9))
    .mockResolvedValueOnce([{ id: 'third' }]);
  const view = await openForm();
  await fireEvent.press(view.getByTestId(submitId));
  await view.findByText(/Создано 1 из 3 задач/);
  await fireEvent.press(view.getByTestId(submitId));
  await view.findByText(/Создано 1 из 2 задач/);
  expect(view.queryByTestId('native-task-assignment-mode-separate')).toBeNull();
  await view.unmount();
  expect(await draft().read()).toMatchObject({
    selectedAssigneeIds: [9], assignmentMode: 'shared', uploadRecovery: { taskIds: ['first', 'second'], needsCreate: true },
  });

  const restored = await openForm();
  expect(taskApi.createTask).toHaveBeenCalledTimes(2);
  await fireEvent.press(restored.getByTestId(submitId));
  expect(await restored.findByTestId('native-task-created-second')).toBeEnabled();
  expect(restored.getByTestId('native-task-created-third')).toBeEnabled();
  expect(restored.queryByTestId(submitId)).toBeNull();
  await fireEvent.press(restored.getByTestId('native-task-created-first'));
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith({ pathname: '/(shell)/tasks/[taskId]', params: { taskId: 'first' } }));
  expect(jest.mocked(taskApi.createTask).mock.calls.map(([payload]) => payload.assignee_user_ids)).toEqual([[7, 8, 9], [8, 9], [9]]);
  expect(jest.mocked(taskApi.createTask).mock.calls[2][0]).not.toHaveProperty('assignment_mode');
  await restored.unmount();
});

it('resumes a partial create interrupted during upload without repeating a completed file', async () => {
  const files = ['a.txt', 'b.txt'].map((name) => {
    const source = new File(Paths.cache, name); source.write(name);
    return { uri: source.uri, name, size: source.size, mimeType: 'text/plain' };
  });
  await draft().write({ ...form, selectedAssigneeIds: [7, 8], assignmentMode: 'separate', files, uploadRecovery: null });
  jest.mocked(taskApi.createTask).mockResolvedValueOnce(partial('first', 8)).mockResolvedValueOnce([{ id: 'second' }]);
  let finishFirst!: () => void;
  const upload = jest.mocked(taskApi.uploadTaskAttachment)
    .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = () => resolve({ id: 'a', file_name: 'a.txt' }); }))
    .mockImplementationOnce(() => new Promise(() => {})); // App stopped while b.txt was in flight.
  const view = await openForm();
  await fireEvent.press(view.getByTestId(submitId));
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  expect(await draft().read()).toMatchObject({
    selectedAssigneeIds: [8], uploadRecovery: { taskIds: ['first'], needsCreate: true, pending: [{ file: { name: 'a.txt' } }, { file: { name: 'b.txt' } }] },
  });
  await act(async () => { finishFirst(); });
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
  await view.unmount();

  const restored = await openForm();
  expect(upload).toHaveBeenCalledTimes(2);
  expect(taskApi.createTask).toHaveBeenCalledTimes(1);
  await fireEvent.press(restored.getByTestId(submitId));
  await fireEvent.press(await restored.findByTestId('native-task-created-second'));
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith({ pathname: '/(shell)/tasks/[taskId]', params: { taskId: 'second' } }));
  expect(taskApi.createTask).toHaveBeenLastCalledWith(expect.objectContaining({ assignee_user_ids: [8] }));
  expect(upload.mock.calls.slice(2).map(([id, file]) => [id, file.name])).toEqual([
    ['first', 'b.txt'], ['second', 'a.txt'], ['second', 'b.txt'],
  ]);
  expect(await draft().read()).toBeNull();
  await restored.unmount();
});
