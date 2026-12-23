export const TASK_DETAIL_TABS = ['comments', 'files', 'history'];
export const TASK_DETAIL_VIEWS = ['overview', 'discussion', 'canvas'];

export function getDefaultTaskDetailTab(taskDiscussionEnabled = false) {
  return taskDiscussionEnabled ? 'files' : 'comments';
}

export function normalizeTaskDetailTab(
  value,
  taskDiscussionEnabled = false,
) {
  const normalized = String(value || '').trim().toLowerCase();
  if (TASK_DETAIL_TABS.includes(normalized)) return normalized;
  return getDefaultTaskDetailTab(taskDiscussionEnabled);
}

export function normalizeTaskDetailView(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return TASK_DETAIL_VIEWS.includes(normalized) ? normalized : 'overview';
}

export function buildTaskDetailPath(
  taskId,
  {
    tab,
    view,
    message,
    taskDiscussionEnabled,
  } = {},
) {
  const normalizedId = String(taskId || '').trim();
  if (!normalizedId) return '/tasks';

  const params = new URLSearchParams();
  params.set('task', normalizedId);

  const normalizedView = normalizeTaskDetailView(view);
  if (normalizedView !== 'overview') {
    params.set('task_detail_view', normalizedView);
  }

  const normalizedMessageId = String(message || '').trim();
  if (normalizedView === 'discussion' && normalizedMessageId) {
    params.set('message', normalizedMessageId);
  }

  const explicitTab = tab != null && String(tab).trim() !== '';
  if (explicitTab) {
    params.set('task_tab', normalizeTaskDetailTab(tab, taskDiscussionEnabled));
  } else if (taskDiscussionEnabled === false) {
    // Only an explicit false pins the legacy comments tab: at bare link-creation
    // time the server capability is unknown and the loaded detail must choose.
    params.set('task_tab', getDefaultTaskDetailTab(false));
  }

  const query = params.toString();
  return `/tasks${query ? `?${query}` : ''}`;
}

export function getTaskNotificationPath(
  item,
  { taskDiscussionEnabled } = {},
) {
  const entityType = String(item?.entity_type || '').trim().toLowerCase();
  const entityId = String(item?.entity_id || '').trim();
  if (entityType !== 'task' || !entityId) return '/dashboard';

  const eventType = String(item?.event_type || '').trim().toLowerCase();
  if (eventType === 'task.comment_added') {
    return buildTaskDetailPath(entityId, { tab: 'comments', taskDiscussionEnabled });
  }
  return buildTaskDetailPath(entityId, { taskDiscussionEnabled });
}

export function getTaskCommentsTabLabel({
  taskDiscussionEnabled = false,
  count = 0,
} = {}) {
  const normalizedCount = Number(count) || 0;
  if (taskDiscussionEnabled) {
    return normalizedCount > 0 ? `Архив (${normalizedCount})` : 'Архив';
  }
  return normalizedCount > 0 ? `Комментарии (${normalizedCount})` : 'Комментарии';
}

export function getTaskUnreadFilterLabel(taskDiscussionEnabled = false) {
  return taskDiscussionEnabled ? 'Новое в архиве' : 'Есть новые комментарии';
}

export function getTaskUnreadFocusLabel(taskDiscussionEnabled = false) {
  return taskDiscussionEnabled ? 'С новым в архиве' : 'С новыми комментариями';
}

export function getTaskUnreadBoardLabel(taskDiscussionEnabled = false) {
  return taskDiscussionEnabled ? 'Архив' : 'Комментарии';
}

export function getTaskUnreadBadgeLabel(taskDiscussionEnabled = false) {
  return taskDiscussionEnabled ? 'Новое в архиве' : 'Новый комментарий';
}
