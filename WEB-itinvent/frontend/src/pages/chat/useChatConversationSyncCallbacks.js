import { useCallback } from 'react';
import { mergeThreadActionCard } from '../../lib/chat/chatSendAck';

import {
  applyReadReceiptDeltaToMessages,
  countUnreadIncomingAfterMarker,
  getMessageIndexById,
  getMessagePreview,
  sortSidebarConversations,
} from '../../components/chat/chatHelpers';

// Presence is broadcast to multiple lists; most of them don't contain this user.
function mapChanged(items, patch) {
  if (!Array.isArray(items)) return items;
  let next = items;
  for (let index = 0; index < items.length; index += 1) {
    const updated = patch(items[index]);
    if (updated === items[index]) continue;
    if (next === items) next = items.slice();
    next[index] = updated;
  }
  return next;
}

export function patchConversationWithPresence(conversation, userId, presence) {
  const normalizedUserId = Number(userId || 0);
  if (!Number.isFinite(normalizedUserId) || normalizedUserId <= 0 || !presence) {
    return conversation;
  }
  if (!conversation || typeof conversation !== 'object') return conversation;

  const isPeer = conversation.kind === 'direct' && Number(conversation.direct_peer?.id) === normalizedUserId;
  const patchMember = member => Number(member?.user?.id) === normalizedUserId
    ? { ...member, user: { ...member.user, presence } }
    : member;
  const members = mapChanged(conversation.members, patchMember);
  const preview = mapChanged(conversation.member_preview, patchMember);
  if (!isPeer && members === conversation.members && preview === conversation.member_preview) return conversation;
  const next = { ...conversation };
  if (isPeer) next.direct_peer = { ...conversation.direct_peer, presence };
  if (members !== conversation.members) next.members = members;
  if (preview !== conversation.member_preview) next.member_preview = preview;
  if (members !== conversation.members && members.length === Number(conversation.member_count)) {
    next.online_member_count = members.filter(member => member?.user?.presence?.is_online).length;
  }
  return next;
}

