import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { act, fireEvent, render } from '@testing-library/react-native';
import { Animated, PanResponder, Pressable, StyleSheet } from 'react-native';
import { useThreadAttachments } from '../../screens/chat/useThreadAttachments';
import { getConversationAttachments } from '../../api/chatApi';
import type { ChatMediaItem } from '../../chat/chatMedia';
import { ChatMediaViewer } from './ChatMediaViewer';
import { rememberPhotoOrigin } from '../../chat/chatPhotoOrigin';

const mockImageMount = jest.fn();
jest.mock('../../api/chatApi', () => ({ getConversationAttachments: jest.fn() }));
jest.mock('../../files/nativeAttachmentDownloads', () => ({}));
jest.mock('../../diagnostics/chatDeviceLog', () => ({ logChatDevice: jest.fn() }));
jest.mock('expo-router', () => ({ useFocusEffect: (cb: () => void) => require('react').useEffect(cb, [cb]) }));
const mockImageUnmount = jest.fn();
const mockImageFailures = new Set<string>();
jest.mock('./ChatAuthenticatedImage', () => ({ ChatAuthenticatedImage: ({ uri, onLoad, errorFallback }: { uri: string; onLoad: (event: unknown) => void; errorFallback?: React.ReactNode }) => {
  // Only stage images notify the zoom controller. Strip thumbnails share their URLs.
  const stage = Boolean(onLoad);
  require('react').useEffect(() => {
    if (!stage) return;
    mockImageMount(uri);
    return () => mockImageUnmount(uri);
  }, [stage, uri]);
  if (!stage && mockImageFailures.has(new URL(uri).searchParams.get('variant') || '')) return errorFallback;
  return require('react').createElement(require('react-native').View, { testID: stage ? uri : `thumbnail:${uri}:strip`, onLoad });
} }));
jest.mock('./ChatVideoPlayer', () => ({ ChatVideoPlayer: () => null }));
const mockReduced = jest.fn(() => false);
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced() }));

const items: ChatMediaItem[] = ['a', 'b', 'c'].map((id) => ({
  message: { id: `message-${id}`, conversation_id: 'conversation', sender_user_id: 1 },
  attachment: { id, kind: 'image', file_name: `${id}.jpg`, preview_url: `/api/v1/chat/preview-${id}.jpg`, original_url: `/api/v1/chat/original-${id}.jpg` },
}));
const actions = { onClose: jest.fn(), onOpen: jest.fn(), onShare: jest.fn(), onSave: jest.fn(), onForward: jest.fn() };

afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); mockReduced.mockReturnValue(false); mockImageFailures.clear(); });

function renderGallery() {
  const selected = { ...items[0], message: { ...items[0].message, created_at: '2024-01-01T00:00:00Z' } };
  const active = { ...items[1], message: { ...items[1].message, created_at: '2025-01-01T00:00:00Z' } };
  const props: Parameters<typeof useThreadAttachments>[0] = {
    conversationId: 'conversation', offlineMode: false, canRead: true, mountedRef: { current: true },
    accumulatedMessagesRef: { current: [] }, messagesRef: { current: [
      { ...items[1].message, created_at: '2025-01-01T00:00:00Z', attachments: [items[1].attachment] },
    ] },
    attachmentTransfersRef: { current: {} }, downloadControllersRef: { current: new Map() },
    setAttachmentTransfers: jest.fn(), selectedMessageIdsLength: 0, setSelectedMessageIds: jest.fn(),
    cancelPendingAttachmentUpload: jest.fn(), retryPendingAttachmentUpload: jest.fn(),
  };
  function Gallery() {
    const viewer = useThreadAttachments(props);
    return <>
      <Pressable accessibilityLabel="Снимок за январь" onPress={() => viewer.openMediaViewer(selected, [selected])} />
      <Pressable accessibilityLabel="Снимок из диалога" onPress={() => viewer.openMediaViewer(active)} />
      <ChatMediaViewer {...actions} onClose={viewer.closeMediaViewer} item={viewer.mediaViewer} items={viewer.mediaViewerItems ?? []}
        onChange={viewer.setMediaViewer} onRequestMore={viewer.canLoadOlderMedia ? viewer.loadMoreMediaManifest : undefined} />
    </>;
  }
  return render(<Gallery />);
}

