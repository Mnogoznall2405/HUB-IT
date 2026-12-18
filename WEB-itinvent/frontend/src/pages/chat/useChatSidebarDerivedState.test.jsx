import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildChatDraftKey } from '../../components/chat/chatHelpers';
import useChatSidebarDerivedState from './useChatSidebarDerivedState';

const conversations = [
  { id: 'conv-1', kind: 'direct', unread_count: 0 },
  { id: 'conv-2', kind: 'direct', unread_count: 0 },
];

const buildProps = ({ activeConversationId = 'conv-1', deferredMessageText = '' } = {}) => ({
  activeConversation: conversations.find((item) => item.id === activeConversationId),
  activeConversationId,
  aiBots: [],
  conversationFilter: 'all',
  conversationIdsByFolder: {},
  conversations,
  customFolders: [],
  deferredMessageText,
  groupSelectedUsers: [],
  groupUsers: [],
  messageReadsItems: [],
  searchChats: [],
  searchPeople: [],
  userId: 7,
});

describe('useChatSidebarDerivedState draft cache', () => {
  // The Node 24+ test setup can supply an in-memory store instead of jsdom Storage.
  const spyOnReads = () => vi.spyOn(
    window.localStorage instanceof Storage ? Storage.prototype : window.localStorage, 'getItem',
  );

  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it('keeps drafts on promotion, loads new conversations and isolates accounts', () => {
    window.localStorage.setItem(buildChatDraftKey(7, 'conv-2'), 'saved');
    window.localStorage.setItem(buildChatDraftKey(7, 'conv-3'), 'more');
    window.localStorage.setItem(buildChatDraftKey(8, 'conv-2'), 'another account');
    const reads = spyOnReads();
    const props = buildProps({ deferredMessageText: 'typing' });
    const { result, rerender } = renderHook(useChatSidebarDerivedState, { initialProps: props });
    const reordered = [{ ...conversations[1], unread_count: 1 }, conversations[0]];
    expect(reads).toHaveBeenCalledWith(buildChatDraftKey(7, 'conv-2'));
    reads.mockClear();
    rerender({ ...props, conversations: reordered });
    expect(result.current.draftsByConversation).toEqual({ 'conv-1': 'typing', 'conv-2': 'saved' });
    expect(reads).not.toHaveBeenCalled();
    const appended = [...reordered, { id: 'conv-3', kind: 'group' }];
    rerender({ ...props, conversations: appended });
    expect(result.current.draftsByConversation['conv-3']).toBe('more');
    rerender({ ...props, conversations: appended, userId: 8, deferredMessageText: '' });
    expect(result.current.draftsByConversation).toEqual({ 'conv-2': 'another account' });
  });

  it('does not reread every conversation draft while typing or switching dialogs', () => {
    window.localStorage.setItem(buildChatDraftKey(7, 'conv-2'), 'stored second draft');
    const getItemSpy = spyOnReads();

    const { result, rerender } = renderHook(
      (props) => useChatSidebarDerivedState(props),
      { initialProps: buildProps({ deferredMessageText: 'first draft' }) },
    );

    const initialReadCount = getItemSpy.mock.calls.length;
    expect(initialReadCount).toBeGreaterThan(0);
    expect(result.current.draftsByConversation).toMatchObject({
      'conv-1': 'first draft',
      'conv-2': 'stored second draft',
    });

    rerender(buildProps({ deferredMessageText: 'first draft updated' }));
    expect(getItemSpy).toHaveBeenCalledTimes(initialReadCount);
    expect(result.current.draftsByConversation['conv-1']).toBe('first draft updated');

    rerender(buildProps({ activeConversationId: 'conv-2', deferredMessageText: 'second draft updated' }));
    expect(getItemSpy).toHaveBeenCalledTimes(initialReadCount);
    expect(result.current.draftsByConversation).toMatchObject({
      'conv-1': 'first draft updated',
      'conv-2': 'second draft updated',
    });
  });
});

