import { act, fireEvent, render } from '@testing-library/react-native';
import { Dimensions, StyleSheet } from 'react-native';
import { ChatBubble } from './ChatBubble';
import { ChatBubblePhoto } from './ChatBubblePhoto';

const mockChatImage = jest.fn();
jest.mock('./ChatAuthenticatedImage', () => {
  const React = require('react');
  const { Image } = require('react-native');
  return {
    ChatAuthenticatedImage: (props: { onLoad?: (event: unknown) => void }) => {
      mockChatImage(props);
      return React.createElement(Image, { testID: 'chat-auth-image', onLoad: props.onLoad });
    },
  };
});

beforeEach(() => mockChatImage.mockClear());

it('still resizes a portrait when a text message gains a photo and window height changes', async () => {
  const original = Dimensions.get('window');
  const window = { ...original, width: 400, height: 800, fontScale: 1 };
  Dimensions.set({ window });
  try {
    const message = { id: 'm1', conversation_id: 'c1', sender_user_id: 1, body_text: 'Снимок' };
    const view = await render(<ChatBubble isOwn message={message} />);
    await view.rerender(<ChatBubble isOwn message={{ ...message, attachments: [{
      id: 'pending-attachment:c1:0', kind: 'image', file_name: 'photo.jpg', mime_type: 'image/jpeg', local_uri: 'file:///cache/photo.jpg',
    }] }} />);
    await fireEvent(view.getByTestId('chat-auth-image'), 'load', { nativeEvent: { source: { width: 100, height: 200 } } });
    const height = () => StyleSheet.flatten(view.getByTestId('chat-photo-frame').props.style).height;
    const expanded = height();
    await act(async () => { Dimensions.set({ window: { ...window, height: 480 } }); });
    expect(height()).toBeLessThan(expanded);
    await act(async () => { Dimensions.set({ window }); });
    expect(height()).toBe(expanded);
    await view.unmount();
  } finally {
    await act(async () => { Dimensions.set({ window: original }); });
  }
});

it('keeps the reserved photo frame when a local preview becomes a server attachment', async () => {
  const view = await render(<ChatBubblePhoto uri="file://preview.jpg" maxWidth={300} maxHeight={240} radius={14} />);
  const before = StyleSheet.flatten(view.getByTestId('chat-photo-frame').props.style);
  await view.rerender(<ChatBubblePhoto uri="https://example.invalid/image" maxWidth={300} maxHeight={240} radius={14} />);
  const after = StyleSheet.flatten(view.getByTestId('chat-photo-frame').props.style);
  expect(after.width).toBe(before.width);
  expect(after.height).toBe(before.height);
});

it('resets dimensions for a replacement image and ignores a late load from the old image', async () => {
  const view = await render(<ChatBubblePhoto uri="file://old.jpg" maxWidth={300} maxHeight={240} radius={14} />);
  const initial = StyleSheet.flatten(view.getByTestId('chat-photo-frame').props.style);
  await act(async () => {
    fireEvent(view.getByTestId('chat-auth-image'), 'load', { nativeEvent: { source: { width: 100, height: 200 } } });
  });
  const portrait = StyleSheet.flatten(view.getByTestId('chat-photo-frame').props.style);
  expect([portrait.width, portrait.height]).not.toEqual([initial.width, initial.height]);
  const oldOnLoad = mockChatImage.mock.calls.at(-1)?.[0].onLoad;

  await view.rerender(<ChatBubblePhoto uri="file://new.jpg" maxWidth={300} maxHeight={240} radius={14} />);
  const replacement = StyleSheet.flatten(view.getByTestId('chat-photo-frame').props.style);
  expect([replacement.width, replacement.height]).toEqual([initial.width, initial.height]);

  await act(async () => {
    oldOnLoad?.({ nativeEvent: { source: { width: 100, height: 200 } } });
  });
  const afterLateLoad = StyleSheet.flatten(view.getByTestId('chat-photo-frame').props.style);
  expect([afterLateLoad.width, afterLateLoad.height]).toEqual([initial.width, initial.height]);
});
