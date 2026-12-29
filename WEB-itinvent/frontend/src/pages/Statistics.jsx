import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  FormControl,
  Grid,
  InputLabel,
  LinearProgress,
  MenuItem,
  Select,
  Stack,
  Tab,
  Tabs,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import DownloadIcon from '@mui/icons-material/Download';
import { usePanelReveal } from '../components/brand/FlowMotion';
import MainLayout from '../components/layout/MainLayout';
import MobileShellPageHeader from '../components/layout/MobileShellPageHeader';
import PageShell from '../components/layout/PageShell';
import PageTopBar from '../components/layout/PageTopBar';
import { jsonAPI } from '../api/json_client';
import { useNotification } from '../contexts/NotificationContext';
import { useAuth } from '../contexts/AuthContext';
import { createNavigateToastAction } from '../components/feedback/toastActions';
import { buildOfficeUiTokens } from '../theme/officeUiTokens';
import { getOrFetchSWR, invalidateSWRCacheByPrefix } from '../lib/swrCache';
import PcRemainingDialog from './statistics/PcRemainingDialog';

const STATS_SWR_STALE_MS = 30_000;

const PERIOD_OPTIONS = [
  { value: 30, label: '30 дней' },
  { value: 90, label: '90 дней' },
  { value: 180, label: '180 дней' },
  { value: 365, label: '365 дней' },
];

const EMPTY_PC_STATS = {
  totals: {
    total_pc: 0,
    cleaned_pc: 0,
    remaining_pc: 0,
    coverage_percent: 0,
    cleanings_total: 0,
    cleanings_period: 0,
  },
  branches: [],
  start_date: '',
  end_date: '',
};

const EMPTY_MFU_STATS = {
  totals: { total_operations: 0, unique_branches: 0, unique_locations: 0 },
  by_type_period: {},
  by_item_period: {},
  by_branch_period: {},
  by_model_period: [],
  by_location_period: [],
  recent_replacements: [],
  start_date: '',
  end_date: '',
};

const EMPTY_BATTERY_STATS = {
  totals: { total_operations: 0, unique_branches: 0, unique_locations: 0 },
  by_branch_period: {},
  by_model_period: [],
  by_manufacturer_period: {},
  by_item_period: {},
  by_location_period: [],
  recent_replacements: [],
  start_date: '',
  end_date: '',
};

const EMPTY_PC_COMPONENTS_STATS = {
  totals: { total_operations: 0, unique_branches: 0, unique_locations: 0 },
  by_component_period: {},
  by_item_period: {},
  by_branch_period: {},
  by_model_period: [],
  by_location_period: [],
  recent_replacements: [],
  start_date: '',
  end_date: '',
};

const formatDateTime = (value) => {
  if (!value) return '-';
  
  // Handle ISO date strings
  if (typeof value === 'string') {
    // Try to parse ISO date
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      // If date is in the past, show relative time
      const now = new Date();
      const diffMs = now - date;
      const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
      
      if (diffDays === 0) {
        // Today - show time only
        return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      } else if (diffDays === 1) {
        return 'Вчера';
      } else if (diffDays < 7) {
        return `${diffDays} дн. назад`;
      } else if (diffDays < 30) {
        const weeks = Math.floor(diffDays / 7);
        return `${weeks} нед. назад`;
      } else {
        // Old date - show full date
        return date.toLocaleDateString('ru-RU');
      }
    }
    return value;
  }
  
  return String(value);
};

const formatFullDateTime = (value) => {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('ru-RU');
};

// Convert array of {key, value} objects to plain object
const arrayToObject = (array, keyField, valueField) => {
  if (!Array.isArray(array)) return {};
  const obj = {};
  array.forEach(item => {
    const key = String(item[keyField] || 'Не указано');
    const value = Number(item[valueField] || 0);
    obj[key] = value;
  });
  return obj;
};

const parseFilename = (contentDisposition) => {
  if (!contentDisposition) return null;
  const matched = /filename="?([^"]+)"?/i.exec(contentDisposition);
  return matched?.[1] || null;
};

const getCoverageColor = (value) => {
  if (value >= 80) return 'success';
  if (value >= 50) return 'warning';
  return 'error';
};

function MetricCard({ title, value, color }) {
  return (
    <Card>
      <CardContent>
        <Typography variant="body2" color="text.secondary">{title}</Typography>
        <Typography variant="h4" sx={{ fontVariantNumeric: 'tabular-nums' }} color={color || 'inherit'}>{value}</Typography>
      </CardContent>
    </Card>
  );
}

