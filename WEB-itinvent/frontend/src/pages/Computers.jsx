import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  Collapse,
  CircularProgress,
  FormControl,
  FormControlLabel,
  Grid,
  IconButton,
  InputLabel,
  LinearProgress,
  ListSubheader,
  Menu,
  MenuItem,
  Paper,
  Select,
  Skeleton,
  Stack,
  Switch,
  TextField,
  Tooltip,
  Typography,
  useMediaQuery,
} from '@mui/material';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import RefreshIcon from '@mui/icons-material/Refresh';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import QueryStatsRoundedIcon from '@mui/icons-material/QueryStatsRounded';
import HandymanOutlinedIcon from '@mui/icons-material/HandymanOutlined';
import FolderOpenOutlinedIcon from '@mui/icons-material/FolderOpenOutlined';
import HistoryOutlinedIcon from '@mui/icons-material/HistoryOutlined';
import LanIcon from '@mui/icons-material/Lan';
import LanOutlinedIcon from '@mui/icons-material/LanOutlined';
import MailOutlineIcon from '@mui/icons-material/MailOutline';
import MemoryOutlinedIcon from '@mui/icons-material/MemoryOutlined';
import SystemUpdateAltOutlinedIcon from '@mui/icons-material/SystemUpdateAltOutlined';
import MonitorOutlinedIcon from '@mui/icons-material/MonitorOutlined';
import StorageIcon from '@mui/icons-material/Storage';
import MainLayout from '../components/layout/MainLayout';
import PageShell from '../components/layout/PageShell';
import PageTopBar from '../components/layout/PageTopBar';
import { equipmentAPI } from '../api/client';
import { diskFacts, hasUncorrectedErrors, monitorDescription } from '../components/computers/hardwareFacts';
import { SmartHistory, WindowsStability } from '../components/computers/ComputerStability';
import ComputerDrawer, { DetailCard, DrawerSectionButton } from '../components/computers/ComputerDrawer';
import HardwareChanges from '../components/computers/HardwareChanges';
import ComputerStatus, { statusLabel } from '../components/computers/ComputerStatus';
import ResourceMeter from '../components/computers/ResourceMeter';
import FleetWorkspace, { FLEET_EXTRA_FILTERS, FLEET_METRICS } from '../components/computers/FleetWorkspace';
import FleetAnalytics from '../components/computers/FleetAnalytics';
import useFleetSummary from '../components/computers/useFleetSummary';
import { DEFAULT_FLEET_COLUMNS } from '../components/computers/FleetTable';
import {
  DiagnosticSection,
  Property,
  PropertyList,
  formatNumber,
  number,
  rows as objectRows,
} from '../components/computers/DiagnosticSections';
import { useAuth } from '../contexts/AuthContext';
import { Link as RouterLink, useSearchParams } from 'react-router-dom';
import { useTheme } from '@mui/material/styles';
import { buildOfficeUiTokens, getOfficePanelSx } from '../theme/officeUiTokens';

const ComputerSecurityPanel = React.lazy(() => import('../components/computers/ComputerSecurityPanel'));
const AccountPolicyPanel = React.lazy(() => import('../components/computers/AccountPolicyPanel'));
const ComputerUpdates = React.lazy(() => import('../components/computers/ComputerUpdates'));
const ComputerSoftwareList = React.lazy(() => import('../components/computers/ComputerSoftwareList'));
const ComputerUsbList = React.lazy(() => import('../components/computers/ComputerUsbList'));
const SoftwareFleetSearchDialog = React.lazy(() => import('../components/computers/SoftwareFleetSearchDialog'));
const UsbFleetSearchDialog = React.lazy(() => import('../components/computers/UsbFleetSearchDialog'));
const FleetHealthDialog = React.lazy(() => import('../components/computers/FleetHealthDialog'));
const loadDiagnostics = () => import('../components/computers/ComputerDiagnostics');
const ComputerDiagnostics = React.lazy(loadDiagnostics);
const HardwareCopyButton = React.lazy(() => loadDiagnostics().then(m => ({ default: m.HardwareCopyButton })));
const HardwareSection = React.lazy(() => loadDiagnostics().then(m => ({ default: m.HardwareSection })));

const SEEN_CHANGES_STORAGE_KEY = 'computers_seen_changes_by_pc_v1';
const USER_PROFILE_HIDE_SYSTEM_FOLDERS_STORAGE_KEY = 'computers_hide_system_user_profile_folders_v1';
const HIDE_VM_172_STORAGE_KEY = 'computers_hide_vm_172';
const AUTO_REFRESH_BASE_SEC = 120;
const AUTO_REFRESH_STEP_SEC = 30;
const AUTO_REFRESH_MAX_SEC = 300;
// Возврат на вкладку не запускает загрузку, если данные свежее этого порога.
const VISIBILITY_REFRESH_MIN_GAP_SEC = 30;
const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_MIN_QUERY_LEN = 2;
const COMPUTERS_PAGE_SIZE = 50;
const BACKGROUND_REFRESH_MAX_ITEMS = 200;
const SEEN_CHANGES_MAX_ENTRIES = 500;
const SEEN_CHANGES_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OUTLOOK_ARCHIVE_LIMIT_BYTES = 50 * 1024 * 1024 * 1024;
const COMPUTER_SEARCH_FIELD_OPTIONS = [
  { key: 'identity', label: 'ПК' },
  { key: 'user', label: 'Пользователь' },
  { key: 'profiles', label: 'Профили' },
  { key: 'outlook', label: 'Outlook архивы' },
  { key: 'network', label: 'Сеть' },
  { key: 'location', label: 'Филиал' },
  { key: 'database', label: 'БД' },
];
const DEFAULT_COMPUTER_SEARCH_FIELDS = COMPUTER_SEARCH_FIELD_OPTIONS.map((item) => item.key);
const FAST_SEARCH_PRESET_FIELDS = ['identity', 'user'];
const SEARCH_FIELD_LABELS = Object.fromEntries(COMPUTER_SEARCH_FIELD_OPTIONS.map((item) => [item.key, item.label]));
const RECENT_SEARCHES_STORAGE_KEY = 'computers_recent_searches_v1';
const RECENT_SEARCHES_MAX = 8;
const VERSION_QUERY_RE = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const UPDATE_QUICK_KEYS = ['updates', 'agent_update', 'desktop_update', 'desktop_missing'];
const QUICK_LABELS = Object.fromEntries([...FLEET_METRICS, ...FLEET_EXTRA_FILTERS]);

function isVersionQuery(value) {
  return VERSION_QUERY_RE.test(String(value || '').trim());
}

function workspaceStorageKey(userId) {
  return `computers.workspace.v2:${userId || 'anon'}`;
}

