import { act, fireEvent, render } from '@testing-library/react-native';
import { Dimensions } from 'react-native';
import { ChatDocumentAttachment, formatChatFileSize, getChatFileExtension } from './ChatDocumentAttachment';

const originalWindow = Dimensions.get('window');

describe('ChatDocumentAttachment', () => {
  beforeEach(() => { Dimensions.set({ window: { ...originalWindow, fontScale: 1 } }); });
  afterEach(async () => { await act(async () => { Dimensions.set({ window: originalWindow }); }); });
  it('renders a Telegram-like file row and keeps open and more actions separate', async () => {
    const onOpen = jest.fn();
    const onMore = jest.fn();
    const view = await render(
      <ChatDocumentAttachment
        attachment={{
          id: 'attachment-1',
          kind: 'file',
          file_name: 'quarterly-report.pdf',
          mime_type: 'application/pdf',
          file_size: 1572864,
        }}
        width={260}
        onOpen={onOpen}
        onMore={onMore}
      />,
    );

    expect(view.getByText('PDF')).toBeTruthy();
    expect(view.getByText('quarterly-report.pdf')).toBeTruthy();
    expect(view.getByText('PDF • 1.5 МБ')).toBeTruthy();

    const openFile = view.getByLabelText('Открыть файл quarterly-report.pdf. PDF • 1.5 МБ');
    expect(openFile.props.accessibilityHint).toMatch(/открывает файл|открывает его/);
    expect(openFile.props.accessibilityHint).not.toContain('Android');
    await fireEvent.press(openFile);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onMore).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('Действия с вложением quarterly-report.pdf'));
    expect(onMore).toHaveBeenCalledTimes(1);
  });

  it('shows inline download progress for TalkBack', async () => {
    const view = await render(
      <ChatDocumentAttachment
        attachment={{ id: 'attachment-1', file_name: 'report.pdf', file_size: 1024 }}
        width={240}
        transfer={{ action: 'open', progress: 0.42 }}
        onOpen={jest.fn()}
        onMore={jest.fn()}
      />,
    );

    expect(view.getByText('Загрузка 42%')).toBeTruthy();
    expect(view.getByRole('progressbar', { name: 'Загрузка 42%: report.pdf' }).props.accessibilityValue)
      .toEqual({ min: 0, max: 100, now: 42, text: '42 процентов' });
  });

  it('shows an indeterminate upload state instead of a stuck 0%', async () => {
    const view = await render(
      <ChatDocumentAttachment
        attachment={{ id: 'pending-1', file_name: 'photo.jpg', file_size: 2048 }}
        width={240}
        transfer={{ action: 'upload', progress: 0, status: 'active', cancellable: true }}
        onCancel={jest.fn()}
      />,
    );

    expect(view.getByText('Отправка…')).toBeTruthy();
    expect(view.queryByText(/0%/)).toBeNull();
    expect(view.getByRole('progressbar', { name: 'Отправка…: photo.jpg' }).props.accessibilityValue)
      .toEqual({ text: 'Отправка…' });
  });

  it('shows an indeterminate download state until progress data arrives', async () => {
    const view = await render(
      <ChatDocumentAttachment
        attachment={{ id: 'attachment-2', file_name: 'report.pdf', file_size: 1024 }}
        width={240}
        transfer={{ action: 'open', progress: 0 }}
        onOpen={jest.fn()}
        onMore={jest.fn()}
      />,
    );

    expect(view.getByText('Загрузка…')).toBeTruthy();
    expect(view.queryByText(/0%/)).toBeNull();
  });

  it('offers a 44dp cancel action during an upload', async () => {
    const onCancel = jest.fn();
    const view = await render(
      <ChatDocumentAttachment
        attachment={{ id: 'pending-1', file_name: 'report.pdf', file_size: 1024 }}
        width={240}
        transfer={{ action: 'upload', progress: 0.42, status: 'active', cancellable: true }}
        onCancel={onCancel}
      />,
    );

    expect(view.getByText('Отправка 42%')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Отменить: report.pdf'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('offers retry after a cancelled transfer', async () => {
    const onRetry = jest.fn();
    const view = await render(
      <ChatDocumentAttachment
        attachment={{ id: 'pending-1', file_name: 'report.pdf', file_size: 1024 }}
        width={240}
        transfer={{ action: 'upload', progress: 0.42, status: 'cancelled' }}
        onRetry={onRetry}
      />,
    );

    expect(view.getByText('Отправка отменена')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('Повторить: report.pdf'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });


  it('uses narrow two-line copy, hides only the decorative badge and keeps busy progress visible', async () => {
    Dimensions.set({ window: { width: 320, height: 800, scale: 1, fontScale: 2 } });
    const attachment = { id: 'narrow-file', file_name: 'very-long-quarterly-report.pdf', file_size: 1024, mime_type: 'application/pdf' };
    const view = await render(
      <ChatDocumentAttachment attachment={attachment} width={170} onOpen={jest.fn()} />,
    );

    expect(view.queryByText('PDF')).toBeNull();
    expect(view.getByText('very-long-quarterly-report.pdf').props.numberOfLines).toBe(2);
    expect(view.getByText('PDF • 1.0 КБ').props.numberOfLines).toBe(2);

    await view.rerender(
      <ChatDocumentAttachment
        attachment={attachment}
        width={170}
        transfer={{ action: 'open', progress: 0.42 }}
        onOpen={jest.fn()}
      />,
    );
    expect(view.getByRole('progressbar', { name: 'Загрузка 42%: very-long-quarterly-report.pdf' })).toBeTruthy();
    expect(view.getByText('42%')).toBeTruthy();
  });

  it('formats extension and byte sizes without inventing missing metadata', () => {
    expect(getChatFileExtension('archive.tar.gz')).toBe('GZ');
    expect(getChatFileExtension('', 'image/png')).toBe('IMG');
    expect(formatChatFileSize(999)).toBe('999 Б');
    expect(formatChatFileSize(1024)).toBe('1.0 КБ');
    expect(formatChatFileSize(0)).toBe('');
  });
});
