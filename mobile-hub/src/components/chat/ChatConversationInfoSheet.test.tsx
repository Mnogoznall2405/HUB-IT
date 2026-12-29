import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { getConversationAttachments } from '../../api/chatApi';
import apiClient from '../../api/client';
import { ChatConversationInfoSheet } from './ChatConversationInfoSheet';

jest.mock('../../api/chatApi', () => ({ getConversationAttachments: jest.fn() }));
jest.mock('../../api/client', () => ({ __esModule: true, default: { get: jest.fn() } }));
jest.mock('./ChatBottomSheet', () => ({
  ChatBottomSheet: ({ children, visible }: { children: React.ReactNode; visible: boolean }) => visible ? children : null,
}));
jest.mock('./ChatAuthenticatedImage', () => ({ ChatAuthenticatedImage: () => null }));
const fetchPage = jest.mocked(getConversationAttachments);
const open = () => render(<ChatConversationInfoSheet visible conversation={{ id: 'test', title: 'Галерея', kind: 'direct' }}
  onClose={jest.fn()} onToggleSetting={jest.fn()} />);

beforeEach(() => {
  fetchPage.mockImplementation(async (_id, options) => {
    const kind = options?.kind || 'image';
    const old = Boolean(options?.beforeAttachmentId);
    const id = old ? 'old' : 'recent';
    return {
      items: [{ id, message_id: id, kind, file_name: old ? 'Архив' : 'Сегодня',
        created_at: old ? '2025-03-15T12:00:00Z' : '2026-03-15T12:00:00Z' }],
      has_more: !old, next_before_attachment_id: old ? null : id,
    };
  });
});

it.each(['_', 'pdf'])('requests one search page at a time even for a broad query %s', async query => {
  const search = jest.mocked(apiClient.get);
  for (let page = 1; page <= 5; page++) {
    search.mockResolvedValueOnce({ data: {
      items: Array.from({ length: 100 }, (_, i) => ({
        id: 'm' + page + '-' + i, conversation_id: 'test',
        attachments: [{ id: 'f' + page + '-' + i, kind: 'file', file_name: 'Смета' + i + '.pdf' }],
      })), has_more: page < 5,
    } });
  }
  const view = await open();
  await fireEvent.press(view.getByLabelText('Галерея Файлы'));
  await view.findByLabelText('Открыть файл Сегодня');
  jest.useFakeTimers();
  try {
    await fireEvent.changeText(view.getByLabelText('Поиск файлов по всей истории'), query);
    await act(async () => { await jest.advanceTimersByTimeAsync(1500); });
    expect(search).toHaveBeenCalledTimes(1);
    if (query === '_') {
      await fireEvent.press(view.getByText('Продолжить поиск файлов'));
      await act(async () => { await jest.advanceTimersByTimeAsync(1500); });
      expect(search).toHaveBeenCalledTimes(2);
      expect(search.mock.calls[1][1]?.params).toMatchObject({ before_message_id: 'm1-99' });
    } else {
      await fireEvent.press(view.getByText(/Дальше/));
      expect(view.getByText('Смета24.pdf')).toBeTruthy();
      expect(search).toHaveBeenCalledTimes(1);
    }
  } finally { jest.useRealTimers(); search.mockReset(); }
});

it('defers group member rows until opening the profile, including when returning to the thread', async () => {
  let namesRead = 0;
  const members = Array.from({ length: 40 }, (_, i) => ({
    member_role: 'member' as const,
    user: { id: i + 1, username: 'contact' + i, get full_name() { namesRead++; return 'Сотрудник ' + i; } },
  }));
  const sheet = (visible: boolean) => <ChatConversationInfoSheet visible={visible}
    conversation={{ id: 'group', kind: 'group', title: 'Отдел', members }}
    onClose={jest.fn()} onToggleSetting={jest.fn()} />;
  const view = await render(sheet(false));
  expect(namesRead).toBe(0);
  await view.rerender(sheet(true));
  expect(view.getByLabelText('Открыть карточку Сотрудник 39')).toBeTruthy();
  namesRead = 0;
  await view.rerender(sheet(false));
  expect(namesRead).toBe(0);
});

