import React, { useMemo, useState } from 'react';
import {
  Box,
  Checkbox,
  Divider,
  IconButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from '@mui/material';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import ScheduleRoundedIcon from '@mui/icons-material/ScheduleRounded';
import { useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import ComputerStatus from './ComputerStatus';

export const FLEET_COLUMNS = [
  { key: 'hostname', label: 'Компьютер', always: true },
  { key: 'employee', label: 'Пользователь' },
  { key: 'branch', label: 'Филиал / кабинет' },
  { key: 'os_name', label: 'ОС' },
  { key: 'agent_version', label: 'Агент' },
  { key: 'desktop', label: 'Desktop' },
  { key: 'status', label: 'Статус' },
  { key: 'ip_primary', label: 'IP', optional: true },
  { key: 'mac_address', label: 'MAC', optional: true },
  { key: 'inventory_inv_no', label: 'Инв. №', optional: true },
  { key: 'system_serial', label: 'Серийный №', optional: true },
  { key: 'cpu_model', label: 'CPU', optional: true },
  { key: 'ram_gb', label: 'RAM', optional: true },
  { key: 'disk_free_gb', label: 'Свободно, ГБ', optional: true },
  { key: 'profile_bytes', label: 'Профили', optional: true },
  { key: 'outlook_total_size_bytes', label: 'Outlook', optional: true },
  { key: 'defender_realtime', label: 'Defender', optional: true },
  { key: 'last_full_snapshot_at', label: 'Полный отчёт', optional: true },
  { key: 'ws_connected', label: 'WS', optional: true },
  { key: 'scan_state', label: 'Scan', optional: true },
];
export const DEFAULT_FLEET_COLUMNS = ['hostname', 'employee', 'branch', 'os_name', 'agent_version', 'desktop', 'status'];

function formatTs(ts) {
  if (!ts) return '-';
  return new Date(Number(ts) * 1000).toLocaleString('ru-RU');
}

function formatAge(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return '-';
  if (value < 60) return `${value} с`;
  const mins = Math.floor(value / 60);
  if (mins < 60) return `${mins} мин`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} ч`;
  return `${Math.floor(hours / 24)} дн.`;
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '-';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let size = bytes;
  let idx = 0;
  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(size)} ${units[idx]}` : `${size.toFixed(1)} ${units[idx]}`;
}

const ISSUE_FLAG_LABELS = {
  disk: 'Мало места',
  scan: 'Проверить Scan',
  protection: 'Defender отключён',
  reboot: 'Нужна перезагрузка',
  stale: 'Нет свежего отчёта',
  unassigned: 'Без привязки',
  smart: 'Проблемы SMART',
  silent: 'Нет связи больше суток',
};
const ISSUE_FLAG_ORDER = ['disk', 'smart', 'reboot', 'protection', 'scan', 'stale', 'unassigned', 'silent'];

function issueHint(pc) {
  const flags = Array.isArray(pc?.flags) ? pc.flags : [];
  const key = ISSUE_FLAG_ORDER.find((flag) => flags.includes(flag));
  return key ? ISSUE_FLAG_LABELS[key] : '';
}

function ipOf(pc) {
  const direct = String(pc?.ip_primary || '').trim();
  if (direct) return direct;
  const list = Array.isArray(pc?.ip_list) ? pc.ip_list : [];
  const match = String(list[0] || '').match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
  return match ? match[0] : '';
}

function dash(value) {
  if (value === null || value === undefined || value === '') return '-';
  if (typeof value === 'object') return '-';
  return String(value);
}

function cellValue(pc, key) {
  switch (key) {
    case 'employee':
      return dash(pc.user_full_name || pc.user_login || pc.current_user);
    case 'os_name':
      return dash(pc.os_name);
    case 'agent_version':
      return dash(pc.agent_version);
    case 'desktop':
      return dash(pc.desktop_version);
    case 'ip_primary':
      return dash(ipOf(pc));
    case 'mac_address':
      return dash(pc.mac_address);
    case 'inventory_inv_no':
      return dash(pc.inventory_inv_no);
    case 'system_serial':
      return dash(pc.system_serial);
    case 'cpu_model':
      return dash(pc.cpu_model);
    case 'ram_gb':
      return pc.ram_gb ? `${pc.ram_gb} ГБ` : '-';
    case 'disk_free_gb':
      return Number.isFinite(pc.disk_free_gb) ? pc.disk_free_gb.toFixed(1) : '-';
    case 'profile_bytes':
      return formatBytes(pc.profile_bytes);
    case 'outlook_total_size_bytes':
      return formatBytes(pc.outlook_total_size_bytes);
    case 'defender_realtime':
      return pc.defender_realtime === true ? 'Включён' : pc.defender_realtime === false ? 'Отключён' : '-';
    case 'last_full_snapshot_at':
      return formatTs(pc.last_full_snapshot_at);
    case 'ws_connected':
      return pc.ws_connected === true ? 'подключён' : pc.ws_connected === false ? 'нет' : '-';
    case 'scan_state':
      return dash(pc.scan_state);
    default:
      return dash(pc[key]);
  }
}

function FleetTable({ computers, lastUpdatedAt, columns, onOpen, onOpenSection, scope, canReadScan = false, canManageComputers = false }) {
  const theme = useTheme();
  const compact = useMediaQuery(theme.breakpoints.down('md'));
  const [menu, setMenu] = useState(null);
  const visible = useMemo(
    () => FLEET_COLUMNS.filter((col) => (compact ? col.always || col.key === 'status' : col.always || columns.includes(col.key))),
    [columns, compact],
  );
  const showInlineIp = !visible.some((column) => column.key === 'ip_primary');
  const menuPc = menu?.pc || null;
  const closeMenu = () => setMenu(null);
  const openSection = (section) => {
    const pc = menuPc;
    closeMenu();
    if (pc) onOpenSection?.(pc, section);
  };
  const itinventUrl = menuPc?.inventory_inv_no
    ? `/database?inv_no=${encodeURIComponent(menuPc.inventory_inv_no)}${menuPc.database_id ? `&db_id=${encodeURIComponent(menuPc.database_id)}` : ''}`
    : '';
  return (
    <Box sx={{ overflowX: 'auto', minWidth: 0 }}>
      <Table
        size="small"
        aria-label="Таблица компьютеров"
        sx={{
          minWidth: 0, tableLayout: 'auto', fontVariantNumeric: 'tabular-nums',
          '& thead th': { bgcolor: 'action.hover', color: 'text.secondary', py: 1 },
          '& tbody td': { py: 0.8 },
          ...(compact ? { tableLayout: 'fixed', '& th, & td': { px: 0.75 }, '& th:last-of-type': { width: 56 }, '& th:nth-of-type(2)': { width: 100 } } : {}),
        }}
      >
        <TableHead>
          <TableRow>
            {visible.map((col) => (
              <TableCell key={col.key} sx={{ fontWeight: 700, whiteSpace: 'nowrap' }}>{col.label}</TableCell>
            ))}
            <TableCell align="right" sx={{ fontWeight: 700 }} aria-label="Действия" />
          </TableRow>
        </TableHead>
        <TableBody>
          {computers.map((pc, idx) => {
            const key = pc.mac_address || pc.hostname || `row-${idx}`;
            const ip = ipOf(pc);
            return (
              <TableRow key={key} hover>
                {visible.map((col) => {
                  if (col.key === 'hostname') {
                    return (
                      <TableCell key={col.key} sx={compact ? { minWidth: 0, overflowWrap: 'anywhere' } : { minWidth: 140 }}>
                        <Box
                          component="button"
                          type="button"
                          aria-label={pc.hostname || 'Без имени'}
                          aria-describedby={`fleet-identity-${idx}`}
                          onClick={() => onOpen?.(pc)}
                          sx={{
                            display: 'block',
                            border: 0,
                            px: 0,
                            py: 0.25,
                            m: 0,
                            background: 'none',
                            cursor: 'pointer',
                            textAlign: 'left',
                            font: 'inherit',
                            fontWeight: 700,
                            lineHeight: 1.4,
                            color: theme.palette.mode === 'dark' ? 'primary.light' : 'primary.dark',
                            overflowWrap: 'anywhere',
                            maxWidth: '100%',
                            minHeight: compact ? 44 : 36,
                            '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 },
                          }}
                        >
                          {pc.hostname || 'Без имени'}
                          <span id={`fleet-identity-${idx}`}>
                            {compact && (pc.user_full_name || pc.user_login) ? (
                              <Box component="span" sx={{ display: 'block', fontWeight: 400, lineHeight: 1.4, fontSize: '0.75rem', color: 'text.secondary' }}>
                                {pc.user_full_name || pc.user_login}
                              </Box>
                            ) : null}
                            {showInlineIp && ip ? (
                              <Box component="span" sx={{ display: 'block', fontWeight: 400, lineHeight: 1.4, fontSize: '0.75rem', color: 'text.secondary' }}>
                                {ip}
                              </Box>
                            ) : null}
                          </span>
                        </Box>
                        {issueHint(pc) ? (
                          <Typography variant="caption" color="warning.main" sx={{ display: 'block', fontWeight: 600 }}>{issueHint(pc)}</Typography>
                        ) : null}
                      </TableCell>
                    );
                  }
                  if (col.key === 'branch') {
                    const location = pc.location_name !== pc.branch_name ? pc.location_name : '';
                    return (
                      <TableCell key={col.key} sx={{ maxWidth: 220, overflowWrap: 'anywhere' }}>
                        <Typography variant="body2">{pc.branch_name || location || '—'}</Typography>
                        {pc.branch_name && location ? (
                          <Typography component="span" variant="caption" color="text.secondary">{location}</Typography>
                        ) : null}
                      </TableCell>
                    );
                  }
                  if (col.key === 'desktop') {
                    const stamp = Number(pc.desktop_checked_at);
                    const now = (lastUpdatedAt || Date.now()) / 1000;
                    const known = stamp > 0 && stamp <= now;
                    const stale = pc.desktop_version && (!known || now - stamp > 300 || pc.desktop_state === 'unknown');
                    const note = `${stale ? 'Требует проверки. ' : ''}${known ? `Проверено: ${formatTs(stamp)}` : 'Нет даты проверки'}`;
                    return (
                      <TableCell key={col.key}>
                        <Tooltip title={note} describeChild>
                          <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, whiteSpace: 'nowrap', color: stale ? 'text.secondary' : 'text.primary', fontVariantNumeric: 'tabular-nums' }}>
                            {cellValue(pc, 'desktop')}{stale ? <ScheduleRoundedIcon titleAccess={note} sx={{ fontSize: 16 }} /> : null}
                          </Box>
                        </Tooltip>
                      </TableCell>
                    );
                  }
                  if (col.key === 'status') {
                    return (
                      <TableCell key={col.key}>
                        <Stack spacing={0.35} alignItems="flex-start">
                          <ComputerStatus status={pc.status} />
                          {Number.isFinite(pc.age_seconds) && pc.age_seconds >= 0 && (
                            <Typography variant="caption" color="text.secondary" sx={{ pl: 0.75, fontVariantNumeric: 'tabular-nums' }}>
                              {formatAge(pc.age_seconds)} назад
                            </Typography>
                          )}
                        </Stack>
                      </TableCell>
                    );
                  }
                  return (
                    <TableCell key={col.key} sx={{ maxWidth: 220, overflowWrap: 'anywhere' }}>
                      {cellValue(pc, col.key)}
                    </TableCell>
                  );
                })}
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  <IconButton
                    aria-label={`Действия: ${pc.hostname || pc.mac_address || 'компьютер'}`}
                    aria-haspopup="menu"
                    onClick={(event) => setMenu({ anchor: event.currentTarget, pc })}
                    sx={{ width: { xs: 44, sm: 36 }, height: { xs: 44, sm: 36 } }}
                  >
                    <MoreHorizIcon fontSize="small" />
                  </IconButton>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      <Menu
        anchorEl={menu?.anchor}
        open={Boolean(menu)}
        onClose={closeMenu}
        MenuListProps={{ 'aria-label': 'Действия с компьютером', dense: true }}
      >
        <MenuItem onClick={() => openSection('overview')}><ListItemText>Открыть карточку</ListItemText></MenuItem>
        <MenuItem onClick={() => openSection('agent')}><ListItemText>{canReadScan ? 'Агент и обновления' : 'Диагностика'}</ListItemText></MenuItem>
        {itinventUrl ? (
          <>
            <Divider />
            <MenuItem component="a" href={itinventUrl} onClick={closeMenu}>
              <ListItemText>Открыть в ITinvent</ListItemText>
            </MenuItem>
          </>
        ) : null}
      </Menu>
    </Box>
  );
}

export default React.memo(FleetTable);

export function FleetColumnMenu({ columns, onChange, anchor, onClose }) {
  return (
    <Menu anchorEl={anchor} open={Boolean(anchor)} onClose={onClose} MenuListProps={{ 'aria-label': 'Колонки таблицы', dense: true }}>
      {FLEET_COLUMNS.filter((col) => !col.always).map((col) => {
        const checked = columns.includes(col.key);
        return (
          <MenuItem key={col.key} onClick={() => onChange(col.key, !checked)} sx={{ minHeight: 40 }}>
            <ListItemIcon sx={{ minWidth: 34 }}>
              <Checkbox edge="start" checked={checked} tabIndex={-1} disableRipple size="small" />
            </ListItemIcon>
            <ListItemText>{col.label}</ListItemText>
          </MenuItem>
        );
      })}
    </Menu>
  );
}
