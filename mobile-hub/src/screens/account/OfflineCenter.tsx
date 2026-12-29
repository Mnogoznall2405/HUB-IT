import { useState, type ComponentProps, type ReactNode } from 'react';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import type { NativeOfflineCoverageEntry } from '../../offline/nativeOfflineCoverage';
import type { FluentTokens } from '../../theme/fluentTokens';
import {
  HERO_HEADLINES,
  PREPARATION_SCOPES,
  READINESS_NOTE,
  SNAPSHOT_SCOPE_LABELS,
  buildModuleRows,
  formatSnapshotTime,
  prioritizeRows,
  resolveHeroKind,
  type ModuleKey,
  type ModuleRowModel,
  type OfflinePreparationDisplayState,
} from './offlineCenterModel';

type IconName = ComponentProps<typeof MaterialCommunityIcons>['name'];

const STATE_COLORS = (tokens: FluentTokens) => ({
  loading: tokens.primary,
  failed: tokens.error,
  partial: tokens.warning,
  missing: tokens.warning,
  complete: tokens.success,
  none: tokens.textSecondary,
});

const STATE_GLYPHS: Record<ModuleRowModel['state'], IconName> = {
  loading: 'progress-download',
  failed: 'alert-circle-outline',
  partial: 'progress-clock',
  missing: 'cloud-off-outline',
  complete: 'check-circle',
  none: 'cloud-outline',
};

function HeroDecoration({ dark }: { dark: boolean }) {
  const ring = dark ? 'rgba(71, 158, 245, 0.08)' : 'rgba(255, 255, 255, 0.08)';
  const ringStrong = dark ? 'rgba(71, 158, 245, 0.12)' : 'rgba(255, 255, 255, 0.12)';
  return (
    <View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.decoration}>
      <View style={[styles.ring, styles.ringOuter, { borderColor: ring }]} />
      <View style={[styles.ring, styles.ringMiddle, { borderColor: ringStrong }]} />
      <View style={[styles.ring, styles.ringInner, { borderColor: ring }]} />
    </View>
  );
}

