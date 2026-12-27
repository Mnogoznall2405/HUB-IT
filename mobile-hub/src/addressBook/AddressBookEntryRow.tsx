import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import type { ComponentProps, ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { identityColor, type FluentTokens } from '../theme/workspaceTokens';
import { AddressBookHighlight } from './AddressBookHighlight';
import {
  buildEmployeeSubtitle,
  formatAbsenceLabel,
  formatDate,
  getInitials,
  pickQuickActionPhone,
  type AddressBookEntry,
} from './addressBookFormat';

function absenceTint(kind: string | null | undefined, tokens: FluentTokens) {
  const value = String(kind || '').toLowerCase();
  if (value === 'sick') return { bg: 'rgba(197, 15, 31, 0.12)', color: tokens.error };
  if (value === 'trip') return { bg: tokens.accentSoft, color: tokens.accentText };
  if (value === 'vacation') return { bg: 'rgba(142, 86, 46, 0.14)', color: tokens.warning };
  return { bg: tokens.panelMuted, color: tokens.textSecondary };
}

export function AddressBookEntryRow({
  item,
  entryKey,
  query,
  tokens,
  onSelect,
  onCall,
  isFavorite,
  dismissed,
}: {
  item: AddressBookEntry;
  entryKey: string;
  query: string;
  tokens: FluentTokens;
  onSelect: () => void;
  onCall: (telHref: string) => void;
  onOpenTelegram: (digits: string) => void;
  onComposeEmail: (email: string) => void;
  onOpenChat?: () => void;
  showChatAction?: boolean;
  chatBusy?: boolean;
  isFavorite?: boolean;
  dismissed?: boolean;
}) {
  const primaryPhone = pickQuickActionPhone(item);
  const subtitle = buildEmployeeSubtitle(item);
  const absenceLabel = formatAbsenceLabel(item.absence);
  const dismissalLabel = dismissed
    ? `Уволен${formatDate(item.dismissal_date) ? ` ${formatDate(item.dismissal_date)}` : ''}`
    : '';
  const canCall = Boolean(primaryPhone?.telHref);

  return (
    <Pressable
      onPress={onSelect}
      testID={`address-book-entry-row-${entryKey}`}
      accessibilityRole="button"
      accessibilityLabel={item.full_name || 'Сотрудник'}
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? tokens.selected : tokens.panelSolid }]}
    >
      <View style={[styles.avatar, { backgroundColor: identityColor(item.full_name || '') }]}>
        <Text style={[styles.avatarText, { color: tokens.onPrimary }]}>{getInitials(item.full_name)}</Text>
      </View>
      <View style={styles.body}>
        <View style={styles.nameRow}>
          <AddressBookHighlight
            value={item.full_name}
            query={query}
            numberOfLines={2}
            style={[styles.name, { color: tokens.textPrimary, flexShrink: 1 }]}
          />
          {isFavorite ? (
            <MaterialCommunityIcons
              testID={`address-book-favorite-mark-${entryKey}`}
              name="star"
              size={14}
              color={tokens.warning}
            />
          ) : null}
        </View>
        {subtitle ? (
          <AddressBookHighlight
            value={subtitle}
            query={query}
            numberOfLines={2}
            style={[styles.subtitle, { color: tokens.textSecondary }]}
          />
        ) : null}
        {absenceLabel ? (
          <View style={[styles.chip, { backgroundColor: absenceTint(item.absence?.kind, tokens).bg }]}>
            <Text numberOfLines={2} style={[styles.chipText, { color: absenceTint(item.absence?.kind, tokens).color }]}>
              {absenceLabel}
            </Text>
          </View>
        ) : null}
        {dismissalLabel ? (
          <View style={[styles.chip, { backgroundColor: tokens.panelMuted }]}>
            <Text
              numberOfLines={1}
              style={[styles.chipText, { color: tokens.textSecondary }]}
            >
              {dismissalLabel}
            </Text>
          </View>
        ) : null}
        {primaryPhone?.value ? (
          <AddressBookHighlight
            value={primaryPhone.value}
            query={query}
            numberOfLines={1}
            style={[styles.phone, { color: tokens.textTertiary }]}
          />
        ) : null}
      </View>
      <View style={styles.actions}>
        {primaryPhone && canCall ? (
          <IconAction
            tokens={tokens}
            icon="phone"
            label={`Позвонить ${primaryPhone.value}`}
            onPress={() => onCall(primaryPhone.telHref)}
          />
        ) : null}
        <IconAction
          tokens={tokens}
          icon="dots-horizontal"
          label={`Все действия: ${item.full_name || 'сотрудник'}`}
          testID={`address-book-more-${entryKey}`}
          onPress={onSelect}
        />
      </View>
    </Pressable>
  );
}

function IconAction({
  tokens,
  icon,
  label,
  onPress,
  disabled,
  testID,
  children,
}: {
  tokens: FluentTokens;
  icon?: ComponentProps<typeof MaterialCommunityIcons>['name'];
  label: string;
  onPress: () => void;
  disabled?: boolean;
  testID?: string;
  children?: ReactNode;
}) {
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={[styles.iconButton, disabled ? styles.iconDisabled : null]}
    >
      {children || (
        <MaterialCommunityIcons
          name={icon || 'circle-outline'}
          size={20}
          color={disabled ? tokens.textDisabled : tokens.accentText}
        />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    minHeight: 72,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 13,
    marginBottom: 3,
  },
  avatar: {
    width: 46,
    height: 46,
    borderRadius: 23,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { fontWeight: '800', fontSize: 13 },
  body: { flex: 1, minWidth: 0 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  name: { fontFamily: 'Manrope', fontWeight: '800', fontSize: 15, lineHeight: 21 },
  subtitle: { marginTop: 2, fontSize: 13 },
  phone: { marginTop: 4, fontSize: 13, fontVariant: ['tabular-nums'] },
  chip: {
    alignSelf: 'flex-start',
    marginTop: 4,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 2,
    maxWidth: '100%',
  },
  chipText: { fontSize: 11, fontWeight: '800' },
  actions: { alignItems: 'center', flexShrink: 0 },
  iconButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconDisabled: { opacity: 0.35 },
});
