import type { ChatConversationSummary, ChatMessage } from '../api/types';
import {
  normalizeChatConversation,
  normalizeChatMessage,
  normalizeChatReactions,
} from './chatModels';

function timestamp(value: string | null | undefined): number {
  const parsed = new Date(value || 0).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Room broadcasts force `is_own: false` for peers. If the sender also
 * receives that event, trusting the flag flips their bubble to the incoming
 * side. Sender id vs current user is the source of truth.
 */
export function resolveChatMessageIsOwn(
  message: Pick<ChatMessage, 'is_own' | 'sender_user_id' | 'sender'>,
  currentUserId?: number | string | null,
): boolean | undefined {
  const senderId = Number(message.sender_user_id || message.sender?.id || 0);
  const viewerId = Number(currentUserId || 0);
  if (senderId > 0 && viewerId > 0) {
    return senderId === viewerId;
  }
  if (typeof message.is_own === 'boolean') return message.is_own;
  return undefined;
}

export function findLatestIncomingMessage(
  messages: ChatMessage[],
  currentUserId?: number | string | null,
): ChatMessage | null {
  return (Array.isArray(messages) ? messages : []).find((message) => (
    !message.local_status && resolveChatMessageIsOwn(message, currentUserId) !== true
  )) || null;
}

function canGroupMessages(left?: ChatMessage, right?: ChatMessage, leftTime?: number, rightTime?: number): boolean {
  if (!left || !right || left.is_deleted || right.is_deleted) return false;
  if (left.kind === 'system' || right.kind === 'system') return false;
  if (left.sender_user_id !== right.sender_user_id) return false;
  return Math.abs((leftTime ?? timestamp(left.created_at)) - (rightTime ?? timestamp(right.created_at))) <= 5 * 60 * 1000;
}

function groupPosition(connectsToNewer: boolean, connectsToOlder: boolean): 'single' | 'first' | 'middle' | 'last' {
  if (connectsToOlder && connectsToNewer) return 'middle';
  if (connectsToNewer) return 'first';
  if (connectsToOlder) return 'last';
  return 'single';
}

export function getMessageGroupPosition(
  messages: ChatMessage[],
  index: number,
): ReturnType<typeof groupPosition> {
  const message = messages[index];
  if (!message) return 'single';
  // The native thread array is newest-first because FlatList is inverted.
  const connectsToNewer = canGroupMessages(message, messages[index - 1])
    && !shouldShowMessageDateSeparator(messages, index - 1);
  const connectsToOlder = canGroupMessages(message, messages[index + 1])
    && !shouldShowMessageDateSeparator(messages, index);
  return groupPosition(connectsToNewer, connectsToOlder);
}

export function shouldShowMessageDateSeparator(messages: ChatMessage[], index: number): boolean {
  const message = messages[index];
  if (!message?.created_at) return false;
  const olderMessage = messages[index + 1];
  if (!olderMessage?.created_at) return true;
  return new Date(message.created_at).toDateString() !== new Date(olderMessage.created_at).toDateString();
}

export function formatChatThreadDate(value?: string | null): string {
  return formatThreadDay(new Date(value || 0), new Date());
}

function formatThreadDay(date: Date, today: Date): string {
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Сегодня';
  if (date.toDateString() === yesterday.toDateString()) return 'Вчера';
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

export type ChatThreadRowDecoration = {
  showDate: boolean;
  dateLabel: string;
  groupPosition: ReturnType<typeof getMessageGroupPosition>;
  unreadBoundary: boolean;
};

type CachedThreadRow = {
  createdAt: ChatMessage['created_at'];
  today: string;
  time: number;
  day: string;
  dateLabel: string;
  row?: ChatThreadRowDecoration;
};

// One cache per screen. No neighbour references: removed messages can be collected.
export type ChatThreadRowCache = WeakMap<ChatMessage, CachedThreadRow>;

export function chatThreadDayKey(now = new Date()): string {
  return `${now.toDateString()}:${now.getTimezoneOffset()}`;
}

export function buildChatThreadRowDecorations(
  messages: ChatMessage[],
  unreadBoundaryId?: string | null,
  cache?: ChatThreadRowCache,
): ChatThreadRowDecoration[] {
  if (!messages.length) return [];
  const boundaryId = String(unreadBoundaryId || '').trim();
  const now = new Date();
  const today = chatThreadDayKey(now);
  const labelsByDay = new Map<string, string>();
  function readDate(item: ChatMessage): CachedThreadRow {
    const cached = cache?.get(item);
    if (cached && cached.createdAt === item.created_at && cached.today === today) return cached;
    const date = new Date(item.created_at || 0);
    const day = date.toDateString();
    let dateLabel = labelsByDay.get(day);
    if (dateLabel === undefined) {
      dateLabel = formatThreadDay(date, now);
      labelsByDay.set(day, dateLabel);
    }
    const entry = { createdAt: item.created_at, today, time: date.getTime() || 0, day, dateLabel };
    cache?.set(item, entry);
    return entry;
  }

  // Grouping is symmetric: each adjacent pair needs only one comparison.
  const rows = new Array<ChatThreadRowDecoration>(messages.length);
  let current = readDate(messages[0]);
  let connectsToNewer = false;
  for (let index = 0; index < messages.length; index += 1) {
    const item = messages[index];
    const older = messages[index + 1];
    const next = older && readDate(older);
    const unreadBoundary = Boolean(boundaryId && item.id === boundaryId);
    const connectsToOlder = Boolean(
      next
      && !unreadBoundary
      && current.day === next.day
      && canGroupMessages(item, older, current.time, next.time),
    );
    const position = groupPosition(connectsToNewer, connectsToOlder);
    const showDate = Boolean(item.created_at && (!older?.created_at || current.day !== next?.day));
    let row = current.row;
    if (!row || row.showDate !== showDate || row.groupPosition !== position || row.unreadBoundary !== unreadBoundary) {
      row = { showDate, dateLabel: current.dateLabel, groupPosition: position, unreadBoundary };
      current.row = row;
    }
    rows[index] = row;
    connectsToNewer = connectsToOlder;
    current = next;
  }
  return rows;
}

export function getUnreadBoundaryMessageId(
  messages: ChatMessage[],
  viewerLastReadMessageId?: string | null,
): string | null {
  const lastReadId = String(viewerLastReadMessageId || '').trim();
  if (!lastReadId) return null;
  const lastReadIndex = messages.findIndex((message) => message.id === lastReadId);
  if (lastReadIndex <= 0) return null;
  return messages[lastReadIndex - 1]?.id || null;
}

/** Fields explicitly set to `undefined` (or simply absent on a sparse
 * normalized patch) must not erase the stored value on merge. */
function mergeMessagePatch(previous: ChatMessage, patch: ChatMessage): ChatMessage {
  const next = { ...(previous as Record<string, unknown>) };
  (Object.keys(patch) as Array<keyof ChatMessage>).forEach((key) => {
    const value = patch[key];
    if (value !== undefined) next[key] = value;
  });
  return next as ChatMessage;
}

export function mergeMessages(
  current: ChatMessage[],
  incoming: ChatMessage | ChatMessage[],
  currentUserId?: number,
): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  const addMessage = (message: ChatMessage) => {
    const id = String(message?.id || '').trim();
    if (!id) return;
    const previous = byId.get(id);
    const merged = previous && previous !== message ? mergeMessagePatch(previous, message) : message;
    const isOwn = resolveChatMessageIsOwn(merged, currentUserId);
    const next = merged.is_own === isOwn ? merged : { ...merged, is_own: isOwn };
    // Preserve object identity so unchanged bubbles and downstream caches can skip work.
    byId.set(id, previous && Object.keys(next).every((key) => (
      Object.is(previous[key as keyof ChatMessage], next[key as keyof ChatMessage])
    )) ? previous : next);
  };
  current.forEach(addMessage);
  (Array.isArray(incoming) ? incoming : [incoming]).forEach(addMessage);
  const authoritativeClientIds = new Set(
    [...byId.values()]
      .filter((message) => !String(message.id).startsWith('pending:'))
      .map((message) => String(message.client_message_id || '').trim())
      .filter(Boolean),
  );
  [...byId.entries()].forEach(([id, message]) => {
    const clientMessageId = String(message.client_message_id || '').trim();
    if (id.startsWith('pending:') && clientMessageId && authoritativeClientIds.has(clientMessageId)) {
      byId.delete(id);
    }
  });
  const result = [...byId.values()].sort((a, b) => {
    const leftLocal = Boolean(a.local_status);
    const rightLocal = Boolean(b.local_status);
    if (leftLocal !== rightLocal) return leftLocal ? -1 : 1;
    const leftSeq = Number(a.conversation_seq || 0);
    const rightSeq = Number(b.conversation_seq || 0);
    if (leftSeq > 0 && rightSeq > 0 && leftSeq !== rightSeq) return rightSeq - leftSeq;
    const byTime = timestamp(b.created_at) - timestamp(a.created_at);
    return byTime || String(b.id).localeCompare(String(a.id));
  });
  return result.length === current.length && result.every((message, index) => message === current[index])
    ? current
    : result;
}

export function messageFromEnvelope(envelope: unknown): ChatMessage | null {
  const payload = (envelope as { payload?: Record<string, unknown> })?.payload;
  if (!payload) return null;
  const candidate = payload.message || payload;
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const withConversation = {
      ...(candidate as Record<string, unknown>),
      conversation_id: (candidate as Record<string, unknown>).conversation_id || payload.conversation_id,
    };
    return normalizeChatMessage(withConversation);
  }
  return null;
}

