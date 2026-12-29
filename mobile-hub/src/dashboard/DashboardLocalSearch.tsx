import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useAuth } from '../auth/AuthContext';
import { getSessionGeneration } from '../auth/tokenStore';
import { NATIVE_CHAT_ENABLED } from '../chat/nativeChatFeature';
import { NATIVE_DATABASE_ENABLED } from '../database/nativeDatabaseFeature';
import { isAdminUser } from '../navigation/mobileNavItems';
import { AccountSubpage } from '../screens/account/AccountChrome';
import { NATIVE_TASKS_ENABLED } from '../tasks/nativeTasksFeature';
import type { FluentTokens } from '../theme/fluentTokens';
import {
  localSearchSources,
  type LocalHit,
  type LocalIndex,
  type LocalMatches,
  type LocalSource,
} from './localSearchSources';

type OnNavigate = (open: () => void) => void;

export function DashboardLocalSearch({ tokens, compact = false }: { tokens: FluentTokens; compact?: boolean }) {
  const { user, hasPermission } = useAuth();
  const userId = Number(user?.id || 0);
  const people = hasPermission('address_book.read');
  const equipment = NATIVE_DATABASE_ENABLED && hasPermission('database.read');
  const tasks = NATIVE_TASKS_ENABLED && hasPermission('tasks.read');
  const allTasks = tasks && (isAdminUser(user) || hasPermission('tasks.manage_all'));
  const chat = NATIVE_CHAT_ENABLED && hasPermission('chat.read');
  const generation = getSessionGeneration();
  const scope = JSON.stringify([userId, generation, people, equipment, tasks, allTasks, chat]);
  const sources = useMemo(
    () => localSearchSources(userId, { people, equipment, tasks, allTasks, chat }),
    [userId, people, equipment, tasks, allTasks, chat],
  );
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  if (!Number.isInteger(userId) || userId <= 0 || !sources.length) return null;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Поиск на устройстве"
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          compact ? styles.compactLauncher : styles.launcher,
          !compact && { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft },
          pressed && styles.pressed,
        ]}
      >
        <MaterialCommunityIcons name="magnify" size={compact ? 24 : 21} color={compact ? tokens.textPrimary : tokens.accentText} />
        {!compact ? <Text style={[styles.launcherText, { color: tokens.textPrimary }]}>Поиск на устройстве</Text> : null}
      </Pressable>
      {open ? (
        <LocalSearchPanel
          key={`${userId}:${generation}`}
          tokens={tokens}
          sources={sources}
          scope={scope}
          generation={generation}
          onClose={close}
        />
      ) : null}
    </>
  );
}

