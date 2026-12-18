import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import useChatConversationActionsController from './useChatConversationActionsController';

vi.mock('../../api/client', () => ({
  chatAPI: {
    deleteConversation: vi.fn(),
    deleteAiConversation: vi.fn(),
    leaveGroup: vi.fn(),
    renameAiConversation: vi.fn(),
    updateConversationSettings: vi.fn(),
  },
}));

import { chatAPI } from '../../api/client';

describe('useChatConversationActionsController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requestDeleteConversation blocks task chats with info notice', () => {
    const notifyInfo = vi.fn();
    const { result } = renderHook(() => useChatConversationActionsController({
      activeConversationId: 'c1',
      handleRemoteConversationRemoved: vi.fn(),
      notifyApiError: vi.fn(),
      notifyInfo,
      setConversations: vi.fn(),
      upsertSearchConversation: vi.fn(),
    }));

    act(() => {
      result.current.requestDeleteConversation({ id: 'task-1', kind: 'task', task_id: 10 });
    });

    expect(notifyInfo).toHaveBeenCalled();
    expect(result.current.conversationActionTarget).toBeNull();
  });

  it('confirmConversationAction deletes conversation and clears target', async () => {
    chatAPI.deleteConversation.mockResolvedValue({});
    const handleRemoteConversationRemoved = vi.fn();
    const { result } = renderHook(() => useChatConversationActionsController({
      activeConversationId: 'c1',
      handleRemoteConversationRemoved,
      notifyApiError: vi.fn(),
      notifyInfo: vi.fn(),
      setConversations: vi.fn(),
      upsertSearchConversation: vi.fn(),
    }));

    act(() => {
      result.current.requestDeleteConversation({ id: 'c9', kind: 'direct' });
    });

    await act(async () => {
      await result.current.confirmConversationAction();
    });

    expect(chatAPI.deleteConversation).toHaveBeenCalledWith('c9');
    expect(handleRemoteConversationRemoved).toHaveBeenCalledWith('c9');
    expect(result.current.conversationActionTarget).toBeNull();
  });

  it('deletes AI conversations through the isolated AI endpoint', async () => {
    chatAPI.deleteAiConversation.mockResolvedValue({});
    const handleRemoteConversationRemoved = vi.fn();
    const { result } = renderHook(() => useChatConversationActionsController({
      activeConversationId: 'ai-1',
      handleRemoteConversationRemoved,
      notifyApiError: vi.fn(),
      notifyInfo: vi.fn(),
      setConversations: vi.fn(),
      upsertSearchConversation: vi.fn(),
    }));

    act(() => {
      result.current.requestDeleteConversation({ id: 'ai-1', kind: 'ai' });
    });
    await act(async () => {
      await result.current.confirmConversationAction();
    });

    expect(chatAPI.deleteAiConversation).toHaveBeenCalledWith('ai-1');
    expect(chatAPI.deleteConversation).not.toHaveBeenCalled();
    expect(handleRemoteConversationRemoved).toHaveBeenCalledWith('ai-1');
  });

  it('renames an AI conversation and updates local lists', async () => {
    chatAPI.renameAiConversation.mockResolvedValue({ id: 'ai-1', kind: 'ai', title: 'New title' });
    const setConversations = vi.fn((updater) => updater([{ id: 'ai-1', kind: 'ai', title: 'Old title' }]));
    const upsertSearchConversation = vi.fn();
    const { result } = renderHook(() => useChatConversationActionsController({
      activeConversationId: 'ai-1',
      handleRemoteConversationRemoved: vi.fn(),
      notifyApiError: vi.fn(),
      notifyInfo: vi.fn(),
      setConversations,
      upsertSearchConversation,
    }));

    await act(async () => {
      await result.current.renameAiConversation('ai-1', 'New title');
    });

    expect(chatAPI.renameAiConversation).toHaveBeenCalledWith('ai-1', 'New title');
    expect(setConversations).toHaveBeenCalled();
    expect(upsertSearchConversation).toHaveBeenCalledWith(expect.objectContaining({ title: 'New title' }));
  });

  it('applies a late mute without reverting a newer preview, mention or pin in the list and search', async () => {
    const row = { id: 'c1', last_message_seq: 7, unread_mention_count: 1, is_pinned: true };
    let finish;
    chatAPI.updateConversationSettings.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let sidebar = [row];
    let search = [row];
    let details = { c1: { ...row, members: [1, 2] } };

    const { result } = renderHook(() => useChatConversationActionsController({
      activeConversationId: 'c1',
      handleRemoteConversationRemoved: vi.fn(),
      notifyApiError: vi.fn(),
      notifyInfo: vi.fn(),
      setConversations: (update) => { sidebar = update(sidebar); },
      patchSearchConversations: (patch) => { search = search.map(patch); },
      setConversationDetailsById: (update) => { details = update(details); },
      upsertSearchConversation: (item) => { search = [item]; },
    }));

    await act(async () => {
      const pending = result.current.updateConversationSettings({ is_muted: true });
      finish({ id: 'c1', last_message_seq: 6, unread_mention_count: 0, is_muted: true, is_pinned: false });
      await pending;
    });

    expect(sidebar[0]).toMatchObject({ ...row, is_muted: true });
    expect(search[0]).toMatchObject({ ...row, is_muted: true });
    expect(details.c1).toMatchObject({ ...row, is_muted: true, members: [1, 2] });
  });
});
