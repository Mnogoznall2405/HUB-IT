import * as motion from '../../accessibility/useReducedMotion';
import { clearNativeFormDrafts, createNativeFormDraftSession } from '../../drafts/nativeFormDrafts';
import { clearNativeChatOutbox, createNativeChatOutbox } from '../../chat/nativeChatOutbox';
jest.mock('../../chat/nativeChatDraftFiles', () => ({
  persistNativeChatDraftFiles: async (_userId: number, files: unknown) => files,
  clearNativeChatDraftFiles: jest.fn(),
  deleteUnreferencedChatFiles: jest.fn(async () => undefined),
  pinNativeChatDraftFiles: () => () => undefined,
}));
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { router } from 'expo-router';
import { Alert, AppState, BackHandler, FlatList, Image, Platform, StyleSheet } from 'react-native';
import * as chatApi from '../../api/chatApi';
import { setActiveNativeChatConversationId } from '../../chat/chatActiveConversation';
import { queueIncomingShare } from '../../share/incomingShare';
import { chatSocket } from '../../chat/chatSocket';
import * as nativeAttachmentDownloads from '../../files/nativeAttachmentDownloads';
import * as nativeFilePicker from '../../files/nativeFilePicker';
import * as nativeSnapshotCache from '../../cache/nativeSnapshotCache';
import * as snapshotStorage from '../../cache/nativeSnapshotStorage';
import * as nativeChatInboxSnapshot from '../../chat/nativeChatInboxSnapshot';
import { useState } from 'react';
import { NativeChatInboxScreen } from './NativeChatInboxScreen';
import { UNREAD_FOLDERS_RELOAD_DEBOUNCE_MS } from './useInboxData';
import { NativeChatThreadWithDelivery as NativeChatThreadScreen } from '../../test/NativeChatWithDelivery';

const mockSocketHandlers = new Map<string, Set<(payload: unknown) => void>>();
const mockFocusEffects: { callback: () => void | (() => void); cleanup: (() => void) | null }[] = [];
let mockOfflineMode = false;
let mockChatUserId = 1;
let mockChatWriteAllowed = true;
let mockTaskReadAllowed = false;
const mockThreadSnapshots = new Map<string, unknown>();

function emitSocket(event: string, payload: unknown) {
  mockSocketHandlers.get(event)?.forEach((handler) => handler(payload));
}

jest.mock('../../api/chatApi', () => ({
  getConversations: jest.fn(),
  getConversationPage: jest.fn(),
  listAllConversations: jest.fn(),
  getConversation: jest.fn(),
  getMessagesPage: jest.fn(),
  getThreadBootstrap: jest.fn(),
  getChatUsers: jest.fn(),
  getAiBots: jest.fn(),
  createDirectConversation: jest.fn(),
  createGroupConversation: jest.fn(),
  openAiBot: jest.fn(),
  createAiConversation: jest.fn(),
  confirmAiAction: jest.fn(),
  cancelAiAction: jest.fn(),
  renameAiConversation: jest.fn(),
  deleteAiConversation: jest.fn(),
  resetAiConversationContext: jest.fn(),
  getAiSandboxConversation: jest.fn(),
  getAiConversationAccess: jest.fn(),
  respondAiSandboxPermission: jest.fn(),
  attachAiSandboxArchive: jest.fn(),
  attachAiSandboxFile: jest.fn(),
  markConversationRead: jest.fn(),
  sendTextMessage: jest.fn(),
  editMessage: jest.fn(),
  deleteMessage: jest.fn(),
  toggleReaction: jest.fn(),
  searchMessages: jest.fn(),
  searchMessagesGlobal: jest.fn(),
  setPinnedMessage: jest.fn(),
  getMessageReads: jest.fn(),
  forwardMessage: jest.fn(),
  sendFileMessage: jest.fn(),
  createChatUploadSession: jest.fn(async () => {
    throw Object.assign(new Error('upload sessions unavailable'), { response: { status: 404 } });
  }),
  getChatUploadSession: jest.fn(),
  uploadChatFileChunk: jest.fn(),
  completeChatUploadSession: jest.fn(),
  cancelChatUploadSession: jest.fn(),
  listChatFolders: jest.fn(),
  createChatFolder: jest.fn(),
  updateChatFolder: jest.fn(),
  deleteChatFolder: jest.fn(),
  addFolderConversation: jest.fn(),
  removeFolderConversation: jest.fn(),
  getConversationAttachments: jest.fn(),
  updateConversationSettings: jest.fn(),
  saveAttachmentToMyFiles: jest.fn(),
  getStickerPacks: jest.fn(),
  sendSticker: jest.fn(),
  shareTask: jest.fn(),
  getShareableTasks: jest.fn(),
  importStickerPack: jest.fn(),
  removeStickerPack: jest.fn(),
  getLinkPreview: jest.fn(),
}));

jest.mock('../../files/chatMediaRequest', () => ({
  getChatMediaRequestHeaders: jest.fn(async () => ({ Authorization: 'Bearer test-token' })),
}));

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: {
      id: mockChatUserId,
      username: 'mobile-user',
      full_name: 'Мобильный пользователь',
      role: 'user',
      permissions: ['chat.read', 'chat.write'],
    },
    offlineMode: mockOfflineMode,
    hasPermission: (permission: string) => permission === 'tasks.read' ? mockTaskReadAllowed
      : permission === 'chat.write' ? mockChatWriteAllowed : permission === 'chat.read',
  }),
}));

jest.mock('../../cache/nativeSnapshotCache', () => ({
  readNativeSnapshot: jest.fn(),
  writeNativeSnapshot: jest.fn(),
  readNativeEntitySnapshot: jest.fn(),
  writeNativeEntitySnapshot: jest.fn(),
}));
jest.mock('../../chat/nativeChatInboxSnapshot', () => ({
  readNativeChatInboxSnapshot: jest.fn(),
  writeNativeChatInboxSnapshot: jest.fn(),
}));

jest.mock('../../chat/chatSocket', () => ({
  shouldUseChatHttpFallback: (status: string) => ['offline', 'error', 'reconnecting'].includes(status),
  chatSocket: {
    getStatus: () => 'connected',
    on: jest.fn((event: string, handler: (payload: unknown) => void) => {
      if (!mockSocketHandlers.has(event)) mockSocketHandlers.set(event, new Set());
      mockSocketHandlers.get(event)!.add(handler);
      return () => mockSocketHandlers.get(event)?.delete(handler);
    }),
    connect: jest.fn(async () => undefined),
    subscribeInbox: jest.fn(),
    subscribeConversation: jest.fn(),
    unsubscribeConversation: jest.fn(),
    sendTyping: jest.fn(),
    watchPresence: jest.fn(),
  },
}));

jest.mock('expo-router', () => {
  const React = require('react');
  return {
    router: {
      push: jest.fn(),
      replace: jest.fn(),
      back: jest.fn(),
      navigate: jest.fn(),
      setParams: jest.fn(),
      canGoBack: jest.fn(() => true),
    },
    Redirect: () => null,
    Stack: Object.assign(() => null, { Screen: () => null }),
    Tabs: Object.assign(() => null, { Screen: () => null }),
    useLocalSearchParams: jest.fn(() => ({})),
    usePathname: jest.fn(() => '/dashboard'),
    useSegments: jest.fn(() => ['(shell)', 'dashboard']),
    // Same default as real navigation (focused on mount, cleaned up on
    // unmount), but every effect registers so tests can blur and refocus a
    // still-mounted screen like a stacked route does.
    useFocusEffect: (callback: () => void | (() => void)) => {
      React.useEffect(() => {
        const record = { callback, cleanup: null as null | (() => void) };
        record.cleanup = callback() || null;
        mockFocusEffects.push(record);
        return () => {
          record.cleanup?.();
          const index = mockFocusEffects.indexOf(record);
          if (index >= 0) mockFocusEffects.splice(index, 1);
        };
      }, [callback]);
    },
  };
});

const blurFocusEffects = (records: typeof mockFocusEffects) => {
  records.forEach((record) => {
    record.cleanup?.();
    record.cleanup = null;
  });
};

const restoreFocusEffects = (records: typeof mockFocusEffects) => {
  records.forEach((record) => {
    if (record.cleanup) return;
    record.cleanup = record.callback() || null;
  });
};

import * as deliveryOptions from '../../api/chatDeliveryOptions';
jest.mock('../../api/chatDeliveryOptions', () => ({
  deliveryCapabilities: jest.fn(), scheduleText: jest.fn(), sendQuietText: jest.fn(),
  scheduledTexts: jest.fn(), cancelScheduledText: jest.fn(),
}));
const mockedChatApi = chatApi as jest.Mocked<typeof chatApi>;

