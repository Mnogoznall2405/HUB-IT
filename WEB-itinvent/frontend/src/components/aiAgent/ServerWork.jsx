import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box, Typography } from '@mui/material';
import { useNotification } from '../../contexts/NotificationContext';
import { readAssistantWork } from '../../api/assistantWork';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';
import { useAssistantRoute } from '../layout/AssistantOutlet';
import { AssistantButton } from './AssistantControls';

const labels = {
  running: 'В работе',
  waiting: 'Нужно подтверждение',
  stopping: 'Останавливаем…',
  stopped: 'Работа остановлена',
  done: 'Ответ готов',
  interrupted: 'Работа прервана',
};
// An interrupted worker can recover the same turn after restart.
const final = (status) => status === 'stopped' || status === 'done';
const terminal = (status) => final(status) || status === 'interrupted';
const plurals = new Intl.PluralRules('ru');
const quantity = (n, one, few, many) => n ? n + ' ' + ({ one, few, many })[plurals.select(n)] : '';

function describe(work) {
  return [
    quantity(work.steps, 'шаг', 'шага', 'шагов'),
    quantity(work.files, 'файл', 'файла', 'файлов'),
  ].filter(Boolean).join(' · ');
}

// The parent keys this monitor by portal binding, frame and current conversation.
// It stays mounted in the retained outlet when the employee opens another page.
export default function ServerWork({ userId, bindingId, sessionId, foreground, activity }) {
  const notifications = useNotification();
  const { active } = useAssistantRoute();
  const context = useRef({ active, notifications });
  useLayoutEffect(() => { context.current = { active, notifications }; }, [active, notifications]);
  const actions = useRef(null);
  const [work, setWork] = useState(null);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState('');

  useLayoutEffect(() => {
    const owner = captureBrowserAccountSession();
    let closed = false;
    let request = null;
    let timer;
    let latest = null;
    let warnedInterruption = null;
    let checks = 0;
    let stopPending = false;
    const live = () => !closed && owner.userKey === String(userId) && owner.isCurrent();
    const close = () => {
      closed = true;
      request?.abort();
      window.clearTimeout(timer);
      actions.current = null;
    };
    const accountChanged = () => {
      if (live()) return;
      close();
      setWork(null);
      setNotice('');
    };
    const accept = (next) => {
      const previous = latest;
      if (previous && next) {
        if (next.position < previous.position) return;
        const same = next.position === previous.position;
        if (same && (next.input_id !== previous.input_id || final(previous.status))) return;
        // A confirmed card can finish its dependent turn between two polls.
        const continuation = (previous.status === 'waiting'
          || (previous.status === 'running' && previous.completed_ms != null))
          && next.position === previous.position + 1
          && /^msg_hub[a-f0-9]{32}$/.test(next.input_id);
        if (!context.current.active && (same || continuation) && terminal(next.status)) {
          const api = context.current.notifications;
          if (next.status === 'done') api.notifySuccess('Ответ ассистента готов.');
          else if (next.status !== 'interrupted' || warnedInterruption !== next.input_id) {
            api.notifyWarning('Ассистент. ' + labels[next.status] + '. Проверьте уже выполненные действия.');
          }
        }
      }
      if (next?.status === 'interrupted') warnedInterruption = next.input_id;
      if (next) latest = next;
      setWork(!previous && final(next?.status) ? null : next);
    };
    const update = async (stopId, conflict = false) => {
      if (!live() || stopPending) return;
      if (stopId && (latest?.input_id !== stopId || !latest.can_stop || terminal(latest.status))) return;
      window.clearTimeout(timer);
      request?.abort();
      const controller = new AbortController();
      request = controller;
      stopPending = Boolean(stopId);
      setStopping(stopPending);
      let refresh = false;
      let delay = 3000;
      try {
        const next = await readAssistantWork({ bindingId, sessionId, signal: controller.signal, stopId });
        if (!live() || controller.signal.aborted) return;
        accept(next);
        if (!conflict) setNotice('');
        const busy = next && latest && !final(latest.status);
        if (!busy && checks > 0) checks -= 1;
        else if (!busy) delay = context.current.active ? 30000 : 0;
        else if (latest.status === 'waiting') delay = 7000;
        else if (latest.status === 'interrupted') delay = 10000;
      } catch (error) {
        if (!live() || controller.signal.aborted) return;
        const code = error?.response?.status;
        if (code === 401 || code === 403) {
          close();
          setWork(null);
          setNotice('');
          return;
        }
        refresh = stopId && code === 409;
        setNotice(refresh ? 'Состояние поручения изменилось. Проверьте результат.'
          : stopId ? 'Остановка не подтверждена. Проверяем состояние.'
            : 'Не удалось обновить состояние. Повторяем проверку.');
        delay = 5000;
      } finally {
        if (live() && !controller.signal.aborted) {
          stopPending = false;
          setStopping(false);
          if (refresh) void update(null, true);
          else if (delay) timer = window.setTimeout(() => void update(), delay);
        }
      }
    };
    const focus = () => { void update(); };
    actions.current = {
      focus,
      stop: (id) => void update(id),
      prompt: () => { checks = 3; void update(); },
    };
    window.addEventListener('focus', focus);
    window.addEventListener('storage', accountChanged);
    window.addEventListener(BROWSER_ACCOUNT_EVENT, accountChanged);
    void update();
    return () => {
      close();
      window.removeEventListener('focus', focus);
      window.removeEventListener('storage', accountChanged);
      window.removeEventListener(BROWSER_ACCOUNT_EVENT, accountChanged);
    };
  }, [bindingId, sessionId, userId]);

  const wasVisible = useRef(foreground);
  useEffect(() => {
    if (foreground && !wasVisible.current) actions.current?.focus();
    wasVisible.current = foreground;
  }, [foreground]);
  useEffect(() => {
    if (activity?.sessionId === sessionId && activity.kind === 'prompt') actions.current?.prompt();
  }, [activity, sessionId]);

  if (!foreground || (!notice && (!work || work.status === 'done'))) return null;
  const details = work && describe(work);
  const message = notice || (work?.status === 'stopped' ? 'Выполненные действия сохранены.'
    : work?.status === 'interrupted' ? 'Перед повтором проверьте выполненные действия.' : '');
  return (
    <Box sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 1, px: { xs: 1, sm: 1.5 },
      py: 0.5, minWidth: 0, bgcolor: 'background.paper', color: 'text.primary', borderBottom: 1, borderColor: 'divider' }}>
      <Box role="status" aria-live="polite" sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center',
        flexWrap: 'wrap', columnGap: 1, overflowWrap: 'anywhere' }}>
        {work && (
          <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
            <Box component="span" aria-hidden sx={{ width: 7, height: 7, borderRadius: '50%',
              bgcolor: work.status === 'done' ? 'success.main' : work.status === 'running' ? 'primary.main' : 'warning.main' }} />
            {labels[work.status]}
          </Typography>
        )}
        {details && <Typography variant="caption" color="text.secondary">{details}</Typography>}
        {message && <Typography variant="caption" color={notice ? 'warning.main' : 'text.secondary'}>{message}</Typography>}
      </Box>
      {work?.can_stop && !terminal(work.status) && (
        <AssistantButton variant="outlined" size="small" disabled={stopping} onClick={() => actions.current?.stop(work.input_id)}
          sx={{ flexShrink: 0, borderRadius: '6px', minHeight: { xs: 40, sm: 32 }, py: 0.25, px: 1.25 }}>
          Остановить
        </AssistantButton>
      )}
    </Box>
  );
}
