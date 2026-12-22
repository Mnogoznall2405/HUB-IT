import { fireEvent, render } from '@testing-library/react-native';
import { HubBottomNav } from './HubBottomNav';
import { Linking, StyleSheet } from 'react-native';
import { openPortalPath } from '../../navigation/moduleRegistry';

jest.mock('../../api/config', () => ({ HUB_WEB_ORIGIN: 'https://hub.example.test' }));

let mockFontScale = 1;
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true, default: () => ({ width: 360, height: 800, scale: 1, fontScale: mockFontScale }),
}));

const mockUpdateState = {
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

jest.mock('../../preferences/PreferencesContext', () => ({
  usePreferences: () => ({ preferences: { theme_mode: 'dark', mobile_bottom_nav_items: ['/menu'] } }),
}));

jest.mock('../../navigation/useNavUnreadCounts', () => ({
  useNavUnreadCounts: () => ({}),
}));

jest.mock('../../navigation/moduleRegistry', () => ({
  openPortalPath: jest.fn(),
}));

jest.mock('../../navigation/mobileNavItems', () => ({
  resolveMobileNavigationItems: () => [{
    path: '/ai-agent',
    shortLabel: 'ИИ',
    label: 'OpenCode',
    icon: 'robot-outline',
  }, {
    path: '/menu',
    shortLabel: 'Меню',
    label: 'Меню',
    icon: 'menu',
  }],
  getVisibleNavigationItems: () => [],
  resolveActiveBottomNavPath: () => '/menu',
  getNavigationBadgeCount: () => 0,
  getMailNavigationBadgeMeta: () => null,
}));

jest.mock('../../updates/useMobileUpdater', () => ({
  hasPendingMobileUpdate: () => true,
  useMobileUpdater: () => ({ state: mockUpdateState }),
}));

it('opens the web OpenCode session directly and keeps the current native tab', async () => {
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
  try {
    const view = await render(<HubBottomNav currentPath="/menu" />);
    await fireEvent.press(view.getByLabelText('OpenCode'));
    expect(open).toHaveBeenCalledWith('https://hub.example.test/ai-agent?mode=opencode');
    expect(openPortalPath).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

describe('HubBottomNav update badge', () => {
  beforeEach(() => {
    mockFontScale = 1;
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
  expect(StyleSheet.flatten(view.getByTestId('hub-bottom-nav-row').props.style).height).toBe(66);
  mockFontScale = 2;
  await view.rerender(<HubBottomNav currentPath="/menu" />);
  expect(StyleSheet.flatten(view.getByTestId('hub-bottom-nav-row').props.style).height).toBe(104);
  expect(view.getByText('Меню').props.numberOfLines).toBe(2);
  await view.rerender(<HubBottomNav currentPath="/menu" hidden />);
  expect(view.getByTestId('hub-bottom-nav', { includeHiddenElements: true }).props.importantForAccessibility).toBe('no-hide-descendants');
});
