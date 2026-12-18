import { createContext } from 'react';
import { getOrFetchSWR, invalidateSWRCacheByPrefix, peekSWRCache } from '../../lib/swrCache';

export const ChatGroupDetailContext = createContext(null);

export function needsGroupMembers(conversation) {
  return conversation?.kind === 'group' && (!Array.isArray(conversation.members)
    || conversation.members.length < Number(conversation.member_count || 0));
}

// Cache projections only, never the lists of reports or applicants.
export async function readGroupCounter(userId, id, role, name, fetcher, refresh = false) {
  if (!userId) return fetcher();
  const key = ['chat', 'group-profile', userId, id, role, name];
  if (refresh) invalidateSWRCacheByPrefix(...key);
  const cached = peekSWRCache(key, { staleTimeMs: 10_000 });
  if (cached?.isFresh) return cached.data;
  const result = await getOrFetchSWR(key, fetcher, { force: true });
  return result.data;
}

export function invalidateGroupCounter(userId, id, role, name) {
  invalidateSWRCacheByPrefix('chat', 'group-profile', userId, id, role, name);
}

// The loaded conversation detail can predate the live message window. Text,
// reactions and read markers must not discard a paginated gallery.
export function groupAssetVersion(messages, fallback) {
  if (!messages?.length) return fallback || '';
  const assets = [];
  for (const message of messages) {
    if (!message || message.isOptimistic || message.optimisticStatus || message.is_deleted) continue;
    if (message.kind === 'task_share' || message.attachments?.length) {
      assets.push([message.id, message.kind, (message.attachments || []).map(file => file?.id)]);
    }
  }
  return JSON.stringify(assets);
}

export function assetCounts(data) {
  return {
    photos_count: data?.photos_count, videos_count: data?.videos_count,
    files_count: data?.files_count, audio_count: data?.audio_count,
    shared_tasks_count: data?.shared_tasks_count,
  };
}

