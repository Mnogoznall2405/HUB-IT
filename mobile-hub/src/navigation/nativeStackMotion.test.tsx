import { act, render } from '@testing-library/react-native';
import { Animated, Dimensions, Platform, Text } from 'react-native';
import { rowOrigin, RowRevealAvatar, rowScreenLayout } from '../components/chat/RowReveal';
import AuthLayout from '../../app/(auth)/_layout';
import TasksLayout from '../../app/(shell)/tasks/_layout';
import MailLayout from '../../app/(shell)/mail/_layout';
import ChatLayout from '../../app/(shell)/chat/_layout';

let mockReduced = false;
let mockLowRam = false;
jest.mock('../../modules/hubit-device-health', () => ({ get lowRamDevice() { return mockLowRam; } }));
const mockTransition = { progress: new Animated.Value(0), closing: new Animated.Value(0), goingForward: new Animated.Value(1) };
jest.mock('react-native-screens', () => ({ useTransitionProgress: () => mockTransition }));
const optionsFor = (options: any, route: object) => typeof options === 'function' ? options({ route }) : options;

it.each(['ios', 'android'] as const)('leaves thread swipes to the guarded chat handler only on iOS (%s)', async (os) => {
  const platform = jest.replaceProperty(Platform, 'OS', os);
  try {
    const stack = await render(<ChatLayout />);
    const { screenOptions } = stack.getByTestId('native-stack').props;
    expect(optionsFor(screenOptions, { name: '[conversationId]' }).gestureEnabled).toBe(os === 'ios' ? false : undefined);
    expect(optionsFor(screenOptions, { name: 'outbox' }).gestureEnabled).toBeUndefined();
  } finally {
    platform.restore();
  }
});

it('keeps the Android thread touch surface at full size from the first frame', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android');
  mockReduced = false;
  try {
    const stack = await render(<ChatLayout />);
    const { screenLayout, screenOptions } = stack.getByTestId('native-stack').props;
    for (const params of [rowOrigin(100), {}]) {
      const route = { name: '[conversationId]', params };
      const children = <Text>Чат</Text>;
      expect(screenLayout({ route, children })).toBe(children);
      expect(optionsFor(screenOptions, route).animation).toBe('slide_from_right');
    }
  } finally {
    platform.restore();
  }
});

it('returns an iOS chat and its avatar to the tapped relative position after rotation', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'ios');
  const initial = Dimensions.get('window');
  mockReduced = false;
  const portrait = { ...initial, width: 400, height: 800 };
  Dimensions.set({ window: portrait });
  try {
    const route = { name: '[conversationId]', params: rowOrigin(200) };
    const scene = () => rowScreenLayout({ route, children: <RowRevealAvatar><Text>Аватар</Text></RowRevealAvatar> });
    mockTransition.progress.setValue(1);
    mockTransition.goingForward.setValue(1);
    mockTransition.closing.setValue(0);
    const view = await render(scene());
    await act(async () => { Dimensions.set({ window: { ...initial, width: 800, height: 400 } }); });
    await act(async () => {
      mockTransition.closing.setValue(1);
      mockTransition.goingForward.setValue(0);
    });
    await view.rerender(scene());
    const row = view.getByTestId('row-reveal').props.style.transform;
    expect(row[0].translateY).toBeCloseTo(-88);
    const avatar = view.getByText('Аватар').parent!.props.style.transform;
    const finalY = 200 + row[0].translateY + (26 - 200 + avatar[1].translateY) * row[4].scaleY;
    expect(finalY).toBeCloseTo(100);
  } finally {
    platform.restore();
    await act(async () => { Dimensions.set({ window: initial }); });
  }
});
jest.mock('../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));
jest.mock('expo-router', () => {
  const React = require('react');
  const { View } = require('react-native');
  return { Stack: (props: object) => React.createElement(View, { ...props, testID: 'native-stack' }) };
});
it.each([AuthLayout, TasksLayout, MailLayout, ChatLayout])('updates stack motion without changing the navigation content', async (Layout) => {
  mockReduced = false;
  const view = await render(<Layout />);
  const original = optionsFor(view.getByTestId('native-stack').props.screenOptions, { name: 'index' });
  expect(original.animation).toBe('slide_from_right');
  mockReduced = true;
  await view.rerender(<Layout />);
  expect(optionsFor(view.getByTestId('native-stack').props.screenOptions, { name: 'index' })).toEqual({ ...original, animation: 'none' });
});

it('keeps native navigation without a folding transition on low RAM devices', async () => {
  mockReduced = false;
  mockLowRam = true;
  try {
    const stack = await render(<ChatLayout />);
    const { screenLayout, screenOptions } = stack.getByTestId('native-stack').props;
    const route = { name: '[conversationId]', params: rowOrigin(100) };
    const children = <Text>Чат</Text>;
    expect(optionsFor(screenOptions, route).animation).toBe('slide_from_right');
    expect(screenLayout({ route, children })).toBe(children);
  } finally {
    mockLowRam = false;
  }
});

it.each([
  // Android threads deliberately keep a full-size hit area (covered above).
  ...(Platform.OS === 'ios' ? [[ChatLayout, '[conversationId]'] as const] : []),
  [MailLayout, '[messageId]'],
  [MailLayout, 'conversation/[conversationId]'],
] as const)('reveals only a pressed row and reverses on pop for %p %s', async (Layout, name) => {
  mockReduced = false;
  const stack = await render(<Layout />);
  const { screenLayout, screenOptions } = stack.getByTestId('native-stack').props;
  const route = { name, params: rowOrigin(100) };
  expect(optionsFor(screenOptions, { name }).animation).toBe('slide_from_right');
  expect(optionsFor(screenOptions, route).animation).toBe('fade');
  const children = <Text>open</Text>;
  mockTransition.progress.setValue(0);
  mockTransition.closing.setValue(0);
  mockTransition.goingForward.setValue(1);
  const view = await render(screenLayout({ route, children }));
  const offset = () => view.getByTestId('row-reveal').props.style.transform[0].translateY;
  const first = offset();
  expect(first).toBeLessThan(0);
  await act(async () => { mockTransition.progress.setValue(1); });
  await view.rerender(screenLayout({ route, children }));
  expect(offset()).toBe(0);
  await act(async () => {
    mockTransition.closing.setValue(1);
    mockTransition.goingForward.setValue(0);
  });
  await view.rerender(screenLayout({ route, children }));
  expect(offset()).toBe(first);
  mockReduced = true;
  await stack.rerender(<Layout />);
  expect(optionsFor(stack.getByTestId('native-stack').props.screenOptions, route).animation).toBe('none');
});
