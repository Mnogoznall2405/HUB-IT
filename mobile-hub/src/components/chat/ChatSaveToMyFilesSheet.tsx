import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  formatMyFileDate,
  formatMyFilesRetentionLabel,
  MY_FILES_RETENTION_OPTIONS,
} from '../../myFiles/nativeMyFilesModel';
import { useAppFluentTokens } from '../../theme/fluentTokens';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { russianPlural } from '../../utils/russianPlural';
import { NativeSegmentedControl } from '../ui/NativeFilterControls';
import { ChatBottomSheet } from './ChatBottomSheet';

/**
 * «Сохранить в Мои файлы» retention picker — the chat counterpart of the web
 * retention menu (ChatCommon.jsx) and the NativeMyFilesRetentionSheet used
 * for extension. Nothing is preselected and the confirm button stays disabled
 * until the user picks a term: the backend requires an explicit
 * `retention_days`, so a silent default is not an option.
 */
export function ChatSaveToMyFilesSheet({
  visible,
  fileName,
  onConfirm,
  onClose,
}: {
  visible: boolean;
  fileName: string;
  onConfirm: (retentionDays: number) => void;
  onClose: () => void;
}) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  const fluentTokens = useAppFluentTokens();
  const [selection, setSelection] = useState<number | null>(null);

  useEffect(() => {
    if (visible) setSelection(null);
  }, [visible, fileName]);

  const now = Date.now();
  const hint = selection === null
    ? 'Выберите срок хранения.'
    : selection === 0
      ? 'Файл не будет удаляться автоматически и занимает место в квоте.'
      : `Файл будет удалён ${formatMyFileDate(new Date(now + selection * 86_400_000).toISOString())}.`;
  const confirmLabel = selection === null
    ? 'Сохранить'
    : selection === 0
      ? 'Сохранить навсегда'
      : `Сохранить на ${formatMyFilesRetentionLabel(selection, russianPlural).toLowerCase()}`;
  const confirmDisabled = selection === null;

  return (
    <ChatBottomSheet
      visible={visible}
      onClose={onClose}
      dismissAccessibilityLabel="Закрыть выбор срока хранения"
      sheetStyle={styles.sheet}
      backdropTestID="chat-save-my-files-backdrop"
      sheetTestID="chat-save-my-files-sheet"
    >
      <View style={styles.header}>
        <Text style={styles.title}>Сохранить в «Мои файлы»</Text>
        {fileName ? (
          <Text style={styles.subtitle} numberOfLines={1} ellipsizeMode="middle">{fileName}</Text>
        ) : null}
      </View>
      <View style={styles.body}>
        <NativeSegmentedControl
          options={MY_FILES_RETENTION_OPTIONS.map((days) => ({
            value: String(days),
            label: formatMyFilesRetentionLabel(days, russianPlural),
          }))}
          selected={selection === null ? '' : String(selection)}
          onSelect={(value) => setSelection(Number(value))}
          tokens={fluentTokens}
          testIDPrefix="chat-save-my-files-retention"
        />
        <Text testID="chat-save-my-files-hint" style={styles.hint}>{hint}</Text>
        <View style={styles.actions}>
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Отмена"
            style={({ pressed }) => [styles.cancelButton, pressed && styles.pressed]}
          >
            <Text style={styles.cancelLabel}>Отмена</Text>
          </Pressable>
          <Pressable
            testID="chat-save-my-files-confirm"
            onPress={() => { if (selection !== null) onConfirm(selection); }}
            disabled={confirmDisabled}
            accessibilityRole="button"
            accessibilityLabel={confirmLabel}
            accessibilityState={{ disabled: confirmDisabled }}
            style={({ pressed }) => [
              styles.confirmButton,
              { backgroundColor: chatTokens.composerActionBg },
              confirmDisabled && styles.confirmDisabled,
              pressed && !confirmDisabled && styles.pressed,
            ]}
          >
            <Text style={styles.confirmLabel}>{confirmLabel}</Text>
          </Pressable>
        </View>
      </View>
    </ChatBottomSheet>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  sheet: {
    marginHorizontal: 10,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: chatTokens.borderSoft,
    borderRadius: 22,
    paddingHorizontal: 14,
    paddingBottom: 12,
  },
  pressed: { opacity: 0.72 },
  header: {
    paddingHorizontal: 4,
    paddingBottom: 10,
  },
  title: { color: chatTokens.textPrimary, fontSize: 17, lineHeight: 23, fontWeight: '700' },
  subtitle: { marginTop: 2, color: chatTokens.textSecondary, fontSize: 13, lineHeight: 18 },
  body: { paddingHorizontal: 2 },
  hint: { marginTop: 10, color: chatTokens.textSecondary, fontSize: 13, lineHeight: 18, minHeight: 36 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 4 },
  cancelButton: {
    minHeight: 44,
    minWidth: 96,
    borderRadius: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelLabel: { color: chatTokens.accentText, fontSize: 15, fontWeight: '700' },
  confirmButton: {
    minHeight: 44,
    minWidth: 140,
    borderRadius: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmDisabled: { opacity: 0.45 },
  confirmLabel: { color: '#fff', fontSize: 15, fontWeight: '800' },
});