/**
 * `chat.message.read` realtime delta, mirroring the web
 * `applyReadReceiptDeltaToMessages`: a non-read delta patches only the target
 * message; a read receipt marks every own message at-or-older than the target
 * (in a newest-first list those sit at index >= target index).
 */
export function applyReadReceiptDelta(
  current: ChatMessage[],
  payload: unknown,
  currentUserId?: number,
): ChatMessage[] {
  const list = Array.isArray(current) ? current : [];
  const source = payload && typeof payload === 'object'
    ? (payload as { payload?: Record<string, unknown> }).payload || (payload as Record<string, unknown>)
    : {};
  const messageId = String(source.message_id || '').trim();
  if (!messageId) return list;
  const readIndex = list.findIndex((item) => String(item?.id || '').trim() === messageId);
  if (readIndex < 0) return list;
  const rawReadByCount = source.read_by_count;
  const hasReadByCount = rawReadByCount !== undefined && rawReadByCount !== null
    && Number.isFinite(Number(rawReadByCount));
  const nextReadByCount = hasReadByCount ? Math.max(0, Number(rawReadByCount)) : undefined;
  const nextDeliveryStatus = String(source.delivery_status || '').trim();
  // A receipt emitted by *my* other session (reader_user_id === me) only means
  // I marked someone else's message read — it never read my own messages, so
  // the own-message cascade must not run.
  const readerUserId = Number(source.reader_user_id || source.user_id || 0);
  const isOwnReadEvent = Number.isFinite(readerUserId) && readerUserId > 0
    && Number(currentUserId || 0) > 0 && readerUserId === Number(currentUserId);
  const markAsRead = !isOwnReadEvent
    && (nextDeliveryStatus === 'read' || (nextReadByCount ?? 0) > 0);

  if (!markAsRead) {
    let changed = false;
    const items = list.map((item, index) => {
      if (index !== readIndex) return item;
      const readByCount = nextReadByCount ?? item.read_by_count;
      const deliveryStatus = (nextDeliveryStatus === 'read' || nextDeliveryStatus === 'sent'
        ? nextDeliveryStatus
        : item.delivery_status) as ChatMessage['delivery_status'];
      if (readByCount === item.read_by_count && deliveryStatus === item.delivery_status) return item;
      changed = true;
      return { ...item, read_by_count: readByCount, delivery_status: deliveryStatus };
    });
    return changed ? items : list;
  }

  let changed = false;
  const items = list.map((item, index) => {
    if (index < readIndex || resolveChatMessageIsOwn(item, currentUserId) !== true) return item;
    const readByCount = nextReadByCount === undefined
      ? item.read_by_count
      : Math.max(Number(item.read_by_count || 0), nextReadByCount);
    if (item.delivery_status === 'read' && readByCount === item.read_by_count) return item;
    changed = true;
    return { ...item, read_by_count: readByCount, delivery_status: 'read' as const };
  });
  return changed ? items : list;
}

