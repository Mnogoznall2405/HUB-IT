import { createTheme } from '@mui/material/styles';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AiActionCard } from './ChatBubble';

const historyApi = vi.hoisted(() => ({
  listDocuments: vi.fn(),
  updateDocuments: vi.fn(),
  shareDocument: vi.fn(),
}));
vi.mock('../../api/assistantDocumentHistory', () => ({
  listDocuments: historyApi.listDocuments,
  updateDocuments: historyApi.updateDocuments,
  shareDocument: historyApi.shareDocument,
  HISTORY_UPDATED: 'hubit:assistant-history-updated',
}));

const attachmentsApi = vi.hoisted(() => ({ downloadAttachment: vi.fn() }));
vi.mock('../../api/chatAttachments', () => ({
  chatAttachmentsAPI: attachmentsApi,
  default: attachmentsApi,
}));

const trustedClick = (element) => {
  act(() => {
    Simulate.click(element, { nativeEvent: { isTrusted: true } });
  });
};

const PIN_V2 = {
  attachment_id: 'att-v2', message_id: 'msg-v2', file_name: 'report.docx',
  size: 24, sequence: 12, sha256: 'a'.repeat(64),
};
const PIN_V1 = {
  attachment_id: 'att-v1', message_id: 'msg-v1', file_name: 'report.docx',
  size: 24, sequence: 9, sha256: 'b'.repeat(64),
};

const buildCard = (mail, overrides = {}) => ({
  id: 'action-hist-1',
  action_type: 'office.mail.send',
  status: 'pending',
  conversation_id: 'conv-1',
  message_id: 'card-msg-1',
  preview: {
    title: 'Отправка письма',
    mail: {
      to: ['ivanov@example.com'],
      subject: 'Subject',
      body: 'Body text',
      delivery_pinned: true,
      ...mail,
    },
  },
  ...overrides,
});

const renderCard = (card, props = {}) => render(
  <AiActionCard actionCard={card} theme={createTheme()} ui={{}} compactMobile {...props} />,
);

const flush = async () => {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.setItem('user', JSON.stringify({ id: 'user-1' }));
});