export function OfflineCenter({
  tokens,
  offline,
  state,
  preparation,
  percent,
  allowed,
  canPrepare,
  preparing,
  busy,
  checking,
  readLoading,
  readError,
  probeFailed,
  statusSlot,
  showRetryIncomplete,
  onPrepare,
  onRetryIncomplete,
  onCheck,
  children,
}: {
  tokens: FluentTokens;
  offline: boolean;
  state: Record<string, unknown> | null;
  preparation: OfflinePreparationDisplayState | null;
  percent: number;
  allowed: Partial<Record<ModuleKey, boolean>>;
  canPrepare: boolean;
  preparing: boolean;
  busy: boolean;
  checking: boolean;
  readLoading: boolean;
  readError: string;
  probeFailed: boolean;
  statusSlot?: ReactNode;
  showRetryIncomplete: boolean;
  onPrepare: () => void;
  onRetryIncomplete: () => void;
  onCheck: () => void;
  children?: ReactNode;
}) {
  const { width, fontScale } = useWindowLayout();
  const effectiveWidth = width / Math.max(fontScale, 1);
  const compact = effectiveWidth < 300;
  const compactRows = effectiveWidth < 330;
  const dark = tokens.scheme === 'dark';
  const accent = dark ? tokens.primaryLight : tokens.primary;
  const disconnected = offline || probeFailed;
  const ctaBackground = dark ? tokens.primary : '#ffffff';
  const ctaColor = dark ? tokens.onPrimary : tokens.primaryDark;
  const [expanded, setExpanded] = useState(false);
  const [readinessOpen, setReadinessOpen] = useState(false);

  const snapshotScopesRaw = Array.isArray(state?.snapshotScopes) ? (state?.snapshotScopes as unknown[]).map(String) : [];
  const snapshotMissingRaw = Array.isArray(state?.snapshotMissingScopes) ? (state?.snapshotMissingScopes as unknown[]).map(String) : [];
  const allowedScopes = new Set(
    (Object.keys(PREPARATION_SCOPES) as ModuleKey[])
      .filter((key) => allowed[key])
      .flatMap((key) => PREPARATION_SCOPES[key]),
  );
  const snapshotScopes = snapshotScopesRaw.filter((scope) => allowedScopes.has(scope));
  const snapshotMissingScopes = snapshotMissingRaw.filter((scope) => allowedScopes.has(scope));

  const coverage: NativeOfflineCoverageEntry[] = Array.isArray(state?.offlineCoverage)
    ? (state.offlineCoverage as NativeOfflineCoverageEntry[])
    : [];
  const rows = buildModuleRows({
    snapshotScopes,
    snapshotMissingScopes,
    coverage,
    preparation,
    allowed,
  });
  const visibleRows = expanded ? rows : prioritizeRows(rows).slice(0, 5);

  const hasFailure = rows.some((row) => row.state === 'failed' || row.state === 'partial' || row.state === 'missing')
    || Boolean(preparation?.items.some((item) => item.status === 'failed' || item.complete === false));
  const heroKind = resolveHeroKind({
    canPrepare,
    loading: readLoading,
    preparing,
    readError,
    hasState: Boolean(state),
    snapshotReady: Boolean(state?.snapshotReady),
    savedCount: snapshotScopes.length,
    missingCount: snapshotMissingScopes.length,
    hasFailure,
  });
  const heroGlyph: IconName = heroKind === 'ready' ? 'cloud-check-outline' : offline ? 'cloud-off-outline' : 'cloud-download-outline';
  const syncTimestamp = Number(state?.snapshotLastSyncAt || 0);
  const showSync = Boolean(state) && Number.isFinite(syncTimestamp) && syncTimestamp > 0 && snapshotScopes.length > 0;
  const readyModules = preparation?.items.filter((item) => item.status === 'completed' && item.complete !== false).length || 0;

  const heroBackground = dark ? tokens.panelSolid : tokens.primaryDark;
  const heroText = dark ? tokens.textPrimary : '#ffffff';
  const heroSubText = dark ? tokens.textSecondary : 'rgba(255, 255, 255, 0.82)';

  const verified = Boolean(state?.snapshotReady && snapshotScopes.length && !snapshotMissingScopes.length && !hasFailure);
  const savedList = snapshotScopes.map((scope) => SNAPSHOT_SCOPE_LABELS[scope] || scope).join(', ');
  const missingList = snapshotMissingScopes.map((scope) => SNAPSHOT_SCOPE_LABELS[scope] || scope).join(', ');
  const readinessText = verified
    ? `Сохранено для офлайн-просмотра: ${savedList}.`
    : snapshotScopes.length
      ? missingList
        ? `Сохранено частично: ${savedList}. Не хватает: ${missingList}.`
        : `Сохранённые данные: ${savedList}. Проверьте разделы с ошибками или неполными данными.`
      : `Офлайн-данные не готовы. Не хватает: ${missingList || 'сохранённых разделов'}.`;

  const showEmptyHint = !rows.length && canPrepare && Boolean(state) && !readError && !readLoading;
  const showReadiness = canPrepare;

  const checkControl = (compactControl: boolean) => (
    <Pressable
      testID="native-app-check-network"
      accessibilityRole="button"
      accessibilityLabel="Проверить сеть"
      accessibilityState={{ busy: checking, disabled: checking }}
      disabled={checking}
      onPress={onCheck}
      style={({ pressed }) => [
        compactControl ? styles.checkCompact : styles.checkCta,
        compactControl
          ? { backgroundColor: dark ? tokens.accentSoft : 'rgba(255, 255, 255, 0.18)' }
          : { backgroundColor: ctaBackground },
        pressed && { opacity: 0.75 },
      ]}
    >
      {checking ? (
        <ActivityIndicator size="small" color={compactControl ? heroText : ctaColor} />
      ) : (
        <MaterialCommunityIcons name="refresh" size={compactControl ? 20 : 21} color={compactControl ? heroText : ctaColor} />
      )}
      {!compactControl ? (
        <Text style={[styles.ctaLabel, { color: ctaColor }]}>Проверить сеть</Text>
      ) : null}
    </Pressable>
  );

  return (
    <View style={styles.container}>
      <View style={[styles.hero, { backgroundColor: heroBackground }, dark && { borderWidth: 1, borderColor: tokens.selectedBorder }]}>
        <View style={styles.heroTopLine}>
          <MaterialCommunityIcons name={disconnected ? 'wifi-off' : 'wifi'} size={17} color={heroText} />
          <Text accessibilityLiveRegion="polite" style={[styles.heroConnection, { color: heroText }]}>
            {disconnected ? 'Нет связи с HUB-IT' : 'На связи с HUB-IT'}
          </Text>
          <View style={styles.heroSpacer} />
          {!disconnected ? checkControl(true) : null}
        </View>
        <View style={styles.heroBodyRow}>
          <Text style={[styles.heading, { color: heroText }]}>{HERO_HEADLINES[heroKind]}</Text>
          {!compact ? (
            <View pointerEvents="none" accessible={false} style={styles.heroGlyphWrap}>
              <HeroDecoration dark={dark} />
              <MaterialCommunityIcons name={heroGlyph} size={54} color={dark ? tokens.primaryLight : 'rgba(255, 255, 255, 0.92)'} />
            </View>
          ) : null}
        </View>
        {showSync ? (
          <Text style={[styles.heroMeta, { color: heroSubText }]}>
            Последняя синхронизация: {formatSnapshotTime(syncTimestamp)}.
          </Text>
        ) : null}
        {preparation?.totalModules ? (
          <View
            testID="native-offline-preparation-progress"
            accessible
            accessibilityRole="progressbar"
            accessibilityLabel={`Готовность автономных данных. Проверено ${preparation.completedModules} из ${preparation.totalModules} разделов`}
            accessibilityValue={{ min: 0, max: 100, now: percent }}
            style={styles.heroProgress}
          >
            <View style={styles.heroProgressHeader}>
              <Text accessibilityLiveRegion="polite" style={[styles.heroMeta, styles.heroProgressCaption, { color: heroSubText }]}>
                Проверено {preparation.completedModules} из {preparation.totalModules} разделов · Готово {readyModules} из {preparation.totalModules}
              </Text>
              <Text style={[styles.heroPercent, { color: heroText }]}>{percent}%</Text>
            </View>
            <View style={[styles.heroTrack, { backgroundColor: dark ? tokens.actionBg : 'rgba(255, 255, 255, 0.24)' }]}>
              <View style={[styles.heroTrackValue, { backgroundColor: dark ? tokens.primaryLight : '#ffffff', width: `${percent}%` }]} />
            </View>
          </View>
        ) : null}
        {disconnected ? (
          checkControl(false)
        ) : preparing ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Сохраняем…"
            accessibilityState={{ busy: true, disabled: true }}
            disabled
            style={[styles.cta, { backgroundColor: ctaBackground, opacity: 0.75 }]}
          >
            <ActivityIndicator size="small" color={ctaColor} />
            <Text style={[styles.ctaLabel, { color: ctaColor }]}>Сохраняем…</Text>
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Сохранить для офлайна"
            accessibilityState={{ busy: false, disabled: busy || !canPrepare }}
            disabled={busy || !canPrepare}
            onPress={onPrepare}
            style={({ pressed }) => [styles.cta, { backgroundColor: ctaBackground }, (busy || !canPrepare) && { opacity: 0.6 }, pressed && { opacity: 0.8 }]}
          >
            <MaterialCommunityIcons name="cloud-download-outline" size={21} color={ctaColor} />
            <Text style={[styles.ctaLabel, { color: ctaColor }]}>Сохранить для офлайна</Text>
          </Pressable>
        )}
      </View>

      {statusSlot}

      {showRetryIncomplete && !preparing && !offline ? (
        <Pressable
          testID="native-offline-retry-incomplete"
          accessibilityRole="button"
          accessibilityLabel="Повторить загрузку"
          accessibilityHint="Только для разделов с ошибками и неполными данными"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={onRetryIncomplete}
          style={({ pressed }) => [styles.retryRow, { borderColor: tokens.selectedBorder, backgroundColor: tokens.accentSoft }, pressed && { opacity: 0.75 }]}
        >
          <MaterialCommunityIcons name="autorenew" size={19} color={accent} />
          <Text style={[styles.retryLabel, { color: accent }]}>Повторить загрузку</Text>
        </Pressable>
      ) : null}

      <Text accessibilityRole="header" style={[styles.listHeader, { color: tokens.textSecondary }]}>На устройстве</Text>
      <View testID="native-offline-coverage" style={[styles.list, { backgroundColor: tokens.panelSolid }]}>
        {rows.length ? visibleRows.map((row, index) => {
          const color = STATE_COLORS(tokens)[row.state];
          const stateChip = (
            <>
              <MaterialCommunityIcons name={STATE_GLYPHS[row.state]} size={18} color={color} />
              {row.statusText ? <Text style={[styles.rowStateText, { color }]}>{row.statusText}</Text> : null}
            </>
          );
          return (
            <View
              key={row.key}
              testID={`native-offline-coverage-${row.key}`}
              style={[styles.row, index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: tokens.borderSoft }]}
            >
              <View style={[styles.rowIcon, { backgroundColor: tokens.accentSoft }]}>
                {row.inFlight ? (
                  <ActivityIndicator size="small" color={accent} />
                ) : (
                  <MaterialCommunityIcons name={row.icon as IconName} size={20} color={accent} />
                )}
              </View>
              <View style={styles.rowBody}>
                <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>{row.label}</Text>
                {row.metric ? (
                  <Text accessibilityLiveRegion="polite" style={[styles.rowMetric, { color: tokens.textPrimary }]}>{row.metric}</Text>
                ) : null}
                {compactRows ? (
                  <View style={styles.rowStateInline}>{stateChip}</View>
                ) : null}
                {row.detail ? <Text style={[styles.rowDetail, { color: tokens.textSecondary }]}>{row.detail}</Text> : null}
                {row.key === 'database' ? <Text style={[styles.rowDetail, { color: tokens.textSecondary }]}>Только текстовые данные, без фотографий.</Text> : null}
              </View>
              {!compactRows ? (
                <View style={styles.rowState}>{stateChip}</View>
              ) : null}
            </View>
          );
        }) : showEmptyHint ? (
          <View style={styles.row}>
            <View style={styles.rowBody}>
              <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>Нет сохранённых списков</Text>
              <Text style={[styles.rowDetail, { color: tokens.textSecondary }]}>
                Нажмите «Сохранить для офлайна», пока есть сеть, чтобы открыть разделы без интернета.
              </Text>
            </View>
          </View>
        ) : null}
        {rows.length > 5 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? 'Свернуть' : `Все разделы (${rows.length})`}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded((value) => !value)}
            style={({ pressed }) => [styles.disclosure, { borderTopColor: tokens.borderSoft }, pressed && { backgroundColor: tokens.actionHover }]}
          >
            <Text style={[styles.disclosureLabel, { color: accent }]}>{expanded ? 'Свернуть' : `Все разделы (${rows.length})`}</Text>
            <MaterialCommunityIcons name={expanded ? 'chevron-up' : 'chevron-down'} size={20} color={accent} />
          </Pressable>
        ) : null}
        {showReadiness ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Что доступно без сети"
            accessibilityState={{ expanded: readinessOpen }}
            onPress={() => setReadinessOpen((value) => !value)}
            style={({ pressed }) => [styles.disclosure, { borderTopColor: tokens.borderSoft }, pressed && { backgroundColor: tokens.actionHover }]}
          >
            <MaterialCommunityIcons name="information-outline" size={19} color={tokens.textSecondary} />
            <Text style={[styles.disclosureLabel, styles.readinessDisclosureLabel, { color: tokens.textPrimary }]}>Что доступно без сети</Text>
            <MaterialCommunityIcons name={readinessOpen ? 'chevron-up' : 'chevron-down'} size={20} color={tokens.iconMuted} />
          </Pressable>
        ) : null}
        {showReadiness && readinessOpen ? (
          <View style={styles.readinessBody}>
            {state ? (
              <Text
                testID="native-offline-readiness"
                accessibilityLiveRegion="polite"
                style={[styles.readinessText, { color: verified ? tokens.success : tokens.warning }]}
              >
                {readinessText}
              </Text>
            ) : null}
            <Text style={[styles.rowDetail, { color: tokens.textSecondary }]}>{READINESS_NOTE}</Text>
          </View>
        ) : null}
      </View>

      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 12 },
  hero: { borderRadius: 22, padding: 16, gap: 12, overflow: 'hidden' },
  decoration: { position: 'absolute', width: 170, height: 170, right: -58, top: -58 },
  ring: { position: 'absolute', borderWidth: 8, borderRadius: 999 },
  ringOuter: { width: 170, height: 170, right: 0, top: 0 },
  ringMiddle: { width: 118, height: 118, right: 26, top: 26 },
  ringInner: { width: 70, height: 70, right: 50, top: 50 },
  heroTopLine: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
  heroConnection: { fontSize: 13, lineHeight: 18, fontWeight: '700', flexShrink: 1 },
  heroSpacer: { flex: 1 },
  heroBodyRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  heading: { fontFamily: 'Manrope', fontSize: 23, lineHeight: 31, fontWeight: '800', letterSpacing: -0.4, flexShrink: 1, flexGrow: 1 },
  heroGlyphWrap: { marginLeft: 'auto', position: 'relative', width: 54, height: 54, alignItems: 'center', justifyContent: 'center' },
  heroMeta: { fontSize: 12, lineHeight: 16 },
  heroProgress: { gap: 6 },
  heroProgressHeader: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  heroProgressCaption: { flex: 1, minWidth: 0 },
  heroPercent: { fontSize: 15, lineHeight: 20, fontWeight: '900', fontVariant: ['tabular-nums'] },
  heroTrack: { height: 6, borderRadius: 3, overflow: 'hidden' },
  heroTrackValue: { height: 6, borderRadius: 3 },
  cta: { minHeight: 48, paddingVertical: 11, paddingHorizontal: 12, borderRadius: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  ctaLabel: { fontSize: 15, lineHeight: 20, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  checkCompact: { width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  checkCta: { minHeight: 48, paddingVertical: 11, paddingHorizontal: 12, borderRadius: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  retryRow: { minHeight: 48, borderWidth: 1, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  retryLabel: { fontSize: 14, lineHeight: 19, fontWeight: '800', flexShrink: 1, textAlign: 'center' },
  listHeader: { fontSize: 13, lineHeight: 18, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.4, marginTop: 4 },
  list: { borderRadius: 18, paddingHorizontal: 14 },
  row: { minHeight: 68, paddingVertical: 12, gap: 12, flexDirection: 'row', alignItems: 'center' },
  rowIcon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  rowBody: { flex: 1, minWidth: 0, gap: 3 },
  rowTitle: { fontSize: 15, lineHeight: 20, fontWeight: '700' },
  rowMetric: { fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
  rowDetail: { fontSize: 12, lineHeight: 16 },
  rowState: { alignItems: 'flex-end', gap: 2, maxWidth: 110 },
  rowStateInline: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 },
  rowStateText: { fontSize: 11, lineHeight: 14, fontWeight: '700', textAlign: 'right', flexShrink: 1 },
  disclosure: { minHeight: 44, marginHorizontal: -14, paddingHorizontal: 14, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  disclosureLabel: { fontSize: 14, lineHeight: 19, fontWeight: '700', flexShrink: 1 },
  readinessDisclosureLabel: { flex: 1, minWidth: 0, textAlign: 'left' },
  readinessBody: { paddingBottom: 12, gap: 8 },
  readinessText: { fontSize: 13, lineHeight: 18, fontWeight: '700' },
});
