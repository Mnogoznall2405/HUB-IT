import { router, useFocusEffect } from 'expo-router';
import { TextInput as PaperTextInput } from 'react-native-paper';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { AppState, Image, Platform, StyleSheet, Text, View } from 'react-native';
import { useAuth } from '../../src/auth/AuthContext';
import { formatApiError } from '../../src/api/formatError';
import { filterNavItems, firstNavRoute } from '../../src/navigation/navItems';
import { postAuthDestination } from '../../src/navigation/postAuthDestination';
import { HubButton } from '../../src/components/ui/HubButton';
import { HubCard } from '../../src/components/ui/HubCard';
import { HubScreen } from '../../src/components/ui/HubScreen';
import { HubTextField } from '../../src/components/ui/HubTextField';
import { Cover } from '../../src/components/ui/WorkspaceVisuals';
import { heading, type FluentTokens, useAppWorkspaceTokens } from '../../src/theme/workspaceTokens';

export default function LoginScreen() {
  const tokens = useAppWorkspaceTokens();
  const styles = useMemo(() => createStyles(tokens), [tokens]);
  const {
    connectivityOffline,
    sessionNetworkRestricted,
    sessionRestoreState,
    retrySessionRestore,
    biometricEnabled,
    login,
    hasPermission,
    unlockWithBiometrics,
    user,
  } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [helpVisible, setHelpVisible] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [biometricSubmitting, setBiometricSubmitting] = useState(false);
  const [invalidField, setInvalidField] = useState<'username' | 'password' | ''>('');
  const usernameRef = useRef<ComponentRef<typeof HubTextField>>(null);
  const passwordRef = useRef<ComponentRef<typeof HubTextField>>(null);
  const attemptInProgressRef = useRef(false);
  const restoreVisible = useRef(false);
  useEffect(() => {
    if (sessionRestoreState === 'unavailable' || sessionRestoreState === 'checking') restoreVisible.current = true;
    if (!restoreVisible.current || !user || attemptInProgressRef.current) return;
    restoreVisible.current = false;
    const home = firstNavRoute(filterNavItems((permission) => user.permissions.includes(permission), user.role));
    router.replace(postAuthDestination(Platform.OS, home) as never);
  }, [sessionRestoreState, user]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') setPasswordVisible(false);
    });
    return () => subscription.remove();
  }, []);
  useFocusEffect(useCallback(() => () => setPasswordVisible(false), []));

  const onBiometricLogin = async () => {
    if (attemptInProgressRef.current) return;
    attemptInProgressRef.current = true;
    // This flow navigates explicitly; keep the restore effect from issuing a
    // second router.replace — postAuthDestination consumes the pending deep link.
    restoreVisible.current = false;
    setPasswordVisible(false);
    setError('');
    setBiometricSubmitting(true);
    try {
      const result = await unlockWithBiometrics();
      const home = firstNavRoute(
        filterNavItems(
          (permission) => result.user.permissions.includes(permission),
          result.user.role,
        ),
      );
      router.replace(postAuthDestination(Platform.OS, home) as never);
    } catch (e: unknown) {
      // Failed attempt: a pending session restore may still succeed and should
      // be allowed to navigate again.
      restoreVisible.current = true;
      setError(formatApiError(e, 'Не удалось войти по биометрии'));
    } finally {
      attemptInProgressRef.current = false;
      setBiometricSubmitting(false);
    }
  };

  const onSubmit = async () => {
    if (attemptInProgressRef.current) return;
    if (!username.trim()) {
      setInvalidField('username');
      setError('Введите логин');
      usernameRef.current?.focus();
      return;
    }
    if (!password) {
      setInvalidField('password');
      setError('Введите пароль');
      passwordRef.current?.focus();
      return;
    }
    setInvalidField('');
    attemptInProgressRef.current = true;
    restoreVisible.current = false;
    setPasswordVisible(false);
    setError('');
    setSubmitting(true);
    try {
      const result = await login(username.trim(), password);
      if (result.status === '2fa_setup_required') {
        router.replace('/(auth)/setup-required');
        return;
      }
      if (result.status === '2fa_required') {
        router.replace('/(auth)/two-factor');
        return;
      }
      const role = result.user?.role ?? user?.role;
      const home = firstNavRoute(
        filterNavItems(
          (p) => result.user?.permissions?.includes(p) ?? hasPermission(p),
          role,
        ),
      );
      router.replace(postAuthDestination(Platform.OS, home) as never);
    } catch (e: unknown) {
      restoreVisible.current = true;
      setError(formatApiError(e, 'Не удалось войти'));
    } finally {
      attemptInProgressRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <HubScreen backgroundColor={tokens.pageBg} scroll keyboardAvoiding>
      <View style={styles.hero}>
        <Cover art="skyline" height={60} />
        <Image
          source={require('../../assets/icon.png')}
          style={styles.logoBadge}
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no"
        />
        <Text style={styles.title} accessibilityRole="header">HUB-IT</Text>
        <Text style={styles.subtitle}>Внутренний портал · hubit.zsgp.ru</Text>
      </View>
      {sessionRestoreState === 'unavailable' || sessionRestoreState === 'checking' || sessionRestoreState === 'expired' || sessionRestoreState === 'deactivated' ? <HubCard>
        <Text accessibilityRole="alert" style={{ color: tokens.textPrimary }}>
          {sessionRestoreState === 'deactivated' ? 'Учётная запись отключена. Обратитесь к администратору.' : sessionRestoreState === 'expired' ? 'Сессия истекла. Войдите снова.' : sessionRestoreState === 'checking' ? 'Проверяем сохранённый вход…' : sessionNetworkRestricted ? 'Доступ из этой сети запрещён.' : connectivityOffline ? 'Нет связи. Проверьте подключение и повторите.' : 'Не удалось проверить сохранённый вход. Сервер недоступен — повторите.'}
        </Text>
        {sessionRestoreState !== 'expired' && sessionRestoreState !== 'deactivated' ? <HubButton
          onPress={retrySessionRestore}
          disabled={sessionRestoreState === 'checking' || submitting || biometricSubmitting}
        >Повторить проверку входа</HubButton> : null}
      </HubCard> : null}
      <HubCard style={styles.card}>
        <HubTextField
          ref={usernameRef}
          label="Логин"
          editable={!submitting && !biometricSubmitting}
          value={username}
          onChangeText={(value) => {
            setUsername(value);
            if (invalidField === 'username') setInvalidField('');
          }}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="username"
          textContentType="username"
          returnKeyType="next"
          blurOnSubmit={false}
          onSubmitEditing={() => passwordRef.current?.focus()}
          error={invalidField === 'username'}
          accessibilityHint={invalidField === 'username' ? 'Поле обязательно для входа' : undefined}
          style={styles.field}
        />
        <HubTextField
          ref={passwordRef}
          label="Пароль"
          value={password}
          onChangeText={(value) => {
            setPassword(value);
            if (invalidField === 'password') setInvalidField('');
          }}
          secureTextEntry={!passwordVisible}
          editable={!submitting && !biometricSubmitting}
          autoCorrect={false}
          autoCapitalize="none"
          right={<PaperTextInput.Icon
            icon={passwordVisible ? 'eye-off-outline' : 'eye-outline'}
            accessibilityLabel={passwordVisible ? 'Скрыть пароль' : 'Показать пароль'}
            forceTextInputFocus={false}
            disabled={submitting || biometricSubmitting}
            onPress={() => setPasswordVisible((visible) => !visible)}
          />}
          autoComplete="current-password"
          textContentType="password"
          returnKeyType="done"
          onSubmitEditing={() => void onSubmit()}
          error={invalidField === 'password'}
          accessibilityHint={invalidField === 'password' ? 'Поле обязательно для входа' : undefined}
          style={styles.field}
        />
        {error ? (
          <Text style={styles.error} accessibilityRole="alert" accessibilityLiveRegion="assertive">
            {error}
          </Text>
        ) : null}
        <HubButton
          mode="contained"
          onPress={() => { void onSubmit(); }}
          loading={submitting}
          disabled={submitting || biometricSubmitting}
          style={styles.button}
        >
          Войти
        </HubButton>
        {biometricEnabled ? (
          <>
            <View style={styles.dividerRow} accessibilityElementsHidden>
              <View style={styles.divider} />
              <Text style={styles.dividerText}>или</Text>
              <View style={styles.divider} />
            </View>
            <HubButton
              mode="outlined"
              icon="fingerprint"
              onPress={() => { void onBiometricLogin(); }}
              loading={biometricSubmitting}
              disabled={submitting || biometricSubmitting}
              style={styles.button}
              accessibilityLabel="Войти по биометрии"
            >
              Войти по биометрии
            </HubButton>
            <Text style={styles.biometricHint}>
              Без интернета откроются только ранее загруженные данные в режиме чтения.
            </Text>
          </>
        ) : null}
        <HubButton
          mode="text"
          accessibilityState={{ expanded: helpVisible }}
          onPress={() => { setPasswordVisible(false); setHelpVisible((visible) => !visible); }}
        >
          Не удаётся войти?
        </HubButton>
        {helpVisible ? (
          <View style={styles.help}>
            <Text style={styles.helpText}>Проверьте логин, раскладку клавиатуры и регистр букв в пароле.</Text>
            <Text style={styles.helpText}>Если сервер недоступен, проверьте интернет и доступ к корпоративной сети.</Text>
            <Text style={styles.helpText}>Если забыли пароль или потеряли доступ к аутентификатору, обратитесь к администратору HUB-IT. Не передавайте пароль и одноразовые коды.</Text>
          </View>
        ) : null}
      </HubCard>
    </HubScreen>
  );
}

const createStyles = (tokens: FluentTokens) => StyleSheet.create({
  hero: { alignItems: 'center', marginBottom: 10, borderRadius: 22, paddingTop: 28, paddingBottom: 10, overflow: 'hidden', backgroundColor: tokens.panelSolid },
  logoBadge: {
    width: 64,
    height: 64,
    borderRadius: 16,
    marginBottom: 6,
  },
  title: { ...heading, fontSize: 28, color: tokens.textPrimary },
  subtitle: { fontSize: 14, textAlign: 'center', color: tokens.textSecondary, marginTop: 4 },
  card: { backgroundColor: tokens.panelSolid, borderRadius: 22 },
  field: { marginBottom: 12 },
  button: { marginTop: 8 },
  dividerRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginVertical: 16 },
  divider: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: tokens.borderSoft },
  dividerText: { color: tokens.textSecondary, fontSize: 13 },
  biometricHint: {
    color: tokens.textSecondary,
    fontSize: 12,
    lineHeight: 18,
    marginTop: 8,
    textAlign: 'center',
  },
  help: { gap: 8, marginTop: 8 },
  helpText: { color: tokens.textSecondary, fontSize: 14, lineHeight: 21 },
  error: { color: tokens.error, marginBottom: 8 },
});
