import { fireEvent, render } from '@testing-library/react-native';
import { getFluentTokens } from '../../theme/fluentTokens';
import { NativeMailMessageCard } from './NativeMailMessageCard';

it('reveals the full sender address in reader details', async () => {
  const view = await render(<NativeMailMessageCard reader tokens={getFluentTokens('dark')} message={{ id: 'details', sender_display: 'Отправитель', sender_email: 'sender@example.invalid', body_text: 'Текст', to: ['recipient@example.invalid'] }} />);
  expect(view.queryByText('sender@example.invalid')).toBeNull();
  await fireEvent.press(view.getByTestId('native-mail-recipient-details'));
  expect(view.getByText('sender@example.invalid')).toBeTruthy();
  expect(view.getByText('recipient@example.invalid')).toBeTruthy();
  await fireEvent.press(view.getByTestId('native-mail-recipient-details'));
  expect(view.queryByText('sender@example.invalid')).toBeNull();
});

it('keeps external image permission for the current message only', async () => {
  const message = {
    id: 'synthetic-message', mailbox_id: 'box-a', subject: 'Проверка',
    body_html: '<p>Письмо</p><img src="https://example.invalid/synthetic.png">',
    attachments: [],
  };
  const tokens = getFluentTokens('light');
  const view = await render(<NativeMailMessageCard reader message={message} tokens={tokens} />);
  await fireEvent.press(view.getByTestId('native-mail-toggle-external-images'));
  const web = view.getByTestId('native-mail-html-body');
  const toggle = view.getByTestId('native-mail-recipient-details');
  await fireEvent.press(toggle);
  await fireEvent.press(toggle);
  expect(view.getByTestId('native-mail-html-body')).toBe(web);
  expect(view.getByText('Внешние изображения разрешены для этого письма.')).toBeTruthy();
  await view.rerender(<NativeMailMessageCard reader message={{ ...message, subject: 'Обновлённая тема' }} tokens={tokens} />);
  expect(view.getByText('Внешние изображения разрешены для этого письма.')).toBeTruthy();
  await view.rerender(<NativeMailMessageCard reader message={{ ...message, mailbox_id: 'box-b' }} tokens={tokens} />);
  expect(view.getByText('Внешние изображения скрыты для защиты приватности.')).toBeTruthy();
});


it('resets expanded recipient details when the mailbox changes for the same message id', async () => {
  const tokens = getFluentTokens('light');
  const message = { id: 'same-id', mailbox_id: 'box-a', sender_display: 'Отправитель', sender_email: 'sender@example.invalid', body_text: 'Текст', to: ['recipient@example.invalid'] };
  const view = await render(<NativeMailMessageCard reader tokens={tokens} message={message} />);
  await fireEvent.press(view.getByTestId('native-mail-recipient-details'));
  expect(view.getByText('sender@example.invalid')).toBeTruthy();

  await view.rerender(<NativeMailMessageCard reader tokens={tokens} message={{ ...message, mailbox_id: 'box-b' }} />);

  expect(view.queryByText('sender@example.invalid')).toBeNull();
});

it('locks attachment actions during work and saves only the available subset', async () => {
  const tokens = getFluentTokens('light');
  const available = { id: 'available', name: 'available.pdf', content_type: 'application/pdf', size: 100 };
  const unavailable = { id: 'unavailable', name: 'missing.pdf', content_type: 'application/pdf', size: 100, downloadable: false };
  const message = { id: 'message-files', mailbox_id: 'box-a', body_text: 'Текст', attachments: [available, unavailable] };
  const onOpenAttachment = jest.fn();
  const onShareAttachment = jest.fn();
  const onSaveAllAttachments = jest.fn();
  const view = await render(<NativeMailMessageCard
    tokens={tokens}
    message={message}
    busyAttachment="available"
    onOpenAttachment={onOpenAttachment}
    onShareAttachment={onShareAttachment}
    onSaveAllAttachments={onSaveAllAttachments}
  />);

  fireEvent.press(view.getByLabelText('Сохранить все вложения'));
  fireEvent.press(view.getByLabelText('Поделиться missing.pdf'));
  expect(onSaveAllAttachments).not.toHaveBeenCalled();
  expect(onShareAttachment).not.toHaveBeenCalled();

  await view.rerender(<NativeMailMessageCard
    tokens={tokens}
    message={message}
    onOpenAttachment={onOpenAttachment}
    onShareAttachment={onShareAttachment}
    onSaveAllAttachments={onSaveAllAttachments}
  />);
  fireEvent.press(view.getByLabelText('Поделиться missing.pdf'));
  expect(view.getByText('Недоступно для скачивания')).toBeTruthy();
  expect(onOpenAttachment).not.toHaveBeenCalled();
  fireEvent.press(view.getByLabelText('Открыть pdf available.pdf'));
  expect(onOpenAttachment).toHaveBeenCalledTimes(1);
  fireEvent.press(view.getByLabelText('Сохранить все вложения'));
  expect(onSaveAllAttachments).toHaveBeenCalledTimes(1);
  expect(onSaveAllAttachments).toHaveBeenCalledWith([available]);
});
