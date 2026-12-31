import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import { Dimensions, StyleSheet } from 'react-native';
import * as Reanimated from 'react-native-reanimated';
import { router } from 'expo-router';
import * as chatApi from '../api/chatApi';
import * as docflowApi from '../api/docflowApi';
import * as hubApi from '../api/hubApi';
import * as notificationApi from '../api/notificationApi';
import * as snapshotCache from '../cache/nativeSnapshotCache';
import {
  clearNativeSnapshots,
  readNativeSnapshot,
  writeNativeCollectionSnapshot,
  writeNativeSnapshot,
} from '../cache/nativeSnapshotCache';
import { openPortalPath } from '../navigation/moduleRegistry';
import * as nativeUnreadSnapshot from '../notifications/nativeUnreadSnapshot';
import { DashboardScreen } from './DashboardScreen';
import * as DashboardMetrics from './DashboardMetrics';

let mockOfflineMode = false;
let mockThemeMode = 'system';
const mockProbe = jest.fn();
const mockSavePreferences = jest.fn(async () => ({}));
let mockDeniedPermissions: string[] = [];

const docflowAbsences = {
  status: 'available' as const,
  items: [{
    id: 'docflow:abs-1',
    employee_code: 'E-1',
    matching_status: 'matched' as const,
    display_name: 'Петров Пётр',
    starts_on: '2026-08-20',
    ends_on: '2026-08-25',
    kind: 'vacation',
    label: 'Отпуск',
    comment: 'Плановый отпуск',
    will_handle_tasks: false,
    differences: [] as string[],
  }],
  count: 1,
  unresolved_count: 0,
  as_of: '2026-08-24T10:00:00+05:00',
  zup_comparison: 'available' as const,
};

const emptyDashboard = () => ({
  announcements: { items: [], total: 0 },
  my_tasks: { items: [], total: 0 },
  unread_counts: {},
  summary: {},
  absences_today: { count: 0, items: [] },
});

jest.mock('../api/chatApi', () => ({ getUnreadSummary: jest.fn() }));
jest.mock('../api/docflowApi', () => ({ getInboxSummary: jest.fn(), listDocflowAbsences: jest.fn() }));
jest.mock('../api/hubApi', () => ({ getHubDashboard: jest.fn(), getHubAbsences: jest.fn() }));
jest.mock('../api/notificationApi', () => ({ getMailUnreadSnapshot: jest.fn() }));
jest.mock('../notifications/nativeUnreadSnapshot', () => ({
  getNativeUnreadSnapshot: jest.fn(),
}));
jest.mock('../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'cached-user', full_name: 'Иван Иванов', role: 'user', permissions: [] },
    offlineMode: mockOfflineMode,
    checkServerNow: mockProbe,
    hasPermission: (permission: string) => !mockDeniedPermissions.includes(permission),
  }),
}));
jest.mock('../preferences/PreferencesContext', () => ({
  usePreferences: () => ({
    preferences: {
      theme_mode: mockThemeMode,
      dashboard_sections: ['attention', 'tasks', 'absences', 'communication', 'news'],
      dashboard_mobile_sections: [],
    },
    savePreferences: mockSavePreferences,
  }),
}));
jest.mock('../navigation/useNativeBottomNavInset', () => ({ useNativeBottomNavInset: () => 0 }));
jest.mock('../navigation/moduleRegistry', () => ({
  openNativeNotifications: jest.fn(),
  openPortalPath: jest.fn(),
}));

