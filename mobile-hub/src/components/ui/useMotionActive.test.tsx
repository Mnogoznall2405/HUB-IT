import { act, render, renderHook } from '@testing-library/react-native';
import { useLayoutEffect } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { useMotionActive } from './useMotionActive';

let mockFocused = true;
let mockReduced = false;
let mockLowRam = false;
jest.mock('expo-router', () => ({ useIsFocused: () => mockFocused }));
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced }));
jest.mock('../../../modules/hubit-device-health', () => ({ get lowRamDevice() { return mockLowRam; } }));

const original = Object.getOwnPropertyDescriptor(AppState, 'currentState');
function show(state: AppStateStatus, notify?: (state: AppStateStatus) => void) {
  // React Native updates currentState before it notifies JS subscribers.
  Object.defineProperty(AppState, 'currentState', { configurable: true, value: state });
  notify?.(state);
}
beforeEach(() => { show('active'); });
afterEach(() => {
  if (original) Object.defineProperty(AppState, 'currentState', original);
  else Reflect.deleteProperty(AppState, 'currentState');
  jest.restoreAllMocks();
});

it('shares one foreground listener across visible effects and detaches it after the last one hides', async () => {
  const remove = jest.fn();
  const listener = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove });
  const visible = new Set<number>();
  function Effect({ id }: { id: number }) {
    const active = useMotionActive();
    useLayoutEffect(() => {
      if (active) visible.add(id);
      return () => { visible.delete(id); };
    }, [active, id]);
    return null;
  }
  const list = (size: number) => <>{Array.from({ length: size }, (_, id) => <Effect key={id} id={id} />)}</>;
  try {
    const view = await render(list(8));
    const changes = listener.mock.calls.filter(([name]) => name === 'change');
    expect(changes).toHaveLength(1);
    const change = changes[0][1] as (state: AppStateStatus) => void;
    await act(async () => { show('background', change); });
    expect(visible.size).toBe(0);
    await view.rerender(list(3));
    expect(remove).not.toHaveBeenCalled();
    await act(async () => { show('active', change); });
    expect(visible.size).toBe(3);
    await view.unmount();
    expect(remove).toHaveBeenCalledTimes(1);
  } finally { listener.mockRestore(); }
});

it('never starts a decoration when it becomes visible while the app is in the background', async () => {
  const starts = jest.fn();
  const view = await renderHook(({ enabled }: { enabled: boolean }) => {
    const active = useMotionActive(enabled);
    useLayoutEffect(() => { if (active) starts(); }, [active]);
  }, { initialProps: { enabled: false } });
  show('background');
  await view.rerender({ enabled: true });
  expect(starts).not.toHaveBeenCalled();
  await view.unmount();
});

it('pauses ongoing effects on blur and background and keeps the static alternative on low RAM', async () => {
  const listener = jest.spyOn(AppState, 'addEventListener');
  try {
    const view = await renderHook<boolean, { visible: boolean }>(({ visible }) => useMotionActive(visible), { initialProps: { visible: true } });
    const change = listener.mock.calls.find(([name]) => name === 'change')![1] as (next: AppStateStatus) => void;
    await act(async () => { show('active', change); });
    expect(view.result.current).toBe(true);
    await act(async () => { show('background', change); });
    expect(view.result.current).toBe(false);
    mockFocused = false;
    await view.rerender({ visible: true });
    await act(async () => { show('active', change); });
    expect(view.result.current).toBe(false);
    mockFocused = true;
    await view.rerender({ visible: false });
    expect(view.result.current).toBe(false);
    mockLowRam = true;
    await view.rerender({ visible: true });
    expect(view.result.current).toBe(false);
    mockLowRam = false;
    mockReduced = true;
    await view.rerender({ visible: true });
    expect(view.result.current).toBe(false);
    mockReduced = false;
    await view.rerender({ visible: true });
    expect(view.result.current).toBe(true);
  } finally { listener.mockRestore(); }
});
