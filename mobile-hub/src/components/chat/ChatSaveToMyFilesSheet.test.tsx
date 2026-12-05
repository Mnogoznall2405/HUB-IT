import { fireEvent, render } from '@testing-library/react-native';
import { ChatSaveToMyFilesSheet } from './ChatSaveToMyFilesSheet';

function renderSheet(overrides: Partial<Parameters<typeof ChatSaveToMyFilesSheet>[0]> = {}) {
  const onConfirm = jest.fn();
  const onClose = jest.fn();
  const props = {
    visible: true,
    fileName: 'report.pdf',
    onConfirm,
    onClose,
    ...overrides,
  };
  return { onConfirm, onClose, props, view: render(<ChatSaveToMyFilesSheet {...props} />) };
}

describe('ChatSaveToMyFilesSheet', () => {
  it('preselects nothing and keeps confirm disabled until a term is picked', async () => {
    const { onConfirm, view } = renderSheet();
    const screen = await view;

    expect(screen.getByText('Сохранить в «Мои файлы»')).toBeTruthy();
    expect(screen.getByText('report.pdf')).toBeTruthy();
    expect(screen.getByTestId('chat-save-my-files-hint')).toHaveTextContent('Выберите срок хранения.');
    const confirm = screen.getByTestId('chat-save-my-files-confirm');
    expect(confirm.props.accessibilityState.disabled).toBe(true);

    await fireEvent.press(confirm);
    // A disabled confirm must never report a term.
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('enables confirm after a pick and reports the chosen term', async () => {
    const { onConfirm, view } = renderSheet();
    const screen = await view;

    await fireEvent.press(screen.getByTestId('chat-save-my-files-retention-7'));

    const confirm = screen.getByTestId('chat-save-my-files-confirm');
    expect(confirm.props.accessibilityState.disabled).toBe(false);
    expect(screen.getByText('Сохранить на 7 дней')).toBeTruthy();
    expect(screen.getByTestId('chat-save-my-files-hint')).toHaveTextContent(/Файл будет удалён /);

    await fireEvent.press(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(7);
  });

  it('offers every backend retention term including forever', async () => {
    const { onConfirm, view } = renderSheet();
    const screen = await view;

    for (const days of [1, 3, 7, 10, 30, 0]) {
      expect(screen.getByTestId(`chat-save-my-files-retention-${days}`)).toBeTruthy();
    }

    await fireEvent.press(screen.getByTestId('chat-save-my-files-retention-0'));
    expect(screen.getByText('Сохранить навсегда')).toBeTruthy();
    expect(screen.getByTestId('chat-save-my-files-hint'))
      .toHaveTextContent('Файл не будет удаляться автоматически и занимает место в квоте.');

    await fireEvent.press(screen.getByTestId('chat-save-my-files-confirm'));
    expect(onConfirm).toHaveBeenCalledWith(0);
  });

  it('resets the selection when the sheet is reopened', async () => {
    const { props, view } = renderSheet();
    const screen = await view;

    await fireEvent.press(screen.getByTestId('chat-save-my-files-retention-30'));
    expect(screen.getByText('Сохранить на 30 дней')).toBeTruthy();

    await screen.rerender(<ChatSaveToMyFilesSheet {...props} visible={false} />);
    await screen.rerender(<ChatSaveToMyFilesSheet {...props} visible />);

    expect(screen.getByTestId('chat-save-my-files-confirm').props.accessibilityState.disabled).toBe(true);
    expect(screen.getByTestId('chat-save-my-files-hint')).toHaveTextContent('Выберите срок хранения.');
    expect(screen.queryByText('Сохранить на 30 дней')).toBeNull();
  });

  it('closes from the cancel button and the backdrop without confirming', async () => {
    const { onConfirm, onClose, view } = renderSheet();
    const screen = await view;

    await fireEvent.press(screen.getByTestId('chat-save-my-files-retention-1'));
    await fireEvent.press(screen.getByLabelText('Отмена'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('chat-save-my-files-backdrop', { includeHiddenElements: true }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
