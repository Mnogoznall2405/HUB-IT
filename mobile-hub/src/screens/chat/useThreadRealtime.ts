import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { useFocusEffect } from 'expo-router';
import type { ChatConversationSummary, ChatMessage } from '../../api/types';
import {
  applyReactionEnvelope,
  applyReadReceiptDelta,
  mergeMessages,
  messageFromEnvelope,
  resolveChatMessageIsOwn,
} from '../../chat/chatState';
import { chatSocket, shouldUseChatHttpFallback, type ChatSocketStatus } from '../../chat/chatSocket';
import { trackWork } from '../../diagnostics/perfProbes';
import { getActiveNativeChatConversationId } from '../../chat/chatActiveConversation';
import {
  applyTypingParticipant,
  parsePresenceEnvelope,
  parseTypingEnvelope,
} from '../../chat/chatTyping';
import { chatMessageMotionKey, type ChatMessageEnterKind } from '../../components/chat/ChatMessageEnterMotion';
import { useChatAppActive } from '../../chat/useChatAppActive';
import { logChatSocketState } from '../../chat/chatDeviceEvents';
import { logChatDevice } from '../../diagnostics/chatDeviceLog';

/** chatSocket subscriptions for the open thread: status, created/updated/deleted,
 * reactions, typing, presence, plus the 15s HTTP fallback while disconnected. */
