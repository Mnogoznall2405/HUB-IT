import { fireEvent, render } from '@testing-library/react-native';
import * as Reanimated from 'react-native-reanimated';
import { SlidingTabs } from './SlidingTabs';

let mockReduced = false;
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));

it('measures inactive tabs without rendering the row again and uses their latest position on tap', async () => {
  const timing = jest.spyOn(Reanimated, 'withTiming');
  const readLabel = jest.fn(() => 'Задача');
  const options = [['main', 'Задача'], ['chat', 'Обсуждение'], ['files', 'Файлы']] as const;
  Object.defineProperty(options[0], 1, { get: readLabel });
  const tabs = (selected: 'main' | 'chat' | 'files') => (
    <SlidingTabs options={options} selected={selected} onSelect={jest.fn()} testIDPrefix="row" highlight="#ddd"
      activeColor="#005" textColor="#333" radius={12} />
  );
  try {
    const view = await render(tabs('main'));
    const measure = (key: string, x: number) =>
      fireEvent(view.getByTestId('row-' + key), 'layout', { nativeEvent: { layout: { x, y: 3, width: 80, height: 44 } } });
    await measure('main', 3);
    readLabel.mockClear();
    for (let i = 0; i < 10; i++) {
      await measure('chat', 83 + i);
      await measure('files', 163 + i);
    }
    expect(readLabel).not.toHaveBeenCalled();
    await view.rerender(tabs('chat'));
    expect(timing).toHaveBeenCalledWith([132, 80], expect.anything());
  } finally { timing.mockRestore(); }
});

it('keeps rapid tab changes interactive, snaps on wrapping and stops moving when motion is reduced', async () => {
  const timing = jest.spyOn(Reanimated, 'withTiming');
  const select = jest.fn();
  const tabs = (selected: 'main' | 'chat' | 'files') => (
    <SlidingTabs options={[['main', 'Задача'], ['chat', 'Обсуждение'], ['files', 'Файлы']] as const}
      selected={selected} onSelect={select} testIDPrefix="task" highlight="#ddd"
      activeColor="#005" textColor="#333" radius={12} />
  );
  try {
    const view = await render(tabs('main'));
    const measure = (key: string, x: number, y: number, width: number) =>
      fireEvent(view.getByTestId('task-' + key), 'layout', { nativeEvent: { layout: { x, y, width, height: 44 } } });
    await measure('main', 3, 3, 80);
    await measure('chat', 83, 3, 130);
    await measure('files', 3, 47, 210);
    expect(timing).not.toHaveBeenCalled();
    for (const id of ['chat', 'main'] as const) {
      await fireEvent.press(view.getByTestId('task-' + id));
      expect(select).toHaveBeenLastCalledWith(id);
      await view.rerender(tabs(id));
      expect(view.getByTestId('task-' + id).props.accessibilityState.selected).toBe(true);
    }
    expect(timing).toHaveBeenCalledTimes(2);
    timing.mockClear();
    await view.rerender(tabs('files'));
    await measure('files', 213, 3, 85);
    mockReduced = true;
    await view.rerender(tabs('main'));
    await fireEvent.press(view.getByRole('tab', { name: 'Файлы' }));
    expect(select).toHaveBeenLastCalledWith('files');
    expect(timing).not.toHaveBeenCalled();
  } finally { mockReduced = false; timing.mockRestore(); }
});
