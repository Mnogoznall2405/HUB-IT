import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { File, Paths } from 'expo-file-system';
import { router } from 'expo-router';
import * as chatApi from '../api/chatApi';
import { listMailboxes } from '../api/mailMailboxesApi';
import { createMailComposeDraftSession } from '../mail/nativeMailComposeDrafts';
import { openPortalPath } from '../navigation/moduleRegistry';
import { IncomingShareGate, describeShareFiles } from './IncomingShareGate';
import {
  clearIncomingShare,
  copyIncomingShareFiles,
  discardIncomingShare,
  getPendingIncomingTextShare,
  queueIncomingShare,
  subscribeIncomingTextShare,
} from './incomingShare';
import { filterShareTargets } from './ShareChatPicker';

let mockUserId = 7;
let mockShareGeneration = 0;
let mockRoute = { path: '', shareId: '', mailboxId: '' };

jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  usePathname: () => mockRoute.path,
  useGlobalSearchParams: () => mockRoute,
}));
jest.mock('../auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: mockUserId }, hasPermission: () => true }),
}));
jest.mock('../navigation/moduleRegistry', () => ({ openPortalPath: jest.fn() }));
jest.mock('../api/chatApi', () => ({ getConversationPage: jest.fn(), listAllConversations: jest.fn() }));
jest.mock('../api/mailMailboxesApi', () => ({ listMailboxes: jest.fn() }));
jest.mock('../chat/nativeChatInboxSnapshot', () => ({ readNativeChatInboxSnapshot: jest.fn(async () => null) }));
jest.mock('./incomingShare', () => ({
  getPendingIncomingTextShare: jest.fn(),
  subscribeIncomingTextShare: jest.fn(() => () => undefined),
  copyIncomingShareFiles: jest.fn(),
  queueIncomingShare: jest.fn(),
  discardIncomingShare: jest.fn(),
  getIncomingShareGeneration: jest.fn(() => mockShareGeneration),
  clearIncomingShare: jest.fn(async () => { mockShareGeneration += 1; }),
}));
jest.mock('../mail/mailAttachmentLimits', () => ({
  ...jest.requireActual('../mail/mailAttachmentLimits'),
  loadMailAttachmentLimits: jest.fn(async () => ({
    max_files: 50,
    max_file_bytes: 15 * 1024 * 1024,
    max_total_bytes: 25 * 1024 * 1024,
  })),
}));

const fileShare = {
  id: 'share-1',
  text: '',
  subject: '',
  mimeType: 'image/jpeg',
  receivedAt: 1_787_400_000_000,
  files: [
    { name: 'IMG_0001.jpg', mimeType: 'image/jpeg', size: 2_400_000 },
    { name: 'Отчёт.pdf', mimeType: 'application/pdf', size: 150_000 },
  ],
};
const conversation = (id: string, title: string, extra: Record<string, unknown> = {}) => (
  { id, title, kind: 'direct', last_message_at: '2026-10-06T10:00:00Z', ...extra }
);


function realCopiedFile(name: string, mimeType: string, contents = 'share-data') {
  const file = new File(Paths.cache, `share-test-${name}`);
  try { file.write(contents); } catch { /* already exists */ }
  return { uri: file.uri, name, mimeType, size: file.size || contents.length, source: 'document' as const };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

let uuidSequence = 0;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(jest.requireMock('expo-crypto'), 'randomUUID').mockImplementation(() => `share-test-uuid-${++uuidSequence}`);
  mockUserId = 7;
  mockShareGeneration = 0;
  mockRoute = { path: '/chat', shareId: '', mailboxId: '' };
  jest.mocked(router.push).mockImplementation((href) => {
    if (typeof href !== 'string' && href.pathname === '/(shell)/mail/compose') {
      const { shareId, mailboxId } = href.params as { shareId: string; mailboxId: string };
      mockRoute = { path: '/mail/compose', shareId, mailboxId };
    }
  });
  jest.mocked(getPendingIncomingTextShare).mockResolvedValue(fileShare);
  jest.mocked(listMailboxes).mockResolvedValue([
    { id: 'box-1', label: 'Рабочая', is_primary: true, is_active: true },
  ] as never);
  jest.mocked(chatApi.getConversationPage).mockResolvedValue({
    items: [conversation('c1', 'Иванов Иван'), conversation('c2', 'Группа ИТ', { kind: 'group' })],
    has_more: false,
    next_cursor: null,
  } as never);
  jest.mocked(chatApi.listAllConversations).mockImplementation(async () => (
    (await jest.mocked(chatApi.getConversationPage)({})).items
  ));
});