describe('shared-history mail cards', () => {
  it('renders pinned document metadata with digest and sequence, including on a confirmed card', async () => {
    renderCard(buildCard(
      { history_documents: [PIN_V2], attachment_count: 1, history_scope: 'shared' },
      { status: 'confirmed' },
    ));
    await flush();
    const line = screen.getByText(/Вложение из общего чата: report\.docx/);
    expect(line).toHaveTextContent('SHA-256: aaaaaaaaaaaa…');
    expect(line).toHaveTextContent('Сообщение №12');
    expect(screen.queryByText('Выберите документ из общего чата. Без вложения письмо не отправится.')).toBeNull();
  });

  it('replaces the waiting prompt and keeps confirm disabled until documents are pinned', async () => {
    renderCard(buildCard({ history_documents: [], requires_attachment: true, attachment_count: 0, history_scope: 'shared' }));
    await flush();
    expect(screen.getByText('Выберите документ из общего чата. Без вложения письмо не отправится.')).toBeInTheDocument();
    expect(screen.queryByText('Прикрепите документ в ассистенте перед отправкой.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Подтвердить и отправить' })).toBeDisabled();
  });

  it('shows desktop guidance instead of picker controls for a scoped card without binding', async () => {
    renderCard(buildCard({ history_documents: [], requires_attachment: true, attachment_count: 0, history_scope: 'desktop' }));
    await flush();
    expect(await screen.findByText('Вложения этого письма выбираются в исходном окне HUB Desktop.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Выбрать из истории' })).toBeNull();
    // The generic pick prompt is never doubled with the desktop restriction.
    expect(screen.queryByText('Выберите документ из общего чата. Без вложения письмо не отправится.')).toBeNull();
    // An unbound waiting card never claims the draft is ready.
    expect(screen.getByText('Без вложения отправка недоступна.')).toBeInTheDocument();
    expect(screen.queryByText(/Черновик готов/)).toBeNull();
  });

  it('picks documents through the dialog and disables the superseded card after replacement', async () => {
    const dispatched = vi.spyOn(window, 'dispatchEvent');
    historyApi.listDocuments.mockResolvedValue({
      items: [
        { attachment_id: 'row-new', message_id: 'm2', file_name: 'report.docx', size: 100, created_at: '2026-12-20T10:00:00Z', sequence: 5, eligible: true },
        { attachment_id: 'row-old', message_id: 'm1', file_name: 'report.docx', size: 100, created_at: '2026-12-19T10:00:00Z', sequence: 3, eligible: true },
        { attachment_id: 'row-big', message_id: 'm3', file_name: 'big.pdf', size: 9 * 1024 * 1024, created_at: '2026-12-18T10:00:00Z', sequence: 2, eligible: false },
      ],
      has_more: false,
      next_before: null,
    });
    historyApi.updateDocuments.mockResolvedValue({
      id: 'action-hist-2', status: 'pending', conversation_id: 'conv-1',
      message_id: 'card-msg-2', action_type: 'office.mail.send',
    });
    const card = buildCard({ history_documents: [], requires_attachment: true, attachment_count: 0, history_scope: 'shared' });
    renderCard(card);
    await flush();

    trustedClick(await screen.findByRole('button', { name: 'Выбрать из истории' }));
    await flush();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Документы общего чата')).toBeInTheDocument();
    expect(historyApi.listDocuments).toHaveBeenCalledWith('conv-1', undefined, expect.anything());
    // Same-name rows are annotated newest-first; ineligible rows are disabled with a reason.
    expect(within(dialog).getByText(/актуальная версия/)).toBeInTheDocument();
    expect(within(dialog).getByText(/предыдущая версия/)).toBeInTheDocument();
    const bigRow = within(dialog).getByText(/big\.pdf/).closest('label');
    expect(bigRow.querySelector('input')).toBeDisabled();
    expect(within(dialog).getByText(/Файл больше 8 МБ/)).toBeInTheDocument();

    // No auto-selection: the submit stays disabled until the employee picks.
    const submit = within(dialog).getByRole('button', { name: 'Прикрепить' });
    expect(submit).toBeDisabled();
    const newRow = within(dialog).getByText(/актуальная версия/).closest('label');
    // The checkbox itself carries no trusted-click guard (only the submit does),
    // so a plain change is enough to exercise the selection state.
    fireEvent.click(newRow.querySelector('input'));
    expect(submit).not.toBeDisabled();
    trustedClick(submit);
    await flush();

    expect(historyApi.updateDocuments).toHaveBeenCalledExactlyOnceWith('action-hist-1', ['row-new'], {}, expect.anything());
    const historyEvents = dispatched.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === 'hubit:assistant-history-updated')
      .map((event) => event.detail);
    expect(historyEvents).toEqual([{ conversationId: 'conv-1' }]);
    expect(screen.getByText('Создана новая карточка. Проверьте вложения перед отправкой.')).toBeInTheDocument();
    // The closing dialog aria-hides the card during its transition; poll until the
    // authoritative control is reachable again.
    expect(await screen.findByRole('button', { name: 'Отменить' })).toBeDisabled();
    // Never repeated automatically.
    expect(historyApi.updateDocuments).toHaveBeenCalledTimes(1);
  });

  it('never posts on a synthetic click', async () => {
    historyApi.listDocuments.mockResolvedValue({ items: [], has_more: false, next_before: null });
    renderCard(buildCard({ history_documents: [PIN_V2], attachment_count: 1, history_scope: 'shared' }));
    await flush();
    act(() => {
      Simulate.click(screen.getByRole('button', { name: 'Заменить вложения' }), { nativeEvent: { isTrusted: false } });
    });
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(historyApi.updateDocuments).not.toHaveBeenCalled();
  });

  it('verifies exact bytes before downloading a pinned document', async () => {
    const bytes = new Uint8Array(24).fill(7);
    attachmentsApi.downloadAttachment.mockResolvedValue({
      data: new Blob([bytes], { type: 'application/octet-stream' }),
      headers: { 'content-type': 'application/octet-stream' },
    });
    renderCard(buildCard({ history_documents: [PIN_V2], attachment_count: 1, history_scope: 'shared' }));
    await flush();
    const download = await screen.findByRole('button', { name: /Скачать/ });
    expect(download).toBeInTheDocument();
    trustedClick(download);
    await flush();
    expect(attachmentsApi.downloadAttachment).toHaveBeenCalledExactlyOnceWith('msg-v2', 'att-v2', expect.objectContaining({ signal: expect.anything() }));
    // The pinned sha256 ('aaa…') does not match the bytes: no download, explicit denial.
    expect(await screen.findByText('Документ изменился или недоступен. Скачивание отменено.')).toBeInTheDocument();
  });

  it('shows the primary and every additional pinned document by name with no waiting label', () => {
    renderCard(buildCard({
      requires_attachment: true,
      attachment_count: 3,
      saved_document: { file_name: 'fleet.xlsx', size: 1024, sha256: 'a'.repeat(64) },
      additional_documents: [
        { file_name: 'cleaning.xlsx', size: 2048, sha256: 'b'.repeat(64) },
        { file_name: 'support.docx', size: 4096, sha256: 'c'.repeat(64) },
      ],
    }));

    expect(screen.getByText(/fleet\.xlsx/)).toBeTruthy();
    expect(screen.getByText(/cleaning\.xlsx/)).toBeTruthy();
    expect(screen.getByText(/support\.docx/)).toBeTruthy();
    // A fully pinned bundle is not a waiting card: no attachment-pending guidance.
    expect(screen.queryByText('Нужно вложение')).toBeNull();
    expect(screen.queryByText(/Прикрепите документ в ассистенте/)).toBeNull();
  });

});