it('searches past the first file page and reuses the downloaded index', async () => {
  const search = jest.mocked(apiClient.get);
  search.mockResolvedValueOnce({ data: {
    items: [{ id: 'm1', conversation_id: 'test', attachments: [{ id: 'a', kind: 'file', file_name: 'Другое' }] }], has_more: true,
  } }).mockResolvedValueOnce({ data: {
    items: [{ id: 'm2', conversation_id: 'test', attachments: [{ id: 'b', kind: 'file', file_name: 'Архив' }] }], has_more: false,
  } });
  const view = await open();
  await fireEvent.press(view.getByLabelText('Галерея Файлы'));
  await view.findByLabelText('Открыть файл Сегодня');
  await fireEvent.changeText(view.getByLabelText('Поиск файлов по всей истории'), 'АРХ');
  await fireEvent.changeText(view.getByLabelText('Поиск файлов по всей истории'), 'АРХИВ');
  await fireEvent.press(await view.findByText('Продолжить поиск файлов'));
  expect(await view.findByLabelText('Открыть файл Архив')).toBeTruthy();
  expect(view.queryByLabelText('Открыть файл Сегодня')).toBeNull();
  expect(search).toHaveBeenCalledTimes(2);
  expect(search.mock.calls[1][1]?.params).toMatchObject({ q: 'архив', before_message_id: 'm1', kind: 'file' });
  const calls = fetchPage.mock.calls.length;
  await fireEvent.press(view.getByLabelText('Очистить поиск файлов'));
  expect(view.getByLabelText('Открыть файл Сегодня')).toBeTruthy();
  expect(fetchPage.mock.calls.length).toBe(calls);
});

it.each(['Фото', 'Видео'])('filters %s by month and day and resets to all dates', async tab => {
  const view = await open();
  await fireEvent.press(view.getByLabelText('Галерея ' + tab));
  await view.findByLabelText(/Открыть (фото|видео) Сегодня/);
  await fireEvent.press(view.getByLabelText('Открыть календарь медиа'));
  await fireEvent.press(await view.findByLabelText('март 2025'));
  await fireEvent.press(view.getByLabelText('15 марта 2025 г., 1'));
  expect(view.getByLabelText(/Открыть (фото|видео) Архив/)).toBeTruthy();
  expect(view.queryByLabelText(/Открыть (фото|видео) Сегодня/)).toBeNull();
  await fireEvent.press(view.getByLabelText('Сбросить дату'));
  expect(view.getByLabelText(/Открыть (фото|видео) Сегодня/)).toBeTruthy();
});

it('does not fetch an entire archive just for opening the calendar', async () => {
  let pages = 0;
  fetchPage.mockImplementation(async () => {
    const id = 'page-' + ++pages;
    return {
      items: [{ id, message_id: id, kind: 'image', file_name: id, created_at: '2025-03-15T12:00:00Z' }],
      has_more: pages < 5, next_before_attachment_id: pages < 5 ? id : null,
    };
  });
  const view = await open();
  await view.findByLabelText('Открыть календарь медиа');
  jest.useFakeTimers();
  try {
    await fireEvent.press(view.getByLabelText('Открыть календарь медиа'));
    for (let i = 0; i < 6; i++) await act(async () => { await jest.advanceTimersByTimeAsync(150); });
    expect(pages).toBe(2);
    await fireEvent.press(view.getByLabelText('Загрузить предыдущие даты'));
    expect(pages).toBe(3);
    expect(view.getByLabelText('15 марта 2025 г., 3')).toBeTruthy();
  } finally { jest.useRealTimers(); }
});

it('keeps loading the selected day when the next photo belongs to the same date', async () => {
  fetchPage.mockResolvedValueOnce({
    items: [{ id: 'one', message_id: 'm', kind: 'image', file_name: 'Первое', created_at: '2025-03-15T12:00:00Z' }],
    has_more: true, next_before_attachment_id: 'one',
  }).mockResolvedValueOnce({
    items: [{ id: 'two', message_id: 'm2', kind: 'image', file_name: 'Второе', created_at: '2025-03-15T11:00:00Z' }],
    has_more: true, next_before_attachment_id: 'two',
  });
  const view = await open();
  await fireEvent.press(await view.findByLabelText('Открыть календарь медиа'));
  await fireEvent.press(await view.findByLabelText('15 марта 2025 г., 2'));
  expect(await view.findByLabelText('Открыть фото Архив')).toBeTruthy();
  expect(view.getByLabelText('Открыть фото Второе')).toBeTruthy();
  expect(view.getByLabelText('Открыть фото Первое')).toBeTruthy();
});

it('stops when the server repeats its page cursor and keeps the loaded rows', async () => {
  const repeating = { items: [{ id: 'one', message_id: 'm', kind: 'file' as const, file_name: 'Отчёт' }],
    has_more: true, next_before_attachment_id: 'one' };
  fetchPage.mockResolvedValue(repeating);
  const view = await open();
  await fireEvent.press(view.getByLabelText('Галерея Файлы'));
  await fireEvent.press(view.getByLabelText('Загрузить ещё файлы'));
  await waitFor(() => expect(view.getByText('Повторить загрузку')).toBeTruthy());
  expect(view.getAllByLabelText('Открыть файл Отчёт')).toHaveLength(1);
});
