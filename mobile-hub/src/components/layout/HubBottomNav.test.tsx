import { act, fireEvent, render } from '@testing-library/react-native';
import { HubBottomNav } from './HubBottomNav';
import { createContext, useContext } from 'react';
import { AccessibilityInfo, Animated, Dimensions, Linking, StyleSheet } from 'react-native';
import { openPortalPath } from '../../navigation/moduleRegistry';

jest.mock('../../api/config', () => ({ HUB_WEB_ORIGIN: 'https://hub.example.test' }));

const originalWindow = Dimensions.get('window');
beforeEach(() => { Dimensions.set({ window: { ...originalWindow, fontScale: 1 } }); });
afterEach(async () => { await act(async () => { Dimensions.set({ window: originalWindow }); }); });

let mockUpdateState = {
  status: 'available',
  currentVersion: '1.1.20',
  currentBuild: '22',
  feed: { version: '1.1.21', versionCode: 23 },
};

jest.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 7 }, hasPermission: () => true }),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

let mockTheme = 'dark';
jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: mockTheme, mobile_bottom_nav_items: ['/menu'] } }),
}));

const mockReadCounts = jest.fn(() => ({}));
jest.mock('../../navigation/useNavUnreadCounts', () => ({
  useNavUnreadCounts: () => mockReadCounts(),
}));

jest.mock('../../navigation/moduleRegistry', () => ({
  openPortalPath: jest.fn(),
}));

const mockItems = [{
    path: '/ai-agent',
    shortLabel: 'ИИ',
    label: 'OpenCode',
    icon: 'robot-outline',
  }, {
    path: '/menu',
    shortLabel: 'Меню',
    label: 'Меню',
    icon: 'menu',
  }, {
    path: '/chat', shortLabel: 'Чат', label: 'Чат', icon: 'chat',
  }];
let mockUnread = 2;
const mockIcon = jest.fn();
jest.mock('@expo/vector-icons/MaterialCommunityIcons', () => (props: { name: string }) => {
  mockIcon(props.name);
  return null;
});

jest.mock('../../navigation/mobileNavItems', () => ({
  resolveMobileNavigationItems: () => mockItems,
  getVisibleNavigationItems: () => [],
  resolveActiveBottomNavPath: (path: string) => path,
  getNavigationBadgeCount: (path: string) => path === '/chat' ? mockUnread : 0,
  getMailNavigationBadgeMeta: () => null,
}));

const mockUpdateContext = createContext<(typeof mockUpdateState & { downloadedBytes: number }) | null>(null);
function mockUseUpdater() {
  return { state: useContext(mockUpdateContext) || mockUpdateState };
}
jest.mock('../../updates/useMobileUpdater', () => ({
  hasPendingMobileUpdate: () => true,
  useMobileUpdater: () => mockUseUpdater(),
}));

it('updates the menu badge without redrawing the bar for every download chunk', async () => {
  const nav = <HubBottomNav currentPath="/chat" />;
  const progress = (downloadedBytes: number) => (
    <mockUpdateContext.Provider value={{ ...mockUpdateState, status: downloadedBytes ? 'downloading' : 'available', downloadedBytes }}>
      {nav}
    </mockUpdateContext.Provider>
  );
  const view = await render(progress(0));
  expect(view.queryByTestId('hub-bottom-nav-update-spinner')).toBeNull();
  mockReadCounts.mockClear();
  for (let i = 1; i <= 20; i++) await view.rerender(progress(i));
  expect(view.getByTestId('hub-bottom-nav-update-spinner')).toBeTruthy();
  expect(mockReadCounts).not.toHaveBeenCalled();
  await fireEvent.press(view.getByTestId('hub-bottom-nav-menu'));
  expect(openPortalPath).toHaveBeenCalledWith('/menu');
});

