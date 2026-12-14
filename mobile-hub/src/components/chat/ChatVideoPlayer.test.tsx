import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { setTokens } from '../../auth/tokenStore';
import { getChatMediaRequestHeaders } from '../../files/chatMediaRequest';
import { ChatVideoPlayer } from './ChatVideoPlayer';

jest.mock('../../files/chatMediaRequest', () => ({
  getChatMediaRequestHeaders: jest.fn(),
}));

const mockedHeaders = getChatMediaRequestHeaders as jest.MockedFunction<typeof getChatMediaRequestHeaders>;

describe('ChatVideoPlayer', () => {
  beforeEach(() => {
    mockedHeaders.mockReset();
    mockedHeaders.mockResolvedValue({ Authorization: 'Bearer test' });
  });

  it('opens the protected inline URL directly before using the blob fallback', async () => {
    const view = await render(
      <ChatVideoPlayer attachment={{
        id: 'video-1',
        kind: 'video',
        mime_type: 'video/mp4',
        original_url: '/api/v1/chat/messages/m1/attachments/a1/file?inline=1',
      }} />,
    );

    const play = await waitFor(() => view.getByLabelText('Воспроизвести видео'));
    await fireEvent.press(play);

    const direct = view.getByTestId('chat-video-webview');
    expect(direct.props.source).toMatchObject({
      uri: expect.stringContaining('/api/v1/chat/messages/m1/attachments/a1/file?inline=1'),
      headers: { Authorization: 'Bearer test' },
    });

    await act(async () => {
      fireEvent(direct, 'onError', { nativeEvent: {} });
    });
    await waitFor(() => expect(view.getByTestId('chat-video-webview').props.source).toHaveProperty('html'));
    expect(mockedHeaders).toHaveBeenLastCalledWith({
      forceRefresh: true,
      preserveSessionOnRefreshFailure: true,
    });
  });

  it('reloads a started protected video after the access token changes', async () => {
    mockedHeaders
      .mockResolvedValueOnce({ Authorization: 'Bearer old' })
      .mockResolvedValueOnce({ Authorization: 'Bearer new' });
    const view = await render(
      <ChatVideoPlayer attachment={{
        id: 'video-2',
        kind: 'video',
        mime_type: 'video/mp4',
        original_url: '/api/v1/chat/messages/m2/attachments/a2/file?inline=1',
      }} />,
    );

    const play = await waitFor(() => view.getByRole('button'));
    await act(async () => {
      fireEvent.press(play);
    });
    await waitFor(() => {
      expect(view.getByTestId('chat-video-webview').props.source.headers.Authorization).toBe('Bearer old');
    });

    await act(async () => {
      await setTokens('new-access', 'new-refresh');
    });

    await waitFor(() => {
      expect(view.getByTestId('chat-video-webview').props.source.headers.Authorization).toBe('Bearer new');
    });
  });

  it('surfaces a storage 503 without auth refresh or blob fallback and allows manual retry', async () => {
    const view = await render(
      <ChatVideoPlayer attachment={{
        id: 'video-3',
        kind: 'video',
        mime_type: 'video/mp4',
        original_url: '/api/v1/chat/messages/m3/attachments/a3/file?inline=1',
        variant_urls: { playback: '/api/v1/chat/messages/m3/attachments/a3/file?inline=1&variant=play720' },
      }} />,
    );

    const play = await waitFor(() => view.getByLabelText('Воспроизвести видео'));
    await fireEvent.press(play);
    expect(view.getByTestId('chat-video-webview').props.source.uri).toContain('variant=play720');

    mockedHeaders.mockClear();
    await act(async () => {
      fireEvent(view.getByTestId('chat-video-webview'), 'onHttpError', { nativeEvent: { statusCode: 503 } });
    });
    // Trailing events for the same failed load must not undo the 503 state.
    await act(async () => {
      fireEvent(view.getByTestId('chat-video-webview'), 'onLoadEnd', { nativeEvent: {} });
      fireEvent(view.getByTestId('chat-video-webview'), 'onError', { nativeEvent: {} });
    });

    expect(view.getByText('Видео временно недоступно. Повторите позже.')).toBeTruthy();
    expect(view.getByLabelText('Повторить воспроизведение видео')).toBeTruthy();
    expect(mockedHeaders).not.toHaveBeenCalled();
    expect(view.getByTestId('chat-video-webview').props.source.uri).toContain('variant=play720');

    await act(async () => {
      fireEvent.press(view.getByLabelText('Повторить воспроизведение видео'));
    });
    const replay = await waitFor(() => view.getByLabelText('Воспроизвести видео'));
    await act(async () => {
      fireEvent.press(replay);
    });
    expect(view.queryByText('Видео временно недоступно. Повторите позже.')).toBeNull();
    expect(view.getByTestId('chat-video-webview').props.source).toHaveProperty('uri');
  });


  it('falls back to the original when the advertised playback variant is not transcoded yet', async () => {
    const original = '/api/v1/chat/messages/m4/attachments/a4/file?inline=1';
    const view = await render(
      <ChatVideoPlayer attachment={{
        id: 'video-4',
        kind: 'video',
        mime_type: 'video/mp4',
        original_url: original,
        variant_urls: { playback: `${original}&variant=play720` },
      }} />,
    );

    const play = await waitFor(() => view.getByLabelText('Воспроизвести видео'));
    await fireEvent.press(play);
    const webview = view.getByTestId('chat-video-webview');
    expect(webview.props.source.uri).toContain('variant=play720');
    expect(webview.props.source.headers).toEqual({ Authorization: 'Bearer test' });
    const trailingError = webview.props.onError;

    mockedHeaders.mockClear();
    await act(async () => {
      fireEvent(webview, 'onHttpError', { nativeEvent: { statusCode: 404 } });
    });
    await act(async () => {
      trailingError({ nativeEvent: {} });
    });

    const updated = view.getByTestId('chat-video-webview');
    expect(updated.props.source.uri).toContain('inline=1');
    expect(updated.props.source.uri).not.toContain('variant=play720');
    expect(updated.props.source.headers).toEqual({ Authorization: 'Bearer test' });
    // No auth refresh cascade and no blob fallback for a not-yet-transcoded variant.
    expect(mockedHeaders).not.toHaveBeenCalled();
    expect(updated.props.source).not.toHaveProperty('html');
  });

  it('renders unavailable when the only video source is not a trusted attachment path', async () => {
    const view = await render(
      <ChatVideoPlayer attachment={{
        id: 'video-5',
        kind: 'video',
        mime_type: 'video/mp4',
        original_url: '/api/v1/chat/messages/m5/attachments/a5/download',
      }} />,
    );

    expect(view.getByText('Видео недоступно')).toBeTruthy();
    expect(view.queryByTestId('chat-video-webview')).toBeNull();
  });
});
