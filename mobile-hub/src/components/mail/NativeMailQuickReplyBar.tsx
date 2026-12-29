import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useWindowLayout } from '../layout/useWindowLayout';
import type { FluentTokens } from '../../theme/fluentTokens';

export function NativeMailQuickReplyBar({
  testID,
  inputTestID,
  sendTestID,
  value,
  busy,
  disabled,
  placeholder,
  status = '',
  error = '',
  tokens,
  onChangeText,
  onSend,
  onExpand,
  pending = false,
  onResolve,
  onReview,
  restoring = false,
  onRetryRestore,
  embedded = false,
  onCollapse,
}: {
  testID: string;
  inputTestID: string;
  sendTestID: string;
  value: string;
  busy: boolean;
  disabled: boolean;
  placeholder: string;
  status?: string;
  error?: string;
  tokens: FluentTokens;
  onChangeText: (value: string) => void;
  onSend: () => void;
  onExpand?: () => void;
  pending?: boolean;
  onResolve?: (wasSent: boolean) => void;
  onReview?: () => void;
  restoring?: boolean;
  onRetryRestore?: () => void;
  embedded?: boolean;
  onCollapse?: () => void;
}) {
  const { width, fontScale } = useWindowLayout();
  const stacked = width / fontScale < 380;
  const cannotSend = busy || disabled || !value.trim();
  const expandDisabled = busy || disabled || pending;
  return (
    <View
      testID={testID}
      style={[styles.bar, embedded ? styles.barEmbedded : { backgroundColor: tokens.headerBandBg, borderTopColor: tokens.borderSoft }]}
    >
      {restoring ? <Text accessibilityLiveRegion="polite" style={{ color: tokens.textSecondary }}>Восстановление черновика…</Text> : null}
      {onRetryRestore ? <Pressable accessibilityRole="button" onPress={onRetryRestore} style={styles.actionButton}><Text style={[styles.actionText, { color: tokens.accentText }]}>Повторить восстановление</Text></Pressable> : null}
      {pending && !busy ? <View style={{ gap: 4, maxWidth: '100%' }}>
        <Text accessibilityLiveRegion="polite" style={{ color: tokens.textSecondary, flexShrink: 1 }}>Результат отправки не подтверждён. Проверьте «Отправленные» перед повтором.</Text>
        <View style={styles.actions}>
          {onReview ? <Pressable accessibilityRole="button" onPress={onReview} style={styles.actionButton}><Text style={[styles.actionText, { color: tokens.accentText }]}>Проверить отправленные</Text></Pressable> : null}
          {onResolve ? <Pressable accessibilityRole="button" onPress={() => Alert.alert('Письмо найдено в отправленных?', 'Если письмо ещё доставляется, новый ответ может создать дубликат. Завершайте проверку только после проверки папки «Отправленные».', [
            { text: 'Вернуться', style: 'cancel' },
            { text: 'Да, ответ отправлен', onPress: () => onResolve(true) },
            { text: 'Нет, редактировать ответ', onPress: () => onResolve(false) },
          ])} style={styles.actionButton}><Text style={[styles.actionText, { color: tokens.accentText }]}>Завершить проверку</Text></Pressable> : null}
        </View>
      </View> : null}
      {error || status ? (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole={error ? 'alert' : undefined}
          pointerEvents="none"
          style={[
            styles.status,
            { color: error ? tokens.error : tokens.success, backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft },
          ]}
        >
          {error || status}
        </Text>
      ) : null}
      <View style={[styles.inputShell, stacked && styles.inputShellStacked, { backgroundColor: tokens.panelInset, borderColor: tokens.borderSoft }]}>
        <View style={[styles.entry, !stacked && styles.entryInline]}>
          <MaterialCommunityIcons name="reply-outline" size={18} color={tokens.textSecondary} />
          <TextInput
            testID={inputTestID}
            value={value}
            onChangeText={onChangeText}
            editable={!busy && !disabled && !pending}
            multiline
            submitBehavior="newline"
            returnKeyType="default"
            autoCapitalize="sentences"
            placeholder={placeholder}
            placeholderTextColor={tokens.textTertiary}
            accessibilityLabel="Текст быстрого ответа"
            style={[styles.input, { color: tokens.textPrimary }]}
          />
        </View>
        <View style={[styles.trailingControls, stacked && styles.trailingControlsStacked]}>
          {onCollapse && !pending && !busy ? <Pressable
            accessibilityRole="button"
            accessibilityLabel="Скрыть панель быстрого ответа"
            onPress={onCollapse}
            style={({ pressed }) => [styles.iconButton, { opacity: pressed ? 0.7 : 1 }]}
          ><MaterialCommunityIcons name="chevron-down" size={21} color={tokens.iconMuted} /></Pressable> : null}
          {onExpand ? <Pressable
            accessibilityRole="button"
            accessibilityLabel="Открыть полный редактор ответа"
            disabled={expandDisabled}
            accessibilityState={{ disabled: expandDisabled }}
            onPress={onExpand}
            style={({ pressed }) => [styles.iconButton, { opacity: expandDisabled ? 0.4 : pressed ? 0.7 : 1 }]}
          ><MaterialCommunityIcons name="arrow-expand" size={20} color={tokens.textSecondary} /></Pressable> : null}
          <Pressable
            testID={sendTestID}
            accessibilityRole="button"
            accessibilityLabel={pending ? 'Повторить отправку после проверки' : 'Отправить быстрый ответ'}
            accessibilityState={{ disabled: cannotSend, busy }}
            disabled={cannotSend}
            onPress={onSend}
            style={({ pressed }) => [
              styles.send,
              {
                backgroundColor: cannotSend ? tokens.panelInset : tokens.primary,
                opacity: cannotSend ? 1 : pressed ? 0.88 : 1,
              },
            ]}
          >
            {busy ? <ActivityIndicator size="small" color="#fff" /> : <MaterialCommunityIcons name={pending ? 'refresh' : 'send'} size={19} color={cannotSend ? tokens.textTertiary : '#fff'} />}
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    position: 'relative',
    flexShrink: 0,
    minHeight: 58,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  barEmbedded: {
    borderTopWidth: 0,
    backgroundColor: 'transparent',
  },
  inputShell: {
    minWidth: 0,
    minHeight: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 24,
    paddingLeft: 10,
    paddingRight: 4,
    paddingVertical: 3,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  inputShellStacked: {
    borderRadius: 16,
    alignItems: 'stretch',
    flexDirection: 'column',
    paddingHorizontal: 8,
    paddingVertical: 5,
    gap: 2,
  },
  entry: {
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingLeft: 4,
  },
  entryInline: { flex: 1 },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 40,
    maxHeight: 120,
    paddingHorizontal: 0,
    paddingVertical: 8,
    fontSize: 16,
    lineHeight: 21,
  },
  trailingControls: { flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  trailingControlsStacked: { alignSelf: 'flex-end' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 8, maxWidth: '100%' },
  actionButton: { minHeight: 44, paddingHorizontal: 8, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center', flexShrink: 1, maxWidth: '100%' },
  actionText: { flexShrink: 1 },
  iconButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  send: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  status: {
    alignSelf: 'stretch',
    maxWidth: '100%',
    flexShrink: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 5,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '700',
    zIndex: 2,
  },
});
