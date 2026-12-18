import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatThreadHeader from './ChatThreadHeader';
import { buildChatUiTokens } from './chatUiTokens';

const theme = createTheme();
const ui = buildChatUiTokens(theme);

const renderHeader = (socketStatus, props = {}) => (
  <ThemeProvider theme={theme}>
    <ChatThreadHeader
      theme={theme}
      ui={ui}
      isMobile={false}
      compactMobile={false}
      activeConversation={{ id: 'conversation-1', kind: 'direct', title: 'Direct' }}
      socketStatus={socketStatus}
      onOpenDrawer={vi.fn()}
      onOpenInfo={vi.fn()}
      onOpenSearch={vi.fn()}
      onOpenMenu={vi.fn()}
      {...props}
    />
  </ThemeProvider>
);

describe('ChatThreadHeader connection label', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-07T04:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts the 2s delay from leaving connected, not from each unhealthy status', () => {
    const { rerender } = render(renderHeader('disconnected'));

    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByText('Соединение…')).not.toBeInTheDocument();

    // disconnected → reconnecting at t=1s: the timer must not restart.
    rerender(renderHeader('reconnecting'));
    act(() => { vi.advanceTimersByTime(999); });
    expect(screen.queryByText('Соединение…')).not.toBeInTheDocument();

    // Label visible at t=2s measured from the first exit from connected.
    act(() => { vi.advanceTimersByTime(1); });
    rerender(renderHeader('disconnected'));
    act(() => { vi.advanceTimersByTime(0); });
    expect(screen.getByText('Соединение…')).toBeInTheDocument();
  });

  it('hides the label immediately when the socket is connected again', () => {
    const { rerender } = render(renderHeader('reconnecting'));
    act(() => { vi.advanceTimersByTime(2500); });
    expect(screen.getByText('Соединение…')).toBeInTheDocument();

    rerender(renderHeader('connected'));
    expect(screen.queryByText('Соединение…')).not.toBeInTheDocument();
  });
});

describe('ChatThreadHeader actions', () => {
  const assistant = { id: 'conv-ai-1', kind: 'ai', title: 'Старая беседа' };

  it.each([false, true])('keeps the assistant title passive and search available (compact: %s)', (compactMobile) => {
    const onBack = vi.fn();
    const onOpenSearch = vi.fn();
    const onOpenInfo = vi.fn();
    render(renderHeader('connected', {
      activeConversation: assistant,
      isMobile: compactMobile,
      compactMobile,
      onBack,
      onOpenSearch,
      onOpenInfo,
    }));

    expect(screen.queryByText(assistant.title)).not.toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(compactMobile ? 2 : 1);
    fireEvent.click(screen.getByText('HUB Ассистент'));
    expect(onOpenInfo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Поиск по сообщениям' }));
    expect(onOpenSearch).toHaveBeenCalledOnce();
    if (compactMobile) {
      fireEvent.click(screen.getByRole('button', { name: 'Назад к чатам' }));
      expect(onBack).toHaveBeenCalledOnce();
    }
  });

  it('keeps the selection count without exposing assistant chat actions', () => {
    render(renderHeader('connected', {
      activeConversation: assistant,
      selectionMode: true,
      selectedMessageCount: 2,
    }));
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByText('HUB Ассистент')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('lets mobile users copy selected assistant messages and leave selection mode', () => {
    const onCopySelectedMessages = vi.fn();
    const onClearMessageSelection = vi.fn();
    render(renderHeader('connected', {
      activeConversation: assistant,
      isMobile: true,
      compactMobile: true,
      selectionMode: true,
      selectedMessageCount: 2,
      canCopySelectedMessages: true,
      onCopySelectedMessages,
      onClearMessageSelection,
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Копировать' }));
    fireEvent.click(screen.getByRole('button', { name: 'Отменить выделение' }));
    expect(onCopySelectedMessages).toHaveBeenCalledOnce();
    expect(onClearMessageSelection).toHaveBeenCalledOnce();
  });

  it('keeps direct chat info and actions accessible', () => {
    const onOpenInfo = vi.fn();
    const onOpenMenu = vi.fn();
    render(renderHeader('connected', { onOpenInfo, onOpenMenu }));
    fireEvent.click(screen.getByRole('button', { name: 'Информация о чате' }));
    fireEvent.click(screen.getByRole('button', { name: 'Действия чата' }));
    expect(onOpenInfo).toHaveBeenCalledOnce();
    expect(onOpenMenu).toHaveBeenCalledOnce();
  });
});

describe('ChatThreadHeader task discussion toolbar portal', () => {
  it('portals search and menu actions into the task toolbar instead of rendering the header shell', async () => {
    const { TaskDiscussionToolbarContext } = await import('./TaskDiscussionToolbarContext');
    const toolbar = document.createElement('div');
    document.body.appendChild(toolbar);
    try {
      render(
        <ThemeProvider theme={theme}>
          <TaskDiscussionToolbarContext.Provider value={toolbar}>
            <ChatThreadHeader
              theme={theme}
              ui={ui}
              isMobile={false}
              compactMobile={false}
              activeConversation={{ id: 'conversation-1', kind: 'group', title: 'Task thread', member_count: 5 }}
              socketStatus="connected"
              onOpenDrawer={vi.fn()}
              onOpenInfo={vi.fn()}
              onOpenSearch={vi.fn()}
              onOpenMenu={vi.fn()}
            />
          </TaskDiscussionToolbarContext.Provider>
        </ThemeProvider>,
      );
      // Actions land inside the toolbar element, not in a header shell.
      expect(toolbar.querySelector('[aria-label]')).not.toBeNull();
      expect(toolbar.textContent).toContain('5');
      expect(document.querySelector('.chat-safe-top')).toBeNull();
    } finally {
      toolbar.remove();
    }
  });

  it('renders nothing while the task toolbar target is not ready', async () => {
    const { TaskDiscussionToolbarContext } = await import('./TaskDiscussionToolbarContext');
    const { container } = render(
      <ThemeProvider theme={theme}>
        <TaskDiscussionToolbarContext.Provider value={null}>
          <ChatThreadHeader
            theme={theme}
            ui={ui}
            isMobile={false}
            compactMobile={false}
            activeConversation={{ id: 'conversation-1', kind: 'group', title: 'Task thread' }}
            socketStatus="connected"
            onOpenDrawer={vi.fn()}
            onOpenInfo={vi.fn()}
            onOpenSearch={vi.fn()}
            onOpenMenu={vi.fn()}
          />
        </TaskDiscussionToolbarContext.Provider>
      </ThemeProvider>,
    );
    expect(container.innerHTML).toBe('');
  });

  it('renders the normal header outside a task discussion context', () => {
    render(renderHeader('connected'));
    expect(document.querySelector('.chat-safe-top')).not.toBeNull();
  });
});
