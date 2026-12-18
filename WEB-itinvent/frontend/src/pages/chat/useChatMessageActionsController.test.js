import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, renderHook } from '@testing-library/react';

import useChatMessageActionsController from './useChatMessageActionsController';
import useChatConversationSyncCallbacks from './useChatConversationSyncCallbacks';
import { chatAPI } from '../../api/client';

vi.mock('../../api/client', () => ({ chatAPI: { confirmAiAction: vi.fn(), cancelAiAction: vi.fn() } }));

const menuActionsMock = {
  clearSelectedMessages: vi.fn(),
  closeMessageMenu: vi.fn(),
  handleCopyMessage: vi.fn(),
  handleCopyMessageLink: vi.fn(),
  handleEditFromMessageMenu: vi.fn(),
  handleOpenAttachmentFromMessageMenu: vi.fn(),
  handleOpenReadsFromMessageMenu: vi.fn(),
  handleOpenTaskFromMessageMenu: vi.fn(),
  handleReplyFromMessageMenu: vi.fn(),
  handleReplyMessage: vi.fn(),
  handleReportMessageFromMenu: vi.fn(),
  handleSelectMessageFromMenu: vi.fn(),
  handleTogglePinMessageFromMenu: vi.fn(),
  openMessageMenu: vi.fn(),
  startMessageSelection: vi.fn(),
  toggleMessageSelection: vi.fn(),
};

const selectedActionsMock = {
  copySelectedMessages: vi.fn(),
  deleteSelectedMessages: vi.fn(),
  openForwardSelectedMessages: vi.fn(),
  replyToSelectedMessage: vi.fn(),
};

const forwardMessagesMock = {
  handleForwardMessageFromMenu: vi.fn(),
  handleForwardMessageToConversation: vi.fn(),
};

vi.mock('../../components/chat/useChatMessageMenuActions', () => ({
  default: vi.fn(() => menuActionsMock),
}));

vi.mock('../../components/chat/useChatSelectedMessageActions', () => ({
  default: vi.fn(() => selectedActionsMock),
}));

vi.mock('../../components/chat/useChatForwardMessages', () => ({
  default: vi.fn(() => forwardMessagesMock),
}));

