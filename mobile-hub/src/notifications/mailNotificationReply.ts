import * as Crypto from 'expo-crypto';
import { getMailMessage, sendMailMessage } from '../api/mailApi';
import { getSessionGeneration, getSessionUserId } from '../auth/tokenStore';
import { createMailQuickReplyDraftSession } from '../mail/mailQuickReplyDrafts';
import { buildMailQuickReply } from '../mail/nativeMailModel';
import { showMailReplyFeedback } from './notificationActionFeedback';
import type { NotificationActionDetails } from './notificationActions';

const inFlight = new Map<string, Promise<boolean>>();

export function replyToMailNotification(details: NotificationActionDetails, userId: number): Promise<boolean> {
  const { notificationId, mailboxId, messageId } = details;
  // Android can deliver one action to both the task and the foreground listener.
  const scope = JSON.stringify([userId, mailboxId, messageId, notificationId]);
  const active = inFlight.get(scope);
  if (active) return active;
  const operation = sendReply(details, userId, scope).finally(() => inFlight.delete(scope));
  inFlight.set(scope, operation);
  return operation;
}

async function sendReply(details: NotificationActionDetails, userId: number, scope: string): Promise<boolean> {
  const { notificationId, mailboxId, messageId, body } = details;
  const route = `/mail?message=${encodeURIComponent(messageId)}&mailbox_id=${encodeURIComponent(mailboxId)}`;
  const feedback = async (title: string, message: string, sent = false) => {
    await showMailReplyFeedback(notificationId, route, title, message, sent);
    return sent;
  };
  if (!notificationId || !mailboxId || !messageId || !body || body.length > 12000) {
    return feedback('Ответ не отправлен', 'Откройте письмо и проверьте текст ответа.');
  }
  const generation = getSessionGeneration();
  const draft = createMailQuickReplyDraftSession({ userId, mailboxId, kind: 'message', entityId: messageId });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let saved = false;
  let pending = false;
  try {
    const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, scope);
    const key = `mail-notification:${digest}`;
    const state = await draft.reserveNotificationReply(body, key);
    if (state === 'occupied') {
      return feedback('Ответ не отправлен', 'У письма уже есть черновик. Откройте письмо для ответа.');
    }
    if (state === 'pending') {
      return feedback('Отправка не подтверждена', 'Проверьте «Отправленные» перед повтором.');
    }
    if (state === 'reserved') {
      saved = true;
      const source = await getMailMessage(messageId, mailboxId, controller.signal);
      // Never use a display name, a push-provided address or the default mailbox.
      const context = source.compose_context;
      const recipients = context?.reply?.to;
      if (source.id !== messageId || (source.mailbox_id || context?.mailbox_id) !== mailboxId
        || (context?.mailbox_id && context.mailbox_id !== mailboxId)
        || !Array.isArray(recipients) || recipients.length !== 1 || !recipients[0]?.trim()
        || context?.reply?.cc?.length) {
        return feedback('Ответ сохранён', 'Проверьте получателя и ящик в письме.');
      }
      const payload = buildMailQuickReply(source, mailboxId, body);
      await draft.prepareSend(body, payload, () => key, undefined, true);
      pending = true;
      if (await getSessionUserId() !== userId || generation !== getSessionGeneration() || controller.signal.aborted) {
        await draft.resolvePending(false, key);
        return feedback('Ответ не отправлен', 'Откройте исходное письмо для повтора.');
      }
      await sendMailMessage(payload, { idempotencyKey: key, signal: controller.signal });
      await draft.completeSend(key);
    }
    return feedback('Ответ отправлен', 'Письмо отправлено.', true);
  } catch {
    if (pending) return feedback('Отправка не подтверждена', 'Проверьте «Отправленные» перед повтором.');
    return saved
      ? feedback('Ответ сохранён', 'Откройте письмо и повторите отправку.')
      : feedback('Ответ не отправлен', 'Откройте исходное письмо для ответа.');
  } finally {
    clearTimeout(timeout);
  }
}
