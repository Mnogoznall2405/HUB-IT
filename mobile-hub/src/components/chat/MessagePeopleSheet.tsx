import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { getMessageReads } from '../../api/chatApi';
import { formatApiError } from '../../api/formatError';
import type { ChatMessage, ChatMessageReadReceipt, ChatUserSummary } from '../../api/types';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ChatBottomSheet } from './ChatBottomSheet';
import { ChatMessageExcerpt } from './ChatMessageExcerpt';
import { PresenceAvatar } from './PresenceAvatar';

export type MessagePeopleTarget = { message: ChatMessage; emoji?: string };
type Person = { key: string; name: string; avatar?: string | null; emoji?: string; time?: string };

export function MessagePeopleSheet({ target, users, userId, onClose }: {
  target: MessagePeopleTarget;
  users: Map<number, ChatUserSummary>;
  userId?: number;
  onClose: () => void;
}) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  const { message, emoji } = target;
  const [filter, setFilter] = useState(emoji);
  const [receipts, setReceipts] = useState<ChatMessageReadReceipt[] | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (emoji) return;
    let active = true;
    setError('');
    void getMessageReads(message.id).then((items) => {
      if (active) setReceipts(items);
    }).catch((cause) => {
      if (active) setError(formatApiError(cause, 'Не удалось загрузить прочтения'));
    });
    return () => { active = false; };
  }, [message.id, emoji, attempt]);

  const reactions = message.reactions || [];
  const total = reactions.reduce((sum, item) => sum + item.count, 0);
  const rows = useMemo<Person[]>(() => {
    if (!emoji) return (receipts || []).map(({ user, read_at }) => ({
      key: String(user.id), name: user.full_name || user.username, avatar: user.avatar_url,
      time: new Date(read_at).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
    }));
    return (message.reactions || []).flatMap((reaction) => {
      if (filter && filter !== reaction.emoji) return [];
      return (reaction.user_ids || []).map((id) => {
        const user = users.get(id);
        return {
          key: `${reaction.emoji}:${id}`, emoji: reaction.emoji, avatar: user?.avatar_url,
          name: id === userId ? 'Вы' : user?.full_name || user?.username || `Участник ${id}`,
        };
      });
    });
  }, [message.reactions, emoji, filter, users, userId, receipts]);
  const loading = !emoji && !error && !receipts;
  const unknown = filter ? reactions.find((r) => r.emoji === filter)?.count : total;
  return (
    <ChatBottomSheet visible onClose={onClose} dismissAccessibilityLabel="Закрыть список" sheetStyle={styles.sheet} contentStyle={styles.content}>
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.title}>
          {emoji ? 'Реакции' : receipts ? `Прочитали · ${receipts.length}` : 'Кто прочитал'}
        </Text>
        <Pressable accessibilityLabel="Закрыть" accessibilityRole="button" onPress={onClose} style={styles.close}>
          <MaterialCommunityIcons name="close" size={24} color={chatTokens.textSecondary} />
        </Pressable>
      </View>
      {emoji ? (
        <ScrollView horizontal style={styles.tabs} showsHorizontalScrollIndicator={false} accessibilityRole="tablist">
          {[{ emoji: undefined, count: total }, ...reactions].map((item) => (
            <Pressable key={item.emoji || 'all'} accessibilityRole="tab" accessibilityState={{ selected: filter === item.emoji }}
              onPress={() => setFilter(item.emoji)} style={[styles.tab, filter === item.emoji && styles.active]}>
              <Text style={filter === item.emoji ? styles.accent : styles.meta}>{item.emoji || 'Все'} · {item.count}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : <View style={styles.quote}><ChatMessageExcerpt message={message} own /></View>}
      {loading ? <ActivityIndicator style={styles.notice} accessibilityLabel="Загрузка прочтений" color={chatTokens.accentText} /> : error ? (
        <View style={styles.notice}>
          <Text accessibilityRole="alert" style={styles.meta}>{error}</Text>
          <Pressable accessibilityRole="button" onPress={() => setAttempt((n) => n + 1)} style={styles.tab}>
            <Text style={styles.accent}>Повторить</Text>
          </Pressable>
        </View>
      ) : (
        <FlatList
          style={styles.list}
          data={rows}
          ListEmptyComponent={<Text style={[styles.meta, styles.notice]}>{emoji ? 'Нет данных об авторах реакции' : 'Пока никто не прочитал сообщение.'}</Text>}
          ListFooterComponent={emoji && rows.length && rows.length < (unknown || 0) ? <Text style={[styles.meta, styles.notice]}>Доступны не все имена</Text> : null}
          renderItem={({ item }) => (
            <View style={styles.person}>
              <PresenceAvatar label={item.name} avatarUrl={item.avatar} size={42} />
              <View style={styles.copy}>
                <Text style={styles.name}>{item.name}</Text>
                {item.time ? <Text style={styles.meta}>{item.time}</Text> : null}
              </View>
              {item.emoji ? <Text style={styles.emoji}>{item.emoji}</Text> : <MaterialCommunityIcons name="check-all" size={22} color={chatTokens.accentText} />}
            </View>
          )}
        />
      )}
    </ChatBottomSheet>
  );
}

const createStyles = (t: ChatTokens) => StyleSheet.create({
  sheet: { maxHeight: '85%', paddingBottom: 18 },
  content: { flexShrink: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingLeft: 18, paddingRight: 6 },
  title: { flex: 1, fontSize: 19, fontWeight: '600', color: t.textPrimary },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  tabs: { flexGrow: 0, flexShrink: 0, borderBottomColor: t.borderSoft, borderBottomWidth: StyleSheet.hairlineWidth },
  tab: { minHeight: 46, justifyContent: 'center', paddingHorizontal: 18, borderBottomWidth: 3, borderBottomColor: 'transparent' },
  active: { borderBottomColor: t.accentText },
  accent: { fontSize: 15, color: t.accentText, fontWeight: '600' },
  quote: { marginHorizontal: 16, marginVertical: 8 },
  notice: { padding: 20, textAlign: 'center', alignItems: 'center' },
  list: { flexGrow: 0, flexShrink: 1 },
  person: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 9 },
  copy: { flex: 1, gap: 2 },
  name: { fontSize: 16, color: t.textPrimary, fontWeight: '600' },
  meta: { fontSize: 14, color: t.textSecondary },
  emoji: { fontSize: 24 },
});
