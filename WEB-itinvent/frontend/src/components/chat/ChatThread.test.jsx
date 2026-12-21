import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { describe, expect, it, vi } from 'vitest';

import { ChatBubble } from './ChatBubble';
import { getComposerMentionTrigger } from './ChatComposer';
import ChatThread, {
  getChatKeyboardBottomSpacer,
  getChatJumpToLatestBottomOffset,
  getChatThreadBottomPadding,
} from './ChatThread';
import {
  isMobileMessageLongPress,
  shouldAnimateChatBubble,
  shouldCancelLongPressMove,
  shouldSuppressNativeMessageGesture,
} from './chatBubbleGesturePolicy';
import { buildChatUiTokens } from './chatUiTokens';
import { ChatEmojiUiContext } from './ChatEmojiUiContext';

// Phase 2: состояние emoji-панели живёт в ChatEmojiUiContext (см.
// useChatThreadSection.emojiUiValue). Тесты, рендерящие ChatThread напрямую,
// оборачивают его провайдером с тем же контрактом.
const buildEmojiUi = (over = {}) => ({
  emojiPickerOpen: true,
  mobileEmojiPickerOpen: false,
  emojiPanelMode: 'popover',
  onOpenEmojiPicker: () => {},
  onCloseEmojiPicker: () => {},
  onEmojiHoverStart: () => {},
  onEmojiHoverEnd: () => {},
  onInsertEmoji: () => {},
  onSendSticker: () => {},
  ...over,
});

vi.mock('emoji-picker-react', () => ({ default: () => null }));
vi.mock('../../api/chatConfig', () => ({ getChatConfigCached: () => Promise.resolve({ scheduled_messages_enabled: false }) }));

vi.mock('../../api/chatStickers', () => ({
  chatStickersAPI: {
    listPacks: vi.fn(async () => ({ items: [] })),
    listFavorites: vi.fn(async () => ({ items: [] })),
    listRecentStickers: vi.fn(async () => ({ items: [] })),
    pushRecentStickers: vi.fn(async () => ({ items: [] })),
  },
  scheduleRecentStickersSync: vi.fn(),
  cancelRecentStickersSync: vi.fn(),
  getStickerPacksEpoch: vi.fn(() => 0),
  peekStickerPacksCache: vi.fn(() => null),
  primeStickerPacksCache: vi.fn((scope, payload) => payload),
  invalidateStickerPacksCache: vi.fn(),
  resolveStickerScope: vi.fn((options) => (
    `${String(options?.userId || 'anon')}::${String(window.localStorage.getItem('selected_database') || 'default')}`
  )),
}));

vi.mock('./useAiAgentAccess', () => ({
  default: () => ({ allowed: true, loading: false, error: false }),
}));

const theme = createTheme();
const ui = {
  textSecondary: '#64748b',
  accentText: '#38bdf8',
  accentSoft: 'rgba(56,189,248,0.16)',
  bubbleOwnBg: '#2b5278',
  bubbleOwnText: '#f8fafc',
  bubbleOtherBg: '#182533',
  bubbleOtherText: '#f8fafc',
  composerBg: '#17212b',
  composerDockBg: '#17212b',
  composerInputBg: '#223140',
  borderSoft: 'rgba(148,163,184,0.2)',
  shadowSoft: '0 10px 24px rgba(15,23,42,0.08)',
  shadowStrong: '0 18px 48px rgba(15,23,42,0.16)',
  threadBg: '#0e1621',
  threadTopbarBg: 'rgba(23,33,43,0.94)',
  sidebarRowHover: 'rgba(255,255,255,0.06)',
};

const renderWithTheme = (node) => render(<ThemeProvider theme={theme}>{node}</ThemeProvider>);

const getBubbleSurfaceByText = (text) => screen.getByText(text).closest('[data-chat-bubble-surface="true"]');

describe('reply preview keyboard navigation', () => {
  it.each(['Enter', ' '])('opens the quoted message using %s', (key) => {
    const onScrollToMessage = vi.fn();
    renderWithTheme(
      <ChatBubble
        theme={theme}
        ui={ui}
        message={{
          id: 'reply-1', kind: 'text', body: 'Ответ на сообщение',
          reply_preview: { message_id: 'original-1', sender_name: 'Иван', body: 'Исходное сообщение' },
        }}
        onScrollToMessage={onScrollToMessage}
      />,
    );
    const quote = screen.getByRole('button', { name: /Исходное сообщение/ });
    quote.focus();
    expect(quote).toHaveFocus();
    fireEvent.keyDown(quote, { key });
    expect(onScrollToMessage).toHaveBeenCalledExactlyOnceWith('original-1');
  });
});

function installIntersectionObserverMock() {
  const OriginalIntersectionObserver = window.IntersectionObserver;
  const observers = [];

  class MockIntersectionObserver {
    constructor(callback) {
      this.callback = callback;
      this.node = null;
      this.observe = vi.fn((node) => {
        this.node = node;
      });
      this.unobserve = vi.fn();
      this.disconnect = vi.fn();
      observers.push(this);
    }

    trigger(isIntersecting = true) {
      this.callback([{ isIntersecting, target: this.node }]);
    }
  }

  window.IntersectionObserver = MockIntersectionObserver;
  return {
    observers,
    restore: () => {
      window.IntersectionObserver = OriginalIntersectionObserver;
    },
  };
}

const buildThreadProps = (overrides = {}) => ({
  theme,
  ui,
  isMobile: true,
  compactMobile: true,
  activeConversation: {
    id: 'conv-1',
    title: 'Task Assignee',
    kind: 'direct',
    unread_count: 0,
    direct_peer: {
      id: 2,
      username: 'assignee',
      full_name: 'Task Assignee',
      presence: { is_online: true },
    },
  },
  activeConversationId: 'conv-1',
  navigate: vi.fn(),
  threadWallpaperSx: {},
  messages: [],
  messagesLoading: false,
  effectiveLastReadMessageId: '',
  messagesHasMore: false,
  loadingOlder: false,
  onLoadOlder: vi.fn(),
  threadScrollRef: { current: null },
  threadContentRef: { current: null },
  onThreadScroll: vi.fn(),
  bottomRef: { current: null },
  onBack: vi.fn(),
  onOpenInfo: vi.fn(),
  onOpenSearch: vi.fn(),
  onOpenReads: vi.fn(),
  onOpenAttachmentPreview: vi.fn(),
  onReplyMessage: vi.fn(),
  onOpenMessageMenu: vi.fn(),
  onOpenComposerMenu: vi.fn(),
  composerRef: React.createRef(),
  messageText: '',
  onMessageTextChange: vi.fn(),
  onComposerKeyDown: vi.fn(),
  onComposerSelectionSync: vi.fn(),
  onOpenEmojiPicker: vi.fn(),
  onSendMessage: vi.fn(),
  sending: false,
  onComposerPaste: vi.fn(),
  onComposerDrop: vi.fn(),
  onComposerDragOver: vi.fn(),
  onComposerDragLeave: vi.fn(),
  isFileDragActive: false,
  showJumpToLatest: false,
  onJumpToLatest: vi.fn(),
  replyMessage: null,
  onClearReply: vi.fn(),
  pinnedMessage: null,
  aiStatusDisplay: null,
  onOpenPinnedMessage: vi.fn(),
  onUnpinPinnedMessage: vi.fn(),
  highlightedMessageId: '',
  headerSubtitle: 'В сети',
  typingLine: '',
  contextPanelOpen: false,
  selectedFiles: [],
  fileCaption: '',
  onOpenFileDialog: vi.fn(),
  onClearSelectedFiles: vi.fn(),
  preparingFiles: false,
  sendingFiles: false,
  fileUploadProgress: 0,
  selectedFilesSummary: null,
  getReadTargetRef: vi.fn(() => undefined),
  ...overrides,
});

