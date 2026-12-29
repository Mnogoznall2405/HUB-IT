import { render } from '@testing-library/react-native';
import { Animated, Text } from 'react-native';
import { TaskStatusMotion } from './TaskStatusMotion';

let mockReduced = false;
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));

it('animates completion once, skips scrolling and respects reduced motion without hiding the outcome', async () => {
  const stop = jest.fn();
  const timing = jest.spyOn(Animated, 'timing').mockImplementation(() => ({ start: jest.fn(), stop, reset: jest.fn() }));
  const badge = (id: string, status: string) => (
    <TaskStatusMotion taskId={id} status={status} color="green"><Text>{status}</Text></TaskStatusMotion>
  );
  try {
    const view = await render(badge('1', 'done'));
    await view.rerender(badge('2', 'in_progress'));
    expect(timing).not.toHaveBeenCalled();
    await view.rerender(badge('2', 'done'));
    expect(view.getByTestId('task-status-check')).toBeTruthy();
    await view.rerender(badge('2', 'done'));
    expect(timing).toHaveBeenCalledTimes(1);
    mockReduced = true;
    await view.rerender(badge('2', 'in_progress'));
    expect(stop).toHaveBeenCalled();
    expect(view.queryByTestId('task-status-check')).toBeNull();
    expect(view.getByText('in_progress')).toBeTruthy();
    expect(timing).toHaveBeenCalledTimes(1);
  } finally { mockReduced = false; timing.mockRestore(); }
});
