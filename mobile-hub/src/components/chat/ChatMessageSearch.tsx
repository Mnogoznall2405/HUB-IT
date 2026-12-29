import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useState } from 'react';
import { ActivityIndicator, FlatList, Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { ChatMessage } from '../../api/types';
import { threadSearchMatch } from '../../chat/threadSearchMatch';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ChatBottomSheet } from './ChatBottomSheet';
import { PresenceAvatar } from './PresenceAvatar';

function dateLabel(day: Date) {
  return day.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

function SearchCalendar({ initial, onClose, onDay }: { initial?: Date; onClose: () => void; onDay: (day: Date) => void }) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  const [day, setDay] = useState(initial ?? new Date());
  const [month, setMonth] = useState(new Date(day.getFullYear(), day.getMonth(), 1));
  const year = month.getFullYear();
  const m = month.getMonth();
  const offset = (month.getDay() + 6) % 7;
  const count = new Date(year, m + 1, 0).getDate();
  const now = new Date();
  return <ChatBottomSheet visible onClose={onClose} dismissAccessibilityLabel="Закрыть календарь">
    <ScrollView>
      <View style={styles.inputRow}>
        <Pressable style={styles.button} accessibilityRole="button" accessibilityLabel="Предыдущий месяц" onPress={() => setMonth(new Date(year, m - 1, 1))}>
          <MaterialCommunityIcons name="chevron-left" color={chatTokens.accentText} size={24} />
        </Pressable>
        <Text style={[styles.sender, { flex: 1, textAlign: 'center' }]} accessibilityLiveRegion="polite">{month.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })}</Text>
        <Pressable style={styles.button} accessibilityRole="button" accessibilityLabel="Следующий месяц" disabled={new Date(year, m + 1, 1) > now} onPress={() => setMonth(new Date(year, m + 1, 1))}>
          <MaterialCommunityIcons name="chevron-right" color={new Date(year, m + 1, 1) > now ? chatTokens.textSecondary : chatTokens.accentText} size={24} />
        </Pressable>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
        {['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map(label => <View key={label} style={styles.day}><Text style={styles.sender}>{label}</Text></View>)}
        {Array.from({ length: offset + count }, (_, i) => {
          if (i < offset) return <View key={i} style={styles.day} />;
          const value = new Date(year, m, i - offset + 1);
          const selected = value.toDateString() === day.toDateString();
          return <Pressable key={i} style={[styles.day, selected && styles.chosen]} accessibilityRole="button"
            disabled={value > now} accessibilityLabel={dateLabel(value)} accessibilityState={{ selected, disabled: value > now }} onPress={() => setDay(value)}>
            <Text style={[styles.body, selected && { color: '#fff' }, value > now && styles.disabledIcon]}>{value.getDate()}</Text>
          </Pressable>;
        })}
      </View>
      <Pressable style={[styles.chosen, styles.apply]} accessibilityRole="button" onPress={() => onDay(day)}>
        <Text style={{ color: '#fff', fontWeight: '600' }}>Показать за {dateLabel(day)}</Text>
      </Pressable>
    </ScrollView>
  </ChatBottomSheet>;
}

export function ChatSearchNavigation({ index, count, hasMore, totalCount, busy, onList, onJump }: {
  hasMore: boolean; totalCount: number;
  index: number; count: number; busy: boolean; onList: () => void; onJump: (index: number) => void;
}) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  return <View style={[styles.panel, styles.inputRow]}>
    <Pressable accessibilityRole="button" accessibilityLabel="Все результаты" disabled={busy} onPress={onList} style={styles.button}>
      <MaterialCommunityIcons name="format-list-bulleted" size={24} color={chatTokens.accentText} />
    </Pressable>
    <Text style={[styles.body, { flex: 1 }]} accessibilityLiveRegion="polite">
      {index + 1} из {totalCount}{hasMore && totalCount === count ? '+' : ''}
    </Text>
    {[1,-1].map(delta => {
      const target = index + delta;
      const disabled = busy || target < 0 || (target >= count && !hasMore);
      return <Pressable key={delta} accessibilityRole="button" accessibilityLabel={delta > 0 ? 'Раньше' : 'Позже'}
        onPress={() => onJump(target)} disabled={disabled} style={[styles.button, disabled && styles.disabledIcon]}>
        <MaterialCommunityIcons name={delta > 0 ? 'chevron-up' : 'chevron-down'} color={chatTokens.accentText} size={26} />
      </Pressable>;
    })}
  </View>;
}

