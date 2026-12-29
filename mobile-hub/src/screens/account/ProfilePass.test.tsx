import { render } from '@testing-library/react-native';
import { Platform, StyleSheet, Text } from 'react-native';
import { ProfilePass } from './ProfilePass';

type Sample = { x: number; y: number; z: number };
const mockSensor = { value: { x: 0, y: 0, z: 0 } };
let mockTick: (() => void) | undefined;
let mockMotion = true;
const mockSpring = jest.fn((target: number) => target);
jest.mock('../../components/ui/useMotionActive', () => ({
  useMotionActive: (enabled: boolean) => enabled && mockMotion,
}));
// Keep the last reading across sensor subscriptions, like a cached sensor.
// Rerendering samples the card's live transform after each group of readings.
jest.mock('react-native-reanimated', () => {
  const React = require('react');
  return {
    __esModule: true,
    default: { View: require('react-native').View },
    SensorType: { GRAVITY: 1 },
    useAnimatedSensor: () => ({ sensor: mockSensor }),
    useSharedValue: (value: unknown) => React.useRef({ value }).current,
    useAnimatedStyle: (read: () => unknown) => read(),
    useAnimatedReaction: (read: () => Sample, react: (value: Sample, previous: Sample | null) => void) => {
      React.useLayoutEffect(() => {
        let previous: Sample | null = null;
        mockTick = () => {
          const sample = read();
          react(sample, previous);
          previous = sample;
        };
        mockTick();
        return () => { mockTick = undefined; };
      }, []);
    },
    withSpring: (target: number) => mockSpring(target),
    cancelAnimation: jest.fn(),
  };
});

const os = Platform.OS;
beforeEach(() => {
  Platform.OS = 'android';
  mockSensor.value = { x: 0, y: 0, z: 0 };
  mockMotion = true;
  mockSpring.mockClear();
});
afterEach(() => { Platform.OS = os; });

function sample(x: number, y: number, z: number) {
  mockSensor.value = { x, y, z };
  mockTick?.();
}

async function openPass() {
  const card = (enabled: boolean) => <ProfilePass enabled={enabled} onLayout={jest.fn()}>
    <Text>Пропуск</Text>
  </ProfilePass>;
  const view = await render(card(true));
  return async (enabled = true) => {
    await view.rerender(card(enabled));
    const transform = StyleSheet.flatten(view.getByTestId('profile-pass').props.style).transform;
    return [parseFloat(transform[1].rotateY), parseFloat(transform[2].rotateX)];
  };
}

it.each(['scroll', 'reduced motion'])('starts neutral after %s and recalibrates from a fresh reading', async reason => {
  const angles = await openPass();
  sample(0, 9.81, 0);
  sample(2, 9.4, 1);
  expect((await angles())[0]).toBeGreaterThan(0);
  mockMotion = reason === 'scroll';
  expect(await angles(reason !== 'scroll')).toEqual([0, 0]);
  mockMotion = true;
  expect(await angles()).toEqual([0, 0]);
  sample(-3, 8, 4);
  expect(await angles()).toEqual([0, 0]);
  sample(-2, 8, 4);
  expect((await angles())[0]).toBeGreaterThan(0);
});

it('keeps the settled pose on sensor noise and ignores invalid gravity readings', async () => {
  const angles = await openPass();
  sample(0, 9.81, 0);
  sample(2, 9.4, 1);
  const settled = await angles();
  expect(settled[0]).toBeGreaterThan(0);
  for (let i = 0; i < 20; i++) sample(2 + (i % 2) * 0.01, 9.4, 1);
  sample(NaN, 0, 1);
  sample(0, 0, 0);
  sample(1e30, -1e30, 0);
  expect(await angles()).toEqual(settled);
  expect(mockSpring).toHaveBeenCalledTimes(2);
  sample(0, 9.81, 0);
  expect(await angles()).toEqual([0, 0]);
});
