import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createTheme } from '@mui/material/styles';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import chatConfigAPI from '../../api/chatConfig';
import apiClient from '../../api/http';
import { buildChatUiTokens } from '../../components/chat/chatUiTokens';
import { BROWSER_ACCOUNT_EVENT } from '../../lib/browserAccountSession';
import ChatPendingActionsEntry from './ChatPendingActionsEntry';
import useChatSidebarSection from './useChatSidebarSection';
import useChatThreadSection from './useChatThreadSection';

const theme = createTheme();
const ui = buildChatUiTokens(theme);
const assistant = { id: 'main', slug: 'corp-assistant', conversation_id: 'archived', title: 'Старый диалог' };
const other = { id: 'legacy', slug: 'documents', title: 'Бот документов' };
const action = {
  id: 'first', conversation_id: 'old chat', message_id: 'msg/1&2',
  action_type: 'office.mail.send', title: 'Отправить письмо',
  created_at: '2026-01-01T12:00:00Z', expires_at: '2026-01-02T12:00:00Z',
};

function CurrentRoute() {
  const location = useLocation();
  return <output>{location.pathname}{location.search}</output>;
}

function openDialog() {
  fireEvent.click(screen.getByRole('button', { name: 'Подтверждения HUB' }));
  return screen.getByRole('dialog', { name: 'Подтверждения HUB' });
}

function Sidebar(props) {
  return useChatSidebarSection({
    theme, ui, health: { available: true }, conversationFilter: 'personal',
    sidebarScrollRef: { current: null }, searchPeople: [], searchChats: [],
    filteredConversations: [{ id: 'person', kind: 'direct', title: 'Иван' }],
    canUseAiChat: true, aiBots: [other, assistant], aiSidebarRows: [assistant],
    sidebarWorkspace: 'ai', activeConversationId: 'archived',
    ...props,
  });
}

function Thread({ assistantConversationId, requestedMessageId, ...props }) {
  return useChatThreadSection({
    theme, ui, isMobile: true, isPhone: true,
    activeConversationId: 'dialog', activeConversation: { id: 'dialog', kind: 'ai', title: other.title },
    messages: [], threadScrollRef: { current: null }, threadContentRef: { current: null },
    bottomRef: { current: null }, composerRef: { current: null },
    ...props,
  }, assistantConversationId, requestedMessageId).threadPane;
}

