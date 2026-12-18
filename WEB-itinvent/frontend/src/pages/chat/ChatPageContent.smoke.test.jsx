import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatAPI } from '../../api/client';
import { ConfirmDialogProvider } from '../../components/feedback/ConfirmDialogProvider';
import { clearSWRCache } from '../../lib/swrCache';

vi.mock('framer-motion', () => ({
  useReducedMotion: () => false,
  AnimatePresence: ({ children }) => <>{children}</>,
  motion: {
    div: React.forwardRef(({ children, ...props }, ref) => (
      <div ref={ref} {...props}>{children}</div>
    )),
  },
}));

const { mockListConversations, access } = vi.hoisted(() => ({
  mockListConversations: vi.fn(),
  access: { chat: true, ai: true },
}));

vi.mock('../../lib/chatFeature', () => ({
  get CHAT_FEATURE_ENABLED() { return access.chat; },
  CHAT_WS_ENABLED: false,
  TASK_DISCUSSION_CHAT_ENABLED: true,
}));

vi.mock('../../lib/platform', () => ({
  isNativeShellRuntime: () => false,
}));

vi.mock('../../lib/debugClientLog', () => ({ emitAgentDebugLog: vi.fn() }));
vi.mock('../../api/chatDirectory', () => ({
  default: { getConfig: vi.fn().mockResolvedValue({ support_user_id: 0 }) },
}));
vi.mock('../../api/chatFolders', () => ({
  default: { listFolders: vi.fn().mockResolvedValue({ items: [], conversation_ids_by_folder: {} }) },
}));

vi.mock('../../api/client', () => ({
  chatAPI: {
    getHealth: vi.fn().mockResolvedValue({ ok: true }),
    getConversations: mockListConversations,
    getThreadBootstrap: vi.fn().mockResolvedValue({ items: [] }),
    closePoll: vi.fn(),
    ensureNotesConversation: vi.fn().mockResolvedValue(null),
    listAiBots: vi.fn().mockResolvedValue({ items: [] }),
    searchPeople: vi.fn().mockResolvedValue({ items: [] }),
    searchConversations: vi.fn().mockResolvedValue({ items: [] }),
  },
  mailAPI: {},
}));

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'admin', role: 'admin' },
    hasPermission: permission => permission !== 'chat.ai.use' || access.ai,
    hasAnyPermission: () => true,
  }),
}));

vi.mock('../../contexts/NotificationContext', () => ({
  useNotification: vi.fn().mockReturnValue({
    notifyApiError: vi.fn(),
    notifyInfo: vi.fn(),
    notifyWarning: vi.fn(),
  }),
}));

vi.mock('../../components/layout/MainLayoutShellContext', () => ({
  useMainLayoutShell: () => ({
    closeDrawer: vi.fn(),
    openDrawer: vi.fn(),
    headerMode: 'default',
  }),
}));

vi.mock('./ChatShellLayout', () => ({
  default: ({ children, embedded }) => (
    <div data-testid="chat-shell-layout" data-embedded={embedded ? 'true' : 'false'}>{children}</div>
  ),
}));

vi.mock('./ChatPageDesktopLayout', () => ({
  default: ({ sidebarPane, threadPane, resolvedMobileView, gridTemplateColumns }) => (
    <div
      data-testid="chat-page-desktop-layout"
      data-has-sidebar={sidebarPane ? 'true' : 'false'}
      data-active-conversation={threadPane?.props?.activeConversationId || ''}
      data-mobile-view={resolvedMobileView}
      data-grid={gridTemplateColumns}
    >
      {sidebarPane?.props?.showAiSection ? (
        <button onClick={() => sidebarPane.props.onWorkspaceChange('ai')}>Open AI</button>
      ) : null}
      {threadPane?.props?.messages?.length ? threadPane : null}
    </div>
  ),
}));

vi.mock('./ChatPageDialogsLayer', () => ({
  default: () => null,
}));

vi.mock('./ChatPageMessageChrome', () => ({
  default: ({ healthError }) => healthError ? <div role="alert">{healthError}</div> : null,
}));

vi.mock('./ChatPageConversationActionDialog', () => ({
  default: () => null,
}));

vi.mock('./ChatPageFolderDialogsSection', () => ({
  default: () => null,
}));

import { ChatPageContent } from './ChatPageContent';

function LocationProbe({ onLocationChange }) {
  const location = useLocation();
  React.useEffect(() => {
    onLocationChange?.(`${location.pathname}${location.search}`);
  }, [location.pathname, location.search, onLocationChange]);
  return <div data-testid="location-probe">{`${location.pathname}${location.search}`}</div>;
}

function renderChatPage({
  initialEntry = '/chat',
  content = <ChatPageContent />,
  onLocationChange,
} = {}) {
  const theme = createTheme();
  return render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[initialEntry]}>
        {content}
        <LocationProbe onLocationChange={onLocationChange} />
      </MemoryRouter>
    </ThemeProvider>,
  );
}

