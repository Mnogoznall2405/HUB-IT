/* global AbortController URLSearchParams document window */
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import hubTasksAPI from '../../api/hubTasks';
import { HUB_REALTIME_CONNECTED_EVENT, HUB_REALTIME_TASK_EVENT } from '../../lib/hubRealtimeSocket';

const FRESH_MS = 15_000;

export const projectId = group => 'bsbf:' + String(group.group_ref).toLowerCase();

export function useConstructionTasks(groups, enabled) {
  const { user, hasPermission } = useAuth();
  const canRead = hasPermission('tasks.read');
  const scope = hasPermission('tasks.manage_all') ? 'all' : 'department';
  const ids = enabled && canRead ? [...new Set(groups.filter(g => g?.group_ref).map(projectId))].sort().join(',') : '';
  const key = JSON.stringify([user?.id, user?.department, scope, ids]);
  const [snapshot, setSnapshot] = useState(null);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n + 1), []);

  useEffect(() => {
    setSnapshot(old => old?.key === key ? old : null);
    if (!ids) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    let invalidated = false;
    let lastSuccess = null;
    let changeTimer;

    async function read() {
      const tasks = new Map();
      const projects = ids.split(',');
      let partial = false;
      for (let i = 0; i < projects.length; i += 50) {
        const batch = projects.slice(i, i + 50);
        let offset = 0;
        while (!signal.aborted) {
          const params = new URLSearchParams({ scope, sort_by: 'updated_at', sort_dir: 'desc', limit: '200', offset: String(offset) });
          batch.forEach(id => params.append('project_id', id));
          const page = await hubTasksAPI.getTasks(params, { signal });
          if (signal.aborted || invalidated) return;
          if (!Array.isArray(page?.items) || page.items.some(t => !batch.includes(t.project_id))) throw new Error();
          page.items.forEach(task => tasks.set(task.id, task));
          offset += page.items.length;
          partial ||= Boolean(page.truncated);
          if (offset >= page.total) break;
          if (!page.items.length || offset >= 2000) {
            partial = true;
            break;
          }
        }
      }
      return { key, items: [...tasks.values()], partial };
    }

    async function load() {
      if (signal.aborted || loading || document.visibilityState === 'hidden') return;
      if (!invalidated && lastSuccess !== null && Date.now() - lastSuccess < FRESH_MS) return;
      window.clearTimeout(changeTimer);
      changeTimer = null;
      loading = true;
      invalidated = false;
      setSnapshot(old => old?.key === key ? { ...old, loading: true } : null);
      try {
        const next = await read();
        if (signal.aborted || invalidated) return;
        lastSuccess = Date.now();
        setSnapshot(next);
      } catch {
        if (signal.aborted || invalidated) return;
        lastSuccess = null;
        setSnapshot({ key, error: true });
      } finally {
        loading = false;
        if (invalidated) void load();
      }
    }

    // Task events carry no project ID. Coalesce bursts and replay once after an in-flight read.
    function onTaskChanged() {
      invalidated = true;
      if (loading || changeTimer || document.visibilityState === 'hidden') return;
      changeTimer = window.setTimeout(load, 75);
    }

    void load();
    window.addEventListener('focus', load);
    document.addEventListener('visibilitychange', load);
    window.addEventListener(HUB_REALTIME_CONNECTED_EVENT, load);
    window.addEventListener(HUB_REALTIME_TASK_EVENT, onTaskChanged);
    const interval = window.setInterval(load, 90_000);
    return () => {
      controller.abort();
      window.removeEventListener('focus', load);
      document.removeEventListener('visibilitychange', load);
      window.removeEventListener(HUB_REALTIME_CONNECTED_EVENT, load);
      window.removeEventListener(HUB_REALTIME_TASK_EVENT, onTaskChanged);
      window.clearTimeout(changeTimer);
      window.clearInterval(interval);
    };
  }, [ids, key, revision, scope]);

  return {
    ...(snapshot?.key === key ? snapshot : { loading: Boolean(ids) }),
    refresh,
    canCreate: canRead && (hasPermission('tasks.create') || hasPermission('tasks.write')),
  };
}
