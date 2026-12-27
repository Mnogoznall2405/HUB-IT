import type { HubTask, TaskListParams } from '../api/taskApi';

export type NativeTaskPageMode = 'list' | 'board' | 'calendar' | 'gantt' | 'deadlines';

export const NATIVE_TASK_PAGE_MODES: Array<{
  value: NativeTaskPageMode;
  label: string;
  icon: 'format-list-bulleted' | 'view-column-outline' | 'calendar-month-outline' | 'chart-gantt' | 'calendar-clock-outline';
}> = [
  { value: 'list', label: 'Список', icon: 'format-list-bulleted' },
  { value: 'deadlines', label: 'Сроки', icon: 'calendar-clock-outline' },
  { value: 'calendar', label: 'Календарь', icon: 'calendar-month-outline' },
  { value: 'gantt', label: 'Гант', icon: 'chart-gantt' },
  { value: 'board', label: 'Доска', icon: 'view-column-outline' },
];

export const NATIVE_TASK_BOARD_COLUMNS = [
  { key: 'new', title: 'Новое', color: '#2563eb' },
  { key: 'in_progress', title: 'В работе', color: '#d97706' },
  { key: 'review', title: 'На проверке', color: '#7c3aed' },
  { key: 'done', title: 'Готово', color: '#059669' },
] as const;

export function normalizeNativeTaskPageMode(value: unknown): NativeTaskPageMode {
  const normalized = String(value || '').trim().toLowerCase();
  return NATIVE_TASK_PAGE_MODES.some((item) => item.value === normalized)
    ? normalized as NativeTaskPageMode
    : 'list';
}

export function buildNativeTaskListParams({
  pageMode,
  viewMode,
  query,
  status,
  focusMode,
  dueState,
  departmentId,
  controllerUserId,
  assigneeUserId,
  hasAttachments,
  unreadCommentsOnly,
  sortByDue,
  limit,
  offset,
}: {
  pageMode: NativeTaskPageMode;
  viewMode: 'assignee' | 'creator' | 'controller' | 'department' | 'all';
  query: string;
  status: string;
  focusMode: string;
  dueState: '' | 'overdue' | 'today' | 'upcoming' | 'none';
  departmentId: string;
  controllerUserId?: number;
  assigneeUserId?: number;
  hasAttachments: boolean;
  unreadCommentsOnly: boolean;
  sortByDue: boolean;
  limit: number;
  offset: number;
}): TaskListParams {
  const deadlineMode = pageMode === 'calendar' || pageMode === 'gantt' || pageMode === 'deadlines';
  return {
    q: query.trim(),
    status,
    focus_mode: focusMode === 'all' ? '' : focusMode as TaskListParams['focus_mode'],
    scope: viewMode === 'all' ? 'all' : viewMode === 'department' ? 'department' : 'my',
    role_scope: viewMode === 'all' || viewMode === 'department' ? 'both' : viewMode,
    due_state: dueState,
    department_id: departmentId,
    controller_user_id: controllerUserId,
    assignee_user_id: viewMode === 'all' ? assigneeUserId : undefined,
    has_attachments: hasAttachments,
    unread_comments_only: unreadCommentsOnly,
    sort_by: pageMode === 'board' ? 'status' : deadlineMode || sortByDue ? 'due_at' : 'updated_at',
    sort_dir: pageMode === 'board' || deadlineMode || sortByDue ? 'asc' : 'desc',
    limit,
    offset,
  };
}

export type NativeTaskBoardSection = {
  key: string;
  title: string;
  color: string;
  data: HubTask[];
};

export function buildNativeTaskBoardSections(tasks: HubTask[]): NativeTaskBoardSection[] {
  const grouped = new Map<string, HubTask[]>(NATIVE_TASK_BOARD_COLUMNS.map((column) => [column.key, []]));
  tasks.forEach((task) => {
    const status = String(task.status || '').trim().toLowerCase();
    (grouped.get(status) || grouped.get('new'))?.push(task);
  });
  return NATIVE_TASK_BOARD_COLUMNS.map((column) => ({
    ...column,
    data: grouped.get(column.key) || [],
  }));
}

export type NativeTaskListSections = {
  active: { items: HubTask[] };
  completed: { items: HubTask[] };
};

function parseDate(value: unknown): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function startOfDay(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate());
}

function endOfDay(value: Date): Date {
  const result = startOfDay(value);
  result.setHours(23, 59, 59, 999);
  return result;
}

// Parse each timestamp once per sort, outside the O(n log n) comparator.
function taskSortKey(task: HubTask) {
  return {
    task,
    due: parseDate(task.due_at)?.getTime() ?? Infinity,
    updated: parseDate(task.updated_at || task.created_at)?.getTime() ?? 0,
  };
}

