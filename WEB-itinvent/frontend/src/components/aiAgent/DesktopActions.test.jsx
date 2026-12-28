import { act, render, screen } from '@testing-library/react';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DesktopActions from './DesktopActions';

// DesktopActions itself is live here: only the card renderer is a lightweight stand-in,
// because the auto-dismiss contract belongs to the result list, not to card content.
vi.mock('../chat/ChatBubble', () => ({
  AiActionCard: ({ actionCard, onConfirmAction, attachmentPicker }) => (
    <div data-testid={`card-${actionCard.id}`}>
      <span>{actionCard.status}</span>
      {attachmentPicker?.()}
      {actionCard.status === 'pending' && onConfirmAction ? (
        <button type="button" onClick={() => onConfirmAction(actionCard)}>Выполнить</button>
      ) : null}
    </div>
  ),
}));

const api = vi.hoisted(() => ({
  listDesktopActions: vi.fn(),
  confirmAiAction: vi.fn(),
  cancelAiAction: vi.fn(),
  hydrateThreadMessages: vi.fn(),
  attachDesktopMailDocument: vi.fn(),
}));

vi.mock('../../api/chatAiActions', () => ({ default: api, chatAiActionsAPI: api }));
vi.mock('./DesktopMailAttachment', () => ({
  default: ({ actionId, bindingId, opencodeSessionId, documents, onAttached }) => (
    <div data-testid={`attach-panel-${actionId}`}>
      <span>{`${bindingId}|${opencodeSessionId}|${(documents || []).length}`}</span>
      {(documents || []).map((document) => (
        <button type="button" key={document.fileId}
          onClick={() => api.attachDesktopMailDocument(actionId, { file_id: document.fileId, sha256: document.sha256, binding_id: bindingId, opencode_session_id: opencodeSessionId }).then((reply) => onAttached(reply.id))}>
          {`Прикрепить ${document.fileName}`}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('../../api/chatThreadMessages', () => ({ chatThreadMessagesAPI: { hydrateThreadMessages: api.hydrateThreadMessages } }));

const trustedClick = (element) => {
  act(() => {
    Simulate.click(element, { nativeEvent: { isTrusted: true } });
  });
};

const link = { id: 'a1', conversation_id: 'corp', message_id: 'm1', action_type: 'office.mail.send' };
const pendingCard = {
  ...link,
  status: 'pending',
  expires_at: '2099-01-01T00:00:00Z',
  preview: { mail: { recipient: 'ivanov@example.org', subject: 'Перенос' } },
};

// Timer-controlled flushing: every round drains pending microtasks and any due fake timers.
const flush = async (ms = 0) => {
  for (let round = 0; round < 8; round += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(round === 0 ? ms : 0);
    });
  }
};

const confirmPendingCard = async (result) => {
  const confirm = await screen.findByRole('button', { name: 'Выполнить' });
  api.confirmAiAction.mockImplementation(async () => {
    api.listDesktopActions.mockResolvedValue({ items: [] });
    return result;
  });
  // The result timer must be owned by fake time, so switch before the decision, not after.
  vi.useFakeTimers();
  trustedClick(confirm);
  await flush();
};

describe('DesktopActions result auto-dismiss', () => {
  beforeEach(() => {
    localStorage.setItem('user', JSON.stringify({ id: 7 }));
    api.listDesktopActions.mockReset();
    api.confirmAiAction.mockReset();
    api.cancelAiAction.mockReset();
    api.hydrateThreadMessages.mockReset();
    api.listDesktopActions.mockResolvedValue({ items: [link] });
    api.hydrateThreadMessages.mockResolvedValue({ items: [{ message_id: 'm1', action_card: pendingCard }] });
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.removeItem('user');
  });

  it('auto-dismisses only a confirmed successful mail send result after 4500ms', async () => {
    const view = render(<DesktopActions bindingId="u7:g4" userId={7} activeSessionId="ses_test" />);
    try {
      await confirmPendingCard({ ...pendingCard, status: 'confirmed' });

      expect(screen.getByText('confirmed')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Скрыть результат' })).toBeInTheDocument();
      expect(api.confirmAiAction).toHaveBeenCalledTimes(1);

      await flush(4499);
      expect(screen.queryByText('confirmed')).toBeInTheDocument();
      await flush(2);
      expect(screen.queryByText('confirmed')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Скрыть результат' })).not.toBeInTheDocument();
    } finally {
      view.unmount();
    }
  });

  it.each([
    ['cancelled', 'office.mail.send', {}],
    ['confirmed', 'office.mail.send', { result: { send_outcome: 'unknown' } }],
    ['confirmed', 'office.mail.send', { result: { success: false } }],
    ['confirmed', 'itinvent.consumable.consume', {}],
  ])('keeps the %s %s result until the employee hides it', async (status, type, extra) => {
    const typed = { ...link, action_type: type };
    const card = { ...pendingCard, ...typed };
    api.listDesktopActions.mockResolvedValue({ items: [typed] });
    api.hydrateThreadMessages.mockResolvedValue({ items: [{ message_id: 'm1', action_card: card }] });
    const view = render(<DesktopActions bindingId="u7:g4" userId={7} activeSessionId="ses_test" />);
    try {
      await confirmPendingCard({ ...card, ...extra, status });

      expect(screen.getByText(status)).toBeInTheDocument();
      await flush(4600);
      expect(screen.queryByText(status)).toBeInTheDocument();

      trustedClick(screen.getByRole('button', { name: 'Скрыть результат' }));
      await flush();
      expect(screen.queryByText(status)).not.toBeInTheDocument();
    } finally {
      view.unmount();
    }
  });
});

describe('DesktopActions waiting attachment wiring', () => {
  beforeEach(() => {
    localStorage.setItem('user', JSON.stringify({ id: 7 }));
    api.listDesktopActions.mockReset();
    api.confirmAiAction.mockReset();
    api.cancelAiAction.mockReset();
    api.hydrateThreadMessages.mockReset();
    api.attachDesktopMailDocument.mockReset();
  });

  afterEach(() => {
    localStorage.removeItem('user');
  });

  const microFlush = async () => {
    for (let round = 0; round < 8; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      await act(async () => { await Promise.resolve(); });
    }
  };

  it('renders the attach panel only under a waiting card and refreshes after a successful attach', async () => {
    const waitingCard = {
      ...pendingCard,
      preview: { mail: { recipient: 'ivanov@example.org', subject: 'Перенос', requires_attachment: true } },
    };
    api.listDesktopActions.mockResolvedValue({ items: [link] });
    api.hydrateThreadMessages.mockResolvedValue({ items: [{ message_id: 'm1', action_card: waitingCard }] });
    api.attachDesktopMailDocument.mockResolvedValue({ id: 'a2', status: 'pending', conversation_id: 'corp', message_id: 'm2' });
    const documents = [{ fileId: 'f1', sha256: 'ab'.repeat(32), fileName: 'приказ.docx', size: 100 }];
    const view = render(<DesktopActions bindingId="u7:g4" userId={7} activeSessionId="ses_test" availableDocuments={documents} />);
    try {
      const panel = await screen.findByTestId('attach-panel-a1');
      expect(panel).toHaveTextContent('u7:g4|ses_test|1');
      const refreshesBefore = api.listDesktopActions.mock.calls.length;
      trustedClick(screen.getByRole('button', { name: 'Прикрепить приказ.docx' }));
      await microFlush();
      expect(api.attachDesktopMailDocument).toHaveBeenCalledTimes(1);
      expect(api.attachDesktopMailDocument.mock.calls[0][1]).toMatchObject({
        file_id: 'f1', binding_id: 'u7:g4', opencode_session_id: 'ses_test',
      });
      expect(api.listDesktopActions.mock.calls.length).toBeGreaterThan(refreshesBefore);
    } finally {
      view.unmount();
    }
  });

  it('renders no attach panel once the pinned document is present', async () => {
    const boundCard = {
      ...pendingCard,
      preview: {
        mail: {
          recipient: 'ivanov@example.org', subject: 'Перенос', requires_attachment: true,
          saved_document: { file_name: 'приказ.docx', size: 100, sha256: 'ab'.repeat(32) },
        },
      },
    };
    api.listDesktopActions.mockResolvedValue({ items: [link] });
    api.hydrateThreadMessages.mockResolvedValue({ items: [{ message_id: 'm1', action_card: boundCard }] });
    const view = render(<DesktopActions bindingId="u7:g4" userId={7} activeSessionId="ses_test"
      availableDocuments={[{ fileId: 'f1', sha256: 'ab'.repeat(32), fileName: 'приказ.docx', size: 100 }]} />);
    try {
      await screen.findByTestId('card-a1');
      expect(screen.queryByTestId('attach-panel-a1')).not.toBeInTheDocument();
    } finally {
      view.unmount();
    }
  });
});
