import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Paper,
  Stack,
  Typography,
} from '@mui/material';
import DesktopWindowsOutlinedIcon from '@mui/icons-material/DesktopWindowsOutlined';
import MemoryOutlinedIcon from '@mui/icons-material/MemoryOutlined';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import SystemUpdateAltOutlinedIcon from '@mui/icons-material/SystemUpdateAltOutlined';
import { scanComputerUpdatesAPI } from '../../api/scanComputerUpdates';
import { dateParts, DiagnosticSection } from './DiagnosticSections';

const reasons = {
  offline: 'Scan не на связи',
  busy: 'На ПК уже выполняется задание',
  unknown: 'Версия агента неизвестна',
  unsupported: 'Нужен агент 1.4.15 или новее',
  unavailable: 'Пакет не опубликован',
  current: 'Установлена актуальная версия',
  newer: 'Версия на ПК новее общего канала',
  awaiting_heartbeat: 'Установка подтверждена. Ждём новую версию в отчёте Scan',
};
const phases = {
  queued: 'В очереди',
  delivered: 'Доставлено',
  acknowledged: 'Выполняется',
  failed: 'Ошибка установки',
  expired: 'Срок задания истёк',
  cancelled: 'Отменено',
};
const names = { desktop: 'HUB-IT Desktop', agent: 'Агент HUB-IT' };

function compare(a, b) {
  const parse = (value) => (/^\d{1,5}(?:\.\d{1,5}){2,3}$/.test(String(value || '')) ? String(value).split('.').map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let index = 0; index < 4; index += 1) {
    const difference = (x[index] || 0) - (y[index] || 0);
    if (difference) return difference;
  }
  return 0;
}

function parseVersion(value) {
  const raw = String(value || '').trim();
  if (!/^\d{1,5}(?:\.\d{1,5}){2,3}$/.test(raw)) return null;
  return raw;
}

function validStamp(value, now) {
  const stamp = Number(value);
  return Number.isFinite(stamp) && stamp > 0 && stamp <= now ? stamp : 0;
}