function readWorkspacePrefs(userId) {
  try {
    const parsed = JSON.parse(readLocalStorageItem(workspaceStorageKey(userId)) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function persistWorkspacePrefs(userId, prefs) {
  try {
    const safe = {
      view: prefs.view === 'tiles' ? 'tiles' : 'table',
      columns: Array.isArray(prefs.columns) ? prefs.columns.filter((key) => typeof key === 'string').slice(0, 24) : [],
      grouping: Boolean(prefs.grouping),
    };
    localStorage.setItem(workspaceStorageKey(userId), JSON.stringify(safe));
  } catch { /* localStorage недоступен */ }
}

function readLocalStorageItem(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorageItem(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch { /* localStorage недоступен/переполнен — пропускаем запись */ }
}

function readRecentSearches() {
  try {
    const parsed = JSON.parse(readLocalStorageItem(RECENT_SEARCHES_STORAGE_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => typeof item === 'string' && item.trim()).slice(0, RECENT_SEARCHES_MAX);
  } catch {
    return [];
  }
}

function persistRecentSearches(items) {
  try {
    localStorage.setItem(RECENT_SEARCHES_STORAGE_KEY, JSON.stringify(items.slice(0, RECENT_SEARCHES_MAX)));
  } catch { /* localStorage недоступен/переполнен — не блокируем поиск */ }
}

function normalizeComputersSearchInput(value) {
  return String(value || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isRequestAbortedError(err) {
  const code = String(err?.code || '').toUpperCase();
  const name = String(err?.name || '');
  return code === 'ERR_CANCELED' || name === 'CanceledError' || name === 'AbortError';
}

function StatCard({ title, value, helper, color = 'inherit' }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  return (
    <Paper variant="outlined" sx={{ ...getOfficePanelSx(ui, { p: 2, height: '100%' }) }}>
      <Typography variant="body2" color="text.secondary">{title}</Typography>
      <Typography variant="h4" sx={{ fontWeight: 700, color, lineHeight: 1.2 }}>{value}</Typography>
      <Typography variant="caption" color="text.secondary">{helper}</Typography>
    </Paper>
  );
}

function MiniBars({ title, rows, color }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const list = Array.isArray(rows) ? rows.slice(0, 8) : [];
  const max = list.reduce((acc, row) => Math.max(acc, Number(row.value) || 0), 0) || 1;

  return (
    <Paper variant="outlined" sx={{ ...getOfficePanelSx(ui, { p: 2, height: '100%' }) }}>
      <Typography variant="subtitle1" sx={{ fontWeight: 600, mb: 1.2 }}>{title}</Typography>
      {list.length === 0 ? (
        <Typography variant="body2" color="text.secondary">Нет данных</Typography>
      ) : (
        <Stack spacing={1}>
          {list.map((row) => {
            const value = Number(row.value) || 0;
            const width = Math.max(3, Math.round((value / max) * 100));
            return (
              <Box key={String(row.label)}>
                <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 0.2 }}>
                  <Typography variant="caption" sx={{ fontWeight: 600 }}>{row.label}</Typography>
                  <Typography variant="caption" color="text.secondary">{value}</Typography>
                </Box>
                <Box sx={{ height: 7, borderRadius: 4, bgcolor: ui.actionBg, overflow: 'hidden' }}>
                  <Box sx={{ width: `${width}%`, height: '100%', bgcolor: row.color || color }} />
                </Box>
              </Box>
            );
          })}
        </Stack>
      )}
    </Paper>
  );
}

function formatTs(ts) {
  if (!ts) return '-';
  return new Date(Number(ts) * 1000).toLocaleString('ru-RU');
}

function formatAge(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return '-';
  if (value < 60) return `${value}с`;
  const mins = Math.floor(value / 60);
  if (mins < 60) return `${mins}м`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}ч`;
  return `${Math.floor(hours / 24)}д`;
}

function toPercent(value) {
  if (value == null || typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  if (parsed < 0) return 0;
  if (parsed > 100) return 100;
  return parsed;
}

function formatPercent(value) {
  const parsed = toPercent(value);
  if (parsed === null) return '-';
  return `${parsed.toFixed(1)}%`;
}

function resolveRuntimeMetrics(pc) {
  const health = pc?.health && typeof pc.health === 'object' ? pc.health : {};
  const cpu = toPercent(pc?.cpu_load_percent ?? health?.cpu_load_percent);
  const ram = toPercent(pc?.ram_used_percent ?? health?.ram_used_percent);

  const uptimeRaw = Number(pc?.uptime_seconds ?? health?.uptime_seconds);
  const uptimeSeconds = Number.isFinite(uptimeRaw) && uptimeRaw >= 0 ? Math.floor(uptimeRaw) : null;

  const rebootRaw = Number(pc?.last_reboot_at ?? health?.last_reboot_at ?? health?.boot_time);
  const lastRebootAt = Number.isFinite(rebootRaw) && rebootRaw > 0 ? Math.floor(rebootRaw) : null;

  return { cpu, ram, uptimeSeconds, lastRebootAt };
}

function rebootStatus(ops, uptime) {
  const reasons = Array.isArray(ops?.pending_reboot_reasons) ? ops.pending_reboot_reasons : [];
  if (reasons.some((r) => r === 'windows_update_reboot_required' || r === 'cbs_reboot_pending')) return { color: 'warning', text: 'Для завершения обновлений Windows нужна перезагрузка' };
  if (reasons.length && reasons.every((r) => r === 'pending_file_rename')) return { color: 'info', text: 'Ожидаются операции с файлами при перезагрузке' };
  if (ops?.pending_reboot === true || reasons.length) return { color: 'warning', text: 'Ожидается перезагрузка, причина не уточнена' };
  if (uptime >= 7 * 86400) return { color: 'info', text: 'Компьютер работает без перезагрузки не менее 7 дней' };
  return null;
}

function smartHealthColor(status) {
  const normalized = String(status || '').trim().toLowerCase();
  if (!normalized) return 'default';
  if (normalized.includes('critical') || normalized.includes('unhealthy') || normalized.includes('fail')) return 'error';
  if (normalized.includes('warning') || normalized.includes('degrad') || normalized.includes('pred')) return 'warning';
  if (['healthy', 'ok', 'good'].includes(normalized)) return 'success';
  return 'default';
}

function getStorageHealthStats(pc) {
  const rows = Array.isArray(pc?.storage) ? pc.storage.filter((disk) => disk && typeof disk === 'object') : [];
  let problemCount = 0;
  rows.forEach((disk) => {
    const color = smartHealthColor(disk?.health_status);
    if (color === 'warning' || color === 'error') {
      problemCount += 1;
    }
  });
  return { total: rows.length, problemCount };
}

function firstIpv4(value) {
  const text = String(value || '');
  const match = text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
  return match ? match[0] : '';
}

function resolvePcIp(pc) {
  const direct = String(pc?.ip_primary || '').trim();
  if (direct) return direct;
  if (Array.isArray(pc?.ip_list) && pc.ip_list.length > 0) {
    const candidate = firstIpv4(pc.ip_list[0]);
    if (candidate) return candidate;
  }
  return firstIpv4(pc?.network_link?.endpoint_ip_raw);
}

const NETWORK_DEVICE_TYPE_LABELS = {
  ethernet: 'Ethernet',
  wifi: 'Wi-Fi',
  bluetooth: 'Bluetooth',
  vpn: 'VPN / туннель',
  virtual: 'Виртуальный',
  other: 'Другое',
};

function resolveNetworkDevices(pc) {
  const rows = pc?.network?.devices;
  return Array.isArray(rows) ? rows.filter((item) => item && typeof item === 'object') : [];
}

function networkDeviceStatusMeta(device) {
  if (device?.enabled === false) return { label: 'Отключён', color: 'error' };
  const connectionStatus = String(device?.connection_status || '').trim().toLowerCase();
  if (device?.enabled === true && connectionStatus === 'up') {
    return { label: 'Включён · подключён', color: 'success' };
  }
  if (device?.enabled === true && connectionStatus === 'disconnected') {
    return { label: 'Включён · нет подключения', color: 'warning' };
  }
  if (device?.enabled === true) return { label: 'Включён', color: 'success' };
  if (connectionStatus === 'not_present') return { label: 'Не найден', color: 'default' };
  return { label: 'Состояние неизвестно', color: 'default' };
}

function networkDeviceDetails(device) {
  const values = [];
  const ipv4 = Array.isArray(device?.ipv4) ? device.ipv4.filter(Boolean) : [];
  if (ipv4.length > 0) values.push(`IP: ${ipv4.join(', ')}`);
  if (device?.mac_address) values.push(`MAC: ${device.mac_address}`);
  if (device?.link_speed) values.push(`Скорость: ${device.link_speed}`);
  return values.join(' · ');
}

function toIntOrNull(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

function formatDiskSizeFromBytes(value) {
  const sizeBytes = toIntOrNull(value);
  if (!sizeBytes) return '';
  const gib = sizeBytes / (1024 ** 3);
  if (gib >= 1024) return `${(gib / 1024).toFixed(1)} ТБ`;
  return `${Math.round(gib)} ГБ`;
}

function resolveDiskSizeLabel(disk) {
  return formatDiskSizeFromBytes(disk?.size_bytes) || formatDiskSizeFromBytes(disk?.extended_info?.Size);
}

function resolveDiskTitle(disk) {
  const title = String(disk?.display_name || disk?.model || disk?.serial_number || 'Без названия').trim();
  if (title) return title;
  return 'Без названия';
}

function formatBytesCompact(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '-';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let size = bytes;
  let idx = 0;
  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024;
    idx += 1;
  }
  if (idx === 0) return `${Math.round(size)} ${units[idx]}`;
  return `${size.toFixed(1)} ${units[idx]}`;
}

const USER_PROFILE_PARTIAL_HINT = 'Агент остановил обход по лимиту времени или количеству файлов, чтобы не нагружать диск';
const USER_PROFILE_FOLDER_PREVIEW_LIMIT = 4;
const USER_PROFILE_FOLDER_LABELS = {
  Desktop: 'Рабочий стол',
  Documents: 'Документы',
  Downloads: 'Загрузки',
  Pictures: 'Изображения',
};
const USER_PROFILE_SYSTEM_FOLDER_NAMES = new Set([
  'appdata',
  'application data',
  'cookies',
  'intelgraphicsprofiles',
  'links',
  'local settings',
  'nethood',
  'printhood',
  'recent',
  'saved games',
  'searches',
  'sendto',
  'start menu',
  'templates',
]);

function formatUserProfileFolderName(name) {
  const raw = String(name || '').trim();
  return USER_PROFILE_FOLDER_LABELS[raw] || raw || '-';
}

function getUserProfileKey(profile, idx) {
  return String(profile?.profilePath || profile?.userName || `profile-${idx}`).trim() || `profile-${idx}`;
}

function isUserProfileSystemFolder(folder) {
  const name = String(folder?.name || '').trim();
  const normalized = name.toLowerCase();
  if (!normalized) return false;
  return normalized.startsWith('.') || USER_PROFILE_SYSTEM_FOLDER_NAMES.has(normalized);
}

function getUserProfileFolders(profile, hideSystemFolders = false) {
  const folders = Array.isArray(profile?.topLevelFolders) ? profile.topLevelFolders : [];
  if (!hideSystemFolders) return folders;
  return folders.filter((folder) => !isUserProfileSystemFolder(folder));
}

function formatUserProfileFolderSummary(profile, hideSystemFolders = false) {
  const folders = getUserProfileFolders(profile, hideSystemFolders);
  if (folders.length === 0) return '';
  const visible = folders
    .slice(0, USER_PROFILE_FOLDER_PREVIEW_LIMIT)
    .map((folder) => `${formatUserProfileFolderName(folder.name)} ${formatBytesCompact(folder.sizeBytes)}`);
  const hiddenCount = Math.max(0, folders.length - USER_PROFILE_FOLDER_PREVIEW_LIMIT);
  return hiddenCount > 0 ? `${visible.join(' · ')} · + еще ${hiddenCount}` : visible.join(' · ');
}

function getUserProfileFolderShare(folder, profile) {
  const sizeBytes = Number(folder?.sizeBytes || 0);
  const totalBytes = Number(profile?.totalSizeBytes || 0);
  if (!Number.isFinite(sizeBytes) || !Number.isFinite(totalBytes) || sizeBytes <= 0 || totalBytes <= 0) return 0;
  return Math.max(1, Math.min(100, Math.round((sizeBytes / totalBytes) * 100)));
}

function outlookStatusColor(status) {
  const normalized = String(status || '').trim().toLowerCase();
  if (normalized === 'ok') return 'success';
  if (normalized === 'warning') return 'warning';
  if (normalized === 'critical') return 'error';
  return 'default';
}

function outlookStatusLabel(status) {
  const normalized = String(status || '').trim().toLowerCase();
  if (normalized === 'ok') return 'OK';
  if (normalized === 'warning') return 'Предупреждение';
  if (normalized === 'critical') return 'Критично';
  return 'Неизвестно';
}

function resolveOutlookMeta(pc) {
  const raw = pc?.outlook && typeof pc.outlook === 'object' ? pc.outlook : {};
  const active = raw?.active_store && typeof raw.active_store === 'object' ? raw.active_store : null;
  const activeStoresRaw = Array.isArray(raw?.active_stores) ? raw.active_stores : [];
  const activeStores = activeStoresRaw
    .filter((row) => row && typeof row === 'object' && String(row.path || '').trim())
    .map((row) => row);
  if (active && !activeStores.some((row) => String(row.path || '').trim().toLowerCase() === String(active.path || '').trim().toLowerCase())) {
    activeStores.unshift(active);
  }
  const candidate = raw?.active_candidate && typeof raw.active_candidate === 'object' ? raw.active_candidate : null;
  const archives = Array.isArray(raw?.archives) ? raw.archives : [];
  const activePrimary = activeStores[0] || active || null;
  const activeSizeMax = activeStores.length > 0
    ? Math.max(...activeStores.map((row) => Number(row?.size_bytes || 0)))
    : Number(activePrimary?.size_bytes ?? candidate?.size_bytes ?? 0);
  return {
    status: String(pc?.outlook_status || raw?.status || 'unknown').toLowerCase(),
    confidence: String(pc?.outlook_confidence || raw?.confidence || 'low').toLowerCase(),
    source: String(raw?.source || 'none').toLowerCase(),
    activeSizeBytes: Number(pc?.outlook_active_size_bytes || activeSizeMax || 0),
    activePath: String(pc?.outlook_active_path || activePrimary?.path || '').trim(),
    totalSizeBytes: Number(pc?.outlook_total_size_bytes || raw?.total_outlook_size_bytes || 0),
    archivesCount: Number(pc?.outlook_archives_count || archives.length || 0),
    activeStoresCount: Number(pc?.outlook_active_stores_count || activeStores.length || 0),
    activeStore: activePrimary,
    activeStores,
    activeCandidate: candidate,
    archives,
  };
}

function toFiniteNumber(value) {
  if (value == null || typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function resolveLogicalDiskUsage(disk) {
  if (!disk || typeof disk !== 'object') return null;
  const totalGb = toFiniteNumber(disk.total_gb);
  const freeGb = toFiniteNumber(disk.free_gb);
  const percentRaw = toFiniteNumber(disk.percent);
  const percent = toPercent(percentRaw);
  let usedPercent = percent;
  let usedGb = null;

  if (totalGb !== null && freeGb !== null) {
    const safeTotal = Math.max(0, totalGb);
    const safeFree = Math.max(0, Math.min(safeTotal, freeGb));
    usedGb = Math.max(0, safeTotal - safeFree);
    if (safeTotal > 0 && usedPercent === null) {
      usedPercent = toPercent((usedGb / safeTotal) * 100);
    }
  }

  return {
    mountpoint: String(disk.mountpoint || disk.device || '').trim() || '-',
    fstype: String(disk.fstype || '-'),
    totalGb,
    freeGb,
    usedGb,
    usedPercent,
  };
}

function resolveCardDriveUsage(pc) {
  const disks = Array.isArray(pc?.logical_disks) ? pc.logical_disks : [];
  if (disks.length === 0) return null;
  const cDisk = disks.find((disk) => String(disk?.mountpoint || disk?.device || '').trim().toUpperCase().startsWith('C:'));
  const selected = cDisk || disks[0];
  const usage = resolveLogicalDiskUsage(selected);
  if (!usage) return null;
  return {
    ...usage,
    isFallback: !cDisk,
  };
}

function resolveOutlookArchiveUsage(outlookMeta) {
  const usedBytes = Math.max(0, Number(outlookMeta?.activeSizeBytes || 0));
  const usedGb = usedBytes / (1024 ** 3);
  const limitGb = OUTLOOK_ARCHIVE_LIMIT_BYTES / (1024 ** 3);
  const percent = toPercent((usedBytes / OUTLOOK_ARCHIVE_LIMIT_BYTES) * 100) || 0;
  return {
    usedBytes,
    usedGb,
    limitGb,
    percent,
  };
}

function resolveOutlookFiles(outlookMeta) {
  const active = Array.isArray(outlookMeta?.activeStores) ? outlookMeta.activeStores : [];
  const archives = Array.isArray(outlookMeta?.archives) ? outlookMeta.archives : [];
  const rows = [];

  active.forEach((item) => {
    rows.push({
      kind: 'active',
      path: String(item?.path || '').trim(),
      sizeBytes: Number(item?.size_bytes || 0),
      lastModifiedAt: item?.last_modified_at || null,
      type: String(item?.type || ''),
    });
  });

  if (rows.length === 0 && outlookMeta?.activeCandidate?.path) {
    rows.push({
      kind: 'active',
      path: String(outlookMeta.activeCandidate.path || '').trim(),
      sizeBytes: Number(outlookMeta.activeCandidate.size_bytes || 0),
      lastModifiedAt: outlookMeta.activeCandidate.last_modified_at || null,
      type: String(outlookMeta.activeCandidate.type || ''),
    });
  }

  archives.forEach((item) => {
    rows.push({
      kind: 'archive',
      path: String(item?.path || '').trim(),
      sizeBytes: Number(item?.size_bytes || 0),
      lastModifiedAt: item?.last_modified_at || null,
      type: String(item?.type || ''),
    });
  });

  const unique = [];
  const seen = new Set();
  rows.forEach((row) => {
    if (!row.path) return;
    const key = `${row.kind}:${row.path.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    unique.push(row);
  });
  return unique;
}

function resolveUserProfileSizes(pc) {
  const raw = pc?.user_profile_sizes && typeof pc.user_profile_sizes === 'object' ? pc.user_profile_sizes : {};
  const profiles = Array.isArray(raw?.profiles)
    ? raw.profiles
      .filter((row) => row && typeof row === 'object')
      .map((row) => ({
        userName: String(row.user_name || '').trim(),
        profilePath: String(row.profile_path || '').trim(),
        totalSizeBytes: Number(row.total_size_bytes || 0),
        filesCount: Number(row.files_count || 0),
        dirsCount: Number(row.dirs_count || 0),
        errorsCount: Number(row.errors_count || 0),
        partial: Boolean(row.partial),
        partialReasons: Array.isArray(row.partial_reasons) ? row.partial_reasons.map((item) => String(item || '').trim()).filter(Boolean) : [],
        topLevelFolders: Array.isArray(row.top_level_folders)
          ? row.top_level_folders
            .filter((folder) => folder && typeof folder === 'object')
            .map((folder) => ({
              name: String(folder.name || '').trim(),
              path: String(folder.path || '').trim(),
              sizeBytes: Number(folder.size_bytes || 0),
              filesCount: Number(folder.files_count || 0),
              dirsCount: Number(folder.dirs_count || 0),
              errorsCount: Number(folder.errors_count || 0),
              partial: Boolean(folder.partial),
              partialReasons: Array.isArray(folder.partial_reasons) ? folder.partial_reasons.map((item) => String(item || '').trim()).filter(Boolean) : [],
            }))
          : [],
      }))
    : [];
  profiles.sort((left, right) => right.totalSizeBytes - left.totalSizeBytes);
  const totalSizeBytes = Number(raw?.total_size_bytes || profiles.reduce((sum, row) => sum + row.totalSizeBytes, 0));
  return {
    collectedAt: Number(raw?.collected_at || 0),
    durationMs: Number(raw?.duration_ms || 0),
    profilesCount: Number(raw?.profiles_count || profiles.length),
    totalSizeBytes,
    profiles,
    partial: Boolean(raw?.partial) || profiles.some((row) => row.partial),
    partialReasons: Array.isArray(raw?.partial_reasons) ? raw.partial_reasons.map((item) => String(item || '').trim()).filter(Boolean) : [],
  };
}

function normalizeMac(value) {
  return String(value || '').trim().replace(/[:-]/g, '').toUpperCase();
}

function pcChangeKey(pc) {
  const mac = String(pc?.mac_address || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (mac) return `mac:${mac}`;
  const host = String(pc?.hostname || '').trim().toLowerCase();
  return `host:${host}`;
}

// Сохраняем ссылку на запись, если она не изменилась: мемоизированные карточки не перерисовываются.
function reuseUnchangedComputers(prevList, nextList) {
  if (!Array.isArray(prevList) || prevList.length === 0) return nextList;
  const prevByKey = new Map();
  prevList.forEach((pc) => prevByKey.set(pcChangeKey(pc), pc));
  return nextList.map((pc) => {
    const prevItem = prevByKey.get(pcChangeKey(pc));
    if (!prevItem) return pc;
    if (prevItem === pc) return prevItem;
    try {
      return JSON.stringify(prevItem) === JSON.stringify(pc) ? prevItem : pc;
    } catch {
      return pc;
    }
  });
}

function collectBranchNames(summary, items) {
  const names = new Set();
  if (summary?.branches && typeof summary.branches === 'object') {
    Object.keys(summary.branches).forEach((name) => names.add(name));
  }
  (Array.isArray(items) ? items : []).forEach((pc) => {
    names.add(String(pc?.branch_name || 'Без филиала').trim() || 'Без филиала');
  });
  return Array.from(names);
}

// Метаданные карточки кэшируются по объекту записи: пока запись не заменена, карточка получает тот же объект.
const cardMetaCache = new WeakMap();
function getCardMeta(pc) {
  if (!pc || typeof pc !== 'object') return undefined;
  let meta = cardMetaCache.get(pc);
  if (!meta) {
    const outlookMeta = resolveOutlookMeta(pc);
    meta = {
      storageStats: getStorageHealthStats(pc),
      outlookMeta,
      driveUsage: resolveCardDriveUsage(pc),
      outlookUsage: resolveOutlookArchiveUsage(outlookMeta),
    };
    cardMetaCache.set(pc, meta);
  }
  return meta;
}

function evictSeenChangesMap(map) {
  const entries = Object.entries(map || {});
  if (entries.length === 0) return {};
  const cutoff = Date.now() - SEEN_CHANGES_TTL_MS;
  const fresh = entries.filter(([, ts]) => Number(ts) * 1000 >= cutoff);
  if (fresh.length <= SEEN_CHANGES_MAX_ENTRIES) {
    return Object.fromEntries(fresh);
  }
  fresh.sort((a, b) => Number(b[1]) - Number(a[1]));
  return Object.fromEntries(fresh.slice(0, SEEN_CHANGES_MAX_ENTRIES));
}

function readSeenChangesMap() {
  try {
    const raw = readLocalStorageItem(SEEN_CHANGES_STORAGE_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return {};
    return evictSeenChangesMap(data);
  } catch {
    return {};
  }
}

function formatUpdatedAgo(ts) {
  const diff = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (diff < 60) return 'только что';
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins} мин назад`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} ч назад`;
  return `${Math.floor(hours / 24)} дн назад`;
}

function summarizeChangeEvent(event) {
  const diff = event?.diff && typeof event.diff === 'object' ? event.diff : {};
  const lines = [];

  if (diff.system && typeof diff.system === 'object') {
    const before = diff.system.before || {};
    const after = diff.system.after || {};
    if ((before.cpu_model || '') !== (after.cpu_model || '')) {
      lines.push(`CPU: "${before.cpu_model || '-'}" -> "${after.cpu_model || '-'}"`);
    }
    if (Number(before.ram_gb || 0) !== Number(after.ram_gb || 0)) {
      lines.push(`RAM: ${before.ram_gb || '-'} -> ${after.ram_gb || '-'}`);
    }
    if ((before.system_serial || '') !== (after.system_serial || '')) {
      lines.push(`S/N BIOS: "${before.system_serial || '-'}" -> "${after.system_serial || '-'}"`);
    }
  }

  const summarizeSet = (name, beforeRaw, afterRaw) => {
    const before = Array.isArray(beforeRaw) ? beforeRaw : [];
    const after = Array.isArray(afterRaw) ? afterRaw : [];
    const added = after.filter((item) => !before.includes(item));
    const removed = before.filter((item) => !after.includes(item));
    if (added.length === 0 && removed.length === 0) {
      if (before.length !== after.length) {
        lines.push(`${name}: ${before.length} -> ${after.length}`);
      }
      return;
    }
    if (added.length > 0) lines.push(`${name}: добавлено ${added.length}`);
    if (removed.length > 0) lines.push(`${name}: убрано ${removed.length}`);
  };

  if (diff.monitors && typeof diff.monitors === 'object') {
    summarizeSet('Мониторы', diff.monitors.before, diff.monitors.after);
  }
  if (diff.storage && typeof diff.storage === 'object') {
    summarizeSet('Накопители', diff.storage.before, diff.storage.after);
  }

  if (lines.length === 0) {
    const types = Array.isArray(event?.change_types) ? event.change_types.join(', ') : '-';
    return [`Изменения: ${types}`];
  }
  return lines;
}

const ComputerCard = React.memo(function ComputerCard({ pc, meta, unseen, ui, onOpen }) {
  const net = pc.network_link || {};
  const storageStats = meta?.storageStats || { total: 0, problemCount: 0 };
  const outlookMeta = meta?.outlookMeta || {};
  const driveUsage = meta?.driveUsage || null;
  const outlookUsage = meta?.outlookUsage || { usedGb: 0, limitGb: 50, percent: 0 };
  return (
    <Grid item xs={12} sm={6} md={4} lg={3} xl={2}>
      <Paper
        component="button"
        type="button"
        variant="outlined"
        onClick={() => onOpen(pc)}
        sx={{
          width: '100%',
          textAlign: 'start',
          font: 'inherit',
          '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' },
          ...getOfficePanelSx(ui, {
            p: 1.1,
            height: '100%',
            cursor: 'pointer',
            boxShadow: 'none',
            '&:hover': {
              borderColor: ui.borderStrong,
              bgcolor: ui.panelBg,
              boxShadow: 'none',
            },
          }),
        }}
      >
        <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 0.7 }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700, pr: 1, lineHeight: 1.25, wordBreak: 'break-word' }}>
            {pc.hostname || 'Неизвестный ПК'}
          </Typography>
          <ComputerStatus status={pc.status} />
        </Box>

        {pc.is_unassigned && (
          <Chip size="small" color="warning" variant="outlined" label="Без привязки" sx={{ mb: 0.7 }} />
        )}

        {Array.isArray(pc.matched_fields) && pc.matched_fields.length > 0 ? (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.7 }}>
            Совпадение: {pc.matched_fields.map((field) => SEARCH_FIELD_LABELS[field] || field).join(', ')}
          </Typography>
        ) : null}

        <Typography variant="caption" sx={{ fontWeight: 600, display: 'block', wordBreak: 'break-word' }}>
          {pc.user_full_name || 'ФИО не определено'}
        </Typography>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.7, wordBreak: 'break-word' }}>
          {pc.user_login || pc.current_user || '-'}
        </Typography>

        <Stack spacing={0.35} sx={{ mb: 0.75 }}>
          <Typography variant="caption" sx={{ display: 'block', wordBreak: 'break-word' }}>IP: <b>{resolvePcIp(pc) || '-'}</b></Typography>
          <Typography variant="caption" sx={{ display: 'block', wordBreak: 'break-word' }}>MAC: <b>{pc.mac_address || '-'}</b></Typography>
          <Typography variant="caption" sx={{ display: 'block', wordBreak: 'break-word' }}>БД: <b>{pc.database_name || pc.database_id || '-'}</b></Typography>
          {pc.inventory_inv_no ? (
            <Typography variant="caption" sx={{ display: 'block' }}>Инв. №: <b>{pc.inventory_inv_no}</b></Typography>
          ) : null}
          <Typography variant="caption" sx={{ display: 'block' }}>Возраст: <b>{formatAge(pc.age_seconds)}</b></Typography>
        </Stack>

        {pc.network_link !== undefined ? (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.6, mb: 0.7 }}>
            <LanIcon fontSize="small" color="action" />
            <Typography variant="caption" color="text.secondary">
              {net.device_code ? `${net.device_code} / ${net.port_name || 'порт ?'} / ${net.socket_code || 'розетка ?'}` : 'Сетевое подключение не определено'}
            </Typography>
          </Box>
        ) : null}

        {/* Поле отсутствует в урезанной карточке списка — блок скрываем; детали придут по клику. */}
        {pc.logical_disks !== undefined ? (
          <Box sx={{ mb: 0.8 }}>
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.25 }}>
              {driveUsage
                ? `Хранилище ${driveUsage.mountpoint}: ${driveUsage.usedGb !== null ? `${driveUsage.usedGb.toFixed(1)} / ${driveUsage.totalGb?.toFixed(1) || '-'} ГБ` : `${driveUsage.usedPercent ?? 0}%`}${driveUsage.isFallback ? ' (по первому диску)' : ''}`
                : 'Хранилище C: нет данных'}
            </Typography>
            <LinearProgress
              variant="determinate"
              value={driveUsage?.usedPercent ?? 0}
              color={(driveUsage?.usedPercent ?? 0) >= 90 ? 'error' : ((driveUsage?.usedPercent ?? 0) >= 75 ? 'warning' : 'primary')}
              sx={{ height: 6, borderRadius: 4 }}
            />
          </Box>
        ) : null}

        {storageStats.total > 0 && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.6, mb: 0.7 }}>
            <StorageIcon fontSize="small" color="action" />
            <Typography variant="caption" color="text.secondary">
              SMART: дисков {storageStats.total}, проблемных {storageStats.problemCount}
            </Typography>
          </Box>
        )}

        {pc.outlook !== undefined || pc.outlook_status !== undefined ? (
          <Box sx={{ mb: 0.8 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 0.8, mb: 0.25 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.6, minWidth: 0 }}>
                <MailOutlineIcon fontSize="small" color="action" />
                <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.25 }}>
                  {`Макс. архив Outlook: ${outlookUsage.usedGb.toFixed(1)} / ${outlookUsage.limitGb.toFixed(0)} ГБ`}
                </Typography>
              </Box>
              <Chip size="small" color={outlookStatusColor(outlookMeta.status)} label={outlookStatusLabel(outlookMeta.status)} />
            </Box>
            <LinearProgress
              variant="determinate"
              value={outlookUsage.percent}
              color={outlookUsage.percent >= 100 ? 'error' : (outlookUsage.percent >= 85 ? 'warning' : 'success')}
              sx={{ height: 6, borderRadius: 4 }}
            />
          </Box>
        ) : null}

        {pc.has_hardware_changes && (
          <Chip
            size="small"
            color={unseen ? 'warning' : 'default'}
            label={`Изменения: ${pc.changes_count_30d || 0}`}
          />
        )}
      </Paper>
    </Grid>
  );
});

