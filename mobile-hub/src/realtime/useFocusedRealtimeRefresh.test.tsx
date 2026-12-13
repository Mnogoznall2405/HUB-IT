import { render } from '@testing-library/react-native';
import { useFocusEffect } from 'expo-router';
import { AppState, type AppStateStatus } from 'react-native';
import { hubRealtimeSocket } from './hubRealtimeSocket';
import { useFocusedRealtimeRefresh } from './useFocusedRealtimeRefresh';

jest.mock('expo-router', () => ({ useFocusEffect: jest.fn() }));
jest.mock('./hubRealtimeSocket', () => ({ hubRealtimeSocket: { on: jest.fn() } }));

let focus: () => () => void;
let change: (state: AppStateStatus) => void;
let connected: () => void;
let invalidate: () => void;
const refresh = jest.fn();
const resume = jest.fn();
const release = jest.fn();
const initialState = AppState.currentState;
const initialAvailability = AppState.isAvailable;

function subscribe(notify: () => void) {
  invalidate = notify;
  return [release];
}

function Harness({ loadsOnFocus = false, loadsOnResume = false, enabled = true } = {}) {
  useFocusedRealtimeRefresh({
    enabled, subscribe, refresh, loadsOnFocus,
    onResume: loadsOnResume ? resume : undefined,
  });
  return null;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  AppState.isAvailable = true;
  AppState.currentState = 'active';
  (useFocusEffect as jest.Mock).mockImplementation((callback) => { focus = callback; });
  (hubRealtimeSocket.on as jest.Mock).mockImplementation((type, callback) => {
    if (type === 'hub.realtime.connected') connected = callback;
    return jest.fn();
  });
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
    change = (next) => {
      AppState.currentState = next;
      listener(next);
    };
    return { remove: jest.fn() };
  });
});

afterEach(() => {
  AppState.isAvailable = initialAvailability;
  AppState.currentState = initialState;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('keeps refreshes working without a native visibility source', async () => {
  AppState.isAvailable = false;
  AppState.currentState = 'unknown';
  await render(<Harness />);
  connected();
  jest.advanceTimersByTime(100);
  expect(refresh).not.toHaveBeenCalled();
  focus();
  jest.advanceTimersByTime(100);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('retains a queued event across blur and coalesces reconnects until focused and active', async () => {
  const view = await render(<Harness />);
  const blur = focus();
  jest.advanceTimersByTime(100);
  expect(refresh).not.toHaveBeenCalled();
  invalidate();
  blur();
  jest.advanceTimersByTime(100);
  expect(refresh).not.toHaveBeenCalled();
  focus();
  jest.advanceTimersByTime(100);
  expect(refresh).toHaveBeenCalledTimes(1);

  change('inactive');
  connected();
  change('background');
  invalidate();
  jest.advanceTimersByTime(200);
  expect(refresh).toHaveBeenCalledTimes(1);
  change('active');
  jest.advanceTimersByTime(99);
  connected();
  expect(refresh).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  invalidate();
  await view.unmount();
  jest.advanceTimersByTime(200);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(1);
});

it('leaves focus reloads to their owner but replays background changes without a refocus', async () => {
  await render(<Harness loadsOnFocus />);
  const blur = focus();
  blur();
  connected();
  jest.advanceTimersByTime(200);
  focus();
  jest.advanceTimersByTime(200);
  expect(refresh).not.toHaveBeenCalled();
  invalidate();
  change('background');
  jest.advanceTimersByTime(200);
  expect(refresh).not.toHaveBeenCalled();
  change('active');
  jest.advanceTimersByTime(100);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('retains a hidden invalidation through an offline interval', async () => {
  const view = await render(<Harness />);
  const blur = focus();
  blur();
  invalidate();
  await view.rerender(<Harness enabled={false} />);
  await view.rerender(<Harness />);
  jest.advanceTimersByTime(500);
  expect(refresh).not.toHaveBeenCalled();
  focus();
  jest.advanceTimersByTime(500);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('uses one resume load for a visible inbox and defers a hidden inbox until focus', async () => {
  const view = await render(<Harness loadsOnResume />);
  const blur = focus();
  expect(resume).not.toHaveBeenCalled();
  change('background');
  connected();
  change('active');
  jest.advanceTimersByTime(200);
  expect(resume).toHaveBeenCalledTimes(1);
  expect(refresh).not.toHaveBeenCalled();
  blur();
  change('background');
  connected();
  change('active');
  jest.advanceTimersByTime(200);
  expect(resume).toHaveBeenCalledTimes(1);
  expect(refresh).not.toHaveBeenCalled();
  focus();
  jest.advanceTimersByTime(100);
  expect(refresh).toHaveBeenCalledTimes(1);
  connected();
  await view.rerender(<Harness enabled={false} />);
  jest.advanceTimersByTime(100);
  expect(refresh).toHaveBeenCalledTimes(1);
});
