import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { ActivityIndicator, Animated, Easing, Keyboard, Pressable, StyleSheet, Text, View } from 'react-native';
import { useWindowFontScale } from './useWindowLayout';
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

const BADGE_OVERFLOW = 100;

export function HubBottomNav({
  currentPath,
  hidden = false,
}: {
  currentPath: string;
  hidden?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const fontScale = useWindowFontScale();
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
  const { user, hasPermission } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useFluentTokens(preferences.theme_mode);
  const unreadCounts = useNavUnreadCounts();
  const [navOffset] = useState(() => new Animated.Value(isHidden ? 1 : 0));
  const wasHidden = useRef(isHidden);
  useEffect(() => {
    const changed = wasHidden.current !== isHidden;
    wasHidden.current = isHidden;
    if (reduceMotion) {
      navOffset.setValue(isHidden ? 1 : 0);
      return;
    }
    if (!changed) return;
    const motion = Animated.timing(navOffset, {
      toValue: isHidden ? 1 : 0,
      duration: 180,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
      isInteraction: false,
    });
    motion.start();
    return () => motion.stop();
  }, [isHidden, navOffset, reduceMotion]);
  const hiddenOffset = metrics.contentHeight + insets.bottom + 24;
  const barMotion = useMemo(() => ({
    opacity: navOffset.interpolate({ inputRange: [0, 0.85, 1], outputRange: [1, 0.4, 0] }),
    transform: [{ translateY: navOffset.interpolate({ inputRange: [0, 1], outputRange: [0, hiddenOffset] }) }],
  }), [hiddenOffset, navOffset]);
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
  const [rowWidth, setRowWidth] = useState(0);
  const dark = tokens.scheme === 'dark';

  return (
    <Animated.View
      pointerEvents={isHidden ? 'none' : 'box-none'}
      accessibilityElementsHidden={isHidden}
      importantForAccessibility={isHidden ? 'no-hide-descendants' : 'auto'}
      style={[
        styles.wrap,
        {
          paddingBottom: Math.max(insets.bottom, 9),
          paddingLeft: insets.left + 10,
          paddingRight: insets.right + 10,
        },
        barMotion,
      ]}
      testID="hub-bottom-nav"
    >
      <View style={[styles.surface, {
        backgroundColor: dark ? 'rgba(18,23,31,0.96)' : 'rgba(249,252,255,0.96)',
        borderColor: dark ? 'rgba(201,226,255,0.15)' : 'rgba(41,81,125,0.15)',
        shadowColor: dark ? '#000' : '#102940',
      }]}>
        <View pointerEvents="none" style={[styles.rim, { backgroundColor: dark ? '#ffffff27' : '#ffffff' }]} />
        <View testID="hub-bottom-nav-row" style={[styles.row, { height: metrics.rowHeight }]}
          onLayout={event => setRowWidth(event.nativeEvent.layout.width)}>
          <SelectionHighlight index={items.findIndex(item => activePath === item.path)} count={items.length}
            width={rowWidth} still={reduceMotion || isHidden} dark={dark} />
          {items.map((item) => {
            const Action = item.path === '/menu' ? MenuAction : NavAction;
            return (
              <Action
                key={item.path}
                item={item}
                labelLines={items.length > 5 ? 1 : metrics.lines}
                active={activePath === item.path}
                reduceMotion={reduceMotion || isHidden}
                badgeCount={Math.min(BADGE_OVERFLOW, getNavigationBadgeCount(item.path, unreadCounts))}
                mailState={item.path === '/mail' ? unreadCounts.mail_state : undefined}
                tokens={tokens}
              />
            );
          })}
        </View>
      </View>
    </Animated.View>
  );
}

// Only the menu consumes download progress. NavAction skips identical badge states.
function MenuAction(props: ComponentProps<typeof NavAction>) {
  const { state } = useMobileUpdater();
  return <NavAction {...props} updateStatus={hasPendingMobileUpdate(state) ? state.status : undefined} />;
}

const ROW_PADDING = 4;

const SelectionHighlight = memo(function SelectionHighlight({ index, count, width, still, dark }: {
  index: number; count: number; width: number; still: boolean; dark: boolean;
}) {
  const slot = Math.max(0, width - 2 * ROW_PADDING) / Math.max(count, 1);
  // Keep a 1 dp gap to the bar at both ends, with the same width on every tab.
  const size = slot > 0 ? Math.min(96, slot + 2 * (ROW_PADDING - 1)) : 0;
  const left = ROW_PADDING + (index + 0.5) * slot - size / 2;
  const [x] = useState(() => new Animated.Value(left));
  const previous = useRef({ slot, index });
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { slot, index };
    if (still || slot !== last.slot || last.index < 0 || index < 0 || index === last.index) {
      x.setValue(left);
      return;
    }
    const slide = Animated.timing(x, {
      toValue: left, duration: 185, easing: Easing.out(Easing.cubic), useNativeDriver: true, isInteraction: false,
    });
    slide.start();
    return () => slide.stop();
  }, [index, left, slot, still, x]);
  if (!size || index < 0) return null;
  return (
    <Animated.View testID="hub-bottom-nav-highlight" pointerEvents="none" style={[styles.activePill, {
      width: size, transform: [{ translateX: x }],
      backgroundColor: dark ? 'rgba(53,146,238,0.21)' : 'rgba(48,142,234,0.14)',
      borderColor: dark ? 'rgba(118,193,255,0.23)' : 'rgba(68,152,232,0.2)',
    }]} />
  );
});

