import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createTheme } from '@mui/material/styles';
import { expect, it, vi } from 'vitest';

import ChatPageDialogsLayer from './ChatPageDialogsLayer';
import useChatComposerUiController from './useChatComposerUiController';
import { loadChatDialogsModule } from './useChatDialogsController';

const theme = createTheme();

function ThreadMenu() {
  const [anchor, setAnchor] = useState(null);
  const { handleOpenMenu } = useChatComposerUiController({
    loadChatDialogsModule,
    setThreadMenuAnchor: setAnchor,
  });
  const close = () => setAnchor(null);
  return (
    <>
      <button onClick={handleOpenMenu}>Меню чата</button>
      <ChatPageDialogsLayer
        open={Boolean(anchor)}
        theme={theme}
        ui={{ borderSoft: '#555', panelBg: '#121212' }}
        activeConversationId="conv-1"
        threadMenuAnchor={anchor}
        onCloseThreadMenu={close}
        fileDialogOpen={false}
        shareOpen={false}
        searchOpen={false}
        messageReadsOpen={false}
        forwardOpen={false}
        infoOpen={false}
        messages={[]}
        selectedFiles={[]}
        messageReadsItems={[]}
        shareableTasks={[]}
        messageSearchResults={[]}
      />
    </>
  );
}

it('shares the pending menu import with prefetch and opens the legacy menu after retry', async () => {
  let rejectImport;
  const offline = vi.fn(() => new Promise((_, reject) => { rejectImport = reject; }));
  vi.doMock('./ChatPageDialogsSection', offline);
  try {
    render(<ThreadMenu />);
    expect(offline).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Меню чата' }));
    await waitFor(() => expect(offline).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
    rejectImport(new Error('offline'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить');
  } finally {
    vi.doUnmock('./ChatPageDialogsSection');
  }
  fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
  const search = await screen.findByRole('menuitem', { name: 'Поиск' }, { timeout: 5000 });
  expect(search).toBeEnabled();
  fireEvent.keyDown(search, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
});