export default function useChatConversationSyncCallbacks({
  messagesRef,
  patchGroupPresence,
  patchSearchConversations,
  patchSearchPersonPresence,
  setConversationDetailsById,
  setConversations,
  setMessageReadsItems,
  setMessages,
  upsertSearchConversation,
}) {
  const syncConversationPreview = useCallback((conversationId, lastMessage, overrides = {}, { alreadyRendered = false } = {}) => {
    const id = String(conversationId || '').trim();
    if (!id || !lastMessage) return false;
    const hasExplicitUnread = Object.prototype.hasOwnProperty.call(overrides || {}, 'unread_count');
    const seq = Number(lastMessage.conversation_seq);
    const hasSeq = Number.isFinite(seq) && seq > 0;
    let matched = false;
    setConversations((current) => mapChanged(current, (item) => {
      if (String(item?.id || '').trim() !== id) return item;
      matched = true;
      const previousSeq = Number(item.last_message_seq);
      const incrementUnread = !alreadyRendered && !hasExplicitUnread && !lastMessage.is_own
        && !lastMessage.edited_at && !lastMessage.is_deleted
        && !(hasSeq && (seq === previousSeq || seq <= Number(item.viewer_last_read_seq)));
      const unread = Number(item.unread_count || 0);
      // A late arrival still counts, but its preview and read overrides belong to an older tip.
      if (hasSeq && seq < previousSeq) {
        return incrementUnread ? { ...item, unread_count: unread + 1 } : item;
      }
      const nextUnread = hasExplicitUnread
        ? Math.max(0, Number(overrides.unread_count) || 0)
        : unread + (incrementUnread ? 1 : 0);
      return {
        ...item,
        ...(hasSeq ? { last_message_seq: seq, last_message_id: lastMessage.id } : {}),
        last_message_at: lastMessage?.created_at || item.last_message_at,
        updated_at: lastMessage?.created_at || item.updated_at,
        last_message_preview: getMessagePreview(lastMessage),
        last_message_is_own: Boolean(lastMessage?.is_own),
        last_message_delivery_status: lastMessage?.is_own
          ? (
            String(lastMessage?.optimisticStatus || '').trim() === 'failed'
              ? null
              : (String(lastMessage?.delivery_status || '').trim() || 'sent')
          )
          : null,
        ...overrides,
        unread_count: nextUnread,
      };
    }));
    return matched;
  }, [setConversations]);

  const syncConversationUnreadState = useCallback((conversationId, readMessageId) => {
    const normalizedConversationId = String(conversationId || '').trim();
    const normalizedReadMessageId = String(readMessageId || '').trim();
    if (!normalizedConversationId) return;
    const nextUnreadCount = countUnreadIncomingAfterMarker(messagesRef.current, normalizedReadMessageId);
    setConversations((current) => current.map((item) => (
      item.id === normalizedConversationId
        ? {
            ...item,
            unread_count: nextUnreadCount,
          }
        : item
    )));
  }, [messagesRef, setConversations]);

  const promoteConversationToTop = useCallback(() => {
    setConversations((current) => sortSidebarConversations(current));
  }, [setConversations]);

  const patchThreadMessage = useCallback((messageId, patch) => {
    const normalizedMessageId = String(messageId || '').trim();
    if (!normalizedMessageId || !patch || typeof patch !== 'object') return;
    setMessages((current) => current.map((item) => {
      if (String(item?.id || '').trim() !== normalizedMessageId) return item;
      if (!('action_card' in patch)) return { ...item, ...patch };
      const card = mergeThreadActionCard(item.action_card, patch.action_card, { deleted: item.is_deleted });
      return { ...item, ...patch, action_card: card };
    }));
  }, [setMessages]);

  const upsertConversation = useCallback((conversation, { promote = false } = {}) => {
    if (!conversation?.id) return;
    const normalizedConversationId = String(conversation.id).trim();
    setConversations((current) => {
      const index = current.findIndex((item) => item.id === normalizedConversationId);
      const next = index >= 0
        ? current.map((item) => (item.id === normalizedConversationId ? conversation : item))
        : [conversation, ...current];
      return sortSidebarConversations(next);
    });
    upsertSearchConversation(conversation);
    setConversationDetailsById((current) => {
      const existing = current[normalizedConversationId];
      if (!existing) return current;
      return {
        ...current,
        [normalizedConversationId]: {
          ...existing,
          ...conversation,
          member_preview: Array.isArray(conversation?.member_preview)
            ? conversation.member_preview
            : (existing.member_preview || []),
          members: Array.isArray(conversation?.members) ? conversation.members : existing.members,
        },
      };
    });
  }, [setConversationDetailsById, setConversations, upsertSearchConversation]);

  const applyMessageReadDelta = useCallback((payload) => {
    const messageId = String(payload?.message_id || '').trim();
    if (!messageId) return;
    const list = Array.isArray(messagesRef.current) ? messagesRef.current : [];
    const readIndex = getMessageIndexById(list, messageId);
    const lastIndex = list.length - 1;
    const lastMessage = lastIndex >= 0 ? list[lastIndex] : null;
    const conversationId = String(lastMessage?.conversation_id || '').trim();
    const nextReadByCount = Number(payload?.read_by_count);
    const nextDeliveryStatus = String(payload?.delivery_status || '').trim();
    const markAsRead = nextDeliveryStatus === 'read'
      || (Number.isFinite(nextReadByCount) && nextReadByCount > 0);

    setMessages((current) => applyReadReceiptDeltaToMessages(current, payload));

    if (
      markAsRead
      && conversationId
      && lastMessage?.is_own
      && readIndex >= 0
      && readIndex >= lastIndex
    ) {
      setConversations((current) => current.map((item) => (
        item.id === conversationId && item.kind === 'direct' && item.last_message_is_own
          ? {
              ...item,
              last_message_delivery_status: 'read',
            }
          : item
      )));
    }
  }, [messagesRef, setConversations, setMessages]);

  const updatePresenceInCollections = useCallback((userId, presence) => {
    const normalizedUserId = Number(userId || 0);
    if (!Number.isFinite(normalizedUserId) || normalizedUserId <= 0 || !presence) return;

    const patch = conversation => patchConversationWithPresence(conversation, normalizedUserId, presence);
    setConversations(current => mapChanged(current, patch));
    setConversationDetailsById((current) => {
      let next = current;
      for (const [id, item] of Object.entries(current)) {
        const updated = patch(item);
        if (updated === item) continue;
        if (next === current) next = { ...current };
        next[id] = updated;
      }
      return next;
    });
    patchSearchConversations(patch);
    patchSearchPersonPresence(normalizedUserId, presence);
    patchGroupPresence(normalizedUserId, presence);
    setMessageReadsItems((current) => mapChanged(current, (item) => (
      Number(item?.user?.id || 0) === normalizedUserId
        ? {
            ...item,
            user: {
              ...item.user,
              presence,
            },
          }
        : item
    )));
  }, [
    patchGroupPresence,
    patchSearchConversations,
    patchSearchPersonPresence,
    setConversationDetailsById,
    setConversations,
    setMessageReadsItems,
  ]);

  return {
    applyMessageReadDelta,
    patchThreadMessage,
    promoteConversationToTop,
    syncConversationPreview,
    syncConversationUnreadState,
    updatePresenceInCollections,
    upsertConversation,
  };
}
