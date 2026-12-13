import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { createAudioPlayer } from 'expo-audio';
import { downloadChatAttachment } from '../../files/nativeAttachmentDownloads';
import { ChatVoiceNote } from './ChatVoiceNote';

jest.mock('../../files/nativeAttachmentDownloads', () => ({
  downloadChatAttachment: jest.fn(async () => ({ uri: 'file:///cache/voice.m4a' })),
}));

describe('ChatVoiceNote', () => {
  it('pauses playback instead of resetting and seeks along the waveform', async () => {
    const player = {
      play: jest.fn(),
      pause: jest.fn(),
      remove: jest.fn(),
      seekTo: jest.fn(async () => undefined),
      addListener: jest.fn(() => ({ remove: jest.fn() })),
      playing: false,
      currentTime: 0,
      duration: 12,
    };
    (createAudioPlayer as jest.Mock).mockReturnValueOnce(player);

    const screen = await render(
      <ChatVoiceNote
        isOwn={false}
        attachment={{
          id: 'voice-1',
          kind: 'audio',
          file_name: 'voice_1.m4a',
          mime_type: 'audio/mp4',
          duration_seconds: 12,
        }}
      />,
    );

    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:12'));
    await waitFor(() => expect(player.play).toHaveBeenCalled());
    expect(screen.getByLabelText(/Пауза голосового сообщения/)).toBeTruthy();

    await fireEvent.press(screen.getByLabelText(/Пауза голосового сообщения/));
    expect(player.pause).toHaveBeenCalled();
    expect(player.seekTo).not.toHaveBeenCalled();

    await fireEvent(screen.getByLabelText('Прогресс воспроизведения'), 'layout', {
      nativeEvent: { layout: { width: 80, height: 24 } },
    });
    await fireEvent.press(screen.getByLabelText('Прогресс воспроизведения'), {
      nativeEvent: { locationX: 40 },
    });
    await waitFor(() => expect(player.seekTo).toHaveBeenCalledWith(6));
  });
  it('creates no player and plays nothing when the row unmounts during the download', async () => {
    let finishDownload: (file: { uri: string }) => void = () => undefined;
    let downloadSignal: AbortSignal | undefined;
    (downloadChatAttachment as jest.Mock).mockImplementationOnce((_attachment, options) => {
      downloadSignal = options?.signal;
      return new Promise((resolve) => { finishDownload = resolve; });
    });
    const createPlayer = createAudioPlayer as jest.Mock;
    createPlayer.mockClear();

    const screen = await render(
      <ChatVoiceNote
        isOwn={false}
        attachment={{ id: 'voice-2', kind: 'audio', file_name: 'v.m4a', mime_type: 'audio/mp4', duration_seconds: 5 }}
      />,
    );
    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:05'));
    await screen.unmount();

    expect(downloadSignal?.aborted).toBe(true);
    await finishDownload({ uri: 'file:///cache/late.m4a' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(createPlayer).not.toHaveBeenCalled();
  });
});


function makePlayer() {
  const player: {
    play: jest.Mock;
    pause: jest.Mock;
    remove: jest.Mock;
    seekTo: jest.Mock;
    addListener: jest.Mock;
    playing: boolean;
    currentTime: number;
    duration: number;
    statusListener?: (status: { currentTime?: number; didJustFinish?: boolean }) => void;
  } = {
    play: jest.fn(),
    pause: jest.fn(),
    remove: jest.fn(),
    seekTo: jest.fn(async () => undefined),
    addListener: jest.fn((_event, listener) => {
      player.statusListener = listener;
      return { remove: jest.fn() };
    }),
    playing: false,
    currentTime: 0,
    duration: 12,
  };
  return player;
}

describe('ChatVoiceNote playback ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (downloadChatAttachment as jest.Mock).mockImplementation(async () => ({ uri: 'file:///cache/voice.m4a' }));
    (createAudioPlayer as jest.Mock).mockImplementation(() => makePlayer());
  });

  it('plays only the latest requested voice when an older download finishes last', async () => {
    const downloads = new Map<string, { resolve: (file: { uri: string }) => void; signal?: AbortSignal }>();
    (downloadChatAttachment as jest.Mock).mockImplementation((attachment, options) => new Promise((resolve) => {
      downloads.set(attachment.id, { resolve, signal: options?.signal });
    }));
    const players: ReturnType<typeof makePlayer>[] = [];
    (createAudioPlayer as jest.Mock).mockImplementation(() => {
      const player = makePlayer();
      players.push(player);
      return player;
    });
    const first = { id: 'voice-a', kind: 'audio' as const, file_name: 'a.m4a', mime_type: 'audio/mp4', duration_seconds: 8 };
    const second = { id: 'voice-b', kind: 'audio' as const, file_name: 'b.m4a', mime_type: 'audio/mp4', duration_seconds: 9 };
    const screen = await render(<>
      <ChatVoiceNote isOwn={false} attachment={first} />
      <ChatVoiceNote isOwn={false} attachment={second} />
    </>);

    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:08'));
    expect(downloads.has('voice-a')).toBe(true);
    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:09'));
    expect(downloads.has('voice-b')).toBe(true);
    expect(downloads.get('voice-a')?.signal?.aborted).toBe(true);

    downloads.get('voice-b')?.resolve({ uri: 'file:///cache/b.m4a' });
    await waitFor(() => expect(players[0]?.play).toHaveBeenCalled());
    downloads.get('voice-a')?.resolve({ uri: 'file:///cache/a.m4a' });
    await act(async () => { await Promise.resolve(); });
    expect(players).toHaveLength(1);
    expect(players[0].play).toHaveBeenCalledTimes(1);
  });

  it('resets a replaced attachment during download and retries after a network failure', async () => {
    let finishFirst: (file: { uri: string }) => void = () => undefined;
    (downloadChatAttachment as jest.Mock)
      .mockImplementationOnce((_attachment, options) => new Promise((resolve) => {
        finishFirst = resolve;
      }))
      .mockRejectedValueOnce(new Error('network offline'))
      .mockResolvedValue({ uri: 'file:///cache/retry.m4a' });
    const player = makePlayer();
    (createAudioPlayer as jest.Mock).mockReturnValue(player);
    const oldAttachment = { id: 'voice-old', kind: 'audio' as const, file_name: 'old.m4a', mime_type: 'audio/mp4', duration_seconds: 7 };
    const newAttachment = { id: 'voice-new', kind: 'audio' as const, file_name: 'new.m4a', mime_type: 'audio/mp4', duration_seconds: 7 };
    const screen = await render(<ChatVoiceNote isOwn={false} attachment={oldAttachment} />);

    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:07'));
    const firstOptions = (downloadChatAttachment as jest.Mock).mock.calls[0][1];
    await screen.rerender(<ChatVoiceNote isOwn={false} attachment={newAttachment} />);
    expect(firstOptions.signal.aborted).toBe(true);
    finishFirst({ uri: 'file:///cache/late-old.m4a' });

    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:07'));
    expect(await screen.findByText('Не удалось воспроизвести')).toBeTruthy();
    expect(screen.queryByText('network offline')).toBeNull();

    await fireEvent.press(screen.getByLabelText('Повторить воспроизведение'));
    await waitFor(() => expect(player.play).toHaveBeenCalled());
  });

  it('releases an interrupted player so A-B-A cannot reuse a stale status listener', async () => {
    const players: ReturnType<typeof makePlayer>[] = [];
    (createAudioPlayer as jest.Mock).mockImplementation(() => {
      const player = makePlayer();
      players.push(player);
      return player;
    });
    const first = { id: 'voice-a', kind: 'audio' as const, file_name: 'a.m4a', mime_type: 'audio/mp4', duration_seconds: 8 };
    const second = { id: 'voice-b', kind: 'audio' as const, file_name: 'b.m4a', mime_type: 'audio/mp4', duration_seconds: 9 };
    const screen = await render(<>
      <ChatVoiceNote isOwn={false} attachment={first} />
      <ChatVoiceNote isOwn={false} attachment={second} />
    </>);

    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:08'));
    await waitFor(() => expect(players[0]?.play).toHaveBeenCalled());
    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:09'));
    await waitFor(() => expect(players[1]?.play).toHaveBeenCalled());
    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:08'));
    await waitFor(() => expect(players[2]?.play).toHaveBeenCalled());

    expect(players[0].remove).toHaveBeenCalledTimes(1);
    await act(async () => { players[0].statusListener?.({ currentTime: 7, didJustFinish: true }); });
    expect(screen.queryByLabelText('Воспроизвести голосовое сообщение 0:08')).toBeNull();

    await act(async () => { players[2].statusListener?.({ currentTime: 3 }); });
    expect(await screen.findByLabelText('Пауза голосового сообщения 0:03')).toBeTruthy();
    await act(async () => { players[2].statusListener?.({ currentTime: 8, didJustFinish: true }); });
    expect(await screen.findByLabelText('Воспроизвести голосовое сообщение 0:08')).toBeTruthy();
  });

  it('cancels a pending download on offline transition and retries cache-only', async () => {
    const downloads: Array<{ resolve: (file: { uri: string }) => void; signal?: AbortSignal; options?: { cacheOnly?: boolean } }> = [];
    (downloadChatAttachment as jest.Mock).mockImplementation((attachment, options) => new Promise((resolve) => {
      downloads.push({ resolve, signal: options?.signal, options });
    }));
    const players: ReturnType<typeof makePlayer>[] = [];
    (createAudioPlayer as jest.Mock).mockImplementation(() => {
      const player = makePlayer();
      players.push(player);
      return player;
    });
    const attachment = { id: 'voice-offline', kind: 'audio' as const, file_name: 'off.m4a', mime_type: 'audio/mp4', duration_seconds: 6 };
    const screen = await render(<ChatVoiceNote isOwn={false} attachment={attachment} />);

    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:06'));
    expect(downloads).toHaveLength(1);
    expect(downloads[0].options?.cacheOnly).toBe(false);

    await screen.rerender(<ChatVoiceNote isOwn={false} attachment={attachment} offline />);
    expect(downloads[0].signal?.aborted).toBe(true);
    expect(await screen.findByText('Нет подключения. Повторите попытку.')).toBeTruthy();

    await act(async () => { downloads[0].resolve({ uri: 'file:///cache/late.m4a' }); });
    expect(players).toHaveLength(0);

    await fireEvent.press(screen.getByLabelText('Повторить воспроизведение'));
    expect(downloads).toHaveLength(2);
    expect(downloads[1].options?.cacheOnly).toBe(true);

    await act(async () => { downloads[1].resolve({ uri: 'file:///cache/voice.m4a' }); });
    await waitFor(() => expect(players[0]?.play).toHaveBeenCalled());
  });

  it('reports a coded cache miss as not-saved and recovers on retry', async () => {
    (downloadChatAttachment as jest.Mock)
      .mockRejectedValueOnce(Object.assign(new Error('untranslated'), { code: 'CHAT_CACHE_MISS' }))
      .mockResolvedValue({ uri: 'file:///cache/voice.m4a' });
    const player = makePlayer();
    (createAudioPlayer as jest.Mock).mockReturnValue(player);
    const attachment = { id: 'voice-cache-miss', kind: 'audio' as const, file_name: 'miss.m4a', mime_type: 'audio/mp4', duration_seconds: 4 };
    const screen = await render(<ChatVoiceNote isOwn={false} attachment={attachment} offline />);

    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:04'));
    expect(await screen.findByText('Не сохранено на устройстве')).toBeTruthy();
    expect(screen.queryByText('untranslated')).toBeNull();

    await fireEvent.press(screen.getByLabelText('Повторить воспроизведение'));
    await waitFor(() => expect(player.play).toHaveBeenCalled());
  });

  it('supports accessible five-second adjustments clamped to the start and end', async () => {
    const player = makePlayer();
    (createAudioPlayer as jest.Mock).mockReturnValue(player);
    const screen = await render(
      <ChatVoiceNote
        isOwn={false}
        attachment={{ id: 'voice-accessible', kind: 'audio', file_name: 'a.m4a', mime_type: 'audio/mp4', duration_seconds: 12 }}
      />,
    );
    await fireEvent.press(screen.getByLabelText('Воспроизвести голосовое сообщение 0:12'));
    await waitFor(() => expect(player.play).toHaveBeenCalled());
    const waveform = screen.getByLabelText('Прогресс воспроизведения');
    expect(waveform.props.accessibilityActions).toEqual([
      { name: 'increment', label: 'Вперёд на 5 секунд' },
      { name: 'decrement', label: 'Назад на 5 секунд' },
    ]);

    await fireEvent(waveform, 'layout', { nativeEvent: { layout: { width: 120, height: 44 } } });
    await fireEvent.press(waveform, { nativeEvent: { locationX: 110 } });
    await waitFor(() => expect(player.seekTo).toHaveBeenLastCalledWith(11));
    await fireEvent(screen.getByLabelText('Прогресс воспроизведения'), 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    await waitFor(() => expect(player.seekTo).toHaveBeenLastCalledWith(12));

    await fireEvent.press(screen.getByLabelText('Прогресс воспроизведения'), { nativeEvent: { locationX: 20 } });
    await waitFor(() => expect(player.seekTo).toHaveBeenLastCalledWith(2));
    await fireEvent(screen.getByLabelText('Прогресс воспроизведения'), 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    await waitFor(() => expect(player.seekTo).toHaveBeenLastCalledWith(0));
  });
});
