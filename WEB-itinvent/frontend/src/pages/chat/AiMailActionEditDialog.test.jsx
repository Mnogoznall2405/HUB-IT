import { createTheme } from '@mui/material/styles';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AiActionCard } from '../../components/chat/ChatBubble';
import AiMailActionEditDialog from './AiMailActionEditDialog';

const mailApiMock = vi.hoisted(() => ({ getMyConfig: vi.fn() }));
vi.mock('../../api/client', () => ({ mailAPI: mailApiMock }));

const SHA = 'ab12cd34ef56' + '0'.repeat(52);

const buildCard = (mail) => ({
  id: 'action-mail-1',
  action_type: 'office.mail.send',
  status: 'pending',
  preview: {
    title: 'Отправка письма',
    mail: {
      to: ['ivanov@example.com'],
      subject: 'Subject',
      body: 'Body text',
      attachment_count: 1,
      ...mail,
    },
  },
});

beforeEach(() => {
  mailApiMock.getMyConfig.mockReset();
  mailApiMock.getMyConfig.mockResolvedValue({});
});

describe('Pinned mail actions', () => {
  const source = {
    mailbox_email: 'work@example.com',
    sender: 'Петров <petrov@example.com>',
    subject: 'Акт №12',
    quote: `Начало\n${'Строка цитаты\n'.repeat(100)}<b>Конец</b>`,
    attachments: [
      { file_name: 'Акт.pdf', size_bytes: 1536, sha256: SHA },
      { file_name: 'Пустой.txt', size_bytes: 0, sha256: 'f'.repeat(64) },
    ],
  };

  it.each(['', 'Для ознакомления.\nСпасибо!'])('shows the full source and submits only the edited subject and comment %j', async (body) => {
    const card = buildCard({
      delivery_pinned: true, forward_source: source, body: '', body_preview: 'Не комментарий',
      cc: ['copy@example.com'], bcc: ['hidden@example.com'], bcc_count: 1, attachment_count: 2,
    });
    card.action_type = 'office.mail.forward';
    card.preview.title = 'Пересылка письма';
    const onEdit = vi.fn();
    const onSubmit = vi.fn();
    const checkPreview = () => {
      expect(screen.getByText('Пересылка письма')).toBeInTheDocument();
      expect(screen.getByText('Кому: ivanov@example.com')).toBeInTheDocument();
      expect(screen.getByText('Копия: copy@example.com')).toBeInTheDocument();
      expect(screen.getByText('Скрытая копия: hidden@example.com')).toBeInTheDocument();
      expect(screen.getByText(`С ящика: ${source.mailbox_email}`)).toBeInTheDocument();
      expect(screen.getByText(`Отправитель: ${source.sender}`)).toBeInTheDocument();
      expect(screen.getByText(`Исходное письмо: ${source.subject}`)).toBeInTheDocument();
      const quote = screen.getByRole('region', { name: /Цитата/ });
      expect(quote.tabIndex).toBe(0);
      quote.focus();
      expect(quote).toHaveFocus();
      expect(quote.textContent).toBe(source.quote);
      expect(quote.children).toHaveLength(0);
      const files = screen.getAllByRole('listitem');
      expect(files).toHaveLength(2);
      source.attachments.forEach(({ file_name, size_bytes, sha256 }, i) => {
        expect(files[i]).toHaveTextContent(file_name);
        expect(files[i]).toHaveTextContent(`${size_bytes} байт`);
        expect(files[i]).toHaveTextContent(sha256);
      });
    };
    const { rerender } = render(
      <AiActionCard actionCard={card} theme={createTheme()} ui={{}} compactMobile onEditAction={onEdit} />,
    );
    checkPreview();
    expect(screen.queryByText('Не комментарий')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Изменить' }));
    rerender(
      <AiMailActionEditDialog open actionCard={onEdit.mock.calls[0][0]} onSubmit={onSubmit}
        availableAttachments={[{ message_id: 'm1', attachment_id: 'a1', file_name: 'chat.txt' }]} />,
    );
    checkPreview();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(2);
    const comment = screen.getByRole('textbox', { name: 'Комментарий' });
    expect(comment).toHaveValue('');
    fireEvent.change(comment, { target: { value: 'Уточнить' } });
    fireEvent.change(comment, { target: { value: body } });
    fireEvent.change(screen.getByLabelText('Тема'), { target: { value: 'Новая тема' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
    });
    expect(onSubmit.mock.calls).toEqual([[{ subject: 'Новая тема', body }]]);
  });

  it('still requires a non-empty body for a pinned reply', async () => {
    const card = buildCard({ delivery_pinned: true, reply_source: { mailbox_email: 'work@example.com' } });
    card.action_type = 'office.mail.reply';
    const onSubmit = vi.fn();
    render(<AiMailActionEditDialog open actionCard={card} onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText('Текст'), { target: { value: '  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
    expect(await screen.findByText('Текст письма не должен быть пустым.')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('AiMailActionEditDialog pinned saved document', () => {
  it('locks the attachment section and omits attachment_refs for pinned cards', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <AiMailActionEditDialog
        open
        actionCard={buildCard({ saved_document: { file_name: 'report.docx', size: 1536, sha256: SHA } })}
        availableAttachments={[{ message_id: 'm1', attachment_id: 'a1', file_name: 'chat-file.txt', file_size: 10 }]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />,
    );

    // The pinned file is described as immutable; chat attachment checkboxes are gone.
    const locked = await screen.findByText(/Вложение закреплено и не может быть изменено/);
    expect(locked.textContent).toContain('report.docx');
    expect(locked.textContent).toContain('1.5 КБ');
    expect(locked.textContent).toContain('SHA-256: ab12cd34ef56');
    expect(screen.queryByText('Вложения из чата')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const payload = onSubmit.mock.calls[0][0];
    expect('attachment_refs' in payload).toBe(false);
    expect(payload.to).toEqual(['ivanov@example.com']);
  });

  it('keeps the ordinary chat attachment section and refs for unpinned cards', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <AiMailActionEditDialog
        open
        actionCard={buildCard({})}
        availableAttachments={[{ message_id: 'm1', attachment_id: 'a1', file_name: 'chat-file.txt', file_size: 10 }]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />,
    );

    expect(await screen.findByText('Вложения из чата')).toBeTruthy();
    expect(screen.getByRole('checkbox')).toBeTruthy();
    expect(screen.queryByText(/Вложение закреплено/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }));
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const payload = onSubmit.mock.calls[0][0];
    expect(payload.attachment_refs).toEqual([]);
  });
});
