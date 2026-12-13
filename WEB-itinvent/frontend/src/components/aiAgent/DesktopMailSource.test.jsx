import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { synchronizeBrowserAccount } from '../../lib/browserAccountSession';
import DesktopMailSource from './DesktopMailSource';

const getMessages = vi.hoisted(() => vi.fn());
const prepare = vi.hoisted(() => vi.fn());
vi.mock('../../api/mailMessageList', () => ({ mailMessageListAPI: { getMessages } }));
vi.mock('../../api/chatAiActions', () => ({ default: { prepareDesktopMailDraft: prepare } }));

const mail = {
  id: 'original', mailbox_id: 'inbox-a', subject: 'Отчёт',
  sender_email: 'from@example.org', received_at: '2026-01-15T12:00:00Z',
};
const link = {
  id: 'action', conversation_id: 'assistant', message_id: 'card', action_type: 'office.mail.reply', status: 'pending',
};
const request = Object.freeze({ kind: 'reply', sessionId: 'ses_0123456789abcdefghijklmnop', inputId: 'one', text: 'Ответь: Принято' });
const props = { request, userId: 7, bindingId: 'u7:g1', onClose: vi.fn(), onPrepared: vi.fn() };
const button = () => screen.getByRole('button', { name: 'Подготовить черновик' });
// jsdom cannot generate a native click. Exercise the trusted branch separately from fireEvent.click.
const click = () => Simulate.click(button(), { nativeEvent: { isTrusted: true } });
const selectMail = async () => fireEvent.click(await screen.findByRole('radio', { name: /Отчёт/ }));

describe('DesktopMailSource', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('user', JSON.stringify({ id: 7 }));
    synchronizeBrowserAccount('7');
    getMessages.mockResolvedValue({ items: [mail] });
    prepare.mockResolvedValue(link);
  });

  it('never takes a source, recipient or attachments from the prompt and locks the first trusted click', async () => {
    const forward = Object.freeze({ ...request, kind: 'forward', text: 'Перешли Отчёт с файлами на fake@example.org' });
    getMessages.mockResolvedValueOnce({ items: [mail, { ...mail, mailbox_id: 'inbox-b' }, { ...mail, mailbox_id: '' }] });
    prepare.mockResolvedValueOnce({ ...link, action_type: 'office.mail.forward' });
    const { rerender } = render(<DesktopMailSource {...props} request={null} />);
    expect(getMessages).not.toHaveBeenCalled();
    rerender(<DesktopMailSource {...props} request={forward} />);
    const rows = await screen.findAllByRole('radio', { name: /Отчёт.*from@example\.org/ });
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toBeChecked();
    expect(rows[1]).not.toBeChecked();
    const recipient = screen.getByRole('textbox', { name: /Кому/ });
    const files = screen.getByRole('checkbox', { name: 'Приложить файлы оригинала' });
    expect(files).not.toBeChecked();
    expect(recipient).toHaveValue('');
    expect(screen.getByLabelText('Комментарий')).toHaveValue('');
    fireEvent.click(rows[1]);
    fireEvent.change(recipient, { target: { value: 'a@example.org,b@example.org' } });
    expect(button()).toBeDisabled();
    fireEvent.change(recipient, { target: { value: 'colleague@example.org' } });
    fireEvent.click(files);
    fireEvent.click(button());
    expect(prepare).not.toHaveBeenCalled();
    act(() => { click(); click(); });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith({
      binding_id: 'u7:g1', kind: 'forward', mailbox_id: 'inbox-b', message_id: 'original',
      recipient: 'colleague@example.org', include_attachments: true, body: '',
    }, expect.any(AbortSignal));
    await waitFor(() => expect(props.onPrepared).toHaveBeenCalledTimes(1));
  });

  it('invalidates the pick immediately and ignores an obsolete search even if transport ignores abort', async () => {
    let resolveOld;
    getMessages.mockResolvedValueOnce({ items: [mail] })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    render(<DesktopMailSource {...props} />);
    await selectMail();
    expect(screen.getByLabelText(/Текст ответа/)).toHaveValue('Принято');
    expect(button()).toBeEnabled();
    const search = screen.getByLabelText('Поиск во входящих');
    fireEvent.change(search, { target: { value: 'old' } });
    expect(button()).toBeDisabled();
    expect(screen.queryByRole('radio')).toBeNull();
    await waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2));
    fireEvent.change(search, { target: { value: 'new' } });
    await screen.findByRole('radio', { name: /Отчёт/ });
    expect(getMessages).toHaveBeenLastCalledWith(
      { folder: 'inbox', q: 'new', limit: expect.any(Number) }, expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await act(async () => resolveOld({ items: [{ ...mail, subject: 'Устарело' }] }));
    expect(screen.queryByText('Устарело')).toBeNull();
    expect(button()).toBeDisabled();
  });

  it('does not open the mail dialog for a request from another session', () => {
    render(<DesktopMailSource {...props} activeSessionId="ses_9876543210abcdefghijklmnop" />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(['account', 'request', 'close'])('discards an accepted draft after a change of %s', async (change) => {
    let resolveDraft;
    prepare.mockImplementationOnce(() => new Promise((resolve) => { resolveDraft = resolve; }));
    const { rerender } = render(<DesktopMailSource {...props} activeSessionId={request.sessionId} />);
    await selectMail();
    act(click);
    expect(prepare).toHaveBeenCalledWith({
      opencode_session_id: request.sessionId,
      binding_id: 'u7:g1', kind: 'reply', mailbox_id: 'inbox-a', message_id: 'original', body: 'Принято',
    }, expect.any(AbortSignal));
    if (change === 'account') {
      act(() => { synchronizeBrowserAccount('8'); synchronizeBrowserAccount('7'); });
    } else {
      const next = change === 'close' ? null : Object.freeze({ ...request, inputId: 'two' });
      rerender(<DesktopMailSource {...props} request={next} activeSessionId={request.sessionId} />);
    }
    expect(prepare.mock.calls[0][1].aborted).toBe(true);
    await act(async () => resolveDraft(link));
    expect(props.onPrepared).not.toHaveBeenCalled();
    if (change === 'request') expect(button()).toBeDisabled();
    else expect(screen.queryByText(mail.subject)).toBeNull();
  });

  it.each(['network', 'mismatch'])('warns instead of replaying an uncertain write (%s)', async (failure) => {
    if (failure === 'network') prepare.mockRejectedValueOnce(new Error('timeout'));
    else prepare.mockResolvedValueOnce({ ...link, action_type: 'office.mail.forward' });
    render(<DesktopMailSource {...props} />);
    await selectMail();
    act(click);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Проверьте чат/);
    expect(button()).toBeDisabled();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(props.onPrepared).not.toHaveBeenCalled();
  });
});
