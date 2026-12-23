/* global window, document */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { AssistantButton, AssistantPanel } from './AssistantControls';
import { BROWSER_ACCOUNT_EVENT, captureBrowserAccountSession } from '../../lib/browserAccountSession';

const Docflow = lazy(() => import('../../pages/Docflow'));

const UUID_PATTERN = /^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;

const boundedText = (value, max = 400) => {
  if (typeof value !== 'string') return '';
  return value.slice(0, max);
};

const canonicalTask = (task) => {
  const ref = typeof task?.ref === 'string' && UUID_PATTERN.test(task.ref) ? task.ref.toLowerCase() : '';
  if (!ref) return null;
  return {
    ref,
    title: boundedText(task.title, 400),
    number: boundedText(task.number, 80),
    author: boundedText(task.author, 200),
    due_at: boundedText(task.due_at, 40),
    completed: task.completed === true,
    completed_at: boundedText(task.completed_at, 40),
    business_state: boundedText(task.business_state, 120),
  };
};

const parseEnvelope = (part) => {
  if (part?.type !== 'tool' || part.executed !== false || part.state?.status !== 'completed') return null;
  const name = /^(?:hub_)?hub_docflow_tasks_(search|get)$/.exec(part.name)?.[1];
  const content = part.state.content;
  if (!name || !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text'
    || typeof content[0].text !== 'string' || content[0].text.length > 65536) return null;
  const match = /^<<UNTRUSTED_tool_result nonce=([a-f0-9]{8}) source=hub_mcp>>\n([^\n]+)\n<<END_UNTRUSTED_tool_result nonce=\1>>$/.exec(content[0].text);
  if (!match) return null;
  let payload;
  try { payload = JSON.parse(match[2]); } catch { return null; }
  if (payload?.ok !== true || payload.tool_id !== `docflow.tasks.${name}` || payload.mcp_trust?.nonce !== match[1]) return null;
  return { kind: name, data: payload.data };
};

// Contiguous keyed pages of one exact search merge into one list, oldest first so
// a repeated ref resolves to its newest page version. An unkeyed legacy single page
// stays usable as-is; an unprovable continuation (key, scope or offset mismatch)
// is never merged — the chain breaks there and the result stays truncated.
function searchResult(id, pages) {
  const latest = pages[0];
  if (!Array.isArray(latest?.items) || !latest.items.length) return null;
  const chain = [latest];
  let head = latest;
  if (typeof latest.search_key === 'string' && /^[a-f0-9]{64}$/.test(latest.search_key) && ['inbox', 'completed', 'all'].includes(latest.scope)) {
    for (const page of pages.slice(1)) {
      const contiguous = page?.scope === latest.scope && page.search_key === latest.search_key
        && Number.isSafeInteger(page.offset) && page.offset >= 0
        && Array.isArray(page.items) && page.items.length
        && page.has_more === true && page.next_offset === head.offset
        && page.offset + page.items.length === head.offset;
      if (!Number.isSafeInteger(head.offset) || head.offset <= 0 || !contiguous) break;
      chain.push(page);
      head = page;
    }
  }
  const tasks = new Map();
  for (const page of chain.reverse()) {
    for (const item of page.items) {
      const task = canonicalTask(item);
      if (!task) return null;
      tasks.set(task.ref, task);
    }
  }
  const truncated = latest.truncated === true || latest.has_more === true
    || (head.offset ?? 0) !== 0
    || (Number.isInteger(latest.total) && latest.total > tasks.size);
  return { id, tasks: [...tasks.values()], truncated };
}

