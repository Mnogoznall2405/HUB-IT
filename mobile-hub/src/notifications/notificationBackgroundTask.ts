import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { Platform } from 'react-native';
import * as tokenStore from '../auth/tokenStore';
import { queueConversationRead, queueMailMessageRead, isRetryableOfflineError } from '../offline/offlineCommandQueue';
import {
  dismissHandledNotification,
  getNotificationActionDetails,
  processNotificationAction,
  type NotificationActionDetails,
} from './notificationActions';
import {
  showReplyFailed,
  showReplyPending,
  showReplySending,
  showReplySent,
} from './notificationActionFeedback';
import { reconcileNativeBadge } from './notificationBadge';
import { notificationData } from './notificationNavigation';
import { replyToMailNotification } from './mailNotificationReply';
import {
  HUBIT_CHAT_MARK_READ_ACTION,
  HUBIT_CHAT_REPLY_ACTION,
  HUBIT_CHAT_RETRY_REPLY_ACTION,
  HUBIT_MAIL_MARK_READ_ACTION,
  HUBIT_MAIL_REPLY_ACTION,
} from './nativePush';
import {
  queuePendingChatReply,
  retryPendingChatReply,
  type PendingChatReply,
} from './pendingNotificationReplies';
import { getNativeChatDraft, setNativeChatDraft } from '../chat/chatDrafts';

export const HUBIT_NOTIFICATION_BACKGROUND_TASK = 'hubit-notification-actions-v1';
const QUICK_REPLY_SEND_TIMEOUT_MS = 8_000;
// Android can deliver the same reply to the foreground listener and the task.
// Share feedback, persistence and retries as well as the network request.
const activeChatReplies = new Map<string, Promise<Notifications.BackgroundNotificationTaskResult>>();
// A fast send finishes before this: the «Отправка…» update is only worth its own
// notification round trip when the network is actually slow.
const SENDING_FEEDBACK_DELAY_MS = 900;

async function salvageFailedQuickReply(userId: number, item: PendingChatReply | null): Promise<void> {
  const body = String(item?.body || '').trim();
  const conversationId = String(item?.conversationId || '').trim();
  if (!body || !conversationId) return;
  try {
    const existing = String(await getNativeChatDraft(userId, conversationId) || '').trim();
    // An existing draft is still user's text: the failed reply is appended
    // after a separator instead of silently dropping either half.
    const merged = existing ? `${existing}\n\n${body}` : body;
    await setNativeChatDraft(userId, conversationId, merged);
  } catch {
    // Salvage is best-effort — the failure notification already explains the loss.
  }
}

function quickReplyTimeoutError(): Error {
  return Object.assign(new Error(`quick reply timeout after ${QUICK_REPLY_SEND_TIMEOUT_MS}ms`), {
    code: 'ECONNABORTED',
    config: {},
    isAxiosError: true,
    response: undefined,
  });
}