type TaskSortKey = ReturnType<typeof taskSortKey>;

function compareDue(left: TaskSortKey, right: TaskSortKey): number {
  return left.due === right.due ? right.updated - left.updated : left.due - right.due;
}

function mobileTaskFeedRank(task: HubTask, status: string, due: number, todayStart: number, todayEnd: number) {
  if (task.is_overdue || due < todayStart) return 0;
  if (due <= todayEnd) return 1;
  if (task.has_unread_comments) return 2;
  if (status === 'review') return 3;
  if (status === 'in_progress') return 4;
  return 5;
}

export function buildNativeTaskListSections(
  tasks: HubTask[],
  now = new Date(),
  sortByDue = false,
): NativeTaskListSections {
  const todayStart = startOfDay(now).getTime();
  const todayEnd = endOfDay(now).getTime();
  const active: Array<TaskSortKey & { rank: number }> = [];
  const completed: TaskSortKey[] = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const status = String(task.status || '').trim().toLowerCase();
    const key = taskSortKey(task);
    if (status === 'done') {
      completed.push(key);
    } else {
      const rank = sortByDue ? 0 : mobileTaskFeedRank(task, status, key.due, todayStart, todayEnd);
      active.push({ ...key, rank });
    }
  }
  active.sort((a, b) => a.rank - b.rank || compareDue(a, b));
  completed.sort(compareDue);
  return {
    active: { items: active.map(item => item.task) },
    completed: { items: completed.map(item => item.task) },
  };
}

function addDays(value: Date, days: number): Date {
  const result = startOfDay(value);
  result.setDate(result.getDate() + days);
  return result;
}

function startOfWeek(value: Date): Date {
  const result = startOfDay(value);
  const day = result.getDay() || 7;
  result.setDate(result.getDate() - day + 1);
  return result;
}

function endOfWeek(value: Date): Date {
  return endOfDay(addDays(startOfWeek(value), 6));
}

