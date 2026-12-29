import { act, render } from '@testing-library/react-native';
import { Dimensions, Text } from 'react-native';
import type { PanGesture } from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';
import { ChatInteractiveBackGesture } from './ChatInteractiveBackGesture';

let mockGesture: PanGesture;
let mockReduced = false;
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ gesture, children }: { gesture: PanGesture; children: React.ReactNode }) => {
    mockGesture = gesture;
    return children;
  },
}));

afterEach(() => {
  mockReduced = false;
  jest.restoreAllMocks();
});

async function swipe(translationX: number, velocityX: number, success: boolean) {
  const pan = mockGesture.handlers;
  const event = { translationX, velocityX } as never;
  await act(async () => {
    pan.onUpdate?.(event);
    pan.onEnd?.(event, success);
    pan.onFinalize?.(event, success);
  });
}

it.each([false, true])('respects cancelled and slow gestures even with reduced motion = %s', async reduced => {
  mockReduced = reduced;
  const back = jest.fn();
  await render(<ChatInteractiveBackGesture onBack={back}><Text>Диалог</Text></ChatInteractiveBackGesture>);
  const longDrag = Dimensions.get('window').width * 0.45;
  for (let i = 0; i < 10; i++) {
    await swipe(longDrag, 850, false);
    await swipe(42, 80, true);
  }
  expect(back).not.toHaveBeenCalled();
  await swipe(longDrag, 80, true);
  expect(back).toHaveBeenCalledTimes(1);
});

it('restores a displaced thread only if it stays mounted past the navigation timeout', async () => {
  jest.useFakeTimers();
  try {
    const back = jest.fn(() => true);
    const spring = jest.spyOn(Reanimated, 'withSpring');
    const view = await render(<ChatInteractiveBackGesture onBack={back}><Text>Диалог</Text></ChatInteractiveBackGesture>);
    await swipe(160, 850, true);
    expect(spring).not.toHaveBeenCalled();
    await act(async () => { jest.advanceTimersByTime(700); });
    expect(spring).toHaveBeenCalledTimes(1);
    expect(back).toHaveBeenCalledTimes(1);
    await swipe(160, 850, true);
    await view.unmount();
    await act(async () => { jest.advanceTimersByTime(700); });
    expect(spring).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});

it('hands quick flicks to the navigator immediately without a second exit animation', async () => {
  const back = jest.fn(() => true);
  const timing = jest.spyOn(Reanimated, 'withTiming');
  const spring = jest.spyOn(Reanimated, 'withSpring');
  await render(<ChatInteractiveBackGesture onBack={back}><Text>Диалог</Text></ChatInteractiveBackGesture>);
  for (let i = 0; i < 10; i++) await swipe(42, 850, true);
  expect(back).toHaveBeenCalledTimes(10);
  expect(timing).not.toHaveBeenCalled();
  expect(spring).not.toHaveBeenCalled();
  back.mockReturnValue(false);
  await swipe(42, 850, true);
  expect(spring).toHaveBeenCalledTimes(1);
});
