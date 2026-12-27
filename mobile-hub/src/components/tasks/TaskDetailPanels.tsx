import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useImperativeHandle, useRef, useState, type Ref, type ComponentProps, type ReactNode } from 'react';
import { Pressable, type ScrollView, StyleSheet, Text, View } from 'react-native';
import type { HubTask, TaskReport } from '../../api/taskApi';
import { formatTaskDate, taskFileSize, taskPerson } from '../../tasks/taskFormat';
import { identityColor, type FluentTokens } from '../../theme/workspaceTokens';

type IconName = ComponentProps<typeof MaterialCommunityIcons>['name'];

export { NativeActionSheet as TaskSheet } from '../ui/NativeActionSheet';

export type TaskSectionHandle = { reveal: (scroll: ScrollView | null) => void };

export function TaskSection({ title, icon, hint, progress, tokens, children, testID, sectionRef, error, compact }: {
  sectionRef?: Ref<TaskSectionHandle>;
  error?: string;
  compact?: boolean;
  testID?: string;
  title: string;
  icon: IconName;
  hint?: string;
  progress?: { done: number; total: number };
  tokens: FluentTokens;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const top = useRef(0);
  useImperativeHandle(sectionRef, () => ({
    reveal(scroll) {
      setExpanded(true);
      requestAnimationFrame(() => scroll?.scrollTo({ y: Math.max(0, top.current - 6), animated: true }));
    },
  }), []);
  const detail = error || hint;
  return (
    <View
      onLayout={sectionRef ? event => { top.current = event.nativeEvent.layout.y; } : undefined}
      style={[styles.panel, compact && styles.compact, { backgroundColor: tokens.panelSolid }]}
    >
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={detail ? `${title}. ${detail}` : title}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(value => !value)}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <MaterialCommunityIcons name={icon} color={tokens.accentText} size={22} />
        <View style={[styles.grow, compact && !error && styles.inline]}>
          <Text style={[styles.label, { color: tokens.textPrimary }]}>{title}</Text>
          {error ? <Text accessibilityRole="alert" style={{ color: tokens.error }}>{error}</Text>
            : hint ? <Text numberOfLines={2} style={{ color: tokens.textSecondary }}>{hint}</Text> : null}
          {progress && progress.total > 0 ? (
            <View style={[styles.track, { backgroundColor: tokens.border }]}>
              <View style={[styles.fill, {
                backgroundColor: tokens.success,
                width: `${Math.min(100, progress.done * 100 / progress.total)}%`,
              }]} />
            </View>
          ) : null}
        </View>
        <MaterialCommunityIcons name={expanded ? 'chevron-up' : 'chevron-down'} size={21} color={tokens.iconMuted} />
      </Pressable>
      {expanded ? <View style={styles.expanded}>{children}</View> : null}
    </View>
  );
}

function Person({ name, role, tokens }: { name: string; role: string; tokens: FluentTokens }) {
  const initials = name.split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
  return (
    <View style={styles.row}>
      <View style={[styles.avatar, { backgroundColor: name === 'Не указан' ? tokens.accentSoft : identityColor(name) }]}>
        {name === 'Не указан'
          ? <MaterialCommunityIcons name="account-outline" size={21} color={tokens.iconMuted} />
          : <Text accessible={false} numberOfLines={1} adjustsFontSizeToFit style={[styles.label, { color: '#fff' }]}>{initials}</Text>}
      </View>
      <View style={styles.grow}>
        <Text style={[styles.label, { color: tokens.textPrimary }]}>{name}</Text>
        <Text style={{ color: tokens.textSecondary }}>{role}</Text>
      </View>
    </View>
  );
}

export function TaskPeople({ task, tokens }: { task: HubTask; tokens: FluentTokens }) {
  return (
    <TaskSection title="Участники" icon="account-group-outline" hint={taskPerson(task, 'assignee')} tokens={tokens}>
      <Person role="Постановщик" name={taskPerson(task, 'created_by')} tokens={tokens} />
      {task.assignees?.length ? task.assignees.map(person => (
        <Person key={person.user_id} role="Исполнитель" tokens={tokens}
          name={person.full_name || person.username || String(person.user_id)} />
      )) : <Person role="Исполнитель" name={taskPerson(task, 'assignee')} tokens={tokens} />}
      <Person role="Контролёр" name={taskPerson(task, 'controller')} tokens={tokens} />
    </TaskSection>
  );
}

export function TaskResult({ report, tokens, busy, offline, onOpen }: {
  report?: TaskReport | null;
  tokens: FluentTokens;
  busy: boolean;
  offline: boolean;
  onOpen: (report: TaskReport) => void;
}) {
  const comment = report?.comment?.trim();
  return (
    <View style={[styles.panel, styles.result, { backgroundColor: tokens.panelSolid }]}>
      <Text accessibilityRole="header" style={[styles.label, { color: tokens.textPrimary }]}>Результат работы</Text>
      {report?.uploaded_by_username ? (
        <Person tokens={tokens} name={report.uploaded_by_username} role={report.uploaded_at ? formatTaskDate(report.uploaded_at) : 'Автор отчёта'} />
      ) : null}
      {comment ? <Text selectable style={[styles.comment, { color: tokens.textPrimary }]}>{comment}</Text> : null}
      {report?.file_name && report.id ? (
        <Pressable
          testID="native-task-open-report"
          accessibilityRole="button"
          accessibilityLabel={`Открыть отчёт ${report.file_name}`}
          accessibilityHint={offline ? 'Открытие доступно в сети' : taskFileSize(report.file_size)}
          accessibilityState={{ busy, disabled: offline || busy }}
          disabled={offline || busy}
          onPress={() => onOpen(report)}
          style={({ pressed }) => [styles.row, styles.file, { backgroundColor: tokens.panelInset }, pressed && styles.pressed]}
        >
          <MaterialCommunityIcons name="file-document-outline" color={tokens.accentText} size={24} />
          <View style={styles.grow}>
            <Text style={[styles.label, { color: tokens.textPrimary }]}>{report.file_name}</Text>
            <Text style={{ color: tokens.textSecondary }}>
              {offline ? 'Открытие доступно в сети' : busy ? 'Загрузка…' : `Открыть отчёт · ${taskFileSize(report.file_size)}`}
            </Text>
          </View>
          <MaterialCommunityIcons name="open-in-new" size={19} color={tokens.iconMuted} />
        </Pressable>
      ) : !comment ? (
        <Text style={{ color: tokens.textSecondary }}>{report ? 'Без комментария и файла' : 'Данные отчёта недоступны'}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  compact: { paddingVertical: 1 },
  inline: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', columnGap: 10 },
  panel: { borderRadius: 16, paddingHorizontal: 14, paddingVertical: 5 },
  result: { gap: 9, paddingVertical: 14 },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 48, paddingVertical: 6, gap: 10 },
  grow: { flex: 1, gap: 3 },
  avatar: { width: 38, height: 38, padding: 3, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: 15, fontWeight: '700', lineHeight: 21 },
  comment: { fontSize: 15, lineHeight: 22 },
  file: { paddingHorizontal: 10, borderRadius: 12, paddingVertical: 10 },
  track: { height: 5, borderRadius: 3, marginTop: 4, overflow: 'hidden' },
  fill: { height: '100%' },
  expanded: { paddingBottom: 10, gap: 6 },
  pressed: { opacity: 0.65 },
});