// Единое доказательство по Desktop: самое свежее валидное наблюдение среди
// heartbeat Scan, серверной проекции inventory, legacy software_inventory и
// подтверждённого задания. Неизвестное наблюдение не доказывает отсутствие,
// старое задание не доказывает текущую версию, будущие метки не доверяем.
export function desktopEvidence(pc, data, now) {
  const candidates = [];
  let serverUnknown = false;
  const push = (stamp, state, version, source) => {
    if (!stamp || (!version && state === 'installed')) return;
    candidates.push({ stamp, state, version: version || null, source });
  };
  const sample = data?.hub_desktop;
  if (sample && typeof sample === 'object') {
    const stamp = validStamp(sample.checked_at, now);
    if (stamp && sample.state === 'installed' && parseVersion(sample.version)) {
      push(stamp, 'installed', parseVersion(sample.version), 'agent');
    } else if (stamp && (sample.state === 'unknown' || sample.state === 'not_registered')) {
      // Неопределённое свежее наблюдение конкурирует по времени с любым installed:
      // оно не доказывает отсутствие, но и не даёт считать старую версию текущей.
      push(stamp, 'unknown', null, 'agent');
    }
  }
  const observation = pc?.desktop_observation;
  if (observation && typeof observation === 'object') {
    const stamp = validStamp(observation.checked_at, now);
    const source = observation.source === 'agent' ? 'agent' : 'inventory';
    if (stamp && observation.state === 'installed' && parseVersion(observation.version)) {
      push(stamp, 'installed', parseVersion(observation.version), source);
    } else if (stamp && observation.state === 'absent') {
      push(stamp, 'absent', null, source);
    } else if (observation.state === 'unknown' || observation.state === 'conflict') {
      // Сервер консервативно не смог определить состояние. Такое наблюдение
      // исключает доказательство по старому заданию ниже, а с валидной меткой
      // дополнительно конкурирует по времени.
      serverUnknown = true;
      if (stamp) push(stamp, 'unknown', null, observation.source === 'agent' ? 'agent' : 'inventory');
    }
  }
  const task = data?.desktop?.task;
  if (!serverUnknown && task?.verified === true && task?.status === 'completed' && parseVersion(task.actual)) {
    const stamp = validStamp(task.completed_at || task.updated_at, now);
    if (stamp) push(stamp, 'installed', parseVersion(task.actual), 'task');
  }
  // Legacy-инвентарь участвует всегда, когда нет серверного наблюдения —
  // даже если есть задание или heartbeat Scan.
  if (!observation) {
    const inventory = pc?.software_inventory;
    const items = Array.isArray(inventory?.items) ? inventory.items : null;
    const stamp = validStamp(inventory?.collected_at, now);
    const wellFormed = Boolean(
      items
      && items.every((item) => item && typeof item === 'object'
        && typeof item.display_name === 'string' && item.display_name.trim())
    );
    const usable = Boolean(
      stamp
      && wellFormed
      && !inventory?.partial
      && !inventory?.truncated
      && !inventory?.error
    );
    if (usable) {
      const matches = items.filter((item) => item.scope !== 'portable'
        && /^(hub desktop|hub-it desktop)$/i.test(item.display_name.trim()));
      const versions = matches.map((item) => parseVersion(item.display_version)).filter(Boolean);
      const badMatch = matches.length > 0 && versions.length < matches.length;
      if (!badMatch) {
        if (versions.length > 0) {
          const best = versions.sort((a, b) => compare(a, b))[versions.length - 1];
          push(stamp, 'installed', best, 'inventory');
        } else if (items.length > 0 || inventory?.count === 0) {
          push(stamp, 'absent', null, 'inventory');
        }
      }
    }
  }
  if (!candidates.length) return { state: 'unknown', version: null, stamp: 0, source: 'none' };
  const bestStamp = Math.max(...candidates.map((item) => item.stamp));
  const tied = candidates.filter((item) => item.stamp === bestStamp);
  const states = new Set(tied.map((item) => item.state));
  const installedVersions = new Set(tied.filter((item) => item.state === 'installed').map((item) => item.version));
  if (
    states.has('unknown')
    || installedVersions.size > 1
    || (states.has('installed') && states.has('absent'))
  ) {
    // Неизвестное или конфликт в самой свежей метке — консервативно неизвестно.
    return { state: 'unknown', version: null, stamp: bestStamp, source: states.size > 1 ? 'conflict' : tied[0].source };
  }
  const chosen = tied[0];
  return { state: chosen.state, version: chosen.version, stamp: bestStamp, source: chosen.source };
}