const latestPage = {
  items: Array.from({ length: 48 }, (_, index) => ({
    id: 'new-' + index, message_id: 'm-' + index, kind: 'image' as const, file_name: 'new.jpg',
    created_at: '2026-03-04T12:00:00Z',
  })),
  has_more: true, next_before_attachment_id: 'new-47',
};
const earlierPage = {
  items: [{ ...items[2].attachment, message_id: items[2].message.id, created_at: '2024-03-04T12:00:00Z' }],
  has_more: true, next_before_attachment_id: 'c',
};

it('opens an old calendar selection without walking the entire manifest or mixing in other dates', async () => {
  const fetchPage = jest.mocked(getConversationAttachments);
  let page = 0;
  fetchPage.mockImplementation(async () => {
    page++;
    return {
      items: latestPage.items.map(item => ({ ...item, id: item.id + '-' + page })),
      has_more: page < 5, next_before_attachment_id: page < 5 ? String(page) : null,
    };
  });
  const view = await renderGallery();
  await fireEvent.press(view.getByLabelText('Снимок за январь'));
  expect(view.getByTestId(/preview-a.jpg$/)).toBeTruthy();
  expect(fetchPage).toHaveBeenCalledTimes(0);
  expect(view.queryByLabelText('Предыдущее фото')).toBeNull();
  expect(view.queryByLabelText('Следующее фото')).toBeNull();
  await fireEvent.press(view.getByLabelText('Закрыть просмотр'));
  await fireEvent.press(view.getByLabelText('Снимок из диалога'));
  expect(view.getByTestId(/preview-b.jpg$/)).toBeTruthy();
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it('swipes directly past the oldest local photo to its neighbour without walking newer pages', async () => {
  const fetchPage = jest.mocked(getConversationAttachments).mockReset();
  fetchPage.mockResolvedValueOnce(latestPage).mockResolvedValueOnce(earlierPage);
  mockReduced.mockReturnValue(true);
  const responder = jest.spyOn(PanResponder, 'create');
  const view = await renderGallery();
  await fireEvent.press(view.getByLabelText('Снимок из диалога'));
  expect(view.getByText('49 / 49')).toBeTruthy();
  const config = responder.mock.calls[responder.mock.calls.length - 1][0];
  const event = { nativeEvent: { touches: [] } } as never;
  const gesture = { dx: -160, dy: 0, vx: -1, vy: 0 } as never;
  await act(async () => {
    config.onPanResponderGrant?.(event, gesture);
    config.onPanResponderMove?.(event, gesture);
    config.onPanResponderRelease?.(event, gesture);
  });
  expect(fetchPage).toHaveBeenCalledTimes(2);
  expect(fetchPage.mock.calls[1][1]?.beforeAttachmentId).toBe('b');
  expect(view.getByText('50 / 50')).toBeTruthy();
  expect(view.getByTestId(/original-c.jpg$/)).toBeTruthy();
});

it.each([false, true])('merges a delayed first page without replacing the swipe cursor (more: %s)', async more => {
  const fetchPage = jest.mocked(getConversationAttachments).mockReset();
  let release!: (value: typeof latestPage) => void;
  fetchPage.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce(more ? earlierPage : { items: [], has_more: false, next_before_attachment_id: null })
    .mockResolvedValueOnce({ items: [], has_more: false, next_before_attachment_id: null });
  mockReduced.mockReturnValue(true);
  const view = await renderGallery();
  await fireEvent.press(view.getByLabelText('Снимок из диалога'));
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  expect(fetchPage.mock.calls[1][1]?.beforeAttachmentId).toBe('b');
  await act(async () => { release(latestPage); });
  expect(view.getByText(more ? '50 / 50' : '49 / 49')).toBeTruthy();
  expect(fetchPage).toHaveBeenCalledTimes(2);
  if (!more) expect(view.queryByLabelText('Следующее фото')).toBeNull();
  await fireEvent.press(view.getByLabelText('Предыдущее фото'));
  if (more) expect(fetchPage.mock.calls[2][1]?.beforeAttachmentId).toBe('c');
  else expect(fetchPage).toHaveBeenCalledTimes(2);
});

it('does not jump to a late neighbour after closing and reopening a calendar day', async () => {
  const fetchPage = jest.mocked(getConversationAttachments).mockReset();
  let finish!: (value: typeof earlierPage) => void;
  fetchPage.mockResolvedValueOnce(latestPage).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  mockReduced.mockReturnValue(true);
  const view = await renderGallery();
  await fireEvent.press(view.getByLabelText('Снимок из диалога'));
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  await fireEvent.press(view.getByLabelText('Закрыть просмотр'));
  await fireEvent.press(view.getByLabelText('Снимок за январь'));
  await act(async () => { finish(earlierPage); });
  expect(view.getByTestId(/original-a.jpg$/)).toBeTruthy();
  expect(view.queryByLabelText('Следующее фото')).toBeNull();
  expect(fetchPage).toHaveBeenCalledTimes(2);
});

it('waits for the incoming slot to mount and the animation to finish before changing the current photo', async () => {
  const fetchPage = jest.mocked(getConversationAttachments).mockReset();
  fetchPage.mockResolvedValueOnce(latestPage).mockResolvedValueOnce(earlierPage);
  let finish!: (result: { finished: boolean }) => void;
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: callback => { finish = callback || (() => {}); }, stop: jest.fn(), reset: jest.fn(),
  }));
  const view = await renderGallery();
  await fireEvent.press(view.getByLabelText('Снимок из диалога'));
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  expect(view.getByText('49 / 50')).toBeTruthy();
  expect(view.getByTestId(/preview-c.jpg$/, { includeHiddenElements: true })).toBeTruthy();
  await act(async () => { finish({ finished: true }); });
  expect(view.getByText('50 / 50')).toBeTruthy();
  expect(fetchPage).toHaveBeenCalledTimes(2);
});

