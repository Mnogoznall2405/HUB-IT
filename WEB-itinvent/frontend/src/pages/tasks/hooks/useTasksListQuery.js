import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import hubTasksAPI from '../../../api/hubTasks';
import hubTaskSupportAPI from '../../../api/hubTaskSupport';
import { departmentsAPI } from '../../../api/departments';
import {
  TASK_MODE_OPTIONS,
  buildCalendarDays,
  buildDeadlineBuckets,
  buildGanttRows,
  buildTaskListSections,
} from '../taskViewModes';
import { KANBAN_COLUMNS, TASKS_QUERY_MIN_CHARS } from '../taskConstants';
import { getOrFetchSWR, getSWRCacheGeneration, invalidateSWRCacheByPrefix, peekSWRCache, setSWRCache } from '../../../lib/swrCache';
import { classifyRealtimeTaskChange } from '../taskRealtimeMembership';

// Append buffer ceiling: keep at most ~3 pages in memory/DOM. Beyond that the
// next page replaces the buffer (sliding window) instead of growing it forever.
const TASKS_PAGE_SIZE = 150;
const DIRECTORY_KEY = ['hub', 'tasks', 'taskProjectMeta'];

// The API can return SQLite/PostgreSQL integer flags as well as booleans.
const directoryEntry = item => ({ ...item, is_active: item.is_active !== false && item.is_active !== 0 });

function mergeEntry(directory, { collection, item }) {
  const others = directory[collection].filter(entry => String(entry.id) !== String(item.id));
  const rows = [...others, item].sort((a, b) => Number(b.is_active) - Number(a.is_active)
    || String(a.name).localeCompare(String(b.name), 'ru')
    || String(b.created_at).localeCompare(String(a.created_at)));
  return { ...directory, [collection]: rows };
}

const MAX_APPEND_PAGES = 3;
// Short staleness: rapid tab/filter switches reuse the cached list instead of
// refetching; realtime reconcile still patches task items on top.
const TASKS_LIST_STALE_TIME_MS = 15_000;

const EMPTY_TASK_LIST_SECTIONS = { active: { items: [] }, completed: { items: [] } };
const EMPTY_CALENDAR_PAYLOAD = { days: [], noDueCount: 0 };
const EMPTY_GANTT_PAYLOAD = { rows: [], noDueItems: [] };