describe('incoming file share', () => {
  it('summarises the files and offers the destinations', async () => {
    expect(describeShareFiles(fileShare)).toBe('2 файла · 2,4 МБ');
    const view = await render(<IncomingShareGate />);
    expect(await view.findByText('2 файла · 2,4 МБ')).toBeTruthy();
    expect(view.getByText('IMG_0001.jpg')).toBeTruthy();
    expect(view.getByText('Отправить в чат')).toBeTruthy();
    expect(view.getByText('Создать письмо')).toBeTruthy();
    expect(view.getByText('Создать задачу')).toBeTruthy();
  });

  it('copies the files only after a chat is chosen, queues them for that chat and opens it', async () => {
    const copied = [realCopiedFile('retry.jpg', 'image/jpeg'), realCopiedFile('retry.pdf', 'application/pdf')];
    jest.mocked(copyIncomingShareFiles).mockResolvedValue(copied);
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Отправить в чат'));
    expect(copyIncomingShareFiles).not.toHaveBeenCalled();

    await fireEvent.press(await view.findByTestId('share-chat-c2'));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/chat/[conversationId]',
      params: { conversationId: 'c2', shareId: fileShare.id },
    }));
    expect(queueIncomingShare).toHaveBeenCalledWith(fileShare, 'chat', { copiedFiles: copied, conversationId: 'c2' });
  });

  it.each(['chat', 'task'])('explains a partial import instead of losing files in a %s draft', async target => {
    jest.mocked(copyIncomingShareFiles).mockResolvedValue([realCopiedFile('partial.jpg', 'image/jpeg')]);
    const view = await render(<IncomingShareGate />);
    if (target === 'chat') {
      await fireEvent.press(await view.findByText('Отправить в чат'));
      await fireEvent.press(await view.findByTestId('share-chat-c2'));
    } else {
      await fireEvent.press(await view.findByText('Создать задачу'));
    }
    expect(queueIncomingShare).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(openPortalPath).not.toHaveBeenCalled();
    expect(view.getByText(/Не все файлы доступны/)).toBeTruthy();
  });

  it('lets the user retry a failed task navigation without leaving a queued share or copying twice', async () => {
    jest.mocked(copyIncomingShareFiles).mockResolvedValue([
      realCopiedFile('retry-task.jpg', 'image/jpeg'), realCopiedFile('retry-task.pdf', 'application/pdf'),
    ]);
    jest.mocked(openPortalPath).mockImplementationOnce(() => { throw new Error('navigation unavailable'); });
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Создать задачу'));
    expect(queueIncomingShare).not.toHaveBeenCalled();
    expect(view.getByText(/Не удалось открыть/)).toBeTruthy();
    await fireEvent.press(view.getByText('Создать задачу'));
    expect(queueIncomingShare).toHaveBeenCalledTimes(1);
    expect(copyIncomingShareFiles).toHaveBeenCalledTimes(1);
  });

  it('stages a durable draft for mail and opens the editor instead of the volatile queue', async () => {
    const copied = [realCopiedFile('a.jpg', 'image/jpeg'), realCopiedFile('b.pdf', 'application/pdf')];
    jest.mocked(copyIncomingShareFiles).mockResolvedValue(copied);
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Создать письмо'));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/mail/compose',
      params: { mode: 'new', mailboxId: 'box-1', shareId: 'share-1' },
    }));
    expect(queueIncomingShare).not.toHaveBeenCalled();
    expect(openPortalPath).not.toHaveBeenCalled();
    expect(discardIncomingShare).toHaveBeenCalledWith(fileShare);
    const session = createMailComposeDraftSession({ userId: 7, mailboxId: 'box-1', sourceId: 'share:share-1', mode: 'new' });
    const draft = await session.read();
    expect(draft?.subject).toBe(fileShare.subject);
    expect(draft?.body).toBe(fileShare.text);
    expect(draft?.files.map((file) => file.name)).toEqual(['a.jpg', 'b.pdf']);
  });

  it('prepares the files once when navigation fails synchronously and the user retries', async () => {
    const copied = [realCopiedFile('retry-nav-a.jpg', 'image/jpeg'), realCopiedFile('retry-nav-b.pdf', 'application/pdf')];
    jest.mocked(copyIncomingShareFiles).mockResolvedValue(copied);
    jest.mocked(router.push)
      .mockImplementationOnce(() => { throw new Error('nav-not-ready'); })
      .mockImplementation(() => undefined);
    const view = await render(<IncomingShareGate />);
    const button = await view.findByText('Создать письмо');
    await fireEvent.press(button);
    expect(await view.findByText(/Не удалось/)).toBeTruthy();
    expect(discardIncomingShare).not.toHaveBeenCalled();

    await fireEvent.press(await view.findByText('Создать письмо'));
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(2));
    expect(copyIncomingShareFiles).toHaveBeenCalledTimes(1);
  });

  it('keeps a staged share when push returns on the wrong draft and retries without another copy', async () => {
    jest.useFakeTimers();
    try {
      mockRoute = { path: '/mail/compose', shareId: 'older-share', mailboxId: 'box-1' };
      jest.mocked(router.push).mockImplementationOnce(() => undefined);
      jest.mocked(copyIncomingShareFiles).mockResolvedValue([
        realCopiedFile('retry.jpg', 'image/jpeg'), realCopiedFile('retry.pdf', 'application/pdf'),
      ]);
      const view = await render(<IncomingShareGate />);
      await fireEvent.press(await view.findByText('Создать письмо'));
      expect(await view.findByText('Открываем письмо…')).toBeTruthy();
      await act(async () => { jest.advanceTimersByTime(6000); });
      expect(view.getByText(/Редактор не открылся/)).toBeTruthy();
      expect(discardIncomingShare).not.toHaveBeenCalled();

      await fireEvent.press(view.getByText('Создать письмо'));
      await waitFor(() => expect(discardIncomingShare).toHaveBeenCalledWith(fileShare));
      expect(router.push).toHaveBeenCalledTimes(2);
      expect(copyIncomingShareFiles).toHaveBeenCalledTimes(1);
      expect(listMailboxes).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the selector visible and explains when an attachment breaks the mail limits', async () => {
    jest.mocked(copyIncomingShareFiles).mockResolvedValue([
      { uri: 'file:///cache/huge.jpg', name: 'huge.jpg', mimeType: 'image/jpeg', size: 20 * 1024 * 1024, source: 'gallery' as const },
    ]);
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Создать письмо'));
    expect(await view.findByText(/15 МБ/)).toBeTruthy();
    expect(view.getByText('Создать письмо')).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
    expect(queueIncomingShare).not.toHaveBeenCalled();
  });

  it('keeps the dialog and explains when no file could be prepared', async () => {
    jest.mocked(copyIncomingShareFiles).mockResolvedValue([]);
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Создать задачу'));
    expect(await view.findByText(/Не удалось подготовить файлы/)).toBeTruthy();
    expect(queueIncomingShare).not.toHaveBeenCalled();
    expect(openPortalPath).not.toHaveBeenCalled();
  });

  it('does not queue or navigate when the share was cleared while files were copying', async () => {
    const copy = deferred<Array<{ uri: string; name: string; mimeType: string; size: number; source: 'gallery' }>>();
    jest.mocked(copyIncomingShareFiles).mockImplementationOnce(() => copy.promise);
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Создать письмо'));

    await act(async () => { await clearIncomingShare(); });
    await act(async () => {
      copy.resolve([{ uri: 'file:///cache/a.jpg', name: 'a.jpg', mimeType: 'image/jpeg', size: 10, source: 'gallery' }]);
    });

    expect(queueIncomingShare).not.toHaveBeenCalled();
    expect(openPortalPath).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(discardIncomingShare).toHaveBeenCalledWith(fileShare);
  });

  it('never shows a share that user A left pending to user B', async () => {
    const gate = deferred<typeof fileShare>();
    jest.mocked(getPendingIncomingTextShare)
      .mockImplementationOnce(() => gate.promise)
      .mockResolvedValue(null);
    const view = await render(<IncomingShareGate />);
    await act(async () => undefined);

    await act(async () => {
      mockUserId = 9;
      view.rerender(<IncomingShareGate />);
    });
    await act(async () => { gate.resolve(fileShare); });

    expect(discardIncomingShare).toHaveBeenCalledWith(fileShare);
    expect(view.queryByText('Поделиться в HUB-IT')).toBeNull();
    expect(view.queryByTestId('incoming-share-files')).toBeNull();
  });

  it('keeps the replacement share usable when it arrives while files are copying', async () => {
    const secondShare = { ...fileShare, id: 'share-2' };
    const copy = deferred<Array<{ uri: string; name: string; mimeType: string; size: number; source: 'document' }>>();
    jest.mocked(copyIncomingShareFiles)
      .mockImplementationOnce(() => copy.promise)
      .mockResolvedValue([realCopiedFile('second-a.jpg', 'image/jpeg'), realCopiedFile('second-b.pdf', 'application/pdf')]);
    let notify: () => void = () => undefined;
    jest.mocked(subscribeIncomingTextShare).mockImplementation((callback) => {
      notify = callback as () => void;
      return () => undefined;
    });
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Создать письмо'));

    jest.mocked(getPendingIncomingTextShare).mockResolvedValue(secondShare);
    await act(async () => { notify(); });
    // The incoming share replaces the outgoing one immediately: the dialog
    // stays enabled instead of hanging on the stale delivery.
    expect(view.getByText('Создать письмо')).toBeTruthy();
    expect(discardIncomingShare).toHaveBeenCalledWith(fileShare);

    await act(async () => {
      copy.resolve([realCopiedFile('stale-a.jpg', 'image/jpeg'), realCopiedFile('stale-b.pdf', 'application/pdf')]);
    });
    expect(router.push).not.toHaveBeenCalled();

    await fireEvent.press(await view.findByText('Создать письмо'));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/mail/compose',
      params: { mode: 'new', mailboxId: 'box-1', shareId: 'share-2' },
    }));
    await waitFor(() => expect(discardIncomingShare).toHaveBeenCalledWith(secondShare));
    expect(jest.mocked(router.push).mock.calls.filter((args) => {
      const value = args[0] as { pathname?: string };
      return value?.pathname === '/(shell)/mail/compose';
    })).toHaveLength(1);
    await act(async () => undefined);
  });

  it('explains when only part of the files could be prepared and does not navigate', async () => {
    jest.mocked(copyIncomingShareFiles).mockResolvedValue([realCopiedFile('partial-only.jpg', 'image/jpeg')]);
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Создать письмо'));
    expect(await view.findByText(/Не все файлы доступны/)).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
    expect(discardIncomingShare).not.toHaveBeenCalled();
  });

  it('discards the share when the user cancels', async () => {
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Отменить'));
    expect(discardIncomingShare).toHaveBeenCalledWith(fileShare);
    await act(async () => undefined);
    expect(view.queryByText('Отправить в чат')).toBeNull();
  });

  it('navigates to the mail editor exactly once for a double tap', async () => {
    jest.mocked(copyIncomingShareFiles).mockResolvedValue([
      realCopiedFile('double-a.jpg', 'image/jpeg'),
      realCopiedFile('double-b.pdf', 'application/pdf'),
    ]);
    const view = await render(<IncomingShareGate />);
    const button = await view.findByText('Создать письмо');
    await fireEvent.press(button);
    await fireEvent.press(button);
    await waitFor(() => expect(discardIncomingShare).toHaveBeenCalledWith(fileShare));
    expect(jest.mocked(router.push).mock.calls.filter((args) => {
      const value = args[0] as { pathname?: string };
      return value?.pathname === '/(shell)/mail/compose';
    })).toHaveLength(1);
  });

  it('explains an overflow share and hides every destination instead of copying files', async () => {
    jest.mocked(getPendingIncomingTextShare).mockResolvedValue({
      id: 'share-overflow', text: '', subject: '', mimeType: 'text/plain', receivedAt: 1_787_400_000_000, tooManyFiles: true,
    });
    const view = await render(<IncomingShareGate />);
    expect(await view.findByText('Выберите не более 50 файлов и повторите отправку.')).toBeTruthy();
    expect(view.queryByText('Отправить в чат')).toBeNull();
    expect(view.queryByText('Создать письмо')).toBeNull();
    expect(view.queryByText('Создать задачу')).toBeNull();
    expect(view.queryByText(/Нет доступных разделов/)).toBeNull();
    expect(copyIncomingShareFiles).not.toHaveBeenCalled();
    await fireEvent.press(view.getByText('Отменить'));
    expect(discardIncomingShare).toHaveBeenCalledWith(expect.objectContaining({ id: 'share-overflow' }));
  });

  it('does not duplicate oversized share batches in the app cache', async () => {
    const files = fileShare.files.map(file => ({ ...file, size: 600 * 1024 * 1024 }));
    jest.mocked(getPendingIncomingTextShare).mockResolvedValue({ ...fileShare, files });
    const view = await render(<IncomingShareGate />);
    expect(await view.findByText('Поделиться в HUB-IT')).toBeTruthy();
    expect(view.queryByText('Отправить в чат')).toBeNull();
    expect(view.getByText(/Общий размер файлов превышает 1 ГБ/)).toBeTruthy();
    expect(copyIncomingShareFiles).not.toHaveBeenCalled();
    await fireEvent.press(view.getByText('Отменить'));
    expect(discardIncomingShare).toHaveBeenCalledWith(expect.objectContaining({ id: fileShare.id }));
  });

  it('rejects a batch over a smaller server-configured limit before copying or drafting', async () => {
    const { loadMailAttachmentLimits } = jest.requireMock('../mail/mailAttachmentLimits') as { loadMailAttachmentLimits: jest.Mock };
    loadMailAttachmentLimits.mockResolvedValueOnce({
      max_files: 1,
      max_file_bytes: 15 * 1024 * 1024,
      max_total_bytes: 25 * 1024 * 1024,
    });
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Создать письмо'));
    expect(await view.findByText(/только один файл/)).toBeTruthy();
    expect(copyIncomingShareFiles).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    const session = createMailComposeDraftSession({ userId: 7, mailboxId: 'box-1', sourceId: 'share:share-1', mode: 'new' });
    expect(await session.read()).toBeNull();
  });

  it('stages a mail draft with more than 10 files under the raised limit', async () => {
    const many = Array.from({ length: 11 }, (_, index) => ({
      name: `photo-${index}.jpg`, mimeType: 'image/jpeg', size: 1000,
    }));
    jest.mocked(getPendingIncomingTextShare).mockResolvedValue({ ...fileShare, files: many });
    jest.mocked(copyIncomingShareFiles).mockResolvedValue(
      many.map((file) => realCopiedFile(file.name, file.mimeType, `data-${file.name}`)),
    );
    const view = await render(<IncomingShareGate />);
    await fireEvent.press(await view.findByText('Создать письмо'));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith({
      pathname: '/(shell)/mail/compose',
      params: { mode: 'new', mailboxId: 'box-1', shareId: 'share-1' },
    }));
    const session = createMailComposeDraftSession({ userId: 7, mailboxId: 'box-1', sourceId: 'share:share-1', mode: 'new' });
    const draft = await session.read();
    expect(draft?.files).toHaveLength(11);
  });
});

describe('share target list', () => {
  it('lists regular, non-archived chats that match the search, pinned and newest first', () => {
    const items = [
      conversation('old', 'Иванов Старый', { last_message_at: '2026-10-01T10:00:00Z' }),
      conversation('new', 'Иванов Новый', { last_message_at: '2026-10-06T10:00:00Z' }),
      conversation('pin', 'Петров', { is_pinned: true, last_message_at: '2026-09-01T10:00:00Z' }),
      conversation('arch', 'Иванов Архив', { is_archived: true }),
      conversation('ai', 'Иванов ИИ', { kind: 'ai' }),
    ] as never;
    expect(filterShareTargets(items, '').map((item) => item.id)).toEqual(['pin', 'new', 'old']);
    expect(filterShareTargets(items, 'иванов').map((item) => item.id)).toEqual(['new', 'old']);
  });
});