it('does not undo a move back to a newer photo while an earlier page is loading', async () => {
  const fetchPage = jest.mocked(getConversationAttachments).mockReset();
  let finish!: (value: typeof earlierPage) => void;
  fetchPage.mockResolvedValueOnce(latestPage).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  mockReduced.mockReturnValue(true);
  const view = await renderGallery();
  await fireEvent.press(view.getByLabelText('Снимок из диалога'));
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  await fireEvent.press(view.getByLabelText('Предыдущее фото'));
  expect(view.getByText('48 / 49')).toBeTruthy();
  await act(async () => { finish(earlierPage); });
  expect(view.getByText('48 / 50')).toBeTruthy();
  expect(fetchPage).toHaveBeenCalledTimes(2);
});

it.each(['b', 'new-47'])('stops at repeated manifest cursor %s without moving to the same photo', async cursor => {
  const fetchPage = jest.mocked(getConversationAttachments).mockReset();
  fetchPage.mockResolvedValueOnce(latestPage).mockResolvedValueOnce({
    items: cursor === 'b' ? [] : latestPage.items, has_more: true, next_before_attachment_id: cursor,
  });
  const view = await renderGallery();
  await fireEvent.press(view.getByLabelText('Снимок из диалога'));
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  expect(view.getByText('49 / 49')).toBeTruthy();
  expect(view.queryByLabelText('Следующее фото')).toBeNull();
  expect(fetchPage).toHaveBeenCalledTimes(2);
});

it('keeps the Android dialog open as neighbouring photos arrive and resets its transition on the next opening', async () => {
  const fetchPage = jest.mocked(getConversationAttachments).mockReset();
  let resolve!: (value: typeof latestPage) => void;
  fetchPage.mockImplementationOnce(() => new Promise<typeof latestPage>((done) => { resolve = done; }));
  const view = await renderGallery();
  const target = { getBoundingClientRect: jest.fn(() => ({ x: 24, y: 120, width: 140, height: 100 })) };
  rememberPhotoOrigin(items[1].attachment, target);
  await fireEvent.press(view.getByLabelText('Снимок из диалога'));
  expect(view.getByTestId('chat-media-modal').props.animationType).toBe('none');
  await act(async () => { resolve(latestPage); });
  expect(view.getByText('49 / 49')).toBeTruthy();
  // Android recreates its native dialog if this prop changes while visible.
  expect(view.getByTestId('chat-media-modal').props.animationType).toBe('none');
  target.getBoundingClientRect.mockReturnValue({ x: 24, y: -300, width: 140, height: 100 });
  await fireEvent.press(view.getByLabelText('Закрыть просмотр'));
  await fireEvent.press(view.getByLabelText('Снимок за январь'));
  expect(view.getByTestId('chat-media-modal').props.animationType).toBe('fade');
});

