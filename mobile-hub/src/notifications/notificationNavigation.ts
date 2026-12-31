import type { NotificationRequest, NotificationResponse } from 'expo-notifications';
import {
  hrefForPortalPath,
  routePathForPortalPath,
  type NativeModuleHref,
} from '../navigation/moduleRegistry';
import { rememberSystemIntentDestination } from '../navigation/systemIntent';
import { normalizeNativeRoutePath } from '../navigation/nativeRoutePath';

export type NotificationOpenHref = NativeModuleHref;

export function notificationRequestData(request?: NotificationRequest): Record<string, unknown> {
  const data = request?.content?.data;
  if (data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length) return data;
  // Expo iOS only populates content.data from an object in userInfo.body.
  // Direct FCM pushes instead carry HUB fields alongside aps in userInfo.
  // Never combine identifiers from different envelopes.
  const trigger = request?.trigger;
  const payload = trigger && 'type' in trigger && trigger.type === 'push' ? trigger.payload : null;
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
}

export function notificationData(response: NotificationResponse): Record<string, unknown> {
  return notificationRequestData(response?.notification?.request);
}

function mergeChatWorkspaceParam(path: string, workspace: string): string {
  try {
    const parsed = new URL(path, 'https://hubit.invalid');
    if (parsed.origin !== 'https://hubit.invalid' || parsed.pathname !== '/chat') return path;
    parsed.searchParams.set('workspace', workspace);
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return path;
  }
}

export function portalPathFromNotificationResponse(response: NotificationResponse): string {
  const data = notificationData(response);
  const workspace = String(data.conversation_kind || '').trim().toLowerCase() === 'ai' ? 'ai' : '';
  // Task pushes carry the id directly: a route like
  // /tasks?task=<id>&task_detail_view=discussion&message=<id> is richer, but
  // the native card has no message anchor yet — open the task itself instead
  // of degrading to the plain list.
  const taskId = String(data.task_id || data.taskId || '').trim();
  if (taskId) return `/tasks?task=${encodeURIComponent(taskId)}`;
  const route = String(data.route || '').trim();
  if (route && normalizeNativeRoutePath(route) !== '/') {
    const normalized = normalizeNativeRoutePath(route);
    return workspace ? mergeChatWorkspaceParam(normalized, workspace) : normalized;
  }

  const conversationId = String(data.conversation_id || data.conversationId || '').trim();
  if (conversationId) {
    return `/chat?conversation=${encodeURIComponent(conversationId)}${workspace ? `&workspace=${workspace}` : ''}`;
  }

  // Some pushes carry only the entity type (the route is absent or a bare
  // '/'). Map the my-files family explicitly so expiry warnings land on the
  // expiring filter instead of the generic dashboard.
  const entityType = String(data.entity_type || data.entityType || '').trim().toLowerCase();
  if (entityType === 'my_file_expiry') return '/my-files?expiring=1';
  if (entityType === 'my_file' || entityType === 'my_file_folder') return '/my-files';

  return '/dashboard';
}

export function notificationOpenHrefFromResponse(response: NotificationResponse): NotificationOpenHref {
  return hrefForPortalPath(portalPathFromNotificationResponse(response));
}

export function rememberNotificationDestination(response: NotificationResponse): void {
  rememberSystemIntentDestination(
    routePathForPortalPath(portalPathFromNotificationResponse(response)),
  );
}