describe('ChatBubble', () => {
  it('renders copy and rating controls under AI responses without retry unless a handler is provided', () => {
    const message = {
      id: 'msg-ai-1',
      kind: 'text',
      body: 'Найдено 3 устройства.',
      is_own: false,
      sender: { id: 7, username: 'hub-assistant', full_name: 'HUB Ассистент' },
      reactions: [],
    };

    renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        message={message}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        currentUserId={1}
      />,
    );

    expect(screen.getByTestId('chat-ai-response-actions')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Копировать ответ' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ответ полезен' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ответ неполезен' })).toBeInTheDocument();
    // «Повторить ответ» появляется только под последним ответом с переданным обработчиком.
    expect(screen.queryByRole('button', { name: 'Повторить ответ' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-ai-sources')).not.toBeInTheDocument();
  });

  it('renders clickable source chips with an expander under AI responses', () => {
    const navigate = vi.fn();
    const onRetryAiAnswer = vi.fn();
    const sources = Array.from({ length: 8 }, (_, index) => ({
      title: `Источник ${index + 1}`,
      url: index % 2 === 0 ? `/kb/${index + 1}` : '',
    }));

    renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        message={{
          id: 'msg-ai-sources',
          kind: 'text',
          body: 'Ответ со ссылками на базу знаний.',
          is_own: false,
          sources,
          reactions: [],
        }}
        navigate={navigate}
        theme={theme}
        ui={ui}
        currentUserId={1}
        onRetryAiAnswer={onRetryAiAnswer}
      />,
    );

    const sourcesRow = screen.getByTestId('chat-ai-sources');
    expect(sourcesRow).toBeInTheDocument();
    // Показаны первые 6 чипов и кнопка «Ещё 2».
    expect(within(sourcesRow).getByText('Источник 1')).toBeInTheDocument();
    expect(within(sourcesRow).queryByText('Источник 8')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('chat-ai-sources-more'));
    expect(within(sourcesRow).getByText('Источник 8')).toBeInTheDocument();
    // Клик по чипу с внутренней ссылкой ведёт через navigate.
    fireEvent.click(within(sourcesRow).getByText('Источник 1'));
    expect(navigate).toHaveBeenCalledWith('/kb/1');
    // «Повторить ответ» вызывает переданный обработчик.
    fireEvent.click(screen.getByRole('button', { name: 'Повторить ответ' }));
    expect(onRetryAiAnswer).toHaveBeenCalledTimes(1);
  });

  it('highlights plain-text mentions in message bodies', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-mention',
          kind: 'text',
          body: 'Посмотри, @assignee',
          is_own: false,
          sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
      />,
    );

    expect(screen.getByText('@assignee')).toBeInTheDocument();
  });

  it('replies on double click only when the target is selectable text (Д3)', () => {
    const onReplyMessage = vi.fn();
    const { container } = renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-dblclick',
          kind: 'text',
          body: 'Двойной клик по тексту',
          is_own: false,
          sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
          attachments: [{ id: 'att-1', file_name: 'doc.pdf' }],
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onReplyMessage={onReplyMessage}
      />,
    );

    const row = container.querySelector('[data-chat-message-id="msg-dblclick"]');
    // Двойной клик по свободной области строки не отвечает.
    fireEvent.doubleClick(row);
    expect(onReplyMessage).not.toHaveBeenCalled();
    // А по тексту — отвечает.
    fireEvent.doubleClick(container.querySelector('[data-chat-message-body]'));
    expect(onReplyMessage).toHaveBeenCalledTimes(1);
    expect(onReplyMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-dblclick' }));
  });

  it('renders own plain-text urls with readable colors on light theme', () => {
    const lightTheme = createTheme({ palette: { mode: 'light' } });
    const lightUi = buildChatUiTokens(lightTheme);

    render(
      <ThemeProvider theme={lightTheme}>
        <ChatBubble
          conversationKind="direct"
          message={{
            id: 'msg-url-own',
            kind: 'text',
            body: 'Смотри https://example.com',
            is_own: true,
          }}
          navigate={vi.fn()}
          theme={lightTheme}
          ui={lightUi}
          onOpenReads={vi.fn()}
          onOpenAttachmentPreview={vi.fn()}
          onReplyMessage={vi.fn()}
        />
      </ThemeProvider>,
    );

    const link = screen.getByRole('link', { name: 'https://example.com' });
    expect(link).toHaveStyle({ color: 'rgb(61, 125, 43)' });
  });

  it('uses a smaller body font for compact mobile messages', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-mobile-font',
          kind: 'text',
          body: 'Compact mobile text',
          is_own: false,
          sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        compactMobile
      />,
    );

    expect(screen.getByText('Compact mobile text')).toHaveStyle({ fontSize: '15px' });
  });

  it('uses compact desktop message body font size when compact desktop density is active', () => {
    const compactDesktopUi = buildChatUiTokens(theme, { compactDesktop: true });
    const compactTheme = createTheme({
      typography: {
        body1: {
          fontSize: '0.875rem',
          '@media (min-width:600px) and (max-width:1920px), (min-width:600px) and (max-height:960px)': {
            fontSize: '0.8125rem',
          },
        },
      },
    });

    render(
      <ThemeProvider theme={compactTheme}>
        <ChatBubble
          conversationKind="direct"
          message={{
            id: 'msg-desktop-font',
            kind: 'text',
            body: 'Desktop compact density text',
            is_own: false,
            sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
          }}
          navigate={vi.fn()}
          theme={compactTheme}
          ui={compactDesktopUi}
          onOpenReads={vi.fn()}
          onOpenAttachmentPreview={vi.fn()}
          onReplyMessage={vi.fn()}
          compactMobile={false}
        />
      </ThemeProvider>,
    );

    expect(screen.getByText('Desktop compact density text')).toHaveStyle({ fontSize: '15px' });
  });

  it('uses one compact desktop primary font size for header, message body, and composer', () => {
    const compactDesktopUi = buildChatUiTokens(theme, { compactDesktop: true });
    const hostileTheme = createTheme({
      typography: {
        body1: {
          fontSize: '0.875rem',
          '@media (min-width:600px) and (max-width:1920px), (min-width:600px) and (max-height:960px)': {
            fontSize: '0.8125rem',
          },
        },
      },
    });

    render(
      <ThemeProvider theme={hostileTheme}>
        <ChatThread
          {...buildThreadProps({
            theme: hostileTheme,
            isMobile: false,
            compactMobile: false,
            ui: compactDesktopUi,
            messageText: '',
            activeConversation: {
              id: 'conv-1',
              title: 'Header Person',
              kind: 'direct',
              unread_count: 0,
              direct_peer: {
                id: 2,
                username: 'assignee',
                full_name: 'Header Person',
                presence: { is_online: true },
              },
            },
            messages: [
              {
                id: 'msg-thread-font',
                conversation_id: 'conv-1',
                kind: 'text',
                body: 'Thread scoped desktop text',
                created_at: '2026-03-21T10:02:00Z',
                is_own: false,
                sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
              },
            ],
          })}
        />
      </ThemeProvider>,
    );

    const messageBody = screen.getByText('Thread scoped desktop text');
    const bubbleSurface = getBubbleSurfaceByText('Thread scoped desktop text');
    const composerTextarea = screen.getByTestId('chat-composer-textarea');
    const composerTextareaSlot = screen.getByTestId('chat-composer-textarea-slot');
    const composerCapsule = screen.getByTestId('chat-composer-capsule');

    expect(screen.getByText('Header Person')).toHaveStyle({ fontSize: '15px' });
    expect(messageBody).toHaveStyle({ fontSize: '15px', lineHeight: '1.26' });
    expect(bubbleSurface).toHaveStyle({
      paddingTop: '6.56px',
      paddingRight: '9.44px',
      paddingBottom: '6.56px',
      paddingLeft: '9.44px',
    });
    expect(composerTextarea).toHaveStyle({ fontSize: '15px', lineHeight: '1.26' });
    // R47: the slot is as tall as the strip and padded symmetrically (calc((44px - line) / 2), which
    // jsdom cannot evaluate - the centre of the text is measured in the browser), so one line of
    // text sits on the vertical centre of the strip.
    expect(composerTextareaSlot).toHaveStyle({ alignItems: 'center', minHeight: '44px' });
    expect(composerCapsule).toHaveStyle({ minHeight: '44px' });
  });

  it('renders reactions in a Telegram-style footer beside the message time', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-reaction-footer',
          kind: 'text',
          body: 'Ara ara',
          created_at: '2026-03-21T10:02:00Z',
          is_own: false,
          sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
          reactions: [
            { emoji: '🔥', count: 1, user_ids: [1] },
            { emoji: '🌚', count: 1, user_ids: [9] },
          ],
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onToggleReaction={vi.fn()}
        currentUserId="1"
        reactionUsers={new Map([['1', { id: 1, full_name: 'Проверка Аватара', avatar_url: '/avatar.jpg' }]])}
        compactMobile
      />,
    );

    const footer = screen.getByTestId('chat-bubble-reaction-footer');
    const reactionsBar = within(footer).getByTestId('chat-reactions-bar');
    expect(reactionsBar).toBeInTheDocument();
    expect(within(footer).getByTestId('chat-bubble-meta-bottom')).toBeInTheDocument();
    // R48: a reaction is an Apple image (16 px on the compact phone strip) carrying the real emoji in alt.
    const reactionImage = within(reactionsBar).getAllByTestId('chat-reaction-emoji')[0].querySelector('img');
    expect(reactionImage).toHaveStyle({ width: '16px', height: '16px' });
    expect(reactionImage.alt).toBe('🔥');
    expect(reactionImage.getAttribute('src')).toMatch(/^\/emoji\/apple\/64\/.+\.png$/);
    const ownReaction = within(reactionsBar).getByRole('button', { name: /🔥.*Проверка Аватара/ });
    expect(ownReaction).toHaveAttribute('aria-pressed', 'true');
    expect(within(ownReaction).getByTestId('chat-reaction-avatars').querySelector('img')).toHaveAttribute('src', '/avatar.jpg');
    expect(within(ownReaction).queryByText('1')).not.toBeInTheDocument();
    expect(within(within(reactionsBar).getByRole('button', { name: /🌚/ })).getByText('1')).toBeInTheDocument();
  });

  it('runs the appear animation only for live-flagged messages', () => {
    expect(shouldAnimateChatBubble({
      animateAppear: true,
    })).toBe(true);
    expect(shouldAnimateChatBubble({
      animateAppear: true,
      prefersReducedMotion: true,
    })).toBe(false);
    expect(shouldAnimateChatBubble({
      animateAppear: false,
    })).toBe(false);
    expect(shouldAnimateChatBubble({})).toBe(false);
  });

  it('renders attachments together with the optional file caption', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-1',
          kind: 'file',
          body: 'Подпись к вложению',
          is_own: true,
          attachments: [
            {
              id: 'att-1',
              file_name: 'report.pdf',
              mime_type: 'application/pdf',
              file_size: 4096,
            },
          ],
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
      />,
    );

    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    expect(screen.getByText('Подпись к вложению')).toBeInTheDocument();
  });

  it('renders office mail action details and edit action', () => {
    const onEditAction = vi.fn();
    const onOpenMessageMenu = vi.fn();
    renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        compactMobile
        message={{
          id: 'msg-action-mail',
          kind: 'text',
          body: 'Mail draft',
          body_format: 'markdown',
          is_own: false,
          action_card: {
            id: 'action-mail-1',
            action_type: 'office.mail.send',
            status: 'pending',
            preview: {
              title: 'Отправка письма',
              summary: 'Subject -> ivanov@example.com',
              effects: ['подпись будет добавлена автоматически при отправке'],
              warnings: ['Письмо без темы.'],
              mail: {
                to: ['ivanov@example.com'],
                cc: ['copy@example.com'],
                bcc_count: 1,
                subject: 'Subject',
                body_preview: 'Body preview',
                attachment_count: 2,
              },
            },
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onOpenMessageMenu={onOpenMessageMenu}
        onConfirmAction={vi.fn()}
        onCancelAction={vi.fn()}
        onEditAction={onEditAction}
      />,
    );

    expect(screen.getByText('Кому: ivanov@example.com')).toBeInTheDocument();
    expect(screen.getByText('Тема: Subject')).toBeInTheDocument();
    expect(screen.getByText('Вложения: 2')).toBeInTheDocument();
    // Почтовый черновик: «Изменить» стоит в карточке прямо, без меню «⋯».
    expect(screen.queryByTestId('chat-ai-action-menu-button')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Изменить' }));
    expect(onEditAction).toHaveBeenCalledTimes(1);
    expect(onOpenMessageMenu).not.toHaveBeenCalled();
  });

  const renderWaitingAttachmentCard = (mail) => renderWithTheme(
    <ChatBubble
      conversationKind="ai"
      compactMobile
      message={{
        id: 'msg-waiting-attachment',
        kind: 'text',
        body: 'Mail draft',
        is_own: false,
        action_card: {
          id: 'action-waiting-attachment',
          action_type: 'office.mail.send',
          status: 'pending',
          preview: {
            title: 'Отправка письма',
            mail: {
              to: ['ivanov@example.com'],
              subject: 'Subject',
              body_preview: 'Body preview',
              requires_attachment: true,
              ...mail,
            },
          },
        },
      }}
      navigate={vi.fn()}
      theme={theme}
      ui={ui}
      onOpenReads={vi.fn()}
      onOpenAttachmentPreview={vi.fn()}
      onReplyMessage={vi.fn()}
      onConfirmAction={vi.fn()}
      onCancelAction={vi.fn()}
      onEditAction={vi.fn()}
    />,
  );

  it('disables confirm and edit on a waiting attachment card but keeps cancel live', () => {
    renderWaitingAttachmentCard();
    expect(screen.getByText('Прикрепите документ в ассистенте перед отправкой.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Подтвердить и отправить' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Изменить' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Отменить' }).disabled).toBe(false);
  });

  it('enables confirm again once the pinned document is present', () => {
    renderWaitingAttachmentCard({
      saved_document: { file_name: 'report.docx', size: 1536, sha256: 'ab12cd34ef56' + '0'.repeat(52) },
    });
    expect(screen.queryByText('Прикрепите документ в ассистенте перед отправкой.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Подтвердить и отправить' }).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Изменить' }).disabled).toBe(false);
    expect(screen.getByText(/Вложение из Моих файлов:.*report\.docx/)).toBeInTheDocument();
  });

  const renderMailAnchorCard = (anchor) => {
    const preview = {
      title: 'Отправка письма',
      mail: { to: ['ivanov@example.com'], subject: 'Subject', body: 'Full body text' },
    };
    if (anchor) preview.review = { recipient_anchor: anchor };
    return renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        compactMobile
        message={{
          id: `msg-anchor-${anchor || 'none'}`,
          kind: 'text',
          body: 'Mail draft',
          body_format: 'markdown',
          is_own: false,
          action_card: { id: `action-${anchor || 'none'}`, action_type: 'office.mail.send', status: 'pending', preview },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onConfirmAction={vi.fn()}
        onCancelAction={vi.fn()}
        onEditAction={vi.fn()}
      />,
    );
  };

  it('renders the red recipient-anchor banner when the model picked the recipient itself', () => {
    renderMailAnchorCard('unanchored');
    expect(screen.getByRole('alert').textContent).toContain('не назван');
  });

  it('renders the degraded anchor banner when the input was unavailable', () => {
    renderMailAnchorCard('no_input');
    expect(screen.getByRole('alert').textContent).toContain('Не удалось сличить получателя');
  });

  it('renders no anchor banner for anchored or legacy cards', () => {
    renderMailAnchorCard('anchored');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Кому: ivanov@example.com')).toBeInTheDocument();
  });

  it('renders the pinned saved document name, size and digest prefix in a mail card', () => {
    const sha = 'ab12cd34ef56' + '0'.repeat(52);
    renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        compactMobile
        message={{
          id: 'msg-action-mail-pinned',
          kind: 'text',
          body: 'Mail draft',
          is_own: false,
          action_card: {
            id: 'action-mail-pinned',
            action_type: 'office.mail.send',
            status: 'pending',
            preview: {
              title: 'Отправка письма',
              mail: {
                to: ['ivanov@example.com'],
                subject: 'Subject',
                body_preview: 'Body preview',
                attachment_count: 1,
                saved_document: { file_name: 'report.docx', size: 1536, sha256: sha },
              },
            },
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onConfirmAction={vi.fn()}
        onCancelAction={vi.fn()}
      />,
    );

    const pinned = screen.getByLabelText('Закреплённый документ');
    expect(pinned.textContent).toContain('report.docx');
    expect(pinned.textContent).toContain('1.5 КБ');
    expect(pinned.textContent).toContain('SHA-256: ab12cd34ef56');
  });

  it('renders target and pinned document for a pinned chat message card', () => {
    const sha = 'ff00aa11bb22' + '0'.repeat(52);
    renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        compactMobile
        message={{
          id: 'msg-action-chat-pinned',
          kind: 'text',
          body: 'Chat draft',
          is_own: false,
          action_card: {
            id: 'action-chat-pinned',
            action_type: 'chat.message.send',
            status: 'pending',
            preview: {
              title: 'Отправка сообщения',
              target: { label: 'Identical Group', conversation_id: 'conv-target-1' },
              text_preview: 'Документ по запросу.',
              saved_document: { file_name: 'report.docx', size: 1536, sha256: sha },
            },
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onConfirmAction={vi.fn()}
        onCancelAction={vi.fn()}
      />,
    );

    expect(screen.getByText('Куда: Identical Group')).toBeInTheDocument();
    const pinned = screen.getByLabelText('Закреплённый документ');
    expect(pinned.textContent).toContain('report.docx');
    expect(pinned.textContent).toContain('SHA-256: ff00aa11bb22');
  });

  it('offers all supported document formats in a report format choice card', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        message={{
          id: 'msg-format-choice',
          kind: 'text',
          body: 'Выберите формат документа',
          is_own: false,
          action_card: {
            id: 'action-format-choice',
            action_type: 'ai.report.format_choice',
            status: 'pending',
            preview: {
              title: 'Формат документа',
              formats: ['xlsx', 'csv', 'docx', 'pdf', 'txt', 'md', 'json', 'exe'],
            },
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onConfirmAction={vi.fn()}
        onCancelAction={vi.fn()}
      />,
    );

    ['Excel (XLSX)', 'CSV', 'Word (DOCX)', 'PDF', 'Текст (TXT)', 'Markdown', 'JSON'].forEach((label) => {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    });
  });

  it('shows the namesakes as buttons and sends the picked choice id back', async () => {
    const onConfirmAction = vi.fn();
    renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        message={{
          id: 'msg-ai-choice',
          kind: 'text',
          body: 'Выберите сотрудника кнопкой ниже',
          is_own: false,
          action_card: {
            id: 'action-ai-choice',
            action_type: 'ai.choice.reply',
            status: 'pending',
            preview: {
              title: 'Выберите сотрудника',
              choices: [
                { id: '1', label: 'Санду А.О. · sandu.ao' },
                { id: '2', label: 'Санду Андрей Олегович · sandu_ao' },
              ],
            },
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onConfirmAction={onConfirmAction}
        onCancelAction={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Подтвердить' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Санду Андрей Олегович · sandu_ao' }));
    await waitFor(() => expect(onConfirmAction).toHaveBeenCalledTimes(1));
    expect(onConfirmAction.mock.calls[0][0].id).toBe('action-ai-choice');
    expect(onConfirmAction.mock.calls[0][2]).toEqual({ choice: '2' });
  });

  it('offers inline allow-once, session and reject actions on a sandbox permission card', async () => {
    const onConfirmAction = vi.fn();
    const onCancelAction = vi.fn();
    renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        message={{
          id: 'msg-sandbox-permission',
          kind: 'text',
          body: 'OpenCode запрашивает разрешение на действие: workspace/result-test.txt',
          is_own: false,
          action_card: {
            id: 'action-sandbox-1',
            action_type: 'ai.sandbox.permission',
            status: 'pending',
            preview: {
              title: 'Разрешить действие OpenCode',
              summary: 'workspace/result-test.txt',
              tool: 'edit',
            },
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onConfirmAction={onConfirmAction}
        onCancelAction={onCancelAction}
      />,
    );

    expect(screen.getByRole('button', { name: 'Разрешить один раз' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'До конца сессии' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Отклонить' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Изменить' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Открыть' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'До конца сессии' }));
    await waitFor(() => expect(onConfirmAction).toHaveBeenCalledTimes(1));
    expect(onConfirmAction.mock.calls[0][2]).toEqual({ scope: 'session' });

    fireEvent.click(screen.getByRole('button', { name: 'Отклонить' }));
    await waitFor(() => expect(onCancelAction).toHaveBeenCalledTimes(1));
  });

  it('shows an executing action as read-only while the backend owns execution', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="ai"
        message={{
          id: 'msg-action-executing',
          kind: 'text',
          body: 'Creating a document',
          is_own: false,
          action_card: {
            id: 'action-executing-1',
            action_type: 'ai.files.create',
            status: 'executing',
            preview: { title: 'Создание документа' },
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onConfirmAction={vi.fn()}
        onCancelAction={vi.fn()}
      />,
    );

    expect(screen.getByText('Выполняется')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Подтвердить' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Отмена' })).not.toBeInTheDocument();
  });

  it('hides repeated sender name for grouped messages', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="group"
        message={{
          id: 'msg-2',
          kind: 'text',
          body: 'Продолжение без повторного имени',
          is_own: false,
          sender: {
            id: 42,
            full_name: 'Иван Петров',
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        groupedWithPrevious
      />,
    );

    expect(screen.queryByText('Иван Петров')).not.toBeInTheDocument();
    expect(screen.getByText('Продолжение без повторного имени')).toBeInTheDocument();
  });

  it('uses inline meta for short text and bottom meta for multiline text', () => {
    const { rerender } = renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-inline',
          kind: 'text',
          body: 'Короткий текст',
          created_at: '2026-03-21T10:03:00Z',
          is_own: true,
          delivery_status: 'sent',
          sender: { id: 1, username: 'author', full_name: 'Task Author' },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        compactMobile
      />,
    );

    expect(screen.getByTestId('chat-bubble-meta-inline')).toBeInTheDocument();

    rerender(
      <ThemeProvider theme={theme}>
        <ChatBubble
          conversationKind="direct"
          message={{
            id: 'msg-inline-edited',
            kind: 'text',
            body: 'Приятного отдыха',
            created_at: '2026-03-21T01:18:00Z',
            edited_at: '2026-03-21T01:25:00Z',
            is_own: true,
            delivery_status: 'read',
            sender: { id: 1, username: 'author', full_name: 'Task Author' },
          }}
          navigate={vi.fn()}
          theme={theme}
          ui={ui}
          onOpenReads={vi.fn()}
          onOpenAttachmentPreview={vi.fn()}
          onReplyMessage={vi.fn()}
          compactMobile
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('chat-bubble-meta-inline')).toBeInTheDocument();
    expect(screen.getByText(/изм\./)).toBeInTheDocument();

    rerender(
      <ThemeProvider theme={theme}>
        <ChatBubble
          conversationKind="direct"
          message={{
            id: 'msg-bottom',
            kind: 'text',
            body: 'Первая строка\nВторая строка с длинным сообщением',
            created_at: '2026-03-21T10:04:00Z',
            is_own: true,
            delivery_status: 'sent',
            sender: { id: 1, username: 'author', full_name: 'Task Author' },
          }}
          navigate={vi.fn()}
          theme={theme}
          ui={ui}
          onOpenReads={vi.fn()}
          onOpenAttachmentPreview={vi.fn()}
          onReplyMessage={vi.fn()}
          compactMobile
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('chat-bubble-meta-bottom')).toBeInTheDocument();
  });

  it('uses bottom meta for longer single-line desktop messages to avoid text overlap', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-desktop-long-single-line',
          kind: 'text',
          body: 'Privet, esli budut voprosy pishi mne',
          created_at: '2026-03-21T10:48:00Z',
          is_own: true,
          delivery_status: 'sent',
          sender: { id: 1, username: 'author', full_name: 'Task Author' },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        compactMobile={false}
      />,
    );

    const meta = screen.getByTestId('chat-bubble-meta-bottom');
    expect(meta).toBeInTheDocument();
    expect(meta).toHaveStyle({ position: 'relative' });
    expect(screen.queryByTestId('chat-bubble-meta-inline')).not.toBeInTheDocument();
    expect(screen.getByText('Privet, esli budut voprosy pishi mne')).toBeInTheDocument();
  });

  it('renders a forwarded attribution block above the copied message body', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-forward',
          kind: 'text',
          body: 'Forwarded copied text',
          created_at: '2026-03-21T10:03:00Z',
          is_own: false,
          sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
          forward_preview: {
            id: 'msg-origin',
            sender_name: 'Task Author',
            kind: 'text',
            body: 'Original snippet should not render',
            attachments_count: 0,
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
      />,
    );

    expect(screen.getByTestId('chat-forward-preview')).toBeInTheDocument();
    expect(screen.getByTestId('chat-forward-preview')).toHaveTextContent('Переслано от Task Author');
    expect(screen.queryByText('Original snippet should not render')).not.toBeInTheDocument();
    expect(screen.getByText('Forwarded copied text')).toBeInTheDocument();
  });

  it('renders markdown message bodies with markdown elements', async () => {
    const message = {
      id: 'msg-markdown',
      kind: 'text',
      body_format: 'markdown',
      body: '## Markdown Title\n\n| Name | Value |\n| --- | --- |\n| Printer | Ready |',
      created_at: '2026-03-21T10:03:00Z',
      is_own: false,
      sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
    };
    const { rerender } = renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={message}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
      />,
    );

    expect(await screen.findByRole('heading', { name: 'Markdown Title' }, { timeout: 10000 })).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByTestId('markdown-table-scroll')).toBeInTheDocument();
    expect(screen.getByRole('table').closest('[data-chat-table-layout="wide"]')).not.toBeNull();
    expect(screen.getByTestId('chat-bubble-meta-bottom')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-bubble-meta-inline')).not.toBeInTheDocument();
    expect(screen.queryByText('## Markdown Title')).not.toBeInTheDocument();

    rerender(
      <ThemeProvider theme={theme}>
        <ChatBubble
          conversationKind="direct"
          message={message}
          navigate={vi.fn()}
          theme={theme}
          ui={ui}
          onOpenReads={vi.fn()}
          onOpenAttachmentPreview={vi.fn()}
          onReplyMessage={vi.fn()}
          selectionMode
          selected
        />
      </ThemeProvider>,
    );
    expect(screen.getAllByTestId('chat-markdown-body')).toHaveLength(1);
    expect(screen.getAllByRole('table')).toHaveLength(1);
  });

  it('keeps explicitly plain Telegram-like numbered text literal', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-plain-list',
          kind: 'text',
          body_format: 'plain',
          body: '1. купить картридж\n2. закрыть заявку',
          created_at: '2026-03-21T10:03:00Z',
          is_own: true,
          sender: { id: 1, username: 'me', full_name: 'Me' },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
      />,
    );

    const bodyNode = document.querySelector('[data-chat-message-body="true"]');
    expect(bodyNode).toHaveTextContent('1. купить картридж');
    expect(bodyNode).toHaveTextContent('2. закрыть заявку');
    expect(screen.queryByTestId('chat-markdown-body')).not.toBeInTheDocument();
    expect(document.querySelector('[data-chat-message-body="true"] ol')).toBeNull();
  });

  it('renders explicit markdown ordered and unordered lists with visible markers', async () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-markdown-list',
          kind: 'text',
          body_format: 'markdown',
          body: '1. First item\n2. Second item\n\n- Bullet item',
          created_at: '2026-03-21T10:03:00Z',
          is_own: false,
          sender: { id: 2, username: 'assistant', full_name: 'Assistant' },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
      />,
    );

    await screen.findByText('First item', {}, { timeout: 10000 });
    const orderedList = document.querySelector('[data-testid="chat-markdown-body"] ol');
    const unorderedList = document.querySelector('[data-testid="chat-markdown-body"] ul');
    expect(orderedList).not.toBeNull();
    expect(unorderedList).not.toBeNull();
    expect(window.getComputedStyle(orderedList).listStyleType).toBe('decimal');
    expect(window.getComputedStyle(unorderedList).listStyleType).toBe('disc');
    expect(screen.getByText('First item')).toBeInTheDocument();
    expect(screen.getByText('Bullet item')).toBeInTheDocument();
  });

  it('renders forwarded markdown as markdown and keeps the preview attribution-only', async () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-forward-markdown',
          kind: 'text',
          body_format: 'markdown',
          body: '## Forwarded Title\n\n| Model | Status | Owner |\n| --- | --- | --- |\n| Xerox VersaLink C7020 MFP | Ready | ITinvent |\n\n**Source:** ITinvent',
          created_at: '2026-03-21T10:03:00Z',
          is_own: false,
          sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
          forward_preview: {
            id: 'msg-origin',
            sender_name: 'AI',
            kind: 'text',
            body: '## Forwarded Title',
            attachments_count: 0,
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
      />,
    );

    expect(screen.getByTestId('chat-forward-preview')).toHaveTextContent('Переслано от AI');
    expect(screen.getByTestId('chat-forward-preview')).not.toHaveTextContent('Forwarded Title');
    expect(screen.getByTestId('chat-forward-preview')).not.toHaveTextContent('## Forwarded Title');
    expect(await screen.findByRole('heading', { name: 'Forwarded Title' }, { timeout: 10000 })).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByTestId('markdown-table-scroll')).toBeInTheDocument();
  });

  it('avoids duplicating the original forwarded text inside the preview block', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-forward-same',
          kind: 'text',
          body: 'Оригинал',
          created_at: '2026-03-21T10:03:00Z',
          is_own: false,
          sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
          forward_preview: {
            id: 'msg-origin',
            sender_name: 'Task Author',
            kind: 'text',
            body: 'Оригинал',
            attachments_count: 0,
          },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
      />,
    );

    expect(screen.getByTestId('chat-forward-preview')).toBeInTheDocument();
    expect(screen.getByTestId('chat-forward-preview')).toHaveTextContent('Переслано от Task Author');
    expect(screen.getAllByText('Оригинал')).toHaveLength(1);
  });

  it('triggers reply on mobile long press', () => {
    vi.useFakeTimers();
    const onReplyMessage = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-3',
          kind: 'text',
          body: 'hello',
          is_own: true,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={onReplyMessage}
        compactMobile
      />,
    );

    fireEvent.touchStart(getBubbleSurfaceByText('hello'));
    vi.advanceTimersByTime(450);

    expect(onReplyMessage).toHaveBeenCalledTimes(1);
    expect(onReplyMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-3' }));
    vi.useRealTimers();
  });

  it('opens the message action menu on mobile long press when provided', () => {
    vi.useFakeTimers();
    const onReplyMessage = vi.fn();
    const onOpenMessageMenu = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-4',
          kind: 'text',
          body: 'menu',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={onReplyMessage}
        onOpenMessageMenu={onOpenMessageMenu}
        compactMobile
      />,
    );

    fireEvent.touchStart(getBubbleSurfaceByText('menu'));
    vi.advanceTimersByTime(450);

    expect(onOpenMessageMenu).toHaveBeenCalledTimes(1);
    expect(onOpenMessageMenu.mock.calls[0][0]).toEqual(expect.objectContaining({ id: 'msg-4' }));
    expect(onReplyMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('starts message selection on mobile long press after tiny finger movement', () => {
    vi.useFakeTimers();
    const onStartMessageSelection = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-long-select',
          kind: 'text',
          body: 'hold me',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        compactMobile
      />,
    );

    const bubble = getBubbleSurfaceByText('hold me');
    fireEvent.touchStart(bubble, { touches: [{ clientX: 120, clientY: 240 }] });
    fireEvent.touchMove(bubble, { touches: [{ clientX: 124, clientY: 246 }] });
    vi.advanceTimersByTime(450);

    expect(onStartMessageSelection).toHaveBeenCalledTimes(1);
    expect(onStartMessageSelection).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-long-select' }));
    vi.useRealTimers();
  });

  it('starts message selection on pure mobile hold without requiring finger movement', () => {
    vi.useFakeTimers();
    const onStartMessageSelection = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-pure-hold-select',
          kind: 'text',
          body: 'pure hold',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        mobileInteractionsEnabled
      />,
    );

    const bubble = getBubbleSurfaceByText('pure hold');
    fireEvent.touchStart(bubble, { touches: [{ clientX: 120, clientY: 240 }] });
    vi.advanceTimersByTime(450);

    expect(onStartMessageSelection).toHaveBeenCalledTimes(1);
    expect(onStartMessageSelection).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-pure-hold-select' }));
    vi.useRealTimers();
  });

  it('starts message selection on mobile long press even when the layout is wider than phone', () => {
    vi.useFakeTimers();
    const onStartMessageSelection = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-mobile-wide-select',
          kind: 'text',
          body: 'wide mobile hold',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        compactMobile={false}
        mobileInteractionsEnabled
      />,
    );

    fireEvent.touchStart(getBubbleSurfaceByText('wide mobile hold'), {
      touches: [{ clientX: 140, clientY: 260 }],
    });
    vi.advanceTimersByTime(450);

    expect(onStartMessageSelection).toHaveBeenCalledTimes(1);
    expect(onStartMessageSelection).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-mobile-wide-select' }));
    vi.useRealTimers();
  });

  it('keeps mobile long press alive through native touchcancel after a tiny movement', () => {
    vi.useFakeTimers();
    const onStartMessageSelection = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-touchcancel-select',
          kind: 'text',
          body: 'cancel-safe hold',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        mobileInteractionsEnabled
      />,
    );

    const bubble = getBubbleSurfaceByText('cancel-safe hold');
    fireEvent.touchStart(bubble, { touches: [{ clientX: 120, clientY: 240 }] });
    fireEvent.touchMove(bubble, { touches: [{ clientX: 124, clientY: 246 }] });
    fireEvent.touchCancel(bubble);
    vi.advanceTimersByTime(450);

    expect(onStartMessageSelection).toHaveBeenCalledTimes(1);
    expect(onStartMessageSelection).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-touchcancel-select' }));
    vi.useRealTimers();
  });

  it('keeps mobile long press alive through native touchcancel after pure hold', () => {
    vi.useFakeTimers();
    const onStartMessageSelection = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-touchcancel-pure-select',
          kind: 'text',
          body: 'pure cancel hold',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        mobileInteractionsEnabled
      />,
    );

    const bubble = getBubbleSurfaceByText('pure cancel hold');
    fireEvent.touchStart(bubble, { touches: [{ clientX: 120, clientY: 240 }] });
    fireEvent.touchCancel(bubble);
    vi.advanceTimersByTime(450);

    expect(onStartMessageSelection).toHaveBeenCalledTimes(1);
    expect(onStartMessageSelection).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-touchcancel-pure-select' }));
    vi.useRealTimers();
  });

  it('suppresses mobile native context menu and selects the message instead', () => {
    const onStartMessageSelection = vi.fn();
    const onOpenMessageMenu = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-mobile-context-select',
          kind: 'text',
          body: 'context hold',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        onOpenMessageMenu={onOpenMessageMenu}
        mobileInteractionsEnabled
      />,
    );

    fireEvent.contextMenu(getBubbleSurfaceByText('context hold'));

    expect(onStartMessageSelection).toHaveBeenCalledTimes(1);
    expect(onStartMessageSelection).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-mobile-context-select' }));
    expect(onOpenMessageMenu).not.toHaveBeenCalled();
  });

  it('starts message selection through pointer fallback when touch events are not delivered', () => {
    vi.useFakeTimers();
    const onStartMessageSelection = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-pointer-select',
          kind: 'text',
          body: 'pointer hold',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        mobileInteractionsEnabled
      />,
    );

    const bubble = getBubbleSurfaceByText('pointer hold');
    fireEvent.pointerDown(bubble, {
      pointerType: 'touch',
      pointerId: 9,
      clientX: 120,
      clientY: 240,
    });
    vi.advanceTimersByTime(450);

    expect(onStartMessageSelection).toHaveBeenCalledTimes(1);
    expect(onStartMessageSelection).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-pointer-select' }));
    vi.useRealTimers();
  });

  it('does not double-select when pointer and touch start fire for the same mobile hold', () => {
    vi.useFakeTimers();
    const onStartMessageSelection = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-dupe-gesture',
          kind: 'text',
          body: 'dupe hold',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        mobileInteractionsEnabled
      />,
    );

    const bubble = getBubbleSurfaceByText('dupe hold');
    fireEvent.pointerDown(bubble, {
      pointerType: 'touch',
      pointerId: 4,
      clientX: 120,
      clientY: 240,
    });
    fireEvent.touchStart(bubble, { touches: [{ clientX: 120, clientY: 240 }] });
    vi.advanceTimersByTime(450);

    expect(onStartMessageSelection).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('suppresses mobile context menu during a pending hold without selecting twice', () => {
    vi.useFakeTimers();
    const onStartMessageSelection = vi.fn();
    const onOpenMessageMenu = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-context-pending',
          kind: 'text',
          body: 'pending context',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        onOpenMessageMenu={onOpenMessageMenu}
        mobileInteractionsEnabled
      />,
    );

    const bubble = getBubbleSurfaceByText('pending context');
    fireEvent.pointerDown(bubble, {
      pointerType: 'touch',
      pointerId: 5,
      clientX: 120,
      clientY: 240,
    });
    fireEvent.contextMenu(bubble);
    vi.advanceTimersByTime(450);

    expect(onStartMessageSelection).toHaveBeenCalledTimes(1);
    expect(onOpenMessageMenu).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('cancels mobile long press when the finger moves like a scroll', () => {
    vi.useFakeTimers();
    const onStartMessageSelection = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-long-scroll',
          kind: 'text',
          body: 'scroll me',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onStartMessageSelection={onStartMessageSelection}
        compactMobile
      />,
    );

    const bubble = getBubbleSurfaceByText('scroll me');
    fireEvent.touchStart(bubble, { touches: [{ clientX: 120, clientY: 240 }] });
    fireEvent.touchMove(bubble, { touches: [{ clientX: 122, clientY: 270 }] });
    vi.advanceTimersByTime(450);

    expect(onStartMessageSelection).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('opens the message action menu at the pointer position on desktop right click', () => {
    const onOpenMessageMenu = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-ctx',
          kind: 'text',
          body: 'context menu',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onOpenMessageMenu={onOpenMessageMenu}
      />,
    );

    fireEvent.contextMenu(getBubbleSurfaceByText('context menu'), {
      clientX: 148,
      clientY: 212,
    });

    expect(onOpenMessageMenu).toHaveBeenCalledTimes(1);
    expect(onOpenMessageMenu.mock.calls[0][0]).toEqual(expect.objectContaining({ id: 'msg-ctx' }));
    expect(onOpenMessageMenu.mock.calls[0][1]).toEqual(expect.objectContaining({
      anchorReference: 'anchorPosition',
      anchorPosition: { left: 148, top: 212 },
    }));
  });

  it('renders an unread separator from the effective read marker', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          messages: [
            {
              id: 'msg-1',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'Read message',
              created_at: '2026-03-21T10:00:00Z',
              is_own: true,
              sender: { id: 1, username: 'author', full_name: 'Task Author' },
            },
            {
              id: 'msg-2',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'Unread message',
              created_at: '2026-03-21T10:01:00Z',
              is_own: false,
              sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
            },
          ],
          effectiveLastReadMessageId: 'msg-1',
        })}
      />,
    );

    expect(screen.getByTestId('chat-unread-separator')).toBeInTheDocument();
  });

  it('forwards message-list load older and jump-to-latest actions', () => {
    const onLoadOlder = vi.fn();
    const onJumpToLatest = vi.fn();

    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          activeConversation: {
            ...buildThreadProps().activeConversation,
            unread_count: 2,
          },
          messages: [
            {
              id: 'msg-list-action',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'List action anchor',
              created_at: '2026-03-21T10:00:00Z',
              is_own: false,
              sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
            },
          ],
          messagesHasMore: true,
          showJumpToLatest: true,
          onLoadOlder,
          onJumpToLatest,
        })}
      />,
    );

    const messageListActionButtons = screen.getAllByRole('button')
      .filter((button) => !button.getAttribute('aria-label') && String(button.textContent || '').trim());

    expect(messageListActionButtons).toHaveLength(1);

    fireEvent.click(messageListActionButtons[0]);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('chat-jump-to-latest'));
    expect(onJumpToLatest).toHaveBeenCalledTimes(1);
  });

  it('does not auto-load older history on initial mobile render', () => {
    const intersection = installIntersectionObserverMock();
    const onLoadOlder = vi.fn();

    try {
      renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            messages: [
              {
                id: 'msg-mobile-history',
                conversation_id: 'conv-1',
                kind: 'text',
                body: 'Mobile history anchor',
                created_at: '2026-03-21T10:00:00Z',
                is_own: false,
                sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
              },
            ],
            messagesHasMore: true,
            onLoadOlder,
          })}
        />,
      );

      expect(intersection.observers).toHaveLength(0);
      expect(onLoadOlder).not.toHaveBeenCalled();

      const loadOlderButton = screen.getAllByRole('button')
        .find((button) => !button.getAttribute('aria-label') && String(button.textContent || '').trim());
      expect(loadOlderButton).toBeTruthy();
      fireEvent.click(loadOlderButton);
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
    } finally {
      intersection.restore();
    }
  });

  it('does not auto-load older history on initial desktop render', () => {
    const intersection = installIntersectionObserverMock();
    const onLoadOlder = vi.fn();

    try {
      renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            isMobile: false,
            compactMobile: false,
            messages: [
              {
                id: 'msg-desktop-history',
                conversation_id: 'conv-1',
                kind: 'text',
                body: 'Desktop history anchor',
                created_at: '2026-03-21T10:00:00Z',
                is_own: false,
                sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
              },
            ],
            messagesHasMore: true,
            onLoadOlder,
          })}
        />,
      );

      expect(intersection.observers).toHaveLength(0);
      expect(onLoadOlder).not.toHaveBeenCalled();
    } finally {
      intersection.restore();
    }
  });

  it('does not auto-load older history when the thread is not scrollable', async () => {
    const intersection = installIntersectionObserverMock();
    const onLoadOlder = vi.fn();

    try {
      renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            messages: [
              {
                id: 'msg-short-history',
                conversation_id: 'conv-1',
                kind: 'text',
                body: 'Short history anchor',
                created_at: '2026-03-21T10:00:00Z',
                is_own: false,
                sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
              },
            ],
            messagesHasMore: true,
            onLoadOlder,
          })}
        />,
      );

      const scrollRoot = screen.getByTestId('chat-thread-scroll');
      Object.defineProperty(scrollRoot, 'scrollTop', { configurable: true, writable: true, value: 0 });
      Object.defineProperty(scrollRoot, 'scrollHeight', { configurable: true, value: 480 });
      Object.defineProperty(scrollRoot, 'clientHeight', { configurable: true, value: 480 });

      await act(async () => {
        fireEvent.wheel(scrollRoot, { deltaY: -80 });
      });

      expect(intersection.observers).toHaveLength(0);
      expect(onLoadOlder).not.toHaveBeenCalled();
    } finally {
      intersection.restore();
    }
  });

  it('auto-loads older history only after the user scrolls near the top', async () => {
    const intersection = installIntersectionObserverMock();
    const onLoadOlder = vi.fn();

    try {
      renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            messages: [
              {
                id: 'msg-scroll-history',
                conversation_id: 'conv-1',
                kind: 'text',
                body: 'Scroll history anchor',
                created_at: '2026-03-21T10:00:00Z',
                is_own: false,
                sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
              },
            ],
            messagesHasMore: true,
            onLoadOlder,
          })}
        />,
      );

      const scrollRoot = screen.getByTestId('chat-thread-scroll');
      Object.defineProperty(scrollRoot, 'scrollTop', { configurable: true, writable: true, value: 0 });
      Object.defineProperty(scrollRoot, 'scrollHeight', { configurable: true, value: 2400 });
      Object.defineProperty(scrollRoot, 'clientHeight', { configurable: true, value: 600 });

      await act(async () => {
        fireEvent.wheel(scrollRoot, { deltaY: -80 });
      });

      expect(intersection.observers).toHaveLength(1);

      act(() => {
        intersection.observers[0].trigger(true);
      });

      expect(onLoadOlder).toHaveBeenCalledTimes(1);
    } finally {
      intersection.restore();
    }
  });

  it('does not repeat auto-load older while an older request is already loading', async () => {
    const intersection = installIntersectionObserverMock();
    const onLoadOlder = vi.fn();

    try {
      renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            messages: [
              {
                id: 'msg-loading-history',
                conversation_id: 'conv-1',
                kind: 'text',
                body: 'Loading history anchor',
                created_at: '2026-03-21T10:00:00Z',
                is_own: false,
                sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
              },
            ],
            messagesHasMore: true,
            loadingOlder: true,
            onLoadOlder,
          })}
        />,
      );

      const scrollRoot = screen.getByTestId('chat-thread-scroll');
      Object.defineProperty(scrollRoot, 'scrollTop', { configurable: true, writable: true, value: 0 });
      Object.defineProperty(scrollRoot, 'scrollHeight', { configurable: true, value: 2400 });
      Object.defineProperty(scrollRoot, 'clientHeight', { configurable: true, value: 600 });

      await act(async () => {
        fireEvent.wheel(scrollRoot, { deltaY: -80 });
      });

      expect(intersection.observers).toHaveLength(1);

      act(() => {
        intersection.observers[0].trigger(true);
      });

      expect(onLoadOlder).not.toHaveBeenCalled();
    } finally {
      intersection.restore();
    }
  });

  it('renders inline date dividers on mobile without a floating sticky pill', () => {
    vi.setSystemTime(new Date('2026-06-29T12:00:00.000Z'));

    const { container } = renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          isMobile: true,
          compactMobile: true,
          messages: [
            {
              id: 'msg-old',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'Old message',
              created_at: '2026-06-27T10:00:00.000Z',
              is_own: false,
              sender: { id: 2, username: 'peer', full_name: 'Peer User' },
            },
            {
              id: 'msg-new',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'Today message',
              created_at: '2026-06-29T10:00:00.000Z',
              is_own: true,
              sender: { id: 1, username: 'author', full_name: 'Task Author' },
            },
          ],
        })}
      />,
    );

    expect(screen.getByText('27 июня')).toBeInTheDocument();
    expect(screen.getByText('Сегодня')).toBeInTheDocument();
    expect(container.querySelector('[data-date-marker]')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-date-marker]')).toHaveLength(2);

    vi.useRealTimers();
  });

  it('renders a pinned message bar and forwards open/unpin actions', () => {
    const onOpenPinnedMessage = vi.fn();
    const onUnpinPinnedMessage = vi.fn();

    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          pinnedMessage: {
            id: 'msg-7',
            senderName: 'Task Author',
            preview: 'Pinned preview',
          },
          onOpenPinnedMessage,
          onUnpinPinnedMessage,
        })}
      />,
    );

    fireEvent.click(screen.getByTestId('chat-pinned-message-open'));
    expect(onOpenPinnedMessage).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('chat-pinned-message-close'));
    expect(onUnpinPinnedMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps discussion available and opens the task from a completed-task banner', () => {
    const onOpenTask = vi.fn();

    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          activeConversation: {
            id: 'task-conv',
            kind: 'task',
            title: 'Задача: Старое название',
            task_id: 'task-1',
            task_title: 'Закрытая задача',
            task_status: 'done',
            task_completed_at: '2026-06-23T09:32:00',
          },
          activeConversationId: 'task-conv',
          onOpenTask,
        })}
      />,
    );

    expect(screen.getByTestId('task-completed-banner')).toHaveTextContent('Задача выполнена 23.06.2026 в 09:32');
    expect(screen.getByText('Закрытая задача')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeEnabled();

    fireEvent.click(within(screen.getByTestId('task-completed-banner')).getByRole('button', { name: 'Открыть задачу' }));
    expect(onOpenTask).toHaveBeenCalledWith('task-1');
  });

  it('does not show the completed-task banner for an active task', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          activeConversation: {
            id: 'task-conv',
            kind: 'task',
            title: 'Активная задача',
            task_id: 'task-1',
            task_status: 'in_progress',
          },
          activeConversationId: 'task-conv',
        })}
      />,
    );

    expect(screen.queryByTestId('task-completed-banner')).not.toBeInTheDocument();
  });

  it('renders Telegram-like message selection controls and actions', () => {
    const onToggleMessageSelection = vi.fn();
    const onClearMessageSelection = vi.fn();
    const onCopySelectedMessages = vi.fn();
    const onReplySelectedMessage = vi.fn();
    const onForwardSelectedMessages = vi.fn();
    const onDeleteSelectedMessages = vi.fn();

    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          messages: [
            {
              id: 'msg-select-1',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'Selected message',
              created_at: '2026-03-21T10:00:00Z',
              is_own: true,
              sender: { id: 1, username: 'author', full_name: 'Task Author' },
            },
            {
              id: 'msg-select-2',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'Second message',
              created_at: '2026-03-21T10:01:00Z',
              is_own: false,
              sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
            },
          ],
          selectedMessageIds: ['msg-select-1'],
          selectedMessageCount: 1,
          canReplySelectedMessage: true,
          canCopySelectedMessages: true,
          canDeleteSelectedMessages: true,
          onToggleMessageSelection,
          onClearMessageSelection,
          onCopySelectedMessages,
          onReplySelectedMessage,
          onForwardSelectedMessages,
          onDeleteSelectedMessages,
        })}
      />,
    );

    expect(screen.getByTestId('chat-selection-toolbar')).toBeInTheDocument();
    expect(screen.getByTestId('chat-selection-action-dock')).toBeInTheDocument();
    expect(screen.getByTestId('chat-selection-count-badge')).toHaveTextContent('1');
    expect(screen.getByTestId('chat-selection-reply-action')).toHaveTextContent('Ответить');
    expect(screen.getByTestId('chat-selection-forward-action')).toHaveTextContent('Переслать');
    expect(screen.queryByTestId('chat-selection-count-label')).not.toBeInTheDocument();
    // Удаление на мобильном живёт в верхнем тулбаре (паритет с десктопом),
    // а не в нижнем доке.
    expect(screen.queryByTestId('chat-selection-delete-action')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-selection-header-delete-action')).toBeInTheDocument();
    expect(screen.queryByText('Task Assignee')).not.toBeInTheDocument();
    expect(getComputedStyle(screen.getByText('Selected message').closest('[data-chat-message-id]')).backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(screen.getByText('Selected message').closest('[data-chat-bubble-surface="true"]')).toHaveStyle({
      outline: 'none',
      border: 'none',
    });

    fireEvent.click(screen.getByTestId('chat-message-select-msg-select-2'));
    expect(onToggleMessageSelection).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg-select-2' }));

    fireEvent.click(screen.getByTestId('chat-selection-copy-action'));
    expect(onCopySelectedMessages).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('chat-selection-reply-action'));
    expect(onReplySelectedMessage).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('chat-selection-header-forward-action'));
    expect(onForwardSelectedMessages).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('chat-selection-forward-action'));
    expect(onForwardSelectedMessages).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId('chat-selection-header-delete-action'));
    expect(onDeleteSelectedMessages).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('chat-selection-clear'));
    expect(onClearMessageSelection).toHaveBeenCalledTimes(1);
  });

  it('disables mobile selection reply when multiple messages are selected', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          messages: [
            {
              id: 'msg-select-many-1',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'First selected message',
              created_at: '2026-03-21T10:00:00Z',
              is_own: true,
              sender: { id: 1, username: 'author', full_name: 'Task Author' },
            },
            {
              id: 'msg-select-many-2',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'Second selected message',
              created_at: '2026-03-21T10:01:00Z',
              is_own: false,
              sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
            },
          ],
          selectedMessageIds: ['msg-select-many-1', 'msg-select-many-2'],
          selectedMessageCount: 2,
          canReplySelectedMessage: false,
          canCopySelectedMessages: true,
          onClearMessageSelection: vi.fn(),
          onCopySelectedMessages: vi.fn(),
          onForwardSelectedMessages: vi.fn(),
          onReplySelectedMessage: vi.fn(),
        })}
      />,
    );

    expect(screen.getByTestId('chat-selection-count-badge')).toHaveTextContent('2');
    expect(screen.getByTestId('chat-selection-reply-action')).toBeDisabled();
    expect(screen.getByTestId('chat-selection-forward-action')).not.toBeDisabled();
  });

  it('supports a left-edge swipe back gesture on mobile thread', () => {
    const onBack = vi.fn();

    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          onBack,
          messages: [
            {
              id: 'msg-swipe',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'Swipe back',
              created_at: '2026-03-21T10:02:00Z',
              is_own: false,
              sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
            },
          ],
        })}
      />,
    );

    const threadRoot = screen.getByTestId('chat-thread-root');
    fireEvent.touchStart(threadRoot, { touches: [{ clientX: 14, clientY: 220 }] });
    fireEvent.touchMove(threadRoot, { touches: [{ clientX: 128, clientY: 224 }] });
    fireEvent.touchEnd(threadRoot, { changedTouches: [{ clientX: 138, clientY: 226 }] });

    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('renders multiple images as a gallery and places message meta on the media surface', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-media',
          kind: 'file',
          created_at: '2026-03-21T10:05:00Z',
          is_own: true,
          delivery_status: 'read',
          attachments: [
            { id: 'att-1', file_name: 'one.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-2', file_name: 'two.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-3', file_name: 'three.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
          ],
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        compactMobile
      />,
    );

    expect(screen.getByTestId('chat-attachment-gallery')).toBeInTheDocument();
    expect(screen.getByTestId('chat-bubble-meta-media')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-bubble-meta-bottom')).not.toBeInTheDocument();
  });

  it('collapses albums above ten tiles with a +N overlay', () => {
    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-gallery-large',
          kind: 'file',
          created_at: '2026-03-21T10:06:00Z',
          is_own: false,
          attachments: [
            { id: 'att-1', file_name: 'one.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-2', file_name: 'two.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-3', file_name: 'three.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-4', file_name: 'four.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-5', file_name: 'five.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-6', file_name: '6.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-7', file_name: '7.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-8', file_name: '8.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-9', file_name: '9.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-10', file_name: '10.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
            { id: 'att-11', file_name: '11.jpg', mime_type: 'image/jpeg', file_size: 1024, width: 1200, height: 900 },
          ],
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        compactMobile
      />,
    );

    expect(screen.getByTestId('chat-attachment-gallery')).toBeInTheDocument();
    expect(screen.getByText('+1')).toBeInTheDocument();
  });

  it('uses an accessible 44px selection target on phone and a compact circle on desktop', () => {
    const { rerender } = renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'msg-circle-size',
          kind: 'text',
          body: 'circle size',
          is_own: false,
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        selectionMode
        selected
        compactMobile
      />,
    );

    expect(screen.getByTestId('chat-message-select-msg-circle-size')).toHaveStyle({
      width: '44px',
      height: '44px',
      top: '50%',
    });

    rerender(
      <ThemeProvider theme={theme}>
        <ChatBubble
          conversationKind="direct"
          message={{
            id: 'msg-circle-size',
            kind: 'text',
            body: 'circle size',
            is_own: false,
          }}
          navigate={vi.fn()}
          theme={theme}
          ui={ui}
          onOpenReads={vi.fn()}
          onOpenAttachmentPreview={vi.fn()}
          onReplyMessage={vi.fn()}
          selectionMode
          selected
          compactMobile={false}
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('chat-message-select-msg-circle-size')).toHaveStyle({
      width: '26px',
      height: '26px',
    });
  });
});

