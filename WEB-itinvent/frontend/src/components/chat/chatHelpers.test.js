import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sliceTimelineForRenderWindow } from '../../lib/chat/chatThreadRenderWindow';

import {
  formatFullDate,
  applyReadReceiptDeltaToMessages,
  buildTimelineItems,
  detectChatBodyFormat,
  formatMessageTime,
  formatMessageMetaLabel,
  formatSidebarConversationTime,
  getChatInlineMetaReserveWidth,
  formatTaskConversationDue,
  getConversationDisplayTitle,
  getConversationHeaderSubtitle,
  getConversationStatusLine,
  getPersonContextLine,
  getTaskConversationMetaLine,
  getAttachmentKind,
  getMessagePreview,
  getReplyPreviewText,
  resolveChatPreviewSenderName,
  getSearchResultPreview,
  hasChatMarkdownTable,
  isAudioAttachment,
  isVideoAttachment,
  normalizeChatText,
  pickBlobAttachmentUrl,
  sortSidebarConversations,
} from './chatHelpers';

describe('getPersonContextLine', () => {
  it('prioritises job title and department while keeping account status', () => {
    expect(getPersonContextLine({
      username: 'ivan.petrov',
      job_title: 'Системный администратор',
      department: 'ИТ',
      city: 'Тюмень',
      presence: { is_online: true, status_text: 'В сети' },
    })).toBe('Системный администратор · ИТ · Тюмень · @ivan.petrov • В сети');
  });

  it('falls back to username and presence when workplace context is empty', () => {
    expect(getPersonContextLine({
      username: 'm.sokolova',
      presence: { is_online: false, status_text: 'Была недавно' },
    })).toBe('@m.sokolova • Не в сети');
  });
});

describe('formatMessageTime', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-06-18T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns empty string for empty or invalid values', () => {
    expect(formatMessageTime('')).toBe('');
    expect(formatMessageTime('   ')).toBe('');
    expect(formatMessageTime('not-a-date')).toBe('');
  });

  it('returns time for today', () => {
    expect(formatMessageTime('2026-06-18T14:30:00.000Z')).toMatch(/^\d{2}:\d{2}$/);
  });

  it('returns time for yesterday, not date', () => {
    const result = formatMessageTime('2026-06-17T14:30:00.000Z');
    expect(result).toMatch(/^\d{2}:\d{2}$/);
    expect(result).not.toMatch(/\./);
  });

  it('returns time for older dates, not date', () => {
    const result = formatMessageTime('2026-06-10T09:15:00.000Z');
    expect(result).toMatch(/^\d{2}:\d{2}$/);
    expect(result).not.toMatch(/\./);
  });
});

describe('formatSidebarConversationTime', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-06-18T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns HH:MM for today', () => {
    expect(formatSidebarConversationTime('2026-06-18T14:30:00.000Z')).toMatch(/^\d{2}:\d{2}$/);
  });

  it('returns DD.MM for earlier dates in the same year', () => {
    expect(formatSidebarConversationTime('2026-06-08T10:00:00.000Z')).toBe('08.06');
  });
  it('keeps the year for older years and ignores invalid dates', () => {
    expect(formatSidebarConversationTime('2025-06-08T10:00:00.000Z')).toBe('08.06.2025');
    expect(formatSidebarConversationTime('invalid')).toBe('');
  });
});

describe('getChatInlineMetaReserveWidth', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-06-18T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reserves more space for edited direct messages than plain time', () => {
    const plain = getChatInlineMetaReserveWidth({
      message: {
        created_at: '2026-06-18T01:18:00.000Z',
        delivery_status: 'read',
      },
      isOwnDirect: true,
    });
    const edited = getChatInlineMetaReserveWidth({
      message: {
        created_at: '2026-06-18T01:18:00.000Z',
        edited_at: '2026-06-18T01:25:00.000Z',
        delivery_status: 'read',
      },
      isOwnDirect: true,
    });

    expect(parseFloat(edited)).toBeGreaterThan(parseFloat(plain));
    expect(parseFloat(edited) - parseFloat(plain)).toBeLessThanOrEqual(2);
    expect(formatMessageMetaLabel({
      created_at: '2026-06-18T01:18:00.000Z',
      edited_at: '2026-06-18T01:25:00.000Z',
    })).toContain('изм.');
  });
});

