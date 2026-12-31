import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo, useEffect, useMemo, useState } from 'react';
import { FlatList, KeyboardAvoidingView, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { getHubAbsences, type HubDashboardAbsence } from '../api/hubApi';
import { chatKeyboardAvoidingProps } from '../chat/chatKeyboard';
import { NativeSheetHeader } from '../components/ui/NativeFilterControls';
import { NativeModal } from '../components/ui/NativeModal';
import { NativeSearchRow } from '../components/ui/NativeSearchRow';
import { identityColor, type FluentTokens } from '../theme/workspaceTokens';
import { type as typeScale } from '../theme/typography';
import { absenceInitials, formatAbsenceDay, formatAbsenceRange } from './dashboardFormat';

type Props = {
  tokens: FluentTokens;
  items: HubDashboardAbsence[];
  count: number;
  on?: string;
  offline: boolean;
};

function absenceKind(item: HubDashboardAbsence) {
  return item.kind_label?.trim() || (
    item.kind === 'vacation' ? 'Отпуск' : item.kind === 'sick' ? 'Больничный' :
    item.kind === 'trip' ? 'Командировка' : 'Отсутствие'
  );
}

const AbsenceRow = memo(function AbsenceRow({ item, tokens, detail = false }: {
  item: HubDashboardAbsence;
  tokens: FluentTokens;
  detail?: boolean;
}) {
  const name = item.display_name?.trim() || 'Без имени';
  const date = formatAbsenceDay(item.returns_on || item.ends_on);
  const timing = date && (item.returns_on ? `Выход ${date}` : `По ${date}`);
  const range = detail && item.starts_on && item.ends_on ? formatAbsenceRange(item) : '';
  return (
    <View style={styles.row}>
      <View style={[styles.avatar, { backgroundColor: identityColor(name) }]}>
        <Text accessible={false} maxFontSizeMultiplier={1.3} style={styles.initials}>{absenceInitials(name)}</Text>
      </View>
      <View style={styles.info}>
        <Text numberOfLines={detail ? undefined : 1} style={[styles.name, { color: tokens.textPrimary }]}>{name}</Text>
        {detail && item.department ? <Text style={[typeScale.caption, { color: tokens.textSecondary }]}>{item.department}</Text> : null}
        <View style={styles.meta}>
          <Text style={[styles.reason, { color: tokens.textSecondary }]}>
            {[absenceKind(item), range].filter(Boolean).join(' · ')}
          </Text>
          {timing && (!range || item.returns_on) ? (
            <Text style={[styles.reason, { color: tokens.accentText }]}>{timing}</Text>
          ) : null}
        </View>
      </View>
    </View>
  );
});

function normalize(text: string) {
  return text.toLowerCase().replace(/ё/g, 'е').trim();
}

export function DashboardAbsenceList({ tokens, items, count, on, offline, close }: Props & { close: () => void }) {
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [full, setFull] = useState<HubDashboardAbsence[] | null>(null);
  const [failed, setFailed] = useState(false);
  const truncated = count > items.length;
  useEffect(() => {
    if (!truncated || offline) return;
    const controller = new AbortController();
    setFailed(false);
    void getHubAbsences(on, controller.signal).then(result => {
      if (!controller.signal.aborted) setFull(result);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [truncated, on, offline, attempt]);

  const loading = truncated && !offline && !failed && !full;
  const rows = full ?? items;
  const searching = Boolean(query.trim());
  // Build once per search, and rebuild if the full day replaces the preview.
  const labels = useMemo(() => searching
    ? rows.map(item => normalize([item.display_name, item.department, absenceKind(item)].join(' ')))
    : null, [rows, searching]);
  const filtered = useMemo(() => {
    if (!labels) return rows;
    const words = normalize(query).split(/\s+/);
    return rows.filter((_, index) => words.every(word => labels[index].includes(word)));
  }, [labels, query, rows]);

  return (
    <NativeModal visible animationType="slide" onRequestClose={close}>
      <SafeAreaView style={[styles.container, { backgroundColor: tokens.pageBg }]}>
        <KeyboardAvoidingView style={styles.container} {...chatKeyboardAvoidingProps()}>
          <NativeSheetHeader title="Отсутствуют сегодня" subtitle={`Показано: ${filtered.length} из ${full ? rows.length : count}`}
            tokens={tokens} onClose={close} />
          <View style={styles.search}>
            <NativeSearchRow tokens={tokens} accessibilityLabel="Поиск отсутствующих" placeholder="ФИО, отдел или причина"
              value={query} onChangeText={setQuery} onClear={() => setQuery('')} busy={loading} />
          </View>
          {truncated && (failed || offline) ? (
            <View style={styles.notice}>
              <Text accessibilityRole="alert" style={[typeScale.caption, { color: tokens.textSecondary }]}>
                {offline ? 'Без сети доступна только сохранённая часть списка.' : 'Не удалось загрузить весь список. Поиск по доступным записям.'}
              </Text>
              {!offline ? (
                <Pressable accessibilityRole="button" onPress={() => setAttempt(n => n + 1)} style={styles.retry}>
                  <Text style={{ color: tokens.accentText }}>Повторить</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          <FlatList
            testID="dashboard-absence-list"
            data={filtered}
            keyExtractor={(item, index) => String(item.id ?? index)}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.list}
            renderItem={({ item }) => (
              <View style={[styles.detail, { backgroundColor: tokens.panelSolid }]}>
                <AbsenceRow item={item} tokens={tokens} detail />
              </View>
            )}
            ListEmptyComponent={loading ? null : (
              <Text style={[typeScale.body, { color: tokens.textSecondary }]}>
                {query.trim() ? 'Ничего не найдено' : 'Нет записей об отсутствии'}
              </Text>
            )}
          />
        </KeyboardAvoidingView>
      </SafeAreaView>
    </NativeModal>
  );
}

export function DashboardAbsences({ tokens, items, count, onOpen }: Pick<Props, 'tokens' | 'items' | 'count'> & {
  onOpen: () => void;
}) {
  if (!count && !items.length) {
    return <Text style={[styles.notice, typeScale.caption, { color: tokens.textSecondary }]}>Сегодня все на месте</Text>;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Все отсутствующие"
      accessibilityHint={`Открыть список и поиск. Записей: ${count}`}
      onPress={onOpen}
      style={({ pressed }) => [styles.preview, pressed && { opacity: 0.75 }]}
    >
      {items.slice(0, 3).map((item, index) => (
        <AbsenceRow item={item} tokens={tokens} key={item.id ?? index} />
      ))}
      <View style={[styles.link, { borderTopColor: tokens.borderSoft }]}>
        <MaterialCommunityIcons name="magnify" size={20} color={tokens.accentText} />
        <Text style={[styles.name, styles.info, { color: tokens.accentText }]}>Все отсутствующие</Text>
        <MaterialCommunityIcons name="chevron-right" size={20} color={tokens.accentText} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  preview: { paddingHorizontal: 16 },
  search: { marginHorizontal: 14, marginBottom: 8 },
  list: { paddingHorizontal: 12, paddingBottom: 16, gap: 6 },
  detail: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16 },
  notice: { paddingHorizontal: 16, paddingVertical: 6 },
  retry: { minHeight: 44, justifyContent: 'center' },
  row: { minHeight: 52, paddingVertical: 6, flexDirection: 'row', alignItems: 'center', gap: 10 },
  avatar: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  initials: { fontWeight: '700', fontSize: 12, color: '#fff' },
  info: { flex: 1, minWidth: 0 },
  name: { fontSize: 15, lineHeight: 21, fontWeight: '600' },
  meta: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 8 },
  reason: { fontSize: 13, lineHeight: 18, flexShrink: 1 },
  link: { minHeight: 46, marginTop: 4, flexDirection: 'row', alignItems: 'center', gap: 8, borderTopWidth: StyleSheet.hairlineWidth },
});