describe('HUB confirmations in the chat page', () => {
  beforeEach(() => {
    vi.spyOn(chatConfigAPI, 'getConfig').mockResolvedValue({});
    vi.spyOn(apiClient, 'get').mockRejectedValue(new Error('Unexpected GET'));
    vi.spyOn(apiClient, 'post').mockRejectedValue(new Error('Unexpected POST'));
  });

  afterEach(() => vi.restoreAllMocks());

  it.each([false, true])('keeps the chat sidebar free of a second approval flow (phone: %s)', (phone) => {
    const open = vi.fn();
    const openConversation = vi.fn();
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <Sidebar isPhone={phone} isMobile={phone} handleOpenAiBot={open} openConversation={openConversation}
          aiBots={phone ? [] : [other, assistant]} activeConversationId={phone ? '' : 'person'} />
        <CurrentRoute />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('tab', { name: 'ИИ' })).not.toBeInTheDocument();
    expect(screen.queryByText(assistant.title)).not.toBeInTheDocument();
    expect(screen.queryByText(other.title)).not.toBeInTheDocument();
    expect(screen.getByText('Иван')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Подтверждения HUB' })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(apiClient.get).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(openConversation).not.toHaveBeenCalled();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('encodes the exact conversation and message in a legacy card link', async () => {
    apiClient.get.mockResolvedValueOnce({ data: { items: [action], next_cursor: null } });
    render(<MemoryRouter><ChatPendingActionsEntry ui={ui} /><CurrentRoute /></MemoryRouter>);
    const dialog = within(openDialog());
    expect(dialog.getByRole('status')).toHaveTextContent('Загрузка');
    const link = await dialog.findByRole('link', { name: /Отправить письмо/ });
    expect(apiClient.get).toHaveBeenCalledWith('/chat/ai/actions/pending', {
      params: { limit: 20 }, signal: expect.any(AbortSignal),
    });
    expect(dialog.getAllByRole('button')).toEqual([dialog.getByRole('button', { name: 'Закрыть' })]);
    const route = '/chat?conversation=old%20chat&message=msg%2F1%262';
    expect(link).toHaveAttribute('href', route);
    fireEvent.click(link);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText(route)).toBeInTheDocument();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('keeps loaded actions and retries the same cursor when the next page fails', async () => {
    const second = { ...action, id: 'second', conversation_id: 'another', message_id: 'other', title: 'Создать задачу' };
    apiClient.get
      .mockResolvedValueOnce({ data: { items: [action], next_cursor: 'next+/=' } })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ data: { items: [second], next_cursor: null } });
    render(<MemoryRouter><ChatPendingActionsEntry ui={ui} /></MemoryRouter>);
    const dialog = within(openDialog());
    fireEvent.click(await dialog.findByRole('button', { name: 'Показать ещё' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Не удалось загрузить');
    expect(dialog.getByText(action.title)).toBeInTheDocument();
    const retry = dialog.getByRole('button', { name: 'Повторить' });
    act(() => retry.focus());
    fireEvent.click(retry);
    const newLink = await dialog.findByRole('link', { name: /Создать задачу/ });
    expect(newLink).toHaveAttribute('href', '/chat?conversation=another&message=other');
    expect(newLink).toHaveFocus();
    expect(dialog.getAllByRole('link')).toHaveLength(2);
    expect(dialog.queryByRole('button', { name: 'Показать ещё' })).not.toBeInTheDocument();
    expect(apiClient.get.mock.calls.slice(1).map(([, config]) => config.params))
      .toEqual([{ limit: 20, cursor: 'next+/=' }, { limit: 20, cursor: 'next+/=' }]);
  });

  it('clears visible results on session reset before the next account renders', async () => {
    apiClient.get.mockResolvedValueOnce({ data: { items: [action], next_cursor: null } });
    render(<MemoryRouter><ChatPendingActionsEntry ui={ui} /></MemoryRouter>);
    const dialog = within(openDialog());
    expect(await dialog.findByText(action.title)).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent(BROWSER_ACCOUNT_EVENT, { detail: { reset: true } }));
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText(action.title)).not.toBeInTheDocument();
  });

  it('aborts legacy requests on Escape and unmount, ignoring late results on reopen', async () => {
    let resolveOld;
    apiClient.get
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ data: { items: [], next_cursor: null } })
      .mockImplementationOnce(() => new Promise(() => {}));
    const { rerender, unmount } = render(<ChatPendingActionsEntry key="first" ui={ui} />);
    fireEvent.keyDown(openDialog(), { key: 'Escape' });
    expect(apiClient.get.mock.calls[0][1].signal.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    openDialog();
    rerender(<ChatPendingActionsEntry key="second" ui={ui} />);
    expect(apiClient.get.mock.calls[1][1].signal.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const dialog = within(openDialog());
    expect(await dialog.findByText('Нет ожидающих действий.')).toBeInTheDocument();
    await act(async () => resolveOld({ data: { items: [action], next_cursor: null } }));
    expect(screen.queryByText(action.title)).not.toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Закрыть' }));
    openDialog();
    unmount();
    expect(apiClient.get.mock.calls[3][1].signal.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('Подтверждения HUB')).not.toBeInTheDocument();
  });

  it('never substitutes a neighbouring action when the linked card is deleted or missing', () => {
    const messages = [
      { id: 'linked', action_card: { ...action, preview: { title: 'Нужное письмо' }, status: 'pending' } },
      { id: 'other', action_card: { ...action, id: 'second', preview: { title: 'Другое письмо' }, status: 'pending' } },
    ];
    const { rerender } = render(<Thread requestedMessageId="linked" messages={messages} />);
    expect(screen.getByText('Нужное письмо')).toBeInTheDocument();
    expect(screen.queryByText('Другое письмо')).not.toBeInTheDocument();
    for (const rows of [[{ ...messages[0], is_deleted: true }, messages[1]], messages.slice(1)]) {
      rerender(<Thread requestedMessageId="linked" messages={rows} />);
      expect(screen.getByRole('status')).toHaveTextContent('Карточка по этой ссылке недоступна');
      expect(screen.queryByTestId('chat-ai-action-card')).not.toBeInTheDocument();
    }
    expect(apiClient.get).not.toHaveBeenCalled();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('does not restore a different cached dialog as the embedded web assistant', () => {
    render(<Thread assistantConversationId="resolved-by-open" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Не удалось открыть беседу ассистента');
    expect(screen.queryByText(other.title)).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-composer-textarea')).not.toBeInTheDocument();
  });

  it('keeps linked cards actionable without exposing the old thread, assistant controls or prompts', async () => {
    const confirm = vi.fn();
    const back = vi.fn();
    const card = { id: 'action', action_type: 'chat.message.send', status: 'pending', preview: { title: 'Отправка в чат' } };
    const message = { id: 'linked', conversation_id: 'dialog', action_card: card };
    render(<Thread
      openMobileInboxView={back}
      confirmAiAction={confirm}
      messages={[
        { id: 'old', body: 'Старый ответ' },
        { id: 'question', action_card: { id: 'choice', action_type: 'ai.choice.reply', preview: { title: 'Выберите ответ' } } },
        message,
      ]}
    />);
    expect(screen.getByText('Подтверждения HUB')).toBeInTheDocument();
    expect(screen.queryByText(other.title)).not.toBeInTheDocument();
    expect(screen.queryByText('Старый ответ')).not.toBeInTheDocument();
    expect(screen.queryByText('Выберите ответ')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-ai-assistant-select')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-composer-textarea')).not.toBeInTheDocument();
    expect(screen.getByText('Отправка в чат').closest('[data-chat-message-id]')).toHaveAttribute('data-chat-message-id', 'linked');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Подтвердить и отправить' }));
    });
    expect(confirm).toHaveBeenCalledWith(card, message);
    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    expect(back).toHaveBeenCalledOnce();
  });

  it('updates a restored desktop dialog when its mail card arrives and keeps edit and cancel bound to it', async () => {
    const edit = vi.fn();
    const cancel = vi.fn();
    const props = { isMobile: false, isPhone: false, editAiAction: edit, cancelAiAction: cancel };
    const message = { id: 'mail', body: 'Старый запрос', conversation_id: 'dialog' };
    const { rerender } = render(<Thread {...props} messages={[message]} />);
    expect(screen.getByText('Здесь пока нет карточек действий.')).toBeInTheDocument();
    expect(screen.queryByText('Старый запрос')).not.toBeInTheDocument();
    expect(screen.queryByText('Чем могу помочь?')).not.toBeInTheDocument();
    const card = { id: 'draft', action_type: 'office.mail.send', status: 'pending', preview: { title: 'Письмо' } };
    const hydrated = { ...message, action_card: card };
    rerender(<Thread {...props} messages={[hydrated]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Изменить' }));
    expect(edit).toHaveBeenCalledWith(card, hydrated);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Отменить' }));
    });
    expect(cancel).toHaveBeenCalledWith(card, hydrated);
  });
});