describe('task conversation display helpers', () => {
  it('prefers task metadata over the compatibility conversation title', () => {
    const conversation = {
      kind: 'task',
      title: 'Задача: Старое название',
      task_title: 'Проверить новый сервер',
      task_assignee_full_name: 'Иван Исполнитель',
      task_due_at: '2026-06-29T19:00:00',
    };

    expect(getConversationDisplayTitle(conversation)).toBe('Проверить новый сервер');
    expect(getTaskConversationMetaLine(conversation)).toContain('Иван Исполнитель');
    expect(getTaskConversationMetaLine(conversation)).toContain('Срок:');
  });

  it('uses readable fallbacks when task assignment metadata is missing', () => {
    expect(getConversationDisplayTitle({ kind: 'task', title: 'Задача: Без метаданных' })).toBe('Без метаданных');
    expect(getTaskConversationMetaLine({ kind: 'task' })).toBe('Исполнитель не назначен • Без срока');
    expect(formatTaskConversationDue('')).toBe('Без срока');
  });
});

describe('chatHelpers file caption previews', () => {
  it('prefers file caption over attachment fallback in previews', () => {
    const message = {
      kind: 'file',
      body: 'Подпись к вложению',
      attachments: [
        { file_name: 'report.pdf' },
      ],
    };

    expect(getMessagePreview(message)).toBe('Подпись к вложению');
    expect(getSearchResultPreview(message)).toBe('Подпись к вложению');
  });

  it('keeps attachment fallback when file caption is empty', () => {
    const message = {
      kind: 'file',
      body: '   ',
      attachments: [
        { file_name: 'report.pdf' },
        { file_name: 'image.png' },
      ],
    };

    expect(getMessagePreview(message)).toBe('Файлы: 2');
    expect(getSearchResultPreview(message)).toBe('Файлы: 2');
  });
});

describe('chatHelpers attachment media kind', () => {
  it('keeps explicit audio webm attachments out of the video path', () => {
    const attachment = {
      kind: 'audio',
      media_kind: 'audio',
      file_name: 'voice_123.webm',
      mime_type: 'application/octet-stream',
    };

    expect(getAttachmentKind(attachment)).toBe('audio');
    expect(isAudioAttachment(attachment)).toBe(true);
    expect(isVideoAttachment(attachment)).toBe(false);
  });
});

describe('chatHelpers markdown format detection', () => {
  it('detects explicit markdown constructs', () => {
    expect(detectChatBodyFormat('## Inventory\n\nReady')).toBe('markdown');
    expect(detectChatBodyFormat('| Name | Value |\n| --- | --- |\n| A | B |')).toBe('markdown');
    expect(detectChatBodyFormat('- first\n- second')).toBe('markdown');
    expect(detectChatBodyFormat('```js\nconsole.log(1)\n```')).toBe('markdown');
    expect(detectChatBodyFormat('Use **bold** text')).toBe('markdown');
    expect(detectChatBodyFormat('[Open](https://example.com)')).toBe('markdown');
  });

  it('detects GFM tables separately for chat table layout', () => {
    expect(hasChatMarkdownTable('| Name | Value |\n| --- | --- |\n| A | B |')).toBe(true);
    expect(hasChatMarkdownTable('Name | Value\n--- | ---\nA | B')).toBe(true);
    expect(hasChatMarkdownTable('Plain text with | pipe')).toBe(false);
  });

  it('keeps ordinary multiline chat text plain', () => {
    expect(detectChatBodyFormat('Hello\nHow are you?\nSee you later')).toBe('plain');
  });

  it('strips markdown markers from reply and forward previews', () => {
    expect(getReplyPreviewText({
      kind: 'text',
      body: '## Inventory\n\n| Name | Value |\n| --- | --- |\n| Printer | Ready |\n\n**Source:** ITinvent',
    })).toBe('Inventory Name | Value Printer | Ready');
  });
});