it('opens a tapped photo even when its native thumbnail is detached before measurement', async () => {
  const view = await renderGallery();
  rememberPhotoOrigin(items[0].attachment, { getBoundingClientRect: () => { throw new Error('detached'); } });
  await fireEvent.press(view.getByLabelText('Снимок за январь'));
  expect(view.getByTestId(/preview-a.jpg$/)).toBeTruthy();
  await fireEvent.press(view.getByLabelText('Закрыть просмотр'));
  expect(view.queryByTestId('chat-media-modal')).toBeNull();
});

it('closes the viewer if the thumbnail detaches while viewing the photo', async () => {
  const target = { getBoundingClientRect: jest.fn(() => ({ x: 24, y: 120, width: 140, height: 100 })) };
  rememberPhotoOrigin(items[0].attachment, target);
  const onClose = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} onClose={onClose} />);
  target.getBoundingClientRect.mockImplementation(() => { throw new Error('detached'); });
  await fireEvent.press(view.getByLabelText('Закрыть просмотр'));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('skips the return flight if the original photo has scrolled off screen', async () => {
  const target = { getBoundingClientRect: jest.fn(() => ({ x: 24, y: 120, width: 140, height: 100 })) };
  rememberPhotoOrigin(items[0].attachment, target);
  const onClose = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} onClose={onClose} />);
  expect(view.getByTestId('chat-media-modal').props.animationType).toBe('none');
  target.getBoundingClientRect.mockReturnValue({ x: 24, y: -300, width: 140, height: 100 });
  await fireEvent.press(view.getByLabelText('Закрыть просмотр'));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('updates the visible zoom action and resets zoom on a second activation', async () => {
  mockReduced.mockReturnValue(true);
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} />);
  await fireEvent.press(view.getByLabelText('Увеличить фото'));
  expect(view.getByLabelText('Уменьшить фото')).toBeTruthy();
  await fireEvent.press(view.getByLabelText('Уменьшить фото'));
  expect(view.getByLabelText('Увеличить фото')).toBeTruthy();
});

it('keeps neighbouring previews off screen while panning a zoomed photo', async () => {
  mockReduced.mockReturnValue(true);
  const responder = jest.spyOn(PanResponder, 'create');
  const onChange = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} item={items[1]} items={items} onChange={onChange} />);
  const stage = view.getByTestId('chat-media-viewer-stage');
  await fireEvent(stage, 'layout', { nativeEvent: { layout: { width: 320, height: 600 } } });
  await fireEvent(view.getByTestId(/preview-b.jpg$/), 'load', { nativeEvent: { source: { width: 640, height: 480 } } });
  await fireEvent.press(view.getByLabelText('Увеличить фото'));
  const config = responder.mock.calls[responder.mock.calls.length - 1][0];
  const event = { nativeEvent: { touches: [{}] } } as never;
  const gesture = { dx: -90, dy: 0, vx: -1, vy: 0 } as never;
  await act(async () => {
    config.onPanResponderGrant?.(event, gesture);
    config.onPanResponderMove?.(event, gesture);
    config.onPanResponderRelease?.(event, gesture);
  });
  const positions = stage.children.map(slot => typeof slot === 'string' ? null
    : StyleSheet.flatten(slot.props.style).transform[0].translateX);
  expect(positions).toEqual([-320, -90, 320]);
  expect(onChange).not.toHaveBeenCalled();
});

