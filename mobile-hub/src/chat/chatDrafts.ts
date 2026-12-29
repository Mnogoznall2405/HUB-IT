import * as SecureStore from 'expo-secure-store';
import type { ChatMessage } from '../api/types';
import type { NativePickedFile } from '../files/nativeFilePicker';
import { persistNativeChatDraftFiles, clearNativeChatDraftFiles, deleteUnreferencedChatFiles, pinNativeChatDraftFiles } from './nativeChatDraftFiles';

export type UnconfirmedDelivery = { kind: 'schedule'; at: number; id?: string } | { kind: 'quiet'; id: string };
export type NativeChatDraftContext = {
  unconfirmed?: UnconfirmedDelivery;
  mode?: { type: 'reply' | 'edit'; message: ChatMessage };
  beforeEditText?: string;
  beforeEditReply?: ChatMessage;
  files?: NativePickedFile[];
};

import { CHAT_DRAFT_STORAGE_KEY as STORAGE_KEY, enqueueNativeChatStorage as mutateDrafts, waitForNativeChatStorage } from './nativeChatStorageQueue';
const MAX_DRAFTS = 20;
const MAX_TEXT_LENGTH = 10_000;
const MAX_TOTAL_CHARACTERS = 64_000;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
let generation = 0;
const pendingCopies = new Map<string, symbol>();

/** A mounted editor must not recreate drafts after explicit logout cleanup. */
export function createNativeChatDraftWriter(userId: number, conversationId: string) {
  const lease = generation;
  return (text: string, context?: NativeChatDraftContext): Promise<void> => {
    if (lease !== generation) return Promise.reject(new Error('Сеанс сохранения черновика завершён'));
    return setNativeChatDraft(userId, conversationId, text, context);
  };
}

export class NativeChatDraftLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NativeChatDraftLimitError';
  }
}


export type NativeChatDraft = {
  userId: number;
  conversationId: string;
  text: string;
  updatedAt: number;
  context?: NativeChatDraftContext;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validateContext(value: unknown, conversationId: string): void {
  if (value === undefined) return;
  const invalid = () => { throw new Error('Не удалось прочитать черновики: повреждён контекст сообщения.'); };
  if (!isRecord(value)) return invalid();
  if (value.unconfirmed !== undefined) {
    const pending = value.unconfirmed;
    if (!isRecord(pending)) return invalid();
    if (pending.kind === 'schedule') {
      if (typeof pending.at !== 'number' || !Number.isFinite(new Date(pending.at).getTime())) return invalid();
      if (pending.id !== undefined && (typeof pending.id !== 'string' || !/^mobile-[a-zA-Z0-9._:-]{1,121}$/.test(pending.id))) return invalid();
    } else if (pending.kind !== 'quiet' || typeof pending.id !== 'string' || !pending.id || pending.id.length > 128) return invalid();
  }
  if (value.beforeEditText !== undefined && typeof value.beforeEditText !== 'string') return invalid();
  const mode = value.mode;
  if (mode !== undefined && (!isRecord(mode) || !['reply', 'edit'].includes(String(mode.type)) || !isRecord(mode.message))) return invalid();
  if (value.beforeEditReply !== undefined && (!isRecord(mode) || mode.type !== 'edit')) return invalid();
  for (const message of [isRecord(mode) ? mode.message : undefined, value.beforeEditReply]) {
    if (message === undefined) continue;
    if (!isRecord(message)) return invalid();
    if (typeof message.id !== 'string' || !message.id.trim()
      || (message.conversation_id !== undefined && message.conversation_id !== conversationId)
      || (message.body_text !== undefined && message.body_text !== null && typeof message.body_text !== 'string')) return invalid();
  }
  if (value.files !== undefined) {
    if (!Array.isArray(value.files)) return invalid();
    for (const file of value.files) {
      if (!isRecord(file) || typeof file.uri !== 'string' || !file.uri.trim()
        || typeof file.name !== 'string' || typeof file.mimeType !== 'string'
        || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0) return invalid();
    }
  }
}

function normalizeDrafts(value: unknown, now = Date.now()): NativeChatDraft[] {
  if (!Array.isArray(value)) return [];
  const byKey = new Map<string, NativeChatDraft>();
  for (const raw of value) {
    if (!isRecord(raw)) throw new Error('Не удалось прочитать черновики');
    const item = raw as Partial<NativeChatDraft>;
    if (typeof item.userId !== 'number' || !Number.isInteger(item.userId) || item.userId <= 0
      || typeof item.conversationId !== 'string' || !item.conversationId.trim()
      || typeof item.text !== 'string'
      || typeof item.updatedAt !== 'number' || !Number.isFinite(item.updatedAt) || item.updatedAt <= 0) {
      throw new Error('Не удалось прочитать черновики');
    }
    const userId = item.userId;
    const conversationId = item.conversationId.trim();
    const text = item.text;
    const updatedAt = item.updatedAt;
    validateContext(item.context, conversationId);
    if (
      (!text.trim() && !item.context?.mode && !item.context?.files?.length)
      || now - updatedAt > MAX_AGE_MS
    ) continue;
    const key = `${userId}:${conversationId}`;
    const previous = byKey.get(key);
    if (!previous || updatedAt > previous.updatedAt) {
      byKey.set(key, { userId, conversationId, text, updatedAt, ...(item.context ? { context: item.context } : {}) });
    }
  }
  return [...byKey.values()].sort((left, right) => right.updatedAt - left.updatedAt);
}

async function loadDrafts(): Promise<NativeChatDraft[]> {
  const raw = await SecureStore.getItemAsync(STORAGE_KEY);
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : []; }
  catch { throw new Error('Не удалось прочитать черновики'); }
  if (!Array.isArray(parsed)) throw new Error('Не удалось прочитать черновики');
  return normalizeDrafts(parsed);
}

