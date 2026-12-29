import { fireEvent, render } from '@testing-library/react-native';
import { useState } from 'react';
import { Text, TextInput } from 'react-native';
import * as Reanimated from 'react-native-reanimated';
import { FadeInRow, SkeletonCards } from './LoadingSkeleton';

// Reanimated's Jest mock aliases Animated.View to View, hiding real remounts.
jest.mock('react-native-reanimated', () => {
  const mock = jest.requireActual('react-native-reanimated/mock');
  const React = require('react');
  const { View } = require('react-native');
  return { ...mock, __esModule: true, default: { ...mock.default, View: (props: object) => React.createElement(View, props) } };
});

jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: jest.fn(() => false) }));
const { useReducedMotion } = jest.requireMock('../../accessibility/useReducedMotion') as { useReducedMotion: jest.Mock };

const tokens = { panelSolid: '#fff', borderSoft: '#ddd' } as never;

describe('LoadingSkeleton', () => {
  it('uses one pulse for the whole stack of six cards', async () => {
    useReducedMotion.mockReturnValue(false);
    const pulse = jest.spyOn(Reanimated, 'withRepeat');
    try {
      await render(<SkeletonCards tokens={tokens} count={6} />);
      expect(pulse).toHaveBeenCalledTimes(1);
    } finally {
      pulse.mockRestore();
    }
  });

  it('keeps state inside a row when motion changes or the row moves past the entrance limit', async () => {
    function Field() {
      const [text, setText] = useState('');
      return <TextInput testID="field" value={text} onChangeText={setText} />;
    }
    const row = (index: number) => <FadeInRow index={index}><Field /></FadeInRow>;
    useReducedMotion.mockReturnValue(false);
    const view = await render(row(1));
    await fireEvent.changeText(view.getByTestId('field'), 'Картридж');
    useReducedMotion.mockReturnValue(true);
    await view.rerender(row(1));
    expect(view.getByTestId('field').props.value).toBe('Картридж');
    useReducedMotion.mockReturnValue(false);
    await view.rerender(row(19));
    expect(view.getByTestId('field').props.value).toBe('Картридж');
  });

  it('shows the requested number of placeholder cards, hidden from accessibility', async () => {
    const view = await render(<SkeletonCards tokens={tokens} count={3} testID="skeleton" />);
    const stack = view.getByTestId('skeleton', { includeHiddenElements: true });
    expect(stack.children).toHaveLength(3);
    expect(stack.props.accessibilityElementsHidden).toBe(true);
  });

  it('renders row content with and without motion', async () => {
    useReducedMotion.mockReturnValue(false);
    const animated = await render(<FadeInRow index={2}><Text>Строка</Text></FadeInRow>);
    expect(animated.getByText('Строка')).toBeTruthy();
    useReducedMotion.mockReturnValue(true);
    const still = await render(<FadeInRow index={0}><Text>Без анимации</Text></FadeInRow>);
    expect(still.getByText('Без анимации')).toBeTruthy();
  });
});
