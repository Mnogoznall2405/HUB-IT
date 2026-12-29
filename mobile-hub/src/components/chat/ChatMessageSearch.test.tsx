import { fireEvent, render } from '@testing-library/react-native';
import apiClient from '../../api/client';
import { useThreadSearch } from '../../screens/chat/useThreadSearch';
import { ChatMessageSearch } from './ChatMessageSearch';

jest.mock('../../api/client', () => ({ __esModule: true, default: { get: jest.fn() } }));

const message = {
  id: 'm', conversation_id: 'thread', sender_user_id: 7, body_text: 'Смотрите',
  attachments: [{ id: 'a', file_name: 'a.pdf' }, { id: 'b', file_name: 'Смета.xlsx' }],
};

function Search({ offline, onSelect }: { offline: boolean; onSelect: jest.Mock }) {
  const search = useThreadSearch({
    conversationId: 'thread', userId: 7, offlineMode: offline, mountedRef: { current: true }, messages: [],
    accumulatedMessagesRef: { current: [message, { ...message, id: 'removed', is_deleted: true }] },
  });
  return <ChatMessageSearch
    query={search.searchQuery} onChangeQuery={search.setSearchQuery}
    onSubmit={() => void search.runSearch()} onClose={search.closeSearch}
    day={search.searchDay} onDay={search.runSearch} onClearDay={search.clearDay}
    results={search.searchResults} loading={search.searching} searched={search.searchCompleted}
    focused={false} onSelect={onSelect}
  />;
}

it.each([false, true])('shows and opens a second attachment filename match even with a caption (offline=%s)', async offline => {
  const get = jest.mocked(apiClient.get);
  get.mockReset();
  if (!offline) get.mockResolvedValueOnce({ data: { items: [message], has_more: false } });
  const select = jest.fn();
  const view = await render(<Search offline={offline} onSelect={select} />);
  await fireEvent.changeText(view.getByLabelText('Поиск сообщений в диалоге'), ' смета ');
  await fireEvent.press(view.getByLabelText('Найти сообщения'));
  expect(view.getByText('Смета.xlsx')).toBeTruthy();
  await fireEvent.press(view.getByLabelText('Перейти к сообщению: Смета.xlsx'));
  expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: 'm', body_text: 'Смотрите' }), 0);
  expect(get).toHaveBeenCalledTimes(offline ? 0 : 1);
});