export function useThreadRealtime({
  conversationId,
  acknowledge,
  userId,
  offlineMode,
  hasNewer,
  mountedRef,
  markedReadRef,
  knownMessageIdsRef,
  messageAnimationReadyRef,
  messageEnterMotionsRef,
  nearBottomRef,
  loadGenerationRef,
  typingIdleRef,
  typingActiveRef,
  pendingAnchorTimerRef,
  highlightTimerRef,
  uploadControllersRef,
  downloadControllersRef,
  loadInitial,
  syncLatestMessages,
  markRead,
  requestBottomAnchor,
  setMessages,
  setConversation,
  setNewMessageCount,
  setShowJumpToBottom,
}: {
  conversationId: string;
  acknowledge: (messages: ChatMessage[]) => Promise<void>;
  userId?: number;
  offlineMode: boolean;
  /** True while the loaded window is detached from the bottom of history
   * (search jump / mid-history focus): a fresh socket message then must not be
   * merged into the slice — it would land at data[0] next to unrelated items. */
  hasNewer: boolean;
  mountedRef: MutableRefObject<boolean>;
  markedReadRef: MutableRefObject<string>;
  knownMessageIdsRef: MutableRefObject<Set<string>>;
  messageAnimationReadyRef: MutableRefObject<boolean>;
  messageEnterMotionsRef: MutableRefObject<Map<string, ChatMessageEnterKind>>;
  nearBottomRef: MutableRefObject<boolean>;
  loadGenerationRef: MutableRefObject<number>;
  typingIdleRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  typingActiveRef: MutableRefObject<boolean>;
  pendingAnchorTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  highlightTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  uploadControllersRef: MutableRefObject<Map<string, AbortController>>;
  downloadControllersRef: MutableRefObject<Map<string, AbortController>>;
  loadInitial: () => Promise<void>;
  syncLatestMessages: () => Promise<void>;
  markRead: (latest?: ChatMessage | null) => void;
  requestBottomAnchor: () => void;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  setConversation: Dispatch<SetStateAction<ChatConversationSummary | null>>;
  setNewMessageCount: Dispatch<SetStateAction<number>>;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
}) {
  const [status, setStatus] = useState<ChatSocketStatus>(chatSocket.getStatus());
  const [typingParticipants, setTypingParticipants] = useState<Array<{ userId: number; name: string }>>([]);
  // M6: live AI run status line for the open conversation (chat.ai.run.updated).
  const [aiRunStatus, setAiRunStatus] = useState<{ botTitle: string; statusText: string; status: string } | null>(null);
  const connectedOnceRef = useRef(chatSocket.getStatus() === 'connected');
  const incomingTypingTimeoutsRef = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  // Socket handlers read the detached-window flag through a ref so a hasNewer
  // flip does not re-subscribe the conversation.
  const hasNewerRef = useRef(hasNewer);
  hasNewerRef.current = hasNewer;

  useEffect(() => {
    mountedRef.current = true;
    markedReadRef.current = '';
    void loadInitial();
    if (offlineMode) {
      setStatus('offline');
      return () => {
        mountedRef.current = false;
        loadGenerationRef.current += 1;
        incomingTypingTimeoutsRef.current.forEach((timer) => clearTimeout(timer));
        incomingTypingTimeoutsRef.current.clear();
        // An in-place conversationId switch keeps this state — drop the stale
        // typing line and AI status along with their timers.
        setTypingParticipants([]);
        setAiRunStatus(null);
        if (typingIdleRef.current) clearTimeout(typingIdleRef.current);
        if (pendingAnchorTimerRef.current) clearTimeout(pendingAnchorTimerRef.current);
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      };
    }
    chatSocket.subscribeConversation(conversationId);
    void chatSocket.connect();

    const offStatus = chatSocket.on('status', (next) => {
      const nextStatus = next as ChatSocketStatus;
      logChatSocketState(nextStatus);
      setStatus(nextStatus);
      if (nextStatus !== 'connected') return;
      // AppLifecycle disconnects with clearSubscriptions when the Chat tab is
      // left: this screen stays mounted, so the room subscription must be
      // re-armed on every reconnect, not only in the mount effect.
      chatSocket.subscribeConversation(conversationId);
      if (connectedOnceRef.current) void syncLatestMessages();
      else connectedOnceRef.current = true;
    });
    // The socket can reconnect while this room is offline and unsubscribed.
    // connect() is a no-op for an open socket. loadInitial already fills the gap.
    const currentStatus = chatSocket.getStatus();
    setStatus(currentStatus);
    if (currentStatus === 'connected') connectedOnceRef.current = true;
    const applyCreated = (envelope: unknown) => {
      const message = messageFromEnvelope(envelope);
      if (!message || message.conversation_id !== conversationId) return;
      // A replayed create is the original lean snapshot, not an edit. It must
      // not replace newer receipts or trigger a second read/scroll.
      if (knownMessageIdsRef.current.has(message.id)) return;
      // An own echo can be the only confirmation if the HTTP response is lost.
      void acknowledge([message]).catch(() => undefined);
      if (
        messageAnimationReadyRef.current
        && nearBottomRef.current
        && resolveChatMessageIsOwn(message, userId) !== true
      ) {
        messageEnterMotionsRef.current.set(chatMessageMotionKey(message), 'incoming');
      }
      knownMessageIdsRef.current.add(message.id);
      // Detached history window (hasNewer — a mid-history slice reached via a
      // search jump): merging would pin the fresh message at data[0] next to
      // unrelated older items. It only counts towards jump-to-bottom; the gap
      // is fetched by jumpToBottom/loadNewer. Attached == nearBottom && !hasNewer,
      // same invariant the scroll handler uses.
      const detached = hasNewerRef.current;
      if (!detached) {
        setMessages((current) => {
          const done = trackWork('thread-apply');
          try { return mergeMessages(current, message, userId); } finally { done(); }
        });
      }
      // A stacked (non-top) thread screen still receives room events: without
      // the active-conversation check it would mark messages read while the
      // user cannot actually see them.
      if (
        !detached
        && nearBottomRef.current
        && getActiveNativeChatConversationId() === conversationId
      ) {
        requestBottomAnchor();
        markRead(message);
      }
      else {
        setNewMessageCount((current) => current + 1);
        setShowJumpToBottom(true);
      }
    };
    const applyExisting = (envelope: unknown) => {
      const message = messageFromEnvelope(envelope);
      if (!message || message.conversation_id !== conversationId) return;
      // Keep the newer version ahead of an in-flight lean HTTP ACK.
      void acknowledge([message]).catch(() => undefined);
      // Edits/deletes only patch the loaded window: inserting a message the
      // user never loaded would place a stray bubble outside its page context.
      setMessages((current) => (
        current.some((item) => item.id === message.id)
          ? mergeMessages(current, message, userId)
          : current
      ));
    };
    const offCreated = chatSocket.on('chat.message.created', applyCreated);
    const offUpdated = chatSocket.on('chat.message.updated', applyExisting);
    const offDeleted = chatSocket.on('chat.message.deleted', applyExisting);
    const offReaction = chatSocket.on('chat.message.reaction', (envelope: unknown) => {
      setMessages((current) => applyReactionEnvelope(current, envelope).items);
    });
    // M1: room read receipts update the loaded window in place — no refetch.
    const offMessageRead = chatSocket.on('chat.message.read', (envelope: unknown) => {
      const event = envelope as { conversation_id?: string; payload?: Record<string, unknown> };
      const payload = event?.payload || {};
      const eventConversationId = String(payload.conversation_id || event?.conversation_id || '').trim();
      if (eventConversationId !== conversationId) return;
      setMessages((current) => applyReadReceiptDelta(current, payload, userId));
    });
    // M6: AI run lifecycle for this conversation → header status line; a
    // terminal event also triggers the message catch-up in case the reply
    // message event raced ahead of the status update.
    const offAiRun = chatSocket.on('chat.ai.run.updated', (envelope: unknown) => {
      const event = envelope as { conversation_id?: string; payload?: Record<string, unknown> };
      const payload = event?.payload || {};
      const eventConversationId = String(payload.conversation_id || event?.conversation_id || '').trim();
      if (eventConversationId !== conversationId) return;
      const aiStatus = String(payload.status || '').trim();
      const botTitle = String(payload.bot_title || '').trim();
      const statusText = String(payload.status_text || '').trim();
      const terminal = ['completed', 'failed', 'cancelled', 'succeeded', 'expired'].includes(aiStatus);
      if (!terminal) {
        setAiRunStatus({ botTitle, statusText, status: aiStatus });
      } else {
        setAiRunStatus(null);
        void syncLatestMessages();
      }
    });
    const applyTyping = (envelope: unknown) => {
      const parsed = parseTypingEnvelope(envelope);
      if (!parsed || parsed.conversationId !== conversationId || parsed.userId === Number(userId || 0)) {
        return;
      }
      const existing = incomingTypingTimeoutsRef.current.get(parsed.userId);
      if (existing) clearTimeout(existing);
      setTypingParticipants((current) => applyTypingParticipant(
        current,
        { userId: parsed.userId, name: parsed.name || 'Участник' },
        parsed.isTyping,
      ));
      if (parsed.isTyping) {
        incomingTypingTimeoutsRef.current.set(parsed.userId, setTimeout(() => {
          setTypingParticipants((current) => applyTypingParticipant(
            current,
            { userId: parsed.userId, name: parsed.name || 'Участник' },
            false,
          ));
          incomingTypingTimeoutsRef.current.delete(parsed.userId);
        }, parsed.expiresInMs));
      } else {
        incomingTypingTimeoutsRef.current.delete(parsed.userId);
      }
    };
    const offTypingStarted = chatSocket.on('chat.typing.started', applyTyping);
    const offTypingStopped = chatSocket.on('chat.typing.stopped', applyTyping);
    const offPresence = chatSocket.on('chat.presence.updated', (envelope: unknown) => {
      const parsed = parsePresenceEnvelope(envelope);
      if (!parsed) return;
      setConversation((current) => {
        if (!current) return current;
        if (current.direct_peer?.id === parsed.userId) {
          return { ...current, direct_peer: { ...current.direct_peer, presence: parsed.presence } };
        }
        // Presence frames for non-members must not allocate a new conversation
        // object — each one would re-render the whole thread screen.
        if (!current.members?.some((member) => member.user.id === parsed.userId)) return current;
        const members = current.members.map((member) => (
          member.user.id === parsed.userId
            ? { ...member, user: { ...member.user, presence: parsed.presence } }
            : member
        ));
        return {
          ...current,
          members,
          online_member_count: members.length === current.member_count
            ? members.filter(member => member.user.presence?.is_online).length
            : current.online_member_count,
        };
      });
    });

    return () => {
      mountedRef.current = false;
      loadGenerationRef.current += 1;
      incomingTypingTimeoutsRef.current.forEach((timer) => clearTimeout(timer));
      incomingTypingTimeoutsRef.current.clear();
      // An in-place conversationId switch keeps this state — reset it here so
      // the next conversation does not inherit the typing line / AI status.
      setTypingParticipants([]);
      setAiRunStatus(null);
      if (typingIdleRef.current) clearTimeout(typingIdleRef.current);
      if (pendingAnchorTimerRef.current) clearTimeout(pendingAnchorTimerRef.current);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      // Persisted uploads belong to the session delivery host.
      uploadControllersRef.current.clear();
      downloadControllersRef.current.forEach((controller) => controller.abort());
      downloadControllersRef.current.clear();
      if (typingActiveRef.current) chatSocket.sendTyping(conversationId, false);
      typingActiveRef.current = false;
      offStatus();
      offCreated();
      offUpdated();
      offDeleted();
      offReaction();
      offMessageRead();
      offAiRun();
      offTypingStarted();
      offTypingStopped();
      offPresence();
      chatSocket.unsubscribeConversation(conversationId);
    };
  }, [acknowledge, conversationId, loadInitial, markRead, offlineMode, requestBottomAnchor, syncLatestMessages, userId]);

  // Focus-scoped: pushed-over thread screens stay mounted — without this gate
  // every stacked screen would keep its own 15s poller while disconnected.
  // S11: the poll also pauses while the app is backgrounded or inactive; on
  // return the effect restarts and syncs immediately.
  const appActive = useChatAppActive();
  useFocusEffect(useCallback(() => {
    if (offlineMode || !appActive || !shouldUseChatHttpFallback(status)) return undefined;
    // On the first online render, status may still contain the previous 'offline'.
    if (chatSocket.getStatus() !== status) return undefined;
    const syncIfActive = () => {
      if (getActiveNativeChatConversationId() === conversationId) void syncLatestMessages();
    };
    syncIfActive();
    const timer = setInterval(syncIfActive, 15_000);
    return () => clearInterval(timer);
  }, [appActive, conversationId, offlineMode, status, syncLatestMessages]));

  // Device log: how long this conversation stayed open (keyed on the id only).
  useEffect(() => {
    const openedAt = Date.now();
    return () => { logChatDevice('thread_close', { ms: Date.now() - openedAt }); };
  }, [conversationId]);

  return { status, typingParticipants, aiRunStatus };
}
