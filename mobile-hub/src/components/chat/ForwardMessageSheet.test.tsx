import { fireEvent, render } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import type { ChatMessage, ChatConversationSummary } from '../../api/types';
import { ForwardMessageSheet } from './ForwardMessageSheet';

const message = { id: 'synthetic', body_text: 'Текст' } as ChatMessage;
const conversations = [{ id: 'one', title: 'Анна' }, { id: 'two', title: 'Борис' }] as ChatConversationSummary[];

it('reuses names while narrowing a forward search and ignores the hidden list while typing', async () => {
  let names = 0;
  let ids = 0;
  const others = Array.from({ length: 500 }, (_, index) => ({
    get id() { ids++; return String(index); },
    get title() { names++; return 'Отдел ' + index; },
  }));
  const props = { conversations: [...conversations, ...others] as ChatConversationSummary[],
    busy: false, onClose: jest.fn(), onForward: jest.fn() };
  const view = await render(<ForwardMessageSheet {...props} message={message} />);
  names = 0;
  for (const query of ['а', 'ан', 'анн', 'анна']) {
    await fireEvent.changeText(view.getByLabelText('Поиск диалога для пересылки'), query);
  }
  await fireEvent.press(view.getByLabelText('Переслать в Анна'));
  expect(view.getByLabelText('Переслать → Анна')).toBeTruthy();
  const searchReads = names;
  const updated = [{ ...conversations[0], title: 'Ирина' }, { ...conversations[1], title: 'Анна Иванова' }];
  await view.rerender(<ForwardMessageSheet {...props} message={message} conversations={updated} />);
  expect(view.queryByLabelText('Переслать → Анна')).toBeNull();
  expect(view.getByLabelText('Переслать в Анна Иванова')).toBeTruthy();
  await view.rerender(<ForwardMessageSheet {...props} message={null} />);
  ids = 0;
  for (let i = 0; i < 10; i++) {
    await view.rerender(<ForwardMessageSheet {...props} message={null} onClose={jest.fn()} />);
  }
  expect(view.queryByLabelText('Переслать → Анна')).toBeNull();
  expect(searchReads).toBeLessThanOrEqual(others.length);
  expect(ids).toBe(0);
});

it('clears the previous search after closing, without clearing a visible retry', async () => {
  const props = { message, conversations, busy: false, onClose: jest.fn(), onForward: jest.fn() };
  const view = await render(<ForwardMessageSheet {...props} />);
  await fireEvent.changeText(view.getByLabelText('Поиск диалога для пересылки'), 'Анна');
  expect(view.queryByLabelText('Переслать в Борис')).toBeNull();
  await view.rerender(<ForwardMessageSheet {...props} error="Повторите" />);
  expect(view.getByLabelText('Поиск диалога для пересылки').props.value).toBe('Анна');
  await view.rerender(<ForwardMessageSheet {...props} message={null} />);
  await view.rerender(<ForwardMessageSheet {...props} />);
  expect(view.getByLabelText('Переслать в Борис')).toBeTruthy();
  expect(view.getByLabelText('Поиск диалога для пересылки').props.value).toBe('');
});

it('uses current bottom and landscape cutout insets', async () => {
  const wrap = (bottom: number, left: number) => <SafeAreaInsetsContext.Provider value={{ bottom, left, right: 0, top: 0 }}>
    <ForwardMessageSheet message={message} count={2} conversations={conversations} busy={false} onClose={jest.fn()} onForward={jest.fn()} />
  </SafeAreaInsetsContext.Provider>;
  const view = await render(wrap(34, 0));
  expect(view.getByText('Переслать 2 сообщения')).toBeTruthy();
  expect(StyleSheet.flatten(view.getByTestId('chat-forward-sheet').props.style).paddingBottom).toBe(34);
  await view.rerender(wrap(0, 44));
  expect(StyleSheet.flatten(view.getByTestId('chat-forward-sheet').props.style)).toMatchObject({ paddingBottom: 20, paddingLeft: 56 });
});

it('invalidates a previous recipient on search and requires an explicit send to the new one', async () => {
  const onForward = jest.fn();
  const view = await render(<ForwardMessageSheet message={message} conversations={conversations} busy={false} onClose={jest.fn()} onForward={onForward} />);
  await fireEvent.press(view.getByLabelText('Переслать в Анна'));
  expect(view.getByLabelText('Переслать → Анна')).toBeTruthy();
  await fireEvent.changeText(view.getByLabelText('Поиск диалога для пересылки'), 'Борис');
  expect(view.queryByLabelText('Переслать → Анна')).toBeNull();
  await fireEvent.press(view.getByLabelText('Переслать в Борис'));
  expect(onForward).not.toHaveBeenCalled();
  await fireEvent.press(view.getByLabelText('Переслать → Борис'));
  expect(onForward).toHaveBeenCalledTimes(1);
  expect(onForward).toHaveBeenCalledWith(conversations[1]);
});
