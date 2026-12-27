import { useTaskPeopleSearch } from '../../tasks/useTaskPeopleSearch';
import { useNativeFormDraft } from '../../drafts/useNativeFormDraft';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { router } from 'expo-router';
import { useUnsavedFormGuard } from '../../navigation/useUnsavedFormGuard';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, type ScrollView, StyleSheet, Text, View } from 'react-native';
import { formatApiError } from '../../api/formatError';
import { listDepartments, type DepartmentRecord } from '../../api/departmentsApi';
import {
  createTaskObject,
  createTaskProject,
  createSubtask,
  createTask,
  getTaskProjects,
  getTaskObjects,
  searchTaskAssignees,
  searchTaskControllers,
  updateTask,
  uploadTaskAttachment,
  type TaskAssignee,
  type TaskAssignmentMode,
  type TaskCreatePayload,
  type TaskCreateResult,
  type TaskObject,
  type TaskProject,
  type TaskUploadFile,
} from '../../api/taskApi';
import { useAuth } from '../../auth/AuthContext';
import { readNativeSnapshot, writeNativeSnapshot } from '../../cache/nativeSnapshotCache';
import { HubTextField, type HubTextFieldHandle } from '../../components/ui/HubTextField';
import { NativeSegmentedControl } from '../../components/ui/NativeFilterControls';
import { TaskSection, type TaskSectionHandle } from '../../components/tasks/TaskDetailPanels';
import { NativeMailDateField } from '../../components/mail/NativeMailDateField';
import { usePreferences } from '../../preferences/PreferencesContext';
import { consumeIncomingShare } from '../../share/incomingShare';
import {
  TASK_PRIORITY_OPTIONS,
  normalizeDueDate,
  taskPriorityLabel,
  taskFileSize,
  taskPerson,
  todayProtocolDate,
} from '../../tasks/taskFormat';
import { useWorkspaceTokens, type FluentTokens } from '../../theme/workspaceTokens';
import { pickNativeTaskFile, TASK_FILE_MAX_BYTES } from '../../tasks/nativeTaskFiles';
import {
  AccountActionRow,
  AccountLoading,
  AccountPrimaryButton,
  AccountScreenScaffold,
  AccountSecondaryButton,
  AccountSectionCard,
} from '../account/AccountChrome';
import { goBackOrReplace } from '../account/accountBack';

const SEARCH_DEBOUNCE_MS = 300;
const EMAIL_REMINDER_OPTIONS = [
  { value: 'default', label: 'По умолчанию' },
  { value: 'off', label: 'Не отправлять' },
  { value: '1', label: 'За 1 час' },
  { value: '3', label: 'За 3 часа' },
  { value: '6', label: 'За 6 часов' },
  { value: '12', label: 'За 12 часов' },
  { value: '24', label: 'За 24 часа' },
  { value: '48', label: 'За 48 часов' },
  { value: '72', label: 'За 72 часа' },
] as const;
type EmailReminderValue = typeof EMAIL_REMINDER_OPTIONS[number]['value'];

function assigneeLabel(item: TaskAssignee): string {
  return String(item.full_name || item.username || '').trim() || `Пользователь ${item.id}`;
}

function savedAssignees(items: TaskAssignee[] | undefined): TaskAssignee[] {
  if (!Array.isArray(items)) return [];
  const text = (value: unknown) => typeof value === 'string' ? value : null;
  return items.filter(item => Number.isSafeInteger(item?.id) && item.id > 0).map(item => ({
    id: item.id, full_name: text(item.full_name), username: text(item.username),
    department: text(item.department), job_title: text(item.job_title),
  }));
}

function findDefaultProject(items: TaskProject[]): TaskProject | null {
  return items.find((item) => (
    String(item.id || '') === 'general-tasks'
    || String(item.code || '').trim().toUpperCase() === 'GENERAL'
    || String(item.name || '').trim().toLowerCase() === 'общие задачи'
  )) || items[0] || null;
}

// Fields of the create payload that also exist on TaskUpdatePayload — a retry
// can patch them onto already-created tasks. Assignees/visibility/assignment
// mode are creation-time semantics and are deliberately not synced.
const TASK_RETRY_SYNC_KEYS = [
  'title',
  'description',
  'protocol_date',
  'due_at',
  'email_deadline_remind_hours',
  'priority',
  'observer_user_ids',
  'controller_user_id',
  'checklist_items',
] as const;

function diffTaskCreatePayload(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!before) return null;
  const patch: Record<string, unknown> = {};
  for (const key of TASK_RETRY_SYNC_KEYS) {
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
      patch[key] = after[key] ?? null;
    }
  }
  return patch;
}

type CreateScreenProps = { parentTaskId?: string; parentTitle?: string };

export function NativeTaskCreateScreen(props: CreateScreenProps = {}) {
  const { user } = useAuth();
  return <TaskCreateForm key={`${user?.id}:${props.parentTaskId || ''}`} {...props} />;
}

