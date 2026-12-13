import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useAuth } from '../auth/AuthContext';
import { getVisibleNavigationItems, type MobileNavItem } from '../navigation/mobileNavItems';
import { openPortalPath } from '../navigation/moduleRegistry';
import { usePreferences } from '../preferences/PreferencesContext';
import type { FluentTokens } from '../theme/fluentTokens';

type Pins = ReturnType<typeof usePreferences>['homePins'];

function usePinnedItems(pins: Pins): MobileNavItem[] {
  const { user, hasPermission } = useAuth();
  return useMemo(() => {
    if (!pins?.paths.length || !hasPermission('dashboard.read')) return [];
    const visible = new Map(
      getVisibleNavigationItems({ user, hasPermission })
        .filter((item) => item.path !== '/dashboard' && item.path !== '/menu')
        .map((item) => [item.path, item]),
    );
    return pins.paths.map((path) => visible.get(path)).filter((item): item is MobileNavItem => Boolean(item));
  }, [hasPermission, pins?.paths, user]);
}

export function HomePinsStatus({ tokens }: { tokens: FluentTokens }) {
  const { homePins: pins } = usePreferences();
  if (!pins || (!pins.error && pins.status !== 'failed')) return null;
  const failed = pins.status === 'failed';
  const text = pins.error || 'Не удалось прочитать избранное.';
  return (
    <View style={[styles.status, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
      <Text
        accessible
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        style={[styles.statusText, { color: tokens.error }]}
      >
        {text}
      </Text>
      {failed ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Повторить чтение"
          onPress={pins.retry}
          style={({ pressed }) => [styles.retry, { backgroundColor: tokens.actionBg }, pressed && styles.pressed]}
        >
          <Text style={[styles.retryText, { color: tokens.scheme === 'dark' ? tokens.primaryLight : tokens.primary }]}>Повторить чтение</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function HomePins({ tokens }: { tokens: FluentTokens }) {
  const { homePins: pins } = usePreferences();
  const items = usePinnedItems(pins);
  const { width, fontScale } = useWindowDimensions();
  const [editing, setEditing] = useState(false);
  const singleColumn = (width - 50) / fontScale < 280;

  useEffect(() => {
    if (editing && items.length === 0) setEditing(false);
  }, [editing, items.length]);

  if (!pins || pins.status === 'failed') return null;
  if (!items.length) return null;

  const move = (item: MobileNavItem, index: number, direction: number) => {
    const target = items[index + direction];
    if (!target) return;
    const next = [...pins.paths];
    const a = next.indexOf(item.path);
    const b = next.indexOf(target.path);
    if (a < 0 || b < 0) return;
    [next[a], next[b]] = [next[b], next[a]];
    pins.save(next);
  };

  return (
    <View style={[styles.panel, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
        <View style={styles.header}>
          <Text accessibilityRole="header" style={[styles.title, { color: tokens.textPrimary }]}>Избранное</Text>
          <Pressable
              accessibilityRole="button"
              accessibilityLabel={editing ? 'Готово' : 'Изменить'}
              accessibilityState={{ busy: pins.status === 'saving', disabled: pins.status === 'saving' }}
              disabled={pins.status === 'saving'}
              onPress={() => setEditing((value) => !value)}
              style={({ pressed }) => [styles.editButton, { backgroundColor: tokens.actionBg }, pressed && styles.pressed]}
            >
              <Text style={[styles.editText, { color: tokens.scheme === 'dark' ? tokens.primaryLight : tokens.primary }]}>{editing ? 'Готово' : 'Изменить'}</Text>
            </Pressable>
        </View>
        <View style={styles.rows}>
          {items.map((item, index) => editing ? (
            <View key={item.path} style={[styles.editRow, { backgroundColor: tokens.actionBg }]}>
              <Text style={[styles.editName, { color: tokens.textPrimary }]}>{item.label}</Text>
              <View style={styles.editActions}>
                <PinIconButton
                  tokens={tokens}
                  icon="chevron-up"
                  label={`Поднять ${item.label}`}
                  disabled={index === 0 || pins.status === 'saving'}
                  onPress={() => move(item, index, -1)}
                />
                <PinIconButton
                  tokens={tokens}
                  icon="chevron-down"
                  label={`Опустить ${item.label}`}
                  disabled={index === items.length - 1 || pins.status === 'saving'}
                  onPress={() => move(item, index, 1)}
                />
                <PinIconButton
                  tokens={tokens}
                  icon="star-minus-outline"
                  label={`Убрать с главной: ${item.label}`}
                  disabled={pins.status === 'saving'}
                  onPress={() => pins.save(pins.paths.filter((path) => path !== item.path))}
                />
              </View>
            </View>
          ) : (
            <Pressable
              key={item.path}
              accessibilityRole="button"
              accessibilityLabel={`Открыть избранное: ${item.label}`}
              onPress={() => openPortalPath(item.path)}
              style={({ pressed }) => [
                styles.pin,
                singleColumn && styles.pinWide,
                { backgroundColor: tokens.actionBg },
                pressed && styles.pressed,
              ]}
            >
              <MaterialCommunityIcons
                name={item.icon}
                size={21}
                color={tokens.scheme === 'dark' ? tokens.primaryLight : tokens.primary}
              />
              <Text style={[styles.pinLabel, { color: tokens.textPrimary }]}>{item.label}</Text>
            </Pressable>
          ))}
        </View>
        {editing ? (
          <View style={styles.footer}>
            <Text style={[styles.hint, { color: tokens.textSecondary }]}>Порядок сохраняется на этом устройстве.</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Добавить из меню"
              onPress={() => { setEditing(false); openPortalPath('/menu'); }}
              style={({ pressed }) => [styles.editButton, { backgroundColor: tokens.actionBg }, pressed && styles.pressed]}
            >
              <Text style={[styles.editText, { color: tokens.scheme === 'dark' ? tokens.primaryLight : tokens.primary }]}>Добавить из меню</Text>
            </Pressable>
          </View>
        ) : null}
    </View>
  );
}

function PinIconButton({
  tokens,
  icon,
  label,
  disabled,
  onPress,
}: {
  tokens: FluentTokens;
  icon: 'chevron-up' | 'chevron-down' | 'star-minus-outline';
  label: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.iconButton, { opacity: disabled ? 0.35 : 1 }, pressed && styles.pressed]}
    >
      <MaterialCommunityIcons name={icon} size={21} color={tokens.iconMuted} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  panel: {
    borderWidth: 1,
    borderRadius: 16,
    padding: 12,
    gap: 10,
  },
  header: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  title: { flexGrow: 1, flexShrink: 1, flexBasis: 132, minWidth: 0, fontSize: 16, lineHeight: 21, fontWeight: '800' },
  editButton: { minHeight: 44, maxWidth: '100%', flexShrink: 1, borderRadius: 12, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  editText: { flexShrink: 1, fontSize: 13, lineHeight: 17, fontWeight: '800' },
  rows: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  pin: {
    flexBasis: '47%',
    flexGrow: 1,
    minHeight: 48,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pinWide: { flexBasis: '100%' },
  pinLabel: { flex: 1, minWidth: 0, fontSize: 14, lineHeight: 18, fontWeight: '700' },
  editRow: {
    flexBasis: '100%',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 6,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  editName: { flexGrow: 1, flexShrink: 1, flexBasis: 145, minWidth: 0, fontSize: 14, lineHeight: 18, fontWeight: '700' },
  editActions: { flexDirection: 'row', alignItems: 'center' },
  iconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  footer: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  hint: { flexGrow: 1, flexBasis: 180, fontSize: 12, lineHeight: 16 },
  status: {
    borderWidth: 1,
    borderRadius: 16,
    padding: 12,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  statusText: { flexGrow: 1, flexBasis: 180, fontSize: 13, lineHeight: 18 },
  retry: { minHeight: 44, maxWidth: '100%', flexShrink: 1, borderRadius: 12, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  retryText: { flexShrink: 1, fontSize: 13, lineHeight: 16, fontWeight: '800' },
  pressed: { opacity: 0.78 },
});