export default function ComputerUpdates({ pc, canQueue, autoOpen = false, onCheckVersion = null, checkPending = false, reportComplete = false }) {
  const { hostname, mac_address: macAddress } = pc;
  const [open, setOpen] = useState(Boolean(autoOpen));
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const lock = useRef(false);
  const posted = useRef(null);
  const clockRef = useRef(null);
  const [, setTick] = useState(0);
  const reload = () => setRevision((value) => value + 1);

  // Переоценка свежести доказательств по таймеру: метки стареют без перезапроса.
  useEffect(() => {
    if (!open) return undefined;
    const timer = setInterval(() => setTick((value) => value + 1), 30_000);
    return () => clearInterval(timer);
  }, [open]);

  const prevReportComplete = useRef(false);
  useEffect(() => {
    if (reportComplete && !prevReportComplete.current && open) {
      setData(null);
      setRevision((value) => value + 1);
    }
    prevReportComplete.current = reportComplete;
  }, [reportComplete, open]);

  useEffect(() => {
    if (!open || sending || confirmation) return undefined;
    const controller = new AbortController();
    let timer;
    async function load() {
      try {
        const next = await scanComputerUpdatesAPI.preview({ hostname, mac_address: macAddress }, controller.signal);
        if (controller.signal.aborted) return;
        if (!next?.desktop || !next?.agent || typeof next.online !== 'boolean' || typeof next.busy !== 'boolean') throw Error();
        setData(next);
        if (Number.isFinite(Number(next.server_time))) {
          clockRef.current = { serverTime: Number(next.server_time), localAt: Date.now() };
        }
        if (posted.current && !next.busy && ['completed', 'expired', 'cancelled', 'failed'].includes(next[posted.current]?.task?.status)) {
          posted.current = null;
          setNotice('');
        }
        setError('');
        if (next.busy || next.agent.reason === 'awaiting_heartbeat') timer = setTimeout(load, 6000);
      } catch (err) {
        if (!controller.signal.aborted) {
          setData(null);
          setError(err?.response?.status === 409
            ? 'Scan не подтвердил имя и MAC этого ПК. Проверьте привязку.'
            : 'Не удалось проверить обновления.');
        }
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [hostname, macAddress, open, revision, sending, confirmation]);

  function nowSeconds() {
    const clock = clockRef.current;
    if (!clock) return Math.floor(Date.now() / 1000);
    return Math.floor(clock.serverTime + (Date.now() - clock.localAt) / 1000);
  }

  async function submit() {
    if (lock.current || !confirmation || !canQueue) return;
    if (confirmation.product === 'desktop' && (!data || checkPending)) {
      setConfirmation(null);
      return;
    }
    posted.current = null;
    lock.current = true;
    setSending(true);
    setNotice('');
    if (confirmation.product === 'desktop' && data) {
      const now = nowSeconds();
      const evidence = desktopEvidence(pc, data, now);
      const published = Number(data.desktop?.published_at || 0) || 0;
      const fresh = evidence.stamp > 0 && evidence.stamp <= now && now - evidence.stamp <= 300 && evidence.stamp >= published;
      const cmpBefore = evidence.version ? compare(evidence.version, confirmation.expected_version) : null;
      const stillAllowed = fresh && ((evidence.state === 'installed' && cmpBefore !== null && cmpBefore < 0) || evidence.state === 'absent');
      if (!stillAllowed || !data.online || data.busy) {
        setConfirmation(null);
        setSending(false);
        lock.current = false;
        setNotice('Данные о версии устарели. Обновите сведения и подтвердите заново.');
        setData(null);
        reload();
        return;
      }
    }
    try {
      const saved = await scanComputerUpdatesAPI.queue(confirmation);
      if (saved?.status !== 'queued' || saved.product !== confirmation.product || saved.version !== confirmation.expected_version) throw Error();
      posted.current = confirmation.product;
      setNotice(`${names[confirmation.product]}: задание поставлено в очередь.`);
    } catch (err) {
      setNotice(err?.response?.status === 409
        ? 'ПК занят или версия изменилась. Проверьте данные и подтвердите заново.'
        : err?.response?.status === 403
          ? 'Недостаточно прав для установки.'
          : 'Статус отправки неизвестен. Проверьте последнее задание.');
    } finally {
      setData(null);
      setConfirmation(null);
      setSending(false);
      lock.current = false;
    }
  }

  return (
    <Paper variant="outlined" sx={{ minWidth: 0, overflow: 'hidden' }}>
      <DiagnosticSection
        title="Установка и обновления"
        note="Desktop и агент"
        icon={<SystemUpdateAltOutlinedIcon color="primary" fontSize="small" />}
        expanded={open}
        onChange={(_, value) => {
          setOpen(value);
          setData(null);
          setError('');
          setNotice('');
        }}
      >
        <Stack spacing={1.5}>
          {notice ? <Typography role="status" variant="body2">{notice}</Typography> : null}
          {error ? (
            <Alert severity="warning" action={<Button color="inherit" onClick={() => { setError(''); reload(); }}>Повторить</Button>}>
              {error}
            </Alert>
          ) : !data ? (
            <LinearProgress aria-label="Проверка обновлений" />
          ) : (
            <>
              <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap">
                <Typography variant="caption" color="text.secondary">
                  Scan: {data.online ? 'на связи' : 'не на связи'} · {dateParts(data.last_seen_at)?.full || 'нет данных'}
                </Typography>
                <Stack direction="row" spacing={0.5}>
                  {onCheckVersion ? (
                    <>
                      <Button size="small" variant="outlined" disabled={checkPending} onClick={() => onCheckVersion()}>
                        {checkPending ? 'Отчёт запрошен…' : 'Проверить версию'}
                      </Button>
                      {!checkPending ? (
                        <Typography variant="caption" color="text.secondary" sx={{ alignSelf: 'center' }}>
                          Проверка запрашивает полный отчёт с компьютера.
                        </Typography>
                      ) : null}
                    </>
                  ) : null}
                  <Button startIcon={<RefreshRoundedIcon />} onClick={() => { setData(null); setNotice(''); reload(); }}>Обновить сведения</Button>
                </Stack>
              </Stack>
              {['desktop', 'agent'].map((product) => {
                const desktop = product === 'desktop';
                const item = data[product];
                const task = item.task;
                const now = nowSeconds();
                const evidence = desktop ? desktopEvidence(pc, data, now) : null;
                const published = desktop ? (Number(item.published_at || 0) || 0) : 0;
                const evidenceFresh = Boolean(
                  evidence && evidence.stamp > 0 && evidence.stamp <= now
                  && now - evidence.stamp <= 300 && evidence.stamp >= published
                );
                const current = desktop ? evidence.version : data.version;
                const cmp = compare(current, item.version);
                const serverReason = item.reason;
                let reason = serverReason;
                if (!reason && current && cmp !== null && cmp >= 0) {
                  if (desktop) {
                    reason = evidenceFresh ? (cmp === 0 ? 'current' : 'newer') : null;
                  } else {
                    reason = cmp === 0 ? 'current' : 'newer';
                  }
                }
                const desktopAllowed = Boolean(
                  desktop && evidenceFresh
                  && ((evidence.state === 'installed' && cmp !== null && cmp < 0) || evidence.state === 'absent')
                );
                const action = desktop ? (current ? 'Обновить Desktop' : 'Установить Desktop') : 'Обновить агент';
                const enabled = canQueue && data.online && !data.busy && item.reason === null && !reason
                  && !checkPending
                  && compare(item.version, item.version) === 0
                  && (desktop ? desktopAllowed : cmp < 0);
                return (
                  <Box key={product} sx={{ pt: 1.5, borderTop: 1, borderColor: 'divider', minWidth: 0, overflowWrap: 'anywhere' }}>
                    <Stack direction="row" spacing={1} alignItems="center">
                      {desktop ? <DesktopWindowsOutlinedIcon fontSize="small" color="action" /> : <MemoryOutlinedIcon fontSize="small" color="action" />}
                      <Typography component="h4" variant="subtitle2" fontWeight={700}>{names[product]}</Typography>
                    </Stack>
                    <Typography variant="body2" sx={{ mt: 0.75 }}>
                      {desktop ? (
                        <>
                          Последняя известная версия: {current || (evidence.state === 'absent' ? 'не установлен' : 'нет данных')}
                          {evidence.stamp ? ` · ${dateParts(evidence.stamp)?.full || ''}` : ''}
                          {evidence.source && evidence.source !== 'none' ? ` · источник: ${{ agent: 'агент', inventory: 'инвентарь', task: 'задание', conflict: 'конфликт' }[evidence.source] || evidence.source}` : ''}
                          {evidence.state === 'unknown' || !evidenceFresh ? ' · Требует проверки' : ''}
                          {evidence.state === 'installed' && evidenceFresh && cmp === 0 ? ' · Актуально' : ''}
                          {` · Пакет: ${item.version || 'нет данных'}`}
                        </>
                      ) : (
                        <>На ПК: {current || 'нет данных'} · Общий канал: {item.version || 'нет данных'}</>
                      )}
                    </Typography>
                    {task ? (
                      <Typography role="status" variant="caption" display="block" color="text.secondary">
                        Последнее задание{task.expected ? ` · ${task.expected}` : ''}: {task.status === 'completed'
                          ? (task.verified ? `подтверждено ${task.actual}` : 'версия не подтверждена')
                          : phases[task.status] || 'статус неизвестен'} · {dateParts(task.updated_at)?.full}
                      </Typography>
                    ) : null}
                    {!desktop && typeof pc.ops_health?.pending_reboot === 'boolean' && (
                      <Typography variant="body2" sx={{ mt: 0.5 }}>
                        {pc.ops_health.pending_reboot
                          ? 'На момент проверки Windows ожидала перезагрузку.'
                          : 'На момент проверки Windows не сообщала о необходимости перезагрузки.'}
                      </Typography>
                    )}
                    {reason ? (
                      <Typography variant="body2" color="text.secondary">{reasons[reason] || 'Недоступно'}</Typography>
                    ) : enabled ? (
                      <Button
                        variant="outlined"
                        sx={{ mt: 1 }}
                        onClick={() => setConfirmation({
                          hostname,
                          mac_address: macAddress,
                          product,
                          current_version: data.version,
                          expected_version: item.version,
                        })}
                      >
                        {action}
                      </Button>
                    ) : null}
                  </Box>
                );
              })}
              {Array.isArray(data.history) && data.history.length > 0 ? (
                <Box sx={{ pt: 1.5, borderTop: 1, borderColor: 'divider' }}>
                  <Button
                    size="small"
                    aria-expanded={historyOpen}
                    onClick={() => setHistoryOpen((value) => !value)}
                    sx={{ minHeight: 36, px: 0.5 }}
                  >
                    История операций{historyOpen ? '' : ` (${data.history.length})`}
                  </Button>
                  {historyOpen ? (
                    <Stack spacing={0.8} sx={{ mt: 0.5 }} aria-label="История операций">
                      {data.history.slice(0, 12).map((entry, idx) => (
                        <Box key={`${entry.created_at || idx}-${entry.product}`} sx={{ minWidth: 0 }}>
                          <Typography variant="caption" sx={{ fontWeight: 700, display: 'block' }}>
                            {names[entry.product] || entry.product} · {phases[entry.status] || (entry.status === 'completed' ? 'Завершено' : entry.status) || 'статус неизвестен'}
                            {entry.verified && entry.actual ? ` · подтверждено ${entry.actual}` : ''}
                          </Typography>
                          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                            {[
                              entry.created_at ? `создано ${dateParts(entry.created_at)?.full || '-'}` : null,
                              entry.delivered_at ? `доставлено ${dateParts(entry.delivered_at)?.full || '-'}` : null,
                              entry.acked_at ? `принято ${dateParts(entry.acked_at)?.full || '-'}` : null,
                              entry.completed_at ? `завершено ${dateParts(entry.completed_at)?.full || '-'}` : null,
                            ].filter(Boolean).join(' · ') || 'нет данных о времени'}
                          </Typography>
                        </Box>
                      ))}
                    </Stack>
                  ) : null}
                </Box>
              ) : null}
              {!canQueue ? <Typography variant="caption">Для установки нужно право управления заданиями Scan.</Typography> : null}
            </>
          )}
        </Stack>
      </DiagnosticSection>
      {confirmation ? (
        <Dialog
          open
          fullWidth
          maxWidth="xs"
          aria-labelledby="computer-update-title"
          onClose={() => { if (!lock.current) setConfirmation(null); }}
        >
          <DialogTitle id="computer-update-title">{confirmation.product === 'desktop' ? 'Установка HUB-IT Desktop' : 'Обновление агента'}</DialogTitle>
          <DialogContent sx={{ overflowWrap: 'anywhere' }}>
            <Typography>Только {hostname} · {macAddress}</Typography>
            <Typography sx={{ mt: 1 }}>{names[confirmation.product]} · версия {confirmation.expected_version}</Typography>
            <Typography variant="body2" color="text.secondary">
              {confirmation.product === 'desktop'
                ? 'Агент проверит установленную версию и запустит тихую установку, если она нужна.'
                : 'Во время обновления связь с агентом временно прервётся.'}
            </Typography>
          </DialogContent>
          <DialogActions sx={{ '& .MuiButton-root': { minHeight: 44 } }}>
            <Button autoFocus disabled={sending} onClick={() => setConfirmation(null)}>Отмена</Button>
            <Button variant="contained" disabled={sending} onClick={submit}>Подтвердить</Button>
          </DialogActions>
        </Dialog>
      ) : null}
    </Paper>
  );
}
