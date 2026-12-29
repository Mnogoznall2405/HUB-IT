import { act, fireEvent, render } from '@testing-library/react-native';
import type { PanGesture } from 'react-native-gesture-handler';
import { Animated } from 'react-native';
import { NativeToastHost, showNativeToast } from './nativeToast';

jest.mock('../accessibility/useReducedMotion', () => ({ useReducedMotion: () => false }));
let mockPan: PanGesture;
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ gesture, children }: { gesture: PanGesture; children: React.ReactNode }) => {
    mockPan = gesture;
    return children;
  },
}));

it('keeps short or cancelled swipes, dismisses a full swipe and offers an accessible close', async () => {
  const view = await render(<NativeToastHost />);
  await act(async () => { showNativeToast('Скачано'); });
  const swipe = (translationX: number, success: boolean) => act(async () => {
    const event = { translationX, velocityX: 0 } as never;
    mockPan.handlers.onUpdate?.(event);
    mockPan.handlers.onEnd?.(event, success);
  });
  await swipe(14, true);
  await swipe(160, false);
  expect(view.getByText('Скачано')).toBeTruthy();
  await swipe(-170, true);
  expect(view.queryByText('Скачано')).toBeNull();
  await act(async () => { showNativeToast('Сохранено'); });
  await fireEvent.press(view.getByLabelText('Скрыть уведомление'));
  expect(view.queryByText('Сохранено')).toBeNull();
});

it('gives a repeated notification a full lifetime and ignores a late fade callback', async () => {
  jest.useFakeTimers();
  let finish: ((result: { finished: boolean }) => void) | undefined;
  jest.spyOn(Animated, 'timing').mockImplementation((_, options) => ({
    start: (done) => { if (options.toValue === 0) finish = done; },
    stop: jest.fn(), reset: jest.fn(),
  }));
  try {
    const view = await render(<NativeToastHost />);
    await act(async () => { showNativeToast('Сохранено'); });
    await act(async () => { jest.advanceTimersByTime(2600); });
    expect(finish).toBeDefined();
    const first = finish!;
    await act(async () => { showNativeToast('Сохранено'); });
    await act(async () => { first({ finished: true }); });
    expect(view.getByText('Сохранено')).toBeTruthy();
    await act(async () => { jest.advanceTimersByTime(2600); });
    await act(async () => { finish!({ finished: true }); });
    expect(view.queryByText('Сохранено')).toBeNull();
  } finally {
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});