describe('ChatThread composer', () => {
  it('opens the deferred picker as a popover above the composer without squeezing the thread', async () => {
    const onCloseEmojiPicker = vi.fn();
    const onOpenEmojiPicker = vi.fn();

    renderWithTheme(
      <ChatEmojiUiContext.Provider value={buildEmojiUi({ onCloseEmojiPicker, onOpenEmojiPicker })}>
        <ChatThread
          {...buildThreadProps({
            isMobile: false,
            compactMobile: false,
            desktopEmojiPickerOpen: true,
            onCloseEmojiPicker,
            onOpenEmojiPicker,
          })}
        />
      </ChatEmojiUiContext.Provider>,
    );

    const panel = await screen.findByTestId('chat-desktop-emoji-panel');
    expect(panel).toHaveAttribute('role', 'dialog');
    expect(panel).toHaveAttribute('data-layout', 'popover');
    expect(panel).toHaveStyle({ position: 'absolute' });
    expect(await within(panel).findByTestId('chat-emoji-panel')).toHaveAttribute(
      'data-layout',
      'desktop-docked',
    );
    expect(within(panel).getByRole('tab', { name: 'Эмодзи' })).toBeInTheDocument();
    expect(within(panel).getByRole('tab', { name: 'Стикеры' })).toBeInTheDocument();
    expect(within(panel).queryByRole('tab', { name: 'GIF' })).not.toBeInTheDocument();
    // Поповер открыт → клик по кнопке смайла закрепляет панель (pinned),
    // а не закрывает её — Telegram Desktop semantics.
    expect(screen.getByTestId('chat-composer-emoji-button')).toHaveAccessibleName(
      'Закрепить панель эмодзи',
    );
    // Поповер позиционируется абсолютно над полем ввода: у корня треда
    // не появляется резервный отступ — лента не сжимается.
    expect(screen.getByTestId('chat-thread-root').style.paddingInlineEnd).toBe('');

    fireEvent.click(screen.getByTestId('chat-composer-emoji-button'));
    expect(onOpenEmojiPicker).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(onCloseEmojiPicker).toHaveBeenCalledTimes(1);
  });

  it('keeps the emoji popover anchored to the composer at any thread width', () => {
    let width = 1000;
    const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width, height: 800, top: 0, bottom: 800, left: 0, right: width }));
    const previousObserver = globalThis.ResizeObserver;
    const callbacks = [];
    globalThis.ResizeObserver = class {
      constructor(callback) { callbacks.push(callback); }
      observe() {}
      disconnect() {}
      unobserve() {}
    };
    try {
      const { unmount } = renderWithTheme(
        <ChatEmojiUiContext.Provider value={buildEmojiUi()}>
          <ChatThread {...buildThreadProps({ isMobile: false, compactMobile: false, desktopEmojiPickerOpen: true })} />
        </ChatEmojiUiContext.Provider>,
      );
      const root = screen.getByTestId('chat-thread-root');
      const panel = screen.getByTestId('chat-desktop-emoji-panel');
      expect(panel).toHaveAttribute('data-layout', 'popover');
      expect(root.style.paddingInlineEnd).toBe('');
      act(() => { width = 460; callbacks.forEach(callback => callback([])); });
      expect(panel).toHaveAttribute('data-layout', 'popover');
      expect(root.style.paddingInlineEnd).toBe('');
      act(() => { width = 1600; callbacks.forEach(callback => callback([])); });
      expect(panel).toHaveAttribute('data-layout', 'popover');
      unmount();
    } finally {
      measure.mockRestore();
      globalThis.ResizeObserver = previousObserver;
    }
  });

  it('does not render the desktop picker panel in compact mobile layout', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({ desktopEmojiPickerOpen: true })}
      />,
    );

    expect(screen.queryByTestId('chat-desktop-emoji-panel')).not.toBeInTheDocument();
  });

  it('keeps mobile message long-press policy independent from compact phone layout', () => {
    expect(isMobileMessageLongPress({ mobileInteractionsEnabled: true, compactMobile: false })).toBe(true);
    expect(isMobileMessageLongPress({ mobileInteractionsEnabled: false, compactMobile: true })).toBe(true);
    expect(isMobileMessageLongPress({ mobileInteractionsEnabled: false, compactMobile: false })).toBe(false);
    expect(shouldSuppressNativeMessageGesture({ mobileInteractionsEnabled: true, compactMobile: false })).toBe(true);
    expect(shouldSuppressNativeMessageGesture({ mobileInteractionsEnabled: false, compactMobile: false })).toBe(false);
    expect(shouldCancelLongPressMove({
      startX: 100,
      startY: 100,
      currentX: 106,
      currentY: 121,
    })).toBe(false);
    expect(shouldCancelLongPressMove({
      startX: 100,
      startY: 100,
      currentX: 103,
      currentY: 132,
    })).toBe(true);
  });

  it('adds only a compact keyboard spacer on mobile and no spacer elsewhere', () => {
    expect(getChatKeyboardBottomSpacer({
      compactMobile: true,
      keyboardInset: 280,
      composerHeight: 112,
    })).toBe(20);
    expect(getChatKeyboardBottomSpacer({
      compactMobile: true,
      keyboardInset: 280,
      composerHeight: 260,
    })).toBe(32);
    expect(getChatKeyboardBottomSpacer({
      compactMobile: false,
      keyboardInset: 280,
      composerHeight: 112,
    })).toBe(0);
    expect(getChatKeyboardBottomSpacer({
      compactMobile: true,
      keyboardInset: 0,
      composerHeight: 112,
    })).toBe(0);
  });

  it('detects a mention trigger at the composer caret', () => {
    expect(getComposerMentionTrigger('Привет @ass', 11)).toEqual({
      start: 7,
      end: 11,
      query: 'ass',
    });
    expect(getComposerMentionTrigger('mail@test', 9)).toBeNull();
    expect(getComposerMentionTrigger('Привет @ass ignee', 16)).toBeNull();
  });

  it('shows mention suggestions and inserts the selected user into the composer', () => {
    function MentionComposerHarness() {
      const [text, setText] = React.useState('');
      return (
        <ChatThread
          {...buildThreadProps({
            messageText: text,
            onMessageTextChange: setText,
            mentionCandidates: [
              {
                id: 2,
                username: 'assignee',
                full_name: 'Task Assignee',
                presence: { is_online: true },
              },
            ],
          })}
        />
      );
    }

    renderWithTheme(<MentionComposerHarness />);
    const composer = screen.getByTestId('chat-composer-textarea');
    fireEvent.change(composer, {
      target: {
        value: '@a',
        selectionStart: 2,
        selectionEnd: 2,
      },
    });

    expect(screen.getByTestId('chat-mention-suggestions')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('chat-mention-option-assignee'));
    expect(composer).toHaveValue('@assignee ');
  });

  it('offers @все only to the owner and moderators of a group', () => {
    const members = [
      { user: { id: 1 }, member_role: 'owner' },
      { user: { id: 2 }, member_role: 'member' },
    ];
    const typeAt = () => {
      fireEvent.change(screen.getByTestId('chat-composer-textarea'), {
        target: { value: '@', selectionStart: 1, selectionEnd: 1 },
      });
    };
    const renderAs = (currentUserId, kind = 'group') => renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          currentUserId,
          activeConversation: { id: 'g-1', title: 'Группа', kind, unread_count: 0, members },
          activeConversationId: 'g-1',
          mentionCandidates: [{ id: 2, username: 'assignee', full_name: 'Task Assignee' }],
        })}
      />,
    );

    const owner = renderAs(1);
    typeAt();
    expect(screen.getByTestId('chat-mention-option-все')).toBeInTheDocument();
    owner.unmount();

    const member = renderAs(2);
    typeAt();
    expect(screen.getByTestId('chat-mention-option-assignee')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-mention-option-все')).not.toBeInTheDocument();
    member.unmount();

    renderAs(1, 'direct');
    typeAt();
    expect(screen.queryByTestId('chat-mention-option-все')).not.toBeInTheDocument();
  });

  it('keeps mobile Enter reserved for mention insertion when mention suggestions are open', () => {
    const onComposerKeyDown = vi.fn();

    function MentionComposerHarness() {
      const [text, setText] = React.useState('');
      return (
        <ChatThread
          {...buildThreadProps({
            messageText: text,
            onMessageTextChange: setText,
            onComposerKeyDown,
            mentionCandidates: [
              {
                id: 2,
                username: 'assignee',
                full_name: 'Task Assignee',
                presence: { is_online: true },
              },
            ],
          })}
        />
      );
    }

    renderWithTheme(<MentionComposerHarness />);
    const composer = screen.getByTestId('chat-composer-textarea');
    fireEvent.change(composer, {
      target: {
        value: '@a',
        selectionStart: 2,
        selectionEnd: 2,
      },
    });

    expect(screen.getByTestId('chat-mention-suggestions')).toBeInTheDocument();

    const notPrevented = fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' });

    expect(notPrevented).toBe(false);
    expect(composer).toHaveValue('@assignee ');
    expect(onComposerKeyDown).not.toHaveBeenCalled();
  });

  it('renders selected files and forwards composer submit interactions', () => {
    const onOpenFileDialog = vi.fn();
    const onClearSelectedFiles = vi.fn();
    const onComposerKeyDown = vi.fn();
    const onSendMessage = vi.fn();

    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          isMobile: false,
          compactMobile: false,
          messageText: 'ready',
          selectedFiles: [
            new File(['one'], 'report.pdf', { type: 'application/pdf' }),
            new File(['two'], 'photo.png', { type: 'image/png' }),
            new File(['three'], 'archive.zip', { type: 'application/zip' }),
            new File(['four'], 'notes.txt', { type: 'text/plain' }),
          ],
          selectedFilesSummary: {
            finalTotalBytes: 4096,
            originalTotalBytes: 8192,
          },
          fileCaption: 'caption',
          onOpenFileDialog,
          onClearSelectedFiles,
          onComposerKeyDown,
          onSendMessage,
        })}
      />,
    );

    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    expect(screen.getByText('photo.png')).toBeInTheDocument();
    expect(screen.getByText('archive.zip')).toBeInTheDocument();
    expect(screen.getByText('+1')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Изменить'));
    fireEvent.click(screen.getByText('Очистить'));
    expect(onOpenFileDialog).toHaveBeenCalledTimes(1);
    expect(onClearSelectedFiles).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByTestId('chat-composer-textarea'), { key: 'Enter', code: 'Enter' });
    expect(onComposerKeyDown).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('chat-composer-textarea')).toHaveAttribute('enterkeyhint', 'send');

    const sendButton = screen.getByTestId('chat-composer-send-button');
    expect(sendButton).not.toBeDisabled();
    fireEvent.click(sendButton);
    expect(onSendMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps mobile Enter as a textarea newline instead of forwarding submit', () => {
    const onComposerKeyDown = vi.fn();

    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          compactMobile: true,
          messageText: 'line one',
          onComposerKeyDown,
        })}
      />,
    );

    const composer = screen.getByTestId('chat-composer-textarea');
    expect(composer).toHaveAttribute('enterkeyhint', 'enter');

    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' });

    expect(onComposerKeyDown).not.toHaveBeenCalled();
  });

  it('renders Telegram-style quick and original file drop zones during drag over', () => {
    const onComposerDrop = vi.fn();
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          isFileDragActive: true,
          onComposerDrop,
        })}
      />,
    );

    expect(screen.getByTestId('chat-file-drop-overlay')).toBeInTheDocument();
    expect(screen.getAllByText('Перетащите сюда фотографии')).toHaveLength(2);
    expect(screen.getByText('для отправки их без сжатия')).toBeInTheDocument();
    expect(screen.getByText('для быстрой отправки')).toBeInTheDocument();

    const file = new File(['photo'], 'photo.jpg', { type: 'image/jpeg' });
    fireEvent.drop(screen.getByTestId('chat-file-drop-as-file'), {
      dataTransfer: { files: [file] },
    });
    expect(onComposerDrop).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'drop' }),
      { sendMediaAsFiles: true },
    );
  });

  it('switches the drop copy to files and keeps quick drop in media mode', () => {
    const onComposerDrop = vi.fn();
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          isFileDragActive: true,
          onComposerDrop,
        })}
      />,
    );

    const overlay = screen.getByTestId('chat-file-drop-overlay');
    fireEvent.dragOver(overlay, {
      dataTransfer: {
        types: ['Files'],
        items: [{ kind: 'file', type: 'application/pdf' }],
        dropEffect: 'none',
      },
    });
    expect(screen.getAllByText('Перетащите сюда файлы')).toHaveLength(2);

    const file = new File(['document'], 'report.pdf', { type: 'application/pdf' });
    fireEvent.drop(screen.getByTestId('chat-file-drop-quick'), {
      dataTransfer: { files: [file] },
    });
    expect(onComposerDrop).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'drop' }),
      { sendMediaAsFiles: false },
    );
  });

  it('reserves only a small bottom gap for compact mobile keyboard layout', () => {
    expect(getChatKeyboardBottomSpacer({
      compactMobile: true,
      keyboardInset: 220,
      composerHeight: 96,
    })).toBe(17);

    expect(getChatKeyboardBottomSpacer({
      compactMobile: true,
      keyboardInset: 0,
      composerHeight: 96,
    })).toBe(0);

    expect(getChatKeyboardBottomSpacer({
      compactMobile: false,
      keyboardInset: 220,
      composerHeight: 96,
    })).toBe(0);
  });

  it('preserves thread scroll position when entering selection mode', async () => {
    const messages = [
      {
        id: 'msg-anchor-1',
        conversation_id: 'conv-1',
        kind: 'text',
        body: 'Anchor one',
        created_at: '2026-03-21T10:00:00Z',
        is_own: false,
        sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
      },
      {
        id: 'msg-anchor-2',
        conversation_id: 'conv-1',
        kind: 'text',
        body: 'Anchor two',
        created_at: '2026-03-21T10:01:00Z',
        is_own: true,
        sender: { id: 1, username: 'author', full_name: 'Task Author' },
      },
    ];
    const { rerender } = renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          messages,
          selectedMessageCount: 0,
          selectedMessageIds: [],
        })}
      />,
    );

    const threadScroll = screen.getByTestId('chat-thread-scroll');
    let scrollTop = 240;
    Object.defineProperty(threadScroll, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = Number(value);
      },
    });
    Object.defineProperty(threadScroll, 'scrollHeight', {
      configurable: true,
      get: () => 1200,
    });
    Object.defineProperty(threadScroll, 'clientHeight', {
      configurable: true,
      get: () => 400,
    });

    fireEvent.scroll(threadScroll, { target: { scrollTop: 240 } });
    scrollTop = 312;

    rerender(
      <ThemeProvider theme={theme}>
        <ChatThread
          {...buildThreadProps({
            messages,
            selectedMessageCount: 1,
            selectedMessageIds: ['msg-anchor-1'],
          })}
        />
      </ThemeProvider>,
    );

    await act(async () => {
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
    });

    expect(scrollTop).toBe(240);
  });

  it('keeps the thread pinned to bottom when the composer height grows', async () => {
    let resizeObserverCallback = null;
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class ResizeObserverMock {
      constructor(callback) {
        resizeObserverCallback = callback;
      }

      observe() {}

      disconnect() {}
    };

    try {
      renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            messages: [
              {
                id: 'msg-1',
                conversation_id: 'conv-1',
                kind: 'text',
                body: 'Latest message',
                created_at: '2026-03-21T10:02:00Z',
                is_own: true,
                sender: { id: 1, username: 'author', full_name: 'Task Author' },
              },
            ],
          })}
        />,
      );

      const threadScroll = screen.getByTestId('chat-thread-scroll');
      const composerDock = screen.getByTestId('chat-composer-dock');

      let scrollHeight = 1200;
      let clientHeight = 400;
      let scrollTop = 800;

      Object.defineProperty(threadScroll, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(threadScroll, 'clientHeight', {
        configurable: true,
        get: () => clientHeight,
      });
      Object.defineProperty(threadScroll, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value) => {
          scrollTop = Number(value);
        },
      });

      composerDock.getBoundingClientRect = () => ({
        width: 320,
        height: 168,
        top: 0,
        left: 0,
        right: 320,
        bottom: 168,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      clientHeight = 332;

      await act(async () => {
        resizeObserverCallback?.();
      });

      expect(scrollTop).toBe(scrollHeight - clientHeight);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('keeps bottom pinning after the composer dock remounts and ignores growth when unpinned', async () => {
    const observers = [];
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class ResizeObserverMock {
      constructor(callback) {
        this.callback = callback;
        this.nodes = new Set();
        observers.push(this);
      }

      observe(node) {
        this.nodes.add(node);
      }

      unobserve(node) {
        this.nodes.delete(node);
      }

      disconnect() {
        this.nodes.clear();
      }
    };

    const message = {
      id: 'msg-1',
      conversation_id: 'conv-1',
      kind: 'text',
      body: 'Latest message',
      created_at: '2026-03-21T10:02:00Z',
      is_own: true,
      sender: { id: 1, username: 'author', full_name: 'Task Author' },
    };

    try {
      const { rerender } = renderWithTheme(
        <ChatThread {...buildThreadProps({ messages: [message] })} />,
      );

      const threadScroll = screen.getByTestId('chat-thread-scroll');
      let scrollHeight = 1200;
      let clientHeight = 400;
      let scrollTop = 800;

      Object.defineProperty(threadScroll, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(threadScroll, 'clientHeight', {
        configurable: true,
        get: () => clientHeight,
      });
      Object.defineProperty(threadScroll, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value) => {
          scrollTop = Number(value);
        },
      });

      // Pin to the bottom: distance 0 <= COMPOSER_STICK_DISTANCE_PX.
      fireEvent.scroll(threadScroll, { target: { scrollTop: 800 } });

      const firstDock = screen.getByTestId('chat-composer-dock');

      // Swapping composer implementations remounts the dock node (the bridge
      // wraps ChatComposer, so the DOM node is replaced, not reused).
      const composerTextBridge = {
        subscribe: vi.fn(() => () => {}),
        getSnapshot: vi.fn(() => ''),
        setMessageText: vi.fn(),
        onComposerKeyDown: vi.fn(),
        onComposerSelectionSync: vi.fn(),
      };
      rerender(
        <ThemeProvider theme={theme}>
          <ChatThread {...buildThreadProps({ messages: [message], composerTextBridge })} />
        </ThemeProvider>,
      );
      const secondDock = screen.getByTestId('chat-composer-dock');
      expect(secondDock).not.toBe(firstDock);

      // The remounted dock must be observed again — a stale observer on the
      // detached node is the R22 regression.
      const dockObserver = observers.find((observer) => observer.nodes.has(secondDock));
      expect(dockObserver).toBeTruthy();

      secondDock.getBoundingClientRect = () => ({
        width: 320,
        height: 200,
        top: 0,
        left: 0,
        right: 320,
        bottom: 200,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      scrollHeight = 1308;

      await act(async () => {
        dockObserver.callback([{ target: secondDock }]);
      });

      expect(scrollTop).toBe(scrollHeight - clientHeight);

      // A reader who scrolled up must not be pulled down by composer growth.
      fireEvent.scroll(threadScroll, { target: { scrollTop: 300 } });
      secondDock.getBoundingClientRect = () => ({
        width: 320,
        height: 260,
        top: 0,
        left: 0,
        right: 320,
        bottom: 260,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      scrollHeight = 1368;

      await act(async () => {
        dockObserver.callback([{ target: secondDock }]);
      });

      expect(scrollTop).toBe(300);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('compensates reaction height from the reacted message upward without moving lower messages', () => {
    const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
    const messageHeights = new Map([
      ['msg-reaction-resize', 72],
      ['msg-after-reaction', 64],
    ]);
    Element.prototype.getBoundingClientRect = function getBoundingClientRectMock() {
      const messageId = this.getAttribute?.('data-message-id');
      if (messageId && messageHeights.has(messageId)) {
        const height = messageHeights.get(messageId);
        return {
          width: 320,
          height,
          top: 0,
          left: 0,
          right: 320,
          bottom: height,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      }
      return originalGetBoundingClientRect.call(this);
    };

    const threadScrollRef = React.createRef();
    const threadContentRef = React.createRef();
    const baseMessages = [
      {
        id: 'msg-reaction-resize',
        conversation_id: 'conv-1',
        kind: 'text',
        body: 'Reacted message',
        created_at: '2026-03-21T10:02:00Z',
        is_own: false,
        sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
      },
      {
        id: 'msg-after-reaction',
        conversation_id: 'conv-1',
        kind: 'text',
        body: 'Lower message must stay anchored',
        created_at: '2026-03-21T10:03:00Z',
        is_own: true,
        sender: { id: 1, username: 'me', full_name: 'Me' },
      },
    ];

    try {
      const { rerender } = renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            messages: baseMessages,
            threadScrollRef,
            threadContentRef,
          })}
        />,
      );

      const threadScroll = screen.getByTestId('chat-thread-scroll');
      let scrollHeight = 1200;
      let clientHeight = 400;
      let scrollTop = 800;

      Object.defineProperty(threadScroll, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(threadScroll, 'clientHeight', {
        configurable: true,
        get: () => clientHeight,
      });
      Object.defineProperty(threadScroll, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value) => {
          scrollTop = Number(value);
        },
      });

      fireEvent.scroll(threadScroll, { target: { scrollTop: 800 } });
      messageHeights.set('msg-reaction-resize', 96);
      scrollHeight = 1224;

      rerender(
        <ThemeProvider theme={theme}>
          <ChatThread
            {...buildThreadProps({
              messages: [
                {
                  ...baseMessages[0],
                  reactions: [{ emoji: '🔥', count: 1, user_ids: ['1'] }],
                },
                baseMessages[1],
              ],
              threadScrollRef,
              threadContentRef,
            })}
          />
        </ThemeProvider>,
      );

      expect(scrollTop).toBe(824);

      messageHeights.set('msg-reaction-resize', 72);
      scrollHeight = 1200;
      scrollTop = 800;

      rerender(
        <ThemeProvider theme={theme}>
          <ChatThread
            {...buildThreadProps({
              messages: baseMessages,
              threadScrollRef,
              threadContentRef,
            })}
          />
        </ThemeProvider>,
      );

      expect(scrollTop).toBe(800);
    } finally {
      Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    }
  });

  it('measures layout only for messages whose rendered height can have changed', () => {
    const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
    const measuredMessageIds = [];
    Element.prototype.getBoundingClientRect = function getBoundingClientRectMock() {
      const messageId = this.getAttribute?.('data-message-id');
      if (messageId) {
        measuredMessageIds.push(messageId);
        return {
          width: 320,
          height: 64,
          top: 0,
          left: 0,
          right: 320,
          bottom: 64,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      }
      return originalGetBoundingClientRect.call(this);
    };

    const threadScrollRef = React.createRef();
    const threadContentRef = React.createRef();
    const baseMessages = Array.from({ length: 24 }, (_value, index) => ({
      id: `msg-layout-${index}`,
      conversation_id: 'conv-1',
      kind: 'text',
      body: `Message ${index}`,
      created_at: `2026-03-21T10:${String(index).padStart(2, '0')}:00Z`,
      is_own: index % 2 === 0,
      sender: { id: index % 2 === 0 ? 1 : 2, username: 'user', full_name: 'User' },
    }));

    try {
      const { rerender } = renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            messages: baseMessages,
            threadScrollRef,
            threadContentRef,
          })}
        />,
      );
      expect(new Set(measuredMessageIds).size).toBe(baseMessages.length);
      measuredMessageIds.length = 0;

      const appendedMessage = {
        ...baseMessages[0],
        id: 'msg-layout-appended',
        body: 'Appended message',
        created_at: '2026-03-21T11:00:00Z',
      };
      rerender(
        <ThemeProvider theme={theme}>
          <ChatThread
            {...buildThreadProps({
              messages: [...baseMessages, appendedMessage],
              threadScrollRef,
              threadContentRef,
            })}
          />
        </ThemeProvider>,
      );

      expect(measuredMessageIds).toEqual(['msg-layout-appended']);
    } finally {
      Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    }
  });

  it('offers the assistant next-step suggestions as chips above the composer and sends the picked one', async () => {
    const onConfirmAction = vi.fn().mockResolvedValue(undefined);
    const suggestionCard = {
      id: 'action-suggest',
      action_type: 'ai.choice.reply',
      status: 'pending',
      preview: {
        kind: 'suggestions',
        title: 'Что дальше?',
        choices: [{ id: '1', label: 'Показать списком' }, { id: '2', label: 'Только в сети' }],
      },
    };
    const props = buildThreadProps({
      activeConversation: { id: 'conv-ai', title: 'Corp Assistant', kind: 'ai', unread_count: 0 },
      activeConversationId: 'conv-ai',
      messages: [{
        id: 'ai-answer', kind: 'text', body: 'Нашёл 3 устройства.', is_own: false,
        conversation_id: 'conv-ai', conversation_seq: 2, created_at: '2026-11-06T09:00:00Z',
        action_card: suggestionCard,
      }],
      onConfirmAction,
    });
    const { rerender } = renderWithTheme(<ChatThread {...props} />);

    const strip = screen.getByTestId('chat-ai-quick-replies');
    expect(within(strip).getAllByRole('button').map((button) => button.textContent)).toEqual(['Показать списком', 'Только в сети']);
    // The bubble itself shows no second copy of the buttons.
    expect(screen.queryByTestId('chat-ai-action-card')).not.toBeInTheDocument();

    fireEvent.click(within(strip).getByRole('button', { name: 'Только в сети' }));
    await waitFor(() => expect(onConfirmAction).toHaveBeenCalledTimes(1));
    expect(onConfirmAction.mock.calls[0][0].id).toBe('action-suggest');
    expect(onConfirmAction.mock.calls[0][2]).toEqual({ choice: '2' });

    // A newer message from the employee retires the hints.
    rerender(<ChatThread {...buildThreadProps({
      ...props,
      messages: [...props.messages, {
        id: 'own-follow-up', kind: 'text', body: 'Только в сети', is_own: true,
        conversation_id: 'conv-ai', conversation_seq: 3, created_at: '2026-11-06T09:01:00Z',
      }],
    })} />);
    await waitFor(() => expect(screen.queryByTestId('chat-ai-quick-replies')).not.toBeInTheDocument());
  });

  it('shows the inline AI run status in the feed for queued and failed AI conversations', () => {
    const onStopAiRun = vi.fn();
    const { rerender } = renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          activeConversation: {
            id: 'conv-ai',
            title: 'Corp Assistant',
            kind: 'ai',
            unread_count: 0,
          },
          activeConversationId: 'conv-ai',
          aiStatus: {
            conversation_id: 'conv-ai',
            status: 'queued',
            bot_title: 'Corp Assistant',
          },
          onStopAiRun,
        })}
      />,
    );

    expect(screen.getAllByText(/Corp Assistant/i).length).toBeGreaterThan(0);
    expect(screen.getByText('Ставлю задачу в очередь')).toBeInTheDocument();
    expect(screen.getByTestId('chat-ai-run-status')).toHaveAttribute('aria-live', 'polite');
    // Подсказки-примеры из эталона Д7 в пустом AI-диалоге.
    expect(screen.getByTestId('chat-ai-suggestions')).toBeInTheDocument();
    expect(screen.getByText('Найди в регламентах порядок замены картриджа')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Остановить ответ агента' }));
    expect(onStopAiRun).toHaveBeenCalledTimes(1);

    rerender(
      <ThemeProvider theme={theme}>
        <ChatThread
          {...buildThreadProps({
            activeConversation: {
              id: 'conv-ai',
              title: 'Corp Assistant',
              kind: 'ai',
              unread_count: 0,
            },
            activeConversationId: 'conv-ai',
            aiStatus: {
              conversation_id: 'conv-ai',
              status: 'running',
              stage: 'generating_answer',
              partial_text: 'Найдено 3 устройства…',
              bot_title: 'Corp Assistant',
            },
          })}
        />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('ai-partial-response')).toHaveTextContent('Найдено 3 устройства…');

    rerender(
      <ThemeProvider theme={theme}>
        <ChatThread
          {...buildThreadProps({
            activeConversation: {
              id: 'conv-ai',
              title: 'Corp Assistant',
              kind: 'ai',
              unread_count: 0,
            },
            activeConversationId: 'conv-ai',
            aiStatus: {
              conversation_id: 'conv-ai',
              status: 'completed',
              completed_stages: ['analyzing_request', 'retrieving_kb', 'generating_answer'],
              bot_title: 'Corp Assistant',
            },
          })}
        />
      </ThemeProvider>,
    );
    // AI9: свёрнутая строка завершённых шагов остаётся доступной в ленте.
    expect(screen.getByText('Выполнено 3 шага')).toBeInTheDocument();

    rerender(
      <ThemeProvider theme={theme}>
        <ChatThread
          {...buildThreadProps({
            activeConversation: {
              id: 'conv-ai',
              title: 'Corp Assistant',
              kind: 'ai',
              unread_count: 0,
            },
            activeConversationId: 'conv-ai',
            aiStatus: {
              conversation_id: 'conv-ai',
              status: 'failed',
              bot_title: 'Corp Assistant',
              error_text: 'OpenRouter unavailable',
            },
          })}
        />
      </ThemeProvider>,
    );

    expect(screen.getByText(/OpenRouter unavailable/i)).toBeInTheDocument();
  });

  it('renders a mobile composer textarea with iOS-safe font size and voice action when empty', () => {
    renderWithTheme(<ChatThread {...buildThreadProps()} />);

    const composer = screen.getByTestId('chat-composer-textarea');
    const capsule = screen.getByTestId('chat-composer-capsule');
    expect(composer).toHaveStyle({
      fontSize: '16px',
      maxHeight: '120px',
      overflowY: 'auto',
      overflowWrap: 'anywhere',
      wordBreak: 'break-word',
    });
    expect(screen.getByTestId('chat-composer-dock')).toHaveStyle({ position: 'relative' });
    expect(within(capsule).getByTestId('chat-composer-emoji-button')).toBeInTheDocument();
    expect(within(capsule).getByTestId('chat-composer-menu-button')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-composer-send-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-composer-voice-button')).toBeEnabled();
  });

  it('renders the voice recording waveform, timer, cancel action, and send action', () => {
    const onCancelVoiceRecording = vi.fn();
    const onStopVoiceRecording = vi.fn();

    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          voiceRecording: true,
          voiceRecordingDuration: 7,
          voiceRecordingLevelRef: { current: 0 },
          onCancelVoiceRecording,
          onStopVoiceRecording,
        })}
      />,
    );

    const activity = screen.getByTestId('chat-voice-recording-activity');
    expect(activity).toHaveAttribute('data-voice-active', 'false');
    expect(screen.getByTestId('chat-voice-recording-waveform')).toBeInTheDocument();
    expect(screen.getAllByTestId('chat-voice-recording-bar')).toHaveLength(18);
    expect(screen.getByText('0:07')).toBeInTheDocument();
    expect(screen.getByTestId('chat-composer-cancel-voice-button')).toBeEnabled();
    expect(screen.getByTestId('chat-composer-send-button')).toBeEnabled();

    fireEvent.click(screen.getByTestId('chat-composer-cancel-voice-button'));
    fireEvent.click(screen.getByTestId('chat-composer-send-button'));
    expect(onCancelVoiceRecording).toHaveBeenCalledTimes(1);
    expect(onStopVoiceRecording).toHaveBeenCalledTimes(1);
  });

  it('marks the voice recording waveform as active when the mic level is high', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          voiceRecording: true,
          voiceRecordingDuration: 12,
          voiceRecordingLevelRef: { current: 0.8 },
        })}
      />,
    );

    const activity = screen.getByTestId('chat-voice-recording-activity');
    expect(activity).toHaveAttribute('data-voice-active', 'true');
    expect(screen.getByText('0:12')).toBeInTheDocument();
    const firstBarHeight = Number.parseFloat(screen.getAllByTestId('chat-voice-recording-bar')[0].style.height);
    expect(firstBarHeight).toBeGreaterThan(6);
  });

  it('keeps bottom scroll padding above an overlaid mobile keyboard', () => {
    expect(getChatThreadBottomPadding({
      compactMobile: true,
      keyboardInset: 0,
      composerHeight: 112,
    })).toBe(8);

    expect(getChatThreadBottomPadding({
      compactMobile: true,
      keyboardInset: 280,
      composerHeight: 168,
    })).toBe(318);

    expect(getChatThreadBottomPadding({
      compactMobile: false,
      keyboardInset: 280,
      composerHeight: 112,
    })).toBe(18);
  });

  it('positions jump-to-latest above composer and keyboard inset', () => {
    expect(getChatJumpToLatestBottomOffset({
      compactMobile: true,
      composerHeight: 92,
      keyboardInset: 0,
    })).toBe(116);

    expect(getChatJumpToLatestBottomOffset({
      compactMobile: true,
      composerHeight: 120,
      keyboardInset: 280,
    })).toBe(424);

    expect(getChatJumpToLatestBottomOffset({
      compactMobile: false,
      composerHeight: 102,
      selectionMode: true,
    })).toBe(96);
  });
});

