import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useEffect, useRef, useState } from 'react';
import { FlatList, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { ChatConversationSummary } from '../../api/types';
import type { ChatCustomFolder } from '../../chat/chatFolders';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ScreenSheet } from './ScreenSheet';
import { useSheetDeviceLog } from './sheetDeviceLog';
import { PresenceAvatar } from './PresenceAvatar';

export function ChatFolderManagerSheet({
  visible,
  folders,
  busy = false,
  onClose,
  onCreate,
  onRename,
  onDelete,
  conversations = [],
  membership = {},
  onToggle,
}: {
  visible: boolean;
  folders: ChatCustomFolder[];
  busy?: boolean;
  onClose: () => void;
  onCreate: (name: string, done?: (folder: ChatCustomFolder) => void) => void;
  conversations?: ChatConversationSummary[];
  membership?: Record<string, string[]>;
  onToggle?: (folderId: string, included: boolean, chatId: string) => void;
  onRename: (folderId: string, name: string) => void;
  onDelete: (folderId: string) => void;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const [prompt, setPrompt] = useState<{ mode: 'create' } | { mode: 'rename'; folder: ChatCustomFolder } | null>(null);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<ChatCustomFolder | null>(null);
  const [menu, setMenu] = useState('');
  const [query, setQuery] = useState('');
  const session = useRef(0);
  const markClose = useSheetDeviceLog('folders', visible);

  useEffect(() => {
    session.current++;
    if (!visible) {
      setEditing(null);
      setMenu('');
      setQuery('');
      setPrompt(null);
      setName('');
    }
  }, [visible]);

  if (!visible) return null;

  const closePrompt = () => {
    setPrompt(null);
    setName('');
  };

  return (
    <ScreenSheet
      visible={visible}
      onClose={prompt ? closePrompt : editing ? () => { setEditing(null); setQuery(''); } : onClose}
      // Back/backdrop/drag inside the rename prompt only close the prompt, not the sheet.
      onDismissReason={(reason) => { if (!prompt) markClose(reason); }}
      dismissAccessibilityLabel="Закрыть управление папками"
      sheetStyle={styles.sheet}
      contentStyle={{ flexShrink: 1 }}
    >
          {editing ? (
            <View style={{ flexShrink: 1 }}>
              <View style={styles.header}>
                <Pressable accessibilityRole="button" accessibilityLabel="Назад к папкам" style={styles.rowAction}
                  onPress={() => { setEditing(null); setQuery(''); }}>
                  <MaterialCommunityIcons name="arrow-left" color={chatTokens.textPrimary} size={23} />
                </Pressable>
                <Text style={styles.title} numberOfLines={1}>{editing.name}</Text>
              </View>
              <TextInput value={query} onChangeText={setQuery} placeholder="Поиск среди загруженных чатов"
                accessibilityLabel="Поиск чатов для папки" placeholderTextColor={chatTokens.textSecondary} style={styles.input} />
              <FlatList keyboardShouldPersistTaps="handled" style={{ flexShrink: 1 }}
                data={conversations.filter(item => (item.title || 'Диалог').toLocaleLowerCase('ru-RU').includes(query.trim().toLocaleLowerCase('ru-RU')))}
                ListEmptyComponent={<Text style={styles.empty}>Нет подходящих чатов</Text>}
                renderItem={({ item }) => {
                  const checked = membership[editing.id]?.includes(item.id) ?? false;
                  const title = item.title || 'Диалог';
                  return <Pressable accessibilityRole="checkbox" accessibilityLabel={title} disabled={busy}
                    accessibilityState={{ checked, disabled: busy }} style={styles.row}
                    onPress={() => onToggle?.(editing.id, !checked, item.id)}>
                    <PresenceAvatar label={title} avatarUrl={item.avatar_url} size={38} />
                    <Text style={styles.folderName} numberOfLines={1}>{title}</Text>
                    <MaterialCommunityIcons name={checked ? 'check-circle' : 'circle-outline'} color={chatTokens.accentText} size={24} />
                  </Pressable>;
                }} />
              <Text style={styles.hint}>Изменения сохраняются сразу</Text>
            </View>
          ) : prompt ? (
            <View style={styles.prompt}>
              <Text style={styles.title}>
                {prompt.mode === 'create' ? 'Новая папка' : 'Переименовать папку'}
              </Text>
              <TextInput
                value={name}
                onChangeText={setName}
                autoFocus
                maxLength={80}
                placeholder="Название"
                placeholderTextColor={chatTokens.textSecondary}
                style={styles.input}
                accessibilityLabel="Название папки"
              />
              <View style={styles.preview}>
                <Text style={styles.hint}>Все</Text><Text style={styles.hint}>Личные</Text>
                <Text numberOfLines={1} style={styles.activeTab}>{name.trim() || 'Новая папка'}</Text>
              </View>
              <View style={styles.actions}>
                <Action label="Отмена" onPress={closePrompt} />
                <Action
                  label={prompt.mode === 'create' ? 'Создать' : 'Сохранить'}
                  primary
                  disabled={busy || !name.trim()}
                  onPress={() => {
                    const nextName = name.trim();
                    if (!nextName) return;
                    const generation = session.current;
                    if (prompt.mode === 'create') onCreate(nextName, folder => {
                      if (onToggle && session.current === generation) setEditing(folder);
                    });
                    else onRename(prompt.folder.id, nextName);
                    closePrompt();
                  }}
                />
              </View>
            </View>
          ) : (
            <>
              <View style={styles.header}>
                <Text style={styles.title}>Папки</Text>
                <Pressable
                  onPress={() => {
                    setName('');
                    setPrompt({ mode: 'create' });
                  }}
                  style={({ pressed }) => [styles.createButton, pressed && styles.pressed]}
                  accessibilityRole="button"
                  accessibilityLabel="Создать папку"
                >
                  <Text style={styles.createText}>Создать</Text>
                </Pressable>
              </View>
              <ScrollView contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled">
                {folders.map((folder) => (
                  <View key={folder.id}>
                    <View style={styles.row}>
                      <Pressable style={styles.folder} onPress={() => setEditing(folder)} disabled={!onToggle || busy}
                        accessibilityRole="button" accessibilityLabel={`Чаты папки ${folder.name}`}>
                        <MaterialCommunityIcons name="folder-outline" color={chatTokens.accentText} size={24} />
                        <View style={{ flex: 1 }}>
                          <Text style={styles.folderName} numberOfLines={1}>{folder.name}</Text>
                          <Text style={styles.count}>Чатов: {membership[folder.id]?.length ?? folder.conversation_count ?? 0}</Text>
                        </View>
                      </Pressable>
                      <Pressable style={styles.rowAction} accessibilityRole="button" accessibilityLabel={`Действия папки ${folder.name}`}
                        accessibilityState={{ expanded: menu === folder.id }} onPress={() => setMenu(menu === folder.id ? '' : folder.id)}>
                        <MaterialCommunityIcons name="dots-vertical" size={24} color={chatTokens.textSecondary} />
                      </Pressable>
                    </View>
                    {menu === folder.id ? <View style={styles.actions}>
                    <Pressable
                      onPress={() => {
                        setMenu('');
                        setName(folder.name);
                        setPrompt({ mode: 'rename', folder });
                      }}
                      style={styles.rowAction}
                      accessibilityRole="button"
                      accessibilityLabel={`Переименовать папку ${folder.name}`}
                    >
                      <Text style={styles.rowActionText}>Переименовать</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => onDelete(folder.id)}
                      style={styles.rowAction}
                      accessibilityRole="button"
                      accessibilityLabel={`Удалить папку ${folder.name}`}
                    >
                      <Text style={[styles.rowActionText, styles.danger]}>Удалить</Text>
                    </Pressable>
                    </View> : null}
                  </View>
                ))}
                {!folders.length ? (
                  <Text style={styles.empty}>Пользовательских папок пока нет</Text>
                ) : null}
              </ScrollView>
            </>
          )}
    </ScreenSheet>
  );
}

