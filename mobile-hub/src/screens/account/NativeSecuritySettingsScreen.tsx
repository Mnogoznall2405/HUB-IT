import * as Clipboard from 'expo-clipboard';
import * as ScreenCapture from 'expo-screen-capture';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { APP_LOCK_TIMEOUT_LABELS } from '../../account/accountConstants';
import {
  formatDateTime,
  twoFaPolicyLabel,
} from '../../account/accountFormat';
import * as authSecurityApi from '../../api/authSecurityApi';
import { formatApiError } from '../../api/formatError';
import { APP_LOCK_TIMEOUT_OPTIONS } from '../../auth/biometricAuth';
import { useAuth } from '../../auth/AuthContext';
import { useNativeCommands } from '../../native/useNativeCommands';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens } from '../../theme/workspaceTokens';
import {
  AccountField,
  AccountPrimaryButton,
  AccountScreenScaffold,
  AccountSecondaryButton,
  AccountSectionCard,
  AccountStatusText,
} from './AccountChrome';
import { goBackOrReplace } from './accountBack';
import { MyDevicesCard } from './MyDevicesCard';

type LockState = {
  enabled?: boolean;
  timeoutSeconds?: number;
  biometricEnabled?: boolean;
};

export function NativeSecuritySettingsScreen() {
  const { biometricEnrollmentAvailable, user, refreshUser } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const { execute } = useNativeCommands();
  const [devices, setDevices] = useState<authSecurityApi.TrustedDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const codesGeneration = useRef(0);
  useEffect(() => {
    if (!backupCodes.length) return;
    const key = 'hubit-backup-codes';
    let active = true;
    void ScreenCapture.preventScreenCaptureAsync(key).then(() => {
      if (!active) void ScreenCapture.allowScreenCaptureAsync(key).catch(() => undefined);
    }).catch(() => setBackupCodes([]));
    return () => {
      active = false;
      void ScreenCapture.allowScreenCaptureAsync(key).catch(() => undefined);
    };
  }, [backupCodes.length]);
  useFocusEffect(useCallback(() => {
    const clear = () => { codesGeneration.current += 1; setBackupCodes([]); };
    const subscription = AppState.addEventListener('change', state => { if (state !== 'active') clear(); });
    return () => { subscription.remove(); clear(); };
  }, [user?.id]));
  const [lockState, setLockState] = useState<LockState | null>(null);
  const [busy, setBusy] = useState('');
  const [status, setStatus] = useState({ error: '', message: '' });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const results = await Promise.allSettled([
        authSecurityApi.listTrustedDevices().then(setDevices),
        (execute('appLock.getState') as Promise<LockState>).then(setLockState),
      ]);
      const failures = results.flatMap((result, index) => result.status === 'rejected'
        ? [formatApiError(result.reason, index === 0
          ? 'Не удалось загрузить доверенные устройства.'
          : 'Не удалось загрузить локальную блокировку.')]
        : []);
      setStatus({ error: failures.join('\n'), message: '' });
    } catch (error) {
      setStatus({ error: formatApiError(error, 'Не удалось загрузить безопасность.'), message: '' });
    } finally {
      setLoading(false);
    }
  }, [execute]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRegenerateCodes = useCallback(() => {
    Alert.alert('Новые резервные коды', 'Текущие коды перестанут работать.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Сгенерировать',
        onPress: () => {
          void (async () => {
            setBusy('codes');
            const generation = ++codesGeneration.current;
            try {
              const codes = await authSecurityApi.regenerateBackupCodes();
              if (generation !== codesGeneration.current || AppState.currentState !== 'active') return;
              setBackupCodes(codes);
              setStatus({ error: '', message: 'Новые резервные коды готовы. Сохраните их в надёжном месте.' });
            } catch (error) {
              setStatus({ error: formatApiError(error, 'Не удалось сгенерировать резервные коды.'), message: '' });
            } finally {
              setBusy('');
            }
          })();
        },
      },
    ]);
  }, []);

  const handleReset2fa = useCallback(() => {
    Alert.alert('Сбросить 2FA?', 'Будут отозваны резервные коды и доверенные устройства.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Сбросить',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setBusy('reset');
            try {
              await authSecurityApi.resetOwnTwoFactor();
              setBackupCodes([]);
              await refreshUser();
              await load();
              setStatus({ error: '', message: '2FA сброшен. Настройте его заново при следующем входе.' });
            } catch (error) {
              setStatus({ error: formatApiError(error, 'Не удалось сбросить 2FA.'), message: '' });
            } finally {
              setBusy('');
            }
          })();
        },
      },
    ]);
  }, [load, refreshUser]);

  const handleRevoke = useCallback((device: authSecurityApi.TrustedDevice) => {
    Alert.alert('Отозвать ключ входа?', `Ключ «${device.label || 'Passkey'}» перестанет работать на всех устройствах, где он используется. Запись в менеджере паролей нужно удалить вручную.`, [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Отозвать',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            try {
              await authSecurityApi.revokeTrustedDevice(device.id);
              await load();
              setStatus({ error: '', message: 'Устройство отозвано.' });
            } catch (error) {
              setStatus({ error: formatApiError(error, 'Не удалось отозвать устройство.'), message: '' });
            }
          })();
        },
      },
    ]);
  }, [load]);

  const copyCodes = useCallback(async () => {
    await Clipboard.setStringAsync(backupCodes.join('\n'));
    setStatus({ error: '', message: 'Коды скопированы.' });
  }, [backupCodes]);

  const timeoutSeconds = Number(lockState?.timeoutSeconds ?? 60);
  const lockEnabled = Boolean(lockState?.enabled);
  const biometricEnabled = Boolean(lockState?.biometricEnabled);
  const canReauthenticateForBiometrics = Boolean(user?.is_2fa_enabled);

  const handleBiometricAction = useCallback(async () => {
    if (!biometricEnabled && !biometricEnrollmentAvailable) {
      router.push('/(auth)/login' as never);
      return;
    }

    setBusy('bio');
    try {
      const next = await execute(biometricEnabled ? 'biometrics.disable' : 'biometrics.enable') as LockState;
      setLockState(next);
      setStatus({
        error: '',
        message: biometricEnabled ? 'Вход по биометрии отключён.' : 'Вход по биометрии включён.',
      });
    } catch (error) {
      setStatus({ error: formatApiError(error, 'Не удалось изменить вход по биометрии.'), message: '' });
    } finally {
      setBusy('');
    }
  }, [biometricEnabled, biometricEnrollmentAvailable, execute]);

  return (
    <AccountScreenScaffold
      title="Безопасность"
      tokens={tokens}
      onBack={() => goBackOrReplace('/(shell)/menu/settings')}
    >
      <AccountStatusText tokens={tokens} error={status.error} message={status.message} />
      <AccountSectionCard tokens={tokens} icon="shield-check-outline" title="2FA" description="Состояние двухфакторной защиты текущей учётной записи.">
        <AccountField tokens={tokens} label="2FA" value={user?.is_2fa_enabled ? 'Включён' : 'Не включён'} />
        <AccountField tokens={tokens} label="Политика 2FA" value={twoFaPolicyLabel(user?.twofa_policy)} />
        <AccountField tokens={tokens} label="Текущий вход" value={user?.network_zone === 'internal' ? 'Внутренняя сеть' : 'Внешняя сеть'} />
        <AccountField tokens={tokens} label="2FA нужен сейчас" value={user?.twofa_required_for_current_request ? 'Да' : 'Нет'} />
        <View style={styles.actions}>
          <AccountPrimaryButton
            tokens={tokens}
            disabled={Boolean(busy)}
            loading={busy === 'codes'}
            label="Новые резервные коды"
            onPress={handleRegenerateCodes}
          />
          <AccountSecondaryButton
            tokens={tokens}
            danger
            disabled={Boolean(busy)}
            loading={busy === 'reset'}
            label="Сбросить свой 2FA"
            onPress={handleReset2fa}
          />
        </View>
        {backupCodes.length ? (
          <View style={[styles.codes, { borderColor: tokens.borderSoft, backgroundColor: tokens.panelMuted }]}>
            {backupCodes.map((code) => (
              <Text key={code} selectable style={{ color: tokens.textPrimary, fontWeight: '800' }}>{code}</Text>
            ))}
            <AccountSecondaryButton tokens={tokens} label="Скопировать" onPress={() => { void copyCodes(); }} />
          </View>
        ) : null}
      </AccountSectionCard>

      <AccountSectionCard tokens={tokens} icon="fingerprint" title="Блокировка приложения" description="Вход по биометрии включается только после подтверждения пароля и 2FA. Блокировка после сворачивания выключена по умолчанию.">
        <View style={styles.actions}>
          <AccountPrimaryButton
            tokens={tokens}
            disabled={Boolean(busy) || (!biometricEnabled && !biometricEnrollmentAvailable && !canReauthenticateForBiometrics)}
            loading={busy === 'bio'}
            label={biometricEnabled
              ? 'Отключить вход по биометрии'
              : biometricEnrollmentAvailable
                ? 'Включить вход по биометрии'
                : canReauthenticateForBiometrics
                  ? 'Подтвердить вход и 2FA'
                  : 'Сначала настройте 2FA'}
            onPress={() => { void handleBiometricAction(); }}
            testID="native-security-biometric-action"
          />
        </View>
        {!biometricEnabled && !biometricEnrollmentAvailable ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.biometricNotice, { color: tokens.textSecondary, backgroundColor: tokens.panelMuted }]}
          >
            {canReauthenticateForBiometrics
              ? 'Для включения повторно войдите по логину и паролю и подтвердите 2FA. До успешного подтверждения текущая сессия и настройки не изменятся.'
              : 'Вход по биометрии недоступен без 2FA. Сначала настройте двухфакторную аутентификацию.'}
          </Text>
        ) : null}
        <View style={styles.switchRow}>
          <Text style={{ color: tokens.textPrimary, fontWeight: '700', flex: 1 }}>Блокировать после сворачивания</Text>
          <Switch
            accessible
            accessibilityLabel="Блокировать после сворачивания"
            accessibilityState={{ checked: lockEnabled, disabled: !biometricEnabled || Boolean(busy) }}
            value={lockEnabled}
            disabled={!biometricEnabled || Boolean(busy)}
            onValueChange={(value) => {
              void (async () => {
                try {
                  const nextTimeout = value
                    // 0 is a valid choice («блокировать сразу») — only a
                    // missing/invalid stored value falls back to the default.
                    ? (Number.isFinite(timeoutSeconds) && timeoutSeconds >= 0 ? timeoutSeconds : 900)
                    : timeoutSeconds;
                  const next = await execute('appLock.update', {
                    enabled: value,
                    timeoutSeconds: nextTimeout,
                  }) as LockState;
                  setLockState(next);
                } catch (error) {
                  setStatus({ error: formatApiError(error, 'Не удалось изменить блокировку.'), message: '' });
                }
              })();
            }}
          />
        </View>
        {APP_LOCK_TIMEOUT_OPTIONS.map((value) => (
          <Pressable
            key={value}
            disabled={!biometricEnabled || !lockEnabled}
            accessibilityRole="radio"
            accessibilityState={{ selected: timeoutSeconds === value, disabled: !biometricEnabled || !lockEnabled }}
            accessibilityLabel={APP_LOCK_TIMEOUT_LABELS[value]}
            onPress={() => {
              void (async () => {
                try {
                  const next = await execute('appLock.update', { enabled: true, timeoutSeconds: value }) as LockState;
                  setLockState(next);
                } catch (error) {
                  setStatus({ error: formatApiError(error, 'Не удалось изменить таймаут.'), message: '' });
                }
              })();
            }}
            style={[
              styles.choice,
              {
                opacity: !biometricEnabled || !lockEnabled ? 0.45 : 1,
                borderColor: timeoutSeconds === value ? tokens.selectedBorder : tokens.borderSoft,
                backgroundColor: timeoutSeconds === value ? tokens.selected : tokens.actionBg,
              },
            ]}
          >
            <Text style={{ color: tokens.textPrimary, fontWeight: '700' }}>{APP_LOCK_TIMEOUT_LABELS[value]}</Text>
          </Pressable>
        ))}
      </AccountSectionCard>

      <MyDevicesCard tokens={tokens} />
      <AccountSectionCard tokens={tokens} icon="key-outline" title="Ключи входа (passkey)" description="Ключ может синхронизироваться между устройствами. Регистрация доступна в браузере.">
        {loading ? <Text style={{ color: tokens.textSecondary }}>Загрузка…</Text> : devices.filter(device => device.is_active !== false).length === 0 ? (
          <Text style={{ color: tokens.textSecondary }}>Активных ключей входа нет.</Text>
        ) : devices.filter(device => device.is_active !== false).map((device) => (
          <View key={device.id} style={[styles.device, { borderColor: tokens.borderSoft }]}>
            <Text style={{ color: tokens.textPrimary, fontWeight: '800' }}>
              {device.label || 'Доверенное устройство'}
              {device.is_current_device ? ' · текущее' : ''}
              {device.is_active === false ? ' · отозвано' : ''}
            </Text>
            <Text style={{ color: tokens.textSecondary, fontSize: 12 }}>Создано: {formatDateTime(device.created_at)}</Text>
            <Text style={{ color: tokens.textSecondary, fontSize: 12 }}>Последнее использование: {formatDateTime(device.last_used_at)}</Text>
            {device.is_active === false ? null : (
              <View style={{ marginTop: 8 }}>
                <AccountSecondaryButton tokens={tokens} danger label="Отозвать ключ" onPress={() => handleRevoke(device)} />
              </View>
            )}
          </View>
        ))}
      </AccountSectionCard>
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  actions: { gap: 8, marginBottom: 8 },
  codes: { marginTop: 10, borderWidth: 1, borderRadius: 12, padding: 12, gap: 6 },
  biometricNotice: {
    borderRadius: 10,
    fontSize: 13,
    lineHeight: 19,
    marginBottom: 12,
    padding: 10,
  },
  switchRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  choice: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1,
    justifyContent: 'center',
    paddingHorizontal: 12,
    marginBottom: 8,
  },
  device: { borderTopWidth: 1, paddingVertical: 10 },
});