describe('DashboardScreen cache', () => {
  beforeEach(async () => {
    mockOfflineMode = false;
    mockDeniedPermissions = [];
    jest.clearAllMocks();
    mockSavePreferences.mockResolvedValue({} as never);
    await clearNativeSnapshots(1);
    jest.mocked(hubApi.getHubDashboard).mockReset();
    jest.mocked(docflowApi.getInboxSummary).mockReset().mockResolvedValue({ status: 'available', count: 0, truncated: false });
    jest.mocked(docflowApi.listDocflowAbsences).mockReset().mockResolvedValue(docflowAbsences);
    jest.mocked(nativeUnreadSnapshot.getNativeUnreadSnapshot).mockResolvedValue({
      tasks_open: 0,
      tasks_open_total: 0,
      chat_messages_unread_total: 3,
      mail_unread: 2,
      mail_state: 'ok',
      notifications_unread_total: 0,
      announcements_unread: 0,
      successful_sources: 3,
    });
  });


  it.each(['dark', 'light'])('keeps profile and layout controls reachable at 320px with large text in %s mode', async theme => {
    const original = Dimensions.get('window');
    mockThemeMode = theme;
    try {
      await act(async () => { Dimensions.set({ window: { ...original, width: 320, height: 640, fontScale: 1.8 } }); });
      jest.mocked(hubApi.getHubDashboard).mockResolvedValue(emptyDashboard());
      const view = await render(<DashboardScreen />);
      await fireEvent.press(view.getByRole('button', { name: 'Мой профиль' }));
      expect(router.push).toHaveBeenCalledWith('/(shell)/menu/profile');
      await fireEvent.press(view.getByRole('button', { name: 'Настроить главную' }));
      expect(await view.findByText('Настроить главную')).toBeTruthy();
      await view.unmount();
    } finally {
      mockThemeMode = 'system';
      await act(async () => { Dimensions.set({ window: original }); });
    }
  });

  it('keeps overdue tasks visible while opening individual acts from the folded group', async () => {
    const acts = ['act/21', 'act/22', 'act/23'].map(id => ({
      id, title: 'Загрузить подписанный акт', integration_kind: 'transfer_act_upload',
      integration_payload: { pending_groups_total: 1 },
    }));
    const items = [{ ...acts[0], is_overdue: true, title: 'Срочный акт' }, ...acts.slice(1)];
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue({ ...emptyDashboard(), my_tasks: { items } });
    const view = await render(<DashboardScreen />);
    const group = await view.findByRole('button', { name: 'Акты перемещения, задач: 2' });
    expect(view.getByText('Срочный акт')).toBeTruthy();
    expect(view.queryByText('Загрузить подписанный акт')).toBeNull();
    await fireEvent.press(group);
    expect(view.getAllByText('Загрузить подписанный акт')).toHaveLength(2);
    await fireEvent(view.getByTestId('dashboard-acts-content'), 'layout', {
      nativeEvent: { layout: { height: 140, width: 320 } },
    });
    await fireEvent.press(view.getAllByTestId('dashboard-task-row')[2]);
    expect(openPortalPath).toHaveBeenCalledWith('/tasks?task=act%2F23');
    await fireEvent.press(group);
    expect(view.queryByText('Загрузить подписанный акт')).toBeNull();
    await fireEvent.press(group);
    await fireEvent.press(group);
    await fireEvent.press(group);
    expect(view.getByRole('button', { name: 'Акты перемещения, задач: 2', expanded: true })).toBeTruthy();
    expect(view.getAllByText('Загрузить подписанный акт')).toHaveLength(2);
    await fireEvent.press(view.getAllByText('Загрузить подписанный акт')[0]);
    expect(openPortalPath).toHaveBeenLastCalledWith('/tasks?task=act%2F22');
  });

  it('keeps reopened acts available when the previous close finishes late', async () => {
    const motion = jest.spyOn(DashboardMetrics, 'useDashboardMotion').mockReturnValue(true);
    const completions: Array<() => void> = [];
    const timing = jest.spyOn(Reanimated, 'withTiming').mockImplementation((target, _config, callback) => {
      if (target === 0 && callback) completions.push(() => callback(true));
      return target;
    });
    try {
      const items = ['31', '32'].map(id => ({
        id, title: 'Акт ' + id, integration_kind: 'transfer_act_upload',
        integration_payload: { pending_groups_total: 1 },
      }));
      jest.mocked(hubApi.getHubDashboard).mockResolvedValue({ ...emptyDashboard(), my_tasks: { items } });
      const view = await render(<DashboardScreen />);
      const group = await view.findByRole('button', { name: 'Акты перемещения, задач: 2' });
      await fireEvent.press(group);
      await fireEvent(view.getByTestId('dashboard-acts-content'), 'layout', {
        nativeEvent: { layout: { height: 140, width: 320 } },
      });
      await fireEvent.press(group);
      expect(view.queryByText('Акт 32')).toBeNull();
      await fireEvent.press(group);
      expect(completions).toHaveLength(1);
      await act(async () => completions[0]());
      await fireEvent.press(view.getByText('Акт 32'));
      expect(openPortalPath).toHaveBeenLastCalledWith('/tasks?task=32');
    } finally {
      timing.mockRestore();
      motion.mockRestore();
    }
  });

  it('loads the full day only when opened and searches beyond the dashboard preview', async () => {
    const first = { id: 1, display_name: 'Ирина Волкова', kind_label: 'Отпуск', returns_on: '2026-12-29' };
    const last = { id: 9, display_name: 'Артём Котов', department: 'Отдел закупок', kind_label: 'Командировка' };
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue({
      ...emptyDashboard(), absences_today: { count: 2, on: '2026-12-27', items: [first] },
    });
    jest.mocked(hubApi.getHubAbsences).mockResolvedValue([first, last]);
    const view = await render(<DashboardScreen />);
    expect(await view.findByText(/Выход 29 дек/)).toBeTruthy();
    expect(hubApi.getHubAbsences).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Все отсутствующие'));
    const sheet = within(await view.findByTestId('dashboard-absence-list'));
    expect(await sheet.findByText(last.display_name)).toBeTruthy();
    expect(hubApi.getHubAbsences).toHaveBeenCalledWith('2026-12-27', expect.anything());
    for (const term of ['артем', 'закупок', 'командировка']) {
      await fireEvent.changeText(view.getByLabelText('Поиск отсутствующих'), term);
      expect(sheet.getByText(last.display_name)).toBeTruthy();
      expect(sheet.queryByText(first.display_name)).toBeNull();
    }
    await fireEvent.press(view.getByLabelText('Очистить поиск'));
    expect(sheet.getByText(first.display_name)).toBeTruthy();
    mockDeniedPermissions = ['dashboard.read'];
    await view.rerender(<DashboardScreen />);
    expect(view.queryByTestId('dashboard-absence-list')).toBeNull();
  });

  it('reuses searchable absence details across successive keystrokes while keeping multiword matches', async () => {
    let reads = 0;
    const others = Array.from({ length: 499 }, (_, id) => ({
      id, display_name: `Фёдор ${id}`, get department() { reads++; return 'ИТ'; }, kind: 'vacation',
    }));
    const target = { id: 499, display_name: 'Артём Котов', department: 'Отдел закупок', kind: 'trip' };
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue({
      ...emptyDashboard(), absences_today: { count: 500, items: [others[0]] },
    });
    jest.mocked(hubApi.getHubAbsences).mockResolvedValue([...others, target]);
    const view = await render(<DashboardScreen />);
    await fireEvent.press(await view.findByLabelText('Все отсутствующие'));
    await view.findByText('Показано: 500 из 500');
    const input = view.getByLabelText('Поиск отсутствующих');
    reads = 0;
    for (const term of ['ар', 'арт', 'арте', 'артем', 'артем закуп']) {
      await fireEvent.changeText(input, term);
      expect(view.getByText('Показано: 1 из 500')).toBeTruthy();
      expect(view.getByText(target.display_name)).toBeTruthy();
    }
    expect(reads).toBeLessThanOrEqual(others.length);
    await fireEvent.changeText(input, 'командировка ит');
    expect(view.getByText('Ничего не найдено')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Очистить поиск'));
    expect(view.getByText('Показано: 500 из 500')).toBeTruthy();
  });

  it('keeps the preview searchable when loading fails, then retries from the same list', async () => {
    const preview = { id: 1, display_name: 'Волкова Анна' };
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue({
      ...emptyDashboard(), absences_today: { count: 10, items: [preview] },
    });
    jest.mocked(hubApi.getHubAbsences).mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce([preview, { id: 10, display_name: 'Павлов Дмитрий' }]);
    const view = await render(<DashboardScreen />);
    await fireEvent.press(await view.findByLabelText('Отсутствуют сегодня: 10'));
    const retry = await view.findByText('Повторить');
    const list = within(view.getByTestId('dashboard-absence-list'));
    expect(list.getByText('Волкова Анна')).toBeTruthy();
    await fireEvent.press(retry);
    expect(await list.findByText('Павлов Дмитрий')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Закрыть'));
    expect(view.queryByTestId('dashboard-absence-list')).toBeNull();
  });

  it('opens a pending act from the personal dashboard and shows its author only with task access', async () => {
    const task = {
      id: 'act-17', title: 'Перемещение оборудования', created_by_full_name: 'Анна Павлова',
      integration_kind: 'transfer_act_upload', integration_payload: { pending_groups_total: 1 },
    };
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue({ ...emptyDashboard(), my_tasks: { items: [task], total: 1 } });
    const view = await render(<DashboardScreen />);
    expect(await view.findByText('Нужен подписанный акт')).toBeTruthy();
    expect(view.getByText('Иван Иванов')).toBeTruthy();
    expect(view.getByText('Анна Павлова')).toBeTruthy();
    await fireEvent.press(view.getByTestId('dashboard-task-row'));
    expect(openPortalPath).toHaveBeenCalledWith('/tasks?task=act-17');
    mockDeniedPermissions = ['tasks.read'];
    await view.rerender(<DashboardScreen />);
    expect(view.queryByText('Анна Павлова')).toBeNull();
  });

it('QR button navigates to the full inventory scanner route', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce({
      announcements: { items: [], total: 0 },
      my_tasks: { items: [], total: 0 },
      unread_counts: {},
      summary: {},
      absences_today: { count: 0, items: [] },
    });

    const view = await render(<DashboardScreen />);
    await act(async () => {});

    await fireEvent.press(view.getByLabelText('Сканировать QR'));

    expect(openPortalPath).toHaveBeenCalledWith('/database?scan=1');
  });


  it('opens device search before offline dashboard data and returns to the visible dashboard', async () => {
    mockOfflineMode = true;
    const view = await render(<DashboardScreen />);
    await act(async () => {});

    await fireEvent.press(view.getByLabelText('Поиск на устройстве'));
    expect(view.getByLabelText('Поиск по сохранённым данным')).toBeTruthy();

    await fireEvent.press(view.getByTestId('account-subpage-back'));
    expect(view.queryByLabelText('Поиск по сохранённым данным')).toBeNull();
    expect(view.getByLabelText('Поиск на устройстве')).toBeTruthy();
    expect(view.getByLabelText('Сканировать QR')).toBeTruthy();
  });

  it('keeps an open customize draft across a late dashboard rerender and saves it unchanged', async () => {
    let resolveDashboard!: (value: ReturnType<typeof emptyDashboard>) => void;
    jest.mocked(hubApi.getHubDashboard).mockImplementationOnce(() => new Promise((resolve) => {
      resolveDashboard = resolve;
    }));
    const view = await render(<DashboardScreen />);

    await fireEvent.press(view.getByLabelText('Настроить главную'));
    await fireEvent.press(view.getByLabelText('Скрыть Ближайшие задачи'));
    expect(view.queryByLabelText('Скрыть Ближайшие задачи')).toBeNull();

    await act(async () => resolveDashboard(emptyDashboard()));
    await view.rerender(<DashboardScreen />);
    expect(view.queryByLabelText('Скрыть Ближайшие задачи')).toBeNull();
    await fireEvent.press(view.getByTestId('dashboard-customize-save'));

    await waitFor(() => expect(mockSavePreferences).toHaveBeenCalledWith({
      dashboard_sections: ['attention', 'absences', 'communication', 'news'],
    }));
  });

  it('keeps a failed customize save inside the modal with the draft ready to retry', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce(emptyDashboard());
    const view = await render(<DashboardScreen />);

    await fireEvent.press(view.getByLabelText('Настроить главную'));
    await fireEvent.press(view.getByLabelText('Скрыть Ближайшие задачи'));
    mockSavePreferences.mockRejectedValueOnce(new Error('network down'));
    await fireEvent.press(view.getByTestId('dashboard-customize-save'));

    expect(await view.findByText('Не удалось сохранить настройки. Попробуйте ещё раз.')).toBeTruthy();
    expect(view.getByLabelText('Показать Ближайшие задачи')).toBeTruthy();
    expect(view.queryByText('network down')).toBeNull();

    await fireEvent.press(view.getByTestId('dashboard-customize-save'));
    await waitFor(() => expect(mockSavePreferences).toHaveBeenCalledTimes(2));
    expect(mockSavePreferences).toHaveBeenLastCalledWith({
      dashboard_sections: ['attention', 'absences', 'communication', 'news'],
    });
  });

  it('restores the current sections when customize is cancelled and reopened', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce(emptyDashboard());
    const view = await render(<DashboardScreen />);

    await fireEvent.press(view.getByLabelText('Настроить главную'));
    await fireEvent.press(view.getByLabelText('Скрыть Ближайшие задачи'));
    expect(view.queryByLabelText('Скрыть Ближайшие задачи')).toBeNull();
    await fireEvent.press(view.getByText('Отмена'));
    expect(view.queryByText('Настроить главную')).toBeNull();

    await fireEvent.press(view.getByLabelText('Настроить главную'));
    expect(view.getByLabelText('Скрыть Ближайшие задачи')).toBeTruthy();
    expect(mockSavePreferences).not.toHaveBeenCalled();
  });

  it('keeps section titles bounded away from their actions', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce(emptyDashboard());

    const view = await render(<DashboardScreen />);
    const title = await view.findByText('Ближайшие задачи');

    expect(title.props.numberOfLines).toBe(2);
    expect(StyleSheet.flatten(title.props.style)).toMatchObject({ flex: 1, minWidth: 0 });
    expect(StyleSheet.flatten(title.parent?.props.style)).toMatchObject({ gap: 10 });
    expect(StyleSheet.flatten(view.getAllByText('Все')[0].parent?.props.style)).toMatchObject({ flexShrink: 0 });
  });

  it('offline pull refresh must not issue API reads', async () => {
    mockOfflineMode=true;
    const view = await render(<DashboardScreen />);
    await act(async () => {});
    expect(hubApi.getHubDashboard).not.toHaveBeenCalled();
    expect(view.queryByLabelText('Обновить главную')).toBeNull();
    expect(view.getByTestId('native-dashboard-scroll').props.refreshControl).toBeUndefined();
  });
  it('keeps the newer refresh when initial loading finishes last', async () => {
    let finish!: (value: hubApi.HubDashboard) => void;
    const payload = (title: string) => ({ announcements: { items: [], total: 0 }, my_tasks: {
      items: [{ id: title, title, status: 'open' }], total: 1,
    }, unread_counts: {}, summary: {}, absences_today: { count: 0, items: [] } });
    jest.mocked(hubApi.getHubDashboard).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce(payload('New refresh'));
    const view = await render(<DashboardScreen />);
    await waitFor(() => expect(hubApi.getHubDashboard).toHaveBeenCalledTimes(1));
    await act(async () => { await view.getByTestId('native-dashboard-scroll').props.refreshControl.props.onRefresh(); });
    await waitFor(() => expect(view.getByText('New refresh')).toBeTruthy());
    await act(async () => finish(payload('Old initial')));
    expect(view.queryByText('Old initial')).toBeNull();
    expect(view.getByText('New refresh')).toBeTruthy();
  });
  it('shows and saves live tasks before slow counters finish and rejects their late result after disconnect', async () => {
    let finish!: (value: nativeUnreadSnapshot.NativeUnreadSnapshot) => void;
    jest.mocked(nativeUnreadSnapshot.getNativeUnreadSnapshot).mockReturnValueOnce(new Promise(done => { finish = done; }));
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce({
      ...emptyDashboard(), my_tasks: { items: [{ id: 'one', title: 'Первая задача', status: 'open' }], total: 1 },
    });
    const view = await render(<DashboardScreen />);
    await waitFor(() => expect(hubApi.getHubDashboard).toHaveBeenCalledTimes(1));
    expect(view.getByText('Первая задача')).toBeTruthy();
    mockOfflineMode = true;
    await view.rerender(<DashboardScreen />);
    await act(async () => finish({
      tasks_open: 0, tasks_open_total: 0, chat_messages_unread_total: 88, mail_unread: 99, mail_state: 'ok',
      notifications_unread_total: 0, announcements_unread: 0, successful_sources: 3,
    }));
    expect(view.getByText('Первая задача')).toBeTruthy();
    const saved = await readNativeSnapshot<{ payload: hubApi.HubDashboard; communicationCounts: { mail: number } }>('dashboard', 1);
    expect(saved?.data.payload.my_tasks?.items?.[0].title).toBe('Первая задача');
    expect(saved?.data.communicationCounts.mail).not.toBe(99);
  });

  it('does not wait for a slow disk or let an older local task replace a live one', async () => {
    const read = jest.spyOn(snapshotCache, 'readNativeSnapshot');
    let finish!: (value: snapshotCache.NativeSnapshot<unknown>) => void;
    read.mockReturnValueOnce(new Promise(done => { finish = done; }));
    const task = (title: string) => ({ ...emptyDashboard(), my_tasks: { items: [{ id: 't', title, status: 'open' }], total: 1 } });
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce(task('Свежая задача'));
    try {
      const view = await render(<DashboardScreen />);
      expect(view.getByText('Свежая задача')).toBeTruthy();
      await act(async () => finish({ savedAt: 5, data: {
        payload: task('Старая задача'), communicationCounts: { chat: 81, mail: 82 },
      } }));
      expect(view.queryByText('Старая задача')).toBeNull();
      expect(view.getByText('Свежая задача')).toBeTruthy();
      const saved = await readNativeSnapshot<{ communicationCounts: { chat: number } }>('dashboard', 1);
      expect(saved?.data.communicationCounts.chat).toBe(3);
    } finally { read.mockRestore(); }
  });

  it('keeps a live dashboard across an immediate disconnect and reopen during slow disk restore', async () => {
    const read = jest.spyOn(snapshotCache, 'readNativeSnapshot');
    let release!: (value: null) => void;
    read.mockReturnValueOnce(new Promise(done => { release = done; }));
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce({
      ...emptyDashboard(), my_tasks: { items: [{ id: 'two', title: 'Сводка до обрыва', status: 'open' }], total: 1 },
    });
    try {
      const view = await render(<DashboardScreen />);
      expect(view.getByText('Сводка до обрыва')).toBeTruthy();
      mockOfflineMode = true;
      await view.rerender(<DashboardScreen />);
      await act(async () => release(null));
      await view.unmount();
      const reopened = await render(<DashboardScreen />);
      expect(await reopened.findByText('Сводка до обрыва')).toBeTruthy();
      expect(hubApi.getHubDashboard).toHaveBeenCalledTimes(1);
    } finally { read.mockRestore(); }
  });

  it('opens tasks directly without duplicate statistics and keeps inbox shortcuts working', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue({
      ...emptyDashboard(), summary: { tasks_open_total: 15, tasks_overdue: 1, tasks_review_required: 0 },
      my_tasks: { items: [{ id: 'm-15', title: 'Проверить сеть', status: 'open' }], total: 15 },
    });
    const view = await render(<DashboardScreen />);
    const section = within(await view.findByTestId('dashboard-section-tasks'));
    const task = await section.findByText('Проверить сеть');
    expect(section.queryByText(/из 15/)).toBeNull();
    expect(section.queryByLabelText(/^(Просрочено|Требуют проверки):/)).toBeNull();
    await fireEvent.press(task);
    expect(openPortalPath).toHaveBeenLastCalledWith('/tasks?task=m-15');
    await fireEvent.press(section.getByText('Все'));
    expect(openPortalPath).toHaveBeenLastCalledWith('/tasks');
    await fireEvent.press(view.getByLabelText('Почта: 2 непрочитанных'));
    expect(openPortalPath).toHaveBeenCalledWith('/mail');
    await fireEvent.press(view.getByLabelText('Чат: 3 непрочитанных'));
    expect(openPortalPath).toHaveBeenCalledWith('/chat');
    mockDeniedPermissions = ['tasks.read', 'mail.access'];
    await view.rerender(<DashboardScreen />);
    expect(view.queryByText('Проверить сеть')).toBeNull();
    expect(view.queryByLabelText('Почта: 2 непрочитанных')).toBeNull();
  });

  it('keeps saved mail through a partial counter refresh and accepts a real zero from chat', async () => {
    await writeNativeSnapshot('dashboard', 1, {
      payload: emptyDashboard(), communicationCounts: { mail: 17, chat: 8 },
    });
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce(emptyDashboard());
    jest.mocked(nativeUnreadSnapshot.getNativeUnreadSnapshot).mockResolvedValueOnce({
      tasks_open: 0, tasks_open_total: 0, chat_messages_unread_total: 0, mail_unread: 0, mail_state: 'unknown',
      notifications_unread_total: 0, announcements_unread: 0, successful_sources: 2, badge_safe: false, missing_mail: true,
    });
    const view = await render(<DashboardScreen />);
    expect(await view.findByLabelText('Почта: 17 непрочитанных')).toBeTruthy();
    expect(view.getByLabelText('Чат: нет непрочитанных')).toBeTruthy();
    const saved = await readNativeSnapshot<{ communicationCounts: { chat: number; mail: number } }>('dashboard', 1);
    expect(saved?.data.communicationCounts).toEqual({ mail: 17, chat: 0 });
  });

  it('reuses the shared unread snapshot instead of loading Chat and Mail counters separately', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce({
      announcements: { items: [], total: 0 },
      my_tasks: { items: [], total: 0 },
      unread_counts: {},
      summary: {},
      absences_today: { count: 0, items: [] },
    });
    jest.mocked(docflowApi.getInboxSummary).mockResolvedValueOnce({
      status: 'available', count: 0, truncated: false,
    });

    await render(<DashboardScreen />);

    await waitFor(() => expect(nativeUnreadSnapshot.getNativeUnreadSnapshot).toHaveBeenCalled());
    expect(chatApi.getUnreadSummary).not.toHaveBeenCalled();
    expect(notificationApi.getMailUnreadSnapshot).not.toHaveBeenCalled();
  });

  it('shows the encrypted local snapshot before the live dashboard request completes', async () => {
    await writeNativeSnapshot('dashboard', 1, {
      payload: {
        announcements: { items: [], total: 0 },
        my_tasks: {
          items: [{ id: 'cached-task', title: 'Кэшированная задача', status: 'open' }],
          total: 1,
        },
        unread_counts: {},
        summary: {},
        absences_today: { count: 0, items: [] },
      },
      communicationCounts: { chat: 3, mail: 2 },
      docflowSummary: { status: 'available', count: 0, truncated: false },
    });
    let resolveDashboard: ((value: Awaited<ReturnType<typeof hubApi.getHubDashboard>>) => void) | undefined;
    jest.mocked(hubApi.getHubDashboard).mockImplementationOnce(() => new Promise((resolve) => {
      resolveDashboard = resolve;
    }));
    jest.mocked(chatApi.getUnreadSummary).mockResolvedValueOnce({
      messages_unread_total: 3,
      conversations_unread: 2,
    });
    jest.mocked(notificationApi.getMailUnreadSnapshot).mockResolvedValueOnce({
      unread_count: 2,
      state: 'available',
    });
    jest.mocked(docflowApi.getInboxSummary).mockResolvedValueOnce({
      status: 'available',
      count: 0,
      truncated: false,
    });

    const view = await render(<DashboardScreen />);

    await waitFor(() => expect(view.getByText('Кэшированная задача')).toBeTruthy());
    expect(hubApi.getHubDashboard).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveDashboard?.({
        announcements: { items: [], total: 0 },
        my_tasks: { items: [], total: 0 },
        unread_counts: {},
        summary: {},
        absences_today: { count: 0, items: [] },
      });
    });
  });

  it('does not save an empty dashboard when only the docflow summary succeeds before disconnect', async () => {
    jest.mocked(hubApi.getHubDashboard).mockRejectedValueOnce(new Error('network down'));
    const view = await render(<DashboardScreen />);
    await waitFor(() => expect(docflowApi.getInboxSummary).toHaveBeenCalled());
    await act(async () => {});
    expect(await readNativeSnapshot('dashboard', 1)).toBeNull();
    mockOfflineMode = true;
    await view.rerender(<DashboardScreen />);
    expect(await view.findByText('Нет сохранённой сводки')).toBeTruthy();
  });

  it('does not report an all-clear without a dashboard and offers a real connection check', async () => {
    mockOfflineMode = true;
    mockProbe.mockResolvedValueOnce(false);
    const view = await render(<DashboardScreen />);
    await act(async () => {});
    expect(view.queryByText('Всё спокойно')).toBeNull();
    expect(view.queryByText('Создать задачу')).toBeNull();
    expect(view.getByText('Нет сохранённой сводки')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Проверить связь с сервером'));
    expect(mockProbe).toHaveBeenCalledTimes(1);
    expect(await view.findByText('Сервер пока не отвечает')).toBeTruthy();
    expect(hubApi.getHubDashboard).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Офлайн-данные и очередь отправки'));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/(shell)/menu/settings/app', params: { section: 'offline' } });
    mockOfflineMode = false;
    jest.mocked(hubApi.getHubDashboard).mockResolvedValueOnce(emptyDashboard());
    await view.rerender(<DashboardScreen />);
    expect(await view.findByText('Всё спокойно')).toBeTruthy();
    expect(view.queryByText('Сервер пока не отвечает')).toBeNull();
    expect(hubApi.getHubDashboard).toHaveBeenCalledTimes(1);
  });

  it('renders the saved dashboard without protected network calls in offline mode', async () => {
    mockOfflineMode = true;
    await writeNativeSnapshot('dashboard', 1, {
      payload: {
        announcements: { items: [], total: 0 },
        my_tasks: {
          items: [{ id: 'offline-task', title: 'Офлайн-задача', status: 'open' }],
          total: 1,
        },
        unread_counts: {},
        summary: {},
        absences_today: { count: 0, items: [] },
      },
      communicationCounts: { chat: 1, mail: 1 },
      docflowSummary: { status: 'available', count: 2, truncated: false },
    });

    const view = await render(<DashboardScreen />);

    await waitFor(() => expect(view.getByText('Офлайн-задача')).toBeTruthy());
    expect(view.getByText(/Сводка от /)).toBeTruthy();
    expect(view.queryByText('Всё спокойно')).toBeNull();
    await fireEvent.press(view.getByLabelText('Открыть задачи'));
    expect(openPortalPath).toHaveBeenCalledWith('/tasks');
    expect(hubApi.getHubDashboard).not.toHaveBeenCalled();
    expect(chatApi.getUnreadSummary).not.toHaveBeenCalled();
    expect(notificationApi.getMailUnreadSnapshot).not.toHaveBeenCalled();
    expect(docflowApi.getInboxSummary).not.toHaveBeenCalled();
  });

  it('shows the docflow absence list inside the absences section', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue(emptyDashboard());

    const view = await render(<DashboardScreen />);
    await act(async () => {
      fireEvent.press(await view.findByLabelText('Документооборот · отсутствия'));
    });

    await waitFor(() => expect(view.getByText('Петров Пётр')).toBeTruthy());
    expect(view.getByText('Отпуск · 20.08.2026 — 25.08.2026 включительно')).toBeTruthy();
    expect(view.getByText('Плановый отпуск')).toBeTruthy();
    expect(view.getByText('Не будет разбирать задачи')).toBeTruthy();
    expect(view.getByText(/Источник: 1С:Документооборот · 1 записей/)).toBeTruthy();
    expect(docflowApi.listDocflowAbsences).toHaveBeenCalledWith(
      expect.objectContaining({ employeeCode: '' }),
    );
  });

  it('points to the 1C credentials setup when absences need them', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue(emptyDashboard());
    jest.mocked(docflowApi.listDocflowAbsences).mockRejectedValue(Object.assign(new Error('conflict'), {
      isAxiosError: true,
      response: { data: { detail: { code: 'DOCFLOW_CREDENTIALS_REQUIRED', message: 'Подключите' } } },
    }));

    const view = await render(<DashboardScreen />);
    await act(async () => {
      fireEvent.press(await view.findByLabelText('Документооборот · отсутствия'));
    });

    await waitFor(() => expect(view.getByText(/Подключите свою учётную запись 1С/)).toBeTruthy());
    await act(async () => {
      fireEvent.press(view.getByTestId('docflow-absences-connect'));
    });
    expect(openPortalPath).toHaveBeenCalledWith('/docflow');
  });

  it('shows the unavailable error and retries the absences request', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue(emptyDashboard());
    jest.mocked(docflowApi.listDocflowAbsences).mockRejectedValue(new Error('timeout'));

    const view = await render(<DashboardScreen />);
    await act(async () => {
      fireEvent.press(await view.findByLabelText('Документооборот · отсутствия'));
    });

    await waitFor(() => expect(view.getByText('Отсутствия Документооборота недоступны.')).toBeTruthy());
    await act(async () => {
      fireEvent.press(view.getByTestId('docflow-absences-retry'));
    });
    await waitFor(() => expect(docflowApi.listDocflowAbsences).toHaveBeenCalledTimes(2));
  });

  it('hides the docflow absences card without the address_book permission', async () => {
    mockDeniedPermissions = ['address_book.read'];
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue(emptyDashboard());

    const view = await render(<DashboardScreen />);

    await waitFor(() => expect(view.getByText('Сегодня все на месте')).toBeTruthy());
    expect(view.queryByLabelText('Документооборот · отсутствия')).toBeNull();
    expect(docflowApi.listDocflowAbsences).not.toHaveBeenCalled();
  });

  it('serves the saved absence list in offline mode without a request', async () => {
    mockOfflineMode = true;
    await writeNativeCollectionSnapshot(
      'docflow-absences',
      1,
      JSON.stringify({ employee_code: '' }),
      docflowAbsences,
    );

    const view = await render(<DashboardScreen />);
    await act(async () => {
      fireEvent.press(await view.findByLabelText('Документооборот · отсутствия'));
    });

    await waitFor(() => expect(view.getByText('Петров Пётр')).toBeTruthy());
    expect(view.getByText('Не удалось обновить. Показаны сохранённые отсутствия.')).toBeTruthy();
    expect(docflowApi.listDocflowAbsences).not.toHaveBeenCalled();
  });

  it('shows the offline error when no saved absence list exists', async () => {
    mockOfflineMode = true;

    const view = await render(<DashboardScreen />);
    await act(async () => {
      fireEvent.press(await view.findByLabelText('Документооборот · отсутствия'));
    });

    await waitFor(() => expect(view.getByText('Нет подключения и сохранённых отсутствий.')).toBeTruthy());
    expect(docflowApi.listDocflowAbsences).not.toHaveBeenCalled();
  });


  it('exposes refresh as an accessibility action on the greeting header', async () => {
    jest.mocked(hubApi.getHubDashboard).mockResolvedValue({
      announcements: { items: [], total: 0 },
      my_tasks: { items: [], total: 0 },
      unread_counts: {},
      summary: {},
      absences_today: { count: 0, items: [] },
    });

    const view = await render(<DashboardScreen />);
    await act(async () => {});
    const before = jest.mocked(hubApi.getHubDashboard).mock.calls.length;

    const header = view.getByTestId('dashboard-greeting-block');
    await act(async () => {
      header.props.onAccessibilityAction({ nativeEvent: { actionName: 'refresh' } });
    });

    expect(jest.mocked(hubApi.getHubDashboard).mock.calls.length).toBeGreaterThan(before);
  });

});
