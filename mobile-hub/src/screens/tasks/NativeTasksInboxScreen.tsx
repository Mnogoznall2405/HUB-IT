import { russianDateFormat } from '../../utils/formatTime';
import { NativeModal as Modal } from '../../components/ui/NativeModal';
import { NativeTabPicker } from '../../components/ui/NativeTabPicker';
import { NativeAppliedChip, NativeFilterChip, NativeSheetHeader } from '../../components/ui/NativeFilterControls';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { initialWindowMetrics, SafeAreaInsetsContext } from 'react-native-safe-area-context';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  type ListRenderItemInfo,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { formatApiError } from '../../api/formatError';
import { listDepartments, type DepartmentRecord } from '../../api/departmentsApi';
import {
  getTasksPage,
  searchTaskAssignees,
  searchTaskControllers,
  type HubTask,
  type TaskAssignee,
  type TaskListPage,
} from '../../api/taskApi';
import { useAuth } from '../../auth/AuthContext';
import { chatKeyboardAvoidingProps } from '../../chat/chatKeyboard';
import {
  nativeCollectionSignature,
  readNativeCollectionSnapshot,
  writeNativeCollectionSnapshot,
} from '../../cache/nativeSnapshotCache';
import { NativeTaskRow } from '../../components/tasks/NativeTaskRow';
import { createNativeFormDraftSession } from '../../drafts/nativeFormDrafts';
import { usePreferences } from '../../preferences/PreferencesContext';
import { hubRealtimeSocket } from '../../realtime/hubRealtimeSocket';
import { useFocusedRealtimeRefresh } from '../../realtime/useFocusedRealtimeRefresh';
import { taskStatusLabel } from '../../tasks/taskActions';
import { TASK_STATUS_OPTIONS } from '../../tasks/taskFormat';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import {
  buildNativeTaskBoardSections,
  buildNativeTaskCalendar,
  buildNativeTaskDeadlines,
  buildNativeTaskGantt,
  buildNativeTaskListSections,
  NATIVE_TASK_BOARD_COLUMNS,
  NATIVE_TASK_PAGE_MODES,
  nativeTaskDateKey,
  normalizeNativeTaskPageMode,
  type NativeTaskCalendarDay,
  type NativeTaskDeadlineBucket,
  type NativeTaskGanttRow,
  type NativeTaskPageMode,
} from '../../tasks/nativeTaskViews';
import { useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import {
  AccountLoading,
  AccountScreenScaffold,
  AccountSectionCard,
} from '../account/AccountChrome';

const PAGE_SIZE = 40;
const SEARCH_DEBOUNCE_MS = 300;

type TaskViewMode = 'assignee' | 'creator' | 'controller' | 'department' | 'all';
type TaskDueState = '' | 'overdue' | 'today' | 'upcoming' | 'none';
type DirectoryKind = 'department' | 'controller' | 'assignee';

type TaskFilterState = {
  viewMode: TaskViewMode;
  status: string;
  dueState: TaskDueState;
  hasAttachments: boolean;
  unreadCommentsOnly: boolean;
  departmentId: string;
  controllerUserId?: number;
  assigneeUserId?: number;
};

type DirectoryOption = {
  value: string;
  label: string;
};

type TaskPageMode = NativeTaskPageMode;

type TaskFeedRow =
  | { key: string; kind: 'section'; label: string; count: number }
  | { key: string; kind: 'task'; task: HubTask }
  | { key: string; kind: 'completed-toggle'; count: number };

type TaskBoardRow =
  | { key: string; kind: 'section'; title: string; count: number; color: string }
  | { key: string; kind: 'task'; task: HubTask };

const CALENDAR_WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

const VIEW_OPTIONS: Array<{ value: TaskViewMode; label: string; permission?: 'manage' | 'review' }> = [
  { value: 'assignee', label: 'Исполняю' },
  { value: 'creator', label: 'Созданные' },
  { value: 'department', label: 'Задачи отдела' },
  { value: 'controller', label: 'Контролирую', permission: 'review' },
  { value: 'all', label: 'Все задачи', permission: 'manage' },
];

const DUE_OPTIONS: Array<{ value: TaskDueState; label: string }> = [
  { value: '', label: 'Любой срок' },
  { value: 'overdue', label: 'Просрочено' },
  { value: 'today', label: 'Сегодня' },
  { value: 'upcoming', label: 'Предстоящие' },
  { value: 'none', label: 'Без срока' },
];

function baseFilters(viewMode: TaskViewMode): TaskFilterState {
  return {
    viewMode,
    status: '',
    dueState: '',
    hasAttachments: false,
    unreadCommentsOnly: false,
    departmentId: '',
    controllerUserId: undefined,
    assigneeUserId: undefined,
  };
}

function useDebouncedValue(value: string): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return debounced;
}

function uniqueTasks(items: HubTask[]): HubTask[] {
  const byId = new Map<string, HubTask>();
  items.forEach((item) => {
    const id = String(item.id || '').trim();
    if (id) byId.set(id, item);
  });
  return Array.from(byId.values());
}

function firstParam(value: string | string[] | undefined): string {
  return String(Array.isArray(value) ? value[0] : value || '').trim();
}

function normalizeInboxPageMode(value: unknown): TaskPageMode {
  return normalizeNativeTaskPageMode(value);
}

function personOption(person: TaskAssignee): DirectoryOption {
  return {
    value: String(person.id),
    label: person.full_name || person.username || String(person.id),
  };
}

