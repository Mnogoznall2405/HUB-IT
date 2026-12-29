import { useRef, useState } from 'react';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useWindowLayout } from '../layout/useWindowLayout';
import { isValidMailRecipient } from '../../mail/nativeMailModel';
import type { FluentTokens } from '../../theme/fluentTokens';

export function recipientInputValue(values: string[]): string {
  return values.length ? `${values.join('; ')}; ` : '';
}

export function NativeMailRecipientInput({ disabled = false, label, value, tokens, testID, rightAction, wideAction, onFocus, onChangeText }: {
  disabled?: boolean; label: string; value: string; tokens: FluentTokens; testID?: string;
  rightAction?: React.ReactNode; wideAction?: boolean; onFocus: () => void; onChangeText: (value: string) => void;
}) {
  const input = useRef<TextInput>(null);
  const { width, fontScale } = useWindowLayout();
  const [focused, setFocused] = useState(false);
  // The raw string is the single source of truth: chips are a display-only
  // rendering of the parsed segments, and text that does not parse into a
  // recipient is shown raw instead of being dropped.
  const segments = value.split(/[;,\n]/).map((entry) => entry.trim()).filter(Boolean);
  const showChips = !focused && segments.length > 0;
  const inline = width / fontScale >= 310 && !wideAction && segments.length === 0;
  return <View style={[styles.field, inline && styles.inline, { borderBottomColor: tokens.borderSoft }]}>
    <View style={[styles.heading, width / fontScale < 260 && styles.headingStacked]}>
      <Text style={[styles.label, { color: tokens.textSecondary }]}>{label}</Text>
      {!inline && rightAction}
    </View>
    {showChips ? (
      <Pressable
        testID={testID ? `${testID}-chips` : undefined}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${segments.join(', ')}`}
        accessibilityHint="Нажмите, чтобы изменить адреса"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => {
          if (disabled) return;
          onFocus();
          setFocused(true);
        }}
        style={styles.chipsRow}
      >
        {segments.map((segment, index) => {
          const valid = isValidMailRecipient(segment);
          return (
            <View key={`${index}:${segment}`} style={[styles.chip, { backgroundColor: valid ? tokens.panelInset : tokens.panelSolid, borderColor: valid ? tokens.borderSoft : tokens.error }]}>
              {valid ? (
                <View style={[styles.chipAvatar, { backgroundColor: tokens.accentSoft }]}>
                  <Text style={[styles.chipAvatarText, { color: tokens.accentText }]}>{Array.from(segment)[0]?.toUpperCase() || '·'}</Text>
                </View>
              ) : null}
              <Text numberOfLines={1} style={[styles.chipText, { color: valid ? tokens.textPrimary : tokens.error }]}>{segment}</Text>
            </View>
          );
        })}
        <MaterialCommunityIcons name="chevron-down" size={18} color={tokens.iconMuted} />
      </Pressable>
    ) : null}
    <View style={[styles.box, inline && styles.inlineBox, showChips ? styles.boxHidden : null]}>
      <TextInput
        ref={input}
        editable={!disabled}
        testID={testID}
        value={value}
        autoFocus={focused && segments.length > 0}
        onFocus={() => { setFocused(true); onFocus(); }}
        onBlur={() => setFocused(false)}
        onChangeText={(text) => { if (!disabled) onChangeText(text); }}
        autoCapitalize="none" autoCorrect={false} keyboardType="email-address" returnKeyType="done"
        accessibilityLabel={label} placeholder="Добавить адрес" placeholderTextColor={tokens.textTertiary}
        multiline={false}
        style={[styles.input, { color: tokens.textPrimary }]}
      />
    </View>
    {inline && rightAction}
  </View>;
}

const styles = StyleSheet.create({
  field: { borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 2 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  inlineBox: { flex: 1, minWidth: 0 },
  heading: { minHeight: 24, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  headingStacked: { flexDirection: 'column', alignItems: 'flex-start', gap: 0 },
  label: { minWidth: 48, fontSize: 14, fontWeight: '600' },
  box: { gap: 4 },
  boxHidden: { height: 0, overflow: 'hidden' as const, opacity: 0 },
  chipsRow: { minHeight: 44, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, paddingVertical: 4 },
  chip: { maxWidth: '100%', minHeight: 32, flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: 16, paddingRight: 10 },
  chipAvatar: { width: 24, height: 24, marginLeft: 3, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  chipAvatarText: { fontSize: 12, lineHeight: 16, fontWeight: '600' },
  chipText: { flexShrink: 1, fontSize: 14, lineHeight: 19 },
  input: { minHeight: 44, paddingHorizontal: 0, fontSize: 16, lineHeight: 22 },
});
