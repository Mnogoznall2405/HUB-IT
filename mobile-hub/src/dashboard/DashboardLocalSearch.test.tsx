import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { router } from 'expo-router';
import * as addressBookFormat from '../addressBook/addressBookFormat';
import type { EquipmentRecord } from '../api/databaseApi';
import type { HubTask } from '../api/taskApi';
import * as addressBookSnapshot from '../cache/nativeAddressBookSnapshot';
import * as equipmentCatalog from '../cache/nativeEquipmentCatalogSnapshot';
import * as snapshotCache from '../cache/nativeSnapshotCache';
import * as chatInbox from '../chat/nativeChatInboxSnapshot';
import * as nativeDatabaseSnapshot from '../database/nativeDatabaseSnapshot';
import { getFluentTokens } from '../theme/fluentTokens';
import { nativeTaskInboxRequest } from '../tasks/nativeTaskInboxRequest';
import { DashboardLocalSearch } from './DashboardLocalSearch';

let mockUserId = 9101;
let mockRole = 'user';
let mockPermissions: string[] = [];

jest.mock('../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: mockUserId, username: 'local-search', full_name: 'Тест Поиска', role: mockRole },
    offlineMode: true,
    hasPermission: (permission: string) => mockPermissions.includes(permission),
  }),
}));

jest.mock('../database/nativeDatabaseFeature', () => ({ NATIVE_DATABASE_ENABLED: true }));
jest.mock('../tasks/nativeTasksFeature', () => ({ NATIVE_TASKS_ENABLED: true }));
jest.mock('../chat/nativeChatFeature', () => ({ NATIVE_CHAT_ENABLED: true }));
jest.mock('../cache/nativeAddressBookSnapshot', () => ({ readNativeAddressBookSnapshot: jest.fn() }));
jest.mock('../cache/nativeEquipmentCatalogSnapshot', () => ({ readNativeEquipmentCatalogSnapshot: jest.fn() }));
jest.mock('../chat/nativeChatInboxSnapshot', () => ({ readNativeChatInboxSnapshot: jest.fn() }));
jest.mock('../cache/nativeSnapshotCache', () => ({
  ...jest.requireActual('../cache/nativeSnapshotCache'),
  readNativeSnapshot: jest.fn(),
  readNativeCollectionSnapshot: jest.fn(),
}));

const readAddressBook = addressBookSnapshot.readNativeAddressBookSnapshot as jest.Mock;
const readEquipmentCatalog = equipmentCatalog.readNativeEquipmentCatalogSnapshot as jest.Mock;
const readChatInbox = chatInbox.readNativeChatInboxSnapshot as jest.Mock;
const readSnapshot = snapshotCache.readNativeSnapshot as jest.Mock;
const readCollection = snapshotCache.readNativeCollectionSnapshot as jest.Mock;
const tokens = getFluentTokens('light');

function equipmentRow(invNo: string, overrides: Partial<EquipmentRecord> = {}): EquipmentRecord {
  return {
    inv_no: invNo,
    serial_no: '',
    hw_serial_no: '',
    part_no: '',
    type_name: 'Ноутбук',
    model_name: 'ThinkPad',
    vendor_name: 'Lenovo',
    status_name: 'В работе',
    employee_name: 'Иванов И.И.',
    employee_dept: 'ИТ',
    employee_email: '',
    branch_name: '',
    location_name: '',
    ip_address: '',
    mac_address: '',
    network_name: '',
    domain_name: '',
    description: '',
    hub_db_id: '',
    hub_db_name: '',
    raw: {},
    ...overrides,
  };
}

const people = [
  {
    employee_code: 'EMP-1',
    full_name: 'Иванов Иван',
    position: 'Инженер',
    department: 'ИТ',
    office_address: 'Офис 1',
    office_room: '12',
    workplace_number: '5',
    work_phones: [{ kind: 'рабочий', value: '+7 111', normalized: '7111' }],
    work_emails: [{ kind: 'рабочая', value: 'ivan1@example.com', normalized: 'ivan1@example.com' }],
  },
  {
    employee_code: 'EMP-2',
    full_name: 'Иванов Иван',
    position: 'Системный администратор',
    department: 'ИТ',
    office_address: 'Офис 2',
    work_phones: [{ kind: 'рабочий', value: '+7 222', normalized: '7222' }],
    work_emails: [{ kind: 'рабочая', value: 'ivan2@example.com', normalized: 'ivan2@example.com' }],
  },
  {
    employee_code: 'EMP-3',
    full_name: 'Петров Петр',
    position: 'Кадровик',
    personal_phones: [{ kind: 'личный', value: 'иванов-личный', normalized: 'иванов' }],
    personal_emails: [{ kind: 'личная', value: 'иванов@personal.invalid', normalized: 'иванов' }],
  },
  {
    employee_code: 'EMP-4',
    full_name: 'Иванов Уволенный',
    dismissal_date: '2024-01-01',
    position: 'Бывший сотрудник',
  },
];