function Action({
  label,
  onPress,
  disabled,
  primary,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  const { styles } = useChatStyles(createStyles);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.action,
        primary && styles.actionPrimary,
        disabled && styles.disabled,
        pressed && styles.pressed,
      ]}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
    >
      <Text style={[styles.actionText, primary && styles.actionTextPrimary]}>{label}</Text>
    </Pressable>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  sheet: {
    maxHeight: '84%',
  },
  header: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  title: { flex: 1, color: chatTokens.textPrimary, fontSize: 19, fontWeight: '700' },
  createButton: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 },
  createText: { color: chatTokens.accentText, fontSize: 15, fontWeight: '700' },
  list: { paddingHorizontal: 8, paddingBottom: 24 },
  row: { minHeight: 62, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, gap: 12 },
  folder: { minHeight: 54, flex: 1, flexDirection: 'row', alignItems: 'center', gap: 14 },
  count: { color: chatTokens.textSecondary, fontSize: 13 },
  preview: { flexDirection: 'row', alignItems: 'center', gap: 15, marginTop: 12 },
  hint: { color: chatTokens.textSecondary, fontSize: 14, paddingVertical: 12, textAlign: 'center' },
  activeTab: { flexShrink: 1, color: chatTokens.accentText, fontWeight: '600', paddingVertical: 12, borderBottomWidth: 3, borderColor: chatTokens.accentText },
  folderName: { flex: 1, color: chatTokens.textPrimary, fontSize: 16, fontWeight: '600' },
  rowAction: { minHeight: 44, minWidth: 44, justifyContent: 'center', paddingHorizontal: 8 },
  rowActionText: { color: chatTokens.accentText, fontSize: 14, fontWeight: '700' },
  danger: { color: chatTokens.dangerText },
  empty: { padding: 24, color: chatTokens.textSecondary, textAlign: 'center' },
  prompt: { padding: 18, paddingBottom: 28 },
  input: {
    minHeight: 46,
    marginTop: 12,
    paddingHorizontal: 13,
    borderRadius: 14,
    color: chatTokens.textPrimary,
    backgroundColor: chatTokens.sidebarSearchBg,
  },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 14 },
  action: { minHeight: 44, minWidth: 92, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14, borderRadius: 12 },
  actionPrimary: { backgroundColor: chatTokens.composerActionBg },
  actionText: { color: chatTokens.accentText, fontSize: 15, fontWeight: '700' },
  actionTextPrimary: { color: chatTokens.composerActionText },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.72 },
});