// Only the latest completed successful turn may raise this panel, and only the
// assistant rows answering that exact prompt: older turns, automation rows,
// errored turns and partial history never resurrect stale task choices.
function turnDocflowResult(rows) {
  if (!Array.isArray(rows) || rows[0]?.type !== 'idle' || rows[0].outcome !== 'succeeded') return null;
  const turn = [];
  for (const row of rows.slice(1, 32)) {
    if (row?.type === 'idle') break;
    turn.push(row);
  }
  const user = turn.filter((row) => row?.type === 'user');
  if (user.length !== 1 || typeof user[0].id !== 'string' || !user[0].id || user[0].metadata?.automation != null || turn.some((row) => row?.error)) return null;
  const userRow = user[0];
  const userIndex = turn.indexOf(userRow);
  // Newest-first history: rows ahead of the user row are the answer to that prompt.
  const responseRows = turn.slice(0, userIndex);

  // Newest-first scan, latest call inside each row first: the most recent docflow
  // tool result decides. A newer empty or failed search after detail reads never
  // resurrects them, and several distinct detail reads stay a list to pick from.
  const found = new Map();
  const pages = [];
  scan: for (const row of responseRows) {
    if (row?.type !== 'assistant' || !Array.isArray(row.content)) continue;
    for (const part of [...row.content].reverse()) {
      if (part?.type !== 'tool' || !/^(?:hub_)?hub_docflow_tasks_(?:search|get)$/.test(part.name)) continue;
      const parsed = parseEnvelope(part);
      if (!parsed) { if (!found.size && !pages.length) return null; break scan; }
      if (parsed.kind === 'get') {
        if (pages.length) break scan;
        const task = canonicalTask(parsed.data);
        if (!task) return null;
        if (!found.has(task.ref)) found.set(task.ref, task);
        continue;
      }
      if (found.size) break scan;
      pages.push(parsed.data);
      if (!(parsed.data?.offset > 0)) break scan;
    }
  }
  if (pages.length) return searchResult(String(userRow.id), pages);
  const tasks = [...found.values()];
  if (!tasks.length) return null;
  return { id: String(userRow.id), tasks, truncated: false };
}

const formatWhen = (value) => {
  const text = boundedText(value, 40);
  if (!text) return '';
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const rowSecondary = (task) => {
  const parts = [];
  if (task.number) parts.push(`№ ${task.number}`);
  if (task.author) parts.push(task.author);
  const when = formatWhen(task.completed ? task.completed_at : task.due_at);
  if (when) parts.push(task.completed ? `Выполнено ${when}` : `Срок ${when}`);
  if (!task.completed && task.business_state) parts.push(task.business_state);
  return parts.join(' · ');
};

function TaskResults({ result, account, userId, canAct, guardClicks }) {
  const [dismissed, setDismissed] = useState(false);
  // A lone row of an incomplete chain is never auto-selected: the employee must
  // see there is more and pick explicitly. One exact detail read still opens.
  const showList = result.tasks.length > 1 || result.truncated;
  const [selectedRef, setSelectedRef] = useState(() => (showList ? '' : result.tasks[0].ref));
  const [busy, setBusy] = useState(false);
  const current = useCallback(() => account.userKey === String(userId) && account.isCurrent(), [account, userId]);

  const selectTask = useCallback((event, task) => {
    if (!event?.nativeEvent?.isTrusted || !event?.currentTarget?.isConnected) return;
    if (!current() || busy) return;
    // Exactly one opaque ref crosses into the embedded page — never task data,
    // actions, tokens or anything the history payload carried.
    setSelectedRef((previous) => (previous === task.ref ? previous : task.ref));
  }, [busy, current]);

  if (dismissed) return null;

  return (
    <AssistantPanel component="section" aria-label="Задания 1С:Документооборота"
      sx={{ mx: 1, mb: 1, maxHeight: 420, overflowY: 'auto' }} onClickCapture={guardClicks}>
    <Stack spacing={0.75}>
      <Stack direction="row" alignItems="center" spacing={1}>
        <Typography variant="subtitle2" sx={{ flex: 1, minWidth: 0 }}>1С:Документооборот</Typography>
        <AssistantButton size="small" color="inherit" disabled={busy} onClick={(event) => {
          if (!event?.nativeEvent?.isTrusted) return;
          setDismissed(true);
        }}>Скрыть</AssistantButton>
      </Stack>
      {result.truncated ? (
        <Typography variant="caption" color="text.secondary">
          Показаны не все задания — уточните запрос или откройте раздел «Документооборот».
        </Typography>
      ) : null}
      {showList ? (
        <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, maxHeight: 220, overflowY: 'auto' }}>
          {result.tasks.map((task) => (
            <Box component="li" key={task.ref}
              sx={{
                display: 'flex', alignItems: 'center', gap: 1, py: 0.5,
                borderBottom: 1, borderColor: 'divider', minWidth: 0,
                bgcolor: task.ref === selectedRef ? 'action.selected' : 'transparent',
              }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography id={`docflow-row-title-${task.ref}`} variant="body2" fontWeight={600} sx={{ overflowWrap: 'anywhere' }}>{task.title || 'Задание 1С'}</Typography>
                <Typography id={`docflow-row-secondary-${task.ref}`} variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>{rowSecondary(task)}</Typography>
              </Box>
              <AssistantButton
                size="small"
                sx={{ minHeight: { xs: 44, sm: 36 } }}
                disabled={busy && task.ref !== selectedRef}
                aria-pressed={task.ref === selectedRef}
                aria-describedby={`docflow-row-title-${task.ref} docflow-row-secondary-${task.ref}`}
                onClick={(event) => selectTask(event, task)}
              >
                {task.completed || !canAct ? 'Открыть' : 'Действия'}
              </AssistantButton>
            </Box>
          ))}
        </Box>
      ) : (
        <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
          {rowSecondary(result.tasks[0])}
        </Typography>
      )}
      {selectedRef ? (
        <Suspense fallback={<Typography role="status">Загружаю задание…</Typography>}>
          <Docflow
            key={selectedRef}
            assistantInline
            assistantTaskRef={selectedRef}
            assistantAccount={account}
            onAssistantClose={() => setSelectedRef('')}
            onAssistantBusyChange={setBusy}
          />
        </Suspense>
      ) : null}
    </Stack>
    </AssistantPanel>
  );
}

