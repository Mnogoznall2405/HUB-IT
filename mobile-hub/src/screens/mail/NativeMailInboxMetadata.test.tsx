import { readNativeCollectionSnapshot } from '../../cache/nativeSnapshotCache';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { useLocalSearchParams } from 'expo-router';
import * as mailApi from '../../api/mailApi';
import type { MailMessagePreview } from '../../api/mailApi';
import * as mailConfigApi from '../../api/mailConfigApi';
import * as mailboxApi from '../../api/mailMailboxesApi';
import { NativeMailInboxScreen } from './NativeMailInboxScreen';

let mockFolderPan: { handlers: Record<string, (...args: any[]) => void> };
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ gesture, children }: { gesture: typeof mockFolderPan; children: React.ReactNode }) => {
    mockFolderPan = gesture;
    return children;
  },
}));

const mockMailMessageRowRender = jest.fn();
let mockOfflineMode = false;
jest.mock('../../cache/nativeSnapshotCache', () => ({
  ...jest.requireActual('../../cache/nativeSnapshotCache'),
  readNativeCollectionSnapshot: jest.fn(async () => null),
  writeNativeCollectionSnapshot: jest.fn(async () => true),
}));

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'mail-performance', role: 'user' },
    offlineMode: mockOfflineMode,
    hasPermission: () => true,
  }),
}));

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark' } }),
}));

jest.mock('../../components/mail/NativeMailInboxRow', () => {
  const React = require('react');
  const { Text, View } = require('react-native');
  return {
    NativeMailInboxMessageRow: React.memo(({ item }: { item: MailMessagePreview }) => {
      mockMailMessageRowRender(item.id);
      return React.createElement(Text, null, item.subject);
    }),
    NativeMailInboxConversationRow: React.memo(() => React.createElement(View)),
    NativeMailInboxDivider: () => React.createElement(View),
  };
});

jest.mock('../../api/mailApi', () => ({
  bulkMailMessageAction: jest.fn(),
  deleteMailMessage: jest.fn(),
  getMailConversations: jest.fn(),
  getMailFolderSummary: jest.fn(),
  getMailFolderTree: jest.fn(),
  getMailMessages: jest.fn(),
  markAllMailMessagesRead: jest.fn(),
  markMailMessageRead: jest.fn(),
  markMailMessageUnread: jest.fn(),
  restoreMailMessage: jest.fn(),
}));

jest.mock('../../api/mailMailboxesApi', () => ({
  listMailboxes: jest.fn(),
}));

jest.mock('../../api/mailConfigApi', () => ({
  DEFAULT_NATIVE_MAIL_PREFERENCES: {
    reading_pane: 'right',
    density: 'comfortable',
    mark_read_on_select: false,
    show_preview_snippets: true,
    show_favorites_first: true,
  },
  getNativeMailPreferences: jest.fn(),
}));

jest.mock('../../realtime/hubRealtimeSocket', () => ({
  hubRealtimeSocket: {
    on: jest.fn(() => jest.fn()),
    onMailChanged: jest.fn(() => jest.fn()),
  },
}));

const messages = Array.from({ length: 30 }, (_, index): MailMessagePreview => ({
  id: `mail-${index}`,
  mailbox_id: 'box-1',
  folder: 'inbox',
  subject: `Mail ${String(index).padStart(2, '0')}`,
  sender_display: `Sender ${index}`,
  received_at: new Date(2026, 8, 2, 12, 0, index).toISOString(),
  is_read: false,
  body_preview: 'Stable mail preview',
  has_attachments: false,
}));

const mockedParams = useLocalSearchParams as jest.Mock;
const mockedMailApi = mailApi as jest.Mocked<typeof mailApi>;
const mockedConfigApi = mailConfigApi as jest.Mocked<typeof mailConfigApi>;
const mockedMailboxApi = mailboxApi as jest.Mocked<typeof mailboxApi>;