describe('useChatMessageActionsController', () => {
  const baseArgs = {
    activeConversationId: 'c1',
    activeConversationIdRef: { current: 'c1' },
    buildPinnedMessagePayload: vi.fn(),
    conversations: [{ id: 'c2', title: 'Other chat' }],
    focusComposer: vi.fn(),
    loadChatDialogsModule: vi.fn(),
    loadConversations: vi.fn(),
    mergeMessageIntoThread: vi.fn(),
    messages: [],
    notifyApiError: vi.fn(),
    notifyInfo: vi.fn(),
    notifyWarning: vi.fn(),
    openMediaViewer: vi.fn(),
    openMessageReads: vi.fn(),
    openTaskFromChat: vi.fn(),
    openConversation: vi.fn(),
    patchThreadMessage: vi.fn(),
    persistPinnedMessage: vi.fn(),
    pinnedMessage: null,
    promoteConversationToTop: vi.fn(),
    queueAutoScroll: vi.fn(),
    selectedMessages: [],
    setComposerMenuAnchor: vi.fn(),
    setEditingMessage: vi.fn(),
    setMessageMenuAnchor: vi.fn(),
    setMessageMenuMessage: vi.fn(),
    setMessageText: vi.fn(),
    setReplyMessage: vi.fn(),
    setSelectedMessageIds: vi.fn(),
    setThreadMenuAnchor: vi.fn(),
    syncConversationPreview: vi.fn(),
    upsertThreadMessages: vi.fn(),
  };

  it('initializes forward state and exposes menu handlers', () => {
    const { result } = renderHook(() => useChatMessageActionsController(baseArgs));

    expect(result.current.forwardOpen).toBe(false);
    expect(result.current.forwardMessages).toEqual([]);
    expect(result.current.handleReplyMessage).toBe(menuActionsMock.handleReplyMessage);
    expect(result.current.selectedCopySelectedMessages).toBe(selectedActionsMock.copySelectedMessages);
    expect(result.current.forwardHookMessageFromMenu).toBe(forwardMessagesMock.handleForwardMessageFromMenu);
  });

  it('filters forward targets by query and includes the active conversation', () => {
    const { result } = renderHook(() => useChatMessageActionsController({
      ...baseArgs,
      conversations: [
        { id: 'c1', title: 'Active chat' },
        { id: 'c2', title: 'Support desk', kind: 'direct', direct_peer: { is_bot: true } },
        { id: 'c3', title: 'Archive', is_archived: true },
        { id: 'c4', title: 'Support AI', kind: 'ai' },
      ],
    }));

    expect(result.current.forwardTargets.map((item) => item.id)).toEqual(['c1', 'c2']);

    act(() => {
      result.current.setForwardConversationQuery('Active chat');
    });
    expect(result.current.forwardTargets.map((item) => item.id)).toEqual(['c1']);

    act(() => {
      result.current.setForwardConversationQuery('support');
    });

    expect(result.current.forwardTargets.map((item) => item.id)).toEqual(['c2']);
  });

  it('sends a confirmation for one AI action card only once while it is in flight', async () => {
    let resolveConfirm;
    chatAPI.confirmAiAction.mockImplementation(() => new Promise((resolve) => { resolveConfirm = resolve; }));
    const { result } = renderHook(() => useChatMessageActionsController(baseArgs));
    const card = { id: 'action-1' };

    let first;
    await act(async () => {
      first = result.current.confirmAiAction(card, { id: 'm1' });
      await result.current.confirmAiAction(card, { id: 'm1' });
    });
    expect(chatAPI.confirmAiAction).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveConfirm({ id: 'action-1', status: 'confirmed' });
      await first;
    });
    // Once the first call settled, a new confirmation of the same card is allowed again.
    chatAPI.confirmAiAction.mockResolvedValue({ id: 'action-1', status: 'confirmed' });
    await act(async () => { await result.current.confirmAiAction(card, { id: 'm1' }); });
    expect(chatAPI.confirmAiAction).toHaveBeenCalledTimes(2);
  });

  it('serializes cancel against another cancel and confirmation of the same card', async () => {
    const card = { id: 'a1' };
    const message = { id: 'm1' };
    const { result } = renderHook(() => useChatMessageActionsController(baseArgs));
    chatAPI.confirmAiAction.mockClear();
    chatAPI.cancelAiAction.mockResolvedValue({ ...card, status: 'cancelled' });
    await act(async () => {
      await Promise.all([
        result.current.cancelAiAction(card, message),
        result.current.cancelAiAction(card, message),
        result.current.confirmAiAction(card, message),
      ]);
    });
    expect(chatAPI.cancelAiAction).toHaveBeenCalledTimes(1);
    expect(chatAPI.confirmAiAction).not.toHaveBeenCalled();
  });

  it.each([true, false])('does not roll back a newer card or a deletion (deleted=%s)', async (deleted) => {
    const card = { id: 'a1', status: 'pending' };
    const message = { id: 'm1', action_card: card };
    const { result } = renderHook(() => {
      const [messages, setMessages] = useState([message]);
      const { patchThreadMessage } = useChatConversationSyncCallbacks({ setMessages });
      const actions = useChatMessageActionsController({ ...baseArgs, messages, patchThreadMessage });
      return { messages, setMessages, actions };
    });
    let resolve;
    chatAPI.cancelAiAction.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const pending = result.current.actions.cancelAiAction(card, message);
    const latest = deleted ? null : { ...card, status: 'confirmed', updated_at: '2026-05-01T10:00:00.123900Z' };
    act(() => result.current.setMessages([{ ...message, action_card: latest, is_deleted: deleted }]));
    await act(async () => {
      resolve({ ...card, status: 'cancelled', updated_at: '2026-05-01T10:00:00.123400Z' });
      await pending;
    });
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].action_card).toEqual(latest);
  });

});