function TaskCreateForm({ parentTaskId = '', parentTitle = '' }: CreateScreenProps) {
  const { user, hasPermission, offlineMode } = useAuth();
  // Подзадачу создаёт участник родителя, даже без tasks.create: доступ проверяет сервер.
  const isSubtask = Boolean(parentTaskId);
  const { preferences } = usePreferences();
  const tokens = useWorkspaceTokens(preferences.theme_mode);
  const allowed = isSubtask || hasPermission('tasks.create') || hasPermission('tasks.write');
  const canReadDepartments = hasPermission('settings.read') || hasPermission('departments.manage');
  const canCreateObject = hasPermission('tasks.write');
  const scrollRef = useRef<ScrollView>(null);
  const descriptionRef = useRef<HubTextFieldHandle>(null);
  const assigneeSection = useRef<TaskSectionHandle>(null);
  const projectSection = useRef<TaskSectionHandle>(null);
  const dueSection = useRef<TaskSectionHandle>(null);
  const [invalid, setInvalid] = useState<{ field: 'title' | 'assignees' | 'project' | 'due'; message: string } | null>(null);
  const titleRef = useRef<HubTextFieldHandle>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [emailReminder, setEmailReminder] = useState<EmailReminderValue>('default');
  const [priority, setPriority] = useState<TaskCreatePayload['priority']>('normal');
  const [assigneeQuery, setAssigneeQuery] = useState('');
  const [initialAssignees, setInitialAssignees] = useState<TaskAssignee[]>([]);
  const loadedAssignees = useRef(false);
  const [searchPage, setSearchPage] = useState<{ query: string; items: TaskAssignee[] } | null>(null);
  const [chosenPeople, setChosenPeople] = useState<Map<number, TaskAssignee>>(new Map());
  const [selectedAssigneeIds, setSelectedAssigneeIds] = useState<number[]>([]);
  const [assignmentMode, setAssignmentMode] = useState<TaskAssignmentMode>('shared');
  const [projects, setProjects] = useState<TaskProject[]>([]);
  const [projectId, setProjectId] = useState('');
  const [newProjectName, setNewProjectName] = useState('');
  const [projectSaving, setProjectSaving] = useState(false);
  const [controllers, setControllers] = useState<TaskAssignee[]>([]);
  const [controllerQuery, setControllerQuery] = useState('');
  const controllerSearch = useTaskPeopleSearch(controllers, controllerQuery, searchTaskControllers, allowed && !offlineMode);
  const [controllerId, setControllerId] = useState<number | null>(null);
  const [observerIds, setObserverIds] = useState<number[]>([]);
  const [objects, setObjects] = useState<TaskObject[]>([]);
  const [objectId, setObjectId] = useState('');
  const [newObjectName, setNewObjectName] = useState('');
  const [objectSaving, setObjectSaving] = useState(false);
  const [departments, setDepartments] = useState<DepartmentRecord[]>([]);
  const [departmentId, setDepartmentId] = useState('');
  const [visibility, setVisibility] = useState<'private' | 'department' | 'department_managers'>('private');
  const [checklistText, setChecklistText] = useState('');
  const [checklistItems, setChecklistItems] = useState<Array<{ id: string; text: string; done: boolean }>>([]);
  const [files, setFiles] = useState<TaskUploadFile[]>([]);
  const [loadingRefs, setLoadingRefs] = useState(true);
  const [assigneesLoading, setAssigneesLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [createdTasks, setCreatedTasks] = useState<Array<{ id: string; name?: string }>>([]);
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const defaultProjectRef = useRef('');
  const dirty = Boolean(title || description || dueDate || checklistText || checklistItems.length
    || files.length || selectedAssigneeIds.length || observerIds.length || controllerId
    || objectId || departmentId || newProjectName || newObjectName
    || priority !== 'normal' || emailReminder !== 'default' || visibility !== 'private'
    || projectId !== defaultProjectRef.current);
  const { requestLeave, leaveSaved } = useUnsavedFormGuard(allowed && dirty && !createdTasks.length, allowed && (saving || projectSaving || objectSaving), {
    title: 'Сохранить черновик и выйти?',
    message: 'Форма и вложения останутся на этом устройстве. Отправка на сервер не выполняется.',
    confirmLabel: 'Сохранить и выйти',
    beforeLeave: async () => { if (allowed) await draft.write(); },
    onLeaveError: (cause) => setError(cause instanceof Error ? cause.message : 'Не удалось сохранить черновик. Форма остаётся открытой.'),
  });
  const incomingShareAppliedRef = useRef(false);
  const term = assigneeQuery.trim();
  // The address book uses employee codes, not task user IDs. Use only
  // server-approved task candidates from this form, never infer an ID.
  const people = useMemo(() => {
    const byId = new Map<number, TaskAssignee>();
    for (const person of initialAssignees) byId.set(Number(person.id), person);
    for (const [id, person] of chosenPeople) {
      if (selectedAssigneeIds.includes(id) && !byId.has(id)) byId.set(id, person);
    }
    for (const person of searchPage?.items || []) byId.set(Number(person.id), person);
    return byId;
  }, [chosenPeople, initialAssignees, searchPage, selectedAssigneeIds]);
  const assignees = useMemo(() => {
    if (!term && !offlineMode) {
      const visible = new Set(initialAssignees.map(item => Number(item.id)));
      const extra = selectedAssigneeIds.flatMap(id => {
        const person = people.get(id);
        return !visible.has(id) && person ? [person] : [];
      });
      return extra.length ? [...initialAssignees, ...extra] : initialAssignees;
    }
    if (term && searchPage?.query === term) return searchPage.items;
    const needle = term.toLowerCase();
    return [...people.values()].filter(person => !needle || [
      person.full_name, person.username, person.department, person.job_title,
    ].some(value => value?.toLowerCase().includes(needle)));
  }, [initialAssignees, offlineMode, people, searchPage, selectedAssigneeIds, term]);
  const [protocolDate, setProtocolDate] = useState(() => todayProtocolDate());
  const [uploadRecovery, setUploadRecovery] = useState<{
    taskIds: string[];
    createdNames?: Record<string, string>;
    pending: Array<{ taskId: string; file: TaskUploadFile }>;
    uploaded?: string[];
    creating?: boolean;
    /** Payload snapshot at creation time — lets a retry diff-apply form edits. */
    payload?: Record<string, unknown> | null;
    /** Assignees stayed in the form after a partial failure — still need tasks. */
    needsCreate?: boolean;
  } | null>(null);
  const selectedPeople = useMemo(() => savedAssignees(
    selectedAssigneeIds.flatMap(id => people.get(id) ?? []),
  ), [people, selectedAssigneeIds]);
  const localState = { hasChanges: dirty, title, description, dueDate, emailReminder, priority, selectedAssigneeIds, selectedPeople, assignmentMode, projectId, controllerId, observerIds, objectId, departmentId, visibility, checklistText, checklistItems, files, protocolDate, newProjectName, newObjectName, uploadRecovery };
  const draft = useNativeFormDraft({
    userId: Number(user?.id || 0),
    scope: isSubtask ? `task-subtask-${parentTaskId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96)}` : 'task-create',
    state: localState, ready: allowed && !loadingRefs, paused: saving,
    restore: (saved) => {
      if (incomingShareAppliedRef.current) return;
      setChosenPeople(new Map(savedAssignees(saved.selectedPeople).map(person => [person.id, person])));
      setTitle(saved.title); setDescription(saved.description); setDueDate(saved.dueDate);
      setEmailReminder(saved.emailReminder); setPriority(saved.priority); setSelectedAssigneeIds(saved.selectedAssigneeIds);
      setAssignmentMode(saved.assignmentMode === 'separate' ? 'separate' : 'shared');
      setProjectId(saved.projectId); setControllerId(saved.controllerId); setObserverIds(saved.observerIds);
      setObjectId(saved.objectId); setDepartmentId(saved.departmentId); setVisibility(saved.visibility);
      setChecklistText(saved.checklistText); setChecklistItems(saved.checklistItems); setFiles(saved.files);
      setProtocolDate(saved.protocolDate); setNewProjectName(saved.newProjectName);
      setNewObjectName(saved.newObjectName); setUploadRecovery(saved.uploadRecovery);
    },
  });
  const visibleObjects = useMemo(
    () => objects.filter((item) => String(item.project_id) === projectId),
    [objects, projectId],
  );

  useEffect(() => {
    if (incomingShareAppliedRef.current || isSubtask) return;
    const share = consumeIncomingShare('task');
    if (!share) return;
    incomingShareAppliedRef.current = true;
    const fallbackTitle = share.text.trim().split(/\r?\n/, 1)[0] || 'Новая задача';
    setTitle((share.subject || fallbackTitle).slice(0, 300));
    setDescription(share.text.slice(0, 12_000));
    if (share.copiedFiles?.length) {
      const accepted = share.copiedFiles.filter((file) => file.size > 0 && file.size <= TASK_FILE_MAX_BYTES);
      setFiles(accepted.map((file) => ({ uri: file.uri, name: file.name, mimeType: file.mimeType, size: file.size })));
      if (accepted.length < share.copiedFiles.length) setError('Часть файлов не добавлена: к задаче можно прикрепить файлы до 20 МБ.');
    }
  }, [isSubtask]);

  const goBack = useCallback(() => {
    requestLeave(() => {
      if (router.canGoBack()) router.back();
      else goBackOrReplace('/(shell)/tasks');
    });
  }, [requestLeave]);

  useEffect(() => {
    if (!allowed) {
      loadedAssignees.current = false;
      setInitialAssignees([]);
      setSearchPage(null);
      setChosenPeople(new Map());
      return;
    }
    let active = true;
    const owner = Number(user?.id || 0);
    if (offlineMode) {
      setLoadingRefs(false);
      // A subtask can be created with parent-only access. Do not expose
      // the general picker under that narrower permission.
      if (!isSubtask && owner && !loadedAssignees.current) {
        void readNativeSnapshot<TaskAssignee[]>('task-assignees', owner).then(snapshot => {
          if (active && snapshot) setInitialAssignees(savedAssignees(snapshot.data));
        });
      }
      return () => { active = false; };
    }
    if (isSubtask) {
      Promise.all([
        searchTaskAssignees('', 50),
        searchTaskControllers('', 50).catch(() => [] as TaskAssignee[]),
      ])
        .then(([nextAssignees, nextControllers]) => {
          if (!active) return;
          setInitialAssignees(nextAssignees);
          setControllers(nextControllers);
        })
        .catch((cause) => {
          if (active) setError(formatApiError(cause, 'Не удалось загрузить справочники задачи.'));
        })
        .finally(() => {
          if (active) setLoadingRefs(false);
        });
      return () => { active = false; };
    }
    const firstPage = searchTaskAssignees('', 50).then(items => {
      if (!active) return;
      loadedAssignees.current = true;
      setInitialAssignees(items);
      if (owner) void writeNativeSnapshot('task-assignees', owner, savedAssignees(items));
    });
    Promise.all([
      getTaskProjects(),
      searchTaskControllers('', 50),
      getTaskObjects(),
      canReadDepartments ? listDepartments() : Promise.resolve([]),
      firstPage,
    ])
      .then(([nextProjects, nextControllers, nextObjects, nextDepartments]) => {
        if (!active) return;
        setProjects(nextProjects);
        defaultProjectRef.current = String(findDefaultProject(nextProjects)?.id || '');
        setProjectId((current) => current || defaultProjectRef.current);
        setControllers(nextControllers);
        setObjects(nextObjects);
        setDepartments(nextDepartments);
      })
      .catch((cause) => {
        if (active) setError(formatApiError(cause, 'Не удалось загрузить справочники задачи.'));
      })
      .finally(() => {
        if (active) setLoadingRefs(false);
      });
    return () => { active = false; };
  }, [allowed, canReadDepartments, isSubtask, offlineMode, user?.id]);

  useEffect(() => {
    if (!allowed || loadingRefs || offlineMode || !term) {
      setAssigneesLoading(false);
      return;
    }
    let active = true;
    setAssigneesLoading(true);
    const timer = setTimeout(() => {
      void searchTaskAssignees(term, 50)
        .then(items => { if (active) setSearchPage({ query: term, items }); })
        .catch(cause => { if (active) setError(formatApiError(cause, 'Не удалось найти исполнителей.')); })
        .finally(() => { if (active) setAssigneesLoading(false); });
    }, SEARCH_DEBOUNCE_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [allowed, loadingRefs, offlineMode, term]);

  const toggleAssignee = useCallback((person: TaskAssignee) => {
    const userId = Number(person.id);
    setChosenPeople(current => {
      const next = new Map(current);
      if (selectedAssigneeIds.includes(userId)) next.delete(userId);
      else next.set(userId, person);
      return next;
    });
    setSelectedAssigneeIds((current) => (
      current.includes(userId)
        ? current.filter((id) => id !== userId)
        : [...current, userId]
    ));
  }, [selectedAssigneeIds]);

  const toggleObserver = useCallback((userId: number) => {
    setObserverIds((current) => current.includes(userId) ? current.filter((id) => id !== userId) : [...current, userId]);
  }, []);

  const changeDueDate = useCallback((value: string) => {
    setInvalid(current => current?.field === 'due' ? null : current);
    setDueDate(value);
    if (!value.trim()) setEmailReminder('default');
  }, []);

  const addChecklistItem = useCallback(() => {
    const text = checklistText.trim();
    if (!text) return;
    setChecklistItems((current) => [...current, { id: `native-${Date.now()}-${current.length}`, text, done: false }]);
    setChecklistText('');
  }, [checklistText]);

  const addFile = useCallback(async () => {
    if (saving) return;
    try {
      const file = await pickNativeTaskFile();
      if (!file) return;
      setFiles((current) => current.some((item) => item.uri === file.uri && item.name === file.name) ? current : [...current, file]);
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось выбрать файл.'));
    }
  }, [saving]);

  const selectProject = useCallback((nextProjectId: string) => {
    setProjectId(nextProjectId);
    setObjectId('');
  }, []);

  const selectDepartment = useCallback((nextDepartmentId: string) => {
    setDepartmentId(nextDepartmentId);
    setVisibility((current) => nextDepartmentId ? (current === 'private' ? 'department' : current) : 'private');
  }, []);

  const addProject = useCallback(async () => {
    const name = newProjectName.trim();
    if (name.length < 2 || projectSaving || offlineMode) {
      if (name.length < 2) setError('Название проекта должно содержать не меньше двух символов.');
      return;
    }
    setProjectSaving(true);
    setError('');
    try {
      const created = await createTaskProject({ name, code: '', description: '', is_active: true });
      const createdId = String(created?.id || '').trim();
      if (!createdId) throw new Error('Сервер не вернул идентификатор проекта');
      setProjects((current) => [...current.filter((item) => String(item.id) !== createdId), created]);
      setProjectId(createdId);
      setObjectId('');
      setNewProjectName('');
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось создать проект.'));
    } finally {
      setProjectSaving(false);
    }
  }, [newProjectName, offlineMode, projectSaving]);

  const addObject = useCallback(async () => {
    const name = newObjectName.trim();
    if (!canCreateObject || !projectId || name.length < 2 || objectSaving || offlineMode) {
      if (name.length < 2) setError('Название объекта должно содержать не меньше двух символов.');
      return;
    }
    setObjectSaving(true);
    setError('');
    try {
      const created = await createTaskObject({
        project_id: projectId,
        name,
        code: '',
        description: '',
        is_active: true,
      });
      const createdId = String(created?.id || '').trim();
      if (!createdId) throw new Error('Сервер не вернул идентификатор объекта');
      setObjects((current) => [...current.filter((item) => String(item.id) !== createdId), created]);
      setObjectId(createdId);
      setNewObjectName('');
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось создать объект.'));
    } finally {
      setObjectSaving(false);
    }
  }, [canCreateObject, newObjectName, objectSaving, offlineMode, projectId]);

  const multipleAssignees = !isSubtask && selectedAssigneeIds.length >= 2;

  const submit = useCallback(async () => {
    if (submitting.current || saving || offlineMode || !draft.restored || uploadRecovery?.creating) return;
    setError('');
    const normalizedTitle = title.trim();
    if (normalizedTitle.length < 3) {
      setInvalid({ field: 'title', message: 'Название должно содержать не меньше трёх символов.' });
      scrollRef.current?.scrollTo({ y: 0 });
      titleRef.current?.focus();
      return;
    }
    if (selectedAssigneeIds.length === 0) {
      setInvalid({ field: 'assignees', message: 'Выберите хотя бы одного исполнителя.' });
      assigneeSection.current?.reveal(scrollRef.current);
      return;
    }
    if (!isSubtask && !projectId) {
      setInvalid({ field: 'project', message: 'Выберите проект задачи.' });
      projectSection.current?.reveal(scrollRef.current);
      return;
    }

    let normalizedDueAt: string | null;
    try {
      normalizedDueAt = normalizeDueDate(dueDate);
    } catch (cause) {
      setInvalid({ field: 'due', message: cause instanceof Error ? cause.message : 'Проверьте срок задачи.' });
      dueSection.current?.reveal(scrollRef.current);
      return;
    }

    setInvalid(null);
    submitting.current = true;
    setSaving(true);
    try {
      let savedDraft = await draft.write();
      // A submit can beat autosave. Keep the durable URIs used in upload keys on retry.
      setFiles(savedDraft.files);
      let recovery = savedDraft.uploadRecovery;
      if (recovery?.creating) throw new Error('Ответ о создании задачи не получен. Проверьте список задач перед новой отправкой. Локальная копия сохранена.');
      const fileKey = (file: TaskUploadFile) => `${file.uri}:${file.name}`;
      // Success is tracked per task: in per-assignee mode the same file is
      // uploaded to every created task, so the key must include the task id.
      const uploadKey = (taskId: string, file: TaskUploadFile) => `${taskId}|${fileKey(file)}`;
      const common = {
        title: normalizedTitle,
        description: description.trim(),
        assignee_user_ids: selectedAssigneeIds,
        protocol_date: protocolDate,
        due_at: normalizedDueAt,
        ...(normalizedDueAt && emailReminder !== 'default' ? {
          email_deadline_remind_hours: emailReminder === 'off' ? 0 : Number(emailReminder),
        } : {}),
        priority,
        observer_user_ids: observerIds,
        controller_user_id: controllerId,
        checklist_items: checklistItems,
      };
      let partialError = '';
      if (recovery) {
        // Edits made after creation must reach the created tasks too: diff the
        // stored payload snapshot against the current form and patch.
        const patch = diffTaskCreatePayload(recovery.payload, common);
        if (patch && Object.keys(patch).length) {
          for (const taskId of recovery.taskIds) {
            // A failed patch aborts the submit: the user must see it instead
            // of silently uploading files onto a stale task.
            await updateTask(taskId, patch);
          }
          recovery = { ...recovery, payload: { ...common } };
        }
      }
      if (!recovery || recovery.needsCreate) {
        // A retry for the remaining assignees is just as non-idempotent as the first create.
        const creating = { ...(recovery ?? { taskIds: [], pending: [] }), creating: true };
        await draft.write({ ...savedDraft, uploadRecovery: creating });
        setUploadRecovery(creating);
        const created: TaskCreateResult = isSubtask
          ? [await createSubtask(parentTaskId, common)]
          : await createTask({
            ...common,
            project_id: projectId,
            department_id: departmentId || null,
            visibility_scope: departmentId ? visibility : 'private',
            object_id: objectId || null,
            ...(multipleAssignees ? { assignment_mode: assignmentMode } : {}),
          });
        const failed = new Set((created.failed ?? []).map((item) => Number(item.assignee_user_id)));
        const failedIds = selectedAssigneeIds.filter((id) => failed.has(id));
        const newIds = created.map((task) => String(task.id || '').trim()).filter(Boolean);
        const createdNames = { ...creating.createdNames };
        for (const item of created) {
          const name = taskPerson(item, 'assignee');
          if (name !== 'Не указан') createdNames[item.id] = name;
        }
        recovery = {
          taskIds: [...new Set([...creating.taskIds, ...newIds])],
          createdNames,
          pending: [],
          uploaded: recovery?.uploaded || [],
          payload: { ...common },
          needsCreate: failedIds.length > 0,
        };
        if (failedIds.length) {
          const nextMode: TaskAssignmentMode = failedIds.length >= 2 ? assignmentMode : 'shared';
          savedDraft = {
            ...savedDraft, selectedAssigneeIds: failedIds, assignmentMode: nextMode,
            selectedPeople: savedDraft.selectedPeople.filter(person => failed.has(person.id)),
          };
          setSelectedAssigneeIds(failedIds);
          setAssignmentMode(nextMode);
          const names = failedIds.map((id) => {
            const person = people.get(id);
            return person ? assigneeLabel(person) : String(id);
          }).join(', ');
          partialError = `Создано ${created.length} из ${selectedAssigneeIds.length} задач. Не удалось создать для: ${names}. Исполнители оставлены в форме — повторите отправку.`;
        }
      }
      // Reconcile added/removed files for both old and new tasks before the first upload.
      const uploadedKeys = new Set(recovery.uploaded || []);
      recovery = {
        ...recovery,
        pending: recovery.taskIds.flatMap((taskId) =>
          savedDraft.files.filter((file) => !uploadedKeys.has(uploadKey(taskId, file))).map((file) => ({ taskId, file }))),
      };
      setUploadRecovery(recovery);
      await draft.write({ ...savedDraft, uploadRecovery: recovery });
      for (const item of [...recovery.pending]) {
        try { await uploadTaskAttachment(item.taskId, item.file); }
        catch { continue; }
        recovery = {
          ...recovery,
          uploaded: [...(recovery.uploaded || []), uploadKey(item.taskId, item.file)],
          pending: recovery.pending.filter((entry) => entry !== item),
        };
        setUploadRecovery(recovery);
        await draft.write({ ...savedDraft, uploadRecovery: recovery });
      }
      if (partialError) {
        setError(`${partialError}${recovery.pending.length ? ` Не загружено вложений: ${recovery.pending.length}.` : ''}`);
        return;
      }
      if (recovery.pending.length) {
        setError(`Задачи созданы. Не загружено вложений: ${recovery.pending.length}. Нажмите «Повторить загрузку»; задачи повторно создаваться не будут.`);
        return;
      }
      const firstId = recovery.taskIds[0] || '';
      await draft.clear();
      if (!isSubtask && recovery.taskIds.length > 1) {
        const names = recovery.createdNames;
        setCreatedTasks(recovery.taskIds.map(id => ({ id, name: names?.[id] })));
        return;
      }
      leaveSaved(() => {
        if (isSubtask) {
          // Родитель уже открыт под формой: возвращаемся к нему, список подзадач обновит realtime.
          if (router.canGoBack()) router.back();
          else router.replace({ pathname: '/(shell)/tasks/[taskId]', params: { taskId: parentTaskId } } as never);
        } else if (firstId) {
          router.replace({
            pathname: '/(shell)/tasks/[taskId]',
            params: { taskId: firstId },
          } as never);
        } else {
          router.replace('/(shell)/tasks' as never);
        }
      });
    } catch (cause) {
      setError(formatApiError(cause, 'Не удалось создать задачу.'));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }, [draft, uploadRecovery, leaveSaved, isSubtask, parentTaskId, checklistItems, controllerId, departmentId, description, dueDate, emailReminder, files, objectId, observerIds, offlineMode, priority, projectId, protocolDate, saving, selectedAssigneeIds, assignmentMode, multipleAssignees, people, title, visibility]);

  if (!allowed) {
    return (
      <AccountScreenScaffold title={isSubtask ? 'Новая подзадача' : 'Новая задача'} tokens={tokens} onBack={goBack}>
        <AccountSectionCard
          tokens={tokens}
          title="Нет доступа"
          description="Нужно право tasks.create или tasks.write."
        >
          {null}
        </AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  if (createdTasks.length) {
    const toList = () => router.replace('/(shell)/tasks' as never);
    return (
      <AccountScreenScaffold title="Задачи созданы" tokens={tokens} onBack={toList}
        footer={<AccountPrimaryButton label="К списку задач" tokens={tokens} onPress={toList} />}>
        <AccountSectionCard tokens={tokens} title={title} description={`Создано задач: ${createdTasks.length}. У каждой свой статус.`}>
          {createdTasks.map(({ id, name }, index) => (
            <AccountActionRow testID={`native-task-created-${id}`} key={id} tokens={tokens} icon="clipboard-check-outline"
              label={`${index + 1}. ${name || `Задача №${id}`}`}
              onPress={() => router.replace({ pathname: '/(shell)/tasks/[taskId]', params: { taskId: id } } as never)} />
          ))}
        </AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  if (draft.readFailed) {
    return (
      <AccountScreenScaffold title={isSubtask ? 'Новая подзадача' : 'Новая задача'} tokens={tokens} onBack={goBack}>
        <AccountSectionCard tokens={tokens} title="Не удалось прочитать черновик" description="Сохранённые данные не изменены.">
          <AccountSecondaryButton tokens={tokens} label="Повторить чтение" onPress={draft.retryRead} />
        </AccountSectionCard>
      </AccountScreenScaffold>
    );
  }

  const selectedNames = selectedAssigneeIds.map(id => {
    const person = people.get(id);
    return person ? assigneeLabel(person) : `№${id}`;
  }).join(', ');
  const selectedProject = projects.find(item => String(item.id) === projectId);
  const createLabel = multipleAssignees && assignmentMode === 'separate'
    ? `Создать задач: ${selectedAssigneeIds.length}` : 'Создать задачу';
  return (
    <AccountScreenScaffold
      title={isSubtask ? 'Новая подзадача' : 'Новая задача'}
      scrollRef={scrollRef}
      footer={(<AccountPrimaryButton
        tokens={tokens}
        testID="native-task-create-submit"
        label={saving ? 'Сохранение…' : uploadRecovery?.creating ? 'Ожидается проверка' : uploadRecovery?.needsCreate ? 'Повторить для оставшихся' : uploadRecovery?.taskIds.length ? 'Повторить загрузку' : isSubtask ? 'Создать подзадачу' : createLabel}
        disabled={saving || offlineMode || !draft.restored || Boolean(uploadRecovery?.creating)}
        onPress={() => { void submit(); }}
      />)}
      tokens={tokens}
      onBack={goBack}
    >
      {draft.status ? (
        <View style={[styles.notice, { backgroundColor: tokens.accentSoft }]}>
          <MaterialCommunityIcons name="content-save-outline" size={20} color={tokens.accentText} />
          <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: tokens.textSecondary }}>{draft.status}</Text>
        </View>
      ) : null}
      {!saving && uploadRecovery?.taskIds.length && !uploadRecovery.creating ? (
        <View style={[styles.notice, { backgroundColor: tokens.warningSoft }]}>
          <MaterialCommunityIcons name="cloud-sync-outline" size={22} color={tokens.warning} />
          <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: tokens.warning }}>
            {`Уже создано задач: ${uploadRecovery.taskIds.length}. Не загружено файлов: ${uploadRecovery.pending.length}. `}
            {uploadRecovery.needsCreate ? 'Повтор затронет только оставшихся исполнителей и файлы.' : 'Повторная загрузка не создаст новую задачу.'}
          </Text>
        </View>
      ) : null}
      {!saving && uploadRecovery?.creating ? <AccountSectionCard tokens={tokens} title="Результат создания неизвестен" description="Сервер мог создать задачу. Сначала проверьте список; повторная отправка автоматически не выполняется.">
        <AccountSecondaryButton tokens={tokens} label="Проверить список задач" onPress={() => { leaveSaved(() => router.replace('/(shell)/tasks' as never)); }} />
        <AccountSecondaryButton tokens={tokens} label="Проверил — задача не создана" onPress={() => {
          Alert.alert('Разрешить новую попытку?', 'Повторная отправка может создать дубликат, если задача уже появилась на сервере.', [
            { text: 'Отмена', style: 'cancel' },
            { text: 'Задачи нет — повторить позже', onPress: () => {
              const retry = uploadRecovery.needsCreate ? { ...uploadRecovery, creating: false } : null;
              void draft.write({ ...localState, uploadRecovery: retry }).then(() => setUploadRecovery(retry)).catch(() => setError('Не удалось сохранить решение на устройстве.'));
            } },
          ]);
        }} />
      </AccountSectionCard> : null}
      {error ? <Text accessibilityRole="alert" style={[styles.error, { color: tokens.error, backgroundColor: tokens.errorSoft, padding: 12, borderRadius: 12 }]}>{error}</Text> : null}
      {offlineMode ? (
        <Text accessibilityRole="alert" style={[styles.warning, { color: tokens.warning, backgroundColor: tokens.warningSoft, padding: 12, borderRadius: 12 }]}>
          Без сети можно заполнить черновик. Отправьте его после подключения.
        </Text>
      ) : null}
      <AccountSectionCard
        tokens={tokens}
        description={isSubtask
          ? `К задаче: ${parentTitle || parentTaskId}. Проект, объект и видимость наследуются от родителя.`
          : undefined}
      >
        <HubTextField
          ref={titleRef}
          testID="native-task-create-title"
          label="Название *"
          value={title}
          error={invalid?.field === 'title'}
          onChangeText={value => {
            setTitle(value);
            if (invalid?.field === 'title') setInvalid(null);
          }}
          onSubmitEditing={() => descriptionRef.current?.focus()}
          // Edits after «Создать» never reach the request snapshot — lock the
          // field while saving instead of silently dropping them.
          editable={!saving}
          autoCapitalize="sentences"
          returnKeyType="next"
          maxLength={300}
        />
        {invalid?.field === 'title' ? (
          <Text accessibilityRole="alert" style={[styles.helper, { color: tokens.error }]}>{invalid.message}</Text>
        ) : null}
        <View style={styles.fieldGap} />
        <HubTextField
          ref={descriptionRef}
          testID="native-task-create-description"
          label="Описание"
          value={description}
          onChangeText={setDescription}
          editable={!saving}
          multiline
          numberOfLines={3}
          maxLength={12000}
          style={styles.descriptionField}
        />
      </AccountSectionCard>

      <TaskSection
        tokens={tokens}
        sectionRef={assigneeSection}
        error={invalid?.field === 'assignees' && !selectedAssigneeIds.length ? invalid.message : undefined}
        testID="native-task-select-assignees"
        icon="account-multiple-outline"
        title={`Исполнители * (${selectedAssigneeIds.length})`}
        hint={selectedNames || 'Выберите сотрудников'}
      >
        <HubTextField
          testID="native-task-create-assignee-search"
          label="Поиск исполнителей"
          value={assigneeQuery}
          onChangeText={setAssigneeQuery}
          autoCapitalize="words"
        />
        {offlineMode && people.size > 0 ? (
          <Text style={{ color: tokens.textSecondary }}>Поиск только среди загруженных исполнителей.</Text>
        ) : null}
        {assigneesLoading ? <ActivityIndicator color={tokens.accentText} style={styles.inlineLoader} /> : null}
        {selectedAssigneeIds.length ? (
          <Text testID="native-task-assignees-selected" style={[styles.selectedSummary, { color: tokens.textSecondary }]}>
            Выбрано: {selectedNames}
          </Text>
        ) : null}
        {multipleAssignees ? (
          <View style={styles.modeSwitch}>
            <Text style={{ color: tokens.textSecondary }}>
              {assignmentMode === 'separate' ? 'У каждого будет своя задача и свой статус.' : 'У всех исполнителей будет одна общая задача.'}
            </Text>
            <NativeSegmentedControl
              options={[
                { value: 'shared', label: 'Одна на всех' },
                { value: 'separate', label: 'Каждому своя' },
              ]}
              selected={assignmentMode}
              onSelect={(value) => setAssignmentMode(value === 'separate' ? 'separate' : 'shared')}
              tokens={tokens}
              testIDPrefix="native-task-assignment-mode"
            />
          </View>
        ) : null}
        <View style={styles.peopleList}>
          {assignees.length === 0 && !assigneesLoading ? (
            <Text style={{ color: tokens.textSecondary }}>
              {offlineMode && !people.size ? 'Подключитесь к сети, чтобы загрузить исполнителей.' : 'Исполнители не найдены.'}
            </Text>
          ) : assignees.map((item) => {
            const selected = selectedAssigneeIds.includes(Number(item.id));
            return (
              <Pressable
                key={String(item.id)}
                testID={`native-task-assignee-${item.id}`}
                onPress={() => toggleAssignee(item)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: selected }}
                style={[
                  styles.personRow,
                  {
                    borderColor: selected ? tokens.selectedBorder : tokens.borderSoft,
                    backgroundColor: selected ? tokens.selected : tokens.panelSolid,
                  },
                ]}
              >
                <View style={[styles.check, { borderColor: selected ? tokens.primary : tokens.borderStrong, backgroundColor: selected ? tokens.primary : 'transparent' }]}>
                  {selected ? <MaterialCommunityIcons name="check" size={16} color="#fff" /> : null}
                </View>
                <View style={styles.personText}>
                  <Text style={[styles.personName, { color: tokens.textPrimary }]}>{assigneeLabel(item)}</Text>
                  <Text style={[styles.personMeta, { color: tokens.textSecondary }]}>
                    {[item.job_title, item.department].filter(Boolean).join(' · ') || item.username || 'сотрудник'}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      </TaskSection>

      {!isSubtask ? (
      <TaskSection tokens={tokens} title="Проект *" icon="folder-outline" testID="native-task-select-project"
        sectionRef={projectSection}
        error={invalid?.field === 'project' && !projectId ? invalid.message : undefined}
        hint={selectedProject?.name || selectedProject?.code || projectId || 'Выберите проект'}>
        {loadingRefs ? <AccountLoading tokens={tokens} /> : projects.length === 0 ? (
          <Text style={{ color: tokens.error }}>Нет доступных проектов. Обратитесь к администратору.</Text>
        ) : (
          <View style={styles.choiceWrap}>
            {projects.map((project) => (
              <ChoiceChip
                key={String(project.id)}
                label={project.name || project.code || String(project.id)}
                selected={projectId === String(project.id)}
                tokens={tokens}
                onPress={() => selectProject(String(project.id))}
              />
            ))}
          </View>
        )}
        <View style={styles.subsection}>
          <HubTextField
            testID="native-task-new-project-name"
            label="Новый проект"
            value={newProjectName}
            onChangeText={setNewProjectName}
            maxLength={200}
            returnKeyType="done"
            onSubmitEditing={() => { void addProject(); }}
          />
          <View style={styles.inlineActions}>
            <AccountSecondaryButton
              testID="native-task-create-project"
              tokens={tokens}
              label={projectSaving ? 'Создаём…' : 'Создать проект'}
              disabled={projectSaving || offlineMode || newProjectName.trim().length < 2}
              onPress={() => { void addProject(); }}
            />
          </View>
        </View>
      </TaskSection>
      ) : null}

      <TaskSection compact sectionRef={dueSection} error={invalid?.field === 'due' ? invalid.message : undefined}
        tokens={tokens} title="Срок" icon="calendar-blank-outline" testID="native-task-select-date" hint={dueDate ? `${dueDate} · 18:00` : 'Без срока'}>
        <NativeMailDateField testID="native-task-due-picker" value={dueDate} label="Календарь" tokens={tokens} onChange={changeDueDate} />
        <HubTextField
          testID="native-task-create-due"
          label="Ввести дату вручную"
          value={dueDate}
          onChangeText={changeDueDate}
          placeholder="ГГГГ-ММ-ДД"
          keyboardType="numbers-and-punctuation"
          maxLength={10}
          accessibilityHint="Оставьте пустым, если срок не нужен"
        />
        <Text style={[styles.helper, { color: tokens.textSecondary }]}>Дата протокола: {protocolDate}. {dueDate ? 'Время сдачи — 18:00.' : 'Выберите срок, чтобы настроить напоминание.'}</Text>
        {dueDate.trim() ? (
          <View style={styles.subsection}>
            <Text style={[styles.subsectionLabel, { color: tokens.textSecondary }]}>Email-напоминание о сроке</Text>
            <View style={styles.choiceWrap}>
              {EMAIL_REMINDER_OPTIONS.map((option) => (
                <ChoiceChip
                  key={option.value}
                  testID={`native-task-email-reminder-${option.value}`}
                  label={option.label}
                  selected={emailReminder === option.value}
                  tokens={tokens}
                  onPress={() => setEmailReminder(option.value)}
                />
              ))}
            </View>
          </View>
        ) : null}
      </TaskSection>
      <TaskSection compact tokens={tokens} title="Приоритет" icon="flag-outline" hint={taskPriorityLabel(priority)}>
        <View style={styles.choiceWrap}>
          {TASK_PRIORITY_OPTIONS.map((option) => (
            <ChoiceChip
              key={option.value}
              label={option.label}
              selected={priority === option.value}
              tokens={tokens}
              onPress={() => setPriority(option.value)}
            />
          ))}
        </View>
      </TaskSection>
      <TaskSection tokens={tokens} title="Параметры" testID="native-task-parameters" icon="tune-variant"
        hint={[controllerId ? 'Назначен контролёр' : '', observerIds.length ? `Наблюдатели: ${observerIds.length}` : '', objectId ? 'Выбран объект' : '', departmentId ? 'Выбран отдел' : ''].filter(Boolean).join(' · ') || 'Участники, объект и доступ'}>
      <AccountSectionCard tokens={tokens} collapsible title="Контролёр">
        <HubTextField label="Поиск контролёра" value={controllerQuery} onChangeText={setControllerQuery} />
        {controllerSearch.pending ? <ActivityIndicator color={tokens.accentText} /> : null}
        {controllerSearch.failed ? <Text accessibilityRole="alert" style={{ color: tokens.error }}>Не удалось обновить список контролёров.</Text> : null}
        <View style={styles.choiceWrap}>
          <ChoiceChip label="Без контролёра" selected={controllerId === null} tokens={tokens} onPress={() => setControllerId(null)} />
          {controllerSearch.people.map((item) => (
            <ChoiceChip testID={`native-task-controller-${item.id}`} key={item.id} label={assigneeLabel(item)} selected={controllerId === Number(item.id)} tokens={tokens}
              onPress={() => {
                setControllers(current => current.some(person => person.id === item.id) ? current : [item, ...current]);
                setControllerId(Number(item.id));
              }} />
          ))}
        </View>
      </AccountSectionCard>

      {!isSubtask && projectId && (visibleObjects.length > 0 || canCreateObject) ? (
        <AccountSectionCard tokens={tokens} collapsible title="Объект">
          <Text style={{ color: tokens.textSecondary }}>Проект: {selectedProject?.name || projectId}</Text>
          <View style={styles.choiceWrap}>
            <ChoiceChip label="Без объекта" selected={!objectId} tokens={tokens} onPress={() => setObjectId('')} />
            {visibleObjects.map((item) => (
              <ChoiceChip testID={`native-task-object-${item.id}`} key={item.id} label={item.name || item.code || item.id} selected={objectId === String(item.id)} tokens={tokens} onPress={() => setObjectId(String(item.id))} />
            ))}
          </View>
          {canCreateObject ? (
            <View style={styles.subsection}>
              <HubTextField
                testID="native-task-new-object-name"
                label="Новый объект"
                value={newObjectName}
                onChangeText={setNewObjectName}
                maxLength={200}
                returnKeyType="done"
                onSubmitEditing={() => { void addObject(); }}
              />
              <View style={styles.inlineActions}>
                <AccountSecondaryButton
                  testID="native-task-create-object"
                  tokens={tokens}
                  label={objectSaving ? 'Создаём…' : 'Создать объект'}
                  disabled={objectSaving || offlineMode || newObjectName.trim().length < 2}
                  onPress={() => { void addObject(); }}
                />
              </View>
            </View>
          ) : null}
        </AccountSectionCard>
      ) : null}

      {!isSubtask && canReadDepartments ? (
        <AccountSectionCard tokens={tokens} collapsible title="Отдел" description="Доступность списка определяется серверными правами на справочник отделов.">
          {departments.length ? (
            <View style={styles.choiceWrap}>
              <ChoiceChip testID="native-task-department-none" label="Без отдела" selected={!departmentId} tokens={tokens} onPress={() => selectDepartment('')} />
              {departments.map((department) => (
                <ChoiceChip
                  testID={`native-task-department-${department.id}`}
                  key={String(department.id)}
                  label={String(department.name || department.id)}
                  selected={departmentId === String(department.id)}
                  tokens={tokens}
                  onPress={() => selectDepartment(String(department.id))}
                />
              ))}
            </View>
          ) : (
            <Text style={{ color: tokens.textSecondary }}>Доступных отделов нет.</Text>
          )}
        </AccountSectionCard>
      ) : null}

      <AccountSectionCard tokens={tokens} collapsible title="Наблюдатели" description="Получают обновления задачи без назначения исполнителем.">
        <View style={styles.peopleList}>
          {assignees.filter((item) => !selectedAssigneeIds.includes(Number(item.id))).map((item) => {
            const selected = observerIds.includes(Number(item.id));
            return (
              <Pressable key={item.id} testID={`native-task-observer-${item.id}`} accessibilityRole="checkbox" accessibilityState={{ checked: selected }} onPress={() => toggleObserver(Number(item.id))} style={[styles.personRow, { borderColor: selected ? tokens.selectedBorder : tokens.borderSoft, backgroundColor: selected ? tokens.selected : tokens.panelSolid }]}> 
                <View style={[styles.check, { borderColor: selected ? tokens.primary : tokens.borderStrong, backgroundColor: selected ? tokens.primary : 'transparent' }]}>{selected ? <MaterialCommunityIcons name="check" size={16} color="#fff" /> : null}</View>
                <Text style={[styles.personName, { color: tokens.textPrimary, flex: 1 }]}>{assigneeLabel(item)}</Text>
              </Pressable>
            );
          })}
        </View>
      </AccountSectionCard>

      {!isSubtask && departmentId ? (
        <AccountSectionCard tokens={tokens} collapsible title="Видимость">
          <View style={styles.choiceWrap}>
            {([
              ['private', 'Только участники'],
              ['department', 'Отдел'],
              ['department_managers', 'Руководители отдела'],
            ] as const).map(([value, label]) => <ChoiceChip testID={`native-task-visibility-${value}`} key={value} label={label} selected={visibility === value} tokens={tokens} onPress={() => setVisibility(value)} />)}
          </View>
        </AccountSectionCard>
      ) : null}

      </TaskSection>
      <TaskSection compact tokens={tokens} icon="format-list-checks" title={`Чек-лист (${checklistItems.length})`}>
        <HubTextField testID="native-task-create-checklist-input" label="Новый пункт" value={checklistText} onChangeText={setChecklistText} returnKeyType="done" onSubmitEditing={addChecklistItem} />
        <View style={styles.inlineActions}><AccountSecondaryButton tokens={tokens} label="Добавить пункт" disabled={saving || !checklistText.trim()} onPress={addChecklistItem} /></View>
        {checklistItems.map((item) => (
          <View key={item.id} style={[styles.checklistRow, { borderBottomColor: tokens.borderSoft }]}> 
            <Text style={[styles.checklistText, { color: tokens.textPrimary }]}>{item.text}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={`Удалить ${item.text}`} disabled={saving} onPress={() => setChecklistItems((current) => current.filter((entry) => entry.id !== item.id))} style={styles.removeButton}><MaterialCommunityIcons name="close" size={19} color={tokens.error} /></Pressable>
          </View>
        ))}
      </TaskSection>

      <TaskSection compact tokens={tokens} icon="paperclip" title={`Файлы (${files.length})`}>
        <Text style={{ color: tokens.textSecondary }}>До 20 МБ на файл.</Text>
        <AccountSecondaryButton tokens={tokens} label="Добавить файл" disabled={saving} onPress={() => { void addFile(); }} />
        {files.map((file) => (
          <View key={`${file.uri}:${file.name}`} style={[styles.checklistRow, { borderBottomColor: tokens.borderSoft }]}> 
            <Text numberOfLines={2} style={[styles.checklistText, { color: tokens.textPrimary }]}>{file.name} · {taskFileSize(file.size)}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={`Убрать ${file.name}`} disabled={saving} onPress={() => setFiles((current) => current.filter((item) => item !== file))} style={styles.removeButton}><MaterialCommunityIcons name="close" size={19} color={tokens.error} /></Pressable>
          </View>
        ))}
      </TaskSection>


    </AccountScreenScaffold>
  );
}

function ChoiceChip({ testID, label, selected, tokens, onPress }: {
  testID?: string;
  label: string;
  selected: boolean;
  tokens: FluentTokens;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      style={[
        styles.choice,
        {
          borderColor: selected ? tokens.selectedBorder : tokens.borderSoft,
          backgroundColor: selected ? tokens.selected : tokens.panelSolid,
        },
      ]}
    >
      <Text style={{ color: selected ? tokens.accentText : tokens.textPrimary, fontWeight: '700', flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  notice: { flexDirection: 'row', alignItems: 'center', padding: 12, borderRadius: 14, gap: 10 },
  headerAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  error: { fontSize: 13, fontWeight: '700' },
  warning: { fontSize: 13, fontWeight: '700' },
  fieldGap: { height: 6 },
  descriptionField: { minHeight: 78 },
  helper: { marginTop: 8, fontSize: 13, fontWeight: '600' },
  subsection: { marginTop: 18 },
  subsectionLabel: { marginBottom: 8, fontSize: 12, lineHeight: 17, fontWeight: '800' },
  choiceWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choice: { minHeight: 44, maxWidth: '100%', borderWidth: 1, borderRadius: 22, paddingHorizontal: 13, alignItems: 'center', justifyContent: 'center' },
  modeSwitch: { marginTop: 10, gap: 8 },
  selectedSummary: { marginTop: 10, fontSize: 13, lineHeight: 18, fontWeight: '700' },
  inlineLoader: { marginVertical: 10 },
  peopleList: { gap: 8, marginTop: 12 },
  personRow: { minHeight: 56, borderWidth: 1, borderRadius: 12, padding: 10, flexDirection: 'row', alignItems: 'center', gap: 10 },
  check: { width: 24, height: 24, borderWidth: 2, borderRadius: 7, alignItems: 'center', justifyContent: 'center' },
  personText: { flex: 1, minWidth: 0 },
  personName: { fontSize: 14, fontWeight: '800' },
  personMeta: { marginTop: 2, fontSize: 13 },
  inlineActions: { marginTop: 9 },
  checklistRow: { minHeight: 48, borderBottomWidth: 1, flexDirection: 'row', alignItems: 'center', gap: 8 },
  checklistText: { flex: 1, minWidth: 0, fontSize: 13, lineHeight: 18 },
  removeButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
