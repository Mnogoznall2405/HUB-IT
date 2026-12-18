import React, { useRef, useState } from 'react';
import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import useChatSocketEvents from './useChatSocketEvents';
import { mergeAiStatusPayload } from '../../pages/chat/chatAiModel';
import { buildActiveThreadPollLoadOptions, shouldSkipActiveThreadRevalidate } from '../../pages/chat/chatThreadTransport';
import {
  CHAT_SOCKET_AI_RUN_UPDATED_EVENT,
  CHAT_SOCKET_CONVERSATION_REMOVED_EVENT,
  CHAT_SOCKET_CONVERSATION_UPDATED_EVENT,
  CHAT_SOCKET_MESSAGE_CREATED_EVENT,
  CHAT_SOCKET_MESSAGE_UPDATED_EVENT,
  CHAT_SOCKET_SNAPSHOT_EVENT,
  CHAT_SOCKET_STATUS_EVENT,
  CHAT_SOCKET_TYPING_EVENT,
  CHAT_SOCKET_UNREAD_SUMMARY_EVENT,
} from '../../lib/chatSocket';

vi.mock('../../lib/chatFeature', () => ({
  CHAT_FEATURE_ENABLED: true,
  CHAT_WS_ENABLED: true,
}));

function Harness({
  activeConversationId = '',
  buildActiveThreadPollLoadOptions = () => ({}),
  hasPersistedThreadMessageEquivalent = () => false,
  initialMessages = [],
  lastConversationsLoadAt = 0,
  loadChatFolders = vi.fn(),
  loadConversations = vi.fn(),
  loadMessages = vi.fn(),
  markConversationReadLive = vi.fn(),
  setViewerLastReadMessageId = vi.fn(),
  mergeMessageIntoThread = vi.fn(),
  promoteConversationToTop = vi.fn(),
  queueAutoScroll = vi.fn(),
  syncConversationPreview = vi.fn(),
  threadNearBottom = true,
  messagesHasNewer = false,
  upsertConversation = vi.fn(),
  userId = 1,
}) {
  const [socketStatus, setSocketStatus] = useState('connecting');
  const [ai, setAiStatusByConversation] = useState({});
  const [typingUsers, setTypingUsers] = useState([]);
  const activeConversationIdRef = useRef(activeConversationId);
  const aiRunStartedAtByConversationRef = useRef({});
  const conversationsLoadingRef = useRef(false);
  const lastConversationsLoadAtRef = useRef(lastConversationsLoadAt);
  const markConversationReadLiveRef = useRef(markConversationReadLive);
  const latestActiveThreadSocketMessageRef = useRef(null);
  const loadMessagesRef = useRef(loadMessages);
  const logChatDebugRef = useRef(vi.fn());
  const messagesHasNewerRef = useRef(messagesHasNewer);
  const messagesLoadingRef = useRef(false);
  const messagesRef = useRef(initialMessages);
  const skippedInitialSnapshotRefreshRef = useRef(true);
  const skippedInitialSocketRefreshRef = useRef(true);
  const socketStatusRef = useRef(socketStatus);
  const threadNearBottomRef = useRef(threadNearBottom);
  const typingParticipantsTimeoutsRef = useRef(new Map());

  useChatSocketEvents({
    activeAiStatus: ai[activeConversationId],
    activeConversation: null,
    activeConversationIdRef,
    aiRunStartedAtByConversationRef,
    applyMessageReadDelta: vi.fn(),
    buildActiveThreadPollLoadOptions,
    conversationsLoadingRef,
    hasPendingInitialAnchorForConversation: () => false,
    hasPersistedThreadMessageEquivalent,
    lastConversationsLoadAtRef,
    latestActiveThreadSocketMessageRef,
    loadChatFolders,
    loadConversations,
    loadMessages,
    loadMessagesRef,
    logChatDebug: vi.fn(),
    logChatDebugRef,
    markConversationReadLiveRef,
    markSocketActivity: vi.fn(),
    mergeAiStatusPayload,
    mergeMessageIntoThread,
    messagesHasNewerRef,
    messagesLoadingRef,
    messagesRef,
    promoteConversationToTop,
    queueAutoScroll,
    setAiStatusByConversation,
    setSocketStatus,
    setTypingUsers,
    setViewerLastReadAt: vi.fn(),
    setViewerLastReadMessageId,
    shouldSkipActiveThreadRevalidate,
    skippedInitialSnapshotRefreshRef,
    skippedInitialSocketRefreshRef,
    socketStatusRef,
    syncConversationPreview,
    threadNearBottomRef,
    typingParticipantsTimeoutsRef,
    updatePresenceInCollections: vi.fn(),
    upsertConversation,
    userId,
  });

  return <>
    <output data-testid="socket-status">{socketStatus}</output>
    <span data-testid="ai-status">{ai[activeConversationId]?.status}</span>
    <span data-testid="typing">{typingUsers.join(',')}</span>
  </>;
}