const equipment = [
  equipmentRow('00-А/7'),
  equipmentRow('INV-OTHER', { employee_name: 'Иванов И.И.', hub_db_id: 'MSK-ITINVENT' }),
  equipmentRow('INV-ZEBRA', { model_name: 'Zebra ZD421', employee_name: 'Петров П.П.' }),
];

function taskRow(index: number): HubTask {
  return {
    id: `task-${index}`,
    title: `Проверка ${index}`,
    description: 'Скрытое описание',
    assignee_full_name: index === 1 ? undefined : 'Иванов И.И.',
    assignees: index === 1 ? [{ user_id: 73, full_name: 'Иванов И.И.', username: 'ivanov.task' }] : undefined,
    project_name: 'Проект А',
  };
}
const tasks = Array.from({ length: 12 }, (_, index) => taskRow(index + 1));

const chats = [
  { id: 'chat-direct', kind: 'direct', title: '', direct_peer: { id: 2, full_name: 'Иванов Иван', username: 'ivanov' }, is_archived: false },
  { id: 'chat-group', kind: 'group', title: 'Проектная группа', is_group: true, is_archived: false, member_preview: [{ user: { id: 3, full_name: 'Иванов Петров', username: 'ivanovp' } }] },
  { id: 'chat-ai', kind: 'ai', title: 'Иванов AI', is_archived: false },
  { id: 'chat-archived', kind: 'direct', title: 'Иванов архив', is_archived: true },
  { id: 'chat-task', kind: 'task', title: 'Иванов задача', is_archived: false },
];

function taskSignature(allTasks: boolean): string {
  return snapshotCache.nativeCollectionSignature(nativeTaskInboxRequest(allTasks));
}

function taskSnapshot(allTasks = true) {
  const signature = taskSignature(allTasks);
  return {
    key: signature,
    savedAt: 1,
    data: {
      signature,
      page: { items: tasks, total: tasks.length, limit: tasks.length, offset: 0 },
    },
  };
}

function mockTaskCollection() {
  readCollection.mockImplementation(async (scope: string, _userId: number, key: string) => {
    if (scope === 'tasks-inbox' && key === taskSignature(true)) return taskSnapshot(true);
    if (scope === 'tasks-inbox' && key === taskSignature(false)) return taskSnapshot(false);
    return null;
  });
}

beforeEach(() => {
  mockUserId += 1;
  mockRole = 'user';
  mockPermissions = ['address_book.read', 'database.read', 'tasks.read', 'tasks.manage_all', 'chat.read'];
  jest.clearAllMocks();
  readAddressBook.mockResolvedValue({ savedAt: 1, data: { items: people, total: people.length, has_more: false } });
  readEquipmentCatalog.mockResolvedValue({ savedAt: 1, data: { databaseId: 'ITINVENT', equipment, total: equipment.length - 1 } });
  readChatInbox.mockResolvedValue({ savedAt: 1, data: { items: chats, has_more: false, next_cursor: null } });
  readSnapshot.mockImplementation(async (scope: string) => (
    scope === 'database-bootstrap'
      ? { savedAt: 1, data: { databases: [], currentDatabase: { id: 'ITINVENT', name: 'Основная база', locked: false } } }
      : null
  ));
  mockTaskCollection();
});

async function openSearch(view: Awaited<ReturnType<typeof render>>) {
  await act(async () => { fireEvent.press(view.getByLabelText('Поиск на устройстве')); });
  return view.getByLabelText('Поиск по сохранённым данным');
}