function LocalSearchPanel({
  tokens,
  sources,
  scope,
  generation,
  onClose,
}: {
  tokens: FluentTokens;
  sources: LocalSource[];
  scope: string;
  generation: number;
  onClose: () => void;
}) {
  const [input, setInput] = useState('');
  const [started, setStarted] = useState(false);
  const term = input.trim();
  const activeTerm = term.length >= 2 ? term : '';
  const scroll = useRef<ScrollView>(null);
  const navigating = useRef(false);
  useEffect(() => {
    scroll.current?.scrollTo?.({ y: 0, animated: false });
  }, [activeTerm]);
  const navigate = useCallback((open: () => void) => {
    if (navigating.current || generation !== getSessionGeneration()) return;
    navigating.current = true;
    onClose();
    open();
  }, [generation, onClose]);
  return (
    <AccountSubpage visible title="Поиск" scroll={false} tokens={tokens} onClose={onClose}>
      <View style={styles.panelBody}>
        <View style={[styles.inputRow, { backgroundColor: tokens.actionBg, borderColor: tokens.borderSoft }]}>
          <MaterialCommunityIcons name="magnify" size={21} color={tokens.iconMuted} />
          <TextInput
            accessibilityLabel="Поиск по сохранённым данным"
            autoFocus
            autoCorrect={false}
            placeholder="Найти"
            placeholderTextColor={tokens.textSecondary}
            value={input}
            onChangeText={(value) => {
              setInput(value);
              if (value.trim().length >= 2) setStarted(true);
            }}
            style={[styles.input, { color: tokens.textPrimary }]}
          />
          {input ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Очистить поиск"
              onPress={() => setInput('')}
              style={({ pressed }) => [styles.clearButton, pressed && styles.pressed]}
            >
              <MaterialCommunityIcons name="close" size={20} color={tokens.iconMuted} />
            </Pressable>
          ) : null}
        </View>
        <Text style={[styles.localNote, { color: tokens.textSecondary }]}>Поиск по сохранённым данным</Text>
        <ScrollView
          ref={scroll}
          style={styles.resultsScroll}
          contentContainerStyle={styles.resultsContent}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          {!started || !activeTerm ? (
            <View style={[styles.prompt, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
              <Text style={[styles.promptTitle, { color: tokens.textPrimary }]}>Введите хотя бы два символа.</Text>
              <View style={styles.promptCategories}>
                {sources.map((source) => (
                  <View key={source.key} style={styles.promptCategory}>
                    <MaterialCommunityIcons name={source.icon} size={18} color={tokens.iconMuted} />
                    <Text style={[styles.promptText, { color: tokens.textSecondary }]}>{source.label}</Text>
                  </View>
                ))}
              </View>
            </View>
          ) : null}
          {started ? (
            <SearchGroups
              key={scope}
              tokens={tokens}
              sources={sources}
              term={activeTerm}
              generation={generation}
              onNavigate={navigate}
            />
          ) : null}
        </ScrollView>
      </View>
    </AccountSubpage>
  );
}

type EmptyReporter = React.Dispatch<React.SetStateAction<Record<string, string>>>;

function SearchGroups({
  tokens,
  sources,
  term,
  generation,
  onNavigate,
}: {
  tokens: FluentTokens;
  sources: LocalSource[];
  term: string;
  generation: number;
  onNavigate: OnNavigate;
}) {
  const [empty, setEmpty] = useState<Record<string, string>>({});
  const allEmpty = Boolean(term) && sources.every((source) => empty[source.key] === term);
  return (
    <View style={styles.groups}>
      {allEmpty ? (
        <View style={[styles.prompt, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
          <Text accessibilityLiveRegion="polite" style={[styles.promptTitle, { color: tokens.textPrimary }]}>Совпадений нет</Text>
          <Text style={[styles.statusText, { color: tokens.textSecondary }]}>Попробуйте другую фамилию, название или номер.</Text>
        </View>
      ) : null}
      {sources.map((source) => (
        <SearchGroup
          key={source.key}
          tokens={tokens}
          source={source}
          term={term}
          generation={generation}
          onNavigate={onNavigate}
          onEmpty={setEmpty}
        />
      ))}
    </View>
  );
}

function SearchGroup({
  tokens,
  source,
  term,
  generation,
  onNavigate,
  onEmpty,
}: {
  tokens: FluentTokens;
  source: LocalSource;
  term: string;
  generation: number;
  onNavigate: OnNavigate;
  onEmpty: EmptyReporter;
}) {
  const [index, setIndex] = useState<LocalIndex | null | undefined>(undefined);
  const [readFailed, setReadFailed] = useState(false);
  const [attempt, retry] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    let active = true;
    const current = () => active && generation === getSessionGeneration();
    setIndex(undefined);
    setReadFailed(false);
    void source.load(current).then(
      (value) => { if (current()) setIndex(value); },
      () => {
        if (!current()) return;
        setReadFailed(true);
        setIndex(null);
      },
    );
    return () => { active = false; };
  }, [source, generation, attempt]);

  if (!term) return null;
  if (index === undefined) {
    return (
      <GroupShell tokens={tokens} source={source}>
        <View style={styles.statusRow}>
          <ActivityIndicator size="small" color={tokens.accentText} />
          <Text style={[styles.statusText, { color: tokens.textSecondary }]}>Проверяем сохранённые данные…</Text>
        </View>
      </GroupShell>
    );
  }
  if (index === null) {
    return (
      <GroupShell tokens={tokens} source={source}>
        <Text style={[styles.statusText, { color: tokens.textSecondary }]}>
          {readFailed ? 'Не удалось прочитать сохранённые данные.' : 'Нет сохранённых данных в этом разделе.'}
        </Text>
        <RetryButton tokens={tokens} label={`Повторить загрузку: ${source.label}`} onPress={retry} />
      </GroupShell>
    );
  }
  return (
    <SearchResults
      key={term}
      tokens={tokens}
      source={source}
      index={index}
      term={term}
      generation={generation}
      onNavigate={onNavigate}
      onEmpty={onEmpty}
      retry={retry}
    />
  );
}

function SearchResults({
  tokens,
  source,
  index,
  term,
  generation,
  onNavigate,
  onEmpty,
  retry,
}: {
  tokens: FluentTokens;
  source: LocalSource;
  index: LocalIndex;
  term: string;
  generation: number;
  onNavigate: OnNavigate;
  onEmpty: EmptyReporter;
  retry: () => void;
}) {
  const [result, setResult] = useState<LocalMatches | null>(null);
  const [failed, setFailed] = useState(false);
  const [visibleCount, setVisibleCount] = useState(3);
  const [expandedId, setExpandedId] = useState('');
  const toggle = useCallback((id: string) => {
    setExpandedId(current => current === id ? '' : id);
  }, []);
  useEffect(() => {
    let active = true;
    const current = () => active && generation === getSessionGeneration();
    setResult(null);
    setFailed(false);
    void index.find(term, current).then(
      (value) => { if (current()) setResult(value); },
      () => { if (current()) setFailed(true); },
    );
    return () => { active = false; };
  }, [index, term, generation]);

  useEffect(() => {
    if (!result || result.count || index.partial) return;
    onEmpty((old) => ({ ...old, [source.key]: term }));
    return () => onEmpty((old) => {
      if (old[source.key] !== term) return old;
      const next = { ...old };
      delete next[source.key];
      return next;
    });
  }, [index.partial, onEmpty, result, source.key, term]);

  const count = result?.count ?? 0;
  if (result && count === 0 && !index.partial) return null;
  return (
    <GroupShell tokens={tokens} source={source} count={result ? count : undefined} partial={Boolean(result && index.partial)}>
      {!result && !failed ? (
        <View style={styles.statusRow}>
          <ActivityIndicator size="small" color={tokens.accentText} />
          <Text style={[styles.statusText, { color: tokens.textSecondary }]}>Ищем в разделе…</Text>
        </View>
      ) : null}
      {failed ? (
        <>
          <Text style={[styles.statusText, { color: tokens.textSecondary }]}>Не удалось выполнить локальный поиск.</Text>
          <RetryButton tokens={tokens} label={`Повторить загрузку: ${source.label}`} onPress={retry} />
        </>
      ) : null}
      {result && count === 0 && index.partial ? (
        <Text style={[styles.statusText, { color: tokens.textSecondary }]}>Ничего не найдено в этом разделе.</Text>
      ) : null}
      {result ? Array.from({ length: Math.min(visibleCount, count) }, (_, row) => {
        const hit = result.at(row);
        return (
          <SearchHitRow
            key={hit.id}
            tokens={tokens}
            hit={hit}
            expanded={expandedId === hit.id}
            generation={generation}
            onNavigate={onNavigate}
            onToggle={toggle}
          />
        );
      }) : null}
      {result && count > visibleCount ? (
        <RetryButton
          tokens={tokens}
          label={`Показать ещё: ${source.label}`}
          onPress={() => setVisibleCount((value) => value + 10)}
          text="Показать ещё"
        />
      ) : null}
    </GroupShell>
  );
}

function GroupShell({
  tokens,
  source,
  count,
  partial,
  children,
}: {
  tokens: FluentTokens;
  source: LocalSource;
  count?: number;
  partial?: boolean;
  children: React.ReactNode;
}) {
  return (
    <View style={[styles.group, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
      <View style={styles.groupHeader}>
        <View style={[styles.groupIconWell, { backgroundColor: tokens.accentSoft }]}>
          <MaterialCommunityIcons name={source.icon} size={18} color={tokens.accentText} />
        </View>
        <Text accessibilityRole="header" accessibilityLiveRegion="polite" style={[styles.groupTitle, { color: tokens.textPrimary }]}>
          {source.label}{count === undefined ? '' : ` · ${count}`}
        </Text>
      </View>
      {partial ? <Text style={[styles.partialText, { color: tokens.textSecondary }]}>Сохранена часть списка</Text> : null}
      <View style={styles.groupBody}>{children}</View>
    </View>
  );
}

const SearchHitRow = memo(function SearchHitRow({
  tokens,
  hit,
  expanded,
  generation,
  onNavigate,
  onToggle,
}: {
  tokens: FluentTokens;
  hit: LocalHit;
  expanded: boolean;
  generation: number;
  onNavigate: OnNavigate;
  onToggle: (id: string) => void;
}) {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const expandable = Boolean(hit.details?.length);
  return (
    <View style={[styles.hitWrap, { borderColor: tokens.borderSoft }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={expandable ? `${expanded ? 'Скрыть' : 'Показать'} контакты: ${hit.title}` : `Открыть: ${hit.title}`}
        accessibilityState={expandable ? { expanded } : undefined}
        accessibilityHint={hit.subtitle || undefined}
        onPress={() => {
          if (!mounted.current || generation !== getSessionGeneration()) return;
          if (expandable) {
            onToggle(hit.id);
            return;
          }
          if (hit.open) onNavigate(hit.open);
        }}
        style={({ pressed }) => [styles.hitRow, pressed && styles.pressed]}
      >
        <View style={styles.hitText}>
          <Text style={[styles.hitTitle, { color: tokens.textPrimary }]}>{hit.title}</Text>
          {hit.subtitle ? <Text style={[styles.hitSubtitle, { color: tokens.textSecondary }]}>{hit.subtitle}</Text> : null}
        </View>
        <MaterialCommunityIcons name={expandable ? (expanded ? 'chevron-up' : 'chevron-down') : 'chevron-right'} size={20} color={tokens.iconMuted} />
      </Pressable>
      {expandable && expanded ? (
        <View style={styles.hitDetails}>
          {(hit.details || []).map((detail) => (
            <Text key={detail} selectable style={[styles.detailText, { color: tokens.textPrimary }]}>{detail}</Text>
          ))}
        </View>
      ) : null}
    </View>
  );
});

function RetryButton({
  tokens,
  label,
  onPress,
  text = 'Повторить',
}: {
  tokens: FluentTokens;
  label: string;
  onPress: () => void;
  text?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [styles.retryButton, { backgroundColor: tokens.actionBg }, pressed && styles.pressed]}
    >
      <Text style={[styles.retryText, { color: tokens.accentText }]}>{text}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  launcher: {
    minHeight: 48,
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  compactLauncher: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  launcherText: { flex: 1, fontSize: 14, lineHeight: 18, fontWeight: '800' },
  panelBody: { flex: 1, gap: 8 },
  inputRow: {
    minHeight: 48,
    borderWidth: 1,
    borderRadius: 14,
    paddingLeft: 12,
    paddingRight: 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  input: { flex: 1, minWidth: 0, minHeight: 46, fontSize: 16, paddingVertical: 8 },
  clearButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  localNote: { fontSize: 12, lineHeight: 16 },
  resultsScroll: { flex: 1 },
  resultsContent: { paddingBottom: 18, gap: 10 },
  prompt: { borderWidth: 1, borderRadius: 16, padding: 12, gap: 10 },
  promptTitle: { fontSize: 14, lineHeight: 18, fontWeight: '800' },
  promptCategories: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  promptCategory: { maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: 5 },
  promptText: { flexShrink: 1, fontSize: 13, lineHeight: 17 },
  groups: { gap: 10 },
  group: { borderWidth: 1, borderRadius: 16, padding: 10, gap: 8 },
  groupHeader: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  groupIconWell: { width: 30, height: 30, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  groupTitle: { flex: 1, fontSize: 15, lineHeight: 20, fontWeight: '800' },
  partialText: { fontSize: 12, lineHeight: 15 },
  groupBody: { gap: 6 },
  statusRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
  statusText: { flexShrink: 1, fontSize: 13, lineHeight: 17 },
  retryButton: { minHeight: 44, maxWidth: '100%', alignSelf: 'flex-start', borderRadius: 12, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  retryText: { flexShrink: 1, fontSize: 13, lineHeight: 17, fontWeight: '800' },
  hitWrap: { borderTopWidth: 1 },
  hitRow: { minHeight: 52, paddingVertical: 6, paddingRight: 2, flexDirection: 'row', alignItems: 'center', gap: 8 },
  hitText: { flex: 1, minWidth: 0, gap: 1 },
  hitTitle: { fontSize: 14, lineHeight: 18, fontWeight: '700' },
  hitSubtitle: { fontSize: 12, lineHeight: 16 },
  hitDetails: { paddingBottom: 8, paddingRight: 24, gap: 4 },
  detailText: { fontSize: 13, lineHeight: 18 },
  pressed: { opacity: 0.76 },
});