describe('chat stability UI (package E)', () => {
  it('shows the pending new-message count on the jump-to-latest badge', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          showJumpToLatest: true,
          pendingNewCount: 4,
          activeConversation: {
            ...buildThreadProps().activeConversation,
            unread_count: 9,
          },
        })}
      />,
    );

    expect(screen.getByTestId('chat-jump-to-latest')).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument();
  });

  it('hides the badge when pendingNewCount is explicitly zero', () => {
    const { container } = renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          showJumpToLatest: true,
          pendingNewCount: 0,
          activeConversation: {
            ...buildThreadProps().activeConversation,
            unread_count: 9,
          },
        })}
      />,
    );

    const badge = container.querySelector('.MuiBadge-badge');
    expect(badge).not.toBeNull();
    expect(badge.className).toContain('MuiBadge-invisible');
  });

  it('shows the connection indicator only after the debounce delay', () => {
    vi.useFakeTimers();
    try {
      renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            socketStatus: 'disconnected',
            headerSubtitle: 'В сети',
          })}
        />,
      );

      expect(screen.queryByText('Соединение…')).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(2_100);
      });
      expect(screen.getByText('Соединение…')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('R5: falls back to unread_count when pendingNewCount is null (marker outside window)', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          showJumpToLatest: true,
          pendingNewCount: null,
          activeConversation: {
            ...buildThreadProps().activeConversation,
            unread_count: 7,
          },
        })}
      />,
    );

    expect(screen.getByTestId('chat-jump-to-latest')).toBeInTheDocument();
    expect(screen.getByText('7')).toBeInTheDocument();
  });

  it('R6: resyncs the content-resize baseline when a prepend restore settles', async () => {
    const callbacks = [];
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback) { callbacks.push(callback); }
      observe() {}
      disconnect() {}
      unobserve() {}
    };

    // Anchor-mode snapshots need a measurable anchor rect: give msg-1 a top
    // offset we can move, everything else stays degenerate at 0.
    let msgTop = 40;
    const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function getBoundingClientRectMock() {
      const messageId = this.getAttribute?.('data-chat-message-id');
      if (messageId === 'msg-1') {
        return {
          width: 320,
          height: 20,
          top: msgTop,
          left: 0,
          right: 320,
          bottom: msgTop + 20,
          x: 0,
          y: msgTop,
          toJSON: () => ({}),
        };
      }
      return {
        width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0,
        toJSON: () => ({}),
      };
    };

    const threadScrollRef = React.createRef();
    const threadContentRef = React.createRef();
    const prependScrollRestoreRef = { current: null };
    const makeMessage = (id, minute) => ({
      id,
      conversation_id: 'conv-1',
      kind: 'text',
      body: `message ${id}`,
      created_at: `2026-03-21T10:${String(minute).padStart(2, '0')}:00Z`,
      is_own: false,
      sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
    });
    const baseMessages = [makeMessage('msg-1', 0), makeMessage('msg-2', 1), makeMessage('msg-3', 2)];

    let scrollHeight = 1500;
    let scrollTop = 600;
    let contentHeight = 2000;
    let blockNextWrite = false;

    try {
      const { rerender } = renderWithTheme(
        <ChatThread
          {...buildThreadProps({
            isMobile: false,
            compactMobile: false,
            messages: baseMessages,
            threadScrollRef,
            threadContentRef,
            prependScrollRestoreRef,
          })}
        />,
      );

      const threadScroll = screen.getByTestId('chat-thread-scroll');
      const threadContent = threadContentRef.current;
      expect(threadContent).toBeTruthy();

      Object.defineProperty(threadScroll, 'scrollHeight', { configurable: true, get: () => scrollHeight });
      Object.defineProperty(threadScroll, 'clientHeight', { configurable: true, get: () => 500 });
      Object.defineProperty(threadScroll, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value) => {
          if (blockNextWrite) {
            blockNextWrite = false;
            return;
          }
          scrollTop = Number(value);
        },
      });
      Object.defineProperty(threadContent, 'offsetHeight', { configurable: true, get: () => contentHeight });
      Object.defineProperty(threadContent, 'scrollHeight', { configurable: true, get: () => contentHeight });

      // Pre-prepend user scroll → anchor snapshot {msg-1@40, 1500/600}.
      fireEvent.scroll(threadScroll, { target: { scrollTop: 600 } });

      // Prepend commit. The first restore write is dropped so the retry loop
      // keeps the pending window open for one more frame.
      blockNextWrite = true;
      scrollHeight = 1700;
      prependScrollRestoreRef.current = {
        mode: 'scrollHeight',
        virtual: false,
        scrollHeight: 1500,
        scrollTop: 600,
      };
      rerender(
        <ThemeProvider theme={theme}>
          <ChatThread
            {...buildThreadProps({
              isMobile: false,
              compactMobile: false,
              messages: [makeMessage('msg-old-1', 58), makeMessage('msg-old-2', 59), ...baseMessages],
              threadScrollRef,
              threadContentRef,
              prependScrollRestoreRef,
            })}
          />
        </ThemeProvider>,
      );
      expect(prependScrollRestoreRef.current).not.toBeNull();

      // Growth inside the pending window: the RO pass is deferred and the old
      // baseline misses it — settle must resync the baseline + snapshot.
      scrollHeight = 1710;
      contentHeight = 2010;
      act(() => { callbacks.forEach((callback) => callback([])); });

      await act(async () => {
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      });
      expect(prependScrollRestoreRef.current).toBeNull();
      // Restore converged on the grown height (1500 → 1710 ⇒ 600 → 810).
      expect(scrollTop).toBe(810);

      // Post-settle: anchor moved +10 and the user nudged the position. The
      // stale pre-prepend snapshot would re-apply +10; the resynced baseline
      // must skip the pass entirely. Wait out the 32ms write-priority window.
      msgTop = 50;
      scrollTop = 760;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      act(() => { callbacks.forEach((callback) => callback([])); });
      expect(scrollTop).toBe(760);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    }
  });

  it('keeps the failed message visible with retry and discard actions', async () => {
    const onRetryFailedMessage = vi.fn();
    const onDiscardFailedMessage = vi.fn();

    renderWithTheme(
      <ChatBubble
        conversationKind="direct"
        message={{
          id: 'fail-1',
          kind: 'text',
          body: 'Не отправлено',
          created_at: '2026-03-21T10:00:00Z',
          is_own: true,
          optimisticStatus: 'failed',
          client_message_id: 'cm-fail-1',
          sender: { id: 1, username: 'me', full_name: 'Me' },
        }}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={vi.fn()}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
        onRetryFailedMessage={onRetryFailedMessage}
        onDiscardFailedMessage={onDiscardFailedMessage}
      />,
    );

    expect(screen.getByText('Не отправлено')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('chat-message-failed-action'));
    fireEvent.click(await screen.findByTestId('chat-message-failed-retry'));
    expect(onRetryFailedMessage).toHaveBeenCalledExactlyOnceWith('fail-1');

    fireEvent.click(screen.getByTestId('chat-message-failed-action'));
    fireEvent.click(await screen.findByTestId('chat-message-failed-discard'));
    expect(onDiscardFailedMessage).toHaveBeenCalledExactlyOnceWith('fail-1');
  });

  it('renders delivery status icons for own messages in group conversations', () => {
    const onOpenReads = vi.fn();
    const message = {
      id: 'grp-1',
      kind: 'text',
      body: 'Групповое сообщение',
      created_at: '2026-03-21T10:00:00Z',
      is_own: true,
      delivery_status: 'sent',
      read_by_count: 0,
      sender: { id: 1, username: 'me', full_name: 'Me' },
    };

    const { rerender } = renderWithTheme(
      <ChatBubble
        conversationKind="group"
        message={message}
        navigate={vi.fn()}
        theme={theme}
        ui={ui}
        onOpenReads={onOpenReads}
        onOpenAttachmentPreview={vi.fn()}
        onReplyMessage={vi.fn()}
      />,
    );

    expect(screen.getByTestId('DoneRoundedIcon')).toBeInTheDocument();

    rerender(
      <ThemeProvider theme={theme}>
        <ChatBubble
          conversationKind="group"
          message={{ ...message, delivery_status: 'read', read_by_count: 2 }}
          navigate={vi.fn()}
          theme={theme}
          ui={ui}
          onOpenReads={onOpenReads}
          onOpenAttachmentPreview={vi.fn()}
          onReplyMessage={vi.fn()}
        />
      </ThemeProvider>,
    );

    const readIndicator = screen.getByTestId('chat-message-group-read');
    fireEvent.click(readIndicator);
    expect(onOpenReads).toHaveBeenCalledWith(expect.objectContaining({ id: 'grp-1' }));
  });

  it('R21: keeps the unread separator pinned while the read marker advances', () => {
    const makeMessage = (id, minute, isOwn = false) => ({
      id,
      conversation_id: 'conv-1',
      kind: 'text',
      body: `message ${id}`,
      created_at: `2026-03-21T11:${String(minute).padStart(2, '0')}:00Z`,
      is_own: isOwn,
      sender: { id: isOwn ? 1 : 2, username: 'assignee', full_name: 'Task Assignee' },
    });
    const messages = [
      makeMessage('msg-1', 0, true),
      makeMessage('msg-2', 1),
      makeMessage('msg-3', 2),
    ];

    const { rerender } = renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          messages,
          effectiveLastReadMessageId: 'msg-1',
        })}
      />,
    );

    const separator = screen.getByTestId('chat-unread-separator');
    expect(separator).toBeInTheDocument();
    const unreadLabelIndex = separator.compareDocumentPosition(
      screen.getByText('message msg-2'),
    );
    expect(unreadLabelIndex & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // The marker moved to the tail (everything read): the separator must not
    // slide down or disappear — it marks where unread started at open.
    rerender(
      <ThemeProvider theme={theme}>
        <ChatThread
          {...buildThreadProps({
            messages,
            effectiveLastReadMessageId: 'msg-3',
          })}
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('chat-unread-separator')).toBeInTheDocument();
  });

  it('R21: renders no unread separator without a read boundary', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          messages: [
            {
              id: 'msg-no-marker-1',
              conversation_id: 'conv-1',
              kind: 'text',
              body: 'History without boundary',
              created_at: '2026-03-21T11:00:00Z',
              is_own: false,
              sender: { id: 2, username: 'assignee', full_name: 'Task Assignee' },
            },
          ],
          effectiveLastReadMessageId: '',
        })}
      />,
    );

    expect(screen.queryByTestId('chat-unread-separator')).not.toBeInTheDocument();
  });

  it('R19: counts the unloaded unread tail on the jump-to-latest badge', () => {
    const makeMessage = (id, minute, isOwn = false) => ({
      id,
      conversation_id: 'conv-1',
      kind: 'text',
      body: `message ${id}`,
      created_at: `2026-03-21T12:${String(minute).padStart(2, '0')}:00Z`,
      is_own: isOwn,
      sender: { id: isOwn ? 1 : 2, username: 'assignee', full_name: 'Task Assignee' },
    });

    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          showJumpToLatest: true,
          messagesHasNewer: true,
          pendingNewCount: 3,
          messages: [
            makeMessage('msg-1', 0, true),
            makeMessage('msg-2', 1),
            makeMessage('msg-3', 2),
            makeMessage('msg-4', 3),
          ],
          effectiveLastReadMessageId: 'msg-1',
          activeConversation: {
            ...buildThreadProps().activeConversation,
            unread_count: 10,
          },
        })}
      />,
    );

    // 3 unread loaded below the divider + 10 - 3 still paged out = 10 total
    // unread sitting under the visible area.
    expect(screen.getByTestId('chat-jump-to-latest')).toBeInTheDocument();
    expect(screen.getByText('10')).toBeInTheDocument();
  });

  it('replaces the composer with a read-only plate when the AI agent is disabled (R31)', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          activeConversation: { id: 'ai-1', title: 'OpenCode', kind: 'ai', unread_count: 0 },
          activeConversationId: 'ai-1',
          aiStatus: { conversation_id: 'ai-1', status: null, agent_read_only: true },
        })}
      />,
    );

    expect(screen.getByTestId('chat-ai-agent-disabled')).toHaveTextContent('Агент отключён администратором');
    expect(screen.queryByTestId('chat-composer-textarea')).not.toBeInTheDocument();
  });

  it('shows the posting plate only to plain members of a managers-only group and to everyone in a closed one', () => {
    const members = [
      { user: { id: 1 }, member_role: 'owner' },
      { user: { id: 2 }, member_role: 'member' },
    ];
    const group = (posting_policy) => ({
      id: 'g-1', title: 'Группа', kind: 'group', unread_count: 0, posting_policy, members,
    });
    const renderAs = (currentUserId, posting_policy) => renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          currentUserId,
          activeConversation: group(posting_policy),
          activeConversationId: 'g-1',
        })}
      />,
    );

    const managersMember = renderAs(2, 'managers');
    expect(screen.getByTestId('chat-posting-restricted')).toHaveTextContent('только владелец и модераторы');
    managersMember.unmount();

    const managersOwner = renderAs(1, 'managers');
    expect(screen.queryByTestId('chat-posting-restricted')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-composer-textarea')).toBeInTheDocument();
    managersOwner.unmount();

    renderAs(1, 'closed');
    expect(screen.getByTestId('chat-posting-restricted')).toHaveTextContent('Группа закрыта');
    expect(screen.queryByTestId('chat-composer-textarea')).not.toBeInTheDocument();
  });

  it('keeps the composer for an AI conversation whose agent is available', () => {
    renderWithTheme(
      <ChatThread
        {...buildThreadProps({
          activeConversation: { id: 'ai-1', title: 'HUB Ассистент', kind: 'ai', unread_count: 0 },
          activeConversationId: 'ai-1',
          aiStatus: { conversation_id: 'ai-1', status: null, agent_read_only: false },
        })}
      />,
    );

    expect(screen.queryByTestId('chat-ai-agent-disabled')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-composer-textarea')).toBeInTheDocument();
  });
});
