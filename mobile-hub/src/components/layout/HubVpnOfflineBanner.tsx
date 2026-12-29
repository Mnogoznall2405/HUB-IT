import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { usePathname } from 'expo-router';
import { useEffect, useState } from 'react';
import { Keyboard, Pressable, StyleSheet, Text, View } from 'react-native';
import { useWindowFontScale } from './useWindowLayout';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '../../auth/AuthContext';
import { isBottomNavHiddenPath } from '../../navigation/bottomNavVisibility';
import { bottomNavMetrics } from '../../navigation/bottomNavMetrics';
import { openAndroidVpnSettings } from '../../system/androidVpnSettings';
import { useAppFluentTokens, type FluentTokens } from '../../theme/fluentTokens';

export type VpnOfflineBannerState = 'unreachable' | 'restricted' | null;

/**
 * The plaque matters only while the tunnel is the prime suspect: Android
 * reports VPN as the active transport and HUB-IT either stopped answering
 * (offline cache mode) or rejected this network outright. A reachable server
 * never raises it — a working VPN must not be blamed.
 */
export function resolveVpnOfflineBannerState(input: {
  vpnActive: boolean;
  offlineMode: boolean;
  networkRestricted: boolean;
}): VpnOfflineBannerState {
  if (!input.vpnActive) return null;
  if (input.networkRestricted) return 'restricted';
  if (input.offlineMode) return 'unreachable';
  return null;
}

const BANNER_COPY: Record<Exclude<VpnOfflineBannerState, null>, { title: string; body: string }> = {
  unreachable: {
    title: 'VPN подключён',
    body: 'Нет связи с сервером HUB-IT. Отключите VPN — корпоративная сеть обычно недоступна через него.',
  },
  restricted: {
    title: 'VPN подключён',
    body: 'Сервер запретил доступ из этой сети. Отключите VPN и проверьте снова.',
  },
};

export function HubVpnOfflineBanner() {
  const { vpnActive, offlineMode, sessionNetworkRestricted } = useAuth();
  const state = resolveVpnOfflineBannerState({
    vpnActive,
    offlineMode,
    networkRestricted: sessionNetworkRestricted,
  });
  const tokens = useAppFluentTokens();
  const insets = useSafeAreaInsets();
  const fontScale = useWindowFontScale();
  const pathname = usePathname();
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardVisible(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardVisible(false));
    const willHide = Keyboard.addListener('keyboardWillHide', () => setKeyboardVisible(false));
    return () => { show.remove(); hide.remove(); willHide.remove(); };
  }, []);

  // A dismissed plaque stays down for the whole occurrence; it rearms only
  // after the link actually recovers, so flapping probes do not spam it.
  useEffect(() => {
    if (!state) setDismissed(false);
  }, [state]);

  if (!state || dismissed) return null;

  const navHidden = isBottomNavHiddenPath(pathname) || keyboardVisible;
  const navClearance = bottomNavMetrics(fontScale).contentHeight + Math.max(insets.bottom, 9);
  const bottom = navHidden ? Math.max(insets.bottom, 9) + 10 : navClearance + 10;

  return (
    <HubVpnOfflineBannerView
      tokens={tokens}
      state={state}
      bottom={bottom}
      onOpenVpnSettings={() => { void openAndroidVpnSettings().catch(() => undefined); }}
      onDismiss={() => setDismissed(true)}
    />
  );
}

export function HubVpnOfflineBannerView({
  tokens,
  state,
  bottom,
  onOpenVpnSettings,
  onDismiss,
}: {
  tokens: FluentTokens;
  state: Exclude<VpnOfflineBannerState, null>;
  bottom: number;
  onOpenVpnSettings: () => void;
  onDismiss: () => void;
}) {
  const copy = BANNER_COPY[state];
  return (
    <View
      testID="hub-vpn-offline-banner"
      accessibilityLiveRegion="polite"
      style={[
        styles.card,
        {
          bottom,
          backgroundColor: tokens.panelSolid,
          borderColor: tokens.warning,
          shadowColor: tokens.scheme === 'dark' ? '#000' : '#0f172a',
        },
      ]}
    >
      <View style={[styles.iconShell, { backgroundColor: tokens.accentSoft }]}>
        <MaterialCommunityIcons
          name="shield-alert-outline"
          size={24}
          color={tokens.warning}
          accessibilityElementsHidden
          importantForAccessibility="no"
        />
      </View>
      <View style={styles.copy}>
        <View
          accessible
          accessibilityRole="alert"
          accessibilityLabel={`${copy.title}. ${copy.body}`}
        >
          <Text style={[styles.title, { color: tokens.textPrimary }]}>{copy.title}</Text>
          <Text style={[styles.body, { color: tokens.textSecondary }]}>{copy.body}</Text>
        </View>
        <Pressable
          testID="hub-vpn-offline-open-settings"
          accessibilityRole="button"
          accessibilityLabel="Открыть настройки VPN"
          onPress={onOpenVpnSettings}
          style={({ pressed }) => [
            styles.action,
            { backgroundColor: tokens.primary },
            pressed && { opacity: 0.85 },
          ]}
        >
          <Text style={styles.actionText}>Настройки VPN</Text>
        </Pressable>
      </View>
      <Pressable
        testID="hub-vpn-offline-dismiss"
        accessibilityRole="button"
        accessibilityLabel="Скрыть предупреждение о VPN"
        onPress={onDismiss}
        hitSlop={8}
        style={({ pressed }) => [styles.close, pressed && { opacity: 0.7 }]}
      >
        <MaterialCommunityIcons name="close" size={19} color={tokens.iconMuted} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    position: 'absolute',
    left: 10,
    right: 10,
    zIndex: 15,
    elevation: 9,
    borderWidth: 1,
    borderRadius: 18,
    padding: 12,
    paddingRight: 8,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 11,
    shadowOpacity: 0.2,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
  },
  iconShell: {
    width: 42,
    height: 42,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  copy: { flex: 1, minWidth: 0 },
  title: { fontSize: 14, lineHeight: 19, fontWeight: '800' },
  body: { marginTop: 2, fontSize: 12, lineHeight: 17 },
  action: {
    alignSelf: 'flex-start',
    minHeight: 32,
    marginTop: 9,
    borderRadius: 10,
    paddingHorizontal: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionText: { color: '#fff', fontSize: 12, fontWeight: '800' },
  close: { padding: 4 },
});
