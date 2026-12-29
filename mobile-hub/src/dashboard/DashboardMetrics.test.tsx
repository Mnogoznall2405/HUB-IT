import { render } from '@testing-library/react-native';
import { Animated } from 'react-native';
import { DashboardMotion, MetricBar, MetricValue } from './DashboardMetrics';

let mockActive = true;
jest.mock('../components/ui/useMotionActive', () => ({ useMotionActive: () => mockActive }));
afterEach(() => {
  mockActive = true;
  jest.restoreAllMocks();
});

it('displays each new count during a burst without restarting the current movement', async () => {
  const stop = jest.fn();
  const start = jest.fn();
  const timing = jest.spyOn(Animated, 'timing').mockReturnValue({ start, stop, reset: jest.fn() });
  const metric = (count: number) => (
    <DashboardMotion loading={false}><MetricValue value={count} style={{}} /></DashboardMotion>
  );
  const view = await render(metric(0));
  for (const count of [1, 2, 3, 4]) {
    await view.rerender(metric(count));
    expect(view.getByText(String(count))).toBeTruthy();
  }
  expect(timing).toHaveBeenCalledTimes(1);
  expect(stop).not.toHaveBeenCalled();
  start.mock.calls[0][0]({ finished: true });
  await view.rerender(metric(5));
  expect(timing).toHaveBeenCalledTimes(2);
  mockActive = false;
  await view.rerender(metric(6));
  expect(stop).toHaveBeenCalledTimes(1);
  expect(view.getByText('6')).toBeTruthy();
});

it('does not replay settled bars on return or animate a zero-length fill', async () => {
  const stop = jest.fn();
  const timing = jest.spyOn(Animated, 'timing').mockReturnValue({ start: jest.fn(), stop, reset: jest.fn() });
  const bar = (count: number) => (
    <DashboardMotion loading={false}><MetricBar count={count} maximum={10} color="#123" track="#fff" /></DashboardMotion>
  );
  const view = await render(bar(0));
  expect(timing).not.toHaveBeenCalled();
  await view.rerender(bar(4));
  expect(timing).toHaveBeenCalledTimes(1);
  mockActive = false;
  await view.rerender(bar(6));
  expect(stop).toHaveBeenCalledTimes(1);
  mockActive = true;
  await view.rerender(bar(6));
  expect(timing).toHaveBeenCalledTimes(1);
  await view.rerender(bar(8));
  expect(timing).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ toValue: 0.8 }));
});
