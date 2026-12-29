import { act, render, waitFor } from '@testing-library/react-native';
import * as groupsApi from '../../api/groupsAccessApi';
import { NativeGroupsAccessScreen } from './NativeGroupsAccessScreen';

const mockGroupIconRender = jest.fn();

jest.mock('@expo/vector-icons/MaterialCommunityIcons', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return function MockMaterialCommunityIcons({ name }: { name: string }) {
    if (name === 'folder-lock-outline') mockGroupIconRender();
    return React.createElement(Text, null, name);
  };
});

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    offlineMode: false,
    hasPermission: () => true,
  }),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));

jest.mock('../../api/groupsAccessApi', () => ({
  getGroupsAccessStatus: jest.fn(),
  listGroupsAccessGroups: jest.fn(),
}));

const groups = Array.from({ length: 30 }, (_, index): groupsApi.GroupsAccessGroup => ({
  dn: `CN=Group-${index},OU=Tyumen`,
  cn: `Group-${index}`,
  branch: 'Тюмень',
  folder_label: `Папка ${index}`,
  folder_path: `Общие/Папка ${String(index).padStart(2, '0')}`,
  access_level: index % 2 === 0 ? 'read' : 'write',
  member_count: index + 1,
  description: '',
}));

const mockedApi = groupsApi as jest.Mocked<typeof groupsApi>;

beforeEach(() => {
  jest.clearAllMocks();
  mockedApi.getGroupsAccessStatus.mockResolvedValue({
    status: 'ok',
    last_sync_at: '2026-09-02T12:00:00Z',
    error: '',
    branches: ['Тюмень'],
    summary: { group_count: groups.length, user_count: 100 },
  });
  mockedApi.listGroupsAccessGroups.mockResolvedValue({
    items: groups,
    total: groups.length,
    page: 1,
    limit: 40,
    has_more: false,
    synced_at: '2026-09-02T12:00:00Z',
  });
});

it('does not rerender mounted access-group cards for the refresh spinner', async () => {
  const view = await render(<NativeGroupsAccessScreen />);
  await waitFor(() => expect(view.getByText('Общие/Папка 09')).toBeTruthy());
  expect(mockGroupIconRender).toHaveBeenCalled();
  mockGroupIconRender.mockClear();

  mockedApi.listGroupsAccessGroups.mockReturnValueOnce(new Promise(() => undefined));
  await act(async () => {
    view.getByTestId('native-groups-access-groups-list').props.onRefresh();
  });

  expect(mockGroupIconRender).toHaveBeenCalledTimes(0);
});

it('updates only the changed group after a successful refresh', async () => {
  const view = await render(<NativeGroupsAccessScreen />);
  await view.findByText('Общие/Папка 09');
  expect(mockGroupIconRender.mock.calls.length).toBeGreaterThan(1);
  mockGroupIconRender.mockClear();
  mockedApi.listGroupsAccessGroups.mockResolvedValueOnce({
    items: groups.map((group, index) => ({ ...group, member_count: index === 0 ? 99 : group.member_count })),
    total: groups.length,
    page: 1,
    limit: 40,
    has_more: false,
    synced_at: '2026-09-02T12:05:00Z',
  });
  await act(async () => { view.getByTestId('native-groups-access-groups-list').props.onRefresh(); });
  expect(await view.findByText('99 чел.')).toBeTruthy();
  expect(mockGroupIconRender).toHaveBeenCalledTimes(1);
});

it.each([false, true])('ignores a repeated end event before new rows commit (has_more: %s)', async (hasMore) => {
  mockedApi.listGroupsAccessGroups.mockImplementation(async ({ page = 1 } = {}) => ({
    page, items: groups.slice(page - 1, page), total: hasMore ? 3 : 2, limit: 40,
    has_more: page === 1 || (page === 2 && hasMore), synced_at: '',
  }));
  const view = await render(<NativeGroupsAccessScreen />);
  await view.findByText('Общие/Папка 00');
  const list = () => view.getByTestId('native-groups-access-groups-list');
  const pages = () => mockedApi.listGroupsAccessGroups.mock.calls.map(([params]) => params?.page);
  await act(async () => {
    const end = list().props.onEndReached;
    end();
    await Promise.resolve();
    end();
  });
  expect(pages()).toEqual([1, 2]);
  expect(view.getByText('Общие/Папка 01')).toBeTruthy();
  await act(async () => { list().props.onEndReached(); });
  expect(pages()).toEqual(hasMore ? [1, 2, 3] : [1, 2]);
  if (hasMore) expect(view.getByText('Общие/Папка 02')).toBeTruthy();
});

it('does not request the next group page when refresh starts in the same frame', async () => {
  mockedApi.listGroupsAccessGroups.mockResolvedValueOnce({
    items: groups.slice(0, 1), total: 41, page: 1, limit: 40, has_more: true, synced_at: '',
  });
  const view = await render(<NativeGroupsAccessScreen />);
  await view.findByText('Общие/Папка 00');
  const list = view.getByTestId('native-groups-access-groups-list');
  await act(async () => {
    list.props.onRefresh();
    list.props.onEndReached();
  });
  expect(mockedApi.listGroupsAccessGroups.mock.calls.map(([params]) => params?.page)).toEqual([1, 1]);
  expect(view.getByText('Общие/Папка 09')).toBeTruthy();
});
