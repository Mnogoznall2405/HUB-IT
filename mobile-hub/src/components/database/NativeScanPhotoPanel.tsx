import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Image } from 'expo-image';
import { memo, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import type { FluentTokens } from '../../theme/fluentTokens';

const SHUTTER_GREEN = '#2e7d32';

export type ScanPhotoLinkStatus = {
  /** Android или приложение считает, что связи нет (записи не отправляются). */
  offline: boolean;
  /** Итог последней проверки сервера: когда, ответил ли. */
  check: { at: number; ok: boolean } | null;
  checking: boolean;
  /** Приложению мешает экономия батареи, а связь пропадала. */
  batteryRestricted: boolean;
};

function formatAge(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds} с назад`;
  return `${Math.round(seconds / 60)} мин назад`;
}

function linkLine(link: ScanPhotoLinkStatus, now: number): { text: string; bad: boolean } {
  const age = link.check ? ` · ${formatAge(link.check.at, now)}` : '';
  if (link.offline) return { text: `Нет связи с сервером${age}`, bad: true };
  if (link.check && !link.check.ok) return { text: `Сервер не ответил${age}`, bad: true };
  return { text: link.check ? `Сервер на связи${age}` : 'Проверяем связь…', bad: false };
}

// Панель режима «Быстрые фото» поверх сканера: цель (техника из QR), счётчики
// и затвор. Следующий QR переключает цель, очередь отправки идёт фоном.
export const NativeScanPhotoPanel = memo(function NativeScanPhotoPanel({
  tokens,
  title,
  invNo,
  uploaded,
  pending,
  failed,
  saving = 0,
  lastError = '',
  offline = false,
  capturing,
  onCapture,
  onRetry,
  onDiscardFailed,
  onExit,
  preview = null,
  previewEnabled = true,
  onTogglePreview,
  onPreviewRotate,
  onPreviewAccept,
  onPreviewRetake,
  captureMode = 'scanner',
  onToggleCaptureMode,
  link,
  onCheckLink,
  onSendDiagnostics,
  onBatterySettings,
}: {
  tokens: FluentTokens;
  title: string;
  invNo: string;
  uploaded: number;
  pending: number;
  failed: number;
  /** Снимки пишутся на устройство: ещё не в очереди отправки. */
  saving?: number;
  /** Текст последней ошибки по этой технике (диск или сервер). */
  lastError?: string;
  offline?: boolean;
  capturing: boolean;
  onCapture: () => void;
  onRetry: () => void;
  onDiscardFailed: () => void;
  onExit: () => void;
  // Кадр, ожидающий подтверждения: можно повернуть, принять или переснять.
  preview?: { uri: string; busy: boolean } | null;
  previewEnabled?: boolean;
  onTogglePreview?: () => void;
  onPreviewRotate?: (degrees: number) => void;
  onPreviewAccept?: () => void;
  onPreviewRetake?: () => void;
  // «system» — обычная камера телефона, «scanner» — снимок камерой сканера QR.
  captureMode?: 'system' | 'scanner';
  onToggleCaptureMode?: () => void;
  // Состояние связи с сервером и действия, если фото не уходят.
  link?: ScanPhotoLinkStatus;
  onCheckLink?: () => void;
  onSendDiagnostics?: () => void;
  onBatterySettings?: () => void;
}) {
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const narrow = windowWidth / (fontScale || 1) < 340;
  const hasTarget = Boolean(invNo);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const actionColor = tokens.scheme === 'dark' ? tokens.primaryLight : tokens.primary;
  // Возраст проверки обновляется сам, пока панель на экране.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!link?.check) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [link?.check]);
  const linkText = link ? linkLine(link, now) : null;
  if (preview) {
    return (
      <View
        testID="native-scan-photo-panel"
        style={[styles.root, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderStrong }]}
      >
        <Text numberOfLines={1} style={[styles.title, { color: tokens.textPrimary }]}>
          {`Проверьте кадр · ${title || invNo}`}
        </Text>
        <View style={styles.previewFrame}>
          <Image source={{ uri: preview.uri }} style={styles.previewImage} contentFit="contain" recyclingKey={preview.uri} />
        </View>
        <View style={styles.previewActions}>
          <Pressable
            testID="native-scan-photo-rotate-left"
            accessibilityRole="button"
            accessibilityLabel="Повернуть кадр влево"
            disabled={preview.busy}
            onPress={() => onPreviewRotate?.(-90)}
            style={[styles.roundButton, { borderColor: tokens.borderStrong }]}
          >
            <MaterialCommunityIcons name="rotate-left" size={22} color={tokens.textPrimary} />
          </Pressable>
          <Pressable
            testID="native-scan-photo-rotate-right"
            accessibilityRole="button"
            accessibilityLabel="Повернуть кадр вправо"
            disabled={preview.busy}
            onPress={() => onPreviewRotate?.(90)}
            style={[styles.roundButton, { borderColor: tokens.borderStrong }]}
          >
            <MaterialCommunityIcons name="rotate-right" size={22} color={tokens.textPrimary} />
          </Pressable>
          <View style={styles.previewSpacer} />
          <Pressable
            testID="native-scan-photo-retake"
            accessibilityRole="button"
            accessibilityLabel="Переснять кадр"
            disabled={preview.busy}
            onPress={onPreviewRetake}
            style={[styles.exit, { borderColor: tokens.borderStrong }]}
          >
            <Text style={[styles.exitText, { color: tokens.textPrimary }]}>Переснять</Text>
          </Pressable>
          <Pressable
            testID="native-scan-photo-accept"
            accessibilityRole="button"
            accessibilityLabel={offline ? 'Сохранить кадр на устройство' : 'Отправить кадр'}
            disabled={preview.busy}
            onPress={onPreviewAccept}
            style={[styles.accept, { opacity: preview.busy ? 0.6 : 1 }]}
          >
            <Text style={styles.acceptText}>{offline ? 'Сохранить' : 'Отправить'}</Text>
          </Pressable>
        </View>
      </View>
    );
  }
  return (
    <View
      testID="native-scan-photo-panel"
      style={[styles.root, styles.compact, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderStrong }]}
    >
      <View style={[styles.header, narrow && styles.headerNarrow]}>
        <View style={[styles.titleBlock, narrow && styles.titleBlockNarrow]}>
          <Text numberOfLines={hasTarget ? 1 : undefined} style={[styles.title, { color: tokens.textPrimary }]}>
            {hasTarget ? title || 'Техника' : 'Наведите на QR техники'}
          </Text>
          {hasTarget ? <Text style={[styles.subtitle, { color: tokens.textSecondary }]}>
            {`Инв. № ${invNo}`}
          </Text> : null}
          {!previewEnabled ? <Text style={[styles.subtitle, { color: tokens.warning }]}>
            {offline ? 'Сразу сохранять на устройстве' : 'Отправка без просмотра'}
          </Text> : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Настройки съёмки"
          accessibilityState={{ expanded: settingsOpen }}
          onPress={() => setSettingsOpen((current) => !current)}
          style={styles.settingsButton}
        >
          <MaterialCommunityIcons name={settingsOpen ? 'chevron-up' : 'cog-outline'} size={23} color={actionColor} />
        </Pressable>
        <Pressable
          testID="native-scan-photo-exit"
          accessibilityRole="button"
          accessibilityLabel="Выйти из режима быстрых фото"
          onPress={onExit}
          style={styles.done}
        >
          <Text style={[styles.exitText, { color: actionColor }]}>Готово</Text>
        </Pressable>
      </View>

      <View style={styles.body}>
        <View style={styles.counters}>
          <Text testID="native-scan-photo-uploaded" style={[styles.counter, { color: tokens.textPrimary }]}>
            {`Отправлено: ${uploaded}`}
          </Text>
          {linkText ? (
            <View style={styles.linkRow} testID="native-scan-photo-link">
              <View style={[styles.linkDot, { backgroundColor: linkText.bad ? tokens.error : link?.check ? SHUTTER_GREEN : tokens.iconMuted }]} />
              <Text
                testID="native-scan-photo-link-text"
                style={[styles.counterSmall, styles.linkText, { color: linkText.bad ? tokens.error : tokens.textSecondary }]}
              >
                {linkText.text}
              </Text>
            </View>
          ) : null}
          {saving > 0 ? (
            <View style={styles.pendingRow}>
              <ActivityIndicator size="small" color={tokens.primary} />
              <Text testID="native-scan-photo-saving" style={[styles.counterSmall, { color: tokens.textSecondary }]}>
                Сохраняем…
              </Text>
            </View>
          ) : pending > 0 ? (
            <View style={styles.pendingRow}>
              {offline ? null : <ActivityIndicator size="small" color={tokens.primary} />}
              <Text testID="native-scan-photo-pending" accessibilityLiveRegion="polite" style={[styles.counterSmall, styles.pendingText, { color: tokens.textSecondary }]}>
                {offline ? `Ждут сети: ${pending}` : `Отправляется: ${pending}`}
              </Text>
            </View>
          ) : null}
          {failed > 0 ? (
            <View style={styles.failedRow}>
              <Text testID="native-scan-photo-failed" accessibilityRole="alert" style={[styles.counterSmall, { color: tokens.error }]}>
                {`Не загружено: ${failed}`}
              </Text>
              <Pressable
                testID="native-scan-photo-retry"
                accessibilityRole="button"
                accessibilityLabel="Повторить отправку фото"
                onPress={onRetry}
                style={styles.linkAction}
              >
                <Text style={[styles.link, { color: tokens.primary }]}>Повторить</Text>
              </Pressable>
              <Pressable
                testID="native-scan-photo-discard"
                accessibilityRole="button"
                accessibilityLabel="Отбросить неотправленные фото"
                onPress={onDiscardFailed}
                style={styles.linkAction}
              >
                <Text style={[styles.link, { color: tokens.textSecondary }]}>Отбросить</Text>
              </Pressable>
            </View>
          ) : null}
          {failed > 0 && lastError ? (
            <Text testID="native-scan-photo-error" style={[styles.counterSmall, { color: tokens.error }]}>
              {lastError}
            </Text>
          ) : null}
        </View>

        <Pressable
          testID="native-scan-photo-shutter"
          accessibilityRole="button"
          accessibilityLabel="Сделать фото"
          accessibilityState={{ disabled: !hasTarget || capturing }}
          disabled={!hasTarget || capturing}
          onPress={onCapture}
          style={({ pressed }) => [
            styles.shutter,
            { opacity: !hasTarget ? 0.4 : pressed ? 0.8 : 1, borderColor: tokens.panelSolid },
          ]}
        >
          <MaterialCommunityIcons name="camera" size={26} color="#fff" />
        </Pressable>
      </View>
      {settingsOpen ? (
        <View style={[styles.options, narrow && styles.stacked, { borderTopColor: tokens.borderSoft }]}>
          {onToggleCaptureMode ? (
            <Pressable
              testID="native-scan-photo-mode-toggle"
              accessibilityRole="switch"
              accessibilityLabel="Снимать обычной камерой телефона"
              accessibilityState={{ checked: captureMode === 'system' }}
              onPress={onToggleCaptureMode}
              style={styles.setting}
            >
              <Text style={[styles.settingLabel, { color: tokens.textPrimary }]}>Камера телефона</Text>
              <MaterialCommunityIcons name={captureMode === 'system' ? 'toggle-switch' : 'toggle-switch-off-outline'} size={29} color={captureMode === 'system' ? actionColor : tokens.iconMuted} />
            </Pressable>
          ) : null}
          {onTogglePreview ? (
            <Pressable
              testID="native-scan-photo-preview-toggle"
              accessibilityRole="switch"
              accessibilityLabel={offline ? 'Показывать кадр перед сохранением' : 'Показывать кадр перед отправкой'}
              accessibilityState={{ checked: previewEnabled }}
              onPress={onTogglePreview}
              style={styles.setting}
            >
              <Text style={[styles.settingLabel, { color: tokens.textPrimary }]}>
                Предпросмотр
              </Text>
              <MaterialCommunityIcons name={previewEnabled ? 'toggle-switch' : 'toggle-switch-off-outline'} size={29} color={previewEnabled ? actionColor : tokens.iconMuted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <View style={styles.services}>
        {link && (settingsOpen || linkText?.bad) && onCheckLink ? (
          <Pressable
            testID="native-scan-photo-check-link"
            accessibilityRole="button"
            accessibilityLabel="Проверить связь с сервером"
            disabled={link.checking}
            onPress={onCheckLink}
            style={styles.serviceAction}
          >
            <Text style={[styles.serviceText, { color: actionColor }]}>{link.checking ? 'Проверяем…' : 'Проверить связь'}</Text>
          </Pressable>
        ) : null}
        {settingsOpen && onSendDiagnostics ? (
          <Pressable
            testID="native-scan-photo-diagnostics"
            accessibilityRole="button"
            accessibilityLabel="Отправить диагностику"
            onPress={onSendDiagnostics}
            style={styles.serviceAction}
          >
            <Text style={[styles.serviceText, { color: tokens.textSecondary }]}>Отправить диагностику</Text>
          </Pressable>
        ) : null}
      </View>
      {link && link.batteryRestricted && (link.offline || (link.check && !link.check.ok)) && onBatterySettings ? (
        <Pressable
          testID="native-scan-photo-battery"
          accessibilityRole="button"
          accessibilityLabel="Разрешить приложению работать в фоне"
          onPress={onBatterySettings}
          style={styles.linkAction}
        >
          <Text style={[styles.link, { color: actionColor }]}>
            Связь пропадает в фоне — разрешить HUB-IT работать без ограничений батареи
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { marginHorizontal: 12, marginBottom: 12, borderRadius: 18, borderWidth: StyleSheet.hairlineWidth, padding: 12, gap: 10 },
  compact: { gap: 0, paddingVertical: 6, marginBottom: 8 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headerNarrow: { flexWrap: 'wrap', justifyContent: 'space-between' },
  settingsButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  done: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 6 },
  options: { flexDirection: 'row', columnGap: 16, borderTopWidth: StyleSheet.hairlineWidth, marginTop: 4 },
  stacked: { flexDirection: 'column' },
  setting: { flexGrow: 1, flexShrink: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 4 },
  settingLabel: { flexGrow: 1, flexShrink: 1, fontSize: 13, fontWeight: '600' },
  services: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12 },
  serviceAction: { minHeight: 44, justifyContent: 'center' },
  serviceText: { fontSize: 13, fontWeight: '600' },
  titleBlock: { flex: 1, minWidth: 0 },
  titleBlockNarrow: { flex: 0, width: '100%' },
  title: { fontSize: 15, fontWeight: '700' },
  subtitle: { fontSize: 12, lineHeight: 17, fontWeight: '600' },
  exit: { minHeight: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center' },
  exitText: { fontSize: 13, fontWeight: '800' },
  body: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  counters: { flex: 1, gap: 4 },
  counter: { fontSize: 14, fontWeight: '700' },
  counterSmall: { fontSize: 12, fontWeight: '700' },
  pendingText: { flexShrink: 1, minWidth: 0 },
  pendingRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  failedRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10 },
  link: { fontSize: 12, fontWeight: '800', textDecorationLine: 'underline' },
  linkAction: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
  linkRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  linkDot: { width: 8, height: 8, borderRadius: 4 },
  linkText: { flex: 1, minWidth: 0 },
  previewFrame: { height: 180, borderRadius: 12, overflow: 'hidden', backgroundColor: '#000' },
  previewImage: { width: '100%', height: '100%' },
  previewActions: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  previewSpacer: { flex: 1 },
  roundButton: { width: 44, height: 44, borderRadius: 22, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  accept: { minHeight: 44, borderRadius: 12, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: SHUTTER_GREEN },
  acceptText: { color: '#fff', fontSize: 14, fontWeight: '900' },
  shutter: {
    width: 56, height: 56, borderRadius: 28, borderWidth: 2,
    backgroundColor: SHUTTER_GREEN, alignItems: 'center', justifyContent: 'center',
  },
});
