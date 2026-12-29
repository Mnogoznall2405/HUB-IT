import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { router } from 'expo-router';
import { readNativeChatInboxSnapshot } from '../../chat/nativeChatInboxSnapshot';
import { readNativeEntitySnapshot } from '../../cache/nativeSnapshotCache';
import { useAndroidBackHandler } from '../../chat/useAndroidBackHandler';
import * as chatApi from '../../api/chatApi';
import { setChatActiveWorkspace } from '../../chat/chatActiveWorkspace';
import { chatSocket } from '../../chat/chatSocket';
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
  getConversation: jest.fn(),
  listAllConversations: jest.fn(),
  listChatFolders: jest.fn(),
  searchMessagesGlobal: jest.fn(),
  getMessagesPage: jest.fn(),
  markConversationRead: jest.fn(),
  updateConversationSettings: jest.fn(),
}));

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => mockAuth,
}));

jest.mock('../../cache/nativeSnapshotCache', () => ({
  readNativeSnapshot: jest.fn(async () => null),
  readNativeEntitySnapshot: jest.fn(async () => null),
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

jest.mock('../../components/chat/ChatGroupEditSheets', () => ({ ChatRenameSheet: () => null }));
jest.mock('../../components/chat/AiConversationActionsSheet', () => ({ AiConversationActionsSheet: () => null }));
jest.mock('../../components/chat/ChatFolderAssignSheet', () => ({ ChatFolderAssignSheet: () => null }));
jest.mock('../../components/chat/ChatFolderManagerSheet', () => ({ ChatFolderManagerSheet: () => null }));
jest.mock('../../components/chat/ChatFolderTabs', () => ({
  ChatFolderTabs: (props: unknown) => { mockFolderTabs(props); return null; },
}));
jest.mock('../../components/chat/NewChatSheet', () => ({ NewChatSheet: () => null }));
jest.mock('../../components/chat/FolderSwipeHost', () => ({
  FolderSwipeGestureContext: require('react').createContext({ pageOverRows: true }),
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

it('previews messages from this conversation only without navigating or marking read', async () => {
  api.getMessagesPage.mockResolvedValueOnce({
    items: [
      { id: 'm1', conversation_id: 'c1', sender_user_id: 2, conversation_seq: 1, body_text: 'Текст для просмотра' },
      { id: 'm2', conversation_id: 'c1', sender_user_id: 2, conversation_seq: 2, body_text: 'Текст новее' },
      { id: 'foreign', conversation_id: 'c2', sender_user_id: 2, body_text: 'Чужой текст' },
    ], has_more: false, has_older: false, has_newer: false, cursor_invalid: false,
    older_cursor_message_id: null, newer_cursor_message_id: null,
    viewer_last_read_message_id: null, viewer_last_read_at: null,
  });
  const view = await render(<NativeChatInboxScreen />);
  await fireEvent(await view.findByLabelText('Предпросмотр Chat one'), 'longPress');
  expect(await view.findByText('Текст для просмотра')).toBeTruthy();
  expect(view.getAllByText(/^Текст /).map(node => node.props.children)).toEqual(['Текст новее', 'Текст для просмотра']);
  expect(view.queryByText('Чужой текст')).toBeNull();
  expect(api.getMessagesPage).toHaveBeenCalledTimes(1);
  expect(api.markConversationRead).not.toHaveBeenCalled();
  expect(router.push).not.toHaveBeenCalled();
  await fireEvent.press(view.getByText('Закрыть'));
  expect(view.queryByText('Текст для просмотра')).toBeNull();
});

it('uses only the active user cache offline and closes the preview on account change', async () => {
  mockAuth.offlineMode = true;
  jest.mocked(readNativeChatInboxSnapshot).mockResolvedValueOnce({ savedAt: Date.now(), data: page });
  jest.mocked(readNativeEntitySnapshot).mockResolvedValueOnce({ savedAt: Date.now(), data: {
    messages: [{ id: 'm1', conversation_id: 'c1', sender_user_id: 2, body_text: 'Сохранённый текст' }],
  } });
  const view = await render(<NativeChatInboxScreen />);
  await fireEvent(await view.findByLabelText('Предпросмотр Chat one'), 'longPress');
  expect(await view.findByText('Сохранённый текст')).toBeTruthy();
  expect(api.getMessagesPage).not.toHaveBeenCalled();
  mockAuth.user.id = 2;
  await view.rerender(<NativeChatInboxScreen />);
  expect(view.queryByText('Сохранённый текст')).toBeNull();
});

it('archives selected dialogs and leaves failures selected for retry', async () => {
  const second = { ...page.items[0], id: 'c2', title: 'Chat two' };
  api.getConversationPage.mockResolvedValueOnce({ ...page, items: [page.items[0], second] });
  api.updateConversationSettings.mockImplementation(async id => {
    if (id === 'c2') throw new Error('unavailable');
    return { ...page.items[0], is_archived: true };
  });
  const view = await render(<NativeChatInboxScreen />);
  await fireEvent(await view.findByLabelText(/^Chat one/), 'longPress');
  await fireEvent.press(view.getByLabelText('Выбрать несколько'));
  await fireEvent.press(view.getByLabelText(/^Chat two/));
  expect(view.getByText('Выбрано 2')).toBeTruthy();
  await fireEvent.press(view.getByLabelText('В архив'));
  expect(await view.findByText('Выбрано 1')).toBeTruthy();
  expect(api.updateConversationSettings).toHaveBeenCalledTimes(2);
  expect(api.updateConversationSettings).toHaveBeenCalledWith('c1', { is_archived: true });
  expect(router.push).not.toHaveBeenCalled();
  expect(view.queryByText('Chat one')).toBeNull();
  await fireEvent.press(view.getByLabelText('Отменить выбор'));
  await fireEvent.press(view.getByLabelText(/^Chat two/));
  expect(router.push).toHaveBeenCalledTimes(1);
});

function updateConversation(conversation: typeof page.items[number]) {
  const listener = jest.mocked(chatSocket.on).mock.calls.find(([key]) => key === 'chat.conversation.updated')![1];
  (listener as (data: unknown) => void)({ type: 'chat.conversation.updated', payload: { conversation } });
}

it('drops dialogs archived on another device from the active selection', async () => {
  const second = { ...page.items[0], id: 'c2', title: 'Chat two' };
  api.getConversationPage.mockResolvedValueOnce({ ...page, items: [page.items[0], second] });
  const view = await render(<NativeChatInboxScreen />);
  await fireEvent(await view.findByLabelText(/^Chat one/), 'longPress');
  await fireEvent.press(view.getByLabelText('Выбрать несколько'));
  await fireEvent.press(view.getByLabelText(/^Chat two/));
  const archived = { ...second, is_archived: true };
  await act(async () => updateConversation(archived));
  expect(view.queryByText('Chat two')).toBeNull();
  expect(await view.findByText('Выбрано 1')).toBeTruthy();
  const restored = { ...second, is_archived: false };
  await act(async () => updateConversation(restored));
  expect(await view.findByText('Chat two')).toBeTruthy();
  expect(view.getByText('Выбрано 1')).toBeTruthy();
});

it('keeps new arrivals unread while marking only the originally selected messages read', async () => {
  const original = { ...page.items[0], last_message_id: 'm10', last_message_seq: 10, unread_count: 10 };
  const newer = { ...original, last_message_id: 'm11', last_message_seq: 11, unread_count: 11 };
  api.getConversationPage.mockResolvedValueOnce({ ...page, items: [original] });
  api.getConversation.mockResolvedValueOnce({ ...newer, viewer_last_read_seq: 10, unread_count: 1 });
  let resolve!: (value: boolean) => void;
  api.markConversationRead.mockReturnValueOnce(new Promise<boolean>(done => { resolve = done; }));
  const view = await render(<NativeChatInboxScreen />);
  await fireEvent(await view.findByLabelText(/^Chat one/), 'longPress');
  await fireEvent.press(view.getByLabelText('Выбрать несколько'));
  await fireEvent.press(view.getByLabelText('Прочитать выбранные'));
  await act(async () => updateConversation(newer));
  await act(async () => resolve(true));
  expect(api.markConversationRead).toHaveBeenCalledWith('c1', 'm10');
  await waitFor(() => expect(lastFolderProps().unreadCounts.personal).toBe(1));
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
