import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as addressBookApi from '../../api/addressBookApi';
import { readNativeAddressBookSnapshot } from '../../cache/nativeAddressBookSnapshot';
import { NativeAddressBookScreen } from './NativeAddressBookScreen';

const mockRowRender = jest.fn();
const mockAuthValue = {
  user: {
    id: 1,
    username: 'admin',
    role: 'admin',
    permissions: ['address_book.read'],
  },
  hasPermission: () => true,
  offlineMode: false,
};

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => mockAuthValue,
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));

jest.mock('../../api/addressBookApi', () => ({
  getCompleteAddressBook: jest.fn(),
  getAddressBookStatus: jest.fn(),
  syncAddressBook: jest.fn(),
  searchAddressBook: jest.fn(async () => ({ items: [], total: 0 })),
}));

jest.mock('../../cache/nativeAddressBookSnapshot', () => ({
  readNativeAddressBookSnapshot: jest.fn(async () => null),
  writeNativeAddressBookSnapshot: jest.fn(async () => true),
}));

jest.mock('../../cache/nativeSnapshotCache', () => ({
  readNativeEntitySnapshot: jest.fn(async () => null),
  writeNativeEntitySnapshot: jest.fn(async () => undefined),
}));

jest.mock('../../navigation/moduleRegistry', () => ({
  openPortalPath: jest.fn(),
}));

jest.mock('../../addressBook/openAddressBookChat', () => ({
  openAddressBookChat: jest.fn(),
  openCachedAddressBookChat: jest.fn(),
  getAddressBookChatCacheKey: jest.fn(() => ''),
  isAddressBookChatNotFound: jest.fn(() => false),
  getAddressBookChatErrorMessage: jest.fn(() => 'chat error'),
}));

jest.mock('../../addressBook/AddressBookEntryRow', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return {
    AddressBookEntryRow: React.memo(({ item }: { item: { full_name?: string } }) => {
      mockRowRender(item.full_name);
      return React.createElement(Text, null, item.full_name);
    }),
  };
});

const items = Array.from({ length: 30 }, (_, index) => ({
  full_name: `Employee ${String(index).padStart(2, '0')}`,
  employee_code: `E${index}`,
  department: 'IT',
  position: 'Specialist',
  work_phones: [],
  personal_phones: [],
  work_emails: [],
  personal_emails: [],
}));

const mockedApi = addressBookApi as jest.Mocked<typeof addressBookApi>;

it('uses the latest offline query during a cold build and never serves the previous account while loading', async () => {
  jest.useFakeTimers();
  mockAuthValue.offlineMode = true;
  try {
    const saved = Array.from({ length: 5000 }, (_, id) => ({
      ...items[0], employee_code: `A${id}`, full_name: `Employee ${id}`,
    }));
    jest.mocked(readNativeAddressBookSnapshot)
      .mockResolvedValueOnce({ savedAt: 1, data: { items: saved, total: 5000 } })
      .mockReturnValueOnce(new Promise(() => {}));
    const view = await render(<NativeAddressBookScreen />);
    const input = view.getByTestId('address-book-search-input');
    await fireEvent.changeText(input, 'Employee 41');
    await fireEvent.changeText(input, 'Employee 4999');
    expect(view.queryByText(/сотрудники не найдены/)).toBeNull();
    await act(async () => { await jest.advanceTimersByTimeAsync(50); });
    expect(view.getByTestId('address-book-entry-list').props.data).toEqual([saved[4999]]);
    mockAuthValue.user.id = 2;
    await view.rerender(<NativeAddressBookScreen />);
    expect(view.queryByTestId('address-book-entry-list')).toBeNull();
    expect(view.getByTestId('address-book-search-input')).toHaveDisplayValue('');
    await view.unmount();
  } finally {
    mockAuthValue.user.id = 1;
    mockAuthValue.offlineMode = false;
    jest.useRealTimers();
  }
});

it('filters and clears a saved directory without waiting for a typing pause or contacting the server', async () => {
  jest.useFakeTimers();
  mockAuthValue.offlineMode = true;
  try {
    const saved = [...items, { ...items[0], employee_code: 'last', full_name: 'Пётр Сидоров',
      work_phones: [{ kind: 'Рабочий', value: '8 (900) 456-78-99', normalized: '79004567899' }] }];
    jest.mocked(readNativeAddressBookSnapshot).mockResolvedValueOnce({
      savedAt: 1, data: { items: saved, total: saved.length, has_more: false },
    });
    const view = await render(<NativeAddressBookScreen />);
    const input = view.getByTestId('address-book-search-input');
    const results = () => view.getByTestId('address-book-entry-list').props.data;
    expect(results()).toHaveLength(saved.length);
    await fireEvent.changeText(input, 'петр');
    expect(results()).toEqual([saved.at(-1)]);
    await fireEvent.changeText(input, 'петр 7900456');
    expect(results()).toEqual([saved.at(-1)]);
    await fireEvent.changeText(input, 'петр 79004561');
    expect(results()).toHaveLength(0);
    await fireEvent.press(view.getByLabelText('Очистить поиск'));
    expect(results()).toHaveLength(saved.length);
    await act(async () => { jest.advanceTimersByTime(500); });
    expect(mockedApi.searchAddressBook).not.toHaveBeenCalled();
    expect(mockedApi.getAddressBookStatus).not.toHaveBeenCalled();
    expect(mockedApi.getCompleteAddressBook).not.toHaveBeenCalled();
    await view.unmount();
  } finally {
    mockAuthValue.offlineMode = false;
    jest.useRealTimers();
  }
});

it('does not rerender address-book rows for an immediate keystroke or sync spinner', async () => {
  mockedApi.getCompleteAddressBook.mockResolvedValue({
    items,
    total: items.length,
    has_more: false,
  });
  mockedApi.getAddressBookStatus.mockResolvedValue({ count: items.length });
  mockedApi.syncAddressBook.mockReturnValue(new Promise(() => undefined));

  const view = await render(<NativeAddressBookScreen />);

  await waitFor(() => expect(view.getByText('Employee 00')).toBeTruthy());
  mockRowRender.mockClear();

  await fireEvent.changeText(view.getByTestId('address-book-search-input'), 'e');
  const immediateTypingRenders = mockRowRender.mock.calls.length;
  mockRowRender.mockClear();

  await fireEvent.press(view.getByTestId('address-book-sync'));
  const syncSpinnerRenders = mockRowRender.mock.calls.length;
  expect(mockedApi.syncAddressBook).toHaveBeenCalledTimes(1);
  expect({ immediateTypingRenders, syncSpinnerRenders }).toEqual({
    immediateTypingRenders: 0,
    syncSpinnerRenders: 0,
  });
});
