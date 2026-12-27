import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  DEFAULT_MOBILE_BOTTOM_NAV_ITEMS,
  normalizeMobileBottomNavItems,
  type ThemeMode,
} from '../../preferences/preferenceNormalizers';
import { getVisibleNavigationItems } from '../../navigation/mobileNavItems';
import { useAuth } from '../../auth/AuthContext';
import { usePreferences } from '../../preferences/PreferencesContext';
import { useWorkspaceTokens } from '../../theme/workspaceTokens';
import { formatApiError } from '../../api/formatError';
import {
  AccountPrimaryButton,
  AccountScreenScaffold,
  AccountSecondaryButton,
  AccountSectionCard,
  AccountStatusText,
} from './AccountChrome';
import { goBackOrReplace } from './accountBack';

const THEME_OPTIONS: Array<{ value: ThemeMode; label: string }> = [
  { value: 'light', label: 'Светлая' },
  { value: 'dark', label: 'Тёмная' },
  { value: 'system', label: 'Как в системе' },
];

export function NativeAppearanceSettingsScreen() {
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
  const [selectedPaths, setSelectedPaths] = useState(() => (
    normalizeMobileBottomNavItems(preferences.mobile_bottom_nav_items)
      .filter((path) => availablePathSet.has(path))
  ));
  const [status, setStatus] = useState({ error: '', message: '' });
  const [savingNav, setSavingNav] = useState(false);
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);

  useEffect(() => {
    setSelectedPaths((current) => {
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

  const togglePath = useCallback((path: string) => {
    setSelectedPaths((current) => {
      if (current.includes(path)) return current.filter((item) => item !== path);
      if (current.length >= 4) return current;
      return [...current, path];
    });
  }, []);

  const saveNav = useCallback(async () => {
    const next = normalizeMobileBottomNavItems(selectedPaths);
    if (next.length === 0) {
      setStatus({ error: 'Выберите хотя бы один пункт нижнего меню.', message: '' });
      return;
    }
    setSavingNav(true);
    try {
      await savePreferences({ mobile_bottom_nav_items: next });
      setSelectedPaths(next);
      setStatus({ error: '', message: 'Нижнее меню сохранено.' });
    } catch (error) {
      setStatus({ error: formatApiError(error, 'Не удалось сохранить нижнее меню.'), message: '' });
    } finally {
      setSavingNav(false);
    }
  }, [savePreferences, selectedPaths]);

  return (
    <AccountScreenScaffold
      title="Внешний вид"
      tokens={tokens}
      onBack={() => goBackOrReplace('/(shell)/menu/settings')}
    >
      <AccountStatusText tokens={tokens} error={status.error} message={status.message} />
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
      <AccountSectionCard tokens={tokens} title="Тема" description="Выберите тему нативного приложения.">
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
                {
                  borderColor: selected ? tokens.accentText : tokens.borderSoft,
                  backgroundColor: selected ? tokens.selected : tokens.actionBg,
                },
              ]}
            >
              <View style={[styles.themeSample, { backgroundColor: option.value === 'light' ? '#eef3fa' : '#0a1523' }]}>
                {option.value === 'system' ? <View style={styles.halfLight} /> : null}
                <View style={styles.sampleHero} />
                <View style={styles.sampleLine} /><View style={styles.sampleLine} />
              </View>
              <Text style={{ textAlign: 'center', color: selected ? tokens.accentText : tokens.textPrimary, fontWeight: '700' }}>{option.label}</Text>
              {selected ? <MaterialCommunityIcons name="check-circle" size={18} color={tokens.accentText} /> : null}
            </Pressable>
          );
        })}
        </View>
      </AccountSectionCard>
      <AccountSectionCard
        tokens={tokens}
        title="Нижнее меню"
        description="Выберите до четырёх нативных разделов. Пункт «Меню» добавляется автоматически."
      >
        <Text style={{ color: tokens.textSecondary, marginBottom: 8, fontWeight: '700' }}>
          Выбрано {selectedPaths.length} из {Math.min(4, availableItems.length)}
        </Text>
        <View testID="native-nav-preview" style={{ flexDirection: 'row', backgroundColor: tokens.panelInset, borderRadius: 12, paddingVertical: 12, marginBottom: 12 }}>
          {[...selectedPaths.map((path) => availableItems.find((item) => item.path === path)?.shortLabel || availableItems.find((item) => item.path === path)?.label || path), 'Меню'].map((label, index) => (
            <View key={index} style={{ flex: 1, alignItems: 'center', paddingHorizontal: 2 }}>
              <MaterialCommunityIcons name={index < selectedPaths.length ? availableItems.find((item) => item.path === selectedPaths[index])?.icon || 'circle-outline' : 'menu'} size={22} color={tokens.accentText} />
              <Text style={{ color: tokens.textSecondary, fontSize: 11, textAlign: 'center' }}>{label}</Text>
            </View>
          ))}
        </View>
        {selectedPaths.map((path, index) => {
          const label = availableItems.find((item) => item.path === path)?.label || path;
          return <View key={path} style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 6 }}>
            <Text style={{ flex: 1, color: tokens.textPrimary }}>{index + 1}. {label}</Text>
            {([-1, 1] as const).map((direction) => {
              const disabled = savingNav || index + direction < 0 || index + direction >= selectedPaths.length;
              return <Pressable key={direction} testID={`native-nav-move-${index}-${direction}`} accessibilityRole="button" accessibilityLabel={`${label}: ${direction < 0 ? 'выше' : 'ниже'}`} accessibilityState={{ disabled }} disabled={disabled} style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', opacity: disabled ? 0.4 : 1 }} onPress={() => setSelectedPaths((current) => {
                const next = [...current];
                [next[index], next[index + direction]] = [next[index + direction], next[index]];
                return next;
              })}><MaterialCommunityIcons name={direction < 0 ? 'arrow-up' : 'arrow-down'} size={20} color={tokens.accentText} /></Pressable>;
            })}
          </View>;
        })}
        <View style={styles.grid}>
          {availableItems.map((item) => {
            const selected = selectedSet.has(item.path);
            const disabled = savingNav || (!selected && selectedPaths.length >= 4);
            return (
              <Pressable
                key={item.path}
                testID={`native-nav-item-${item.path.replace(/^\//, '')}`}
                onPress={() => togglePath(item.path)}
                disabled={disabled}
                style={[
                  styles.navChip,
                  {
                    opacity: disabled ? 0.45 : 1,
                    borderColor: selected ? tokens.selectedBorder : tokens.borderSoft,
                    backgroundColor: selected ? tokens.selected : tokens.actionBg,
                  },
                ]}
              >
                <Text style={{ color: tokens.textPrimary, fontWeight: '800', textAlign: 'center' }}>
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
            onPress={() => setSelectedPaths(
              DEFAULT_MOBILE_BOTTOM_NAV_ITEMS.filter((path) => availablePathSet.has(path)),
            )}
          />
          <AccountPrimaryButton
            tokens={tokens}
            label={savingNav ? 'Сохранение…' : 'Сохранить меню'}
            disabled={savingNav || selectedPaths.length === 0}
            onPress={() => { void saveNav(); }}
          />
        </View>
      </AccountSectionCard>
    </AccountScreenScaffold>
  );
}

const styles = StyleSheet.create({
  choice: {
    flexGrow: 1, flexBasis: 78, alignItems: 'center', gap: 6, paddingVertical: 10,
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1,
    justifyContent: 'center',
    paddingHorizontal: 4,
    marginBottom: 8,
  },
  themeSample: { width: 58, height: 82, overflow: 'hidden', borderRadius: 12, borderWidth: 1, borderColor: '#839ab588', gap: 7, padding: 7 },
  halfLight: { position: 'absolute', backgroundColor: '#eef3fa', left: 0, top: 0, bottom: 0, width: '50%' },
  sampleHero: { height: 26, backgroundColor: '#2f81da', borderRadius: 6 },
  sampleLine: { height: 7, backgroundColor: '#839ab595', borderRadius: 4 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  navChip: {
    width: '48%',
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  actions: { marginTop: 12, gap: 8 },
});
