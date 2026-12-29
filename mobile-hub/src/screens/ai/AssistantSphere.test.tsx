import { createContext } from 'react';
import { render } from '@testing-library/react-native';
import { cancelAnimation, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { AssistantSphere } from './AssistantSphere';

const mockActive = createContext(true);
jest.mock('../../components/ui/useMotionActive', () => ({
  useMotionActive: () => require('react').useContext(mockActive),
}));

// Keep one rotation value per mount. Tests advance its angle in place as the
// native driver would between React renders.
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  Easing: { linear: (t: number) => t },
  useSharedValue: jest.fn((value: number) => require('react').useRef({ value }).current),
  useAnimatedStyle: jest.fn((project: () => object) => project()),
  withTiming: jest.fn((end: number) => end),
  withRepeat: (end: number) => end,
  cancelAnimation: jest.fn(),
}));

beforeEach(() => { jest.clearAllMocks(); });

it('keeps the existing particle projections across ten same-phase screen updates', async () => {
  const view = await render(<AssistantSphere phase="bootstrap" />);
  expect(useAnimatedStyle).toHaveBeenCalledTimes(44);
  jest.mocked(useAnimatedStyle).mockClear();
  for (let i = 0; i < 10; i++) await view.rerender(<AssistantSphere phase="bootstrap" />);
  expect(view.getByTestId('opencode-sphere-bootstrap')).toBeTruthy();
  expect(useAnimatedStyle).not.toHaveBeenCalled();
  expect(cancelAnimation).not.toHaveBeenCalled();
  expect(withTiming).toHaveBeenCalledTimes(1);
});

it('changes speed from the current angle, pauses offscreen and resumes in the same phase', async () => {
  const scene = (active: boolean, phase: 'bootstrap' | 'opencode') => (
    <mockActive.Provider value={active}><AssistantSphere phase={phase} /></mockActive.Provider>
  );
  const view = await render(scene(true, 'bootstrap'));
  const turn = jest.mocked(useSharedValue).mock.results[0].value;
  expect(withTiming).toHaveBeenCalledWith(Math.PI * 2, expect.objectContaining({ duration: 6800 }));
  turn.value = 1.25;
  await view.rerender(scene(true, 'opencode'));
  expect(view.getByTestId('opencode-sphere-opencode')).toBeTruthy();
  expect(cancelAnimation).toHaveBeenCalledTimes(1);
  expect(withTiming).toHaveBeenLastCalledWith(1.25 + Math.PI * 2, expect.objectContaining({ duration: 3900 }));
  turn.value = 2.5;
  await view.rerender(scene(false, 'opencode'));
  expect(cancelAnimation).toHaveBeenCalledTimes(2);
  expect(withTiming).toHaveBeenCalledTimes(2);
  await view.rerender(scene(true, 'opencode'));
  expect(withTiming).toHaveBeenCalledTimes(3);
  expect(withTiming).toHaveBeenLastCalledWith(2.5 + Math.PI * 2, expect.objectContaining({ duration: 3900 }));
  await view.unmount();
  expect(cancelAnimation).toHaveBeenCalledTimes(3);
});
