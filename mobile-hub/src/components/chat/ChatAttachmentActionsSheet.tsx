import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ChatAttachment } from '../../api/types';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ChatBottomSheet } from './ChatBottomSheet';
import { formatChatFileSize, getChatFileExtension } from './ChatDocumentAttachment';

type AttachmentAction = {
  icon: React.ComponentProps<typeof MaterialCommunityIcons>['name'];
  label: string;
  onPress: () => void;
};

export function ChatAttachmentActionsSheet({
  attachment,
  offline = false,
  onClose,
  onOpen,
  onShare,
  onForward,
  onSave,
}: {
  attachment: ChatAttachment | null;
  offline?: boolean;
  onClose: () => void;
  onOpen: () => void;
  onShare: () => void;
  onForward: () => void;
  onSave: () => void;
}) {
  const { styles } = useChatStyles(createStyles);
  const fileName = String(attachment?.file_name || 'Вложение').trim() || 'Вложение';
  const extension = getChatFileExtension(fileName, attachment?.mime_type);
  const size = formatChatFileSize(attachment?.file_size);
  const actions: AttachmentAction[] = [
    { icon: 'open-in-new', label: 'Открыть', onPress: onOpen },
    { icon: 'share-variant-outline', label: 'Поделиться', onPress: onShare },
  ];
  if (!offline) {
    actions.push(
      { icon: 'forward', label: 'Переслать', onPress: onForward },
      { icon: 'folder-download-outline', label: 'Сохранить в «Мои файлы»', onPress: onSave },
    );
  }

  const run = (action: AttachmentAction) => {
    onClose();
    action.onPress();
  };

  return (
    <ChatBottomSheet
      visible={Boolean(attachment)}
      onClose={onClose}
      dismissAccessibilityLabel="Закрыть действия с вложением"
      sheetStyle={styles.sheet}
      contentStyle={styles.content}
      backdropTestID="chat-attachment-actions-backdrop"
    >
        <ScrollView style={styles.content}>
          <View style={styles.header}>
            <View style={styles.fileBadge}>
              <MaterialCommunityIcons name="file-document-outline" size={25} color={styles.fileBadgeText.color} />
            </View>
            <View style={styles.headerCopy}>
              <Text style={styles.title} numberOfLines={2} ellipsizeMode="middle">{fileName}</Text>
              <Text style={styles.subtitle}>
                {[size, extension].filter(Boolean).join(' · ')}
              </Text>
            </View>
          </View>
          {offline ? (
            <Text style={[styles.subtitle, styles.offlineNote]}>Без сети доступны только сохранённые файлы.</Text>
          ) : null}
          <View style={styles.actions}>
            {actions.map((action) => (
              <Pressable
                key={action.label}
                onPress={() => run(action)}
                style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
                accessibilityRole="button"
                accessibilityLabel={action.label}
              >
                <MaterialCommunityIcons name={action.icon} size={23} color={styles.actionIcon.color} />
                <Text style={styles.actionLabel}>{action.label}</Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>
    </ChatBottomSheet>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  sheet: { maxHeight: '90%', paddingHorizontal: 8, paddingBottom: 18, borderTopLeftRadius: 24, borderTopRightRadius: 24 },
  content: { flexShrink: 1, flexGrow: 0 },
  header: {
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingBottom: 8,
  },
  fileBadge: {
    width: 46,
    height: 46,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 23,
    backgroundColor: chatTokens.composerActionBg,
  },
  fileBadgeText: { color: chatTokens.composerActionText },
  headerCopy: { minWidth: 0, flex: 1, marginLeft: 12 },
  title: { color: chatTokens.textPrimary, fontSize: 16, lineHeight: 21, fontWeight: '700' },
  subtitle: { marginTop: 2, color: chatTokens.textSecondary, fontSize: 13, lineHeight: 18 },
  actions: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: chatTokens.borderSoft,
    paddingTop: 5,
  },
  action: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  actionPressed: { opacity: 0.72, backgroundColor: chatTokens.sidebarRowSoftActive },
  actionIcon: { color: chatTokens.textSecondary },
  actionLabel: { flexShrink: 1, marginLeft: 14, color: chatTokens.textPrimary, fontSize: 16, lineHeight: 21, fontWeight: '500' },
  offlineNote: { marginTop: 4, marginBottom: 8, paddingHorizontal: 8 },
});
