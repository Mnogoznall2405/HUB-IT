import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { useAndroidBackHandler } from '../../chat/useAndroidBackHandler';
import * as chatApi from '../../api/chatApi';
import { setChatActiveWorkspace } from '../../chat/chatActiveWorkspace';
import { NativeChatInboxScreen } from './NativeChatInboxScreen';

const mockFolderTabs = jest.fn();
const mockAuth = {
  user: { id: 1, username: 'mobile-user', role: 'user' },
  offlineMode: false,
  hasPermission: (permission: string) => permission === 'chat.write',
};

jest.mock('expo-router', () => {
  const React = require('react');
  return {
    router: { push: jest.fn(), replace: jest.fn() },
    useFocusEffect: (callback: () => void | (() => void)) => React.useEffect(callback, [callback]),
  };
});

jest.mock('../../api/chatApi', () => ({
  getConversationPage: jest.fn(),
  listAllConversations: jest.fn(),
  listChatFolders: jest.fn(),
  searchMessagesGlobal: jest.fn(),
}));

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => mockAuth,
}));

jest.mock('../../cache/nativeSnapshotCache', () => ({
  readNativeSnapshot: jest.fn(async () => null),
  writeNativeSnapshot: jest.fn(async () => true),
}));

jest.mock('../../chat/nativeChatInboxSnapshot', () => ({
  readNativeChatInboxSnapshot: jest.fn(async () => null),
  writeNativeChatInboxSnapshot: jest.fn(async () => true),
}));

jest.mock('../../chat/chatActiveConversation', () => ({
  getActiveNativeChatConversationId: jest.fn(() => null),
  subscribeNativeChatConversationRead: jest.fn(() => jest.fn()),
}));

jest.mock('../../chat/chatActiveFolder', () => ({
  getActiveChatFolderKey: jest.fn(async () => 'personal'),
  setActiveChatFolderKey: jest.fn(async () => undefined),
}));

jest.mock('../../chat/chatSocket', () => ({
  shouldUseChatHttpFallback: () => false,
  chatSocket: {
    getStatus: () => 'connected',
    on: jest.fn(() => jest.fn()),
    connect: jest.fn(async () => undefined),
    subscribeInbox: jest.fn(),
  },
}));

jest.mock('../../chat/useAndroidBackHandler', () => ({
  useAndroidBackHandler: jest.fn(),
}));

jest.mock('../../components/chat/SwipeableConversationRow', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return {
    SwipeableConversationRow: React.memo(({ item }: { item: { id: string; title: string } }) => (
      React.createElement(Text, null, item.title)
    )),
  };
});