describe('useChatSidebarDerivedState folder unread counts (U1/U2)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('prefers server folder_unread_counts over the loaded-rows sum', () => {
    const { result } = renderHook((props) => useChatSidebarDerivedState(props), {
      initialProps: {
        ...buildProps(),
        conversations: [{ id: 'conv-1', kind: 'direct', unread_count: 1 }],
        folderUnreadCounts: { personal: 42, groups: 5, tasks: 0, archived: 0, ai: 7 },
      },
    });
    expect(result.current.conversationFilterCounts.personal).toBe(42);
    expect(result.current.conversationFilterCounts.ai).toBe(7);
  });

  it('fills missing folder badges locally without replacing server totals or counting a muted chat', () => {
    const props = {
      ...buildProps(),
      conversations: [
        { id: 'a', kind: 'direct', unread_count: 4 },
        { id: 'b', kind: 'direct', is_muted: true, unread_count: 9 },
      ],
      customFolders: [{ id: 'known' }, { id: 'local' }],
      conversationIdsByFolder: { known: ['a'], local: ['a', 'a', 'b'] },
      folderUnreadCounts: { known: 20, personal: 30 },
    };
    const { result, rerender } = renderHook(useChatSidebarDerivedState, { initialProps: props });
    expect(result.current.conversationFilterCounts).toMatchObject({ known: 20, local: 4, personal: 30, all: 4 });
    rerender({ ...props, conversations: [{ ...props.conversations[0], unread_count: 2 }, props.conversations[1]] });
    expect(result.current.conversationFilterCounts).toMatchObject({ known: 18, local: 2, personal: 28, all: 2 });
  });

  it('subtracts the optimistic local delta for conversations read after the snapshot', () => {
    const initialProps = {
      ...buildProps(),
      conversations: [
        { id: 'conv-1', kind: 'direct', unread_count: 5 },
        { id: 'conv-2', kind: 'direct', unread_count: 0 },
      ],
      folderUnreadCounts: { personal: 8, groups: 0, tasks: 0, archived: 0, ai: 0 },
    };
    const { result, rerender } = renderHook((props) => useChatSidebarDerivedState(props), {
      initialProps,
    });
    expect(result.current.conversationFilterCounts.personal).toBe(8);

    rerender({
      ...initialProps,
      conversations: [
        { id: 'conv-1', kind: 'direct', unread_count: 0 },
        { id: 'conv-2', kind: 'direct', unread_count: 0 },
      ],
    });
    expect(result.current.conversationFilterCounts.personal).toBe(3);
  });

  it('excludes effectively muted conversations from local folder counts (A3-2)', () => {
    const { result } = renderHook((props) => useChatSidebarDerivedState(props), {
      initialProps: {
        ...buildProps(),
        conversations: [
          { id: 'conv-1', kind: 'direct', unread_count: 2 },
          { id: 'conv-muted', kind: 'direct', unread_count: 5, is_muted: true },
          { id: 'conv-expired', kind: 'direct', unread_count: 3, is_muted: true, muted_until: '2020-01-01T00:00:00Z' },
        ],
        folderUnreadCounts: null,
      },
    });
    expect(result.current.conversationFilterCounts.personal).toBe(5);
  });

  it('moves unread between tabs without losing the unread outside the loaded page', () => {
    const group = { id: 'c', kind: 'group', unread_count: 3 };
    const props = {
      ...buildProps(), conversations: [group], customFolders: [{ id: 'work' }],
      conversationIdsByFolder: { work: ['c'] },
      folderUnreadCounts: { groups: 12, archived: 2, work: 7 },
    };
    const { result, rerender } = renderHook(useChatSidebarDerivedState, { initialProps: props });
    rerender({ ...props, conversations: [{ ...group, is_archived: true }] });
    expect(result.current.conversationFilterCounts).toMatchObject({ groups: 9, archived: 5, work: 4 });
    rerender({ ...props, conversations: [{ ...group, is_muted: true, unread_count: 5 }] });
    expect(result.current.conversationFilterCounts).toMatchObject({ groups: 9, archived: 2, work: 4 });
    rerender({ ...props, conversations: [{ ...group, unread_count: 5 }] });
    expect(result.current.conversationFilterCounts).toMatchObject({ groups: 14, archived: 2, work: 9 });
  });

  it('does not subtract a muted conversation from the server total when it is read', () => {
    const muted = { id: 'c', kind: 'direct', is_muted: true, unread_count: 4 };
    const props = { ...buildProps(), conversations: [muted], folderUnreadCounts: { personal: 6 } };
    const { result, rerender } = renderHook(useChatSidebarDerivedState, { initialProps: props });
    rerender({ ...props, conversations: [{ ...muted, unread_count: 0 }] });
    expect(result.current.conversationFilterCounts.personal).toBe(6);
  });

  it('reassigns overlapping folders against the original snapshot until the next server counts', () => {
    const props = {
      ...buildProps(),
      conversations: [{ id: 'c', kind: 'direct', unread_count: 3 }],
      customFolders: [{ id: 'work' }, { id: 'team' }],
      conversationIdsByFolder: { work: ['c', 'c'], team: ['c'] },
      folderUnreadCounts: { work: 8, team: 10 },
    };
    const { result, rerender } = renderHook(useChatSidebarDerivedState, { initialProps: props });
    const moved = { ...props, conversationIdsByFolder: { work: [], team: ['c', 'c'] } };
    rerender(moved);
    expect(result.current.conversationFilterCounts).toMatchObject({ work: 5, team: 10 });

    const refreshed = { ...moved, folderUnreadCounts: { work: 6, team: 12 } };
    rerender(refreshed);
    expect(result.current.conversationFilterCounts).toMatchObject({ work: 6, team: 12 });
    rerender({ ...refreshed, conversations: [{ id: 'c', kind: 'direct', unread_count: 0 }] });
    expect(result.current.conversationFilterCounts).toMatchObject({ work: 6, team: 9 });
  });

  it('falls back to loaded-rows counts and keeps ai out of personal', () => {
    const { result } = renderHook((props) => useChatSidebarDerivedState(props), {
      initialProps: {
        ...buildProps(),
        conversations: [
          { id: 'conv-1', kind: 'direct', unread_count: 2 },
          { id: 'conv-ai', kind: 'ai', unread_count: 4 },
        ],
        folderUnreadCounts: null,
      },
    });
    expect(result.current.conversationFilterCounts.personal).toBe(2);
    expect(result.current.conversationFilterCounts.ai).toBe(4);
  });
});