describe('native Chat screens', () => {
  beforeEach(async () => {
    await clearNativeChatOutbox();
    jest.clearAllMocks();
    mockSocketHandlers.clear();
    mockFocusEffects.length = 0;
    mockOfflineMode = false;
    mockChatUserId = 1;
    mockChatWriteAllowed = true;
    mockTaskReadAllowed = false;
    jest.mocked(nativeSnapshotCache.readNativeSnapshot).mockResolvedValue(null);
    jest.mocked(nativeSnapshotCache.writeNativeSnapshot).mockResolvedValue(true);
    mockThreadSnapshots.clear();
    jest.mocked(nativeSnapshotCache.readNativeEntitySnapshot).mockImplementation(async (scope, userId, id) => {
      const data = mockThreadSnapshots.get(JSON.stringify([scope, userId, id]));
      return (data ? { savedAt: Date.now(), data } : null) as never;
    });
    jest.mocked(nativeSnapshotCache.writeNativeEntitySnapshot).mockImplementation(async (scope, userId, id, data) => {
      mockThreadSnapshots.set(JSON.stringify([scope, userId, id]), JSON.parse(JSON.stringify(data)));
    });
    jest.mocked(nativeChatInboxSnapshot.readNativeChatInboxSnapshot).mockResolvedValue(null);
    jest.mocked(nativeChatInboxSnapshot.writeNativeChatInboxSnapshot).mockResolvedValue(true);
    mockedChatApi.getConversations.mockResolvedValue([{
      id: 'conversation-1',
      kind: 'direct',
      title: 'Мария Иванова',
      last_message_preview: 'Привет',
      unread_count: 2,
    }]);
    mockedChatApi.getConversationPage.mockResolvedValue({
      items: [{
        id: 'conversation-1',
        kind: 'direct',
        title: 'Мария Иванова',
        last_message_preview: 'Привет',
        unread_count: 2,
      }],
      has_more: false,
      next_cursor: null,
    });
    mockedChatApi.listAllConversations.mockImplementation(async (query?: string) => (
      (await mockedChatApi.getConversationPage(query ? { query, limit: 50 } : { limit: 50 })).items
    ));
    mockedChatApi.listChatFolders.mockResolvedValue({
      items: [{ id: 'work', name: 'Работа', unread_count: 1, conversation_ids: [] }],
      conversation_ids_by_folder: {},
      folder_unread_counts: { personal: 2, groups: 0, tasks: 0, archived: 0 },
    });
    mockedChatApi.getChatUsers.mockResolvedValue([]);
    mockedChatApi.getAiBots.mockResolvedValue([
      { id: 'bot-1', name: 'HUB Ассистент', slug: 'other' },
      { id: 'bot-2', name: 'Корпоративный помощник', slug: 'corp-assistant', conversation_id: 'old-id' },
    ]);
    mockedChatApi.createDirectConversation.mockResolvedValue({
      id: 'conversation-direct-new',
      kind: 'direct',
      title: 'Иван Петров',
    });
    mockedChatApi.createGroupConversation.mockResolvedValue({
      id: 'conversation-group-new',
      kind: 'group',
      title: 'Проект Альфа',
    });
    mockedChatApi.renameAiConversation.mockResolvedValue({
      id: 'ai-today',
      kind: 'ai',
      title: 'Склад',
    });
    mockedChatApi.deleteAiConversation.mockResolvedValue(undefined);
    mockedChatApi.resetAiConversationContext.mockResolvedValue(undefined);
    mockedChatApi.getAiSandboxConversation.mockResolvedValue({ enabled: false });
    mockedChatApi.getAiConversationAccess.mockResolvedValue({ can_use: true });
    mockedChatApi.openAiBot.mockResolvedValue({
      id: 'ai-bot',
      kind: 'ai',
      title: 'HUB Ассистент',
    });
    mockedChatApi.searchMessagesGlobal.mockResolvedValue([]);
    mockedChatApi.setPinnedMessage.mockResolvedValue({
      id: 'conversation-1',
      kind: 'direct',
      title: 'Мария Иванова',
    });
    mockedChatApi.createChatFolder.mockResolvedValue({ id: 'new', name: 'Склад', conversation_ids: [] });
    mockedChatApi.updateChatFolder.mockResolvedValue({ id: 'work', name: 'Работа', conversation_ids: [] });
    mockedChatApi.deleteChatFolder.mockResolvedValue(undefined);
    mockedChatApi.addFolderConversation.mockResolvedValue(undefined);
    mockedChatApi.removeFolderConversation.mockResolvedValue(undefined);
    mockedChatApi.getConversationAttachments.mockResolvedValue({
      items: [],
      has_more: false,
      next_before_attachment_id: null,
    });
    mockedChatApi.saveAttachmentToMyFiles.mockResolvedValue(undefined);
    mockedChatApi.getConversation.mockResolvedValue({
      id: 'conversation-1',
      kind: 'direct',
      title: 'Мария Иванова',
    });
    mockedChatApi.getMessagesPage.mockResolvedValue({
      items: [{
        id: 'message-1',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: 'Первое сообщение',
        created_at: '2026-08-23T08:00:00Z',
      }, {
        id: 'message-peer-2',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: 'Второе сообщение',
        created_at: '2026-08-23T07:50:00Z',
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    mockedChatApi.markConversationRead.mockResolvedValue(true);
    // M7: the ordinary open goes through thread-bootstrap. The default impl
    // reuses whatever getMessagesPage mock the test installed (bottom anchor,
    // no unread backlog) so existing page overrides keep working unchanged;
    // focus navigation keeps the old explicit-anchor stub.
    mockedChatApi.getThreadBootstrap.mockImplementation(async (conversationId, options) => {
      if (options?.focusMessageId) {
        return {
          items: [{
            id: 'message-search',
            conversation_id: 'conversation-1',
            sender_user_id: 2,
            sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
            body_text: 'Найденное сообщение',
            created_at: '2026-08-23T07:00:00Z',
          }],
          has_more: false,
          has_older: true,
          has_newer: true,
          cursor_invalid: false,
          older_cursor_message_id: 'message-search',
          newer_cursor_message_id: 'message-search',
          viewer_last_read_message_id: null,
          viewer_last_read_at: null,
          initial_anchor_mode: 'message' as const,
          initial_anchor_message_id: 'message-search',
        };
      }
      const page = await mockedChatApi.getMessagesPage(conversationId, { limit: options?.limit ?? 80 });
      return { ...page, initial_anchor_mode: 'bottom' as const, initial_anchor_message_id: null };
    });
    mockedChatApi.sendTextMessage.mockResolvedValue({
      id: 'message-2',
      conversation_id: 'conversation-1',
      sender_user_id: 1,
      body_text: 'Ответ из APK',
      client_message_id: 'server-client-id',
      created_at: '2026-08-23T08:01:00Z',
      is_own: true,
    });
    mockedChatApi.editMessage.mockResolvedValue({
      id: 'message-own',
      conversation_id: 'conversation-1',
      sender_user_id: 1,
      body_text: 'Исправленный текст',
      edited_at: '2026-08-23T08:02:00Z',
      is_own: true,
    });
    mockedChatApi.deleteMessage.mockResolvedValue({
      id: 'message-own',
      conversation_id: 'conversation-1',
      sender_user_id: 1,
      body_text: 'Сообщение удалено',
      is_deleted: true,
      is_own: true,
    });
    mockedChatApi.toggleReaction.mockResolvedValue([
      { emoji: '👍', count: 1, user_ids: [1], reacted_by_me: true },
    ]);
    mockedChatApi.searchMessages.mockResolvedValue({ items: [{
      id: 'message-search',
      conversation_id: 'conversation-1',
      sender_user_id: 2,
      sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
      body_text: 'Найденное сообщение',
    }], has_more: false });
    mockedChatApi.forwardMessage.mockResolvedValue({
      id: 'message-forwarded',
      conversation_id: 'conversation-1',
      sender_user_id: 1,
      body_text: 'Первое сообщение',
      is_own: true,
      forward_preview: { id: 'message-1', sender_name: 'Мария Иванова', body: 'Первое сообщение' },
    });
    mockedChatApi.sendFileMessage.mockResolvedValue({
      id: 'message-file',
      conversation_id: 'conversation-1',
      sender_user_id: 1,
      body_text: '',
      is_own: true,
      attachments: [{ id: 'attachment-1', file_name: 'report.pdf' }],
    });
    mockedChatApi.updateConversationSettings.mockResolvedValue({
      id: 'conversation-1',
      kind: 'direct',
      title: 'Мария Иванова',
      is_muted: true,
    });
    mockedChatApi.getStickerPacks.mockResolvedValue([{
      id: 'office',
      short_name: 'office',
      title: 'Офис',
      stickers: [{
        id: 'sticker-1',
        emoji: '📎',
        preview_url: '/api/v1/chat/stickers/sticker-1/preview',
      }],
    }]);
    mockedChatApi.sendSticker.mockResolvedValue({
      id: 'message-sticker',
      conversation_id: 'conversation-1',
      sender_user_id: 1,
      is_own: true,
      attachments: [{ id: 'sticker-1', kind: 'sticker', file_name: '📎' }],
    });
    mockedChatApi.importStickerPack.mockResolvedValue([{
      id: 'cats',
      short_name: 'cats',
      title: 'Коты',
      stickers: [{ id: 'sticker-cat', emoji: '🐱' }],
    }]);
    mockedChatApi.removeStickerPack.mockResolvedValue(undefined);
    mockedChatApi.getLinkPreview.mockResolvedValue({ url: 'https://example.com', title: null });
  });

  it('coalesces the mount and focus refresh into one initial inbox request', async () => {
    const view = await render(<NativeChatInboxScreen />);

    await waitFor(() => expect(view.getByText('Мария Иванова')).toBeTruthy());
    expect(mockedChatApi.getConversationPage).toHaveBeenCalledTimes(1);
    expect(mockedChatApi.listChatFolders).toHaveBeenCalledTimes(1);
  });

  it('reloads folder badges when a chat.unread.summary event arrives (M2)', async () => {
    const debounceWait = { timeout: UNREAD_FOLDERS_RELOAD_DEBOUNCE_MS + 2_000 };
    const view = await render(<NativeChatInboxScreen />);
    await waitFor(() => expect(view.getByText('Мария Иванова')).toBeTruthy());
    expect(mockedChatApi.listChatFolders).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitSocket('chat.unread.summary', { payload: { total_unread: 5 } });
    });
    // The subscription debounces a folders reload instead of zeroing badges.
    await waitFor(
      () => expect(mockedChatApi.listChatFolders).toHaveBeenCalledTimes(2),
      debounceWait,
    );
    // A burst inside the debounce window still resolves to a single reload.
    await act(async () => {
      emitSocket('chat.unread.summary', { payload: { total_unread: 4 } });
      emitSocket('chat.unread.summary', { payload: { total_unread: 3 } });
    });
    await waitFor(
      () => expect(mockedChatApi.listChatFolders).toHaveBeenCalledTimes(3),
      debounceWait,
    );
  }, 20_000);

  it('persists every loaded conversation page for the next offline start', async () => {
    mockedChatApi.getConversationPage
      .mockResolvedValueOnce({
        items: [{ id: 'conversation-1', kind: 'direct', title: 'First' }],
        has_more: true,
        next_cursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        items: [{ id: 'conversation-2', kind: 'direct', title: 'Second' }],
        has_more: false,
        next_cursor: null,
      });
    const view = await render(<NativeChatInboxScreen />);
    await waitFor(() => expect(view.getByText('First')).toBeTruthy());

    await act(async () => {
      fireEvent(view.getByTestId('native-chat-inbox-list'), 'onEndReached');
    });

    await waitFor(() => expect(view.getByText('Second')).toBeTruthy());
    expect(nativeChatInboxSnapshot.writeNativeChatInboxSnapshot).toHaveBeenCalledWith(1, {
      items: [
        expect.objectContaining({ id: 'conversation-1' }),
        expect.objectContaining({ id: 'conversation-2' }),
      ],
      has_more: false,
      next_cursor: null,
    }, expect.objectContaining({ removedConversationIds: [], isCurrent: expect.any(Function) }));
  });

  it('finishes the initial state offline when no conversation snapshot exists', async () => {
    mockOfflineMode = true;

    const view = await render(<NativeChatInboxScreen />);

    await waitFor(() => expect(view.getByText('Нет подключения и сохранённых диалогов.')).toBeTruthy());
    expect(mockedChatApi.getConversationPage).not.toHaveBeenCalled();
    expect(mockedChatApi.listChatFolders).not.toHaveBeenCalled();
  });

  it('opens previously loaded chat messages offline without HTTP or socket work', async () => {
    mockOfflineMode = true;
    jest.mocked(nativeSnapshotCache.readNativeEntitySnapshot).mockResolvedValue({
      savedAt: Date.now(),
      data: {
        conversation: { id: 'conversation-1', kind: 'direct', title: 'Мария Иванова' },
        title: 'Мария Иванова',
        messages: [{
          id: 'message-offline',
          conversation_id: 'conversation-1',
          sender_user_id: 2,
          body_text: 'Сохранённое сообщение',
          created_at: '2026-08-30T08:00:00Z',
        }],
        hasOlder: false,
        olderCursor: null,
        hasNewer: false,
        newerCursor: null,
        unreadBoundaryId: null,
        focusAnchorId: null,
        pinnedMessageId: null,
      },
    });

    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Сохранённое сообщение')).toBeTruthy());
    expect(mockedChatApi.getConversation).not.toHaveBeenCalled();
    expect(mockedChatApi.getMessagesPage).not.toHaveBeenCalled();
    expect(chatSocket.subscribeConversation).not.toHaveBeenCalled();
    expect(chatSocket.connect).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('Поиск в диалоге'));
    await fireEvent.changeText(view.getByLabelText('Поиск сообщений в диалоге'), 'сохранённое');
    await fireEvent.press(view.getByLabelText('Найти сообщения'));
    await waitFor(() => expect(view.getByLabelText('Перейти к сообщению: Сохранённое сообщение')).toBeTruthy());
    expect(mockedChatApi.searchMessages).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('Закрыть поиск'));
    await fireEvent.press(view.getByLabelText('Информация о чате Мария Иванова'));
    expect(mockedChatApi.getConversation).not.toHaveBeenCalled();
  });

  async function openMessageActions(
    view: Awaited<ReturnType<typeof render>>,
    text: string,
    actionLabel = 'Ответить',
  ) {
    await fireEvent.press(view.getByText(text));
    await waitFor(() => expect(view.getByLabelText(actionLabel)).toBeTruthy());
  }

  it('loads the native inbox and opens the selected conversation', async () => {
    const view = await render(<NativeChatInboxScreen />);

    await waitFor(() => expect(view.getByText('Мария Иванова')).toBeTruthy());
    await fireEvent.press(view.getByLabelText(/^Мария Иванова/));

    expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/chat/[conversationId]',
      params: { conversationId: 'conversation-1' },
    });
  });

  it('keeps inbox rows attached after Android back from scrolled history without a refetch', async () => {
    const os = Object.getOwnPropertyDescriptor(Platform, 'OS')!;
    Object.defineProperty(Platform, 'OS', { configurable: true, get: () => 'android' });
    const back = jest.spyOn(BackHandler, 'addEventListener');
    try {
      const stack = (open: boolean) => (
        <>
          <NativeChatInboxScreen />
          {open && <NativeChatThreadScreen conversationId="conversation-1" />}
        </>
      );
      const view = await render(stack(false));
      await fireEvent.press(await view.findByLabelText(/^Мария Иванова/));
      expect(router.push).toHaveBeenCalledTimes(1);
      const inboxEffects = [...mockFocusEffects];
      await act(async () => { blurFocusEffects(inboxEffects); });
      back.mockClear();
      await view.rerender(stack(true));
      await view.findByText('Первое сообщение');
      await fireEvent.scroll(view.getByTestId('native-chat-message-list'), {
        nativeEvent: { contentOffset: { y: 180 } },
      });
      mockedChatApi.markConversationRead.mockClear();
      const handleBack = back.mock.calls.findLast(([event]) => event === 'hardwareBackPress')![1];
      await act(async () => {
        expect(handleBack({ type: 'hardwareBackPress', timeStamp: Date.now() })).toBe(true);
      });
      expect(router.back).toHaveBeenCalledTimes(1);
      expect(mockedChatApi.markConversationRead).not.toHaveBeenCalled();
      await act(async () => { restoreFocusEffects(inboxEffects); });
      await view.rerender(stack(false));
      expect(view.getByText('Мария Иванова')).toBeTruthy();
      expect(mockedChatApi.getConversationPage).toHaveBeenCalledTimes(1);
      // Jest cannot detach an Android fragment. Check the effective native list policy.
      expect(view.getByTestId('native-chat-inbox-list').props.removeClippedSubviews).toBe(false);
    } finally {
      back.mockRestore();
      Object.defineProperty(Platform, 'OS', os);
    }
  });

  it('creates a direct chat without loading the AI bot catalog', async () => {
    mockedChatApi.getChatUsers.mockResolvedValueOnce([
      { id: 7, username: 'petrov', full_name: 'Иван Петров' },
    ]);
    const view = await render(<NativeChatInboxScreen />);

    await waitFor(() => expect(view.getByLabelText('Создать диалог')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Создать диалог'));
    await waitFor(() => expect(view.getByLabelText('Открыть диалог с Иван Петров')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть диалог с Иван Петров'));

    await waitFor(() => expect(mockedChatApi.createDirectConversation).toHaveBeenCalledWith(7));
    expect(mockedChatApi.getAiBots).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/chat/[conversationId]',
      params: { conversationId: 'conversation-direct-new' },
    });
  });

  it('finds a user outside the initial directory page and opens a direct chat', async () => {
    mockedChatApi.getChatUsers
      .mockResolvedValueOnce([
        { id: 7, username: 'petrov', full_name: 'Иван Петров' },
      ])
      .mockResolvedValueOnce([
        { id: 88, username: 'sidorov', full_name: 'Алексей Сидоров' },
      ]);
    const view = await render(<NativeChatInboxScreen />);

    await fireEvent.press(view.getByLabelText('Создать диалог'));
    await waitFor(() => expect(view.getByLabelText('Поиск пользователей')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Поиск пользователей'), 'Сидоров');

    await waitFor(() => {
      expect(mockedChatApi.getChatUsers).toHaveBeenCalledWith({ query: 'Сидоров', limit: 50 });
    });
    await view.findByLabelText('Открыть диалог с Алексей Сидоров');
    await fireEvent.press(view.getByLabelText('Очистить поиск пользователей'));
    expect(view.getByLabelText('Открыть диалог с Иван Петров')).toBeTruthy();
    await fireEvent.changeText(view.getByLabelText('Поиск пользователей'), 'Сидоров');
    await fireEvent.press(view.getByLabelText('Открыть диалог с Алексей Сидоров'));

    await waitFor(() => expect(mockedChatApi.createDirectConversation).toHaveBeenCalledWith(88));
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/chat/[conversationId]',
      params: { conversationId: 'conversation-direct-new' },
    });
  });

  it('keeps a remote employee searchable on disconnect but not after a change of account', async () => {
    mockedChatApi.getChatUsers.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 88, username: 'sidorov', full_name: 'Алексей Сидоров' },
    ]);
    const view = await render(<NativeChatInboxScreen />);
    await fireEvent.press(await view.findByLabelText('Создать диалог'));
    await fireEvent.changeText(await view.findByLabelText('Поиск пользователей'), 'Сидоров');
    await view.findByLabelText('Открыть диалог с Алексей Сидоров');
    mockOfflineMode = true;
    await view.rerender(<NativeChatInboxScreen />);
    await fireEvent.changeText(view.getByLabelText('Поиск пользователей'), 'sidorov');
    expect(view.getByLabelText('Открыть диалог с Алексей Сидоров')).toBeDisabled();
    mockChatUserId = 2;
    await view.rerender(<NativeChatInboxScreen />);
    expect(view.queryByLabelText('Открыть диалог с Алексей Сидоров')).toBeNull();
    expect(view.queryByLabelText('Поиск пользователей')).toBeNull();
    expect(mockedChatApi.getChatUsers).toHaveBeenCalledTimes(2);
  });

  it('reopens a group draft without network, isolates its owner and clears it only after success', async () => {
    await clearNativeFormDrafts();
    mockedChatApi.getChatUsers.mockResolvedValueOnce([{ id: 7, full_name: 'Иван Петров', username: 'petrov' }]);
    const first = await render(<NativeChatInboxScreen />);
    await fireEvent.press(await first.findByLabelText('Создать диалог'));
    await fireEvent.press(await first.findByLabelText('Групповой диалог'));
    await fireEvent.changeText(first.getByLabelText('Название группы'), 'Монтаж');
    await fireEvent.press(first.getByLabelText('Добавить Иван Петров'));
    await first.unmount();
    mockOfflineMode = true;
    mockedChatApi.getChatUsers.mockClear();
    const view = await render(<NativeChatInboxScreen />);
    await fireEvent.press(await view.findByLabelText('Черновик группы'));
    expect(await view.findByDisplayValue('Монтаж')).toBeTruthy();
    expect(view.getByLabelText('Убрать Иван Петров')).toBeTruthy();
    expect(mockedChatApi.getChatUsers).not.toHaveBeenCalled();
    expect(mockedChatApi.createGroupConversation).not.toHaveBeenCalled();
    mockChatUserId = 2;
    await view.rerender(<NativeChatInboxScreen />);
    await fireEvent.press(await view.findByLabelText('Черновик группы'));
    expect(view.queryByDisplayValue('Монтаж')).toBeNull();
    expect(view.queryByLabelText('Убрать Иван Петров')).toBeNull();
    await view.unmount();
    mockChatUserId = 1;
    mockOfflineMode = false;
    const back = await render(<NativeChatInboxScreen />);
    await fireEvent.press(await back.findByLabelText('Создать диалог'));
    await back.findByDisplayValue('Монтаж');
    mockedChatApi.createGroupConversation.mockRejectedValueOnce(new Error('network'));
    await fireEvent.press(back.getByText('Создать группу (1)'));
    expect(back.getByLabelText('Название группы')).toHaveDisplayValue('Монтаж');
    expect(await createNativeFormDraftSession(1, 'chat-new-group').read()).toMatchObject({ title: 'Монтаж' });
    await fireEvent.press(back.getByText('Создать группу (1)'));
    await waitFor(() => expect(back.queryByLabelText('Название группы')).toBeNull());
    expect(mockedChatApi.createGroupConversation).toHaveBeenLastCalledWith('Монтаж', [7]);
    await back.unmount();
    expect(await createNativeFormDraftSession(1, 'chat-new-group').read()).toBeNull();
  });

  it('keeps an offline group edit through permission loss and discards a deliberately emptied draft', async () => {
    await clearNativeFormDrafts();
    mockOfflineMode = true;
    const view = await render(<NativeChatInboxScreen />);
    await fireEvent.press(await view.findByLabelText('Черновик группы'));
    await fireEvent.changeText(await view.findByLabelText('Название группы'), 'Проект');
    mockChatWriteAllowed = false;
    await view.rerender(<NativeChatInboxScreen />);
    expect(view.queryByLabelText('Название группы')).toBeNull();
    expect(view.getByLabelText('Черновик группы')).toBeDisabled();
    mockChatWriteAllowed = true;
    await view.rerender(<NativeChatInboxScreen />);
    expect(view.queryByLabelText('Название группы')).toBeNull();
    await fireEvent.press(view.getByLabelText('Черновик группы'));
    await fireEvent.changeText(await view.findByDisplayValue('Проект'), '');
    await fireEvent.press(view.getByLabelText('Закрыть создание диалога'));
    expect(await createNativeFormDraftSession(1, 'chat-new-group').read()).toBeNull();
    expect(mockedChatApi.getChatUsers).not.toHaveBeenCalled();
  });

  it('retries an unavailable group draft in place without saving an empty form', async () => {
    await clearNativeFormDrafts();
    const saved = createNativeFormDraftSession(1, 'chat-new-group');
    await saved.write({ title: 'Склад', members: [{ id: 22, username: 'anna' }] });
    mockOfflineMode = true;
    const view = await render(<NativeChatInboxScreen />);
    const read = jest.spyOn(snapshotStorage, 'readEncryptedNativeSnapshot');
    try {
      read.mockRejectedValueOnce(new Error('bridge offline'));
      await fireEvent.press(await view.findByLabelText('Черновик группы'));
      await fireEvent.press(await view.findByText('Повторить чтение'));
      await view.findByDisplayValue('Склад');
      expect(view.getByLabelText('Убрать anna')).toBeTruthy();
      expect(mockedChatApi.createGroupConversation).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      await view.unmount();
      await clearNativeFormDrafts();
    }
  });

  it('preserves the group draft and filters loaded participants while disconnected', async () => {
    mockedChatApi.getChatUsers.mockResolvedValueOnce([
      { id: 7, full_name: 'Иван Петров', username: 'petrov' },
      { id: 8, full_name: 'Алина Озерова', username: 'ozerova' },
    ]);
    const view = await render(<NativeChatInboxScreen />);
    await fireEvent.press(await view.findByLabelText('Создать диалог'));
    await fireEvent.press(await view.findByLabelText('Групповой диалог'));
    await fireEvent.changeText(view.getByLabelText('Название группы'), 'Выезд');
    await fireEvent.press(view.getByLabelText('Добавить Иван Петров'));
    mockOfflineMode = true;
    await view.rerender(<NativeChatInboxScreen />);
    expect(view.getByLabelText('Название группы')).toHaveDisplayValue('Выезд');
    await fireEvent.changeText(view.getByLabelText('Поиск пользователей'), 'ozer');
    expect(view.queryByLabelText('Убрать Иван Петров')).toBeNull();
    await fireEvent.press(view.getByLabelText('Добавить Алина Озерова'));
    await fireEvent.press(view.getByText('Создать группу (2)'));
    expect(mockedChatApi.createGroupConversation).not.toHaveBeenCalled();
    expect(mockedChatApi.getChatUsers).toHaveBeenCalledTimes(1);
    mockOfflineMode = false;
    await view.rerender(<NativeChatInboxScreen />);
    expect(view.getByLabelText('Название группы')).toHaveDisplayValue('Выезд');
    expect(mockedChatApi.createGroupConversation).not.toHaveBeenCalled();
    await fireEvent.press(view.getByText('Создать группу (2)'));
    expect(mockedChatApi.createGroupConversation).toHaveBeenCalledWith('Выезд', [7, 8]);
  });

  it('creates a group chat once and opens the new conversation', async () => {
    mockedChatApi.getChatUsers.mockResolvedValueOnce([
      { id: 7, username: 'petrov', full_name: 'Иван Петров' },
    ]);
    const view = await render(<NativeChatInboxScreen />);

    await fireEvent.press(view.getByLabelText('Создать диалог'));
    await waitFor(() => expect(view.getByLabelText('Групповой диалог')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Групповой диалог'));
    await fireEvent.changeText(view.getByLabelText('Название группы'), 'Проект Альфа');
    await fireEvent.press(view.getByLabelText('Добавить Иван Петров'));
    await fireEvent.press(view.getByText('Создать группу (1)'));

    await waitFor(() => expect(mockedChatApi.createGroupConversation).toHaveBeenCalledWith(
      'Проект Альфа',
      [7],
    ));
    expect(mockedChatApi.createGroupConversation).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/chat/[conversationId]',
      params: { conversationId: 'conversation-group-new' },
    });
  });

  it('keeps the thread keyboard host enabled and dismisses the keyboard on Android drag', async () => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { configurable: true, get: () => 'android' });
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await waitFor(() => expect(view.getByLabelText('Текст сообщения')).toBeTruthy());
      expect(view.getByTestId('native-chat-thread-keyboard')).toBeTruthy();
      const messageList = view.getByTestId('native-chat-message-list');
      expect(messageList.props.keyboardDismissMode).toBe('on-drag');
      expect(messageList.props.removeClippedSubviews).toBe(false);
    } finally {
      Object.defineProperty(Platform, 'OS', { configurable: true, get: () => originalOS });
    }
  });

  it('keeps shared files when the draft loads before the conversation becomes writable', async () => {
    let resolveThread!: (conversation: Awaited<ReturnType<typeof chatApi.getConversation>>) => void;
    mockedChatApi.getConversation.mockReturnValueOnce(new Promise((resolve) => { resolveThread = resolve; }));
    const conversationId = 'thread-share';
    const copiedFiles: nativeFilePicker.NativePickedFile[] = [
      { name: 'photo.png', mimeType: 'image/png', uri: 'file:///cache/photo.png', size: 1200, source: 'gallery' },
      { name: 'report.pdf', mimeType: 'application/pdf', uri: 'file:///cache/report.pdf', size: 2000, source: 'document' },
    ];
    queueIncomingShare({
      id: 'share-docs', text: '', subject: '', mimeType: '*/*', receivedAt: Date.now(),
    }, 'chat', { conversationId, copiedFiles });
    const view = await render(<NativeChatThreadScreen conversationId={conversationId} shareId="share-docs" />);
    expect(await view.findByText('Первое сообщение')).toBeTruthy();
    await act(async () => resolveThread({ id: conversationId, kind: 'direct', title: 'Мария' }));
    await fireEvent.press(await view.findByLabelText('Убрать photo.png'));
    expect(view.queryByLabelText('Текст сообщения')).toBeNull();
    await fireEvent.changeText(view.getByLabelText('Подпись к вложениям'), 'Подпись');
    expect(view.queryByLabelText('Убрать photo.png')).toBeNull();
    expect(view.getByLabelText('Убрать report.pdf')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Отменить отправку вложений'));
    expect(view.queryByLabelText('Убрать report.pdf')).toBeNull();
    expect(view.getByLabelText('Текст сообщения').props.value).toBe('Подпись');
  });

  it.each(['Новый текст', ''])('preserves early typing when the saved draft arrives: %s', async (text) => {
    const drafts = require('../../chat/chatDrafts') as typeof import('../../chat/chatDrafts');
    let resolve!: (value: import('../../chat/chatDrafts').NativeChatDraft | null) => void;
    const load = jest.spyOn(drafts, 'getNativeChatDraftState').mockReturnValue(new Promise((done) => { resolve = done; }));
    const save = jest.fn(async (_text: string) => undefined);
    const writer = jest.spyOn(drafts, 'createNativeChatDraftWriter').mockReturnValue(save);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Начал набирать');
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), text);
    await act(async () => resolve({ userId: 1, conversationId: 'conversation-1', text: 'Старый сохранённый текст', updatedAt: Date.now() }));
    expect(view.getByLabelText('Текст сообщения').props.value).toBe(text);
    await waitFor(() => expect(save).toHaveBeenCalledWith(text, expect.any(Object)));
    await view.unmount();
    load.mockRestore();
    writer.mockRestore();
  });

  it('isolates an unsent draft when switching accounts and reading the new draft fails', async () => {
    const drafts = require('../../chat/chatDrafts') as typeof import('../../chat/chatDrafts');
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Только первому пользователю');
    const read = jest.spyOn(drafts, 'getNativeChatDraftState').mockRejectedValueOnce(new Error('Read failed'));
    try {
      mockChatUserId = 2;
      await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
      await view.findByText(/Не удалось прочитать черновик/);
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('');
      await view.unmount();
      expect(await drafts.getNativeChatDraft(1, 'conversation-1')).toBe('Только первому пользователю');
      expect(await drafts.getNativeChatDraft(2, 'conversation-1')).toBeFalsy();
    } finally {
      read.mockRestore();
      mockChatUserId = 1;
      await drafts.clearNativeChatDraft(1, 'conversation-1');
    }
  });

  it('does not autosave an empty editor after a transient chat draft read failure', async () => {
    const drafts = require('../../chat/chatDrafts') as typeof import('../../chat/chatDrafts');
    await drafts.setNativeChatDraft(1, 'conversation-1', 'Единственная копия');
    const read = jest.spyOn(drafts, 'getNativeChatDraftState').mockRejectedValueOnce(new Error('Not ready'));
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await view.findByText(/Не удалось прочитать черновик/);
      await view.unmount();
      expect(await drafts.getNativeChatDraft(1, 'conversation-1')).toBe('Единственная копия');
    } finally {
      read.mockRestore();
      await drafts.clearNativeChatDraft(1, 'conversation-1');
    }
  });

  it('persists the latest text on immediate unmount before the debounce fires', async () => {
    const drafts = require('../../chat/chatDrafts') as typeof import('../../chat/chatDrafts');
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Последние символы без ожидания');
    await view.unmount();
    expect(await drafts.getNativeChatDraft(1, 'conversation-1')).toBe('Последние символы без ожидания');
    await drafts.clearNativeChatDraft(1, 'conversation-1');
  });

  describe('draft while the outbox is still preparing a send', () => {
    const drafts = require('../../chat/chatDrafts') as typeof import('../../chat/chatDrafts');
    const outbox = require('../../chat/nativeChatOutbox') as typeof import('../../chat/nativeChatOutbox');
    const create = outbox.createNativeChatOutbox;
    const files = [{ uri: 'file:///test.pdf', name: 'test.pdf', mimeType: 'application/pdf', size: 100, source: 'document' as const }];
    const read = () => drafts.getNativeChatDraftState(1, 'conversation-1');
    const debounce = () => act(async () => { jest.advanceTimersByTime(400); });
    let finish: ((success: boolean) => void) | undefined;

    beforeEach(() => {
      jest.useFakeTimers();
      finish = undefined;
      jest.spyOn(outbox, 'createNativeChatOutbox').mockImplementation((...args) => ({
        ...create(...args),
        queue: async (message, upload) => {
          const success = await new Promise<boolean>((resolve) => { finish = resolve; });
          if (!success) throw new Error('Storage unavailable');
          return { message, upload };
        },
      }));
    });

    afterEach(async () => {
      jest.mocked(outbox.createNativeChatOutbox).mockRestore();
      jest.useRealTimers();
      await drafts.clearNativeChatDraft(1, 'conversation-1');
    });

    async function open(withFiles = false) {
      await drafts.setNativeChatDraft(1, 'conversation-1', 'Черновик', withFiles ? { files } : undefined);
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      const label = withFiles ? 'Подпись к вложениям' : 'Текст сообщения';
      await waitFor(() => expect(view.getByLabelText(label).props.value).toBe('Черновик'));
      return view;
    }

    it('keeps the draft past debounce and restores the composer on rejection', async () => {
      const view = await open();
      await fireEvent.press(view.getByLabelText('Отправить сообщение'));
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('');
      await debounce();
      expect(await read()).toMatchObject({ text: 'Черновик' });
      await act(async () => { finish!(false); });
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('Черновик');
      await view.unmount();
    });

    it('preserves the caption and files on unmount before queue rejection', async () => {
      const view = await open(true);
      await fireEvent.press(view.getByLabelText('Отправить вложения'));
      expect(view.queryByLabelText('Подпись к вложениям')).toBeNull();
      await view.unmount();
      expect(await read()).toMatchObject({ text: 'Черновик', context: { files } });
      await act(async () => { finish!(false); });
      expect(await read()).toMatchObject({ text: 'Черновик', context: { files } });
    });

    it('does not flush the pre-send pending revision after queue success', async () => {
      const view = await open();
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Последняя правка');
      await fireEvent.press(view.getByLabelText('Отправить сообщение'));
      await act(async () => { finish!(true); });
      expect(await read()).toBeNull();
      await view.unmount();
      expect(await read()).toBeNull();
    });

    it.each(['Следующий', ''])('autosaves the next edit or manual clear before queue resolves: %s', async (next) => {
      const view = await open();
      await fireEvent.press(view.getByLabelText('Отправить сообщение'));
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Следующий');
      if (!next) await fireEvent.changeText(view.getByLabelText('Текст сообщения'), '');
      await debounce();
      expect((await read())?.text ?? '').toBe(next);
      await act(async () => { finish!(true); });
      await view.unmount();
      expect((await read())?.text ?? '').toBe(next);
    });

    it('clears only after queue success even with a late attachment draft copy', async () => {
      const view = await open(true);
      const storage = require('../../chat/nativeChatDraftFiles') as typeof import('../../chat/nativeChatDraftFiles');
      let completeCopy!: () => void;
      const copy = jest.spyOn(storage, 'persistNativeChatDraftFiles').mockImplementationOnce(
        () => new Promise((resolve) => { completeCopy = () => resolve(files); }),
      );
      try {
        await debounce();
        await fireEvent.press(view.getByLabelText('Отправить вложения'));
        await debounce();
        expect(await read()).toMatchObject({ text: 'Черновик', context: { files } });
        await act(async () => { finish!(true); });
        await view.unmount();
        await act(async () => { completeCopy(); });
        expect(await read()).toBeNull();
      } finally { copy.mockRestore(); }
    });
  });

  it('asks before leaving while the latest draft write is still pending', async () => {
    const drafts = require('../../chat/chatDrafts') as typeof import('../../chat/chatDrafts');
    let finish!: () => void;
    const write = jest.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const factory = jest.spyOn(drafts, 'createNativeChatDraftWriter').mockReturnValue(write);
    const alert = jest.spyOn(Alert, 'alert');
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Ещё не записано');
      await fireEvent.press(view.getByLabelText('Назад к чатам'));
      await waitFor(() => expect(alert).toHaveBeenCalledWith('Выйти без сохранения?', expect.any(String), expect.any(Array), expect.any(Object)));
      expect(router.back).not.toHaveBeenCalled();
      expect(router.replace).not.toHaveBeenCalled();
      const prompt = alert.mock.calls.find(([title]) => title === 'Выйти без сохранения?');
      await act(async () => { prompt?.[2]?.[0].onPress?.(); });
      await waitFor(() => expect(write).toHaveBeenCalledWith('Ещё не записано', expect.any(Object)));
      await act(async () => { finish(); });
      alert.mockClear();
      await fireEvent.press(view.getByLabelText('Назад к чатам'));
      await waitFor(() => expect(router.back).toHaveBeenCalledTimes(1));
      expect(alert).not.toHaveBeenCalled();
      await view.unmount();
    } finally { factory.mockRestore(); alert.mockRestore(); }
  });

  it('restores a reply draft after remount and sends to the original message', async () => {
    const drafts = require('../../chat/chatDrafts') as typeof import('../../chat/chatDrafts');
    await drafts.setNativeChatDraft(1, 'conversation-1', 'Восстановленный ответ', {
      mode: { type: 'reply', message: { id: 'message-1', conversation_id: 'conversation-1', sender_user_id: 2, body_text: 'Исходное сообщение' } },
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Текст сообщения').props.value).toBe('Восстановленный ответ'));
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledWith('conversation-1', 'Восстановленный ответ', expect.objectContaining({ replyToMessageId: 'message-1' })));
    await view.unmount();
  });

  it('restores a failed outgoing message and retries with its original id', async () => {
    mockedChatApi.sendTextMessage.mockRejectedValueOnce(new Error('Network unavailable'));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Переживает перезапуск');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalled());
    const id = mockedChatApi.sendTextMessage.mock.calls[0][2]?.clientMessageId;
    await view.unmount();
    const restored = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(restored.getAllByText('Переживает перезапуск')).toHaveLength(1));
    await fireEvent.press(restored.getByLabelText('Не отправлено, нажмите, чтобы повторить'));
    await fireEvent.press(await restored.findByLabelText('Повторить'));
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenLastCalledWith('conversation-1', 'Переживает перезапуск', expect.objectContaining({ clientMessageId: id })));
    expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(2);
    await restored.unmount();
  });

  it('removes a failed outgoing message only after confirmation and keeps it removed after remount', async () => {
    mockedChatApi.sendTextMessage.mockRejectedValueOnce(new Error('Network'));
    await expect(createNativeChatOutbox(1, 'conversation-1').send({
      id: 'pending:remove-me', client_message_id: 'remove-me', conversation_id: 'conversation-1',
      sender_user_id: 1, body_text: 'Убрать локальное сообщение',
    }, mockedChatApi.sendTextMessage)).rejects.toThrow();
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(await view.findByLabelText('Не отправлено, нажмите, чтобы повторить'));
    await fireEvent.press(await view.findByLabelText('Удалить'));
    expect(view.getByText('Убрать локальное сообщение')).toBeTruthy();
    expect(view.getByText('Убрать сообщение из очереди?')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Убрать'));
    await waitFor(() => expect(view.queryByText('Убрать локальное сообщение')).toBeNull());
    await view.unmount();
    const restored = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(restored.getByText('Первое сообщение')).toBeTruthy());
    expect(restored.queryByText('Убрать локальное сообщение')).toBeNull();
    await restored.unmount();
  });

  it('keeps typed text and explains the draft quota failure', async () => {
    const drafts = require('../../chat/chatDrafts') as typeof import('../../chat/chatDrafts');
    const save = jest.fn().mockRejectedValue(new drafts.NativeChatDraftLimitError('Черновик не сохранён: достигнут лимит черновиков.'));
    const writer = jest.spyOn(drafts, 'createNativeChatDraftWriter').mockReturnValue(save);
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Важный несохранённый текст');
      await waitFor(() => expect(view.getByText('Черновик не сохранён: достигнут лимит черновиков.')).toBeTruthy());
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('Важный несохранённый текст');
      save.mockResolvedValue(undefined);
      await fireEvent.press(view.getByLabelText('Повторить сохранение черновика'));
      await waitFor(() => expect(view.queryByText('Черновик не сохранён: достигнут лимит черновиков.')).toBeNull());
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('Важный несохранённый текст');
      await view.unmount();
    } finally { writer.mockRestore(); }
  });

  it('does not reload messages when reduced motion changes on the open thread', async () => {
    const reduced = jest.spyOn(motion, 'useReducedMotion').mockReturnValue(false);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(mockedChatApi.getMessagesPage).toHaveBeenCalled());
    await act(async () => undefined);
    const requests = mockedChatApi.getMessagesPage.mock.calls.length;
    reduced.mockReturnValue(true);
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await act(async () => undefined);
    expect(mockedChatApi.getMessagesPage).toHaveBeenCalledTimes(requests);
    await view.unmount();
    reduced.mockRestore();
  });

  it.each([
    ['ios', [{ scaleY: -1 }]],
    ['android', [{ scale: -1 }]],
  ])('keeps the empty thread message upright inside the inverted list on %s', async (platform, expectedTransform) => {
    const originalOS = Platform.OS;
    Object.defineProperty(Platform, 'OS', { configurable: true, get: () => platform });
    try {
      mockedChatApi.getMessagesPage.mockResolvedValueOnce({
        items: [],
        has_more: false,
        has_older: false,
        has_newer: false,
        cursor_invalid: false,
        older_cursor_message_id: null,
        newer_cursor_message_id: null,
        viewer_last_read_message_id: null,
        viewer_last_read_at: null,
      });

      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      const emptyState = await waitFor(() => view.getByTestId('native-chat-empty-state'));

      expect(StyleSheet.flatten(emptyState.props.style).transform).toEqual(expectedTransform);
      await view.unmount();
    } finally {
      Object.defineProperty(Platform, 'OS', { configurable: true, get: () => originalOS });
    }
  });

  it('loads a thread and sends text through the normalized Chat API', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Ответ из APK');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));

    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledWith(
      'conversation-1',
      'Ответ из APK',
      expect.objectContaining({ clientMessageId: expect.stringMatching(/^mobile-/) }),
    ));
  });

  it('starts sending even if clearing the saved draft fails', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    const clear = jest.spyOn(require('../../chat/chatDrafts') as typeof import('../../chat/chatDrafts'), 'clearNativeChatDraft').mockRejectedValue(new Error('storage unavailable'));
    try {
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Storage failure send');
      await fireEvent.press(view.getByLabelText('Отправить сообщение'));
      await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledWith('conversation-1', 'Storage failure send', expect.anything()));
      expect(clear).toHaveBeenCalled();
    } finally { clear.mockRestore(); }
  });

  it('keeps both rapid sends visible before either HTTP response arrives', async () => {
    let finish!: (value: import('../../api/types').ChatMessage) => void;
    mockedChatApi.sendTextMessage.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    for (const body of ['Rapid one', 'Rapid two']) {
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), body);
      await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    }
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1));
    expect(view.getAllByText('Rapid one')).toHaveLength(1);
    expect(view.getAllByText('Rapid two')).toHaveLength(1);
    await act(async () => { finish({ id: 'rapid-first', conversation_id: 'conversation-1', sender_user_id: 1,
      body_text: 'Rapid one', client_message_id: mockedChatApi.sendTextMessage.mock.calls[0][2]?.clientMessageId }); });
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(2));
    const calls = mockedChatApi.sendTextMessage.mock.calls;
    expect(calls[0][2]?.clientMessageId).not.toBe(calls[1][2]?.clientMessageId);
  });

  it('does not jump to a new incoming message while reading history', async () => {
    const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset');
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
      await fireEvent(view.getByTestId('native-chat-message-list'), 'contentSizeChange', 320, 1600);
      await fireEvent.scroll(view.getByTestId('native-chat-message-list'), { nativeEvent: { contentOffset: { y: 600 } } });
      scroll.mockClear();
      await act(async () => {
        emitSocket('chat.message.created', { payload: { message: { id: 'history-live', conversation_id: 'conversation-1', sender_user_id: 2, body_text: 'New while reading', created_at: '2026-09-05T10:00:00Z' } } });
      });
      expect(view.getByTestId('native-chat-message-list').props.maintainVisibleContentPosition).toBeTruthy();
      expect(scroll).not.toHaveBeenCalled();
    } finally { scroll.mockRestore(); }
  });

  it('keeps a newly sent message above the composer by anchoring the inverted list to offset zero', async () => {
    const scrollToOffset = jest.spyOn(FlatList.prototype, 'scrollToOffset');
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    scrollToOffset.mockClear();
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Сообщение у нижнего края');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    await fireEvent(view.getByTestId('native-chat-message-list'), 'contentSizeChange', 320, 640);

    await waitFor(() => expect(scrollToOffset).toHaveBeenCalledWith(expect.objectContaining({
      offset: 0,
      animated: false,
    })));
    scrollToOffset.mockRestore();
  });

  it('keeps a realtime message that arrives before the initial HTTP page resolves', async () => {
    type MessagePage = Awaited<ReturnType<typeof chatApi.getMessagesPage>>;
    let resolvePage!: (page: MessagePage) => void;
    mockedChatApi.getMessagesPage.mockReturnValueOnce(new Promise<MessagePage>((resolve) => {
      resolvePage = resolve;
    }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(chatSocket.on).toHaveBeenCalledWith(
      'chat.message.created',
      expect.any(Function),
    ));
    await act(async () => {
      emitSocket('chat.message.created', { payload: { message: {
        id: 'message-live',
        conversation_id: 'conversation-1',
        conversation_seq: 2,
        sender_user_id: 2,
        body_text: 'Сообщение из realtime',
        created_at: '2026-08-24T10:01:00Z',
      } } });
      resolvePage({
        items: [{
          id: 'message-http',
          conversation_id: 'conversation-1',
          conversation_seq: 1,
          sender_user_id: 2,
          body_text: 'Сообщение из bootstrap',
          created_at: '2026-08-24T10:00:00Z',
        }],
        has_more: false,
        has_older: false,
        has_newer: false,
        cursor_invalid: false,
        older_cursor_message_id: null,
        newer_cursor_message_id: null,
        viewer_last_read_message_id: null,
        viewer_last_read_at: null,
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(view.getByText('Сообщение из realtime')).toBeTruthy());
    expect(view.getByText('Сообщение из bootstrap')).toBeTruthy();
  });

  it('restores the thread title and stops fallback polling when the socket reconnects before the API', async () => {
    jest.useFakeTimers();
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
      mockOfflineMode = true;
      await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
      await act(async () => {
        emitSocket('status', 'connected');
        await jest.advanceTimersByTimeAsync(1500);
      });
      expect(view.getByText('Соединение…')).toBeTruthy();
      mockOfflineMode = false;
      await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
      await act(async () => { await jest.advanceTimersByTimeAsync(1500); });
      expect(view.queryByText('Соединение…')).toBeNull();
      expect(view.getByRole('header', { name: 'Мария Иванова' })).toBeTruthy();
      mockedChatApi.getMessagesPage.mockClear();
      await act(async () => { await jest.advanceTimersByTimeAsync(31_000); });
      expect(mockedChatApi.getMessagesPage).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('catches up messages missed while the socket reconnects', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-missed',
        conversation_id: 'conversation-1',
        conversation_seq: 2,
        sender_user_id: 2,
        body_text: 'Пропущенное при reconnect',
        created_at: '2026-08-24T10:02:00Z',
      }],
      has_more: false,
      has_older: true,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: 'message-missed',
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });

    await act(async () => {
      emitSocket('status', 'offline');
      emitSocket('status', 'connected');
      await Promise.resolve();
    });

    await waitFor(() => expect(view.getByText('Пропущенное при reconnect')).toBeTruthy());
    expect(mockedChatApi.getMessagesPage).toHaveBeenCalledTimes(2);
  });

  it('marks own messages read on a chat.message.read receipt (M1)', async () => {
    // The durable transport rejects an ACK whose client_message_id does not
    // match the queued id, so the mock must echo it back.
    mockedChatApi.sendTextMessage.mockImplementationOnce(async (dialog, body, options) => ({
      id: 'message-own-echo',
      conversation_id: dialog,
      sender_user_id: 1,
      body_text: body,
      client_message_id: options?.clientMessageId,
      created_at: '2026-08-24T10:03:00Z',
      is_own: true,
    }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Моё сообщение');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    await waitFor(() => expect(view.getByLabelText('Отправлено')).toBeTruthy());
    expect(view.queryByLabelText('Прочитано')).toBeNull();

    await act(async () => {
      emitSocket('chat.message.read', { payload: {
        conversation_id: 'conversation-1',
        message_id: 'message-own-echo',
        delivery_status: 'read',
        read_by_count: 1,
      } });
    });

    await waitFor(() => expect(view.getByLabelText('Прочитано')).toBeTruthy());
  });

  it('skips mark-read while the app is backgrounded and retries on foreground (M4)', async () => {
    // In the jest preset AppState is a mock: currentState is a writable value
    // (DeliverySession sets it to 'active') and addEventListener captures
    // handlers that the test can invoke manually.
    const addListener = AppState.addEventListener as unknown as jest.Mock;
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    const initialCalls = mockedChatApi.markConversationRead.mock.calls.length;

    AppState.currentState = 'background';
    await act(async () => {
      emitSocket('chat.message.created', { payload: { message: {
        id: 'message-background',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        body_text: 'Пришло в фоне',
        created_at: '2026-08-24T10:05:00Z',
      } } });
      await Promise.resolve();
    });
    expect(view.getByText('Пришло в фоне')).toBeTruthy();
    expect(mockedChatApi.markConversationRead).toHaveBeenCalledTimes(initialCalls);

    AppState.currentState = 'active';
    await act(async () => {
      addListener.mock.calls
        .filter(([type]) => type === 'change')
        .forEach(([, handler]) => handler('active'));
      await Promise.resolve();
    });
    await waitFor(() => expect(mockedChatApi.markConversationRead).toHaveBeenCalledWith(
      'conversation-1',
      'message-background',
    ));
  });

  it('does not mark a covered thread read until it owns the active slot again (MB-09)', async () => {
    const addListener = AppState.addEventListener as unknown as jest.Mock;
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    const initialCalls = mockedChatApi.markConversationRead.mock.calls.length;

    // A screen pushed on top claims the active-conversation slot; the covered
    // thread stays mounted and keeps receiving room events.
    setActiveNativeChatConversationId('conversation-2');
    await act(async () => {
      emitSocket('chat.message.created', { payload: { message: {
        id: 'message-covered',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        body_text: 'Пришло под перекрытым экраном',
        created_at: '2026-08-24T10:06:00Z',
      } } });
      await Promise.resolve();
    });
    expect(view.getByText('Пришло под перекрытым экраном')).toBeTruthy();
    // The AppState 'active' retry used to bypass the focus check entirely.
    await act(async () => {
      addListener.mock.calls
        .filter(([type]) => type === 'change')
        .forEach(([, handler]) => handler('active'));
      await Promise.resolve();
    });
    expect(mockedChatApi.markConversationRead).toHaveBeenCalledTimes(initialCalls);

    // Regaining the slot re-issues the receipt on the next foreground pass.
    setActiveNativeChatConversationId('conversation-1');
    await act(async () => {
      addListener.mock.calls
        .filter(([type]) => type === 'change')
        .forEach(([, handler]) => handler('active'));
      await Promise.resolve();
    });
    await waitFor(() => expect(mockedChatApi.markConversationRead).toHaveBeenCalledWith(
      'conversation-1',
      'message-covered',
    ));
  });

  it('shows the AI run status line and catches up messages when the run finishes (M6)', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    const callsBefore = mockedChatApi.getMessagesPage.mock.calls.length;

    await act(async () => {
      emitSocket('chat.ai.run.updated', { payload: {
        conversation_id: 'conversation-1',
        status: 'running',
        bot_title: 'Складской бот',
        status_text: 'Подбирает ответ…',
      } });
    });
    await waitFor(() => expect(view.getByText('Подбирает ответ…')).toBeTruthy());
    expect(mockedChatApi.getMessagesPage).toHaveBeenCalledTimes(callsBefore);

    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-ai-final',
        conversation_id: 'conversation-1',
        conversation_seq: 3,
        sender_user_id: 2,
        body_text: 'Ответ ассистента',
        created_at: '2026-08-24T10:10:00Z',
      }],
      has_more: false,
      has_older: true,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: 'message-ai-final',
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    await act(async () => {
      emitSocket('chat.ai.run.updated', { payload: {
        conversation_id: 'conversation-1',
        status: 'completed',
        bot_title: 'Складской бот',
      } });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.queryByText('Подбирает ответ…')).toBeNull());
    await waitFor(() => expect(view.getByText('Ответ ассистента')).toBeTruthy());
  });

  it('delivers text queued offline automatically when the session returns online', async () => {
    mockedChatApi.sendTextMessage.mockImplementationOnce(async (dialog, body, options) => ({
      id: 'offline-ack', conversation_id: dialog, sender_user_id: 1, body_text: body,
      client_message_id: options?.clientMessageId,
    }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    mockOfflineMode = true;
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Текст из офлайна');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    const queue = require('../../chat/nativeChatOutbox') as typeof import('../../chat/nativeChatOutbox');
    await waitFor(async () => expect(await queue.readNativeChatOutbox(1)).toHaveLength(1));
    expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
    const id = (await queue.readNativeChatOutbox(1))[0].message.client_message_id;
    mockOfflineMode = false;
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledWith(
      'conversation-1', 'Текст из офлайна', expect.objectContaining({ clientMessageId: id }),
    ));
    await waitFor(async () => expect(await queue.readNativeChatOutbox(1)).toHaveLength(0));
    expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it('aborts suspended text delivery and resumes the same intent without consuming a retry', async () => {
    mockedChatApi.sendTextMessage.mockImplementationOnce((_dialog, _body, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject({ code: 'ERR_CANCELED' }));
    })).mockImplementationOnce(async (dialog, body, options) => ({
      id: 'resumed-ack', conversation_id: dialog, sender_user_id: 1, body_text: body,
      client_message_id: options?.clientMessageId,
    }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Прерванная отправка');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1));
    const options = mockedChatApi.sendTextMessage.mock.calls[0][2];
    mockOfflineMode = true;
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    expect(options?.signal?.aborted).toBe(true);
    const queue = require('../../chat/nativeChatOutbox') as typeof import('../../chat/nativeChatOutbox');
    await waitFor(async () => expect((await queue.readNativeChatOutbox(1))[0].delivery).toEqual(
      expect.objectContaining({ state: 'retry', attempts: 0 }),
    ));
    mockOfflineMode = false;
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(2));
    expect(mockedChatApi.sendTextMessage.mock.calls[1][2]?.clientMessageId).toBe(options?.clientMessageId);
    await waitFor(async () => expect(await queue.readNativeChatOutbox(1)).toHaveLength(0));
  });

  it.each([[true, false], [false, false], [true, true], [false, true]])('keeps a reachable history cursor after a reconnect gap (near bottom: %s, fresh WS: %s)', async (nearBottom, freshSocket) => {
    const base = await mockedChatApi.getMessagesPage('conversation-1');
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    if (!nearBottom) await fireEvent.scroll(view.getByTestId('native-chat-message-list'), {
      nativeEvent: { contentOffset: { y: 600 } },
    });
    const latestItems = Array.from({ length: 80 }, (_, index) => ({
      id: `reconnect-${index}`, conversation_id: 'conversation-1', sender_user_id: 2,
      body_text: `Reconnect ${index}`, created_at: new Date(Date.UTC(2026, 8, 14, 10, 0, 80 - index)).toISOString(),
    }));
    if (freshSocket) await act(async () => { emitSocket('chat.message.created', { payload: { message: latestItems[0] } }); });
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({ ...base, items: latestItems,
      has_older: true, older_cursor_message_id: 'reconnect-79',
    });
    await act(async () => { emitSocket('status', 'reconnecting'); emitSocket('status', 'connected'); });
    if (nearBottom) await fireEvent(view.getByTestId('native-chat-message-list'), 'onEndReached');
    else await fireEvent.scroll(view.getByTestId('native-chat-message-list'),
      { nativeEvent: { contentOffset: { y: 0 } } });
    await waitFor(() => expect(mockedChatApi.getMessagesPage).toHaveBeenLastCalledWith(
      'conversation-1', expect.objectContaining(nearBottom
        ? { beforeMessageId: 'reconnect-79' }
        : { afterMessageId: 'message-1' }),
    ));
  });

  it('renders one pending bubble before HTTP ACK and replaces its spinner without duplicating text', async () => {
    let finish!: (message: import('../../api/types').ChatMessage) => void;
    mockedChatApi.sendTextMessage.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'UI pending to confirmed');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    expect(view.getAllByText('UI pending to confirmed')).toHaveLength(1);
    expect(view.getByTestId('chat-message-sending-clock')).toBeTruthy();
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1));
    await act(async () => { finish({ id: 'ui-ack', conversation_id: 'conversation-1', sender_user_id: 1,
      body_text: 'UI pending to confirmed', client_message_id: mockedChatApi.sendTextMessage.mock.calls[0][2]?.clientMessageId }); });
    await waitFor(() => expect(view.queryByTestId('chat-message-sending-clock')).toBeNull());
    expect(view.getAllByText('UI pending to confirmed')).toHaveLength(1);
    expect(view.queryByText('Не отправлено · повторить')).toBeNull();
    expect(view.queryByLabelText('Не отправлено, нажмите, чтобы повторить')).toBeNull();
    await view.unmount();
  });

  it.each(['socket', 'reconnect', 'late HTTP'])('keeps the observed confirmation after a missing or stale ACK: %s', async (source) => {
    jest.useFakeTimers();
    try {
      const queue = createNativeChatOutbox(1, 'conversation-1');
      let finish!: (message: import('../../api/types').ChatMessage) => void;
      let timeout!: (cause: unknown) => void;
      mockedChatApi.sendTextMessage.mockReturnValueOnce(new Promise((resolve, reject) => {
        finish = resolve;
        timeout = reject;
      }));
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await act(async () => { await jest.advanceTimersByTimeAsync(100); });
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Original text');
      await fireEvent.press(view.getByLabelText('Отправить сообщение'));
      await act(async () => { await jest.advanceTimersByTimeAsync(100); });
      expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1);
      const sent = { id: 'observed', conversation_id: 'conversation-1', sender_user_id: 1,
        body_text: 'Original text', client_message_id: mockedChatApi.sendTextMessage.mock.calls[0][2]?.clientMessageId };
      expect(sent.client_message_id).toBeTruthy();
      const edited = { ...sent, body_text: 'Updated text' };
      await act(async () => {
        if (source === 'reconnect') {
          const page = await mockedChatApi.getMessagesPage('conversation-1');
          mockedChatApi.getMessagesPage.mockResolvedValueOnce({ ...page, items: [edited] });
          emitSocket('status', 'reconnecting');
          emitSocket('status', 'connected');
        } else {
          emitSocket('chat.message.created', { payload: { message: sent } });
          emitSocket('chat.message.updated', { payload: { message: edited } });
          emitSocket('chat.message.created', { payload: { message: sent } });
        }
      });
      expect(view.getAllByText('Updated text')).toHaveLength(1);
      await act(async () => {
        if (source === 'late HTTP') finish(sent);
        else timeout({ code: 'ECONNABORTED' });
        // Past both the first network retry and a deferred local history commit.
        await jest.advanceTimersByTimeAsync(6200);
      });
      expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1);
      expect(await queue.read()).toHaveLength(0);
      expect(view.getAllByText('Updated text')).toHaveLength(1);
      expect(view.queryByText('Original text')).toBeNull();
      expect(view.queryByTestId('chat-message-sending-clock')).toBeNull();
      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('restores one offline bubble across remount and confirms it once after reconnect', async () => {
    const queue = createNativeChatOutbox(1, 'conversation-1');
    mockedChatApi.sendTextMessage.mockImplementationOnce(async (dialog, body, options) => ({
      id: 'ui-offline-ack', conversation_id: dialog, sender_user_id: 1, body_text: body,
      client_message_id: options?.clientMessageId,
    }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    mockOfflineMode = true;
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'UI offline remount');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    await waitFor(() => expect(view.getByTestId('chat-message-sending-clock')).toBeTruthy());
    expect(view.queryByText('Ожидает подключения')).toBeNull();
    expect(view.getAllByText('UI offline remount')).toHaveLength(1);
    const clientId = (await queue.read())[0].client_message_id;
    await view.unmount();
    const restored = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(restored.getByTestId('chat-message-sending-clock')).toBeTruthy());
    expect(restored.queryByText('Ожидает подключения')).toBeNull();
    expect(restored.getAllByText('UI offline remount')).toHaveLength(1);
    expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
    mockOfflineMode = false;
    await restored.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(async () => expect(await queue.read()).toHaveLength(0));
    expect(restored.getAllByText('UI offline remount')).toHaveLength(1);
    expect(restored.queryByText('Ожидает подключения')).toBeNull();
    expect(restored.queryByTestId('chat-message-sending-clock')).toBeNull();
    expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1);
    expect(mockedChatApi.sendTextMessage.mock.calls[0][2]?.clientMessageId).toBe(clientId);
    await restored.unmount();
  });

  it('renders cancellation before the native transport finishes aborting', async () => {
    let rejectTransport!: (cause: unknown) => void;
    mockedChatApi.sendTextMessage.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectTransport = reject; }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'UI cancelled while aborting');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1));
    const options = mockedChatApi.sendTextMessage.mock.calls[0][2];
    await act(async () => { await createNativeChatOutbox(1, 'conversation-1').cancelDelivery(options!.clientMessageId!); });
    await waitFor(() => expect(view.getByLabelText('Отправка отменена, нажмите, чтобы повторить')).toBeTruthy());
    expect(view.queryByText('Отправка отменена · повторить')).toBeNull();
    expect(view.queryByTestId('chat-message-sending-clock')).toBeNull();
    expect(view.getAllByText('UI cancelled while aborting')).toHaveLength(1);
    expect(options?.signal?.aborted).toBe(true);
    await act(async () => { rejectTransport({ code: 'ERR_CANCELED' }); });
    await view.unmount();
  });

  it('preserves a websocket message received while a disconnected latest page is loading', async () => {
    const base = await mockedChatApi.getMessagesPage('conversation-1');
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    let finish!: (page: typeof base) => void;
    mockedChatApi.getMessagesPage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => { emitSocket('status', 'reconnecting'); emitSocket('status', 'connected'); });
    await act(async () => { emitSocket('chat.message.created', { payload: { message: {
      id: 'newer-than-rest', conversation_id: 'conversation-1', sender_user_id: 2,
      body_text: 'Newer than REST', created_at: '2026-09-14T10:02:00Z',
    } } }); });
    expect(view.getByText('Newer than REST')).toBeTruthy();
    await act(async () => { finish({ ...base, items: [{
      id: 'latest-rest', conversation_id: 'conversation-1', sender_user_id: 2,
      body_text: 'Latest REST', created_at: '2026-09-14T10:01:00Z',
    }], has_older: true, older_cursor_message_id: 'latest-rest' }); });
    expect(view.getByText('Newer than REST')).toBeTruthy();
  });

  it('ignores a late reconnect page after switching to offline mode', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    let finish!: (value: any) => void;
    mockedChatApi.getMessagesPage.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await act(async () => {
      emitSocket('status', 'offline');
      emitSocket('status', 'connected');
    });
    await waitFor(() => expect(finish).toBeDefined());
    mockOfflineMode = true;
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await act(async () => {
      finish({ items: [{ id: 'late-page', conversation_id: 'conversation-1', sender_user_id: 2,
        body_text: 'Поздний ответ старой загрузки' }], has_newer: false });
    });
    expect(view.queryByText('Поздний ответ старой загрузки')).toBeNull();
  });

  it('marks the latest message read after loading the final newer page', async () => {
    mockedChatApi.getMessagesPage
      .mockResolvedValueOnce({
        items: [{
          id: 'message-old',
          conversation_id: 'conversation-1',
          sender_user_id: 2,
          body_text: 'Старое сообщение',
          created_at: '2026-08-23T07:00:00Z',
        }],
        has_more: true,
        has_older: true,
        has_newer: true,
        cursor_invalid: false,
        older_cursor_message_id: 'message-old',
        newer_cursor_message_id: 'message-old',
        viewer_last_read_message_id: null,
        viewer_last_read_at: null,
      })
      .mockResolvedValueOnce({
        items: [{
          id: 'message-new',
          conversation_id: 'conversation-1',
          sender_user_id: 2,
          body_text: 'Последнее сообщение',
          created_at: '2026-08-23T08:00:00Z',
        }],
        has_more: false,
        has_older: true,
        has_newer: false,
        cursor_invalid: false,
        older_cursor_message_id: 'message-old',
        newer_cursor_message_id: null,
        viewer_last_read_message_id: null,
        viewer_last_read_at: null,
      });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Старое сообщение')).toBeTruthy());
    await fireEvent.scroll(view.getByTestId('native-chat-message-list'), {
      nativeEvent: { contentOffset: { y: 0 } },
    });

    await waitFor(() => expect(mockedChatApi.getMessagesPage).toHaveBeenLastCalledWith(
      'conversation-1',
      expect.objectContaining({ afterMessageId: 'message-old' }),
    ));
    await waitFor(() => expect(mockedChatApi.markConversationRead).toHaveBeenCalledWith(
      'conversation-1',
      'message-new',
    ));
  });

  it('opens actions by the tap and dismisses from the full backdrop without starting a reply', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    const text = 'Первое сообщение';
    await fireEvent.press(await view.findByText(text), { nativeEvent: { pageX: 45, pageY: 100 } });
    const viewport = view.getByTestId('chat-message-actions-viewport');
    await fireEvent(viewport, 'layout', { nativeEvent: { layout: { width: 360, height: 740 } } });
    const card = view.getByTestId('chat-message-actions-card');
    expect(StyleSheet.flatten(card.props.style).top).toBeGreaterThan(100);
    const backdrop = view.getByLabelText('Закрыть действия с сообщением');
    expect(backdrop.parent).toBe(viewport);
    await fireEvent.press(backdrop);
    expect(view.queryByTestId('chat-message-actions-viewport')).toBeNull();
    expect(view.getByText(text)).toBeTruthy();
    expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
  });

  it('replies to a message through the visible actions menu', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await openMessageActions(view, 'Первое сообщение');
    await fireEvent.press(view.getByLabelText('Ответить'));
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Ответ с цитатой');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));

    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledWith(
      'conversation-1',
      'Ответ с цитатой',
      expect.objectContaining({ replyToMessageId: 'message-1' }),
    ));
  });

  it.each(['Quoted message not found', 'Conversation not found'])('handles reply rejection precisely: %s', async (detail) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockedChatApi.sendTextMessage.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404, data: { detail } } });
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
      await openMessageActions(view, 'Первое сообщение', 'Ответить');
      await fireEvent.press(view.getByLabelText('Ответить'));
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Ответ на отсутствующее сообщение');
      await fireEvent.press(view.getByLabelText('Отправить сообщение'));
      await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1));
      const queue = require('../../chat/nativeChatOutbox') as typeof import('../../chat/nativeChatOutbox');
      await waitFor(async () => expect(await queue.createNativeChatOutbox(1, 'conversation-1').read()).toHaveLength(1));
      if (detail !== 'Quoted message not found') {
        expect(alert).not.toHaveBeenCalledWith('Исходное сообщение недоступно', expect.anything(), expect.anything());
        return;
      }
      await waitFor(() => expect(alert).toHaveBeenCalledWith('Исходное сообщение недоступно', expect.any(String), expect.any(Array)));
      expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(1);
      const previousId = mockedChatApi.sendTextMessage.mock.calls[0][2]?.clientMessageId;
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Новый независимый черновик');
      const action = alert.mock.calls.find(([title]) => title === 'Исходное сообщение недоступно')?.[2]?.find((button) => button.text === 'Отправить без цитаты');
      await act(async () => { action?.onPress?.(); });
      await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledTimes(2));
      expect(mockedChatApi.sendTextMessage.mock.calls[1]).toEqual(['conversation-1', 'Ответ на отсутствующее сообщение', expect.objectContaining({ replyToMessageId: undefined })]);
      expect(mockedChatApi.sendTextMessage.mock.calls[1][2]?.clientMessageId).not.toBe(previousId);
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('Новый независимый черновик');
    } finally { alert.mockRestore(); }
  });

  it.each(['offline', 'permission', 'user', 'conversation'].flatMap((change) => [
    [change, false] as const, [change, true] as const,
  ]))('ignores an old unquote confirmation after %s changes (upload=%s)', async (change, upload) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const transport = upload ? mockedChatApi.sendFileMessage : mockedChatApi.sendTextMessage;
    transport.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404, data: { detail: 'Quoted message not found' } } });
    if (upload) {
      jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue([{
        uri: 'file:///cache/report.pdf', name: 'report.pdf', mimeType: 'application/pdf', size: 256, source: 'document',
      }]);
      jest.spyOn(nativeFilePicker, 'buildAttachmentsFormData').mockReturnValue(new FormData());
    }
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
      await openMessageActions(view, 'Первое сообщение', 'Ответить');
      await fireEvent.press(view.getByLabelText('Ответить'));
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Ответ старого экрана');
      if (upload) {
        await fireEvent.press(view.getByLabelText('Добавить вложение'));
        await fireEvent.press(view.getByLabelText('Файл'));
      } else await fireEvent.press(view.getByLabelText('Отправить сообщение'));
      await waitFor(() => expect(alert).toHaveBeenCalledWith('Исходное сообщение недоступно', expect.any(String), expect.any(Array)));
      const action = alert.mock.calls.find(([title]) => title === 'Исходное сообщение недоступно')?.[2]?.find((button) => button.text === 'Отправить без цитаты');
      const queue = require('../../chat/nativeChatOutbox') as typeof import('../../chat/nativeChatOutbox');
      const before = await queue.createNativeChatOutbox(1, 'conversation-1').read();
      if (change === 'offline') mockOfflineMode = true;
      if (change === 'permission') mockChatWriteAllowed = false;
      if (change === 'user') mockChatUserId = 2;
      await view.rerender(<NativeChatThreadScreen conversationId={change === 'conversation' ? 'conversation-2' : 'conversation-1'} />);
      mockOfflineMode = false;
      mockChatWriteAllowed = true;
      mockChatUserId = 1;
      await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
      await act(async () => { action?.onPress?.(); });
      expect(transport).toHaveBeenCalledTimes(1);
      // A user switch purges the previous account's rows on the first read —
      // foreign rows can never be delivered under the new session anyway.
      expect(await queue.createNativeChatOutbox(1, 'conversation-1').read())
        .toEqual(change === 'user' ? [] : before);
    } finally { alert.mockRestore(); }
  });

  it('edits an own text message in the composer', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-own',
        conversation_id: 'conversation-1',
        sender_user_id: 1,
        body_text: 'Исходный текст',
        created_at: '2026-08-23T08:00:00Z',
        is_own: true,
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Исходный текст')).toBeTruthy());
    await openMessageActions(view, 'Исходный текст', 'Изменить');
    await fireEvent.press(view.getByLabelText('Изменить'));
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Исправленный текст');
    await fireEvent.press(view.getByLabelText('Сохранить изменения'));

    await waitFor(() => expect(mockedChatApi.editMessage).toHaveBeenCalledWith(
      'conversation-1',
      'message-own',
      'Исправленный текст',
    ));
  });

  it('preserves the original draft when changing edit targets and then switching to reply', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: ['Первый исходник', 'Второй исходник'].map((body_text, index) => ({
        id: `edit-${index}`, conversation_id: 'conversation-1', sender_user_id: 1,
        body_text, created_at: '2026-08-23T08:00:00Z', is_own: true,
      })),
      has_more: false, has_older: false, has_newer: false, cursor_invalid: false,
      older_cursor_message_id: null, newer_cursor_message_id: null,
      viewer_last_read_message_id: null, viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первый исходник')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Мой незавершённый черновик');
    await openMessageActions(view, 'Первый исходник', 'Изменить');
    await fireEvent.press(view.getByLabelText('Изменить'));
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Незавершённая правка');
    await openMessageActions(view, 'Второй исходник', 'Изменить');
    await fireEvent.press(view.getByLabelText('Изменить'));
    await fireEvent.press(view.getByLabelText('Отменить редактирование'));
    expect(view.getByLabelText('Текст сообщения').props.value).toBe('Мой незавершённый черновик');
    // A repeated tap inside the quick-reaction interval intentionally means a reaction.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
    await openMessageActions(view, 'Первый исходник', 'Изменить');
    await fireEvent.press(view.getByLabelText('Изменить'));
    await openMessageActions(view, 'Второй исходник', 'Ответить');
    await fireEvent.press(view.getByLabelText('Ответить'));
    expect(view.getByLabelText('Текст сообщения').props.value).toBe('Мой незавершённый черновик');
    expect(view.getByLabelText('Отменить ответ')).toBeTruthy();
  });

  it('updates a deleted reply source without losing the typed response', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await openMessageActions(view, 'Первое сообщение');
    await fireEvent.press(view.getByLabelText('Ответить'));
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Мой ответ');
    await act(async () => { emitSocket('chat.message.deleted', { payload: { message: {
      id: 'message-1', conversation_id: 'conversation-1', sender_user_id: 2, is_deleted: true, body_text: '',
    } } }); });
    await waitFor(() => expect(view.queryByText('Первое сообщение')).toBeNull());
    expect(view.getByLabelText('Текст сообщения').props.value).toBe('Мой ответ');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledWith('conversation-1', 'Мой ответ', expect.objectContaining({ replyToMessageId: 'message-1' })));
  });

  it('ignores update/delete events for messages outside the loaded window', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());

    await act(async () => { emitSocket('chat.message.updated', { payload: { message: {
      id: 'far-away-message', conversation_id: 'conversation-1', sender_user_id: 2,
      body_text: 'Отредактировано вне окна', created_at: '2026-01-01T00:00:00Z',
    } } }); });
    await act(async () => { emitSocket('chat.message.deleted', { payload: { message: {
      id: 'deleted-away', conversation_id: 'conversation-1', sender_user_id: 2, is_deleted: true,
    } } }); });

    // Events for messages the user never loaded must not appear in the list.
    expect(view.queryByText('Отредактировано вне окна')).toBeNull();

    // While a known message is patched in place.
    await act(async () => { emitSocket('chat.message.deleted', { payload: { message: {
      id: 'message-1', conversation_id: 'conversation-1', sender_user_id: 2, is_deleted: true, body_text: '',
    } } }); });
    await waitFor(() => expect(view.queryByText('Первое сообщение')).toBeNull());
  });

  it('ignores an already captured cancel callback while an edit is saving', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{ id: 'edit-owned', conversation_id: 'conversation-1', sender_user_id: 1,
        body_text: 'Сообщение для сохранения', created_at: '2026-08-23T08:00:00Z', is_own: true }],
      has_more: false, has_older: false, has_newer: false, cursor_invalid: false,
      older_cursor_message_id: null, newer_cursor_message_id: null,
      viewer_last_read_message_id: null, viewer_last_read_at: null,
    });
    let reject!: (error: Error) => void;
    mockedChatApi.editMessage.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const composer = require('../../components/chat/ChatComposer') as typeof import('../../components/chat/ChatComposer');
    const originalComposer = composer.ChatComposer;
    let staleCancel: (() => void) | undefined;
    const renderComposer = jest.spyOn(composer, 'ChatComposer').mockImplementation((props) => {
      if (props.mode === 'edit' && !props.busy) staleCancel = props.onCancelMode;
      return originalComposer(props);
    });
    try {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Сообщение для сохранения')).toBeTruthy());
    await openMessageActions(view, 'Сообщение для сохранения', 'Изменить');
    await fireEvent.press(view.getByLabelText('Изменить'));
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Правка до ответа сервера');
    expect(staleCancel).toBeDefined();
    await fireEvent.press(view.getByLabelText('Сохранить изменения'));
    await waitFor(() => expect(mockedChatApi.editMessage).toHaveBeenCalled());
    await act(async () => { staleCancel?.(); });
    expect(view.getByLabelText('Текст сообщения').props.value).toBe('Правка до ответа сервера');
    expect(view.getByLabelText('Отменить редактирование')).toBeTruthy();
    await act(async () => { reject(new Error('synthetic offline')); });
    await fireEvent.press(view.getByLabelText('Отменить редактирование'));
    expect(view.queryByLabelText('Сохранить изменения')).toBeNull();
    } finally { renderComposer.mockRestore(); }
  });

  it('keeps an edit and the original draft when its source is deleted before saving', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{ id: 'edit-owned', conversation_id: 'conversation-1', sender_user_id: 1, body_text: 'Исходник правки', is_own: true }],
      has_more: false, has_older: false, has_newer: false, cursor_invalid: false,
      older_cursor_message_id: null, newer_cursor_message_id: null, viewer_last_read_message_id: null, viewer_last_read_at: null,
    });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await view.findByText('Исходник правки');
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Обычный черновик');
      await openMessageActions(view, 'Исходник правки', 'Изменить');
      await fireEvent.press(view.getByLabelText('Изменить'));
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Моя правка');
      await act(async () => { emitSocket('chat.message.deleted', { payload: { message: {
        id: 'edit-owned', conversation_id: 'conversation-1', sender_user_id: 1, is_deleted: true, body_text: '',
      } } }); });
      await fireEvent.press(view.getByLabelText('Сохранить изменения'));
      expect(mockedChatApi.editMessage).not.toHaveBeenCalled();
      await waitFor(() => expect(view.getByTestId('native-toast')).toBeTruthy());
      expect(String(view.getByTestId('native-toast').props.children)).toContain('Текст правки остался');
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('Моя правка');
      await fireEvent.press(view.getByLabelText('Отменить редактирование'));
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('Обычный черновик');
    } finally { alert.mockRestore(); }
  });

  it('optimistically toggles a reaction from the actions menu', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await openMessageActions(view, 'Первое сообщение', 'Добавить реакцию 👍');
    await fireEvent.press(view.getByLabelText('Добавить реакцию 👍'));

    await waitFor(() => expect(mockedChatApi.toggleReaction).toHaveBeenCalledWith(
      'conversation-1',
      'message-1',
      '👍',
    ));
    expect(view.getByText('👍 1')).toBeTruthy();
  });

  it('keeps a pin pending until confirmed and never pins after cancellation', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    for (const [text, decision] of [['Первое сообщение', 'cancel'], ['Второе сообщение', 'accept']]) {
      await openMessageActions(view, text, 'Ещё');
      await fireEvent.press(view.getByLabelText('Ещё'));
      expect(view.queryByLabelText('Кто прочитал')).toBeNull();
      expect(view.getByLabelText('Подготовить жалобу')).toBeTruthy();
      await fireEvent.press(view.getByLabelText('Закрепить'));
      expect(view.getByText('Закрепить сообщение?')).toBeTruthy();
      expect(mockedChatApi.setPinnedMessage).not.toHaveBeenCalled();
      await fireEvent.press(view.getByTestId(`chat-confirm-${decision}`));
    }
    await waitFor(() => expect(mockedChatApi.setPinnedMessage).toHaveBeenCalledWith('conversation-1', 'message-peer-2'));
    expect(mockedChatApi.setPinnedMessage).toHaveBeenCalledTimes(1);
  });

  it('dismisses a pending pin when switching threads instead of confirming in the wrong chat', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    await openMessageActions(view, 'Первое сообщение', 'Ещё');
    await fireEvent.press(view.getByLabelText('Ещё'));
    await fireEvent.press(view.getByLabelText('Закрепить'));
    expect(view.getByText('Закрепить сообщение?')).toBeTruthy();
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-2" />);
    expect(view.queryByText('Закрепить сообщение?')).toBeNull();
    expect(mockedChatApi.setPinnedMessage).not.toHaveBeenCalled();
  });

  it('loads read receipts on demand, retries and closes the list without leaving the thread', async () => {
    const base = await mockedChatApi.getMessagesPage('conversation-1');
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({ ...base, items: [{
      ...base.items[0], sender_user_id: 1, is_own: true, body_text: 'Своё сообщение',
    }] });
    mockedChatApi.getMessageReads.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{
      user: { id: 4, username: 'anna', full_name: 'Анна Волкова' }, read_at: '2026-08-23T09:24:00Z',
    }]);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Своё сообщение');
    await openMessageActions(view, 'Своё сообщение', 'Ещё');
    await fireEvent.press(view.getByLabelText('Ещё'));
    expect(view.queryByLabelText('Подготовить жалобу')).toBeNull();
    expect(mockedChatApi.getMessageReads).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Кто прочитал'));
    await fireEvent.press(await view.findByText('Повторить'));
    expect(await view.findByText('Анна Волкова')).toBeTruthy();
    expect(mockedChatApi.getMessageReads).toHaveBeenCalledWith(base.items[0].id);
    await fireEvent.press(view.getByLabelText('Закрыть'));
    expect(view.queryByText('Анна Волкова')).toBeNull();
    expect(view.getByText('Своё сообщение')).toBeTruthy();
  });

  it('uses the current reaction when holding another tile of the same album', async () => {
    const base = await mockedChatApi.getMessagesPage('conversation-1');
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({ ...base, items: [{
      ...base.items[0], kind: 'file', attachments: [1, 2].map(n => ({
        id: 'photo-' + n, kind: 'image' as const, file_name: n + '.jpg', mime_type: 'image/jpeg',
        original_url: '/api/v1/chat/photo-' + n + '.jpg',
      })),
    }] });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent(await view.findByLabelText('Открыть фото 1.jpg'), 'longPress');
    await fireEvent.press(view.getByLabelText('Добавить реакцию 👍'));
    expect(await view.findByText('👍 1')).toBeTruthy();
    await fireEvent(view.getByLabelText('Открыть фото 2.jpg'), 'longPress');
    expect(view.getByLabelText('Убрать реакцию 👍')).toBeTruthy();
  });

  it('filters the reaction authors without changing reactions', async () => {
    const base = await mockedChatApi.getMessagesPage('conversation-1');
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({ ...base, items: [{
      ...base.items[0], reactions: [{ emoji: '👍', count: 1, user_ids: [1] }, { emoji: '🔥', count: 1, user_ids: [333] }],
    }] });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent(await view.findByText('👍 1'), 'longPress');
    expect(view.getByText('Вы')).toBeTruthy();
    expect(view.queryByText('Участник 333')).toBeNull();
    await fireEvent.press(view.getByText('Все · 2'));
    expect(view.getByText('Участник 333')).toBeTruthy();
    await fireEvent.press(view.getByText('🔥 · 1'));
    expect(view.queryByText('Вы')).toBeNull();
    expect(mockedChatApi.toggleReaction).not.toHaveBeenCalled();
  });

  it('confirms deletion before calling the API', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-own',
        conversation_id: 'conversation-1',
        sender_user_id: 1,
        body_text: 'Удаляемый текст',
        created_at: '2026-08-23T08:00:00Z',
        is_own: true,
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Удаляемый текст')).toBeTruthy());
    await openMessageActions(view, 'Удаляемый текст', 'Удалить');
    await fireEvent.press(view.getByLabelText('Удалить'));

    expect(view.getByText('Удалить сообщение?')).toBeTruthy();
    expect(mockedChatApi.deleteMessage).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Удалить'));
    await waitFor(() => expect(mockedChatApi.deleteMessage).toHaveBeenCalledWith(
      'conversation-1',
      'message-own',
    ));
  });

  it.each(['edit', 'delete'])('ignores a late %s result after changing conversation', async (action) => {
    const base = await mockedChatApi.getMessagesPage('conversation-1');
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({ ...base, items: [{
      id: 'own-late-action', conversation_id: 'conversation-1', sender_user_id: 1,
      body_text: 'Own action source', is_own: true,
    }] });
    let finish!: (message: Awaited<ReturnType<typeof chatApi.editMessage>>) => void;
    const pending = new Promise<Awaited<ReturnType<typeof chatApi.editMessage>>>((resolve) => { finish = resolve; });
    if (action === 'edit') mockedChatApi.editMessage.mockReturnValueOnce(pending);
    else mockedChatApi.deleteMessage.mockReturnValueOnce(pending);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Own action source')).toBeTruthy());
    await openMessageActions(view, 'Own action source', action === 'edit' ? 'Изменить' : 'Удалить');
    await fireEvent.press(view.getByLabelText(action === 'edit' ? 'Изменить' : 'Удалить'));
    if (action === 'edit') {
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Changed source');
      await fireEvent.press(view.getByLabelText('Сохранить изменения'));
    } else {
      await act(async () => { alert.mock.calls.at(-1)?.[2]?.find((button) => button.style === 'destructive')?.onPress?.(); });
    }
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-2" />);
    await act(async () => { finish({ id: 'stale-action-result', conversation_id: 'conversation-1',
      sender_user_id: 1, body_text: 'Stale action result' }); });
    expect(view.queryByText('Stale action result')).toBeNull();
  });

  it('ignores a late forward picker after changing conversation', async () => {
    let finish!: (items: Awaited<ReturnType<typeof chatApi.listAllConversations>>) => void;
    mockedChatApi.listAllConversations.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await openMessageActions(view, 'Первое сообщение', 'Переслать');
    await fireEvent.press(view.getByLabelText('Переслать'));
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-2" />);
    await act(async () => { finish([{ id: 'target', kind: 'direct', title: 'Old forward target' }]); });
    expect(view.queryByLabelText('Переслать в Old forward target')).toBeNull();
  });

  it('does not surface a previous conversation reaction failure', async () => {
    let reject!: (error: Error) => void;
    mockedChatApi.toggleReaction.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await openMessageActions(view, 'Первое сообщение', 'Добавить реакцию 👍');
    await fireEvent.press(view.getByLabelText('Добавить реакцию 👍'));
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-2" />);
    alert.mockClear();
    await act(async () => { reject(new Error('Old request failed')); });
    expect(alert).not.toHaveBeenCalled();
  });

  it('stops an obsolete forward batch after its current acknowledgement', async () => {
    let finish!: (message: Awaited<ReturnType<typeof chatApi.forwardMessage>>) => void;
    mockedChatApi.forwardMessage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await openMessageActions(view, 'Первое сообщение', 'Выбрать');
    await fireEvent.press(view.getByLabelText('Выбрать'));
    await fireEvent.press(view.getByText('Второе сообщение'));
    await fireEvent.press(view.getByLabelText('Переслать'));
    await fireEvent.press(await view.findByLabelText('Переслать в Мария Иванова'));
    expect(mockedChatApi.forwardMessage).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Переслать → Мария Иванова'));

    await waitFor(() => expect(mockedChatApi.forwardMessage).toHaveBeenCalledTimes(1));
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-2" />);
    await act(async () => { finish({ id: 'old-forward-ack', conversation_id: 'conversation-1',
      sender_user_id: 1, body_text: 'Old forward ACK' }); });
    expect(mockedChatApi.forwardMessage).toHaveBeenCalledTimes(1);
    expect(view.queryByText('Old forward ACK')).toBeNull();
  });

  it('ignores previous conversation details returned after opening another chat', async () => {
    const base = await mockedChatApi.getConversation('conversation-1');
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    let finish!: (conversation: typeof base) => void;
    mockedChatApi.getConversation.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await fireEvent.press(view.getByLabelText(/^Информация о чате/));
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-2" />);
    await act(async () => { finish({ ...base, title: 'Old conversation details' }); });
    expect(view.queryAllByText('Old conversation details')).toHaveLength(0);
    expect(view.queryByLabelText('Информация о чате Old conversation details')).toBeNull();
  });

  it('closes completed search results when changing conversation', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Поиск в диалоге'));
    await fireEvent.changeText(view.getByLabelText('Поиск сообщений в диалоге'), 'найденное');
    await fireEvent.press(view.getByLabelText('Найти сообщения'));
    expect(await view.findByLabelText('Перейти к сообщению: Найденное сообщение')).toBeTruthy();
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-2" />);
    expect(view.queryByLabelText('Перейти к сообщению: Найденное сообщение')).toBeNull();
  });

  it.each(['Ответить', 'Цитировать фрагмент', 'Изменить'])('reveals the editor after %s on a search hit', async action => {
    const editing = action === 'Изменить';
    const hit = {
      id: 'hit-1', conversation_id: 'conversation-1', sender_user_id: editing ? 1 : 2,
      is_own: editing, kind: 'text' as const, body_text: 'Искомый текст', created_at: new Date().toISOString(),
    };
    const page = { items: [hit], has_more: false, has_older: false, has_newer: false, cursor_invalid: false,
      older_cursor_message_id: null, newer_cursor_message_id: null, viewer_last_read_message_id: null, viewer_last_read_at: null };
    mockedChatApi.getMessagesPage.mockResolvedValue(page);
    mockedChatApi.getThreadBootstrap.mockImplementation(async (_id, options) => ({
      ...page, initial_anchor_mode: options?.focusMessageId ? 'message' : 'bottom',
      initial_anchor_message_id: options?.focusMessageId ?? null,
    }));
    mockedChatApi.searchMessages.mockResolvedValueOnce({ items: [hit], has_more: false });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Искомый текст');
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Черновик');
    await fireEvent.press(view.getByLabelText('Поиск в диалоге'));
    await fireEvent.changeText(view.getByLabelText('Поиск сообщений в диалоге'), 'Искомый');
    await fireEvent.press(view.getByLabelText('Найти сообщения'));
    await fireEvent.press(await view.findByLabelText('Перейти к сообщению: Искомый текст'));
    await view.findByLabelText('Все результаты');
    await fireEvent.press(view.getByText('Искомый текст'));
    await fireEvent.press(await view.findByLabelText(action));
    const quoting = action === 'Цитировать фрагмент';
    if (quoting) {
      await fireEvent(view.getByLabelText('Текст для цитирования'), 'selectionChange', {
        nativeEvent: { selection: { start: 0, end: 7 } },
      });
      await fireEvent.press(view.getByLabelText('Ответить с цитатой'));
    }
    expect(view.queryAllByLabelText('Все результаты')).toHaveLength(0);
    expect(view.getByLabelText('Текст сообщения').props.value).toBe(
      editing ? hit.body_text : quoting ? '> Искомый\n\nЧерновик' : 'Черновик',
    );
    if (editing) {
      await fireEvent.press(view.getByLabelText('Отменить редактирование'));
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('Черновик');
    }
  });

  it('keeps the original history and search list when a hit is no longer available', async () => {
    mockedChatApi.searchMessages.mockResolvedValueOnce({
      items: [{ id: 'gone', conversation_id: 'conversation-1', sender_user_id: 2, body_text: 'Старый текст' }],
      has_more: false,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    await fireEvent.press(view.getByLabelText('Поиск в диалоге'));
    await fireEvent.changeText(view.getByLabelText('Поиск сообщений в диалоге'), 'Старый');
    await fireEvent.press(view.getByLabelText('Найти сообщения'));
    const hit = 'Перейти к сообщению: Старый текст';
    await fireEvent.press(await view.findByLabelText(hit));
    expect(view.queryByLabelText('Все результаты')).toBeNull();
    expect(view.getByLabelText(hit)).toBeTruthy();
    expect(view.getByText('Первое сообщение')).toBeTruthy();
  });

  it.each([false, true])('searches a day and steps through hits across pages (paginated=%s)', async paginated => {
    const hits = ['first', 'second'].map(id => ({
      id, conversation_id: 'conversation-1', sender_user_id: 2, body_text: id, created_at: new Date().toISOString(),
    }));
    mockedChatApi.searchMessages.mockResolvedValueOnce({
      items: paginated ? [hits[0]] : hits, has_more: paginated, total_count: 2,
    });
    if (paginated) mockedChatApi.searchMessages.mockResolvedValueOnce({ items: [hits[1]], has_more: false, total_count: 2 });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    mockedChatApi.getThreadBootstrap.mockImplementation(async (id, options) => ({
      ...await mockedChatApi.getMessagesPage(id, { limit: 80 }),
      items: hits.filter(item => item.id === options?.focusMessageId),
      initial_anchor_mode: 'message' as const,
      initial_anchor_message_id: options?.focusMessageId ?? null,
    }));
    await fireEvent.press(view.getByLabelText('Поиск в диалоге'));
    await fireEvent.press(view.getByLabelText('Поиск по дате'));
    await fireEvent.press(view.getByText(/^Показать за /));
    await fireEvent.press(await view.findByLabelText('Перейти к сообщению: first'));
    await fireEvent.press(await view.findByLabelText('Раньше'));
    expect(await view.findByText('2 из 2')).toBeTruthy();
    expect(await view.findByLabelText(/Результат поиска.*second/)).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Все результаты'));
    expect(view.getByLabelText('Перейти к сообщению: second')).toBeTruthy();
    expect(mockedChatApi.searchMessages).toHaveBeenCalledTimes(paginated ? 2 : 1);
    expect(mockedChatApi.searchMessages).toHaveBeenCalledWith('conversation-1', '', expect.any(Date));
  });

  it('searches inside the current conversation and opens a focused bootstrap', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Поиск в диалоге'));
    await fireEvent.changeText(view.getByLabelText('Поиск сообщений в диалоге'), 'найденное');
    await fireEvent.press(view.getByLabelText('Найти сообщения'));
    await waitFor(() => expect(view.getByText('Найденное сообщение')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Перейти к сообщению: Найденное сообщение'));

    await waitFor(() => expect(mockedChatApi.getThreadBootstrap).toHaveBeenCalledWith(
      'conversation-1',
      expect.objectContaining({ focusMessageId: 'message-search' }),
    ));
    await waitFor(() => expect(view.getByLabelText(/Результат поиска.*Найденное сообщение/)).toBeTruthy());
  });

  it.each(['conversation', 'offline'])('ignores a late focused history page after changing %s', async (change) => {
    let finish!: (page: Awaited<ReturnType<typeof chatApi.getThreadBootstrap>>) => void;
    const focusedPage = await mockedChatApi.getThreadBootstrap('conversation-1');
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    // M7: the ordinary open already uses getThreadBootstrap — the pending
    // implementation must be installed after that call, not before render.
    mockedChatApi.getThreadBootstrap.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await fireEvent.press(view.getByLabelText('Поиск в диалоге'));
    await fireEvent.changeText(view.getByLabelText('Поиск сообщений в диалоге'), 'найденное');
    await fireEvent.press(view.getByLabelText('Найти сообщения'));
    await fireEvent.press(await view.findByLabelText('Перейти к сообщению: Найденное сообщение'));
    expect(finish).toBeDefined();
    if (change === 'offline') mockOfflineMode = true;
    await view.rerender(<NativeChatThreadScreen conversationId={change === 'conversation' ? 'conversation-2' : 'conversation-1'} />);
    await act(async () => { finish({ ...focusedPage, items: [{
      id: 'stale-focused-page', conversation_id: 'conversation-1', sender_user_id: 2,
      body_text: 'Stale focused page', created_at: '2026-08-23T07:00:00Z',
    }] }); });
    expect(view.queryByText('Stale focused page')).toBeNull();
  });

  it.each(['older', 'newer', 'latest'])('ignores late %s pagination after changing conversation', async (direction) => {
    const base = await mockedChatApi.getMessagesPage('conversation-1');
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({ ...base,
      has_older: direction === 'older', has_newer: direction !== 'older',
      older_cursor_message_id: 'message-1', newer_cursor_message_id: 'message-1',
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    let finish!: (page: typeof base) => void;
    mockedChatApi.getMessagesPage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    if (direction === 'older') await fireEvent(view.getByTestId('native-chat-message-list'), 'onEndReached');
    else if (direction === 'latest') await fireEvent.press(view.getByLabelText('Перейти к последним сообщениям'));
    else await fireEvent.scroll(view.getByTestId('native-chat-message-list'), {
      nativeEvent: { contentOffset: { y: 0 } },
    });
    expect(finish).toBeDefined();
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-2" />);
    await act(async () => { finish({ ...base, items: [{
      id: 'stale-pagination', conversation_id: 'conversation-1', sender_user_id: 2,
      body_text: 'Stale pagination page', created_at: '2026-08-23T07:00:00Z',
    }] }); });
    expect(view.queryByText('Stale pagination page')).toBeNull();
  });

  it('shows an explicit empty state after a completed message search', async () => {
    mockedChatApi.searchMessages.mockResolvedValueOnce({ items: [], has_more: false });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Поиск в диалоге'));
    await fireEvent.changeText(view.getByLabelText('Поиск сообщений в диалоге'), 'нет такого');
    await fireEvent.press(view.getByLabelText('Найти сообщения'));

    await waitFor(() => expect(view.getByText('По вашему запросу ничего не найдено')).toBeTruthy());
  });

  it('forwards a message to a selected conversation', async () => {
    mockedChatApi.listAllConversations.mockResolvedValueOnce([
      { id: 'conversation-1', kind: 'direct', title: 'Мария Иванова' },
      { id: 'ai-old', kind: 'ai', title: 'Старый бот' },
    ]);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await openMessageActions(view, 'Первое сообщение', 'Переслать');
    await fireEvent.press(view.getByLabelText('Переслать'));
    await waitFor(() => expect(view.getByLabelText('Переслать в Мария Иванова')).toBeTruthy());
    expect(view.queryByLabelText('Переслать в Старый бот')).toBeNull();
    await fireEvent.press(view.getByLabelText('Переслать в Мария Иванова'));
    expect(mockedChatApi.forwardMessage).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Переслать → Мария Иванова'));
    await waitFor(() => expect(mockedChatApi.forwardMessage).toHaveBeenCalledWith(
      'conversation-1',
      'message-1',
      undefined,
      expect.stringMatching(/^mobile-/),
    ));
  });

  it('keeps acknowledged forwards visible and retries only the remaining messages', async () => {
    mockedChatApi.forwardMessage.mockImplementationOnce(async (_target, source) => ({
      id: 'forward-ack-1', conversation_id: 'conversation-1', sender_user_id: 1,
      body_text: `Подтверждённая пересылка ${source}`, created_at: '2026-08-23T09:00:00Z',
    })).mockRejectedValueOnce(new Error('Synthetic timeout'))
      .mockResolvedValueOnce({ id: 'forward-ack-2', conversation_id: 'conversation-1', sender_user_id: 1,
        body_text: 'Подтверждённый остаток', created_at: '2026-08-23T09:01:00Z' });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await openMessageActions(view, 'Первое сообщение', 'Выбрать');
    await fireEvent.press(view.getByLabelText('Выбрать'));
    await fireEvent.press(view.getByText('Второе сообщение'));
    await fireEvent.press(view.getByLabelText('Переслать'));
    await fireEvent.press(await view.findByLabelText('Переслать в Мария Иванова'));
    expect(mockedChatApi.forwardMessage).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Переслать → Мария Иванова'));

    await waitFor(() => expect(mockedChatApi.forwardMessage).toHaveBeenCalledTimes(2));
    expect(await view.findByText('Подтверждено: 1 из 2. Осталось: 1.')).toBeTruthy();
    const firstSource = mockedChatApi.forwardMessage.mock.calls[0][1];
    expect(view.getByText(`Подтверждённая пересылка ${firstSource}`)).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Переслать → Мария Иванова'));
    await waitFor(() => expect(mockedChatApi.forwardMessage).toHaveBeenCalledTimes(3));
    expect(mockedChatApi.forwardMessage.mock.calls[2][1]).toBe(mockedChatApi.forwardMessage.mock.calls[1][1]);
    // Retry replays the same idempotency key so the server dedups it.
    expect(mockedChatApi.forwardMessage.mock.calls[2][3]).toBeTruthy();
    expect(mockedChatApi.forwardMessage.mock.calls[2][3]).toBe(mockedChatApi.forwardMessage.mock.calls[1][3]);
    expect(mockedChatApi.forwardMessage.mock.calls[0][3]).not.toBe(mockedChatApi.forwardMessage.mock.calls[1][3]);
    expect(mockedChatApi.forwardMessage.mock.calls.filter((call) => call[1] === firstSource)).toHaveLength(1);
    expect(await view.findByText('Подтверждённый остаток')).toBeTruthy();
  });

  it('serializes a forward batch, blocks dismissal while pending and shows every acknowledgement', async () => {
    let finishFirst!: (value: Awaited<ReturnType<typeof chatApi.forwardMessage>>) => void;
    mockedChatApi.forwardMessage.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce({ id: 'batch-second', conversation_id: 'conversation-1', sender_user_id: 1,
        body_text: 'Вторая доставка пачки', created_at: '2026-08-23T09:01:00Z' });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await openMessageActions(view, 'Первое сообщение', 'Выбрать');
    await fireEvent.press(view.getByLabelText('Выбрать'));
    await fireEvent.press(view.getByText('Второе сообщение'));
    await fireEvent.press(view.getByLabelText('Переслать'));
    await fireEvent.press(await view.findByLabelText('Переслать в Мария Иванова'));
    expect(mockedChatApi.forwardMessage).not.toHaveBeenCalled();
    const click = view.getByLabelText('Переслать → Мария Иванова').props.onClick;
    const event = { nativeEvent: {}, currentTarget: 1, target: 1, stopPropagation: jest.fn() };
    await act(async () => { click(event); click(event); });
    expect(mockedChatApi.forwardMessage).toHaveBeenCalledTimes(1);
    await fireEvent.press(view.getByLabelText('Отмена'));
    expect(view.getByLabelText('Переслать в Мария Иванова').props.accessibilityState.disabled).toBe(true);
    await act(async () => finishFirst({ id: 'batch-first', conversation_id: 'conversation-1', sender_user_id: 1,
      body_text: 'Первая доставка пачки', created_at: '2026-08-23T09:00:00Z' }));
    await waitFor(() => expect(mockedChatApi.forwardMessage).toHaveBeenCalledTimes(2));
    expect(await view.findByText('Первая доставка пачки')).toBeTruthy();
    expect(view.getByText('Вторая доставка пачки')).toBeTruthy();
    expect(view.queryByLabelText('Переслать в Мария Иванова')).toBeNull();
  });

  it('picks and uploads a document through the native attachment flow', async () => {
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue([{
      uri: 'file:///cache/report.pdf',
      name: 'report.pdf',
      mimeType: 'application/pdf',
      size: 256,
      source: 'document',
    }]);
    jest.spyOn(nativeFilePicker, 'buildAttachmentsFormData').mockReturnValue(new FormData());
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Файл'));

    await waitFor(() => expect(mockedChatApi.sendFileMessage).toHaveBeenCalledWith(
      'conversation-1',
      expect.any(FormData),
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ));
  });

  it.each(['Quoted message not found', 'Conversation not found'])('keeps attachments during reply recovery: %s', async (detail) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue([{
      uri: 'file:///cache/report.pdf', name: 'report.pdf', mimeType: 'application/pdf', size: 256, source: 'document',
    }]);
    const build = jest.spyOn(nativeFilePicker, 'buildAttachmentsFormData').mockReturnValue(new FormData());
    mockedChatApi.sendFileMessage.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404, data: { detail } } });
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
      await openMessageActions(view, 'Первое сообщение', 'Ответить');
      await fireEvent.press(view.getByLabelText('Ответить'));
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Подпись ответа с файлом');
      await fireEvent.press(view.getByLabelText('Добавить вложение'));
      await fireEvent.press(view.getByLabelText('Файл'));
      await waitFor(() => expect(mockedChatApi.sendFileMessage).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(view.getByLabelText('Текст сообщения').props.value).toBe(''));
      if (detail !== 'Quoted message not found') {
        expect(alert).not.toHaveBeenCalledWith('Исходное сообщение недоступно', expect.anything(), expect.anything());
        return;
      }
      await waitFor(() => expect(alert).toHaveBeenCalledWith('Исходное сообщение недоступно', expect.any(String), expect.any(Array)));
      const firstFiles = build.mock.calls[0][0];
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Новый черновик');
      const action = alert.mock.calls.find(([title]) => title === 'Исходное сообщение недоступно')?.[2]?.find((button) => button.text === 'Отправить без цитаты');
      await act(async () => { action?.onPress?.(); });
      await waitFor(() => expect(mockedChatApi.sendFileMessage).toHaveBeenCalledTimes(2));
      expect(build.mock.calls[1][0]).toEqual(firstFiles);
      expect(build.mock.calls[1][1]).toMatchObject({ body: 'Подпись ответа с файлом', replyToMessageId: undefined });
      expect(build.mock.calls[1][1]?.clientMessageId).not.toBe(build.mock.calls[0][1]?.clientMessageId);
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('Новый черновик');
    } finally { alert.mockRestore(); }
  });

  it('previews several files and sends them as one message with a caption', async () => {
    const files = [{
      uri: 'file:///cache/one.jpg',
      name: 'one.jpg',
      mimeType: 'image/jpeg',
      size: 100,
      source: 'document' as const,
    }, {
      uri: 'file:///cache/two.pdf',
      name: 'two.pdf',
      mimeType: 'application/pdf',
      size: 200,
      source: 'document' as const,
    }];
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue(files);
    const build = jest.spyOn(nativeFilePicker, 'buildAttachmentsFormData').mockReturnValue(new FormData());
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await view.findByText('Первое сообщение');
    await openMessageActions(view, 'Первое сообщение', 'Ответить');
    await fireEvent.press(view.getByLabelText('Ответить'));
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Файл'));
    await waitFor(() => expect(view.getByText('Выбрано файлов: 2')).toBeTruthy());
    expect(view.queryByLabelText('Текст сообщения')).toBeNull();
    await fireEvent.press(view.getByLabelText('Отменить ответ'));
    expect(view.queryByLabelText('Отменить ответ')).toBeNull();
    mockedChatApi.getChatUsers.mockResolvedValueOnce([{ id: 7, username: 'petrov', full_name: 'Иван Петров' }]);
    await fireEvent.changeText(view.getByLabelText('Подпись к вложениям'), 'Материалы @Иван');
    await fireEvent.press(await view.findByLabelText('Упомянуть Иван Петров'));
    expect(view.getByLabelText('Подпись к вложениям').props.value).toBe('Материалы @petrov ');
    await fireEvent.press(view.getByLabelText('Отправить вложения'));

    await waitFor(() => expect(build).toHaveBeenCalledWith(files, expect.objectContaining({
      body: 'Материалы @petrov ',
      clientMessageId: expect.stringMatching(/^mobile-/),
    })));
    expect(build.mock.calls[0][1]?.replyToMessageId).toBeUndefined();
    await waitFor(() => expect(mockedChatApi.sendFileMessage).toHaveBeenCalledTimes(1));
  });

  it('keeps a single photo caption in the offline queue and sends both on reconnect', async () => {
    jest.spyOn(Image, 'getSize').mockImplementation((_uri, success) => {
      success?.(1200, 800);
      return Promise.resolve({ width: 1200, height: 800 });
    });
    const photo = { uri: 'file:///caption.png', name: 'caption.png', mimeType: 'image/png', size: 123, source: 'gallery' as const };
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue([photo]);
    const build = jest.spyOn(nativeFilePicker, 'buildAttachmentsFormData').mockReturnValue(new FormData());
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    mockOfflineMode = true;
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Галерея'));
    await waitFor(() => expect(view.getByLabelText('Подпись к фото')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Подпись к фото'), 'Фото оборудования');
    await fireEvent.press(view.getByLabelText('Отправить фото'));
    const queue = require('../../chat/nativeChatOutbox') as typeof import('../../chat/nativeChatOutbox');
    await waitFor(async () => expect((await queue.readNativeChatOutbox(1))[0]?.upload).toEqual(
      expect.objectContaining({ body: 'Фото оборудования', files: [photo] }),
    ));
    expect(mockedChatApi.sendFileMessage).not.toHaveBeenCalled();
    mockOfflineMode = false;
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(build).toHaveBeenCalledWith([photo], expect.objectContaining({ body: 'Фото оборудования' })));
    expect(mockedChatApi.sendFileMessage).toHaveBeenCalledTimes(1);
  });

  it('opens a picked photo set in the album editor and sends it as one edited group with the caption', async () => {
    jest.spyOn(Image, 'getSize').mockImplementation((_uri, success) => {
      success?.(1200, 800); return Promise.resolve({ width: 1200, height: 800 });
    });
    const files = [
      { uri: 'file:///one.png', name: 'one.png', mimeType: 'image/png', size: 123, source: 'gallery' as const },
      { uri: 'file:///two.jpg', name: 'two.jpg', mimeType: 'image/jpeg', size: 456, source: 'gallery' as const },
    ];
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue(files);
    const build = jest.spyOn(nativeFilePicker, 'buildAttachmentsFormData').mockReturnValue(new FormData());
    jest.spyOn(require('expo-image-manipulator'), 'manipulateAsync').mockResolvedValueOnce({ uri: 'file:///edited-one.jpg', width: 800, height: 1200 });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Галерея'));
    await waitFor(() => expect(view.getByLabelText('Фото 2 из 2')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Подпись к фото'), 'Комплект');
    await fireEvent.press(view.getByLabelText('Повернуть на 90 градусов'));
    await waitFor(() => expect(view.getByLabelText('Отменить').props.accessibilityState.disabled).toBe(false));
    await fireEvent.press(view.getByLabelText('Фото 2 из 2'));
    await waitFor(() => expect(view.getByLabelText('Фото 2 из 2').props.accessibilityState.selected).toBe(true));
    expect(view.getByLabelText('Подпись к фото').props.value).toBe('Комплект');
    expect(mockedChatApi.sendFileMessage).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Отправить фото'));
    await waitFor(() => expect(build).toHaveBeenCalledWith([
      expect.objectContaining({ uri: 'file:///edited-one.jpg', name: 'one.jpg', mimeType: 'image/jpeg' }), files[1],
    ], expect.objectContaining({ body: 'Комплект' })));
  });

  it('asks before dropping a multi-photo album from the editor and keeps it on «Продолжить»', async () => {
    jest.spyOn(Image, 'getSize').mockImplementation((_uri, success) => {
      success?.(1200, 800); return Promise.resolve({ width: 1200, height: 800 });
    });
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue([
      { uri: 'file:///one.png', name: 'one.png', mimeType: 'image/png', size: 123, source: 'gallery' as const },
      { uri: 'file:///two.jpg', name: 'two.jpg', mimeType: 'image/jpeg', size: 456, source: 'gallery' as const },
    ]);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Галерея'));
    await waitFor(() => expect(view.getByLabelText('Фото 2 из 2')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Отменить фото'));

    expect(view.getByText('Отменить отправку?')).toBeTruthy();
    expect(view.getByText(/Выбранные фото \(2\)/)).toBeTruthy();
    expect(view.getByLabelText('Фото 2 из 2')).toBeTruthy();
    await fireEvent.press(view.getByTestId('chat-confirm-accept'));
    await waitFor(() => expect(view.queryByLabelText('Фото 2 из 2')).toBeNull());
  });

  it('keeps the single photo and caption when durable file preparation fails', async () => {
    jest.spyOn(Image, 'getSize').mockImplementation((_uri, success) => {
      success?.(1200, 800); return Promise.resolve({ width: 1200, height: 800 });
    });
    const storage = require('../../chat/nativeChatDraftFiles');
    jest.spyOn(storage, 'persistNativeChatDraftFiles').mockRejectedValueOnce(new Error('disk full'));
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue([
      { uri: 'file:///one.png', name: 'one.png', mimeType: 'image/png', size: 123, source: 'gallery' },
    ]);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Галерея'));
    await waitFor(() => expect(view.getByLabelText('Подпись к фото')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Подпись к фото'), 'Не потерять подпись');
    await fireEvent.press(view.getByLabelText('Отправить фото'));
    await waitFor(() => expect(view.getByLabelText('Подпись к фото').props.editable).toBe(true));
    expect(view.getByLabelText('Подпись к фото').props.value).toBe('Не потерять подпись');
    expect(mockedChatApi.sendFileMessage).not.toHaveBeenCalled();
  });

  it('reuses the same client message id when a multi-file upload is retried', async () => {
    const files = [{
      uri: 'file:///cache/one.pdf',
      name: 'one.pdf',
      mimeType: 'application/pdf',
      size: 100,
      source: 'document' as const,
    }, {
      uri: 'file:///cache/two.pdf',
      name: 'two.pdf',
      mimeType: 'application/pdf',
      size: 200,
      source: 'document' as const,
    }];
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue(files);
    const build = jest.spyOn(nativeFilePicker, 'buildAttachmentsFormData').mockReturnValue(new FormData());
    mockedChatApi.sendFileMessage
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce({
        id: 'message-files-retry',
        conversation_id: 'conversation-1',
        sender_user_id: 1,
        is_own: true,
        attachments: [],
      });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Файл'));
    await waitFor(() => expect(view.getByText('Выбрано файлов: 2')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Отправить вложения'));
    await waitFor(() => expect(view.getByLabelText('Повторить: one.pdf')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Повторить: one.pdf'));

    await waitFor(() => expect(build).toHaveBeenCalledTimes(2));
    const firstId = build.mock.calls[0][1]?.clientMessageId;
    const secondId = build.mock.calls[1][1]?.clientMessageId;
    expect(firstId).toBeTruthy();
    expect(secondId).toBe(firstId);
  });

  it('keeps a sent attachment on the own side even if the server echo says is_own false', async () => {
    mockedChatApi.sendFileMessage.mockResolvedValue({
      id: 'message-file',
      conversation_id: 'conversation-1',
      sender_user_id: 1,
      sender: { id: 1, username: 'mobile-user', full_name: 'Мобильный пользователь' },
      body_text: '',
      is_own: false,
      attachments: [{ id: 'attachment-1', file_name: 'report.pdf' }],
    });
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue([{
      uri: 'file:///cache/report.pdf',
      name: 'report.pdf',
      mimeType: 'application/pdf',
      size: 256,
      source: 'document',
    }]);
    jest.spyOn(nativeFilePicker, 'buildAttachmentsFormData').mockReturnValue(new FormData());
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Файл'));

    await waitFor(() => expect(view.getAllByLabelText(/Ваше сообщение/).length).toBeGreaterThan(0));
    expect(view.queryByLabelText(/Сообщение от Мобильный пользователь/)).toBeNull();
  });

  it('shows an optimistic file card and cancels its upload from the bubble', async () => {
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue([{
      uri: 'file:///cache/report.pdf',
      name: 'report.pdf',
      mimeType: 'application/pdf',
      size: 256,
      source: 'document',
    }]);
    jest.spyOn(nativeFilePicker, 'buildAttachmentsFormData').mockReturnValue(new FormData());
    mockedChatApi.sendFileMessage.mockImplementationOnce((_conversationId, _formData, options) => (
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject({ name: 'AbortError' }));
      })
    ));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Файл'));

    await waitFor(() => expect(view.getByText('report.pdf')).toBeTruthy());
    await waitFor(() => expect(view.getByText('Отправка…')).toBeTruthy());
    expect(view.queryByText('Отправка 0%')).toBeNull();
    await fireEvent.press(view.getByLabelText('Отменить: report.pdf'));

    await waitFor(() => expect(view.getByText('Отправка отменена')).toBeTruthy());
    expect(view.getByLabelText('Повторить: report.pdf')).toBeTruthy();
    expect(mockedChatApi.sendFileMessage.mock.calls[0][2]?.signal?.aborted).toBe(true);
  });

  it('uses the Telegram-like static inbox header without a dashboard back button', async () => {
    const view = await render(<NativeChatInboxScreen />);

    expect(view.getByText('Чаты')).toBeTruthy();
    expect(view.queryByText('Чат ▾')).toBeNull();
    expect(view.queryByLabelText('Вернуться в HUB-IT')).toBeNull();
    expect(view.getByLabelText('Управление папками')).toBeTruthy();
  });

  it('shows Telegram-like folder tabs in the inbox', async () => {
    const view = await render(<NativeChatInboxScreen />);

    await waitFor(() => expect(view.getByLabelText(/Папка Личные/)).toBeTruthy());
    expect(view.getByLabelText(/Папка Непрочитанные/)).toBeTruthy();
    expect(view.getByLabelText(/Папка Беседы/)).toBeTruthy();
    expect(view.getByLabelText(/Папка Задачи/)).toBeTruthy();
    expect(view.getByLabelText(/Папка Работа/)).toBeTruthy();
    expect(view.getByLabelText(/Папка Архив/)).toBeTruthy();
    expect(view.queryByRole('tab', { name: /ИИ/ })).toBeNull();
    expect(view.queryByRole('button', { name: 'Открыть HUB Ассистент' })).toBeNull();
  });

  it('keeps old AI threads out of the inbox and opens a regular chat directly', async () => {
    mockedChatApi.getConversationPage.mockResolvedValue({
      items: [
        {
          id: 'conversation-1',
          kind: 'direct',
          title: 'Мария Иванова',
          last_message_preview: 'Привет',
        },
        {
          id: 'ai-today',
          kind: 'ai',
          title: 'Старый диалог',
          last_message_preview: '**Готово**',
          last_message_at: new Date().toISOString(),
          unread_count: 1,
        },
      ],
      has_more: false,
      next_cursor: null,
    });
    const view = await render(<NativeChatInboxScreen />);
    await waitFor(() => expect(view.getByText('Мария Иванова')).toBeTruthy());
    expect(view.queryByText('Старый диалог')).toBeNull();
    expect(view.queryByLabelText('Архив ИИ')).toBeNull();
    await fireEvent.press(view.getByText('Мария Иванова'));
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/chat/[conversationId]',
      params: { conversationId: 'conversation-1' },
    });

    expect(mockedChatApi.openAiBot).not.toHaveBeenCalled();
    expect(mockedChatApi.createAiConversation).not.toHaveBeenCalled();
  });

  it.each(['Подтвердить', 'Отмена'])('allows %s on a linked action in a read-only AI thread without a catalog bot', async (label) => {
    mockedChatApi.getAiBots.mockResolvedValue([]);
    mockedChatApi.getConversation.mockResolvedValue({ id: 'ai-today', kind: 'ai', title: 'HUB Ассистент' });
    mockedChatApi.getThreadBootstrap.mockResolvedValueOnce({
      initial_anchor_mode: 'message',
      initial_anchor_message_id: 'message-action',
      items: [{
        id: 'message-action',
        conversation_id: 'ai-today',
        sender_user_id: 2,
        body_text: 'Требуется подтверждение',
        action_card: { id: 'action-1', status: 'pending' },
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="ai-today" messageId="message-action" />);
    expect(await view.findByText('Этот диалог доступен только для просмотра.')).toBeTruthy();
    expect(mockedChatApi.getThreadBootstrap).toHaveBeenCalledWith(
      'ai-today', expect.objectContaining({ focusMessageId: 'message-action' }),
    );
    expect(view.queryByLabelText('Текст сообщения')).toBeNull();
    await fireEvent.press(await view.findByLabelText(label), { stopPropagation: jest.fn() });
    const confirm = label === 'Подтвердить';
    expect(confirm ? mockedChatApi.confirmAiAction : mockedChatApi.cancelAiAction).toHaveBeenCalledWith('action-1');
    expect(confirm ? mockedChatApi.cancelAiAction : mockedChatApi.confirmAiAction).not.toHaveBeenCalled();
  });

  it('renders markdown message bodies in the native thread', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-md',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: 'Проверь **отчёт**',
        body_format: 'markdown',
        created_at: '2026-08-23T08:00:00Z',
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByTestId('chat-markdown-body')).toBeTruthy());
    expect(view.getByText('отчёт')).toBeTruthy();
  });

  it('opens actions on hold and only selects after the explicit command', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent(view.getByText('Первое сообщение'), 'longPress', { nativeEvent: { pageX: 90, pageY: 235 } });
    expect(view.queryByLabelText('Готово')).toBeNull();
    await fireEvent.press(await view.findByLabelText('Выбрать'));
    await waitFor(() => expect(view.getByLabelText('Готово')).toBeTruthy());
    await fireEvent.press(view.getByText('Второе сообщение'));
    expect(view.getByText('2')).toBeTruthy();
    expect(view.getByLabelText('Переслать')).toBeTruthy();
  });

  it.each(['tap', 'hold'])('opens a photo on tap or its message actions on hold (%s)', async (gesture) => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-photo',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: '',
        created_at: '2026-08-23T08:00:00Z',
        attachments: [{
          id: 'attachment-photo',
          kind: 'image',
          file_name: 'photo.jpg',
          mime_type: 'image/jpeg',
          preview_url: 'https://hubit.zsgp.ru/files/photo.jpg',
        }],
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByLabelText('Открыть фото photo.jpg')).toBeTruthy());
    if (gesture === 'hold') {
      await fireEvent(view.getByLabelText('Открыть фото photo.jpg'), 'longPress', {
        stopPropagation: jest.fn(), nativeEvent: { pageX: 120, pageY: 210 },
      });
      expect(view.getByLabelText('Выбрать')).toBeTruthy();
      expect(view.queryByLabelText('Готово')).toBeNull();
      expect(view.queryByLabelText('Закрыть просмотр')).toBeNull();
      return;
    }
    await fireEvent.press(view.getByLabelText('Открыть фото photo.jpg'));
    expect(view.getByLabelText('Закрыть просмотр')).toBeTruthy();
    expect(view.getByLabelText('Открыть')).toBeTruthy();
    expect(view.getByLabelText('Поделиться')).toBeTruthy();
    expect(view.getByLabelText('Переслать')).toBeTruthy();
    expect(view.getByLabelText('В «Мои файлы»')).toBeTruthy();
  });

  it('opens file actions in the HUB sheet and dismisses it from the empty backdrop', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-document',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: '',
        created_at: '2026-08-23T08:00:00Z',
        attachments: [{
          id: 'attachment-document',
          kind: 'file',
          file_name: 'report.pdf',
          mime_type: 'application/pdf',
          file_size: 1024,
          download_url: '/api/v1/chat/messages/message-document/attachments/attachment-document/file',
        }],
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    const file = await waitFor(() => view.getByLabelText(/Открыть файл report\.pdf/));
    await fireEvent.press(file);
    expect(view.getAllByText('report.pdf')).toHaveLength(2);
    expect(view.getByLabelText('Сохранить в «Мои файлы»')).toBeTruthy();

    await fireEvent.press(view.getByTestId('chat-attachment-actions-backdrop', { includeHiddenElements: true }));
    await waitFor(() => expect(view.queryByLabelText('Сохранить в «Мои файлы»')).toBeNull());
  });

  it('aborts a deferred document open on blur and retries exactly once after refocus', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce(buildDocumentThreadPage());
    const pending: Array<{ resolve: (file: { uri: string }) => void; signal?: AbortSignal }> = [];
    const downloadSpy = jest.spyOn(nativeAttachmentDownloads, 'downloadChatAttachment')
      .mockImplementation(((_attachment: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve) => {
        pending.push({ resolve, signal: options?.signal });
      })) as never);
    const openSpy = jest.spyOn(nativeAttachmentDownloads, 'openNativeFile').mockResolvedValue(undefined);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    const file = await waitFor(() => view.getByLabelText(/Открыть файл report\.pdf/));
    await fireEvent.press(file);
    await fireEvent.press(view.getByLabelText('Открыть'));
    await waitFor(() => expect(pending).toHaveLength(1));

    const effects = [...mockFocusEffects];
    await act(async () => { blurFocusEffects(effects); });
    expect(pending[0].signal?.aborted).toBe(true);

    await act(async () => { pending[0].resolve({ uri: 'file:///cache/report.pdf' }); });
    expect(openSpy).not.toHaveBeenCalled();

    await act(async () => { restoreFocusEffects(effects); });
    await waitFor(() => expect(view.getByLabelText('Повторить: report.pdf')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Повторить: report.pdf'));
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => { pending[1].resolve({ uri: 'file:///cache/report.pdf' }); });

    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    downloadSpy.mockRestore();
    openSpy.mockRestore();
  });

  it('cancels a document open and retries immediately while the old transfer is still pending', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce(buildDocumentThreadPage());
    const pending: Array<{ resolve: (file: { uri: string }) => void; signal?: AbortSignal }> = [];
    const downloadSpy = jest.spyOn(nativeAttachmentDownloads, 'downloadChatAttachment')
      .mockImplementation(((_attachment: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve) => {
        pending.push({ resolve, signal: options?.signal });
      })) as never);
    const openSpy = jest.spyOn(nativeAttachmentDownloads, 'openNativeFile').mockResolvedValue(undefined);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    const file = await waitFor(() => view.getByLabelText(/Открыть файл report\.pdf/));
    await fireEvent.press(file);
    await fireEvent.press(view.getByLabelText('Открыть'));
    await waitFor(() => expect(pending).toHaveLength(1));

    await fireEvent.press(view.getByLabelText('Отменить: report.pdf'));
    expect(pending[0].signal?.aborted).toBe(true);
    // The cancelled row is already retriable before the old transfer settles.
    await waitFor(() => expect(view.getByLabelText('Повторить: report.pdf')).toBeTruthy());

    await fireEvent.press(view.getByLabelText('Повторить: report.pdf'));
    await waitFor(() => expect(pending).toHaveLength(2));

    // A late fulfillment of the first transfer must not open or disturb the retry.
    await act(async () => { pending[0].resolve({ uri: 'file:///cache/report-old.pdf' }); });
    expect(openSpy).not.toHaveBeenCalled();
    expect(view.getByLabelText('Отменить: report.pdf')).toBeTruthy();

    await act(async () => { pending[1].resolve({ uri: 'file:///cache/report-new.pdf' }); });
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    expect(openSpy.mock.calls[0][0]).toMatchObject({ uri: 'file:///cache/report-new.pdf' });
    downloadSpy.mockRestore();
    openSpy.mockRestore();
  });

  // Factory, not a constant: the inline literal stays contextually typed by
  // mockResolvedValueOnce (attachment kind is a string union, not a string).
  const buildDocumentThreadPage = () => ({
    items: [{
      id: 'message-document',
      conversation_id: 'conversation-1',
      sender_user_id: 2,
      sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
      body_text: '',
      created_at: '2026-08-23T08:00:00Z',
      attachments: [{
        id: 'attachment-document',
        kind: 'file' as const,
        file_name: 'report.pdf',
        mime_type: 'application/pdf',
        file_size: 1024,
        download_url: '/api/v1/chat/messages/message-document/attachments/attachment-document/file',
      }],
    }],
    has_more: false,
    has_older: false,
    has_newer: false,
    cursor_invalid: false,
    older_cursor_message_id: null,
    newer_cursor_message_id: null,
    viewer_last_read_message_id: null,
    viewer_last_read_at: null,
  });

  const openDocumentRetentionSheet = async (view: Awaited<ReturnType<typeof render>>) => {
    const file = await waitFor(() => view.getByLabelText(/Открыть файл report\.pdf/));
    await fireEvent.press(file);
    await fireEvent.press(view.getByLabelText('Сохранить в «Мои файлы»'));
    await waitFor(() => expect(view.getByTestId('chat-save-my-files-confirm')).toBeTruthy());
  };

  it('saves an attachment to «Мои файлы» only after the user picks a retention term', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce(buildDocumentThreadPage());
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await openDocumentRetentionSheet(view);
    // Nothing is preselected: without a pick there is no way to confirm.
    expect(view.getByTestId('chat-save-my-files-confirm').props.accessibilityState.disabled).toBe(true);
    expect(mockedChatApi.saveAttachmentToMyFiles).not.toHaveBeenCalled();

    await fireEvent.press(view.getByTestId('chat-save-my-files-retention-7'));
    expect(view.getByTestId('chat-save-my-files-confirm').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(view.getByTestId('chat-save-my-files-confirm'));

    await waitFor(() => expect(mockedChatApi.saveAttachmentToMyFiles)
      .toHaveBeenCalledWith('message-document', 'attachment-document', 7));
    // The picker closes once the term is confirmed.
    await waitFor(() => expect(view.queryByTestId('chat-save-my-files-confirm')).toBeNull());
    await waitFor(() => expect(view.getByTestId('native-toast')).toHaveTextContent(/Сохранено/));
  });

  it('keeps the confirmed retention term on a retry after a failed save', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce(buildDocumentThreadPage());
    mockedChatApi.saveAttachmentToMyFiles
      .mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 422'), {
        isAxiosError: true,
        response: { status: 422, data: { detail: 'retention_days: field required' } },
      }))
      .mockResolvedValueOnce(undefined);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await openDocumentRetentionSheet(view);
    await fireEvent.press(view.getByTestId('chat-save-my-files-retention-3'));
    await fireEvent.press(view.getByTestId('chat-save-my-files-confirm'));
    await waitFor(() => expect(mockedChatApi.saveAttachmentToMyFiles)
      .toHaveBeenCalledWith('message-document', 'attachment-document', 3));

    // The failure surfaces as a readable toast (server detail included) — no crash.
    await waitFor(() => {
      expect(view.getByTestId('native-toast'))
        .toHaveTextContent(/Не удалось сохранить в «Мои файлы»/);
      expect(view.getByTestId('native-toast'))
        .toHaveTextContent(/retention_days: field required/);
    });
    await waitFor(() => expect(view.getByLabelText('Повторить: report.pdf')).toBeTruthy());
    expect(view.getByText('Не сохранено')).toBeTruthy();

    await fireEvent.press(view.getByLabelText('Повторить: report.pdf'));
    await waitFor(() => expect(mockedChatApi.saveAttachmentToMyFiles)
      .toHaveBeenLastCalledWith('message-document', 'attachment-document', 3));
    await waitFor(() => expect(view.getByTestId('native-toast')).toHaveTextContent(/Сохранено/));
  });

  it('never calls the save endpoint when the retention picker is dismissed', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce(buildDocumentThreadPage());
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await openDocumentRetentionSheet(view);
    await fireEvent.press(view.getByTestId('chat-save-my-files-retention-30'));
    await fireEvent.press(view.getByLabelText('Отмена'));

    await waitFor(() => expect(view.queryByTestId('chat-save-my-files-confirm')).toBeNull());
    expect(mockedChatApi.saveAttachmentToMyFiles).not.toHaveBeenCalled();
  });

  it('saves from the media viewer through the same retention picker', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-photo',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: '',
        created_at: '2026-08-23T08:00:00Z',
        attachments: [{
          id: 'attachment-photo',
          kind: 'image',
          file_name: 'photo.jpg',
          mime_type: 'image/jpeg',
          preview_url: 'https://hubit.zsgp.ru/files/photo.jpg',
        }],
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);

    await waitFor(() => expect(view.getByLabelText('Открыть фото photo.jpg')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть фото photo.jpg'));
    await waitFor(() => expect(view.getByLabelText('В «Мои файлы»')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('В «Мои файлы»'));

    await waitFor(() => expect(view.getByTestId('chat-save-my-files-confirm')).toBeTruthy());
    expect(view.getByTestId('chat-save-my-files-confirm').props.accessibilityState.disabled).toBe(true);

    await fireEvent.press(view.getByTestId('chat-save-my-files-retention-0'));
    await fireEvent.press(view.getByTestId('chat-save-my-files-confirm'));

    await waitFor(() => expect(mockedChatApi.saveAttachmentToMyFiles)
      .toHaveBeenCalledWith('message-photo', 'attachment-photo', 0));
    await waitFor(() => expect(view.getByTestId('native-toast')).toHaveTextContent(/Сохранено/));
  });

  it('asks the server for inbox search instead of filtering only the loaded page', async () => {
    mockedChatApi.getConversationPage.mockImplementation(async (options = {}) => {
      if (options.query) {
        return {
          items: [{
            id: 'conversation-search',
            kind: 'direct',
            title: 'Складской чат',
            last_message_preview: 'коробки',
          }],
          has_more: false,
          next_cursor: null,
        };
      }
      return {
        items: [{
          id: 'conversation-1',
          kind: 'direct',
          title: 'Мария Иванова',
          last_message_preview: 'Привет',
          unread_count: 2,
        }],
        has_more: false,
        next_cursor: null,
      };
    });
    const view = await render(<NativeChatInboxScreen />);
    await waitFor(() => expect(view.getByText('Мария Иванова')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть поиск чатов'));
    await fireEvent.changeText(view.getByLabelText('Поиск чатов'), 'склад');

    await waitFor(() => expect(mockedChatApi.getConversationPage).toHaveBeenCalledWith({
      query: 'склад',
      limit: 50,
    }));
    await waitFor(() => expect(mockedChatApi.searchMessagesGlobal).toHaveBeenCalledWith('склад', 20));
    await waitFor(() => expect(view.getByText('Складской чат')).toBeTruthy());
  });

  it('opens a conversation from a global message search hit', async () => {
    mockedChatApi.searchMessagesGlobal.mockResolvedValue([{
      conversation_id: 'conversation-search',
      conversation_title: 'Складской чат',
      message_id: 'message-42',
      sender_name: 'Мария',
      preview: 'коробки на полке',
    }]);
    const view = await render(<NativeChatInboxScreen />);
    await waitFor(() => expect(view.getByText('Мария Иванова')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть поиск чатов'));
    await fireEvent.changeText(view.getByLabelText('Поиск чатов'), 'коробки');
    await waitFor(() => expect(view.getByText('Мария: коробки на полке')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Сообщение в Складской чат'));
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/chat/[conversationId]',
      params: { conversationId: 'conversation-search', messageId: 'message-42' },
    });
  });

  it('creates a custom folder from the inbox manager', async () => {
    const view = await render(<NativeChatInboxScreen />);
    await waitFor(() => expect(view.getByLabelText(/Папка Работа/)).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Управление папками'));
    await fireEvent.press(view.getByLabelText('Создать папку'));
    await fireEvent.changeText(view.getByLabelText('Название папки'), 'Склад');
    await fireEvent.press(view.getByLabelText('Создать'));

    await waitFor(() => expect(mockedChatApi.createChatFolder).toHaveBeenCalledWith('Склад'));
    await fireEvent.changeText(await view.findByLabelText('Поиск чатов для папки'), 'Иванова');
    await fireEvent.press(view.getByRole('checkbox', { name: 'Мария Иванова' }));
    await waitFor(() => expect(mockedChatApi.addFolderConversation).toHaveBeenCalledWith('new', 'conversation-1'));
  });

  it('assigns a conversation to a custom folder from a long press', async () => {
    const view = await render(<NativeChatInboxScreen />);
    await waitFor(() => expect(view.getByText('Мария Иванова')).toBeTruthy());
    await fireEvent(view.getByLabelText(/^Мария Иванова/), 'longPress');
    await fireEvent.press(view.getByLabelText('Добавить в папку'));
    await waitFor(() => expect(view.getByText('Добавить в папку')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Работа'));

    await waitFor(() => expect(mockedChatApi.addFolderConversation).toHaveBeenCalledWith(
      'work',
      'conversation-1',
    ));
  });

  it('offers the main conversation actions from a long press', async () => {
    const view = await render(<NativeChatInboxScreen />);
    await waitFor(() => expect(view.getByText('Мария Иванова')).toBeTruthy());

    await fireEvent(view.getByLabelText(/^Мария Иванова/), 'longPress');

    expect(view.getByLabelText('Закрепить')).toBeTruthy();
    expect(view.getByLabelText('Выключить уведомления')).toBeTruthy();
    expect(view.getByLabelText('Архивировать')).toBeTruthy();
    expect(view.getByLabelText('Добавить в папку')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Закрепить'));
    await waitFor(() => expect(mockedChatApi.updateConversationSettings).toHaveBeenCalledWith(
      'conversation-1',
      { is_pinned: true },
    ));
  });

  it('shows a task conversation with an inline kind icon instead of a chip', async () => {
    mockedChatApi.getConversationPage.mockResolvedValue({
      items: [{
        id: 'conversation-task',
        kind: 'task',
        title: 'Заявка на принтер',
        last_message_preview: 'Нужно заменить',
      }],
      has_more: false,
      next_cursor: null,
    });
    const view = await render(<NativeChatInboxScreen />);
    await fireEvent.press(view.getByLabelText(/Папка Задачи/));
    await waitFor(() => expect(view.getByText('Заявка на принтер')).toBeTruthy());
    expect(view.getByTestId('chat-row-kind-task')).toBeTruthy();
    expect(view.queryByText('Задача')).toBeNull();
  });

  it('pages between neighbouring photos in the in-app viewer', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-photo-1',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: '',
        created_at: '2026-08-23T08:00:00Z',
        attachments: [{
          id: 'attachment-photo-1',
          kind: 'image',
          file_name: 'first.jpg',
          mime_type: 'image/jpeg',
          preview_url: 'https://hubit.zsgp.ru/files/first.jpg',
        }],
      }, {
        id: 'message-photo-2',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'ivan', full_name: 'Иван' },
        body_text: '',
        created_at: '2026-08-23T08:10:00Z',
        attachments: [{
          id: 'attachment-photo-2',
          kind: 'image',
          file_name: 'second.jpg',
          mime_type: 'image/jpeg',
          preview_url: 'https://hubit.zsgp.ru/files/second.jpg',
        }],
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Открыть фото first.jpg')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть фото first.jpg'));
    expect(view.getByText('2 / 2')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Предыдущее фото'));
    await waitFor(() => expect(view.getByText('1 / 2')).toBeTruthy());
    expect(view.getByLabelText('Следующее фото')).toBeTruthy();
  });

  it('opens a conversation gallery photo from the info sheet', async () => {
    mockedChatApi.getConversationAttachments.mockResolvedValue({
      items: [{
        id: 'gallery-1',
        message_id: 'message-gallery',
        kind: 'image',
        file_name: 'gallery.jpg',
        preview_url: 'https://hubit.zsgp.ru/files/gallery.jpg',
      }],
      has_more: false,
      next_before_attachment_id: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Информация о чате Мария Иванова')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Информация о чате Мария Иванова'));
    await waitFor(() => expect(view.getByLabelText('Открыть фото gallery.jpg')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть фото gallery.jpg'));
    expect(view.getByLabelText('Закрыть просмотр')).toBeTruthy();
  });

  it('filters loaded documents without a network request and opens file actions instead of the image viewer', async () => {
    mockedChatApi.getConversationAttachments.mockResolvedValue({
      items: ['Смета.pdf', 'Заявка.docx'].map((file_name, i) => ({
        id: `doc-${i}`, message_id: `msg-${i}`, kind: 'file' as const, file_name, file_size: 2400,
      })), has_more: false, next_before_attachment_id: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(await view.findByLabelText('Информация о чате Мария Иванова'));
    await fireEvent.press(view.getByLabelText('Галерея Файлы'));
    await view.findByLabelText('Открыть файл Заявка.docx');
    const loads = mockedChatApi.getConversationAttachments.mock.calls.length;
    await fireEvent.changeText(view.getByLabelText('Поиск файлов по всей истории'), 'СМЕТА');
    expect(view.queryByLabelText('Открыть файл Заявка.docx')).toBeNull();
    await fireEvent.press(view.getByLabelText('Очистить поиск файлов'));
    expect(view.getByLabelText('Открыть файл Заявка.docx')).toBeTruthy();
    expect(mockedChatApi.getConversationAttachments).toHaveBeenCalledTimes(loads);
    await fireEvent.press(view.getByLabelText('Открыть файл Смета.pdf'));
    expect(await view.findByText('Смета.pdf')).toBeTruthy();
    expect(view.queryByLabelText('Закрыть просмотр')).toBeNull();
  });

  it('keeps file search and loaded rows when an older page fails and is retried', async () => {
    let attempts = 0;
    mockedChatApi.getConversationAttachments.mockImplementation(async (_id, options = {}) => {
      if (options.kind !== 'file') return { items: [], has_more: false, next_before_attachment_id: null };
      const older = Boolean(options.beforeAttachmentId);
      if (older && attempts++ === 0) throw new Error('offline');
      return {
        items: [{ id: older ? 'older' : 'latest', message_id: 'm', kind: 'file',
          file_name: older ? 'Смета.xlsx' : 'Акт.pdf' }],
        has_more: !older, next_before_attachment_id: older ? null : 'latest',
      };
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(await view.findByLabelText('Информация о чате Мария Иванова'));
    await fireEvent.press(view.getByLabelText('Галерея Файлы'));
    await view.findByLabelText('Открыть файл Акт.pdf');
    await fireEvent.changeText(view.getByLabelText('Поиск файлов по всей истории'), 'смета');
    await fireEvent.press(view.getByLabelText('Загрузить ещё файлы'));
    await fireEvent.press(await view.findByText('Повторить загрузку'));
    expect(await view.findByLabelText('Открыть файл Смета.xlsx')).toBeTruthy();
    expect(view.queryByLabelText('Открыть файл Акт.pdf')).toBeNull();
    await fireEvent.press(view.getByLabelText('Очистить поиск файлов'));
    expect(view.getByLabelText('Открыть файл Акт.pdf')).toBeTruthy();
  });

  it('switches conversation gallery tabs in the info sheet', async () => {
    mockedChatApi.getConversationAttachments.mockImplementation(async (_id, options = {}) => {
      if (options.kind === 'video') {
        return {
          items: [{
            id: 'gallery-video',
            message_id: 'message-video',
            kind: 'video',
            file_name: 'clip.mp4',
            preview_url: 'https://hubit.zsgp.ru/files/clip.jpg',
          }],
          has_more: true,
          next_before_attachment_id: 'gallery-video',
        };
      }
      if (options.kind === 'file') {
        return { items: [], has_more: false, next_before_attachment_id: null };
      }
      return {
        items: [{
          id: 'gallery-1',
          message_id: 'message-gallery',
          kind: 'image',
          file_name: 'gallery.jpg',
          preview_url: 'https://hubit.zsgp.ru/files/gallery.jpg',
        }],
        has_more: false,
        next_before_attachment_id: null,
      };
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Информация о чате Мария Иванова')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Информация о чате Мария Иванова'));
    await waitFor(() => expect(view.getByLabelText('Открыть фото gallery.jpg')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Галерея Видео'));
    await waitFor(() => expect(view.getByLabelText('Открыть видео clip.mp4')).toBeTruthy());
    expect(view.getByLabelText('Загрузить ещё медиа')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Галерея Файлы'));
    await waitFor(() => expect(view.getByText('Нет файлов')).toBeTruthy());
  });

  it('sends typing over the existing socket when the composer changes', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'печатаю');
    expect(chatSocket.sendTyping).toHaveBeenCalledWith('conversation-1', true);
  });

  it('records and sends a voice note through the existing files endpoint', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Записать голосовое')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Записать голосовое'));
    await waitFor(() => expect(view.getByLabelText(/Запись голосового сообщения/)).toBeTruthy());
    expect(view.getByTestId('chat-voice-recording-waveform', { includeHiddenElements: true })).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Отправить голосовое'));

    await waitFor(() => expect(mockedChatApi.sendFileMessage).toHaveBeenCalledWith(
      'conversation-1',
      expect.any(FormData),
      expect.objectContaining({ onProgress: expect.any(Function) }),
    ));
  });

  it('renders a Telegram-like voice waveform in the thread', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-voice',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: '',
        created_at: '2026-08-23T08:00:00Z',
        attachments: [{
          id: 'attachment-voice',
          kind: 'audio',
          file_name: 'voice_1.m4a',
          mime_type: 'audio/mp4',
          duration_seconds: 12,
        }],
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Воспроизвести голосовое сообщение 0:12')).toBeTruthy());
    expect(view.getByLabelText('Прогресс воспроизведения')).toBeTruthy();
    expect(view.getAllByTestId('chat-voice-bar', { includeHiddenElements: true }).length).toBe(32);
  });

  it('only edits appearance after loading the saved preferences', async () => {
    const store = require('expo-secure-store') as typeof import('expo-secure-store');
    let finish!: (value: string) => void;
    const read = store.getItemAsync;
    const original = jest.mocked(read).getMockImplementation()!;
    jest.mocked(read).mockImplementation((key, options) => key === 'chat.look.v1.1'
      ? new Promise<string>(resolve => { finish = resolve; }) : original(key, options));
    try {
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await fireEvent.press(await view.findByLabelText('Настройки диалога'));
      expect(view.queryByLabelText('Применить оформление')).toBeNull();
      await act(async () => finish(JSON.stringify({ quickReaction: '🔥', fontSize: 20 })));
      expect((await view.findByLabelText('Размер текста 20')).props.accessibilityState.selected).toBe(true);
      expect(view.getByLabelText('Быстрая реакция 🔥').props.accessibilityState.selected).toBe(true);
    } finally { jest.mocked(read).mockImplementation(original); }
  });

  it('changes the double-tap reaction and type size from the chat header', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    await fireEvent.press(view.getByLabelText('Настройки диалога'));
    await fireEvent.press(view.getByLabelText('Быстрая реакция 🔥'));
    await fireEvent.press(view.getByLabelText('Размер текста 18'));
    await fireEvent.press(view.getByLabelText('Фон Море'));
    await fireEvent.press(view.getByLabelText('Применить оформление'));
    await waitFor(() => expect(view.queryAllByLabelText('Применить оформление').length).toBe(0));
    expect(StyleSheet.flatten(view.getByLabelText('Текст сообщения').props.style).fontSize).toBe(18);
    const tap = { nativeEvent: { pageX: 75, pageY: 115 } };
    await fireEvent.press(view.getByText('Первое сообщение'), tap);
    await fireEvent.press(view.getByLabelText('Закрыть действия с сообщением'), tap);
    expect(mockedChatApi.toggleReaction).toHaveBeenCalledWith('conversation-1', 'message-1', '🔥');
  });

  it('shows the HTTP acknowledgement of a quiet message even without a socket event', async () => {
    const real = jest.requireActual<typeof deliveryOptions>('../../api/chatDeliveryOptions');
    const api = require('../../api/client').default as typeof import('../../api/client').default;
    const post = jest.spyOn(api, 'post').mockResolvedValueOnce({ data: {
      id: 'quiet-id', conversation_id: 'conversation-1', conversation_seq: 12, kind: 'text',
      body: 'Текст без сокета', sender: { id: 1, username: 'mobile-user' },
      created_at: new Date().toISOString(), is_own: true, attachments: [], reactions: [],
    } });
    try {
      jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: false, safeSchedule: false, quiet: true });
      jest.mocked(deliveryOptions.sendQuietText).mockImplementationOnce(real.sendQuietText);
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await view.findByText('Первое сообщение');
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Текст без сокета');
      await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
      await fireEvent.press(await view.findByLabelText('Отправить без push-уведомления'));
      await waitFor(() => expect(view.getByLabelText('Текст сообщения').props.value).toBe(''));
      expect(post.mock.calls[0][0]).toBe('/chat/conversations/conversation-1/messages/silent');
      expect(view.queryAllByText('Текст без сокета')).toHaveLength(1);
    } finally { post.mockRestore(); }
  });

  it('allows queue inspection but does not offer unsafe scheduling on older servers', async () => {
    const real = jest.requireActual<typeof deliveryOptions>('../../api/chatDeliveryOptions');
    const api = require('../../api/client').default as typeof import('../../api/client').default;
    const get = jest.spyOn(api, 'get').mockResolvedValue({ data: { scheduled_messages_enabled: true } });
    try {
      jest.mocked(deliveryOptions.deliveryCapabilities).mockImplementation(real.deliveryCapabilities);
      jest.mocked(deliveryOptions.scheduledTexts).mockResolvedValueOnce([]);
      const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Отчёт позже');
      await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
      await view.findByLabelText('Отложенные сообщения');
      expect(view.queryAllByLabelText('Запланировать отправку')).toHaveLength(0);
      await fireEvent.press(view.getByLabelText('Отложенные сообщения'));
      await view.findByText('Нет отложенных сообщений');
      expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
    } finally { get.mockRestore(); }
  });

  it('retries the same schedule key and timestamp after losing the response and reopening the chat', async () => {
    const real = jest.requireActual<typeof deliveryOptions>('../../api/chatDeliveryOptions');
    const api = require('../../api/client').default as typeof import('../../api/client').default;
    const put = jest.spyOn(api, 'put').mockRejectedValueOnce(new Error('timeout'))
      .mockImplementationOnce(async (_url, data) => ({ data: {
        ...data as object, id: 'later', conversation_id: 'conversation-1', status: 'scheduled',
      } }) as never);
    const post = jest.spyOn(api, 'post').mockRejectedValue(new Error('unsafe POST'));
    try {
      jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: true, safeSchedule: true, quiet: false });
      jest.mocked(deliveryOptions.scheduleText).mockImplementation(real.scheduleText);
      jest.mocked(deliveryOptions.scheduledTexts).mockResolvedValue([]);
      let view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Напомнить завтра');
      await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
      await fireEvent.press(await view.findByLabelText('Через 15 мин'));
      await fireEvent.press(view.getByLabelText('Запланировать отправку'));
      await view.findByText(/Нет подтверждения/);
      await view.unmount();
      view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
      await view.findByDisplayValue('Напомнить завтра');
      await fireEvent.press(view.getByLabelText('Отправить сообщение'));
      await fireEvent.press(await view.findByText('Отмена'));
      await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
      await fireEvent.press(await view.findByLabelText('Повторить запрос'));
      await waitFor(() => expect(view.getByLabelText('Текст сообщения').props.value).toBe(''));
      expect(put).toHaveBeenCalledTimes(2);
      expect(put.mock.calls[0][0]).toMatch(/^\/chat\/conversations\/conversation-1\/scheduled\/mobile-.+/);
      expect(put.mock.calls[1]).toEqual(put.mock.calls[0]);
      expect(post).not.toHaveBeenCalled();
      expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
    } finally { post.mockRestore(); put.mockRestore(); }
  });

  it('waits for durable delivery id storage even if the autosave timer fires behind another write', async () => {
    const storage = require('../../chat/nativeChatStorageQueue') as typeof import('../../chat/nativeChatStorageQueue');
    const secure = require('expo-secure-store') as typeof import('expo-secure-store');
    const write = jest.mocked(secure.setItemAsync);
    const original = write.getMockImplementation()!;
    jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: true, safeSchedule: true, quiet: false });
    const request = jest.mocked(deliveryOptions.scheduleText).mockResolvedValue({ status: 'scheduled', when: new Date() });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    let unblock!: () => void;
    const blocked = storage.enqueueNativeChatStorage(() => new Promise<void>(resolve => { unblock = resolve; }));
    try {
      write.mockImplementation(async (key, value, options) => {
        if (key === storage.CHAT_DRAFT_STORAGE_KEY && value.includes('"unconfirmed"')) throw new Error('disk full');
        return original(key, value, options);
      });
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Не терять ключ');
      await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
      await fireEvent.press(await view.findByLabelText('Запланировать отправку'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 430)); });
      expect(request).not.toHaveBeenCalled();
      await act(async () => { unblock(); await blocked; await storage.waitForNativeChatStorage(); });
      await view.findByText(/Не удалось сохранить черновик/);
      expect(request).not.toHaveBeenCalled();
      await fireEvent.press(view.getByLabelText('Закрыть параметры'));
      expect(view.getByLabelText('Текст сообщения').props.value).toBe('Не терять ключ');
    } finally { unblock(); await blocked; write.mockImplementation(original); }
  });

  it('allows a new time after the server rejects an expired unconfirmed schedule', async () => {
    jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: true, safeSchedule: true, quiet: false });
    const request = jest.mocked(deliveryOptions.scheduleText)
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce({ response: { status: 422, data: { detail: 'Время отправки должно быть в будущем' } } })
      .mockResolvedValueOnce({ status: 'scheduled', when: new Date() });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Отправить позже');
    await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
    await fireEvent.press(await view.findByLabelText('Запланировать отправку'));
    await fireEvent.press(await view.findByLabelText('Повторить запрос'));
    await fireEvent.press(await view.findByLabelText('Через 15 мин'));
    await fireEvent.press(view.getByLabelText('Запланировать отправку'));
    expect(request.mock.calls[2][1]).toBe('Отправить позже');
    expect(request.mock.calls[2][3]).not.toBe(request.mock.calls[0][3]);
  });

  it('does not silently recreate or clear a schedule changed on another device', async () => {
    jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: true, safeSchedule: true, quiet: true });
    const request = jest.mocked(deliveryOptions.scheduleText)
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce({ response: { status: 409 } });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Перенесено в вебе');
    await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
    await fireEvent.press(await view.findByLabelText('Запланировать отправку'));
    await view.findByText(/Нет подтверждения/);
    await fireEvent.press(view.getByLabelText('Повторить запрос'));
    await view.findByText(/изменилось на сервере/);
    expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
    expect(view.queryByLabelText('Запланировать отправку')).toBeNull();
    expect(view.queryByLabelText('Отправить без push-уведомления')).toBeNull();
    await fireEvent.press(view.getByLabelText('Закрыть параметры'));
    expect(view.getByLabelText('Текст сообщения').props.value).toBe('Перенесено в вебе');
    expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
  });

  it('keeps quiet delivery and its request key across a restart without switching to scheduled delivery', async () => {
    jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: true, safeSchedule: true, quiet: true });
    const request = jest.mocked(deliveryOptions.sendQuietText)
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ id: 'm2', conversation_id: 'conversation-1', sender_user_id: 1, body_text: 'Мой ответ', is_own: true });
    let view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Мой ответ');
    await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
    await fireEvent.press(await view.findByLabelText('Отправить без push-уведомления'));
    await view.findByText('timeout');
    await view.unmount();
    view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByDisplayValue('Мой ответ');
    await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
    await view.findByLabelText('Отправить без push-уведомления');
    expect(view.queryByLabelText('Запланировать отправку')).toBeNull();
    await fireEvent.press(view.getByLabelText('Отправить без push-уведомления'));
    await waitFor(() => expect(view.getByLabelText('Текст сообщения').props.value).toBe(''));
    expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
    expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
  });

  it.each(['quiet', 'schedule'])('keeps the %s attempt through whitespace edits, a restart and an ordinary tap', async kind => {
    jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: true, safeSchedule: true, quiet: true });
    const quiet = jest.mocked(deliveryOptions.sendQuietText).mockRejectedValue(new Error('timeout'));
    const schedule = jest.mocked(deliveryOptions.scheduleText).mockRejectedValue(new Error('timeout'));
    const action = kind === 'quiet' ? 'Отправить без push-уведомления' : 'Запланировать отправку';
    let view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    const body = 'Не отправлять дважды';
    await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), body);
    await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
    await fireEvent.press(await view.findByLabelText(action));
    await view.findByText(kind === 'quiet' ? 'timeout' : /Нет подтверждения/);
    await fireEvent.press(view.getByLabelText('Закрыть параметры'));
    const edited = '  ' + body + ' \n';
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), edited);
    await view.unmount();
    view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByDisplayValue(edited);
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), body + ' ');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    expect(view.queryAllByText('Отправить ещё раз?')).toHaveLength(1);
    await fireEvent.press(view.getByText('Отмена'));
    expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
    await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
    await fireEvent.press(await view.findByLabelText(kind === 'quiet' ? action : 'Повторить запрос'));
    const calls = kind === 'quiet' ? quiet.mock.calls : schedule.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });

  it.each(['cancel', 'save reply'])('restores a timed-out attempt after reopening an edit (%s)', async action => {
    jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: true, safeSchedule: true, quiet: true });
    const request = jest.mocked(deliveryOptions.sendQuietText).mockRejectedValue(new Error('timeout'));
    const own = { id: 'my-post', conversation_id: 'conversation-1', sender_user_id: 1, body_text: 'Моя запись', is_own: true };
    mockedChatApi.getMessagesPage.mockResolvedValue({
      items: [{ id: 'source', conversation_id: 'conversation-1', sender_user_id: 2, body_text: 'Вопрос' }, own],
      has_more: false, has_older: false, has_newer: false, cursor_invalid: false,
      older_cursor_message_id: null, newer_cursor_message_id: null, viewer_last_read_message_id: null, viewer_last_read_at: null,
    });
    mockedChatApi.editMessage.mockResolvedValue({ ...own, body_text: 'Обновлённая запись' });
    let view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Вопрос');
    if (action === 'save reply') {
      await fireEvent.press(view.getByText('Вопрос'));
      await fireEvent.press(await view.findByLabelText('Ответить'));
    }
    const quiet = async () => {
      await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
      await fireEvent.press(await view.findByLabelText('Отправить без push-уведомления'));
      await view.findByText('timeout');
      await fireEvent.press(view.getByLabelText('Закрыть параметры'));
    };
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Тихий ответ');
    await quiet();
    await openMessageActions(view, 'Моя запись', 'Изменить');
    await fireEvent.press(view.getByLabelText('Изменить'));
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Обновлённая запись');
    await view.unmount();
    view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByDisplayValue('Обновлённая запись');
    await fireEvent.press(view.getByLabelText(action === 'cancel' ? 'Отменить редактирование' : 'Сохранить изменения'));
    await view.findByDisplayValue('Тихий ответ');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    expect(view.queryAllByText('Отправить ещё раз?')).toHaveLength(1);
    await fireEvent.press(view.getByText('Отмена'));
    await quiet();
    expect(request.mock.calls[0][3]).toBe(action === 'cancel' ? undefined : 'source');
    expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
    expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
  });

  it.each(['body', 'reply'])('assigns a new quiet request id after changing the %s', async change => {
    jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: true, safeSchedule: true, quiet: true });
    const request = jest.mocked(deliveryOptions.sendQuietText).mockRejectedValue(new Error('timeout'));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    const send = async () => {
      await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
      await fireEvent.press(await view.findByLabelText('Отправить без push-уведомления'));
      await view.findByText('timeout');
      await fireEvent.press(view.getByLabelText('Закрыть параметры'));
    };
    await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Один два');
    await send();
    if (change === 'body') {
      await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Один  два');
    } else {
      await fireEvent.press(view.getByText('Первое сообщение'));
      await fireEvent.press(await view.findByLabelText('Ответить'));
    }
    await send();
    expect(request.mock.calls[1][2]).not.toBe(request.mock.calls[0][2]);
    if (change === 'reply') expect(request.mock.calls[1][3]).toBe('message-1');
  });

  it('keeps the text if silent delivery fails and never falls back to a normal notification', async () => {
    jest.mocked(deliveryOptions.deliveryCapabilities).mockResolvedValue({ scheduled: false, safeSchedule: false, quiet: true });
    jest.mocked(deliveryOptions.sendQuietText).mockRejectedValue(new Error('offline'));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Без уведомления');
    await fireEvent(view.getByLabelText('Отправить сообщение'), 'longPress');
    await fireEvent.press(await view.findByLabelText('Отправить без push-уведомления'));
    expect(deliveryOptions.sendQuietText).toHaveBeenCalledTimes(1);
    expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Закрыть параметры'));
    expect(view.getByLabelText('Текст сообщения').props.value).toBe('Без уведомления');
  });

  it('opens message actions on the first tap without waiting for a double-tap window', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.press(view.getByText('Первое сообщение'));
    expect(view.getByLabelText('Ответить')).toBeTruthy();
  });

  it('returns through quoted replies in order without loading history again', async () => {
    const base = await mockedChatApi.getMessagesPage('conversation-1');
    const rows = ['Начало', 'Середина', 'Последний ответ'].map((body_text, i, texts) => ({
      ...base.items[0], id: 'm' + i, body_text, created_at: '2026-08-23T08:0' + i + ':00Z',
      reply_preview: i ? { id: 'm' + (i - 1), sender_name: 'Мария', body: texts[i - 1] } : undefined,
    }));
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({ ...base, items: rows.reverse() });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    const back = 'Вернуться к исходному сообщению';
    const pressQuote = async (label: string) => {
      await fireEvent.press(await view.findByLabelText('Перейти к исходному сообщению: ' + label), { stopPropagation: jest.fn() });
    };
    await pressQuote('Середина');
    expect(await view.findByLabelText(/Результат поиска.*Середина/)).toBeTruthy();
    await pressQuote('Начало');
    expect(await view.findByLabelText(/Результат поиска.*Начало/)).toBeTruthy();
    await fireEvent.press(view.getByLabelText(back));
    expect(await view.findByLabelText(/Результат поиска.*Середина/)).toBeTruthy();
    await fireEvent.press(view.getByLabelText(back));
    expect(await view.findByLabelText(/Результат поиска.*Последний ответ/)).toBeTruthy();
    expect(view.queryByLabelText(back)).toBeNull();
    expect(mockedChatApi.getThreadBootstrap).toHaveBeenCalledTimes(1);
  });

  it('accepts a second tap on the same spot through the already open overlay', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    const tap = { nativeEvent: { pageX: 75, pageY: 115 } };
    await fireEvent.press(await view.findByText('Первое сообщение'), tap);
    expect(view.getByLabelText('Ответить')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Закрыть действия с сообщением'), tap);
    expect(mockedChatApi.toggleReaction).toHaveBeenCalledWith('conversation-1', 'message-1', '👍');
    expect(mockedChatApi.toggleReaction).toHaveBeenCalledTimes(1);
    expect(view.queryByLabelText('Ответить')).toBeNull();
  });

  it('only closes the menu when the next tap is on free space', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(await view.findByText('Первое сообщение'), { nativeEvent: { pageX: 75, pageY: 115 } });
    await fireEvent.press(view.getByLabelText('Закрыть действия с сообщением'), { nativeEvent: { pageX: 330, pageY: 115 } });
    expect(view.queryByLabelText('Ответить')).toBeNull();
    expect(mockedChatApi.toggleReaction).not.toHaveBeenCalled();
  });

  it('removes the spotlight when a layout change shifts a different row under the tap', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    const first = await view.findByText('Первое сообщение');
    const frames = require('../../chat/chatPhotoOrigin') as typeof import('../../chat/chatPhotoOrigin');
    const frame = jest.spyOn(frames, 'readChatFrame').mockReturnValue({ x: 16, y: 120, width: 220, height: 56 });
    try {
      await fireEvent.press(first, { nativeEvent: { pageX: 75, pageY: 145 } });
      expect(view.getByTestId('chat-message-spotlight')).toBeTruthy();
      frame.mockReturnValue({ x: 16, y: 218, width: 220, height: 56 });
      // The list remains mounted but is hidden from TalkBack behind the menu.
      await fireEvent(view.getByTestId('native-chat-message-list', { includeHiddenElements: true }), 'layout', {
        nativeEvent: { layout: { width: 360, height: 500 } },
      });
      expect(view.queryByTestId('chat-message-spotlight')).toBeNull();
      expect(view.getByLabelText('Ответить')).toBeTruthy();
      expect(view.getByText('Первое сообщение')).toBeTruthy();
      expect(view.queryByText('Второе сообщение')).toBeNull();
    } finally { frame.mockRestore(); }
  });

  it.each([true, false])('opens the menu again after an outside dismissal, with tap coordinates = %s', async withPoint => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    const first = await view.findByText('Первое сообщение');
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const tap = { nativeEvent: withPoint ? { pageX: 75, pageY: 115 } : {} };
      await fireEvent.press(first, tap);
      await fireEvent.press(view.getByLabelText('Закрыть действия с сообщением'), { nativeEvent: { pageX: 290, pageY: 350 } });
      await fireEvent.press(first, tap);
      expect(mockedChatApi.toggleReaction).not.toHaveBeenCalled();
      expect(view.getByLabelText('Ответить')).toBeTruthy();
    } finally { now.mockRestore(); }
  });

  it('starts a new gesture when the last selection is cleared by tapping the message', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    const first = await view.findByText('Первое сообщение');
    const tap = { nativeEvent: { pageX: 75, pageY: 115 } };
    await fireEvent.press(first, tap);
    await fireEvent.press(view.getByLabelText('Выбрать'));
    expect(view.getByLabelText('Готово')).toBeTruthy();
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      await fireEvent.press(first, tap);
      expect(view.queryByLabelText('Готово')).toBeNull();
      await fireEvent.press(first, tap);
      expect(mockedChatApi.toggleReaction).not.toHaveBeenCalled();
      expect(view.getByLabelText('Ответить')).toBeTruthy();
    } finally { now.mockRestore(); }
  });

  it('keeps the tapped message when sync supplies an explicit false deletion flag', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(await view.findByText('Второе сообщение'), { nativeEvent: { pageX: 85, pageY: 235 } });
    await act(async () => { emitSocket('chat.message.updated', { payload: { message: {
      id: 'message-peer-2', conversation_id: 'conversation-1', sender_user_id: 2,
      is_deleted: false, body_text: 'Второе сообщение', created_at: '2026-08-23T07:50:00Z',
    } } }); });
    await fireEvent.press(view.getByLabelText('Ответить'));
    await fireEvent.changeText(view.getByLabelText('Текст сообщения'), 'Ответ на второе');
    await fireEvent.press(view.getByLabelText('Отправить сообщение'));
    await waitFor(() => expect(mockedChatApi.sendTextMessage).toHaveBeenCalledWith(
      'conversation-1', 'Ответ на второе', expect.objectContaining({ replyToMessageId: 'message-peer-2' }),
    ));
  });

  it('adds a quick reaction on double tap', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    const bubble = view.getByLabelText(/Сообщение от Мария Иванова\. Первое сообщение/);
    await fireEvent.press(bubble);
    await fireEvent.press(bubble);

    await waitFor(() => expect(mockedChatApi.toggleReaction).toHaveBeenCalledWith(
      'conversation-1',
      'message-1',
      '👍',
    ));
  });

  it('ignores a repeated quick reaction while the same toggle is in flight', async () => {
    let finish!: (reactions: Awaited<ReturnType<typeof chatApi.toggleReaction>>) => void;
    mockedChatApi.toggleReaction.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    const bubble = view.getByLabelText(/Сообщение от Мария Иванова\. Первое сообщение/);

    await fireEvent.press(bubble);
    await fireEvent.press(bubble);
    await waitFor(() => expect(mockedChatApi.toggleReaction).toHaveBeenCalledTimes(1));

    // The first request is still pending: the same message/emoji toggle must
    // not fire a second request that could settle out of order.
    await fireEvent.press(bubble);
    await fireEvent.press(bubble);
    await act(async () => { await Promise.resolve(); });
    expect(mockedChatApi.toggleReaction).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish([{ emoji: '👍', count: 1, user_ids: [1], reacted_by_me: true }]);
    });
    await fireEvent.press(bubble);
    await fireEvent.press(bubble);
    await waitFor(() => expect(mockedChatApi.toggleReaction).toHaveBeenCalledTimes(2));
  });

  it('shows a sender avatar next to incoming bubbles in a group', async () => {
    mockedChatApi.getConversation.mockResolvedValue({
      id: 'conversation-1',
      kind: 'group',
      title: 'Отдел IT',
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());

    // The avatar is decorative: the bubble label already names the sender.
    expect(view.getAllByText('МИ', { includeHiddenElements: true }).length).toBeGreaterThan(0);
  });

  it('keeps sender avatars out of direct conversations', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());

    // Only the header avatar for the peer, never one per bubble.
    expect(view.getAllByText('МИ', { includeHiddenElements: true })).toHaveLength(1);
  });

  it('keeps inbox search global and does not hide results by the active folder', async () => {
    mockedChatApi.getConversationPage.mockImplementation(async (options = {}) => {
      if (options.query) {
        return {
          items: [{
            id: 'conversation-group',
            kind: 'group',
            title: 'Складская беседа',
            last_message_preview: 'коробки',
          }],
          has_more: false,
          next_cursor: null,
        };
      }
      return {
        items: [{
          id: 'conversation-1',
          kind: 'direct',
          title: 'Мария Иванова',
          last_message_preview: 'Привет',
        }],
        has_more: false,
        next_cursor: null,
      };
    });
    const view = await render(<NativeChatInboxScreen />);
    await waitFor(() => expect(view.getByText('Мария Иванова')).toBeTruthy());
    await fireEvent.press(view.getByLabelText(/Папка Личные/));
    await fireEvent.press(view.getByLabelText('Открыть поиск чатов'));
    await fireEvent.changeText(view.getByLabelText('Поиск чатов'), 'склад');

    await waitFor(() => expect(view.getByText('Складская беседа')).toBeTruthy());
  });

  it('keeps the emoji panel open so several emoji can be inserted in a row', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Открыть эмодзи')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть эмодзи'));
    await fireEvent.press(view.getByLabelText('Вставить 😀'));
    await fireEvent.press(view.getByLabelText('Вставить 😁'));

    expect(view.getByLabelText('Вставить 😀')).toBeTruthy();
    expect(view.getByLabelText('Текст сообщения').props.value).toContain('😀😁');
    expect(view.queryByLabelText('GIF')).toBeNull();
  });

  it('searches the native emoji catalog and opens stickers from the same sheet', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Открыть эмодзи')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть эмодзи'));
    await fireEvent.changeText(view.getByLabelText('Поиск эмодзи'), 'еда');
    expect(view.getByText('🍕 Еда')).toBeTruthy();
    expect(view.queryByText('😀 Смайлы')).toBeNull();
    await fireEvent.press(view.getByLabelText('Стикеры'));
    await waitFor(() => expect(mockedChatApi.getStickerPacks).toHaveBeenCalled());
    expect(view.getByText('Офис')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Эмодзи'));
    await waitFor(() => expect(view.queryByText('Офис')).toBeNull());
    expect(view.getByLabelText('Поиск эмодзи')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Стикеры'));
    await fireEvent.press(view.getByLabelText('Закрыть панель эмодзи и стикеров'));
    await waitFor(() => expect(view.queryByText('Офис')).toBeNull());
  });

  it('keeps the sticker panel open (Telegram) while the selected sticker is queued for delivery', async () => {
    let completeSend: ((value: Awaited<ReturnType<typeof chatApi.sendSticker>>) => void) | undefined;
    mockedChatApi.sendSticker.mockImplementationOnce(() => new Promise((resolve) => {
      completeSend = resolve;
    }));
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Открыть эмодзи')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть эмодзи'));
    await fireEvent.press(view.getByLabelText('Стикеры'));
    await waitFor(() => expect(view.getByLabelText('Отправить стикер 📎')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Отправить стикер 📎'));

    // M3: the optimistic bubble appears and the panel stays for the next sticker;
    // the durable outbox calls the sticker API with the client_message_id key.
    expect(view.getByText('Офис')).toBeTruthy();
    await waitFor(() => expect(mockedChatApi.sendSticker).toHaveBeenCalledWith(
      'conversation-1',
      'sticker-1',
      expect.objectContaining({ clientMessageId: expect.any(String) }),
    ));

    await act(async () => {
      completeSend?.({
        id: 'sent-sticker',
        conversation_id: 'conversation-1',
        sender_user_id: 1,
        body_text: '',
        created_at: '2026-08-23T08:00:00Z',
        attachments: [],
      });
      await Promise.resolve();
    });
  });

  it.each(['sticker', 'task'])('ignores a late %s acknowledgement after changing conversation', async (kind) => {
    let finish!: (message: Awaited<ReturnType<typeof chatApi.sendSticker>>) => void;
    const pending = new Promise<Awaited<ReturnType<typeof chatApi.sendSticker>>>((resolve) => { finish = resolve; });
    if (kind === 'sticker') mockedChatApi.sendSticker.mockReturnValueOnce(pending);
    else mockedChatApi.shareTask.mockReturnValueOnce(pending);
    mockedChatApi.getShareableTasks.mockResolvedValue([{ id: 'task-1', title: 'Test task' }]);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    if (kind === 'sticker') {
      await fireEvent.press(view.getByLabelText('Открыть эмодзи'));
      await fireEvent.press(view.getByLabelText('Стикеры'));
      await fireEvent.press(await view.findByLabelText('Отправить стикер 📎'));
    } else {
      await fireEvent.press(view.getByLabelText('Добавить вложение'));
      await fireEvent.press(view.getByLabelText('Задача'));
      await fireEvent.press(await view.findByLabelText('Выбрать задачу Test task'));
      await fireEvent.press(view.getByLabelText('Подтвердить отправку задачи'));
    }
    // The durable runner owns the request even after the thread unmounts.
    await waitFor(() => expect(
      kind === 'sticker' ? mockedChatApi.sendSticker : mockedChatApi.shareTask,
    ).toHaveBeenCalled());
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-2" />);
    await act(async () => { finish({
      id: 'stale-special-send', conversation_id: 'conversation-1', sender_user_id: 1,
      body_text: 'Stale special send', created_at: '2026-08-23T08:00:00Z',
    }); });
    expect(view.queryByText('Stale special send')).toBeNull();
  });

  it('opens the linked task only when the reader has task access', async () => {
    mockedChatApi.getConversation.mockResolvedValue({ id: 'conversation-1', kind: 'task', task_id: 'task-17', title: 'Проверка' });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await view.findByText('Первое сообщение');
    expect(view.queryByLabelText('Открыть карточку задачи')).toBeNull();
    mockTaskReadAllowed = true;
    await view.rerender(<NativeChatThreadScreen conversationId="conversation-1" />);
    await fireEvent.press(await view.findByLabelText('Открыть карточку задачи'));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/tasks/[taskId]', params: { taskId: 'task-17' } });
  });

  it('queues a task share with an optimistic bubble and a client message id', async () => {
    mockedChatApi.getShareableTasks.mockResolvedValue([{ id: 'task-1', title: 'Test task' }]);
    mockedChatApi.shareTask.mockResolvedValue({
      id: 'message-task-shared',
      conversation_id: 'conversation-1',
      sender_user_id: 1,
      kind: 'task_share',
      body_text: 'Test task',
      is_own: true,
      task_preview: { id: 'task-1', title: 'Test task' },
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByText('Первое сообщение')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Задача'));
    await fireEvent.press(await view.findByLabelText('Выбрать задачу Test task'));
    expect(view.getByText(/Получатель:/)).toBeTruthy();
    await fireEvent.press(view.getByText('Вернуться к выбору'));
    expect(mockedChatApi.shareTask).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('Выбрать задачу Test task'));
    await fireEvent.press(view.getByLabelText('Подтвердить отправку задачи'));

    // M3: the durable outbox calls the API with the idempotency key; once the
    // ACK lands the optimistic bubble reconciles into the confirmed row.
    await waitFor(() => expect(mockedChatApi.shareTask).toHaveBeenCalledWith(
      'conversation-1',
      'task-1',
      expect.objectContaining({ clientMessageId: expect.any(String) }),
    ));
    await waitFor(() => expect(view.queryByLabelText('Подтвердить отправку задачи')).toBeNull());
    // The task bubble shows the card title plus the echoed body — assert the
    // own-message row itself rather than a raw text count.
    await waitFor(() => expect(
      view.getByLabelText(/Ваше сообщение.*Test task/),
    ).toBeTruthy());
  });

  it('renders a sticker image instead of the attachment file name', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-sticker',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: '',
        created_at: '2026-08-23T08:00:00Z',
        attachments: [{
          id: 'sticker-1',
          kind: 'file',
          media_kind: 'sticker',
          file_name: 'sticker-office.tgs',
          mime_type: 'application/x-tgsticker',
          preview_url: '/api/v1/chat/stickers/sticker-1/preview',
        }],
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Стикер sticker-office.tgs')).toBeTruthy());
    expect(view.queryByText('📎 sticker-office.tgs')).toBeNull();
  });

  it('opens a group participant profile from the conversation info sheet', async () => {
    mockedChatApi.getConversation.mockResolvedValue({
      id: 'conversation-1',
      kind: 'group',
      title: 'Отдел IT',
      viewer_member_role: 'member',
      members: [{
        member_role: 'owner',
        user: {
          id: 2,
          username: 'maria',
          full_name: 'Мария Иванова',
          job_title: 'Инженер',
          department: 'ИТ',
          city: 'Москва',
          corporate_email: 'maria@example.com',
          corporate_phone: '+7 000',
          presence: { status: 'online', is_online: true },
        },
      }],
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Информация о чате Отдел IT')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Информация о чате Отдел IT'));
    await waitFor(() => expect(view.getByLabelText('Открыть карточку Мария Иванова')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Открыть карточку Мария Иванова'));
    expect(view.getByText('maria@example.com')).toBeTruthy();
    expect(view.getByText('+7 000')).toBeTruthy();
    expect(view.getByText('Москва')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Закрыть профиль'));
    await waitFor(() => expect(view.queryByText('maria@example.com')).toBeNull());
  });

  it('shows a link preview card for a message with a URL', async () => {
    mockedChatApi.getLinkPreview.mockResolvedValue({
      url: 'https://example.com/docs',
      title: 'Документация',
      description: 'Раздел Chat',
      site_name: 'HUB-IT',
    });
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-link',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: 'Смотри https://example.com/docs',
        created_at: '2026-08-23T08:00:00Z',
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(mockedChatApi.getLinkPreview).toHaveBeenCalledWith('https://example.com/docs'));
    await waitFor(() => expect(view.getByLabelText('Открыть ссылку Документация')).toBeTruthy());
  });

  it('imports a Telegram sticker pack through the existing Chat API', async () => {
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Добавить вложение')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Стикер'));
    await waitFor(() => expect(view.getByLabelText('Ссылка на набор стикеров')).toBeTruthy());
    await fireEvent.changeText(view.getByLabelText('Ссылка на набор стикеров'), 'https://t.me/addstickers/cats');
    await fireEvent.press(view.getByLabelText('Добавить набор'));
    await waitFor(() => expect(mockedChatApi.importStickerPack).toHaveBeenCalledWith(
      'https://t.me/addstickers/cats',
    ));
  });

  it('opens the photo editor with draw, text and blur tools', async () => {
    jest.spyOn(Image, 'getSize').mockImplementation((_uri, success) => {
      success?.(1200, 800);
    });
    jest.spyOn(nativeFilePicker, 'pickNativeAttachments').mockResolvedValue([{
      uri: 'file:///cache/photo.jpg',
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: 1024,
      source: 'gallery',
    }]);
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Добавить вложение')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Добавить вложение'));
    await fireEvent.press(view.getByLabelText('Галерея'));
    await waitFor(() => expect(view.getByLabelText('Рисовать')).toBeTruthy());
    expect(view.getByLabelText('Добавить текст')).toBeTruthy();
    expect(view.getByLabelText('Размыть')).toBeTruthy();
    expect(view.getByLabelText('Кадрировать')).toBeTruthy();
  });

  it('plays a video inside the media viewer instead of a placeholder', async () => {
    mockedChatApi.getMessagesPage.mockResolvedValueOnce({
      items: [{
        id: 'message-video',
        conversation_id: 'conversation-1',
        sender_user_id: 2,
        sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
        body_text: '',
        created_at: '2026-08-23T08:00:00Z',
        attachments: [{
          id: 'attachment-video',
          kind: 'video',
          file_name: 'clip.mp4',
          mime_type: 'video/mp4',
          variant_urls: { poster: '/api/v1/chat/messages/message-video/attachments/attachment-video/file?inline=1&variant=poster' },
          original_url: '/api/v1/chat/messages/message-video/attachments/attachment-video/file?inline=1',
          download_url: '/api/v1/chat/messages/message-video/attachments/attachment-video/file',
        }],
      }],
      has_more: false,
      has_older: false,
      has_newer: false,
      cursor_invalid: false,
      older_cursor_message_id: null,
      newer_cursor_message_id: null,
      viewer_last_read_message_id: null,
      viewer_last_read_at: null,
    });
    const view = await render(<NativeChatThreadScreen conversationId="conversation-1" />);
    await waitFor(() => expect(view.getByLabelText('Воспроизвести видео clip.mp4')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Воспроизвести видео clip.mp4'));
    expect(view.getByLabelText('Воспроизвести видео')).toBeTruthy();
    expect(view.getByTestId('chat-media-modal')).toBeTruthy();
  });

  it('never enables sending in a linked conversation of another bot, including during lookup', async () => {
    let resolveThread!: (conversation: Awaited<ReturnType<typeof chatApi.getConversation>>) => void;
    let resolveBots!: (bots: Awaited<ReturnType<typeof chatApi.getAiBots>>) => void;
    mockedChatApi.getConversation.mockReturnValueOnce(new Promise((resolve) => { resolveThread = resolve; }));
    mockedChatApi.getAiBots.mockReturnValueOnce(new Promise((resolve) => { resolveBots = resolve; }));
    const view = await render(<NativeChatThreadScreen conversationId="ai-old" messageId="message-search" />);
    expect(await view.findByText('Найденное сообщение')).toBeTruthy();
    expect(view.queryByLabelText('Текст сообщения')).toBeNull();
    await act(async () => resolveThread({ id: 'ai-old', kind: 'ai', title: 'HUB Ассистент' }));
    expect(view.queryByLabelText('Текст сообщения')).toBeNull();
    await act(async () => resolveBots([
      { id: 'other', name: 'HUB Ассистент', slug: 'other', conversation_ids: ['ai-old'] },
      { id: 'bot-2', name: 'HUB', slug: 'corp-assistant', conversation_id: 'ai-bot' },
    ]));
    expect(await view.findByText('Этот диалог доступен только для просмотра.')).toBeTruthy();
    expect(view.queryByLabelText('Текст сообщения')).toBeNull();
    expect(mockedChatApi.openAiBot).not.toHaveBeenCalled();
  });

  it('blocks a revoked agent composer and preserves its draft when access returns', async () => {
    mockedChatApi.getConversation.mockResolvedValue({ id: 'ai-today', kind: 'ai', title: 'HUB Ассистент' });
    mockedChatApi.getAiBots.mockResolvedValue([{ id: 'bot-2', name: 'HUB', slug: 'corp-assistant', conversation_id: 'ai-today' }]);
    const view = await render(<NativeChatThreadScreen conversationId="ai-today" />);
    await fireEvent.changeText(await view.findByLabelText('Текст сообщения'), 'Keep my draft');
    mockedChatApi.getAiConversationAccess.mockResolvedValue({ can_use: false });
    mockOfflineMode = true;
    await view.rerender(<NativeChatThreadScreen conversationId="ai-today" />);
    mockOfflineMode = false;
    await view.rerender(<NativeChatThreadScreen conversationId="ai-today" />);
    await waitFor(() => expect(view.getByText('Доступ к ИИ-агенту не предоставлен или отозван. История доступна, черновик не удалён.')).toBeTruthy());
    expect(view.queryByLabelText('Отправить сообщение')).toBeNull();
    expect(mockedChatApi.sendTextMessage).not.toHaveBeenCalled();
    mockedChatApi.getAiConversationAccess.mockResolvedValue({ can_use: true });
    mockOfflineMode = true;
    await view.rerender(<NativeChatThreadScreen conversationId="ai-today" />);
    mockOfflineMode = false;
    await view.rerender(<NativeChatThreadScreen conversationId="ai-today" />);
    await waitFor(() => expect(view.getByLabelText('Текст сообщения').props.value).toBe('Keep my draft'));
  });

  it('shows OpenCode and AI history actions in the conversation info sheet', async () => {
    mockedChatApi.getConversation.mockResolvedValue({
      id: 'ai-today',
      kind: 'ai',
      title: 'OpenCode',
    });
    mockedChatApi.getAiBots.mockResolvedValue([{
      id: 'opencode',
      name: 'OpenCode',
      surface: 'sandbox',
      conversation_ids: ['ai-today'],
    }]);
    mockedChatApi.getAiSandboxConversation.mockResolvedValue({
      enabled: true,
      job: { status: 'waiting_permission' },
      pending_permissions: [{ id: 'perm-1', title: 'Запись файла', reason: 'src/app.ts' }],
      files: [],
      diff: [],
    });
    const view = await render(<NativeChatThreadScreen conversationId="ai-today" />);
    await waitFor(() => expect(view.getByLabelText('Информация о чате OpenCode')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('Информация о чате OpenCode'));
    await waitFor(() => expect(view.getByLabelText('Сбросить контекст')).toBeTruthy());
    expect(view.getByLabelText('Удалить чат')).toBeTruthy();
    expect(view.getByLabelText('Переименовать')).toBeTruthy();
    await waitFor(() => expect(view.getByText('OpenCode workspace')).toBeTruthy());
    expect(view.getByLabelText('Разрешить один раз')).toBeTruthy();
    expect(mockedChatApi.getAiSandboxConversation).toHaveBeenCalledWith('ai-today');
  });

  it('restores the peer presence watch when focus returns to a still-mounted thread', async () => {
    const lastWatchedIds = () => (
      jest.mocked(chatSocket.watchPresence).mock.calls.at(-1)?.[0] as number[] | undefined
    );
    mockedChatApi.getConversation.mockImplementation(async (conversationId: string) => ({
      id: conversationId,
      kind: 'direct',
      title: conversationId === 'conversation-1' ? 'Мария Иванова' : 'Пётр Сидоров',
      direct_peer: {
        id: conversationId === 'conversation-1' ? 2 : 5,
        username: 'peer',
        full_name: conversationId === 'conversation-1' ? 'Мария Иванова' : 'Пётр Сидоров',
      },
    }));

    // Stacked navigation: pushing B blurs A but keeps it mounted; popping back
    // unmounts B and focuses A again.
    let setStacked: ((stacked: boolean) => void) | null = null;
    function StackedThreads() {
      const [stacked, setStackedState] = useState(false);
      setStacked = setStackedState;
      return (<>
        <NativeChatThreadScreen conversationId="conversation-1" />
        {stacked ? <NativeChatThreadScreen conversationId="conversation-2" /> : null}
      </>);
    }

    const view = await render(<StackedThreads />);
    await waitFor(() => expect(lastWatchedIds()).toEqual([2]));
    const effectsA = [...mockFocusEffects];

    // B pushes over A: B mounts and takes the global watch, then A's blur
    // cleanups run. A late blur must not wipe the watch B just acquired.
    await act(async () => { setStacked?.(true); });
    await act(async () => { blurFocusEffects(effectsA); });
    await waitFor(() => expect(lastWatchedIds()).toEqual([5]));

    // Popping back: A refocuses during the transition, then B unmounts. A late
    // cleanup from B must not wipe the watch A just restored.
    await act(async () => { restoreFocusEffects(effectsA); });
    await waitFor(() => expect(lastWatchedIds()).toEqual([2]));
    await act(async () => { setStacked?.(false); });
    expect(lastWatchedIds()).toEqual([2]);
    // Let the thread's pending bottom-anchor timer fire while still mounted —
    // it would otherwise race the Jest environment teardown.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    await view.unmount();
  });

  it('clears the peer presence watch when the focused thread has no presence ids', async () => {
    const lastWatchedIds = () => (
      jest.mocked(chatSocket.watchPresence).mock.calls.at(-1)?.[0] as number[] | undefined
    );
    mockedChatApi.getConversation.mockImplementation(async (conversationId: string) => ({
      id: conversationId,
      kind: conversationId === 'conversation-1' ? 'direct' : 'notes',
      title: conversationId === 'conversation-1' ? 'Мария Иванова' : 'Заметки',
      ...(conversationId === 'conversation-1' ? {
        direct_peer: { id: 2, username: 'peer', full_name: 'Мария Иванова' },
      } : {}),
    }));

    let setStacked: ((stacked: boolean) => void) | null = null;
    function StackedThreads() {
      const [stacked, setStackedState] = useState(false);
      setStacked = setStackedState;
      return (<>
        <NativeChatThreadScreen conversationId="conversation-1" />
        {stacked ? <NativeChatThreadScreen conversationId="conversation-2" /> : null}
      </>);
    }

    const view = await render(<StackedThreads />);
    await waitFor(() => expect(lastWatchedIds()).toEqual([2]));

    // The pushed thread has no peer/member ids — the global watch set is still
    // replaced so A's peer does not keep consuming presence updates.
    await act(async () => { setStacked?.(true); });
    await waitFor(() => expect(lastWatchedIds()).toEqual([]));

    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    await view.unmount();
  });
});