async function saveDrafts(drafts: NativeChatDraft[]): Promise<void> {
  const normalized = normalizeDrafts(drafts);
  // Quotas must fail the write, never evict or truncate a different draft.
  if (normalized.length > MAX_DRAFTS
    || normalized.reduce((total, item) => total + item.text.length, 0) > MAX_TOTAL_CHARACTERS
    || JSON.stringify(normalized).length > 262_144) {
    throw new NativeChatDraftLimitError('Черновик не сохранён: достигнут лимит черновиков. Отправьте или очистите ненужные черновики в других диалогах.');
  }
  if (normalized.length) {
    await SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify(normalized));
  } else {
    await SecureStore.deleteItemAsync(STORAGE_KEY);
  }
}

export async function getNativeChatDraft(userId: number, conversationId: string): Promise<string> {
  return (await getNativeChatDraftState(userId, conversationId))?.text || '';
}

/** F-DRAFT-INBOX: conversation_id → one-line draft preview for the inbox row. */
export async function listNativeChatDraftPreviews(userId: number): Promise<Map<string, string>> {
  await waitForNativeChatStorage();
  const drafts = await loadDrafts();
  const result = new Map<string, string>();
  for (const item of drafts) {
    if (item.userId !== Number(userId)) continue;
    const text = item.text.trim().replace(/\s+/g, ' ');
    result.set(
      item.conversationId,
      text || (item.context?.files?.length ? 'Вложения' : '…'),
    );
  }
  return result;
}

export async function getNativeChatDraftState(userId: number, conversationId: string): Promise<NativeChatDraft | null> {
  await waitForNativeChatStorage();
  const drafts = await loadDrafts();
  return drafts.find((item) => (
    item.userId === Number(userId)
    && item.conversationId === String(conversationId || '').trim()
  )) || null;
}

