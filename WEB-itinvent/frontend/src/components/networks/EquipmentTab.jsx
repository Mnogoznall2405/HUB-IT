import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Button,
  Card,
  CardActionArea,
  Checkbox,
  Chip,
  CircularProgress,
  Collapse,
  Divider,
  IconButton,
  ListItemText,
  Menu,
  MenuItem,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TableSortLabel,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import AddIcon from '@mui/icons-material/Add';
import CheckIcon from '@mui/icons-material/Check';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DownloadIcon from '@mui/icons-material/Download';
import EditIcon from '@mui/icons-material/Edit';
import LocationOnIcon from '@mui/icons-material/LocationOn';
import TuneIcon from '@mui/icons-material/Tune';
import ViewColumnIcon from '@mui/icons-material/ViewColumn';
import { filterPortsByOccupancy, sortPortsByColumn } from '../../pages/networks/networkResolution';
import {
  buildOfficeUiTokens,
  getOfficeActionTraySx,
  getOfficeEmptyStateSx,
  getOfficeListRowSx,
  getOfficePanelSx,
} from '../../theme/officeUiTokens';
import { useVirtualizedTableWindow } from './useVirtualizedTableWindow';

const COL = {
  asw: { w: 120, label: 'ASW' },
  port: { w: 90, label: 'PORT' },
  pp: { w: 90, label: 'PORT P/P' },
  location: { w: 135, label: 'Помещение' },
  vlan: { w: 65, label: 'VLAN' },
  name: { w: 180, label: 'Имя устройства' },
  ip: { w: 135, label: 'IP-адрес' },
  mac: { w: 190, label: 'MAC-адрес' },
  fio: { w: 180, label: 'ФИО' },
  actions: { w: 80, label: '' },
};

const TABLE_SETTINGS_KEY = 'hubit.networks.equipment-table.v1';
const DATA_COLUMN_KEYS = Object.keys(COL).filter((key) => key !== 'actions');
const DEFAULT_TABLE_SETTINGS = {
  occupancy: 'all',
  sortKey: null,
  sortDirection: 'asc',
  density: 'comfortable',
  visibleColumns: Object.fromEntries(DATA_COLUMN_KEYS.map((key) => [key, true])),
};

function readTableSettings() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TABLE_SETTINGS_KEY) || 'null') || {};
    const visibleColumns = Object.fromEntries(
      DATA_COLUMN_KEYS.map((key) => [key, parsed.visibleColumns?.[key] !== false]),
    );
    if (!Object.values(visibleColumns).some(Boolean)) {
      Object.assign(visibleColumns, DEFAULT_TABLE_SETTINGS.visibleColumns);
    }
    return {
      occupancy: ['all', 'occupied', 'free'].includes(parsed.occupancy) ? parsed.occupancy : 'all',
      sortKey: DATA_COLUMN_KEYS.includes(parsed.sortKey) ? parsed.sortKey : null,
      sortDirection: parsed.sortDirection === 'desc' ? 'desc' : 'asc',
      density: parsed.density === 'compact' ? 'compact' : 'comfortable',
      visibleColumns,
    };
  } catch {
    return DEFAULT_TABLE_SETTINGS;
  }
}

const TABLE_VIRTUALIZE_THRESHOLD = 120;
const TABLE_OVERSCAN_PX = 360;
// Mobile cards are much heavier than table rows; render them in chunks with a
// "Показать ещё" footer instead of mounting thousands of Card nodes at once.
const MOBILE_CARD_RENDER_CHUNK = 100;
const LINE_H = 24;
const ROW_PAD = 20;
const MIN_ROW_H = 48;
const CELL_PAD_X = 24;
const MONO_CHAR_W = 7.5;
const TEXT_CHAR_W = 8;
// Spreadsheet formula injection: a cell beginning with = + - @ (or tab/CR)
// is evaluated by Excel/Calc. Neutralize with a leading apostrophe; quote
// every field so embedded delimiters/newlines cannot shift columns.
const csvCell = (value) => {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};

const TABLE_CONTAINER_MAX_HEIGHT = {
  xs: 'min(60vh, 520px)',
  md: 'calc(100vh - 320px)',
};

