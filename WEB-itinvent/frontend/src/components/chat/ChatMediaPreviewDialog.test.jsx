import { fireEvent, render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import ChatMediaPreviewDialog from './ChatMediaPreviewDialog';

const buildPreview = (playbackUrl = 'https://media.example/playback.mp4') => ({
  messageId: 'message-1',
  activeIndex: 0,
  attachment: {
    id: 'attachment-1',
    messageId: 'message-1',
    mime_type: 'video/mp4',
    file_name: 'video.mp4',
    originalUrl: 'https://media.example/original.mp4',
    fileUrl: 'https://media.example/original.mp4',
    previewUrl: 'https://media.example/original.mp4',
    posterUrl: 'https://media.example/poster.jpg',
    playbackUrl,
  },
  originalUrl: 'https://media.example/original.mp4',
  fileUrl: 'https://media.example/original.mp4',
  previewUrl: 'https://media.example/original.mp4',
  posterUrl: 'https://media.example/poster.jpg',
  playbackUrl,
});

describe('ChatMediaPreviewDialog playback variant', () => {
  it('prefers playbackUrl and falls back to the original only once', async () => {
    render(
      <ChatMediaPreviewDialog attachmentPreview={buildPreview()} onClose={vi.fn()} />,
    );

    await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    const video = document.querySelector('video');
    expect(video.getAttribute('src')).toBe('https://media.example/playback.mp4');

    fireEvent.error(video);
    expect(video.getAttribute('src')).toBe('https://media.example/original.mp4');

    fireEvent.error(video);
    expect(video.getAttribute('src')).toBe('https://media.example/original.mp4');
  });

  it('uses a new playback key when the active item changes', async () => {
    const first = buildPreview('https://media.example/first-playback.mp4');
    const second = buildPreview('https://media.example/second-playback.mp4');
    second.attachment = { ...second.attachment, id: 'attachment-2', messageId: 'message-2' };
    second.messageId = 'message-2';
    const { rerender } = render(
      <ChatMediaPreviewDialog attachmentPreview={first} onClose={vi.fn()} />,
    );

    await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    const video = document.querySelector('video');
    fireEvent.error(video);
    expect(video.getAttribute('src')).toBe('https://media.example/original.mp4');

    rerender(<ChatMediaPreviewDialog attachmentPreview={second} onClose={vi.fn()} />);
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toBe('https://media.example/second-playback.mp4'));
  });
});