it('does not steal the video scrub gesture and keeps explicit navigation available', async () => {
  const responder = jest.spyOn(PanResponder, 'create');
  const video = { ...items[0], attachment: { ...items[0].attachment, kind: 'video' as const, mime_type: 'video/mp4' } };
  const view = await render(<ChatMediaViewer {...actions} item={video} items={[video, items[1]]} onChange={jest.fn()} />);
  const config = responder.mock.calls[responder.mock.calls.length - 1][0];
  const event = { nativeEvent: { touches: [{}, {}] } } as never;
  const gesture = { dx: 120, dy: 10 } as never;
  expect(config.onStartShouldSetPanResponder?.(event, gesture)).toBe(false);
  expect(config.onMoveShouldSetPanResponder?.(event, gesture)).toBe(false);
  expect(config.onMoveShouldSetPanResponderCapture?.(event, gesture)).toBe(false);
  expect(view.getByLabelText('Следующее фото')).toBeTruthy();
});

it('keeps toolbar geometry when hiding chrome and supports double-tap zoom out', async () => {
  jest.useFakeTimers();
  mockReduced.mockReturnValue(true);
  const responder = jest.spyOn(PanResponder, 'create');
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} />);
  const tap = async () => {
    const config = responder.mock.calls[responder.mock.calls.length - 1][0];
    const event = { nativeEvent: { touches: [], locationX: 100, locationY: 100 } } as never;
    const gesture = { dx: 0, dy: 0, vx: 0, vy: 0 } as never;
    await act(async () => { config.onPanResponderGrant?.(event, gesture); config.onPanResponderRelease?.(event, gesture); });
  };
  await tap();
  await act(async () => { jest.advanceTimersByTime(300); });
  const hiddenTop = view.getByTestId('chat-media-top-bar', { includeHiddenElements: true });
  const hiddenActions = view.getByTestId('chat-media-actions', { includeHiddenElements: true });
  expect(hiddenTop).toHaveStyle({ opacity: 0 });
  expect(hiddenActions.props.pointerEvents).toBe('none');
  expect(hiddenActions.props.importantForAccessibility).toBe('no-hide-descendants');
  await tap();
  await act(async () => { jest.advanceTimersByTime(300); });
  await fireEvent.press(view.getByLabelText('Увеличить фото'));
  await tap();
  await act(async () => { jest.advanceTimersByTime(100); });
  await tap();
  expect(view.getByLabelText('Увеличить фото')).toBeTruthy();
});

it('cancels an in-flight page transition on rotation and permits the next navigation', async () => {
  let finish: (result: { finished: boolean }) => void = () => {};
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({ start: (callback) => { finish = callback || (() => {}); }, stop: jest.fn(), reset: jest.fn() }));
  const onChange = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} items={items} onChange={onChange} />);
  await fireEvent(view.getByTestId('chat-media-viewer-stage'), 'layout', { nativeEvent: { layout: { width: 320, height: 600 } } });
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  const oldFinish = finish;
  await fireEvent(view.getByTestId('chat-media-viewer-stage'), 'layout', { nativeEvent: { layout: { width: 600, height: 320 } } });
  await act(async () => { oldFinish({ finished: true }); });
  expect(onChange).not.toHaveBeenCalled();
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  await act(async () => { finish({ finished: true }); });
  expect(onChange).toHaveBeenCalledWith(items[1]);
});

it('does not snap the old frame to the center before committing the next photo', async () => {
  let finish: (result: { finished: boolean }) => void = () => {};
  let outgoing: Animated.Value | undefined;
  jest.spyOn(Animated, 'timing').mockImplementation((value, config) => ({
    start: (callback) => {
      outgoing = value as Animated.Value;
      outgoing.setValue(Number(config.toValue));
      finish = callback || (() => {});
    }, stop: jest.fn(), reset: jest.fn(),
  }));
  const onChange = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} items={items} onChange={onChange} />);
  await fireEvent(view.getByTestId('chat-media-viewer-stage'), 'layout', { nativeEvent: { layout: { width: 320, height: 640 } } });
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  expect(Animated.timing).toHaveBeenCalledTimes(1);
  await act(async () => { finish({ finished: true }); });
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange).toHaveBeenCalledWith(items[1]);
  expect((outgoing as unknown as { __getValue(): number }).__getValue()).toBe(-320);
  await view.rerender(<ChatMediaViewer {...actions} item={items[1]} items={items} onChange={onChange} />);
  const transform = StyleSheet.flatten(view.getByTestId('chat-media-current-slot').props.style).transform as { translateX: number }[];
  expect(transform[0].translateX).toBe(0);
  expect(view.getByText('2 / 3')).toBeTruthy();
});