export function ChatMessageSearch({
  query,
  onChangeQuery,
  onSubmit,
  onClose,
  results,
  onLoadMore,
  loading,
  searched,
  onSelect,
  day, onDay, onClearDay, focused,
}: {
  query: string;
  onChangeQuery: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
  results: ChatMessage[];
  onLoadMore?: () => void;
  loading: boolean;
  searched: boolean;
  onSelect: (message: ChatMessage, index: number) => void;
  day?: Date;
  onDay: (value: Date) => void;
  onClearDay: () => void;
  focused: boolean;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const [calendar, setCalendar] = useState(false);
  const term = query.trim();
  const normalizedQuery = term.toLocaleLowerCase('ru-RU');
  const disabled = (!term && !day) || loading;
  const submit = () => { if (!disabled) { Keyboard.dismiss(); onSubmit(); } };
  return (
    <View style={[styles.panel, !focused && results.length > 0 && styles.expanded]}>
      <View style={styles.inputRow}>
        <TextInput
          value={query}
          onChangeText={onChangeQuery}
          onSubmitEditing={submit}
          placeholder="Поиск в диалоге"
          placeholderTextColor={chatTokens.textSecondary}
          style={styles.input}
          accessibilityLabel="Поиск сообщений в диалоге"
          returnKeyType="search"
          autoCorrect={false}
          autoFocus
        />
        <Pressable
          onPress={submit}
          disabled={disabled}
          style={({ pressed }) => [styles.button, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Найти сообщения"
          accessibilityState={{ disabled }}
        >
          {loading ? <ActivityIndicator size="small" color={chatTokens.composerActionBg} /> : <MaterialCommunityIcons name="magnify" size={22} color={chatTokens.textSecondary} style={disabled ? styles.disabledIcon : undefined} />}
        </Pressable>
        <Pressable style={styles.button} disabled={loading} accessibilityRole="button" accessibilityLabel="Поиск по дате"
          onPress={() => { Keyboard.dismiss(); setCalendar(true); }}>
          <MaterialCommunityIcons name="calendar-month-outline" size={23} color={chatTokens.accentText} />
        </Pressable>
        <Pressable
          onPress={onClose}
          style={({ pressed }) => [styles.button, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Закрыть поиск"
        >
          <MaterialCommunityIcons name="close" size={23} color={chatTokens.textSecondary} />
        </Pressable>
      </View>
      {calendar ? <SearchCalendar initial={day} onClose={() => setCalendar(false)} onDay={value => { setCalendar(false); onDay(value); }} /> : null}
      {day ? <Pressable style={styles.inputRow} accessibilityRole="button" accessibilityLabel="Убрать фильтр по дате" onPress={onClearDay}>
        <Text style={styles.sender}>{dateLabel(day)}</Text>
        <View style={styles.button}><MaterialCommunityIcons name="close-circle" size={20} color={chatTokens.accentText} /></View>
      </Pressable> : null}
      {focused ? null : results.length > 0 ? (
        <FlatList
          style={styles.results}
          keyboardShouldPersistTaps="handled"
          data={results}
          keyExtractor={item => item.id}
          initialNumToRender={20}
          windowSize={5}
          ListFooterComponent={onLoadMore ? (
            <Pressable accessibilityRole="button" disabled={loading} onPress={onLoadMore} style={styles.more}>
              <Text style={styles.date}>Показать более ранние сообщения</Text>
            </Pressable>
          ) : null}
          renderItem={({ item: message, index }) => {
            const stamp = new Date(message.created_at || '');
            const text = threadSearchMatch(message, normalizedQuery)
              || message.body_text || message.attachments?.[0]?.file_name || 'Вложение';
            const pos = term ? text.toLocaleLowerCase('ru-RU').indexOf(normalizedQuery) : -1;
            const end = pos + term.length;
            const sender = message.sender?.full_name || message.sender?.username || 'Участник';
            return <View>
            {Number.isFinite(stamp.getTime()) && (!index || stamp.toDateString() !== new Date(results[index - 1].created_at || '').toDateString())
              ? <Text style={styles.date}>{dateLabel(stamp)}</Text> : null}
            <Pressable
              disabled={loading}
              onPress={() => { Keyboard.dismiss(); onSelect(message, index); }}
              style={({ pressed }) => [styles.result, pressed && styles.resultPressed]}
              accessibilityRole="button"
              accessibilityLabel={`Перейти к сообщению: ${text}`}
            >
              <PresenceAvatar label={sender} avatarUrl={message.sender?.avatar_url} size={42} />
              <View style={{ flex: 1 }}>
                <View style={styles.inputRow}>
                  <Text style={[styles.sender, { flex: 1 }]} numberOfLines={1}>{sender}</Text>
                  {Number.isFinite(stamp.getTime()) ? <Text style={styles.clock}>{stamp.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</Text> : null}
                </View>
                <Text style={styles.body} numberOfLines={3}>{pos < 0 ? text : <>{pos > 36 ? '…' : ''}{text.slice(Math.max(0, pos - 36), pos)}<Text style={styles.mark}>{text.slice(pos, end)}</Text>{text.slice(end)}</>}</Text>
              </View>
            </Pressable>
            </View>;
          }}
        />
      ) : searched && !loading ? (
        <Text style={styles.empty} accessibilityLiveRegion="polite">
          По вашему запросу ничего не найдено
        </Text>
      ) : null}
    </View>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  panel: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: chatTokens.panelBg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: chatTokens.borderSoft,
  },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    color: chatTokens.textPrimary,
    backgroundColor: chatTokens.sidebarSearchBg,
    fontSize: 15,
  },
  button: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
  disabledIcon: { opacity: 0.55 },
  pressed: { transform: [{ scale: 0.96 }], backgroundColor: chatTokens.sidebarRowSoftActive },
  expanded: { maxHeight: '75%', flexShrink: 1 },
  results: { flexGrow: 0, marginTop: 8 },
  more: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  day: { width: '14.28%', minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  chosen: { backgroundColor: chatTokens.composerActionBg, borderRadius: 22 },
  apply: { margin: 12, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  mark: { backgroundColor: '#ffdf85', color: '#132438' },
  date: { color: chatTokens.accentText, marginVertical: 10, marginLeft: 8, fontWeight: '600', fontSize: 14 },
  clock: { fontSize: 12, color: chatTokens.textSecondary },
  result: {
    minHeight: 54,
    flexDirection: 'row',
    gap: 12,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
  },
  resultPressed: { backgroundColor: chatTokens.sidebarRowSoftActive },
  sender: { color: chatTokens.textPrimary, fontSize: 15, fontWeight: '600' },
  body: { marginTop: 2, color: chatTokens.textPrimary, fontSize: 14, lineHeight: 18 },
  empty: {
    paddingHorizontal: 10,
    paddingVertical: 14,
    color: chatTokens.textSecondary,
    fontSize: 14,
    textAlign: 'center',
  },
});
