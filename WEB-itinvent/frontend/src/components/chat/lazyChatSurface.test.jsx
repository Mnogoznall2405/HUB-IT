import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import lazyChatSurface from './lazyChatSurface';

it('keeps chat available after a failed import and retries the requested dialog', async () => {
  const load = vi.fn(() => import('./ChatFolderDialogs')).mockRejectedValueOnce(new Error('offline'));
  const Folders = lazyChatSurface(load);
  const { rerender } = render(<Folders open={false} />);
  expect(load).not.toHaveBeenCalled();

  rerender(<Folders open />);
  expect(screen.getByRole('progressbar')).toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить');
  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
  expect(await screen.findByRole('textbox', { name: 'Новая папка' })).toBeEnabled();
});