describe('chatHelpers mojibake recovery', () => {
  it('decodes common utf8-cp1251 mojibake in chat previews', () => {
    expect(normalizeChatText('Р’СЃС‘ РЅРѕСЂРјР°Р»СЊРЅРѕ')).toBe('Всё нормально');
  });

  it('normalizes sidebar conversation previews that arrive broken from backend', () => {
    const conversation = {
      kind: 'direct',
      last_message_preview: 'РЎРµСЂРІР°Рє РЅРµРјРЅРѕРіРѕ РЅРµ РІС‹РІРѕР·РёС‚',
      direct_peer: {
        presence: {
          is_online: true,
        },
      },
    };

    expect(getConversationStatusLine(conversation)).toBe('В сети • Сервак немного не вывозит');
  });

  it('trusts presence instead of peer message activity or stale status text', () => {
    vi.setSystemTime(new Date('2026-08-02T18:00:00.000Z'));
    try {
      const conversation = {
        kind: 'direct',
        last_message_is_own: false,
        last_message_at: '2026-08-02T17:59:45.000Z',
        last_message_preview: 'Привет',
        direct_peer: {
          presence: {
            is_online: false,
            last_seen_at: '2026-08-02T17:40:00.000Z',
            status_text: 'Сегодня в 20:55',
          },
        },
      };

      expect(getConversationHeaderSubtitle(conversation)).toBe('Был(а) 20 мин назад');
      expect(getConversationStatusLine(conversation)).toBe('Был(а) 20 мин назад • Привет');
      expect(getConversationHeaderSubtitle({
        kind: 'direct',
        direct_peer: { presence: { is_online: false, status_text: 'В сети' } },
      })).toBe('Не в сети');
    } finally {
      vi.useRealTimers();
    }
  });

  it('formats notes conversation preview without presence', () => {
    const conversation = {
      kind: 'notes',
      title: 'Заметки',
      last_message_preview: 'Вы: Купить кабель',
    };

    expect(getConversationHeaderSubtitle(conversation)).toBe('Личные заметки');
    expect(getConversationStatusLine(conversation)).toBe('Личные заметки • Вы: Купить кабель');
  });

  it('formats task discussion conversation preview with status', () => {
    const conversation = {
      kind: 'task',
      task_id: 'task-42',
      task_status: 'review',
      member_count: 3,
      last_message_preview: 'Вы: Готово',
    };

    expect(getConversationHeaderSubtitle(conversation)).toBe('Статус: На проверке • 3 участников');
    expect(getConversationStatusLine(conversation)).toBe('На проверке • Вы: Готово');
  });

  it('describes AI conversations as the HUB assistant instead of a group presence line', () => {
    expect(getConversationHeaderSubtitle({ kind: 'ai' })).toBe('HUB Ассистент • готов к работе');
    expect(getConversationHeaderSubtitle({ kind: 'ai' }, { status: 'running' })).toBe('HUB Ассистент • выполняет действие');
  });
});

describe('chatHelpers timeline keys', () => {
  it('preserves date context and the original unread boundary through every window shift', () => {
    const messages = ['2025-03-01', '2025-03-01', '', '2025-03-02', '2025-03-02'].map((day, i) => ({
      id: `m${i}`, renderKey: `key-${i}`, created_at: day && `${day}T12:00:00`, is_own: i === 1,
    }));
    for (const anchor of [undefined, '', 'm1', 'm3']) {
      const timeline = buildTimelineItems(messages, 'm0', anchor);
      for (let start = 0; start < messages.length; start++) {
        for (let end = start + 1; end <= messages.length; end++) {
          const range = { start, end };
          expect(buildTimelineItems(messages, 'm0', anchor, range))
            .toEqual(sliceTimelineForRenderWindow(timeline, range));
        }
      }
    }
  });

  it('prefers a stable render key for optimistic message replacements', () => {
    const timeline = buildTimelineItems([
      {
        id: 'msg-server-1',
        renderKey: 'optimistic:conv-1:123',
        created_at: '2026-04-14T10:00:00.000Z',
        body: 'Hello',
      },
    ], '');

    expect(timeline).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'message',
        key: 'message:optimistic:conv-1:123',
      }),
    ]));
  });

  it('R21: an explicit unread anchor keeps the divider at the frozen position', () => {
    const messages = [
      { id: 'm1', is_own: true, created_at: '2026-04-14T10:00:00.000Z' },
      { id: 'm2', is_own: false, created_at: '2026-04-14T10:01:00.000Z' },
      { id: 'm3', is_own: false, created_at: '2026-04-14T10:02:00.000Z' },
    ];

    // Marker advanced past everything — a recomputed anchor would be empty.
    const timeline = buildTimelineItems(messages, 'm3', 'm2');
    const unreadIndex = timeline.findIndex((item) => item.type === 'unread');
    const messageIndex = timeline.findIndex((item) => item.type === 'message' && item.message?.id === 'm2');
    expect(unreadIndex).toBeGreaterThanOrEqual(0);
    expect(unreadIndex).toBeLessThan(messageIndex);

    const cleared = buildTimelineItems(messages, 'm3', '');
    expect(cleared.some((item) => item.type === 'unread')).toBe(false);
  });
});

