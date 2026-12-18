import { useCallback, useEffect, useRef, useState } from 'react';

import { chatAPI } from '../../api/client';
import { CHAT_FEATURE_ENABLED } from '../../lib/chatFeature';
import { getOrFetchSWR, peekSWRCache } from '../../lib/swrCache';

const MAX_DEFER_MS = 5000;

export function resolveChatHealthErrorMessage(error, fallback = 'Не удалось проверить состояние chat backend.') {
  return String(error?.response?.data?.detail || fallback).trim() || fallback;
}

export default function useChatHealthBootstrap({
  inboxReady = true,
  taskViewerId = '',
  setHealth,
  setHealthError,
}) {
  const [settled, setSettled] = useState(false);
  const [overdue, setOverdue] = useState(false);
  const loadHealth = useCallback(async () => {
    if (!CHAT_FEATURE_ENABLED) return;
    try {
      if (taskViewerId) {
        const key = ['chat', 'task-health', taskViewerId];
        const cached = peekSWRCache(key, { staleTimeMs: 10_000 });
        const result = cached?.isFresh ? cached : await getOrFetchSWR(key, () => chatAPI.getHealth(), { force: true });
        setHealth(result.data);
      } else {
        setHealth(await chatAPI.getHealth());
      }
      setHealthError('');
    } catch (error) {
      setHealth(null);
      setHealthError(resolveChatHealthErrorMessage(error));
    } finally {
      setSettled(true);
    }
  }, [setHealth, setHealthError, taskViewerId]);

  // One deadline from mount, including a stalled inbox or health request.
  useEffect(() => {
    if (!CHAT_FEATURE_ENABLED || settled) return undefined;
    const timer = setTimeout(() => setOverdue(true), MAX_DEFER_MS);
    return () => clearTimeout(timer);
  }, [settled]);

  // Switching threads toggles readiness again, even while the first read is pending.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || (!inboxReady && !overdue) || !CHAT_FEATURE_ENABLED) return;
    started.current = true;
    void loadHealth();
  }, [inboxReady, overdue, loadHealth]);

  return { loadHealth, readyForBackgroundReads: settled || overdue };
}