function DistributionChips({ title, data, limit = 8 }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const entries = Object.entries(data || {}).slice(0, limit);
  if (entries.length === 0) return null;
  return (
    <Card sx={{ height: '100%' }}>
      <CardContent>
        <Typography variant="subtitle2" sx={{ mb: 1 }}>{title}</Typography>
        <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap">
          {entries.map(([label, count]) => (
            <Chip
              key={label}
              size="small"
              variant="outlined"
              label={`${label}: ${count}`}
              sx={{
                bgcolor: ui.actionBg,
                borderColor: ui.actionBorder,
                color: 'text.primary',
              }}
            />
          ))}
        </Stack>
      </CardContent>
    </Card>
  );
}

function Statistics() {
  const {
    notifyApiError: pushNotifyApiError,
    notifySuccess: pushNotifySuccess,
  } = useNotification();
  const { hasPermission } = useAuth();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'), { defaultMatches: true });
  const canViewMfu = hasPermission('mfu.read');
  const statisticsToastAction = useMemo(() => createNavigateToastAction('/statistics', 'Открыть статистику'), []);
  const notifySuccess = useCallback((message, options = {}) => (
    pushNotifySuccess(message, { source: 'statistics', action: statisticsToastAction, ...options })
  ), [pushNotifySuccess, statisticsToastAction]);
  const notifyApiError = useCallback((error, fallbackMessage, options = {}) => (
    pushNotifyApiError(error, fallbackMessage, { source: 'statistics', action: statisticsToastAction, ...options })
  ), [pushNotifyApiError, statisticsToastAction]);
  const [tab, setTab] = useState('pc');
  const [periodDays, setPeriodDays] = useState(90);
  const [searchText, setSearchText] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadedSection, setLoadedSection] = useState('');
  const section = `${tab}:${periodDays}`;
  const metricsRef = usePanelReveal(section, section === loadedSection && !loading);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');

  const [pcStats, setPcStats] = useState(EMPTY_PC_STATS);
  const [mfuStats, setMfuStats] = useState(EMPTY_MFU_STATS);
  const [batteryStats, setBatteryStats] = useState(EMPTY_BATTERY_STATS);
  const [pcComponentsStats, setPcComponentsStats] = useState(EMPTY_PC_COMPONENTS_STATS);
  const [remainingBranch, setRemainingBranch] = useState(null);

  // Only the newest load may touch the data/loading/error state (tab, period or database changed meanwhile).
  const loadRequestRef = useRef(0);

  // Serves cached stats on tab/period revisit; a stale hit revalidates and publishes fresh data.
  const loadStatsSection = useCallback(async (keyParts, fetcher, isCurrent, apply) => {
    const options = { staleTimeMs: STATS_SWR_STALE_MS };
    const result = await getOrFetchSWR(keyParts, fetcher, options);
    if (isCurrent()) apply(result.data);
    if (result.fromCache && !result.isFresh) {
      const fresh = await getOrFetchSWR(keyParts, fetcher, { ...options, force: true });
      if (isCurrent()) apply(fresh.data);
    }
  }, []);

  const loadPcStats = useCallback(async (isCurrent) => loadStatsSection(
    ['statistics', 'pc', periodDays],
    async () => (await jsonAPI.getPcCleaningStatistics({ period_days: periodDays }))?.data || EMPTY_PC_STATS,
    isCurrent,
    setPcStats,
  ), [loadStatsSection, periodDays]);

  const loadMfuStats = useCallback(async (isCurrent) => loadStatsSection(
    ['statistics', 'mfu', periodDays],
    async () => (await jsonAPI.getMfuStatistics({ period_days: periodDays }))?.data || EMPTY_MFU_STATS,
    isCurrent,
    setMfuStats,
  ), [loadStatsSection, periodDays]);

  const loadBatteryStats = useCallback(async (isCurrent) => loadStatsSection(
    ['statistics', 'battery', periodDays],
    async () => (await jsonAPI.getBatteryStatistics({ period_days: periodDays }))?.data || EMPTY_BATTERY_STATS,
    isCurrent,
    setBatteryStats,
  ), [loadStatsSection, periodDays]);

  const loadPcComponentsStats = useCallback(async (isCurrent) => loadStatsSection(
    ['statistics', 'pc_components', periodDays],
    async () => (await jsonAPI.getPcComponentsStatistics({ period_days: periodDays }))?.data || EMPTY_PC_COMPONENTS_STATS,
    isCurrent,
    setPcComponentsStats,
  ), [loadStatsSection, periodDays]);

  const loadActiveStats = useCallback(async () => {
    const requestId = ++loadRequestRef.current;
    const isCurrent = () => requestId === loadRequestRef.current;
    try {
      setLoading(true);
      setError('');
      if (tab === 'pc') await loadPcStats(isCurrent);
      if (tab === 'mfu' && canViewMfu) await loadMfuStats(isCurrent);
      if (tab === 'battery') await loadBatteryStats(isCurrent);
      if (tab === 'pc_components') await loadPcComponentsStats(isCurrent);
      if (isCurrent()) setLoadedSection(section);
    } catch (requestError) {
      if (!isCurrent()) return;
      console.error('Error loading statistics:', requestError);
      const errors = {
        pc: 'Не удалось загрузить статистику чистки ПК',
        mfu: 'Не удалось загрузить статистику МФУ',
        battery: 'Не удалось загрузить статистику батарей',
        pc_components: 'Не удалось загрузить статистику комплектующих ПК',
      };
      setError(errors[tab] || 'Не удалось загрузить статистику');
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [section, tab, canViewMfu, loadPcStats, loadMfuStats, loadBatteryStats, loadPcComponentsStats]);

  useEffect(() => {
    if (tab === 'mfu' && !canViewMfu) {
      setTab('pc');
    }
  }, [tab, canViewMfu]);

  useEffect(() => {
    setRemainingBranch(null);
  }, [periodDays, tab]);

  useEffect(() => {
    loadActiveStats();
  }, [loadActiveStats]);

  useEffect(() => {
    const onDatabaseChanged = () => {
      invalidateSWRCacheByPrefix('statistics');
      setRemainingBranch(null);
      loadActiveStats();
    };
    const onStorage = (event) => {
      if (event.key === 'selected_database') onDatabaseChanged();
    };
    window.addEventListener('database-changed', onDatabaseChanged);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('database-changed', onDatabaseChanged);
      window.removeEventListener('storage', onStorage);
    };
  }, [loadActiveStats]);

  const handleExportExcel = async () => {
    try {
      setExporting(true);
      const response = await jsonAPI.exportStatisticsExcel(tab, periodDays);
      const contentDisposition = response?.headers?.['content-disposition'];
      const filename = parseFilename(contentDisposition) || `statistics_${tab}_${periodDays}d.xlsx`;
      const blob = new Blob(
        [response.data],
        { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
      );
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Браузер читает blob асинхронно: немедленный revoke даёт пустой или битый файл в «Загрузках».
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      notifySuccess(`Отчёт ${filename} экспортирован.`, { source: 'statistics' });
    } catch (exportError) {
      console.error('Error exporting statistics:', exportError);
      let fallback = 'Не удалось экспортировать отчет в Excel';
      const blobData = exportError?.response?.data;
      if (blobData instanceof Blob) {
        try {
          const parsed = JSON.parse(await blobData.text());
          if (parsed?.detail) fallback = String(parsed.detail);
        } catch {
          // Ответ не JSON — оставляем базовое сообщение.
        }
      }
      notifyApiError(exportError, fallback, { source: 'statistics' });
    } finally {
      setExporting(false);
    }
  };

  const currentStats =
    tab === 'pc' ? pcStats : tab === 'mfu' ? mfuStats : tab === 'battery' ? batteryStats : pcComponentsStats;

  const query = String(searchText || '').trim().toLowerCase();

  const filteredPcBranches = useMemo(() => {
    if (!query) return pcStats.branches || [];
    return (pcStats.branches || []).filter((row) =>
      String(row.branch || '').toLowerCase().includes(query)
    );
  }, [pcStats.branches, query]);

  const filteredMfuLocations = useMemo(() => {
    if (!query) return mfuStats.by_location_period || [];
    return (mfuStats.by_location_period || []).filter((row) => {
      const branch = String(row.branch || '').toLowerCase();
      const location = String(row.location || '').toLowerCase();
      return branch.includes(query) || location.includes(query);
    });
  }, [mfuStats.by_location_period, query]);

  // Normalize MFU by_model_period from array to object
  const mfuByModelObject = useMemo(() => {
    return arrayToObject(mfuStats.by_model_period, 'model', 'count');
  }, [mfuStats.by_model_period]);

  const filteredBatteryLocations = useMemo(() => {
    if (!query) return batteryStats.by_location_period || [];
    return (batteryStats.by_location_period || []).filter((row) => {
      const branch = String(row.branch || '').toLowerCase();
      const location = String(row.location || '').toLowerCase();
      return branch.includes(query) || location.includes(query);
    });
  }, [batteryStats.by_location_period, query]);

  // Normalize Battery by_model_period from array to object
  const batteryByModelObject = useMemo(() => {
    return arrayToObject(batteryStats.by_model_period, 'model', 'count');
  }, [batteryStats.by_model_period]);

  const filteredPcComponentsLocations = useMemo(() => {
    if (!query) return pcComponentsStats.by_location_period || [];
    return (pcComponentsStats.by_location_period || []).filter((row) => {
      const branch = String(row.branch || '').toLowerCase();
      const location = String(row.location || '').toLowerCase();
      return branch.includes(query) || location.includes(query);
    });
  }, [pcComponentsStats.by_location_period, query]);

  // Normalize PC Components by_model_period from array to object
  const pcComponentsByModelObject = useMemo(() => {
    return arrayToObject(pcComponentsStats.by_model_period, 'model', 'count');
  }, [pcComponentsStats.by_model_period]);

  const titleText =
    tab === 'pc'
      ? 'Статистика чистки ПК'
      : tab === 'mfu'
        ? 'Статистика обслуживания МФУ'
        : tab === 'battery'
          ? 'Статистика замены батарей ИБП'
          : 'Статистика комплектующих ПК';

  const renderTabs = (tabsSx) => (
    <Tabs value={tab} onChange={(_, nextValue) => setTab(nextValue)} sx={tabsSx}>
      <Tab value="pc" label="Чистка ПК" />
      {canViewMfu && <Tab value="mfu" label="МФУ" />}
      <Tab value="battery" label="Батареи" />
      <Tab value="pc_components" label="Комплектующие ПК" />
    </Tabs>
  );

  return (
    <MainLayout showDatabaseSelector headerMode="integrated">
      <PageShell sx={{ position: 'relative' }}>
        {isMobile ? <MobileShellPageHeader title="Статистика" showDatabaseSelector /> : null}
        {!isMobile ? (
          <>
            <PageTopBar
              title="Статистика"
              tabs={renderTabs({ minHeight: 36, '& .MuiTab-root': { minHeight: 36, py: 0 } })}
              actions={(
                <Button
                  size="small"
                  variant="contained"
                  startIcon={<DownloadIcon />}
                  onClick={handleExportExcel}
                  disabled={loading || exporting}
                >
                  {exporting ? 'Экспорт...' : 'Экспорт Excel'}
                </Button>
              )}
              sx={{ mb: 0.5 }}
            >
              <FormControl size="small" sx={{ minWidth: 150 }}>
                <InputLabel id="stats-period-label">Период</InputLabel>
                <Select
                  labelId="stats-period-label"
                  label="Период"
                  value={periodDays}
                  onChange={(event) => setPeriodDays(Number(event.target.value))}
                >
                  {PERIOD_OPTIONS.map((option) => (
                    <MenuItem key={option.value} value={option.value}>
                      {option.label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
              <TextField
                size="small"
                label={tab === 'pc' ? 'Фильтр по филиалу' : 'Фильтр по филиалу/локации'}
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
                sx={{ minWidth: 200 }}
              />
            </PageTopBar>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
              {titleText} · Период: {currentStats.start_date || '-'} - {currentStats.end_date || '-'}
            </Typography>
          </>
        ) : null}
        {isMobile ? (
        <Stack
          direction={{ xs: 'column', md: 'row' }}
          spacing={2}
          justifyContent="space-between"
          alignItems={{ xs: 'stretch', md: 'center' }}
          sx={{ mb: 2 }}
        >
          <Box>
            <Select
              native fullWidth size="small"
              inputProps={{ 'aria-label': 'Раздел статистики' }}
              value={tab}
              onChange={(event) => setTab(event.target.value)}
            >
              <option value="pc">Чистка ПК</option>
              {canViewMfu && <option value="mfu">Обслуживание МФУ</option>}
              <option value="battery">Замена батарей ИБП</option>
              <option value="pc_components">Комплектующие ПК</option>
            </Select>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
              Период: {currentStats.start_date || '-'} - {currentStats.end_date || '-'}
            </Typography>
          </Box>

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
            <FormControl size="small" sx={{ minWidth: 170 }}>
              <InputLabel id="stats-period-label">Период</InputLabel>
              <Select
                labelId="stats-period-label"
                label="Период"
                value={periodDays}
                onChange={(event) => setPeriodDays(Number(event.target.value))}
              >
                {PERIOD_OPTIONS.map((option) => (
                  <MenuItem key={option.value} value={option.value}>
                    {option.label}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            <TextField
              size="small"
              label={tab === 'pc' ? 'Фильтр по филиалу' : 'Фильтр по филиалу/локации'}
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
            />

            <Button
              variant="contained"
              startIcon={<DownloadIcon />}
              onClick={handleExportExcel}
              disabled={loading || exporting}
            >
              {exporting ? 'Экспорт...' : 'Экспорт Excel'}
            </Button>
          </Stack>
        </Stack>
        ) : null}

        {loading && (
          <LinearProgress
            className="hub-progress"
            aria-label="Обновление статистики"
            sx={{ position: 'absolute', insetInline: 0, top: 0, height: 3, zIndex: 1, pointerEvents: 'none' }}
          />
        )}

        {error && (
          <Alert severity="error" sx={{ mb: 2 }}>
            {error}
          </Alert>
        )}

        {tab === 'pc' && (
          <>
            <Grid ref={metricsRef} container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} sm={6} md={4} lg={2}><MetricCard title="ПК всего" value={pcStats.totals?.total_pc ?? 0} /></Grid>
              <Grid item xs={12} sm={6} md={4} lg={2}><MetricCard title="Почищено" value={pcStats.totals?.cleaned_pc ?? 0} color="success.main" /></Grid>
              <Grid item xs={12} sm={6} md={4} lg={2}><MetricCard title="Осталось" value={pcStats.totals?.remaining_pc ?? 0} color="error.main" /></Grid>
              <Grid item xs={12} sm={6} md={4} lg={2}><MetricCard title="Покрытие" value={`${pcStats.totals?.coverage_percent ?? 0}%`} /></Grid>
              <Grid item xs={12} sm={6} md={4} lg={2}><MetricCard title="Чисток за период" value={pcStats.totals?.cleanings_period ?? 0} /></Grid>
            </Grid>

            <TableContainer component={Card}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Филиал</TableCell>
                    <TableCell align="right">ПК всего</TableCell>
                    <TableCell align="right">Почищено</TableCell>
                    <TableCell align="right">Осталось</TableCell>
                    <TableCell align="right">Чисток за период</TableCell>
                    <TableCell align="right">Покрытие</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredPcBranches.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} align="center">
                        <Typography variant="body2" color="text.secondary">Нет данных по выбранному фильтру</Typography>
                      </TableCell>
                    </TableRow>
                  )}
                  {filteredPcBranches.map((row) => (
                    <TableRow
                      key={row.branch}
                      hover
                      onClick={() => setRemainingBranch(row)}
                      sx={{ cursor: 'pointer' }}
                    >
                      <TableCell>{row.branch}</TableCell>
                      <TableCell align="right">{row.total_pc}</TableCell>
                      <TableCell align="right">{row.cleaned_pc}</TableCell>
                      <TableCell align="right">
                        <Chip
                          size="small"
                          color={row.remaining_pc > 0 ? 'error' : 'success'}
                          variant={row.remaining_pc > 0 ? 'filled' : 'outlined'}
                          clickable
                          label={row.remaining_pc}
                        />
                      </TableCell>
                      <TableCell align="right">{row.cleanings_period}</TableCell>
                      <TableCell align="right">
                        <Chip size="small" color={getCoverageColor(row.coverage_percent)} label={`${row.coverage_percent}%`} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
              Нажмите филиал, чтобы открыть список ПК, которые ещё не почищены за период.
            </Typography>
            <PcRemainingDialog
              open={Boolean(remainingBranch)}
              branchRow={remainingBranch}
              periodDays={periodDays}
              canWrite={hasPermission('database.write')}
              isMobile={isMobile}
              onClose={() => setRemainingBranch(null)}
              onCleaningSaved={() => {
                invalidateSWRCacheByPrefix('statistics', 'pc');
                void loadActiveStats();
              }}
              onNotifySuccess={(message) => notifySuccess(message, { source: 'statistics' })}
              onNotifyError={(requestError, fallbackMessage) => notifyApiError(requestError, fallbackMessage, { source: 'statistics' })}
            />
          </>
        )}

        {tab === 'mfu' && (
          <>
            <Grid ref={metricsRef} container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} sm={6} md={4}><MetricCard title="Операций за период" value={mfuStats.totals?.total_operations ?? 0} /></Grid>
              <Grid item xs={12} sm={6} md={4}><MetricCard title="Филиалов" value={mfuStats.totals?.unique_branches ?? 0} /></Grid>
              <Grid item xs={12} sm={6} md={4}><MetricCard title="Локаций" value={mfuStats.totals?.unique_locations ?? 0} /></Grid>
            </Grid>

            <Grid container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} md={4}><DistributionChips title="Сколько чего использовано (типы)" data={mfuStats.by_type_period} /></Grid>
              <Grid item xs={12} md={4}><DistributionChips title="Сколько чего использовано (позиции)" data={mfuStats.by_item_period} /></Grid>
              <Grid item xs={12} md={4}><DistributionChips title="По филиалам" data={mfuStats.by_branch_period} /></Grid>
            </Grid>

            <Grid container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} md={6}><DistributionChips title="По моделям МФУ" data={mfuByModelObject} limit={15} /></Grid>
            </Grid>

            <Typography variant="h6" sx={{ mb: 1 }}>Где меняли</Typography>
            <TableContainer component={Card} sx={{ mb: 2 }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Филиал</TableCell>
                    <TableCell>Локация</TableCell>
                    <TableCell align="right">Операций</TableCell>
                    <TableCell>Топ позиций</TableCell>
                    <TableCell>Последняя замена</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredMfuLocations.length === 0 && (
                    <TableRow><TableCell colSpan={5} align="center"><Typography variant="body2" color="text.secondary">Нет данных по выбранному фильтру</Typography></TableCell></TableRow>
                  )}
                  {filteredMfuLocations.map((row, index) => (
                    <TableRow 
                      key={`${row.branch}|${row.location}|${index}`} 
                      hover
                      sx={{
                        '&:last-child td, &:last-child th': { border: 0 },
                      }}
                    >
                      <TableCell sx={{ fontWeight: 500 }}>{row.branch}</TableCell>
                      <TableCell>{row.location}</TableCell>
                      <TableCell align="right">
                        <Chip size="small" label={row.operations} color="primary" variant="outlined" />
                      </TableCell>
                      <TableCell>
                        {row.top_items && Array.isArray(row.top_items) && row.top_items.length > 0 ? (
                          <Stack direction="row" spacing={0.5} useFlexGap flexWrap="wrap">
                            {row.top_items.slice(0, 3).map((item, itemIndex) => (
                              <Chip
                                key={itemIndex}
                                size="small"
                                label={`${item.name || '-'} (${item.count || 0})`}
                                sx={{ fontSize: '0.75rem' }}
                              />
                            ))}
                          </Stack>
                        ) : (
                          <Typography variant="body2" color="text.secondary">-</Typography>
                        )}
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2" sx={{ fontSize: '0.875rem' }}>
                          {formatDateTime(row.last_timestamp)}
                        </Typography>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>

            <Typography variant="h6" sx={{ mb: 1 }}>Что и где поменяно (последние записи)</Typography>
            <TableContainer component={Card}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Дата</TableCell>
                    <TableCell>Филиал</TableCell>
                    <TableCell>Локация</TableCell>
                    <TableCell>Модель</TableCell>
                    <TableCell>Тип</TableCell>
                    <TableCell>Позиция</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {(mfuStats.recent_replacements || []).length === 0 && (
                    <TableRow><TableCell colSpan={6} align="center"><Typography variant="body2" color="text.secondary">За выбранный период записей нет</Typography></TableCell></TableRow>
                  )}
                  {(mfuStats.recent_replacements || []).map((row, index) => (
                    <TableRow 
                      key={`${row.timestamp}-${row.serial_no || row.inv_no || index}`} 
                      hover
                      sx={{
                        '&:last-child td, &:last-child th': { border: 0 },
                      }}
                    >
                      <TableCell>
                        <Typography variant="body2" sx={{ fontSize: '0.875rem', whiteSpace: 'nowrap' }}>
                          {formatFullDateTime(row.timestamp)}
                        </Typography>
                      </TableCell>
                      <TableCell sx={{ fontWeight: 500 }}>{row.branch}</TableCell>
                      <TableCell>{row.location}</TableCell>
                      <TableCell>{row.printer_model || '-'}</TableCell>
                      <TableCell>
                        <Chip 
                          size="small" 
                          label={row.component_type || '-'} 
                          sx={{ fontSize: '0.75rem' }}
                        />
                      </TableCell>
                      <TableCell>{row.replacement_item || '-'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </>
        )}

        {tab === 'battery' && (
          <>
            <Grid ref={metricsRef} container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} sm={6} md={4}><MetricCard title="Замен за период" value={batteryStats.totals?.total_operations ?? 0} /></Grid>
              <Grid item xs={12} sm={6} md={4}><MetricCard title="Филиалов" value={batteryStats.totals?.unique_branches ?? 0} /></Grid>
              <Grid item xs={12} sm={6} md={4}><MetricCard title="Локаций" value={batteryStats.totals?.unique_locations ?? 0} /></Grid>
            </Grid>

            <Grid container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} md={4}><DistributionChips title="Сколько батарей использовано" data={batteryStats.by_item_period} /></Grid>
              <Grid item xs={12} md={4}><DistributionChips title="По производителям ИБП" data={batteryStats.by_manufacturer_period} /></Grid>
              <Grid item xs={12} md={4}><DistributionChips title="По филиалам" data={batteryStats.by_branch_period} /></Grid>
            </Grid>

            <Typography variant="h6" sx={{ mb: 1 }}>Где меняли батареи</Typography>
            <TableContainer component={Card} sx={{ mb: 2 }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Филиал</TableCell>
                    <TableCell>Локация</TableCell>
                    <TableCell align="right">Замен</TableCell>
                    <TableCell>Топ позиций</TableCell>
                    <TableCell>Последняя замена</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredBatteryLocations.length === 0 && (
                    <TableRow><TableCell colSpan={5} align="center"><Typography variant="body2" color="text.secondary">Нет данных по выбранному фильтру</Typography></TableCell></TableRow>
                  )}
                  {filteredBatteryLocations.map((row, index) => (
                    <TableRow 
                      key={`${row.branch}|${row.location}|${index}`} 
                      hover
                      sx={{
                        '&:last-child td, &:last-child th': { border: 0 },
                      }}
                    >
                      <TableCell sx={{ fontWeight: 500 }}>{row.branch}</TableCell>
                      <TableCell>{row.location}</TableCell>
                      <TableCell align="right">
                        <Chip size="small" label={row.operations} color="primary" variant="outlined" />
                      </TableCell>
                      <TableCell>
                        {row.top_items && Array.isArray(row.top_items) && row.top_items.length > 0 ? (
                          <Stack direction="row" spacing={0.5} useFlexGap flexWrap="wrap">
                            {row.top_items.slice(0, 3).map((item, itemIndex) => (
                              <Chip
                                key={itemIndex}
                                size="small"
                                label={`${item.name || '-'} (${item.count || 0})`}
                                sx={{ fontSize: '0.75rem' }}
                              />
                            ))}
                          </Stack>
                        ) : (
                          <Typography variant="body2" color="text.secondary">-</Typography>
                        )}
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2" sx={{ fontSize: '0.875rem' }}>
                          {formatDateTime(row.last_timestamp)}
                        </Typography>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>

            <Typography variant="h6" sx={{ mb: 1 }}>Последние замены батарей</Typography>
            <TableContainer component={Card}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Дата</TableCell>
                    <TableCell>Филиал</TableCell>
                    <TableCell>Локация</TableCell>
                    <TableCell>Модель ИБП</TableCell>
                    <TableCell>Производитель</TableCell>
                    <TableCell>Позиция</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {(batteryStats.recent_replacements || []).length === 0 && (
                    <TableRow><TableCell colSpan={6} align="center"><Typography variant="body2" color="text.secondary">За выбранный период записей нет</Typography></TableCell></TableRow>
                  )}
                  {(batteryStats.recent_replacements || []).map((row, index) => (
                    <TableRow 
                      key={`${row.timestamp}-${row.serial_no || row.inv_no || index}`} 
                      hover
                      sx={{
                        '&:last-child td, &:last-child th': { border: 0 },
                      }}
                    >
                      <TableCell>
                        <Typography variant="body2" sx={{ fontSize: '0.875rem', whiteSpace: 'nowrap' }}>
                          {formatFullDateTime(row.timestamp)}
                        </Typography>
                      </TableCell>
                      <TableCell sx={{ fontWeight: 500 }}>{row.branch}</TableCell>
                      <TableCell>{row.location}</TableCell>
                      <TableCell>{row.model_name || '-'}</TableCell>
                      <TableCell>
                        <Chip 
                          size="small" 
                          label={row.manufacturer || '-'} 
                          sx={{ fontSize: '0.75rem' }}
                        />
                      </TableCell>
                      <TableCell>{row.replacement_item || '-'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </>
        )}

        {tab === 'pc_components' && (
          <>
            <Grid ref={metricsRef} container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} sm={6} md={4}><MetricCard title="Операций за период" value={pcComponentsStats.totals?.total_operations ?? 0} /></Grid>
              <Grid item xs={12} sm={6} md={4}><MetricCard title="Филиалов" value={pcComponentsStats.totals?.unique_branches ?? 0} /></Grid>
              <Grid item xs={12} sm={6} md={4}><MetricCard title="Локаций" value={pcComponentsStats.totals?.unique_locations ?? 0} /></Grid>
            </Grid>

            <Grid container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} md={4}><DistributionChips title="По компонентам" data={pcComponentsStats.by_component_period} /></Grid>
              <Grid item xs={12} md={4}><DistributionChips title="По позициям" data={pcComponentsStats.by_item_period} /></Grid>
              <Grid item xs={12} md={4}><DistributionChips title="По филиалам" data={pcComponentsStats.by_branch_period} /></Grid>
            </Grid>

            <Grid container spacing={2} sx={{ mb: 2 }}>
              <Grid item xs={12} md={6}><DistributionChips title="По моделям ПК" data={pcComponentsByModelObject} limit={15} /></Grid>
            </Grid>

            <Typography variant="h6" sx={{ mb: 1 }}>Где меняли комплектующие ПК</Typography>
            <TableContainer component={Card} sx={{ mb: 2 }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Филиал</TableCell>
                    <TableCell>Локация</TableCell>
                    <TableCell align="right">Операций</TableCell>
                    <TableCell>Топ позиций</TableCell>
                    <TableCell>Последняя замена</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredPcComponentsLocations.length === 0 && (
                    <TableRow><TableCell colSpan={5} align="center"><Typography variant="body2" color="text.secondary">Нет данных по выбранному фильтру</Typography></TableCell></TableRow>
                  )}
                  {filteredPcComponentsLocations.map((row, index) => (
                    <TableRow 
                      key={`${row.branch}|${row.location}|${index}`} 
                      hover
                      sx={{
                        '&:last-child td, &:last-child th': { border: 0 },
                      }}
                    >
                      <TableCell sx={{ fontWeight: 500 }}>{row.branch}</TableCell>
                      <TableCell>{row.location}</TableCell>
                      <TableCell align="right">
                        <Chip size="small" label={row.operations} color="primary" variant="outlined" />
                      </TableCell>
                      <TableCell>
                        {row.top_items && Array.isArray(row.top_items) && row.top_items.length > 0 ? (
                          <Stack direction="row" spacing={0.5} useFlexGap flexWrap="wrap">
                            {row.top_items.slice(0, 3).map((item, itemIndex) => (
                              <Chip
                                key={itemIndex}
                                size="small"
                                label={`${item.name || '-'} (${item.count || 0})`}
                                sx={{ fontSize: '0.75rem' }}
                              />
                            ))}
                          </Stack>
                        ) : (
                          <Typography variant="body2" color="text.secondary">-</Typography>
                        )}
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2" sx={{ fontSize: '0.875rem' }}>
                          {formatDateTime(row.last_timestamp)}
                        </Typography>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>

            <Typography variant="h6" sx={{ mb: 1 }}>Последние замены комплектующих ПК</Typography>
            <TableContainer component={Card}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Дата</TableCell>
                    <TableCell>Филиал</TableCell>
                    <TableCell>Локация</TableCell>
                    <TableCell>Модель ПК</TableCell>
                    <TableCell>Компонент</TableCell>
                    <TableCell>Позиция</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {(pcComponentsStats.recent_replacements || []).length === 0 && (
                    <TableRow><TableCell colSpan={6} align="center"><Typography variant="body2" color="text.secondary">За выбранный период записей нет</Typography></TableCell></TableRow>
                  )}
                  {(pcComponentsStats.recent_replacements || []).map((row, index) => (
                    <TableRow 
                      key={`${row.timestamp}-${row.serial_no || row.inv_no || index}`} 
                      hover
                      sx={{
                        '&:last-child td, &:last-child th': { border: 0 },
                      }}
                    >
                      <TableCell>
                        <Typography variant="body2" sx={{ fontSize: '0.875rem', whiteSpace: 'nowrap' }}>
                          {formatFullDateTime(row.timestamp)}
                        </Typography>
                      </TableCell>
                      <TableCell sx={{ fontWeight: 500 }}>{row.branch}</TableCell>
                      <TableCell>{row.location}</TableCell>
                      <TableCell>{row.model_name || '-'}</TableCell>
                      <TableCell>
                        <Chip 
                          size="small" 
                          label={row.component_name || '-'} 
                          sx={{ fontSize: '0.75rem' }}
                        />
                      </TableCell>
                      <TableCell>{row.replacement_item || '-'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </>
        )}
      </PageShell>
    </MainLayout>
  );
}

export default Statistics;