beforeEach(() => {
  mockOfflineMode = false;
  jest.clearAllMocks();
  mockedParams.mockReturnValue({ mailboxId: 'box-1' });
  mockedMailApi.getMailMessages.mockResolvedValue({
    items: messages,
    folder: 'inbox',
    limit: 50,
    offset: 0,
    total: messages.length,
    has_more: false,
  });
  mockedMailApi.getMailConversations.mockResolvedValue({
    items: [],
    folder: 'inbox',
    limit: 50,
    offset: 0,
    total: 0,
    has_more: false,
  });
  mockedMailApi.getMailFolderSummary.mockResolvedValue({ inbox: { total: messages.length, unread: messages.length } });
  mockedMailApi.getMailFolderTree.mockResolvedValue({ items: [{ id: 'inbox', label: 'Входящие', unread: messages.length }] });
  mockedMailboxApi.listMailboxes.mockResolvedValue([
    { id: 'box-1', label: 'Рабочая почта', mailbox_email: 'mail@example.com', is_primary: true, is_active: true },
  ]);
  mockedConfigApi.getNativeMailPreferences.mockResolvedValue({
    reading_pane: 'right',
    density: 'comfortable',
    mark_read_on_select: false,
    show_preview_snippets: true,
    show_favorites_first: true,
  });
});

it('does not rerender visible messages while typing before the search debounce', async () => {
  jest.useFakeTimers();
  try {
    const view = await render(<NativeMailInboxScreen />);
    await view.findByText('Mail 09');
    const input = view.getByTestId('native-mail-search');
    const mounted = new Set(mockMailMessageRowRender.mock.calls.map(([id]) => id));
    const renders: number[] = [];
    for (const prefix of ['З', 'Зу', 'Зуб', 'Зубк', 'Зубко', 'Зубков']) {
      mockMailMessageRowRender.mockClear();
      await fireEvent.changeText(input, prefix);
      renders.push(mockMailMessageRowRender.mock.calls.filter(([id]) => mounted.has(id)).length);
    }
    expect(mounted.size).toBeGreaterThan(0);
    expect(input.props.value).toBe('Зубков');
    expect(mockedMailApi.getMailMessages).toHaveBeenCalledTimes(1);
    expect(renders).toEqual([0, 0, 0, 0, 0, 0]);
    await view.unmount();
  } finally {
    jest.useRealTimers();
  }
});

it('does not show the old mailbox rows for an uncached offline search', async () => {
  const view = await render(<NativeMailInboxScreen />);
  await view.findByText('Mail 09');
  mockOfflineMode = true;
  await view.rerender(<NativeMailInboxScreen />);
  await fireEvent.changeText(view.getByTestId('native-mail-search'), 'not cached');
  await waitFor(() => expect(view.queryByText('Mail 09')).toBeNull());
  expect(mockedMailApi.getMailMessages).toHaveBeenCalledTimes(1);
});


it('reuses folder metadata during a search while refreshing messages and counters',async()=>{
 const view=await render(<NativeMailInboxScreen/>);
 await waitFor(()=>expect(view.getByText('Mail 09')).toBeTruthy());
 const count=()=>({messages:mockedMailApi.getMailMessages.mock.calls.length,summary:mockedMailApi.getMailFolderSummary.mock.calls.length,tree:mockedMailApi.getMailFolderTree.mock.calls.length,preferences:mockedConfigApi.getNativeMailPreferences.mock.calls.length});
 expect(count()).toEqual({messages:1,summary:1,tree:1,preferences:1});
 await fireEvent.changeText(view.getByTestId('native-mail-search'),'query');
 await waitFor(()=>expect(mockedMailApi.getMailMessages).toHaveBeenCalledTimes(2));
 expect(count()).toEqual({messages:2,summary:2,tree:1,preferences:1});
 await view.unmount();
});

it('shows live messages before a slow snapshot lookup completes', async () => {
  let finish!: () => void;
  (readNativeCollectionSnapshot as jest.Mock).mockImplementationOnce(() =>
    new Promise(resolve => { finish = () => resolve(null); }));
  const view = await render(<NativeMailInboxScreen />);
  expect(await view.findByText('Mail 00')).toBeTruthy();
  await act(async () => { finish(); });
  expect(view.getByText('Mail 00')).toBeTruthy();
  expect(mockedMailApi.getMailMessages).toHaveBeenCalledTimes(1);
});

