import { useEffect, useRef, useState } from 'react';
import apiClient from '../api/client';
import type { ChatConversationAttachment } from '../api/types';
import { normalizeChatMessage } from './chatModels';

type MatchPage = {
  key: string;
  files: ChatConversationAttachment[];
  state: 'searching' | 'more' | 'done' | 'fallback' | 'failed';
};

/** Search all accessible history. The search endpoint returns messages, so
 * filter albums and captions down to the actual filename matches. */
export function useGalleryFileSearch(id: string | undefined, query: string, enabled: boolean) {
  const [result, setResult] = useState<MatchPage | null>(null);
  const next = useRef<(() => void) | null>(null);
  const key = enabled && query && id ? JSON.stringify([id, query]) : '';
  useEffect(() => {
    if (!key || !id) { setResult(null); return; }
    const controller = new AbortController();
    const signal = controller.signal;
    const files = new Map<string, ChatConversationAttachment>();
    const seen = new Set<string>();
    let before: string | undefined;
    const page = async () => {
      if (signal.aborted) return;
      next.current = null;
      setResult({ key, files: [...files.values()], state: 'searching' });
      try {
        const { data } = await apiClient.get<{ items: unknown[]; has_more: boolean }>(
          '/chat/conversations/' + encodeURIComponent(id) + '/messages/search',
          { signal, params: { q: query, kind: 'file', limit: 100, before_message_id: before } },
        );
        if (signal.aborted) return;
        if (!Array.isArray(data?.items)) throw new Error('Invalid search page');
        let cursor: string | undefined;
        for (const raw of data.items) {
          const message = normalizeChatMessage(raw);
          if (!message || message.conversation_id !== id) continue;
          cursor = message.id;
          if (message.is_deleted) continue;
          for (const file of message.attachments || []) {
            if ((file.media_kind || file.kind) !== 'file' || !file.file_name?.toLocaleLowerCase('ru-RU').includes(query)) continue;
            files.set(file.id, { ...file, message_id: message.id, created_at: message.created_at || undefined });
          }
        }
        if (data.has_more) {
          if (!cursor || seen.has(cursor)) throw new Error('Search cursor did not advance');
          seen.add(cursor);
          before = cursor;
          // A whole page of caption matches may contain no matching filenames.
          // Never follow the next cursor without an explicit user action.
          next.current = page;
        }
        setResult({ key, files: [...files.values()], state: data.has_more ? 'more' : 'done' });
      } catch (error) {
        if (signal.aborted) return;
        const status = (error as { response?: { status?: number } })?.response?.status;
        next.current = page;
        setResult({ key, files: [...files.values()], state: status === 405 || status === 422 ? 'fallback' : 'failed' });
      }
    };
    const timer = setTimeout(() => void page(), 320);
    return () => { controller.abort(); clearTimeout(timer); next.current = null; };
  }, [id, key, query]);
  return { result: key && key === result?.key ? result : null, loadNext: () => next.current?.() };
}
