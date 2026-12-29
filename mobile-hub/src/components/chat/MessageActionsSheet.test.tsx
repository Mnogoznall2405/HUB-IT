import { fireEvent, render } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import type { ChatMessage } from '../../api/types';
import { MessageActionsSheet } from './MessageActionsSheet';

const message: ChatMessage = {
  id: 'message-1',
  conversation_id: 'conversation-1',
  sender_user_id: 2,
  body_text: 'Проверь документ',
};

function renderActions(overrides: Partial<React.ComponentProps<typeof MessageActionsSheet>> = {}) {
  return render(
    <MessageActionsSheet
      message={message}
      isOwn={false}
      onClose={jest.fn()}
      onReply={jest.fn()}
      onEdit={jest.fn()}
      onDelete={jest.fn()}
      onForward={jest.fn()}
      onReaction={jest.fn()}
      {...overrides}
    />,
  );
}

it('replies with the selected fragment and keeps forwarding available in the menu', async () => {
  const onReply = jest.fn();
  const onClose = jest.fn();
  const view = await renderActions({ onReply, onClose });
  expect(view.getByLabelText('Переслать')).toBeTruthy();
  await fireEvent.press(view.getByLabelText('Цитировать фрагмент'));
  const field = view.getByLabelText('Текст для цитирования');
  await fireEvent(field, 'selectionChange', { nativeEvent: { selection: { start: 8, end: 16 } } });
  await fireEvent.press(view.getByLabelText('Ответить с цитатой'));
  expect(onReply).toHaveBeenCalledWith(message, 'документ');
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('rejects empty and oversized quotes and lets the user cancel without replying', async () => {
  const onReply = jest.fn();
  const view = await renderActions({ onReply, message: { ...message, body_text: 'а'.repeat(501) } });
  await fireEvent.press(view.getByLabelText('Цитировать фрагмент'));
  const submit = () => view.getByLabelText('Ответить с цитатой');
  expect(submit()).toBeDisabled();
  await fireEvent(view.getByLabelText('Текст для цитирования'), 'selectionChange', {
    nativeEvent: { selection: { start: 0, end: 501 } },
  });
  expect(view.getByText('Выберите не более 500 символов')).toBeTruthy();
  expect(submit()).toBeDisabled();
  await fireEvent.press(view.getByLabelText('Отмена'));
  expect(view.getByLabelText('Переслать')).toBeTruthy();
  expect(onReply).not.toHaveBeenCalled();
});

describe('MessageActionsSheet reactions', () => {
  it('expands from common reactions to the same 16 reactions as web Chat', async () => {
    const view = await renderActions();

    expect(view.getAllByLabelText(/^Добавить реакцию /)).toHaveLength(5);
    const expand = view.getByLabelText('Ещё реакции');
    expect(StyleSheet.flatten(expand.props.style)).toMatchObject({
      minWidth: 44,
      minHeight: 44,
    });

    await fireEvent.press(expand);

    expect(view.getAllByLabelText(/^Добавить реакцию /)).toHaveLength(16);
    expect(view.getByLabelText('Свернуть реакции').props.accessibilityState).toEqual({
      expanded: true,
    });
  });

  it('sends an expanded reaction and closes the menu', async () => {
    const onReaction = jest.fn();
    const onClose = jest.fn();
    const view = await renderActions({ onReaction, onClose });

    await fireEvent.press(view.getByLabelText('Ещё реакции'));
    await fireEvent.press(view.getByLabelText('Добавить реакцию 🎉'));

    expect(onReaction).toHaveBeenCalledWith(message, '🎉');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('MessageActionsSheet pending delivery actions', () => {
  const failedMessage: ChatMessage = { ...message, local_status: 'failed' };

  it('offers retry and delete for a failed message instead of regular actions', async () => {
    const onRetry = jest.fn();
    const onDiscardPending = jest.fn();
    const onClose = jest.fn();
    const view = await renderActions({
      message: failedMessage, onRetry, onDiscardPending, onClose,
    });

    expect(view.queryByLabelText('Переслать')).toBeNull();
    expect(view.queryByLabelText('Копировать текст')).toBeNull();
    expect(view.queryByText('Для этого сообщения действия недоступны')).toBeNull();

    await fireEvent.press(view.getByLabelText('Повторить'));
    expect(onRetry).toHaveBeenCalledWith(failedMessage);
    expect(onClose).toHaveBeenCalledTimes(1);

    await fireEvent.press(view.getByLabelText('Удалить'));
    expect(onDiscardPending).toHaveBeenCalledWith(failedMessage);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('offers queue removal for a message still waiting for connection', async () => {
    const onDiscardPending = jest.fn();
    const queuedMessage: ChatMessage = { ...message, local_status: 'failed' };
    const view = await renderActions({ message: queuedMessage, onDiscardPending });

    expect(view.queryByLabelText('Повторить')).toBeNull();
    await fireEvent.press(view.getByLabelText('Убрать из очереди'));
    expect(onDiscardPending).toHaveBeenCalledWith(queuedMessage);
  });

  it('does not offer discard for a message still sending', async () => {
    const onDiscardPending = jest.fn();
    const view = await renderActions({
      message: { ...message, local_status: 'sending' },
      onDiscardPending,
    });
    expect(view.queryByLabelText('Убрать из очереди')).toBeNull();
    expect(view.queryByLabelText('Удалить')).toBeNull();
  });
});

it('keeps the original bubble visible and anchors actions above it when expanding reactions', async () => {
  const view = await renderActions({ isOwn: true, anchor: { x: 208, y: 545, width: 140, height: 60 } });
  await fireEvent(view.getByTestId('chat-message-actions-viewport'), 'layout', {
    nativeEvent: { layout: { width: 360, height: 700 } },
  });
  const position = () => StyleSheet.flatten(view.getByTestId('chat-message-actions-card').props.style);
  const mask = () => StyleSheet.flatten(view.getByTestId('chat-message-spotlight').props.style);
  expect(mask()).toMatchObject({ width: 140, height: 60 });
  expect(position().bottom).toBe(700 - 545 + 8);
  expect(position().left + position().width).toBe(348);
  expect(view.queryByText(message.body_text!)).toBeNull();
  await fireEvent.press(view.getByLabelText('Ещё реакции'));
  expect(position().bottom).toBe(700 - 545 + 8);
  expect(mask().height).toBe(60);
});

it('positions at the tap instead of exposing a neighbouring row when measurement disagrees', async () => {
  const view = await renderActions({ anchor: { x: 20, y: 510, width: 180, height: 54, tapX: 70, tapY: 160 } });
  await fireEvent(view.getByTestId('chat-message-actions-viewport'), 'layout', {
    nativeEvent: { layout: { width: 360, height: 700 } },
  });
  const card = StyleSheet.flatten(view.getByTestId('chat-message-actions-card').props.style);
  expect(card.top).toBeGreaterThan(160);
  expect(card.top).toBeLessThan(210);
  expect(view.queryByTestId('chat-message-spotlight')).toBeNull();
  expect(view.getByText(message.body_text!)).toBeTruthy();
});

it('keeps the tapped message outside the action hit area even with the keyboard open', async () => {
  const view = await renderActions({ anchor: { x: 24, y: 100, width: 140, height: 70, tapY: 130 } });
  await fireEvent(view.getByTestId('chat-message-actions-viewport'), 'layout', {
    nativeEvent: { layout: { width: 360, height: 270 } },
  });
  const style = StyleSheet.flatten(view.getByTestId('chat-message-actions-card').props.style);
  expect(style.bottom).toBeGreaterThanOrEqual(270 - 100);
  expect(style.bottom + style.maxHeight).toBeLessThanOrEqual(270 - 12);
});

it('uses the tapped line when a very long message fills the viewport', async () => {
  const view = await renderActions({ anchor: { x: 24, y: -280, width: 300, height: 1400, tapY: 180 } });
  await fireEvent(view.getByTestId('chat-message-actions-viewport'), 'layout', {
    nativeEvent: { layout: { width: 360, height: 700 } },
  });
  const style = StyleSheet.flatten(view.getByTestId('chat-message-actions-card').props.style);
  expect(style.top).toBeGreaterThan(180);
  expect(style.top + style.maxHeight).toBeLessThanOrEqual(688);
});

it('keeps all actions in a scrollable menu inside a keyboard-sized viewport', async () => {
  const view = await renderActions({ anchor: { x: 200, y: 650, width: 100, height: 70 } });
  await fireEvent(view.getByTestId('chat-message-actions-viewport'), 'layout', { nativeEvent: { layout: { width: 320, height: 260 } } });
  const style = StyleSheet.flatten(view.getByTestId('chat-message-actions-card').props.style);
  expect(style.maxHeight).toBeLessThanOrEqual(236);
  expect(style.top).toBeGreaterThanOrEqual(12);
  expect(style.top + style.maxHeight).toBeLessThanOrEqual(260);
});