async function swipeTitle(dx: number, success = true) {
  const { handlers } = mockFolderPan;
  const manager = { fail: jest.fn(), activate: jest.fn() };
  const touch = (x: number) => ({ allTouches: [{ x, y: 10 }], changedTouches: [{ x, y: 10 }] });
  const drag = { translationX: dx, translationY: 0, velocityX: 0 };
  await act(async () => {
    handlers.onTouchesDown(touch(130), manager);
    handlers.onTouchesMove(touch(130 + dx), manager);
    handlers.onStart();
    handlers.onUpdate(drag);
    handlers.onEnd(drag, success);
    handlers.onFinalize();
  });
}

it('pages from the folder title once per completed swipe, keeping filters and ignoring late responses', async () => {
  mockedParams.mockReturnValue({ mailboxId: 'box-1', unreadOnly: '1' });
  const view = await render(<NativeMailInboxScreen />);
  await view.findByText('Mail 00');
  expect(view.getByTestId('native-mail-folder-title')).toBeTruthy();
  await swipeTitle(100);
  await swipeTitle(-38);
  await swipeTitle(-110, false);
  expect(mockedMailApi.getMailMessages).toHaveBeenCalledTimes(1);

  let finish!: (value: Awaited<ReturnType<typeof mailApi.getMailMessages>>) => void;
  mockedMailApi.getMailMessages.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await swipeTitle(-110);
  expect(view.getByText('Отправленные')).toBeTruthy();
  expect(view.queryByText('Mail 00')).toBeNull();
  expect(mockedMailApi.getMailMessages).toHaveBeenCalledTimes(2);
  expect(mockedMailApi.getMailMessages).toHaveBeenLastCalledWith(expect.objectContaining({
    folder: 'sent', mailboxId: 'box-1', unreadOnly: true, offset: 0,
  }));
  await swipeTitle(110);
  await view.findByText('Mail 00');
  await act(async () => finish({
    items: [{ ...messages[0], subject: 'Late sent', folder: 'sent' }],
    folder: 'sent', limit: 50, offset: 0, total: 1, has_more: false,
  }));
  expect(view.queryByText('Late sent')).toBeNull();
  expect(mockedMailApi.getMailMessages).toHaveBeenCalledTimes(3);
  expect(mockedMailApi.markMailMessageRead).not.toHaveBeenCalled();
  expect(mockedMailApi.deleteMailMessage).not.toHaveBeenCalled();
});

it('includes custom folders at the end of the account order and never wraps around', async () => {
  mockedParams.mockReturnValue({ mailboxId: 'box-1', folder: 'junk', view: 'conversations' });
  mockedMailApi.getMailFolderTree.mockResolvedValue({
    items: [{ id: 'projects', label: 'Проекты' }],
  });
  const view = await render(<NativeMailInboxScreen />);
  await fireEvent.press(await view.findByLabelText('Следующая папка: Проекты'));
  await waitFor(() => expect(mockedMailApi.getMailConversations).toHaveBeenLastCalledWith(
    expect.objectContaining({ folder: 'projects', mailboxId: 'box-1' }),
  ));
  await swipeTitle(-110);
  expect(mockedMailApi.getMailConversations).toHaveBeenCalledTimes(2);
  expect(mockedMailApi.getMailMessages).not.toHaveBeenCalled();
  await swipeTitle(110);
  expect(view.getByText('Нежелательные')).toBeTruthy();
});

it('does not request another folder on an offline swipe', async () => {
  mockOfflineMode = true;
  const view = await render(<NativeMailInboxScreen />);
  await view.findByText('Входящие');
  await swipeTitle(-110);
  expect(view.getByText('Отправленные')).toBeTruthy();
  expect(mockedMailApi.getMailMessages).not.toHaveBeenCalled();
});
