import React from 'react';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  waitForElementToBeRemoved,
  within,
} from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { describe, expect, it, vi } from 'vitest';

import ChatSidebar from './ChatSidebar';
import { buildChatUiTokens } from './chatUiTokens';

const theme = createTheme();
const ui = {
  panelBg: '#0f172a',
  sidebarBg: '#17212b',
  sidebarHeaderBg: '#17212b',
  sidebarSearchBg: '#202f3f',
  sidebarRowHover: 'rgba(255,255,255,0.06)',
  sidebarRowActive: '#2b5278',
  accentSoft: 'rgba(96,165,250,0.16)',
  accentText: '#7dd3fc',
  borderSoft: 'rgba(148,163,184,0.2)',
  textSecondary: '#94a3b8',
};

const baseConversation = {
  id: 'conv-1',
  title: 'Проект',
  kind: 'group',
  unread_count: 2,
  member_count: 3,
  members: [],
  last_message_preview: 'Последнее сообщение',
  last_message_at: '2026-03-25T10:00:00Z',
  updated_at: '2026-03-25T10:00:00Z',
  is_archived: false,
  is_muted: false,
  is_pinned: false,
};

const renderWithTheme = (props) => render(
  <ThemeProvider theme={theme}>
    <ChatSidebar {...props} />
  </ThemeProvider>,
);

const buildProps = (overrides = {}) => ({
  theme,
  ui,
  isMobile: false,
  health: { available: true },
  user: { id: 1, full_name: 'Тестовый Пользователь' },
  unreadTotal: 2,
  sidebarQuery: '',
  onSidebarQueryChange: vi.fn(),
  sidebarSearchActive: false,
  searchingSidebar: false,
  searchPeople: [],
  searchChats: [],
  searchResultEmpty: false,
  openingPeerId: '',
  onOpenPeer: vi.fn(),
  activeConversationId: 'conv-1',
  onOpenConversation: vi.fn(),
  conversationsLoading: false,
  conversations: [baseConversation],
  onOpenGroup: vi.fn(),
  sidebarScrollRef: { current: null },
  activeFolderKey: 'groups',
  onActiveFolderChange: vi.fn(),
  customFolders: [],
  folderUnreadCounts: {},
  conversationIdsByFolder: {},
  conversationFilter: 'groups',
  onConversationFilterChange: vi.fn(),
  conversationFilterCounts: {
    personal: 0,
    groups: 1,
    tasks: 0,
    archived: 0,
  },
  draftsByConversation: {
    'conv-1': 'Незавершённый ответ',
  },
  showAiSection: false,
  onOpenAiBot: vi.fn(),
  onCreateAiBotConversation: vi.fn(),
  onCreateAiConversation: vi.fn(),
  onUpdateConversationSettings: vi.fn(),
  onRequestDeleteConversation: vi.fn(),
  onRequestLeaveConversation: vi.fn(),
  ...overrides,
});

