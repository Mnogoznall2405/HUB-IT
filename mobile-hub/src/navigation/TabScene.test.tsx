import { fireEvent, render } from '@testing-library/react-native';
import { useState } from 'react';
import { Animated, TextInput } from 'react-native';
import { TabScene } from './TabScene';

let mockReduced = false;
let mockLowRam = false;
jest.mock('../../modules/hubit-device-health', () => ({ get lowRamDevice() { return mockLowRam; } }));
let mockFocused = true;
jest.mock('expo-router', () => ({ useIsFocused: () => mockFocused }));
jest.mock('../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));

function Draft() {
  const [text, setText] = useState('');
  return <TextInput testID="draft" value={text} onChangeText={setText} />;
}

afterEach(() => {
  jest.restoreAllMocks();
  mockFocused = true;
  mockReduced = false;
  mockLowRam = false;
});

it('keeps content and focus usable without scaling a full screen on low-memory devices', async () => {
  mockLowRam = true;
  const timing = jest.spyOn(Animated, 'timing');
  const last = { current: 'tasks' };
  const view = await render(<TabScene routeKey="mail" last={last}><Draft /></TabScene>);
  await fireEvent.changeText(view.getByTestId('draft'), 'Ответ');
  expect(last.current).toBe('mail');
  expect(view.getByTestId('draft').props.value).toBe('Ответ');
  expect(timing).not.toHaveBeenCalled();
});

it('preserves the draft, interrupts a quick switch and skips startup, same-tab updates and reduced motion', async () => {
  const stop = jest.fn();
  const timing = jest.spyOn(Animated, 'timing').mockReturnValue({
    start: jest.fn(), stop, reset: jest.fn(),
  } as unknown as Animated.CompositeAnimation);
  const last = { current: null as string | null };
  const screen = () => <TabScene routeKey="mail" last={last}><Draft /></TabScene>;
  const view = await render(screen());
  await fireEvent.changeText(view.getByTestId('draft'), 'Черновик');
  expect(timing).not.toHaveBeenCalled();
  mockFocused = false;
  await view.rerender(screen());
  last.current = 'tasks';
  mockFocused = true;
  await view.rerender(screen());
  await view.rerender(screen());
  expect(timing).toHaveBeenCalledTimes(1);
  mockFocused = false;
  await view.rerender(screen());
  expect(stop).toHaveBeenCalledTimes(1);
  last.current = 'chat';
  mockFocused = true;
  mockReduced = true;
  await view.rerender(screen());
  expect(timing).toHaveBeenCalledTimes(1);
  expect(view.getByTestId('draft').props.value).toBe('Черновик');
});
