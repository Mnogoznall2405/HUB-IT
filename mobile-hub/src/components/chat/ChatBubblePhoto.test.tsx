import { act, fireEvent, render } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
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
