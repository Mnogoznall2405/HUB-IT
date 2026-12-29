import { SlidingTabs } from '../../components/ui/SlidingTabs';
import { useTaskPeopleSearch } from '../../tasks/useTaskPeopleSearch';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import { useNavigation } from 'expo-router/react-navigation';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  FlatList,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useWindowLayout } from '../../components/layout/useWindowLayout';
import { formatApiError } from '../../api/formatError';
import { listDepartments, type DepartmentRecord } from '../../api/departmentsApi';
import {
  completeTask,
  deleteTask,
  getTask,
  getTaskComments,
  getTaskObjects,
  getTaskProjects,
  getTaskStatusLog,
  markTaskCommentsSeen,
  reopenTask,
  reviewTask,
  searchTaskAssignees,
  searchTaskControllers,
  startTask,
  submitTask,
  updateTask,
  uploadTaskAttachment,
  deleteTaskAttachment,
  type HubTask,
  type TaskAttachment,
  type TaskAssignee,
  type TaskChecklistItem,
  type TaskComment,
  type TaskReport,
  type TaskStatusLog,
  type TaskObject,
  type TaskProject,
  type TaskUpdatePayload,
  type TaskUploadFile,
} from '../../api/taskApi';
import { HUB_WEB_ORIGIN } from '../../api/config';
import { useAuth } from '../../auth/AuthContext';
import { chatKeyboardAvoidingProps } from '../../chat/chatKeyboard';
import { NATIVE_CHAT_ENABLED } from '../../chat/nativeChatFeature';
import { NativeDatabaseActUploadModal } from '../../components/database/NativeDatabaseActUploadModal';
import { FileBadge, ProgressTrack } from '../../components/ui/WorkspaceVisuals';
import { hubRealtimeSocket } from '../../realtime/hubRealtimeSocket';
import { useFocusedRealtimeRefresh } from '../../realtime/useFocusedRealtimeRefresh';
import {
  formatNativeSnapshotSavedAt,
  readNativeEntitySnapshot,
  writeNativeEntitySnapshot,
} from '../../cache/nativeSnapshotCache';
import { useAndroidBackHandler } from '../../chat/useAndroidBackHandler';
import { openNativeFile } from '../../files/nativeAttachmentDownloads';
import { useNativeBottomNavInset } from '../../navigation/useNativeBottomNavInset';
import { usePreferences } from '../../preferences/PreferencesContext';
import {
  getTaskActions,
  taskStatusLabel,
  type TaskAction,
  type TaskActionKey,
} from '../../tasks/taskActions';
import {
  formatTaskDate,
  normalizeDueDate,
  TASK_PRIORITY_OPTIONS,
  taskFileSize,
  taskPriorityLabel,
  canDeleteTaskAttachment,
} from '../../tasks/taskFormat';
import { downloadNativeTaskAttachment, downloadNativeTaskReport, pickNativeTaskFile } from '../../tasks/nativeTaskFiles';
import { TaskPeople, TaskResult, TaskSection, TaskSheet } from '../../components/tasks/TaskDetailPanels';
import { NativeMailDateField } from '../../components/mail/NativeMailDateField';
import { NativeTaskParentLink, NativeTaskSubtasksCard, openSubtasksWarning } from '../../components/tasks/NativeTaskSubtasks';
import { TaskStatusMotion } from '../../components/tasks/TaskStatusMotion';
import { useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import {
  AccountActionRow,
  AccountLoading,
  AccountSubpage,
  AccountScreenScaffold,
  AccountSectionCard,
} from '../account/AccountChrome';
import { goBackOrReplace } from '../account/accountBack';
import { NativeTaskCommentComposer } from './NativeTaskCommentComposer';
import { taskDocumentName, transferActInfo } from '../../tasks/taskTransferAct';
import { TaskDiscussion } from './TaskDiscussion';
import { TaskSignedActs, type SignedAct } from './TaskSignedActs';

function actionSuccessMessage(key: TaskActionKey): string {
  return {
    start: 'Задача взята в работу.',
    submit: 'Задача отправлена на проверку.',
    approve: 'Результат принят.',
    reject: 'Задача возвращена на доработку.',
    complete: 'Задача завершена.',
    reopen: 'Задача переоткрыта.',
  }[key];
}

function commentAuthor(comment: TaskComment): string {
  return String(comment.full_name || comment.username || '').trim() || 'Участник';
}

function taskDueDateInput(value: unknown): string {
  return String(value || '').trim().slice(0, 10);
}

const nextStatus: Record<TaskActionKey, string> = {
  start: 'in_progress',
  submit: 'review',
  approve: 'done',
  reject: 'in_progress',
  complete: 'done',
  reopen: 'in_progress',
};

type NativeTaskDetailSnapshot = {
  task: HubTask;
  comments: TaskComment[];
  statusLog: TaskStatusLog[];
};

type TaskPresencePeer = {
  id?: number;
  username?: string;
  full_name?: string;
  connection_id: string;
  seenAt: number;
};

export function NativeTaskDetailScreen({ taskId }: { taskId: string }) {
  const { user, hasPermission } = useAuth();
  return <NativeTaskDetailContent key={`${user?.id}:${taskId}:${hasPermission('tasks.read')}`} taskId={taskId} />;
}

function NativeTaskDetailContent({ taskId }: { taskId: string }) {
  const [detailTab, setDetailTab] = useState<'overview' | 'discussion' | 'files'>('overview');
  const [fileQuery, setFileQuery] = useState('');
  const [fileMenuId, setFileMenuId] = useState('');
  const [actionsOpen, setActionsOpen] = useState(false);
  const { user, hasPermission, offlineMode } = useAuth();
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const { width, fontScale } = useWindowLayout();
  const accent = tokens.accentText;
  const bottomInset = useNativeBottomNavInset(true);
  const allowed = hasPermission('tasks.read');
  const canReadDepartments = hasPermission('settings.read') || hasPermission('departments.manage');
  const loadGeneration = useRef(0);
  const loadInProgress = useRef(false);
  // The screen is keyed by account, read access and task id. Its live data wins over disk.
  const hasContent = useRef(false);
  useLayoutEffect(() => {
    loadGeneration.current += 1;
    return () => { loadGeneration.current += 1; };
  }, [offlineMode]);
  const [task, setTask] = useState<HubTask | null>(null);
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [statusLog, setStatusLog] = useState<TaskStatusLog[]>([]);
  const [statusLogError, setStatusLogError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [cachedAt, setCachedAt] = useState(0);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [pendingAction, setPendingAction] = useState<(TaskAction & { reportId?: string }) | null>(null);
  const submitting = useRef(false);
  const [actionComment, setActionComment] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [actionFile, setActionFile] = useState<TaskUploadFile | null>(null);
  const [actOpen, setActOpen] = useState(false);
  const [signedActs, setSignedActs] = useState<SignedAct[]>([]);
  const [editOpen, setEditOpen] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editDueDate, setEditDueDate] = useState('');
  const [editPriority, setEditPriority] = useState<'low' | 'normal' | 'high' | 'urgent'>('normal');
  const [editProtocolDate, setEditProtocolDate] = useState('');
  const [editAssigneeIds, setEditAssigneeIds] = useState<number[]>([]);
  const [editControllerId, setEditControllerId] = useState<number | null>(null);
  const [editObserverIds, setEditObserverIds] = useState<number[]>([]);
  const [editProjectId, setEditProjectId] = useState('');
  const [editObjectId, setEditObjectId] = useState('');
  const [editDepartmentId, setEditDepartmentId] = useState('');
  const [editVisibility, setEditVisibility] = useState<'private' | 'department' | 'department_managers'>('private');
  const [editEmailReminder, setEditEmailReminder] = useState('');
  const [editDirectoryQuery, setEditDirectoryQuery] = useState('');
  const [editAssignees, setEditAssignees] = useState<TaskAssignee[]>([]);
  const [editControllers, setEditControllers] = useState<TaskAssignee[]>([]);
  const [editProjects, setEditProjects] = useState<TaskProject[]>([]);
  const [editObjects, setEditObjects] = useState<TaskObject[]>([]);
  const [editDepartments, setEditDepartments] = useState<DepartmentRecord[]>([]);
  const [editMetaLoading, setEditMetaLoading] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  // Field values as they were when the form opened: the save payload is a diff
  // against this snapshot so untouched fields are never written back over a
  // colleague's parallel edit.
  const editBaselineRef = useRef<{
    title: string; description: string; dueDate: string; priority: string;
    protocolDate: string; assigneeIds: number[]; controllerId: number | null;
    observerIds: number[]; projectId: string; objectId: string;
    departmentId: string; visibility: string; emailReminder: string;
  } | null>(null);
  const [checklistText, setChecklistText] = useState('');
  const [checklistBusy, setChecklistBusy] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [presencePeers, setPresencePeers] = useState<TaskPresencePeer[]>([]);

  const navigation = useNavigation();
  const goBack = useCallback(() => {
    // Tabs retain their nested stack. A new task opened from another tab
    // must not pop into a stale discussion from a previous visit.
    const stack = navigation.getState();
    const previous = stack?.routes[stack.index - 1];
    if (stack && previous?.name === '[taskId]') {
      const current = stack.routes[stack.index].params as { fromTaskId?: string } | undefined;
      const previousId = (previous.params as { taskId?: string } | undefined)?.taskId;
      if (!current?.fromTaskId || current.fromTaskId !== previousId) {
        const listIndex = stack.routes.slice(0, stack.index).map(route => route.name).lastIndexOf('index');
        if (listIndex >= 0) router.dismiss(stack.index - listIndex);
        else router.navigate('/(shell)/dashboard');
        return;
      }
    }
    goBackOrReplace('/(shell)/tasks');
  }, [navigation]);

  const cancelAction = useCallback(() => {
    if (submitting.current) return;
    setPendingAction(null);
    setActionComment('');
    setActionFile(null);
    setError('');
  }, []);

  useAndroidBackHandler(() => {
    if (pendingAction) {
      cancelAction();
      return true;
    }
    if (editOpen) {
      setEditOpen(false);
      return true;
    }
    if (deleteConfirmOpen) {
      if (!deleteBusy) setDeleteConfirmOpen(false);
      return true;
    }
    if (actionsOpen) {
      setActionsOpen(false);
      return true;
    }
    goBack();
    return true;
  });

  // PATCH responses may omit `capabilities` — merge them from the last full
  // payload so the card doesn't drop into read-only mode.
  const applyUpdatedTask = useCallback((updated: typeof task) => {
    if (!updated) return;
    setTask((current) => (current
      ? { ...updated, capabilities: updated.capabilities ?? current.capabilities }
      : updated));
  }, []);

  const loadTask = useCallback(async (mode: 'initial' | 'refresh' | 'silent' = 'initial') => {
    if (!taskId || !allowed) return;
    const request = ++loadGeneration.current;
    const isCurrent = () => request === loadGeneration.current;
    loadInProgress.current = true;
    if (mode === 'refresh') setRefreshing(true);
    else if (mode === 'initial' && !hasContent.current) setLoading(true);
    setError('');
    const cached = !hasContent.current && user?.id
      ? await readNativeEntitySnapshot<NativeTaskDetailSnapshot>(
        'task-details',
        user.id,
        taskId,
        Number.MAX_SAFE_INTEGER,
      )
      : null;
    if (!isCurrent()) return;
    if (cached && cached.data.task.id === taskId) {
      hasContent.current = true;
      setTask(cached.data.task);
      setComments(cached.data.comments || []);
      setStatusLog(cached.data.statusLog || []);
      setStatusLogError('');
      setCachedAt(cached.savedAt);
      if (mode === 'initial') setLoading(false);
    }
    if (offlineMode) {
      if (!hasContent.current) {
        setError('Нет подключения и сохранённой копии задачи. Откройте её один раз при наличии сети.');
      }
      setLoading(false);
      setRefreshing(false);
      loadInProgress.current = false;
      return;
    }
    try {
      const nextTask = await getTask(taskId);
      if (!isCurrent()) return;
      hasContent.current = true;
      setTask(nextTask);
      setCachedAt(0);
      setStatusLogError('');
      const loadStatus = async () => {
        try {
          const nextStatusLog = await getTaskStatusLog(taskId);
          if (!isCurrent()) return;
          setStatusLog(nextStatusLog);
        } catch (cause) {
          if (!isCurrent()) return;
          // Keep the last good log: clearing it would also write an empty
          // offline snapshot and erase the cached history permanently.
          setStatusLogError(formatApiError(cause, 'Не удалось загрузить историю статусов.'));
        }
      };
      const loadComments = async () => {
        if (nextTask.capabilities?.can_open_discussion) {
          setComments([]);
          return;
        }
        try {
          const nextComments = await getTaskComments(taskId);
          if (!isCurrent()) return;
          setComments(nextComments);
          void markTaskCommentsSeen(taskId).catch(() => undefined);
        } catch (cause) {
          if (!isCurrent()) return;
          // Same rule for comments: a failed refresh keeps the previous list.
          setError(formatApiError(cause, 'Не удалось загрузить комментарии.'));
        }
      };
      await Promise.all([loadStatus(), loadComments()]);
    } catch (cause) {
      if (!isCurrent()) return;
      setError(formatApiError(cause, hasContent.current
        ? 'Показана сохранённая копия. Не удалось обновить задачу.'
        : 'Не удалось открыть задачу.'));
    } finally {
      if (isCurrent()) {
        loadInProgress.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [allowed, offlineMode, taskId, user?.id]);

  useEffect(() => {
    if (allowed && taskId) void loadTask();
  }, [allowed, loadTask, taskId]);

  useFocusedRealtimeRefresh({
    enabled: allowed && !offlineMode && !!taskId,
    refresh: () => { void loadTask('silent'); },
    subscribe: useCallback((refresh: () => void) => [
      hubRealtimeSocket.onTaskChanged((event) => {
        const envelope = event && typeof event === 'object' ? event as { payload?: unknown } : {};
        const payload = envelope.payload && typeof envelope.payload === 'object'
          ? envelope.payload as Record<string, unknown>
          : {};
        const changedTaskId = String(payload.task_id || '').trim();
        if (changedTaskId && changedTaskId !== String(taskId)) return;
        refresh();
      }),
    ], [taskId]),
  });

  useEffect(() => {
    if (!allowed || offlineMode || !taskId) {
      setPresencePeers([]);
      return undefined;
    }
    const release = hubRealtimeSocket.watchTaskPresence(taskId, (event) => {
      const envelope = event && typeof event === 'object'
        ? event as { type?: string; payload?: unknown }
        : {};
      const payload = envelope.payload && typeof envelope.payload === 'object'
        ? envelope.payload as Record<string, unknown>
        : {};
      if (String(payload.task_id || '') !== String(taskId)) return;
      if (envelope.type === 'tasks.presence.snapshot') {
        setPresencePeers([]);
        return;
      }
      const collaborator = payload.collaborator && typeof payload.collaborator === 'object'
        ? payload.collaborator as Record<string, unknown>
        : {};
      const connectionId = String(payload.connection_id || collaborator.connection_id || '').trim();
      if (!connectionId) return;
      setPresencePeers((current) => {
        if (envelope.type === 'tasks.presence.left') {
          return current.filter((peer) => peer.connection_id !== connectionId);
        }
        const next: TaskPresencePeer = {
          id: Number(collaborator.id || 0) || undefined,
          username: String(collaborator.username || ''),
          full_name: String(collaborator.full_name || ''),
          connection_id: connectionId,
          seenAt: Date.now(),
        };
        return [...current.filter((peer) => peer.connection_id !== connectionId), next];
      });
    });
    const timer = setInterval(() => {
      const oldestAllowed = Date.now() - 80_000;
      setPresencePeers((current) => current.filter((peer) => peer.seenAt >= oldestAllowed));
    }, 20_000);
    return () => {
      clearInterval(timer);
      release();
      setPresencePeers([]);
    };
  }, [allowed, offlineMode, taskId]);

  useEffect(() => {
    if (!allowed || !task || task.id !== taskId || loadInProgress.current || offlineMode || loading || refreshing || !user?.id) return;
    void writeNativeEntitySnapshot<NativeTaskDetailSnapshot>('task-details', user.id, taskId, {
      task,
      comments,
      statusLog,
    });
  }, [allowed, comments, loading, offlineMode, refreshing, statusLog, task, taskId, user?.id]);

  const canDeleteTask = Boolean(
    task?.id
      && String(task.integration_kind || '').trim().toLowerCase() !== 'transfer_act_upload'
      && (
        String(user?.role || '').trim().toLowerCase() === 'admin'
        || Number(task.created_by_user_id) === Number(user?.id)
      ),
  );

  const copyTaskLink = useCallback(async () => {
    if (!task?.id) return;
    try {
      await Clipboard.setStringAsync(`${HUB_WEB_ORIGIN}/tasks?task=${encodeURIComponent(task.id)}`);
      setMessage('Ссылка на задачу скопирована.');
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось скопировать ссылку.'));
    }
  }, [task?.id]);

  const confirmDeleteTask = useCallback(async () => {
    if (!task?.id || !canDeleteTask || deleteBusy || offlineMode) return;
    setDeleteBusy(true);
    setError('');
    try {
      await deleteTask(task.id);
      setDeleteConfirmOpen(false);
      router.replace('/(shell)/tasks' as never);
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось удалить задачу.'));
    } finally {
      setDeleteBusy(false);
    }
  }, [canDeleteTask, deleteBusy, offlineMode, task?.id]);

  const actions = getTaskActions(task?.capabilities);
  const reviewing = Boolean(task?.capabilities?.can_review);
  const primaryActions = reviewing
    ? actions.filter(action => action.key === 'approve' || action.key === 'reject').reverse()
    : actions.slice(0, 1);
  const otherActions = actions.filter(action => !primaryActions.includes(action));
  const reviewingResult = pendingAction?.key === 'approve' || pendingAction?.key === 'reject';
  const actionChanged = pendingAction && (!actions.some(item => item.key === pendingAction.key)
    || (reviewingResult && pendingAction.reportId !== task?.latest_report?.id));
  const confirmDisabled = Boolean(actionBusy || offlineMode || actionChanged || (reviewingResult && cachedAt)
    || (pendingAction?.key === 'submit' && fileBusy));

  const chooseAction = (action: TaskAction) => {
    setActionsOpen(false);
    setPendingAction({ ...action, reportId: task?.latest_report?.id });
    setActionComment('');
    setActionFile(null);
    setError('');
    setMessage('');
  };

  const executeAction = async () => {
    if (!task || !pendingAction || submitting.current || confirmDisabled) return;
    const comment = actionComment.trim();
    if (pendingAction.commentRequired && !comment) {
      setError('Для возврата на доработку укажите комментарий.');
      return;
    }
    submitting.current = true;
    setActionBusy(true);
    setError('');
    try {
      let updated: HubTask;
      switch (pendingAction.key) {
        case 'start':
          updated = await startTask(task.id);
          break;
        case 'submit':
          updated = await submitTask(task.id, comment, actionFile);
          break;
        case 'approve':
          updated = await reviewTask(task.id, 'approve', comment);
          break;
        case 'reject':
          updated = await reviewTask(task.id, 'reject', comment);
          break;
        case 'complete':
          updated = await completeTask(task.id, comment);
          break;
        case 'reopen':
          updated = await reopenTask(task.id);
          break;
      }
      applyUpdatedTask(updated);
      setPendingAction(null);
      setActionComment('');
      setActionFile(null);
      // A transition writes a status-log entry and stores the action comment —
      // refetch both instead of waiting for the websocket to catch up.
      void loadTask('refresh');
      setMessage(actionSuccessMessage(pendingAction.key));
    } catch (cause) {
      const actionError = formatApiError(cause, 'Не удалось изменить состояние задачи.');
      await loadTask('refresh');
      setError(actionError);
    } finally {
      submitting.current = false;
      setActionBusy(false);
    }
  };

  const openEdit = useCallback(() => {
    if (!task) return;
    const priority = TASK_PRIORITY_OPTIONS.some((item) => item.value === task.priority)
      ? task.priority as 'low' | 'normal' | 'high' | 'urgent'
      : 'normal';
    const visibility = ['department', 'department_managers'].includes(String(task.visibility_scope || ''))
      ? task.visibility_scope as 'department' | 'department_managers'
      : 'private';
    const assigneeIds = [...new Set((Array.isArray(task.assignee_user_ids)
      ? task.assignee_user_ids
      : [task.assignee_user_id])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0))];
    const observerIds = (Array.isArray(task.observer_user_ids) ? task.observer_user_ids : [])
      .map(Number).filter((id) => Number.isInteger(id) && id > 0);
    const controllerId = Number(task.controller_user_id || 0) || null;
    const emailReminder = task.email_deadline_remind_hours == null ? '' : String(task.email_deadline_remind_hours);
    const baseline = {
      title: String(task.title || ''),
      description: String(task.description || ''),
      dueDate: taskDueDateInput(task.due_at),
      priority,
      protocolDate: String(task.protocol_date || '').slice(0, 10),
      assigneeIds: [...assigneeIds].sort((a, b) => a - b),
      controllerId,
      observerIds: [...observerIds].sort((a, b) => a - b),
      projectId: String(task.project_id || ''),
      objectId: String(task.object_id || ''),
      departmentId: String(task.department_id || ''),
      visibility,
      emailReminder,
    };
    editBaselineRef.current = baseline;
    setEditTitle(baseline.title);
    setEditDescription(baseline.description);
    setEditDueDate(baseline.dueDate);
    setEditPriority(priority);
    setEditProtocolDate(baseline.protocolDate);
    setEditAssigneeIds(assigneeIds);
    setEditControllerId(controllerId);
    setEditObserverIds(observerIds);
    setEditProjectId(baseline.projectId);
    setEditObjectId(baseline.objectId);
    setEditDepartmentId(baseline.departmentId);
    setEditVisibility(visibility);
    setEditEmailReminder(emailReminder);
    setEditDirectoryQuery('');
    setEditOpen(true);
    setError('');
    setEditMetaLoading(true);
    void Promise.all([
      searchTaskAssignees('', 100),
      searchTaskControllers('', 100),
      getTaskProjects(),
      getTaskObjects(),
      // GET /departments requires settings.read/departments.manage — without it
      // the request returns 403 and must not take down the other directories.
      canReadDepartments ? listDepartments() : Promise.resolve([]),
    ]).then(([assignees, controllers, projects, objects, departments]) => {
      setEditAssignees(assignees);
      setEditControllers(controllers);
      setEditProjects(projects);
      setEditObjects(objects);
      setEditDepartments(departments);
    }).catch((cause) => {
      setError(formatApiError(cause, 'Не удалось загрузить справочники для редактирования задачи.'));
    }).finally(() => setEditMetaLoading(false));
  }, [canReadDepartments, task]);

  const searchPeople = editOpen && allowed && !offlineMode;
  const assigneeSearch = useTaskPeopleSearch(editAssignees, editDirectoryQuery, searchTaskAssignees, searchPeople);
  const controllerSearch = useTaskPeopleSearch(editControllers, editDirectoryQuery, searchTaskControllers, searchPeople);

  const editProjectObjects = useMemo(
    () => editObjects.filter((item) => !editProjectId || String(item.project_id) === editProjectId),
    [editObjects, editProjectId],
  );

  const saveEdit = useCallback(async () => {
    if (!task || editBusy || offlineMode) return;
    const title = editTitle.trim();
    if (!title) {
      setError('Укажите название задачи.');
      return;
    }
    if (!editAssigneeIds.length) {
      setError('Выберите хотя бы одного исполнителя.');
      return;
    }
    let dueAt: string | null;
    try {
      // The form is date-only: an untouched date must keep the server's exact
      // timestamp (web-created tasks carry a real time, normalizeDueDate would
      // silently rewrite it to 18:00).
      dueAt = editDueDate === taskDueDateInput(task?.due_at)
        ? (task?.due_at ?? null)
        : normalizeDueDate(editDueDate);
    } catch (cause) {
      setError(formatApiError(cause, 'Проверьте срок задачи.'));
      return;
    }
    const protocolDate = editProtocolDate.trim();
    if (protocolDate && !/^\d{4}-\d{2}-\d{2}$/.test(protocolDate)) {
      setError('Укажите дату протокола в формате ГГГГ-ММ-ДД.');
      return;
    }
    // Empty field = explicit clear (server stores null → default reminder),
    // 0 = "never remind". Backend accepts 0–168 only.
    const reminder = editEmailReminder.trim() === '' ? null : Number(editEmailReminder);
    if (reminder !== null && (!Number.isInteger(reminder) || reminder < 0 || reminder > 168)) {
      setError('Напоминание должно быть целым числом от 0 до 168 часов.');
      return;
    }
    // Only fields the user actually changed are sent — the backend applies
    // whatever keys arrive, so a full payload would silently roll back a
    // colleague's parallel edits to the other fields.
    const baseline = editBaselineRef.current;
    const idsEqual = (a: number[], b: number[]) => a.length === b.length && a.every((id, index) => id === b[index]);
    const payload: TaskUpdatePayload = {};
    if (!baseline || editTitle !== baseline.title) payload.title = title;
    if (!baseline || editDescription !== baseline.description) payload.description = editDescription.trim();
    if (!baseline || editDueDate !== baseline.dueDate) payload.due_at = dueAt;
    if (!baseline || editPriority !== baseline.priority) payload.priority = editPriority;
    if (!baseline || protocolDate !== baseline.protocolDate) payload.protocol_date = protocolDate || undefined;
    if (!baseline || !idsEqual([...editAssigneeIds].sort((a, b) => a - b), baseline.assigneeIds)) {
      payload.assignee_user_ids = editAssigneeIds;
    }
    if (!baseline || editControllerId !== baseline.controllerId) payload.controller_user_id = editControllerId;
    if (!baseline || !idsEqual([...editObserverIds].sort((a, b) => a - b), baseline.observerIds)) {
      payload.observer_user_ids = editObserverIds;
    }
    const departmentChanged = !baseline || editDepartmentId !== baseline.departmentId;
    const visibilityChanged = !baseline || editVisibility !== baseline.visibility;
    if (!baseline || editProjectId !== baseline.projectId) payload.project_id = editProjectId || undefined;
    if (!baseline || editObjectId !== baseline.objectId) payload.object_id = editObjectId || null;
    if (departmentChanged) payload.department_id = editDepartmentId || null;
    if (departmentChanged || visibilityChanged) payload.visibility_scope = editDepartmentId ? editVisibility : 'private';
    if (!baseline || editEmailReminder !== baseline.emailReminder) payload.email_deadline_remind_hours = dueAt ? reminder : undefined;
    if (!Object.keys(payload).length) {
      setEditOpen(false);
      setMessage('Изменений нет.');
      return;
    }
    setEditBusy(true);
    setError('');
    try {
      const updated = await updateTask(task.id, payload);
      applyUpdatedTask(updated);
      setEditOpen(false);
      setMessage('Задача обновлена.');
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось сохранить задачу.'));
    } finally {
      setEditBusy(false);
    }
  }, [editAssigneeIds, editBusy, editControllerId, editDepartmentId, editDescription, editDueDate, editEmailReminder, editObjectId, editObserverIds, editPriority, editProjectId, editProtocolDate, editTitle, editVisibility, offlineMode, task]);

  const saveChecklist = useCallback(async (items: TaskChecklistItem[], successMessage: string): Promise<boolean> => {
    if (!task || checklistBusy || offlineMode) return false;
    setChecklistBusy(true);
    setError('');
    try {
      const updated = await updateTask(task.id, { checklist_items: items });
      applyUpdatedTask(updated);
      setMessage(successMessage);
      return true;
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось обновить чек-лист.'));
      return false;
    } finally {
      setChecklistBusy(false);
    }
  }, [checklistBusy, offlineMode, task]);

  const addChecklistItem = useCallback(() => {
    const text = checklistText.trim();
    if (!task || !text) return;
    const current = Array.isArray(task.checklist_items) ? task.checklist_items : [];
    // The input is cleared only when the item it holds was actually added —
    // toggling or removing an existing item must not eat half-typed text.
    void saveChecklist([
      ...current,
      { id: `mobile-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text, done: false },
    ], 'Пункт добавлен.').then((saved) => { if (saved) setChecklistText(''); });
  }, [checklistText, saveChecklist, task]);

  const toggleChecklistItem = useCallback((item: TaskChecklistItem) => {
    if (!task) return;
    const current = Array.isArray(task.checklist_items) ? task.checklist_items : [];
    void saveChecklist(current.map((candidate) => candidate.id === item.id
      ? { ...candidate, done: !candidate.done }
      : candidate), item.done ? 'Пункт снова открыт.' : 'Пункт выполнен.');
  }, [saveChecklist, task]);

  const removeChecklistItem = useCallback((item: TaskChecklistItem) => {
    if (!task) return;
    const current = Array.isArray(task.checklist_items) ? task.checklist_items : [];
    void saveChecklist(current.filter((candidate) => candidate.id !== item.id), 'Пункт удалён.');
  }, [saveChecklist, task]);

  const chooseActionFile = useCallback(async () => {
    if (actionBusy || fileBusy || offlineMode) return;
    setFileBusy(true);
    setError('');
    try {
      // Cancel returns null — keep the previously picked file.
      const picked = await pickNativeTaskFile();
      if (picked) setActionFile(picked);
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось выбрать файл отчёта.'));
    } finally {
      setFileBusy(false);
    }
  }, [actionBusy, fileBusy, offlineMode]);

  const uploadAttachment = useCallback(async () => {
    if (!task || fileBusy || offlineMode) return;
    setFileBusy(true);
    setError('');
    try {
      const picked = await pickNativeTaskFile();
      if (!picked) return;
      await uploadTaskAttachment(task.id, picked);
      await loadTask('refresh');
      setMessage('Файл прикреплён к задаче.');
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось прикрепить файл.'));
    } finally {
      setFileBusy(false);
    }
  }, [fileBusy, loadTask, offlineMode, task]);

  const removeAttachment = useCallback((attachment: TaskAttachment) => {
    if (!task || fileBusy || offlineMode) return;
    Alert.alert('Удалить файл?', `«${attachment.file_name}» будет удалён из задачи без возможности восстановления.`, [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Удалить',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setFileBusy(true);
            setError('');
            try {
              await deleteTaskAttachment(task.id, attachment.id);
              await loadTask('refresh');
              setMessage('Файл удалён из задачи.');
            } catch (cause) {
              setError(formatApiError(cause, 'Не удалось удалить файл.'));
            } finally {
              setFileBusy(false);
            }
          })();
        },
      },
    ]);
  }, [fileBusy, loadTask, offlineMode, task]);

  const openAttachment = useCallback(async (attachment: TaskAttachment) => {
    if (!task || fileBusy || offlineMode) return;
    setFileBusy(true);
    setError('');
    try {
      const file = await downloadNativeTaskAttachment(task.id, attachment);
      await openNativeFile(file, attachment.file_mime);
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось открыть файл задачи.'));
    } finally {
      setFileBusy(false);
    }
  }, [fileBusy, offlineMode, task]);

  const openReport = async (report: TaskReport) => {
    if (offlineMode || fileBusy) return;
    setError('');
    setFileBusy(true);
    try {
      const file = await downloadNativeTaskReport(report);
      await openNativeFile(file, report.file_mime);
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось открыть файл отчёта.'));
    } finally {
      setFileBusy(false);
    }
  };

  const onCommentSent = (created: TaskComment) => {
    setComments((current) => [...current, created]);
    setTask((current) => current ? {
      ...current,
      comments_count: Number(current.comments_count || 0) + 1,
    } : current);
    setMessage('Комментарий добавлен.');
  };

  const openRelatedTask = (relatedTaskId: string) => {
    router.push({ pathname: '/(shell)/tasks/[taskId]', params: { taskId: relatedTaskId, fromTaskId: taskId } } as never);
  };

  const openSubtaskCreate = () => {
    if (!task || offlineMode) return;
    router.push({
      pathname: '/(shell)/tasks/create',
      params: { parentTaskId: task.id, parentTitle: String(task.title || '') },
    } as never);
  };

  if (!allowed) {
    return (
      <AccountScreenScaffold title="Задача" tokens={tokens} onBack={goBack}>
        <AccountSectionCard tokens={tokens} title="Нет доступа" description="Нужно право tasks.read.">
          {null}
        </AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  if (!taskId) {
    return (
      <AccountScreenScaffold title="Задача" tokens={tokens} onBack={goBack}>
        <Text accessibilityRole="alert" style={{ color: tokens.error }}>Не указан идентификатор задачи.</Text>
      </AccountScreenScaffold>
    );
  }

  const showComments = detailTab === 'discussion' && !task?.capabilities?.can_open_discussion;
  const thread = detailTab === 'discussion' && task?.capabilities?.can_open_discussion;
  const transfer = task && transferActInfo(task);
  const reminder = transfer && task?.integration_payload;
  const signedActReminderId = reminder?.reminder_id && (signedActs.length || transfer?.completed)
    && !offlineMode && !cachedAt && hasPermission('database.write') ? reminder.reminder_id : undefined;
  const actTarget = hasPermission('database.write') && task?.id === taskId && !cachedAt ? transfer?.target : null;
  const files = task?.attachments ?? [];
  const menuFile = fileMenuId ? files.find(file => file.id === fileMenuId) : undefined;
  const fileTerm = fileQuery.trim().toLowerCase();
  const visibleFiles = detailTab === 'files' && fileTerm
    ? files.filter(file => `${taskDocumentName(file)} ${file.file_name} ${file.uploaded_by_username || ''}`.toLowerCase().includes(fileTerm))
    : files;
  const checklist = task?.checklist_items ?? [];
  const checked = checklist.filter(item => item.done).length;
  const showReport = reviewing || task?.status === 'review';
  const statusColor = task?.status === 'done' ? tokens.success : task?.status === 'in_progress' ? tokens.warning : accent;
  const compact = width / fontScale < 355;
  const warning = task ? openSubtasksWarning(task) : '';
  return (
    <AccountScreenScaffold
      title={reviewing ? (compact ? 'Проверка' : 'Проверка результата') : 'Задача'}
      tokens={tokens}
      scroll={false}
      onBack={goBack}
      rightAction={(
        task ? (
          <Pressable testID="native-task-actions-more" accessibilityRole="button" accessibilityLabel="Действия задачи"
            onPress={() => setActionsOpen(true)} style={styles.headerAction}>
            <MaterialCommunityIcons name="dots-horizontal" size={25} color={tokens.iconPrimary} />
          </Pressable>
        ) : null
      )}
    >
      {task ? (
        <SlidingTabs
          options={[['overview', 'Задача'], ['discussion', 'Обсуждение'], ['files', transfer ? 'Файлы' : `Файлы · ${files.length}`]] as const}
          selected={detailTab} onSelect={setDetailTab} testIDPrefix="native-task-tab"
          style={[styles.tabBar, { backgroundColor: tokens.panelSolid }]} tabStyle={styles.tab} labelStyle={styles.tabLabel}
          highlight={tokens.accentSoft} radius={14} activeColor={accent} textColor={tokens.textSecondary}
        />
      ) : null}
      {thread ? (
        NATIVE_CHAT_ENABLED ? <TaskDiscussion onBack={goBack} key={`${user?.id}:${taskId}`} taskId={taskId} userId={Number(user?.id)} offline={offlineMode} tokens={tokens} />
          : <Text style={{ color: tokens.textSecondary }}>Чат отключён в этой сборке.</Text>
      ) : <KeyboardAvoidingView
        testID="native-task-detail-keyboard-host"
        style={styles.flex}
        {...chatKeyboardAvoidingProps()}
      >
      <View testID={task ? 'native-task-detail-body' : undefined} style={[styles.flex, { paddingBottom: bottomInset }]}>
      {loading && !task ? (
        <AccountLoading tokens={tokens} />
      ) : !task ? (
        <View style={styles.emptyState}>
          <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>
            {error || 'Задача не найдена.'}
          </Text>
          <Pressable
            onPress={() => { void loadTask(); }}
            accessibilityRole="button"
            style={[styles.retryButton, { borderColor: tokens.border }]}
          >
            <Text style={{ color: tokens.accentText, fontWeight: '800' }}>Повторить</Text>
          </Pressable>
        </View>
      ) : (
        <>
          <FlatList
            testID="native-task-content-list"
            data={showComments ? comments : []}
            keyExtractor={(comment) => String(comment.id)}
            initialNumToRender={10}
            maxToRenderPerBatch={10}
            windowSize={7}
            renderItem={({ item: comment }) => (
              <View style={[styles.comment, comment.user_id && comment.user_id === user?.id
                ? { alignSelf: 'flex-end', backgroundColor: tokens.selected, borderBottomRightRadius: 4 }
                : { alignSelf: 'flex-start', backgroundColor: tokens.panelSolid, borderBottomLeftRadius: 4 }]}>
                <Text style={[styles.commentAuthor, { color: accent }]}>{commentAuthor(comment)}</Text>
                <Text selectable style={[styles.commentBody, { color: tokens.textPrimary }]}>{comment.body}</Text>
                {comment.created_at ? <Text style={[styles.commentDate, { color: tokens.textSecondary, textAlign: 'right' }]}>{formatTaskDate(comment.created_at)}</Text> : null}
              </View>
            )}
            style={styles.flex}
            contentContainerStyle={[styles.content, { paddingBottom: 12 }]}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            refreshing={refreshing}
            onRefresh={offlineMode ? undefined : () => { void loadTask('refresh'); }}
            ListHeaderComponent={<View style={styles.content}>
            {offlineMode ? (
              <Text accessibilityRole="alert" style={[styles.offlineText, { color: tokens.warning }]}>
                Автономный режим: действия и комментарии отключены.{cachedAt ? ` Копия от ${formatNativeSnapshotSavedAt(cachedAt)}.` : ''}
              </Text>
            ) : null}
            {error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
            {message ? (
              <Text accessibilityLiveRegion="polite" style={[styles.message, { color: tokens.success }]}>{message}</Text>
            ) : null}

            {detailTab === 'overview' ? <View style={[styles.hero, { backgroundColor: tokens.panelSolid }]}>
              {task.parent ? (
                <NativeTaskParentLink parent={task.parent} tokens={tokens} onOpen={openRelatedTask} />
              ) : null}
              <View style={styles.badgeRow}>
                <TaskStatusMotion taskId={task.id} status={task.status} color={statusColor}>
                  <TaskBadge label={taskStatusLabel(task.status)} color={statusColor} tokens={tokens} />
                </TaskStatusMotion>
                <TaskBadge label={taskPriorityLabel(task.priority)} color={task.priority === 'urgent' ? tokens.error : task.priority === 'high' ? tokens.warning : tokens.textSecondary} tokens={tokens} />
                {task.is_overdue ? <TaskBadge label="Просрочена" color={tokens.error} tokens={tokens} /> : null}
              </View>
              <TaskTitle key={`${width}:${fontScale}:${task.title}`} title={task.title || 'Задача'} tokens={tokens} />
              <View style={styles.metaRow}>
                <MaterialCommunityIcons name="calendar-clock-outline" size={19} color={task.is_overdue ? tokens.error : tokens.iconMuted} />
                <Text style={[styles.metaText, { color: task.is_overdue ? tokens.error : tokens.textPrimary }]}>{formatTaskDate(task.due_at)}</Text>
              </View>
              {task.project_name || task.object_name ? (
                <View style={styles.metaRow}>
                  <MaterialCommunityIcons name="folder-outline" size={19} color={tokens.iconMuted} />
                  <Text style={[styles.flex, { color: tokens.textSecondary }]}>{[task.project_name, task.object_name].filter(Boolean).join(' · ')}</Text>
                </View>
              ) : null}
              {detailTab === 'overview' && !showReport ? (
                <Text selectable style={[styles.description, { color: tokens.textPrimary }]}>
                  {String(task.description || '').trim() || 'Описание задачи не заполнено.'}
                </Text>
              ) : null}
              {presencePeers.filter((peer) => Number(peer.id || 0) !== Number(user?.id || 0)).length ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.presence, { color: tokens.textSecondary }]}
                >
                  Сейчас смотрят: {Array.from(new Set(
                    presencePeers
                      .filter((peer) => Number(peer.id || 0) !== Number(user?.id || 0))
                      .map((peer) => String(peer.full_name || peer.username || 'Пользователь').trim()),
                  )).join(', ')}
                </Text>
              ) : null}

            </View> : <Text numberOfLines={2} style={[styles.sheetTitle, { color: tokens.textPrimary }]}>{task.title}</Text>}

            {transfer && detailTab !== 'discussion' ? (
              <AccountSectionCard tokens={tokens} title="Акты перемещения">
                <Text style={{ color: tokens.textSecondary }}>
                  {transfer.pending == null ? 'Обновите задачу для проверки статуса.' : `Загружено: ${transfer.completed} · Осталось: ${transfer.pending}`}
                </Text>
                {transfer.pending != null ? <ProgressTrack tokens={tokens} value={100 * transfer.completed / Math.max(1, transfer.completed + transfer.pending)} /> : null}
                {actTarget ? (
                  <Pressable testID="native-task-upload-signed-act" accessibilityRole="button" disabled={offlineMode || fileBusy}
                    onPress={() => setActOpen(true)}
                    style={[styles.actionButton, { backgroundColor: tokens.primary, opacity: offlineMode || fileBusy ? 0.5 : 1 }]}>
                    <MaterialCommunityIcons name="file-sign" color="#fff" size={22} />
                    <Text style={styles.confirmLabel}>Загрузить подписанный акт</Text>
                  </Pressable>
                ) : transfer.pending && transfer.pending > 0 ? (
                  <Text style={{ color: tokens.textSecondary }}>{cachedAt ? 'Для загрузки обновите задачу при наличии сети.' : 'Загрузка недоступна для этой задачи или роли.'}</Text>
                ) : null}
              </AccountSectionCard>
            ) : null}
            {detailTab === 'overview' ? <>
            {showReport ? <>
              <TaskResult report={task.latest_report} tokens={tokens} offline={offlineMode} busy={fileBusy} onOpen={openReport} />
              {warning ? <Text style={[styles.warning, { color: tokens.warning, backgroundColor: tokens.warningSoft }]}>{warning}</Text> : null}
              <TaskSection title="Описание задачи" icon="text-box-outline" tokens={tokens}>
                <Text selectable style={[styles.description, { color: tokens.textPrimary }]}>
                  {String(task.description || '').trim() || 'Описание задачи не заполнено.'}
                </Text>
              </TaskSection>
            </> : null}
            <TaskPeople task={task} tokens={tokens} />
            <TaskSection
              tokens={tokens}
              icon="format-list-checks"
              title={`Чек-лист · ${checked}/${checklist.length}`}
              progress={{ done: checked, total: checklist.length }}
            >
              {!task.capabilities?.can_update_checklist ? <Text style={{ color: tokens.textSecondary }}>Чек-лист доступен только для просмотра.</Text> : null}
              {(task.checklist_items || []).length ? (task.checklist_items || []).map((item) => (
                <View key={item.id} style={[styles.checklistRow, { borderColor: tokens.borderSoft }]}>
                  <Pressable
                    testID={`native-task-checklist-toggle-${item.id}`}
                    onPress={() => toggleChecklistItem(item)}
                    disabled={!task.capabilities?.can_update_checklist || checklistBusy || offlineMode}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: item.done, disabled: !task.capabilities?.can_update_checklist || checklistBusy || offlineMode }}
                    style={styles.checklistMain}
                  >
                    <MaterialCommunityIcons name={item.done ? 'checkbox-marked-circle' : 'checkbox-blank-circle-outline'} size={23} color={item.done ? tokens.success : tokens.iconMuted} />
                    <Text style={[styles.checklistText, { color: tokens.textPrimary, textDecorationLine: item.done ? 'line-through' : 'none' }]}>{item.text}</Text>
                  </Pressable>
                  {task.capabilities?.can_update_checklist ? (
                    <Pressable
                      testID={`native-task-checklist-remove-${item.id}`}
                      onPress={() => removeChecklistItem(item)}
                      disabled={checklistBusy || offlineMode}
                      accessibilityRole="button"
                      accessibilityLabel={`Удалить пункт: ${item.text}`}
                      style={styles.inlineIconButton}
                    >
                      <MaterialCommunityIcons name="close" size={20} color={tokens.error} />
                    </Pressable>
                  ) : null}
                </View>
              )) : <Text style={{ color: tokens.textSecondary }}>Пунктов пока нет.</Text>}
              {task.capabilities?.can_update_checklist ? (
                <View style={styles.addRow}>
                  <TextInput
                    testID="native-task-checklist-input"
                    value={checklistText}
                    onChangeText={setChecklistText}
                    onSubmitEditing={addChecklistItem}
                    editable={!checklistBusy && !offlineMode}
                    maxLength={500}
                    placeholder="Новый пункт"
                    placeholderTextColor={tokens.textTertiary}
                    accessibilityLabel="Новый пункт чек-листа"
                    style={[styles.addInput, { color: tokens.textPrimary, borderColor: tokens.border }]}
                  />
                  <Pressable
                    testID="native-task-checklist-add"
                    onPress={addChecklistItem}
                    disabled={checklistBusy || offlineMode || !checklistText.trim()}
                    accessibilityRole="button"
                    accessibilityLabel="Добавить пункт чек-листа"
                    accessibilityState={{ disabled: checklistBusy || offlineMode || !checklistText.trim() }}
                    style={[styles.addButton, { backgroundColor: tokens.primary, opacity: checklistBusy || offlineMode || !checklistText.trim() ? 0.5 : 1 }]}
                  >
                    {checklistBusy ? <ActivityIndicator size="small" color="#fff" /> : <MaterialCommunityIcons name="plus" size={22} color="#fff" />}
                  </Pressable>
                </View>
              ) : null}
            </TaskSection>

            <NativeTaskSubtasksCard
              task={task}
              tokens={tokens}
              offlineMode={offlineMode}
              onOpenTask={openRelatedTask}
              onCreate={openSubtaskCreate}
            />

            <TaskSection tokens={tokens} icon="history" title={`История статусов (${statusLog.length})`}>
              {statusLogError ? (
                <Text accessibilityRole="alert" style={[styles.error, { color: tokens.warning }]}>{statusLogError}</Text>
              ) : null}
              {statusLog.length ? statusLog.map((item, index) => (
                <View key={String(item.id || `${item.changed_at || ''}-${index}`)} style={[styles.historyRow, { borderColor: tokens.borderSoft }]}>
                  <MaterialCommunityIcons name="history" size={20} color={tokens.accentText} />
                  <View style={styles.flex}>
                    <Text style={[styles.historyTitle, { color: tokens.textPrimary }]}>
                      {taskStatusLabel(item.old_status)} → {taskStatusLabel(item.new_status)}
                    </Text>
                    <Text style={[styles.fileMeta, { color: tokens.textSecondary }]}>
                      {String(item.changed_by_username || '').trim() || 'Система'} · {formatTaskDate(item.changed_at)}
                    </Text>
                  </View>
                </View>
              )) : !statusLogError ? (
                <Text style={{ color: tokens.textSecondary }}>Изменений статуса пока нет.</Text>
              ) : null}
            </TaskSection>

            </> : null}
            {detailTab === 'files' ? <>
            {files.length > 1 || signedActReminderId || fileQuery ? (
              <View style={[styles.fileSearch, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}>
                <MaterialCommunityIcons name="magnify" size={20} color={tokens.iconMuted} />
                <TextInput testID="native-task-file-search" value={fileQuery} onChangeText={setFileQuery}
                  placeholder={signedActReminderId ? 'Файл, автор или номер акта' : 'Имя файла или автор'}
                  accessibilityLabel="Поиск по файлам задачи" placeholderTextColor={tokens.textTertiary}
                  returnKeyType="search" autoCorrect={false} autoCapitalize="none"
                  style={[styles.fileSearchInput, { color: tokens.textPrimary }]} />
                {fileQuery ? (
                  <Pressable onPress={() => setFileQuery('')} accessibilityRole="button"
                    accessibilityLabel="Очистить поиск" style={styles.headerAction}>
                    <MaterialCommunityIcons name="close" size={18} color={tokens.iconMuted} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {signedActReminderId && reminder ? (
              <TaskSignedActs key={`${signedActReminderId}:${reminder.db_id}`} taskId={taskId}
                databaseId={reminder.db_id || undefined} reminderId={signedActReminderId} recent={signedActs} fileTerm={fileTerm}
                revision={transfer?.completed ?? 0} tokens={tokens} />
            ) : null}
            <AccountSectionCard tokens={tokens} title={`Документы · ${visibleFiles.length}`} description={task.capabilities?.can_upload_files ? 'До 20 МБ на файл.' : undefined}>
              {visibleFiles.length ? visibleFiles.map((attachment) => (
                <View key={attachment.id} style={[styles.fileRow, { borderColor: tokens.borderSoft }]}>
                  <Pressable
                    testID={`native-task-attachment-${attachment.id}`}
                    onPress={() => { void openAttachment(attachment); }}
                    disabled={fileBusy || offlineMode}
                    accessibilityRole="button"
                    accessibilityLabel={`Открыть файл ${taskDocumentName(attachment)}`}
                    accessibilityState={{ disabled: fileBusy || offlineMode }}
                    style={styles.fileOpen}
                  >
                    <FileBadge name={attachment.file_name} />
                    <View style={styles.flex}>
                      <Text numberOfLines={2} style={[styles.fileName, { color: tokens.textPrimary }]}>{taskDocumentName(attachment)}</Text>
                      <Text style={[styles.fileMeta, { color: tokens.textSecondary }]}>
                        {[attachment.scope === 'report' && 'Отчёт', taskFileSize(attachment.file_size), attachment.uploaded_by_username,
                          attachment.uploaded_at && formatTaskDate(attachment.uploaded_at)].filter(Boolean).join(' · ')}
                      </Text>
                    </View>
                    <MaterialCommunityIcons name="open-in-new" size={19} color={tokens.iconMuted} />
                  </Pressable>
                  {attachment.scope === 'transfer_act_generated' || canDeleteTaskAttachment(task, attachment, user) ? (
                    <Pressable
                      testID={`native-task-attachment-menu-${attachment.id}`}
                      onPress={() => setFileMenuId(attachment.id)}
                      disabled={fileBusy || offlineMode}
                      accessibilityRole="button"
                      accessibilityLabel={`Действия с файлом ${attachment.file_name}`}
                      accessibilityState={{ disabled: fileBusy || offlineMode }}
                      style={[styles.fileDelete, { opacity: fileBusy || offlineMode ? 0.4 : 1 }]}
                    >
                      <MaterialCommunityIcons name="dots-vertical" size={22} color={tokens.iconMuted} />
                    </Pressable>
                  ) : null}
                </View>
              )) : <Text style={{ color: tokens.textSecondary }}>{fileTerm ? 'Документы не найдены.' : 'Документов пока нет.'}</Text>}
              {task.capabilities?.can_upload_files ? (
                <Pressable
                  testID="native-task-attachment-upload"
                  onPress={() => { void uploadAttachment(); }}
                  disabled={fileBusy || offlineMode}
                  accessibilityRole="button"
                  accessibilityState={{ busy: fileBusy, disabled: fileBusy || offlineMode }}
                  style={[styles.uploadButton, { borderColor: tokens.primary, opacity: fileBusy || offlineMode ? 0.55 : 1 }]}
                >
                  {fileBusy ? <ActivityIndicator size="small" color={tokens.accentText} /> : <MaterialCommunityIcons name="paperclip" size={20} color={tokens.accentText} />}
                  <Text style={{ color: tokens.accentText, fontWeight: '800', flexShrink: 1 }}>Прикрепить файл</Text>
                </Pressable>
              ) : null}
            </AccountSectionCard>

            </> : null}
            {showComments ? (
              <AccountSectionCard tokens={tokens} title={`Комментарии (${comments.length})`}>
                {comments.length === 0 ? (
                  <Text style={{ color: tokens.textSecondary }}>Комментариев пока нет.</Text>
                ) : null}
              </AccountSectionCard>
            ) : null}
            </View>}
          />
          {detailTab === 'overview' && primaryActions.length ? (
            <View style={[styles.actions, { backgroundColor: tokens.panelSolid, flexDirection: compact ? 'column' : 'row' }]}>
              {primaryActions.map(action => {
                const reject = action.key === 'reject';
                const approve = action.key === 'approve';
                const backgroundColor = reject ? tokens.accentSoft : approve ? tokens.success : tokens.primary;
                const color = reject ? accent : approve && tokens.scheme === 'dark' ? tokens.pageBg : tokens.onPrimary;
                return (
                  <Pressable
                    key={action.key}
                    testID={`native-task-primary-${action.key}`}
                    disabled={offlineMode || actionBusy}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: offlineMode || actionBusy }}
                    onPress={() => chooseAction(action)}
                    style={({ pressed }) => [styles.actionButton, !compact && styles.flex, {
                      backgroundColor, opacity: offlineMode || actionBusy ? 0.5 : pressed ? 0.8 : 1,
                    }]}
                  >
                    <Text style={[styles.confirmLabel, { color }]}>{reject ? 'На доработку' : action.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </>
      )}
      {task && !task.capabilities?.can_open_discussion ? <NativeTaskCommentComposer
        taskId={taskId}
        userId={Number(user?.id)}
        visible={showComments}
        offlineMode={offlineMode}
        tokens={tokens}
        onSent={onCommentSent}
        onError={setError}
      /> : null}
      </View>
      </KeyboardAvoidingView>}
            {task && editOpen ? (<AccountSubpage visible title="Изменить задачу" tokens={tokens} onClose={() => { if (!editBusy) setEditOpen(false); }}
              footer={(
                <Pressable testID="native-task-edit-save" onPress={() => { void saveEdit(); }}
                  disabled={editBusy || offlineMode || !task.capabilities?.can_edit}
                  accessibilityRole="button" accessibilityState={{ busy: editBusy, disabled: editBusy || offlineMode || !task.capabilities?.can_edit }}
                  style={[styles.actionButton, { backgroundColor: tokens.primary, opacity: editBusy || offlineMode || !task.capabilities?.can_edit ? 0.55 : 1 }]}>
                  {editBusy ? <ActivityIndicator size="small" color={tokens.onPrimary} /> : null}
                  <Text style={styles.confirmLabel}>Сохранить изменения</Text>
                </Pressable>
              )}>
{error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
              <AccountSectionCard tokens={tokens}>
                <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>Название</Text>
                <TextInput
                  testID="native-task-edit-title"
                  value={editTitle}
                  onChangeText={setEditTitle}
                  maxLength={200}
                  accessibilityLabel="Название задачи"
                  style={[styles.input, { color: tokens.textPrimary, borderColor: tokens.border }]}
                />
                <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>Описание</Text>
                <TextInput
                  testID="native-task-edit-description"
                  value={editDescription}
                  onChangeText={setEditDescription}
                  maxLength={5_000}
                  multiline
                  accessibilityLabel="Описание задачи"
                  style={[styles.textArea, { color: tokens.textPrimary, borderColor: tokens.border }]}
                />
              </AccountSectionCard>
              <TaskSection testID="native-task-edit-dates" title="Срок и напоминание" hint={editDueDate || 'Без срока'} icon="calendar-blank-outline" tokens={tokens}>
                <NativeMailDateField testID="native-task-edit-picker" label="Календарь" value={editDueDate} onChange={setEditDueDate} tokens={tokens} />
                <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>Срок · ГГГГ-ММ-ДД</Text>
                <TextInput
                  testID="native-task-edit-due-date"
                  value={editDueDate}
                  onChangeText={(value) => setEditDueDate(value.slice(0, 10))}
                  placeholder="Без срока"
                  placeholderTextColor={tokens.textTertiary}
                  accessibilityLabel="Дата срока задачи"
                  style={[styles.input, { color: tokens.textPrimary, borderColor: tokens.border }]}
                />
                <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>Дата протокола · ГГГГ-ММ-ДД</Text>
                <TextInput
                  testID="native-task-edit-protocol-date"
                  value={editProtocolDate}
                  onChangeText={(value) => setEditProtocolDate(value.slice(0, 10))}
                  placeholder="Не изменять"
                  placeholderTextColor={tokens.textTertiary}
                  accessibilityLabel="Дата протокола задачи"
                  style={[styles.input, { color: tokens.textPrimary, borderColor: tokens.border }]}
                />
                <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>За сколько часов напомнить по почте</Text>
                <TextInput
                  testID="native-task-edit-email-reminder"
                  value={editEmailReminder}
                  onChangeText={(value) => setEditEmailReminder(value.replace(/\D/g, '').slice(0, 3))}
                  keyboardType="number-pad"
                  placeholder="Пусто — по умолчанию, 0 — не напоминать"
                  placeholderTextColor={tokens.textTertiary}
                  accessibilityLabel="Напоминание о сроке по электронной почте в часах"
                  style={[styles.input, { color: tokens.textPrimary, borderColor: tokens.border }]}
                />
              </TaskSection>
              <TaskSection title="Приоритет" icon="flag-outline" tokens={tokens} hint={taskPriorityLabel(editPriority)} testID="native-task-edit-priority">
                <View accessibilityRole="radiogroup" style={styles.chipRow}>
                  {TASK_PRIORITY_OPTIONS.map((option) => {
                    const selected = editPriority === option.value;
                    return (
                      <Pressable
                        key={option.value}
                        testID={`native-task-edit-priority-${option.value}`}
                        onPress={() => setEditPriority(option.value)}
                        accessibilityRole="radio"
                        accessibilityState={{ selected }}
                        style={[styles.chip, { backgroundColor: selected ? tokens.primary : tokens.actionBg, borderColor: selected ? tokens.primary : tokens.border }]}
                      >
                        <Text style={{ color: selected ? '#fff' : tokens.textPrimary, fontWeight: '800' }}>{option.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </TaskSection>
              {editMetaLoading ? <ActivityIndicator color={tokens.accentText} style={styles.editMetaLoading} /> : (
                  <>
                  <TaskSection title="Участники" hint={`Исполнители: ${editAssigneeIds.length}`} icon="account-group-outline" tokens={tokens} testID="native-task-edit-people">
                    <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>Поиск участников</Text>
                    <TextInput
                      testID="native-task-edit-user-search"
                      value={editDirectoryQuery}
                      onChangeText={setEditDirectoryQuery}
                      placeholder="ФИО, логин, отдел или должность"
                      placeholderTextColor={tokens.textTertiary}
                      accessibilityLabel="Поиск участников задачи"
                      style={[styles.input, { color: tokens.textPrimary, borderColor: tokens.border }]}
                    />

                    {assigneeSearch.pending || controllerSearch.pending ? <ActivityIndicator color={tokens.accentText} /> : null}
                    {assigneeSearch.failed || controllerSearch.failed ? (
                      <Text accessibilityRole="alert" style={{ color: tokens.error }}>Поиск на сервере недоступен. Показаны локальные совпадения.</Text>
                    ) : null}
                    <Text style={[styles.editGroupTitle, { color: tokens.textPrimary }]}>Исполнители</Text>
                    <View style={styles.editDirectoryList}>
                      <PeoplePage key={editDirectoryQuery} people={assigneeSearch.people} selected={editAssigneeIds} tokens={tokens}>
                        {(person) => {
                          const personId = Number(person.id);
                          const selected = editAssigneeIds.includes(personId);
                          return (
                            <Pressable
                              key={`assignee-${person.id}`}
                              testID={`native-task-edit-assignee-${person.id}`}
                              onPress={() => {
                                if (selected && editAssigneeIds.length === 1) return;
                                if (!selected) setEditAssignees(items => includeCandidate(items, person));
                                setEditAssigneeIds((current) => selected
                                  ? current.filter((id) => id !== personId)
                                  : [...current, personId]);
                                if (!selected) {
                                  setEditObserverIds((current) => current.filter((id) => id !== personId));
                                }
                              }}
                              accessibilityRole="checkbox"
                              accessibilityState={{ checked: selected, disabled: selected && editAssigneeIds.length === 1 }}
                              style={[styles.editDirectoryRow, { borderColor: selected ? tokens.selectedBorder : tokens.borderSoft, backgroundColor: selected ? tokens.selected : tokens.actionBg }]}
                            >
                              <MaterialCommunityIcons name={selected ? 'checkbox-marked-outline' : 'checkbox-blank-outline'} size={20} color={selected ? tokens.primary : tokens.iconMuted} />
                              <View style={styles.editDirectoryBody}>
                                <Text style={{ color: tokens.textPrimary, fontWeight: '800' }}>{person.full_name || person.username || person.id}</Text>
                                <Text style={{ color: tokens.textSecondary, fontSize: 12 }}>{[person.job_title, person.department].filter(Boolean).join(' · ') || person.username}</Text>
                              </View>
                            </Pressable>
                          );
                        }}
                      </PeoplePage>
                    </View>

                    <Text style={[styles.editGroupTitle, { color: tokens.textPrimary }]}>Контролёр</Text>
                    <View accessibilityRole="radiogroup" style={styles.editDirectoryList}>
                      <Pressable
                        testID="native-task-edit-controller-none"
                        onPress={() => setEditControllerId(null)}
                        accessibilityRole="radio"
                        accessibilityState={{ selected: editControllerId == null }}
                        style={[styles.editDirectoryRow, { borderColor: editControllerId == null ? tokens.selectedBorder : tokens.borderSoft, backgroundColor: editControllerId == null ? tokens.selected : tokens.actionBg }]}
                      >
                        <MaterialCommunityIcons name={editControllerId == null ? 'radiobox-marked' : 'radiobox-blank'} size={20} color={editControllerId == null ? tokens.primary : tokens.iconMuted} />
                        <Text style={{ color: tokens.textPrimary, fontWeight: '800' }}>Без контролёра</Text>
                      </Pressable>
                      <PeoplePage key={editDirectoryQuery} people={controllerSearch.people} selected={editControllerId == null ? [] : [editControllerId]} tokens={tokens}>
                        {(person) => {
                          const selected = editControllerId === Number(person.id);
                          return (
                            <Pressable
                              key={`controller-${person.id}`}
                              testID={`native-task-edit-controller-${person.id}`}
                              onPress={() => {
                                setEditControllers(items => includeCandidate(items, person));
                                setEditControllerId(Number(person.id));
                              }}
                              accessibilityRole="radio"
                              accessibilityState={{ selected }}
                              style={[styles.editDirectoryRow, { borderColor: selected ? tokens.selectedBorder : tokens.borderSoft, backgroundColor: selected ? tokens.selected : tokens.actionBg }]}
                            >
                              <MaterialCommunityIcons name={selected ? 'radiobox-marked' : 'radiobox-blank'} size={20} color={selected ? tokens.primary : tokens.iconMuted} />
                              <Text style={{ color: tokens.textPrimary, fontWeight: '800', flex: 1 }}>{person.full_name || person.username || person.id}</Text>
                            </Pressable>
                          );
                        }}
                      </PeoplePage>
                    </View>

                    <Text style={[styles.editGroupTitle, { color: tokens.textPrimary }]}>Наблюдатели</Text>
                    <View style={styles.editDirectoryList}>
                      <PeoplePage key={editDirectoryQuery} people={assigneeSearch.people} selected={editObserverIds} tokens={tokens}>
                        {(person) => {
                          const personId = Number(person.id);
                          const unavailable = editAssigneeIds.includes(personId);
                          const selected = !unavailable && editObserverIds.includes(personId);
                          return (
                            <Pressable
                              key={`observer-${person.id}`}
                              testID={`native-task-edit-observer-${person.id}`}
                              onPress={() => {
                                if (unavailable) return;
                                if (!selected) setEditAssignees(items => includeCandidate(items, person));
                                setEditObserverIds((current) => selected
                                  ? current.filter((id) => id !== personId)
                                  : [...current, personId]);
                              }}
                              accessibilityRole="checkbox"
                              accessibilityState={{ checked: selected, disabled: unavailable }}
                              style={[styles.editDirectoryRow, { borderColor: selected ? tokens.selectedBorder : tokens.borderSoft, backgroundColor: selected ? tokens.selected : tokens.actionBg }]}
                            >
                              <MaterialCommunityIcons name={selected ? 'checkbox-marked-outline' : 'checkbox-blank-outline'} size={20} color={selected ? tokens.primary : tokens.iconMuted} />
                              <Text style={{ color: tokens.textPrimary, fontWeight: '800', flex: 1 }}>{person.full_name || person.username || person.id}</Text>
                            </Pressable>
                          );
                        }}
                      </PeoplePage>
                    </View>

                  </TaskSection>
                  <TaskSection title="Проект и доступ" tokens={tokens} icon="folder-outline" testID="native-task-edit-access">
                    <TaskEditChoiceGroup
                      title="Проект"
                      testPrefix="native-task-edit-project"
                      items={editProjects.map((item) => ({ id: String(item.id), label: item.name }))}
                      value={editProjectId}
                      onChange={(value) => {
                        setEditProjectId(value);
                        if (!editObjects.some((item) => String(item.id) === editObjectId && String(item.project_id) === value)) setEditObjectId('');
                      }}
                      tokens={tokens}
                    />
                    <TaskEditChoiceGroup
                      title="Объект"
                      testPrefix="native-task-edit-object"
                      items={[{ id: '', label: 'Без объекта' }, ...editProjectObjects.map((item) => ({ id: String(item.id), label: item.name }))]}
                      value={editObjectId}
                      onChange={setEditObjectId}
                      tokens={tokens}
                    />
                    <TaskEditChoiceGroup
                      title="Отдел"
                      testPrefix="native-task-edit-department"
                      items={[{ id: '', label: 'Без отдела' }, ...editDepartments.map((item) => ({ id: String(item.id), label: item.name || String(item.id) }))]}
                      value={editDepartmentId}
                      onChange={(value) => {
                        setEditDepartmentId(value);
                        if (!value) setEditVisibility('private');
                      }}
                      tokens={tokens}
                    />
                    <TaskEditChoiceGroup
                      title="Видимость"
                      testPrefix="native-task-edit-visibility"
                      items={[
                        { id: 'private', label: 'Только участники' },
                        { id: 'department', label: 'Весь отдел' },
                        { id: 'department_managers', label: 'Руководители отдела' },
                      ]}
                      value={editDepartmentId ? editVisibility : 'private'}
                      onChange={(value) => setEditVisibility(value as 'private' | 'department' | 'department_managers')}
                      disabled={!editDepartmentId}
                      tokens={tokens}
                    />
                  </TaskSection>
                  </>
                )}
            </AccountSubpage>) : null}

            {task && menuFile && !offlineMode ? (
              <TaskSheet title="Действия с файлом" tokens={tokens} onClose={() => setFileMenuId('')}>
                <Text style={[styles.sheetTitle, { color: tokens.textPrimary }]}>{menuFile.file_name}</Text>
                <AccountActionRow label="Открыть оригинал" icon="open-in-new" tokens={tokens}
                  onPress={() => { setFileMenuId(''); void openAttachment(menuFile); }} />
                {canDeleteTaskAttachment(task, menuFile, user) ? (
                  <AccountActionRow label="Удалить файл" danger icon="delete-outline" tokens={tokens}
                    testID={`native-task-attachment-delete-${menuFile.id}`}
                    onPress={() => { setFileMenuId(''); removeAttachment(menuFile); }} />
                ) : null}
              </TaskSheet>
            ) : null}
            {task && actionsOpen ? (
              <TaskSheet title="Действия задачи" tokens={tokens} onClose={() => setActionsOpen(false)}>
                <Text style={[styles.sheetTitle, { color: tokens.textPrimary }]}>{task.title}</Text>
                {!offlineMode && task.capabilities?.can_edit ? (
                  <AccountActionRow testID="native-task-edit-open" icon="pencil-outline" label="Редактировать задачу" tokens={tokens}
                    onPress={() => { setActionsOpen(false); void openEdit(); }} />
                ) : null}
                {!offlineMode && otherActions.map(action => (
                  <AccountActionRow key={action.key} testID={`native-task-action-${action.key}`} tokens={tokens}
                    icon={action.key === 'submit' ? 'send-outline' : 'check-circle-outline'} label={action.label}
                    onPress={() => chooseAction(action)} />
                ))}
                <AccountActionRow testID="native-task-copy-link" tokens={tokens} label="Скопировать ссылку на задачу" icon="link-variant"
                  onPress={() => { setActionsOpen(false); void copyTaskLink(); }} />
                {canDeleteTask && !offlineMode ? (
                  <AccountActionRow testID="native-task-delete-open" tokens={tokens} label="Удалить задачу" icon="delete-outline" danger
                    onPress={() => { setActionsOpen(false); setError(''); setDeleteConfirmOpen(true); }} />
                ) : null}
              </TaskSheet>
            ) : null}
            {task && canDeleteTask && deleteConfirmOpen ? (
              <TaskSheet title="Удалить задачу?" tokens={tokens} busy={deleteBusy} onClose={() => setDeleteConfirmOpen(false)}>
                <Text style={[styles.sheetTitle, { color: tokens.textPrimary }]}>{task.title}</Text>
                <Text accessibilityRole="alert" style={{ color: tokens.error }}>Восстановить задачу не получится.</Text>
                {error ? <Text accessibilityRole="alert" style={{ color: tokens.error }}>{error}</Text> : null}
                <View style={styles.confirmActions}>
                  <Pressable testID="native-task-delete-cancel" onPress={() => setDeleteConfirmOpen(false)}
                    disabled={deleteBusy} accessibilityRole="button" style={[styles.confirmButton, { borderColor: tokens.border }]}>
                    <Text style={{ color: tokens.textPrimary, fontWeight: '700' }}>Отмена</Text>
                  </Pressable>
                  <Pressable testID="native-task-delete-confirm" onPress={() => { void confirmDeleteTask(); }}
                    disabled={deleteBusy || offlineMode} accessibilityRole="button"
                    accessibilityState={{ busy: deleteBusy, disabled: deleteBusy || offlineMode }}
                    style={[styles.confirmButton, { backgroundColor: tokens.error, opacity: deleteBusy || offlineMode ? 0.55 : 1 }]}>
                    {deleteBusy ? <ActivityIndicator size="small" color={tokens.panelSolid} /> : null}
                    <Text style={[styles.confirmLabel, { color: tokens.panelSolid }]}>Удалить</Text>
                  </Pressable>
                </View>
              </TaskSheet>
            ) : null}

            {pendingAction ? (<TaskSheet title={pendingAction.label} tokens={tokens} onClose={cancelAction} busy={actionBusy}>
              <Text style={[styles.sheetTitle, { color: tokens.textPrimary }]}>{task?.title}</Text>
              {actionChanged && !actionBusy ? (
                <Text accessibilityRole="alert" style={{ color: tokens.warning }}>Задача изменилась. Закройте панель и проверьте актуальный результат.</Text>
              ) : offlineMode || (reviewingResult && cachedAt) ? (
                <Text accessibilityRole="alert" style={{ color: tokens.warning }}>Для подтверждения обновите задачу при наличии сети.</Text>
              ) : (
                <Text style={{ color: tokens.textSecondary }}>{taskStatusLabel(task?.status)} → {taskStatusLabel(nextStatus[pendingAction.key])}</Text>
              )}
              {error ? <Text testID="native-task-action-error" accessibilityRole="alert" style={[styles.error, { color: tokens.error }]}>{error}</Text> : null}
              {['submit', 'approve', 'complete'].includes(pendingAction.key) && warning ? (
                  <Text testID="native-task-open-subtasks-warning" accessibilityRole="alert" style={[styles.warning, { color: tokens.warning, backgroundColor: tokens.warningSoft }]}>
                    {warning}
                  </Text>
                ) : null}
                {['submit', 'approve', 'reject', 'complete'].includes(pendingAction.key) ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>
                      {pendingAction.commentRequired ? 'Что нужно исправить · обязательно' : 'Комментарий · необязательно'}
                    </Text>
                    <TextInput
                      testID="native-task-action-comment"
                      value={actionComment}
                      editable={!actionBusy}
                      onChangeText={setActionComment}
                      placeholder={pendingAction.commentRequired ? 'Опишите, что нужно исправить' : 'Добавить комментарий'}
                      placeholderTextColor={tokens.textTertiary}
                      accessibilityLabel={pendingAction.commentRequired ? 'Причина возврата, обязательное поле' : 'Комментарий к действию'}
                      multiline
                      style={[styles.textArea, { color: tokens.textPrimary, borderColor: tokens.border }]}
                    />
                  </View>
                ) : null}
                {pendingAction.key === 'submit' ? (
                  <View style={styles.reportFileBlock}>
                    <Pressable
                      testID="native-task-submit-file"
                      onPress={() => { void chooseActionFile(); }}
                      disabled={actionBusy || fileBusy || offlineMode}
                      accessibilityRole="button"
                      accessibilityState={{ busy: fileBusy, disabled: actionBusy || fileBusy || offlineMode }}
                      style={[styles.uploadButton, { borderColor: tokens.primary }]}
                    >
                      <MaterialCommunityIcons name="file-upload-outline" size={20} color={tokens.accentText} />
                      <Text style={{ color: tokens.accentText, fontWeight: '800', flexShrink: 1 }}>{actionFile ? 'Заменить файл отчёта' : 'Добавить файл отчёта'}</Text>
                    </Pressable>
                    {actionFile ? (
                      <View style={styles.selectedFileRow}>
                        <Text numberOfLines={2} style={[styles.fileName, styles.flex, { color: tokens.textPrimary }]}>{actionFile.name} · {taskFileSize(actionFile.size)}</Text>
                        <Pressable onPress={() => setActionFile(null)} disabled={actionBusy} accessibilityRole="button" accessibilityLabel="Убрать файл отчёта" style={styles.inlineIconButton}>
                          <MaterialCommunityIcons name="close" size={20} color={tokens.error} />
                        </Pressable>
                      </View>
                    ) : null}
                  </View>
                ) : null}
                <View style={styles.sheetButtons}>
                  <Pressable
                    onPress={cancelAction}
                    disabled={actionBusy}
                    accessibilityRole="button"
                    style={[styles.actionButton, { backgroundColor: tokens.panelInset, opacity: actionBusy ? 0.6 : 1 }]}
                  >
                    <Text style={{ color: tokens.textPrimary, fontWeight: '800' }}>Отмена</Text>
                  </Pressable>
                  <Pressable
                    testID="native-task-action-confirm"
                    onPress={() => { void executeAction(); }}
                    disabled={confirmDisabled}
                    accessibilityRole="button"
                    accessibilityState={{ busy: actionBusy, disabled: confirmDisabled }}
                    style={[styles.actionButton, { backgroundColor: tokens.primary, opacity: confirmDisabled ? 0.6 : 1 }]}
                  >
                    {actionBusy ? <ActivityIndicator size="small" color="#fff" /> : null}
                    <Text style={styles.confirmLabel}>{pendingAction.key === 'approve' ? 'Принять и завершить' : pendingAction.label}</Text>
                  </Pressable>
                </View>
            </TaskSheet>) : null}

      {actOpen && actTarget ? (
        <NativeDatabaseActUploadModal key={`${actTarget.reminderId}:${actTarget.databaseId}`} visible
          target={actTarget} databaseId={actTarget.databaseId} offline={offlineMode} tokens={tokens}
          onClose={() => setActOpen(false)}
          onCommitted={(notice, result, name) => {
            const linked = result.reminder_id === actTarget.reminderId && result.reminder_task_id === taskId
              && ['matched_partial', 'completed'].includes(result.reminder_status || '');
            if (linked) {
              setSignedActs(previous => [...previous, { docNo: result.doc_no, docNumber: result.doc_number, name, invNo: result.linked_inv_nos[0] }]);
              setDetailTab('files');
              setFileQuery('');
              setActOpen(false);
            }
            setMessage(notice);
            void loadTask('refresh');
          }} />
      ) : null}
    </AccountScreenScaffold>
  );
}

const TITLE_LINES = 3;
const TITLE_LINE_HEIGHT = 26;

function includeCandidate(items: TaskAssignee[], person: TaskAssignee) {
  return items.some(item => item.id === person.id) ? items : [person, ...items];
}

function PeoplePage({ people, selected, tokens, children }: {
  people: TaskAssignee[];
  selected: number[];
  tokens: FluentTokens;
  children: (person: TaskAssignee) => React.ReactNode;
}) {
  const [limit, setLimit] = useState(12);
  const visible = people.filter((person, index) => index < limit || selected.includes(Number(person.id)));
  return (
    <>
      {visible.map(children)}
      {visible.length < people.length ? (
        <Pressable accessibilityRole="button" onPress={() => setLimit(current => current + 12)}
          style={[styles.editDirectoryRow, { borderColor: tokens.borderSoft }]}>
          <Text style={{ color: tokens.accentText }}>Показать ещё</Text>
        </Pressable>
      ) : null}
    </>
  );
}

function TaskTitle({ title, tokens }: { title: string; tokens: FluentTokens }) {
  // Measure unclamped text first: Android can report only the visible lines after truncation.
  const [expanded, setExpanded] = useState<boolean | null>(null);

  return (
    <View>
      <Text
        accessibilityRole="header"
        numberOfLines={expanded === false ? TITLE_LINES : undefined}
        onTextLayout={expanded !== null || Platform.OS === 'web' ? undefined : ({ nativeEvent }) => {
          if (nativeEvent.lines.length > TITLE_LINES) setExpanded(false);
        }}
        onLayout={expanded !== null || Platform.OS !== 'web' ? undefined : ({ nativeEvent }) => {
          if (nativeEvent.layout.height > TITLE_LINES * TITLE_LINE_HEIGHT + 1) setExpanded(false);
        }}
        style={[styles.title, { color: tokens.textPrimary }]}
      >
        {title}
      </Text>
      {expanded !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((value) => !value)}
          style={styles.titleToggle}
        >
          <Text style={[styles.titleToggleText, { color: tokens.accentText }]}>
            {expanded ? 'Свернуть название' : 'Показать название целиком'}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function TaskBadge({ label, color, tokens }: {
  label: string;
  color: string;
  tokens: FluentTokens;
}) {
  return (
    <View style={[styles.badge, { backgroundColor: `${color}18`, borderColor: `${color}35` }]}>
      <Text style={{ color: color || tokens.textSecondary, fontSize: 12, fontWeight: '800' }}>{label}</Text>
    </View>
  );
}

function TaskEditChoiceGroup({
  title,
  testPrefix,
  items,
  value,
  onChange,
  disabled = false,
  tokens,
}: {
  title: string;
  testPrefix: string;
  items: Array<{ id: string; label: string }>;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  tokens: FluentTokens;
}) {
  return (
    <View style={styles.editChoiceGroup}>
      <Text style={[styles.editGroupTitle, { color: tokens.textPrimary }]}>{title}</Text>
      <View accessibilityRole="radiogroup" style={styles.chipRow}>
        {items.map((item) => {
          const selected = value === item.id;
          return (
            <Pressable
              key={`${testPrefix}-${item.id || 'none'}`}
              testID={`${testPrefix}-${item.id || 'none'}`}
              onPress={() => onChange(item.id)}
              disabled={disabled}
              accessibilityRole="radio"
              accessibilityState={{ selected, disabled }}
              style={[
                styles.chip,
                {
                  opacity: disabled ? 0.45 : 1,
                  backgroundColor: selected ? tokens.primary : tokens.actionBg,
                  borderColor: selected ? tokens.primary : tokens.border,
                },
              ]}
            >
              <Text style={{ color: selected ? '#fff' : tokens.textPrimary, fontWeight: '800' }}>{item.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  headerAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  content: { gap: 10 },
  emptyState: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
  error: { fontSize: 13, fontWeight: '700' },
  message: { fontSize: 13, fontWeight: '700' },
  offlineText: { fontSize: 13, fontWeight: '700' },
  retryButton: { minHeight: 44, minWidth: 120, borderWidth: 1, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  hero: { gap: 9, padding: 12, borderRadius: 21, elevation: 2, shadowColor: '#102744' },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  metaText: { flex: 1, fontWeight: '700', fontSize: 14 },
  warning: { fontSize: 14, lineHeight: 20, padding: 12, borderRadius: 12 },
  sheetTitle: { fontSize: 17, lineHeight: 23, fontWeight: '700' },
  title: { fontFamily: 'Manrope', fontSize: 20, lineHeight: TITLE_LINE_HEIGHT, fontWeight: '800' },
  titleToggle: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' },
  titleToggleText: { fontSize: 13, fontWeight: '700' },
  badgeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'space-between' },
  badge: { minHeight: 30, borderRadius: 15, borderWidth: 1, paddingHorizontal: 10, alignItems: 'center', justifyContent: 'center' },
  presence: { fontSize: 13, lineHeight: 18, fontWeight: '700' },
  description: { fontSize: 15, lineHeight: 22 },
  fieldLabel: { marginTop: 4, fontSize: 12, lineHeight: 17, fontWeight: '800' },
  editMetaLoading: { marginVertical: 18 },
  editGroupTitle: { marginTop: 12, marginBottom: 6, fontSize: 13, fontWeight: '900' },
  editDirectoryList: { gap: 6 },
  editDirectoryRow: { minHeight: 46, borderWidth: 1, borderRadius: 11, paddingHorizontal: 10, paddingVertical: 7, flexDirection: 'row', alignItems: 'center', gap: 8 },
  editDirectoryBody: { flex: 1, minWidth: 0 },
  editChoiceGroup: { marginTop: 4 },
  input: { minHeight: 44, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  chip: { minHeight: 42, borderWidth: 1, borderRadius: 21, paddingHorizontal: 13, alignItems: 'center', justifyContent: 'center' },
  checklistRow: { minHeight: 48, borderBottomWidth: 1, flexDirection: 'row', alignItems: 'center', gap: 6 },
  checklistMain: { minHeight: 48, flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 },
  checklistText: { flex: 1, fontSize: 14, lineHeight: 20 },
  inlineIconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  addRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10 },
  addInput: { flex: 1, minHeight: 44, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15 },
  addButton: { width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  fileRow: { minHeight: 58, borderBottomWidth: StyleSheet.hairlineWidth, flexDirection: 'row', alignItems: 'center', gap: 4 },
  fileSearch: { minHeight: 48, borderWidth: 1, borderRadius: 14, paddingLeft: 12, flexDirection: 'row', alignItems: 'center', gap: 8 },
  fileSearchInput: { flex: 1, minHeight: 46, fontSize: 15 },
  fileOpen: { flex: 1, minWidth: 0, minHeight: 58, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 },
  fileDelete: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  fileName: { fontSize: 14, lineHeight: 19, fontWeight: '800' },
  fileMeta: { marginTop: 2, fontSize: 12, lineHeight: 17 },
  historyRow: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth },
  historyTitle: { fontSize: 14, fontWeight: '800' },
  uploadButton: { minHeight: 44, marginTop: 10, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  reportFileBlock: { marginTop: 2 },
  selectedFileRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 },
  actions: { gap: 8, padding: 10, borderRadius: 16 },
  sheetButtons: { gap: 8, marginTop: 4, flexDirection: 'column-reverse' },
  tabBar: { flexDirection: 'row', flexWrap: 'wrap', borderRadius: 17, padding: 3, marginBottom: 8 },
  tab: { flexGrow: 1, maxWidth: '100%', minHeight: 44, borderRadius: 14, paddingHorizontal: 5, alignItems: 'center', justifyContent: 'center' },
  tabLabel: { fontSize: 14, fontWeight: '700', textAlign: 'center' },
  actionButton: { minHeight: 48, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 10, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center' },
  textArea: { minHeight: 88, maxHeight: 160, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15, textAlignVertical: 'top' },
  confirmActions: { flexDirection: 'row', gap: 12, marginTop: 12 },
  confirmButton: { flex: 1, minHeight: 44, borderRadius: 12, borderWidth: 1, borderColor: 'transparent', flexDirection: 'row', gap: 8, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12 },
  confirmLabel: { color: '#fff', fontWeight: '800', fontSize: 14, textAlign: 'center', flexShrink: 1 },
  comment: { maxWidth: '92%', borderRadius: 17, paddingVertical: 9, paddingHorizontal: 13 },
  commentAuthor: { fontSize: 13, fontWeight: '800' },
  commentDate: { marginTop: 2, fontSize: 12 },
  commentBody: { marginTop: 6, fontSize: 14, lineHeight: 20 },
});
