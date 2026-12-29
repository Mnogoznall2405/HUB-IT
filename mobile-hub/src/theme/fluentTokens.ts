import { createContext, useContext, useSyncExternalStore } from 'react';
import { bottomNavMetrics } from '../navigation/bottomNavMetrics';
import { Appearance, type ColorSchemeName } from 'react-native';

export type FluentColorScheme = 'light' | 'dark';
export type FluentThemeMode = 'light' | 'dark' | 'system';

export const NATIVE_BOTTOM_NAV_CONTENT_HEIGHT = bottomNavMetrics(1).contentHeight;

const LIGHT = {
  scheme: 'light' as const,
  primary: '#0f6cbd',
  primaryLight: '#479ef5',
  primaryDark: '#115ea3',
  secondary: '#038387',
  pageBg: '#f3f2f1',
  shellBg: '#faf9f8',
  navBg: '#ffffff',
  panelBg: '#ffffff',
  panelMuted: '#f7f6f5',
  panelInset: '#f3f2f1',
  panelSolid: '#ffffff',
  surfaceRaised: '#ffffff',
  borderSoft: 'rgba(32, 31, 30, 0.08)',
  border: 'rgba(32, 31, 30, 0.12)',
  borderStrong: 'rgba(32, 31, 30, 0.16)',
  accentSoft: 'rgba(15, 108, 189, 0.10)',
  selected: 'rgba(15, 108, 189, 0.10)',
  selectedBorder: 'rgba(15, 108, 189, 0.18)',
  actionBg: '#f7f6f5',
  actionBorder: 'rgba(32, 31, 30, 0.10)',
  actionHover: '#f3f2f1',
  textPrimary: '#201f1e',
  textSecondary: '#605e5c',
  textTertiary: '#696765',
  textDisabled: 'rgba(96, 94, 92, 0.55)',
  iconPrimary: '#201f1e',
  iconMuted: '#605e5c',
  onPrimary: '#ffffff',
  accentText: '#0f6cbd',
  errorSoft: '#fbe9ea',
  warningSoft: '#f5ede7',
  star: '#a86e00',
  error: '#c50f1f',
  warning: '#8e562e',
  success: '#107c10',
  emptyStateBg: '#f8f7f6',
  headerBandBg: '#f7f6f5',
  shadowSoft: '0 10px 28px rgba(32, 31, 30, 0.06)',
  bottomNavShadow: '0 -10px 28px rgba(15, 23, 42, 0.10)',
  radius: 12,
  cardRadius: 16,
  controlRadius: 12,
  minTouch: 44,
  bottomNavHeight: NATIVE_BOTTOM_NAV_CONTENT_HEIGHT,
} as const;

const DARK = {
  scheme: 'dark' as const,
  primary: '#0f6cbd',
  primaryLight: '#479ef5',
  primaryDark: '#115ea3',
  secondary: '#038387',
  pageBg: '#0b0e13',
  shellBg: '#0e1117',
  navBg: '#12161c',
  panelBg: '#12161c',
  panelMuted: '#161b22',
  panelInset: '#20262e',
  panelSolid: '#191e25',
  surfaceRaised: '#191e25',
  borderSoft: 'rgba(255, 255, 255, 0.08)',
  border: 'rgba(255, 255, 255, 0.12)',
  borderStrong: 'rgba(255, 255, 255, 0.18)',
  accentSoft: 'rgba(15, 108, 189, 0.18)',
  selected: 'rgba(15, 108, 189, 0.20)',
  selectedBorder: 'rgba(102, 179, 255, 0.30)',
  actionBg: 'rgba(255, 255, 255, 0.04)',
  actionBorder: 'rgba(255, 255, 255, 0.12)',
  actionHover: 'rgba(255, 255, 255, 0.08)',
  textPrimary: '#f3f2f1',
  textSecondary: '#c8c6c4',
  textTertiary: '#a19f9d',
  textDisabled: 'rgba(200, 198, 196, 0.62)',
  iconPrimary: '#f3f2f1',
  iconMuted: '#d2d0ce',
  onPrimary: '#ffffff',
  accentText: '#62abf5',
  errorSoft: '#3a2227',
  warningSoft: '#352c15',
  star: '#f4b400',
  error: '#ff99a4',
  warning: '#ffb900',
  success: '#6ccb5f',
  emptyStateBg: 'rgba(255, 255, 255, 0.025)',
  headerBandBg: '#161b22',
  shadowSoft: '0 8px 24px rgba(0, 0, 0, 0.20)',
  bottomNavShadow: '0 -12px 30px rgba(0, 0, 0, 0.28)',
  radius: 12,
  cardRadius: 16,
  controlRadius: 12,
  minTouch: 44,
  bottomNavHeight: NATIVE_BOTTOM_NAV_CONTENT_HEIGHT,
} as const;

export type FluentTokens = {
  [K in keyof typeof LIGHT]: K extends 'scheme' ? FluentColorScheme : (typeof LIGHT)[K] extends number ? number : string;
};

export const FluentThemeContext = createContext<FluentTokens>(
  getFluentTokens(resolveFluentScheme('system', Appearance.getColorScheme() || 'light')),
);

export function useAppFluentTokens(): FluentTokens {
  return useContext(FluentThemeContext);
}

export function resolveFluentScheme(
  themeMode: FluentThemeMode | string | undefined,
  systemScheme: ColorSchemeName,
): FluentColorScheme {
  if (themeMode === 'dark') return 'dark';
  if (themeMode === 'light') return 'light';
  return systemScheme === 'dark' ? 'dark' : 'light';
}

export function getFluentTokens(scheme: FluentColorScheme): FluentTokens {
  return scheme === 'dark' ? DARK : LIGHT;
}

function readSystemScheme(): ColorSchemeName {
  return Appearance.getColorScheme() || 'light';
}

const listeners = new Set<() => void>();
let subscription: ReturnType<typeof Appearance.addChangeListener> | undefined;

function subscribeToAppearance(notify: () => void) {
  listeners.add(notify);
  subscription ??= Appearance.addChangeListener(() => listeners.forEach(update => update()));
  return () => {
    listeners.delete(notify);
    if (listeners.size) return;
    subscription?.remove();
    subscription = undefined;
  };
}

const skipAppearance = () => () => {};
const fallbackScheme = (): ColorSchemeName => 'light';

export function useFluentTokens(themeMode: FluentThemeMode | string = 'system'): FluentTokens {
  const pinned = themeMode === 'light' || themeMode === 'dark';
  const systemScheme = useSyncExternalStore(
    pinned ? skipAppearance : subscribeToAppearance,
    pinned ? fallbackScheme : readSystemScheme,
    fallbackScheme,
  );
  return getFluentTokens(resolveFluentScheme(themeMode, systemScheme));
}
