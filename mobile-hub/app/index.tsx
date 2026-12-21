import { Redirect } from 'expo-router';
import { useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { BrandedLoader } from '../src/components/ui/BrandedLoader';
import { HubButton } from '../src/components/ui/HubButton';
import { useAuth } from '../src/auth/AuthContext';
import { formatApiError } from '../src/api/formatError';
import { filterNavItems, firstNavRoute } from '../src/navigation/navItems';
import { postAuthDestination, type PostAuthDestination } from '../src/navigation/postAuthDestination';
import { resolveNativeAuthRedirect } from '../src/auth/nativeAuthGuard';
import { useAppFluentTokens } from '../src/theme/fluentTokens';

export default function Index() {
  const {
    user, loading, loginChallengeId, hasPermission, biometricEnabled, unlockWithBiometrics,
  } = useAuth();
  const tokens = useAppFluentTokens();
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState('');

  const onBiometricUnlock = async () => {
    if (unlocking) return;
    setUnlocking(true);
    setUnlockError('');
    try {
      // On success `user` is set and this screen redirects below — including a
      // pending deep link — without waiting for the network session check.
      await unlockWithBiometrics();
    } catch (cause: unknown) {
      setUnlockError(formatApiError(cause, 'Не удалось войти по отпечатку'));
    } finally {
      setUnlocking(false);
    }
  };

  let destination: PostAuthDestination | null = resolveNativeAuthRedirect({ loading, user, loginChallengeId });
  if (!loading && !destination && user) {
    const home = firstNavRoute(filterNavItems(hasPermission, user.role));
    destination = postAuthDestination(Platform.OS, home);
  }

  // Redirect renders nothing while the native stack prepares the next screen.
  return (
    <View style={styles.screen}>
      <BrandedLoader label={loading ? undefined : 'Открываем приложение'} />
      {destination ? <Redirect href={destination as never} /> : null}
      {loading && biometricEnabled ? (
        <View style={styles.biometricDock}>
          <HubButton
            mode="outlined"
            icon="fingerprint"
            onPress={() => { void onBiometricUnlock(); }}
            loading={unlocking}
            disabled={unlocking}
            accessibilityLabel="Войти по отпечатку пальца"
          >
            Войти по отпечатку
          </HubButton>
          {unlockError ? (
            <Text accessibilityRole="alert" style={[styles.unlockError, { color: tokens.error }]}>
              {unlockError}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  biometricDock: {
    position: 'absolute',
    left: 24,
    right: 24,
    bottom: 48,
  },
  unlockError: {
    marginTop: 10,
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
  },
});
