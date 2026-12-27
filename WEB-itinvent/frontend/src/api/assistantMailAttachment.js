import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { apiClient } from './http';
import { captureBrowserAccountSession } from '../lib/browserAccountSession';

const endpoint = '/mail/messages/assistant-attachment';
const limit = 8 * 1024 * 1024;
const ttl = 5 * 60_000;
const digest = /^[a-f0-9]{64}$/;
let handoff = null;

export const supportsAssistantAttachment = (file) => Boolean(
  file?.id && !file.is_inline && file.downloadable !== false
  && Number.isSafeInteger(file.size) && file.size > 0 && file.size <= limit
  && typeof file.name === 'string' && file.name.length <= 240
  && !/[\p{C}<>:"/\\|?*]/u.test(file.name)
  && /\.(xlsx|docx|pdf|txt|csv|tsv)$/i.test(file.name),
);

// The route contains just an opaque, single-use reference. Neither mail IDs nor
// document bytes are put in the URL, history state, local storage or a frame.
export function takeMailAttachment(id, owner, bindingId) {
  const item = handoff;
  if (!id || id !== item?.id) return null;
  handoff = null;
  const { account, version, source, expires, label } = item;
  const current = () => Date.now() < expires && account.isCurrent() && account.userKey === String(owner);
  if (!current() || version.binding_id !== bindingId) return null;
  return Object.freeze({
    fromMail: true,
    label,
    name: source.name,
    size: version.size_bytes,
    async arrayBuffer() {
      if (!current()) throw new Error('Selection expired');
      const response = await apiClient.post(endpoint, { ...source, version }, {
        responseType: 'arraybuffer', timeout: 24000,
      });
      const bytes = response.data;
      if (!current() || !(bytes instanceof ArrayBuffer) || bytes.byteLength !== version.size_bytes
        || response.headers['content-type'] !== 'application/octet-stream') throw new Error('File unavailable');
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      if (!current() || Array.from(hash, (n) => n.toString(16).padStart(2, '0')).join('') !== version.sha256) {
        throw new Error('File changed');
      }
      return bytes;
    },
  });
}

export function useMailAttachmentTransfer(user, hasPermission, onError, onStart) {
  const navigate = useNavigate();
  const { key } = useLocation();
  const request = useRef(null);
  useLayoutEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, [key, user?.id]);
  if (!user?.id || !hasPermission('chat.ai.sandbox') || !hasPermission('chat.ai.use') || !hasPermission('mail.access')) return null;
  return async (message, file) => {
    if (!supportsAssistantAttachment(file) || !message?.id || !message.mailbox_id
        || !message.attachments?.some((part) => part.id === file.id && part.name === file.name && part.size === file.size)) {
      onError('Не удалось определить вложение. Откройте письмо заново.');
      return;
    }
    const account = captureBrowserAccountSession();
    if (account.userKey !== String(user.id) || !account.isCurrent()) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const valid = () => request.current === controller && !controller.signal.aborted && account.isCurrent();
    const source = Object.freeze({
      owner_id: Number(user.id), mailbox_id: message.mailbox_id, message_id: message.id,
      attachment_id: file.id, name: file.name, size: file.size,
    });
    try {
      onStart('Проверяю выбранное вложение…');
      const { data: session } = await apiClient.get('/assistant/session-binding', { signal: controller.signal, timeout: 10000 });
      if (!valid()) return;
      const desktop = session?.sharedOpenCode ? false
        : (await import('../lib/opencodeFrameBridge')).isWebView2OpenCodeHostAvailable();
      if (!valid()) return;
      if (session?.hubUserId !== source.owner_id || !session.bindingId
        || (!session.sharedOpenCode && !desktop)) {
        onError('Откройте письмо в основном окне HUB Desktop с доступом к ассистенту.');
        return;
      }
      const { data } = await apiClient.post(endpoint, source, { signal: controller.signal, timeout: 24000 });
      if (!valid()) return;
      if (data?.binding_id !== session.bindingId || !digest.test(data.sha256) || !digest.test(data.selection)
        || !Number.isSafeInteger(data.size_bytes) || data.size_bytes < 1 || data.size_bytes > limit) {
        throw new Error('Invalid selection');
      }
      const id = crypto.randomUUID();
      const files = message.attachments.filter((entry) => entry && !entry.is_inline);
      const number = files.findIndex((entry) => entry.id === source.attachment_id) + 1;
      const title = String(message.subject || '').replace(/\p{C}/gu, ' ').trim().slice(0, 100);
      const label = `Вложение ${number} из ${files.length}${title ? ` · «${title}»` : ''}`;
      handoff = { id, source, label, version: Object.freeze(data), account, expires: Date.now() + ttl };
      window.setTimeout(() => { if (handoff?.id === id) handoff = null; }, ttl);
      navigate('/ai-agent', { state: { mailAttachment: id } });
    } catch {
      if (valid()) onError('Не удалось открыть вложение. Проверьте доступ и повторите выбор из письма.');
    } finally {
      if (request.current === controller) request.current = null;
    }
  };
}