describe('ChatPageContent smoke', () => {
  let open;
  beforeEach(() => {
    vi.clearAllMocks();
    open = vi.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(() => {
      throw new Error('Unexpected HTTP request in the chat fixture');
    });
    window.sessionStorage.clear();
    clearSWRCache();
    mockListConversations.mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    access.chat = true;
    access.ai = true;
    vi.useRealTimers();
    try {
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it('loads the empty inbox once without selecting a thread', async () => {
    renderChatPage();
    await waitFor(() => expect(mockListConversations).toHaveBeenCalled());
    expect(screen.getByTestId('chat-page-desktop-layout')).toHaveAttribute('data-active-conversation', '');
    expect(mockListConversations).toHaveBeenCalledTimes(1);
  });

  it('keeps secondary reads behind the inbox but still loads AI on a failed health check', async () => {
    let finishInbox;
    mockListConversations.mockReturnValueOnce(new Promise(resolve => { finishInbox = resolve; }));
    chatAPI.getHealth.mockRejectedValueOnce({ response: { data: { detail: 'Health unavailable' } } });
    renderChatPage();
    await waitFor(() => expect(mockListConversations).toHaveBeenCalled());
    expect(chatAPI.getHealth).not.toHaveBeenCalled();
    expect(chatAPI.listAiBots).not.toHaveBeenCalled();
    finishInbox({ items: [] });
    expect(await screen.findByRole('alert')).toHaveTextContent('Health unavailable');
    await waitFor(() => expect(chatAPI.listAiBots).toHaveBeenCalledTimes(1));
  });

  it('waits for the first thread before diagnostics and does not restart them on a switch', async () => {
    const items = ['one', 'two'].map(id => ({ id, title: id, kind: 'direct' }));
    mockListConversations.mockResolvedValue({ items, has_more: false });
    let releaseThread;
    chatAPI.getThreadBootstrap.mockReturnValueOnce(new Promise(resolve => { releaseThread = resolve; }));
    const theme = createTheme();
    const page = id => (
      <ThemeProvider theme={theme}>
        <MemoryRouter initialEntries={['/chat']}>
          <ChatPageContent embedded embeddedConversationId={id} />
        </MemoryRouter>
      </ThemeProvider>
    );
    const view = render(page('one'));
    await waitFor(() => expect(chatAPI.getThreadBootstrap).toHaveBeenCalledTimes(1));
    expect(chatAPI.getHealth).not.toHaveBeenCalled();
    expect(chatAPI.listAiBots).not.toHaveBeenCalled();
    await act(async () => releaseThread({ items: [] }));
    await waitFor(() => expect(chatAPI.listAiBots).toHaveBeenCalledTimes(1));
    view.rerender(page('two'));
    await waitFor(() => expect(chatAPI.getThreadBootstrap).toHaveBeenCalledTimes(2));
    expect(chatAPI.getHealth).toHaveBeenCalledTimes(1);
  });

  it('opens AI immediately while diagnostics are pending, without repeating the read on completion', async () => {
    let finishHealth;
    chatAPI.getHealth.mockReturnValueOnce(new Promise(resolve => { finishHealth = resolve; }));
    renderChatPage();
    await waitFor(() => expect(chatAPI.getHealth).toHaveBeenCalled());
    expect(chatAPI.listAiBots).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open AI' }));
    await waitFor(() => expect(chatAPI.listAiBots).toHaveBeenCalledTimes(1));
    await act(async () => finishHealth(null));
    expect(chatAPI.listAiBots).toHaveBeenCalledTimes(1);
  });

  it('honors permission loss while the background AI read is deferred', async () => {
    let finishHealth;
    chatAPI.getHealth.mockReturnValueOnce(new Promise(resolve => { finishHealth = resolve; }));
    renderChatPage();
    await waitFor(() => expect(chatAPI.getHealth).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Open AI' })).toBeVisible();
    access.ai = false;
    await act(async () => finishHealth({ ok: true }));
    expect(screen.queryByRole('button', { name: 'Open AI' })).toBeNull();
    expect(chatAPI.listAiBots).not.toHaveBeenCalled();
  });

  it('bounds the wait for a stalled inbox and health request, but cancels it on unmount', async () => {
    vi.useFakeTimers();
    mockListConversations.mockReturnValue(new Promise(() => {}));
    chatAPI.getHealth.mockReturnValueOnce(new Promise(() => {}));
    const first = renderChatPage();
    first.unmount();
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(chatAPI.getHealth).not.toHaveBeenCalled();
    expect(chatAPI.listAiBots).not.toHaveBeenCalled();
    renderChatPage();
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(chatAPI.getHealth).toHaveBeenCalledTimes(1);
    expect(chatAPI.listAiBots).toHaveBeenCalledTimes(1);
  });

  it('does not start AI without permission or secondary requests with chat disabled', async () => {
    access.ai = false;
    const first = renderChatPage();
    await waitFor(() => expect(chatAPI.getHealth).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Open AI' })).toBeNull();
    first.unmount();
    access.ai = true;
    access.chat = false;
    vi.useFakeTimers();
    renderChatPage();
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(chatAPI.getHealth).toHaveBeenCalledTimes(1);
    expect(chatAPI.listAiBots).not.toHaveBeenCalled();
  });

  it('lets the author stop a poll only after confirmation from the message menu', async () => {
    const conversation = { id: 'conv-poll', kind: 'direct', title: 'Тестовый чат' };
    const message = {
      id: 'msg-poll',
      conversation_id: conversation.id,
      sender: { id: 1, username: 'admin' },
      is_own: true,
      kind: 'poll',
      poll: {
        question: 'Встречаемся завтра?',
        options: [{ text: 'Да', votes: 0 }, { text: 'Нет', votes: 0 }],
        closed: false,
      },
    };
    mockListConversations.mockResolvedValue({ items: [conversation] });
    chatAPI.getThreadBootstrap.mockResolvedValueOnce({ items: [message] });
    chatAPI.closePoll.mockResolvedValueOnce({ message_id: message.id, poll: { ...message.poll, closed: true } });

    renderChatPage({
      initialEntry: `/chat?conversation=${conversation.id}`,
      content: <ConfirmDialogProvider><ChatPageContent /></ConfirmDialogProvider>,
    });
    fireEvent.contextMenu(await screen.findByText(message.poll.question));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Остановить опрос' }, { timeout: 5000 }));
    const dialog = await screen.findByRole('dialog', { name: 'Остановить опрос?' });
    expect(chatAPI.closePoll).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Остановить' }));

    await waitFor(() => expect(chatAPI.closePoll).toHaveBeenCalledWith(conversation.id, message.id));
    expect(chatAPI.closePoll).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Итоги')).toBeInTheDocument();
  });

  it('renders embedded task discussion without a chat sidebar or nested full-page mode', async () => {
    const visitedLocations = [];
    window.sessionStorage.setItem('chat:last-conversation:1', 'conv-regular-1');
    mockListConversations.mockResolvedValue({
      items: [{ id: 'conv-task-1', kind: 'task', task_id: 'task-1', title: 'Task' }],
    });
    renderChatPage({
      initialEntry: '/tasks?task=task-1&task_detail_view=discussion&message=msg-1',
      content: (
        <ChatPageContent
          embedded
          embeddedTaskId="task-1"
          embeddedConversationId="conv-task-1"
          embeddedMessageId="msg-1"
        />
      ),
      onLocationChange: (nextLocation) => visitedLocations.push(nextLocation),
    });

    await waitFor(() => {
      expect(screen.getByTestId('chat-page-desktop-layout')).toHaveAttribute(
        'data-active-conversation',
        'conv-task-1',
      );
    });
    expect(screen.getByTestId('chat-shell-layout')).toHaveAttribute('data-embedded', 'true');
    expect(screen.getByTestId('chat-page-desktop-layout')).toHaveAttribute('data-has-sidebar', 'false');
    expect(visitedLocations).not.toContainEqual(expect.stringMatching(/^\/chat(?:\?|$)/));
    expect(screen.getByTestId('location-probe')).toHaveTextContent(
      '/tasks?task=task-1&task_detail_view=discussion&message=msg-1',
    );
    expect(window.sessionStorage.getItem('chat:last-conversation:1')).toBe('conv-regular-1');
  });

  it('opens the chat inbox instead of returning to a restored task discussion', async () => {
    window.sessionStorage.setItem('chat:last-conversation:1', 'conv-task-1');
    mockListConversations.mockResolvedValue({
      items: [{ id: 'conv-task-1', kind: 'task', task_id: 'task-1', title: 'Task' }],
    });

    renderChatPage({ initialEntry: '/chat' });

    await waitFor(() => {
      expect(mockListConversations).toHaveBeenCalled();
      expect(screen.getByTestId('chat-page-desktop-layout')).toHaveAttribute(
        'data-active-conversation',
        '',
      );
    });
    expect(screen.getByTestId('location-probe')).toHaveTextContent('/chat');
  });

  it('replaces a legacy task split link with the canonical task discussion URL', async () => {
    mockListConversations.mockResolvedValue({
      items: [{ id: 'conv-task-1', kind: 'task', task_id: 'task-1', title: 'Task' }],
    });
    renderChatPage({
      initialEntry: '/chat?conversation=conv-task-1&task_layout=split&message=msg-1',
    });

    await waitFor(() => {
      expect(screen.getByTestId('location-probe')).toHaveTextContent(
        '/tasks?task=task-1&task_detail_view=discussion&message=msg-1',
      );
    });
  });
});
