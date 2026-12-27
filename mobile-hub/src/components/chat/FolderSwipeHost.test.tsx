import { act, render } from '@testing-library/react-native';
import { useContext, useState } from 'react';
import { Text, View } from 'react-native';
import type { PanGesture } from 'react-native-gesture-handler';
import {
  FolderSwipeGestureContext,
  FolderSwipeHost,
  type FolderSwipeGestureSync,
} from './FolderSwipeHost';

let lastGesture: PanGesture | null = null;
const mockReduced = jest.fn(() => false);
jest.mock('../../accessibility/useReducedMotion', () => ({ useReducedMotion: () => mockReduced() }));
afterEach(() => mockReduced.mockReturnValue(false));

jest.mock('react-native-gesture-handler', () => {
  const actual = jest.requireActual('react-native-gesture-handler');
  return {
    ...actual,
    GestureDetector: ({ gesture, children }: { gesture: PanGesture; children: React.ReactNode }) => {
      lastGesture = gesture;
      return children;
    },
  };
});

const manager = () => ({
  activate: jest.fn(),
  fail: jest.fn(),
});

const touch = (x: number, y: number) => ({
  allTouches: [{ x, y }],
  changedTouches: [{ x, y }],
});

const update = (dx: number, dy = 0, vx = 0) => ({
  translationX: dx,
  translationY: dy,
  velocityX: vx,
});

const handlers = () => (lastGesture as unknown as {
  handlers: Record<string, (...args: never[]) => void>;
}).handlers;