describe('useChatSocketEvents', () => {
  const sendAi = (status, runId = 'r1', extra = {}) => {
    window.dispatchEvent(new CustomEvent(CHAT_SOCKET_AI_RUN_UPDATED_EVENT, {
      detail: { conversation_id: 'room', payload: { status, run_id: runId, bot_title: 'Helper', ...extra } },
    }));
  };

  it('ignores late progress after cancellation even in the same websocket batch', () => {
    const view = render(<Harness activeConversationId="room" />);
    act(() => { sendAi('running'); sendAi('cancelled'); sendAi('running'); });
    expect(view.getByTestId('ai-status')).toHaveTextContent('cancelled');
    expect(view.getByTestId('typing').textContent).toBe('');
  });

  it('keeps a retry running when a delayed failure of the first run arrives', () => {
    const load = vi.fn();
    const view = render(<Harness activeConversationId="room" loadMessages={load} />);
    act(() => { sendAi('cancelled'); sendAi('running', 'r2'); });
    act(() => sendAi('failed'));
    expect(view.getByTestId('ai-status')).toHaveTextContent('running');
    expect(view.getByTestId('typing')).toHaveTextContent('Helper');
    expect(load).not.toHaveBeenCalled();
  });

  it('keeps unversioned bot typing frames from overriding the run or other participants', () => {
    const view = render(<Harness activeConversationId="room" />);
    const typing = (state, user_id, sender_name) => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_TYPING_EVENT, {
        detail: { conversation_id: 'room', type: `chat.typing.${state}`, payload: { user_id, sender_name } },
      }));
    };
    act(() => sendAi('running'));
    act(() => typing('stopped', 2, 'Helper'));
    expect(view.getByTestId('typing').textContent).toBe('Helper');
    act(() => sendAi('cancelled'));
    act(() => { typing('started', 2, 'Helper'); typing('started', 3, 'Peer'); });
    expect(view.getByTestId('typing').textContent).toBe('Peer');
    act(() => typing('stopped', 3, 'Peer'));
  });

  it('coalesces result loads but allows recovery if the answer is still missing', async () => {
    let finish;
    const load = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<Harness activeConversationId="room" loadMessages={load} />);
    const done = () => sendAi('completed', 'r1', { result_message_id: 'answer' });
    act(() => { done(); done(); });
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    act(done);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('skips an already visible text preview but still reconciles later generated files', () => {
    const load = vi.fn();
    render(<Harness activeConversationId="room" loadMessages={load} initialMessages={[{ id: 'answer' }]} />);
    act(() => sendAi('running', 'r1', { stage: 'result_ready', result_message_id: 'answer' }));
    expect(load).not.toHaveBeenCalled();
    act(() => sendAi('completed', 'r1', { result_message_id: 'answer' }));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('requests one final reconciliation when completion overtakes the preview fetch', () => {
    const load = vi.fn(() => Promise.resolve([]));
    render(<Harness activeConversationId="room" loadMessages={load} />);
    act(() => {
      sendAi('running', 'r1', { stage: 'result_ready', result_message_id: 'answer' });
      sendAi('completed', 'r1', { result_message_id: 'answer' });
      sendAi('completed', 'r1', { result_message_id: 'answer' });
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it.each([CHAT_SOCKET_MESSAGE_CREATED_EVENT, CHAT_SOCKET_MESSAGE_UPDATED_EVENT])(
    'does not advance the history cursor across a missing message on %s', (type) => {
      const loadMessages = vi.fn();
      const mergeMessageIntoThread = vi.fn();
      const markConversationReadLive = vi.fn();
      render(<Harness activeConversationId="conv-1" loadMessages={loadMessages}
        initialMessages={[{ id: 'm-5', conversation_id: 'conv-1', conversation_seq: 5 }]}
        buildActiveThreadPollLoadOptions={buildActiveThreadPollLoadOptions}
        mergeMessageIntoThread={mergeMessageIntoThread} markConversationReadLive={markConversationReadLive} />);
      act(() => {
        window.dispatchEvent(new CustomEvent(type, { detail: { payload: {
          id: 'm-7', conversation_id: 'conv-1', conversation_seq: 7, sender_user_id: 2,
        } } }));
      });
      expect(mergeMessageIntoThread).not.toHaveBeenCalled();
      expect(markConversationReadLive).not.toHaveBeenCalled();
      expect(loadMessages).toHaveBeenCalledWith('conv-1', expect.objectContaining({ afterMessageId: 'm-5' }));
    },
  );

  it('fetches a missed relay frame even immediately after another message was rendered', () => {
    const loadMessages = vi.fn();
    const current = { id: 'm-5', conversation_id: 'conv-1', conversation_seq: 5, sender_user_id: 2 };
    render(<Harness activeConversationId="conv-1" initialMessages={[current]} loadMessages={loadMessages}
      buildActiveThreadPollLoadOptions={buildActiveThreadPollLoadOptions}
      hasPersistedThreadMessageEquivalent={() => true} />);
    const snapshot = (seq) => window.dispatchEvent(new CustomEvent(CHAT_SOCKET_CONVERSATION_UPDATED_EVENT, {
      detail: { payload: { reason: 'message_created', conversation: {
        id: 'conv-1', last_message_id: `m-${seq}`, last_message_seq: seq,
      } } },
    }));
    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, { detail: { payload: current } }));
      snapshot(5);
    });
    expect(loadMessages).not.toHaveBeenCalled();
    act(() => { snapshot(6); });
    expect(loadMessages).toHaveBeenCalledWith('conv-1', expect.objectContaining({ afterMessageId: 'm-5' }));
  });

  it('removes event listeners on remount cleanup', () => {
    vi.useFakeTimers();
    try {
      const loadConversations = vi.fn();
      const { unmount } = render(<Harness loadConversations={loadConversations} />);

      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_STATUS_EVENT, {
          detail: { status: 'connected' },
        }));
      });
      act(() => vi.advanceTimersByTime(1500));
      expect(loadConversations).toHaveBeenCalledTimes(1);

      unmount();
      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_STATUS_EVENT, {
          detail: { status: 'disconnected' },
        }));
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_STATUS_EVENT, {
          detail: { status: 'connected' },
        }));
      });
      act(() => vi.advanceTimersByTime(1500));

      expect(loadConversations).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('recovers the thread immediately and coalesces the reconnect snapshot into one current list read', () => {
    vi.useFakeTimers();
    try {
      const loadMessages = vi.fn();
      const oldList = vi.fn();
      const currentList = vi.fn();
      const { rerender, unmount } = render(<Harness activeConversationId="r" loadConversations={oldList} loadMessages={loadMessages} />);
      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_STATUS_EVENT, { detail: { status: 'connected' } }));
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_SNAPSHOT_EVENT));
        vi.advanceTimersByTime(350);
      });
      expect(loadMessages).toHaveBeenCalledWith('r', expect.objectContaining({ recovery: 'reconnect' }));
      expect(oldList).not.toHaveBeenCalled();
      rerender(<Harness activeConversationId="r" loadConversations={currentList} loadMessages={loadMessages} />);
      act(() => vi.advanceTimersByTime(1500));
      expect(currentList).toHaveBeenCalledTimes(1);
      expect(currentList).toHaveBeenCalledWith({ silent: true, force: true });
      expect(oldList).not.toHaveBeenCalled();
      unmount();
    } finally { vi.useRealTimers(); }
  });

  it.each(['disconnect', 'switch', 'unmount'])('drops pending list reads on %s', (reason) => {
    vi.useFakeTimers();
    try {
      const loadConversations = vi.fn();
      const view = render(<Harness loadConversations={loadConversations} />);
      const status = (value) => act(() => { window.dispatchEvent(new CustomEvent(CHAT_SOCKET_STATUS_EVENT, { detail: { status: value } })); });
      status('connected');
      if (reason === 'disconnect') status('disconnected');
      if (reason === 'switch') view.rerender(<Harness userId={2} loadConversations={loadConversations} />);
      if (reason === 'unmount') view.unmount();
      act(() => vi.advanceTimersByTime(1500));
      expect(loadConversations).not.toHaveBeenCalled();
      if (reason !== 'unmount') view.unmount();
    } finally { vi.useRealTimers(); }
  });

  it('uses instant bottom-stick for a new incoming message when the active thread is near bottom', () => {
    const mergeMessageIntoThread = vi.fn();
    const queueAutoScroll = vi.fn();
    render(
      <Harness
        activeConversationId="conv-1"
        mergeMessageIntoThread={mergeMessageIntoThread}
        queueAutoScroll={queueAutoScroll}
        threadNearBottom
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, {
        detail: {
          conversation_id: 'conv-1',
          payload: {
            id: 'msg-2',
            conversation_id: 'conv-1',
            body: 'hello',
            is_own: false,
            sender: { id: 99 },
          },
        },
      }));
    });

    expect(mergeMessageIntoThread).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'msg-2', is_own: false }),
      expect.objectContaining({ liveAppear: true }),
    );
    expect(queueAutoScroll).toHaveBeenCalledWith('bottom_instant', 'socket:message_created');
  });

  it('R27: keeps a socket message out of a partial window — badge and preview only', () => {
    const mergeMessageIntoThread = vi.fn();
    const queueAutoScroll = vi.fn();
    const syncConversationPreview = vi.fn();
    const markConversationReadLive = vi.fn();
    const promoteConversationToTop = vi.fn();
    render(
      <Harness
        activeConversationId="conv-1"
        messagesHasNewer
        mergeMessageIntoThread={mergeMessageIntoThread}
        queueAutoScroll={queueAutoScroll}
        syncConversationPreview={syncConversationPreview}
        markConversationReadLive={markConversationReadLive}
        promoteConversationToTop={promoteConversationToTop}
        threadNearBottom
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, {
        detail: {
          conversation_id: 'conv-1',
          payload: {
            id: 'msg-121',
            conversation_id: 'conv-1',
            body: 'below the cut window',
            is_own: false,
            sender: { id: 99 },
            conversation_seq: 121,
          },
        },
      }));
    });

    // No insert into the feed — pagination from the contiguous tail delivers it.
    expect(mergeMessageIntoThread).not.toHaveBeenCalled();
    // ↓ badge counter + sidebar preview still update.
    expect(syncConversationPreview).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ id: 'msg-121' }),
    );
    expect(promoteConversationToTop).toHaveBeenCalled();
    // Never marked read, never pulled to the bottom of the cut window.
    expect(markConversationReadLive).not.toHaveBeenCalled();
    expect(queueAutoScroll).toHaveBeenCalledWith(false, 'socket:message_created');
  });

  it('resolves room-broadcast is_own=false back to true when sender matches current user', () => {
    const mergeMessageIntoThread = vi.fn();
    render(
      <Harness
        activeConversationId="conv-1"
        mergeMessageIntoThread={mergeMessageIntoThread}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, {
        detail: {
          conversation_id: 'conv-1',
          payload: {
            id: 'msg-own',
            conversation_id: 'conv-1',
            body: 'mine',
            is_own: false,
            sender: { id: 1 },
          },
        },
      }));
    });

    expect(mergeMessageIntoThread).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'msg-own',
        is_own: true,
        delivery_status: 'sent',
      }),
      expect.objectContaining({ liveAppear: true }),
    );
  });

  it('does not auto-scroll for a new incoming message when the user is reading above bottom', () => {
    const queueAutoScroll = vi.fn();
    render(
      <Harness
        activeConversationId="conv-1"
        queueAutoScroll={queueAutoScroll}
        threadNearBottom={false}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, {
        detail: {
          conversation_id: 'conv-1',
          payload: {
            id: 'msg-3',
            conversation_id: 'conv-1',
            body: 'incoming',
            is_own: false,
          },
        },
      }));
    });

    expect(queueAutoScroll).toHaveBeenCalledWith(false, 'socket:message_created');
  });

  it('skips merge and auto-scroll when the persisted message is already rendered', () => {
    const mergeMessageIntoThread = vi.fn();
    const queueAutoScroll = vi.fn();
    const existingMessage = {
      id: 'msg-dedupe',
      conversation_id: 'conv-1',
      body: 'already here',
      is_own: false,
    };
    render(
      <Harness
        activeConversationId="conv-1"
        initialMessages={[existingMessage]}
        hasPersistedThreadMessageEquivalent={() => true}
        mergeMessageIntoThread={mergeMessageIntoThread}
        queueAutoScroll={queueAutoScroll}
        threadNearBottom
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, {
        detail: {
          conversation_id: 'conv-1',
          payload: existingMessage,
        },
      }));
    });

    expect(mergeMessageIntoThread).not.toHaveBeenCalled();
    expect(queueAutoScroll).toHaveBeenCalledWith(false, 'socket:message_created');
  });

  it('does not restore unread from an older conversation update after read state advanced', () => {
    const upsertConversation = vi.fn();
    render(
      <Harness
        activeConversationId="conv-1"
        threadNearBottom={false}
        upsertConversation={upsertConversation}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_CONVERSATION_UPDATED_EVENT, {
        detail: {
          conversation_id: 'conv-1',
          payload: {
            reason: 'read',
            conversation: {
              id: 'conv-1',
              last_message_seq: 5,
              viewer_last_read_seq: 5,
              unread_count: 0,
            },
          },
        },
      }));
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_CONVERSATION_UPDATED_EVENT, {
        detail: {
          conversation_id: 'conv-1',
          payload: {
            reason: 'message_created',
            conversation: {
              id: 'conv-1',
              last_message_seq: 5,
              viewer_last_read_seq: 4,
              unread_count: 1,
            },
          },
        },
      }));
    });

    expect(upsertConversation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'conv-1',
        viewer_last_read_seq: 5,
        unread_count: 0,
      }),
      { promote: true },
    );
  });

    it('syncs inbox preview for inactive conversations on message.created', () => {
    const syncConversationPreview = vi.fn();
    const promoteConversationToTop = vi.fn();
    render(
      <Harness
        activeConversationId="conv-active"
        syncConversationPreview={syncConversationPreview}
        promoteConversationToTop={promoteConversationToTop}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, {
        detail: {
          conversation_id: 'conv-other',
          payload: {
            id: 'msg-other',
            conversation_id: 'conv-other',
            body: 'hello from elsewhere',
            is_own: false,
          },
        },
      }));
    });

    expect(syncConversationPreview).toHaveBeenCalledWith(
      'conv-other',
      expect.objectContaining({ id: 'msg-other' }),
      {},
    );
    expect(promoteConversationToTop).toHaveBeenCalledWith('conv-other');
  });

  it('does not mark an incoming message read while the reader is away from the bottom', () => {
    const markConversationReadLive = vi.fn();
    const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      render(
        <Harness
          activeConversationId="conv-1"
          markConversationReadLive={markConversationReadLive}
          threadNearBottom={false}
        />,
      );

      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, {
          detail: {
            conversation_id: 'conv-1',
            payload: {
              id: 'msg-unseen',
              conversation_id: 'conv-1',
              body: 'later',
              is_own: false,
              conversation_seq: 7,
            },
          },
        }));
      });

      expect(markConversationReadLive).not.toHaveBeenCalled();
    } finally {
      focusSpy.mockRestore();
      visibilitySpy.mockRestore();
    }
  });

  it('marks an incoming message read when the thread is at the bottom', () => {
    const markConversationReadLive = vi.fn();
    const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      render(
        <Harness
          activeConversationId="conv-1"
          markConversationReadLive={markConversationReadLive}
          threadNearBottom
        />,
      );

      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, {
          detail: {
            conversation_id: 'conv-1',
            payload: {
              id: 'msg-seen',
              conversation_id: 'conv-1',
              body: 'hi',
              is_own: false,
              conversation_seq: 8,
            },
          },
        }));
      });

      expect(markConversationReadLive).toHaveBeenCalledWith('conv-1', 'msg-seen');
    } finally {
      focusSpy.mockRestore();
      visibilitySpy.mockRestore();
    }
  });

  it('merges late peer and own frames without moving the read marker back', () => {
    const markRead = vi.fn();
    const setMarker = vi.fn();
    const merge = vi.fn();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      render(<Harness activeConversationId="room" mergeMessageIntoThread={merge}
        markConversationReadLive={markRead} setViewerLastReadMessageId={setMarker} />);
      for (const seq of [6, 5, 4, 7]) {
        act(() => {
          window.dispatchEvent(new CustomEvent(CHAT_SOCKET_MESSAGE_CREATED_EVENT, {
            detail: { payload: {
              id: `msg-${seq}`, conversation_id: 'room', conversation_seq: seq, is_own: seq === 4,
            } },
          }));
        });
      }
      expect(merge.mock.calls.map(([item]) => item.id)).toEqual(['msg-6', 'msg-5', 'msg-4', 'msg-7']);
      expect(setMarker.mock.calls.flat()).toEqual(['msg-6', 'msg-7']);
      expect(markRead.mock.calls).toEqual([['room', 'msg-6'], ['room', 'msg-7']]);
    } finally {
      focus.mockRestore();
      visibility.mockRestore();
    }
  });

  it('reloads the active thread incrementally on reconnect even when the list was just loaded', () => {
    const loadConversations = vi.fn();
    const loadMessages = vi.fn();
    render(
      <Harness
        activeConversationId="conv-1"
        buildActiveThreadPollLoadOptions={buildActiveThreadPollLoadOptions}
        initialMessages={[{ id: 'msg-9', conversation_id: 'conv-1' }]}
        lastConversationsLoadAt={Date.now()}
        loadConversations={loadConversations}
        loadMessages={loadMessages}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_STATUS_EVENT, {
        detail: { status: 'connected' },
      }));
    });

    expect(loadMessages).toHaveBeenCalledWith('conv-1', expect.objectContaining({
      afterMessageId: 'msg-9',
    }));
    expect(loadConversations).not.toHaveBeenCalled();
  });

  it('applies task metadata updates without reloading the message thread', () => {
    const loadMessages = vi.fn();
    const upsertConversation = vi.fn();
    render(
      <Harness
        activeConversationId="conv-task"
        loadMessages={loadMessages}
        upsertConversation={upsertConversation}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_CONVERSATION_UPDATED_EVENT, {
        detail: {
          conversation_id: 'conv-task',
          payload: {
            reason: 'task_updated',
            conversation: {
              id: 'conv-task',
              kind: 'task',
              task_id: 'task-1',
              task_title: 'Закрытая задача',
              task_status: 'done',
              task_completed_at: '2026-06-23T14:32:00',
            },
          },
        },
      }));
    });

    expect(upsertConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'conv-task',
        task_status: 'done',
        task_completed_at: '2026-06-23T14:32:00',
      }),
      { promote: false },
    );
    expect(loadMessages).not.toHaveBeenCalled();
  });

  it('pulls newer messages into the open thread when a group change adds a system message', () => {
    const loadMessages = vi.fn();
    render(
      <Harness
        activeConversationId="conv-group"
        buildActiveThreadPollLoadOptions={() => ({ silent: true, afterMessageId: 'm-5', reason: 'poll:active-thread:newer' })}
        loadMessages={loadMessages}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_CONVERSATION_UPDATED_EVENT, {
        detail: {
          conversation_id: 'conv-group',
          payload: { reason: 'member_added', conversation: { id: 'conv-group', kind: 'group', title: 'Группа' } },
        },
      }));
    });

    expect(loadMessages).toHaveBeenCalledWith(
      'conv-group',
      expect.objectContaining({ afterMessageId: 'm-5', reason: 'socket:conversation_updated:newer' }),
    );
  });

  it('keeps the thread untouched for a pin change in the open group', () => {
    const loadMessages = vi.fn();
    render(<Harness activeConversationId="conv-group" loadMessages={loadMessages} />);

    act(() => {
      window.dispatchEvent(new CustomEvent(CHAT_SOCKET_CONVERSATION_UPDATED_EVENT, {
        detail: {
          conversation_id: 'conv-group',
          payload: { reason: 'pinned_message', conversation: { id: 'conv-group', kind: 'group' } },
        },
      }));
    });

    expect(loadMessages).not.toHaveBeenCalled();
  });

  it('refreshes folders after a removal even if the sidebar rerenders during the debounce', () => {
    vi.useFakeTimers();
    try {
      const loadChatFolders = vi.fn();
      const view = render(<Harness loadChatFolders={loadChatFolders} />);
      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_CONVERSATION_REMOVED_EVENT, {
          detail: { conversation_id: 'room' },
        }));
      });
      view.rerender(<Harness loadChatFolders={loadChatFolders} />);
      act(() => vi.advanceTimersByTime(900));
      expect(loadChatFolders).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes folders once after reconnect without relying on a later unread event', () => {
    vi.useFakeTimers();
    try {
      const loadChatFolders = vi.fn();
      render(<Harness loadChatFolders={loadChatFolders} />);
      act(() => {
        for (const status of ['disconnected', 'connected', 'connected']) {
          window.dispatchEvent(new CustomEvent(CHAT_SOCKET_STATUS_EVENT, { detail: { status } }));
        }
      });
      act(() => vi.advanceTimersByTime(900));
      expect(loadChatFolders).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes server folder unread counts on chat.unread.summary (debounced)', () => {
    vi.useFakeTimers();
    try {
      const loadChatFolders = vi.fn().mockResolvedValue([]);
      render(<Harness loadChatFolders={loadChatFolders} />);

      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_UNREAD_SUMMARY_EVENT, {
          detail: { payload: { messages_unread_total: 3 } },
        }));
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_UNREAD_SUMMARY_EVENT, {
          detail: { payload: { messages_unread_total: 4 } },
        }));
      });
      expect(loadChatFolders).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(900);
      });
      expect(loadChatFolders).toHaveBeenCalledTimes(1);
      expect(loadChatFolders).toHaveBeenCalledWith({ silent: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes server folder unread counts on chat.conversation.updated', () => {
    vi.useFakeTimers();
    try {
      const loadChatFolders = vi.fn().mockResolvedValue([]);
      render(<Harness loadChatFolders={loadChatFolders} />);

      act(() => {
        window.dispatchEvent(new CustomEvent(CHAT_SOCKET_CONVERSATION_UPDATED_EVENT, {
          detail: {
            conversation_id: 'conv-9',
            payload: {
              reason: 'updated',
              conversation: { id: 'conv-9', kind: 'direct', unread_count: 2 },
            },
          },
        }));
      });
      act(() => {
        vi.advanceTimersByTime(900);
      });
      expect(loadChatFolders).toHaveBeenCalledTimes(1);
      expect(loadChatFolders).toHaveBeenCalledWith({ silent: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
