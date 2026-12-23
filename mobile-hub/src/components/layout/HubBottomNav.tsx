import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Animated, Easing, Keyboard, Linking, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { HUB_WEB_ORIGIN } from '../../api/config';
import { bottomNavMetrics } from '../../navigation/bottomNavMetrics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../../auth/AuthContext';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useFluentTokens } from '../../theme/fluentTokens';
import {
  getMailNavigationBadgeMeta,
  getNavigationBadgeCount,
  getVisibleNavigationItems,
  resolveActiveBottomNavPath,
  resolveMobileNavigationItems,
  type MobileNavItem,
} from '../../navigation/mobileNavItems';
import { openPortalPath } from '../../navigation/moduleRegistry';
import { useNavUnreadCounts } from '../../navigation/useNavUnreadCounts';
import { hapticSelection } from '../../native/haptics';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import { hasPendingMobileUpdate, useMobileUpdater } from '../../updates/useMobileUpdater';

export function HubBottomNav({
  currentPath,
  hidden = false,
}: {
  currentPath: string;
  hidden?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();
  const reduceMotion = useReducedMotion();
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardVisible(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardVisible(false));
    const willHide = Keyboard.addListener('keyboardWillHide', () => setKeyboardVisible(false));
    return () => { show.remove(); hide.remove(); willHide.remove(); };
  }, []);
  // Navigation implies the keyboard is gone; without this a missed keyboardDidHide
  // would leave the bar hidden and untouchable.
  useEffect(() => setKeyboardVisible(false), [currentPath]);
  const isHidden = hidden || keyboardVisible;
  const metrics = bottomNavMetrics(fontScale);
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useFluentTokens(preferences.theme_mode);
  const unreadCounts = useNavUnreadCounts();
  const { state: updateState } = useMobileUpdater();
  const navOffset = useRef(new Animated.Value(isHidden ? 1 : 0)).current;
  const wasHidden = useRef(isHidden);
  useEffect(() => {
    const changed = wasHidden.current !== isHidden;
    wasHidden.current = isHidden;
    if (reduceMotion) {
      navOffset.setValue(isHidden ? 1 : 0);
      return;
    }
    if (!changed) return;
    Animated.timing(navOffset, {
      toValue: isHidden ? 1 : 0,
      duration: 180,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [isHidden, navOffset, reduceMotion]);
  const hiddenOffset = metrics.contentHeight + insets.bottom + 24;
  const items = useMemo(
    () => resolveMobileNavigationItems({
      selectedPaths: preferences.mobile_bottom_nav_items,
      user,
      hasPermission,
    }),
    [hasPermission, preferences.mobile_bottom_nav_items, user],
  );
  const visibleItems = useMemo(
    () => getVisibleNavigationItems({ user, hasPermission }),
    [hasPermission, user],
  );
  const activePath = resolveActiveBottomNavPath(currentPath, items, visibleItems);

  return (
    <Animated.View
      pointerEvents={isHidden ? 'none' : 'auto'}
      accessibilityElementsHidden={isHidden}
      importantForAccessibility={isHidden ? 'no-hide-descendants' : 'auto'}
      style={[
        styles.wrap,
        {
          backgroundColor: tokens.navBg,
          borderColor: tokens.borderSoft,
          bottom: Math.max(insets.bottom, 9),
          shadowColor: tokens.scheme === 'dark' ? '#000' : '#0f172a',
          opacity: navOffset.interpolate({ inputRange: [0, 0.85, 1], outputRange: [1, 0.4, 0] }),
          transform: [{
            translateY: navOffset.interpolate({ inputRange: [0, 1], outputRange: [0, hiddenOffset] }),
          }],
        },
      ]}
      testID="hub-bottom-nav"
    >
      <View testID="hub-bottom-nav-row" style={[styles.row, { height: metrics.rowHeight }]}>
        {items.map((item) => (
          <NavAction
            key={item.path}
            item={item}
            labelLines={items.length > 5 ? 1 : metrics.lines}
            offline={Boolean(offlineMode)}
            active={activePath === item.path}
            reduceMotion={reduceMotion}
            unreadCounts={unreadCounts}
            updateState={updateState}
            tokens={tokens}
          />
        ))}
      </View>
    </Animated.View>
  );
}

const NavAction = memo(function NavAction({
  item,
  labelLines,
  offline,
  active,
  reduceMotion,
  unreadCounts,
  updateState,
  tokens,
}: {
  item: MobileNavItem;
  labelLines: number;
  offline: boolean;
  active: boolean;
  reduceMotion: boolean;
  unreadCounts: Record<string, unknown>;
  updateState: ReturnType<typeof useMobileUpdater>['state'];
  tokens: ReturnType<typeof useFluentTokens>;
}) {
  const badgeCount = getNavigationBadgeCount(item.path, unreadCounts);
  const mailBadge = item.path === '/mail'
    ? getMailNavigationBadgeMeta(unreadCounts.mail_state, badgeCount)
    : null;
  const showBadge = mailBadge ? mailBadge.showBadge : badgeCount > 0;
  const badgeContent = mailBadge ? mailBadge.badgeContent : badgeCount;
  const badgeWarning = mailBadge?.needsAttention;
  const activeColor = tokens.scheme === 'dark' ? tokens.primaryLight : tokens.primary;
  const showUpdateBadge = item.path === '/menu'
    && hasPendingMobileUpdate(updateState)
    && ['available', 'downloading', 'paused', 'verifying', 'ready', 'installing', 'error'].includes(updateState.status);
  const updateBusy = updateState.status === 'downloading'
    || updateState.status === 'verifying'
    || updateState.status === 'installing';

  const badgeScale = useRef(new Animated.Value(1)).current;
  const lastBadgeKeyRef = useRef('');

  const badgeKey = showBadge || showUpdateBadge ? `${showBadge}:${badgeContent}:${updateState.status}` : '';
  useEffect(() => {
    if (badgeKey && badgeKey !== lastBadgeKeyRef.current && lastBadgeKeyRef.current !== '' && !reduceMotion) {
      badgeScale.setValue(0.45);
      Animated.spring(badgeScale, {
        toValue: 1,
        useNativeDriver: true,
        speed: 26,
        bounciness: 9,
      }).start();
    } else if (reduceMotion) {
      badgeScale.setValue(1);
    }
    lastBadgeKeyRef.current = badgeKey;
  }, [badgeKey, badgeScale, reduceMotion]);

  const opening = useRef(false);
  const handlePress = async () => {
    if (!active) void hapticSelection();
    if (item.path !== '/ai-agent') {
      openPortalPath(item.path);
      return;
    }
    if (opening.current) return;
    if (offline) {
      Alert.alert('OpenCode', 'Для открытия OpenCode подключитесь к сети.');
      return;
    }
    opening.current = true;
    try {
      const url = new URL('/ai-agent?mode=opencode', HUB_WEB_ORIGIN);
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
        throw new Error('Invalid HUB origin');
      }
      await Linking.openURL(url.origin + url.pathname + url.search);
    } catch {
      Alert.alert('OpenCode', 'Не удалось открыть OpenCode в браузере.');
    } finally {
      opening.current = false;
    }
  };

  return (
    <Pressable
      onPress={handlePress}
      android_ripple={{ color: tokens.actionHover, borderless: false }}
      style={({ pressed }) => [styles.action, pressed && { opacity: 0.9 }]}
      accessibilityRole="tab"
      accessibilityState={{ selected: active }}
      accessibilityLabel={`${item.label}${showUpdateBadge ? '. Доступно обновление приложения' : ''}`}
      testID={`hub-bottom-nav-${item.path.replace(/^\//, '')}`}
    >
      <View style={styles.iconShell}>
        {active ? (
          <View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, styles.activePill, {
              backgroundColor: tokens.scheme === 'dark' ? 'rgba(15, 108, 189, 0.24)' : 'rgba(15, 108, 189, 0.13)',
            }]}
          />
        ) : null}
        <MaterialCommunityIcons
          name={item.icon}
          size={24}
          color={active ? activeColor : tokens.iconMuted}
        />
        {showUpdateBadge ? (
          <Animated.View testID="hub-bottom-nav-update-badge" style={[styles.badge, styles.updateBadge, { backgroundColor: tokens.primary, transform: [{ scale: badgeScale }] }]}>
            {updateBusy ? (
              <ActivityIndicator testID="hub-bottom-nav-update-spinner" size={9} color="#fff" />
            ) : (
              <MaterialCommunityIcons name="arrow-down" size={11} color="#fff" />
            )}
          </Animated.View>
        ) : showBadge ? (
          <Animated.View
            style={[
              styles.badge,
              { backgroundColor: badgeWarning ? tokens.warning : tokens.error, transform: [{ scale: badgeScale }] },
            ]}
          >
            <Text style={[styles.badgeText, { color: tokens.pageBg }]}>
              {typeof badgeContent === 'number' && badgeContent > 99 ? '99+' : String(badgeContent)}
            </Text>
          </Animated.View>
        ) : null}
      </View>
      <Text
        numberOfLines={labelLines}
        adjustsFontSizeToFit={labelLines === 1}
        minimumFontScale={0.7}
        style={[
          styles.label,
          {
            color: active ? activeColor : tokens.iconMuted,
            fontWeight: active ? '800' : '700',
          },
        ]}
      >
        {item.shortLabel}
      </Text>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    left: 10,
    right: 10,
    zIndex: 20,
    elevation: 12,
    borderRadius: 28,
    borderWidth: 1,
    shadowOpacity: 0.22,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
  },
  row: {
    height: 66,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 4,
  },
  action: {
    flex: 1,
    minWidth: 0,
    minHeight: 58,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 2,
    borderRadius: 18,
    overflow: 'hidden',
  },
  iconShell: {
    width: 58,
    maxWidth: '100%',
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  activePill: {
    borderRadius: 17,
  },
  label: {
    marginTop: 2,
    maxWidth: '100%',
    fontSize: 11.5,
    fontWeight: '700',
    lineHeight: 14,
    textAlign: 'center',
  },
  badge: {
    position: 'absolute',
    top: -3,
    right: 2,
    minWidth: 16,
    minHeight: 16,
    borderRadius: 8,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '800',
    lineHeight: 12,
  },
  updateBadge: {
    minWidth: 18,
    width: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 0,
  },
});