export async function setNativeChatDraft(
  userId: number,
  conversationId: string,
  text: string,
  context?: NativeChatDraftContext,
): Promise<void> {
  const normalizedUserId = Number(userId || 0);
  const normalizedConversationId = String(conversationId || '').trim();
  const normalizedText = String(text || '');
  if (!Number.isInteger(normalizedUserId) || normalizedUserId <= 0 || !normalizedConversationId) return;
  validateContext(context, normalizedConversationId);
  if (normalizedText.length > MAX_TEXT_LENGTH) {
    throw new NativeChatDraftLimitError('Черновик не сохранён: текст длиннее 10 000 символов. Сократите текст перед сохранением.');
  }
  // Real File.copy() runs (hundreds of MB at times) outside the serialized
  // storage queue — a draft autosave must not block outbox put/claim. The pin
  // covers the whole operation: while the metadata commit waits in the queue,
  // an overtaking file-reference check must not reclaim the fresh copies.
  const saveGeneration = generation;
  const draftKey = `${normalizedUserId}:${normalizedConversationId}`;
  const copy = context?.files?.length ? Symbol() : null;
  if (copy) pendingCopies.set(draftKey, copy);
  else pendingCopies.delete(draftKey);
  let unpinSource = context?.files?.length ? pinNativeChatDraftFiles(context.files) : null;
  let storedFiles: NativePickedFile[] | null = null;
  let unpinCopies: (() => void) | null = null;
  try {
    storedFiles = context?.files?.length
      ? await persistNativeChatDraftFiles(normalizedUserId, context.files)
      : null;
    if (saveGeneration !== generation) throw new Error('Сеанс сохранения черновика завершён');
    if (storedFiles) unpinCopies = pinNativeChatDraftFiles(storedFiles);
    const storedContext = storedFiles ? { ...context, files: storedFiles } : context;
    // A slow copy must not join (and coalesce) the queue after a newer edit or clear.
    const superseded = copy && pendingCopies.get(draftKey) !== copy;
    const committed = !superseded && await mutateDrafts(async () => {
      if (saveGeneration !== generation) return false;
      const stored = await loadDrafts();
      if (saveGeneration !== generation) return false;
      const candidates = stored.filter((item) => item.userId === normalizedUserId && item.conversationId === normalizedConversationId)
        .flatMap((item) => item.context?.files?.map((file) => file.uri) || []);
      // Keep the previous draft on disk until the replacement copy + metadata write both succeed.
      const nextDrafts = stored.filter((item) => (
        item.userId !== normalizedUserId || item.conversationId !== normalizedConversationId
      ));
      if (normalizedText.trim() || storedContext?.mode || storedContext?.files?.length) {
        nextDrafts.push({
          userId: normalizedUserId,
          conversationId: normalizedConversationId,
          text: normalizedText,
          updatedAt: Date.now(),
          ...(storedContext ? { context: storedContext } : {}),
        });
      }
      await saveDrafts(nextDrafts);
      const retained = new Set(nextDrafts.flatMap((item) => item.context?.files?.map((file) => file.uri) || []));
      const removed = candidates.filter((uri) => !retained.has(uri));
      await deleteUnreferencedChatFiles(removed).catch(() => undefined);
      return true;
    // A delivery request must wait for its own durable write. A subsequent
    // typing autosave can otherwise resolve a queued write without running it.
    }, { lane: 'draft', coalesceKey: context?.unconfirmed ? undefined : draftKey });
    if (context?.unconfirmed && (committed !== true || saveGeneration !== generation)) {
      throw new Error('Сеанс сохранения черновика завершён');
    }
    if (committed !== true && storedFiles?.length) {
      // The commit was coalesced by a newer queued draft before it ran — the
      // copies it just made are unreferenced; reclaim them now, not at logout.
      // Shared copies (the newer write reused them via the copies cache) are
      // still referenced by its pin, so deleteUnreferencedChatFiles skips them.
      unpinCopies?.();
      unpinCopies = null;
      unpinSource?.();
      unpinSource = null;
      const uris = storedFiles.map((file) => file.uri);
      await mutateDrafts(() => deleteUnreferencedChatFiles(uris)).catch(() => undefined);
    }
  } catch (error) {
    // A rejected/failed commit leaves the copies it just made orphaned. Release
    // this save's pins first or the reference check treats them as still in use.
    if (storedFiles?.length) {
      unpinCopies?.();
      unpinCopies = null;
      unpinSource?.();
      unpinSource = null;
      const uris = storedFiles.map((file) => file.uri);
      await mutateDrafts(() => deleteUnreferencedChatFiles(uris)).catch(() => undefined);
    }
    throw error;
  } finally {
    if (copy && pendingCopies.get(draftKey) === copy) pendingCopies.delete(draftKey);
    unpinCopies?.();
    unpinSource?.();
  }
}

export async function clearNativeChatDraft(userId: number, conversationId: string): Promise<void> {
  await setNativeChatDraft(userId, conversationId, '');
}

export async function clearAllNativeChatDrafts(): Promise<void> {
  generation += 1;
  pendingCopies.clear();
  return mutateDrafts(async () => {
    await SecureStore.deleteItemAsync(STORAGE_KEY);
    clearNativeChatDraftFiles();
  }, { lane: 'draft' });
}
