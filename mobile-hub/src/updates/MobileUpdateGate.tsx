import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useMemo } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ProgressBar } from 'react-native-paper';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useReducedMotion } from '../accessibility/useReducedMotion';
import { useAuth } from '../auth/AuthContext';
import { heading, useAppWorkspaceTokens, type FluentTokens } from '../theme/workspaceTokens';
import { formatMobileUpdateSize } from './mobileUpdate';
import { hasBackgroundUpdateSupport } from './mobileUpdateInstaller';
import { useMobileUpdater } from './useMobileUpdater';

export function MobileUpdateGate() {
  const tokens = useAppWorkspaceTokens();
  const styles = useMemo(() => createStyles(tokens), [tokens]);
  const reduceMotion = useReducedMotion();
  const { logout, user } = useAuth();
  const {
    state,
    checkForUpdate,
    installUpdate,
    openInstallerSettings,
  } = useMobileUpdater();

  const visible = Boolean(user && state.required && state.feed);
  const busy = ['downloading', 'verifying', 'installing'].includes(state.status);
  const checking = state.status === 'checking';
  const actionLabel = state.status === 'paused'
    ? 'Продолжить'
    : state.status === 'ready'
      ? 'Установить'
      // Background-capable builds always need the second tap after the
      // download finishes: the first tap only downloads.
      : hasBackgroundUpdateSupport() ? 'Скачать' : 'Скачать и установить';
  const busyLabel = state.status === 'downloading'
    ? `Загрузка ${Math.round(state.progress * 100)}%`
    : state.status === 'verifying'
      ? 'Проверка APK…'
      : 'Открытие установщика…';
  const primaryLabel = checking ? 'Проверка…' : busy ? busyLabel : actionLabel;
  const primaryDisabled = busy || checking;

  return (
    <Modal
      visible={visible}
      animationType={reduceMotion ? 'none' : 'fade'}
      presentationStyle="fullScreen"
      onRequestClose={() => undefined}
    >
      <SafeAreaView style={styles.page} accessibilityViewIsModal>
        <ScrollView
          testID="mobile-update-scroll"
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.card}>
            <View style={styles.iconShell}>
              <MaterialCommunityIcons
                name="cellphone-arrow-down"
                size={34}
                color={tokens.accentText}
                accessibilityElementsHidden
                importantForAccessibility="no"
              />
            </View>
            <Text style={styles.title} accessibilityRole="header">Нужно обновить HUB-IT</Text>
            <Text style={styles.body} accessibilityLiveRegion="polite">{state.message}</Text>
            {state.feed ? (
              <Text style={styles.meta}>
                Версия {state.feed.version} · сборка {state.feed.versionCode || '—'} · {formatMobileUpdateSize(state.feed.sizeBytes)}
              </Text>
            ) : null}
            {state.feed?.changelog.length ? (
              <View style={styles.changelog}>
                {state.feed.changelog.map((item) => (
                  <Text key={item} style={styles.changelogItem}>• {item}</Text>
                ))}
              </View>
            ) : null}
            {state.status === 'downloading' || state.status === 'paused' ? (
              <View
                style={styles.progress}
                accessible
                accessibilityRole="progressbar"
                accessibilityLabel="Загрузка обновления"
                accessibilityValue={{
                  min: 0,
                  max: 100,
                  now: Math.round(state.progress * 100),
                  text: `${Math.round(state.progress * 100)} процентов`,
                }}
              >
                <ProgressBar progress={state.progress} color={tokens.accentText} />
                <Text style={styles.progressText}>
                  {Math.round(state.progress * 100)}% · {formatMobileUpdateSize(state.bytesWritten)} из {formatMobileUpdateSize(state.totalBytes)}
                </Text>
              </View>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={primaryLabel}
              accessibilityState={{ busy: primaryDisabled, disabled: primaryDisabled }}
              disabled={primaryDisabled}
              onPress={() => { void installUpdate(); }}
              style={({ pressed }) => [
                styles.primaryAction,
                primaryDisabled && styles.primaryActionBusy,
                pressed && { opacity: 0.85 },
              ]}
            >
              {busy || checking ? (
                <ActivityIndicator size="small" color="#ffffff" />
              ) : (
                <MaterialCommunityIcons name="download" size={18} color="#ffffff" />
              )}
              <Text style={styles.primaryActionText}>{primaryLabel}</Text>
            </Pressable>
            {state.canOpenInstallerSettings ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => { void openInstallerSettings(); }}
                style={({ pressed }) => [styles.secondaryAction, styles.secondaryActionOutlined, pressed && { opacity: 0.75 }]}
              >
                <MaterialCommunityIcons name="cog-outline" size={17} color={tokens.accentText} />
                <Text style={styles.secondaryActionText}>Разрешить установку APK</Text>
              </Pressable>
            ) : null}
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
  scroll: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: { width: '100%', maxWidth: 440, gap: 13, borderRadius: 24, padding: 16, backgroundColor: tokens.panelSolid },
  iconShell: {
    width: 58,
    height: 58,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    backgroundColor: tokens.accentSoft,
  },
  title: { ...heading, color: tokens.textPrimary, fontSize: 23, lineHeight: 31, textAlign: 'center' },
  body: { color: tokens.textSecondary, fontSize: 14, lineHeight: 21, textAlign: 'center' },
  meta: { color: tokens.textSecondary, fontSize: 12, textAlign: 'center' },
  changelog: { padding: 12, borderRadius: 12, backgroundColor: tokens.panelMuted },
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
  secondaryActionOutlined: { borderWidth: 1, borderColor: tokens.accentText },
  secondaryActionText: { color: tokens.accentText, fontSize: 14, fontWeight: '700', textAlign: 'center', flexShrink: 1 },
  primaryActionText: { color: '#ffffff', fontSize: 15, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  progress: { gap: 5 },
  progressText: { color: tokens.textSecondary, fontSize: 12, textAlign: 'right' },
});