describe('applyReadReceiptDeltaToMessages', () => {
  const messages = [
    { id: 'm1', is_own: true, delivery_status: 'sent', read_by_count: 0 },
    { id: 'm2', is_own: false, delivery_status: null, read_by_count: 0 },
    { id: 'm3', is_own: true, delivery_status: 'sent', read_by_count: 0 },
    { id: 'm4', is_own: true, delivery_status: 'sent', read_by_count: 0 },
  ];

  it('marks all own messages up to the read marker as read', () => {
    const next = applyReadReceiptDeltaToMessages(messages, {
      message_id: 'm4',
      delivery_status: 'read',
      read_by_count: 1,
    });

    expect(next[0].delivery_status).toBe('read');
    expect(next[2].delivery_status).toBe('read');
    expect(next[3].delivery_status).toBe('read');
    expect(next[1].delivery_status).toBeNull();
  });

  it('updates only the target message when read state is not confirmed', () => {
    const next = applyReadReceiptDeltaToMessages(messages, {
      message_id: 'm3',
      delivery_status: 'sent',
      read_by_count: 0,
    });

    expect(next[0].delivery_status).toBe('sent');
    expect(next[2].delivery_status).toBe('sent');
    expect(next[3].delivery_status).toBe('sent');
  });
});

describe('pickBlobAttachmentUrl', () => {
  it('returns the first blob url from candidates', () => {
    expect(pickBlobAttachmentUrl('', '/api/v1/file', 'blob:https://example.test/abc')).toBe('blob:https://example.test/abc');
    expect(pickBlobAttachmentUrl('/api/v1/file', null, undefined)).toBe('');
  });
});

describe('sortSidebarConversations', () => {
  it('keeps pinned chats above unpinned regardless of recent activity', () => {
    const conversations = [
      { id: 'active-1', kind: 'direct', is_pinned: false, is_archived: false, last_message_at: '2026-06-18T12:00:00.000Z' },
      { id: 'notes-1', kind: 'notes', is_pinned: true, is_archived: false, last_message_at: '2026-06-17T10:00:00.000Z' },
      { id: 'group-1', kind: 'group', is_pinned: false, is_archived: false, last_message_at: '2026-06-18T11:00:00.000Z' },
    ];

    expect(sortSidebarConversations(conversations).map((item) => item.id)).toEqual([
      'notes-1',
      'active-1',
      'group-1',
    ]);
  });
});

describe('resolveChatPreviewSenderName', () => {
  it('hides synthetic user-id stubs from quote previews', () => {
    expect(resolveChatPreviewSenderName({ sender_name: 'Козловский' })).toBe('Козловский');
    expect(resolveChatPreviewSenderName({ sender_name: 'user-64' })).toBe('Участник');
    expect(resolveChatPreviewSenderName({ sender_name: 'USER-64' })).toBe('Участник');
    expect(resolveChatPreviewSenderName({})).toBe('Участник');
  });
});

describe('Д2-3 cached date formatters', () => {
  it('formatMessageTime matches toLocaleTimeString and is stable across calls', () => {
    const iso = '2026-06-18T14:30:00.000Z';
    const expected = new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    expect(formatMessageTime(iso)).toBe(expected);
    expect(formatMessageTime(iso)).toBe(expected);
    expect(formatMessageTime(`  ${iso}  `)).toBe(expected);
  });

  it('formatFullDate matches toLocaleString for the full date label', () => {
    const iso = '2026-06-18T14:30:00.000Z';
    const expected = new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    expect(formatFullDate(iso)).toBe(expected);
    expect(formatFullDate('not-a-date')).toBe('');
    expect(formatFullDate('')).toBe('');
  });

  it('does not construct a new Intl formatter per call', () => {
    const spy = vi.spyOn(Date.prototype, 'toLocaleTimeString');
    try {
      formatMessageTime('2026-06-18T15:45:00.000Z');
      formatMessageTime('2026-06-18T15:45:00.000Z');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
