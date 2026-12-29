import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useMemo } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ChatConversationAttachment } from '../../api/types';
import { useChatStyles, type ChatTokens } from '../../theme/chatTokens';

// Local date keys keep the day boundaries identical to the message list.
export function galleryDate(value?: string | null) {
  const date = new Date(value || '');
  if (!Number.isFinite(date.getTime())) return '';
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function monthLabel(key: string) {
  const [year, month] = key.split('-').map(Number);
  return new Date(year, month - 1, 1).toLocaleDateString('ru-RU', { month: 'long' }) + ' ' + year;
}

export function ChatGalleryCalendar({ items, selected, expanded, onSelect, onToggle }: {
  items: ChatConversationAttachment[];
  selected: string;
  expanded: boolean;
  onSelect: (date: string) => void;
  onToggle: () => void;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const { months, counts } = useMemo(() => {
    const available = new Set<string>();
    const counts = new Map<string, number>();
    for (const item of items) {
      const key = galleryDate(item.created_at);
      if (!key) continue;
      available.add(key.slice(0, 7));
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return { months: [...available].sort().reverse(), counts };
  }, [items]);
  if (!months.length) return null;
  const key = selected.slice(0, 7) || months[0];
  const [year, month, day] = selected.split('-').map(Number);
  const [y, m] = key.split('-').map(Number);
  const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  const length = new Date(y, m, 0).getDate();
  return (
    <View>
      <View style={styles.row}>
        <Pressable onPress={onToggle} accessibilityRole="button" accessibilityState={{ expanded }}
          accessibilityLabel={expanded ? 'Закрыть календарь медиа' : 'Открыть календарь медиа'} style={styles.toggle}>
          <MaterialCommunityIcons name="calendar-month-outline" color={chatTokens.accentText} size={21} />
          <Text style={styles.action}>{day ? new Date(year, month - 1, day).toLocaleDateString('ru-RU', { dateStyle: 'long' })
            : selected ? monthLabel(selected) : 'Календарь'}</Text>
          <MaterialCommunityIcons name={expanded ? 'chevron-up' : 'chevron-down'} color={chatTokens.accentText} size={18} />
        </Pressable>
        {selected ? <Pressable onPress={() => onSelect('')} accessibilityRole="button" accessibilityLabel="Сбросить дату"
          style={styles.button}><Text style={styles.action}>Все даты</Text></Pressable> : null}
      </View>
      {expanded ? (
        <View style={styles.card}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            {months.map(value => (
              <Pressable key={value} onPress={() => onSelect(value)} accessibilityRole="button" accessibilityLabel={monthLabel(value)}
                accessibilityState={{ selected: key === value }} style={[styles.button, key === value && styles.selected]}>
                <Text style={styles.action}>{monthLabel(value)}</Text>
              </Pressable>
            ))}
          </ScrollView>
          <View style={styles.grid}>
            {['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map(label => (
              <Text key={label} style={styles.weekday}>{label}</Text>
            ))}
            {Array.from({ length: offset }, (_, i) => <View key={'pad' + i} style={styles.cell} />)}
            {Array.from({ length }, (_, i) => {
              const date = key + '-' + String(i + 1).padStart(2, '0');
              const count = counts.get(date);
              return count ? (
                <Pressable key={date} style={[styles.cell, selected === date && styles.selected]}
                  accessibilityLabel={new Date(y, m - 1, i + 1).toLocaleDateString('ru-RU', { dateStyle: 'long' }) + ', ' + count}
                  accessibilityRole="button" onPress={() => onSelect(date)}>
                  <Text style={styles.action}>{i + 1}</Text><Text style={styles.count}>{count}</Text>
                </Pressable>
              ) : <View key={date} style={styles.cell}><Text style={styles.inactive}>{i + 1}</Text></View>;
            })}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const createStyles = (tokens: ChatTokens) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' },
  toggle: { flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 6 },
  button: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 16 },
  action: { fontWeight: '600', color: tokens.accentText, fontSize: 15 },
  selected: { backgroundColor: tokens.sidebarRowSoftActive },
  card: { backgroundColor: tokens.sidebarSearchBg, borderRadius: 16, padding: 6, marginBottom: 8 },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  weekday: { width: '14.28%', textAlign: 'center', color: tokens.textSecondary, marginVertical: 8 },
  cell: { minHeight: 44, width: '14.28%', alignItems: 'center', justifyContent: 'center', borderRadius: 12 },
  count: { color: tokens.textSecondary, fontSize: 11 },
  inactive: { color: tokens.textSecondary, opacity: 0.6 },
});
