import { useRef } from 'react';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { isValidMailRecipient, splitMailRecipients } from '../../mail/nativeMailModel';
import type { FluentTokens } from '../../theme/fluentTokens';

export function recipientInputValue(values: string[]): string {
  return values.length ? `${values.join('; ')}; ` : '';
}

export function NativeMailRecipientInput({ disabled = false, label, value, tokens, testID, rightAction, wideAction, onFocus, onChangeText }: {
  disabled?: boolean; label: string; value: string; tokens: FluentTokens; testID?: string;
  rightAction?: React.ReactNode; wideAction?: boolean; onFocus: () => void; onChangeText: (value: string) => void;
}) {
  const input = useRef<TextInput>(null);
  const { width, fontScale } = useWindowDimensions();
  const parts = value.split(/[;,\n]/);
  const draft = parts.pop() || '';
  const recipients = splitMailRecipients(parts.join(';'));
  const inline = width / fontScale >= 310 && !wideAction && recipients.length === 0;
  const update = (items: string[], tail = '') => onChangeText(`${recipientInputValue(items)}${tail}`);
  const commit = () => {
    if (!disabled && draft.trim()) update(splitMailRecipients(value));
  };
  return <View style={[styles.field, inline && styles.inline, { borderBottomColor: tokens.borderSoft }]}>
    <View style={[styles.heading, width / fontScale < 260 && styles.headingStacked]}>
      <Text style={[styles.label, { color: tokens.textSecondary }]}>{label}</Text>
      {!inline && rightAction}
    </View>
    <View style={[styles.box, inline && styles.inlineBox]}>
      {recipients.map((address, index) => {
        const valid = isValidMailRecipient(address);
        return <View key={`${index}:${address}`} style={[styles.chip, { backgroundColor: valid ? tokens.panelInset : tokens.panelSolid, borderColor: valid ? tokens.borderSoft : tokens.error }]}>
          <Pressable disabled={disabled} accessibilityRole="button" accessibilityLabel={`Изменить адрес ${address}`}
            accessibilityHint={valid ? undefined : 'Некорректный адрес. Исправьте перед отправкой.'}
            accessibilityState={{ disabled }} style={styles.address}
            onPress={() => {
              if (disabled) return;
              update([...recipients.filter((_, position) => position !== index), ...splitMailRecipients(draft)], address);
              onFocus();
              input.current?.focus();
            }}>
            <Text style={{ color: valid ? tokens.textPrimary : tokens.error, fontSize: 14, lineHeight: 19 }}>{address}</Text>
            {!valid ? <Text style={{ color: tokens.error }}>Проверьте адрес</Text> : null}
          </Pressable>
          <Pressable disabled={disabled} accessibilityRole="button" accessibilityLabel={`Удалить адрес ${address}`}
            accessibilityState={{ disabled }} style={styles.remove}
            onPress={() => { if (!disabled) update(recipients.filter((_, position) => position !== index), draft); }}>
            <MaterialCommunityIcons name="close" size={19} color={tokens.textSecondary} />
          </Pressable>
        </View>;
      })}
      <TextInput ref={input} editable={!disabled} testID={testID} value={draft.trimStart()}
        onFocus={onFocus} onBlur={commit} onSubmitEditing={commit} submitBehavior="submit"
        onChangeText={(text) => { if (!disabled) update(recipients, text); }}
        autoCapitalize="none" autoCorrect={false} keyboardType="email-address" returnKeyType="done"
        accessibilityLabel={label} placeholder="Добавить адрес" placeholderTextColor={tokens.textTertiary}
        style={[styles.input, { color: tokens.textPrimary }]} />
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
  chip: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 10 },
  address: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', paddingHorizontal: 8, paddingVertical: 6 },
  remove: { width: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  input: { minHeight: 44, paddingHorizontal: 0, fontSize: 16, lineHeight: 22 },
});
