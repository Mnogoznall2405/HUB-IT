import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import {
  DEFAULT_MOBILE_BOTTOM_NAV_ITEMS,
  normalizeMobileBottomNavItems,
  type ThemeMode,
} from '../../preferences/preferenceNormalizers';
import { getVisibleNavigationItems, resolveMobileNavigationItems } from '../../navigation/mobileNavItems';
import { useAuth } from '../../auth/AuthContext';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens, workspaceTokens } from '../../theme/workspaceTokens';
import { formatApiError } from '../../api/formatError';
import {
  AccountScreenScaffold,
  AccountSecondaryButton,
  AccountSectionCard,
} from './AccountChrome';
import { goBackOrReplace } from './accountBack';

const THEME_OPTIONS: Array<{ value: ThemeMode; label: string }> = [
  { value: 'light', label: 'Светлая' },
  { value: 'dark', label: 'Тёмная' },
  { value: 'system', label: 'Как в системе' },
];

export function NativeAppearanceSettingsScreen() {
  const { width, fontScale } = useWindowLayout();
  const textWidth = width / fontScale;
  const chipWidth = textWidth >= 700 ? '19%' : textWidth >= 380 ? '32%' : textWidth >= 270 ? '49%' : '100%';
  const { user, hasPermission } = useAuth();
  const { preferences, savePreferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const availableItems = useMemo(
    () => getVisibleNavigationItems({ user, hasPermission }),
    [hasPermission, user],
  );
  const availablePathSet = useMemo(
    () => new Set(availableItems.map((item) => item.path)),
    [availableItems],
  );
  const savedPaths = useMemo(() => normalizeMobileBottomNavItems(preferences.mobile_bottom_nav_items)
    .filter((path) => availablePathSet.has(path)), [availablePathSet, preferences.mobile_bottom_nav_items]);
  const [draft, setDraft] = useState<string[] | null>(null);
  const selectedPaths = draft ?? savedPaths;
  const changed = selectedPaths.length !== savedPaths.length
    || selectedPaths.some((path, index) => path !== savedPaths[index]);
  const [status, setStatus] = useState({ error: '', message: '' });
  const [savingNav, setSavingNav] = useState(false);
  const preview = resolveMobileNavigationItems({ user, hasPermission, selectedPaths })
    .filter(item => selectedPaths.length || item.path === '/ai-agent' || item.path === '/menu');
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);

  useEffect(() => {
    setDraft((current) => {
      if (!current) return null;
      const next = current.filter((path) => availablePathSet.has(path));
      return next.length === current.length ? current : next;
    });
  }, [availablePathSet]);

  const saveTheme = useCallback(async (themeMode: ThemeMode) => {
    try {
      await savePreferences({ theme_mode: themeMode });
      setStatus({ error: '', message: 'Тема сохранена.' });
    } catch (error) {
      setStatus({ error: formatApiError(error, 'Не удалось сохранить тему.'), message: '' });
    }
  }, [savePreferences]);

  const editMenu = (next: string[]) => {
    setStatus({ error: '', message: '' });
    setDraft(next);
  };

  const saveNav = async () => {
    const next = normalizeMobileBottomNavItems(selectedPaths, []);
    if (savingNav || !next.length) return;
    setStatus({ error: '', message: '' });
    setSavingNav(true);
    try {
      await savePreferences({ mobile_bottom_nav_items: next });
      setDraft(null);
      setStatus({ error: '', message: 'Нижнее меню сохранено.' });
    } catch (error) {
      setStatus({ error: formatApiError(error, 'Не удалось сохранить нижнее меню.'), message: '' });
    } finally {
      setSavingNav(false);
    }
  };

  return (
    <AccountScreenScaffold
      title="Внешний вид"
      subtitle={selectedPaths.length === 0 && changed ? 'Выберите хотя бы один раздел' : status.error || status.message}
      rightAction={changed || savingNav ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Сохранить меню"
          accessibilityState={{ disabled: savingNav || !selectedPaths.length, busy: savingNav }}
          disabled={savingNav || !selectedPaths.length}
          onPress={() => void saveNav()}
          style={({ pressed }) => [styles.save, (pressed || !selectedPaths.length) && styles.dimmed]}
        >
          {savingNav ? <ActivityIndicator color={tokens.primary} /> : (
            <View style={[styles.savePill, { backgroundColor: tokens.primary }]}>
              <MaterialCommunityIcons name="check" size={20} color={tokens.onPrimary} />
              {textWidth >= 360 ? <Text style={{ color: tokens.onPrimary, fontWeight: '700' }}>Сохранить</Text> : null}
            </View>
          )}
        </Pressable>
      ) : null}
      tokens={tokens}
      onBack={() => goBackOrReplace('/(shell)/menu/settings')}
    >
      <AccountSectionCard tokens={tokens} title="Тема">
        <View style={styles.grid}>
          {THEME_OPTIONS.map((option) => {
            const selected = preferences.theme_mode === option.value;
            return (
              <Pressable
                key={option.value}
                testID={`native-theme-${option.value}`}
                accessibilityRole="radio"
                accessibilityState={{ selected, checked: selected }}
                accessibilityLabel={option.label}
                onPress={() => { void saveTheme(option.value); }}
                style={[
                  styles.choice,
                  textWidth < 330 && styles.stackedChoice,
                  {
                    borderColor: selected ? tokens.accentText : tokens.borderSoft,
                    backgroundColor: selected ? tokens.selected : tokens.actionBg,
                  },
                ]}
              >
                <View style={[styles.themeSample, { backgroundColor: workspaceTokens(option.value === 'light' ? 'light' : 'dark').pageBg }]}>
                  {option.value === 'system' ? <View style={styles.halfLight} /> : null}
                  <View style={styles.sampleHero} />
                  <View style={styles.sampleLine} /><View style={styles.sampleLine} />
                </View>
                <Text style={{ flexShrink: 1, textAlign: 'center', color: selected ? tokens.accentText : tokens.textPrimary, fontWeight: '700' }}>{option.label}</Text>
                {selected ? (
                  <View style={[styles.check, { backgroundColor: tokens.panelSolid }]}>
                    <MaterialCommunityIcons name="check-circle" size={18} color={tokens.accentText} />
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </AccountSectionCard>
      <AccountSectionCard
        tokens={tokens}
        title="Нижнее меню"
        description={preview.some(item => item.path === '/ai-agent')
          ? '«ИИ» и «Меню» всегда на панели.'
          : '«Меню» всегда на панели.'}
      >
        <Text style={{ color: tokens.textSecondary, marginBottom: 8, fontWeight: '700' }}>
          Выбрано {selectedPaths.length} из {Math.min(4, availableItems.length)}
        </Text>
        <View testID="native-nav-preview" style={{ flexDirection: 'row', backgroundColor: tokens.panelInset, borderRadius: 12, paddingVertical: 8, marginBottom: 4 }}>
          {preview.map(item => (
            <View key={item.path} style={{ flex: 1, alignItems: 'center', paddingHorizontal: 2 }}>
              <MaterialCommunityIcons name={item.icon} size={22} color={tokens.accentText} />
              <Text style={{ color: tokens.textSecondary, fontSize: 11, textAlign: 'center' }}>{item.shortLabel}</Text>
            </View>
          ))}
        </View>
        {selectedPaths.map((path, index) => {
          const label = availableItems.find((item) => item.path === path)?.label || path;
          return <View key={path} style={{ flexDirection: 'row', alignItems: 'center', minHeight: 44 }}>
            <Text style={{ flex: 1, color: tokens.textPrimary }}>{index + 1}. {label}</Text>
            {([-1, 1] as const).map((direction) => {
              const disabled = savingNav || index + direction < 0 || index + direction >= selectedPaths.length;
              return (
                <Pressable
                  key={direction}
                  testID={`native-nav-move-${index}-${direction}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${label}: ${direction < 0 ? 'выше' : 'ниже'}`}
                  accessibilityState={{ disabled }}
                  disabled={disabled}
                  style={[styles.move, disabled && styles.dimmed]}
                  onPress={() => {
                    const next = [...selectedPaths];
                    [next[index], next[index + direction]] = [next[index + direction], next[index]];
                    editMenu(next);
                  }}
                >
                  <MaterialCommunityIcons name={direction < 0 ? 'arrow-up' : 'arrow-down'} size={20} color={tokens.accentText} />
                </Pressable>
              );
            })}
          </View>;
        })}
        <View style={styles.chips}>
          {availableItems.map((item) => {
            const selected = selectedSet.has(item.path);
            const disabled = savingNav || (!selected && selectedPaths.length >= 4);
            return (
              <Pressable
                key={item.path}
                testID={`native-nav-item-${item.path.replace(/^\//, '')}`}
                accessibilityRole="checkbox"
                accessibilityLabel={item.label}
                aria-checked={selected}
                accessibilityState={{ checked: selected, disabled }}
                onPress={() => editMenu(selected
                  ? selectedPaths.filter(path => path !== item.path)
                  : [...selectedPaths, item.path])}
                disabled={disabled}
                style={[
                  styles.navChip,
                  {
                    width: chipWidth,
                    opacity: disabled ? 0.65 : 1,
                    borderColor: selected ? tokens.selectedBorder : tokens.borderSoft,
                    backgroundColor: selected ? tokens.selected : tokens.actionBg,
                  },
                ]}
              >
                <Text style={{ color: selected ? tokens.accentText : tokens.textPrimary, fontWeight: '700', textAlign: 'center' }}>
                  {item.shortLabel || item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <View style={styles.actions}>
          <AccountSecondaryButton
            tokens={tokens}
            label="По умолчанию"
            disabled={savingNav}
            onPress={() => editMenu(
              DEFAULT_MOBILE_BOTTOM_NAV_ITEMS.filter((path) => availablePathSet.has(path)),
            )}
          />
        </View>
      </AccountSectionCard>
      <AccountSectionCard tokens={tokens} title="Шрифт" description="Размер текста зависит от системных настроек экрана.">
        <AccountSecondaryButton
          tokens={tokens}
          label={Platform.OS === 'ios' ? 'Настройки приложения' : 'Настройки экрана Android'}
          onPress={() => {
            const open = Platform.OS === 'android'
              ? Linking.sendIntent('android.settings.DISPLAY_SETTINGS').catch(() => Linking.openSettings())
              : Linking.openSettings();
            void open.catch(() => setStatus({ error: 'Не удалось открыть настройки.', message: '' }));
          }}
        />
      </AccountSectionCard>
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  save: { minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center' },
  savePill: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 18 },
  dimmed: { opacity: 0.4 },
  move: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  check: { position: 'absolute', right: 4, top: 4, borderRadius: 10 },
  stackedChoice: { flexBasis: '100%', flexDirection: 'row', justifyContent: 'flex-start', paddingRight: 28 },
  choice: {
    flexGrow: 1, flexBasis: 78, alignItems: 'center', gap: 6, paddingVertical: 10,
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  themeSample: { width: 46, height: 54, overflow: 'hidden', borderRadius: 12, borderWidth: 1, borderColor: '#839ab588', gap: 5, padding: 5 },
  halfLight: { position: 'absolute', backgroundColor: '#eef3fa', left: 0, top: 0, bottom: 0, width: '50%' },
  sampleHero: { height: 18, backgroundColor: '#2f81da', borderRadius: 6 },
  sampleLine: { height: 5, backgroundColor: '#839ab595', borderRadius: 4 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', columnGap: '1%', rowGap: 6, marginTop: 6 },
  navChip: {
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  actions: { marginTop: 8 },
});
