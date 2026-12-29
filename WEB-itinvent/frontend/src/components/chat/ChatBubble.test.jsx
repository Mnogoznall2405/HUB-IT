import { createTheme } from '@mui/material/styles';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiClient } from '../../api/http';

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

describe('task documents', () => {
  it.each([['office.task.create', 'Создать задачу'], ['helpdesk.request.create', 'Создать заявку']])(
    'blocks a stale task pin until the server clears the requirement for %s', (type, label) => {
      const pin = { file_name: 'scan.pdf', size: 12, sha256: 'a'.repeat(64) };
      const task = { title: 'Проверить скан', requires_attachment: true, saved_document: pin };
      const card = buildCard({}, { action_type: type, preview: { title: label, task } });
      const onConfirmAction = vi.fn();
      renderCard(card, { embedded: true, onConfirmAction, onCancelAction: vi.fn() });
      expect(screen.getByRole('button', { name: label })).toBeDisabled();
      expect(onConfirmAction).not.toHaveBeenCalled();
    },
  );

  it.each([['office.task.create', 'Создать задачу'], ['helpdesk.request.create', 'Создать заявку']])(
    'requires a verified attachment before %s', (type, label) => {
      const card = (files) => buildCard({}, {
        action_type: type, preview: { title: label, task: { title: 'Проверить скан', ...files } },
      });
      const props = { embedded: true, onConfirmAction: vi.fn(), onCancelAction: vi.fn() };
      const waiting = renderCard(card({ requires_attachment: true }), {
        ...props, attachmentPicker: () => <button>Выбрать PDF</button>,
      });
      expect(screen.getByRole('button', { name: 'Выбрать PDF' })).toBeVisible();
      expect(screen.queryByRole('button', { name: label })).toBeNull();
      waiting.unmount();
      renderCard(card({ saved_document: { file_name: 'scan.pdf', size: 12, sha256: 'a'.repeat(64) } }), props);
      expect(screen.getByRole('button', { name: 'Открыть scan.pdf' })).toBeVisible();
      expect(screen.getByRole('button', { name: label })).toBeEnabled();
      expect(props.onConfirmAction).not.toHaveBeenCalled();
    },
  );
});

it('does not confirm a waiting card solely from a stale saved filename', () => {
  const confirm = vi.fn();
  renderCard(buildCard({ requires_attachment: true, saved_document: { file_name: 'stale.docx' } }),
    { onConfirmAction: confirm, onCancelAction: vi.fn() });
  const button = screen.getByRole('button', { name: /Отправить|Подтвердить/ });
  expect(button).toBeDisabled();
  expect(confirm).not.toHaveBeenCalled();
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

describe('pinned report mail cards', () => {
  const reportBytes = (seed) => {
    const bytes = new Uint8Array(64);
    bytes.set([0x50, 0x4b, 3, 4], 0);
    for (let index = 4; index < 64; index += 1) bytes[index] = (seed + index) % 256;
    return bytes;
  };
  const digestOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const fleetBytes = reportBytes(1);
  const cleaningBytes = reportBytes(40);
  const supportBytes = reportBytes(80);
  const pins = [
    { file_name: 'fleet.xlsx', size: fleetBytes.length, sha256: digestOf(fleetBytes) },
    { file_name: 'cleaning.xlsx', size: cleaningBytes.length, sha256: digestOf(cleaningBytes) },
    { file_name: 'support.docx', size: supportBytes.length, sha256: digestOf(supportBytes) },
  ];
  const reportCard = (overrides = {}, mailExtra = {}) => buildCard({
    attachment_count: 3,
    report_documents: pins,
    report_branch: 'North',
    report_period_days: 30,
    ...mailExtra,
  }, overrides);
  const bytesReply = (bytes) => ({
    data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  });
  const zipType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  it('renders three named download buttons with scope details before confirm and downloads verified bytes only', async () => {
    const getSpy = vi.spyOn(apiClient, 'get').mockImplementation(async (url) => {
      if (url.endsWith('/fleet.xlsx')) return { ...bytesReply(fleetBytes), headers: { 'content-type': zipType } };
      throw new Error('unexpected');
    });
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => 'blob:pinned-test');
    URL.revokeObjectURL = vi.fn();
    try {
      renderCard(reportCard());
      for (const pin of pins) {
        expect(screen.getByRole('button', { name: `Скачать ${pin.file_name}` })).toBeTruthy();
      }
      expect(screen.getByText(/Филиал: North/)).toBeTruthy();
      expect(screen.getByText(/30 дн/)).toBeTruthy();
      trustedClick(screen.getByRole('button', { name: 'Скачать fleet.xlsx' }));
      // Web Crypto finishes outside the fixed microtask loop used by flush().
      await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
      expect(download.mock.contexts[0].download).toBe('fleet.xlsx');
      expect(download.mock.contexts[0].href).toBe('blob:pinned-test');
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy.mock.calls[0][0]).toBe('/assistant/reports/mail/action-hist-1/fleet.xlsx');
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
      // Never a confirm side effect from a download.
      expect(screen.getByRole('button', { name: /Подтвердить и отправить/ })).toBeTruthy();
    } finally {
      download.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      getSpy.mockRestore();
    }
  });

  it('refuses the browser download when the served bytes do not match the pin', async () => {
    const foreign = reportBytes(120);
    const getSpy = vi.spyOn(apiClient, 'get').mockImplementation(async () => ({ ...bytesReply(foreign), headers: { 'content-type': zipType } }));
    const originalCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:should-never-happen');
    try {
      renderCard(reportCard());
      trustedClick(screen.getByRole('button', { name: 'Скачать cleaning.xlsx' }));
      expect(await screen.findByText(/Не удалось получить cleaning\.xlsx/)).toBeTruthy();
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      // Retry stays available after a definite pre-download failure.
      expect(screen.getByRole('button', { name: 'Скачать cleaning.xlsx' }).disabled).toBe(false);
    } finally {
      URL.createObjectURL = originalCreate;
      getSpy.mockRestore();
    }
  });

  it('marks the scope of an all-database bundle and offers no download once the card is decided', async () => {
    const getSpy = vi.spyOn(apiClient, 'get');
    try {
      renderCard(reportCard({ status: 'confirmed' }, { report_scope: 'all', report_branch: null, report_period_days: null }));
      expect(screen.getByText(/Все доступные базы/)).toBeTruthy();
      expect(screen.getByText(/fleet\.xlsx/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Скачать/ })).toBeNull();
      expect(getSpy).not.toHaveBeenCalled();
    } finally {
      getSpy.mockRestore();
    }
  });

});