async function withQuickReplyDeadline<T>(operation: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const timeout = setTimeout(
      () => finish(() => reject(quickReplyTimeoutError())),
      QUICK_REPLY_SEND_TIMEOUT_MS,
    );
    void operation.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

async function finishHandledAction(
  result: Notifications.BackgroundNotificationTaskResult,
): Promise<Notifications.BackgroundNotificationTaskResult> {
  void Notifications.clearLastNotificationResponseAsync().catch(() => undefined);
  return result;
}

function isNotificationResponse(
  data: Notifications.NotificationTaskPayload,
): data is Notifications.NotificationResponse {
  return Boolean(data && typeof data === 'object' && 'actionIdentifier' in data && 'notification' in data);
}

function pendingReplyFromDetails(
  details: NotificationActionDetails,
  userId: number,
): PendingChatReply {
  return {
    id: details.clientMessageId,
    userId,
    conversationId: details.conversationId,
    messageId: details.messageId,
    body: details.body,
    notificationId: details.notificationId,
    route: details.route,
    createdAt: Date.now(),
    attempts: 0,
  };
}

export async function handleNotificationBackgroundTask(
  data: Notifications.NotificationTaskPayload,
  taskError?: unknown,
): Promise<Notifications.BackgroundNotificationTaskResult> {
  if (taskError) return Notifications.BackgroundNotificationTaskResult.Failed;
  if (!isNotificationResponse(data)) {
    void reconcileNativeBadge({ force: true }).catch(() => undefined);
    return Notifications.BackgroundNotificationTaskResult.NewData;
  }

  const action = String(data.actionIdentifier || '').trim();
  const userId = await tokenStore.getSessionUserId();
  const recipientUserId = Number(notificationData(data).recipient_user_id || 0);

  if (action === HUBIT_MAIL_REPLY_ACTION) {
    if (!userId || recipientUserId !== userId) {
      return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
    }
    const sent = await replyToMailNotification(await getNotificationActionDetails(data), userId);
    if (sent) void reconcileNativeBadge({ force: true }).catch(() => undefined);
    return finishHandledAction(sent
      ? Notifications.BackgroundNotificationTaskResult.NewData
      : Notifications.BackgroundNotificationTaskResult.Failed);
  }

  if (action === HUBIT_CHAT_RETRY_REPLY_ACTION) {
    if (!userId || (recipientUserId > 0 && recipientUserId !== userId)) {
      return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
    }
    const pendingId = String(notificationData(data).pending_action_id || '').trim();
    if (!pendingId) return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
    const result = await retryPendingChatReply(pendingId, userId);
    if (result.status === 'sent' && result.item) await showReplySent(result.item);
    else if (result.status === 'pending' && result.item) await showReplyPending(result.item);
    else if (result.item) await showReplyFailed(result.item);
    void reconcileNativeBadge({ force: true }).catch(() => undefined);
    return finishHandledAction(result.status === 'discarded'
      ? Notifications.BackgroundNotificationTaskResult.Failed
      : Notifications.BackgroundNotificationTaskResult.NewData);
  }

  if (
    action !== HUBIT_CHAT_REPLY_ACTION
    && action !== HUBIT_CHAT_MARK_READ_ACTION
    && action !== HUBIT_MAIL_MARK_READ_ACTION
  ) {
    return Notifications.BackgroundNotificationTaskResult.NoData;
  }
  if (!userId || (recipientUserId > 0 && recipientUserId !== userId)) {
    return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
  }

  const details = await getNotificationActionDetails(data);
  if (action !== HUBIT_CHAT_REPLY_ACTION) return handleChatOrReadAction(data, details, userId);
  if (recipientUserId !== userId || !details.notificationId) {
    return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
  }
  const key = JSON.stringify([userId, details.conversationId, details.clientMessageId]);
  const active = activeChatReplies.get(key);
  if (active) return active;
  const operation = handleChatOrReadAction(data, details, userId).finally(() => activeChatReplies.delete(key));
  activeChatReplies.set(key, operation);
  return operation;
}

async function handleChatOrReadAction(
  data: Notifications.NotificationResponse,
  details: NotificationActionDetails,
  userId: number,
): Promise<Notifications.BackgroundNotificationTaskResult> {
  const { action } = details;
  const replyItem = action === HUBIT_CHAT_REPLY_ACTION ? pendingReplyFromDetails(details, userId) : null;
  try {
    let sendingFeedback: Promise<void> | null = null;
    let sendingTimer: ReturnType<typeof setTimeout> | null = null;
    if (replyItem) {
      sendingTimer = setTimeout(() => { sendingFeedback = showReplySending(replyItem); }, SENDING_FEEDBACK_DELAY_MS);
    }
    try {
      if (action === HUBIT_CHAT_REPLY_ACTION) {
        await withQuickReplyDeadline(processNotificationAction(data, details));
      } else {
        await processNotificationAction(data, details);
      }
    } finally {
      if (sendingTimer) clearTimeout(sendingTimer);
      // A «sending» update still in flight must land before the final one.
      if (sendingFeedback) await sendingFeedback;
    }
    if (replyItem) {
      await showReplySent(replyItem);
    }
    void reconcileNativeBadge({ force: true }).catch(() => undefined);
    return finishHandledAction(Notifications.BackgroundNotificationTaskResult.NewData);
  } catch (error) {
    if (action === HUBIT_MAIL_MARK_READ_ACTION) {
      if (!isRetryableOfflineError(error) || !userId) {
        return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
      }
      if (!details.messageId) {
        return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
      }
      await queueMailMessageRead(userId, details.mailboxId, details.messageId);
      await dismissHandledNotification(data);
      return finishHandledAction(Notifications.BackgroundNotificationTaskResult.NewData);
    }
    if (!isRetryableOfflineError(error) || !userId) {
      if (replyItem) {
        // A definitive rejection (permissions, deleted conversation) must not
        // drop the typed text: salvage it into the conversation draft — never
        // overwriting an existing one.
        await salvageFailedQuickReply(userId, replyItem);
        await showReplyFailed(replyItem);
      }
      return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
    }

    if (action === HUBIT_CHAT_MARK_READ_ACTION) {
      if (!details.conversationId || !details.messageId) {
        return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
      }
      await queueConversationRead(userId, details.conversationId, details.messageId);
      await dismissHandledNotification(data);
    } else if (replyItem) {
      try {
        const item = await queuePendingChatReply(replyItem);
        await showReplyPending(item);
      } catch {
        // The pending queue is full (or storage failed): the typed body must
        // not vanish with the dead retry — salvage it into the draft and end
        // with a terminal notice instead of a retry action that cannot work.
        await salvageFailedQuickReply(userId, replyItem);
        await showReplyFailed(replyItem);
        return finishHandledAction(Notifications.BackgroundNotificationTaskResult.Failed);
      }
    }
    return finishHandledAction(Notifications.BackgroundNotificationTaskResult.NewData);
  }
}

if (!TaskManager.isTaskDefined(HUBIT_NOTIFICATION_BACKGROUND_TASK)) {
  TaskManager.defineTask<Notifications.NotificationTaskPayload>(
    HUBIT_NOTIFICATION_BACKGROUND_TASK,
    ({ data, error }) => handleNotificationBackgroundTask(data, error),
  );
}

if (Platform.OS === 'android') {
  void Notifications.registerTaskAsync(HUBIT_NOTIFICATION_BACKGROUND_TASK).catch(() => undefined);
}
