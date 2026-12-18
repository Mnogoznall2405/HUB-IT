import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';

import { computersFleetAPI } from '../../api/computersFleet';

export const FLEET_ISSUE_LABELS = {
  silent: 'Молчит больше 7 дней',
  fs_dead: 'fs_egress не работает',
  dead_letter: 'Есть недоставленные события',
  scan_down: 'Scan-модуль не работает',
  backlog: 'Копится очередь',
  old_version: 'Старая версия агента',
  no_egress: 'Нет fs_egress (старый агент)',
};

const ISSUE_COLORS = {
  silent: 'error',
  fs_dead: 'error',
  dead_letter: 'warning',
  scan_down: 'warning',
  backlog: 'warning',
  old_version: 'default',
  no_egress: 'default',
};

const AGE_BUCKETS = [
  ['online', 'На связи', 'success'],
  ['stale', 'Давно не отвечали', 'warning'],
  ['offline_week', 'Не в сети до 7 дней', 'warning'],
  ['silent', 'Молчат больше 7 дней', 'error'],
];

export function formatFleetAge(seconds) {
  if (seconds === null || seconds === undefined) return 'нет данных';
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return 'нет данных';
  if (value < 3600) return `${Math.max(1, Math.round(value / 60))} мин`;
  if (value < 86400) return `${Math.round(value / 3600)} ч`;
  return `${Math.round(value / 86400)} дн`;
}

function Metric({ label, value, color = 'text.primary' }) {
  return (
    <Box sx={{ minWidth: 120 }}>
      <Typography variant="h5" sx={{ fontWeight: 700 }} color={color}>
        {value}
      </Typography>
      <Typography variant="caption" color="text.secondary">
        {label}
      </Typography>
    </Box>
  );
}

const safeText = (value, fallback = 'нет данных') => (typeof value === 'string' && value.trim() ? value : fallback);
const safeRows = (value) => (Array.isArray(value) ? value.filter((row) => row && typeof row === 'object' && !Array.isArray(row)) : []);
const safeCount = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);

function RolloutPlanning({ rollout }) {
  const [filter, setFilter] = useState('all');
  const [branch, setBranch] = useState('');
  const [visible, setVisible] = useState(50);
  if (!rollout || typeof rollout !== 'object' || Array.isArray(rollout)) return null;
  const channels = rollout.channels && typeof rollout.channels === 'object' ? rollout.channels : {};
  const labels = rollout.labels && typeof rollout.labels === 'object' ? rollout.labels : {};
  const list = safeRows(rollout.items);
  const branches = [...new Set(list.map((item) => safeText(item.branch_name, '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru'));
  const effectiveBranch = branches.includes(branch) ? branch : '';
  const filtered = list.filter((item) => (filter === 'all' || item.channel === filter) && (!effectiveBranch || safeText(item.branch_name, '').trim() === effectiveBranch));
  const channelNames = { migration: 'Миграция Python', upgrade: 'Обновление C#', unsupported: 'Разбор вручную', current: 'Актуальные' };
  return (
    <Accordion disableGutters sx={{ mb: 2 }}>
      <AccordionSummary expandIcon={<ExpandMoreIcon />} sx={{ minHeight: 44 }}>
        <Typography>Подготовка обновления · {safeText(rollout.target)}</Typography>
      </AccordionSummary>
      <AccordionDetails>
        <Typography variant="body2">Только по данным отчётов. Перед установкой нужна проверка Windows. Установка отсюда не запускается.</Typography>
        <Typography variant="body2" sx={{ my: 1 }}>
          По всему выбранному парку: {Object.entries(channelNames).map(([key, title]) => `${title}: ${safeCount(channels[key])}`).join(' · ')} ·
          Нужна предварительная проверка: {safeCount(rollout.needs_preflight)}
        </Typography>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 1 }}>
          <TextField select label="Канал обновления" value={filter} onChange={(event) => { setFilter(event.target.value); setVisible(50); }} size="small" sx={{ minWidth: 0, width: { xs: '100%', sm: 260 } }}>
            <MenuItem value="all">Все</MenuItem>
            {Object.entries(channelNames).filter(([key]) => key !== 'current').map(([key, title]) => <MenuItem value={key} key={key}>{title}</MenuItem>)}
          </TextField>
          <TextField select label="Филиал для обновления" value={effectiveBranch} onChange={(event) => { setBranch(event.target.value); setVisible(50); }} size="small" sx={{ minWidth: 0, width: { xs: '100%', sm: 260 } }}>
            <MenuItem value="">Все филиалы</MenuItem>
            {branches.map((name) => <MenuItem key={name} value={name}>{name}</MenuItem>)}
          </TextField>
        </Stack>
        {rollout.truncated === true ? <Alert severity="info">Список ограничен сервером; показаны не все компьютеры.</Alert> : null}
        <Typography variant="body2" role="status">Показано: {Math.min(visible, filtered.length)} из {filtered.length}</Typography>
        {filtered.length === 0 ? <Typography variant="body2">По выбранному каналу нет строк.</Typography> : null}
        {filtered.slice(0, visible).map((item, index) => (
          <Typography variant="body2" key={`${safeText(item.mac_address, '')}-${index}`} sx={{ overflowWrap: 'anywhere', my: 0.5 }}>
            {safeText(item.hostname)} · {safeText(item.branch_name, 'Без филиала')} · {safeText(channelNames[safeText(item.channel, '')])} · {safeText(item.version)} ·{' '}
            {Array.isArray(item.holds) && item.holds.length
              ? item.holds.map((code) => safeText(labels[safeText(code, '')], 'Проверить на ПК')).join('; ')
              : 'Нужна предварительная проверка Windows'}
          </Typography>
        ))}
        {visible < filtered.length ? <Button sx={{ minHeight: 44 }} onClick={() => setVisible((value) => value + 50)}>Показать ещё</Button> : null}
      </AccordionDetails>
    </Accordion>
  );
}

