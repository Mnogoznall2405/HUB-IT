import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo } from 'react';
import { TaskStatusMotion } from './TaskStatusMotion';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { HubTask } from '../../api/taskApi';
import { taskStatusLabel } from '../../tasks/taskActions';
import { formatTaskDate, taskPerson, taskPriorityLabel, taskSubtaskProgress } from '../../tasks/taskFormat';
import { heading, identityColor, type FluentTokens } from '../../theme/workspaceTokens';

export const NativeTaskRow = memo(function NativeTaskRow({ task, tokens, personRole = 'assignee', onPress }: {
  task: HubTask;
  tokens: FluentTokens;
  personRole?: 'assignee' | 'created_by';
  onPress: (task: HubTask) => void;
}) {
  const status = taskStatusLabel(task.status);
  const due = formatTaskDate(task.due_at);
  const overdue = Boolean(task.is_overdue);
  const priority = taskPriorityLabel(task.priority);
  const accent = task.status === 'done' ? tokens.success : task.status === 'in_progress' ? tokens.warning : tokens.accentText;
  const person = taskPerson(task, personRole);
  const initials = person.split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
  const title = String(task.title || '').trim() || 'Задача';
  const personLabel = personRole === 'created_by' ? 'Поставил' : 'Исполнители';
  const hasAttachments = Boolean(task.has_attachments) || Boolean(task.attachments?.length);
  const subtasks = taskSubtaskProgress(task);
  const isSubtask = Boolean(task.parent_task_id);

  return (
    <Pressable
      testID={`native-task-row-${task.id}`}
      onPress={() => onPress(task)}
      accessibilityRole="button"
      accessibilityLabel={[title, status, `${overdue ? 'Просрочено' : 'Срок'}: ${due}`, `${personLabel}: ${person}`, priority,
        isSubtask && 'Подзадача', subtasks.total > 0 && `Подзадачи ${subtasks.done} из ${subtasks.total}`,
        task.has_unread_comments && 'Новые комментарии', hasAttachments && 'Есть файлы'].filter(Boolean).join('. ')}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: tokens.panelSolid, boxShadow: tokens.shadowSoft },
        pressed && { opacity: 0.8 },
      ]}
    >
      <View style={styles.body}>
        <View style={styles.metaRow}>
          <TaskStatusMotion taskId={task.id} status={task.status} color={accent}>
            <Text style={[styles.statusText, { color: accent, backgroundColor: `${accent}14` }]}>{status}</Text>
          </TaskStatusMotion>
          <View style={[styles.signalItem, { marginLeft: 'auto' }]}>
            <MaterialCommunityIcons name={overdue ? 'clock-alert-outline' : 'calendar-blank-outline'} size={16} color={overdue ? tokens.error : tokens.iconMuted} />
            <Text style={[styles.metaText, { color: overdue ? tokens.error : tokens.textSecondary }]}>
              {overdue ? `Просрочено · ${due}` : due}
            </Text>
          </View>
        </View>
        <Text numberOfLines={2} style={[styles.title, { color: tokens.textPrimary }]}>{title}</Text>
        <View style={styles.metaRow}>
          <View style={[styles.avatar, { backgroundColor: person === 'Не указан' ? tokens.accentSoft : identityColor(person) }]}>
            {person === 'Не указан' ? <MaterialCommunityIcons name="account-outline" size={17} color={tokens.iconMuted} />
              : <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.initials, { color: '#fff' }]}>{initials}</Text>}
          </View>
          <Text numberOfLines={2} style={[styles.metaText, { flex: 1, color: tokens.textSecondary }]}>{person}</Text>
          {task.priority === 'urgent' || task.priority === 'high' || task.priority === 'low' ? (
            <View style={styles.signalItem}>
              <MaterialCommunityIcons name="flag-outline" size={16} color={tokens.iconMuted} />
              <Text style={[styles.metaText, { color: tokens.textSecondary }]}>{priority}</Text>
            </View>
          ) : null}
        </View>
        {task.has_unread_comments || hasAttachments || subtasks.total > 0 || isSubtask ? (
          <View style={styles.signalRow}>
            {isSubtask ? (
              <View style={styles.signalItem}>
                <MaterialCommunityIcons name="subdirectory-arrow-right" size={14} color={tokens.iconMuted} />
                <Text style={[styles.signalText, { color: tokens.textSecondary }]}>Подзадача</Text>
              </View>
            ) : null}
            {subtasks.total > 0 ? (
              <View style={styles.signalItem}>
                <MaterialCommunityIcons name="source-branch" size={14} color={tokens.accentText} />
                <Text testID={`native-task-row-subtasks-${task.id}`} style={[styles.signalText, { color: tokens.accentText }]}>
                  Подзадачи {subtasks.done}/{subtasks.total}
                </Text>
              </View>
            ) : null}
            {task.has_unread_comments ? (
              <View style={styles.signalItem}>
                <MaterialCommunityIcons name="message-badge-outline" size={14} color={tokens.accentText} />
                <Text style={[styles.signalText, { color: tokens.accentText }]}>Новые комментарии</Text>
              </View>
            ) : null}
            {hasAttachments ? (
              <View style={styles.signalItem}>
                <MaterialCommunityIcons name="paperclip" size={14} color={tokens.iconMuted} />
                <Text style={[styles.signalText, { color: tokens.textSecondary }]}>Есть файлы</Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: {
    borderRadius: 17,
    marginVertical: 4,
    paddingVertical: 9,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  body: { flex: 1, minWidth: 0, gap: 5 },
  title: { ...heading, fontSize: 17, lineHeight: 23 },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8, rowGap: 4 },
  statusText: { fontSize: 13, fontWeight: '700', paddingVertical: 4, paddingHorizontal: 9, borderRadius: 9, overflow: 'hidden' },
  avatar: { width: 27, height: 27, borderRadius: 14, justifyContent: 'center', alignItems: 'center', padding: 2 },
  initials: { fontSize: 11, fontWeight: '800' },
  metaText: { flexShrink: 1, minWidth: 0, fontSize: 13, fontWeight: '600' },
  signalRow: { rowGap: 5, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 10 },
  signalItem: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '100%' },
  signalText: { fontSize: 12, fontWeight: '700', flexShrink: 1 },
});