describe('DashboardLocalSearch', () => {
  it('formats each visible employee only once when paging and switching expanded contacts', async () => {
    mockPermissions = ['address_book.read'];
    const items = Array.from({ length: 43 }, (_, i) => ({
      ...people[0], full_name: `Иванов ${i + 1}`, employee_code: `id-${i}`,
      work_phones: [{ kind: 'рабочий', value: `+7 99${i}` }],
    }));
    readAddressBook.mockResolvedValue({ savedAt: 1, data: { items, total: items.length, has_more: false } });
    const subtitle = jest.spyOn(addressBookFormat, 'buildEmployeeSubtitle');
    try {
      const view = await render(<DashboardLocalSearch tokens={tokens} />);
      await fireEvent.changeText(await openSearch(view), 'Иванов');
      await view.findByLabelText('Показать ещё: Сотрудники');
      expect(subtitle).toHaveBeenCalledTimes(3);
      for (let page = 0; page < 4; page++) {
        await fireEvent.press(view.getByLabelText('Показать ещё: Сотрудники'));
      }
      expect(view.getAllByLabelText(/^Показать контакты:/)).toHaveLength(43);
      await fireEvent.press(view.getByLabelText('Показать контакты: Иванов 1'));
      expect(view.getByText('Рабочий телефон: +7 990')).toBeTruthy();
      await fireEvent.press(view.getByLabelText('Показать контакты: Иванов 43'));
      expect(view.queryByText('Рабочий телефон: +7 990')).toBeNull();
      expect(view.getByText('Рабочий телефон: +7 9942')).toBeTruthy();
      expect(subtitle).toHaveBeenCalledTimes(43);
    } finally { subtitle.mockRestore(); }
  });

  it('searches all local catalogs only after two characters, filters protected rows and opens exact destinations', async () => {
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    const input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, 'и'); });
    expect(readAddressBook).not.toHaveBeenCalled();
    expect(readEquipmentCatalog).not.toHaveBeenCalled();
    expect(readChatInbox).not.toHaveBeenCalled();

    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('ThinkPad')).toBeTruthy());
    await waitFor(() => expect(view.getByText('Проектная группа')).toBeTruthy());
    expect(view.getAllByText('Иванов Иван').length).toBeGreaterThanOrEqual(2);
    expect(view.queryByText('Петров Петр')).toBeNull();
    expect(view.queryByText('Иванов Уволенный')).toBeNull();
    expect(view.queryByText('Иванов AI')).toBeNull();
    expect(view.queryByText('Иванов архив')).toBeNull();
    expect(view.queryByText(/INV-OTHER/)).toBeNull();

    const employeeButtons = view.getAllByLabelText('Показать контакты: Иванов Иван');
    expect(employeeButtons).toHaveLength(2);
    await act(async () => { fireEvent.press(employeeButtons[0]); });
    expect(view.getByText('Рабочий телефон: +7 111')).toBeTruthy();
    expect(view.queryByText('Рабочий телефон: +7 222')).toBeNull();
    expect(view.queryByText(/личный/)).toBeNull();
    await act(async () => { fireEvent.press(employeeButtons[1]); });
    await waitFor(() => expect(view.getByText('Рабочий телефон: +7 222')).toBeTruthy());
    expect(view.queryByText('Рабочий телефон: +7 111')).toBeNull();

    await act(async () => { fireEvent.press(view.getByLabelText('Открыть: ThinkPad')); });
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: '/(shell)/database/[invNo]',
      params: { invNo: '00-А/7', databaseId: 'ITINVENT', fromLocalSearch: '1' },
    });
    expect(view.queryByLabelText('Поиск по сохранённым данным')).toBeNull();

    let nextInput = await openSearch(view);
    await act(async () => { fireEvent.changeText(nextInput, 'иванов'); });
    await waitFor(() => expect(view.getByText('Проверка 1')).toBeTruthy());
    await act(async () => { fireEvent.press(view.getByLabelText('Открыть: Проверка 1')); });
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: '/(shell)/tasks/[taskId]',
      params: { taskId: 'task-1' },
    });
    expect(view.queryByLabelText('Поиск по сохранённым данным')).toBeNull();

    nextInput = await openSearch(view);
    await act(async () => { fireEvent.changeText(nextInput, 'иванов'); });
    await waitFor(() => expect(view.getByText('Проектная группа')).toBeTruthy());
    await act(async () => { fireEvent.press(view.getByLabelText('Открыть: Проектная группа')); });
    expect(router.push).toHaveBeenLastCalledWith({
      pathname: '/(shell)/chat/[conversationId]',
      params: { conversationId: 'chat-group' },
    });
    expect(view.queryByLabelText('Поиск по сохранённым данным')).toBeNull();
  });

  it('reuses catalogs while editing in one modal and rereads them after close and reopen', async () => {
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    let input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('ThinkPad')).toBeTruthy());
    expect(readAddressBook).toHaveBeenCalledTimes(1);
    expect(readEquipmentCatalog).toHaveBeenCalledTimes(1);
    expect(readChatInbox).toHaveBeenCalledTimes(1);

    await act(async () => { fireEvent.press(view.getByLabelText('Очистить поиск')); });
    input = view.getByLabelText('Поиск по сохранённым данным');
    await act(async () => { fireEvent.changeText(input, 'иван'); });
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('ThinkPad')).toBeTruthy());
    expect(readAddressBook).toHaveBeenCalledTimes(1);
    expect(readEquipmentCatalog).toHaveBeenCalledTimes(1);
    expect(readChatInbox).toHaveBeenCalledTimes(1);

    await act(async () => { fireEvent.press(view.getByTestId('account-subpage-back')); });
    await act(async () => { fireEvent.press(view.getByLabelText('Поиск на устройстве')); });
    input = view.getByLabelText('Поиск по сохранённым данным');
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('ThinkPad')).toBeTruthy());
    expect(readAddressBook).toHaveBeenCalledTimes(2);
    expect(readEquipmentCatalog).toHaveBeenCalledTimes(2);
    expect(readChatInbox).toHaveBeenCalledTimes(2);
  });

  it('keeps successful groups visible when a source is missing and retries only that source', async () => {
    readEquipmentCatalog.mockResolvedValue(null);
    readCollection.mockImplementation(async (scope: string, userId: number, key: string) => (
      scope === 'tasks-inbox' ? taskSnapshot(true) : null
    ));
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    const input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('Проверка 1')).toBeTruthy());
    expect(view.getByText('Нет сохранённых данных в этом разделе.')).toBeTruthy();
    expect(view.queryByText('ThinkPad')).toBeNull();

    await act(async () => { fireEvent.press(view.getByLabelText('Повторить загрузку: Оборудование')); });
    await waitFor(() => expect(readEquipmentCatalog).toHaveBeenCalledTimes(2));
    expect(view.getByText('Проверка 1')).toBeTruthy();
  });

  it('recovers a rejected people load without exposing raw errors or blocking other groups', async () => {
    readAddressBook.mockRejectedValueOnce(new Error('private storage failure'));
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    const input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('ThinkPad')).toBeTruthy());
    expect(view.getByText('Не удалось прочитать сохранённые данные.')).toBeTruthy();
    expect(view.queryByText(/private storage failure/)).toBeNull();

    await act(async () => { fireEvent.press(view.getByLabelText('Повторить загрузку: Сотрудники')); });
    await waitFor(() => expect(view.getAllByLabelText('Показать контакты: Иванов Иван').length).toBe(2));
  });

  it('drops pending stale results synchronously when permissions or account ownership change', async () => {
    let releasePeople: (value: unknown) => void = () => undefined;
    readAddressBook.mockImplementation(() => new Promise((resolve) => { releasePeople = resolve; }));
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    const input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(readAddressBook).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.getByText('ThinkPad')).toBeTruthy());
    expect(view.queryByLabelText('Показать контакты: Иванов Иван')).toBeNull();

    mockPermissions = mockPermissions.filter((permission) => permission !== 'address_book.read');
    await view.rerender(<DashboardLocalSearch tokens={tokens} />);
    await act(async () => {
      releasePeople({ savedAt: 1, data: { items: people, total: people.length, has_more: false } });
    });
    expect(view.queryByLabelText('Показать контакты: Иванов Иван')).toBeNull();
    await waitFor(() => expect(view.getByText('ThinkPad')).toBeTruthy());

    mockPermissions.push('address_book.read');
    mockUserId += 1000;
    await view.rerender(<DashboardLocalSearch tokens={tokens} />);
    expect((view.getByLabelText('Поиск по сохранённым данным') as { props: { value?: string } }).props.value).toBe('');
  });

  it('changes the task collection signature after a management downgrade', async () => {
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    const input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('Проверка 1')).toBeTruthy());
    expect(readCollection).toHaveBeenCalledWith('tasks-inbox', mockUserId, taskSignature(true));

    readCollection.mockImplementation(async (scope: string, _userId: number, key: string) => (
      scope === 'tasks-inbox' && key === taskSignature(true) ? taskSnapshot(true) : null
    ));
    mockPermissions = mockPermissions.filter((permission) => permission !== 'tasks.manage_all');
    await view.rerender(<DashboardLocalSearch tokens={tokens} />);
    expect(view.queryByText('Проверка 1')).toBeNull();
    await waitFor(() => expect(readCollection).toHaveBeenCalledWith('tasks-inbox', mockUserId, taskSignature(false)));
    await waitFor(() => expect(view.getByText('Нет сохранённых данных в этом разделе.')).toBeTruthy());
    expect(view.queryByText('Проверка 1')).toBeNull();
    expect(taskSignature(true)).not.toBe(taskSignature(false));
  });

  it('does not enumerate directories for punctuation and bounds show-more expansion', async () => {
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    const input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, '!!'); });
    await waitFor(() => expect(view.getByText('Совпадений нет')).toBeTruthy());
    expect(view.getAllByText('Совпадений нет')).toHaveLength(1);
    expect(view.queryByText('Ничего не найдено в этом разделе.')).toBeNull();
    expect(view.queryByText('ThinkPad')).toBeNull();
    expect(view.queryByText('Петров Петр')).toBeNull();

    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('Проверка 3')).toBeTruthy());
    expect(view.queryByText('Проверка 4')).toBeNull();
    await act(async () => { fireEvent.press(view.getByLabelText('Показать ещё: Задачи')); });
    expect(view.getByText('Проверка 4')).toBeTruthy();
    expect(view.queryByText('Скрытое описание')).toBeNull();
  });

  it('uses only the authorized chat source and hides task-linked chats when tasks are unavailable', async () => {
    mockPermissions = ['chat.read'];
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    const input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('Проектная группа')).toBeTruthy());
    expect(readAddressBook).not.toHaveBeenCalled();
    expect(readEquipmentCatalog).not.toHaveBeenCalled();
    expect(readSnapshot).not.toHaveBeenCalled();
    expect(readCollection).not.toHaveBeenCalled();
    expect(view.queryByText('Иванов задача')).toBeNull();
    expect(view.queryByText('Сотрудники · 2')).toBeNull();
  });

  it('uses a genuine partial database-inbox fallback without leaking foreign or invalid rows', async () => {
    const signature = nativeDatabaseSnapshot.nativeDatabaseListSignature('ITINVENT', 'equipment', '');
    const fallbackRows = [
      equipmentRow('00-А/7'),
      equipmentRow('INV-FOREIGN', { model_name: 'ForeignMate', employee_name: 'Иванов И.И.', hub_db_id: 'MSK-ITINVENT' }),
    ];
    readEquipmentCatalog.mockResolvedValue(null);
    readCollection.mockImplementation(async (scope: string, _userId: number, key: string) => {
      if (scope === 'database-inbox' && key === signature) {
        return {
          key: signature,
          savedAt: 1,
          data: {
            signature,
            databaseId: 'ITINVENT',
            mode: 'equipment',
            query: '',
            equipment: fallbackRows,
            consumables: [],
            acts: [],
            total: 5,
            page: 1,
            pages: 1,
            truncated: true,
          },
        };
      }
      if (scope === 'tasks-inbox') return taskSnapshot(true);
      return null;
    });
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    const input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('ThinkPad')).toBeTruthy());
    expect(view.getByText('Сохранена часть списка')).toBeTruthy();
    expect(view.queryByText(/INV-FOREIGN|ForeignMate/)).toBeNull();
  });

  it('never renders a stale equipment result after the term changes', async () => {
    let releaseOld!: (rows: EquipmentRecord[]) => void;
    const pendingOld = new Promise<EquipmentRecord[]>((resolve) => { releaseOld = resolve; });
    const searchSpy = jest.spyOn(nativeDatabaseSnapshot, 'searchOfflineEquipment')
      .mockImplementationOnce(() => pendingOld);
    try {
      const view = await render(<DashboardLocalSearch tokens={tokens} />);
      const input = await openSearch(view);
      await act(async () => { fireEvent.changeText(input, 'иванов'); });
      await waitFor(() => expect(searchSpy).toHaveBeenCalledTimes(1));

      await act(async () => { fireEvent.changeText(input, 'zebra'); });
      await waitFor(() => expect(view.getByText('Zebra ZD421')).toBeTruthy());
      expect(view.queryByText('ThinkPad')).toBeNull();

      await act(async () => { releaseOld([equipment[0]]); });
      expect(view.getByText('Zebra ZD421')).toBeTruthy();
      expect(view.queryByText('ThinkPad')).toBeNull();
    } finally {
      searchSpy.mockRestore();
    }
  });

  it('treats a mismatched equipment catalog as missing instead of searching another database', async () => {
    readEquipmentCatalog.mockResolvedValue({ savedAt: 1, data: { databaseId: 'MSK-ITINVENT', equipment, total: equipment.length } });
    const view = await render(<DashboardLocalSearch tokens={tokens} />);
    const input = await openSearch(view);
    await act(async () => { fireEvent.changeText(input, 'иванов'); });
    await waitFor(() => expect(view.getByText('Проверка 1')).toBeTruthy());
    expect(view.getByText('Нет сохранённых данных в этом разделе.')).toBeTruthy();
    expect(view.queryByText('ThinkPad')).toBeNull();
  });
});