it.each(['light', 'dark'])('keeps the margins clear and opens OpenCode from the floating bar in %s mode', async theme => {
  mockTheme = theme;
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
  try {
    const view = await render(<HubBottomNav currentPath="/menu" />);
    const overlay = view.getByTestId('hub-bottom-nav');
    const surface = view.getByTestId('hub-bottom-nav-row').parent!;
    expect(StyleSheet.flatten(overlay.props.style).backgroundColor ?? 'transparent').toBe('transparent');
    expect(overlay.props.pointerEvents).toBe('box-none');
    expect(StyleSheet.flatten(surface.props.style).borderRadius).toBeGreaterThan(0);
    expect(StyleSheet.flatten(surface.props.style).backgroundColor ?? 'transparent').not.toBe('transparent');
    await fireEvent.press(view.getByLabelText('OpenCode'));
    expect(openPortalPath).toHaveBeenCalledWith('/ai-agent');
    expect(open).not.toHaveBeenCalled();
  } finally {
    mockTheme = 'dark';
    open.mockRestore();
  }
});

describe('HubBottomNav update badge', () => {
  it('frames the active tab in a six-item bar without clipping the ends or blocking taps', async () => {
    const original = mockItems.slice();
    mockItems.splice(0, mockItems.length, ...['home', 'chat', 'mail', 'contacts', 'ai-agent', 'menu'].map(path => ({
      path: '/' + path, label: path, shortLabel: path, icon: 'menu',
    })));
    try {
      for (const [path, center] of [['home', 34], ['mail', 154], ['menu', 334]] as const) {
        const view = await render(<HubBottomNav currentPath={'/' + path} />);
        const row = view.getByTestId('hub-bottom-nav-row');
        await fireEvent(row, 'layout', { nativeEvent: { layout: { width: 368 } } });
        const highlight = view.getByTestId('hub-bottom-nav-highlight');
        const pill = StyleSheet.flatten(highlight.props.style);
        const left = pill.transform[0].translateX;
        expect(left + pill.width / 2).toBeCloseTo(center);
        expect(pill.width).toBeGreaterThan(60);
        expect(pill.top + pill.bottom).toBeLessThan(4);
        expect(left).toBeGreaterThan(0);
        expect(left + pill.width).toBeLessThan(368);
        expect(highlight.props.pointerEvents).toBe('none');
        await fireEvent.press(view.getByTestId('hub-bottom-nav-contacts'));
        expect(openPortalPath).toHaveBeenLastCalledWith('/contacts');
        await view.unmount();
      }
    } finally { mockItems.splice(0, mockItems.length, ...original); }
  });

  it('moves one highlight, interrupts it on fast tab changes and realigns after rotation', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const stop = jest.fn();
    const targets: number[] = [];
    jest.spyOn(Animated, 'timing').mockImplementation((value, options) => ({
      start: () => {
        if (typeof options.toValue === 'number' && options.toValue > 1) targets.push(options.toValue);
      }, stop, reset: jest.fn(),
    }));
    try {
      const view = await render(<HubBottomNav currentPath="/menu" />);
      const resize = (width: number) => fireEvent(view.getByTestId('hub-bottom-nav-row'), 'layout',
        { nativeEvent: { layout: { width } } });
      await resize(308);
      const pill = () => StyleSheet.flatten(view.getByTestId('hub-bottom-nav-highlight').props.style);
      expect(pill().transform[0].translateX + pill().width / 2).toBeCloseTo(154);
      await view.rerender(<HubBottomNav currentPath="/chat" />);
      await view.rerender(<HubBottomNav currentPath="/menu" />);
      expect(stop).toHaveBeenCalled();
      expect(targets.map(x => x + pill().width / 2)).toEqual([254, 154]);
      await resize(608);
      expect(pill().transform[0].translateX + pill().width / 2).toBeCloseTo(304);
      expect(view.getByRole('tab', { name: /Меню/, selected: true })).toBeTruthy();
    } finally { jest.restoreAllMocks(); }
  });
  it('keeps the animation graph during progress and rapid switches and stops a dismissed badge', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const interpolate = jest.spyOn(Animated.Value.prototype, 'interpolate');
    const stop = jest.fn();
    jest.spyOn(Animated, 'spring').mockReturnValue({ start: jest.fn(), stop, reset: jest.fn() });
    try {
      const view = await render(<HubBottomNav currentPath="/menu" />);
      interpolate.mockClear();
      for (let i = 0; i < 10; i++) {
        mockUpdateState = { ...mockUpdateState, status: 'downloading' };
        await view.rerender(<HubBottomNav currentPath={i % 2 ? '/chat' : '/menu'} />);
      }
      expect(view.getByRole('tab', { name: 'Чат', selected: true })).toBeTruthy();
      expect(view.getByTestId('hub-bottom-nav-update-spinner')).toBeTruthy();
      mockUnread = 4;
      await view.rerender(<HubBottomNav currentPath="/chat" />);
      expect(view.getByText('4')).toBeTruthy();
      mockUnread = 0;
      await view.rerender(<HubBottomNav currentPath="/chat" />);
      expect(view.queryByText('4')).toBeNull();
      expect({ nodes: interpolate.mock.calls.length, stopped: stop.mock.calls.length }).toEqual({ nodes: 0, stopped: 1 });
    } finally {
      mockUnread = 2;
      jest.restoreAllMocks();
    }
  });

  it('updates every unread count in a burst without restarting the current pulse', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const stop = jest.fn();
    let finish!: () => void;
    const spring = jest.spyOn(Animated, 'spring').mockImplementation(() => ({
      start: callback => { finish = () => callback?.({ finished: true }); }, stop, reset: jest.fn(),
    }));
    try {
      const view = await render(<HubBottomNav currentPath="/menu" />);
      for (const unread of [3, 4, 5, 6]) {
        mockUnread = unread;
        await view.rerender(<HubBottomNav currentPath="/menu" />);
        expect(view.getByText(String(unread))).toBeTruthy();
      }
      expect(spring).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
      await act(async () => finish());
      mockUnread = 7;
      await view.rerender(<HubBottomNav currentPath="/menu" />);
      expect(view.getByText('7')).toBeTruthy();
      expect(spring).toHaveBeenCalledTimes(2);
    } finally { mockUnread = 2; jest.restoreAllMocks(); }
  });

  it('keeps 99+ and a busy update icon still while their visible content stays the same', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const spring = jest.spyOn(Animated, 'spring');
    try {
      mockUnread = 100;
      mockUpdateState.status = 'downloading';
      const view = await render(<HubBottomNav currentPath="/menu" />);
      mockIcon.mockClear();
      for (const status of ['downloading', 'verifying', 'installing']) {
        mockUnread += 1;
        mockUpdateState.status = status;
        await view.rerender(<HubBottomNav currentPath="/menu" />);
        expect(view.getByText('99+')).toBeTruthy();
        expect(view.getByTestId('hub-bottom-nav-update-spinner')).toBeTruthy();
      }
      expect(spring).not.toHaveBeenCalled();
      expect(mockIcon.mock.calls.filter(([name]) => name === 'chat')).toHaveLength(0);
    } finally { mockUnread = 2; jest.restoreAllMocks(); }
  });

  it('stops a running pulse when hidden and reveals the latest count without replaying it', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const stop = jest.fn();
    const spring = jest.spyOn(Animated, 'spring').mockReturnValue({ start: jest.fn(), stop, reset: jest.fn() });
    try {
      const view = await render(<HubBottomNav currentPath="/menu" />);
      mockUnread = 3;
      await view.rerender(<HubBottomNav currentPath="/menu" />);
      await view.rerender(<HubBottomNav currentPath="/menu" hidden />);
      expect(stop).toHaveBeenCalledTimes(1);
      mockUnread = 4;
      await view.rerender(<HubBottomNav currentPath="/chat" hidden />);
      await view.rerender(<HubBottomNav currentPath="/chat" />);
      expect(view.getByRole('tab', { name: 'Чат', selected: true })).toBeTruthy();
      expect(view.getByText('4')).toBeTruthy();
      expect(spring).toHaveBeenCalledTimes(1);
    } finally { mockUnread = 2; jest.restoreAllMocks(); }
  });

  it('settles the badge and highlight immediately when reduced motion is enabled mid-transition', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const listeners = jest.spyOn(AccessibilityInfo, 'addEventListener');
    const stop = jest.fn();
    const spring = jest.spyOn(Animated, 'spring').mockReturnValue({ start: jest.fn(), stop, reset: jest.fn() });
    const timing = jest.spyOn(Animated, 'timing').mockReturnValue({ start: jest.fn(), stop: jest.fn(), reset: jest.fn() });
    try {
      const view = await render(<HubBottomNav currentPath="/menu" />);
      await fireEvent(view.getByTestId('hub-bottom-nav-row'), 'layout', { nativeEvent: { layout: { width: 308 } } });
      mockUnread = 3;
      await view.rerender(<HubBottomNav currentPath="/chat" />);
      const listener = listeners.mock.calls.find(([event]) => String(event) === 'reduceMotionChanged')![1];
      await act(async () => { (listener as unknown as (enabled: boolean) => void)(true); });
      expect(stop).toHaveBeenCalledTimes(1);
      const pill = StyleSheet.flatten(view.getByTestId('hub-bottom-nav-highlight').props.style);
      expect(pill.transform[0].translateX + pill.width / 2).toBeCloseTo(254);
      timing.mockClear();
      mockUnread = 4;
      await view.rerender(<HubBottomNav currentPath="/menu" />);
      expect(view.getByText('4')).toBeTruthy();
      expect(spring).toHaveBeenCalledTimes(1);
      expect(timing).not.toHaveBeenCalled();
    } finally { mockUnread = 2; jest.restoreAllMocks(); }
  });

  it('updates download progress without repainting chat or pulsing its unchanged unread count', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const spring = jest.spyOn(Animated, 'spring');
    try {
      const view = await render(<HubBottomNav currentPath="/menu" />);
      expect(view.getByText('2')).toBeTruthy();
      mockIcon.mockClear();
      for (let i = 0; i < 10; i++) {
        mockUpdateState = { ...mockUpdateState, status: 'downloading' };
        await view.rerender(<HubBottomNav currentPath="/menu" />);
      }
      expect(view.getByTestId('hub-bottom-nav-update-spinner')).toBeTruthy();
      expect(mockIcon.mock.calls.filter(([name]) => name === 'chat')).toHaveLength(0);
      expect(spring).toHaveBeenCalledTimes(1);
      mockUnread = 3;
      await view.rerender(<HubBottomNav currentPath="/chat" />);
      expect(view.getByText('3')).toBeTruthy();
      expect(view.getByRole('tab', { name: 'Чат', selected: true })).toBeTruthy();
      expect(spring).toHaveBeenCalledTimes(2);
    } finally {
      mockUnread = 2;
      jest.restoreAllMocks();
    }
  });

  beforeEach(() => {
    mockUpdateState.status = 'available';
  });

  it('shows a dedicated update badge on the Menu tab', async () => {
    const view = await render(<HubBottomNav currentPath="/menu" />);

    expect(view.getByTestId('hub-bottom-nav-update-badge')).toBeTruthy();
    expect(view.getByLabelText('Меню. Доступно обновление приложения')).toBeTruthy();
  });

  it('replaces the arrow with activity while the APK is downloading', async () => {
    mockUpdateState.status = 'downloading';
    const view = await render(<HubBottomNav currentPath="/menu" />);

    expect(view.getByTestId('hub-bottom-nav-update-badge')).toBeTruthy();
    expect(view.getByTestId('hub-bottom-nav-update-spinner')).toBeTruthy();
  });
});

it('grows the bar and label allowance with system text size and hides it from accessibility when closed', async () => {
  const view = await render(<HubBottomNav currentPath="/menu" />);
  expect(StyleSheet.flatten(view.getByTestId('hub-bottom-nav-row').props.style).height).toBe(58);
  await act(async () => { Dimensions.set({ window: { ...originalWindow, fontScale: 2 } }); });
  expect(StyleSheet.flatten(view.getByTestId('hub-bottom-nav-row').props.style).height).toBe(104);
  expect(view.getByText('Меню').props.numberOfLines).toBe(2);
  await view.rerender(<HubBottomNav currentPath="/menu" hidden />);
  expect(view.getByTestId('hub-bottom-nav', { includeHiddenElements: true }).props.importantForAccessibility).toBe('no-hide-descendants');
});
