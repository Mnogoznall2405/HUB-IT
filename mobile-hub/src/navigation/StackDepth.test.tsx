import { render } from '@testing-library/react-native';
import { Animated, Text } from 'react-native';
import { stackDepthLayout } from './StackDepth';

let mockReduced = false;
const mockTransition = {
  progress: new Animated.Value(0), closing: new Animated.Value(0), goingForward: new Animated.Value(0),
};
jest.mock('react-native-screens', () => ({ useTransitionProgress: () => mockTransition }));
jest.mock('../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));

it('recedes only under a covering screen and returns flat after a cancelled or completed pop', async () => {
  const screen = () => stackDepthLayout({ children: <Text>Сохранённый поиск</Text> });
  const view = await render(screen());
  const scale = () => view.getByTestId('stack-depth').props.style.transform[0].scale;
  expect(scale()).toBe(1);
  for (const [closing, forward] of [[1, 1], [0, 0], [1, 0], [0, 1]]) {
    mockTransition.closing.setValue(closing);
    mockTransition.goingForward.setValue(forward);
    mockTransition.progress.setValue(0.5);
    await view.rerender(screen());
    if (closing === forward) expect(scale()).toBeLessThan(1);
    else expect(scale()).toBe(1);
    mockTransition.progress.setValue(1);
    await view.rerender(screen());
    expect(scale()).toBe(1);
  }
  mockReduced = true;
  mockTransition.progress.setValue(0.5);
  mockTransition.closing.setValue(1);
  await view.rerender(screen());
  expect(view.getByText('Сохранённый поиск')).toBeTruthy();
  expect(view.getByTestId('stack-depth').props.style.transform).toBeUndefined();
});
