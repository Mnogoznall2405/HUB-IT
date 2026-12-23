

export function hasAnyAppPushPermission(hasPermission, { chatFeatureEnabled = true } = {}) {
  if (typeof hasPermission !== 'function') return false;
  return Boolean(
    hasPermission('mail.access')
    || hasPermission('tasks.read')
    || hasPermission('dashboard.read')
    || (chatFeatureEnabled && hasPermission('chat.read'))
  );
}