const NavAction = memo(function NavAction({
  item,
  labelLines,
  active,
  reduceMotion,
  badgeCount,
  mailState,
  updateStatus,
  tokens,
}: {
  item: MobileNavItem;
  labelLines: number;
  active: boolean;
  reduceMotion: boolean;
  badgeCount: number;
  mailState?: string;
  updateStatus?: ReturnType<typeof useMobileUpdater>['state']['status'];
  tokens: ReturnType<typeof useFluentTokens>;
}) {
  const mailBadge = item.path === '/mail'
    ? getMailNavigationBadgeMeta(mailState, badgeCount)
    : null;
  const showBadge = mailBadge ? mailBadge.showBadge : badgeCount > 0;
  const badgeContent = mailBadge ? mailBadge.badgeContent : badgeCount;
  const badgeWarning = mailBadge?.needsAttention;
  const activeColor = tokens.scheme === 'dark' ? tokens.primaryLight : tokens.primary;
  const showUpdateBadge = updateStatus !== undefined
    && ['available', 'downloading', 'paused', 'verifying', 'ready', 'installing', 'error'].includes(updateStatus);
  const updateBusy = updateStatus === 'downloading' || updateStatus === 'verifying' || updateStatus === 'installing';

  const [selection] = useState(() => new Animated.Value(active ? 1 : 0));
  const iconTransform = useMemo(() => [
    { translateY: selection.interpolate({ inputRange: [0, 1], outputRange: [0, -1.5] }) },
    { scale: selection.interpolate({ inputRange: [0, 1], outputRange: [1, 1.075] }) },
  ], [selection]);
  const previousActive = useRef(active);
  useLayoutEffect(() => {
    const changed = previousActive.current !== active;
    previousActive.current = active;
    if (reduceMotion) {
      selection.setValue(active ? 1 : 0);
      return;
    }
    if (!changed) return;
    const motion = Animated.timing(selection, {
      toValue: active ? 1 : 0,
      duration: active ? 145 : 105,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
      isInteraction: false,
    });
    motion.start();
    return () => motion.stop();
  }, [active, reduceMotion, selection]);

  const [badgeScale] = useState(() => new Animated.Value(1));
  const activePulse = useRef<Animated.CompositeAnimation | null>(null);
  const lastBadgeKeyRef = useRef('');

  const badgeText = typeof badgeContent === 'number' && badgeContent >= BADGE_OVERFLOW ? '99+' : String(badgeContent);
  const badgeKey = showUpdateBadge ? (updateBusy ? 'spinner' : 'arrow') : showBadge ? badgeText : '';
  const animateBadge = Boolean(badgeKey) && !reduceMotion;
  useLayoutEffect(() => {
    if (!animateBadge) return;
    return () => {
      if (!activePulse.current) return;
      activePulse.current.stop();
      activePulse.current = null;
      badgeScale.setValue(1);
    };
  }, [animateBadge, badgeScale]);
  useLayoutEffect(() => {
    const previous = lastBadgeKeyRef.current;
    lastBadgeKeyRef.current = badgeKey;
    // Keep the text current during a burst, without shrinking it on every event.
    if (!animateBadge || !previous || previous === badgeKey || activePulse.current) return;
    badgeScale.setValue(0.82);
    const pulse = Animated.spring(badgeScale, {
      toValue: 1,
      useNativeDriver: true,
      isInteraction: false,
      speed: 26,
      bounciness: 9,
    });
    activePulse.current = pulse;
    pulse.start(() => {
      if (activePulse.current === pulse) activePulse.current = null;
    });
  }, [animateBadge, badgeKey, badgeScale]);

  const handlePress = () => {
    if (!active) void hapticSelection();
    openPortalPath(item.path);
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
        <Animated.View pointerEvents="none" style={{ transform: iconTransform }}>
          <MaterialCommunityIcons name={item.icon} size={24}
            style={active ? [styles.raisedIcon, { textShadowColor: tokens.scheme === 'dark' ? '#001930' : '#97c7ec' }] : undefined}
            color={active ? activeColor : tokens.iconMuted} />
        </Animated.View>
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
              {badgeText}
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
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 20,
    paddingTop: 4,
  },
  surface: {
    elevation: 6,
    borderRadius: 28,
    borderWidth: 1,
    shadowOpacity: 0.15,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: ROW_PADDING,
  },
  rim: { position: 'absolute', top: 0, left: 26, right: 26, height: 1, borderRadius: 1 },
  raisedIcon: { textShadowOffset: { width: 0, height: 1.5 }, textShadowRadius: 1 },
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
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  activePill: {
    position: 'absolute', left: 0, top: 1, bottom: 1, borderRadius: 25, borderWidth: 1,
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
