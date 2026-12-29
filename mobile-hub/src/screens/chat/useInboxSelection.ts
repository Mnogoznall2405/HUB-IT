import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import * as chatApi from '../../api/chatApi';
import type { ChatConversationSummary } from '../../api/types';
import { isConversationEffectivelyMuted } from '../../chat/chatFolders';
import { showNativeToast } from '../../components/nativeToast';

const LIMIT = 30;
const EMPTY = new Set<string>();
type Action = 'archive' | 'mute' | 'pin' | 'read';
type Summary = ChatConversationSummary;

async function markRead(item: Summary) {
  let id = item.last_message_id?.trim();
  if (!id && item.last_message_seq) {
    const latest = (await chatApi.getMessagesPage(item.id, { limit: 1 })).items[0];
    if (latest?.conversation_id === item.id && latest.conversation_seq === item.last_message_seq) id = latest.id;
  }
  return id;
}

export function useInboxSelection(
  ownerId: number, enabled: boolean, folder: string, rows: Summary[],
  setItems: Dispatch<SetStateAction<Summary[]>>, loadFolders: () => Promise<void>,
) {
  const scope = useMemo(() => ({ active: true }), [ownerId, enabled, folder]);
  const [picked, setPicked] = useState(EMPTY);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    scope.active = true;
    setPicked(EMPTY);
    setBusy(false);
    lock.current = false;
    return () => { scope.active = false; };
  }, [scope]);
  const selected = useMemo(() => enabled && picked.size ? rows.filter(row => picked.has(row.id)) : [], [enabled, rows, picked]);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  useEffect(() => {
    // A read or archive on another device can remove a row from this folder.
    if (enabled && picked.size > selected.length) setPicked(new Set(selected.map(row => row.id)));
  }, [enabled, picked, selected]);
  const selecting = selected.length > 0;
  const toggle = useCallback((item: Summary) => {
    if (!enabled || lock.current || !scope.active) return;
    if (pickedRef.current.size >= LIMIT && !pickedRef.current.has(item.id)) {
      showNativeToast('Слишком много диалогов', `За раз можно выбрать до ${LIMIT} диалогов.`);
      return;
    }
    setPicked(previous => {
      const next = new Set(previous);
      if (!next.delete(item.id) && next.size < LIMIT) next.add(item.id);
      return next;
    });
  }, [enabled, scope]);
  const clear = useCallback(() => { if (!lock.current) setPicked(EMPTY); }, []);
  const archived = selecting && selected.every(row => row.is_archived);
  const muted = selecting && selected.every(row => isConversationEffectivelyMuted(row));
  const pinned = selecting && selected.every(row => row.is_pinned);
  const unread = selected.some(row => Number(row.unread_count) > 0);

  const run = async (action: Action) => {
    if (!selecting || !scope.active || lock.current) return;
    lock.current = true;
    setBusy(true);
    const failed = new Set<string>();
    const changes = new Map<string, Partial<Summary>>();
    const targets = selected.slice();
    const settings = action === 'archive' ? { is_archived: !archived }
      : action === 'mute' ? { is_muted: !muted, muted_until: null } : { is_pinned: !pinned };
    // Two requests at most, one local update and one badge refresh for the batch.
    const worker = async () => {
      while (scope.active && targets.length) {
        const item = targets.shift()!;
        try {
          if (action === 'read') {
            if (!item.unread_count) continue;
            const id = await markRead(item);
            if (!scope.active) return;
            if (!id || !await chatApi.markConversationRead(item.id, id)) {
              failed.add(item.id);
              continue;
            }
            changes.set(item.id, { unread_count: 0, unread_mention_count: 0, viewer_last_read_seq: item.last_message_seq });
          } else {
            const updated = await chatApi.updateConversationSettings(item.id, settings);
            if (updated.id !== item.id) { failed.add(item.id); continue; }
            changes.set(item.id, settings);
          }
        } catch { failed.add(item.id); }
      }
    };
    await Promise.all([worker(), worker()]);
    if (!scope.active) return;
    const originals = new Map(selected.map(row => [row.id, row]));
    const refreshed = new Map<string, Summary>();
    if (action === 'read') {
      // Only counters racing a socket delivery need an authoritative refresh.
      for (const row of selectedRef.current) {
        if (!changes.has(row.id) || row.last_message_seq === originals.get(row.id)?.last_message_seq) continue;
        const latest = await chatApi.getConversation(row.id).catch(() => null);
        if (!scope.active) return;
        if (latest?.id === row.id) refreshed.set(row.id, latest);
      }
    }
    setItems(current => current.map(row => {
      const change = changes.get(row.id);
      if (!change) return row;
      if (action !== 'read') return { ...row, ...change };
      const read = change.viewer_last_read_seq ?? 0;
      if ((row.viewer_last_read_seq ?? 0) > read) return row;
      const before = originals.get(row.id)!;
      if (row.last_message_seq === before.last_message_seq && row.last_message_id === before.last_message_id) return { ...row, ...change };
      const latest = refreshed.get(row.id);
      if (latest && latest.last_message_seq === row.last_message_seq && (latest.viewer_last_read_seq ?? 0) >= read) {
        return { ...row, viewer_last_read_seq: latest.viewer_last_read_seq, unread_count: latest.unread_count,
          unread_mention_count: latest.unread_mention_count };
      }
      const gap = (row.last_message_seq ?? 0) - read;
      if (!read || gap <= 0) return row;
      return { ...row, viewer_last_read_seq: read, unread_count: Math.min(gap, row.unread_count ?? gap),
        unread_mention_count: Math.min(gap, row.unread_mention_count ?? 0) };
    }));
    setPicked(failed);
    lock.current = false;
    setBusy(false);
    if (changes.size) void loadFolders();
    if (failed.size) showNativeToast('Не все диалоги обновлены', 'Для повтора оставили их выделенными.');
  };
  return { selecting, selected, picked, toggle, clear, run, busy, archived, muted, pinned, unread };
}
