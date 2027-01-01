import React, { useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Collapse,
  Divider,
  IconButton,
  InputAdornment,
  LinearProgress,
  Paper,
  Skeleton,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import FilterListRoundedIcon from '@mui/icons-material/FilterListRounded';
import ViewListRoundedIcon from '@mui/icons-material/ViewListRounded';
import ViewModuleRoundedIcon from '@mui/icons-material/ViewModuleRounded';
import ViewColumnRoundedIcon from '@mui/icons-material/ViewColumnRounded';
import { useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import FleetTable, { FleetColumnMenu } from './FleetTable';

export const FLEET_METRICS = [
  ['', 'Все ПК'],
  ['online', 'На связи'],
  ['offline', 'Не в сети'],
  ['attention', 'Требуют внимания'],
  ['updates', 'Обновления'],
];

export const FLEET_EXTRA_FILTERS = [
  ['agent_update', 'Обновление агента'],
  ['desktop_update', 'Обновление Desktop'],
  ['desktop_missing', 'Без Desktop'],
  ['disk', 'Мало места'],
  ['scan', 'Проверить Scan'],
  ['silent', 'Нет связи больше суток'],
  ['unassigned', 'Без привязки'],
  ['changed', 'Изменения оборудования'],
  ['protection', 'Defender отключён'],
  ['reboot', 'Нужна перезагрузка'],
  ['stale', 'Нет свежего отчёта'],
  ['smart', 'Проблемы SMART'],
  ['account_optional', 'Пароль необязателен'],
  ['account_admin_optional', 'Администратор без требования пароля'],
  ['account_old', 'Пароль не менялся более 180 дней'],
  ['account_never_expires', 'Бессрочный пароль'],
  ['account_no_date', 'Нет даты смены пароля'],
  ['account_locked', 'Заблокированная учётная запись'],
  ['account_auto_logon', 'Включён автоматический вход'],
];

const UPDATE_QUICK_KEYS = ['updates', 'agent_update', 'desktop_update', 'desktop_missing'];

function metricCount(summary, key) {
  if (!summary || typeof summary !== 'object') return null;
  if (key === '') {
    return Number.isFinite(Number(summary.total)) ? Number(summary.total) : null;
  }
  const value = summary.counts?.[key];
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

export default function FleetWorkspace({
  computers,
  lastUpdatedAt,
  summary,
  catalog,
  summaryLoading,
  loading,
  refreshing,
  loadError,
  staleError,
  onRetry,
  searchMeta,
  loadingMore,
  onLoadMore,
  quick,
  onQuickChange,
  q,
  onQueryChange,
  onQueryKeyDown,
  onQueryPaste,
  filtersOpen,
  onToggleFilters,
  activeFilterCount,
  viewMode,
  onViewModeChange,
  columns,
  onColumnsChange,
  analyticsOpen,
  analyticsNode,
  filterPanel,
  tiles,
  branch,
  onBranchChange,
  room,
  onRoomChange,
  hiddenOnly,
  activeChips,
  hideVm172,
  onShowVm,
  onOpen,
  onOpenSection,
  onResetFilters,
  scope,
  canReadScan = false,
  canManageComputers = false,
  showDashboard = true,
}) {
  const theme = useTheme();
  const isSmall = useMediaQuery(theme.breakpoints.down('sm'));
  const belowLg = useMediaQuery(theme.breakpoints.down('lg'));
  const branchRef = React.useRef(null);
  React.useLayoutEffect(() => {
    const nav = branchRef.current;
    if (belowLg || !nav) return undefined;
    // The panel starts below the summary and filters, then sticks below the search bar.
    const updateHeight = () => {
      const top = Math.ceil(nav.getBoundingClientRect().top);
      nav.style.setProperty('--fleet-nav-top', `${top}px`);
    };
    updateHeight();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateHeight);
    observer?.observe(nav.closest('main') || document.body);
    window.addEventListener('resize', updateHeight);
    window.addEventListener('scroll', updateHeight, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateHeight);
      window.removeEventListener('scroll', updateHeight);
    };
  }, [belowLg]);
  const belowMd = useMediaQuery(theme.breakpoints.down('md'));
  const searchRef = React.useRef(null);
  const [columnAnchor, setColumnAnchor] = useState(null);
  const counts = summary?.counts || {};
  const summaryReady = Boolean(summary && typeof summary === 'object');
  const updatesAvailable = Boolean(catalog?.desktop?.version || catalog?.agent?.version);
  const quickEnabled = (key) => {
    if (!UPDATE_QUICK_KEYS.includes(key)) return true;
    if (!summaryReady) return false;
    if (key === 'agent_update') return Boolean(catalog?.agent?.version);
    if (key === 'desktop_update') return Boolean(catalog?.desktop?.version);
    if (key === 'desktop_missing') return true;
    return updatesAvailable;
  };

  const branches = useMemo(() => Object.entries(summary?.branches || {}).sort((a, b) => b[1] - a[1]), [summary]);
  const rooms = useMemo(() => {
    if (!branch || branch === 'all') return [];
    return Object.entries(summary?.rooms?.[branch] || {}).sort((a, b) => b[1] - a[1]);
  }, [summary, branch]);

  const searchInput = (
    <TextField
      value={q}
      onChange={(event) => onQueryChange(event.target.value)}
      onKeyDown={onQueryKeyDown}
      onPaste={onQueryPaste}
      size="small"
      fullWidth
      inputRef={searchRef}
      placeholder={isSmall ? 'Наименование или IP' : 'Компьютер, пользователь, IP, MAC или версия'}
      inputProps={{ 'aria-label': 'Поиск компьютеров' }}
      sx={{ '& .MuiInputBase-root': { height: { xs: 46, sm: 40 }, pr: 0.5 }, '& input': { minWidth: 0, py: 1, fontSize: { xs: '1rem', sm: '0.875rem' } } }}
      InputProps={{
        startAdornment: (
          <InputAdornment position="start">
            <SearchRoundedIcon fontSize="small" sx={{ color: 'text.secondary' }} />
          </InputAdornment>
        ),
        endAdornment: q ? (
          <InputAdornment position="end">
            <IconButton aria-label="Очистить поиск" size="small" onClick={() => { onQueryChange(''); searchRef.current?.focus(); }} sx={{ width: { xs: 44, sm: 36 }, height: { xs: 44, sm: 36 } }}>
              <CloseRoundedIcon fontSize="small" />
            </IconButton>
          </InputAdornment>
        ) : null,
      }}
    />
  );

  const toolbar = (
    <Paper
      variant="outlined"
      sx={{
        position: { xs: 'static', sm: 'sticky' },
        top: 0,
        zIndex: 5,
        p: 1,
        display: 'flex',
        gap: 1,
        alignItems: 'center',
        flexWrap: 'wrap',
        bgcolor: 'background.paper',
      }}
    >
      <Box sx={{ flex: '1 1 240px', minWidth: { xs: '100%', sm: 200 } }}>{searchInput}</Box>
      <Button
        variant={filtersOpen ? 'contained' : 'outlined'}
        color="primary"
        startIcon={<FilterListRoundedIcon />}
        onClick={onToggleFilters}
        aria-expanded={filtersOpen}
        aria-controls="fleet-filter-panel"
        sx={{ minHeight: { xs: 44, sm: 36 }, color: !filtersOpen ? 'text.primary' : undefined }}
      >
        Фильтры{activeFilterCount ? ` · ${activeFilterCount}` : ''}
      </Button>
      <ToggleButtonGroup
        exclusive
        size="small"
        value={viewMode}
        onChange={(_e, value) => value && onViewModeChange(value)}
        aria-label="Режим отображения"
        sx={{ ml: { xs: 'auto', sm: 0 }, '& .MuiToggleButton-root': { textTransform: 'none', minWidth: { xs: 44, sm: 36 }, px: { xs: 1, sm: 1.4 } } }}
      >
        <ToggleButton value="table" aria-label="Таблица" sx={{ minHeight: { xs: 44, sm: 36 }, px: 1.4 }}>
          <ViewListRoundedIcon fontSize="small" sx={{ mr: { xs: 0, sm: 0.5 } }} />
          {isSmall ? null : ' Таблица'}
        </ToggleButton>
        <ToggleButton value="tiles" aria-label="Плитки" sx={{ minHeight: { xs: 44, sm: 36 }, px: 1.4 }}>
          <ViewModuleRoundedIcon fontSize="small" sx={{ mr: { xs: 0, sm: 0.5 } }} />
          {isSmall ? null : ' Плитки'}
        </ToggleButton>
      </ToggleButtonGroup>
      {viewMode === 'table' && !belowMd ? (
        <Tooltip title="Колонки">
          <IconButton aria-label="Колонки таблицы" onClick={(event) => setColumnAnchor(event.currentTarget)} sx={{ width: { xs: 44, sm: 36 }, height: { xs: 44, sm: 36 } }}>
            <ViewColumnRoundedIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      ) : null}
      <FleetColumnMenu columns={columns} onChange={onColumnsChange} anchor={columnAnchor} onClose={() => setColumnAnchor(null)} />
    </Paper>
  );

  const metricsStrip = (
    <Paper
      variant="outlined"
      component="section"
      aria-label="Сводка парка"
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: 'repeat(6, minmax(0, 1fr))', sm: 'repeat(5, minmax(0, 1fr))' },
        overflow: 'hidden',
      }}
    >
      {FLEET_METRICS.map(([key, label]) => {
        const count = quickEnabled(key) ? metricCount(summary, key) : null;
        const selected = quick === key;
        const disabled = !quickEnabled(key);
        return (
          <Box
            key={key || 'all'}
            component="button"
            type="button"
            disabled={disabled}
            aria-pressed={selected}
            onClick={() => onQuickChange(selected ? '' : key)}
            sx={{
              gridColumn: { xs: !key || key === 'online' || key === 'offline' ? 'span 2' : 'span 3', sm: 'auto' },
              minWidth: 0,
              minHeight: 48,
              border: 0,
              boxShadow: selected ? (theme2) => `inset 0 -3px ${theme2.palette.primary.main}` : 'none',
              bgcolor: selected ? 'action.selected' : 'transparent',
              cursor: disabled ? 'default' : 'pointer',
              py: 0.75,
              px: { xs: 1, sm: 1.5 },
              textAlign: 'left',
              font: 'inherit',
              color: 'inherit',
              opacity: disabled ? 0.55 : 1,
              '&:hover:not(:disabled)': { bgcolor: 'action.hover' },
              '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
            }}
          >
            <Typography component="span" variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>{label}</Typography>
            <Typography component="span" variant="h6" sx={{ display: 'block', fontWeight: 700, fontVariantNumeric: 'tabular-nums', lineHeight: 1.25 }}>
              {count === null ? '–' : count}
            </Typography>
          </Box>
        );
      })}
    </Paper>
  );

  const branchNav = (
    <Paper
      variant="outlined"
      component="nav"
      ref={branchRef}
      aria-label="Филиалы и кабинеты"
      sx={{
        p: 1, alignSelf: 'start',
        maxHeight: 'min(50dvh, 440px)',
        overflowY: 'auto', overscrollBehaviorY: 'contain', scrollPaddingBlock: 8,
        [theme.breakpoints.up('lg')]: {
          position: 'sticky', top: 64,
          maxHeight: 'max(144px, calc(100dvh - var(--fleet-nav-top, 64px) - 12px))',
        },
      }}
    >
      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700, px: 0.5 }}>
        Филиалы
      </Typography>
      <Stack spacing={0.3} sx={{ mt: 0.5 }}>
        <NavButton
          label="Все филиалы"
          count={summary?.total}
          selected={!branch || branch === 'all'}
          onClick={() => { onBranchChange('all'); onRoomChange(''); }}
        />
        {branches.map(([name, count]) => (
          <Box key={name}>
            <NavButton
              label={name}
              count={count}
              selected={branch === name}
              onClick={() => { onBranchChange(branch === name ? 'all' : name); onRoomChange(''); }}
            />
            {branch === name && rooms.length > 0 ? (
              <Stack spacing={0.3} sx={{ pl: 1.5, mt: 0.3 }}>
                {rooms.map(([roomName, count]) => (
                  <NavButton
                    key={roomName}
                    label={roomName}
                    count={count}
                    small
                    selected={room === roomName}
                    onClick={() => onRoomChange(room === roomName ? '' : roomName)}
                  />
                ))}
              </Stack>
            ) : null}
          </Box>
        ))}
        <Divider sx={{ my: 0.5 }} />
        <NavButton
          label="Архив"
          count={null}
          selected={Boolean(hiddenOnly)}
          onClick={() => activeChips?.toggleArchive?.()}
        />
        <NavButton
          label="Без привязки"
          count={Number.isFinite(Number(counts.unassigned)) ? Number(counts.unassigned) : null}
          selected={quick === 'unassigned'}
          onClick={() => onQuickChange(quick === 'unassigned' ? '' : 'unassigned')}
        />
      </Stack>
    </Paper>
  );

  const extraFilters = (
    <Stack direction="row" spacing={0.6} useFlexGap flexWrap="wrap" sx={{ mt: 1 }}>
      {FLEET_EXTRA_FILTERS.map(([key, label]) => {
        if (key.startsWith('account_') && !canManageComputers) return null;
        const disabled = !quickEnabled(key);
        const count = Number.isFinite(Number(counts[key])) ? Number(counts[key]) : null;
        return (
          <Chip
            key={key}
            size="small"
            clickable={!disabled}
            disabled={disabled}
            color={quick === key ? 'primary' : 'default'}
            variant={quick === key ? 'filled' : 'outlined'}
            label={count === null ? label : `${label} · ${count}`}
            sx={{ maxWidth: '100%', minHeight: 32, height: 'auto', '& .MuiChip-label': { whiteSpace: 'normal', py: 0.5 } }}
            onClick={() => !disabled && onQuickChange(quick === key ? '' : key)}
          />
        );
      })}
    </Stack>
  );

  const showSkeleton = loading && computers.length === 0;
  const empty = !loading && computers.length === 0 && !loadError;
  return (
    <Stack spacing={0.9} sx={{ minWidth: 0 }}>
      {showDashboard ? metricsStrip : null}
      {toolbar}
      <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, minWidth: 0, '& .MuiChip-root': { maxWidth: '100%' }, '& .MuiButton-root:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 } }}>
        <Typography variant="body2" role="status" color="text.secondary" sx={{ mr: 'auto', fontVariantNumeric: 'tabular-nums' }}>
          {loading ? 'Загрузка…' : loadError && !computers.length ? 'Список недоступен' : `Найдено: ${searchMeta.total}`}
        </Typography>
        {activeFilterCount > 0 && activeChips?.node}
        {activeFilterCount > 0 && <Button size="small" onClick={onResetFilters} sx={{ minHeight: { xs: 44, sm: 36 } }}>Сбросить</Button>}
        {hideVm172 && <Tooltip title="Показать виртуальные ПК с адресами 172.*">
          <Button data-testid="computers-hide-vm-hint" aria-label="Скрыты VM 172. Показать" color="inherit" size="small" endIcon={<CloseRoundedIcon />} onClick={onShowVm} sx={{ minHeight: { xs: 44, sm: 36 }, color: 'text.secondary' }}>Скрыты VM 172.*</Button>
        </Tooltip>}
      </Box>
      <Collapse in={filtersOpen} unmountOnExit>
        <Box id="fleet-filter-panel">
          {filterPanel}
          {extraFilters}
          {belowLg ? branchNav : null}
        </Box>
      </Collapse>
      {analyticsOpen ? analyticsNode : null}
      {staleError ? (
        <Alert severity="warning" role="status">
          Не удалось обновить список — показаны прежние данные.
        </Alert>
      ) : null}
      {refreshing || summaryLoading ? <LinearProgress aria-label="Фоновое обновление" sx={{ borderRadius: 1, height: 2 }} /> : null}
      <Box
        sx={{
          display: 'grid',
          gap: 1.2,
          gridTemplateColumns: { xs: 'minmax(0,1fr)', lg: '208px minmax(0,1fr)' },
          alignItems: 'start',
          minWidth: 0,
        }}
      >
        {belowLg ? null : branchNav}
        <Box sx={{ minWidth: 0 }}>
          {loadError && computers.length === 0 ? (
            <Alert
              severity="error"
              action={<Button color="inherit" size="small" onClick={onRetry}>Повторить</Button>}
            >
              Не удалось загрузить список компьютеров
            </Alert>
          ) : showSkeleton ? (
            <Stack spacing={1}>
              {[0, 1, 2, 3, 4].map((idx) => <Skeleton key={idx} variant="rounded" height={44} />)}
            </Stack>
          ) : empty ? (
            <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
              <Typography color="text.secondary">Нет данных по выбранным фильтрам.</Typography>
              <Button size="small" onClick={onResetFilters} sx={{ mt: 1 }}>
                Сбросить фильтры
              </Button>
            </Paper>
          ) : (
            <>
              {viewMode === 'table' ? (
                <Paper variant="outlined" sx={{ overflow: 'hidden' }}>
                  <FleetTable computers={computers} lastUpdatedAt={lastUpdatedAt} columns={columns} onOpen={onOpen} onOpenSection={onOpenSection} scope={scope} canReadScan={canReadScan} canManageComputers={canManageComputers} />
                </Paper>
              ) : tiles}
              {searchMeta.has_more ? (
                <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.7, py: 1.5 }}>
                  <Typography variant="caption" color="text.secondary">
                    Показано {computers.length} из {searchMeta.total}
                  </Typography>
                  <Button
                    variant="outlined"
                    onClick={onLoadMore}
                    disabled={loadingMore || refreshing}
                    sx={{ minHeight: 44, minWidth: 180 }}
                  >
                    {loadingMore ? (
                      <>
                        <CircularProgress size={16} thickness={5} sx={{ mr: 1 }} />
                        Загружаем…
                      </>
                    ) : 'Загрузить ещё'}
                  </Button>
                </Box>
              ) : searchMeta.total > computers.length ? (
                <Typography variant="caption" color="text.secondary" sx={{ textAlign: 'center', py: 1, display: 'block' }}>
                  Показано {computers.length} из {searchMeta.total}
                </Typography>
              ) : null}
            </>
          )}
        </Box>
      </Box>
    </Stack>
  );
}

function NavButton({ label, count, selected, onClick, small }) {
  return (
    <Box
      component="button"
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      sx={{
        display: 'flex',
        width: '100%',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 0.7,
        border: 0,
        borderRadius: 1,
        bgcolor: selected ? 'action.selected' : 'transparent',
        color: selected ? 'primary.main' : 'text.primary',
        font: 'inherit',
        fontSize: small ? 12.5 : 13.5,
        fontWeight: selected ? 700 : 500,
        cursor: 'pointer',
        textAlign: 'left',
        px: 0.8,
        py: small ? 0.45 : 0.65,
        minHeight: { xs: 44, sm: 36 },
        '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
        '&:hover': { bgcolor: selected ? 'action.selected' : 'action.hover' },
      }}
    >
      <Box component="span" sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</Box>
      {count === null || count === undefined ? null : (
        <Box component="span" sx={{ fontVariantNumeric: 'tabular-nums', color: 'text.secondary', fontSize: 12, flexShrink: 0 }}>{count}</Box>
      )}
    </Box>
  );
}