function splitValues(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/\n|(?:\s{2,})/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function splitBySpace(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/\s+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function estimateVisualLines(values, colWidth, charWidth) {
  if (!values.length) return 1;
  const charsPerLine = Math.max(1, Math.floor((colWidth - CELL_PAD_X) / charWidth));
  return values.reduce((total, value) => total + Math.max(1, Math.ceil(value.length / charsPerLine)), 0);
}

function resolveColumnWidth(columnWidths, key) {
  const value = columnWidths?.[key];
  return Number(value?.w || value || 0);
}

function densityMetrics(density) {
  return density === 'compact'
    ? { lineH: 19, rowPad: 10, minRowH: 34, cellPy: 0.35 }
    : { lineH: LINE_H, rowPad: ROW_PAD, minRowH: MIN_ROW_H, cellPy: 0.75 };
}

export function calcRowHeight(port, columnWidths, density = 'comfortable', visibleColumnKeys = null) {
  const metrics = densityMetrics(density);
  const copyReserve = density === 'compact' ? 30 : 34;
  const copyableWidth = (key) => Math.max(40, resolveColumnWidth(columnWidths, key) - copyReserve);
  const isVisible = (key) => !visibleColumnKeys || visibleColumnKeys.includes(key);
  const lineCounts = [];
  if (isVisible('ip')) lineCounts.push(estimateVisualLines(splitBySpace(port.endpoint_ip_raw), copyableWidth('ip'), MONO_CHAR_W));
  if (isVisible('mac')) lineCounts.push(estimateVisualLines(splitBySpace(port.endpoint_mac_raw), copyableWidth('mac'), MONO_CHAR_W));
  if (isVisible('name')) lineCounts.push(estimateVisualLines(splitBySpace(port.endpoint_name_raw), copyableWidth('name'), TEXT_CHAR_W));
  if (isVisible('fio')) lineCounts.push(estimateVisualLines(splitValues(port.fio), copyableWidth('fio'), TEXT_CHAR_W));
  return Math.max(metrics.minRowH, Math.max(...lineCounts, 1) * metrics.lineH + metrics.rowPad);
}

function MonoLine({ value, dense = false }) {
  if (!value) return null;
  return (
    <Typography
      variant="body2"
      sx={{
        fontFamily: 'monospace',
        fontSize: '0.78rem',
        lineHeight: `${dense ? 19 : LINE_H}px`,
        wordBreak: 'break-all',
      }}
    >
      {value}
    </Typography>
  );
}

function TextLine({ value, bold = false, color, dense = false }) {
  if (!value) return null;
  return (
    <Typography
      variant="body2"
      sx={{
        fontWeight: bold ? 600 : 400,
        fontSize: '0.875rem',
        lineHeight: `${dense ? 19 : LINE_H}px`,
        color,
        wordBreak: 'break-word',
      }}
    >
      {value}
    </Typography>
  );
}

function CopyValueButton({ value, dense = false }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
  }, []);

  if (!String(value || '').trim()) return null;

  const handleCopy = async (event) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(String(value));
      setCopied(true);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard may be unavailable in insecure or locked-down browser contexts.
    }
  };

  return (
    <Tooltip title={copied ? 'Скопировано' : 'Копировать'}>
      <IconButton
        size="small"
        aria-label="Копировать значение"
        onClick={handleCopy}
        sx={{
          width: dense ? 22 : 26,
          height: dense ? 22 : 26,
          flexShrink: 0,
          opacity: 0,
          transition: 'opacity 120ms ease-out',
          '.MuiTableRow-root:hover &, .MuiTableRow-root:focus-within &, &:focus-visible': { opacity: 0.9 },
          '@media (hover: none)': { opacity: 0.55 },
        }}
      >
        {copied ? <CheckIcon sx={{ fontSize: dense ? 13 : 15, color: 'success.main' }} /> : <ContentCopyIcon sx={{ fontSize: dense ? 13 : 15 }} />}
      </IconButton>
    </Tooltip>
  );
}

function CopyableCell({ value, dense, children }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.25 }}>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
      <CopyValueButton value={value} dense={dense} />
    </Box>
  );
}