export default function useTasksListQuery({
  setError,
  viewMode,
  debouncedQ,
  statusFilter,
  dueState,
  assigneeFilter,
  controllerFilter,
  departmentFilter,
  projectFilter,
  hasAttachments,
  unreadCommentsOnly,
  focusMode,
  dateSortDirection = 'desc',
  pageMode,
  canManageAllTasks,
  canReadConstruction = false,
  createOpen = false,
  editOpen = false,
  showFilters = false,
  mobileBoardFiltersOpen = false,
}) {
  const [loading, setLoading] = useState(false);
  const [tasksPayload, setTasksPayload] = useState({ items: [], total: 0 });
  const [calendarMonth, setCalendarMonth] = useState(() => new Date());
  const [{ projects: ordinaryProjects, objects: taskObjects }, setDirectory] = useState({ projects: [], objects: [] });
  const pendingDirectoryEdits = useRef([]);
  const [constructionProjects, setConstructionProjects] = useState([]);
  const [loadingConstruction, setLoadingConstruction] = useState(false);
  const taskProjects = useMemo(() => [
    ...ordinaryProjects.filter(p => !String(p.id).startsWith('bsbf:')),
    ...(canReadConstruction ? constructionProjects : []),
  ], [ordinaryProjects, constructionProjects, canReadConstruction]);
  const [controllers, setControllers] = useState([]);
  const [taskUsersLoading, setTaskUsersLoading] = useState(false);
  const [taskUsersLoadError, setTaskUsersLoadError] = useState('');
  const [departments, setDepartments] = useState([]);
  const [taskEmailDeadlineDefaultHours, setTaskEmailDeadlineDefaultHours] = useState(24);
  const generation = getSWRCacheGeneration();

  const loadTaskUserDirectoriesPromiseRef = useRef(null);
  const taskDepartmentsLoadedRef = useRef(false);
  const taskProjectMetaLoadedRef = useRef(false);
  const loadTasksRequestRef = useRef(0);
  const pendingTaskPatches = useRef(null);

  const loadTaskUserDirectories = useCallback(async ({ force = false } = {}) => {
    if (!force && loadTaskUserDirectoriesPromiseRef.current) {
      return loadTaskUserDirectoriesPromiseRef.current;
    }

    setTaskUsersLoading(true);
    setTaskUsersLoadError('');

    const promise = (async () => {
      try {
        const controllersPayload = await hubTaskSupportAPI.getControllers();
        const controllerItems = Array.isArray(controllersPayload?.items) ? controllersPayload.items : [];
        setControllers(controllerItems);
        return { controllerItems };
      } catch (error) {
        const message = String(error?.response?.data?.detail || error?.message || 'Не удалось загрузить список пользователей');
        setTaskUsersLoadError(message);
        return null;
      } finally {
        setTaskUsersLoading(false);
        loadTaskUserDirectoriesPromiseRef.current = null;
      }
    })();

    loadTaskUserDirectoriesPromiseRef.current = promise;
    return promise;
  }, []);

  const loadTaskDepartments = useCallback(async ({ force = false } = {}) => {
    if (!force && taskDepartmentsLoadedRef.current) return;
    taskDepartmentsLoadedRef.current = true;
    try {
      const swr = await getOrFetchSWR(
        ['hub', 'tasks', 'departments'],
        async () => {
          const departmentsPayload = await departmentsAPI.list();
          return Array.isArray(departmentsPayload?.items) ? departmentsPayload.items : [];
        },
        { staleTimeMs: 300_000, force },
      );
      setDepartments(Array.isArray(swr?.data) ? swr.data : []);
    } catch {
      taskDepartmentsLoadedRef.current = false;
      setDepartments([]);
    }
  }, []);
  const loadTaskProjectMeta = useCallback(async ({ force = false } = {}) => {
    if (!force && taskProjectMetaLoadedRef.current) return;
    taskProjectMetaLoadedRef.current = true;
    const publish = data => {
      if (generation !== getSWRCacheGeneration()) return;
      const cached = peekSWRCache(DIRECTORY_KEY);
      const edits = pendingDirectoryEdits.current;
      const next = edits.reduce(mergeEntry, cached?.data ?? data);
      if (edits.length && cached) setSWRCache(DIRECTORY_KEY, next);
      pendingDirectoryEdits.current = [];
      setDirectory(next);
    };
    try {
      const swr = await getOrFetchSWR(
        DIRECTORY_KEY,
        async () => {
          const [projectsPayload, objectsPayload] = await Promise.all([
            hubTaskSupportAPI.getTaskProjects({ include_inactive: true }),
            hubTaskSupportAPI.getTaskObjects({ include_inactive: true }),
          ]);
          return {
            projects: Array.isArray(projectsPayload?.items) ? projectsPayload.items.map(directoryEntry) : [],
            objects: Array.isArray(objectsPayload?.items) ? objectsPayload.items.map(directoryEntry) : [],
          };
        },
        { staleTimeMs: 120_000, force, onRevalidated: publish },
      );
      publish(swr.data);
    } catch {
      if (generation !== getSWRCacheGeneration()) return;
      taskProjectMetaLoadedRef.current = false;
      invalidateSWRCacheByPrefix(...DIRECTORY_KEY);
    }
  }, [generation]);

  const loadTaskMeta = useCallback(({ force = false } = {}) => {
    void loadTaskDepartments({ force });
    void loadTaskProjectMeta({ force });
  }, [loadTaskDepartments, loadTaskProjectMeta]);

  const saveDirectoryEntry = useCallback((collection, saved) => {
    if (generation !== getSWRCacheGeneration()) return;
    if (!saved?.id) throw new Error('Сервер не вернул идентификатор записи');
    const edit = { collection, item: directoryEntry(saved) };
    const cached = peekSWRCache(DIRECTORY_KEY);
    if (cached) {
      // Detach any revalidation started before this write.
      invalidateSWRCacheByPrefix(...DIRECTORY_KEY);
      setSWRCache(DIRECTORY_KEY, mergeEntry(cached.data, edit));
    } else {
      // Keep local changes across a late first GET without caching a partial directory.
      pendingDirectoryEdits.current.push(edit);
    }
    setDirectory(previous => mergeEntry(previous, edit));
  }, [generation]);

  const loadTasks = useCallback(async ({ offset = 0, append = false, reset = false } = {}) => {
    const normalizedSearch = String(debouncedQ || '').trim();
    if (normalizedSearch.length > 0 && normalizedSearch.length < TASKS_QUERY_MIN_CHARS) {
      loadTasksRequestRef.current += 1;
      pendingTaskPatches.current = null;
      setLoading(false);
      return;
    }
    const requestId = loadTasksRequestRef.current + 1;
    loadTasksRequestRef.current = requestId;
    // Never expose the previous filter's rows or offset under a new project.
    if (reset) setTasksPayload({ items: [], total: 0 });
    const patches = new Map();
    pendingTaskPatches.current = patches;
    setLoading(true);
    setError('');
    try {
      const scope = viewMode === 'all' ? 'all' : (viewMode === 'department' ? 'department' : 'my');
      const roleScope = viewMode === 'all' || viewMode === 'department' ? 'both' : viewMode;
      const deadlineMode = ['deadlines', 'calendar', 'gantt'].includes(pageMode);
      const requestParams = {
        scope,
        role_scope: roleScope,
        status: statusFilter || undefined,
        q: debouncedQ && String(debouncedQ).trim().length >= TASKS_QUERY_MIN_CHARS ? debouncedQ : undefined,
        due_state: dueState || undefined,
        has_attachments: hasAttachments || undefined,
        assignee_user_id: canManageAllTasks && viewMode === 'all' && assigneeFilter ? Number(assigneeFilter) : undefined,
        controller_user_id: controllerFilter ? Number(controllerFilter) : undefined,
        department_id: departmentFilter || undefined,
        project_id: projectFilter || undefined,
        unread_comments_only: unreadCommentsOnly || undefined,
        focus_mode: focusMode && focusMode !== 'all' ? focusMode : undefined,
        sort_by: pageMode === 'board' ? 'status' : (deadlineMode ? 'due_at' : 'updated_at'),
        sort_dir: deadlineMode || pageMode === 'board' ? 'asc' : dateSortDirection,
        limit: TASKS_PAGE_SIZE,
        offset,
      };
      const key = ['hub', 'tasks', 'list', ...Object.values(requestParams).map(value => value === undefined ? '' : String(value))];
      const publish = response => {
        if (loadTasksRequestRef.current !== requestId || generation !== getSWRCacheGeneration()) return;
        const defaultHours = Number(response?.meta?.email_deadline_soon_hours_default);
        if (Number.isFinite(defaultHours) && defaultHours > 0) setTaskEmailDeadlineDefaultHours(defaultHours);
        // An open task can finish loading before the list. Preserve its newer
        // fields without dropping the other rows in the pending response.
        const items = Array.isArray(response?.items) ? response.items : [];
        const page = patches.size ? items.map(item => {
          const patch = patches.get(String(item.id));
          return patch ? { ...item, ...patch } : item;
        }) : items;
        if (patches.size && peekSWRCache(key)?.data === response) setSWRCache(key, { ...response, items: page });
        setTasksPayload(previous => {
          const total = Number(response?.total ?? 0);
          const nextOffset = page.length && offset + page.length < total ? offset + page.length : null;
          if (!append) return { ...response, items: page, total, nextOffset };
          // Count server rows independently of the bounded, deduplicated DOM window.
          const rows = new Map(previous.items.map(task => [task.id, task]));
          page.forEach(task => rows.set(task.id, task));
          return {
            ...response, total, nextOffset,
            items: [...rows.values()].slice(-TASKS_PAGE_SIZE * MAX_APPEND_PAGES),
          };
        });
      };
      const { data, isFresh } = await getOrFetchSWR(
        key,
        () => hubTasksAPI.getTasks(requestParams),
        {
          staleTimeMs: TASKS_LIST_STALE_TIME_MS,
          force: append,
          onRevalidated: fresh => {
            publish(fresh);
            if (pendingTaskPatches.current === patches) pendingTaskPatches.current = null;
          },
        },
      );
      publish(data);
      if (isFresh && pendingTaskPatches.current === patches) pendingTaskPatches.current = null;
    } catch (err) {
      if (loadTasksRequestRef.current !== requestId) return;
      pendingTaskPatches.current = null;
      setError(err?.response?.data?.detail || err?.message || 'Ошибка загрузки задач');
    } finally {
      if (loadTasksRequestRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [
    assigneeFilter,
    canManageAllTasks,
    controllerFilter,
    dateSortDirection,
    debouncedQ,
    generation,
    departmentFilter,
    projectFilter,
    dueState,
    focusMode,
    hasAttachments,
    pageMode,
    setError,
    statusFilter,
    unreadCommentsOnly,
    viewMode,
  ]);

  useEffect(() => {
    void loadTasks({ reset: true });
  }, [loadTasks]);

  useEffect(() => {
    void loadTaskDepartments();
  }, [loadTaskDepartments]);

  const needsTaskProjectMeta = createOpen
    || editOpen
    || showFilters
    || mobileBoardFiltersOpen;
  useEffect(() => {
    if (!canReadConstruction || !needsTaskProjectMeta) return undefined;
    let active = true;
    setLoadingConstruction(true);
    hubTaskSupportAPI.getTaskProjects({ construction_only: true }).then(payload => {
      if (active) setConstructionProjects((payload?.items || []).filter(p => p.site_name));
    }).catch(() => {
      if (active) setError('Не удалось загрузить проекты строительства. Остальные проекты доступны.');
    }).finally(() => {
      if (active) setLoadingConstruction(false);
    });
    return () => { active = false; };
  }, [canReadConstruction, needsTaskProjectMeta, setError]);

  const needsTaskDirectories = needsTaskProjectMeta || Boolean(controllerFilter);

  useEffect(() => {
    if (!needsTaskProjectMeta) return;
    void loadTaskProjectMeta();
  }, [loadTaskProjectMeta, needsTaskProjectMeta]);

  useEffect(() => {
    if (!needsTaskDirectories) return;
    void loadTaskUserDirectories();
  }, [loadTaskUserDirectories, needsTaskDirectories]);

  const patchTaskItem = useCallback((taskId, patch) => {
    const targetId = String(taskId || '').trim();
    if (!targetId) return;
    const pending = pendingTaskPatches.current;
    if (pending) pending.set(targetId, { ...pending.get(targetId), ...patch });
    setTasksPayload((prev) => ({
      ...(prev || {}),
      items: Array.isArray(prev?.items)
        ? prev.items.map((item) => (String(item?.id || '') === targetId ? { ...item, ...(patch || {}) } : item))
        : [],
    }));
  }, []);

  const taskItems = useMemo(() => (
    Array.isArray(tasksPayload?.items) ? tasksPayload.items : []
  ), [tasksPayload]);
  const taskItemsRef = useRef(taskItems);
  taskItemsRef.current = taskItems;

  // Backend handles assignee_user_id (admin scope), controller_user_id, unread_comments_only, focus_mode.
  const assigneeFilteredOnServer = canManageAllTasks && viewMode === 'all' && Boolean(assigneeFilter);

  const visibleTaskItems = useMemo(() => taskItems.filter((task) => {
    if (!assigneeFilteredOnServer && assigneeFilter) {
      const assigneeIds = Array.isArray(task?.assignee_user_ids) && task.assignee_user_ids.length
        ? task.assignee_user_ids
        : [task?.assignee_user_id];
      if (!assigneeIds.some((value) => String(value || '') === String(assigneeFilter))) return false;
    }
    return true;
  }), [assigneeFilter, assigneeFilteredOnServer, taskItems]);

  // Applies a freshly fetched task to the server-filtered list (DTASK-04): patches the row,
  // removes it when it left the active filters, or asks the caller to refetch when a task may
  // have entered the result or a "my tasks" relation changed. Returns the action taken.
  const reconcileRealtimeTask = useCallback((taskId, task) => {
    const targetId = String(taskId || '').trim();
    const existingItem = taskItemsRef.current.find((item) => String(item?.id || '') === targetId) || null;
    const action = classifyRealtimeTaskChange({
      task,
      existingItem,
      filters: {
        statusFilter,
        controllerFilter,
        departmentFilter,
        assigneeFilter,
        assigneeFilteredOnServer,
        viewMode,
        serverOnlyFilterActive: Boolean(
          projectFilter
          || dueState
          || hasAttachments
          || unreadCommentsOnly
          || (focusMode && focusMode !== 'all')
          || String(debouncedQ || '').trim(),
        ),
      },
    });
    // The pending page can still contain an unseen row that just left a filter.
    // The controller coalesces these reloads with the other realtime events.
    if (action === 'ignore' && pendingTaskPatches.current
      && (statusFilter || controllerFilter || departmentFilter || assigneeFilteredOnServer)) {
      return 'reload';
    }
    if (action === 'patch') {
      patchTaskItem(targetId, task);
    } else if (action === 'remove') {
      // The response's offset and count are invalid once a row leaves the filter.
      loadTasksRequestRef.current += 1;
      pendingTaskPatches.current = null;
      invalidateSWRCacheByPrefix('hub', 'tasks', 'list');
      setLoading(false);
      setTasksPayload((prev) => ({
        ...(prev || {}),
        nextOffset: prev.nextOffset == null ? null : Math.max(0, prev.nextOffset - 1),
        items: (Array.isArray(prev?.items) ? prev.items : [])
          .filter((item) => String(item?.id || '') !== targetId),
        total: Math.max(0, Number(prev?.total || 0) - 1),
      }));
    }
    return action;
  }, [
    assigneeFilter,
    assigneeFilteredOnServer,
    controllerFilter,
    debouncedQ,
    departmentFilter,
    projectFilter,
    dueState,
    focusMode,
    hasAttachments,
    patchTaskItem,
    statusFilter,
    unreadCommentsOnly,
    viewMode,
  ]);

  const columnData = useMemo(() => {
    const map = {};
    KANBAN_COLUMNS.forEach((column) => {
      map[column.key] = [];
    });
    visibleTaskItems.forEach((task) => {
      const status = String(task?.status || '').toLowerCase();
      if (map[status]) map[status].push(task);
      else map.new.push(task);
    });
    return map;
  }, [visibleTaskItems]);

  const mobileBoardItems = useMemo(
    () => KANBAN_COLUMNS.flatMap((column) => columnData[column.key] || []),
    [columnData],
  );

  const isTaskDataMode = pageMode !== 'analytics';
  const activeTaskModeMeta = useMemo(
    () => TASK_MODE_OPTIONS.find((item) => item.value === pageMode) || TASK_MODE_OPTIONS[0],
    [pageMode],
  );
  // "Now" for the section/bucket builders must not be recreated on every payload
  // change; a coarse minute tick keeps derived grouping fresh without rework.
  const [taskGroupingNowTick, setTaskGroupingNowTick] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setTaskGroupingNowTick(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const taskListSections = useMemo(
    () => (pageMode === 'list'
      ? buildTaskListSections(visibleTaskItems, taskGroupingNowTick)
      : EMPTY_TASK_LIST_SECTIONS),
    [pageMode, taskGroupingNowTick, visibleTaskItems],
  );
  const deadlineBuckets = useMemo(
    () => (pageMode === 'deadlines'
      ? buildDeadlineBuckets(visibleTaskItems, taskGroupingNowTick)
      : []),
    [pageMode, taskGroupingNowTick, visibleTaskItems],
  );
  const calendarPayload = useMemo(
    () => (pageMode === 'calendar'
      ? buildCalendarDays(visibleTaskItems, calendarMonth)
      : EMPTY_CALENDAR_PAYLOAD),
    [calendarMonth, pageMode, visibleTaskItems],
  );
  const ganttPayload = useMemo(
    () => (pageMode === 'gantt'
      ? buildGanttRows(visibleTaskItems)
      : EMPTY_GANTT_PAYLOAD),
    [pageMode, visibleTaskItems],
  );

  const openTasksCount = useMemo(
    () => visibleTaskItems.filter((item) => String(item?.status || '').toLowerCase() !== 'done').length,
    [visibleTaskItems],
  );

  const focusCounts = useMemo(() => ({
    all: visibleTaskItems.length,
    review: visibleTaskItems.filter((item) => String(item?.status || '').toLowerCase() === 'review').length,
    overdue: visibleTaskItems.filter((item) => item?.is_overdue).length,
    comments: visibleTaskItems.filter((item) => item?.has_unread_comments).length,
  }), [visibleTaskItems]);

  const tasksTotal = Number(tasksPayload?.total || 0);
  const hasMoreTasks = tasksPayload.nextOffset != null;
  const listTruncated = Boolean(tasksPayload?.truncated);

  const loadMoreTasks = useCallback(() => {
    if (!hasMoreTasks || loading) return;
    return loadTasks({ offset: tasksPayload.nextOffset, append: true });
  }, [hasMoreTasks, loading, loadTasks, tasksPayload.nextOffset]);

  const reloadTasks = useCallback(async () => {
    invalidateSWRCacheByPrefix('hub', 'tasks', 'list');
    await loadTasks();
  }, [loadTasks]);

  const shiftCalendarMonth = useCallback((delta) => {
    setCalendarMonth((prev) => new Date(prev.getFullYear(), prev.getMonth() + delta, 1));
  }, []);

  const activeTaskProjects = useMemo(
    () => taskProjects.filter((item) => item?.is_active !== false),
    [taskProjects],
  );

  const activeTaskObjects = useMemo(
    () => taskObjects.filter((item) => item?.is_active !== false),
    [taskObjects],
  );

  return {
    loading,
    tasksPayload,
    calendarMonth,
    setCalendarMonth,
    taskProjects,
    loadingConstruction: canReadConstruction && needsTaskProjectMeta && loadingConstruction && !constructionProjects.length,
    taskObjects,
    controllers,
    taskUsersLoading,
    taskUsersLoadError,
    departments,
    taskEmailDeadlineDefaultHours,
    loadTaskUserDirectories,
    loadTaskMeta,
    saveDirectoryEntry,
    loadTasks: reloadTasks,
    reloadTasks,
    loadMoreTasks,
    hasMoreTasks,
    tasksTotal,
    listTruncated,
    patchTaskItem,
    reconcileRealtimeTask,
    taskItems,
    visibleTaskItems,
    columnData,
    mobileBoardItems,
    isTaskDataMode,
    activeTaskModeMeta,
    taskListSections,
    deadlineBuckets,
    calendarPayload,
    ganttPayload,
    openTasksCount,
    focusCounts,
    shiftCalendarMonth,
    activeTaskProjects,
    activeTaskObjects,
  };
}
