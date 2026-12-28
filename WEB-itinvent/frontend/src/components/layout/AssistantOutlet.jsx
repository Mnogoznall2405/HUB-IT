import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { isOpenCodePwa } from '../../lib/assistantAccess';

const RETURN_MS = 5 * 60_000;
const BUSY_PROBE_MS = 12_000;
const AssistantRoute = createContext({ active: true });
export const useAssistantRoute = () => useContext(AssistantRoute);

// Never move the iframe to another parent. A move navigates it again in WebView2.
// Only an already revealed OpenCode session registers, never an arbitrary page.
export default function AssistantOutlet({ children, owner, scope }) {
  const { pathname, search } = useLocation();
  const assistant = /^\/ai-agent\/?$/i.test(pathname);
  // In the installed PWA even legacy reply links use the same OpenCode frame.
  const active = assistant && (!search || isOpenCodePwa()) && Boolean(scope);
  // Corporate links render a different surface, like a sibling page. Explicit
  // OpenCode routes must still release the frame before another runtime opens.
  const corporateLink = useMemo(() => {
    if (!assistant || !search) return false;
    const params = new URLSearchParams(search);
    return params.has('replyConversation') || params.has('replyMessage') || params.get('mode') === 'shared';
  }, [assistant, search]);
  const saved = useRef(null);
  const [epoch, setEpoch] = useState(0);
  const reset = useCallback(() => setEpoch((v) => v + 1), []);
  const [runtime, setRuntime] = useState(null);
  const readBusy = runtime?.read;
  const register = useCallback((read, native) => {
    const entry = { read, native };
    setRuntime(entry);
    return () => setRuntime((current) => current === entry ? null : current);
  }, []);
  const [, refresh] = useState(0);

  const last = saved.current;
  const reusable = Boolean(readBusy && scope && (!assistant || active || corporateLink)
    && last?.owner === owner && last.scope === scope && last.epoch === epoch
    && last.account.userKey === owner && last.account.isCurrent());
  // A suspended WebView may deliver a navigation before its expired timer. Keep
  // the old frame hidden during the probe; never remount a running conversation.
  const overdue = Boolean(reusable && last.hidden && Date.now() >= last.until);
  const shown = active && !overdue;
  const route = useMemo(() => ({ active: shown, register }), [shown, register]);
  // Desktop history uses the native host too. A second local controller in
  // this window would compete with a still-running hidden prompt.
  const retainedNative = Boolean(reusable && runtime?.native);
  const sibling = useMemo(() => ({ active: true, retainedNative }), [retainedNative]);
  const mount = active || reusable;
  const cycle = (last?.cycle ?? 0) + (active && last?.hidden && !reusable ? 1 : 0);

  useLayoutEffect(() => {
    if (shown) {
      saved.current = {
        owner, scope, epoch, cycle, outlet: children, account: captureBrowserAccountSession(),
        until: Infinity, hidden: false, running: false, unavailableSince: null, probe: null,
      };
    } else if (!reusable) {
      saved.current = null;
    } else if (saved.current && !saved.current.hidden) {
      saved.current.hidden = true;
      saved.current.until = Date.now() + RETURN_MS;
    }
  }, [shown, children, owner, scope, epoch, cycle, reusable]);

  useEffect(() => {
    if (!mount || shown) return undefined;
    const entry = saved.current;
    if (!entry) return undefined;
    let cancelled = false;
    let timer;
    const current = () => !cancelled && entry === saved.current && entry.hidden;
    const check = async () => {
      if (!current()) return;
      if (!entry.account.isCurrent()) { reset(); return; }
      // A prompt acknowledgement is not a completion. Observe the runtime until
      // idle, then start the employee's full return window from that observation.
      entry.probe ??= Promise.resolve().then(readBusy).catch(() => null);
      const busy = await entry.probe;
      if (!current()) return;
      entry.probe = null;
      const now = Date.now();
      if (!entry.account.isCurrent()) { reset(); return; }
      if (busy === null) {
        entry.unavailableSince ??= now;
        // Longer than all three shared-channel reconnect attempts, including
        // the HTTP binding checks. Temporary transport loss is not idleness.
        if (now >= entry.until && now - entry.unavailableSince >= 60_000) {
          reset();
          return;
        }
        timer = window.setTimeout(check, 3000);
        return;
      }
      entry.unavailableSince = null;
      if (busy || entry.running) entry.until = now + RETURN_MS;
      entry.running = busy;
      if (now >= entry.until) { reset(); return; }
      if (active) refresh((count) => count + 1);
      else timer = window.setTimeout(check, busy ? BUSY_PROBE_MS : entry.until - now);
    };
    const changed = (event) => {
      if (event.detail?.reset || !entry.account.isCurrent()) reset();
    };
    const storage = (e) => { if (!e.key || e.key === 'user') changed(e); };
    timer = window.setTimeout(check, overdue ? 0 : 500);
    window.addEventListener('auth-changed', reset);
    window.addEventListener('storage', storage);
    window.addEventListener(BROWSER_ACCOUNT_EVENT, changed);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.removeEventListener('auth-changed', reset);
      window.removeEventListener('storage', storage);
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, changed);
    };
  }, [mount, active, shown, overdue, reset, readBusy]);

  return (
    <>
      {mount && (
        <div key={JSON.stringify([owner, scope, epoch, cycle])} style={{ display: shown ? 'contents' : 'none' }}
          {...(!shown ? { inert: '', 'aria-hidden': true } : {})}>
          <AssistantRoute.Provider value={route}>
            {shown ? children : last.outlet}
          </AssistantRoute.Provider>
        </div>
      )}
      {active && overdue && <span role="status">Проверяем состояние ответа…</span>}
      {!active && (
        <AssistantRoute.Provider value={sibling}>{children}</AssistantRoute.Provider>
      )}
    </>
  );
}
