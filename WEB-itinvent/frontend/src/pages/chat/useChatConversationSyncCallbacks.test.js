import { useRef, useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import useChatSocketEvents from '../../components/chat/useChatSocketEvents';
import { CHAT_SOCKET_MESSAGE_CREATED_EVENT, CHAT_SOCKET_MESSAGE_UPDATED_EVENT } from '../../lib/chatSocket';
import { isLikelyOptimisticReplacement, withStableThreadMessageRenderKey } from './chatOptimisticMessages';
import { hasPersistedThreadMessageEquivalent } from './chatThreadMessages';
import useChatConversationSyncCallbacks from './useChatConversationSyncCallbacks';
import useChatThreadMessageMerge from './useChatThreadMessageMerge';

vi.mock('../../lib/chatFeature', () => ({ CHAT_FEATURE_ENABLED: true, CHAT_WS_ENABLED: true }));
vi.mock('../../lib/debugClientLog', () => ({ emitAgentDebugLog: vi.fn() }));

function useOpenRoom() {
  const [conversations, setConversations] = useState([{ id: 'room', unread_count: 0 }]);
  const [messages, setMessages] = useState([]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const { syncConversationPreview, promoteConversationToTop } = useChatConversationSyncCallbacks({
    messagesRef, setMessages, setConversations,
  });
  const shared = {
    activeConversationIdRef: useRef('room'),
    messagesRef, setMessages, syncConversationPreview, promoteConversationToTop,
    queueAutoScroll: vi.fn(), setViewerLastReadAt: vi.fn(), setViewerLastReadMessageId: vi.fn(),
  };
  const { mergeMessageIntoThread, applyOutgoingThreadMessage } = useChatThreadMessageMerge({
    ...shared, isLikelyOptimisticReplacement, withStableMessageRenderKey: withStableThreadMessageRenderKey,
  });
  useChatSocketEvents({
    ...shared, mergeMessageIntoThread, hasPersistedThreadMessageEquivalent, userId: 1,
    threadNearBottomRef: useRef(false),
    latestActiveThreadSocketMessageRef: useRef(null),
    hasPendingInitialAnchorForConversation: () => false,
    skippedInitialSocketRefreshRef: useRef(false),
    socketStatusRef: useRef('disconnected'),
    setSocketStatus: vi.fn(),
  });
  return { messages, sidebar: conversations[0], applyOutgoingThreadMessage };
}

const message = (seq, sender) => ({
  id: `m${seq}`, conversation_id: 'room', conversation_seq: seq, sender_user_id: sender,
  body: `text ${seq}`, created_at: `2026-01-01T00:00:0${seq}Z`,
});

function receive(payload, type = CHAT_SOCKET_MESSAGE_CREATED_EVENT) {
  act(() => { window.dispatchEvent(new CustomEvent(type, { detail: { payload } })); });
}

it('enriches an earlier message without counting it again or replacing the latest preview', () => {
  const { result } = renderHook(useOpenRoom);
  const first = message(1, 2);
  receive({ ...first, payload_mode: 'lean' });
  receive(message(2, 3));
  const before = result.current.sidebar;
  expect(before.unread_count).toBe(2);
  receive({ ...first, sender: { id: 2, full_name: 'Alice' } }, CHAT_SOCKET_MESSAGE_UPDATED_EVENT);
  expect(result.current.messages[0].sender.full_name).toBe('Alice');
  expect(result.current.sidebar).toMatchObject({ unread_count: 2, last_message_id: 'm2' });
  expect(result.current.sidebar).toBe(before);
});

it('counts an unseen earlier update once if it beats its create to the thread', () => {
  const { result } = renderHook(useOpenRoom);
  receive(message(2, 3));
  receive(message(1, 2), CHAT_SOCKET_MESSAGE_UPDATED_EVENT);
  receive(message(1, 2));
  expect(result.current.messages.map(item => item.id)).toEqual(['m1', 'm2']);
  expect(result.current.sidebar).toMatchObject({ unread_count: 2, last_message_id: 'm2' });
});

it('keeps late arrivals in thread order without rolling back the sidebar or counting edits twice', () => {
  const { result } = renderHook(useOpenRoom);
  const third = message(3, 3);
  const second = message(2, 2);
  receive(third);
  receive(second);
  receive(second);
  expect(result.current.messages.map(item => item.id)).toEqual(['m2', 'm3']);
  expect(result.current.sidebar).toMatchObject({
    last_message_id: 'm3', last_message_seq: 3, last_message_preview: 'text 3',
    last_message_at: third.created_at, unread_count: 2,
  });

  const edit = { body: 'edited', edited_at: '2026-01-01T00:00:05Z' };
  receive({ ...second, ...edit }, CHAT_SOCKET_MESSAGE_UPDATED_EVENT);
  expect(result.current.messages[0].body).toBe('edited');
  expect(result.current.sidebar.last_message_preview).toBe('text 3');
  receive({ ...third, ...edit }, CHAT_SOCKET_MESSAGE_UPDATED_EVENT);
  expect(result.current.sidebar).toMatchObject({ last_message_preview: 'edited', unread_count: 2 });
  receive(message(4, 2));
  expect(result.current.messages.map(item => item.id)).toEqual(['m2', 'm3', 'm4']);
  expect(result.current.sidebar).toMatchObject({ last_message_preview: 'text 4', unread_count: 3 });
});

it('settles a late own echo and ACK without clearing a newer unread preview', () => {
  const { result } = renderHook(useOpenRoom);
  const own = { ...message(2, 1), is_own: true, client_message_id: 'local' };
  const pending = {
    ...own, id: 'optimistic:local', conversation_seq: undefined, isOptimistic: true, optimisticStatus: 'sending',
  };
  act(() => { result.current.applyOutgoingThreadMessage('room', pending); });
  expect(result.current.sidebar.last_message_preview).toBe('text 2');
  receive(message(3, 3));
  receive(own);
  act(() => { result.current.applyOutgoingThreadMessage('room', own, { replaceId: pending.id }); });
  expect(result.current.messages.map(item => item.id)).toEqual(['m2', 'm3']);
  expect(result.current.sidebar).toMatchObject({
    last_message_preview: 'text 3', last_message_seq: 3, last_message_is_own: false, unread_count: 1,
  });
});
