import apiClient from './client';
import { detectChatBodyFormat } from '../chat/chatMarkdown';
import { normalizeChatMessage } from '../chat/chatModels';
import type { ChatMessage } from './types';

export type ScheduledText = { id: string; body: string; scheduled_for: string; status: string; reply_to_message_id?: string | null };
export async function deliveryCapabilities() {
  const { data } = await apiClient.get('/chat/config');
  return {
    scheduled: data?.scheduled_messages_enabled === true,
    safeSchedule: data?.scheduled_idempotency_enabled === true,
    quiet: data?.silent_messages_enabled === true,
  };
}
const route = (id: string) => '/chat/conversations/' + encodeURIComponent(id);
const payload = (body: string, replyId?: string) => ({
  body, body_format: detectChatBodyFormat(body), reply_to_message_id: replyId,
});
export async function scheduleText(id: string, body: string, date: Date, clientId: string, replyId?: string) {
  // Never downgrade to POST. A timed-out request may still commit after a queue read.
  const { data } = await apiClient.put(route(id) + '/scheduled/' + encodeURIComponent(clientId), {
    ...payload(body, replyId), scheduled_for: date.toISOString(),
  });
  if (!data?.id || data.conversation_id !== id || data.body !== body
    || !Number.isFinite(Date.parse(data.scheduled_for))
    || (data.reply_to_message_id ?? undefined) !== replyId
    || !['scheduled', 'sending', 'sent', 'cancelled', 'failed'].includes(data.status)) {
    throw new Error('Проверьте список отложенных сообщений');
  }
  return {
    status: data.status as 'scheduled' | 'sending' | 'sent' | 'cancelled' | 'failed',
    when: new Date(data.scheduled_for),
  };
}
export async function scheduledTexts(id: string): Promise<ScheduledText[]> {
  const { data } = await apiClient.get(route(id) + '/scheduled');
  if (!Array.isArray(data?.items)) throw new Error('Не удалось получить список');
  return data.items.filter((item: ScheduledText & { conversation_id: string }) =>
    item?.conversation_id === id && typeof item.id === 'string' && typeof item.body === 'string'
    && Number.isFinite(Date.parse(item.scheduled_for)));
}
export async function cancelScheduledText(id: string) {
  await apiClient.delete('/chat/scheduled/' + encodeURIComponent(id));
}
export async function sendQuietText(id: string, body: string, clientId: string, replyId?: string): Promise<ChatMessage> {
  // A separate route prevents an older server from dropping an unknown
  // option and delivering an ordinary notification.
  const { data } = await apiClient.post<unknown>(route(id) + '/messages/silent', {
    ...payload(body, replyId), client_message_id: clientId,
  });
  const message = normalizeChatMessage(data);
  if (!message || message.conversation_id !== id || !message.body_text
    || (message.client_message_id && message.client_message_id !== clientId)) {
    throw new Error('Не получено подтверждение');
  }
  return message;
}
