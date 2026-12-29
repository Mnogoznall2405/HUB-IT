import { apiClient } from './http';

const states = new Set(['running', 'waiting', 'stopping', 'stopped', 'done', 'interrupted']);
const count = (value) => Number.isSafeInteger(value) && value >= 0;

export async function readAssistantWork({ bindingId, sessionId, signal, stopId }) {
  const options = { signal, timeout: 6000, headers: { 'X-Hub-Binding-Id': bindingId } };
  const { data } = stopId
    ? await apiClient.post('/assistant/work/stop', { session_id: sessionId, input_id: stopId }, options)
    : await apiClient.get('/assistant/work', { ...options, params: { session_id: sessionId } });
  const work = data?.work;
  if (work === null && !stopId) return null;
  if (work?.session_id !== sessionId || typeof work.input_id !== 'string' || !/^msg_[A-Za-z0-9]{1,60}$/.test(work.input_id)
    || (stopId && work.input_id !== stopId) || !states.has(work.status)
    || !count(work.position) || !work.position || !count(work.steps) || !count(work.files)
    || typeof work.can_stop !== 'boolean') throw new Error('Invalid assistant work response');
  return work;
}
