import { NativeChatDeliveryHost } from '../../src/chat/NativeChatDeliveryHost';
import { Redirect, Tabs, usePathname } from 'expo-router';
import { memo, useRef } from 'react';
import { Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth, useServerCheck } from '../../src/auth/AuthContext';
import { resolveNativeAuthRedirect } from '../../src/auth/nativeAuthGuard';
import { BrandedLoader } from '../../src/components/ui/BrandedLoader';
import { HubBottomNav } from '../../src/components/layout/HubBottomNav';
import { HubConnectionProvider } from '../../src/components/layout/HubConnectionHeader';
import { HubVpnOfflineBanner } from '../../src/components/layout/HubVpnOfflineBanner';
import { isBottomNavHiddenPath } from '../../src/navigation/bottomNavVisibility';
import { resolveShellTabPath } from '../../src/navigation/nativeAccountRoutes';
import { TabScene } from '../../src/navigation/TabScene';
import { useAppFluentTokens } from '../../src/theme/fluentTokens';

function ShellNavigation() {
  const pathname = usePathname();
  const hideBottomNav = isBottomNavHiddenPath(pathname);
  const activePath = resolveShellTabPath(pathname);
  return <HubBottomNav currentPath={activePath} hidden={hideBottomNav} />;
}

function ShellConnectionStatus() {
  const { offlineMode, connectivityOffline, sessionNetworkRestricted, vpnActive } = useAuth();
  const check = useServerCheck();
  const tokens = useAppFluentTokens();
  const insets = useSafeAreaInsets();
  if (!offlineMode || vpnActive || (!connectivityOffline && !sessionNetworkRestricted && check?.ok !== false)) return null;
  const status = sessionNetworkRestricted
    ? 'Доступ из этой сети запрещён'
    : connectivityOffline ? 'Нет сети' : 'Нет связи с сервером';
  return (
    <Text
      accessibilityLiveRegion="polite"
      style={{ color: tokens.warning, backgroundColor: tokens.panelSolid, textAlign: 'center',
        paddingHorizontal: 12, paddingTop: 5, paddingBottom: Math.max(5, insets.bottom), fontSize: 13 }}
    >
      {sessionNetworkRestricted ? status : `${status} · Переподключение…`}
    </Text>
  );
}

const ShellTabs = memo(function ShellTabs() {
  const lastTab = useRef<string | null>(null);
  const tokens = useAppFluentTokens();

  return (
    <View style={[styles.shell, { backgroundColor: tokens.navBg }]}>
      <View style={styles.content}>
        <Tabs
            tabBar={() => <ShellNavigation />}
            screenLayout={({ route, children }) => (
              <TabScene routeKey={route.key} last={lastTab}>{children}</TabScene>
            )}
            screenOptions={{
              headerShown: false,
              animation: 'none',
              freezeOnBlur: true,
              sceneStyle: { backgroundColor: tokens.pageBg },
              tabBarStyle: { position: 'absolute', height: 0, elevation: 0 },
            }}
          >
            <Tabs.Screen name="dashboard" options={{ title: 'Главная' }} />
            <Tabs.Screen name="ai-agent" options={{ title: 'OpenCode', href: null, freezeOnBlur: false }} />
            <Tabs.Screen name="notifications" options={{ title: 'Уведомления', href: null }} />
            <Tabs.Screen name="menu" options={{ title: 'Меню' }} />
            <Tabs.Screen name="chat" options={{ title: 'Чат', href: null }} />
            <Tabs.Screen name="feed" options={{ title: 'Лента', href: null }} />
            <Tabs.Screen name="address-book" options={{ title: 'Адреса', href: null }} />
            <Tabs.Screen name="tasks" options={{ title: 'Задачи', href: null }} />
            <Tabs.Screen name="mail" options={{ title: 'Почта', href: null }} />
            <Tabs.Screen name="database" options={{ title: 'Инвентарь', href: null }} />
            <Tabs.Screen name="my-files" options={{ title: 'Мои файлы', href: null }} />
            <Tabs.Screen name="company-structure" options={{ title: 'Структура', href: null }} />
            <Tabs.Screen name="docflow" options={{ title: '1С ДО', href: null }} />
            <Tabs.Screen name="scan-center" options={{ title: 'Scan Center', href: null }} />
            <Tabs.Screen name="computers" options={{ title: 'Компьютеры', href: null }} />
            <Tabs.Screen name="passwords" options={{ title: 'Пароли', href: null }} />
            <Tabs.Screen name="groups-access" options={{ title: 'Доступ к папкам', href: null }} />
            <Tabs.Screen name="warehouse-1c" options={{ title: 'Склад 1С', href: null }} />
            <Tabs.Screen name="construction" options={{ title: 'Объекты строительства', href: null }} />
            <Tabs.Screen name="mfu" options={{ title: 'МФУ', href: null }} />
            <Tabs.Screen name="statistics" options={{ title: 'Статистика', href: null }} />
            <Tabs.Screen name="monitoring" options={{ title: 'Мониторинг', href: null }} />
        </Tabs>
      </View>
      <ShellConnectionStatus />
      <HubVpnOfflineBanner />
    </View>
  );
});

const styles = {
  shell: { flex: 1 },
  content: { flex: 1 },
} as const;

export default function ShellLayout() {
  const { user, loading, loginChallengeId } = useAuth();
  const redirect = resolveNativeAuthRedirect({ loading, user, loginChallengeId });

  if (loading) return <BrandedLoader />;
  if (redirect) return <Redirect href={redirect} />;

  return (
    <HubConnectionProvider>
      <NativeChatDeliveryHost />
      <ShellTabs />
    </HubConnectionProvider>
  );
}