jest.mock('../../components/chat/ChatGroupEditSheets', () => ({ ChatRenameSheet: () => null }));
jest.mock('../../components/chat/AiConversationActionsSheet', () => ({ AiConversationActionsSheet: () => null }));
jest.mock('../../components/chat/ChatConversationActionsSheet', () => ({ ChatConversationActionsSheet: () => null }));
jest.mock('../../components/chat/ChatFolderAssignSheet', () => ({ ChatFolderAssignSheet: () => null }));
jest.mock('../../components/chat/ChatFolderManagerSheet', () => ({ ChatFolderManagerSheet: () => null }));
jest.mock('../../components/chat/ChatFolderTabs', () => ({
  ChatFolderTabs: (props: unknown) => { mockFolderTabs(props); return null; },
}));
jest.mock('../../components/chat/NewChatSheet', () => ({ NewChatSheet: () => null }));
jest.mock('../../components/chat/FolderSwipeHost', () => ({
  FolderSwipeHost: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../components/layout/HubConnectionHeader', () => ({ HubConnectionInline: () => null }));
jest.mock('../../navigation/useNativeBottomNavInset', () => ({ useNativeBottomNavInset: () => 0 }));

const page = {
  items: [
    { id: 'c1', kind: 'direct' as const, title: 'Chat one', last_message_seq: 1, unread_count: 2 },
    { id: 'ai1', kind: 'ai' as const, title: 'Chat legacy', last_message_seq: 1, unread_count: 5 },
  ],
  has_more: false,
  next_cursor: null,
};
const api = chatApi as jest.Mocked<typeof chatApi>;

const lastFolderProps = () => mockFolderTabs.mock.calls.at(-1)?.[0] as {
  unreadCounts: Record<string, number>;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth.offlineMode = false;
  mockAuth.user.id = 1;
  api.getConversationPage.mockResolvedValue(page);
  api.listChatFolders.mockResolvedValue({
    items: [],
    conversation_ids_by_folder: {},
    folder_unread_counts: {},
  });
  api.searchMessagesGlobal.mockResolvedValue([]);
});

it('keeps AI history and its unread count out of chat folders', async () => {
  const view = await render(<NativeChatInboxScreen />);
  await waitFor(() => expect(view.getByText('Chat one')).toBeTruthy());
  expect(lastFolderProps().unreadCounts.personal).toBe(2);
  expect(lastFolderProps().unreadCounts.unread).toBe(2);
  expect(view.queryByText('Chat legacy')).toBeNull();
});

it.each([undefined, 'ai'] as const)('ignores a saved AI tab and old workspace links (%s)', async (requestedWorkspace) => {
  await setChatActiveWorkspace(1, 'ai');
  const view = await render(<NativeChatInboxScreen requestedWorkspace={requestedWorkspace} />);
  expect(await view.findByText('Chat one')).toBeTruthy();
  expect(view.queryByText('Chat legacy')).toBeNull();
  expect(view.queryByLabelText('ИИ')).toBeNull();
  expect(view.queryByLabelText('Открыть HUB Ассистент')).toBeNull();
});

it('excludes AI chats and message hits from local and server search without hiding regular results', async () => {
  api.listAllConversations.mockResolvedValue([{ id: 'ai2', kind: 'ai', title: 'Chat remote' }]);
  api.searchMessagesGlobal.mockResolvedValue([
    { conversation_id: 'ai1', conversation_title: 'Chat legacy', message_id: 'm1', preview: 'Old match' },
    { conversation_id: 'ai3', conversation_title: 'Other', conversation_kind: 'ai', message_id: 'm2', preview: 'Bot match' },
    { conversation_id: 'c1', conversation_title: 'Chat one', message_id: 'm3', preview: 'Regular match' },
  ]);
  const view = await render(<NativeChatInboxScreen />);
  expect(await view.findByText('Chat one')).toBeTruthy();
  await fireEvent.press(view.getByLabelText('Открыть поиск чатов'));
  await fireEvent.changeText(view.getByLabelText('Поиск чатов'), 'Chat');
  expect(view.queryByText('Chat legacy')).toBeNull();
  expect(await view.findByText(/Regular match/)).toBeTruthy();
  expect(view.queryByText(/Chat legacy|Chat remote|Old match|Bot match/)).toBeNull();
});

it('keeps chat search accessible across reconnects', async () => {
  mockAuth.offlineMode = true;
  const view = await render(<NativeChatInboxScreen />);
  expect(view.queryByLabelText('Поиск чатов')).toBeNull();
  await fireEvent.press(view.getByLabelText('Открыть поиск чатов'));
  mockAuth.offlineMode = false;
  await view.rerender(<NativeChatInboxScreen />);
  expect(view.getByLabelText('Поиск чатов')).toBeEnabled();
  expect(view.queryByLabelText('Создать диалог')).toBeNull();
  await fireEvent.press(view.getByLabelText('Закрыть поиск чатов'));
  expect(view.queryByLabelText('Поиск чатов')).toBeNull();
  expect(view.getByLabelText('Открыть поиск чатов')).toBeEnabled();
  await fireEvent.press(view.getByLabelText('Открыть поиск чатов'));
  await fireEvent.changeText(view.getByLabelText('Поиск чатов'), 'query');
  const back = jest.mocked(useAndroidBackHandler).mock.lastCall![0];
  await act(async () => { expect(back()).toBe(true); });
  expect(view.getByLabelText('Создать диалог')).toBeEnabled();
  await fireEvent.press(view.getByLabelText('Открыть поиск чатов'));
  expect(view.getByLabelText('Поиск чатов').props.value).toBe('');
});

it('keeps pinned conversations above recent messages and preserves ties', async () => {
  api.getConversationPage.mockResolvedValue({
    items: [
      { id: 'one', kind: 'direct', title: 'Older', last_message_at: '2026-03-20T08:30:00Z' },
      { id: 'two', kind: 'direct', title: 'First tie', last_message_at: '2026-03-21T08:30:00Z' },
      { id: 'three', kind: 'direct', title: 'Second tie', last_message_at: '2026-03-21T08:30:00Z' },
      { id: 'four', kind: 'direct', title: 'Pinned', is_pinned: true },
    ],
    has_more: false, next_cursor: null,
  });
  const view = await render(<NativeChatInboxScreen />);
  await view.findByText('Older');
  expect(view.getAllByText(/^(Older|First tie|Second tie|Pinned)$/).map(node => node.props.children))
    .toEqual(['Pinned', 'First tie', 'Second tie', 'Older']);
});