describe('folder swipe lifecycle', () => {
  beforeEach(() => { lastGesture = null; });
  afterEach(() => jest.restoreAllMocks());

  it('commits a deliberate short fast flick', async () => {
    const onSwipe = jest.fn();
    await render(<FolderSwipeHost onSwipeFolder={onSwipe}><View /></FolderSwipeHost>);
    const mgr = manager();
    await act(async () => {
      handlers().onTouchesDown?.(touch(10, 10) as never, mgr as never);
      handlers().onTouchesMove?.(touch(60, 13) as never, mgr as never);
      handlers().onUpdate?.(update(50, 3) as never);
      handlers().onEnd?.(update(-40, 3, -900) as never);
    });
    expect(mgr.activate).toHaveBeenCalled();
    expect(onSwipe).toHaveBeenCalledWith('next');
  });

  it('does not navigate on a cancelled pan even when the last offset was past the threshold', async () => {
    const onSwipe = jest.fn();
    const onEngage = jest.fn();
    await render(<FolderSwipeHost onSwipeFolder={onSwipe} onSwipeEngage={onEngage}><View /></FolderSwipeHost>);
    await act(async () => {
      handlers().onTouchesDown(touch(210, 10) as never, manager() as never);
      handlers().onTouchesMove(touch(100, 13) as never, manager() as never);
      handlers().onUpdate(update(-110) as never);
      handlers().onEnd(update(-110) as never, false as never);
      handlers().onFinalize();
    });
    expect(onSwipe).not.toHaveBeenCalled();
    expect(onEngage.mock.calls).toEqual([[true], [false]]);
  });

  it('locks refresh once per drag and releases it on unmount', async () => {
    const onEngage = jest.fn();
    const view = await render(<FolderSwipeHost onSwipeFolder={jest.fn()} onSwipeEngage={onEngage}><View /></FolderSwipeHost>);
    await act(async () => {
      handlers().onTouchesDown(touch(200, 8) as never, manager() as never);
      for (let x = 180; x >= 80; x -= 10) {
        handlers().onTouchesMove(touch(x, 8) as never, manager() as never);
        handlers().onUpdate(update(x - 200) as never);
      }
    });
    await view.unmount();
    expect(onEngage.mock.calls).toEqual([[true], [false]]);
  });

  it('does not switch the folder after a slow short drag', async () => {
    const onSwipe = jest.fn();
    await render(<FolderSwipeHost onSwipeFolder={onSwipe}><View /></FolderSwipeHost>);
    const mgr = manager();
    await act(async () => {
      handlers().onTouchesDown?.(touch(10, 10) as never, mgr as never);
      handlers().onTouchesMove?.(touch(60, 13) as never, mgr as never);
      handlers().onUpdate?.(update(-45, 3) as never);
      handlers().onEnd?.(update(-45, 3, -150) as never);
    });
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it('never switches past the first or last folder', async () => {
    const onSwipe = jest.fn();
    await render(<FolderSwipeHost nextKey={null} onSwipeFolder={onSwipe}><View /></FolderSwipeHost>);
    const mgr = manager();
    await act(async () => {
      handlers().onTouchesDown?.(touch(10, 10) as never, mgr as never);
      handlers().onTouchesMove?.(touch(60, 13) as never, mgr as never);
      handlers().onUpdate?.(update(-120, 3) as never);
      handlers().onEnd?.(update(-120, 3, -1500) as never);
    });
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it('cancels an active gesture and releases refresh when disabled', async () => {
    const onSwipe = jest.fn();
    const onEngage = jest.fn();
    const view = await render(
      <FolderSwipeHost onSwipeFolder={onSwipe} onSwipeEngage={onEngage}><View /></FolderSwipeHost>,
    );
    const engaged = handlers();
    const mgr = manager();
    await act(async () => {
      engaged.onTouchesDown?.(touch(10, 10) as never, mgr as never);
      engaged.onTouchesMove?.(touch(60, 13) as never, mgr as never);
      engaged.onUpdate?.(update(50, 3) as never);
    });
    await view.rerender(
      <FolderSwipeHost enabled={false} onSwipeFolder={onSwipe} onSwipeEngage={onEngage}><View /></FolderSwipeHost>,
    );
    expect(onEngage).toHaveBeenLastCalledWith(false);
    await act(async () => { handlers().onEnd?.(update(-100, 0, -1) as never); });
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it('leaves vertical scrolling and pull-to-refresh alone', async () => {
    const onEngage = jest.fn();
    const onSwipe = jest.fn();
    await render(<FolderSwipeHost onSwipeFolder={onSwipe} onSwipeEngage={onEngage}><View /></FolderSwipeHost>);
    const mgr = manager();
    await act(async () => {
      handlers().onTouchesDown(touch(10, 10) as never, mgr as never);
      handlers().onTouchesMove(touch(18, 60) as never, mgr as never);
      handlers().onFinalize();
    });
    expect(mgr.fail).toHaveBeenCalled();
    expect(mgr.activate).not.toHaveBeenCalled();
    expect(onEngage).not.toHaveBeenCalled();
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it('does not switch after a terminated or multi-touch gesture', async () => {
    const onSwipe = jest.fn();
    await render(<FolderSwipeHost onSwipeFolder={onSwipe}><View /></FolderSwipeHost>);
    const mgr = manager();
    await act(async () => {
      handlers().onTouchesDown?.(touch(10, 10) as never, mgr as never);
      handlers().onTouchesMove?.({ allTouches: [{ x: 60, y: 13 }, { x: 90, y: 40 }], changedTouches: [{ x: 60, y: 13 }] } as never, mgr as never);
      handlers().onFinalize?.();
    });
    expect(mgr.fail).toHaveBeenCalled();
    // After fail/finalize the gesture ends without onEnd — no folder switch.
    expect(onSwipe).not.toHaveBeenCalled();
  });
});

describe('row ↔ folder pager coordination (CHAT-INBOX-06)', () => {
  let sync: FolderSwipeGestureSync | null = null;
  const Probe = () => {
    sync = useContext(FolderSwipeGestureContext);
    return null;
  };
  beforeEach(() => { sync = null; });

  it('fails activation while a conversation row owns the touch, then pages a free touch', async () => {
    const onSwipe = jest.fn();
    await render(<FolderSwipeHost onSwipeFolder={onSwipe}><Probe /></FolderSwipeHost>);
    expect(sync).not.toBeNull();
    const mgr = manager();
    await act(async () => {
      sync!.rowTouchActive.value = 1;
      handlers().onTouchesDown?.(touch(10, 10) as never, mgr as never);
      handlers().onTouchesMove?.(touch(60, 13) as never, mgr as never);
      handlers().onFinalize?.();
    });
    expect(mgr.activate).not.toHaveBeenCalled();
    expect(mgr.fail).toHaveBeenCalled();
    expect(onSwipe).not.toHaveBeenCalled();

    const free = manager();
    await act(async () => {
      sync!.rowTouchActive.value = 0;
      handlers().onTouchesDown?.(touch(10, 10) as never, free as never);
      handlers().onTouchesMove?.(touch(60, 13) as never, free as never);
    });
    expect(free.activate).toHaveBeenCalled();
  });

  it('releases the refresh lock when a row touch denies activation', async () => {
    const onEngage = jest.fn();
    await render(
      <FolderSwipeHost onSwipeFolder={jest.fn()} onSwipeEngage={onEngage}><Probe /></FolderSwipeHost>,
    );
    const mgr = manager();
    await act(async () => {
      sync!.rowTouchActive.value = 1;
      handlers().onTouchesDown(touch(10, 10) as never, mgr as never);
      handlers().onTouchesMove(touch(60, 13) as never, mgr as never);
      handlers().onFinalize();
    });
    expect(onEngage.mock.calls).toEqual([[true], [false]]);
    expect(mgr.activate).not.toHaveBeenCalled();
    expect(onEngage).toHaveBeenLastCalledWith(false);
  });

  it('ignores a synthetic row click on release but accepts the next touch immediately', async () => {
    await render(<FolderSwipeHost capture onSwipeFolder={jest.fn()}><Probe /></FolderSwipeHost>);
    const mgr = manager();
    await act(async () => {
      handlers().onTouchesDown(touch(200, 8) as never, mgr as never);
      handlers().onTouchesMove(touch(155, 8) as never, mgr as never);
      handlers().onStart();
      handlers().onEnd(update(-45) as never, true as never);
      handlers().onFinalize();
    });
    expect(sync!.suppressRowPress?.()).toBe(true);
    await act(async () => { handlers().onTouchesDown(touch(150, 8) as never, mgr as never); });
    expect(sync!.suppressRowPress?.()).toBe(false);
  });

  it('captures a horizontal drag over a row before it can trigger an action', async () => {
    const onSwipe = jest.fn();
    const view = await render(<FolderSwipeHost capture onSwipeFolder={onSwipe}><Probe /></FolderSwipeHost>);
    expect(sync!.pageOverRows).toBe(true);
    sync!.rowTouchActive.value = 1;
    const mgr = manager();
    await act(async () => {
      handlers().onTouchesDown?.(touch(10, 10) as never, mgr as never);
      handlers().onTouchesMove?.(touch(60, 13) as never, mgr as never);
    });
    expect(mgr.activate).toHaveBeenCalled();
    await act(async () => { handlers().onFinalize?.(); });
    await view.rerender(<FolderSwipeHost capture enabled={false} onSwipeFolder={onSwipe}><Probe /></FolderSwipeHost>);
    expect(sync!.pageOverRows).toBe(false);
  });

  it('does not suppress rows when capture is off', async () => {
    const onSwipe = jest.fn();
    await render(<FolderSwipeHost onSwipeFolder={onSwipe}><Probe /></FolderSwipeHost>);
    const mgr = manager();
    await act(async () => {
      handlers().onTouchesDown?.(touch(10, 10) as never, mgr as never);
      handlers().onTouchesMove?.(touch(60, 13) as never, mgr as never);
    });
    expect(mgr.activate).toHaveBeenCalled();
    expect(sync!.pageOverRows).toBe(false);
  });
});

describe('folder pager preview', () => {
  beforeEach(() => { lastGesture = null; });

  const HIDDEN = { includeHiddenElements: true };
  const renderNeighbor = (side: 'prev' | 'next') => <Text>{side === 'prev' ? 'Левая папка' : 'Правая папка'}</Text>;

  it('switches without mounting sliding pages when reduced motion is enabled', async () => {
    mockReduced.mockReturnValue(true);
    const onSwipe = jest.fn();
    const view = await render(
      <FolderSwipeHost folderKey="personal" renderNeighbor={renderNeighbor} onSwipeFolder={onSwipe}><View /></FolderSwipeHost>,
    );
    const mgr = manager();
    await act(async () => {
      handlers().onTouchesDown(touch(200, 8) as never, mgr as never);
      handlers().onTouchesMove(touch(80, 8) as never, mgr as never);
      handlers().onStart();
      handlers().onUpdate(update(-120) as never);
    });
    expect(view.queryByText('Правая папка', HIDDEN)).toBeNull();
    await act(async () => { handlers().onEnd(update(-120) as never, true as never); handlers().onFinalize(); });
    expect(onSwipe).toHaveBeenCalledWith('next');
  });

  it('prepares only existing neighbours, hidden from accessibility, and keeps them after a reversal', async () => {
    const onSwipe = jest.fn();
    const view = await render(
      <FolderSwipeHost folderKey="personal" prevKey={null} renderNeighbor={renderNeighbor} onSwipeFolder={onSwipe}>
        <Text>Личные</Text>
      </FolderSwipeHost>,
    );
    expect(view.getByText('Правая папка', HIDDEN)).toBeTruthy();
    expect(view.queryByText('Правая папка')).toBeNull();
    expect(view.queryByText('Левая папка', HIDDEN)).toBeNull();
    await act(async () => {
      handlers().onTouchesDown(touch(300, 10) as never, manager() as never);
      handlers().onTouchesMove(touch(180, 13) as never, manager() as never);
      handlers().onUpdate(update(-120) as never);
      handlers().onEnd(update(-90, 3, 900) as never, true as never);
      handlers().onFinalize();
    });
    expect(onSwipe).not.toHaveBeenCalled();
    expect(view.getByText('Личные')).toBeTruthy();
    expect(view.getByText('Правая папка', HIDDEN)).toBeTruthy();
  });

  it('preserves both page instances and their state on consecutive swipes back and forth', async () => {
    let mounts = 0;
    function List({ name }: { name: string }) {
      const [id] = useState(() => ++mounts);
      return <Text>{name}-{id}</Text>;
    }
    function Pager() {
      const [first, setFirst] = useState(true);
      return (
        <FolderSwipeHost folderKey={first ? 'personal' : 'groups'} pageIndex={first ? 0 : 1}
          prevKey={first ? null : 'personal'} nextKey={first ? 'groups' : null}
          renderNeighbor={side => <List name={side === 'prev' ? 'Личные' : 'Беседы'} />}
          onSwipeFolder={direction => setFirst(direction === 'prev')}>
          <List name={first ? 'Личные' : 'Беседы'} />
        </FolderSwipeHost>
      );
    }
    const view = await render(<Pager />);
    const drag = (dx: number) => act(async () => {
      handlers().onTouchesDown(touch(200, 10) as never, manager() as never);
      handlers().onTouchesMove(touch(200 + dx, 13) as never, manager() as never);
      handlers().onStart();
      handlers().onUpdate(update(dx) as never);
      handlers().onEnd(update(dx) as never, true as never);
      handlers().onFinalize();
    });
    expect(view.getByText('Личные-1')).toBeTruthy();
    await drag(-100);
    expect(view.getByText('Беседы-2')).toBeTruthy();
    expect(view.queryByText('Личные-1')).toBeNull();
    await drag(100);
    expect(view.getByText('Личные-1')).toBeTruthy();
    expect(mounts).toBe(2);
  });

  it('allows another swipe after a rejected folder change', async () => {
    jest.useFakeTimers();
    try {
      const onSwipe = jest.fn();
      await render(
        <FolderSwipeHost folderKey="personal" renderNeighbor={renderNeighbor} onSwipeFolder={onSwipe}><View /></FolderSwipeHost>,
      );
      const mgr = manager();
      const drag = () => {
        handlers().onTouchesDown(touch(300, 10) as never, mgr as never);
        handlers().onTouchesMove(touch(250, 13) as never, mgr as never);
        handlers().onUpdate(update(-100, 3) as never);
        handlers().onEnd(update(-100, 3, -1200) as never, true as never);
        handlers().onFinalize();
      };
      await act(async () => { drag(); drag(); });
      expect(onSwipe).toHaveBeenCalledTimes(1);
      await act(async () => { jest.advanceTimersByTime(600); drag(); });
      expect(onSwipe).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
