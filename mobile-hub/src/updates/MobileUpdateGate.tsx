import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, AppState, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useReducedMotion } from '../accessibility/useReducedMotion';
import { useAuth } from '../auth/AuthContext';
import { isNativeChatDeliveryBlocked, subscribeNativeChatDeliveryGate } from '../chat/nativeChatDeliveryGate';
import { heading, useAppWorkspaceTokens, type FluentTokens } from '../theme/workspaceTokens';
import { formatMobileUpdateSize } from './mobileUpdate';
import { hasBackgroundUpdateSupport } from './mobileUpdateInstaller';
import { hasPendingMobileUpdate, useMobileUpdater, type MobileUpdaterController } from './useMobileUpdater';

export function MobileUpdateGate() {
  const { user } = useAuth();
  const updater = useMobileUpdater();
  const { feed, required } = updater.state;
  if (!user || !feed) return null;
  if (!required && (Platform.OS !== 'android' || !hasPendingMobileUpdate(updater.state))) return null;

  // Preserve a dismissal through rechecks of the same APK, not across builds.
  const key = [user.id, feed.version, feed.versionCode, feed.sha256].join(':');
  return <UpdateDialog key={key} updater={updater} />;
}

function UpdateDialog({ updater }: { updater: MobileUpdaterController }) {
  const tokens = useAppWorkspaceTokens();
  const styles = useMemo(() => createStyles(tokens), [tokens]);
  const reduceMotion = useReducedMotion();
  const { logout, loading, appLockPendingUnlock, offlineMode } = useAuth();
  const { state, checkForUpdate, installUpdate, openInstallerSettings } = updater;
  const { required, status, feed } = state;
  // AppLockGate publishes the same lock for cold starts and returning from background.
  const locked = useSyncExternalStore(subscribeNativeChatDeliveryGate, isNativeChatDeliveryBlocked);
  const [active, setActive] = useState(AppState.currentState !== 'background');
  const [dismissed, setDismissed] = useState<'offer' | 'ready' | null>(null);
  const [engaged, setEngaged] = useState(false);
  useEffect(() => {
    const sub = AppState.addEventListener('change', next => setActive(next === 'active'));
    return () => sub.remove();
  }, []);

  const ready = status === 'ready';
  if (!feed) return null;
  if (!required) {
    if (!active || locked || loading || appLockPendingUnlock) return null;
    if (dismissed === 'ready' || (dismissed === 'offer' && !ready)) return null;
    const verifyingBackground = status === 'verifying' && Boolean(state.backgroundState);
    if (!engaged && !ready && !verifyingBackground && !['available', 'paused', 'downloading'].includes(status)) return null;
    if (offlineMode && !ready && !engaged && !state.backgroundState) return null;
  }
  const dismiss = () => {
    if (!required) {
      setDismissed(ready ? 'ready' : 'offer');
      setEngaged(false);
    }
  };
  const failed = status === 'error';
  const permission = state.canOpenInstallerSettings;
  const title = required ? 'Нужно обновить HUB-IT'
    : ready ? 'Обновление готово'
    : failed ? 'Не удалось обновить HUB-IT'
    : status === 'paused' ? 'Загрузка приостановлена'
    : status === 'downloading' ? 'Скачиваем обновление'
    : status === 'verifying' ? 'Проверяем обновление'
    : status === 'installing' ? 'Установка обновления'
    : 'Доступно обновление HUB-IT';
  const busy = ['downloading', 'verifying', 'installing'].includes(state.status);
  const checking = state.status === 'checking';
  const actionLabel = state.status === 'paused'
    ? 'Продолжить'
    : state.status === 'ready'
      ? 'Установить'
      // Background-capable builds always need the second tap after the
      // download finishes: the first tap only downloads.
      : hasBackgroundUpdateSupport() ? 'Скачать' : 'Скачать и установить';
  const busyLabel = status === 'verifying' ? 'Проверка APK…' : 'Открытие установщика…';
  const percent = Math.floor(Math.max(0, Math.min(1, state.progress)) * 100);
  const primaryLabel = checking ? 'Проверка…' : busy ? busyLabel
    : permission ? 'Разрешить установку APK' : failed ? 'Повторить' : actionLabel;
  const runAction = () => {
    setEngaged(true);
    setDismissed(null);
    if (permission) void openInstallerSettings();
    else if (state.checkFailed) void checkForUpdate();
    else void installUpdate();
  };
  const primaryDisabled = busy || checking;

  return (
    <Modal
      visible
      transparent={!required}
      animationType={reduceMotion ? 'none' : 'fade'}
      presentationStyle={required ? 'fullScreen' : 'overFullScreen'}
      onRequestClose={dismiss}
    >
      <SafeAreaView style={[styles.page, !required && styles.scrim]} accessibilityViewIsModal>
        <ScrollView
          testID="mobile-update-scroll"
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.card}>
            <View style={styles.iconShell}>
              <MaterialCommunityIcons
                name={ready ? 'check-circle-outline' : 'cellphone-arrow-down'}
                size={34}
                color={tokens.accentText}
                accessibilityElementsHidden
                importantForAccessibility="no"
              />
            </View>
            <Text style={styles.title} accessibilityRole="header">{title}</Text>
            <Text style={styles.meta}>
              Версия {feed.version}{feed.versionCode ? ` · сборка ${feed.versionCode}` : ''} · {formatMobileUpdateSize(feed.sizeBytes)}
            </Text>
            {required || status !== 'available' || engaged ? (
              <Text style={styles.body} accessibilityLiveRegion="polite">{state.message}</Text>
            ) : null}
            {feed.changelog.length && (required || status === 'available') ? (
              <View style={styles.changelog}>
                {feed.changelog.map((item, index) => (
                  <Text key={index} style={styles.changelogItem}>• {item}</Text>
                ))}
              </View>
            ) : null}
            {state.status === 'downloading' || state.status === 'paused' || state.status === 'verifying' ? (
              <View
                style={styles.progress}
                accessible
                accessibilityRole="progressbar"
                accessibilityLabel={state.status === 'verifying' ? 'Проверка APK' : 'Загрузка обновления'}
                accessibilityValue={{
                  min: 0,
                  max: 100,
                  now: percent,
                  text: `${percent} процентов`,
                }}
              >
                <View style={styles.track}>
                  <View style={[styles.fill, { width: `${percent}%` }]} />
                </View>
                <Text style={styles.progressText}>
                  {percent}% · {formatMobileUpdateSize(state.bytesWritten) || '0 МБ'} из {formatMobileUpdateSize(state.totalBytes || feed.sizeBytes)}
                </Text>
              </View>
            ) : null}
            {status !== 'downloading' ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={primaryLabel}
                accessibilityState={{ busy: primaryDisabled, disabled: primaryDisabled }}
                disabled={primaryDisabled}
                onPress={runAction}
                style={({ pressed }) => [
                  styles.primaryAction,
                  primaryDisabled && styles.primaryActionBusy,
                  pressed && { opacity: 0.85 },
                ]}
              >
                {busy || checking ? (
                  <ActivityIndicator size="small" color="#ffffff" />
                ) : (
                  <MaterialCommunityIcons name={permission ? 'cog-outline' : failed ? 'refresh' : ready ? 'cellphone-arrow-down' : 'download'} size={18} color="#ffffff" />
                )}
                <Text style={styles.primaryActionText}>{primaryLabel}</Text>
              </Pressable>
            ) : null}
            {!required ? (
              <Pressable
                accessibilityRole="button"
                onPress={dismiss}
                style={({ pressed }) => [styles.secondaryAction, pressed && { opacity: 0.75 }]}
              >
                <Text style={styles.secondaryActionText}>{busy ? 'Свернуть' : 'Позже'}</Text>
              </Pressable>
            ) : (
              <>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => { void checkForUpdate(); }}
                  disabled={primaryDisabled}
                  style={({ pressed }) => [styles.secondaryAction, pressed && { opacity: 0.75 }, primaryDisabled && { opacity: 0.5 }]}
                >
                  <MaterialCommunityIcons name="refresh" size={17} color={tokens.accentText} />
                  <Text style={styles.secondaryActionText}>Проверить снова</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => { void logout(); }}
                  disabled={primaryDisabled}
                  style={({ pressed }) => [styles.secondaryAction, pressed && { opacity: 0.75 }, primaryDisabled && { opacity: 0.5 }]}
                >
                  <Text style={styles.secondaryActionText}>Выйти из учётной записи</Text>
                </Pressable>
              </>
            )}
          </View>
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const createStyles = (tokens: FluentTokens) => StyleSheet.create({
  page: {
    flex: 1,
    backgroundColor: tokens.pageBg,
  },
  scrim: { backgroundColor: 'rgba(4, 12, 24, 0.62)' },
  scroll: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: { width: '100%', maxWidth: 440, gap: 10, borderRadius: 24, padding: 18, backgroundColor: tokens.panelSolid },
  iconShell: {
    width: 50,
    height: 50,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    backgroundColor: tokens.accentSoft,
  },
  title: { ...heading, color: tokens.textPrimary, fontSize: 21, lineHeight: 28, textAlign: 'center' },
  body: { color: tokens.textSecondary, fontSize: 14, lineHeight: 21, textAlign: 'center' },
  meta: { color: tokens.textSecondary, fontSize: 12, textAlign: 'center' },
  changelog: { gap: 5, padding: 12, borderRadius: 12, backgroundColor: tokens.panelMuted },
  changelogItem: { color: tokens.textSecondary, fontSize: 13, lineHeight: 19 },
  primaryAction: {
    minHeight: 44,
    borderRadius: 12,
    backgroundColor: tokens.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  primaryActionBusy: { opacity: 0.78 },
  secondaryAction: {
    minHeight: 44,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  secondaryActionText: { color: tokens.accentText, fontSize: 14, fontWeight: '700', textAlign: 'center', flexShrink: 1 },
  primaryActionText: { color: '#ffffff', fontSize: 15, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  progress: { gap: 8, paddingTop: 6 },
  track: { height: 7, borderRadius: 4, backgroundColor: tokens.accentSoft, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 4, backgroundColor: tokens.accentText },
  progressText: { color: tokens.textSecondary, fontSize: 12, textAlign: 'right' },
});
