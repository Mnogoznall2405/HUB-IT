import { act, fireEvent, render } from '@testing-library/react-native';
import { Animated, PanResponder, Text, type PanResponderCallbacks, type PanResponderGestureState, type GestureResponderEvent } from 'react-native';
import { getFluentTokens } from '../../theme/fluentTokens';
import { NativeMailInboxMessageRow } from './NativeMailInboxRow';
import { NativeMailSwipeRow } from './NativeMailSwipeRow';

let mockReduceMotion = false;
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduceMotion }));
let handlers: PanResponderCallbacks;
const event = {} as GestureResponderEvent;
const gesture = (dx: number, dy = 0) => ({ dx, dy } as PanResponderGestureState);
const base = { isRead: false, canArchive: true, disabled: false, tokens: getFluentTokens('dark') };
beforeEach(() => {
  mockReduceMotion = false;
  jest.spyOn(PanResponder, 'create').mockImplementation((config) => { handlers = config; return { panHandlers: {} }; });
});
afterEach(() => jest.restoreAllMocks());

function startSwipe(dx: number) {
  handlers.onPanResponderGrant?.(event, gesture(0));
  handlers.onPanResponderMove?.(event, gesture(dx));
}

function swipe(dx: number) {
  startSwipe(dx);
  handlers.onPanResponderRelease?.(event, gesture(dx));
}

it('keeps an unavailable side covered on reversal and skips duplicate updates beyond the travel limit', async () => {
  const onAction = jest.fn();
  const moves = jest.spyOn(Animated.Value.prototype, 'setValue');
  await render(<NativeMailSwipeRow {...base} swipeLeft="none" onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  moves.mockClear();
  await act(async () => {
    startSwipe(115);
    for (const dx of [130, 170, 143, 52, -80, -110]) handlers.onPanResponderMove?.(event, gesture(dx));
  });
  expect(moves.mock.calls.map(([x]) => x)).toEqual([104, 52, 0]);
  await act(async () => handlers.onPanResponderRelease?.(event, gesture(-110)));
  expect(onAction).not.toHaveBeenCalled();
});

it('cancels the old swipe if another row temporarily blocks actions before release', async () => {
  const onAction = jest.fn();
  const moves = jest.spyOn(Animated.Value.prototype, 'setValue');
  const row = (disabled: boolean) => <NativeMailSwipeRow {...base} disabled={disabled} onAction={onAction}>
    <Text>Письмо</Text>
  </NativeMailSwipeRow>;
  const view = await render(row(false));
  await act(async () => startSwipe(-90));
  await view.rerender(row(true));
  await view.rerender(row(false));
  await act(async () => handlers.onPanResponderRelease?.(event, gesture(-90)));
  expect(onAction).not.toHaveBeenCalled();
  expect(moves).toHaveBeenLastCalledWith(0);
  await act(async () => swipe(90));
  expect(onAction).toHaveBeenCalledWith('toggle-read');
});

it('stops an interrupted return on the next swipe and when reduced motion is enabled', async () => {
  const stop = jest.fn();
  const spring = jest.spyOn(Animated, 'spring').mockImplementation(() => ({ start: jest.fn(), stop, reset: jest.fn() }));
  const onAction = jest.fn();
  const row = () => <NativeMailSwipeRow {...base} onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>;
  const view = await render(row());
  await act(async () => swipe(32));
  await act(async () => startSwipe(-30));
  expect(stop).toHaveBeenCalledTimes(1);
  await act(async () => handlers.onPanResponderTerminate?.(event, gesture(-30)));
  mockReduceMotion = true;
  await view.rerender(row());
  expect(stop).toHaveBeenCalledTimes(2);
  await act(async () => handlers.onPanResponderRelease?.(event, gesture(-90)));
  expect(onAction).not.toHaveBeenCalled();
  await act(async () => swipe(-90));
  expect(onAction).toHaveBeenCalledWith('archive');
  expect(spring).toHaveBeenCalledTimes(2);
});

it('never commits a destructive action when a second finger joins a swipe', async () => {
  const onAction = jest.fn();
  await render(<NativeMailSwipeRow {...base} canDeleteForever onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  await act(async () => {
    startSwipe(-42);
    handlers.onPanResponderMove?.(event, { ...gesture(-95), numberActiveTouches: 2 });
    handlers.onPanResponderRelease?.(event, gesture(-95));
  });
  expect(onAction).not.toHaveBeenCalled();
});

it('returns cancelled and terminated gestures with a native spring and never sends a diagonal release', async () => {
  const spring = jest.spyOn(Animated, 'spring');
  const onAction = jest.fn();
  await render(<NativeMailSwipeRow {...base} onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  spring.mockClear();
  expect(handlers.onMoveShouldSetPanResponder?.(event, gesture(20, 2))).toBe(true);
  expect(handlers.onMoveShouldSetPanResponder?.(event, gesture(20, 40))).toBe(false);
  await act(async () => {
    startSwipe(80);
    handlers.onPanResponderRelease?.(event, gesture(80, 90));
    swipe(30);
    startSwipe(90);
    handlers.onPanResponderTerminate?.(event, gesture(90, 0));
  });
  expect(onAction).not.toHaveBeenCalled();
  expect(spring).toHaveBeenCalledTimes(3);
  expect(spring).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ toValue: 0, bounciness: 0, useNativeDriver: true }));
});

