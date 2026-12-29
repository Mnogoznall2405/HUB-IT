import { lazy, Suspense, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { Box, Button, IconButton, LinearProgress, Stack, Typography } from '@mui/material';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import { DayAssistantContext } from '../dashboard/DayAssistantContext';
import { isOpenCodePwa } from '../../lib/assistantAccess';

const Assistant = lazy(() => import('../../pages/AiAgent'));
const dayOutlet = <Suspense fallback={<LinearProgress aria-label="Загрузка ассистента" />}><Assistant /></Suspense>;

const RETURN_MS = 5 * 60_000;
const BUSY_PROBE_MS = 12_000;
const AssistantRoute = createContext({ active: true });
export const useAssistantRoute = () => useContext(AssistantRoute);

// Never move the iframe to another parent. A move navigates it again in WebView2.
// Only an already revealed OpenCode session registers, never an arbitrary page.
export default function AssistantOutlet({ children, owner, scope }) {
  const { pathname, search, key: locationKey } = useLocation();
  // Normalizing task_view can replace the URL while the assistant is opening.
  const taskId = /^\/tasks\/?$/i.test(pathname) && new URLSearchParams(search).get('task');
  const key = taskId ? `task:${taskId}` : locationKey;
  const assistant = /^\/ai-agent\/?$/i.test(pathname);
  const inlinePage = /^\/(dashboard|tasks)\/?$/i.test(pathname);
  const [panel, setPanel] = useState(null);
  const trigger = useRef(null);
  const openPanel = useCallback((options) => {
    trigger.current = document.activeElement;
    const task = taskId && typeof options?.discuss === 'function' ? options : null;
    setPanel({ owner, scope, key, task });
  }, [owner, scope, key, taskId]);
  const closePanel = () => {
    setPanel(null);
    const source = trigger.current;
    requestAnimationFrame(() => {
      if (source !== trigger.current) return;
      if (source?.isConnected && !source.disabled) source.focus();
      else panel?.task?.returnFocus?.();
    });
  };
  const inline = Boolean(inlinePage && scope && panel?.key === key && panel.owner === owner && panel.scope === scope);
  useEffect(() => { if (!inline) setPanel(null); }, [inline]);
  const legacy = assistant && /[?&](?:replyConversation=|replyMessage=|mode=shared(?:&|$))/.test(search);
  const primary = assistant && (!search || legacy || isOpenCodePwa()) && Boolean(scope);
  const active = primary || inline;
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
  const reusable = Boolean(readBusy && scope && (!assistant || active)
    && last?.owner === owner && last.scope === scope && last.epoch === epoch
    && last.account.userKey === owner && last.account.isCurrent());
  // A suspended WebView may deliver a navigation before its expired timer. Keep
  // the old frame hidden during the probe; never remount a running conversation.
  const overdue = Boolean(reusable && last.hidden && Date.now() >= last.until);
  const shown = active && !overdue;
  const toolsOpen = Boolean(inline && panel.tools);
  const [replySlot, setReplySlot] = useState(null);
  const taskReply = useMemo(() => {
    const task = panel?.task;
    if (!shown || !inline || !replySlot || !task?.insertReply || task.id !== taskId) return null;
    return {
      slot: replySlot, id: task.id, title: task.title,
      insert(text) {
        if (!task.insertReply(text)) return false;
        setPanel(null);
        return true;
      },
    };
  }, [shown, inline, replySlot, panel?.task, taskId]);
  const route = useMemo(() => ({ active: shown, register, inline, toolsOpen, taskReply }),
    [shown, register, inline, toolsOpen, taskReply]);
  // Once started, both surfaces share one controller and one frame. Reparenting
  // an iframe would reload it, dropping the answer and unsent text.
  const outlet = reusable ? last.outlet : inline ? dayOutlet : children;
  // Desktop history uses the native host too. A second local controller in
  // this window would compete with a still-running hidden prompt.
  const retainedNative = Boolean(reusable && runtime?.native);
  // Keep the frame in its original parent. The task surface reserves this
  // width only when there is still room to read the card alongside OpenCode.
  const dockWidth = inline && panel.task ? 784 : 0;
  const sibling = useMemo(() => ({ active: true, retainedNative, dockWidth }), [retainedNative, dockWidth]);
  // Allow the already retained frame to fade only over its own task. Route and
  // account changes hide it immediately, even during a close transition.
  const leavingTask = !active && reusable && last.taskKey === key;
  const taskSurface = Boolean(dockWidth || leavingTask);
  const mount = active || reusable;
  const cycle = (last?.cycle ?? 0) + (active && last?.hidden && !reusable ? 1 : 0);

  useLayoutEffect(() => {
    if (shown) {
      saved.current = {
        owner, scope, epoch, cycle, outlet, taskKey: dockWidth ? key : null, account: captureBrowserAccountSession(),
        until: Infinity, hidden: false, running: false, unavailableSince: null, probe: null,
      };
    } else if (!reusable) {
      saved.current = null;
    } else if (saved.current && !saved.current.hidden) {
      saved.current.hidden = true;
      saved.current.until = Date.now() + RETURN_MS;
    }
  }, [shown, outlet, owner, scope, epoch, cycle, reusable, dockWidth, key]);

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
        <Box key={JSON.stringify([owner, scope, epoch, cycle])}
          role={inline ? 'region' : undefined} aria-label={inline ? 'HUB Ассистент' : undefined}
          {...(!shown ? { inert: '', 'aria-hidden': true } : {})}
          onKeyDown={inline ? (event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              if (!event.defaultPrevented && !event.nativeEvent.isComposing) closePanel();
            }
          } : undefined}
          className={taskSurface ? 'hub-task-dock' : undefined}
          sx={inline || leavingTask ? {
            // The OpenCode session switches to its phone project picker below 768px.
            position: 'fixed', inset: 0,
            '@media (min-width: 800px)': { inset: '56px 14px 14px auto', width: taskSurface ? 784 : 'min(960px, 100vw - 28px)' },
            zIndex: theme => theme.zIndex.modal - 1, bgcolor: 'background.paper', color: 'text.primary',
            borderRadius: { xs: 0, sm: '6px' }, boxShadow: '0 12px 40px rgb(0 0 0 / 28%)', overflow: 'hidden', border: 1, borderColor: 'divider',
            display: shown ? 'flex' : 'none', flexDirection: 'column',
            ...(!taskSurface && { '@media (prefers-reduced-motion: no-preference)': {
              '@keyframes day-open': { from: { opacity: 0, transform: 'translateX(24px)' } },
              animation: 'day-open 190ms ease-out',
            } }),
          } : { display: shown ? 'contents' : 'none' }}>
          {(inline || leavingTask) && <Stack key={inline ? 'open' : 'hidden'} direction="row" alignItems="center"
            sx={{ pl: 2, pr: 1, py: 0.5, pt: 'max(4px, env(safe-area-inset-top))', borderBottom: 1, borderColor: 'divider' }}>
            <Typography fontWeight={800} noWrap sx={{ flex: 1 }}>HUB Ассистент</Typography>
            {inline && panel.task?.insertReply && <Box ref={setReplySlot} sx={{ display: 'flex', mr: 0.5 }} />}
            {inline && panel.task && <Button onClick={() => { panel.task.discuss(); setPanel(null); }}>
              К обсуждению
            </Button>}
            {runtime?.native && (
              <IconButton size="small" aria-label="Инструменты на этом ПК" title="Инструменты на этом ПК"
                aria-expanded={toolsOpen} onClick={() => setPanel(current => current && { ...current, tools: !current.tools })}>
                <TuneRoundedIcon fontSize="small" />
              </IconButton>
            )}
            <IconButton autoFocus={inline} aria-label="Свернуть ассистента" onClick={closePanel}><CloseRoundedIcon /></IconButton>
          </Stack>}
          <AssistantRoute.Provider value={route}>
            {outlet}
          </AssistantRoute.Provider>
        </Box>
      )}
      {active && overdue && <span role="status">Проверяем состояние ответа…</span>}
      {!primary && (
        <AssistantRoute.Provider value={sibling}>
          <DayAssistantContext.Provider value={inlinePage && scope ? openPanel : null}>
            {children}
          </DayAssistantContext.Provider>
        </AssistantRoute.Provider>
      )}
    </>
  );
}