function taskCountLabel(value: number): string {
  const count = Math.max(0, Number(value) || 0);
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${count} задач`;
  if (mod10 === 1) return `${count} задача`;
  if (mod10 >= 2 && mod10 <= 4) return `${count} задачи`;
  return `${count} задач`;
}

export function NativeTasksInboxScreen() {
  const params = useLocalSearchParams<{
    q?: string | string[];
    status?: string | string[];
    focusMode?: string | string[];
    taskView?: string | string[];
    taskDue?: string | string[];
    taskFiles?: string | string[];
    taskUnread?: string | string[];
    taskAssignee?: string | string[];
    taskController?: string | string[];
    taskDepartment?: string | string[];
    taskSort?: string | string[];
    taskMode?: string | string[];
  }>();
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const navInset = useNativeBottomNavInset();
  const insets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const sheetBottom = Math.max(16, (insets?.bottom || 0) + 6);
  const allowed = hasPermission('tasks.read');
  const canCreate = hasPermission('tasks.create') || hasPermission('tasks.write');
  const listBottom = navInset + (canCreate ? 72 : 8);
  const [boardFocus, setBoardFocus] = useState('');
  const [localDraft, setLocalDraft] = useState<{ owner: number; title: string } | null>(null);
  useFocusEffect(useCallback(() => {
    const id = Number(user?.id);
    if (!allowed || !canCreate || !Number.isInteger(id) || id <= 0) return;
    let active = true;
    const session = createNativeFormDraftSession<{ title?: string; hasChanges?: boolean; uploadRecovery?: unknown }>(id, 'task-create');
    void session.read().then(saved => {
      if (!active) return;
      const hasDraft = saved && (saved.hasChanges || saved.title || saved.uploadRecovery);
      setLocalDraft(hasDraft ? { owner: id, title: String(saved?.title || '').trim() } : null);
    }).catch(() => { if (active) setLocalDraft(null); });
    return () => { active = false; };
  }, [allowed, canCreate, user?.id]));
  const canManageAll = String(user?.role || '').trim().toLowerCase() === 'admin' || hasPermission('tasks.manage_all');
  const canReview = hasPermission('tasks.review');
  const defaultView: TaskViewMode = canManageAll ? 'all' : 'assignee';
  const requestedView = firstParam(params.taskView);
  const initialView: TaskViewMode = requestedView === 'all' && canManageAll
    ? 'all'
    : requestedView === 'controller' && canReview
      ? 'controller'
      : ['assignee', 'creator', 'department'].includes(requestedView)
        ? requestedView as TaskViewMode
        : defaultView;
  const requestedTaskMode = firstParam(params.taskMode);
  const requestedFocus = firstParam(params.focusMode);
  const requestedStatus = firstParam(params.status);
  const requestedDue = firstParam(params.taskDue);
  const requestedController = Number(firstParam(params.taskController));
  const requestedAssignee = Number(firstParam(params.taskAssignee));
  const initialFilters: TaskFilterState = {
    viewMode: initialView,
    status: requestedStatus || (requestedFocus === 'review' ? 'review' : ''),
    dueState: DUE_OPTIONS.some((item) => item.value === requestedDue)
      ? requestedDue as TaskDueState
      : requestedFocus === 'overdue' ? 'overdue' : '',
    hasAttachments: firstParam(params.taskFiles) === '1',
    unreadCommentsOnly: firstParam(params.taskUnread) === '1' || requestedFocus === 'comments',
    departmentId: firstParam(params.taskDepartment),
    controllerUserId: requestedController > 0 ? requestedController : undefined,
    assigneeUserId: requestedAssignee > 0 && initialView === 'all' ? requestedAssignee : undefined,
  };

  const [query, setQuery] = useState(firstParam(params.q));
  const [searchVisible, setSearchVisible] = useState(Boolean(query));
  const [filters, setFilters] = useState<TaskFilterState>(() => initialFilters);
  const [filterDraft, setFilterDraft] = useState<TaskFilterState>(() => initialFilters);
  const [sortByDue, setSortByDue] = useState(firstParam(params.taskSort) === 'asc');
  const [pageMode, setPageMode] = useState<TaskPageMode>(() => normalizeInboxPageMode(requestedTaskMode));
  const [calendarMonth, setCalendarMonth] = useState(() => new Date());
  const [selectedDayKey, setSelectedDayKey] = useState(() => nativeTaskDateKey(new Date()));
  const [completedTasksOpen, setCompletedTasksOpen] = useState(false);
  const [filtersVisible, setFiltersVisible] = useState(false);
  const [moreVisible, setMoreVisible] = useState(false);
  const [expandedDirectory, setExpandedDirectory] = useState<DirectoryKind | null>(null);
  const [directoryQuery, setDirectoryQuery] = useState('');
  const [departments, setDepartments] = useState<DepartmentRecord[]>([]);
  const [controllers, setControllers] = useState<TaskAssignee[]>([]);
  const [assignees, setAssignees] = useState<TaskAssignee[]>([]);
  const [directoriesLoading, setDirectoriesLoading] = useState(false);
  const [directoriesLoaded, setDirectoriesLoaded] = useState(false);
  const [items, setItems] = useState<HubTask[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const requestRef = useRef(0);
  const pagePending = useRef(false);
  const loadedScopeRef = useRef('');
  const debouncedQuery = useDebouncedValue(query);

  const availableViews = VIEW_OPTIONS.filter((option) => (
    (option.permission !== 'manage' || canManageAll)
    && (option.permission !== 'review' || canReview)
  ));

  const loadPage = useCallback(async ({ reset, refresh = false, silent = false }: { reset: boolean; refresh?: boolean; silent?: boolean }) => {
    // FlatList can fire onEndReached twice before React commits loadingMore.
    // Pagination must never supersede a refresh or append during an outage.
    if (!reset && (offlineMode || pagePending.current)) return;
    pagePending.current = true;
    const requestId = ++requestRef.current;
    if (!silent) {
      if (refresh) setRefreshing(true);
      else if (reset) setLoading(true);
      else setLoadingMore(true);
    }
    setError('');
    const deadlineMode = pageMode === 'calendar' || pageMode === 'gantt' || pageMode === 'deadlines';
    const request = {
      q: debouncedQuery.trim(),
      status: filters.status,
      focus_mode: '',
      scope: filters.viewMode === 'all' ? 'all' : filters.viewMode === 'department' ? 'department' : 'my',
      role_scope: filters.viewMode === 'all' || filters.viewMode === 'department' ? 'both' : filters.viewMode,
      due_state: filters.dueState,
      department_id: filters.departmentId,
      controller_user_id: filters.controllerUserId,
      assignee_user_id: filters.viewMode === 'all' ? filters.assigneeUserId : undefined,
      has_attachments: filters.hasAttachments,
      unread_comments_only: filters.unreadCommentsOnly,
      sort_by: pageMode === 'board' ? 'status' : deadlineMode || sortByDue ? 'due_at' : 'updated_at',
      sort_dir: pageMode === 'board' || deadlineMode || sortByDue ? 'asc' : 'desc',
      limit: PAGE_SIZE,
      offset: reset ? 0 : items.length,
    } as const;
    const signature = nativeCollectionSignature(request);
    const userId = Number(user?.id || 0);
    const dataScope = `${userId}:${signature}`;
    let cached = loadedScopeRef.current === dataScope;
    // Reconnect and realtime updates refresh the visible window. A new filter
    // or a deliberate pull-to-refresh starts at the first page.
    const refreshCount = reset && !refresh && cached ? items.length : 0;
    if (reset && !cached) {
      loadedScopeRef.current = '';
      setItems([]);
      setTotal(0);
    }
    if (reset && !cached && userId) {
      const snapshot = await readNativeCollectionSnapshot<{ signature: string; page: TaskListPage }>(
        'tasks-inbox',
        userId,
        signature,
      );
      if (requestId !== requestRef.current) return;
      if (snapshot?.data.signature === signature) {
        cached = true;
        loadedScopeRef.current = dataScope;
        setItems(snapshot.data.page.items);
        setTotal(snapshot.data.page.total);
        setLoading(false);
      }
    }
    if (offlineMode) {
      if (requestId === requestRef.current) {
        pagePending.current = false;
        if (!cached) setError('Нет подключения и сохранённых задач.');
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
      return;
    }
    try {
      let page = await getTasksPage({ ...request, limit: Math.min(500, Math.max(PAGE_SIZE, refreshCount)) });
      while (page.items.length < refreshCount && page.items.length < page.total) {
        if (requestId !== requestRef.current) return;
        const next = await getTasksPage({ ...request, offset: page.items.length, limit: Math.min(500, refreshCount - page.items.length) });
        if (!next.items.length) break;
        page = { ...next, items: [...page.items, ...next.items] };
      }
      if (requestId !== requestRef.current) return;
      const cachedItems = uniqueTasks(reset ? page.items : [...items, ...page.items]);
      loadedScopeRef.current = dataScope;
      setItems(cachedItems);
      setTotal(page.total);
      if (userId) {
        void writeNativeCollectionSnapshot('tasks-inbox', userId, signature, {
          signature,
          page: {
            ...page,
            items: cachedItems,
            offset: 0,
            limit: Math.max(Number(page.limit || 0), cachedItems.length),
          },
        });
      }
    } catch (cause) {
      if (requestId !== requestRef.current) return;
      setError(cached
        ? 'Нет подключения. Показаны сохранённые задачи.'
        : formatApiError(cause, 'Не удалось загрузить задачи. Проверьте подключение и повторите попытку.'));
      if (reset && !cached) setItems([]);
    } finally {
      if (requestId === requestRef.current) {
        pagePending.current = false;
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    }
  }, [debouncedQuery, filters, items, offlineMode, pageMode, sortByDue, user?.id]);

  useEffect(() => {
    if (allowed) void loadPage({ reset: true });
    return () => { requestRef.current += 1; };
  }, [allowed, debouncedQuery, filters, sortByDue, pageMode, offlineMode, user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setPageMode(normalizeInboxPageMode(requestedTaskMode));
  }, [requestedTaskMode]);

  useFocusedRealtimeRefresh({
    enabled: allowed && !offlineMode,
    refresh: () => { void loadPage({ reset: true, silent: true }); },
    subscribe: useCallback((refresh: () => void) => [hubRealtimeSocket.onTaskChanged(refresh)], []),
  });

  // In-flight guard via ref: keeping `directoriesLoading` in deps would
  // retrigger the effect the moment the flag resets and loop requests while
  // filters stay open after a partial failure.
  const directoriesLoadingRef = useRef(false);
  useEffect(() => {
    if (offlineMode || !filtersVisible || directoriesLoaded || directoriesLoadingRef.current) return;
    directoriesLoadingRef.current = true;
    setDirectoriesLoading(true);
    void Promise.allSettled([
      listDepartments(),
      searchTaskControllers('', 100),
      canManageAll ? searchTaskAssignees('', 100) : Promise.resolve([]),
    ]).then((results) => {
      const [departmentsResult, controllersResult, assigneesResult] = results;
      if (departmentsResult.status === 'fulfilled') setDepartments(departmentsResult.value);
      if (controllersResult.status === 'fulfilled') setControllers(controllersResult.value);
      if (assigneesResult.status === 'fulfilled') setAssignees(assigneesResult.value);
      const failed = results.filter((result) => result.status === 'rejected');
      if (failed.length) {
        // Keep directoriesLoaded=false so reopening filters retries the
        // failed requests; data that did load is still usable.
        setError('Не удалось загрузить часть справочников. Закройте фильтры и повторите попытку.');
      } else {
        setDirectoriesLoaded(true);
      }
    }).finally(() => {
      directoriesLoadingRef.current = false;
      setDirectoriesLoading(false);
    });
  }, [canManageAll, directoriesLoaded, filtersVisible, offlineMode]);

  const activeFilterCount = Number(Boolean(filters.status))
    + Number(Boolean(filters.dueState))
    + Number(filters.hasAttachments)
    + Number(filters.unreadCommentsOnly)
    + Number(Boolean(filters.departmentId))
    + Number(Boolean(filters.controllerUserId))
    + Number(Boolean(filters.assigneeUserId));
  const hasSearchOrFilters = Boolean(query.trim()) || activeFilterCount > 0;
  const scopeLabel = availableViews.find((option) => option.value === filters.viewMode)?.label || 'Область';
  const departmentOptions = departments.map((department) => ({
    value: String(department.id),
    label: String(department.name || department.id),
  }));
  const controllerOptions = controllers.map(personOption);
  const assigneeOptions = assignees.map(personOption);
  const departmentLabel = departmentOptions.find((option) => option.value === filters.departmentId)?.label || filters.departmentId;
  const controllerLabel = controllerOptions.find((option) => option.value === String(filters.controllerUserId))?.label || String(filters.controllerUserId || '');
  const assigneeLabel = assigneeOptions.find((option) => option.value === String(filters.assigneeUserId))?.label || String(filters.assigneeUserId || '');
  const taskFeedRows = useMemo<TaskFeedRow[]>(() => {
    if (pageMode !== 'list' || !items.length) return [];
    const taskListSections = buildNativeTaskListSections(items);
    const rows: TaskFeedRow[] = [{
      key: 'section-active',
      kind: 'section',
      label: sortByDue ? 'Ближайшие сроки' : 'Активные задачи',
      count: taskListSections.active.items.length,
    }];
    taskListSections.active.items.forEach((task) => rows.push({
      key: `active-${task.id}`,
      kind: 'task',
      task,
    }));
    rows.push({
      key: 'section-completed',
      kind: 'completed-toggle',
      count: taskListSections.completed.items.length,
    });
    if (completedTasksOpen) {
      taskListSections.completed.items.forEach((task) => rows.push({
        key: `completed-${task.id}`,
        kind: 'task',
        task,
      }));
    }
    return rows;
  }, [completedTasksOpen, items, pageMode, sortByDue]);

  const boardSections = useMemo(() => pageMode === 'board' ? buildNativeTaskBoardSections(items) : [], [items, pageMode]);
  const boardRows = useMemo<TaskBoardRow[]>(() => {
    const rows: TaskBoardRow[] = [];
    boardSections.forEach((section) => {
      if (boardFocus && boardFocus !== section.key) return;
      rows.push({
        key: `board-section-${section.key}`,
        kind: 'section',
        color: section.color,
        title: section.title,
        count: section.data.length,
      });
      section.data.forEach((task) => rows.push({ key: `board-task-${task.id}`, kind: 'task', task }));
    });
    return rows;
  }, [boardSections, boardFocus]);

  const calendar = useMemo(
    () => (pageMode === 'calendar' ? buildNativeTaskCalendar(items, calendarMonth) : null),
    [calendarMonth, items, pageMode],
  );
  const gantt = useMemo(
    () => (pageMode === 'gantt' ? buildNativeTaskGantt(items) : null),
    [items, pageMode],
  );
  const deadlineBuckets = useMemo(
    () => (pageMode === 'deadlines' ? buildNativeTaskDeadlines(items) : []),
    [items, pageMode],
  );
  const calendarWeeks = useMemo<NativeTaskCalendarDay[][]>(() => {
    if (!calendar) return [];
    const weeks: NativeTaskCalendarDay[][] = [];
    for (let index = 0; index < calendar.days.length; index += 7) {
      weeks.push(calendar.days.slice(index, index + 7));
    }
    return weeks;
  }, [calendar]);
  const selectedDayTasks = selectedDayKey === 'no-due'
    ? calendar?.noDueItems || []
    : calendar?.days.find((day) => day.dateKey === selectedDayKey)?.items || [];
  const calendarMonthTitle = calendar && russianDateFormat({ month: 'long', year: 'numeric' }).format(calendarMonth);
  const dayFormat = calendar && russianDateFormat({ day: 'numeric', month: 'long' });
  const calendarAgendaTitle = selectedDayKey === 'no-due'
    ? 'Задачи без срока'
    : dayFormat?.format(new Date(`${selectedDayKey}T12:00:00`));

  const shiftCalendarMonth = (delta: number) => {
    const next = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + delta, 1);
    setCalendarMonth(next);
    setSelectedDayKey(nativeTaskDateKey(next));
  };

  const selectCalendarToday = () => {
    const now = new Date();
    setCalendarMonth(now);
    setSelectedDayKey(nativeTaskDateKey(now));
  };

  const openFilters = () => {
    setFilterDraft(filters);
    setExpandedDirectory(null);
    setDirectoryQuery('');
    setFiltersVisible(true);
  };

  const applyFilters = () => {
    setFilters({
      ...filterDraft,
      assigneeUserId: filterDraft.viewMode === 'all' ? filterDraft.assigneeUserId : undefined,
    });
    setFiltersVisible(false);
    setExpandedDirectory(null);
  };

  const resetAll = () => {
    setQuery('');
    setFilters((current) => baseFilters(current.viewMode));
    setSortByDue(false);
  };

  const openTask = useCallback((task: HubTask) => {
    router.push({
      pathname: '/(shell)/tasks/[taskId]',
      params: { taskId: String(task.id) },
    } as never);
  }, []);

  const renderTaskFeedRow = useCallback(({ item }: ListRenderItemInfo<TaskFeedRow>) => {
    if (item.kind === 'section') {
      return (
        <View testID="native-task-active-section" style={styles.taskSectionHeader}>
          <Text accessibilityRole="header" style={[styles.taskSectionTitle, { color: tokens.textPrimary }]}>{item.label}</Text>
          <Text style={[styles.taskSectionCount, { color: tokens.textSecondary }]}>{item.count}</Text>
        </View>
      );
    }
    if (item.kind === 'completed-toggle') {
      return (
        <Pressable
          testID="native-task-completed-toggle"
          accessibilityRole="button"
          accessibilityLabel={`${completedTasksOpen ? 'Скрыть' : 'Показать'} завершённые задачи. ${item.count}`}
          accessibilityState={{ expanded: completedTasksOpen }}
          onPress={() => setCompletedTasksOpen((value) => !value)}
          style={({ pressed }) => [styles.completedToggle, { backgroundColor: tokens.panelInset }, pressed && styles.pressed]}
        >
          <View style={styles.completedToggleText}>
            <Text style={[styles.taskSectionTitle, { color: tokens.textPrimary }]}>Завершённые</Text>
            <Text style={[styles.taskSectionCount, { color: tokens.textSecondary }]}>{item.count}</Text>
          </View>
          <MaterialCommunityIcons name={completedTasksOpen ? 'chevron-up' : 'chevron-down'} size={22} color={tokens.iconMuted} />
        </Pressable>
      );
    }
    return (
      <NativeTaskRow
        task={item.task}
        tokens={tokens}
        personRole={filters.viewMode === 'assignee' ? 'created_by' : 'assignee'}
        onPress={openTask}
      />
    );
  }, [completedTasksOpen, filters.viewMode, openTask, tokens]);

  const taskPersonRole = filters.viewMode === 'assignee' ? 'created_by' : 'assignee';

  const renderTaskBoardRow = useCallback(({ item }: ListRenderItemInfo<TaskBoardRow>) => {
    if (item.kind === 'section') {
      return (
        <View style={[styles.taskSectionHeader, { borderLeftWidth: 4, borderLeftColor: item.color, paddingLeft: 9 }]}>
          <Text accessibilityRole="header" style={[styles.taskSectionTitle, { color: tokens.textPrimary }]}>{item.title}</Text>
          <Text style={[styles.taskSectionCount, { color: tokens.textSecondary }]}>{`Загружено ${item.count}`}</Text>
        </View>
      );
    }
    return (
      <NativeTaskRow
        task={item.task}
        tokens={tokens}
        personRole={taskPersonRole}
        onPress={openTask}
      />
    );
  }, [openTask, taskPersonRole, tokens]);

  const renderCalendarTask = useCallback(({ item }: ListRenderItemInfo<HubTask>) => (
    <NativeTaskRow
      task={item}
      tokens={tokens}
      personRole={taskPersonRole}
      onPress={openTask}
    />
  ), [openTask, taskPersonRole, tokens]);

  const renderTaskGanttRow = useCallback(({ item }: ListRenderItemInfo<NativeTaskGanttRow>) => {
    const title = String(item.task.title || '').trim() || 'Задача';
    const statusKey = String(item.task.status || '').trim().toLowerCase();
    const color = item.task.is_overdue
      ? tokens.error
      : NATIVE_TASK_BOARD_COLUMNS.find((column) => column.key === statusKey)?.color || tokens.primary;
    return (
      <Pressable
        testID={`native-tasks-gantt-row-${item.task.id}`}
        accessibilityRole="button"
        accessibilityLabel={`${title}. ${taskStatusLabel(item.task.status)}. ${item.startKey} — ${item.endKey}`}
        onPress={() => openTask(item.task)}
        style={({ pressed }) => [styles.ganttRow, { backgroundColor: tokens.panelSolid }, pressed && styles.pressed]}
      >
        <View style={styles.ganttRowMeta}>
          <Text numberOfLines={2} style={[styles.ganttRowTitle, { color: tokens.textPrimary }]}>{title}</Text>
          <Text style={[styles.ganttRowDates, { color: item.task.is_overdue ? tokens.error : tokens.textSecondary }]}>
            {taskStatusLabel(item.task.status)} · {item.startKey} — {item.endKey}
          </Text>
        </View>
        <View style={[styles.ganttTrack, { backgroundColor: tokens.panelInset, borderColor: tokens.borderSoft }]}>
          {[25, 50, 75].map(percent => <View key={percent} style={[styles.tick, { left: `${percent}%`, backgroundColor: tokens.borderStrong }]} />)}
          <View style={[
            styles.ganttBar,
            {
              left: `${item.leftPercent}%`,
              width: `${item.widthPercent}%`,
              backgroundColor: color,
              borderColor: `${color}6b`,
            },
          ]} />
        </View>
      </Pressable>
    );
  }, [openTask, tokens]);

  const renderDeadlineBucket = useCallback(({ item }: ListRenderItemInfo<NativeTaskDeadlineBucket>) => (
    <View testID={`native-tasks-deadline-bucket-${item.key}`} style={[styles.deadlineBucket, { borderColor: tokens.borderSoft }]}>
      <View style={styles.deadlineBucketHeader}>
        <View style={[styles.deadlineBucketDot, { backgroundColor: item.color }]} />
        <Text accessibilityRole="header" style={[styles.deadlineBucketTitle, { color: item.key === 'overdue' ? tokens.error : tokens.textPrimary }]}>{item.label}</Text>
        <Text style={[styles.deadlineBucketCount, { color: tokens.textPrimary, backgroundColor: `${item.color}1f` }]}>{item.items.length}</Text>
      </View>
      {item.items.length ? item.items.map((task) => (
        <NativeTaskRow
          key={String(task.id)}
          task={task}
          tokens={tokens}
          personRole={taskPersonRole}
          onPress={openTask}
        />
      )) : (
        <Text style={[styles.deadlineBucketEmpty, { color: tokens.textSecondary }]}>Нет задач.</Text>
      )}
    </View>
  ), [openTask, taskPersonRole, tokens]);

  const partialTasksFooter = items.length < total ? (
    <View>
      <Text accessibilityLiveRegion="polite" style={[styles.partialNotice, { color: tokens.textSecondary }]}>
        {`Загружено ${items.length} из ${total} задач. Доска/календарь может быть неполным.`}
      </Text>
      <Pressable
        testID="native-tasks-load-more"
        accessibilityRole="button"
        accessibilityLabel="Загрузить ещё задачи"
        accessibilityState={{ disabled: offlineMode || loading || loadingMore || refreshing }}
        disabled={offlineMode || loading || loadingMore || refreshing}
        onPress={() => { void loadPage({ reset: false }); }}
        style={({ pressed }) => [styles.loadMoreButton, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }, pressed && styles.pressed]}
      >
        {loadingMore
          ? <ActivityIndicator size="small" color={tokens.accentText} />
          : <Text style={[styles.toolbarText, { color: tokens.accentText }]}>Загрузить ещё задачи</Text>}
      </Pressable>
      {offlineMode ? (
        <Text style={[styles.partialNotice, { color: tokens.textSecondary }]}>Нет сети — остальные задачи недоступны.</Text>
      ) : null}
    </View>
  ) : null;

  const ganttHeader = gantt ? (
    <View style={styles.ganttHeader}>
      <View style={styles.ganttHeaderMeta}>
        <Text accessibilityRole="header" style={[styles.ganttTitle, { color: tokens.textPrimary }]}>Гант</Text>
        <Text style={[styles.ganttRange, { color: tokens.textSecondary }]}>
          {`${russianDateFormat({ day: 'numeric', month: 'short', year: 'numeric' }).format(gantt.rangeStart)} — ${russianDateFormat({ day: 'numeric', month: 'short', year: 'numeric' }).format(gantt.rangeEnd)}`}
        </Text>
      </View>
      <View style={[styles.ganttNoDueChip, { backgroundColor: tokens.panelInset }]}>
        <Text style={[styles.ganttNoDueText, { color: tokens.textSecondary }]}>{`Без срока: ${gantt.noDueItems.length}`}</Text>
      </View>
    </View>
  ) : null;

  const ganttFooter = gantt ? (
    <View>
      {gantt.noDueItems.length ? (
        <View>
          <View style={styles.taskSectionHeader}>
            <Text accessibilityRole="header" style={[styles.taskSectionTitle, { color: tokens.textPrimary }]}>Без срока</Text>
            <Text style={[styles.taskSectionCount, { color: tokens.textSecondary }]}>{`Загружено ${gantt.noDueItems.length}`}</Text>
          </View>
          {gantt.noDueItems.map((task) => (
            <NativeTaskRow
              key={String(task.id)}
              task={task}
              tokens={tokens}
              personRole={taskPersonRole}
              onPress={openTask}
            />
          ))}
        </View>
      ) : null}
      {partialTasksFooter}
    </View>
  ) : null;

  const calendarHeader = pageMode === 'calendar' ? (
    <View style={[styles.calendarPanel, { backgroundColor: tokens.panelSolid }]}>
      <Text accessibilityRole="header" style={[styles.calendarMonthTitle, { color: tokens.textPrimary }]}>{calendarMonthTitle}</Text>
      <View style={styles.calendarNavRow}>
        <Pressable
          testID="native-task-calendar-prev"
          accessibilityRole="button"
          accessibilityLabel="Предыдущий месяц"
          onPress={() => shiftCalendarMonth(-1)}
          style={({ pressed }) => [styles.calendarNavButton, { borderColor: tokens.borderSoft }, pressed && styles.pressed]}
        >
          <MaterialCommunityIcons name="chevron-left" size={22} color={tokens.iconMuted} />
        </Pressable>
        <Pressable
          testID="native-task-calendar-today"
          accessibilityRole="button"
          accessibilityLabel="Перейти к текущей дате"
          onPress={selectCalendarToday}
          style={({ pressed }) => [styles.calendarNavButton, styles.calendarNavToday, { borderColor: tokens.borderSoft }, pressed && styles.pressed]}
        >
          <Text style={[styles.calendarNavText, { color: tokens.accentText }]}>Сегодня</Text>
        </Pressable>
        <Pressable
          testID="native-task-calendar-next"
          accessibilityRole="button"
          accessibilityLabel="Следующий месяц"
          onPress={() => shiftCalendarMonth(1)}
          style={({ pressed }) => [styles.calendarNavButton, { borderColor: tokens.borderSoft }, pressed && styles.pressed]}
        >
          <MaterialCommunityIcons name="chevron-right" size={22} color={tokens.iconMuted} />
        </Pressable>
      </View>
      <View style={styles.calendarWeekdayRow}>
        {CALENDAR_WEEKDAYS.map((label) => (
          <Text key={label} style={[styles.calendarWeekday, { color: tokens.textTertiary }]}>{label}</Text>
        ))}
      </View>
      {calendarWeeks.map((week) => (
        <View key={week[0]?.dateKey || 'week'} style={styles.calendarWeekRow}>
          {week.map((day) => {
            const selected = selectedDayKey === day.dateKey;
            return (
              <Pressable
                key={day.dateKey}
                testID={`native-task-calendar-day-${day.dateKey}`}
                accessibilityRole="button"
                accessibilityLabel={`${dayFormat?.format(day.date)}${day.isToday ? ', сегодня' : ''}. Задач: ${day.items.length}`}
                accessibilityState={{ selected }}
                onPress={() => setSelectedDayKey(day.dateKey)}
                style={({ pressed }) => [
                  styles.calendarDay,
                  {
                    borderColor: day.isToday ? tokens.accentText : 'transparent',
                    backgroundColor: selected ? tokens.primary : day.items.length ? tokens.accentSoft : 'transparent',
                  },
                  pressed && styles.pressed,
                ]}
              >
                <Text style={[
                  styles.calendarDayText,
                  {
                    color: selected ? tokens.onPrimary : day.isToday ? tokens.accentText : day.inMonth ? tokens.textPrimary : tokens.textTertiary,
                    fontWeight: selected || day.isToday ? '900' : '700',
                  },
                ]}>
                  {day.date.getDate()}
                </Text>
                <Text style={[styles.calendarDayCount, { color: selected ? tokens.onPrimary : day.items.some(task => task.is_overdue) ? tokens.error : tokens.accentText }]}>
                  {day.items.length || ''}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ))}
      <Pressable
        testID="native-task-calendar-no-due"
        accessibilityRole="button"
        accessibilityLabel={`Задачи без срока: ${calendar?.noDueItems.length || 0}`}
        accessibilityState={{ selected: selectedDayKey === 'no-due' }}
        onPress={() => setSelectedDayKey('no-due')}
        style={({ pressed }) => [
          styles.calendarNoDue,
          { borderColor: selectedDayKey === 'no-due' ? tokens.primary : tokens.borderSoft },
          pressed && styles.pressed,
        ]}
      >
        <Text style={[styles.toolbarText, { color: selectedDayKey === 'no-due' ? tokens.primary : tokens.textPrimary }]}>
          {`Без срока (${calendar?.noDueItems.length || 0})`}
        </Text>
      </Pressable>
      <Text accessibilityRole="header" style={[styles.calendarAgendaTitle, { color: tokens.textPrimary }]}>
        {`${calendarAgendaTitle} · ${taskCountLabel(selectedDayTasks.length)}`}
      </Text>
    </View>
  ) : null;

  if (!allowed) {
    return (
      <AccountScreenScaffold title="Задачи" tokens={tokens}>
        <AccountSectionCard
          tokens={tokens}
          title="Нет доступа к задачам"
          description="Обратитесь к администратору, чтобы получить доступ."
        >
          {null}
        </AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  return (
    <AccountScreenScaffold
      title="Задачи"
      tokens={tokens}
      scroll={false}
      contentUnderNav
      rightAction={(
        <View style={styles.headerActions}>
          <Pressable
            testID="native-task-search-toggle"
            accessibilityRole="button"
            accessibilityLabel={searchVisible ? 'Закрыть и очистить поиск' : 'Поиск задач'}
            accessibilityState={{ expanded: searchVisible }}
            onPress={() => {
              if (searchVisible) setQuery('');
              setSearchVisible(!searchVisible);
            }}
            style={({ pressed }) => [styles.headerAction, pressed && styles.pressed]}
          >
            <MaterialCommunityIcons name={searchVisible ? 'close' : 'magnify'} size={23} color={tokens.iconMuted} />
          </Pressable>
          <Pressable
            testID="native-task-list-filters-toggle"
            onPress={openFilters}
            accessibilityRole="button"
            accessibilityLabel={`Фильтры задач. ${scopeLabel}. ${taskCountLabel(total)}. Применено фильтров: ${activeFilterCount}`}
            accessibilityState={{ expanded: filtersVisible, busy: loading }}
            style={({ pressed }) => [styles.headerAction, pressed && styles.pressed]}
          >
            <MaterialCommunityIcons name={activeFilterCount ? 'filter-check' : 'tune-variant'} size={23} color={activeFilterCount ? tokens.accentText : tokens.iconMuted} />
          </Pressable>
          <Pressable
            testID="native-task-list-more"
            onPress={() => setMoreVisible(true)}
            accessibilityRole="button"
            accessibilityLabel="Другие действия с задачами"
            accessibilityState={{ expanded: moreVisible }}
            style={({ pressed }) => [styles.headerAction, pressed && styles.pressed]}
          >
            <MaterialCommunityIcons name="dots-vertical" size={23} color={tokens.iconMuted} />
          </Pressable>
        </View>
      )}
    >
      {searchVisible ? (
        <View style={[styles.searchBox, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
          <MaterialCommunityIcons name="magnify" size={20} color={tokens.iconMuted} />
          <TextInput
            testID="native-tasks-search"
            autoFocus={!query}
            value={query}
            onChangeText={setQuery}
            placeholder="Поиск по названию и описанию"
            placeholderTextColor={tokens.textTertiary}
            accessibilityLabel="Поиск по названию и описанию задачи"
            returnKeyType="search"
            style={[styles.searchInput, { color: tokens.textPrimary }]}
          />
          {query ? (
            <Pressable
              onPress={() => setQuery('')}
              accessibilityRole="button"
              accessibilityLabel="Очистить поиск"
              style={({ pressed }) => [styles.clearButton, pressed && styles.pressed]}
            >
              <MaterialCommunityIcons name="close" size={18} color={tokens.iconMuted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <View style={[styles.toolbarRow, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
        <NativeTabPicker
          title="Чьи задачи"
          fallbackIcon="account-circle-outline"
          options={availableViews}
          selected={filters.viewMode}
          onSelect={viewMode => setFilters(current => ({
            ...current, viewMode, assigneeUserId: viewMode === 'all' ? current.assigneeUserId : undefined,
          }))}
          tokens={tokens}
          testIDPrefix="native-task-scope"
          style={styles.scopeButton}
        />
        <View style={[styles.divider, { backgroundColor: tokens.border }]} />
        <NativeTabPicker
          title="Вид задач"
          options={NATIVE_TASK_PAGE_MODES}
          selected={pageMode}
          onSelect={setPageMode}
          tokens={tokens}
          testIDPrefix="native-task-page-mode"
          style={styles.modeButton}
        />
        {pageMode === 'list' ? (
          <Pressable
            testID="native-task-sort-due"
            onPress={() => setSortByDue((value) => !value)}
            accessibilityRole="button"
            accessibilityLabel={sortByDue ? 'Сортировка: ближайший срок. Выбрать сначала обновлённые' : 'Сортировка: сначала обновлённые. Выбрать ближайший срок'}
            style={({ pressed }) => [styles.headerAction, pressed && styles.pressed]}
          >
            <MaterialCommunityIcons name={sortByDue ? 'calendar-arrow-right' : 'sort-clock-descending-outline'} size={21} color={sortByDue ? tokens.primary : tokens.iconMuted} />
          </Pressable>
        ) : null}
      </View>

      {activeFilterCount ? (
        <ScrollView horizontal style={styles.appliedFilters} showsHorizontalScrollIndicator={false} contentContainerStyle={styles.appliedFiltersRow}>
          {filters.status ? <NativeAppliedChip label={TASK_STATUS_OPTIONS.find((item) => item.value === filters.status)?.label || filters.status} tokens={tokens} onRemove={() => setFilters((current) => ({ ...current, status: '' }))} /> : null}
          {filters.dueState ? <NativeAppliedChip label={DUE_OPTIONS.find((item) => item.value === filters.dueState)?.label || filters.dueState} tokens={tokens} onRemove={() => setFilters((current) => ({ ...current, dueState: '' }))} /> : null}
          {filters.hasAttachments ? <NativeAppliedChip label="С файлами" tokens={tokens} onRemove={() => setFilters((current) => ({ ...current, hasAttachments: false }))} /> : null}
          {filters.unreadCommentsOnly ? <NativeAppliedChip label="Новые комментарии" tokens={tokens} onRemove={() => setFilters((current) => ({ ...current, unreadCommentsOnly: false }))} /> : null}
          {filters.departmentId ? <NativeAppliedChip label={`Отдел: ${departmentLabel}`} tokens={tokens} onRemove={() => setFilters((current) => ({ ...current, departmentId: '' }))} /> : null}
          {filters.controllerUserId ? <NativeAppliedChip label={`Контролёр: ${controllerLabel}`} tokens={tokens} onRemove={() => setFilters((current) => ({ ...current, controllerUserId: undefined }))} /> : null}
          {filters.assigneeUserId ? <NativeAppliedChip label={`Исполнитель: ${assigneeLabel}`} tokens={tokens} onRemove={() => setFilters((current) => ({ ...current, assigneeUserId: undefined }))} /> : null}
        </ScrollView>
      ) : null}

      {error ? (
        <View accessibilityRole="alert" style={[styles.errorCard, { backgroundColor: `${tokens.error}12`, borderColor: `${tokens.error}40` }]}>
          <Text style={[styles.error, { color: tokens.error }]}>{error}</Text>
          <Pressable accessibilityRole="button" onPress={() => { void loadPage({ reset: true }); }} style={styles.retryButton}>
            <Text style={[styles.retryText, { color: tokens.error }]}>Повторить</Text>
          </Pressable>
        </View>
      ) : null}

      {canCreate && localDraft && localDraft.owner === user?.id ? (
        <Pressable accessibilityRole="button" onPress={() => router.push('/(shell)/tasks/create' as never)}
          style={[styles.offline, { backgroundColor: tokens.accentSoft, minHeight: 44 }]}>
          <MaterialCommunityIcons name="file-edit-outline" size={19} color={tokens.accentText} />
          <View style={{ flex: 1, paddingVertical: 7 }}>
            <Text style={{ fontSize: 14, fontWeight: '700', color: tokens.accentText }}>Продолжить черновик</Text>
            <Text numberOfLines={1} style={{ color: tokens.textSecondary }}>{localDraft.title || 'На этом устройстве'}</Text>
          </View>
          <MaterialCommunityIcons name="chevron-right" size={18} color={tokens.accentText} />
        </Pressable>
      ) : null}
      {loading && items.length === 0 ? (
        <AccountLoading tokens={tokens} />
      ) : pageMode === 'board' ? (
        <FlatList
          initialNumToRender={14}
          maxToRenderPerBatch={10}
          windowSize={7}
          testID="native-tasks-board"
          ListHeaderComponent={(
            <View style={styles.wrapRow}>
              {boardSections.map(section => (
                <NativeFilterChip key={section.key} testID={`native-task-board-focus-${section.key}`}
                  tokens={tokens} selected={boardFocus === section.key}
                  label={`${section.title} · ${section.data.length}`}
                  onPress={() => setBoardFocus(current => current === section.key ? '' : section.key)} />
              ))}
              {boardFocus ? <NativeFilterChip label="Все статусы" selected={false} tokens={tokens} onPress={() => setBoardFocus('')} /> : null}
            </View>
          )}
          data={boardRows}
          keyExtractor={(item) => item.key}
          keyboardShouldPersistTaps="handled"
          refreshing={refreshing}
          onRefresh={() => { void loadPage({ reset: true, refresh: true }); }}
          contentContainerStyle={[styles.listContent, { paddingBottom: listBottom }]}
          ListFooterComponent={partialTasksFooter}
          renderItem={renderTaskBoardRow}
        />
      ) : pageMode === 'calendar' ? (
        <FlatList
          initialNumToRender={10}
          maxToRenderPerBatch={8}
          windowSize={7}
          testID="native-tasks-calendar"
          data={selectedDayTasks}
          keyExtractor={(task) => String(task.id)}
          keyboardShouldPersistTaps="handled"
          refreshing={refreshing}
          onRefresh={() => { void loadPage({ reset: true, refresh: true }); }}
          contentContainerStyle={[styles.listContent, { paddingBottom: listBottom }]}
          ListHeaderComponent={calendarHeader}
          ListEmptyComponent={error ? null : (
            <Text style={[styles.emptyText, styles.calendarEmptyText, { color: tokens.textSecondary }]}>Задач на выбранную дату нет</Text>
          )}
          ListFooterComponent={partialTasksFooter}
          renderItem={renderCalendarTask}
        />
      ) : pageMode === 'gantt' ? (
        <FlatList
          initialNumToRender={10}
          maxToRenderPerBatch={8}
          windowSize={7}
          testID="native-tasks-gantt"
          data={gantt?.rows || []}
          keyExtractor={(row) => String(row.task.id)}
          keyboardShouldPersistTaps="handled"
          refreshing={refreshing}
          onRefresh={() => { void loadPage({ reset: true, refresh: true }); }}
          contentContainerStyle={[styles.listContent, { paddingBottom: listBottom }]}
          ListHeaderComponent={ganttHeader}
          ListEmptyComponent={error ? null : (
            <Text style={[styles.emptyText, styles.calendarEmptyText, { color: tokens.textSecondary }]}>Нет задач со сроком для диаграммы</Text>
          )}
          ListFooterComponent={ganttFooter}
          renderItem={renderTaskGanttRow}
        />
      ) : pageMode === 'deadlines' ? (
        <FlatList
          initialNumToRender={7}
          maxToRenderPerBatch={7}
          windowSize={7}
          testID="native-tasks-deadlines"
          data={deadlineBuckets}
          keyExtractor={(bucket) => bucket.key}
          keyboardShouldPersistTaps="handled"
          refreshing={refreshing}
          onRefresh={() => { void loadPage({ reset: true, refresh: true }); }}
          contentContainerStyle={[styles.listContent, { paddingBottom: listBottom }]}
          ListFooterComponent={partialTasksFooter}
          renderItem={renderDeadlineBucket}
        />
      ) : (
        <FlatList
          initialNumToRender={6}
          maxToRenderPerBatch={4}
          windowSize={5}
          testID="native-tasks-list"
          data={taskFeedRows}
          keyExtractor={(item) => item.key}
          keyboardShouldPersistTaps="handled"
          refreshing={refreshing}
          onRefresh={() => { void loadPage({ reset: true, refresh: true }); }}
          onEndReached={() => {
            if (!loadingMore && items.length < total) void loadPage({ reset: false });
          }}
          onEndReachedThreshold={0.35}
          contentContainerStyle={[taskFeedRows.length ? styles.listContent : styles.emptyList, { paddingBottom: listBottom }]}
          ListEmptyComponent={error ? null : (
            <View style={styles.emptyState}>
              <View style={[styles.emptyIcon, { backgroundColor: tokens.panelInset }]}>
                <MaterialCommunityIcons name={hasSearchOrFilters ? 'filter-off-outline' : 'clipboard-text-outline'} size={27} color={tokens.iconMuted} />
              </View>
              <Text style={[styles.emptyTitle, { color: tokens.textPrimary }]}>{hasSearchOrFilters ? 'Задачи не найдены' : 'Задач пока нет'}</Text>
              <Text style={[styles.emptyText, { color: tokens.textSecondary }]}>
                {hasSearchOrFilters ? 'Измените условия поиска или сбросьте фильтры.' : 'Новые задачи появятся здесь.'}
              </Text>
              {hasSearchOrFilters ? (
                <Pressable testID="native-task-empty-reset" accessibilityRole="button" onPress={resetAll} style={({ pressed }) => [styles.emptyAction, { borderColor: tokens.borderSoft }, pressed && styles.pressed]}>
                  <Text style={[styles.emptyActionText, { color: tokens.accentText }]}>Сбросить поиск и фильтры</Text>
                </Pressable>
              ) : canCreate ? (
                <Pressable accessibilityRole="button" onPress={() => router.push('/(shell)/tasks/create' as never)} style={({ pressed }) => [styles.emptyAction, { borderColor: tokens.borderSoft }, pressed && styles.pressed]}>
                  <Text style={[styles.emptyActionText, { color: tokens.accentText }]}>Создать задачу</Text>
                </Pressable>
              ) : null}
            </View>
          )}
          ListFooterComponent={loadingMore ? <ActivityIndicator color={tokens.accentText} style={styles.footerLoader} /> : null}
          renderItem={renderTaskFeedRow}
        />
      )}

      {canCreate ? (
        <Pressable testID="native-task-create" accessibilityRole="button" accessibilityLabel="Создать задачу"
          onPress={() => router.push('/(shell)/tasks/create' as never)}
          style={({ pressed }) => [styles.fab, { bottom: navInset + 8, backgroundColor: tokens.primary, boxShadow: tokens.bottomNavShadow }, pressed && styles.pressed]}>
          <MaterialCommunityIcons name="plus" size={29} color={tokens.onPrimary} />
        </Pressable>
      ) : null}
      <Modal visible={filtersVisible} transparent animationType="slide" onRequestClose={() => setFiltersVisible(false)}>
        <KeyboardAvoidingView style={styles.modalBackdrop} {...chatKeyboardAvoidingProps()}>
          <Pressable style={styles.backdropDismissLayer} accessibilityRole="button" accessibilityLabel="Закрыть фильтры" onPress={() => setFiltersVisible(false)} />
          <View testID="native-task-filter-sheet" accessibilityViewIsModal style={[styles.filterSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
            <NativeSheetHeader title="Фильтры задач" subtitle={`Сейчас в выборке: ${taskCountLabel(total)}`} tokens={tokens} onClose={() => setFiltersVisible(false)} />
            <ScrollView style={styles.filterList} contentContainerStyle={styles.filterContent} keyboardShouldPersistTaps="handled">
              <FilterSection title="Какие задачи показать" tokens={tokens}>
                <View style={styles.wrapRow}>
                  {availableViews.map((option) => (
                    <NativeFilterChip
                      key={option.value}
                      testID={`native-task-view-${option.value}`}
                      label={option.label}
                      selected={filterDraft.viewMode === option.value}
                      tokens={tokens}
                      onPress={() => setFilterDraft((current) => ({
                        ...current,
                        viewMode: option.value,
                        assigneeUserId: option.value === 'all' ? current.assigneeUserId : undefined,
                      }))}
                    />
                  ))}
                </View>
              </FilterSection>

              <FilterSection title="Статус" tokens={tokens}>
                <View style={styles.wrapRow}>
                  {TASK_STATUS_OPTIONS.map((option) => (
                    <NativeFilterChip key={option.value || 'all'} testID={`native-task-status-${option.value || 'all'}`} label={option.label} selected={filterDraft.status === option.value} tokens={tokens} onPress={() => setFilterDraft((current) => ({ ...current, status: option.value }))} />
                  ))}
                </View>
              </FilterSection>

              <FilterSection title="Срок" tokens={tokens}>
                <View style={styles.wrapRow}>
                  {DUE_OPTIONS.map((option) => (
                    <NativeFilterChip key={option.value || 'any'} testID={`native-task-due-${option.value || 'any'}`} label={option.label} selected={filterDraft.dueState === option.value} tokens={tokens} onPress={() => setFilterDraft((current) => ({ ...current, dueState: option.value }))} />
                  ))}
                </View>
              </FilterSection>

              <FilterSection title="Содержимое" tokens={tokens}>
                <ToggleRow testID="native-task-files-only" label="Есть файлы" selected={filterDraft.hasAttachments} tokens={tokens} onPress={() => setFilterDraft((current) => ({ ...current, hasAttachments: !current.hasAttachments }))} />
                <ToggleRow testID="native-task-unread-only" label="Есть новые комментарии" selected={filterDraft.unreadCommentsOnly} tokens={tokens} onPress={() => setFilterDraft((current) => ({ ...current, unreadCommentsOnly: !current.unreadCommentsOnly }))} />
              </FilterSection>

              <FilterSection title="Участники и отдел" tokens={tokens}>
                {directoriesLoading ? <ActivityIndicator color={tokens.accentText} style={styles.directoryLoader} /> : null}
                <DirectorySelector
                  kind="department"
                  label="Конкретный отдел"
                  selectedValue={filterDraft.departmentId}
                  options={departmentOptions}
                  expanded={expandedDirectory === 'department'}
                  query={expandedDirectory === 'department' ? directoryQuery : ''}
                  tokens={tokens}
                  onToggle={() => { setExpandedDirectory((current) => current === 'department' ? null : 'department'); setDirectoryQuery(''); }}
                  onQueryChange={setDirectoryQuery}
                  onSelect={(value) => { setFilterDraft((current) => ({ ...current, departmentId: value })); setExpandedDirectory(null); }}
                />
                <DirectorySelector
                  kind="controller"
                  label="Контролёр"
                  selectedValue={String(filterDraft.controllerUserId || '')}
                  options={controllerOptions}
                  expanded={expandedDirectory === 'controller'}
                  query={expandedDirectory === 'controller' ? directoryQuery : ''}
                  tokens={tokens}
                  onToggle={() => { setExpandedDirectory((current) => current === 'controller' ? null : 'controller'); setDirectoryQuery(''); }}
                  onQueryChange={setDirectoryQuery}
                  onSelect={(value) => { setFilterDraft((current) => ({ ...current, controllerUserId: value ? Number(value) : undefined })); setExpandedDirectory(null); }}
                />
                {filterDraft.viewMode === 'all' ? (
                  <DirectorySelector
                    kind="assignee"
                    label="Исполнитель"
                    selectedValue={String(filterDraft.assigneeUserId || '')}
                    options={assigneeOptions}
                    expanded={expandedDirectory === 'assignee'}
                    query={expandedDirectory === 'assignee' ? directoryQuery : ''}
                    tokens={tokens}
                    onToggle={() => { setExpandedDirectory((current) => current === 'assignee' ? null : 'assignee'); setDirectoryQuery(''); }}
                    onQueryChange={setDirectoryQuery}
                    onSelect={(value) => { setFilterDraft((current) => ({ ...current, assigneeUserId: value ? Number(value) : undefined })); setExpandedDirectory(null); }}
                  />
                ) : null}
              </FilterSection>
            </ScrollView>
            <View style={[styles.filterActions, { borderColor: tokens.borderSoft, paddingBottom: sheetBottom }]}>
              <Pressable
                testID="native-task-clear-advanced-filters"
                accessibilityRole="button"
                accessibilityLabel="Сбросить фильтры"
                onPress={() => setFilterDraft((current) => baseFilters(current.viewMode))}
                style={({ pressed }) => [styles.secondaryAction, { borderColor: tokens.borderSoft }, pressed && styles.pressed]}
              >
                <Text style={[styles.actionText, { color: tokens.textSecondary }]}>Сбросить</Text>
              </Pressable>
              <Pressable
                testID="native-task-apply-filters"
                accessibilityRole="button"
                accessibilityLabel="Применить фильтры"
                onPress={applyFilters}
                style={({ pressed }) => [styles.primaryAction, { backgroundColor: tokens.primary }, pressed && styles.pressed]}
              >
                <Text style={[styles.actionText, { color: '#fff' }]}>Показать задачи</Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={moreVisible} transparent animationType="slide" onRequestClose={() => setMoreVisible(false)}>
        <View style={styles.modalBackdrop}>
          <Pressable style={styles.backdropDismissLayer} accessibilityRole="button" accessibilityLabel="Закрыть меню действий" onPress={() => setMoreVisible(false)} />
          <View accessibilityViewIsModal style={[styles.moreSheet, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft, paddingBottom: sheetBottom }]}>
            <NativeSheetHeader title="Задачи" subtitle="Дополнительные разделы и действия" tokens={tokens} onClose={() => setMoreVisible(false)} />
            <MoreAction testID="native-task-analytics" icon="chart-box-outline" label="Открыть аналитику" tokens={tokens} onPress={() => { setMoreVisible(false); router.push('/(shell)/tasks/analytics' as never); }} />
            {hasPermission('tasks.write') ? <MoreAction testID="native-task-open-taxonomy" icon="folder-cog-outline" label="Управлять проектами и объектами" tokens={tokens} onPress={() => { setMoreVisible(false); router.push('/(shell)/tasks/taxonomy' as never); }} /> : null}
          </View>
        </View>
      </Modal>
    </AccountScreenScaffold>
  );
}

function FilterSection({ title, tokens, children }: { title: string; tokens: FluentTokens; children: React.ReactNode }) {
  return <View style={styles.filterSection}><Text accessibilityRole="header" style={[styles.filterSectionTitle, { color: tokens.textPrimary }]}>{title}</Text>{children}</View>;
}

function ToggleRow({ label, selected, tokens, onPress, testID }: { label: string; selected: boolean; tokens: FluentTokens; onPress: () => void; testID: string }) {
  return (
    <Pressable testID={testID} accessibilityRole="checkbox" accessibilityState={{ checked: selected }} onPress={onPress} style={({ pressed }) => [styles.toggleRow, { borderColor: tokens.borderSoft }, pressed && styles.pressed]}>
      <MaterialCommunityIcons name={selected ? 'checkbox-marked' : 'checkbox-blank-outline'} size={23} color={selected ? tokens.primary : tokens.iconMuted} />
      <Text style={[styles.toggleLabel, { color: tokens.textPrimary }]}>{label}</Text>
    </Pressable>
  );
}

function DirectorySelector({ kind, label, selectedValue, options, expanded, query, tokens, onToggle, onQueryChange, onSelect }: {
  kind: DirectoryKind;
  label: string;
  selectedValue: string;
  options: DirectoryOption[];
  expanded: boolean;
  query: string;
  tokens: FluentTokens;
  onToggle: () => void;
  onQueryChange: (value: string) => void;
  onSelect: (value: string) => void;
}) {
  const selectedLabel = options.find((option) => option.value === selectedValue)?.label || (selectedValue || 'Любой');
  const normalizedQuery = query.trim().toLowerCase();
  const visibleOptions = options.filter((option) => !normalizedQuery || option.label.toLowerCase().includes(normalizedQuery)).slice(0, 12);
  const testPrefix = `native-task-${kind}`;
  return (
    <View style={styles.directoryBlock}>
      <Pressable testID={`${testPrefix}-selector`} accessibilityRole="button" accessibilityLabel={`${label}. Выбрано: ${selectedLabel}`} accessibilityState={{ expanded }} onPress={onToggle} style={({ pressed }) => [styles.directorySelector, { backgroundColor: tokens.panelInset, borderColor: tokens.borderSoft }, pressed && styles.pressed]}>
        <View style={styles.directorySelectorText}><Text style={[styles.directoryLabel, { color: tokens.textSecondary }]}>{label}</Text><Text numberOfLines={1} style={[styles.directoryValue, { color: tokens.textPrimary }]}>{selectedLabel}</Text></View>
        <MaterialCommunityIcons name={expanded ? 'chevron-up' : 'chevron-down'} size={21} color={tokens.iconMuted} />
      </Pressable>
      {expanded ? (
        <View style={[styles.directoryOptions, { borderColor: tokens.borderSoft }]}>
          <View style={[styles.directorySearch, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}><MaterialCommunityIcons name="magnify" size={18} color={tokens.iconMuted} /><TextInput testID={`${testPrefix}-search`} value={query} onChangeText={onQueryChange} placeholder={`Найти: ${label.toLowerCase()}`} placeholderTextColor={tokens.textTertiary} accessibilityLabel={`Поиск: ${label}`} style={[styles.directorySearchInput, { color: tokens.textPrimary }]} /></View>
          <DirectoryOptionRow testID={`${testPrefix}-any`} label="Любой" selected={!selectedValue} tokens={tokens} onPress={() => onSelect('')} />
          {visibleOptions.map((option) => <DirectoryOptionRow key={option.value} testID={`${testPrefix}-${option.value}`} label={option.label} selected={selectedValue === option.value} tokens={tokens} onPress={() => onSelect(option.value)} />)}
          {!visibleOptions.length ? <Text style={[styles.directoryEmpty, { color: tokens.textSecondary }]}>Ничего не найдено</Text> : null}
          {options.length > visibleOptions.length && !normalizedQuery ? <Text style={[styles.directoryHint, { color: tokens.textSecondary }]}>Показаны первые 12. Используйте поиск.</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

function DirectoryOptionRow({ testID, label, selected, tokens, onPress }: { testID: string; label: string; selected: boolean; tokens: FluentTokens; onPress: () => void }) {
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityState={{ selected }} onPress={onPress} style={({ pressed }) => [styles.directoryOption, { backgroundColor: selected ? tokens.selected : 'transparent' }, pressed && styles.pressed]}>
      <Text numberOfLines={2} style={[styles.directoryOptionText, { color: selected ? tokens.primary : tokens.textPrimary }]}>{label}</Text>{selected ? <MaterialCommunityIcons name="check" size={20} color={tokens.accentText} /> : null}
    </Pressable>
  );
}

function MoreAction({ testID, icon, label, tokens, onPress }: { testID: string; icon: React.ComponentProps<typeof MaterialCommunityIcons>['name']; label: string; tokens: FluentTokens; onPress: () => void }) {
  return (
    <Pressable testID={testID} accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.moreAction, { borderColor: tokens.borderSoft }, pressed && styles.pressed]}><MaterialCommunityIcons name={icon} size={22} color={tokens.accentText} /><Text style={[styles.moreActionText, { color: tokens.textPrimary }]}>{label}</Text><MaterialCommunityIcons name="chevron-right" size={20} color={tokens.iconMuted} /></Pressable>
  );
}

const styles = StyleSheet.create({
  headerActions: { flexDirection: 'row', alignItems: 'center' },
  headerAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.82, transform: [{ scale: 0.96 }] },
  offline: { minHeight: 42, borderRadius: 12, paddingHorizontal: 11, marginBottom: 10, flexDirection: 'row', alignItems: 'center', gap: 8 },
  offlineText: { flex: 1, fontSize: 13, lineHeight: 18, fontWeight: '700' },
  searchBox: { marginBottom: 8, minHeight: 48, borderWidth: 1, borderRadius: 14, paddingLeft: 12, flexDirection: 'row', alignItems: 'center', gap: 8 },
  searchInput: { flex: 1, minHeight: 46, fontSize: 15 },
  clearButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  toolbarRow: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 13, marginBottom: 6 },
  toolbarButton: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: 8 },
  scopeButton: { flex: 1.25, minWidth: 0, borderWidth: 0 },
  fab: { position: 'absolute', right: 18, width: 56, height: 56, borderRadius: 28, alignItems: 'center', justifyContent: 'center' },
  modeButton: { flex: 1, minWidth: 0, borderWidth: 0, gap: 5, paddingHorizontal: 8 },
  divider: { width: StyleSheet.hairlineWidth, height: 20 },
  toolbarText: { flexShrink: 1, textAlign: 'center', fontSize: 13, fontWeight: '800' },
  appliedFilters: { flexGrow: 0, flexShrink: 0 },
  appliedFiltersRow: { gap: 8, paddingRight: 12 },
  count: { fontSize: 13, fontWeight: '700' },
  errorCard: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 9, marginBottom: 9, flexDirection: 'row', alignItems: 'center', gap: 8 },
  error: { flex: 1, fontSize: 13, lineHeight: 18, fontWeight: '700' },
  retryButton: { minHeight: 40, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center' },
  retryText: { fontSize: 13, fontWeight: '900' },
  listContent: { paddingBottom: 8 },
  taskSectionHeader: { minHeight: 36, marginTop: 8, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 2 },
  taskSectionTitle: { flex: 1, fontSize: 14, fontWeight: '900' },
  taskSectionCount: { fontSize: 12, fontWeight: '900' },
  completedToggle: { minHeight: 46, borderRadius: 13, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8 },
  completedToggleText: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8 },
  emptyList: { flexGrow: 1, justifyContent: 'center', paddingVertical: 32 },
  emptyState: { alignItems: 'center', paddingHorizontal: 22 },
  emptyIcon: { width: 56, height: 56, borderRadius: 28, alignItems: 'center', justifyContent: 'center', marginBottom: 14 },
  emptyTitle: { textAlign: 'center', fontSize: 17, fontWeight: '900' },
  emptyText: { textAlign: 'center', fontSize: 14, lineHeight: 20, marginTop: 6 },
  emptyAction: { minHeight: 44, borderWidth: 1, borderRadius: 13, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center', marginTop: 16 },
  emptyActionText: { fontSize: 14, fontWeight: '900' },
  footerLoader: { marginVertical: 12 },
  partialNotice: { fontSize: 12, lineHeight: 16, marginTop: 10, textAlign: 'center' },
  loadMoreButton: { minHeight: 44, borderRadius: 10, borderWidth: 1, alignItems: 'center', justifyContent: 'center', marginTop: 8, paddingHorizontal: 12 },
  calendarPanel: { borderRadius: 17, padding: 9, marginVertical: 5 },
  calendarMonthTitle: { fontSize: 16, fontWeight: '800', textAlign: 'center', marginBottom: 8 },
  calendarNavRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 },
  calendarNavButton: { minWidth: 44, minHeight: 44, borderRadius: 10, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
  calendarNavToday: { flex: 1, minWidth: 0 },
  calendarNavText: { fontSize: 13, fontWeight: '700' },
  calendarWeekdayRow: { flexDirection: 'row', marginBottom: 4 },
  calendarWeekday: { flex: 1, minWidth: 0, textAlign: 'center', fontSize: 11, fontWeight: '700' },
  calendarWeekRow: { flexDirection: 'row', gap: 2, marginBottom: 2 },
  calendarDay: { flex: 1, minWidth: 0, minHeight: 44, borderRadius: 8, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 3 },
  calendarDayText: { fontSize: 14 },
  calendarDayCount: { fontSize: 11, fontWeight: '700', minHeight: 13 },
  calendarNoDue: { minHeight: 44, borderRadius: 10, borderWidth: 1, alignItems: 'center', justifyContent: 'center', marginTop: 8, paddingHorizontal: 12 },
  calendarAgendaTitle: { fontSize: 14, fontWeight: '800', marginTop: 10, marginBottom: 6 },
  calendarEmptyText: { textAlign: 'center', paddingVertical: 18 },
  ganttHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4, marginBottom: 6 },
  ganttHeaderMeta: { flex: 1, minWidth: 0 },
  ganttTitle: { fontSize: 16, fontWeight: '900' },
  ganttRange: { fontSize: 12, fontWeight: '700', marginTop: 2 },
  ganttNoDueChip: { borderRadius: 10, paddingHorizontal: 10, paddingVertical: 4 },
  ganttNoDueText: { fontSize: 12, fontWeight: '800' },
  ganttRow: { minHeight: 48, padding: 12, marginVertical: 4, borderRadius: 15, gap: 10 },
  ganttRowMeta: { minWidth: 0 },
  ganttRowTitle: { fontSize: 15, fontWeight: '700' },
  ganttRowDates: { fontSize: 13, marginTop: 3 },
  ganttTrack: { height: 18, borderRadius: 9, borderWidth: 1, overflow: 'hidden' },
  tick: { position: 'absolute', top: 0, bottom: 0, width: 1 },
  ganttBar: { position: 'absolute', top: 2, bottom: 2, borderRadius: 7, borderWidth: 1, minWidth: 3 },
  deadlineBucket: { borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 8 },
  deadlineBucketHeader: { minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 2 },
  deadlineBucketDot: { width: 8, height: 8, borderRadius: 4 },
  deadlineBucketTitle: { flex: 1, minWidth: 0, fontSize: 14, fontWeight: '900' },
  deadlineBucketCount: { borderRadius: 9, overflow: 'hidden', fontSize: 12, fontWeight: '900', paddingHorizontal: 8, paddingVertical: 2 },
  deadlineBucketEmpty: { fontSize: 13, fontWeight: '700', paddingHorizontal: 12, paddingVertical: 6 },
  modalBackdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.42)' },
  backdropDismissLayer: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  filterSheet: { maxHeight: '90%', minHeight: '68%', borderWidth: 1, borderBottomWidth: 0, borderTopLeftRadius: 24, borderTopRightRadius: 24, overflow: 'hidden' },
  moreSheet: { borderWidth: 1, borderBottomWidth: 0, borderTopLeftRadius: 24, borderTopRightRadius: 24, overflow: 'hidden' },
  filterList: { flex: 1 },
  filterContent: { paddingHorizontal: 16, paddingBottom: 16, gap: 16 },
  filterSection: { gap: 10 },
  filterSectionTitle: { fontSize: 15, fontWeight: '900' },
  wrapRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  toggleRow: { minHeight: 48, borderBottomWidth: 1, flexDirection: 'row', alignItems: 'center', gap: 10 },
  toggleLabel: { flex: 1, fontSize: 14, fontWeight: '700' },
  directoryLoader: { marginVertical: 8 },
  directoryBlock: { gap: 6 },
  directorySelector: { minHeight: 54, borderWidth: 1, borderRadius: 14, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 10 },
  directorySelectorText: { flex: 1, minWidth: 0 },
  directoryLabel: { fontSize: 11, lineHeight: 15, fontWeight: '800' },
  directoryValue: { fontSize: 14, lineHeight: 19, fontWeight: '800', marginTop: 1 },
  directoryOptions: { borderWidth: 1, borderRadius: 14, padding: 8, gap: 2 },
  directorySearch: { minHeight: 44, borderWidth: 1, borderRadius: 11, paddingLeft: 10, marginBottom: 4, flexDirection: 'row', alignItems: 'center', gap: 7 },
  directorySearchInput: { flex: 1, minHeight: 42, fontSize: 14 },
  directoryOption: { minHeight: 44, borderRadius: 10, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', gap: 8 },
  directoryOptionText: { flex: 1, fontSize: 14, lineHeight: 19, fontWeight: '700' },
  directoryEmpty: { textAlign: 'center', fontSize: 13, paddingVertical: 14 },
  directoryHint: { fontSize: 12, lineHeight: 17, paddingHorizontal: 10, paddingVertical: 6 },
  filterActions: { borderTopWidth: 1, paddingHorizontal: 16, paddingTop: 12, flexDirection: 'row', gap: 10 },
  secondaryAction: { minHeight: 48, borderWidth: 1, borderRadius: 14, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center' },
  primaryAction: { flex: 1, minHeight: 48, borderRadius: 14, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center' },
  actionText: { fontSize: 14, fontWeight: '900', textAlign: 'center', flexShrink: 1 },
  moreAction: { minHeight: 56, borderTopWidth: 1, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', gap: 12 },
  moreActionText: { flex: 1, fontSize: 15, fontWeight: '800' },
});