describe('ChatSidebar', () => {
  it('updates a promoted chat without rerendering a shifted neighbour in the virtual window', () => {
    let previewReads = 0;
    const conversations = Array.from({ length: 150 }, (_, i) => ({
      ...baseConversation, id: `room-${i}`, title: `Комната ${i}`,
    }));
    conversations[1] = {
      ...conversations[1],
      title: 'Сосед',
      get last_message_preview() {
        previewReads += 1;
        return 'Без изменений';
      },
    };
    const props = buildProps({ conversations });
    const { rerender } = renderWithTheme(props);
    const list = props.sidebarScrollRef.current;
    const neighbour = within(list).getByTitle('Сосед');
    act(() => neighbour.focus());
    const reads = previewReads;
    expect(reads).toBeGreaterThan(0);

    const promoted = { ...conversations.at(-1), last_message_preview: 'Новое сообщение' };
    rerender(
      <ThemeProvider theme={theme}>
        <ChatSidebar {...props} conversations={[promoted, ...conversations.slice(0, -1)]} />
      </ThemeProvider>,
    );
    expect(within(list).getByTitle('Комната 149')).toHaveTextContent('Новое сообщение');
    expect(neighbour.closest('[role="listitem"]')).toHaveAttribute('aria-posinset', '3');
    expect(neighbour).toHaveFocus();
    expect(previewReads).toBe(reads);
  });

  it('keeps the focused chat operable when pagination crosses the window threshold and messages reorder it', () => {
    const conversations = Array.from({ length: 250 }, (_, i) => ({
      ...baseConversation, id: `room-${i}`, title: `Комната ${i}`,
    }));
    const props = buildProps({ conversations: conversations.slice(0, 50), disableMotion: true });
    const { rerender } = renderWithTheme(props);
    const list = props.sidebarScrollRef.current;
    expect(within(list).getAllByRole('button')).toHaveLength(50);
    const button = within(list).getByTitle('Комната 32');
    act(() => button.focus());
    rerender(<ThemeProvider theme={theme}><ChatSidebar {...props} conversations={conversations} /></ThemeProvider>);
    expect(button).toHaveFocus();
    expect(within(list).queryByTitle('Комната 150')).not.toBeInTheDocument();
    rerender(
      <ThemeProvider theme={theme}>
        <ChatSidebar {...props} conversations={[...conversations].reverse()} />
      </ThemeProvider>,
    );
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(props.onOpenConversation).toHaveBeenCalledWith('room-32');
  });

  it('restores the controlled AI workspace after the sidebar remounts', () => {
    renderWithTheme(buildProps({
      activeConversationId: '',
      workspace: 'ai',
      onWorkspaceChange: vi.fn(),
      showAiSection: true,
      aiBots: [{
        id: 'bot-1',
        name: 'AI assistant',
        conversation_id: 'ai-conv-1',
      }],
    }));

    expect(screen.getByRole('tab', { name: /ИИ/i })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /Чаты/i })).toHaveAttribute('aria-selected', 'false');
  });

  it('shows an unread badge on the Chats tab while the AI workspace is open (R18, desktop)', () => {
    renderWithTheme(buildProps({
      workspace: 'ai',
      onWorkspaceChange: vi.fn(),
      showAiSection: true,
      folderUnreadCounts: { personal: 3, groups: 1, tasks: 0, archived: 5, ai: 2 },
    }));

    const chatsTab = screen.getByRole('tab', { name: /Чаты/i });
    const aiTab = screen.getByRole('tab', { name: /ИИ/i });
    expect(chatsTab.querySelector('[data-chat-folder-unread-badge]')).toHaveTextContent('4');
    expect(aiTab.querySelector('[data-chat-folder-unread-badge]')).toHaveTextContent('2');
  });

  it('shows an unread badge on the Chats tab while the AI workspace is open (R18, mobile)', () => {
    renderWithTheme(buildProps({
      compactMobile: true,
      isMobile: true,
      workspace: 'ai',
      onWorkspaceChange: vi.fn(),
      showAiSection: true,
      folderUnreadCounts: { personal: 2, groups: 0, tasks: 1, ai: 3 },
    }));

    const chatsTab = screen.getByRole('tab', { name: /Чаты/i });
    expect(chatsTab.querySelector('[data-chat-folder-unread-badge]')).toHaveTextContent('3');
  });

  it('does not double count aggregate folder keys in the Chats tab badge', () => {
    renderWithTheme(buildProps({
      workspace: 'ai',
      onWorkspaceChange: vi.fn(),
      showAiSection: true,
      folderUnreadCounts: { all: 3, personal: 3, custom: 3 },
    }));

    const chatsTab = screen.getByRole('tab', { name: /Чаты/i });
    expect(chatsTab.querySelector('[data-chat-folder-unread-badge]')).toHaveTextContent('3');
  });

  it('does not double count custom folder ids in the Chats tab badge', () => {
    renderWithTheme(buildProps({
      workspace: 'ai',
      onWorkspaceChange: vi.fn(),
      showAiSection: true,
      customFolders: [{ id: 'cf-work', name: 'Работа' }],
      folderUnreadCounts: { personal: 3, groups: 1, tasks: 0, 'cf-work': 2 },
    }));

    const chatsTab = screen.getByRole('tab', { name: /Чаты/i });
    expect(chatsTab.querySelector('[data-chat-folder-unread-badge]')).toHaveTextContent('4');
  });

  it.each([
    { compactMobile: false, isMobile: false, name: 'desktop' },
    { compactMobile: true, isMobile: true, name: 'mobile' },
  ])('renders the Чаты/ИИ switcher as a segmented control on $name (Д2-5, п. 8)', ({ compactMobile, isMobile }) => {
    renderWithTheme(buildProps({
      compactMobile,
      isMobile,
      workspace: 'ai',
      onWorkspaceChange: vi.fn(),
      showAiSection: true,
    }));

    const aiTab = screen.getByRole('tab', { name: /ИИ/i });
    const chatsTab = screen.getByRole('tab', { name: /Чаты/i });
    // Выбранная вкладка имеет явный фон из workspace-токенов, невыбранная — прозрачная.
    expect(aiTab).toHaveStyle({ backgroundColor: 'var(--chat-workspace-tab-active-bg)' });
    expect(aiTab).toHaveStyle({ color: 'var(--chat-workspace-tab-active-text)' });
    expect(chatsTab.style.backgroundColor).toBe('transparent');
  });

    it('shows draft preview for conversations', () => {
    renderWithTheme(buildProps());

    expect(screen.getByText(/Черновик: Незавершённый ответ/i)).toBeInTheDocument();
  });

  it('pins the support entry until the support dialog exists, then leaves it to the list', () => {
    const onOpen = vi.fn();
    const supportEntry = { title: 'Техподдержка HUB', opening: false, onOpen };
    const { unmount } = renderWithTheme(buildProps({ activeFolderKey: 'personal', supportEntry }));

    fireEvent.click(screen.getByRole('button', { name: /Техподдержка HUB/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    unmount();

    renderWithTheme(buildProps({
      activeFolderKey: 'personal',
      supportEntry,
      conversations: [{ ...baseConversation, is_support: true, kind: 'direct', title: 'Техподдержка HUB' }],
    }));
    expect(screen.queryByText('Задать вопрос специалисту поддержки')).toBeNull();
    expect(screen.getAllByRole('button', { name: /Техподдержка HUB/ })).toHaveLength(1);
  });

  it('marks the opened conversation as the active chat row', () => {
    renderWithTheme(buildProps());

    expect(screen.getByRole('button', { current: 'page' })).toHaveAttribute('data-chat-active', 'true');
    expect(screen.getByTestId('chat-unread-badge-conv-1')).toHaveStyle({
      backgroundColor: 'var(--chat-unread-active-bg)',
      color: 'var(--chat-unread-active-text)',
    });
  });

  it('makes an unread inactive conversation visually prominent', () => {
    renderWithTheme(buildProps({
      activeConversationId: 'another-conversation',
      draftsByConversation: {},
    }));

    const row = document.querySelector('[data-chat-unread="true"]');
    expect(row).toHaveStyle({
      backgroundColor: 'var(--chat-sidebar-row-unread)',
      // Д2: строки плоские — акцент на непрочитанном переносится в бейдж.
      boxShadow: 'none',
    });
    expect(screen.getByText(baseConversation.title)).toHaveClass(
      'font-bold',
      'text-[color:var(--chat-text-strong)]',
    );
    expect(row.querySelectorAll('p')[1]).toHaveClass(
      'font-semibold',
      'text-[color:var(--chat-sidebar-unread-text)]',
    );
    // Д2: бейдж непрочитанных — круг 22px как в Telegram Web A.
    expect(screen.getByTestId('chat-unread-badge-conv-1')).toHaveStyle({
      height: '22px',
      minWidth: '22px',
    });
  });

  it('renders task chats with task identity metadata and a desktop message preview', () => {
    renderWithTheme(buildProps({
      activeFolderKey: 'personal',
      activeConversationId: 'task-conv',
      conversations: [{
        ...baseConversation,
        id: 'task-conv',
        kind: 'task',
        title: 'Задача: Старый заголовок',
        task_id: 'task-1',
        task_title: 'Настроить рабочее место',
        task_status: 'in_progress',
        task_assignee_full_name: 'Пётр Исполнитель',
        task_due_at: '2026-06-29T19:00:00',
      }],
      draftsByConversation: {},
    }));

    expect(screen.getByText('Настроить рабочее место')).toBeInTheDocument();
    expect(screen.getByTestId('task-chat-status-task-conv')).toHaveTextContent('В работе');
    expect(screen.getByTestId('task-chat-meta-task-conv')).toHaveTextContent('Пётр Исполнитель');
    expect(screen.getByTestId('task-chat-preview-task-conv')).toHaveTextContent('Последнее сообщение');
  });

  it('uses a compact two-line task row on mobile', () => {
    renderWithTheme(buildProps({
      isMobile: true,
      compactMobile: true,
      activeConversationId: 'task-conv',
      conversations: [{
        ...baseConversation,
        id: 'task-conv',
        kind: 'task',
        task_id: 'task-1',
        task_title: 'Мобильная задача',
        task_status: 'done',
        task_assignee_full_name: 'Анна Исполнитель',
        task_due_at: null,
      }],
      draftsByConversation: {},
    }));

    expect(screen.getByText('Мобильная задача')).toBeInTheDocument();
    expect(screen.getByTestId('task-chat-meta-task-conv')).toHaveTextContent('Анна Исполнитель • Без срока');
    expect(screen.queryByTestId('task-chat-preview-task-conv')).not.toBeInTheDocument();
  });

  it('groups task chats into active and collapsible completed sections', () => {
    renderWithTheme(buildProps({
      activeFolderKey: 'tasks',
      activeConversationId: 'task-active',
      conversations: [
        {
          ...baseConversation,
          id: 'task-active',
          kind: 'task',
          task_id: 'task-1',
          task_title: 'Активная задача',
          task_status: 'review',
          unread_count: 2,
        },
        {
          ...baseConversation,
          id: 'task-done',
          kind: 'task',
          task_id: 'task-2',
          task_title: 'Завершённая задача',
          task_status: 'done',
          unread_count: 1,
        },
      ],
      draftsByConversation: {},
    }));

    expect(screen.getByTestId('task-section-active')).toHaveTextContent('Активные');
    expect(screen.getByTestId('task-section-completed-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Активная задача')).toBeInTheDocument();
    expect(screen.queryByText('Завершённая задача')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('task-section-completed-toggle'));

    expect(screen.getByTestId('task-section-completed-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Завершённая задача')).toBeInTheDocument();
    expect(screen.getByText('Активная задача')).toBeInTheDocument();
  });

  it('renders compact desktop chat rows from density tokens', () => {
    const compactUi = buildChatUiTokens(theme, { compactDesktop: true });

    renderWithTheme(buildProps({ ui: compactUi }));

    const density = compactUi.density;
    expect(screen.getByRole('button', { current: 'page' })).toHaveStyle({
      minHeight: `${density.sidebarRowMinHeight}px`,
      padding: `${density.sidebarRowPy}px ${density.sidebarRowPx}px`,
      margin: `0px ${density.sidebarRowMx}px`,
      borderRadius: `${density.sidebarRowRadius}px`,
    });
  });

  it('switches to the task folder from the sidebar tabs', () => {
    const onActiveFolderChange = vi.fn();

    renderWithTheme(buildProps({ onActiveFolderChange }));

    fireEvent.click(screen.getByRole('button', { name: 'Задачи' }));

    expect(onActiveFolderChange).toHaveBeenCalledWith('tasks');
  });

  it('switches folders on mobile list swipe', () => {
    const onActiveFolderChange = vi.fn();
    const onOpenConversation = vi.fn();
    renderWithTheme(buildProps({
      compactMobile: true,
      isMobile: true,
      activeFolderKey: 'personal',
      onActiveFolderChange,
      onOpenConversation,
      conversations: [{
        ...baseConversation,
        kind: 'direct',
      }],
    }));

    const row = screen.getByRole('button', { current: 'page' });
    fireEvent.touchStart(row, { touches: [{ clientX: 220, clientY: 300 }] });
    fireEvent.touchMove(row, { touches: [{ clientX: 120, clientY: 302 }] });
    fireEvent.touchEnd(row);

    expect(onActiveFolderChange).toHaveBeenCalledWith('groups');
    expect(onOpenConversation).not.toHaveBeenCalled();
  });

  it('opens chat actions on right click and forwards pin and delete actions', () => {
    const onUpdateConversationSettings = vi.fn();
    const onRequestDeleteConversation = vi.fn();
    renderWithTheme(buildProps({
      conversations: [{
        ...baseConversation,
        kind: 'direct',
        viewer_member_role: 'member',
      }],
      onUpdateConversationSettings,
      onRequestDeleteConversation,
    }));

    const row = screen.getByRole('button', { current: 'page' });
    fireEvent.contextMenu(row, { clientX: 120, clientY: 80 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Закрепить чат' }));
    expect(onUpdateConversationSettings).toHaveBeenCalledWith('conv-1', { is_pinned: true });

    fireEvent.contextMenu(row, { clientX: 120, clientY: 80 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить чат' }));
    expect(onRequestDeleteConversation).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-1' }));
  });

  it('offers leaving to group members and protects task chats from direct deletion', () => {
    const onRequestLeaveConversation = vi.fn();
    const { rerender } = renderWithTheme(buildProps({
      conversations: [{
        ...baseConversation,
        viewer_member_role: 'member',
      }],
      onRequestLeaveConversation,
    }));

    fireEvent.contextMenu(screen.getByRole('button', { current: 'page' }), { clientX: 80, clientY: 70 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Выйти из группы' }));
    expect(onRequestLeaveConversation).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-1' }));

    rerender(
      <ThemeProvider theme={theme}>
        <ChatSidebar
          {...buildProps({
            activeConversationId: 'task-conv',
            conversations: [{
              ...baseConversation,
              id: 'task-conv',
              kind: 'task',
              task_id: 'task-1',
              task_title: 'Protected task',
            }],
          })}
        />
      </ThemeProvider>,
    );
    fireEvent.contextMenu(screen.getByRole('button', { current: 'page' }), { clientX: 80, clientY: 70 });
    expect(screen.getByRole('menuitem', { name: 'Удаляется вместе с задачей' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('renders AI bots and opens the selected AI chat', () => {
    const onOpenAiBot = vi.fn();
    const onOpenConversation = vi.fn();

    renderWithTheme(buildProps({
      activeFolderKey: 'personal',
      showAiSection: true,
      onOpenConversation,
      aiBots: [{
        id: 'ai-1',
        title: 'Corp Assistant',
        slug: 'corp-assistant',
        description: 'KB bot',
        conversation_id: 'ai-conv-1',
        last_message_preview: 'Последний ответ',
        last_message_at: '2026-04-21T10:00:00Z',
        unread_count: 2,
        draft_preview: 'новый запрос',
      }],
      activeConversationId: 'ai-conv-1',
      onOpenAiBot,
    }));

    fireEvent.click(screen.getByRole('tab', { name: 'ИИ' }));
    fireEvent.click(screen.getByRole('button', { name: /Corp Assistant/i }));

    expect(screen.getByRole('tab', { name: 'ИИ' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText(/Черновик: новый запрос/i)).toBeInTheDocument();
    expect(onOpenConversation).toHaveBeenCalledWith('ai-conv-1');
    expect(onOpenAiBot).not.toHaveBeenCalled();
  });

  it('AI8: opens a conversation whose bot is missing; blank opening key never disables the row', () => {
    const onOpenConversation = vi.fn();

    renderWithTheme(buildProps({
      activeFolderKey: 'personal',
      showAiSection: true,
      onOpenConversation,
      openingAiBotId: '',
      aiBots: [{
        bot_id: '',
        conversation_id: 'orphan-conv',
        title: 'Старая беседа',
        assistant_title: 'HUB Ассистент',
      }],
    }));

    fireEvent.click(screen.getByRole('tab', { name: 'ИИ' }));
    const row = screen.getByRole('button', { name: /Старая беседа/i });
    expect(row).not.toBeDisabled();
    expect(within(row).queryByRole('progressbar')).not.toBeInTheDocument();
    fireEvent.click(row);
    expect(onOpenConversation).toHaveBeenCalledWith('orphan-conv');
  });

  it('keeps the sidebar clean and creates personal or bot chats from one picker', async () => {
    const onCreateAiBotConversation = vi.fn();
    const onCreateAiConversation = vi.fn();

    renderWithTheme(buildProps({
      activeFolderKey: 'personal',
      showAiSection: true,
      aiAgents: [
        { id: 'ai-2', title: 'Fresh Bot', slug: 'fresh-bot', description: 'Ready' },
        { id: 'retired', title: 'IT-помощник', slug: 'it-helper', description: 'Retired' },
        { id: 'sandbox', title: 'OpenCode', slug: 'opencode', surface: 'sandbox', description: 'Later' },
      ],
      aiBots: [
        { id: 'history', conversation_id: 'history-1', title: 'История AI', assistant_title: 'Документы' },
        { id: 'personal', conversation_id: 'personal-1', title: 'Личный разговор', assistant_title: 'Личный AI' },
      ],
      onCreateAiBotConversation,
      onCreateAiConversation,
    }));

    fireEvent.click(screen.getByRole('tab', { name: 'ИИ' }));
    const newChat = screen.getByRole('button', { name: 'Новый чат' });
    expect(within(newChat).getByTestId('AddRoundedIcon')).toBeInTheDocument();
    const historyHeading = screen.getByText('Мои чаты');
    expect(newChat.compareDocumentPosition(historyHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText('Наши боты')).not.toBeInTheDocument();
    expect(screen.queryByText('Fresh Bot')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Помощник: Документы')).toBeInTheDocument();
    expect(screen.getByLabelText('Помощник: Личный AI')).toBeInTheDocument();

    fireEvent.click(newChat);
    expect(screen.getByRole('dialog', { name: 'Новый AI-чат' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /HUB Ассистент/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Fresh Bot/i })).toBeInTheDocument();
    expect(screen.queryByText('IT-помощник')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /OpenCode/i })).toBeInTheDocument();

    const botPicker = screen.getByRole('dialog', { name: 'Новый AI-чат' });
    fireEvent.click(within(botPicker).getByRole('button', { name: /Fresh Bot/i }));
    await waitFor(() => expect(onCreateAiBotConversation).toHaveBeenCalledWith(expect.objectContaining({ id: 'ai-2' })));
    await waitForElementToBeRemoved(botPicker);

    fireEvent.click(screen.getByRole('button', { name: 'Новый чат' }));
    const openCodePicker = screen.getByRole('dialog', { name: 'Новый AI-чат' });
    fireEvent.click(within(openCodePicker).getByRole('button', { name: /OpenCode/i }));
    await waitFor(() => expect(onCreateAiBotConversation).toHaveBeenCalledWith(expect.objectContaining({ id: 'sandbox' })));
    await waitForElementToBeRemoved(openCodePicker);

    fireEvent.click(screen.getByRole('button', { name: 'Новый чат' }));
    const personalPicker = screen.getByRole('dialog', { name: 'Новый AI-чат' });
    fireEvent.click(within(personalPicker).getByRole('button', { name: /HUB Ассистент/i }));
    await waitFor(() => expect(onCreateAiConversation).toHaveBeenCalledTimes(1));

    await waitForElementToBeRemoved(personalPicker);
  });

  it('keeps archived AI dialogs out of the main history and exposes an AI archive', () => {
    renderWithTheme(buildProps({
      activeFolderKey: 'personal',
      showAiSection: true,
      aiAgents: [{ id: 'fixed-bot', title: 'Закреплённый бот' }],
      aiBots: [
        {
          id: 'ai-main',
          title: 'Текущий AI-диалог',
          conversation_id: 'ai-main-conv',
          updated_at: '2026-08-14T10:00:00Z',
          is_archived: false,
        },
        {
          id: 'ai-archive',
          title: 'Архивный AI-диалог',
          conversation_id: 'ai-archive-conv',
          updated_at: '2026-08-13T10:00:00Z',
          is_archived: true,
        },
      ],
    }));

    fireEvent.click(screen.getByRole('tab', { name: 'ИИ' }));
    expect(screen.getByRole('button', { name: /Текущий AI-диалог/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Архивный AI-диалог/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Действия' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Архив' }));

    expect(screen.getByText('ИИ · Архив')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Архивный AI-диалог/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Текущий AI-диалог/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Закреплённый бот')).not.toBeInTheDocument();
  });

  it.each([
    [],
    [{ id: 'sandbox', title: 'OpenCode', slug: 'opencode', surface: 'sandbox', is_enabled: false }],
    [{ id: 'sandbox', title: 'OpenCode', slug: 'opencode', surface: 'sandbox', placement: 'hidden' }],
  ])('does not offer OpenCode when absent, disabled, or hidden: %j', (...agents) => {
    renderWithTheme(buildProps({ showAiSection: true, aiAgents: agents }));
    fireEvent.click(screen.getByRole('tab', { name: 'ИИ' }));
    fireEvent.click(screen.getByRole('button', { name: 'Новый чат' }));
    expect(screen.queryByRole('button', { name: /OpenCode/i })).not.toBeInTheDocument();
  });

  it('shows bot loading and error states inside the new-chat picker', () => {
    const { rerender } = renderWithTheme(buildProps({
      activeFolderKey: 'personal',
      showAiSection: true,
      aiBotsLoading: true,
    }));

    fireEvent.click(screen.getByRole('tab', { name: 'ИИ' }));
    fireEvent.click(screen.getByRole('button', { name: 'Новый чат' }));
    expect(screen.getByText(/Загружаю корпоративных помощников/i)).toBeInTheDocument();

    rerender(
      <ThemeProvider theme={theme}>
        <ChatSidebar
          {...buildProps({
            activeFolderKey: 'personal',
            showAiSection: true,
            aiBotsError: 'Failed to load AI bots.',
          })}
        />
      </ThemeProvider>,
    );

    expect(screen.getByText(/Корпоративные помощники временно недоступны/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /HUB Ассистент/i })).toBeInTheDocument();
  });

  it('shows read receipts and compact date for own direct messages', () => {
    renderWithTheme(buildProps({
      activeConversationId: 'direct-read',
      conversations: [{
        ...baseConversation,
        id: 'direct-read',
        kind: 'direct',
        title: 'Коллега',
        last_message_at: '2026-06-08T10:00:00.000Z',
        updated_at: '2026-06-08T10:00:00.000Z',
        last_message_is_own: true,
        last_message_delivery_status: 'read',
        unread_count: 0,
      }],
      draftsByConversation: {},
    }));

    expect(screen.getByTestId('sidebar-delivery-read')).toBeInTheDocument();
    expect(screen.getByText(new Date().getFullYear() === 2026 ? '08.06' : '08.06.2026')).toBeInTheDocument();
  });

  it('hides read receipts for incoming direct messages', () => {
    renderWithTheme(buildProps({
      activeConversationId: 'direct-in',
      conversations: [{
        ...baseConversation,
        id: 'direct-in',
        kind: 'direct',
        title: 'Коллега',
        last_message_at: '2026-06-08T10:00:00.000Z',
        updated_at: '2026-06-08T10:00:00.000Z',
        last_message_is_own: false,
        last_message_delivery_status: null,
        unread_count: 1,
      }],
      draftsByConversation: {},
    }));

    expect(screen.queryByTestId('sidebar-delivery-read')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-delivery-sent')).not.toBeInTheDocument();
    expect(screen.getByText(new Date().getFullYear() === 2026 ? '08.06' : '08.06.2026')).toBeInTheDocument();
  });

  it('shows system folders without All on compact mobile', () => {
    renderWithTheme(buildProps({
      compactMobile: true,
      isMobile: true,
    }));

    expect(screen.getByRole('button', { name: 'Личные' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Беседы' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Задачи' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Все' })).not.toBeInTheDocument();
  });

  it('shows system folders without All on desktop', () => {
    renderWithTheme(buildProps());

    expect(screen.getByRole('button', { name: 'Личные' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Беседы' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Задачи' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Все' })).not.toBeInTheDocument();
  });

  it('keeps the active folder unread badge distinct from its selected underline', () => {
    renderWithTheme(buildProps({
      activeFolderKey: 'personal',
      folderUnreadCounts: { personal: 1 },
    }));

    const folderButton = screen.getByRole('button', { name: /Личные/i });
    // Д2: активная вкладка помечается нижней полосой 3px, а не залитой «пилюлей».
    expect(folderButton.querySelector('[data-testid="chat-folder-tab-underline"]')).toHaveStyle({
      backgroundColor: 'var(--chat-folder-tab-active-bg)',
    });
    expect(folderButton.querySelector('[data-chat-folder-unread-badge]')).toHaveStyle({
      backgroundColor: 'var(--chat-folder-tab-active-badge-bg)',
      color: 'var(--chat-folder-tab-active-badge-text)',
      height: '18px',
      minWidth: '18px',
    });
  });

  it('collapses mobile search on list scroll and expands from header icon', async () => {
    renderWithTheme(buildProps({
      compactMobile: true,
      disableMotion: true,
      isMobile: true,
      conversations: Array.from({ length: 12 }, (_, index) => ({
        ...baseConversation,
        id: `conv-${index}`,
        title: `Чат ${index}`,
      })),
    }));

    const list = screen.getByTestId('chat-sidebar-list-scroll');
    Object.defineProperty(list, 'scrollTop', { configurable: true, value: 0, writable: true });
    list.scrollTop = 120;

    fireEvent.scroll(list);
    await act(async () => {
      await new Promise((resolve) => {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(resolve);
        });
      });
    });

    expect(screen.getByRole('button', { name: 'Поиск' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Поиск' }));

    expect(list.scrollTop).toBe(0);
    expect(screen.queryByRole('button', { name: 'Поиск' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Поиск')).toBeInTheDocument();
  });

  it('opens a two-choice compose menu from the chats pencil', () => {
    const compose = { mode: '', onOpenDirect: vi.fn(), onOpenGroup: vi.fn(), onClose: vi.fn() };
    renderWithTheme(buildProps({ compose, composeFab: {} }));

    fireEvent.click(screen.getByTestId('chat-compose-fab'));

    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['Новое сообщение', 'Создать группу']);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Новое сообщение' }));
    expect(compose.onOpenDirect).toHaveBeenCalledTimes(1);
  });

  it('starts the group flow from the compose menu', () => {
    const compose = { mode: '', onOpenDirect: vi.fn(), onOpenGroup: vi.fn(), onClose: vi.fn() };
    renderWithTheme(buildProps({ compose, composeFab: {} }));

    fireEvent.click(screen.getByTestId('chat-compose-fab'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Создать группу' }));
    expect(compose.onOpenGroup).toHaveBeenCalledTimes(1);
    expect(compose.onOpenDirect).not.toHaveBeenCalled();
  });

  it('falls back to onOpenGroup when no compose bag is provided', () => {
    const onOpenGroup = vi.fn();
    renderWithTheme(buildProps({ onOpenGroup, composeFab: {} }));

    fireEvent.click(screen.getByTestId('chat-compose-fab'));
    expect(onOpenGroup).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('keeps the AI pencil opening the assistant picker, not the compose menu', () => {
    const compose = { mode: '', onOpenDirect: vi.fn(), onOpenGroup: vi.fn(), onClose: vi.fn() };
    renderWithTheme(buildProps({
      compose,
      composeFab: {},
      workspace: 'ai',
      onWorkspaceChange: vi.fn(),
      showAiSection: true,
      aiBots: [{ id: 'bot-1', name: 'AI assistant', conversation_id: 'ai-conv-1' }],
    }));

    fireEvent.click(screen.getByTestId('chat-compose-fab'));
    expect(screen.queryByRole('menuitem', { name: 'Новое сообщение' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Новый AI-чат' })).toBeInTheDocument();
    expect(compose.onOpenDirect).not.toHaveBeenCalled();
    expect(compose.onOpenGroup).not.toHaveBeenCalled();
  });

  it('replaces the chat list with the direct picker and opens a peer in one click', async () => {
    const onOpenPeer = vi.fn().mockResolvedValue();
    const onClose = vi.fn();
    const { container } = renderWithTheme(buildProps({
      onOpenPeer,
      compose: {
        mode: 'direct',
        query: '',
        onQueryChange: vi.fn(),
        users: [
          { id: 7, full_name: 'Иван Петров', username: 'ipetrov', presence: { is_online: true }, job_title: 'DevOps' },
        ],
        usersLoading: false,
        conversations: [],
        onClose,
      },
    }));

    expect(screen.getByTestId('chat-compose-overlay')).toBeInTheDocument();
    expect(screen.getByTestId('chat-new-message-picker')).toBeInTheDocument();
    expect(screen.getByText('Новое сообщение')).toBeInTheDocument();
    // Список остаётся смонтированным под оверлеем — возврат к чатам мгновенный.
    expect(screen.getByTestId('chat-sidebar-list-scroll')).toBeInTheDocument();

    fireEvent.click(container.querySelector('[data-user-id="7"]'));
    await waitFor(() => expect(onOpenPeer).toHaveBeenCalledWith(expect.objectContaining({ id: 7 })));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('renders the member-selection step of the group flow inside the sidebar', () => {
    const onAddMember = vi.fn();
    renderWithTheme(buildProps({
      compose: {
        mode: 'group',
        step: 'members',
        query: '',
        onQueryChange: vi.fn(),
        users: [{ id: 7, full_name: 'Иван Петров', username: 'ipetrov', job_title: 'DevOps' }],
        usersLoading: false,
        selectedUsers: [],
        onAddMember,
        onRemoveMember: vi.fn(),
        maxMembers: 128,
        title: '',
        onTitleChange: vi.fn(),
        creating: false,
        createDisabled: true,
        onCreate: vi.fn(),
        onStepChange: vi.fn(),
        onClose: vi.fn(),
      },
    }));

    expect(screen.getByTestId('chat-group-create-flow')).toBeInTheDocument();
    expect(screen.getByText('Добавить участников')).toBeInTheDocument();
    expect(screen.getByText('Выбрано: 0 из 128')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: /Иван Петров/ }));
    expect(onAddMember).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }));
  });

  it('closes the active compose flow on Escape', () => {
    const onClose = vi.fn();
    renderWithTheme(buildProps({
      compose: { mode: 'direct', query: '', users: [], onClose },
    }));

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate a person under Люди when their direct chat is already in results', () => {
    renderWithTheme(buildProps({
      // Non-matching query keeps highlightQuery from splitting names into spans.
      sidebarQuery: 'zzz',
      sidebarSearchActive: true,
      searchingSidebar: false,
      searchPeople: [
        { id: 2, full_name: 'Никулин Александр Сергеевич' },
        { id: 3, full_name: 'Николаев Пётр' },
      ],
      searchChats: [{
        ...baseConversation,
        id: 'conv-direct-2',
        kind: 'direct',
        title: 'Никулин Александр Сергеевич',
        direct_peer: { id: 2, full_name: 'Никулин Александр Сергеевич' },
      }],
    }));

    expect(screen.getAllByText('Никулин Александр Сергеевич')).toHaveLength(1);
    expect(screen.getByText('Николаев Пётр')).toBeInTheDocument();
    expect(screen.getByText('Люди')).toBeInTheDocument();
  });
});
