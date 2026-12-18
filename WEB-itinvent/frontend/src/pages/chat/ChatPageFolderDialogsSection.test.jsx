import { describe, expect, it, vi } from 'vitest';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import ChatPageFolderDialogsSection from './ChatPageFolderDialogsSection';

describe('ChatPageFolderDialogsSection', () => {
  it('opens the folder manager on demand and clears the draft after creation', async () => {
    const onCreateFolder = vi.fn();
    const { rerender } = render(<ChatPageFolderDialogsSection open={false} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    rerender(<ChatPageFolderDialogsSection open createMode onCreateFolder={onCreateFolder} />);
    const field = await screen.findByRole('textbox', { name: 'Новая папка' });
    fireEvent.change(field, { target: { value: '  Проект  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Создать' }));
    expect(onCreateFolder).toHaveBeenCalledWith('Проект');
    await waitFor(() => expect(field).toHaveValue(''));
  });
});
