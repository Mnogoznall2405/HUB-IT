import type { ChatMessage } from '../api/types';
import {
  applyConversationEnvelope,
  applyReactionEnvelope,
  applyReadReceiptDelta,
  buildChatThreadRowDecorations,
  type ChatThreadRowCache,
  clearConversationUnread,
  findLatestIncomingMessage,
  getMessageGroupPosition,
  getUnreadBoundaryMessageId,
  mergeMessages,
  messageFromEnvelope,
  resolveChatMessageIsOwn,
  shouldShowMessageDateSeparator,
  toggleReactionOptimistic,
} from './chatState';

describe('chat state', () => {
  it('preserves unchanged messages and treats a repeated delivery as a no-op', () => {
    const current = mergeMessages([], [
      { id: 'm2', conversation_id: 'c1', sender_user_id: 2, conversation_seq: 2 },
      { id: 'm1', conversation_id: 'c1', sender_user_id: 1, conversation_seq: 1 },
    ], 1);
    const updated = mergeMessages(current, { ...current[0], body_text: 'edited' }, 1);
    expect(updated[0]).not.toBe(current[0]);
    expect(updated[1]).toBe(current[1]);
    expect(mergeMessages(updated, { ...updated[0] }, 1)).toBe(updated);
  });

  it('preserves ownership when a partial update omits sender identity', () => {
    const current = mergeMessages([], {
      id: 'm1', conversation_id: 'c1', sender_user_id: 1, body_text: 'old',
    }, 1);
    expect(mergeMessages(current, {
      id: 'm1', conversation_id: 'c1', body_text: 'edited',
    } as ChatMessage, 1)[0]).toMatchObject({ sender_user_id: 1, is_own: true, body_text: 'edited' });
  });

  it('recomputes ownership when the viewer changes without mutating source messages', () => {
    const current = mergeMessages([], {
      id: 'm1', conversation_id: 'c1', sender_user_id: 1,
    }, 1);
    const updated = mergeMessages(current, [], 2);
    expect(updated[0].is_own).toBe(false);
    expect(current[0].is_own).toBe(true);
  });

  it('formats historical date labels once per day and refreshes relative labels on the next day', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-14T12:00:00'));
    const format = jest.spyOn(Date.prototype, 'toLocaleDateString');
    try {
      const messages = Array.from({ length: 100 }, (_, index) => ({
        id: `m${index}`, conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T12:00:00',
      }));
      const rows = buildChatThreadRowDecorations(messages);
      expect(format).toHaveBeenCalledTimes(1);
      expect(new Set(rows.map((row) => row.dateLabel)).size).toBe(1);
      const recent = [{ id: 'today', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-09-14T12:00:00' }];
      const cache: ChatThreadRowCache = new WeakMap();
      expect(buildChatThreadRowDecorations(recent, null, cache)[0].dateLabel).toBe('Сегодня');
      jest.setSystemTime(new Date('2026-09-15T12:00:00'));
      expect(buildChatThreadRowDecorations(recent, null, cache)[0].dateLabel).toBe('Вчера');
    } finally {
      format.mockRestore();
      jest.useRealTimers();
    }
  });

  it('reuses unaffected rows across prepends and updates both neighbours on deletion', () => {
    const cache: ChatThreadRowCache = new WeakMap();
    const messages: ChatMessage[] = ['10:15', '10:10', '10:05', '10:00'].map((time) => ({
      id: time, conversation_id: 'c1', sender_user_id: 2, created_at: `2026-01-01T${time}:00`,
    }));
    const before = buildChatThreadRowDecorations(messages.slice(1), '10:00', cache);
    const after = buildChatThreadRowDecorations(messages, '10:00', cache);
    expect(after.map((row) => row.groupPosition)).toEqual(['last', 'middle', 'middle', 'first']);
    expect(before[0].groupPosition).toBe('last');
    expect(after[2]).toBe(before[1]);
    expect(after[3]).toBe(before[2]);

    const deleted = [...messages];
    deleted[1] = { ...messages[1], is_deleted: true };
    const changed = buildChatThreadRowDecorations(deleted, '10:00', cache);
    expect(changed.map((row) => row.groupPosition)).toEqual(['single', 'single', 'last', 'first']);
    expect(changed.map((row) => row.unreadBoundary)).toEqual([false, false, false, true]);
    expect(changed[3]).toBe(after[3]);
    const older = { ...messages[3], id: 'older', created_at: '2026-01-01T09:50:00' };
    const extended = buildChatThreadRowDecorations([...deleted, older], null, cache);
    expect(extended.map((row) => row.showDate)).toEqual([false, false, false, false, true]);
    expect(extended[1].unreadBoundary).toBe(false);
  });


  it('splits sender groups at local day and unread boundaries while preserving unaffected cached rows', () => {
    const cache: ChatThreadRowCache = new WeakMap();
    const messages: ChatMessage[] = [
      { id: 'newest', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-02T00:02:00' },
      { id: 'same-day', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-02T00:01:00' },
      { id: 'previous-day', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T23:59:00' },
    ];
    const grouped = buildChatThreadRowDecorations(messages, null, cache);
    expect(grouped.map((row) => row.groupPosition)).toEqual(['last', 'first', 'single']);
    expect(messages.map((_, index) => getMessageGroupPosition(messages, index))).toEqual(['last', 'first', 'single']);

    const bounded = buildChatThreadRowDecorations(messages, 'newest', cache);
    expect(bounded.map((row) => row.groupPosition)).toEqual(['single', 'single', 'single']);
    const restored = buildChatThreadRowDecorations(messages, null, cache);
    expect(restored.map((row) => row.groupPosition)).toEqual(['last', 'first', 'single']);
    expect(restored[2]).toBe(grouped[2]);
  });

  it('deduplicates messages and orders newest first for the inverted list', () => {
    const result = mergeMessages(
      [{ id: 'm1', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:00:00Z' }],
      [
        { id: 'm1', conversation_id: 'c1', sender_user_id: 2, body_text: 'updated', created_at: '2026-01-01T10:00:00Z' },
        { id: 'm2', conversation_id: 'c1', sender_user_id: 1, created_at: '2026-01-01T10:01:00Z' },
      ],
      1,
    );
    expect(result.map((item) => item.id)).toEqual(['m2', 'm1']);
    expect(result[1].body_text).toBe('updated');
    expect(result[0].is_own).toBe(true);
  });

  it('updates an existing conversation locally for a new message', () => {
    const result = applyConversationEnvelope(
      [{ id: 'c1', title: 'Диалог', unread_count: 0 }],
      { payload: { conversation_id: 'c1', message: {
        id: 'm1', conversation_id: 'c1', sender_user_id: 2,
        body_text: 'Привет', created_at: '2026-01-01T10:00:00Z',
      } } },
      1,
    );
    expect(result.handled).toBe(true);
    expect(result.items[0]).toMatchObject({
      id: 'c1', last_message_preview: 'Привет', unread_count: 1,
    });
  });

  it('keeps unread at zero when the conversation is currently open', () => {
    const result = applyConversationEnvelope(
      [{ id: 'c1', title: 'Диалог', unread_count: 2 }],
      { payload: { conversation_id: 'c1', message: {
        id: 'm2', conversation_id: 'c1', sender_user_id: 2,
        body_text: 'Ещё одно', created_at: '2026-01-01T10:01:00Z', conversation_seq: 2,
      } } },
      1,
      'c1',
    );
    expect(result.items[0]).toMatchObject({
      last_message_preview: 'Ещё одно',
      unread_count: 0,
    });
  });

  it('keeps ties stable when moving either way or adding a new conversation', () => {
    const time = '2026-01-01T12:00:00Z';
    const current = [
      { id: 'a', last_message_at: '2026-01-01T13:00:00Z' },
      { id: 'b', last_message_at: time },
      { id: 'c', last_message_at: time },
      { id: 'd', last_message_at: '2026-01-01T11:00:00Z' },
    ];
    const update = (id: string, at = time) => ({ payload: { conversation: { id, last_message_at: at } } });
    for (const id of ['a', 'b', 'd']) {
      const result = applyConversationEnvelope(current, update(id));
      expect(result.items.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd']);
      expect(result.items[2]).toBe(current[2]);
    }
    const promoted = applyConversationEnvelope(current, update('d', current[0].last_message_at));
    expect(promoted.items.map((item) => item.id)).toEqual(['a', 'd', 'b', 'c']);
    const demoted = applyConversationEnvelope(current, update('a', current[3].last_message_at));
    expect(demoted.items.map((item) => item.id)).toEqual(['b', 'c', 'a', 'd']);
    const added = applyConversationEnvelope(current, update('new'));
    expect(added.items.map((item) => item.id)).toEqual(['a', 'new', 'b', 'c', 'd']);
    const shuffled = [current[3], current[2], current[0], current[1]];
    const sorted = applyConversationEnvelope(shuffled, update('new'));
    expect(sorted.items.map((item) => item.id)).toEqual(['a', 'new', 'c', 'b', 'd']);
    expect(shuffled[0]).toBe(current[3]);
  });

  it('does not count a deleted message as new or resurrect a removed conversation', () => {
    const current = [{ id: 'c1', unread_count: 2, last_message_seq: 3, last_message_preview: 'Текст' }];
    const deletion = (seq: number) => ({ payload: {
      id: `m${seq}`, conversation_id: 'c1', sender_user_id: 2, conversation_seq: seq, is_deleted: true,
    } });
    expect(applyConversationEnvelope(current, deletion(2), 1).items).toEqual(current);
    expect(applyConversationEnvelope(current, deletion(3), 1).items[0]).toMatchObject({
      unread_count: 2, last_message_preview: 'Сообщение удалено',
    });
    expect(applyConversationEnvelope(current, deletion(4), 1).items[0].unread_count).toBe(2);
    expect(applyConversationEnvelope([], deletion(4), 1)).toEqual({ handled: false, items: [] });
    const removed = applyConversationEnvelope(current, deletion(3), 1).items;
    const replay = { type: 'chat.message.created', payload: {
      ...deletion(3).payload, is_deleted: false, body_text: 'Stale body',
    } };
    expect(applyConversationEnvelope(removed, replay, 1).items[0].last_message_preview).toBe('Сообщение удалено');
  });

  it('clears unread for a conversation without dropping the preview', () => {
    expect(clearConversationUnread(
      [
        { id: 'c1', title: 'Диалог', unread_count: 3, last_message_preview: 'Привет' },
        { id: 'c2', title: 'Другой', unread_count: 1 },
      ],
      'c1',
    )).toEqual([
      { id: 'c1', title: 'Диалог', unread_count: 0, last_message_preview: 'Привет' },
      { id: 'c2', title: 'Другой', unread_count: 1 },
    ]);
  });

  it('normalizes created and deleted message envelope shapes', () => {
    expect(messageFromEnvelope({ payload: { conversation_id: 'c1', message: {
      id: 'm1', sender: { id: 2, username: 'ivan' }, body: 'Привет',
    } } })).toMatchObject({ id: 'm1', conversation_id: 'c1', body_text: 'Привет' });

    expect(messageFromEnvelope({ payload: {
      id: 'm1', conversation_id: 'c1', sender_user_id: 2,
      body_text: 'Сообщение удалено', is_deleted: true,
    } })).toMatchObject({ id: 'm1', conversation_id: 'c1', is_deleted: true });
  });

  it('keeps an outgoing attachment on the own side after a room echo with is_own false', () => {
    const result = mergeMessages(
      [{
        id: 'file-1',
        conversation_id: 'c1',
        sender_user_id: 1,
        is_own: true,
        attachments: [{ id: 'a1', file_name: 'photo.jpg', kind: 'image' }],
        created_at: '2026-01-01T10:02:00Z',
      }],
      {
        id: 'file-1',
        conversation_id: 'c1',
        sender_user_id: 1,
        sender: { id: 1, username: 'me' },
        is_own: false,
        attachments: [{ id: 'a1', file_name: 'photo.jpg', kind: 'image' }],
        created_at: '2026-01-01T10:02:00Z',
      },
      1,
    );
    expect(result).toHaveLength(1);
    expect(result[0].is_own).toBe(true);
  });

  it('still treats a peer file as incoming', () => {
    const result = mergeMessages(
      [],
      {
        id: 'file-2',
        conversation_id: 'c1',
        sender_user_id: 2,
        is_own: false,
        attachments: [{ id: 'a2', file_name: 'scan.pdf' }],
      },
      1,
    );
    expect(result[0].is_own).toBe(false);
  });

  it('resolves ownership from sender id even when user id is a string', () => {
    expect(resolveChatMessageIsOwn({
      sender_user_id: 7,
      is_own: false,
    }, '7')).toBe(true);
    expect(resolveChatMessageIsOwn({
      sender_user_id: 7,
      sender: { id: 7, username: 'me' },
      is_own: false,
    }, 7)).toBe(true);
    expect(resolveChatMessageIsOwn({
      sender_user_id: 3,
      is_own: true,
    }, 7)).toBe(false);
  });

  it('marks the latest visible incoming message even when an own message is newer', () => {
    const messages = [
      { id: 'own-2', conversation_id: 'c1', sender_user_id: 7, conversation_seq: 3 },
      { id: 'peer-1', conversation_id: 'c1', sender_user_id: 8, conversation_seq: 2 },
      { id: 'own-1', conversation_id: 'c1', sender_user_id: 7, conversation_seq: 1 },
    ];
    expect(findLatestIncomingMessage(messages, 7)?.id).toBe('peer-1');
  });

  it('reconciles an optimistic message with the authoritative client message id', () => {
    const result = mergeMessages(
      [{
        id: 'pending:mobile-1', conversation_id: 'c1', sender_user_id: 1,
        client_message_id: 'mobile-1', body_text: 'Ответ', local_status: 'sending',
      }],
      {
        id: 'm2', conversation_id: 'c1', sender_user_id: 1,
        client_message_id: 'mobile-1', body_text: 'Ответ', conversation_seq: 2,
      },
      1,
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: 'm2', client_message_id: 'mobile-1' });
  });

  it('keeps a pending outgoing message at the visual bottom despite phone clock skew', () => {
    const result = mergeMessages(
      [{
        id: 'm2', conversation_id: 'c1', sender_user_id: 2,
        body_text: 'peer', conversation_seq: 2, created_at: '2026-08-24T12:00:00Z',
      }],
      {
        id: 'pending:mobile-skewed', conversation_id: 'c1', sender_user_id: 1,
        client_message_id: 'mobile-skewed', body_text: 'mine', local_status: 'sending',
        created_at: '2026-08-23T12:00:00Z',
      },
      1,
    );
    expect(result.map((item) => item.id)).toEqual(['pending:mobile-skewed', 'm2']);
  });

  it('does not increment unread twice for a duplicate realtime delivery', () => {
    const envelope = { payload: {
      id: 'm2', conversation_id: 'c1', conversation_seq: 2,
      sender: { id: 2, username: 'ivan' }, body: 'Привет', created_at: '2026-01-01T10:01:00Z',
    } };
    const first = applyConversationEnvelope(
      [{ id: 'c1', title: 'Диалог', unread_count: 0, last_message_seq: 1 }],
      envelope,
      1,
    );
    const duplicate = applyConversationEnvelope(first.items, envelope, 1);
    expect(duplicate.items[0].unread_count).toBe(1);
    expect(duplicate.items[0].last_message_seq).toBe(2);
  });

  it('keeps the group head and counts each incoming create once across a sequence gap', () => {
    const created = (seq: number) => ({
      type: 'chat.message.created',
      payload: {
        id: `m${seq}`, conversation_id: 'c1', conversation_seq: seq, sender_user_id: seq,
        body: `Message ${seq}`, created_at: `2026-01-01T10:00:0${9 - seq}Z`,
      },
    });
    const six = created(6);
    const five = created(5);
    const initial = [{ id: 'c1', last_message_id: 'm4', last_message_seq: 4, unread_count: 1 }];
    const first = applyConversationEnvelope(initial, six, 1);
    expect(first.items[0]).toMatchObject({ last_message_id: 'm6', unread_count: 2 });
    const late = applyConversationEnvelope(first.items, five, 1);
    expect(late.items[0]).toMatchObject({
      last_message_id: 'm6', last_message_seq: 6, last_message_preview: 'Message 6',
      last_message_at: six.payload.created_at, unread_count: 3,
    });
    const edited = applyConversationEnvelope(late.items, {
      type: 'chat.message.updated', payload: { ...six.payload, body: 'Edited' },
    }, 1);
    const duplicate = applyConversationEnvelope(edited.items, five, 1);
    const replay = applyConversationEnvelope(duplicate.items, {
      type: six.type, payload: { message: six.payload, conversation: first.items[0] },
    }, 1);
    expect(replay.items[0]).toMatchObject({ last_message_preview: 'Edited', unread_count: 3 });
    const next = applyConversationEnvelope(replay.items, created(7), 1);
    expect(next.items[0]).toMatchObject({ last_message_id: 'm7', last_message_preview: 'Message 7', unread_count: 4 });

    const thread = [six, five, five, six, created(7), created(8)].reduce<ChatMessage[]>(
      (items, event) => mergeMessages(items, messageFromEnvelope(event)!, 1), [],
    );
    expect(thread.map((item) => item.id)).toEqual(['m8', 'm7', 'm6', 'm5']);
  });

  it('trusts an authoritative snapshot badge and never counts covered messages twice', () => {
    const initial = [{ id: 'c1', last_message_id: 'm4', last_message_seq: 4, unread_count: 0 }];
    const create6 = { type: 'chat.message.created', payload: {
      id: 'm6', conversation_id: 'c1', conversation_seq: 6, sender_user_id: 2,
      body: 'Six', created_at: '2026-01-01T10:00:06Z',
      conversation: {
        id: 'c1', last_message_seq: 6, last_message_id: 'm6', last_message_preview: 'Six',
        last_message_at: '2026-01-01T10:00:06Z', unread_count: 5,
      },
    } };
    const first = applyConversationEnvelope(initial, create6, 1);
    expect(first.items[0]).toMatchObject({
      unread_count: 5, last_message_seq: 6, last_message_preview: 'Six',
    });
    const late5 = { type: 'chat.message.created', payload: {
      id: 'm5', conversation_id: 'c1', conversation_seq: 5, sender_user_id: 2,
      body: 'Five', created_at: '2026-01-01T10:00:05Z',
    } };
    const late = applyConversationEnvelope(first.items, late5, 1);
    expect(late.items[0]).toMatchObject({
      unread_count: 5, last_message_seq: 6, last_message_preview: 'Six',
    });
  });

  it('keeps a replayed deleted message deleted without increasing the badge', () => {
    const current = [{ id: 'c1', unread_count: 2, last_message_seq: 3, last_message_preview: 'Текст' }];
    const deletion = { payload: {
      id: 'm4', conversation_id: 'c1', sender_user_id: 2, conversation_seq: 4, is_deleted: true,
    } };
    const removed = applyConversationEnvelope(current, deletion, 1).items;
    expect(removed[0]).toMatchObject({ unread_count: 2, last_message_preview: 'Сообщение удалено' });
    const replay = { type: 'chat.message.created', payload: {
      id: 'm4', conversation_id: 'c1', sender_user_id: 2, conversation_seq: 4, body_text: 'Stale body',
    } };
    const reapplied = applyConversationEnvelope(removed, replay, 1).items;
    expect(reapplied[0]).toMatchObject({ unread_count: 2, last_message_preview: 'Сообщение удалено' });
  });

  it('treats partial snapshot metadata as hints and only explicit badges as authoritative', () => {
    const initial = [{
      id: 'c1', title: 'Group', is_pinned: true,
      last_message_id: 'm4', last_message_seq: 4, last_message_preview: 'Four',
      last_message_at: '2026-01-01T10:00:04Z', unread_count: 2, viewer_last_read_seq: 3,
    }];
    const create6 = { type: 'chat.message.created', payload: {
      id: 'm6', conversation_id: 'c1', conversation_seq: 6, sender_user_id: 2,
      body: 'Six', created_at: '2026-01-01T10:00:06Z',
      conversation: { id: 'c1', last_message_seq: 6 },
    } };
    const first = applyConversationEnvelope(initial, create6, 1);
    expect(first.items[0]).toMatchObject({
      unread_count: 3, last_message_preview: 'Six', is_pinned: true, viewer_last_read_seq: 3,
    });
    const renamed = applyConversationEnvelope(first.items, {
      type: 'chat.conversation.updated',
      payload: { conversation: { id: 'c1', last_message_seq: 6, title: 'Renamed' } },
    }, 1);
    expect(renamed.items[0]).toMatchObject({
      title: 'Renamed', last_message_preview: 'Six', unread_count: 3,
    });
    const late5 = { type: 'chat.message.created', payload: {
      id: 'm5', conversation_id: 'c1', conversation_seq: 5, sender_user_id: 2,
      body: 'Five', created_at: '2026-01-01T10:00:05Z',
    } };
    const late = applyConversationEnvelope(renamed.items, late5, 1);
    expect(late.items[0]).toMatchObject({ unread_count: 4, last_message_preview: 'Six' });
    const duplicate = applyConversationEnvelope(late.items, late5, 1);
    expect(duplicate.items[0].unread_count).toBe(4);
    const reset = applyConversationEnvelope(duplicate.items, {
      type: 'chat.conversation.updated',
      payload: { conversation: { id: 'c1', last_message_seq: 6, unread_count: 0 } },
    }, 1);
    expect(reset.items[0].unread_count).toBe(0);
    const newer = applyConversationEnvelope(reset.items, {
      type: 'chat.message.created', payload: {
        id: 'm6', conversation_id: 'c1', conversation_seq: 6, sender_user_id: 2,
        body: 'Six', created_at: '2026-01-01T10:00:06Z',
        conversation: {
          id: 'c1', last_message_seq: 7, last_message_preview: 'Seven',
          last_message_at: '2026-01-01T10:00:07Z', unread_count: 4,
        },
      },
    }, 1);
    expect(newer.items[0]).toMatchObject({ last_message_preview: 'Seven', unread_count: 4 });
  });

  it('keeps a newer preview and badge when a stale conversation snapshot arrives', () => {
    const current = [{
      id: 'c1', last_message_seq: 6, last_message_id: 'm6', last_message_preview: 'Six',
      last_message_at: '2026-01-01T10:00:06Z', unread_count: 2,
    }];
    const stale = applyConversationEnvelope(current, {
      type: 'chat.conversation.updated', payload: { conversation: {
        id: 'c1', title: 'Group', last_message_seq: 5, last_message_id: 'm5',
        last_message_preview: 'Five', last_message_at: '2026-01-01T10:00:05Z', unread_count: 1,
      } },
    }, 1);
    expect(stale.items[0]).toMatchObject({ ...current[0], title: 'Group' });
    const correction = applyConversationEnvelope(stale.items, {
      type: 'chat.message.updated', payload: {
        conversation_id: 'c1', message: { id: 'm6', conversation_seq: 6, body: 'Edited' },
      },
    }, 1);
    expect(correction.items[0]).toMatchObject({ last_message_preview: 'Edited', unread_count: 2 });
  });

  it('applies a reaction-only event without reloading the thread', () => {
    const result = applyReactionEnvelope(
      [{ id: 'm1', conversation_id: 'c1', sender_user_id: 2 }],
      { payload: {
        conversation_id: 'c1', message_id: 'm1',
        reactions: [{ emoji: '🔥', count: 3, user_ids: [1, 2, 3] }],
      } },
    );
    expect(result.handled).toBe(true);
    expect(result.items[0].reactions).toEqual([
      expect.objectContaining({ emoji: '🔥', count: 3, user_ids: [1, 2, 3] }),
    ]);
  });

  it('keeps reactions and attachments when a sparse update omits them', () => {
    const loaded = mergeMessages([], {
      id: 'm1', conversation_id: 'c1', sender_user_id: 2, body_text: 'Фото',
      sender: { id: 2, username: 'maria', full_name: 'Мария Иванова' },
      attachments: [{ id: 'a1', kind: 'image', file_name: 'photo.jpg' }],
      reactions: [{ emoji: '🔥', count: 2 }],
      reply_preview: { id: 'm0', sender_name: 'Мария Иванова', body: 'Исходное' },
    } as ChatMessage, 1);
    // A lean chat.message.updated envelope normalizes to a sparse patch.
    const sparse = messageFromEnvelope({ payload: {
      id: 'm1', conversation_id: 'c1', conversation_seq: 4, edited_at: '2026-01-02T09:00:00Z',
    } });
    expect(sparse?.reactions).toBeUndefined();
    const merged = mergeMessages(loaded, sparse!, 1);
    expect(merged[0]).toMatchObject({
      reactions: [{ emoji: '🔥', count: 2 }],
      attachments: [{ id: 'a1', kind: 'image', file_name: 'photo.jpg' }],
      sender: { id: 2, username: 'maria' },
      reply_preview: { id: 'm0' },
      edited_at: '2026-01-02T09:00:00Z',
      conversation_seq: 4,
    });
  });

  it('marks own messages read from the receipt target down the thread (M1)', () => {
    // Newest-first thread: own-new (idx0), own-target (idx1), own-older (idx2), peer (idx3).
    const current = [
      { id: 'own-new', conversation_id: 'c1', sender_user_id: 1, delivery_status: 'sent' as const },
      { id: 'own-target', conversation_id: 'c1', sender_user_id: 1, delivery_status: 'sent' as const },
      { id: 'own-older', conversation_id: 'c1', sender_user_id: 1, delivery_status: 'sent' as const },
      { id: 'peer', conversation_id: 'c1', sender_user_id: 2 },
    ] as ChatMessage[];
    const items = applyReadReceiptDelta(current, {
      conversation_id: 'c1', message_id: 'own-target', delivery_status: 'read', read_by_count: 1,
    }, 1);
    expect(items[0].delivery_status).toBe('sent');
    expect(items[1]).toMatchObject({ delivery_status: 'read', read_by_count: 1 });
    expect(items[2]).toMatchObject({ delivery_status: 'read', read_by_count: 1 });
    expect(items[3].delivery_status).toBeUndefined();
  });

  it('patches only the target message for a non-read delta and never lowers read_by_count (M1)', () => {
    const current = [
      { id: 'own-1', conversation_id: 'c1', sender_user_id: 1, delivery_status: 'read' as const, read_by_count: 2 },
      { id: 'own-2', conversation_id: 'c1', sender_user_id: 1, delivery_status: 'sent' as const, read_by_count: 0 },
    ] as ChatMessage[];
    const sent = applyReadReceiptDelta(current, {
      message_id: 'own-2', delivery_status: 'sent', read_by_count: 0,
    }, 1);
    expect(sent[0]).toBe(current[0]);
    expect(sent[1]).toMatchObject({ delivery_status: 'sent', read_by_count: 0 });
    const shrunk = applyReadReceiptDelta(current, {
      message_id: 'own-1', delivery_status: 'read', read_by_count: 1,
    }, 1);
    expect(shrunk[0].read_by_count).toBe(2);
  });

  it('ignores read receipts for unknown or missing message ids (M1)', () => {
    const current = [
      { id: 'own-1', conversation_id: 'c1', sender_user_id: 1, delivery_status: 'sent' as const },
    ] as ChatMessage[];
    expect(applyReadReceiptDelta(current, { message_id: 'absent', delivery_status: 'read' }, 1)).toBe(current);
    expect(applyReadReceiptDelta(current, {}, 1)).toBe(current);
    expect(applyReadReceiptDelta(current, null, 1)).toBe(current);
  });

  it('optimistically adds and removes the current user reaction', () => {
    const added = toggleReactionOptimistic([], '👍', 1);
    expect(added).toEqual([{
      emoji: '👍', count: 1, user_ids: [1], reacted_by_me: true,
    }]);

    const removed = toggleReactionOptimistic(added, '👍', 1);
    expect(removed).toEqual([]);
  });

  it('groups adjacent messages from the same sender within five minutes', () => {
    const messages = [
      { id: 'm3', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:02:00Z' },
      { id: 'm2', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:01:00Z' },
      { id: 'm1', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:00:00Z' },
    ];
    expect(getMessageGroupPosition(messages, 0)).toBe('last');
    expect(getMessageGroupPosition(messages, 1)).toBe('middle');
    expect(getMessageGroupPosition(messages, 2)).toBe('first');
  });

  it('does not group deleted messages or messages from another sender', () => {
    const messages = [
      { id: 'm3', conversation_id: 'c1', sender_user_id: 3, created_at: '2026-01-01T10:02:00Z' },
      { id: 'm2', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:01:00Z', is_deleted: true },
      { id: 'm1', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:00:00Z' },
    ];
    expect(messages.map((_, index) => getMessageGroupPosition(messages, index))).toEqual([
      'single', 'single', 'single',
    ]);
  });

  it('places date and unread separators at stable message boundaries', () => {
    const messages = [
      { id: 'm3', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-02T09:00:00Z' },
      { id: 'm2', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:01:00Z' },
      { id: 'm1', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:00:00Z' },
    ];
    expect(shouldShowMessageDateSeparator(messages, 0)).toBe(true);
    expect(shouldShowMessageDateSeparator(messages, 1)).toBe(false);
    expect(shouldShowMessageDateSeparator(messages, 2)).toBe(true);
    expect(getUnreadBoundaryMessageId(messages, 'm1')).toBe('m2');
    expect(getUnreadBoundaryMessageId(messages, 'm3')).toBeNull();
  });

  it('precomputes date and group decorations for inverted thread rows', () => {
    const messages = [
      { id: 'm3', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-02T09:00:00Z' },
      { id: 'm2', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:01:00Z' },
      { id: 'm1', conversation_id: 'c1', sender_user_id: 2, created_at: '2026-01-01T10:00:00Z' },
    ];
    expect(buildChatThreadRowDecorations(messages, getUnreadBoundaryMessageId(messages, 'm1')).map((item) => ({
      showDate: item.showDate,
      groupPosition: item.groupPosition,
      unreadBoundary: item.unreadBoundary,
    }))).toEqual([
      { showDate: true, groupPosition: 'single', unreadBoundary: false },
      { showDate: false, groupPosition: 'single', unreadBoundary: true },
      { showDate: true, groupPosition: 'single', unreadBoundary: false },
    ]);
  });
});
