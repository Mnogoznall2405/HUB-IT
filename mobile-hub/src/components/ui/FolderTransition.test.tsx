import { act, fireEvent, render } from '@testing-library/react-native';
import { Animated, TextInput } from 'react-native';
import { FolderTransition } from './FolderTransition';

it('waits for the new list when navigation sets loading after the folder changes', async () => {
  jest.useFakeTimers();
  const timing = jest.spyOn(Animated, 'timing').mockReturnValue({ start: jest.fn(), stop: jest.fn(), reset: jest.fn() });
  const folder = (scope: string, pending = false) => (
    <FolderTransition scope={scope} pending={pending}><TextInput testID="filter" /></FolderTransition>
  );
  try {
    const view = await render(folder('inbox'));
    await view.rerender(folder('archive'));
    await view.rerender(folder('archive', true));
    await view.rerender(folder('sent', true));
    await act(async () => { jest.advanceTimersByTime(40); });
    expect(timing).not.toHaveBeenCalled();
    await view.rerender(folder('sent'));
    expect(timing).toHaveBeenCalledTimes(1);
    await view.rerender(folder('sent', true));
    await view.rerender(folder('sent'));
    expect(timing).toHaveBeenCalledTimes(1);
    await view.rerender(folder('inbox'));
    await view.rerender(folder('archive'));
    await act(async () => { jest.advanceTimersByTime(40); });
    expect(timing).toHaveBeenCalledTimes(2);
  } finally {
    timing.mockRestore();
    jest.useRealTimers();
  }
});

let mockReduced = false;
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));

it('keeps one transition during typing, interrupts on folder change and respects reduced motion', async () => {
  const interpolate = jest.spyOn(Animated.Value.prototype, 'interpolate');
  const stop = jest.fn();
  const timing = jest.spyOn(Animated, 'timing').mockReturnValue({ start: jest.fn(), stop, reset: jest.fn() });
  const change = jest.fn();
  const screen = (scope: string, pending: boolean, value = '') => (
    <FolderTransition scope={scope} pending={pending}>
      <TextInput testID="filter" value={value} onChangeText={change} />
    </FolderTransition>
  );
  try {
    const view = await render(screen('inbox', false));
    await view.rerender(screen('archive', true));
    expect(timing).not.toHaveBeenCalled();
    await view.rerender(screen('archive', false));
    interpolate.mockClear();
    for (const value of ['П', 'Пр', 'При', 'Прик', 'Прика', 'Приказ']) {
      await fireEvent.changeText(view.getByTestId('filter'), value);
      await view.rerender(screen('archive', false, value));
    }
    expect(change).toHaveBeenLastCalledWith('Приказ');
    expect(view.getByTestId('filter').props.value).toBe('Приказ');
    expect(timing).toHaveBeenCalledTimes(1);
    await view.rerender(screen('sent', true));
    expect(stop).toHaveBeenCalledTimes(1);
    mockReduced = true;
    await view.rerender(screen('sent', false));
    expect(timing).toHaveBeenCalledTimes(1);
    expect(interpolate).toHaveBeenCalledTimes(0);
  } finally {
    mockReduced = false;
    jest.restoreAllMocks();
  }
});
