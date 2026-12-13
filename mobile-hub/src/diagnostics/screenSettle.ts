// Network settle time for reads in the current area, not time to first paint.
// A cache hit without a matching read has no network sample.
import { noteUiOpen } from './uiOpenTiming';

const QUIET_MS = 400;
const NO_REQUEST_GIVE_UP_MS = 1_500;
const MAX_TRACE_MS = 30_000;

type Trace = {
  name: string;
  startedAt: number;
  requests: WeakSet<object>;
  pending: number;
  lastActivityAt: number;
  timer: ReturnType<typeof setTimeout>;
};

let trace: Trace | null = null;

function finish(record: boolean): void {
  if (!trace) return;
  clearTimeout(trace.timer);
  if (record) noteUiOpen(`load:${trace.name}`.slice(0, 32), trace.lastActivityAt - trace.startedAt);
  trace = null;
}

function matchesArea(area: string, config: { url?: unknown; method?: unknown }): boolean {
  if (String(config.method ?? 'get').toLowerCase() !== 'get') return false;
  // Inspect locally; never keep paths, identifiers or query parameters in metrics.
  const path = String(config.url ?? '').split(/[?#]/, 1)[0];
  if (/\/(?:unread-counts?|unread-summary)$/.test(path)) return false;
  switch (area) {
    case 'feed': return /^\/hub\/announcements(?:\/|$)/.test(path);
    case 'notifications': return path === '/hub/notifications/poll' || path === '/mail/notifications/feed';
    case 'mail': return path.startsWith('/mail/') && !path.startsWith('/mail/notifications/');
    case 'chat-thread': return /^\/chat\/conversations\/[^/]+(?:\/|$)/.test(path);
    case 'chat': return path === '/chat/conversations' || path === '/chat/folders';
    case 'database': return /^\/(?:database|equipment)(?:\/|$)/.test(path);
    case 'computers': return path.startsWith('/inventory/computers/');
    case 'scan-center': return path.startsWith('/scan/');
    default: return path.replace(/^\/hub\//, '/').split('/')[1] === area;
  }
}

export function beginScreenLoadTrace(screen: string, now: number = Date.now()): void {
  finish(false);
  trace = {
    name: screen, startedAt: now, requests: new WeakSet(), pending: 0, lastActivityAt: now,
    timer: setTimeout(resetScreenLoadTrace, NO_REQUEST_GIVE_UP_MS),
  };
}

export function noteScreenRequestStart(config: object): void {
  if (!trace || trace.requests.has(config) || !matchesArea(trace.name, config)) return;
  trace.requests.add(config);
  if (++trace.pending === 1) {
    clearTimeout(trace.timer);
    trace.timer = setTimeout(resetScreenLoadTrace, Math.max(0, trace.startedAt + MAX_TRACE_MS - Date.now()));
  }
}

export function noteScreenRequestEnd(config: object): void {
  if (!trace || !trace.requests.delete(config) || --trace.pending !== 0) return;
  trace.lastActivityAt = Date.now();
  clearTimeout(trace.timer);
  trace.timer = setTimeout(() => finish(true), QUIET_MS);
}

export function resetScreenLoadTrace(): void {
  finish(false);
}