it('serializes releases until the action settles and allows retry after rejection', async () => {
  let reject!: (error: Error) => void;
  const onAction = jest.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  await render(<NativeMailSwipeRow {...base} onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  await act(async () => {
    swipe(-90);
    handlers.onPanResponderRelease?.(event, gesture(-90));
  });
  expect(onAction).toHaveBeenCalledTimes(1);
  expect(onAction).toHaveBeenLastCalledWith('archive');
  expect(handlers.onMoveShouldSetPanResponder?.(event, gesture(90))).toBe(false);
  await act(async () => reject(new Error('synthetic failure')));
  await act(async () => swipe(90));
  expect(onAction).toHaveBeenCalledTimes(2);
  expect(onAction).toHaveBeenLastCalledWith('toggle-read');
});

it('disables unavailable directions and ignores a release after actions become disabled', async () => {
  const onAction = jest.fn();
  const view = await render(<NativeMailSwipeRow {...base} canArchive={false} onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  expect(handlers.onMoveShouldSetPanResponder?.(event, gesture(-90))).toBe(false);
  await view.rerender(<NativeMailSwipeRow {...base} disabled onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  await act(async () => handlers.onPanResponderRelease?.(event, gesture(90)));
  expect(onAction).not.toHaveBeenCalled();
});

it('maps the left swipe in Trash to the explicit permanent-delete request instead of a silent delete', async () => {
  const onAction = jest.fn();
  await render(<NativeMailSwipeRow {...base} canArchive={false} canDeleteForever onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  await act(async () => swipe(-90));
  expect(onAction).toHaveBeenCalledTimes(1);
  expect(onAction).toHaveBeenLastCalledWith('delete-forever');
});

it('settles immediately with reduced motion while preserving the action', async () => {
  mockReduceMotion = true;
  const spring = jest.spyOn(Animated, 'spring');
  const reset = jest.spyOn(Animated.Value.prototype, 'setValue');
  const onAction = jest.fn();
  await render(<NativeMailSwipeRow {...base} onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  await act(async () => swipe(90));
  expect(spring).not.toHaveBeenCalled();
  expect(reset).toHaveBeenCalledWith(0);
  expect(onAction).toHaveBeenCalledWith('toggle-read');
});

it('keeps the revealed swipe underlay hidden from the accessibility tree', async () => {
  const onAction = jest.fn();
  const view = await render(<NativeMailSwipeRow {...base} onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  const hidden = view.root?.queryAll(
    (node) => node.props?.accessibilityElementsHidden === true
      && node.props?.importantForAccessibility === 'no-hide-descendants',
  ) ?? [];
  expect(hidden.length).toBe(1);
});

it('never captures or releases a gesture while the row is disabled', async () => {
  const onAction = jest.fn();
  await render(<NativeMailSwipeRow {...base} disabled onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  expect(handlers.onMoveShouldSetPanResponder?.(event, gesture(90))).toBe(false);
  expect(handlers.onMoveShouldSetPanResponder?.(event, gesture(-90))).toBe(false);
  await act(async () => handlers.onPanResponderRelease?.(event, gesture(90)));
  expect(onAction).not.toHaveBeenCalled();
});

it('honours configured swipe targets and ignores a direction set to «Выкл.»', async () => {
  const onAction = jest.fn();
  await render(<NativeMailSwipeRow {...base} swipeRight="archive" swipeLeft="none" onAction={onAction}><Text>Письмо</Text></NativeMailSwipeRow>);
  expect(handlers.onMoveShouldSetPanResponder?.(event, gesture(-90))).toBe(false);
  expect(handlers.onMoveShouldSetPanResponder?.(event, gesture(90))).toBe(true);
  await act(async () => swipe(90));
  expect(onAction).toHaveBeenCalledTimes(1);
  expect(onAction).toHaveBeenLastCalledWith('archive');
  await act(async () => handlers.onPanResponderRelease?.(event, gesture(-90)));
  expect(onAction).toHaveBeenCalledTimes(1);
});

it('performs the swipe without opening the letter, then accepts a fresh tap', async () => {
  const item = { id: 'm1', subject: 'Заявка', folder: 'inbox', is_read: false };
  const onAction = jest.fn();
  const onOpen = jest.fn();
  const view = await render(
    <NativeMailInboxMessageRow item={item} selected={false} selectionMode={false}
      tokens={base.tokens} canDelete canArchive canDeleteForever={false}
      showPreview compact={false} actionsDisabled={false} onToggleSelected={jest.fn()}
      onAction={onAction} onOpen={onOpen} />
  );
  const message = view.getByTestId('native-mail-message-m1');
  await act(async () => {
    swipe(90);
  });
  await fireEvent.press(message);
  expect(onAction).toHaveBeenCalledWith(item, 'toggle-read');
  expect(onOpen).not.toHaveBeenCalled();
  handlers.onStartShouldSetPanResponderCapture?.(event, gesture(0));
  await fireEvent.press(message, { nativeEvent: { pageY: 215 } });
  expect(onOpen).toHaveBeenCalledWith(item, 215);
});
