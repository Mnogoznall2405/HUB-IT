import { fireEvent, render } from '@testing-library/react-native';
import { Text } from 'react-native';
import * as Reanimated from 'react-native-reanimated';
import { DepthPressable } from './DepthPressable';

let mockReduced = false;
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));

it('restores a cancelled press and keeps the action usable with reduced motion', async () => {
  const press = jest.fn();
  const release = jest.spyOn(Reanimated, 'withSpring');
  const screen = () => <DepthPressable testID="card" accessibilityRole="button" onPress={press}
    style={({ pressed }) => ({ opacity: pressed ? 0.9 : 1 })}><Text>Открыть</Text></DepthPressable>;
  try {
    const view = await render(screen());
    const card = view.getByTestId('card');
    await fireEvent(card, 'layout', { nativeEvent: { layout: { width: 240, height: 100 } } });
    await fireEvent(card, 'pressIn', { nativeEvent: { locationX: 200, locationY: 28 } });
    await fireEvent(card, 'pressOut');
    expect(release).toHaveBeenCalled();
    expect(press).not.toHaveBeenCalled();
    release.mockClear();
    mockReduced = true;
    await view.rerender(screen());
    await fireEvent(view.getByTestId('card'), 'pressIn');
    await fireEvent(view.getByTestId('card'), 'pressOut');
    await fireEvent.press(view.getByRole('button', { name: 'Открыть' }));
    expect(press).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  } finally { release.mockRestore(); mockReduced = false; }
});