export function applyReactionEnvelope(
  current: ChatMessage[],
  envelope: unknown,
): { items: ChatMessage[]; handled: boolean } {
  const payload = (envelope as { payload?: Record<string, unknown> })?.payload || {};
  const messageId = String(payload.message_id || '').trim();
  const conversationId = String(payload.conversation_id || '').trim();
  if (!messageId || !Array.isArray(payload.reactions)) {
    return { items: current, handled: false };
  }
  let handled = false;
  const items = current.map((message) => {
    if (message.id !== messageId || (conversationId && message.conversation_id !== conversationId)) {
      return message;
    }
    handled = true;
    return { ...message, reactions: normalizeChatReactions(payload.reactions) };
  });
  return { items, handled };
}

export function toggleReactionOptimistic(
  reactions: ChatMessage['reactions'],
  emoji: string,
  currentUserId?: number,
): NonNullable<ChatMessage['reactions']> {
  const current = [...(reactions || [])];
  const index = current.findIndex((reaction) => reaction.emoji === emoji);
  if (index < 0) {
    return [...current, {
      emoji,
      count: 1,
      user_ids: currentUserId ? [currentUserId] : undefined,
      reacted_by_me: true,
    }];
  }

  const reaction = current[index];
  if (reaction.reacted_by_me) {
    const nextCount = Math.max(0, reaction.count - 1);
    if (nextCount === 0) return current.filter((_, itemIndex) => itemIndex !== index);
    current[index] = {
      ...reaction,
      count: nextCount,
      user_ids: reaction.user_ids?.filter((id) => id !== currentUserId),
      reacted_by_me: false,
    };
    return current;
  }

  current[index] = {
    ...reaction,
    count: reaction.count + 1,
    user_ids: currentUserId && !reaction.user_ids?.includes(currentUserId)
      ? [...(reaction.user_ids || []), currentUserId]
      : reaction.user_ids,
    reacted_by_me: true,
  };
  return current;
}

