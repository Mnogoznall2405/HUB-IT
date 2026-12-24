/* global AbortSignal */
/**
 * Bounded client for the server-side shared OpenCode transcript (/assistant/history).
 * The binding id is proof of the live portal session, never authority: the server
 * recomputes it per request. Every method fails closed once the owning frame is
 * disposed or the account changes, so a late response can never write into a
 * replacement session.
 */
import { apiClient } from './http';

export const createAssistantHistoryApi = ({ bindingId, signal, isCurrent, onError }) => {
  const current = () => !signal.aborted && isCurrent();
  const options = { signal, timeout: 6000, headers: { 'X-Hub-Binding-Id': bindingId } };
  const check = () => { if (!current()) throw new Error('stale'); };
  const get = async (params) => {
    check();
    const { data } = await apiClient.get('/assistant/history', { ...options, params });
    check();
    return data;
  };
  return {
    current,
    onError,
    list: async () => (await get({})).sessions,
    read: async (session_id, before) => (await get({ session_id, before })).turns,
    write: async (body) => {
      check();
      const { data } = await apiClient.post('/assistant/history', body, options);
      check();
      return data.position;
    },
  };
};
