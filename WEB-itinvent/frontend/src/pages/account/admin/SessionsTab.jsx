import { useMemo, useState } from 'react';
import { adminActionsSx, adminTableSx } from './adminLayout';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Grid,
  TextField,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import BuildCircleOutlinedIcon from '@mui/icons-material/BuildCircleOutlined';
import CheckCircleOutlineOutlinedIcon from '@mui/icons-material/CheckCircleOutlineOutlined';
import DeleteOutlineOutlinedIcon from '@mui/icons-material/DeleteOutlineOutlined';
import OverflowMenu from '../../../components/common/OverflowMenu';
import { buildOfficeUiTokens } from '../../../theme/officeUiTokens';
import { sessionStatusMeta } from '../accountConstants';
import { formatDateTime } from '../accountUserModel';
import MetricTile from '../shared/MetricTile';
import SectionCard from '../shared/SectionCard';

export default function SessionsTab({ sessions, loading, cleanupResult, cleaning, purging, normalizing, onCleanup, onPurge, onNormalize, onTerminate }) {

  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const metrics = useMemo(() => ({
    active: sessions.filter((item) => item.status === 'active').length,
  }), [sessions]);
  const [query, setQuery] = useState('');
  const [onlyActive, setOnlyActive] = useState(false);
  const [maintenance, setMaintenance] = useState(false);
  const visibleSessions = useMemo(() => {
    const term = query.trim().toLowerCase();
    return sessions.filter(item => (!onlyActive || item.status === 'active') &&
      (!term || [item.username, item.device_label, item.ip_address]
        .some(value => String(value || '').toLowerCase().includes(term))));
  }, [sessions, query, onlyActive]);

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.1, minHeight: 0, height: '100%' }}>
      <SectionCard contentSx={{ p: 1.1 }}>
        <Stack sx={adminActionsSx}>
          <TextField size="small" type="search" label="Поиск сессии" placeholder="Логин, устройство или IP"
            value={query} onChange={event => setQuery(event.target.value)} sx={{ flex: '1 1 250px', minWidth: 0 }} />
          <Button aria-pressed={onlyActive} variant={onlyActive ? 'contained' : 'outlined'}
            onClick={() => setOnlyActive(value => !value)}>Только активные</Button>
          <Button aria-expanded={maintenance} startIcon={<BuildCircleOutlinedIcon />}
            onClick={() => setMaintenance(value => !value)}>Обслуживание</Button>
        </Stack>
        {maintenance && (
          <Stack sx={{ ...adminActionsSx, mt: 1.25 }}>
            <Alert severity="warning" sx={{ width: '100%', py: 0.25 }}>
              Команды действуют для всех пользователей. Фильтры списка не учитываются.
            </Alert>
            <Button
              variant="outlined"
              startIcon={cleaning ? <CircularProgress size={18} color="inherit" /> : <BuildCircleOutlinedIcon />}
              onClick={onCleanup}
              disabled={cleaning || purging || normalizing}
            >
              {cleaning ? 'Очистка...' : 'Очистить устаревшие'}
            </Button>
            <Button
              variant="outlined"
              color="error"
              startIcon={purging ? <CircularProgress size={18} color="inherit" /> : <DeleteOutlineOutlinedIcon />}
              onClick={onPurge}
              disabled={purging || cleaning || normalizing}
            >
              {purging ? 'Удаление...' : 'Удалить неактивные'}
            </Button>
            <Button
              variant="outlined"
              color="warning"
              startIcon={normalizing ? <CircularProgress size={18} color="inherit" /> : <CheckCircleOutlineOutlinedIcon />}
              onClick={onNormalize}
              disabled={normalizing || purging || cleaning}
            >
              {normalizing ? 'Нормализация...' : 'Нормализовать лимит'}
            </Button>
          </Stack>
        )}
      </SectionCard>

      <Grid container spacing={0.85} sx={{ flexShrink: 0 }}>
        <Grid item xs={6}>
          <MetricTile compact icon={<CheckCircleOutlineOutlinedIcon fontSize="small" />} label="Активные" value={metrics.active} caption="Доступны прямо сейчас" />
        </Grid>
        <Grid item xs={6}>
          <MetricTile compact icon={<BuildCircleOutlinedIcon fontSize="small" />} label="Последняя очистка" value={cleanupResult.deleted} caption={`Удалено: ${cleanupResult.deleted}, деактивировано: ${cleanupResult.deactivated}`} />
        </Grid>
      </Grid>

      <SectionCard title="Список входов" action={<Chip size="small" label={`Найдено ${visibleSessions.length}`} />} sx={{ minHeight: 0 }} contentSx={{ p: 0 }}>
        <TableContainer sx={adminTableSx(['', 'Устройство', 'IP', 'Создана', 'Активность', 'Истекает', 'Статус', 'Действия'], 980, [1, 2])}>
          <Table
            stickyHeader
            size="small"
            sx={{
              width: '100%',
              '& .MuiTableCell-head': {
                py: 0.55,
                backgroundColor: ui.headerBandBg,
                fontSize: '0.76rem',
                borderBottomColor: ui.headerBandBorder,
              },
              '& .MuiTableCell-body': {
                py: 0.58,
              },
            }}
          >
            <TableHead>
              <TableRow>
                <TableCell>Пользователь</TableCell>
                <TableCell>Устройство</TableCell>
                <TableCell>IP</TableCell>
                <TableCell>Создана</TableCell>
                <TableCell>Активность</TableCell>
                <TableCell>Истекает</TableCell>
                <TableCell>Статус</TableCell>
                <TableCell align="right">Действия</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {loading ? (
                <TableRow>
                  <TableCell colSpan={8} sx={{ py: 4, textAlign: 'center' }}>
                    <CircularProgress size={24} />
                  </TableCell>
                </TableRow>
              ) : visibleSessions.length > 0 ? visibleSessions.map((session) => {
                const meta = sessionStatusMeta[session.status] || sessionStatusMeta.terminated;
                return (
                  <TableRow key={session.session_id} hover>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontWeight: 700 }}>{session.username}</Typography>
                      <Typography variant="caption" color="text.secondary">{session.role}</Typography>
                    </TableCell>
                    <TableCell sx={{ overflowWrap: 'anywhere' }}>
                      <Typography variant="body2" sx={{ fontWeight: 700 }}>{session.device_label || 'Устройство'}</Typography>
                      {session.user_agent && <Typography variant="caption" color="text.secondary" sx={{ display: 'block', maxWidth: '34ch' }}>{session.user_agent}</Typography>}
                    </TableCell>
                    <TableCell>{session.ip_address || '—'}</TableCell>
                    <TableCell>{formatDateTime(session.created_at)}</TableCell>
                    <TableCell>{formatDateTime(session.last_seen_at)}</TableCell>
                    <TableCell>
                      <Typography variant="body2">{formatDateTime(session.expires_at)}</Typography>
                      <Typography variant="caption" color="text.secondary">{formatDateTime(session.idle_expires_at)}</Typography>
                    </TableCell>
                    <TableCell>
                      <Chip size="small" color={meta.color} label={meta.label} />
                      {session.is_current ? <Chip size="small" color="primary" label="Текущая" sx={{ ml: 0.5 }} /> : null}
                    </TableCell>
                    <TableCell align="right">
                      <OverflowMenu
                        label="Действия с сессией"
                        items={[
                          { key: 'terminate', label: 'Завершить', tone: 'danger', disabled: session.status !== 'active', icon: <DeleteOutlineOutlinedIcon fontSize="small" /> },
                        ]}
                        onSelect={(key) => {
                          if (key !== 'terminate') return;
                          const confirmed = window.confirm(
                            session.is_current
                              ? 'Это ваша текущая сессия — завершение приведёт к выходу из системы. Продолжить?'
                              : `Завершить сессию пользователя ${session.username || ''}? Устройство: ${session.device_label || 'неизвестно'}.`,
                          );
                          if (confirmed) onTerminate(session.session_id);
                        }}
                      />
                    </TableCell>
                  </TableRow>
                );
              }) : (
                <TableRow>
                  <TableCell colSpan={8} sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>
                    Сессии не найдены.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
      </SectionCard>
    </Box>
  );
}