// Contextual 1C:Document Management results panel. No toolbar entry, no listing
// API, no navigation: the panel appears only when the newest completed turn of
// this exact session produced a verified docflow tool result, and every action
// decision is re-read live through the authenticated portal API in the embedded page.
export default function SharedDocflowTasks({ getController, sessionId, userId, activity, canAct = false }) {
  const [account] = useState(captureBrowserAccountSession);
  const [result, setResult] = useState(null);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const debounceRef = useRef(null);

  const current = useCallback(() => account.userKey === String(userId) && account.isCurrent(), [account, userId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const invalidate = useCallback(() => {
    generationRef.current += 1;
    setResult(null);
  }, []);

  const readHistory = useCallback(() => {
    if (!current()) return;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    const alive = () => mountedRef.current && generationRef.current === generation && current();
    Promise.resolve()
      .then(() => getController?.()?.listSharedDocuments(sessionId))
      .then((rows) => {
        if (!alive() || !Array.isArray(rows)) return;
        const next = turnDocflowResult(rows);
        if (!alive()) return;
        // A duplicate read of the same turn never resets the employee's selection,
        // dismissal or a live confirmation in progress.
        setResult((previous) => (previous?.id === next?.id ? previous : next));
      })
      .catch(() => { /* History unavailability is not a docflow error. */ });
  }, [current, getController, sessionId]);

  // Restored history: one read on mount, never a poll.
  useEffect(() => {
    readHistory();
  }, [readHistory]);

  // Frame activity is only a trigger: a prompt invalidates the panel synchronously,
  // a settled view schedules exactly one coalesced host read.
  useEffect(() => {
    if (!activity) return undefined;
    if (activity.kind === 'prompt') {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
      invalidate();
      return undefined;
    }
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      readHistory();
    }, 100);
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    };
  }, [activity, invalidate, readHistory]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      // While a prompt is still being answered its settled view has not arrived:
      // restoring the tab must not resurrect the invalidated turn.
      if (activity?.kind === 'prompt') return;
      readHistory();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [readHistory, activity]);

  useEffect(() => {
    const onAccountEvent = () => {
      if (!current()) invalidate();
    };
    window.addEventListener(BROWSER_ACCOUNT_EVENT, onAccountEvent);
    return () => window.removeEventListener(BROWSER_ACCOUNT_EVENT, onAccountEvent);
  }, [current, invalidate]);

  // Synthetic/scripted clicks never decide anything here, including nested portals.
  const guardClicks = useCallback((event) => {
    if (!event.nativeEvent.isTrusted || !current()) {
      event.stopPropagation();
    }
  }, [current]);

  if (!result || !current()) return null;

  return (
    <TaskResults key={result.id} result={result} account={account} userId={userId} canAct={canAct} guardClicks={guardClicks} />
  );
}
