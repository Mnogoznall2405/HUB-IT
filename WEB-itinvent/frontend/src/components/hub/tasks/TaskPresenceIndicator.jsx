import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Avatar, Box, ButtonBase, IconButton, Popover, Stack, Tooltip, Typography, useMediaQuery } from '@mui/material';
import CloseRounded from '@mui/icons-material/CloseRounded';
import { visuallyHidden } from '@mui/utils';
import HubOrb from '../../brand/HubOrb';

import {
  hubRealtimeSocket,
  HUB_REALTIME_TASK_PRESENCE_EVENT,
} from '../../../lib/hubRealtimeSocket';

const PRESENCE_TTL_MS = 80_000;
const PRESENCE_SWEEP_MS = 20_000;

const collaboratorName = (collaborator) => (
  String(collaborator?.full_name || collaborator?.username || '').trim() || 'Пользователь'
);

const initials = (name) => String(name || '')
  .split(/\s+/)
  .filter(Boolean)
  .slice(0, 2)
  .map((part) => part[0])
  .join('')
  .toUpperCase();

export default function TaskPresenceIndicator({ taskId, host, compact }) {
  const [peers, setPeers] = useState(() => new Map());

  useEffect(() => {
    const normalizedTaskId = String(taskId || '').trim();
    if (!normalizedTaskId) return undefined;

    const handlePresence = (event) => {
      const envelope = event?.detail || {};
      const payload = envelope?.payload || {};
      if (String(payload.task_id || '') !== normalizedTaskId) return;
      const eventType = String(envelope.type || '');
      if (eventType === 'tasks.presence.snapshot') {
        setPeers(new Map());
        return;
      }
      const collaborator = payload.collaborator || {};
      const connectionId = String(payload.connection_id || collaborator.connection_id || '').trim();
      if (!connectionId) return;
      setPeers((current) => {
        const next = new Map(current);
        if (eventType === 'tasks.presence.left') next.delete(connectionId);
        else next.set(connectionId, { ...collaborator, connection_id: connectionId, seenAt: Date.now() });
        return next;
      });
    };

    window.addEventListener(HUB_REALTIME_TASK_PRESENCE_EVENT, handlePresence);
    const releasePresence = hubRealtimeSocket.watchTaskPresence(normalizedTaskId);
    const sweepTimer = window.setInterval(() => {
      const oldestAllowed = Date.now() - PRESENCE_TTL_MS;
      setPeers((current) => {
        const next = new Map(
          [...current].filter(([, peer]) => Number(peer?.seenAt || 0) >= oldestAllowed),
        );
        return next.size === current.size ? current : next;
      });
    }, PRESENCE_SWEEP_MS);

    return () => {
      window.clearInterval(sweepTimer);
      window.removeEventListener(HUB_REALTIME_TASK_PRESENCE_EVENT, handlePresence);
      releasePresence();
    };
  }, [taskId]);

  const collaborators = useMemo(() => {
    const byUser = new Map();
    for (const peer of peers.values()) {
      const key = String(peer?.id || peer?.username || peer?.connection_id || '');
      if (key && !byUser.has(key)) byUser.set(key, peer);
    }
    return [...byUser.values()];
  }, [peers]);

  if (!collaborators.length) return null;
  // Keep the subscription mounted when moving between the header and the tab bar.
  const badge = <PresenceBadge collaborators={collaborators} compact={compact} />;
  return host ? createPortal(badge, host) : badge;
}

function PresenceBadge({ collaborators, compact }) {
  const [anchor, setAnchor] = useState(null);
  const animate = useMediaQuery('(prefers-reduced-motion: no-preference)');
  const names = collaborators.map(collaboratorName);
  const summary = names.length === 1
    ? `${names[0]} сейчас смотрит задачу`
    : `Сейчас смотрят задачу: ${names.join(', ')}`;

  const avatar = { bgcolor: 'action.selected', fontSize: 11, fontWeight: 700,
    color: theme => theme.palette.mode === 'dark' ? '#95ceff' : 'primary.dark' };
  return <>
    <Box role="status" aria-label={summary} sx={visuallyHidden}>
      {names.length === 1 ? `${names[0]} смотрит задачу` : `Сейчас смотрят: ${names.length}`}
    </Box>
    <Tooltip title={anchor ? '' : names.length === 1 ? summary : 'Кто смотрит задачу'} disableTouchListener>
      <ButtonBase className="hub-task-viewers" aria-label={`Кто смотрит задачу · ${names.length}`}
        aria-haspopup="dialog" aria-expanded={Boolean(anchor)} onClick={event => setAnchor(event.currentTarget)}
        sx={{ width: '100%', height: 32, borderRadius: '18px', gap: 0.65, bgcolor: 'action.hover',
          '&:hover': { bgcolor: 'action.selected' }, '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
        <Box sx={{ position: 'relative', '&::after': { content: '""', position: 'absolute', right: 0, bottom: 0,
          width: 7, height: 7, bgcolor: 'success.main', borderRadius: '50%', boxShadow: theme => '0 0 0 2px ' + theme.palette.background.paper } }}>
          <Avatar key={names[0]} sx={{ ...avatar, width: 26, height: 26 }}>{initials(names[0])}</Avatar>
        </Box>
        {!compact && names.length > 1 && <Typography key={names.length} variant="caption" fontWeight={700}>
          {names.length > 99 ? '99+' : '+' + (names.length - 1)}
        </Typography>}
      </ButtonBase>
    </Tooltip>
    <Popover open={Boolean(anchor)} anchorEl={anchor} onClose={() => setAnchor(null)}
      transitionDuration={animate ? 160 : 0} disableScrollLock
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{ paper: { role: 'dialog', 'aria-label': 'Сейчас смотрят',
        sx: { mt: 1, width: 304, borderRadius: '12px', border: 1, borderColor: 'divider' } } }}>
      <Stack direction="row" alignItems="center" spacing={1} sx={{ px: 1.5, py: 1, borderBottom: 1, borderColor: 'divider' }}>
        <HubOrb size={28} animate={animate && Boolean(anchor)} />
        <Typography component="h2" fontWeight={700}>Сейчас смотрят</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ flex: 1 }}>{names.length}</Typography>
        <IconButton size="small" aria-label="Закрыть список" onClick={() => setAnchor(null)}><CloseRounded fontSize="small" /></IconButton>
      </Stack>
      <Box component="ul" sx={{ m: 0, p: 0.75, maxHeight: 'min(320px, 50vh)', overflowY: 'auto', scrollbarWidth: 'thin' }}>
        {collaborators.map((person, i) => (
          <Stack component="li" key={person.id || person.username || person.connection_id} direction="row"
            alignItems="center" spacing={1.25} sx={{ p: 0.9 }}>
            <Avatar sx={{ ...avatar, width: 32, height: 32 }}>{initials(names[i])}</Avatar>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{names[i]}</Typography>
          </Stack>
        ))}
      </Box>
    </Popover>
  </>;
}
