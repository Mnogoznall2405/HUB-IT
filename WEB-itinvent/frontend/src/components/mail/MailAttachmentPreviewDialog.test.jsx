import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';

import MailAttachmentPreviewDialog from './MailAttachmentPreviewDialog';

const desktopMocks = vi.hoisted(() => ({
  native: false,
  capabilities: new Set(['file-actions-v4']),
  requestOpen: vi.fn(),
  requestPrint: vi.fn(),
}));

vi.mock('../../lib/platform', () => ({
  isNativeShellRuntime: () => desktopMocks.native,
}));

vi.mock('../../lib/desktopBridge', () => ({
  requestDesktopDownloadedFileAction: desktopMocks.requestOpen,
  requestDesktopOpenDownloadedFile: desktopMocks.requestOpen,
  requestDesktopPrintDocument: desktopMocks.requestPrint,
  isDesktopCapabilityAvailable: (name) => desktopMocks.capabilities.has(name),
}));

vi.mock('../mail/MailPdfPreviewSurface', () => ({
  default: () => <div data-testid="pdf-surface" />,
}));

const theme = createTheme();

const setMobileMedia = (matches) => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query) => ({
      matches,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
};

describe('MailAttachmentPreviewDialog desktop open', () => {
  afterEach(() => {
    desktopMocks.native = false;
    desktopMocks.requestOpen.mockReset();
    desktopMocks.requestPrint.mockReset();
    vi.restoreAllMocks();
  });

  it('downloads the chat original through the API URL, not the SPA route', async () => {
    setMobileMedia(false);
    desktopMocks.native = true;
    desktopMocks.requestOpen.mockResolvedValue({ accepted: true, status: 'accepted' });
    const clicks = [];
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag) => {
      const element = realCreate(tag);
      if (tag === 'a') {
        vi.spyOn(element, 'click').mockImplementation(() => clicks.push(element.href));
      }
      return element;
    });

    render(
      <ThemeProvider theme={theme}>
        <MailAttachmentPreviewDialog
          attachmentPreview={{
            open: true,
            kind: 'pdf',
            filename: 'report.pdf',
            contentType: 'application/pdf',
            objectUrl: 'blob:preview',
            loading: false,
            downloadContext: {
              messageId: 'msg/1 A',
              attachmentId: 'att/2 B',
            },
          }}
          onClose={vi.fn()}
          onDownload={vi.fn()}
          onDownloadPreviewPdf={vi.fn()}
          formatFileSize={(value) => `${value} B`}
          maxPreviewFileBytes={1024}
        />
      </ThemeProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Открыть в приложении' }));

    const expectedPath = '/api/v1/chat/messages/msg%2F1%20A/attachments/att%2F2%20B/file';
    await waitFor(() => expect(clicks.length).toBe(1));
    expect(clicks[0]).toContain(expectedPath);
    expect(desktopMocks.requestOpen).toHaveBeenCalledWith('open', 'report.pdf', expectedPath);
  });
});
