import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  Stack,
  Typography,
} from '@mui/material';
import { scanFleetUpdateAPI } from '../../api/scanFleetUpdate';

const REASON_LABELS = {
  ready: 'готовы',
  bridge: 'промежуточное обновление',
  current: 'на целевой версии',
  offline: 'не в сети',
  unsupported: 'неподдерживаемые',
  identity: 'проверка привязки',
  busy: 'заняты',
  health: 'проверка Windows',
  failed: 'изолированы',
  waiting: 'ожидают',
};

const STATE_LABELS = {
  idle: 'не запущено',
  running: 'выполняется',
  paused: 'на паузе',
  changed: 'релиз изменён',
  unavailable: 'недоступно',
};

function translateError(err) {
  const detail = err?.response?.data?.detail;
  if (err?.response?.status === 409) {
    return 'Релиз изменился на сервере. Обновите состояние и подтвердите заново.';
  }
  return typeof detail === 'string' && detail ? detail : 'Операция отклонена сервером';
}

export default function FleetUpdatePanel({ canManage }) {
  const [summary, setSummary] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const mounted = useRef(true);

  const refresh = useCallback(async (signal) => {
    const ticket = generation.current;
    try {
      const data = await scanFleetUpdateAPI.status(signal);
      if (!mounted.current || ticket !== generation.current) return;
      setSummary(data);
      setError('');
    } catch (err) {
      if (!mounted.current || ticket !== generation.current) return;
      if (err?.name !== 'CanceledError' && err?.code !== 'ERR_CANCELED') {
        setError('Не удалось загрузить состояние обновления парка');
      }
    } finally {
      if (mounted.current && ticket === generation.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    refresh(controller.signal);
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [refresh]);

  // recursive timeout: the next poll is scheduled only after the previous one
  // settles, and polling pauses while a start/pause mutation is in flight.
  useEffect(() => {
    if (!summary || summary.state !== 'running') return undefined;
    let cancelled = false;
    let timer = null;
    const tick = async () => {
      if (!busy) await refresh();
      if (!cancelled) timer = setTimeout(tick, 5000);
    };
    timer = setTimeout(tick, 5000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [summary, refresh, busy]);

  if (!loading && summary && summary.state === 'disabled') return null;

  const counts = summary?.counts && typeof summary.counts === 'object' ? summary.counts : {};
  const hasCounts = Object.keys(counts).length > 0;
  const readyTotal = Number(counts.ready || 0) + Number(counts.bridge || 0);
  const running = summary?.state === 'running';
  const paused = summary?.state === 'paused';
  const unavailable = summary?.state === 'unavailable';
  const canPause = Boolean(summary?.can_pause);
  const hasActive = typeof summary?.active === 'number';

  const act = async (action) => {
    if (busy || !summary?.release) return;
    generation.current += 1; // invalidate in-flight refreshes: the mutation wins
    setBusy(true);
    try {
      const data = await scanFleetUpdateAPI.control(action, summary.release);
      if (!mounted.current) return;
      setSummary(data);
      setError('');
    } catch (err) {
      if (!mounted.current) return;
      setError(translateError(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const retry = async () => {
    generation.current += 1;
    setLoading(true);
    await refresh();
  };

  const start = async () => {
    setConfirmOpen(false);
    await act('start');
  };

  return (
    <Box sx={{ minWidth: 0, maxWidth: '100%' }}>
      <Divider sx={{ my: 0.5 }} />
      <Stack spacing={1} sx={{ py: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>Обновление парка</Typography>
          {loading ? <CircularProgress size={18} aria-label="загрузка" /> : null}
        </Box>
        {error ? (
          <Alert severity="warning" sx={{ py: 0.5 }}
                 action={<Button size="small" onClick={retry} disabled={busy}>Повторить</Button>}>
            {error}
          </Alert>
        ) : null}
        {summary && summary.state !== 'disabled' ? (
          <>
            <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap" alignItems="center">
              <Chip size="small" label={STATE_LABELS[summary.state] || summary.state}
                    color={running ? 'success' : paused ? 'warning' : unavailable ? 'error' : 'default'} />
              {summary.target ? (
                <Chip size="small" variant="outlined" label={`Цель: ${summary.target}`} />
              ) : null}
              {summary.dual_target ? <Chip size="small" variant="outlined" label={`Отдельная группа: ${summary.dual_target}`} /> : null}
              {hasActive ? (
                <Chip size="small" variant="outlined" label={`Активно: ${summary.active}/${summary.limit}`} />
              ) : null}
              {hasCounts && readyTotal > 0 ? (
                <Chip size="small" color="info" variant="outlined" label={`Готовы: ${readyTotal}`} />
              ) : null}
            </Stack>
            {hasCounts ? (
              <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                {Object.entries(counts).filter(([, v]) => v > 0)
                  .map(([k, v]) => `${REASON_LABELS[k] || k}: ${v}`).join(' · ') || 'Нет машин к обновлению'}
              </Typography>
            ) : null}
            {unavailable && !error ? (
              <Alert severity="warning" sx={{ py: 0.5 }}
                     action={<Button size="small" onClick={retry} disabled={busy}>Обновить</Button>}>
                Состояние временно недоступно; выданные обновления продолжаются.
              </Alert>
            ) : null}
            {canManage ? (
              <Stack direction="row" spacing={1}>
                {!running && !paused && !canPause ? (
                  <Button size="small" variant="contained" disabled={busy || !summary.release || unavailable}
                          onClick={() => setConfirmOpen(true)}>
                    Обновить весь парк
                  </Button>
                ) : null}
                {canPause ? (
                  <Button size="small" variant="outlined" disabled={busy} onClick={() => act('pause')}>
                    Пауза
                  </Button>
                ) : null}
                {paused ? (
                  <Button size="small" variant="contained" disabled={busy} onClick={() => act('start')}>
                    Продолжить
                  </Button>
                ) : null}
              </Stack>
            ) : null}
          </>
        ) : null}
        {!summary && !loading ? (
          <Stack direction="row" spacing={1} alignItems="center">
            <Typography variant="body2" color="text.secondary">Состояние недоступно</Typography>
            <Button size="small" onClick={retry}>Повторить</Button>
          </Stack>
        ) : null}
      </Stack>
      <Dialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        fullWidth
        maxWidth="xs"
        aria-labelledby="fleet-update-confirm-title"
      >
        <DialogTitle id="fleet-update-confirm-title">Обновить весь парк</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Будет запущено поэтапное обновление до версии {summary?.target || 'н/д'}.
            {summary?.dual_target ? ` Для отдельной группы будет установлена версия ${summary.dual_target}. ` : null}
            Готовых сейчас: {readyTotal}. Машины не в сети ({Number(counts.offline || 0)})
            присоединятся автоматически, когда появятся. Одновременно обновляются
            не более {summary?.limit || 25} агентов. Принудительной перезагрузки нет;
            сбойные машины изолируются, привязка, ключи и очереди сохраняются.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmOpen(false)} autoFocus>Отмена</Button>
          <Button onClick={start} variant="contained" disabled={busy}>
            Начать обновление
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