function ComputersWorkspace() {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const { hasPermission, user } = useAuth();
  const canViewAllComputers = hasPermission('computers.read_all');
  const canManageComputers = hasPermission('computers.manage');

  const [computers, setComputers] = useState([]);
  const [changes, setChanges] = useState({ totals: {}, daily: [] });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const [hideActionLoading, setHideActionLoading] = useState(false);
  const [selected, setSelected] = useState(null);
  const [open, setOpen] = useState(false);
  // null — инструмент ещё не загружали. После закрытия сохраняем введённые фильтры.
  const [softwareSearchOpen, setSoftwareSearchOpen] = useState(null);
  const [usbSearchOpen, setUsbSearchOpen] = useState(null);
  const [fleetHealthOpen, setFleetHealthOpen] = useState(null);

  const [searchParams] = useSearchParams();
  // Ссылка из карточки объекта ИТ: ?open=<MAC> сразу открывает карточку ПК, ?back=<путь> даёт кнопку «Назад».
  const openMacParam = String(searchParams.get('open') || '').trim();
  const backParam = String(searchParams.get('back') || '');
  const backTo = backParam.startsWith('/it/objects/') ? backParam : '';
  const pinnedKeyRef = useRef('');
  const initialQ = normalizeComputersSearchInput(searchParams.get('q') || '');
  const [q, setQ] = useState(initialQ);
  const [debouncedQuery, setDebouncedQuery] = useState(initialQ);
  const [searchFields, setSearchFields] = useState(FAST_SEARCH_PRESET_FIELDS);
  const [recentSearches, setRecentSearches] = useState(() => readRecentSearches());
  const [searchMeta, setSearchMeta] = useState({ total: 0, limit: COMPUTERS_PAGE_SIZE, offset: 0, has_more: false, next_offset: null });
  const [searchSummary, setSearchSummary] = useState(null);
  const [status, setStatus] = useState('all');
  const [outlookStatus, setOutlookStatus] = useState('all');
  const [branch, setBranch] = useState('all');
  const [changedOnly, setChangedOnly] = useState(false);
  const [hiddenOnly, setHiddenOnly] = useState(false);
  const [hideVm172, setHideVm172] = useState(() => readLocalStorageItem(HIDE_VM_172_STORAGE_KEY) !== '0');
  const [showAllComputers, setShowAllComputers] = useState(
    () => readLocalStorageItem('computers_scope_all') !== '0',
  );
  const [showDashboard, setShowDashboard] = useState(() => readLocalStorageItem('computers_show_dashboard') !== '0');
  const [showLocation, setShowLocation] = useState(() => readLocalStorageItem('computers_show_location') !== '0');
  const [hideSystemUserProfileFolders, setHideSystemUserProfileFolders] = useState(() => readLocalStorageItem(USER_PROFILE_HIDE_SYSTEM_FOLDERS_STORAGE_KEY) === '1');
  const [expandedLocations, setExpandedLocations] = useState({});
  const [expandedUserProfiles, setExpandedUserProfiles] = useState({});
  const [seenChangesByPc, setSeenChangesByPc] = useState(() => readSeenChangesMap());
  // Накопленный набор филиалов: не сужается от других фильтров и сбрасывается при смене БД.
  const [knownBranches, setKnownBranches] = useState([]);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(null);
  const [summaryRevision, bumpSummaryRevision] = React.useReducer((n) => n + 1, 0);
  const [quick, setQuick] = useState('');
  const [room, setRoom] = useState('');
  const [analytics, setAnalytics] = useState(false);
  const compactHeader = useMediaQuery(theme.breakpoints.down('md'));
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [staleError, setStaleError] = useState(false);
  const workspacePrefs = useMemo(() => readWorkspacePrefs(user?.id), [user?.id]);
  const [viewMode, setViewMode] = useState(workspacePrefs.view === 'tiles' ? 'tiles' : 'table');
  const [columns, setColumns] = useState(() => {
    const saved = Array.isArray(workspacePrefs.columns) ? workspacePrefs.columns : [];
    return saved.length > 0 ? saved : DEFAULT_FLEET_COLUMNS;
  });
  const [activeSection, setActiveSection] = useState('overview');
  const [viewSettingsAnchor, setViewSettingsAnchor] = useState(null);
  const diagnosticsRef = useRef(null);
  const [toolsAnchor, setToolsAnchor] = useState(null);
  const activeSectionRef = useRef('overview');
  const detailCacheRef = useRef(new Map());
  const overviewCacheRef = useRef(new Map());

  const requestIdRef = useRef(0);
  const abortControllerRef = useRef(null);
  const inFlightRef = useRef(false);
  const pollTimerRef = useRef(null);
  const loadedCountRef = useRef(0);
  const retryDelaySecRef = useRef(AUTO_REFRESH_BASE_SEC);
  const hasInitializedRef = useRef(false);
  const qRef = useRef(q);
  const debouncedQueryRef = useRef(debouncedQuery);
  const detailRequestIdRef = useRef(0);
  const detailAbortRef = useRef(null);
  const loadMorePendingRef = useRef(false);
  const handleLoadMoreRef = useRef(null);
  const headRef = useRef(null);
  // Актуальный список (синхронно с commitComputers), чтобы фоновое обновление не теряло хвост.
  const computersRef = useRef([]);
  // Ключ фильтров, для которого загружен список: хвост сохраняем только при том же запросе.
  const loadedScopeKeyRef = useRef('');
  const lastLoadOkAtRef = useRef(0);

  const scope = canViewAllComputers && showAllComputers ? 'all' : 'selected';
  const searchDebouncePending = normalizeComputersSearchInput(q) !== normalizeComputersSearchInput(debouncedQuery);
  const isFastSearchPreset = searchFields.length === FAST_SEARCH_PRESET_FIELDS.length
    && FAST_SEARCH_PRESET_FIELDS.every((key) => searchFields.includes(key));

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);


  const fleetSummaryFilters = useMemo(() => {
    const versionQuery = debouncedQuery && isVersionQuery(debouncedQuery);
    const params = {
      scope,
      branch: branch !== 'all' ? branch : undefined,
      status: status !== 'all' ? status : undefined,
      outlookStatus: outlookStatus !== 'all' ? outlookStatus : undefined,
      q: debouncedQuery && !versionQuery ? debouncedQuery : undefined,
      searchFields,
      changedOnly,
      hiddenOnly,
      hideVm172,
      view: 'workspace',
    };
    if (room) params.room = room;
    if (versionQuery) params.version_q = debouncedQuery;
    return params;
  }, [branch, changedOnly, debouncedQuery, hiddenOnly, hideVm172, outlookStatus, room, scope, searchFields, status]);

  const canReadScan = hasPermission('scan.read');
  const {
    summary: fleetSummary,
    catalog: updateCatalog,
    loading: fleetSummaryLoading,
    error: fleetSummaryError,
  } = useFleetSummary({
    filters: fleetSummaryFilters,
    scope,
    canReadScan,
    analytics,
    revision: summaryRevision,
    // Дорогие агрегаты парка — только когда сводка видна (аудит-фикс main).
    enabled: showDashboard,
  });
  const catalog = UPDATE_QUICK_KEYS.includes(quick) ? updateCatalog : null;
  const searchFilterParams = useMemo(() => ({
    ...fleetSummaryFilters,
    quick: quick || undefined,
    desktop_target: catalog?.desktop?.version,
    agent_target: catalog?.agent?.version,
    desktop_published: catalog?.desktop?.published_at,
  }), [fleetSummaryFilters, quick, catalog]);

  useEffect(() => {
    qRef.current = q;
  }, [q]);

  useEffect(() => {
    debouncedQueryRef.current = debouncedQuery;
  }, [debouncedQuery]);

  // Changes cover the accessible fleet, independent of the current list filters.
  useEffect(() => {
    if (loading) return undefined;
    const controller = new AbortController();
    equipmentAPI.getAgentComputerChanges(50, { signal: controller.signal })
      .then((changeData) => {
        if (!controller.signal.aborted && changeData && typeof changeData === 'object') {
          setChanges(changeData);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isRequestAbortedError(err)) {
          console.error('Computers changes load failed', err);
        }
      });
    return () => controller.abort();
  }, [loading, scope, summaryRevision]);

  useEffect(() => {
    const normalized = normalizeComputersSearchInput(q);
    if (normalized === normalizeComputersSearchInput(debouncedQueryRef.current)) return undefined;
    if (normalized.length === 1) return undefined;
    const timer = setTimeout(() => {
      setDebouncedQuery(normalized);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    const normalized = normalizeComputersSearchInput(debouncedQuery);
    if (!normalized) return;
    setRecentSearches((prev) => {
      const next = [normalized, ...prev.filter((item) => item !== normalized)].slice(0, RECENT_SEARCHES_MAX);
      persistRecentSearches(next);
      return next;
    });
  }, [debouncedQuery]);

  const handleRecentSearchClick = useCallback((queryText) => {
    setQ(queryText);
    setDebouncedQuery(queryText);
  }, []);

  const handleRecentSearchRemove = useCallback((queryText) => {
    setRecentSearches((prev) => {
      const next = prev.filter((item) => item !== queryText);
      persistRecentSearches(next);
      return next;
    });
  }, []);

  const getBackgroundRefreshLimit = useCallback(() => {
    const loadedCount = Number(loadedCountRef.current || 0);
    return Math.min(BACKGROUND_REFRESH_MAX_ITEMS, loadedCount || COMPUTERS_PAGE_SIZE);
  }, []);

  const commitComputers = useCallback((next) => {
    computersRef.current = next;
    loadedCountRef.current = next.length;
    setComputers(next);
  }, []);

  const dropComputerFromList = useCallback((pc) => {
    if (!pc) return;
    const key = pcChangeKey(pc);
    commitComputers(computersRef.current.filter((item) => pcChangeKey(item) !== key));
  }, [commitComputers]);

  const load = useCallback(async ({
    withLoader = false,
    append = false,
    offset = 0,
    limit = COMPUTERS_PAGE_SIZE,
    silent = false,
  } = {}) => {
    const scopeKey = JSON.stringify({ ...searchFilterParams, sortBy: 'hostname', sortDir: 'asc' });
    if (append && loadedScopeKeyRef.current !== scopeKey) return false;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;
    inFlightRef.current = true;
    const showFullLoader = Boolean(withLoader) && !hasInitializedRef.current;
    const showRefreshOverlay = !append && !showFullLoader && (!silent || Boolean(withLoader));
    try {
      if (showFullLoader) setLoading(true);
      if (showRefreshOverlay) setRefreshing(true);
      // A replacement load invalidates any older append request and its spinner.
      setLoadingMore(append);
      const requestOptions = {
        ...searchFilterParams,
        sortBy: 'hostname',
        sortDir: 'asc',
        limit,
        offset,
        includeSummary: false,
      };
      const key = JSON.stringify(requestOptions);
      const pcPayload = await equipmentAPI.searchAgentComputers({
        ...requestOptions,
        etag: !append && headRef.current?.key === key ? headRef.current.etag : undefined,
        requestId: `cmp-${requestId}`,
        signal: controller.signal,
      });
      if (controller.signal.aborted || requestId !== requestIdRef.current) return false;
      if (pcPayload?.notModified) {
        lastLoadOkAtRef.current = Date.now();
        setLastUpdatedAt(lastLoadOkAtRef.current);
        retryDelaySecRef.current = AUTO_REFRESH_BASE_SEC;
        setLoadError(false);
        setStaleError(false);
        return true;
      }
      headRef.current = !append && pcPayload?.etag ? { key, etag: pcPayload.etag } : null;
      const items = Array.isArray(pcPayload?.items) ? pcPayload.items : (Array.isArray(pcPayload) ? pcPayload : []);
      const prevList = computersRef.current;
      const total = Number(pcPayload?.total ?? items.length) || 0;
      // Фоновое/ручное обновление запрашивает только голову списка. Если пользователь уже подгрузил
      // больше строк того же запроса, заменяем голову и сохраняем загруженный хвост: список не обрезается.
      const keepTail = !append && Number(offset) === 0 && Boolean(pcPayload?.has_more)
        && loadedScopeKeyRef.current === scopeKey && prevList.length > limit;
      let nextList;
      if (append) {
        nextList = [...prevList, ...items];
      } else if (keepTail) {
        const headKeys = new Set(items.map((pc) => pcChangeKey(pc)));
        const tail = prevList.slice(limit).filter((pc) => !headKeys.has(pcChangeKey(pc)));
        nextList = [...reuseUnchangedComputers(prevList, items), ...tail];
      } else {
        nextList = reuseUnchangedComputers(prevList, items);
      }
      if (!append) {
        loadedScopeKeyRef.current = scopeKey;
      }
      commitComputers(nextList);
      if (pcPayload && typeof pcPayload.summary === 'object' && pcPayload.summary !== null) {
        setSearchSummary(pcPayload.summary);
      }
      const seenBranches = collectBranchNames(pcPayload?.summary, items);
      if (seenBranches.length > 0) {
        setKnownBranches((prev) => {
          const extra = seenBranches.filter((name) => !prev.includes(name));
          return extra.length > 0 ? [...prev, ...extra] : prev;
        });
      }
      const okAt = Date.now();
      setLastUpdatedAt(okAt);
      lastLoadOkAtRef.current = okAt;
      const loadedTotal = nextList.length;
      if (keepTail) {
        // Список — непрерывный префикс выдачи сервера, поэтому следующая страница начинается с loadedTotal.
        setSearchMeta({
          total,
          limit: Number(pcPayload?.limit ?? limit) || limit,
          offset: 0,
          has_more: loadedTotal < total,
          next_offset: loadedTotal < total ? loadedTotal : null,
        });
      } else {
        setSearchMeta({
          total,
          limit: Number(pcPayload?.limit ?? limit) || limit,
          offset: Number(pcPayload?.offset ?? offset) || 0,
          has_more: Boolean(pcPayload?.has_more),
          next_offset: pcPayload?.next_offset ?? null,
        });
      }
      retryDelaySecRef.current = AUTO_REFRESH_BASE_SEC;
      setLoadError(false);
      setStaleError(false);
      return true;
    } catch (err) {
      if (controller.signal.aborted || isRequestAbortedError(err) || requestId !== requestIdRef.current) {
        return false;
      }
      console.error('Computers load failed', err);
      if (loadedScopeKeyRef.current !== scopeKey) {
        // Old rows may remain visible with a warning, but their cursor belongs to another filter.
        // Returning to it must also reload its cursor rather than accepting a 304.
        headRef.current = null;
        setSearchMeta((prev) => ({ ...prev, has_more: false, next_offset: null }));
      }
      if (computersRef.current.length > 0) {
        setStaleError(true);
      } else {
        setLoadError(true);
      }
      retryDelaySecRef.current = Math.min(retryDelaySecRef.current + AUTO_REFRESH_STEP_SEC, AUTO_REFRESH_MAX_SEC);
      return false;
    } finally {
      if (!controller.signal.aborted && requestId === requestIdRef.current) {
        if (showFullLoader) setLoading(false);
        if (showRefreshOverlay) setRefreshing(false);
        if (append) setLoadingMore(false);
        inFlightRef.current = false;
        if (loadMorePendingRef.current) {
          loadMorePendingRef.current = false;
          setTimeout(() => {
            if (!controller.signal.aborted) void handleLoadMoreRef.current?.();
          }, 0);
        }
      }
    }
  }, [commitComputers, searchFilterParams]);

  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  const searchParamsKey = JSON.stringify(searchFilterParams);

  const manualRefreshRef = useRef(null);
  const handleManualRefresh = useCallback(() => manualRefreshRef.current?.(), []);

  const handleLoadMore = useCallback(async () => {
    if (loadingMore || !searchMeta.has_more) return;
    if (inFlightRef.current) {
      loadMorePendingRef.current = true;
      return;
    }
    const nextOffset = Number(searchMeta.next_offset ?? computers.length);
    if (!Number.isFinite(nextOffset) || nextOffset < 0) return;
    await load({ withLoader: false, append: true, offset: nextOffset, limit: COMPUTERS_PAGE_SIZE });
  }, [computers.length, load, loadingMore, searchMeta.has_more, searchMeta.next_offset]);

  useEffect(() => {
    handleLoadMoreRef.current = handleLoadMore;
  }, [handleLoadMore]);

  const detailRefreshRef = useRef(null);
  const cancelReportRequests = useCallback(() => {
    detailRequestIdRef.current += 1;
    detailAbortRef.current?.abort();
    detailRefreshRef.current?.abort();
  }, []);
  useEffect(() => cancelReportRequests, [cancelReportRequests]);

  const closeDetail = useCallback(() => {
    const mac = String(selectedRef.current?.mac_address || '').trim();
    if (mac) {
      const key = detailCacheKeyRef.current?.(mac);
      const entry = key ? detailCacheRef.current.get(key) : null;
      const overviewPayload = entry?.get('overview');
      if (key && overviewPayload) {
        overviewCacheRef.current.set(key, { payload: overviewPayload, at: Date.now() });
        if (overviewCacheRef.current.size > 8) {
          overviewCacheRef.current.delete(overviewCacheRef.current.keys().next().value);
        }
      }
      if (key) detailCacheRef.current.delete(key);
    }
    setOpen(false);
    setSelected(null);
    setDetailError(false);
    setActiveSection('overview');
    pinnedKeyRef.current = '';
    cancelReportRequests();
  }, [cancelReportRequests]);

  const detailCacheKey = useCallback((mac) => `${scope}:${normalizeMac(mac)}`, [scope]);
  const clearReport = useCallback((mac) => {
    const key = detailCacheKey(mac);
    detailCacheRef.current.delete(key);
    overviewCacheRef.current.delete(key);
  }, [detailCacheKey]);
  const handleUnavailableReport = useCallback((mac, error) => {
    if (![401, 403, 404].includes(error?.response?.status)) return false;
    // Параллельный ответ опроса или обзора не должен восстановить закрытый отчёт.
    cancelReportRequests();
    clearReport(mac);
    setDetailLoading(false);
    setSelected(old => (old && normalizeMac(old.mac_address) === normalizeMac(mac)
      ? { mac_address: old.mac_address } : old));
    setDetailError(true);
    return true;
  }, [cancelReportRequests, clearReport]);
  const selectedRef = useRef(null);
  const detailCacheKeyRef = useRef(detailCacheKey);
  useEffect(() => {
    detailCacheKeyRef.current = detailCacheKey;
  }, [detailCacheKey]);

  const cacheSectionPayload = useCallback((mac, section, payload) => {
    const key = detailCacheKey(mac);
    let entry = detailCacheRef.current.get(key);
    if (!entry) {
      entry = new Map();
      detailCacheRef.current.set(key, entry);
    }
    entry.set(section, payload);
    // Полный legacy-ответ покрывает все разделы — лишние запросы не нужны.
    if (payload && typeof payload === 'object'
      && 'software_inventory' in payload && 'security' in payload && 'user_profile_sizes' in payload) {
      for (const name of ['overview', 'system', 'software', 'files', 'security', 'agent']) {
        if (!entry.has(name)) entry.set(name, payload);
      }
    }
  }, [detailCacheKey]);

  const fetchSection = useCallback(async (macAddress, section, { background = false } = {}) => {
    const requestId = detailRequestIdRef.current + 1;
    detailRequestIdRef.current = requestId;
    if (detailAbortRef.current) {
      detailAbortRef.current.abort();
    }
    const controller = new AbortController();
    detailAbortRef.current = controller;
    if (!background) setDetailLoading(true);
    try {
      const payload = await equipmentAPI.getAgentComputer(macAddress, { scope, section, signal: controller.signal });
      if (detailRequestIdRef.current !== requestId || controller.signal.aborted) return;
      if (payload && typeof payload === 'object' && normalizeMac(payload.mac_address) && normalizeMac(payload.mac_address) === normalizeMac(macAddress)) {
        cacheSectionPayload(macAddress, section, payload);
        setSelected((old) => (normalizeMac(old?.mac_address) === normalizeMac(macAddress) ? { ...old, ...payload } : old));
      } else if (!background) {
        setDetailError(true);
      }
    } catch (err) {
      if (controller.signal.aborted || isRequestAbortedError(err) || detailRequestIdRef.current !== requestId) return;
      if (!handleUnavailableReport(macAddress, err) && !background) setDetailError(true);
    } finally {
      if (detailRequestIdRef.current === requestId && !background) {
        setDetailLoading(false);
      }
    }
  }, [cacheSectionPayload, handleUnavailableReport, scope]);

  const openComputerDetail = useCallback(async (pc, section = 'overview') => {
    if (!pc) return;
    setActiveSection(section);
    setDetailError(false);
    const macAddress = String(pc.mac_address || '').trim();
    // Мгновенно показываем идентичность из строки списка, пока грузится раздел.
    setSelected((old) => (old?.mac_address === pc.mac_address ? { ...old, ...pc } : pc));
    setOpen(true);
    if (!macAddress) {
      setDetailError(true);
      return;
    }
    const key = detailCacheKey(macAddress);
    const cached = detailCacheRef.current.get(key)?.get(section);
    if (cached) {
      setSelected((old) => (old?.mac_address === pc.mac_address ? { ...old, ...cached } : old));
      setDetailLoading(false);
      return;
    }
    if (section === 'overview') {
      const instant = overviewCacheRef.current.get(key);
      if (instant && Date.now() - instant.at <= 30_000) {
        setSelected((old) => (old?.mac_address === pc.mac_address ? { ...old, ...instant.payload } : old));
        setDetailLoading(false);
        await fetchSection(macAddress, section, { background: true });
        return;
      }
    }
    await fetchSection(macAddress, section);
  }, [detailCacheKey, fetchSection]);

  const handleTabChange = useCallback((section) => {
    setActiveSection(section);
    setDetailError(false);
    detailRequestIdRef.current += 1;
    detailAbortRef.current?.abort();
    const macAddress = String(selected?.mac_address || '').trim();
    if (!macAddress) return;
    const cached = detailCacheRef.current.get(detailCacheKey(macAddress))?.get(section);
    if (cached) {
      // Кэшированный раздел заполняет пробелы, но не затирает более свежие поля selected.
      setSelected((old) => (old?.mac_address === macAddress ? { ...cached, ...old } : old));
      setDetailLoading(false);
      return;
    }
    void fetchSection(macAddress, section);
  }, [detailCacheKey, fetchSection, selected?.mac_address]);

  useLayoutEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  useEffect(() => {
    activeSectionRef.current = activeSection;
  }, [activeSection]);

  const profilesPending = selected?.agent_runtime?.profile_refresh_pending === true;
  const [profileRefreshExpired, setProfileRefreshExpired] = useState(false);
  const [requested, setRequested] = useState(null);
  const [refreshExpired, setRefreshExpired] = useState(false);
  const profileDeadlineRef = useRef(null);
  const waitId = open && requested?.mac === selected?.mac_address && requested?.scope === scope
    && requested?.id && requested.id !== selected?.last_inventory_refresh_id ? requested.id : '';
  const refreshComplete = Boolean(open && requested?.id && requested.mac === selected?.mac_address
    && requested.scope === scope && requested.id === selected?.last_inventory_refresh_id);
  useEffect(() => {
    if (!refreshComplete) return;
    const mac = String(selectedRef.current?.mac_address || '').trim();
    if (mac) clearReport(mac);
  }, [clearReport, refreshComplete]);

  const acceptRefresh = useCallback((request) => {
    setRefreshExpired(false);
    if (!request) {
      setRequested(null);
      return;
    }
    const start = Number(request.requested_at);
    const seconds = Number(request.expires_at) - start;
    const duration = Number.isFinite(seconds) ? Math.max(0, Math.min(600, seconds)) : 600;
    const now = Date.now();
    const elapsed = now / 1000 - start;
    const remaining = Number.isFinite(start) && start > 0 && elapsed >= 0 && elapsed <= duration
      ? duration - elapsed : duration;
    setRequested({ ...request, deadline: now + remaining * 1000 });
  }, []);
  useEffect(() => {
    setRequested((previous) => (open && previous?.mac === selected?.mac_address && previous?.scope === scope ? previous : null));
    setRefreshExpired(false);
  }, [open, selected?.mac_address, scope]);
  useEffect(() => {
    const mac = selected?.mac_address;
    const key = `${scope}:${mac || ''}`;
    if (!open || !mac || !profilesPending) {
      profileDeadlineRef.current = null;
      setProfileRefreshExpired(false);
    } else if (profileDeadlineRef.current?.key !== key) {
      profileDeadlineRef.current = { key, at: Date.now() + 180_000 };
      setProfileRefreshExpired(false);
    }
    const activeProfile = profilesPending && !profileRefreshExpired;
    if (!open || detailLoading || detailError || (!activeProfile && !waitId) || !mac) return undefined;
    const controller = new AbortController();
    detailRefreshRef.current = controller;
    let timer;
    const profileDeadline = activeProfile ? window.setTimeout(
      () => setProfileRefreshExpired(true),
      Math.max(0, profileDeadlineRef.current.at - Date.now()),
    ) : undefined;
    const manualDeadline = waitId ? window.setTimeout(() => {
      setRequested(null);
      setRefreshExpired(true);
    }, Math.max(0, requested.deadline - Date.now())) : undefined;
    let delay = waitId ? 2_000 : 10_000;
    const refresh = async () => {
      if (waitId && document.visibilityState === 'hidden') {
        timer = window.setTimeout(refresh, 2_000);
        return;
      }
      try {
        const result = await equipmentAPI.getAgentComputer(mac, { scope, refreshProgress: Boolean(waitId), section: activeSectionRef.current, signal: controller.signal });
        if (controller.signal.aborted) return;
        if (result && typeof result === 'object' && result.mac_address === mac) {
          // После обновления отчёта старые разделы инвалидируются,
          // в кэше остаётся только свежий ответ активного раздела.
          const hostKey = detailCacheKeyRef.current?.(mac);
          if (hostKey) {
            const entry = new Map();
            entry.set(activeSectionRef.current, result);
            detailCacheRef.current.set(hostKey, entry);
          }
          setSelected((old) => (old?.mac_address === mac && !controller.signal.aborted ? { ...old, ...result } : old));
        }
      } catch (error) {
        if (controller.signal.aborted || handleUnavailableReport(mac, error)) return;
      }
      delay = Math.min(delay * 2, 10_000);
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, delay);
    };
    timer = window.setTimeout(refresh, delay);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(profileDeadline);
      window.clearTimeout(manualDeadline);
      controller.abort();
      detailRefreshRef.current = null;
    };
  }, [open, detailLoading, detailError, handleUnavailableReport, profilesPending, profileRefreshExpired, selected?.mac_address, scope, waitId, requested?.deadline, activeSection]);

  const finishComputerAction = useCallback((pc) => {
    clearReport(pc.mac_address);
    // Пока сервер обрабатывал действие, пользователь мог перейти к другому ПК или фильтру.
    if (detailCacheKeyRef.current !== detailCacheKey) return;
    if (normalizeMac(selectedRef.current?.mac_address) === normalizeMac(pc.mac_address)) closeDetail();
    if (loadRef.current === load) dropComputerFromList(pc);
    return handleManualRefresh();
  }, [clearReport, closeDetail, detailCacheKey, dropComputerFromList, handleManualRefresh, load]);

  const handleHideSelected = useCallback(async () => {
    const macAddress = String(selected?.mac_address || '').trim();
    if (!macAddress || hideActionLoading) return;
    setHideActionLoading(true);
    try {
      await equipmentAPI.hideComputer(macAddress);
      await finishComputerAction(selected);
    } catch (err) {
      console.error('Computer hide failed', err);
    } finally {
      setHideActionLoading(false);
    }
  }, [finishComputerAction, hideActionLoading, selected]);

  const handleUnhideSelected = useCallback(async () => {
    const macAddress = String(selected?.mac_address || '').trim();
    if (!macAddress || hideActionLoading) return;
    setHideActionLoading(true);
    try {
      await equipmentAPI.unhideComputer(macAddress);
      await finishComputerAction(selected);
    } catch (err) {
      console.error('Computer unhide failed', err);
    } finally {
      setHideActionLoading(false);
    }
  }, [finishComputerAction, hideActionLoading, selected]);

  const handleDeleteSelected = useCallback(async () => {
    const macAddress = String(selected?.mac_address || '').trim();
    if (!macAddress || hideActionLoading) return;
    const hostname = String(selected?.hostname || '').trim() || macAddress;
    const confirmed = window.confirm(
      `Удалить хост «${hostname}» из инвентаря?\n\n` +
      'Запись и история изменений будут удалены безвозвратно. ' +
      'Если агент продолжает слать отчёты, хост появится снова — тогда используйте «В архив».'
    );
    if (!confirmed) return;
    setHideActionLoading(true);
    try {
      await equipmentAPI.deleteComputer(macAddress);
      await finishComputerAction(selected);
    } catch (err) {
      console.error('Computer delete failed', err);
    } finally {
      setHideActionLoading(false);
    }
  }, [finishComputerAction, hideActionLoading, selected]);

  const toggleSearchField = useCallback((fieldKey) => {
    setSearchFields((prev) => {
      const current = Array.isArray(prev) ? prev : DEFAULT_COMPUTER_SEARCH_FIELDS;
      if (current.includes(fieldKey)) {
        const next = current.filter((item) => item !== fieldKey);
        return next.length > 0 ? next : current;
      }
      return [...current, fieldKey];
    });
  }, []);

  useEffect(() => {
    let isActive = true;
    // A settled request from a previous filter or page must never rearm its poll.
    const scheduleNextPoll = (delaySec) => {
      if (!isActive) return;
      clearPollTimer();
      if (document.visibilityState !== 'visible') return;
      pollTimerRef.current = setTimeout(() => {
        if (!isActive || document.visibilityState !== 'visible') return;
        const queryPending = normalizeComputersSearchInput(qRef.current) !== normalizeComputersSearchInput(debouncedQueryRef.current);
        if (queryPending || inFlightRef.current) {
          scheduleNextPoll(Math.min(5, retryDelaySecRef.current));
          return;
        }
        void refresh();
      }, Math.max(1, delaySec) * 1000);
    };
    const refresh = async (manual = false) => {
      clearPollTimer();
      bumpSummaryRevision();
      await loadRef.current({
        withLoader: manual,
        silent: !manual,
        append: false,
        offset: 0,
        limit: getBackgroundRefreshLimit(),
      });
      scheduleNextPoll(retryDelaySecRef.current);
    };
    const init = async () => {
      loadedCountRef.current = 0;
      await loadRef.current({
        withLoader: !hasInitializedRef.current,
        silent: false,
        append: false,
        offset: 0,
        limit: COMPUTERS_PAGE_SIZE,
      });
      if (!isActive) return;
      hasInitializedRef.current = true;
      scheduleNextPoll(AUTO_REFRESH_BASE_SEC);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        clearPollTimer();
        return;
      }
      if (normalizeComputersSearchInput(qRef.current) !== normalizeComputersSearchInput(debouncedQueryRef.current)) {
        scheduleNextPoll(retryDelaySecRef.current);
        return;
      }
      // Не дублируем запрос: если загрузка уже идёт (её завершение перепланирует опрос),
      // либо данные свежее VISIBILITY_REFRESH_MIN_GAP_SEC — возвращаемся к обычному графику.
      const sinceLastOkSec = (Date.now() - lastLoadOkAtRef.current) / 1000;
      if (inFlightRef.current || sinceLastOkSec < VISIBILITY_REFRESH_MIN_GAP_SEC) {
        scheduleNextPoll(Math.max(1, retryDelaySecRef.current - Math.max(0, sinceLastOkSec)));
        return;
      }
      void refresh();
    };
    manualRefreshRef.current = () => refresh(true);
    void init();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      isActive = false;
      manualRefreshRef.current = null;
      loadMorePendingRef.current = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      clearPollTimer();
      abortControllerRef.current?.abort();
    };
  }, [searchParamsKey, clearPollTimer, getBackgroundRefreshLimit]);

  useEffect(() => {
    writeLocalStorageItem('computers_show_dashboard', showDashboard ? '1' : '0');
  }, [showDashboard]);

  useEffect(() => {
    writeLocalStorageItem('computers_show_location', showLocation ? '1' : '0');
  }, [showLocation]);

  useEffect(() => {
    writeLocalStorageItem(HIDE_VM_172_STORAGE_KEY, hideVm172 ? '1' : '0');
  }, [hideVm172]);

  useEffect(() => {
    writeLocalStorageItem(USER_PROFILE_HIDE_SYSTEM_FOLDERS_STORAGE_KEY, hideSystemUserProfileFolders ? '1' : '0');
  }, [hideSystemUserProfileFolders]);

  useEffect(() => {
    if (canViewAllComputers) return;
    setShowAllComputers(false);
  }, [canViewAllComputers]);

  useEffect(() => {
    if (!canViewAllComputers) return;
    writeLocalStorageItem('computers_scope_all', showAllComputers ? '1' : '0');
  }, [canViewAllComputers, showAllComputers]);

  const prevScopeRef = useRef(scope);
  useLayoutEffect(() => {
    if (prevScopeRef.current === scope) return;
    prevScopeRef.current = scope;
    headRef.current = null;
    // Смена области немедленно стирает чужие данные, не дожидаясь новых ответов.
    if (abortControllerRef.current) abortControllerRef.current.abort();
    cancelReportRequests();
    detailCacheRef.current.clear();
    overviewCacheRef.current.clear();
    commitComputers([]);
    setSelected(null);
    setOpen(false);
    setChanges({ totals: {}, daily: [] });
    setKnownBranches([]);
    loadedCountRef.current = 0;
    loadedScopeKeyRef.current = '';
  }, [scope, commitComputers, cancelReportRequests]);

  useEffect(() => {
    if (!selected) return;
    const currentKey = pcChangeKey(selected);
    const listItem = computers.find((pc) => pcChangeKey(pc) === currentKey);
    if (!listItem) {
      // ПК, открытый по ссылке из объекта, может не попасть в отфильтрованный список — не закрывать его.
      if (pinnedKeyRef.current === currentKey) return;
      clearReport(selected.mac_address);
      closeDetail();
      return;
    }
    // Пока drawer открыт, selected заполняется detail-endpoint — не затирать лёгкой карточкой из списка.
    if (open) return;
    if (listItem !== selected) {
      setSelected(listItem);
    }
  }, [clearReport, closeDetail, computers, open, selected]);

  useEffect(() => {
    if (!open) {
      setExpandedUserProfiles({});
    }
  }, [open]);

  useEffect(() => {
    persistWorkspacePrefs(user?.id, { view: viewMode, columns, grouping: showLocation });
  }, [user?.id, viewMode, columns, showLocation]);

  const handleColumnsChange = useCallback((key, enabled) => {
    setColumns((prev) => {
      const current = Array.isArray(prev) ? prev : DEFAULT_FLEET_COLUMNS;
      if (enabled) {
        return current.includes(key) ? current : [...current, key];
      }
      return current.filter((item) => item !== key);
    });
  }, []);

  useEffect(() => {
    writeLocalStorageItem(SEEN_CHANGES_STORAGE_KEY, JSON.stringify(seenChangesByPc));
  }, [seenChangesByPc]);

  const hasUnseenChanges = useCallback((pc) => {
    const lastTs = Number(pc?.last_change_at || 0);
    if (!lastTs) return false;
    const seenTs = Number(seenChangesByPc?.[pcChangeKey(pc)] || 0);
    return lastTs > seenTs;
  }, [seenChangesByPc]);

  const markPcChangesSeen = useCallback((pc) => {
    const ts = Number(pc?.last_change_at || 0);
    if (!ts) return;
    const key = pcChangeKey(pc);
    setSeenChangesByPc((prev) => {
      const current = Number(prev?.[key] || 0);
      if (current >= ts) return prev;
      return evictSeenChangesMap({ ...(prev || {}), [key]: ts });
    });
  }, []);

  const markShownChangesSeen = useCallback((items) => {
    setSeenChangesByPc((prev) => {
      const next = { ...(prev || {}) };
      items.forEach((pc) => {
        const ts = Number(pc?.last_change_at || 0);
        if (!pc?.has_hardware_changes || !ts) return;
        next[pcChangeKey(pc)] = Math.max(Number(next[pcChangeKey(pc)] || 0), ts);
      });
      return evictSeenChangesMap(next);
    });
  }, []);

  const handleOpenComputer = useCallback((pc) => {
    markPcChangesSeen(pc);
    setExpandedUserProfiles({});
    void openComputerDetail(pc);
  }, [markPcChangesSeen, openComputerDetail]);

  const handleOpenSection = useCallback((pc, section) => {
    markPcChangesSeen(pc);
    void openComputerDetail(pc, section);
  }, [markPcChangesSeen, openComputerDetail]);

  const deepLinkOpenedRef = useRef('');
  useEffect(() => {
    if (!openMacParam) {
      deepLinkOpenedRef.current = '';
      return undefined;
    }
    if (deepLinkOpenedRef.current === openMacParam) return undefined;
    let active = true;
    // StrictMode replays mount effects and cancels the first detail request.
    Promise.resolve().then(() => {
      if (!active) return;
      deepLinkOpenedRef.current = openMacParam;
      pinnedKeyRef.current = pcChangeKey({ mac_address: openMacParam });
      void openComputerDetail({ mac_address: openMacParam, hostname: searchParams.get('q') || '' });
    });
    return () => { active = false; };
  }, [openMacParam, openComputerDetail, searchParams]);

  const branches = useMemo(() => {
    const uniq = new Set(knownBranches);
    if (branch !== 'all') {
      uniq.add(branch);
    }
    return Array.from(uniq).sort((a, b) => a.localeCompare(b, 'ru'));
  }, [branch, knownBranches]);

  const pendingQueryLength = normalizeComputersSearchInput(q).length;
  const searchHelperText = searchDebouncePending && pendingQueryLength === 1
    ? 'Минимум 2 символа — или Enter'
    : (searchDebouncePending || refreshing ? 'Обновляем список…' : undefined);

  const filtered = computers;

  const grouped = useMemo(() => {
    const branchBuckets = {};
    filtered.forEach((pc) => {
      const branchName = String(pc.branch_name || 'Без филиала').trim() || 'Без филиала';
      const locationName = showLocation
        ? (String(pc.location_name || pc.network_link?.site_name || 'Без местоположения').trim() || 'Без местоположения')
        : 'Все компьютеры';

      if (!branchBuckets[branchName]) {
        branchBuckets[branchName] = { branchName, locations: {} };
      }
      if (!branchBuckets[branchName].locations[locationName]) {
        branchBuckets[branchName].locations[locationName] = { locationName, items: [] };
      }
      branchBuckets[branchName].locations[locationName].items.push(pc);
    });

    return Object.values(branchBuckets)
      .sort((a, b) => a.branchName.localeCompare(b.branchName, 'ru'))
      .map((branchGroup) => ({
        ...branchGroup,
        locations: Object.values(branchGroup.locations).sort((a, b) => a.locationName.localeCompare(b.locationName, 'ru')),
      }));
  }, [filtered, showLocation]);

  const statusRows = useMemo(() => {
    const summaryStatuses = searchSummary?.statuses && typeof searchSummary.statuses === 'object' ? searchSummary.statuses : null;
    const map = summaryStatuses ? { ...summaryStatuses } : { online: 0, stale: 0, offline: 0, unknown: 0 };
    if (!summaryStatuses) {
      filtered.forEach((pc) => {
        const key = String(pc.status || 'unknown').toLowerCase();
        map[key] = (map[key] || 0) + 1;
      });
    }
    return [
      { label: 'В сети', value: map.online || 0, color: '#2e7d32' },
      { label: 'Нет свежих', value: map.stale || 0, color: '#ed6c02' },
      { label: 'Оффлайн', value: map.offline || 0, color: '#d32f2f' },
      { label: 'Неизвестно', value: map.unknown || 0, color: '#757575' },
    ];
  }, [filtered, searchSummary]);

  const branchRows = useMemo(() => {
    const counters = searchSummary?.branches && typeof searchSummary.branches === 'object' ? searchSummary.branches : {};
    const nextCounters = Object.keys(counters).length > 0 ? { ...counters } : {};
    if (Object.keys(nextCounters).length === 0) {
      filtered.forEach((pc) => {
        const name = String(pc.branch_name || 'Без филиала').trim() || 'Без филиала';
        nextCounters[name] = (nextCounters[name] || 0) + 1;
      });
    }
    return Object.entries(nextCounters)
      .sort((a, b) => a[0].localeCompare(b[0], 'ru'))
      .map(([label, value]) => ({ label, value }));
  }, [filtered, searchSummary]);

  const unseenChangedPcs = useMemo(() => {
    return computers.filter((pc) => {
      if (!pc?.has_hardware_changes) return false;
      return hasUnseenChanges(pc);
    }).sort((a, b) => b.last_change_at - a.last_change_at);
  }, [computers, hasUnseenChanges]);
  const selectedRuntime = useMemo(() => resolveRuntimeMetrics(selected), [selected]);
  const reboot = rebootStatus(selected?.ops_health, selectedRuntime.uptimeSeconds);
  const selectedStorageStats = useMemo(() => getStorageHealthStats(selected), [selected]);
  const selectedOutlook = useMemo(() => resolveOutlookMeta(selected), [selected]);
  const selectedOutlookUsage = useMemo(() => resolveOutlookArchiveUsage(selectedOutlook), [selectedOutlook]);
  const selectedOutlookFiles = useMemo(() => resolveOutlookFiles(selectedOutlook), [selectedOutlook]);
  const selectedUserProfileSizes = useMemo(() => resolveUserProfileSizes(selected), [selected]);
  const selectedNetworkDevices = useMemo(() => resolveNetworkDevices(selected), [selected]);
  const toggleLocationGroup = useCallback((branchName, locationName) => {
    const key = `${branchName}__${locationName}`;
    setExpandedLocations((prev) => ({ ...(prev || {}), [key]: prev?.[key] === false }));
  }, []);
  const toggleUserProfileFolders = useCallback((profileKey) => {
    setExpandedUserProfiles((prev) => ({ ...(prev || {}), [profileKey]: !Boolean(prev?.[profileKey]) }));
  }, []);

  const selectedLogicalDiskRows = objectRows(selected?.logical_disks);
  const selectedStorageRows = objectRows(selected?.storage);
  const selectedMonitorRows = objectRows(selected?.monitors);
  const outlookActiveMeasured = selectedOutlook.activeStores.some((row) => number(row?.size_bytes) !== null)
    || (!selectedOutlook.activeStores.length && number(selectedOutlook.activeCandidate?.size_bytes) !== null)
    || number(selected?.outlook_active_size_bytes) !== null;
  const outlookCollected = Boolean(
    (selected?.outlook && typeof selected.outlook === 'object' && Object.keys(selected.outlook).length > 0)
    || selected?.outlook_status
    || number(selected?.outlook_total_size_bytes) !== null
    || number(selected?.outlook_active_size_bytes) !== null
    || number(selected?.outlook_archives_count) !== null
    || number(selected?.outlook_active_stores_count) !== null,
  );
  const systemDriveFreeGb = number(selected?.ops_health?.system_drive_free_gb);
  const hasSystemDetails = Boolean(selected && (
    ['inventory_model_name', 'inventory_inv_no', 'cpu_model', 'ram_gb', 'system_serial'].some((field) => selected[field] !== null && selected[field] !== undefined && selected[field] !== '')
    || selectedRuntime.cpu !== null || selectedRuntime.ram !== null || selectedRuntime.uptimeSeconds !== null || selectedRuntime.lastRebootAt
    || systemDriveFreeGb !== null
    || (selected.ops_health && typeof selected.ops_health === 'object' && Object.keys(selected.ops_health).length > 0)
  ));
  const overviewIndicators = selected ? [
    selected.has_hardware_changes && hasUnseenChanges(selected) ? { key: 'changes', color: 'warning', label: 'Есть изменения' } : null,
    selected.is_hidden || selected.hidden_at ? { key: 'archive', color: 'warning', label: 'В архиве', outlined: true } : null,
    selected.ops_health?.low_disk ? { key: 'low-disk', color: 'error', label: 'Мало места' } : null,
    selectedStorageStats.problemCount > 0 ? { key: 'smart', color: 'warning', label: `SMART: проблем ${selectedStorageStats.problemCount}` } : null,
    selected.ops_health?.legacy_itinvent_present ? { key: 'legacy', color: 'warning', label: 'Legacy IT-Invent', outlined: true } : null,
    ['warning', 'critical'].includes(selectedOutlook.status) ? { key: 'outlook', color: outlookStatusColor(selectedOutlook.status), label: `Outlook: ${outlookStatusLabel(selectedOutlook.status)}` } : null,
  ].filter(Boolean) : [];

  const networkDevicesBlock = selected && activeSection === 'system' && (
    <>
    {selectedNetworkDevices.length > 0 ? (
        <Box sx={{ mx: -2, minWidth: 0 }}>
          <DiagnosticSection
            title="Сетевые устройства"
            icon={<LanOutlinedIcon fontSize="small" />}
            note={selectedNetworkDevices.length > 0 ? String(selectedNetworkDevices.length) : 'нет данных'}
          >
            {selectedNetworkDevices.length > 0 ? (
              <Box sx={{ borderTop: 1, borderColor: 'divider' }}>
                {selectedNetworkDevices.map((device, idx) => {
                  const status = networkDeviceStatusMeta(device);
                  const details = networkDeviceDetails(device);
                  return (
                    <Box
                      key={`${device.name || device.description || 'network-device'}-${device.interface_index || idx}`}
                      sx={{ py: 0.9, borderBottom: idx === selectedNetworkDevices.length - 1 ? 0 : 1, borderColor: 'divider', minWidth: 0 }}
                    >
                      <Stack direction="row" spacing={0.8} justifyContent="space-between" alignItems="flex-start" useFlexGap flexWrap="wrap">
                        <Box sx={{ minWidth: 0, flex: 1 }}>
                          <Typography variant="body2" sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>
                            {device.name || device.description || 'Без названия'}
                          </Typography>
                          {device.description && device.description !== device.name ? (
                            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                              {device.description}
                            </Typography>
                          ) : null}
                        </Box>
                        <Stack direction="row" spacing={0.5} flexWrap="wrap" justifyContent="flex-end" useFlexGap>
                          <Chip size="small" variant="outlined" label={NETWORK_DEVICE_TYPE_LABELS[device.device_type] || NETWORK_DEVICE_TYPE_LABELS.other} />
                          <Chip size="small" color={status.color} label={status.label} />
                        </Stack>
                      </Stack>
                      {details ? (
                        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.35, overflowWrap: 'anywhere' }}>
                          {details}
                        </Typography>
                      ) : null}
                    </Box>
                  );
                })}
              </Box>
            ) : (
              <Typography variant="body2" color="text.secondary">Сетевые устройства не обнаружены.</Typography>
            )}
          </DiagnosticSection>
        </Box>
        ) : null}
    </>
  );

  const ramCapacity = number(selected?.ram_gb);
  const desktop = selected?.desktop_observation;

  const overviewBody = selected && activeSection === 'overview' ? (
    <>
      <DetailCard
        title="Система и ресурсы"
        icon={<MemoryOutlinedIcon color="inherit" fontSize="small" />}
        aside={<DrawerSectionButton section="system" size="small">Все характеристики</DrawerSectionButton>}
      >
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0,1fr)', sm: 'repeat(3,minmax(0,1fr))' }, gap: 2 }}>
          <ResourceMeter label="Процессор" accessibleName="Загрузка процессора" value={selected.cpu_load_percent ?? selected.health?.cpu_load_percent} detail={selected.cpu_model} />
          <ResourceMeter
            label="Память"
            accessibleName="Занято памяти"
            value={selected.ram_used_percent ?? selected.health?.ram_used_percent}
            detail={ramCapacity ? `Установлено ${formatNumber(ramCapacity)} ГБ` : null}
          />
          <ResourceMeter
            label="Системный диск"
            accessibleName="Занято на системном диске"
            disk
            value={selected.ops_health?.system_drive_percent}
            detail={systemDriveFreeGb !== null ? `Свободно ${formatNumber(systemDriveFreeGb, { maximumFractionDigits: 1 })} ГБ` : null}
          />
        </Box>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 2, rowGap: 0.5, pt: 1.25, borderTop: 1, borderColor: 'divider' }}>
          <Typography variant="body2">{selected.os_info?.caption || selected.os_info?.release || selected.os_name || 'Версия Windows неизвестна'}</Typography>
          {selectedRuntime.uptimeSeconds !== null && (
            <Typography variant="body2" color="text.secondary">Время работы: {formatAge(selectedRuntime.uptimeSeconds)}</Typography>
          )}
        </Box>
      </DetailCard>
      <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: { xs: 'minmax(0,1fr)', md: 'repeat(2,minmax(0,1fr))' }, minWidth: 0 }}>
        <DetailCard title="Агент и отчёты" icon={<SystemUpdateAltOutlinedIcon color="inherit" fontSize="small" />}>
          <PropertyList>
            <Property label="Агент">{selected.agent_runtime?.agent_version || selected.agent_version || 'Нет данных'}</Property>
            <Property label="Desktop">
              {desktop?.version || (desktop?.state === 'absent' ? 'Не установлен' : 'Нет данных')}
              {desktop?.version && (
                <Typography component="span" variant="caption" color="text.secondary" display="block">
                  {desktop.state === 'unknown' ? 'Требует проверки' : 'Последние данные'}{desktop.checked_at ? `: ${formatTs(desktop.checked_at)}` : ''}
                  {{ agent: ' · агент', inventory: ' · инвентарь' }[desktop.source] || ''}
                </Typography>
              )}
            </Property>
            <Property label="Полный отчёт">{selected.last_full_snapshot_at ? formatTs(selected.last_full_snapshot_at) : 'Нет данных'}</Property>
          </PropertyList>
          {Array.isArray(selected.diagnostics?.issues) && selected.diagnostics.issues.length > 0 ? (
            <Stack spacing={0.3}>
              {selected.diagnostics.issues.slice(0, 3).map((issue, idx) => (
                <Typography key={`${issue.code || idx}`} variant="caption" color="warning.main" sx={{ fontWeight: 600 }}>
                  {issue.title || issue.code}
                </Typography>
              ))}
            </Stack>
          ) : null}
          <Box>
            <DrawerSectionButton section="agent" size="small" variant="outlined">Управление и обновления</DrawerSectionButton>
          </Box>
        </DetailCard>
        <DetailCard title="Пользователь и сеть" icon={<LanOutlinedIcon color="inherit" fontSize="small" />}>
          <PropertyList>
            <Property label="Логин">{selected.user_login || selected.current_user}</Property>
            <Property label="MAC">{selected.mac_address}</Property>
            <Property label="Филиал">{selected.branch_name}</Property>
            <Property label="Размещение">{selected.location_name || selected.network_link?.site_name}</Property>
            <Property label="База">{selected.database_name || selected.database_id}</Property>
            <Property label="Последняя связь">{number(selected.age_seconds) !== null ? `${formatAge(selected.age_seconds)} назад` : undefined}</Property>
          </PropertyList>
        </DetailCard>
      </Box>

      {overviewIndicators.length > 0 ? (
        <Stack direction="row" spacing={0.7} useFlexGap flexWrap="wrap">
          {overviewIndicators.map((item) => (
            <Chip key={item.key} size="small" color={item.color} variant={item.outlined ? 'outlined' : 'filled'} label={item.label} />
          ))}
        </Stack>
      ) : null}
      {reboot ? <Alert severity={reboot.color} role="status" sx={{ overflowWrap: 'anywhere' }}>{reboot.text}</Alert> : null}
      {profilesPending ? (
        <Box>
          <DrawerSectionButton section="files" size="small" variant="outlined" sx={{ minHeight: 36 }}>
            {profileRefreshExpired ? 'Размеры профилей не обновлены' : 'Обновляются размеры профилей'}
          </DrawerSectionButton>
        </Box>
      ) : null}

    </>
  ) : null;

  const agentBody = selected && activeSection === 'agent' ? (
    <>
      {open && !detailLoading && !detailError && !hiddenOnly && !selected.is_hidden && !selected.hidden_at && selected.hostname && selected.mac_address && hasPermission('scan.read') ? (
        <ComputerUpdates
          key={`${scope}:${selected.mac_address}:${selected.hostname}`}
          pc={selected}
          canQueue={hasPermission('scan.tasks')}
          autoOpen
          onCheckVersion={canManageComputers && selected.agent_runtime?.inventory_refresh_supported === true ? () => diagnosticsRef.current?.request() : null}
          checkPending={Boolean(waitId)}
          reportComplete={refreshComplete}
        />
      ) : null}
      {open && !detailLoading && typeof selected.mac_address === 'string'
        && /^[0-9a-f]{12}$/i.test(selected.mac_address.replace(/[:-]/g, '')) ? (
        <ComputerDiagnostics
          key={`${scope}:${selected.mac_address}`}
          ref={diagnosticsRef}
          pc={selected}
          scope={scope}
          canManage={canManageComputers}
          admin={user?.role === 'admin'}
          canTask={hasPermission('tasks.create') || hasPermission('tasks.write')}
          canPurchase={hasPermission('warehouse_1c.it_requests.read')}
          onRefresh={acceptRefresh}
          waiting={Boolean(waitId)}
          refreshDeadline={waitId ? requested.deadline : null}
          refreshExpired={refreshExpired}
          refreshComplete={refreshComplete}
          refreshRequest={waitId || refreshComplete ? requested : null}
        />
      ) : null}
    </>
  ) : null;

  const hasRecentChanges = Array.isArray(selected?.recent_changes) && selected.recent_changes.length > 0;
  const historyCard = selected && activeSection === 'system' ? (
    <DetailCard title="Изменения" icon={<HistoryOutlinedIcon sx={{ color: 'text.secondary' }} fontSize="small" />}>
      {hasRecentChanges ? (
        <Box sx={{ borderTop: 1, borderColor: 'divider' }}>
          {selected.recent_changes.map((event, idx) => (
            <Box key={event.event_id || idx} sx={{ py: 0.9, borderBottom: idx === selected.recent_changes.length - 1 ? 0 : 1, borderColor: 'divider' }}>
              <Typography variant="caption" sx={{ display: 'block', fontWeight: 700, mb: 0.35 }}>
                {formatTs(event.detected_at)}
              </Typography>
              <Stack spacing={0.3}>
                {summarizeChangeEvent(event).map((line, lineIdx) => (
                  <Typography key={`${event.event_id || idx}-${lineIdx}`} variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                    {line}
                  </Typography>
                ))}
              </Stack>
            </Box>
          ))}
        </Box>
      ) : (
        <Typography variant="body2" color="text.secondary">Подробных изменений за период нет.</Typography>
      )}
    </DetailCard>
  ) : null;

  const hasRuntimeInfo = Boolean(selectedRuntime.lastRebootAt || selectedRuntime.uptimeSeconds !== null
    || selectedRuntime.cpu !== null || selectedRuntime.ram !== null || systemDriveFreeGb !== null || reboot
    || selected?.ops_health?.pending_reboot === false || selected?.ops_health?.last_reboot_reminder_at || selected?.ops_health?.agent_task_name);

  const systemBody = selected && activeSection === 'system' ? (
    <>
      {hasRecentChanges ? historyCard : null}
      <DetailCard title="Система" icon={<MemoryOutlinedIcon sx={{ color: 'text.secondary' }} fontSize="small" />} aside={<HardwareCopyButton key={selected.mac_address} pc={selected} />}>
        {hasSystemDetails && (
        <Stack spacing={1.2} sx={{ minWidth: 0 }}>
          <PropertyList>
            <Property label="Модель ITinvent">{selected.inventory_model_name}</Property>
            {selected.network_link?.device_code ? (
              <Property label="Подключение">{[selected.network_link.device_code, selected.network_link.port_name, selected.network_link.socket_code].filter(Boolean).join(' / ')}</Property>
            ) : null}
            <Property label="Инвентарный №">{selected.inventory_inv_no}</Property>
            <Property label="CPU">{selected.cpu_model}</Property>
            <Property label="RAM">{selected.ram_gb ? `${selected.ram_gb} ГБ` : undefined}</Property>
            <Property label="S/N BIOS">{selected.system_serial}</Property>
          </PropertyList>
          {hasRuntimeInfo && (
            <Typography component="h4" variant="subtitle2" fontWeight={700} sx={{ pt: 1.5, borderTop: 1, borderColor: 'divider' }}>Состояние системы</Typography>
          )}
          <PropertyList>
            <Property label="Последняя перезагрузка">{selectedRuntime.lastRebootAt ? formatTs(selectedRuntime.lastRebootAt) : undefined}</Property>
            <Property label="Время работы">{selectedRuntime.uptimeSeconds !== null ? formatAge(selectedRuntime.uptimeSeconds) : undefined}</Property>
            <Property label="Загрузка CPU">{selectedRuntime.cpu !== null ? formatPercent(selectedRuntime.cpu) : undefined}</Property>
            <Property label="Загрузка RAM">{selectedRuntime.ram !== null ? formatPercent(selectedRuntime.ram) : undefined}</Property>
            <Property label="Свободно на диске">{systemDriveFreeGb !== null ? `${formatNumber(systemDriveFreeGb, { maximumFractionDigits: 1 })} ГБ` : undefined}</Property>
            <Property label="Перезагрузка">{reboot ? reboot.text : selected.ops_health?.pending_reboot === false ? 'не требуется' : undefined}</Property>
            <Property label="Напоминание">{selected.ops_health?.last_reboot_reminder_at ? formatTs(selected.ops_health.last_reboot_reminder_at) : undefined}</Property>
            <Property label="Задача агента">{selected.ops_health?.agent_task_name}</Property>
          </PropertyList>
          {selected.inventory_inv_no ? (
            <Box>
              <Button
                component={RouterLink}
                to={`/database?inv_no=${encodeURIComponent(selected.inventory_inv_no)}${selected.database_id ? `&db_id=${encodeURIComponent(selected.database_id)}` : ''}`}
                size="small"
                sx={{ minHeight: 36 }}
              >
                Открыть карточку в базе
              </Button>
            </Box>
          ) : null}
          {(selected.ops_health?.low_disk || selected.ops_health?.legacy_itinvent_present) ? (
            <Stack direction="row" spacing={0.7} useFlexGap flexWrap="wrap">
              {selected.ops_health?.low_disk ? <Chip size="small" color="error" label="Мало места" /> : null}
              {selected.ops_health?.legacy_itinvent_present ? <Chip size="small" color="warning" variant="outlined" label="Legacy IT-Invent" /> : null}
            </Stack>
          ) : null}
        </Stack>
        )}
        <WindowsStability pc={selected} />
        <HardwareSection
          passport={selected.hardware_passport}
          inline
          fallback={!hasSystemDetails ? <Typography variant="body2" color="text.secondary">Данные о системе ещё не собраны.</Typography> : null}
        />
      </DetailCard>

      {networkDevicesBlock}

      <DetailCard title="Диски" icon={<StorageIcon sx={{ color: 'text.secondary' }} fontSize="small" />}>
        <Stack spacing={1.4} sx={{ minWidth: 0 }}>
          <Box>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>Логические диски</Typography>
            {selectedLogicalDiskRows.length > 0 ? (
              <Box sx={{ mt: 0.6, borderTop: 1, borderColor: 'divider' }}>
                {selectedLogicalDiskRows.map((disk, i) => {
                  const usage = resolveLogicalDiskUsage(disk);
                  if (!usage) return null;
                  return (
                    <Box key={`${usage.mountpoint}_${i}`} sx={{ py: 0.9, borderBottom: i === selectedLogicalDiskRows.length - 1 ? 0 : 1, borderColor: 'divider' }}>
                      <ResourceMeter
                        disk
                        label={[usage.mountpoint, usage.fstype !== '-' && usage.fstype].filter(Boolean).join(' · ')}
                        accessibleName={`Занято на диске ${usage.mountpoint}`}
                        value={usage.usedPercent}
                        detail={[
                          usage.usedGb !== null && usage.totalGb !== null && `Занято ${formatNumber(usage.usedGb, { maximumFractionDigits: 1 })} / ${formatNumber(usage.totalGb, { maximumFractionDigits: 1 })} ГБ`,
                          usage.freeGb !== null && `Свободно ${formatNumber(usage.freeGb, { maximumFractionDigits: 1 })} ГБ`,
                        ].filter(Boolean).join(' · ')}
                      />
                    </Box>
                  );
                })}
              </Box>
            ) : (
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.6 }}>Логические диски не обнаружены.</Typography>
            )}
          </Box>

          <Box>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>Физические диски (SMART)</Typography>
            {selectedStorageRows.length > 0 ? (
              <>
                <Box sx={{ mt: 0.6, borderTop: 1, borderColor: 'divider' }}>
                  {selectedStorageRows.map((disk, i) => {
                    const healthStatus = String(disk?.health_status || 'Неизвестно');
                    const facts = diskFacts(disk);
                    const diskTitle = resolveDiskTitle(disk);
                    const sizeLabel = resolveDiskSizeLabel(disk);
                    return (
                      <Box key={`${disk.serial_number || disk.display_name || disk.model || 'disk'}-${i}`} sx={{ py: 0.9, borderBottom: i === selectedStorageRows.length - 1 ? 0 : 1, borderColor: 'divider', minWidth: 0 }}>
                        <Stack direction="row" spacing={0.8} justifyContent="space-between" alignItems="flex-start" useFlexGap flexWrap="wrap" sx={{ mb: 0.35 }}>
                          <Typography variant="body2" sx={{ fontWeight: 700, minWidth: 0, flex: 1, overflowWrap: 'anywhere' }}>{diskTitle}</Typography>
                          <Chip size="small" color={smartHealthColor(healthStatus)} label={healthStatus} />
                        </Stack>
                        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                          S/N: {disk.serial_number || '-'}
                          {disk.media_type ? ` · Тип: ${disk.media_type}` : ''}
                          {disk.bus_type ? ` · Интерфейс: ${disk.bus_type}` : ''}
                          {sizeLabel ? ` · Размер: ${sizeLabel}` : ''}
                        </Typography>
                        {facts.map((line) => (
                          <Typography key={line} variant="body2" sx={{ mt: 0.5, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' }}>{line}</Typography>
                        ))}
                        {hasUncorrectedErrors(disk) && (
                          <Alert severity="warning" sx={{ mt: 1, py: 0, overflowWrap: 'anywhere' }}>
                            Есть неисправленные ошибки. Сравните счётчики со следующим отчётом.
                          </Alert>
                        )}
                        <SmartHistory disk={disk} />
                      </Box>
                    );
                  })}
                </Box>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.7 }}>
                  Дисков: {selectedStorageStats.total}
                  {selectedStorageStats.problemCount > 0 ? ` · Проблемных: ${selectedStorageStats.problemCount} (по статусу Windows)` : ''}
                </Typography>
              </>
            ) : (
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.6 }}>
                SMART/физические диски не обнаружены.
              </Typography>
            )}
          </Box>
        </Stack>
      </DetailCard>

      <DetailCard title="Мониторы" icon={<MonitorOutlinedIcon sx={{ color: 'text.secondary' }} fontSize="small" />}>
        {selectedMonitorRows.length > 0 ? (
          <Box sx={{ borderTop: 1, borderColor: 'divider' }}>
            {selectedMonitorRows.map((mon, i) => {
              const { title, preferred } = monitorDescription(mon);
              return (
                <Box key={`${mon.serial_number || mon.product_code || 'monitor'}-${i}`} sx={{ py: 1, borderBottom: i === selectedMonitorRows.length - 1 ? 0 : 1, borderColor: 'divider', minWidth: 0 }}>
                  <Typography variant="body2" sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>
                    {title}
                  </Typography>
                  {preferred && <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{preferred}</Typography>}
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
                    S/N: {mon.serial_number || '-'} {mon.serial_source ? `(${mon.serial_source})` : ''}
                  </Typography>
                  {mon.inventory_inv_no ? (
                    <>
                      <Typography variant="caption" sx={{ display: 'block', fontWeight: 600, overflowWrap: 'anywhere' }}>
                        {`Инв. №: ${mon.inventory_inv_no}${mon.inventory_model_name ? ` · ${mon.inventory_model_name}` : ''}`}
                      </Typography>
                      <Button
                        component={RouterLink}
                        to={`/database?inv_no=${encodeURIComponent(mon.inventory_inv_no)}${(mon.inventory_db_id || selected.database_id) ? `&db_id=${encodeURIComponent(mon.inventory_db_id || selected.database_id)}` : ''}`}
                        size="small"
                        sx={{ mt: 0.2, minHeight: 36, px: 0.5 }}
                      >
                        Открыть в базе
                      </Button>
                    </>
                  ) : null}
                </Box>
              );
            })}
          </Box>
        ) : (
          <Typography variant="body2" color="text.secondary">Мониторы не обнаружены.</Typography>
        )}
      </DetailCard>

      <ComputerUsbList usb={selected.usb_devices} />

      {hasRecentChanges ? null : historyCard}
    </>
  ) : null;

  const filesBody = selected && activeSection === 'files' ? (
    <>
      <DetailCard title="Профили пользователей" icon={<FolderOpenOutlinedIcon sx={{ color: 'text.secondary' }} fontSize="small" />}>
        <Stack spacing={1} sx={{ minWidth: 0 }}>
          {profilesPending && (
            <Typography role="status" data-testid="profile-status" variant="body2" color="text.secondary">
              {profileRefreshExpired
                ? 'Свежие размеры не получены. Откройте карточку позже.'
                : selectedUserProfileSizes.collectedAt ? 'Идёт пересчёт. Показаны предыдущие размеры профилей.' : 'Агент подсчитывает размеры профилей.'}
            </Typography>
          )}
          {(selectedUserProfileSizes.collectedAt || selectedUserProfileSizes.profiles.length > 0) && (
            <Stack direction="row" spacing={0.8} alignItems="center" flexWrap="wrap" useFlexGap>
              <Chip size="small" label={`Всего: ${formatBytesCompact(selectedUserProfileSizes.totalSizeBytes)}`} />
              <Chip size="small" variant="outlined" label={`Профилей: ${selectedUserProfileSizes.profilesCount}`} />
              {selectedUserProfileSizes.partial && (
                <Tooltip title={USER_PROFILE_PARTIAL_HINT}>
                  <Chip size="small" color="warning" label="Расчет не полный" />
                </Tooltip>
              )}
              <Typography variant="caption" color="text.secondary">
                Обновлено: {selectedUserProfileSizes.collectedAt ? formatTs(selectedUserProfileSizes.collectedAt) : '-'}
              </Typography>
              {Number.isFinite(selectedUserProfileSizes.durationMs) && selectedUserProfileSizes.durationMs > 0 && (
                <Typography variant="caption" color="text.secondary">
                  Время подсчёта: {(selectedUserProfileSizes.durationMs / 1000).toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} с
                </Typography>
              )}
              <FormControlLabel
                control={(
                  <Switch
                    size="small"
                    checked={hideSystemUserProfileFolders}
                    onChange={(event) => setHideSystemUserProfileFolders(event.target.checked)}
                  />
                )}
                label={(
                  <Tooltip describeChild title="Скрывает AppData, dot-папки и служебные каталоги профиля только в интерфейсе">
                    <Typography variant="caption" component="span">Скрыть системные</Typography>
                  </Tooltip>
                )}
                sx={{ ml: 0, mr: 0 }}
              />
            </Stack>
          )}
          {profilesPending && !selectedUserProfileSizes.collectedAt ? null
            : selectedUserProfileSizes.profiles.length > 0 ? (
            <Box sx={{ borderTop: 1, borderColor: 'divider' }}>
              {selectedUserProfileSizes.profiles.slice(0, 8).map((profile, idx) => {
                const profileKey = getUserProfileKey(profile, idx);
                const foldersExpanded = Boolean(expandedUserProfiles[profileKey]);
                const visibleFolders = getUserProfileFolders(profile, hideSystemUserProfileFolders);
                const folderSummary = formatUserProfileFolderSummary(profile, hideSystemUserProfileFolders);
                const allFolderCount = profile.topLevelFolders.length;
                const folderCount = visibleFolders.length;
                const hiddenSystemFolderCount = Math.max(0, allFolderCount - folderCount);
                const folderButtonCount = hiddenSystemFolderCount > 0 ? `${folderCount} из ${allFolderCount}` : String(allFolderCount);
                return (
                  <Box key={profileKey} sx={{ py: 1, borderBottom: idx === Math.min(selectedUserProfileSizes.profiles.length, 8) - 1 ? 0 : 1, borderColor: 'divider', minWidth: 0 }}>
                    <Stack spacing={0.7}>
                      <Stack direction="row" spacing={0.9} justifyContent="space-between" alignItems="flex-start" useFlexGap flexWrap="wrap">
                        <Box sx={{ minWidth: 0, flex: 1 }}>
                          <Tooltip title={profile.profilePath || '-'}>
                            <Typography variant="body2" sx={{ display: 'block', fontWeight: 700, overflowWrap: 'anywhere' }}>
                              {profile.userName || profile.profilePath || '-'}
                            </Typography>
                          </Tooltip>
                          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.1 }}>
                            {profile.filesCount} файлов · {profile.dirsCount} папок{profile.errorsCount > 0 ? ` · ошибок: ${profile.errorsCount}` : ''}
                          </Typography>
                          {!!folderSummary && (
                            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.1, overflowWrap: 'anywhere' }}>
                              {folderSummary}
                            </Typography>
                          )}
                        </Box>
                        <Stack alignItems="flex-end" spacing={0.3} sx={{ flexShrink: 0 }}>
                          <Typography variant="body2" sx={{ fontWeight: 700 }}>{formatBytesCompact(profile.totalSizeBytes)}</Typography>
                          {profile.partial && (
                            <Tooltip title={USER_PROFILE_PARTIAL_HINT}>
                              <Chip size="small" color="warning" label="Частично" sx={{ height: 22 }} />
                            </Tooltip>
                          )}
                        </Stack>
                      </Stack>

                      {allFolderCount > 0 && (
                        <Box>
                          <Button
                            type="button"
                            size="small"
                            variant="text"
                            onClick={() => toggleUserProfileFolders(profileKey)}
                            endIcon={foldersExpanded ? <ExpandLessIcon fontSize="small" /> : <ExpandMoreIcon fontSize="small" />}
                            aria-expanded={foldersExpanded}
                            aria-controls={`profile-folders-${idx}`}
                            sx={{ px: 0.2, py: 0.4, minHeight: { xs: 44, sm: 36 }, fontSize: '0.78rem' }}
                          >
                            {foldersExpanded ? 'Скрыть папки' : `${hideSystemUserProfileFolders ? 'Показать папки' : 'Показать все папки'} (${folderButtonCount})`}
                          </Button>
                          <Collapse in={foldersExpanded} timeout="auto" unmountOnExit>
                            <Box id={`profile-folders-${idx}`} sx={{ mt: 0.5, borderTop: 1, borderColor: 'divider' }}>
                              {hiddenSystemFolderCount > 0 && (
                                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', py: 0.7 }}>
                                  Скрыто системных: {hiddenSystemFolderCount}
                                </Typography>
                              )}
                              {folderCount === 0 ? (
                                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', py: 0.7 }}>
                                  Все папки скрыты фильтром.
                                </Typography>
                              ) : visibleFolders.map((folder, folderIdx) => {
                                const share = getUserProfileFolderShare(folder, profile);
                                return (
                                  <Box
                                    key={`${folder.path || folder.name || folderIdx}`}
                                    sx={{
                                      py: 0.75,
                                      borderBottom: folderIdx === visibleFolders.length - 1 ? 0 : 1,
                                      borderColor: 'divider',
                                    }}
                                  >
                                    <Stack direction="row" spacing={0.9} justifyContent="space-between" alignItems="flex-start" useFlexGap flexWrap="wrap">
                                      <Box sx={{ minWidth: 0, flex: 1 }}>
                                        <Tooltip title={folder.path || folder.name || '-'}>
                                          <Typography variant="caption" sx={{ display: 'block', fontWeight: 700, overflowWrap: 'anywhere' }}>
                                            {formatUserProfileFolderName(folder.name)}
                                          </Typography>
                                        </Tooltip>
                                        <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                                          {folder.filesCount || 0} файлов · {folder.dirsCount || 0} папок{folder.errorsCount > 0 ? ` · ошибок: ${folder.errorsCount}` : ''}
                                        </Typography>
                                      </Box>
                                      <Stack alignItems="flex-end" spacing={0.3} sx={{ flexShrink: 0, minWidth: 86 }}>
                                        <Typography variant="caption" sx={{ fontWeight: 700 }}>{formatBytesCompact(folder.sizeBytes)}</Typography>
                                        {folder.partial && (
                                          <Tooltip title={USER_PROFILE_PARTIAL_HINT}>
                                            <Chip size="small" color="warning" label="Частично" sx={{ height: 20 }} />
                                          </Tooltip>
                                        )}
                                      </Stack>
                                    </Stack>
                                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.7, mt: 0.45 }}>
                                      <LinearProgress
                                        aria-label={`Доля папки ${formatUserProfileFolderName(folder.name)} в профиле`}
                                        variant="determinate"
                                        value={share}
                                        sx={{ flex: 1, height: 5, borderRadius: 4 }}
                                      />
                                      <Typography variant="caption" color="text.secondary" sx={{ minWidth: 34, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                                        {share}%
                                      </Typography>
                                    </Box>
                                  </Box>
                                );
                              })}
                            </Box>
                          </Collapse>
                        </Box>
                      )}
                    </Stack>
                  </Box>
                );
              })}
            </Box>
          ) : (
            <Typography variant="body2" color="text.secondary">Размеры профилей еще не собраны.</Typography>
          )}
        </Stack>
      </DetailCard>

      <DetailCard title="Outlook" icon={<MailOutlineIcon sx={{ color: 'text.secondary' }} fontSize="small" />}>
        <Stack spacing={1} sx={{ minWidth: 0 }}>
          {!outlookCollected ? (
            <Typography variant="body2" color="text.secondary">Данные Outlook ещё не собраны.</Typography>
          ) : (
          <>
          <Stack direction="row" spacing={0.8} alignItems="center" flexWrap="wrap" useFlexGap>
            <Chip size="small" color={outlookStatusColor(selectedOutlook.status)} label={outlookStatusLabel(selectedOutlook.status)} />
            <Typography variant="caption" color="text.secondary">
              Всего: {formatBytesCompact(selectedOutlook.totalSizeBytes)} · Активных: {selectedOutlook.activeStoresCount || selectedOutlook.activeStores.length} · Архивов: {selectedOutlook.archivesCount}
            </Typography>
          </Stack>
          <Box>
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: outlookActiveMeasured ? 0.25 : 0 }}>
              {outlookActiveMeasured
                ? `Макс. активный файл Outlook: ${selectedOutlookUsage.usedGb.toFixed(1)} / ${selectedOutlookUsage.limitGb.toFixed(0)} ГБ`
                : 'Макс. активный файл Outlook: размер неизвестен'}
            </Typography>
            {outlookActiveMeasured ? (
              <LinearProgress
                aria-label="Заполнение лимита активного файла Outlook"
                variant="determinate"
                value={selectedOutlookUsage.percent}
                color={selectedOutlookUsage.percent >= 100 ? 'error' : (selectedOutlookUsage.percent >= 85 ? 'warning' : 'success')}
                sx={{ height: 5, borderRadius: 3 }}
              />
            ) : null}
          </Box>
          {selectedOutlookFiles.length > 0 ? (
            <Box sx={{ borderTop: 1, borderColor: 'divider' }}>
              {selectedOutlookFiles.map((file, idx) => (
                <Box
                  key={`${file.kind}_${file.path || idx}`}
                  sx={{ py: 0.9, borderBottom: idx === selectedOutlookFiles.length - 1 ? 0 : 1, borderColor: 'divider', minWidth: 0 }}
                >
                  <Stack direction="row" spacing={0.9} justifyContent="space-between" alignItems="flex-start" useFlexGap flexWrap="wrap">
                    <Box sx={{ minWidth: 0, flex: 1 }}>
                      <Tooltip title={file.path || '-'}>
                        <Typography variant="body2" sx={{ display: 'block', fontWeight: 600, overflowWrap: 'anywhere' }}>
                          {file.path || '-'}
                        </Typography>
                      </Tooltip>
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.1 }}>
                        {file.lastModifiedAt ? `Обновлено: ${formatTs(file.lastModifiedAt)}` : 'Дата изменения: -'}
                      </Typography>
                    </Box>
                    <Stack alignItems="flex-end" spacing={0.3} sx={{ flexShrink: 0 }}>
                      <Chip
                        size="small"
                        label={file.kind === 'active' ? 'Активный' : 'Архив'}
                        color={file.kind === 'active' ? 'primary' : 'default'}
                        sx={{ height: 22 }}
                      />
                      <Typography variant="caption" color="text.secondary">
                        {formatBytesCompact(file.sizeBytes)}
                      </Typography>
                    </Stack>
                  </Stack>
                </Box>
              ))}
            </Box>
          ) : (
            <Typography variant="body2" color="text.secondary">Файлы Outlook не обнаружены.</Typography>
          )}
          </>
          )}
        </Stack>
      </DetailCard>
    </>
  ) : null;


  const updateTargetsReady = Boolean(updateCatalog?.desktop?.version || updateCatalog?.agent?.version);
  const activeFilterCount = [
    debouncedQuery,
    status !== 'all' ? status : '',
    outlookStatus !== 'all' ? outlookStatus : '',
    branch !== 'all' ? branch : '',
    changedOnly ? 'changed' : '',
    hiddenOnly ? 'hidden' : '',
    quick,
    room,
  ].filter(Boolean).length;

  const handleResetFilters = useCallback(() => {
    setQ('');
    setDebouncedQuery('');
    setStatus('all');
    setOutlookStatus('all');
    setBranch('all');
    setChangedOnly(false);
    setHiddenOnly(false);
    setQuick('');
    setRoom('');
    setSearchFields(FAST_SEARCH_PRESET_FIELDS);
  }, []);

  const activeChipsNode = (
    <Stack direction="row" spacing={0.6} useFlexGap flexWrap="wrap" aria-label="Активные фильтры" sx={{ minWidth: 0, maxWidth: '100%' }}>
      {debouncedQuery ? <Chip size="small" label={`Поиск: ${debouncedQuery}`} onDelete={() => { setQ(''); setDebouncedQuery(''); }} /> : null}
      {quick ? <Chip size="small" color="primary" label={QUICK_LABELS[quick]} onDelete={() => setQuick('')} /> : null}
      {room ? <Chip size="small" label={`Кабинет: ${room}`} onDelete={() => setRoom('')} /> : null}
      {branch !== 'all' ? <Chip size="small" label={`Филиал: ${branch}`} onDelete={() => { setBranch('all'); setRoom(''); }} /> : null}
      {status !== 'all' ? <Chip size="small" label={`Статус: ${statusLabel(status)}`} onDelete={() => setStatus('all')} /> : null}
      {outlookStatus !== 'all' ? <Chip size="small" label={`Outlook: ${outlookStatusLabel(outlookStatus)}`} onDelete={() => setOutlookStatus('all')} /> : null}
      {changedOnly ? <Chip size="small" label="С изменениями" onDelete={() => setChangedOnly(false)} /> : null}
      {hiddenOnly ? <Chip size="small" color="warning" label="Архив" onDelete={() => setHiddenOnly(false)} /> : null}
    </Stack>
  );

  const filterPanelNode = (
    <Paper variant="outlined" sx={{ p: 1.5, mt: 1 }}>
      <Grid container spacing={1.5}>
        <Grid item xs={12} md={6}>
          <Stack direction="row" spacing={0.8} alignItems="center" flexWrap="wrap" useFlexGap>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
              Искать в
            </Typography>
            {COMPUTER_SEARCH_FIELD_OPTIONS.map((option) => {
              const active = searchFields.includes(option.key);
              return (
                <Chip
                  key={option.key}
                  size="small"
                  clickable
                  color={active ? 'primary' : 'default'}
                  variant={active ? 'filled' : 'outlined'}
                  label={option.label}
                  onClick={() => toggleSearchField(option.key)}
                  sx={{ height: 26 }}
                />
              );
            })}
            <Chip
              size="small"
              clickable
              color={isFastSearchPreset ? 'success' : 'default'}
              variant={isFastSearchPreset ? 'filled' : 'outlined'}
              label="Быстрый: ПК/пользователь"
              onClick={() => setSearchFields(isFastSearchPreset ? DEFAULT_COMPUTER_SEARCH_FIELDS : FAST_SEARCH_PRESET_FIELDS)}
              sx={{ height: 26 }}
            />
          </Stack>
          {recentSearches.length > 0 ? (
            <Stack direction="row" spacing={0.6} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mt: 0.8 }}>
              <Typography variant="caption" color="text.secondary">
                Недавние:
              </Typography>
              {recentSearches.map((queryText) => (
                <Chip
                  key={queryText}
                  size="small"
                  variant="outlined"
                  label={queryText}
                  onClick={() => handleRecentSearchClick(queryText)}
                  onDelete={() => handleRecentSearchRemove(queryText)}
                  sx={{ height: 24 }}
                />
              ))}
            </Stack>
          ) : null}
        </Grid>
        <Grid item xs={6} sm={4} md={2}>
          <FormControl fullWidth size="small">
            <InputLabel>Статус</InputLabel>
            <Select value={status} label="Статус" onChange={(e) => setStatus(e.target.value)}>
              <MenuItem value="all">Все</MenuItem>
              <MenuItem value="online">В сети</MenuItem>
              <MenuItem value="stale">Нет свежих</MenuItem>
              <MenuItem value="offline">Оффлайн</MenuItem>
              <MenuItem value="unknown">Неизвестно</MenuItem>
            </Select>
          </FormControl>
        </Grid>
        <Grid item xs={6} sm={4} md={2}>
          <FormControl fullWidth size="small">
            <InputLabel>Outlook</InputLabel>
            <Select value={outlookStatus} label="Outlook" onChange={(e) => setOutlookStatus(e.target.value)}>
              <MenuItem value="all">Все</MenuItem>
              <MenuItem value="ok">OK</MenuItem>
              <MenuItem value="warning">Предупреждение</MenuItem>
              <MenuItem value="critical">Критично</MenuItem>
              <MenuItem value="unknown">Неизвестно</MenuItem>
            </Select>
          </FormControl>
        </Grid>
        <Grid item xs={12} sm={4} md={2}>
          <FormControl fullWidth size="small">
            <InputLabel>Филиал</InputLabel>
            <Select value={branch} label="Филиал" onChange={(e) => { setBranch(e.target.value); setRoom(''); }}>
              <MenuItem value="all">Все</MenuItem>
              {branches.map((branchName) => (
                <MenuItem key={branchName} value={branchName}>{branchName}</MenuItem>
              ))}
            </Select>
          </FormControl>
        </Grid>
        <Grid item xs={12}>
          <Stack direction="row" spacing={1.2} alignItems="center" flexWrap="wrap" useFlexGap>
            <FormControlLabel
              control={<Switch size="small" checked={changedOnly} onChange={(e) => setChangedOnly(e.target.checked)} />}
              label="Изменения"
            />
            <Chip
              size="small"
              clickable
              color={hideVm172 ? 'primary' : 'default'}
              variant={hideVm172 ? 'filled' : 'outlined'}
              label="Скрыть 172/VM"
              onClick={() => setHideVm172((prev) => !prev)}
              sx={{ height: 28 }}
            />
            <Chip
              size="small"
              clickable
              color={hiddenOnly ? 'warning' : 'default'}
              variant={hiddenOnly ? 'filled' : 'outlined'}
              label="Архив"
              onClick={() => setHiddenOnly((prev) => !prev)}
              sx={{ height: 28 }}
            />
          </Stack>
        </Grid>
      </Grid>
    </Paper>
  );

  const tilesContent = (
    <Stack spacing={1.5}>
      {grouped.map((branchGroup) => (
        <Paper key={branchGroup.branchName} variant="outlined" sx={{ p: 1.2 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 1 }}>{branchGroup.branchName}</Typography>
          <Stack spacing={1}>
            {branchGroup.locations.map((locationGroup) => {
              const locationKey = `${branchGroup.branchName}__${locationGroup.locationName}`;
              const collapsed = expandedLocations[locationKey] === false;
              return (
                <Paper key={locationKey} variant="outlined" sx={{ p: 1 }}>
                  <Box
                    component="button"
                    type="button"
                    aria-expanded={!collapsed}
                    onClick={() => toggleLocationGroup(branchGroup.branchName, locationGroup.locationName)}
                    sx={{
                      display: 'flex',
                      width: '100%',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      cursor: 'pointer',
                      userSelect: 'none',
                      border: 0,
                      bgcolor: 'transparent',
                      p: 0,
                      font: 'inherit',
                      color: 'inherit',
                      minHeight: 36,
                      '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 },
                    }}
                  >
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                      {locationGroup.locationName}
                    </Typography>
                    <Chip size="small" label={`${locationGroup.items.length} ПК`} />
                  </Box>
                  <Collapse in={!collapsed} timeout="auto">
                    <Grid container spacing={1.2} sx={{ mt: 0.5 }}>
                      {locationGroup.items.map((pc, idx) => {
                        const cardKey = pcChangeKey(pc);
                        return (
                          <ComputerCard
                            key={cardKey !== 'host:' ? cardKey : `row-${idx}`}
                            pc={pc}
                            meta={getCardMeta(pc)}
                            unseen={hasUnseenChanges(pc)}
                            ui={ui}
                            onOpen={handleOpenComputer}
                          />
                        );
                      })}
                    </Grid>
                  </Collapse>
                </Paper>
              );
            })}
          </Stack>
        </Paper>
      ))}
    </Stack>
  );

  return (
    <MainLayout headerMode="integrated">
      <PageShell sx={{ width: '100%', pb: 2 }}>
        <PageTopBar
          title="Компьютеры"
          sx={{ mb: 1.5 }}
          actions={(
          <Box sx={{
            display: 'flex', alignItems: 'center', flexWrap: 'wrap', justifyContent: { xs: 'space-between', sm: 'flex-end' },
            gap: { xs: 0.25, sm: 0.75 }, ml: 'auto', minWidth: 0, width: { xs: '100%', sm: 'auto' },
            '& .MuiIconButton-root': { width: { xs: 44, sm: 36 }, height: { xs: 44, sm: 36 } },
            '& .MuiButtonBase-root:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 },
          }}>
            <Box sx={{ display: { xs: 'none', md: 'block' }, textAlign: 'right', mr: 1 }}>
              {canViewAllComputers && (
                <Typography variant="caption" display="block" sx={{ fontWeight: 600 }}>{showAllComputers ? 'Все базы' : 'Текущая база'}</Typography>
              )}
              {lastUpdatedAt ? (
                <Typography variant="caption" color="text.secondary" display="block">Обновлено: {formatUpdatedAgo(lastUpdatedAt)}</Typography>
              ) : null}
            </Box>
            <HardwareChanges
              items={unseenChangedPcs}
              totals={changes.totals}
              loading={loading}
              unavailable={loadError && !computers.length}
              onMark={markShownChangesSeen}
              onInspect={(pc) => { markPcChangesSeen(pc); void openComputerDetail(pc, 'system'); }}
            />
            <Tooltip title="Аналитика">
              <Button
                aria-label="Аналитика" color={analytics ? 'primary' : 'inherit'} variant={analytics ? 'contained' : 'text'} size="small"
                onClick={() => setAnalytics((prev) => !prev)} aria-pressed={analytics}
                sx={{ gap: 0.75, px: 1, minWidth: { xs: 44, sm: 36 }, minHeight: { xs: 44, sm: 36 } }}
              >
                <QueryStatsRoundedIcon fontSize="small" />{!compactHeader && 'Аналитика'}
              </Button>
            </Tooltip>
            <Tooltip title="Инструменты">
              <Button
                aria-label="Инструменты" variant="outlined" size="small" aria-haspopup="menu"
                onClick={(event) => setToolsAnchor(event.currentTarget)}
                sx={{ gap: 0.75, px: 1, minWidth: { xs: 44, sm: 36 }, minHeight: { xs: 44, sm: 36 }, color: 'text.primary' }}
              >
                <HandymanOutlinedIcon fontSize="small" />{!compactHeader && 'Инструменты'}
              </Button>
            </Tooltip>
            <Tooltip title="Обновить данные">
              <span>
                <IconButton aria-label="Обновить данные" size="small" onClick={handleManualRefresh} disabled={loading} color="primary">
                  <RefreshIcon />
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title="Настройки вида">
              <IconButton
                aria-label="Настройки вида"
                aria-haspopup="menu"
                size="small"
                onClick={(event) => setViewSettingsAnchor(event.currentTarget)}
              >
                <TuneRoundedIcon />
              </IconButton>
            </Tooltip>
            <Menu
              anchorEl={viewSettingsAnchor}
              open={Boolean(viewSettingsAnchor)}
              onClose={() => setViewSettingsAnchor(null)}
              MenuListProps={{ 'aria-label': 'Настройки вида' }}
            >
              {compactHeader && (lastUpdatedAt || canViewAllComputers) ? (
                <ListSubheader component="div" sx={{ lineHeight: 1.5, py: 0.5 }}>
                  {canViewAllComputers ? (
                    <Box component="span" display="block" sx={{ fontWeight: 600 }}>{showAllComputers ? 'Все базы' : 'Текущая база'}</Box>
                  ) : null}
                  {lastUpdatedAt ? <Box component="span" display="block">{'Обновлено: '}{formatUpdatedAgo(lastUpdatedAt)}</Box> : null}
                </ListSubheader>
              ) : null}
              {canViewAllComputers ? (
                <MenuItem onClick={() => setShowAllComputers((prev) => !prev)}>
                  <FormControlLabel
                    sx={{ m: 0, pointerEvents: 'none' }}
                    control={<Switch size="small" checked={showAllComputers} />}
                    label="Все базы"
                  />
                </MenuItem>
              ) : null}
              <MenuItem role="menuitemcheckbox" aria-checked={showDashboard} onClick={() => setShowDashboard((prev) => !prev)}>
                <Switch checked={showDashboard} size="small" tabIndex={-1} sx={{ pointerEvents: 'none' }} />
                Сводка парка
              </MenuItem>
              <MenuItem onClick={() => setShowLocation((prev) => !prev)}>
                <FormControlLabel
                  sx={{ m: 0, pointerEvents: 'none' }}
                  control={<Switch size="small" checked={showLocation} />}
                  label="Группировка по местоположению"
                />
              </MenuItem>
            </Menu>
            <Menu
              anchorEl={toolsAnchor}
              open={Boolean(toolsAnchor)}
              onClose={() => setToolsAnchor(null)}
              MenuListProps={{ 'aria-label': 'Инструменты' }}
            >
              <MenuItem onClick={() => { setToolsAnchor(null); setSoftwareSearchOpen(true); }}>Поиск ПО</MenuItem>
              <MenuItem onClick={() => { setToolsAnchor(null); setUsbSearchOpen(true); }}>Поиск USB</MenuItem>
              <MenuItem onClick={() => { setToolsAnchor(null); setFleetHealthOpen(true); }}>Панель парка</MenuItem>
            </Menu>
          </Box>
          )}
        />


        {fleetSummaryError && !fleetSummary ? (
          <Alert severity="warning" sx={{ mb: 1.5 }}>Сводка парка временно недоступна — счётчики не показаны.</Alert>
        ) : null}

        <FleetWorkspace
          computers={filtered}
          lastUpdatedAt={lastUpdatedAt}
          summary={fleetSummary}
          catalog={updateCatalog}
          summaryLoading={fleetSummaryLoading}
          loading={loading}
          refreshing={refreshing || searchDebouncePending}
          loadError={loadError}
          staleError={staleError}
          onRetry={() => load({ withLoader: true, silent: false, append: false, offset: 0, limit: COMPUTERS_PAGE_SIZE })}
          searchMeta={searchMeta}
          loadingMore={loadingMore}
          onLoadMore={() => { void handleLoadMore(); }}
          quick={quick}
          onQuickChange={(key) => {
            if (key !== 'desktop_missing' && UPDATE_QUICK_KEYS.includes(key) && !updateTargetsReady) return;
            setQuick(key);
          }}
          q={q}
          onQueryChange={setQ}
          onQueryKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            const normalized = normalizeComputersSearchInput(e.currentTarget.value);
            if (!normalized) return;
            setDebouncedQuery(normalized);
          }}
          onQueryPaste={(e) => {
            const pasted = e.clipboardData?.getData('text');
            if (pasted == null) return;
            e.preventDefault();
            setQ(normalizeComputersSearchInput(pasted));
          }}
          filtersOpen={filtersOpen}
          onToggleFilters={() => setFiltersOpen((prev) => !prev)}
          activeFilterCount={activeFilterCount}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          columns={columns}
          onColumnsChange={handleColumnsChange}
          analyticsOpen={analytics}
          analyticsNode={<FleetAnalytics summary={fleetSummary} changes={changes} />}
          filterPanel={filterPanelNode}
          tiles={tilesContent}
          branch={branch}
          onBranchChange={setBranch}
          room={room}
          onRoomChange={setRoom}
          hiddenOnly={hiddenOnly}
          activeChips={{ node: activeChipsNode, toggleArchive: () => setHiddenOnly((prev) => !prev) }}
          hideVm172={hideVm172}
          onShowVm={() => setHideVm172(false)}
          onOpen={handleOpenComputer}
          onOpenSection={handleOpenSection}
          onResetFilters={handleResetFilters}
          scope={scope}
          canReadScan={hasPermission('scan.read')}
          canManageComputers={canManageComputers}
          showDashboard={showDashboard}
        />

        {selected ? (
          <ComputerDrawer
            key={`${scope}:${pcChangeKey(selected)}`}
            open={open}
            pc={selected}
            status={<ComputerStatus status={selected.status} />}
            ip={resolvePcIp(selected)}
            branch={selected.branch_name || ''}
            inventoryNo={selected.inventory_inv_no || ''}
            backTo={backTo}
            onClose={closeDetail}
            loading={detailLoading}
            error={detailError}
            onRetry={() => openComputerDetail(selected, activeSection)}
            active={activeSection}
            onTabChange={handleTabChange}
            actions={canManageComputers ? {
              archived: Boolean(selected.is_hidden || selected.hidden_at || hiddenOnly),
              busy: hideActionLoading,
              onArchive: selected.is_hidden || selected.hidden_at || hiddenOnly ? handleUnhideSelected : handleHideSelected,
              onDelete: handleDeleteSelected,
            } : null}
            overview={overviewBody}
            system={systemBody}
            files={filesBody}
            software={!detailLoading && <ComputerSoftwareList key={selected.mac_address} software={selected.software_inventory} history={selected.software_history} />}
            security={!detailLoading && (
              <>
                {canManageComputers && (
                  <AccountPolicyPanel key={selected.mac_address} snapshot={selected.windows_accounts}
                    skipped={selected.agent_runtime?.collector_skipped?.windows_accounts}
                    fullAt={selected.last_full_snapshot_at} />
                )}
                <ComputerSecurityPanel security={selected.security} agentRuntime={selected.agent_runtime} />
              </>
            )}
            agent={agentBody}
          />
        ) : null}
        {softwareSearchOpen !== null && (
          <React.Suspense fallback={<LinearProgress aria-label="Загрузка инструмента" />}>
            <SoftwareFleetSearchDialog
              open={softwareSearchOpen}
              onClose={() => setSoftwareSearchOpen(false)}
              scope={scope}
              canCatalog={user?.role === 'admin' && hasPermission('scan.read')}
            />
          </React.Suspense>
        )}
        {usbSearchOpen !== null && (
          <React.Suspense fallback={<LinearProgress aria-label="Загрузка инструмента" />}>
            <UsbFleetSearchDialog
              open={usbSearchOpen}
              onClose={() => setUsbSearchOpen(false)}
              scope={scope}
            />
          </React.Suspense>
        )}
        {fleetHealthOpen !== null && (
          <React.Suspense fallback={<LinearProgress aria-label="Загрузка инструмента" />}>
            <FleetHealthDialog
              open={fleetHealthOpen}
              onClose={() => setFleetHealthOpen(false)}
              scope={scope}
              onOpenComputer={(pc) => {
                setFleetHealthOpen(false);
                pinnedKeyRef.current = pcChangeKey(pc);
                handleOpenComputer(pc);
              }}
            />
          </React.Suspense>
        )}
      </PageShell>
    </MainLayout>
  );
}

export default function Computers() {
  const { user } = useAuth();
  const [generation, bump] = React.useReducer((n) => n + 1, 0);
  useEffect(() => {
    const changed = (e) => { if (e.type !== 'storage' || e.key === 'selected_database') bump(); };
    window.addEventListener('database-changed', changed);
    window.addEventListener('storage', changed);
    return () => {
      window.removeEventListener('database-changed', changed);
      window.removeEventListener('storage', changed);
    };
  }, []);
  return <ComputersWorkspace key={`${user?.id}:${generation}`} />;
}
