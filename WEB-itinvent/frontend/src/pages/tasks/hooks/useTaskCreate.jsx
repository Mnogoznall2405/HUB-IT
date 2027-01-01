import { useCallback, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import useTaskTaxonomy from './useTaskTaxonomy';
import useTaskCreateForm from './useTaskCreateForm';
import useTaskEditForm from './useTaskEditForm';
import useTaskWorkflowActions from './useTaskWorkflowActions';
import { PENDING_TASK_CREATE_STORAGE_KEY } from '../taskUrlState';
import { toDateTimeInput } from '../taskFormatters';
import {
  buildTaskDraftFromMobileIncomingShare,
  consumeMobileIncomingShare,
} from '../../../lib/mobileIncomingShare';

export default function useTaskCreate({
  projectFilter,
  canCreateTasks,
  isMobile,
  setError,
  setNotice,
  loadTasks,
  loadTaskMeta,
  loadTaskUserDirectories,
  saveDirectoryEntry,
  controllers,
  departments,
  activeTaskProjects,
  activeTaskObjects,
  taskEmailDeadlineDefaultHours,
  getAssigneeById,
  resolveAssigneesByIds,
  mergeAssigneesIntoCache,
  resetObservers,
  resetTaskUserSearchInputs,
  refreshTasksAndDetails,
  applyTaskUpdate,
  loadTaskDetails,
  closeTaskDetails,
  selectedTaskId,
  detailsTask,
  visibleTaskItems,
  createOpen: controlledCreateOpen,
  setCreateOpen: controlledSetCreateOpen,
  editOpen: controlledEditOpen,
  setEditOpen: controlledSetEditOpen,
}) {
  const navigate = useNavigate();
  const location = useLocation();

  const handleCloseEdit = useCallback(() => {
    if (controlledSetEditOpen) {
      controlledSetEditOpen(false);
    }
    resetTaskUserSearchInputs();
  }, [controlledSetEditOpen, resetTaskUserSearchInputs]);

  const taxonomy = useTaskTaxonomy({ saveDirectoryEntry, setError });
  const {
    taxonomyOpen, setTaxonomyOpen, taxonomySaving, editingProjectId, editingObjectId,
    projectDraft, setProjectDraft, objectDraft, setObjectDraft,
    handleCreateProject, handleCreateObject, handleEditProject, handleEditObject,
    resetProjectDraft, resetObjectDraft,
  } = taxonomy;

  useEffect(() => {
    if (taxonomyOpen) loadTaskMeta();
  }, [taxonomyOpen, loadTaskMeta]);

  const editForm = useTaskEditForm({
    setError,
    refreshTasksAndDetails,
    applyTaskUpdate,
    controllers,
    departments,
    activeTaskObjects,
    getAssigneeById,
    resolveAssigneesByIds,
    mergeAssigneesIntoCache,
    resetObservers,
    resetTaskUserSearchInputs,
    editOpen: controlledEditOpen,
    setEditOpen: controlledSetEditOpen,
  });

  const createForm = useTaskCreateForm({
    projectFilter,
    isMobile,
    setError,
    setNotice,
    loadTasks,
    loadTaskMeta,
    loadTaskUserDirectories,
    saveDirectoryEntry,
    controllers,
    departments,
    activeTaskProjects,
    taskEmailDeadlineDefaultHours,
    getAssigneeById,
    resolveAssigneesByIds,
    resetObservers,
    createOpen: controlledCreateOpen,
    setCreateOpen: controlledSetCreateOpen,
  });

  const workflow = useTaskWorkflowActions({
    setError,
    setNotice,
    refreshTasksAndDetails,
    applyTaskUpdate,
    loadTaskDetails,
    loadTasks,
    closeTaskDetails,
    selectedTaskId,
    detailsTask,
    visibleTaskItems,
  });

  const { setCreateOpen, setCreateData, setCreateOptionalSections } = createForm;

  const openCreateTaskWithPreset = useCallback((preset = {}) => {
    const hasDuePreset = Object.prototype.hasOwnProperty.call(preset, 'due_at');
    if (hasDuePreset) {
      setCreateData((prev) => ({
        ...prev,
        due_at: preset.due_at ? toDateTimeInput(preset.due_at) : '',
      }));
    }
    void loadTaskMeta();
    void loadTaskUserDirectories();
    setCreateOpen(true);
  }, [loadTaskMeta, loadTaskUserDirectories, setCreateData, setCreateOpen]);

  useEffect(() => {
    const params = new URLSearchParams(location.search || '');
    const createQuery = params.get('create');
    const hasCreateQuery = createQuery === '1' || createQuery === 'android-share';
    const hasCreateState = Boolean(location.state?.openCreate);

    if (!hasCreateQuery && !hasCreateState) return;

    const preset = location.state?.constructionProjectId;
    if (hasCreateState && typeof preset === 'string' && preset.startsWith('bsbf:')) {
      setCreateData(prev => ({ ...prev, project_id: preset, object_id: '' }));
      setCreateOptionalSections(prev => ({ ...prev, project: true }));
    }

    if (createQuery === 'android-share') {
      const draft = buildTaskDraftFromMobileIncomingShare(consumeMobileIncomingShare('task'));
      if (draft) {
        setCreateData((prev) => ({ ...prev, ...draft }));
      }
    }

    try {
      sessionStorage.setItem(PENDING_TASK_CREATE_STORAGE_KEY, '1');
    } catch {
      // ignore storage failures in private mode
    }

    if (hasCreateQuery) {
      params.delete('create');
      params.delete('android_share_id');
      const nextSearch = params.toString();
      const { openCreate, ...restState } = location.state || {};
      navigate(
        {
          pathname: location.pathname,
          search: nextSearch ? `?${nextSearch}` : '',
        },
        {
          replace: true,
          state: hasCreateState ? restState : location.state,
        },
      );
      return;
    }

    const { openCreate, constructionProjectId, ...restState } = location.state || {};
    navigate(
      {
        pathname: location.pathname,
        search: location.search,
      },
      {
        replace: true,
        state: restState,
      },
    );
  }, [location.pathname, location.search, location.state, navigate, setCreateData, setCreateOptionalSections]);

  useEffect(() => {
    if (!canCreateTasks) return;
    let pendingCreate = false;
    try {
      pendingCreate = sessionStorage.getItem(PENDING_TASK_CREATE_STORAGE_KEY) === '1';
      if (pendingCreate) {
        sessionStorage.removeItem(PENDING_TASK_CREATE_STORAGE_KEY);
      }
    } catch {
      pendingCreate = false;
    }
    if (!pendingCreate) return;
    openCreateTaskWithPreset();
  }, [canCreateTasks, openCreateTaskWithPreset]);

  return {
    taxonomyOpen, setTaxonomyOpen, taxonomySaving, editingProjectId, editingObjectId,
    projectDraft, setProjectDraft, objectDraft, setObjectDraft,
    ...createForm,
    ...workflow,
    ...editForm,
    handleCloseEdit,
    openCreateTaskWithPreset,
    handleCreateProject, handleCreateObject, handleEditProject, handleEditObject,
    resetProjectDraft, resetObjectDraft,
  };
}
