import { useReducedMotion } from '../src/accessibility/useReducedMotion';
import '../src/notifications/notificationBackgroundTask';
import '../src/lifecycle/mobileBackgroundSync';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { Stack } from 'expo-router';
import { useMemo } from 'react';
import { View } from 'react-native';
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
  const reduceMotion = useReducedMotion();
  const { preferences } = usePreferences();
  const tokens = useFluentTokens(preferences.theme_mode);
  const dark = tokens.scheme === 'dark';
  const theme = useMemo(() => createPaperTheme(tokens.scheme), [tokens.scheme]);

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
            <Stack
              screenLayout={({ route, children }) => (
                <View nativeID={route.name === 'index' ? undefined : 'hubit-root'} style={{ flex: 1 }}>
                  {children}
                </View>
              )}
              screenOptions={({ route }) => ({
                animation: reduceMotion || route.name === '(auth)/login' || route.name === '(shell)'
                  ? 'none'
                  : 'slide_from_right',
                headerShown: false,
                contentStyle: { backgroundColor: tokens.pageBg },
              })}
            />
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