export function nativeTaskDateKey(value: unknown): string {
  const date = parseDate(value);
  if (!date) return '';
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function sortTasksByDue(items: HubTask[]): HubTask[] {
  return items.length < 2 ? items : items.map(taskSortKey).sort(compareDue).map(item => item.task);
}

export type NativeTaskCalendarDay = {
  date: Date;
  dateKey: string;
  inMonth: boolean;
  isToday: boolean;
  items: HubTask[];
};

export type NativeTaskCalendarPayload = {
  days: NativeTaskCalendarDay[];
  monthStart: Date;
  monthEnd: Date;
  noDueItems: HubTask[];
};

export function buildNativeTaskCalendar(
  tasks: HubTask[],
  month: Date,
  now = new Date(),
): NativeTaskCalendarPayload {
  const sourceMonth = parseDate(month) || now;
  const monthStart = new Date(sourceMonth.getFullYear(), sourceMonth.getMonth(), 1);
  const monthEnd = endOfDay(new Date(sourceMonth.getFullYear(), sourceMonth.getMonth() + 1, 0));
  const gridStart = startOfWeek(monthStart);
  const byDate = new Map<string, NativeTaskCalendarDay>();
  const todayKey = nativeTaskDateKey(now);
  const days = Array.from({ length: 42 }, (_, index) => {
    const date = addDays(gridStart, index);
    const dateKey = nativeTaskDateKey(date);
    const day: NativeTaskCalendarDay = {
      date,
      dateKey,
      inMonth: date.getMonth() === monthStart.getMonth(),
      isToday: dateKey === todayKey,
      items: [],
    };
    byDate.set(dateKey, day);
    return day;
  });
  const noDueItems: HubTask[] = [];
  tasks.forEach((task) => {
    const dueAt = parseDate(task.due_at);
    if (!dueAt) {
      if (String(task.status || '').toLowerCase() !== 'done') noDueItems.push(task);
      return;
    }
    byDate.get(nativeTaskDateKey(dueAt))?.items.push(task);
  });
  days.forEach((day) => { day.items = sortTasksByDue(day.items); });
  return { days, monthStart, monthEnd, noDueItems: sortTasksByDue(noDueItems) };
}

export type NativeTaskDeadlineBucket = {
  key: string;
  label: string;
  color: string;
  items: HubTask[];
  createDueAt: Date | '' | null;
};

const NATIVE_TASK_DEADLINE_BUCKETS = [
  { key: 'overdue', label: 'Просрочены', color: '#ef4444' },
  { key: 'today', label: 'На сегодня', color: '#84cc16' },
  { key: 'this_week', label: 'На этой неделе', color: '#06b6d4' },
  { key: 'next_week', label: 'На следующей неделе', color: '#22d3ee' },
  { key: 'no_due', label: 'Без срока', color: '#94a3b8' },
  { key: 'later', label: 'Больше двух недель', color: '#3b82f6' },
  { key: 'done', label: 'Завершены', color: '#64748b' },
] as const;

function dateAtHour(value: Date, hour = 18): Date {
  const result = startOfDay(value);
  result.setHours(hour, 0, 0, 0);
  return result;
}

export function buildNativeTaskDeadlines(tasks: HubTask[], now = new Date()): NativeTaskDeadlineBucket[] {
  const todayStart = startOfDay(now);
  const todayEnd = endOfDay(now);
  const thisWeekEnd = endOfWeek(now);
  const nextWeekEnd = endOfWeek(addDays(thisWeekEnd, 1));
  const createDueByKey: Record<string, Date | '' | null> = {
    overdue: null,
    today: dateAtHour(todayStart),
    this_week: dateAtHour(thisWeekEnd),
    next_week: dateAtHour(nextWeekEnd),
    no_due: '',
    later: dateAtHour(addDays(nextWeekEnd, 1)),
    done: null,
  };
  const grouped = new Map<string, HubTask[]>(NATIVE_TASK_DEADLINE_BUCKETS.map((bucket) => [bucket.key, []]));
  (Array.isArray(tasks) ? tasks : []).forEach((task) => {
    const dueAt = parseDate(task?.due_at);
    const status = String(task?.status || '').trim().toLowerCase();
    let bucketKey = 'no_due';
    if (status === 'done') bucketKey = 'done';
    else if (!dueAt) bucketKey = 'no_due';
    else if (dueAt < todayStart) bucketKey = 'overdue';
    else if (dueAt <= todayEnd) bucketKey = 'today';
    else if (dueAt <= thisWeekEnd) bucketKey = 'this_week';
    else if (dueAt <= nextWeekEnd) bucketKey = 'next_week';
    else bucketKey = 'later';
    grouped.get(bucketKey)?.push(task);
  });
  return NATIVE_TASK_DEADLINE_BUCKETS.map((bucket) => ({
    key: bucket.key,
    label: bucket.label,
    color: bucket.color,
    createDueAt: createDueByKey[bucket.key] ?? null,
    items: sortTasksByDue(grouped.get(bucket.key) || []),
  }));
}

export type NativeTaskGanttRow = {
  task: HubTask;
  start: Date;
  end: Date;
  startKey: string;
  endKey: string;
  leftPercent: number;
  widthPercent: number;
};

export type NativeTaskGanttPayload = {
  rows: NativeTaskGanttRow[];
  rangeStart: Date;
  rangeEnd: Date;
  noDueItems: HubTask[];
};

export function buildNativeTaskGantt(tasks: HubTask[], now = new Date()): NativeTaskGanttPayload {
  const noDueItems: HubTask[] = [];
  const sourceRows: Array<{ task: HubTask; start: Date; end: Date }> = [];
  tasks.forEach((task) => {
    const dueAt = parseDate(task.due_at);
    if (!dueAt) {
      if (String(task.status || '').toLowerCase() !== 'done') noDueItems.push(task);
      return;
    }
    const proposedStart = parseDate(task.protocol_date) || parseDate(task.created_at) || dueAt;
    sourceRows.push({ task, start: proposedStart > dueAt ? dueAt : proposedStart, end: dueAt });
  });
  const rangeStart = sourceRows.length
    ? startOfWeek(new Date(Math.min(...sourceRows.map((row) => row.start.getTime()))))
    : startOfWeek(now);
  const latestEnd = sourceRows.length
    ? new Date(Math.max(...sourceRows.map((row) => row.end.getTime())))
    : addDays(rangeStart, 35);
  const rangeEnd = endOfDay(addDays(endOfWeek(latestEnd), 7));
  const totalMs = Math.max(1, rangeEnd.getTime() - rangeStart.getTime());
  const rows = sourceRows
    .sort((left, right) => left.end.getTime() - right.end.getTime())
    .map((row) => {
      const clampedStart = Math.max(row.start.getTime(), rangeStart.getTime());
      const clampedEnd = Math.min(row.end.getTime(), rangeEnd.getTime());
      const leftPercent = Math.max(0, Math.min(100, ((clampedStart - rangeStart.getTime()) / totalMs) * 100));
      const rawWidth = ((clampedEnd - clampedStart) / totalMs) * 100;
      return {
        ...row,
        startKey: nativeTaskDateKey(row.start),
        endKey: nativeTaskDateKey(row.end),
        leftPercent,
        widthPercent: Math.max(3, Math.min(100 - leftPercent, rawWidth || 3)),
      };
    });
  return { rows, rangeStart, rangeEnd, noDueItems: sortTasksByDue(noDueItems) };
}