it('ignores completion of an old swipe after the viewer switches to another photo', async () => {
  let finish: (result: { finished: boolean }) => void = () => {};
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({ start: (callback) => { finish = callback || (() => {}); }, stop: jest.fn(), reset: jest.fn() }));
  const onChange = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} items={items} onChange={onChange} />);
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  await view.rerender(<ChatMediaViewer {...actions} item={items[2]} items={items} onChange={onChange} />);
  await act(async () => { finish({ finished: true }); });
  expect(onChange).not.toHaveBeenCalled();
  expect(view.getByText('3 / 3')).toBeTruthy();
});

it('does not open a removed gallery item when its pending swipe completes', async () => {
  let finish: (result: { finished: boolean }) => void = () => {};
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({ start: (callback) => { finish = callback || (() => {}); }, stop: jest.fn(), reset: jest.fn() }));
  const onChange = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} items={items} onChange={onChange} />);
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  await view.rerender(<ChatMediaViewer {...actions} item={items[0]} items={[items[0], items[2]]} onChange={onChange} />);
  await act(async () => { finish({ finished: true }); });
  expect(onChange).not.toHaveBeenCalled();
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  await act(async () => { finish({ finished: true }); });
  expect(onChange).toHaveBeenCalledWith(items[2]);
});

it.each(['button', 'hardware back'])('cancels swipe completion immediately on %s even before the parent unmounts the viewer', async (closeAction) => {
  let finish: (result: { finished: boolean }) => void = () => {};
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({ start: (callback) => { finish = callback || (() => {}); }, stop: jest.fn(), reset: jest.fn() }));
  const onChange = jest.fn();
  const onClose = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} onClose={onClose} item={items[0]} items={items} onChange={onChange} />);
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  if (closeAction === 'button') await fireEvent.press(view.getByLabelText('Закрыть просмотр'));
  else await fireEvent(view.getByTestId('chat-media-modal'), 'requestClose');
  await act(async () => { finish({ finished: true }); });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onChange).not.toHaveBeenCalled();
});

it('changes pages without animation with reduced motion', async () => {
  mockReduced.mockReturnValue(true);
  const onChange = jest.fn();
  const timing = jest.spyOn(Animated, 'timing');
  const view = await render(<ChatMediaViewer {...actions} item={items[1]} items={items} onChange={onChange} />);
  await fireEvent.press(view.getByLabelText('Предыдущее фото'));
  expect(onChange).toHaveBeenCalledWith(items[0]);
  expect(timing).not.toHaveBeenCalled();
});

it('updates current top, bottom and side insets without replacing the selected photo', async () => {
  const props = { ...actions, item: items[0], items, onChange: jest.fn() };
  const view = await render(<SafeAreaInsetsContext.Provider value={{ top: 60, bottom: 34, left: 0, right: 0 }}><ChatMediaViewer {...props} /></SafeAreaInsetsContext.Provider>);
  expect(view.getByTestId('chat-media-safe-area')).toHaveStyle({ paddingTop: 60, paddingBottom: 34 });
  await view.rerender(<SafeAreaInsetsContext.Provider value={{ top: 0, bottom: 0, left: 44, right: 20 }}><ChatMediaViewer {...props} /></SafeAreaInsetsContext.Provider>);
  expect(view.getByTestId('chat-media-safe-area')).toHaveStyle({ paddingTop: 0, paddingBottom: 12, paddingLeft: 44, paddingRight: 20 });
  expect(props.onChange).not.toHaveBeenCalled();
});


