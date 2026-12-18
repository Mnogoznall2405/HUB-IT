import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

import useChatFoldersController from './useChatFoldersController';

vi.mock('../../api/chatFolders', () => ({
  default: {
    listFolders: vi.fn(),
  },
}));

vi.mock('../../lib/chatFeature', () => ({
  CHAT_FEATURE_ENABLED: true,
}));

import chatFoldersAPI from '../../api/chatFolders';

describe('useChatFoldersController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not restore deleted folders when a previous refresh finishes last', async () => {
    let finish;
    chatFoldersAPI.listFolders
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ items: [], folder_unread_counts: { groups: 2 } });
    const setCustomFolders = vi.fn();
    const setFolderUnreadCounts = vi.fn();
    const { result } = renderHook(() => useChatFoldersController({
      notifyApiError: vi.fn(), setCustomFolders, setFolderUnreadCounts,
      setConversationIdsByFolder: vi.fn(), setFoldersLoading: vi.fn(),
    }));
    const stale = result.current.loadChatFolders();
    await result.current.loadChatFolders({ silent: true });
    finish({ items: [{ id: 'gone' }], folder_unread_counts: { groups: 9 } });
    await stale;
    expect(setCustomFolders).toHaveBeenLastCalledWith([]);
    expect(setFolderUnreadCounts).toHaveBeenLastCalledWith({ groups: 2 });
  });

  it('keeps custom totals when only part of the sidebar has loaded', async () => {
    chatFoldersAPI.listFolders.mockResolvedValueOnce({
      items: [{ id: 'work', unread_count: 15 }], folder_unread_counts: { groups: 16 },
    });
    const setFolderUnreadCounts = vi.fn();
    const { result } = renderHook(() => useChatFoldersController({
      notifyApiError: vi.fn(), setCustomFolders: vi.fn(), setFolderUnreadCounts,
      setConversationIdsByFolder: vi.fn(), setFoldersLoading: vi.fn(),
    }));
    await result.current.loadChatFolders({ silent: true });
    expect(setFolderUnreadCounts).toHaveBeenCalledWith({ groups: 16, work: 15 });
  });

  it('loadChatFolders applies payload to state setters', async () => {
    chatFoldersAPI.listFolders.mockResolvedValue({
      items: [{ id: 'f1', name: 'Work' }],
      conversation_ids_by_folder: { f1: ['c1'] },
    });
    const setCustomFolders = vi.fn();
    const setConversationIdsByFolder = vi.fn();
    const setFoldersLoading = vi.fn();

    const { result } = renderHook(() => useChatFoldersController({
      notifyApiError: vi.fn(),
      setCustomFolders,
      setConversationIdsByFolder,
      setFoldersLoading,
      setConversationFilter: vi.fn(),
    }));

    await waitFor(async () => {
      const items = await result.current.loadChatFolders();
      expect(items).toHaveLength(1);
    });

    expect(setCustomFolders).toHaveBeenCalled();
    expect(setConversationIdsByFolder).toHaveBeenCalled();
    expect(setFoldersLoading).toHaveBeenCalledWith(true);
    expect(setFoldersLoading).toHaveBeenCalledWith(false);
  });

  it('loadChatFolders stores server folder_unread_counts', async () => {
    chatFoldersAPI.listFolders.mockResolvedValue({
      items: [],
      conversation_ids_by_folder: {},
      folder_unread_counts: { personal: 7, groups: 2, tasks: 0, archived: 1, ai: 3 },
    });
    const setFolderUnreadCounts = vi.fn();

    const { result } = renderHook(() => useChatFoldersController({
      notifyApiError: vi.fn(),
      setCustomFolders: vi.fn(),
      setConversationIdsByFolder: vi.fn(),
      setFolderUnreadCounts,
      setFoldersLoading: vi.fn(),
      setConversationFilter: vi.fn(),
    }));

    await result.current.loadChatFolders({ silent: true });
    expect(setFolderUnreadCounts).toHaveBeenCalledWith({
      personal: 7, groups: 2, tasks: 0, archived: 1, ai: 3,
    });
  });

  it('loadChatFolders keeps previous counts when the payload has none', async () => {
    chatFoldersAPI.listFolders.mockResolvedValue({ items: [], conversation_ids_by_folder: {} });
    const setFolderUnreadCounts = vi.fn();

    const { result } = renderHook(() => useChatFoldersController({
      notifyApiError: vi.fn(),
      setCustomFolders: vi.fn(),
      setConversationIdsByFolder: vi.fn(),
      setFolderUnreadCounts,
      setFoldersLoading: vi.fn(),
      setConversationFilter: vi.fn(),
    }));

    await result.current.loadChatFolders({ silent: true });
    expect(setFolderUnreadCounts).not.toHaveBeenCalled();
  });

  it('handleActiveFolderChange normalizes folder key', () => {
    const setConversationFilter = vi.fn();
    const { result } = renderHook(() => useChatFoldersController({
      notifyApiError: vi.fn(),
      setCustomFolders: vi.fn(),
      setConversationIdsByFolder: vi.fn(),
      setFoldersLoading: vi.fn(),
      setConversationFilter,
    }));

    result.current.handleActiveFolderChange('archived');
    expect(setConversationFilter).toHaveBeenCalledWith('archived');
  });
});