function PortCellValue({ columnKey, port, selectedDevice, dense }) {
  const ips = splitBySpace(port.endpoint_ip_raw);
  const macs = splitBySpace(port.endpoint_mac_raw);
  const names = splitBySpace(port.endpoint_name_raw);
  const fios = splitValues(port.fio);

  if (columnKey === 'asw') return <TextLine dense={dense} bold value={port.device_code || selectedDevice?.device_code || '-'} />;
  if (columnKey === 'port') return <MonoLine dense={dense} value={port.port_name || '-'} />;
  if (columnKey === 'pp') return <TextLine dense={dense} bold color="primary.main" value={port.patch_panel_port || '-'} />;
  if (columnKey === 'location') return <TextLine dense={dense} value={port.location_code || '-'} />;
  if (columnKey === 'vlan') return <TextLine dense={dense} color={port.vlan_raw ? 'text.secondary' : undefined} value={port.vlan_raw || '-'} />;
  if (columnKey === 'name') {
    return (
      <CopyableCell value={port.endpoint_name_raw} dense={dense}>
        {names.length > 0
          ? names.map((name) => <TextLine dense={dense} key={`${port.id}-name-${name}`} value={name} />)
          : <TextLine dense={dense} value="-" />}
      </CopyableCell>
    );
  }
  if (columnKey === 'ip') {
    return (
      <CopyableCell value={port.endpoint_ip_raw} dense={dense}>
        {ips.length > 0
          ? ips.map((ip) => <MonoLine dense={dense} key={`${port.id}-ip-${ip}`} value={ip} />)
          : <MonoLine dense={dense} value="-" />}
      </CopyableCell>
    );
  }
  if (columnKey === 'mac') {
    return (
      <CopyableCell value={port.endpoint_mac_raw} dense={dense}>
        {macs.length > 0
          ? macs.map((mac) => <MonoLine dense={dense} key={`${port.id}-mac-${mac}`} value={mac} />)
          : <MonoLine dense={dense} value="-" />}
      </CopyableCell>
    );
  }
  return (
    <CopyableCell value={port.fio} dense={dense}>
      {fios.length > 0
        ? fios.map((fio) => <TextLine dense={dense} key={`${port.id}-fio-${fio}`} value={fio} />)
        : <TextLine dense={dense} value="-" />}
    </CopyableCell>
  );
}