it('shows variant-only photos, an original-only photo and a video poster in the strip', async () => {
  const frames = [
    { ...items[0], attachment: { ...items[0].attachment, preview_url: undefined, variant_urls: { thumbnail: '/api/v1/chat/tiny.jpg' } } },
    { ...items[1], attachment: { ...items[1].attachment, preview_url: undefined } },
    { ...items[2], attachment: { ...items[2].attachment, kind: 'video' as const, mime_type: 'video/mp4', preview_url: undefined,
      original_url: '/api/v1/chat/movie.mp4', variant_urls: { poster: '/api/v1/chat/poster.jpg' } } },
  ];
  const view = await render(<ChatMediaViewer {...actions} item={frames[1]} items={frames} onChange={jest.fn()} />);
  expect(view.getByTestId(/^thumbnail:.*tiny.jpg:strip$/)).toBeTruthy();
  expect(view.getByTestId(/^thumbnail:.*original-b.jpg:strip$/)).toBeTruthy();
  expect(view.getByTestId(/^thumbnail:.*poster.jpg:strip$/)).toBeTruthy();
  expect(view.queryByTestId(/movie.mp4:strip$/)).toBeNull();
});

it('uses the server thumb, then the preview and finally the active original when a variant is unavailable', async () => {
  const file = '/api/v1/chat/messages/42/attachments/7/file?inline=1';
  const frame = { ...items[0], attachment: { ...items[0].attachment, preview_url: undefined, original_url: file,
    variant_urls: { thumb: `${file}&variant=thumb`, preview: `${file}&variant=preview` } } };
  const viewer = () => <ChatMediaViewer {...actions} item={frame} items={[frame, items[1]]} onChange={jest.fn()} />;
  const view = await render(viewer());
  expect(view.getByTestId(/^thumbnail:.*variant=thumb:strip$/)).toBeTruthy();
  mockImageFailures.add('thumb');
  await view.rerender(viewer());
  expect(view.getByTestId(/^thumbnail:.*variant=preview:strip$/)).toBeTruthy();
  mockImageFailures.add('preview');
  await view.rerender(viewer());
  expect(view.getByTestId(/^thumbnail:.*file\?inline=1:strip$/)).toBeTruthy();
  expect(view.queryByTestId(/^thumbnail:.*original-b.jpg:strip$/)).toBeNull();
});

it('opens the selected thumbnail directly even when it is not the adjacent frame', async () => {
  const onChange = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} items={items} onChange={onChange} />);
  await fireEvent.press(view.getByLabelText('Фото 3 из 3'));
  expect(onChange).toHaveBeenCalledWith(items[2]);
});

it('keeps the decoded adjacent preview mounted when it becomes the current photo', async () => {
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} items={items} onChange={jest.fn()} />);
  const uri = items[1].attachment.preview_url;
  expect(mockImageMount.mock.calls.filter(([value]) => value.endsWith(uri))).toHaveLength(1);
  await view.rerender(<ChatMediaViewer {...actions} item={items[1]} items={items} onChange={jest.fn()} />);
  expect(mockImageUnmount.mock.calls.filter(([value]) => value.endsWith(uri))).toHaveLength(0);
  expect(mockImageMount.mock.calls.filter(([value]) => value.endsWith(uri))).toHaveLength(1);
  await view.rerender(<ChatMediaViewer {...actions} item={items[0]} items={items} onChange={jest.fn()} />);
  expect(mockImageMount.mock.calls.filter(([value]) => value.endsWith(uri))).toHaveLength(1);
});


it('renders local pending photos in the viewer while offline', async () => {
  const local = { ...items[0], attachment: { ...items[0].attachment, id: 'pending-attachment:1', local_uri: 'file:///pending.jpg', preview_url: undefined, original_url: undefined } };
  await render(<ChatMediaViewer {...actions} item={local} />);
  expect(mockImageMount).toHaveBeenCalledWith('file:///pending.jpg');
});

it('unlocks paging after the parent commits the next photo', async () => {
  mockReduced.mockReturnValue(true);
  const onChange = jest.fn();
  const view = await render(<ChatMediaViewer {...actions} item={items[0]} items={items} onChange={onChange} />);
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  await view.rerender(<ChatMediaViewer {...actions} item={items[1]} items={items} onChange={onChange} />);
  await fireEvent.press(view.getByLabelText('Следующее фото'));
  expect(onChange.mock.calls.map(([item]) => item.attachment.id)).toEqual(['b', 'c']);
});
