import { act, fireEvent, render } from '@testing-library/react-native';
import { Dimensions } from 'react-native';
import type { ChatConversationSummary } from '../../api/types';
import { ChatConversationRow } from './ChatConversationRow';

it('skips rebuilding visible conversations during keyboard resize and reflows on a narrow window', async () => {
  const original = Dimensions.get('window');
  const normal = { ...original, width: 400, height: 800, fontScale: 1 };
  Dimensions.set({ window: normal });
  let reads = 0;
  try {
    const view = await render(<>{Array.from({ length: 12 }, (_, i) =>
      <ChatConversationRow key={i} item={{
        id: String(i), kind: 'direct', get title() { reads++; return `Диалог ${i}`; },
      }} onPress={jest.fn()} />)}</>);
    expect(view.getByText('Диалог 0').props.numberOfLines).toBe(1);
    reads = 0;
    for (const height of [720, 600, 480, 600, 720, 800]) {
      await act(async () => { Dimensions.set({ window: { ...normal, height } }); });
    }
    const keyboardReads = reads;
    await act(async () => { Dimensions.set({ window: { ...normal, width: 280 } }); });
    expect(view.getByText('Диалог 0').props.numberOfLines).toBe(2);
    expect(keyboardReads).toBe(0);
    await view.unmount();
  } finally {
    await act(async () => { Dimensions.set({ window: original }); });
  }
});

it('opens conversation actions from long press after removing the visible menu button', async () => {
  const onPress = jest.fn();
  const onActions = jest.fn();
  const view = await render(<ChatConversationRow item={{ id: 'c1', kind: 'direct', title: 'Мария' }}
    onPress={onPress} onLongPress={onActions} />);
  expect(view.queryByLabelText('Действия диалога Мария')).toBeNull();

  fireEvent(view.getByLabelText(/^Мария\./), 'longPress');

  expect(onActions).toHaveBeenCalledTimes(1);
  expect(onPress).not.toHaveBeenCalled();
});

it('shows the mention mark only while the conversation still has unread messages', async () => {
  const unreadWithMention = {
    id: 'c2', kind: 'direct', title: 'Команда', unread_count: 3, unread_mention_count: 1,
  } as ChatConversationSummary;
  const view = await render(<ChatConversationRow item={unreadWithMention} onPress={jest.fn()} />);
  expect(view.getByTestId('chat-row-mention')).toBeTruthy();
  expect(view.getByLabelText(/Упоминаний: 1/)).toBeTruthy();

  // A local read clears unread_count before the mention counter catches up.
  await view.rerender(<ChatConversationRow item={{ ...unreadWithMention, unread_count: 0 }} onPress={jest.fn()} />);
  expect(view.queryByTestId('chat-row-mention')).toBeNull();
});


it('uses the direct peer name when the conversation title is empty', async () => {
  const view = await render(<ChatConversationRow
    item={{ id: 'peer-1', kind: 'direct', title: null, direct_peer: { id: 7, username: 'ivanov', full_name: 'Алексей Иванов' } } as ChatConversationSummary}
    onPress={jest.fn()}
  />);
  expect(view.getByText('Алексей Иванов')).toBeTruthy();
  expect(view.getByLabelText(/^Алексей Иванов\./)).toBeTruthy();
});

it('keeps pin, mute and exact unread counts accessible while compacting visible badges', async () => {
  const view = await render(<ChatConversationRow
    item={{
      id: 'task-1', kind: 'task', title: 'Аварийная заявка', is_pinned: true, is_muted: true,
      unread_count: 120, unread_mention_count: 120, last_message_preview: 'Нужна проверка',
    } as ChatConversationSummary}
    onPress={jest.fn()}
  />);
  expect(view.getAllByText('99+').length).toBeGreaterThan(0);
  const row = view.getByLabelText(/Непрочитанных: 120/);
  expect(row.props.accessibilityLabel).toContain('Упоминаний: 120');
  expect(row.props.accessibilityLabel).toContain('Закреплено');
  expect(row.props.accessibilityLabel).toContain('Звук отключён');
});

it('switches preview priority from typing to draft to the message preview and keeps long press separate', async () => {
  const onLongPress = jest.fn();
  const onPress = jest.fn();
  const item = { id: 'preview-1', kind: 'direct', title: 'Мария', last_message_preview: 'Обычное сообщение' } as ChatConversationSummary;
  const view = await render(<ChatConversationRow item={item} onPress={onPress} onLongPress={onLongPress} typingText="печатает…" />);
  expect(view.getByText('печатает…')).toBeTruthy();
  await view.rerender(<ChatConversationRow item={item} onPress={onPress} onLongPress={onLongPress} draftText="Проверю завтра" />);
  expect(view.getByText('Черновик: Проверю завтра')).toBeTruthy();
  await view.rerender(<ChatConversationRow item={item} onPress={onPress} onLongPress={onLongPress} />);
  expect(view.getByText('Обычное сообщение')).toBeTruthy();
  const row = view.getByLabelText(/^Мария\./);
  fireEvent(row, 'longPress');
  expect(onLongPress).toHaveBeenCalledTimes(1);
  expect(onPress).not.toHaveBeenCalled();
});

it('renders an inline kind icon for group and task rows but not for direct rows', async () => {
  const view = await render(<ChatConversationRow
    item={{ id: 'kind-task', kind: 'task', title: 'Заявка на принтер' } as ChatConversationSummary}
    onPress={jest.fn()}
  />);
  expect(view.getByTestId('chat-row-kind-task')).toBeTruthy();
  expect(view.queryByText('Задача')).toBeNull();

  await view.rerender(<ChatConversationRow
    item={{ id: 'kind-group', kind: 'group', title: 'Отдел ИТ' } as ChatConversationSummary}
    onPress={jest.fn()}
  />);
  expect(view.getByTestId('chat-row-kind-group')).toBeTruthy();

  await view.rerender(<ChatConversationRow
    item={{ id: 'kind-direct', kind: 'direct', title: 'Мария' } as ChatConversationSummary}
    onPress={jest.fn()}
  />);
  expect(view.queryByTestId('chat-row-kind-task')).toBeNull();
  expect(view.queryByTestId('chat-row-kind-group')).toBeNull();
});

it('shows the pin only when the conversation has no unread badge', async () => {
  const base = { id: 'pinned', kind: 'direct', title: 'Закреплённый', is_pinned: true } as ChatConversationSummary;
  const view = await render(<ChatConversationRow item={base} onPress={jest.fn()} />);
  expect(view.getByTestId('chat-row-pin')).toBeTruthy();

  await view.rerender(<ChatConversationRow item={{ ...base, unread_count: 2 }} onPress={jest.fn()} />);
  expect(view.queryByTestId('chat-row-pin')).toBeNull();
  expect(view.getByText('2')).toBeTruthy();
});