export default function FleetHealthDialog({ open, onClose, scope = 'selected', onOpenComputer }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState(null);
  const [issueFilter, setIssueFilter] = useState('');
  const controllerRef = useRef(null);

  const load = useCallback(
    async () => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      const { signal } = controller;
      setLoading(true);
      setError('');
      try {
        const result = await computersFleetAPI.getHealth({ scope, signal, limit: 2000 });
        if (!signal.aborted) setData(result && typeof result === 'object' ? result : null);
      } catch (err) {
        if (signal?.aborted || err?.code === 'ERR_CANCELED') return;
        setError(safeText(err?.response?.data?.detail, 'Не удалось загрузить состояние парка'));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [scope],
  );

  useEffect(() => {
    if (!open) return undefined;
    setData(null);
    setIssueFilter('');
    load();
    return () => controllerRef.current?.abort();
  }, [open, load]);

  const rows = useMemo(() => {
    const list = safeRows(data?.problems);
    return issueFilter ? list.filter((row) => Array.isArray(row.issues) && row.issues.includes(issueFilter)) : list;
  }, [data, issueFilter]);

  const sidecars = data?.sidecars || {};
  const buckets = data?.age_buckets || {};
  const catalog = data?.issue_catalog && typeof data.issue_catalog === 'object' ? data.issue_catalog : {};
  const issueLabels = {
    ...FLEET_ISSUE_LABELS,
    ...Object.fromEntries(Object.entries(catalog).map(([key, value]) => [key, safeText(value?.title, key)])),
  };

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="lg">
      <DialogTitle>Панель парка агентов</DialogTitle>
      <DialogContent>
        {loading ? <LinearProgress sx={{ mb: 1 }} /> : null}
        {error ? <Alert severity="error" sx={{ mb: 1 }}>{error}</Alert> : null}
        {data ? (
          <>
            <Stack direction="row" flexWrap="wrap" useFlexGap spacing={2} sx={{ mb: 2, mt: 0.5 }}>
              <Metric label="Всего компьютеров" value={safeCount(data.computers_total)} />
              {AGE_BUCKETS.map(([key, label, color]) => (
                <Metric key={key} label={label} value={safeCount(buckets[key])} color={`${color}.main`} />
              ))}
            </Stack>

            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
              Версии агента{typeof data.latest_version === 'string' && data.latest_version ? ` (новейшая в парке: ${data.latest_version})` : ''}
            </Typography>
            <Stack direction="row" flexWrap="wrap" useFlexGap spacing={0.8} sx={{ mb: 2 }}>
              {safeRows(data.versions).map((row) => (
                <Chip
                  key={safeText(row.version, 'unknown')}
                  size="small"
                  variant={row.version === data.latest_version ? 'filled' : 'outlined'}
                  label={`${safeText(row.version, 'не сообщает')} — ${safeCount(row.count)}`}
                />
              ))}
            </Stack>

            <RolloutPlanning rollout={data.rollout} />

            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>Модули агентов</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              fs_egress: работает на {safeCount(sidecars.fs_egress_alive)} из {safeCount(sidecars.fs_egress_reporting)} сообщающих ·
              Модуль Scan: запущен на {safeCount(sidecars.scan_alive)} из {safeCount(sidecars.scan_reporting)} ·
              недоставленных событий: {safeCount(sidecars.dead_letter_total)} на {safeCount(sidecars.dead_letter_hosts)} компьютерах
              {sidecars.scan_heartbeat && typeof sidecars.scan_heartbeat === 'object' ? (
                <Box component="span" sx={{ display: 'block', mt: 0.5 }}>
                  Ответ Scan за 30 минут: {safeCount(sidecars.scan_heartbeat.acknowledged)} · без подтверждения: {safeCount(sidecars.scan_heartbeat.unconfirmed)} · устарело: {safeCount(sidecars.scan_heartbeat.stale)} · нет данных: {safeCount(sidecars.scan_heartbeat.unknown)}
                </Box>
              ) : null}
            </Typography>

            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
              Проблемы ({safeCount(data.problems_total)}) — нажмите, чтобы отфильтровать
            </Typography>
            <Stack direction="row" flexWrap="wrap" useFlexGap spacing={0.8} sx={{ mb: 1.5 }}>
              <Chip
                size="small"
                label={`Все — ${safeCount(data.problems_total)}`}
                color={issueFilter === '' ? 'primary' : 'default'}
                onClick={() => setIssueFilter('')}
              />
              {Object.entries(issueLabels).filter(([code]) => code in FLEET_ISSUE_LABELS || safeCount(data.issue_counts?.[code]) > 0).map(([code, label]) => (
                <Chip
                  key={code}
                  size="small"
                  label={`${label} — ${safeCount(data.issue_counts?.[code])}`}
                  color={issueFilter === code ? 'primary' : 'default'}
                  variant={issueFilter === code ? 'filled' : 'outlined'}
                  onClick={() => setIssueFilter(issueFilter === code ? '' : code)}
                />
              ))}
            </Stack>
            {data.truncated ? (
              <Alert severity="info" sx={{ mb: 1 }}>
                Показаны первые {safeRows(data.problems).length} из {safeCount(data.problems_total)} проблемных компьютеров.
              </Alert>
            ) : null}

            {rows.length === 0 ? (
              <Typography variant="body2" color="text.secondary">{data.truncated ? 'В показанной части списка совпадений нет.' : 'Проблем нет.'}</Typography>
            ) : (
              <Box sx={{ maxHeight: 420, overflow: 'auto' }}>
                <Table size="small" stickyHeader>
                  <TableHead>
                    <TableRow>
                      <TableCell>Компьютер</TableCell>
                      <TableCell>Версия</TableCell>
                      <TableCell>Последний отчёт</TableCell>
                      <TableCell>Недоставлено</TableCell>
                      <TableCell>Проблемы</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {rows.map((row) => {
                      const dead = Object.values(row.dead_letter || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);
                      return (
                        <TableRow key={row.mac_address || row.hostname}>
                          <TableCell>
                            <Button sx={{ minHeight: 44 }} onClick={() => onOpenComputer?.(row)} disabled={!onOpenComputer || typeof row.mac_address !== 'string'}>{safeText(row.hostname, '-')}</Button>
                            <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                              {[row.branch_name, row.user_login].filter((value) => typeof value === 'string' && value).join(' · ')}
                            </Typography>
                          </TableCell>
                          <TableCell sx={{ whiteSpace: 'nowrap' }}>{safeText(row.agent_version, '-')}</TableCell>
                          <TableCell sx={{ whiteSpace: 'nowrap' }}>{formatFleetAge(row.age_sec)} назад</TableCell>
                          <TableCell>{dead || '-'}</TableCell>
                          <TableCell>
                            <Stack direction="row" flexWrap="wrap" useFlexGap spacing={0.5}>
                              {(Array.isArray(row.issues) ? row.issues.filter((code) => typeof code === 'string') : []).map((code) => (
                                <Chip
                                  key={code}
                                  size="small"
                                  color={['error', 'warning', 'info', 'success'].includes(catalog[code]?.severity) ? catalog[code].severity : (ISSUE_COLORS[code] || 'default')}
                                  variant="outlined"
                                  title={safeText(catalog[code]?.action, '')}
                                  label={`${catalog[code]?.severity === 'error' ? 'Срочно: ' : ''}${issueLabels[code] || code}`}
                                />
                              ))}
                            </Stack>
                            {(Array.isArray(row.issues) ? row.issues.filter((code) => typeof code === 'string') : []).map((code) => (
                              typeof catalog[code]?.action === 'string' && catalog[code].action
                                ? <Typography variant="caption" component="div" key={`${code}-action`}>{catalog[code].action}</Typography>
                                : null
                            ))}
                            {typeof row.disk_forecast?.days_left === 'number' && Number.isFinite(row.disk_forecast.days_left) ? <Typography variant="caption">Прогноз: {row.disk_forecast.days_left} дн.</Typography> : null}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </Box>
            )}
          </>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button onClick={() => load()} disabled={loading}>Обновить</Button>
        <Button onClick={onClose}>Закрыть</Button>
      </DialogActions>
    </Dialog>
  );
}
