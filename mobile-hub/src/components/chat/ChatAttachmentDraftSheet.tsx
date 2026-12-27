import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useContext, type ReactNode } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { ChatInlineSheet } from './ChatInlineSheet';
import type { NativePickedFile } from '../../files/nativeFilePicker';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { useUiOpenTiming } from '../../diagnostics/uiOpenTiming';

import { formatChatFileSize, getChatFileExtension } from './ChatDocumentAttachment';

export function ChatAttachmentDraftSheet({
  visible,
  files,
  recipient,
  replyContext,
  mentions,
  caption,
  busy,
  progress,
  error,
  onChangeCaption,
  onRemove,
  onEdit,
  onCancel,
  onSend,
}: {
  visible: boolean;
  files: NativePickedFile[];
  recipient?: string;
  replyContext?: ReactNode;
  mentions?: ReactNode;
  caption: string;
  busy: boolean;
  progress?: number | null;
  error?: string;
  onChangeCaption: (value: string) => void;
  onRemove: (index: number) => void;
  onEdit?: (index: number) => void;
  onCancel: () => void;
  onSend: () => void;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const insets = useContext(SafeAreaInsetsContext);
  const { height } = useWindowDimensions();
  const keyboard = useKeyboardState();
  // The thread header and the keyboard share the window with the inline sheet.
  const available = height - (insets?.top || 0) - 64 - (keyboard.isVisible ? keyboard.height : 0);
  const maxHeight = Math.min(height * 0.72, Math.max(220, available));
  useUiOpenTiming('draft-sheet', visible);
  const progressText = progress == null ? '' : ` ${Math.round(progress * 100)}%`;
  const totalSize = formatChatFileSize(files.reduce((sum, file) => sum + file.size, 0));
  const compact = maxHeight < 360;
  const header = (
    <View style={styles.header}>
      <Text style={styles.title} numberOfLines={2}>
        {files.length > 1 ? `Выбрано файлов: ${files.length}` : 'Вложение'}
      </Text>
      <Pressable
        disabled={busy}
        onPress={onCancel}
        style={styles.headerButton}
        accessibilityRole="button"
        accessibilityLabel="Отменить отправку вложений"
      >
        <Text style={styles.cancelText}>Отмена</Text>
      </Pressable>
    </View>
  );

  return (
    // Inline (not a Modal window): a Modal sheet came out lifted above the
    // screen bottom on some Android builds, hiding the caption and send button.
    <ChatInlineSheet
      visible={visible}
      onClose={busy ? () => {} : onCancel}
      dismissAccessibilityLabel="Закрыть предпросмотр вложений"
      sheetStyle={[styles.sheet, compact && styles.compactSheet, {
        maxHeight, paddingBottom: keyboard.isVisible ? 8 : Math.max(20, (insets?.bottom || 0) + 12),
      }]}
      contentStyle={styles.content}
    >
          {!compact ? header : null}
          <ScrollView style={styles.body} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.files}>
            {recipient ? <Text style={styles.recipient} numberOfLines={2}>Кому: {recipient}</Text> : null}
            {replyContext}
            {files.map((file, index) => (
              <View key={`${file.uri}:${index}`} style={styles.fileCard}>
                {file.mimeType.startsWith('image/') ? (
                  <Image source={{ uri: file.uri }} style={styles.preview} resizeMode="cover" accessible={false} />
                ) : (
                  <View style={[styles.fileIcon, { backgroundColor: /\.pdf$/i.test(file.name) ? '#bb3848' : /\.(xlsx?|csv)$/i.test(file.name) ? '#147358' : '#2165a4' }]}>
                    <Text adjustsFontSizeToFit numberOfLines={1} style={[styles.fileIconText, { color: '#fff' }]}>
                      {getChatFileExtension(file.name, file.mimeType)}
                    </Text>
                  </View>
                )}
                <View style={styles.fileInfo}>
                  <Text numberOfLines={2} ellipsizeMode="middle" style={styles.fileName}>{file.name}</Text>
                  <Text style={styles.fileSize}>{formatChatFileSize(file.size)}</Text>
                </View>
                {onEdit && file.mimeType.startsWith('image/') ? <Pressable disabled={busy}
                  onPress={() => onEdit(index)} style={styles.fileAction}
                  accessibilityRole="button" accessibilityLabel={`Редактировать ${file.name}`}>
                  <MaterialCommunityIcons name="pencil-outline" size={22} color={chatTokens.accentText} />
                </Pressable> : null}
                <Pressable
                  disabled={busy}
                  onPress={() => onRemove(index)}
                  style={styles.fileAction}
                  accessibilityRole="button"
                  accessibilityLabel={`Убрать ${file.name}`}
                >
                  <MaterialCommunityIcons name="close" size={22} color={chatTokens.textSecondary} />
                </Pressable>
              </View>
            ))}
          </ScrollView>

          {mentions}
          {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
          <View style={compact && styles.compactFooter}>
            {compact ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Отменить отправку вложений"
                onPress={onCancel}
                disabled={busy}
                style={styles.fileAction}
              >
                <MaterialCommunityIcons name="close" size={24} color={chatTokens.textSecondary} />
              </Pressable>
            ) : null}
            <TextInput
              value={caption}
              onChangeText={onChangeCaption}
              editable={!busy}
              multiline
              maxLength={12000}
              placeholder="Добавить подпись"
              placeholderTextColor={chatTokens.textSecondary}
              style={[styles.caption, compact && styles.compactCaption]}
              accessibilityLabel="Подпись к вложениям"
            />
            <Pressable
              disabled={busy || !files.length}
              onPress={onSend}
              style={({ pressed }) => [
                styles.send, compact && styles.compactSend, pressed && styles.pressed,
                (busy || !files.length) && styles.disabled,
              ]}
              accessibilityRole="button"
              accessibilityLabel={error ? 'Повторить отправку вложений' : 'Отправить вложения'}
              accessibilityState={{ busy, disabled: busy || !files.length }}
            >
              {compact ? (
                <MaterialCommunityIcons name={busy ? 'dots-horizontal' : error ? 'refresh' : 'send'} size={22} color="#fff" />
              ) : (
                <Text style={styles.sendText}>
                  {busy ? `Отправляем${progressText}` : error ? 'Повторить' : ['Отправить', totalSize].filter(Boolean).join(' · ')}
                </Text>
              )}
            </Pressable>
          </View>
    </ChatInlineSheet>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  sheet: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 20,
  },
  content: { flexShrink: 1 },
  compactSheet: { paddingTop: 0, paddingHorizontal: 8 },
  compactFooter: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  compactCaption: { flex: 1, maxHeight: 52, marginTop: 0 },
  compactSend: { width: 48, marginTop: 0, borderRadius: 24 },
  body: { flexGrow: 0, flexShrink: 1 },
  header: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { flexShrink: 1, color: chatTokens.textPrimary, fontSize: 17, fontWeight: '700' },
  recipient: { fontSize: 14, color: chatTokens.accentText, fontWeight: '600', marginBottom: 6 },
  headerButton: { minWidth: 48, minHeight: 44, alignItems: 'flex-end', justifyContent: 'center' },
  cancelText: { color: chatTokens.accentText, fontSize: 15, fontWeight: '600' },
  files: { gap: 10, paddingVertical: 10 },
  fileCard: { flexDirection: 'row', alignItems: 'center' },
  preview: { width: 56, height: 56, borderRadius: 12, backgroundColor: chatTokens.sidebarSearchBg },
  fileIcon: { width: 56, height: 56, padding: 4, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: chatTokens.sidebarSearchBg },
  fileIconText: { fontSize: 14, fontWeight: '700', color: chatTokens.accentText },
  fileInfo: { flex: 1, marginLeft: 12 },
  fileName: { color: chatTokens.textPrimary, fontSize: 15, fontWeight: '600' },
  fileSize: { marginTop: 3, color: chatTokens.textSecondary, fontSize: 13 },
  fileAction: { width: 44, height: 48, alignItems: 'center', justifyContent: 'center' },
  caption: { minHeight: 48, maxHeight: 112, marginTop: 4, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 12, color: chatTokens.textPrimary, backgroundColor: chatTokens.sidebarSearchBg, fontSize: 15 },
  error: { marginTop: 8, color: chatTokens.dangerText, fontSize: 13 },
  send: { minHeight: 48, marginTop: 12, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: chatTokens.composerActionBg },
  sendText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  pressed: { opacity: 0.78 },
  disabled: { opacity: 0.55 },
});