export function clearConversationUnread(
  current: ChatConversationSummary[],
  conversationId?: string | null,
): ChatConversationSummary[] {
  const id = String(conversationId || '').trim();
  if (!id || !Array.isArray(current) || !current.length) return current;
  let changed = false;
  const items = current.map((item) => {
    if (String(item.id) !== id || !Number(item.unread_count || 0)) return item;
    changed = true;
    return { ...item, unread_count: 0 };
  });
  return changed ? items : current;
}

// Only holes observed since the last inbox snapshot can be fresh late deliveries.
// Keep ranges per immutable row, not per conversation id (different users/search views).
type SequenceGap = [number, number];
const pendingCreates = new WeakMap<ChatConversationSummary, SequenceGap[]>();
const MAX_PENDING_GAPS = 64;

export function applyConversationEnvelope(
  current: ChatConversationSummary[],
  envelope: unknown,
  currentUserId?: number | string | null,
  activeConversationId?: string | null,
): { items: ChatConversationSummary[]; handled: boolean } {
  const event = envelope as { type?: string; payload?: Record<string, unknown> } | null;
  const payload = event?.payload || {};
  const snapshot = (payload.conversation || payload.item) as Record<string, unknown> | undefined;
  const conversation = normalizeChatConversation(snapshot);
  const message = messageFromEnvelope(envelope);
  const conversationId = String(
    conversation?.id || payload.conversation_id || message?.conversation_id || '',
  ).trim();
  if (!conversationId) return { items: current, handled: false };

  const index = current.findIndex((item) => String(item.id) === conversationId);
  if (index < 0 && !conversation?.id) return { items: current, handled: false };

  const previous = index >= 0 ? current[index] : ({ id: conversationId } as ChatConversationSummary);
  const previousSeq = Number(previous.last_message_seq || 0);
  const next: ChatConversationSummary = { ...previous, ...(conversation || {}) };
  // Partial snapshots only carry the fields they explicitly set; normalized
  // defaults for absent keys must not clobber the existing row.
  if (conversation && snapshot && index >= 0) {
    for (const field of Object.keys(previous) as (keyof ChatConversationSummary)[]) {
      if (!Object.prototype.hasOwnProperty.call(snapshot, field)) Object.assign(next, { [field]: previous[field] });
    }
    next.viewer_last_read_seq = Math.max(previous.viewer_last_read_seq || 0, next.viewer_last_read_seq || 0);
  }
  const isCreate = event?.type === 'chat.message.created';
  const snapshotSeq = Number(conversation?.last_message_seq || 0);
  const staleSnapshot = conversation && (
    snapshotSeq < previousSeq || (isCreate && previousSeq > 0 && snapshotSeq === previousSeq)
  );
  if (staleSnapshot) {
    next.last_message_id = previous.last_message_id;
    next.last_message_seq = previous.last_message_seq;
    next.last_message_preview = previous.last_message_preview;
    next.last_message_at = previous.last_message_at;
    next.unread_count = previous.unread_count;
    next.unread_mention_count = previous.unread_mention_count;
  }
  const isActiveConversation = String(activeConversationId || '').trim() === conversationId;
  // Only an explicit numeric badge is authoritative. Partial metadata keeps the
  // previous count and the hole tracking built since the last full snapshot.
  const hasBadge = Boolean(conversation && !staleSnapshot && Number.isFinite(snapshot?.unread_count));
  if (conversation && !hasBadge) next.unread_count = previous.unread_count || 0;
  let gaps: SequenceGap[] = hasBadge ? [] : pendingCreates.get(previous) || [];
  // A fresh snapshot already accounts for everything up to its own sequence;
  // only holes above that coverage can be genuine late deliveries.
  const coveredSeq = hasBadge ? Math.max(previousSeq, snapshotSeq) : previousSeq;
  if (message) {
    const incomingSeq = Number(message.conversation_seq || 0);
    const previousTime = timestamp(previous.last_message_at);
    const incomingTime = timestamp(message.created_at);
    const advancesConversation = incomingSeq > 0
      ? incomingSeq > previousSeq
      : incomingTime > previousTime;
    // A replayed create must not undo a subsequent edit or deletion at the same sequence,
    // and a newer authoritative snapshot keeps its own preview over an older embedded message.
    const snapshotIsNewer = Boolean(conversation && !staleSnapshot && snapshotSeq > incomingSeq);
    const updatesCurrentPreview = advancesConversation || (incomingSeq > 0 && incomingSeq === previousSeq && (!isCreate || !previous.last_message_preview));
    if (updatesCurrentPreview && !snapshotIsNewer) {
      next.last_message_id = message.id;
      next.last_message_preview = message.is_deleted ? 'Сообщение удалено' : message.body_text || (message.attachments?.length ? 'Вложение' : 'Новое сообщение');
      next.last_message_at = message.created_at || next.last_message_at;
      next.last_message_seq = Math.max(previousSeq, incomingSeq);
    }
    const gapIndex = isCreate ? gaps.findIndex(([from, to]) => from <= incomingSeq && incomingSeq <= to) : -1;
    if (gapIndex >= 0) {
      const [from, to] = gaps[gapIndex];
      gaps = gaps.filter((_, index) => index !== gapIndex);
      if (from < incomingSeq) gaps.push([from, incomingSeq - 1]);
      if (incomingSeq < to) gaps.push([incomingSeq + 1, to]);
    } else if (isCreate && incomingSeq > coveredSeq + 1) {
      gaps = [...gaps, [coveredSeq + 1, incomingSeq - 1]];
    }
    const isOwn = resolveChatMessageIsOwn(message, currentUserId) === true;
    if (isActiveConversation) {
      next.unread_count = 0;
    } else if ((!hasBadge || snapshotSeq < incomingSeq)
      && (isCreate || !event?.type)
      && (advancesConversation || gapIndex >= 0)
      && !isOwn && !message.is_deleted
      && (!incomingSeq || incomingSeq > Number(next.viewer_last_read_seq || 0))) {
      next.unread_count = Number(next.unread_count || 0) + 1;
    }
  } else if (isActiveConversation) {
    next.unread_count = 0;
  }
  // A fresh server snapshot replaces these hints. Bound memory between snapshots.
  if (!isActiveConversation && gaps.length) pendingCreates.set(next, gaps.slice(-MAX_PENDING_GAPS));

  const items = current.slice();
  const nextTime = timestamp(next.last_message_at);
  let previousTime = Infinity;
  let insertAt = 0;
  for (let i = 0; i < current.length; i += 1) {
    const time = timestamp(current[i].last_message_at);
    if (time > previousTime) {
      // Search results and pinned conversations may not be in time order.
      if (index < 0) items.unshift(next);
      else items[index] = next;
      items.sort((a, b) => timestamp(b.last_message_at) - timestamp(a.last_message_at));
      return { items, handled: true };
    }
    previousTime = time;
    // Stable ties: an update keeps its original rank, a new chat starts before all peers.
    if (i !== index && (time > nextTime || (time === nextTime && i < index))) insertAt += 1;
  }
  if (index === insertAt) items[index] = next;
  else {
    if (index >= 0) items.splice(index, 1);
    items.splice(insertAt, 0, next);
  }
  return { items, handled: true };
}
