import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { ChatTaskPreview } from '../../api/types';
import { taskStatusLabel } from '../../tasks/taskActions';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ChatInlineSheet } from './ChatInlineSheet';

export function ChatTaskShareSheet({
  visible,
  recipient,
  busy,
  tasks,
  loading,
  onClose,
  onSearch,
  onShare,
}: {
  visible: boolean;
  recipient: string;
  busy: boolean;
  tasks: ChatTaskPreview[];
  loading?: boolean;
  onClose: () => void;
  onSearch: (query: string) => void;
  onShare: (task: ChatTaskPreview) => Promise<void>;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ChatTaskPreview | null>(null);
  const sending = useRef(false);
  const confirm = async () => {
    if (!selected || busy || sending.current) return;
    sending.current = true;
    try { await onShare(selected); } finally { sending.current = false; }
  };
  const normalized = query.trim().toLowerCase();
  const filtered = useMemo(() => normalized
    ? tasks.filter((task) => `${task.title} ${task.assignee_full_name || ''}`.toLowerCase().includes(normalized))
    : tasks, [normalized, tasks]);

  return (
    <ChatInlineSheet
      visible={visible}
      onClose={() => { if (!sending.current && !busy) onClose(); }}
      dismissAccessibilityLabel="Закрыть выбор задачи"
      sheetStyle={styles.sheet}
    >
          {selected ? (
            <ScrollView keyboardShouldPersistTaps="handled">
              <Text accessibilityRole="header" style={styles.title}>Отправить в чат?</Text>
              <View style={styles.task}>
                <Text style={styles.taskTitle}>{selected.title}</Text>
                <Text style={styles.taskMeta}>Получатель: {recipient || 'Текущий чат'}</Text>
              </View>
              <Pressable accessibilityRole="button" accessibilityLabel="Подтвердить отправку задачи"
                accessibilityState={{ disabled: busy, busy }} disabled={busy} onPress={() => { void confirm(); }}
                style={({ pressed }) => [styles.confirm, (pressed || busy) && styles.pressed]}>
                {busy ? <ActivityIndicator color={chatTokens.composerActionText} /> : <MaterialCommunityIcons name="send" size={19} color={chatTokens.composerActionText} />}
                <Text style={[styles.taskTitle, { color: chatTokens.composerActionText }]}>Отправить</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={busy} onPress={() => setSelected(null)} style={styles.cancel}>
                <Text style={styles.taskTitle}>Вернуться к выбору</Text>
              </Pressable>
            </ScrollView>
          ) : <>
          <Text accessibilityRole="header" style={styles.title}>Отправить задачу</Text>
          <TextInput
            value={query}
            onChangeText={(value) => {
              setQuery(value);
              onSearch(value);
            }}
            placeholder="Поиск задачи"
            placeholderTextColor={chatTokens.textSecondary}
            style={styles.search}
            accessibilityLabel="Поиск задачи для отправки"
          />
          {loading ? <ActivityIndicator color={chatTokens.composerActionBg} /> : null}
          <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
            {filtered.map((task) => (
              <Pressable
                key={task.id}
                onPress={() => { Keyboard.dismiss(); setSelected(task); }}
                style={({ pressed }) => [styles.task, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel={`Выбрать задачу ${task.title}`}
              >
                <Text style={styles.taskTitle}>{task.title}</Text>
                <Text style={styles.taskMeta}>{[task.status && taskStatusLabel(task.status), task.assignee_full_name].filter(Boolean).join(' · ')}</Text>
              </Pressable>
            ))}
            {!loading && !filtered.length ? <Text style={styles.empty}>Задачи не найдены</Text> : null}
          </ScrollView>
          </>}
    </ChatInlineSheet>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  sheet: { maxHeight: '78%', padding: 16, paddingTop: 8 },
  confirm: { minHeight: 48, padding: 10, gap: 8, marginTop: 16, borderRadius: 14, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', backgroundColor: chatTokens.composerActionBg },
  cancel: { minHeight: 48, justifyContent: 'center', alignItems: 'center', marginTop: 6 },
  title: { marginBottom: 12, color: chatTokens.textPrimary, fontSize: 19, fontWeight: '700' },
  search: { minHeight: 46, paddingHorizontal: 13, borderRadius: 15, color: chatTokens.textPrimary, backgroundColor: chatTokens.sidebarSearchBg },
  list: { marginTop: 8 },
  task: { minHeight: 58, justifyContent: 'center', paddingHorizontal: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: chatTokens.sidebarDivider },
  taskTitle: { color: chatTokens.textPrimary, fontSize: 15, fontWeight: '600' },
  taskMeta: { marginTop: 3, color: chatTokens.textSecondary, fontSize: 12 },
  empty: { padding: 20, color: chatTokens.textSecondary, textAlign: 'center' },
  pressed: { backgroundColor: chatTokens.sidebarRowSoftActive },
});
