import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ChatConversationSummary } from '../../api/types';
import {
  isConversationInFolder,
  type ChatCustomFolder,
} from '../../chat/chatFolders';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ChatBottomSheet } from './ChatBottomSheet';
import { PresenceAvatar } from './PresenceAvatar';

export function ChatFolderAssignSheet({
  conversation,
  folders,
  conversationIdsByFolder,
  busy = false,
  onClose,
  onToggle,
  onCreate,
}: {
  conversation: ChatConversationSummary | null;
  folders: ChatCustomFolder[];
  conversationIdsByFolder: Record<string, string[]>;
  busy?: boolean;
  onClose: () => void;
  onToggle: (folderId: string, included: boolean) => void;
  onCreate?: () => void;
}) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  const visible = Boolean(conversation);
  const title = conversation?.title || 'Диалог';

  return (
    <ChatBottomSheet
      visible={visible}
      onClose={onClose}
      dismissAccessibilityLabel="Закрыть выбор папки"
      sheetStyle={styles.sheet}
    >
      <Text style={styles.title} numberOfLines={1}>Добавить в папку</Text>
      <View style={styles.row}>
        <PresenceAvatar label={title} avatarUrl={conversation?.avatar_url} size={40} />
        <View style={{ flex: 1 }}>
          <Text style={styles.folderName} numberOfLines={1}>{title}</Text>
          <Text style={styles.subtitle}>Изменения сохраняются сразу</Text>
        </View>
      </View>
      <ScrollView contentContainerStyle={styles.list}>
        {(visible || Platform.OS !== 'android') && folders.map((folder) => {
          const included = isConversationInFolder(
            conversation?.id || '',
            folder.id,
            conversationIdsByFolder,
          );
          return (
            <Pressable
              key={folder.id}
              onPress={() => onToggle(folder.id, !included)}
              disabled={busy}
              style={({ pressed }) => [styles.row, included && styles.rowActive, pressed && styles.pressed]}
              accessibilityRole="checkbox"
              accessibilityLabel={folder.name}
              accessibilityState={{ checked: included, disabled: busy }}
            >
              <MaterialCommunityIcons name="folder-outline" size={23} color={chatTokens.accentText} />
              <Text style={styles.folderName}>{folder.name}</Text>
              <MaterialCommunityIcons name={included ? 'check-circle' : 'circle-outline'} size={23} color={chatTokens.accentText} />
            </Pressable>
          );
        })}
        {!folders.length ? (
          <Text style={styles.empty}>Сначала создайте папку</Text>
        ) : null}
        {onCreate ? <Pressable style={styles.row} accessibilityRole="button" onPress={onCreate}>
          <MaterialCommunityIcons name="folder-plus-outline" size={23} color={chatTokens.accentText} />
          <Text style={{ color: chatTokens.accentText, fontSize: 16 }}>Управление папками</Text>
        </Pressable> : null}
      </ScrollView>
    </ChatBottomSheet>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  sheet: { maxHeight: '72%' },
  title: { paddingHorizontal: 16, paddingTop: 8, color: chatTokens.textPrimary, fontSize: 19, fontWeight: '700' },
  subtitle: { paddingTop: 4, color: chatTokens.textSecondary, fontSize: 14 },
  list: { paddingHorizontal: 8, paddingTop: 8, paddingBottom: 24 },
  row: { minHeight: 58, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, gap: 12, borderRadius: 12 },
  rowActive: { backgroundColor: chatTokens.sidebarRowSoftActive },
  check: { width: 30 },
  folderName: { flex: 1, color: chatTokens.textPrimary, fontSize: 16 },
  empty: { padding: 24, color: chatTokens.textSecondary, textAlign: 'center' },
  pressed: { opacity: 0.72 },
});
