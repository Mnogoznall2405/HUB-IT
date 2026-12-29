import { act, render } from '@testing-library/react-native';
import { BackHandler, Text } from 'react-native';
import type { PanGesture } from 'react-native-gesture-handler';
import { sheetViewport } from './useSheetViewport';
import { ScreenSheet, ScreenSheetHost } from './ScreenSheet';
import { shouldDismissSheet } from './ChatBottomSheet';

let mockGesture: PanGesture;
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ gesture, children }: { gesture: PanGesture; children: React.ReactNode }) => {
    mockGesture = gesture;
    return children;
  },
}));

describe('ScreenSheet', () => {
  it('ignores a cancelled swipe past the threshold and accepts the next completed flick once', async () => {
    const close = jest.fn();
    await render(<ScreenSheet visible onClose={close}><Text>Папки</Text></ScreenSheet>);
    const pan = mockGesture.handlers;
    const drag = async (translationY: number, success: boolean) => {
      const event = { translationY, velocityY: 850 } as never;
      await act(async () => {
        pan.onUpdate?.(event);
        pan.onEnd?.(event, success);
        pan.onFinalize?.(event, success);
      });
    };
    await drag(130, false);
    expect(close).not.toHaveBeenCalled();
    await drag(42, true);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a slow pull from a downward flick in gesture-handler points per second', () => {
    expect(shouldDismissSheet(42, 80)).toBe(false);
    expect(shouldDismissSheet(42, -850)).toBe(false);
    expect(shouldDismissSheet(8, 850)).toBe(false);
    expect(shouldDismissSheet(42, 850)).toBe(true);
    expect(shouldDismissSheet(100, 0)).toBe(true);
  });

  it('keeps the same space for search and results whether Android resizes the window or overlays it', () => {
    const keyboard = { screenY: 476, height: 324 };
    for (const host of [800, 476]) {
      const { height, overlap } = sheetViewport(host, 36, keyboard);
      expect(host - overlap).toBe(476);
      expect(host - overlap - height).toBeGreaterThanOrEqual(36);
      expect(height).toBeGreaterThan(420);
    }
    const closed = sheetViewport(800, 36, undefined);
    expect(closed.overlap).toBe(0);
    expect(closed.height).toBeGreaterThan(740);
  });

  it('is drawn by the root host and follows the owner props and visibility', async () => {
    const onClose = jest.fn();
    const view = await render(
      <ScreenSheetHost>
        <ScreenSheet visible onClose={onClose}><Text>Папки</Text></ScreenSheet>
      </ScreenSheetHost>,
    );
    expect(view.getByText('Папки')).toBeTruthy();

    await view.rerender(
      <ScreenSheetHost>
        <ScreenSheet visible onClose={onClose}><Text>Обновлено</Text></ScreenSheet>
      </ScreenSheetHost>,
    );
    expect(view.getByText('Обновлено')).toBeTruthy();
    expect(view.queryByText('Папки')).toBeNull();

    await view.rerender(
      <ScreenSheetHost>
        <ScreenSheet visible={false} onClose={onClose}><Text>Обновлено</Text></ScreenSheet>
      </ScreenSheetHost>,
    );
    expect(view.queryByText('Обновлено')).toBeNull();
  });

  it('renders in place when no host is mounted', async () => {
    const view = await render(<ScreenSheet visible onClose={jest.fn()}><Text>Без хоста</Text></ScreenSheet>);
    expect(view.getByText('Без хоста')).toBeTruthy();
  });

  it('closes on the Android back button instead of leaving the screen', async () => {
    let backPress: (() => boolean) | undefined;
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_event, handler) => {
      backPress = handler as () => boolean;
      return { remove: jest.fn() };
    });
    const onClose = jest.fn();
    await render(<ScreenSheet visible onClose={onClose}><Text>Папки</Text></ScreenSheet>);
    let handled = false;
    await act(async () => { handled = backPress?.() ?? false; });
    expect(handled).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();
  });

  it('removes the sheet from the host when the owner unmounts', async () => {
    const view = await render(
      <ScreenSheetHost>
        <ScreenSheet visible onClose={jest.fn()}><Text>Папки</Text></ScreenSheet>
      </ScreenSheetHost>,
    );
    expect(view.getByText('Папки')).toBeTruthy();
    await view.rerender(<ScreenSheetHost>{null}</ScreenSheetHost>);
    expect(view.queryByText('Папки')).toBeNull();
  });
});