export default function EquipmentTab({
  isMobile,
  canEdit,
  isBranchWidePortSearch,
  selectedBranch,
  devices,
  devicePortCounts,
  selectedDeviceId,
  selectedDevice,
  matchedDeviceIds,
  matchedDevicePortCount,
  portSearch,
  setPortSearch,
  displayedPorts,
  branchPortLoading,
  editingPortId,
  openCreateDeviceDialog,
  openEditDeviceDialog,
  setSelectedDeviceId,
  setDeviceChipRef,
  handlePortRowClick,
  showPortOnMap,
  selectedPortId = null,
  startEditPort,
  scrollToPortTarget = null,
}) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const [tableSettings, setTableSettings] = useState(readTableSettings);
  const [columnsMenuAnchor, setColumnsMenuAnchor] = useState(null);
  const [mobileTableControlsOpen, setMobileTableControlsOpen] = useState(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(TABLE_SETTINGS_KEY, JSON.stringify(tableSettings));
    } catch {
      // Настройки таблицы не критичны для работы модуля.
    }
  }, [tableSettings]);

  const updateTableSettings = useCallback((patch) => {
    setTableSettings((previous) => ({ ...previous, ...patch }));
  }, []);

  const activeDataColumnKeys = useMemo(
    () => DATA_COLUMN_KEYS.filter((key) => tableSettings.visibleColumns[key] !== false),
    [tableSettings.visibleColumns],
  );
  const dataColumnsWidth = activeDataColumnKeys.reduce((sum, key) => sum + COL[key].w, 0);
  // The actions column renders for read-only users too: «show on map» is
  // a read operation; only the edit button stays behind canEdit.
  const tableMinWidth = dataColumnsWidth + COL.actions.w;
  const visibleColumnCount = activeDataColumnKeys.length + 1;
  const density = densityMetrics(tableSettings.density);
  const processedPorts = useMemo(
    () => sortPortsByColumn(
      filterPortsByOccupancy(displayedPorts, tableSettings.occupancy),
      tableSettings.sortKey,
      tableSettings.sortDirection,
    ),
    [displayedPorts, tableSettings.occupancy, tableSettings.sortDirection, tableSettings.sortKey],
  );
  const useVirtualization = processedPorts.length >= TABLE_VIRTUALIZE_THRESHOLD;

  const handleSortColumn = useCallback((key) => {
    setTableSettings((previous) => {
      if (previous.sortKey !== key) {
        return { ...previous, sortKey: key, sortDirection: 'asc' };
      }
      if (previous.sortDirection === 'asc') {
        return { ...previous, sortDirection: 'desc' };
      }
      return { ...previous, sortKey: null, sortDirection: 'asc' };
    });
  }, []);

  const toggleColumn = useCallback((key) => {
    setTableSettings((previous) => {
      const currentlyVisible = previous.visibleColumns[key] !== false;
      const visibleCount = DATA_COLUMN_KEYS.filter((columnKey) => previous.visibleColumns[columnKey] !== false).length;
      if (currentlyVisible && visibleCount <= 1) return previous;
      return {
        ...previous,
        visibleColumns: { ...previous.visibleColumns, [key]: !currentlyVisible },
      };
    });
  }, []);

  const handleExportCSV = useCallback(() => {
    if (!processedPorts?.length) return;
    const headers = ['ASW', 'PORT', 'PORT P/P', 'Помещение', 'VLAN', 'Имя устройства', 'IP', 'MAC', 'ФИО'];
    const rows = processedPorts.map((port) => [
      port.device_code || selectedDevice?.device_code || '',
      port.port_name || '',
      port.patch_panel_port || '',
      port.location_code || '',
      port.vlan_raw || '',
      port.endpoint_name_raw || '',
      port.endpoint_ip_raw || '',
      port.endpoint_mac_raw || '',
      port.fio || '',
    ]);
    const csv = `\uFEFF${[headers, ...rows].map((row) => row.map(csvCell).join(';')).join('\r\n')}`;
    const blobUrl = window.URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.setAttribute('href', blobUrl);
    link.setAttribute('download', `Порты_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => window.URL.revokeObjectURL(blobUrl), 60_000);
  }, [processedPorts, selectedDevice]);

  const rowHeights = useMemo(
    () => processedPorts.map((port) => calcRowHeight(port, COL, tableSettings.density, activeDataColumnKeys)),
    [activeDataColumnKeys, processedPorts, tableSettings.density],
  );
  const {
    containerRef,
    handleScroll,
    scrollToIndex,
    startIndex,
    endIndex,
    topSpacerHeight,
    bottomSpacerHeight,
  } = useVirtualizedTableWindow({
    itemHeights: rowHeights,
    enabled: useVirtualization,
    overscanPx: TABLE_OVERSCAN_PX,
  });

  // External selection (unified search, deep link) must reveal the row —
  // otherwise the object is shown in the details panel but the user never
  // sees it in the table context of neighboring ports.
  const lastScrolledTargetRef = useRef(null);
  useEffect(() => {
    if (!scrollToPortTarget?.id) return;
    if (lastScrolledTargetRef.current === scrollToPortTarget) return;
    const index = processedPorts.findIndex((port) => Number(port.id) === Number(scrollToPortTarget.id));
    if (index < 0) return;
    lastScrolledTargetRef.current = scrollToPortTarget;
    // Defer until the virtual window has committed its current slice.
    const timeoutId = window.setTimeout(() => scrollToIndex(index), 60);
    return () => window.clearTimeout(timeoutId);
  }, [processedPorts, scrollToIndex, scrollToPortTarget]);

  const visiblePorts = useMemo(
    () => (useVirtualization ? processedPorts.slice(startIndex, endIndex) : processedPorts),
    [processedPorts, endIndex, startIndex, useVirtualization],
  );

  const [mobilePortLimit, setMobilePortLimit] = useState(MOBILE_CARD_RENDER_CHUNK);
  useEffect(() => { setMobilePortLimit(MOBILE_CARD_RENDER_CHUNK); }, [processedPorts]);
  const mobilePorts = processedPorts.length > mobilePortLimit
    ? processedPorts.slice(0, mobilePortLimit)
    : processedPorts;

  const baseHeadCellSx = {
    py: 1,
    fontWeight: 700,
    letterSpacing: '0.05em',
    textTransform: 'uppercase',
    color: 'text.secondary',
    fontSize: '0.68rem',
    borderBottomColor: ui.borderStrong,
    bgcolor: ui.headerBandBg,
  };

  const baseBodyCellSx = {
    px: tableSettings.density === 'compact' ? 1 : 1.5,
    py: density.cellPy,
    verticalAlign: 'top',
    borderBottomColor: ui.borderSoft,
  };

  return (
    <>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, height: '100%', minHeight: 0 }}>
        <Paper elevation={0} sx={getOfficePanelSx(ui, {
          width: '100%',
          flexShrink: 0,
          p: isMobile ? 0.8 : 1,
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          bgcolor: 'transparent',
          border: 'none',
          borderBottom: '1px solid',
          borderColor: ui.borderSoft,
          borderRadius: 0,
          boxShadow: 'none',
        })}>
          <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mr: 0.8, flexShrink: 0 }}>
            <Typography variant={isMobile ? 'caption' : 'subtitle2'} color="text.secondary">
              Устройства: {devices.length}
            </Typography>
            {canEdit && (
              <IconButton size="small" aria-label="Добавить устройство" onClick={openCreateDeviceDialog} color="primary">
                <AddIcon fontSize="small" />
              </IconButton>
            )}
          </Stack>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            {devices.length === 0 ? (
              <Box sx={getOfficeEmptyStateSx(ui, { p: 1.2 })}>
                <Typography variant="body2" color="text.secondary">Нет устройств.</Typography>
              </Box>
            ) : (
              <Box sx={{ display: 'flex', overflowX: 'auto', gap: 0.8, pb: 0.5 }}>
                <Chip
                  label="Все устройства"
                  variant={selectedDeviceId === null ? 'filled' : 'outlined'}
                  color={selectedDeviceId === null ? 'primary' : 'default'}
                  onClick={() => setSelectedDeviceId(null)}
                  sx={{ borderRadius: 1 }}
                />
                {devices.map((device) => {
                  const isSelected = selectedDeviceId === device.id;
                  const portCount = devicePortCounts.get(device.id) || 0;
                  const label = `${device.device_code} (${portCount})`;
                  const isMatched = isBranchWidePortSearch && matchedDeviceIds.has(device.id);
                  const matchCount = matchedDevicePortCount.get(device.id) || 0;

                  let chipColor = 'default';
                  if (isSelected) chipColor = 'primary';
                  else if (isMatched) chipColor = 'warning';

                  return (
                    <Chip
                      key={device.id}
                      label={isMatched && !isSelected ? `${label} [найдено: ${matchCount}]` : label}
                      variant="outlined"
                      color={chipColor}
                      onClick={() => setSelectedDeviceId(device.id)}
                      ref={(node) => setDeviceChipRef?.(device.id, node)}
                      sx={{
                        borderRadius: 1,
                        ...(isSelected ? {
                          bgcolor: ui.selectedBg,
                          borderColor: ui.selectedBorder,
                          fontWeight: 600,
                          // The primary-color outlined label on the soft
                          // selected fill was unreadable (solid blue pill) —
                          // pin the label to the theme text color instead.
                          color: 'text.primary',
                          '& .MuiChip-label': { color: 'text.primary' },
                        } : {}),
                      }}
                    />
                  );
                })}
              </Box>
            )}
          </Box>
        </Paper>

        <Box sx={{ flexGrow: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <Paper elevation={0} sx={getOfficeActionTraySx(ui, {
            p: isMobile ? 0.8 : 1,
            mb: 0.5,
            bgcolor: 'transparent',
            border: 'none',
            borderBottom: '1px solid',
            borderColor: ui.borderSoft,
            borderRadius: 0,
          })}>
            <Stack direction="row" spacing={0.8} useFlexGap flexWrap="wrap" alignItems="center">
              {!isMobile && (
                <Typography variant="subtitle2" sx={{ whiteSpace: 'nowrap' }}>
                  {selectedDeviceId === null ? 'Все порты' : `Порты: ${selectedDevice?.device_code || ''}`}
                  {' · '}{processedPorts.length}/{displayedPorts.length}
                </Typography>
              )}
              <TextField
                size="small"
                placeholder={isMobile ? 'Фильтр таблицы…' : 'Фильтр таблицы: порт / розетка / IP / MAC / ФИО'}
                value={portSearch}
                onChange={(event) => setPortSearch(event.target.value)}
                sx={{ bgcolor: ui.actionBg, flex: '1 1 320px', minWidth: { xs: '100%', sm: 260 } }}
              />
              {branchPortLoading && <CircularProgress size={18} aria-label="Загрузка портов" />}
              <ToggleButtonGroup
                size="small"
                exclusive
                value={tableSettings.occupancy}
                onChange={(_, value) => value && updateTableSettings({ occupancy: value })}
                aria-label="Фильтр занятости портов"
              >
                <ToggleButton value="all">Все</ToggleButton>
                <ToggleButton value="occupied">Занятые</ToggleButton>
                <ToggleButton value="free">Свободные</ToggleButton>
              </ToggleButtonGroup>
              {isMobile && (
                <Tooltip title={mobileTableControlsOpen ? 'Скрыть настройки таблицы' : 'Настройки таблицы'}>
                  <IconButton
                    size="small"
                    aria-label={mobileTableControlsOpen ? 'Скрыть настройки таблицы' : 'Показать настройки таблицы'}
                    aria-expanded={mobileTableControlsOpen}
                    onClick={() => setMobileTableControlsOpen((value) => !value)}
                  >
                    <TuneIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              )}
              {!isMobile && (
                <ToggleButtonGroup
                  size="small"
                  exclusive
                  value={tableSettings.density}
                  onChange={(_, value) => value && updateTableSettings({ density: value })}
                  aria-label="Плотность таблицы"
                >
                  <ToggleButton value="comfortable">Обычная</ToggleButton>
                  <ToggleButton value="compact">Компактная</ToggleButton>
                </ToggleButtonGroup>
              )}
              {!isMobile && (
                <>
                  <Tooltip title="Видимость столбцов">
                    <IconButton size="small" aria-label="Настроить видимость столбцов" onClick={(event) => setColumnsMenuAnchor(event.currentTarget)}>
                      <ViewColumnIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                  <Tooltip title={`Скачать CSV (${processedPorts?.length || 0})`}>
                    <span>
                      <IconButton size="small" aria-label="Скачать CSV" onClick={handleExportCSV} disabled={!processedPorts?.length}>
                        <DownloadIcon fontSize="small" />
                      </IconButton>
                    </span>
                  </Tooltip>
                  {canEdit && selectedDeviceId !== null && (
                    <Tooltip title="Изменить устройство">
                      <IconButton size="small" color="primary" aria-label="Изменить устройство" onClick={() => openEditDeviceDialog(selectedDevice)}>
                        <EditIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  )}
                </>
              )}
            </Stack>
            {isMobile && (
              <Collapse in={mobileTableControlsOpen}>
                <Stack direction="row" spacing={0.8} useFlexGap flexWrap="wrap" alignItems="center" sx={{ mt: 0.8 }}>
                  <Tooltip title={`Скачать CSV (${processedPorts?.length || 0})`}>
                    <span>
                      <IconButton size="small" aria-label="Скачать CSV" onClick={handleExportCSV} disabled={!processedPorts?.length}>
                        <DownloadIcon fontSize="small" />
                      </IconButton>
                    </span>
                  </Tooltip>
                  {canEdit && selectedDeviceId !== null && (
                    <Tooltip title="Изменить устройство">
                      <IconButton size="small" color="primary" aria-label="Изменить устройство" onClick={() => openEditDeviceDialog(selectedDevice)}>
                        <EditIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  )}
                </Stack>
              </Collapse>
            )}
            <Menu anchorEl={columnsMenuAnchor} open={Boolean(columnsMenuAnchor)} onClose={() => setColumnsMenuAnchor(null)}>
              {DATA_COLUMN_KEYS.map((key) => (
                <MenuItem key={key} dense onClick={() => toggleColumn(key)}>
                  <Checkbox size="small" checked={tableSettings.visibleColumns[key] !== false} />
                  <ListItemText primary={COL[key].label} />
                </MenuItem>
              ))}
              <Divider />
              <MenuItem dense onClick={() => updateTableSettings({ visibleColumns: DEFAULT_TABLE_SETTINGS.visibleColumns })}>
                <ListItemText primary="Показать все столбцы" />
              </MenuItem>
            </Menu>
          </Paper>

          <Paper
            elevation={0}
            sx={getOfficePanelSx(ui, {
              flexGrow: 1,
              mb: 0,
              pb: 0,
              minHeight: 0,
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
              borderRadius: 0,
              boxShadow: 'none',
            })}
          >
            {branchPortLoading && processedPorts.length === 0 ? (
              <Box sx={{ p: 2 }}>
                <Box sx={{ ...getOfficeEmptyStateSx(ui, { p: 2, textAlign: 'center' }) }}>
                  <Typography variant="body2" color="text.secondary">Загрузка портов...</Typography>
                </Box>
              </Box>
            ) : processedPorts.length === 0 ? (
              <Box sx={{ p: 2 }}>
                <Box sx={{ ...getOfficeEmptyStateSx(ui, { p: 2, textAlign: 'center' }) }}>
                  <Typography variant="body2" color="text.secondary">Порты не найдены.</Typography>
                </Box>
              </Box>
            ) : isMobile ? (
              <Box
                sx={{
                  px: 1,
                  py: 0.5,
                }}
              >
                <Stack spacing={0.8}>
                  {mobilePorts.map((port) => {
                    const isEditing = Number(editingPortId) === Number(port.id);
                    const isSelected = Number(selectedPortId) === Number(port.id);
                    const ips = splitBySpace(port.endpoint_ip_raw);
                    const macs = splitBySpace(port.endpoint_mac_raw);
                    const fios = splitValues(port.fio);
                    const hasData = ips.length > 0 || macs.length > 0 || fios.length > 0;

                    return (
                      <Card
                        key={port.id}
                        variant="outlined"
                        sx={{
                          borderColor: isEditing || isSelected ? 'primary.main' : ui.borderSoft,
                          bgcolor: isEditing || isSelected ? ui.selectedBg : ui.panelSolid,
                          transition: 'border-color 0.15s',
                        }}
                      >
                        {/* Кнопка правки — sibling, не внутри <button> CardActionArea. */}
                        <Stack direction="row" alignItems="stretch">
                          <CardActionArea
                            onClick={(event) => handlePortRowClick(port, event)}
                            sx={{ p: 1.2, flex: 1, minWidth: 0 }}
                          >
                            <Box sx={{ minWidth: 0 }}>
                              <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 0.3 }}>
                                <Typography variant="body2" sx={{ fontWeight: 700, color: 'primary.main', fontFamily: 'monospace', fontSize: '0.9rem' }}>
                                  {port.patch_panel_port
                                    || `${port.device_code || selectedDevice?.device_code || '—'}${port.port_name ? ` · ${port.port_name}` : ''}`}
                                </Typography>
                                {port.patch_panel_port ? (
                                  <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace' }}>
                                    {port.device_code || selectedDevice?.device_code || ''}
                                    {port.port_name ? ` · ${port.port_name}` : ''}
                                  </Typography>
                                ) : null}
                              </Stack>
                              {port.location_code && (
                                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                                  📍 {port.location_code}{port.vlan_raw ? ` · VLAN ${port.vlan_raw}` : ''}
                                </Typography>
                              )}
                              {hasData && (
                                <Stack spacing={0} sx={{ mt: 0.4 }}>
                                  {ips.length > 0 && (
                                    <Typography variant="caption" sx={{ fontFamily: 'monospace', color: 'text.secondary' }}>
                                      🌐 {ips.join(' · ')}
                                    </Typography>
                                  )}
                                  {macs.length > 0 && (
                                    <Typography variant="caption" sx={{ fontFamily: 'monospace', color: 'text.secondary', fontSize: '0.7rem' }}>
                                      💻 {macs.join(' · ')}
                                    </Typography>
                                  )}
                                  {fios.length > 0 && (
                                    <Typography variant="caption" color="text.secondary">
                                      👤 {fios.join(', ')}
                                    </Typography>
                                  )}
                                </Stack>
                              )}
                            </Box>
                          </CardActionArea>
                          {canEdit && (
                            <IconButton
                              size="small"
                              color="primary"
                              aria-label={`Изменить порт ${port.port_name || port.patch_panel_port || port.id}`}
                              onClick={(event) => {
                                event.stopPropagation();
                                startEditPort(port, event);
                              }}
                              sx={{ alignSelf: 'center', mr: 0.5, flexShrink: 0, minWidth: 36, minHeight: 36 }}
                            >
                              <EditIcon sx={{ fontSize: 18 }} />
                            </IconButton>
                          )}
                        </Stack>
                      </Card>
                    );
                  })}
                </Stack>
                {processedPorts.length > mobilePorts.length ? (
                  <Button
                    size="small"
                    onClick={() => setMobilePortLimit((limit) => limit + MOBILE_CARD_RENDER_CHUNK)}
                    sx={{ mt: 1, alignSelf: 'center', textTransform: 'none' }}
                  >
                    {`Показать ещё ${Math.min(MOBILE_CARD_RENDER_CHUNK, processedPorts.length - mobilePorts.length)} из ${processedPorts.length - mobilePorts.length}`}
                  </Button>
                ) : null}
              </Box>
            ) : (
              <TableContainer
                ref={containerRef}
                onScroll={handleScroll}
                sx={{
                  flexGrow: 1,
                  minHeight: 0,
                  maxHeight: TABLE_CONTAINER_MAX_HEIGHT,
                  overflowY: 'scroll',
                  overflowX: 'auto',
                  scrollbarGutter: 'stable both-edges',
                  WebkitOverflowScrolling: 'touch',
                }}
              >
                <Table stickyHeader size="small" sx={{ minWidth: tableMinWidth, width: `max(100%, ${tableMinWidth}px)`, tableLayout: 'fixed' }}>
                  <TableHead>
                    <TableRow>
                      {activeDataColumnKeys.map((key) => (
                        <TableCell key={key} sx={{ ...baseHeadCellSx, width: COL[key].w }}>
                          <TableSortLabel
                            active={tableSettings.sortKey === key}
                            direction={tableSettings.sortKey === key ? tableSettings.sortDirection : 'asc'}
                            onClick={() => handleSortColumn(key)}
                          >
                            {COL[key].label}
                          </TableSortLabel>
                        </TableCell>
                      ))}
                      <TableCell sx={{ ...baseHeadCellSx, width: COL.actions.w }} />
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {useVirtualization && topSpacerHeight > 0 && (
                      <TableRow>
                        <TableCell colSpan={visibleColumnCount} sx={{ p: 0, borderBottom: 'none', height: `${topSpacerHeight}px` }} />
                      </TableRow>
                    )}

                    {visiblePorts.map((port) => {
                      const isEditing = Number(editingPortId) === Number(port.id);
                      const isSelected = Number(selectedPortId) === Number(port.id);

                      return (
                        <TableRow
                          key={port.id}
                          hover
                          selected={isEditing || isSelected}
                          onClick={(event) => handlePortRowClick(port, event)}
                          sx={{
                            cursor: 'pointer',
                            ...getOfficeListRowSx(ui, theme, {
                              selected: isEditing || isSelected,
                              accentColor: theme.palette.primary.main,
                            }),
                          }}
                        >
                          {activeDataColumnKeys.map((columnKey) => (
                            <TableCell key={columnKey} sx={{ ...baseBodyCellSx, width: COL[columnKey].w }}>
                              <PortCellValue
                                columnKey={columnKey}
                                port={port}
                                selectedDevice={selectedDevice}
                                dense={tableSettings.density === 'compact'}
                              />
                            </TableCell>
                          ))}
                          {(
                            <TableCell align="center" sx={{ ...baseBodyCellSx, width: COL.actions.w, whiteSpace: 'nowrap' }}>
                              <Tooltip title="Показать на карте">
                                <IconButton
                                  size="small"
                                  aria-label={`Показать порт ${port.port_name || port.patch_panel_port || port.id} на карте`}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    showPortOnMap?.(port);
                                  }}
                                >
                                  <LocationOnIcon sx={{ fontSize: 18 }} />
                                </IconButton>
                              </Tooltip>
                              {canEdit && (
                                <Tooltip title="Изменить порт">
                                  <IconButton
                                    size="small"
                                    color="primary"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      startEditPort(port, event);
                                    }}
                                  >
                                    <EditIcon sx={{ fontSize: 18 }} />
                                  </IconButton>
                                </Tooltip>
                              )}
                            </TableCell>
                          )}
                        </TableRow>
                      );
                    })}

                    {useVirtualization && bottomSpacerHeight > 0 && (
                      <TableRow>
                        <TableCell colSpan={visibleColumnCount} sx={{ p: 0, borderBottom: 'none', height: `${bottomSpacerHeight}px` }} />
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </TableContainer>
            )}
          </Paper>
        </Box>
      </Box>

    </>
  );
}
