import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { DocflowTaskSummary } from '../../api/docflowApi';
import {
  docflowTaskStatus,
  formatDocflowDate,
  isDocflowTaskOverdue,
} from '../../docflow/nativeDocflowModel';
import type { FluentTokens } from '../../theme/fluentTokens';

export const NativeDocflowTaskCard = memo(function NativeDocflowTaskCard({
  task,
  tokens,
  onPress,
}: {
  task: DocflowTaskSummary;
  tokens: FluentTokens;
  onPress: (taskRef: string) => void;
}) {
  const overdue = isDocflowTaskOverdue(task);
  const status = docflowTaskStatus(task);
  const statusColor = task.completed ? tokens.success : tokens.accentText;
  const dateLabel = task.completed ? 'Завершено' : overdue ? 'Просрочено' : task.due_at ? 'Срок' : 'Создано';
  const date = task.completed
    ? formatDocflowDate(task.completed_at)
    : formatDocflowDate(task.due_at || task.created_at);
  return (
    <Pressable
      testID={`native-docflow-task-${task.ref}`}
      onPress={() => onPress(task.ref)}
      accessibilityRole="button"
      accessibilityLabel={[task.title, status, task.task_type_label, task.author, date && `${dateLabel}: ${date}`].filter(Boolean).join('. ')}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: tokens.panelSolid,
          borderColor: overdue ? tokens.error : tokens.borderSoft,
          opacity: pressed ? 0.74 : 1,
        },
      ]}
    >
      <View style={styles.heading}>
        <Text numberOfLines={3} style={[styles.title, { color: tokens.textPrimary }]}>{task.title}</Text>
        <MaterialCommunityIcons name="chevron-right" size={20} color={tokens.iconMuted} />
      </View>
      <View style={styles.labels}>
        <Text style={[styles.status, { color: statusColor, backgroundColor: tokens.accentSoft }]}>{status}</Text>
        {task.task_type_label ? (
          <Text numberOfLines={2} style={[styles.type, { color: tokens.textSecondary }]}>{task.task_type_label}</Text>
        ) : null}
      </View>
      {task.author || date ? (
        <View style={styles.metadata}>
          {task.author ? (
            <View style={styles.line}>
              <MaterialCommunityIcons name="account-outline" size={16} color={tokens.iconMuted} />
              <Text numberOfLines={2} style={[styles.author, { color: tokens.textSecondary }]}>{task.author}</Text>
            </View>
          ) : null}
          {date ? (
            <View style={styles.line}>
              <MaterialCommunityIcons name={overdue ? 'clock-alert-outline' : 'calendar-blank-outline'} size={16} color={overdue ? tokens.error : tokens.iconMuted} />
              <Text style={[styles.date, { color: overdue ? tokens.error : tokens.textSecondary }]}>{dateLabel}: {date}</Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  card: { borderRadius: 16, borderWidth: 1, padding: 12, marginBottom: 8, gap: 6 },
  heading: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  labels: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 9, rowGap: 4 },
  status: { maxWidth: '100%', paddingHorizontal: 7, paddingVertical: 3, borderRadius: 7, fontSize: 11, fontWeight: '700' },
  type: { maxWidth: '100%', fontSize: 12 },
  title: { flex: 1, minWidth: 0, fontFamily: 'Manrope', fontSize: 16, lineHeight: 22, fontWeight: '800', marginBottom: 2 },
  metadata: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 10, rowGap: 4 },
  line: { maxWidth: '100%', flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  author: { flexShrink: 1, minWidth: 0, fontSize: 12 },
  date: { flexShrink: 1, minWidth: 0, fontSize: 12, fontWeight: '600' },
});
