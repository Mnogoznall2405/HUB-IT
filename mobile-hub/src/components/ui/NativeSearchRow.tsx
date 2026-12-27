import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View, type TextInputProps } from 'react-native';
import type { FluentTokens } from '../../theme/fluentTokens';
import { NativeFilterButton } from './NativeFilterControls';

type Props = Pick<TextInputProps, 'testID' | 'accessibilityLabel' | 'placeholder' | 'editable' | 'autoFocus' | 'autoCapitalize' | 'onSubmitEditing'> & {
  tokens: FluentTokens;
  value: string;
  onChangeText: (value: string) => void;
  onClear: () => void;
  busy?: boolean;
  filter?: { count: number; testID: string; onPress: () => void };
};

export function NativeSearchRow({ tokens, filter, busy, onClear, ...input }: Props) {
  return (
    <View style={styles.row}>
      <View style={[styles.field, { backgroundColor: tokens.panelSolid, borderColor: tokens.border }]}>
        <MaterialCommunityIcons name="magnify" size={21} color={tokens.iconMuted} />
        <TextInput
          {...input}
          placeholderTextColor={tokens.textTertiary}
          autoCorrect={false}
          returnKeyType="search"
          style={[styles.input, { color: tokens.textPrimary }]}
        />
        {busy ? <ActivityIndicator size="small" color={tokens.accentText} /> : null}
        {input.value ? (
          <Pressable onPress={onClear} accessibilityRole="button" accessibilityLabel="Очистить поиск" style={styles.clear}>
            <MaterialCommunityIcons name="close" size={20} color={tokens.iconMuted} />
          </Pressable>
        ) : null}
      </View>
      {filter ? <NativeFilterButton {...filter} iconOnly tokens={tokens} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  field: {
    flex: 1, minWidth: 0, minHeight: 48, borderWidth: 1, borderRadius: 13,
    paddingLeft: 12, flexDirection: 'row', alignItems: 'center', gap: 8,
  },
  input: { flex: 1, minWidth: 0, minHeight: 46, paddingRight: 6, fontSize: 15 },
  clear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
