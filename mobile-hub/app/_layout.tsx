import { useReducedMotion } from '../src/accessibility/useReducedMotion';
import '../src/notifications/notificationBackgroundTask';
import '../src/lifecycle/mobileBackgroundSync';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import { useMemo, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { PaperProvider } from 'react-native-paper';
import { AuthProvider } from '../src/auth/AuthContext';
import { PreferencesProvider, usePreferences } from '../src/preferences/PreferencesContext';
import { AppLifecycle } from '../src/lifecycle/AppLifecycle';
import { AppLockGate } from '../src/auth/AppLockGate';
import { createPaperTheme } from '../src/theme/paperTheme';
import { FluentThemeContext, useFluentTokens } from '../src/theme/fluentTokens';
import { MobileUpdateGate } from '../src/updates/MobileUpdateGate';
import { MobileUpdateProvider } from '../src/updates/useMobileUpdater';
import { DiagnosticsErrorBoundary } from '../src/diagnostics/DiagnosticsErrorBoundary';
import { ReleaseHealthTracker } from '../src/diagnostics/ReleaseHealthTracker';
import { IncomingShareGate } from '../src/share/IncomingShareGate';
import { EquipmentPhotoQueueProvider } from '../src/database/EquipmentPhotoQueue';
import { AppPrivacyShield } from '../src/privacy/AppPrivacyShield';
import { AndroidSystemUi } from '../src/lifecycle/AndroidSystemUi';
import { ScreenSheetHost } from '../src/components/chat/ScreenSheet';
import { BrandedLoader } from '../src/components/ui/BrandedLoader';

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <AuthProvider>
          <PreferencesProvider>
            <MobileUpdateProvider>
              <ThemedRoot />
            </MobileUpdateProvider>
          </PreferencesProvider>
        </AuthProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

function ThemedRoot() {
  const [destinationReady, setDestinationReady] = useState(Platform.OS !== 'android');
  const reduceMotion = useReducedMotion();
  const { preferences } = usePreferences();
  const tokens = useFluentTokens(preferences.theme_mode);
  const dark = tokens.scheme === 'dark';
  const theme = useMemo(() => createPaperTheme(tokens.scheme), [tokens.scheme]);
  const navigationTheme = useMemo(() => {
    const base = dark ? DarkTheme : DefaultTheme;
    return { ...base, colors: { ...base.colors, background: tokens.pageBg, card: tokens.panelSolid } };
  }, [dark, tokens.pageBg, tokens.panelSolid]);

  return (
    <FluentThemeContext.Provider value={tokens}>
      <PaperProvider theme={theme}>
        <StatusBar style={dark ? 'light' : 'dark'} />
        <AndroidSystemUi navigationBarStyle={dark ? 'light' : 'dark'} />
        <ReleaseHealthTracker />
        <ScreenSheetHost>
        <DiagnosticsErrorBoundary>
          <AppLifecycle />
          <AppPrivacyShield />
          <EquipmentPhotoQueueProvider>
            <ThemeProvider value={navigationTheme}>
            <Stack
              layout={Platform.OS !== 'android' ? undefined : ({ children, state }) => (
                <>
                  {/* The index route detaches before the destination draws on Android. */}
                  {!destinationReady || state.routes[state.index]?.name === 'index' ? (
                    <View style={StyleSheet.absoluteFill} pointerEvents="none">
                      <BrandedLoader />
                    </View>
                  ) : null}
                  {children}
                </>
              )}
              screenLayout={({ route, children }) => (
                <View
                  nativeID={route.name === 'index' ? undefined : 'hubit-root'}
                  onLayout={destinationReady || route.name === 'index' ? undefined : () => setDestinationReady(true)}
                  style={{ flex: 1 }}
                >
                  {children}
                </View>
              )}
              screenOptions={({ route }) => ({
                animation: reduceMotion || route.name === '(auth)/login' || route.name === '(shell)'
                  ? 'none'
                  : 'slide_from_right',
                headerShown: false,
                contentStyle: {
                  backgroundColor: Platform.OS === 'android' && route.name === 'index' ? 'transparent' : tokens.pageBg,
                },
              })}
            />
            </ThemeProvider>
          </EquipmentPhotoQueueProvider>
        </DiagnosticsErrorBoundary>
        </ScreenSheetHost>
        <AppLockGate />
        <MobileUpdateGate />
        <IncomingShareGate />
      </PaperProvider>
    </FluentThemeContext.Provider>
  );
}
