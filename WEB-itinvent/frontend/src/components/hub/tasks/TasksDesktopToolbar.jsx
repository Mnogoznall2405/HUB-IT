import SearchRounded from '@mui/icons-material/SearchRounded';
import CloseRounded from '@mui/icons-material/CloseRounded';
import AddIcon from '@mui/icons-material/Add';
import AssignmentIcon from '@mui/icons-material/Assignment';
import FilterListIcon from '@mui/icons-material/FilterList';
import RefreshIcon from '@mui/icons-material/Refresh';
import {
  Box,
  Button,
  Card,
  InputBase,
  Collapse,
  useMediaQuery,
  IconButton,
  Stack,
  Tab,
  Tabs,
  Tooltip,
  Typography,
} from '@mui/material';
import PageTopBar from '../../layout/PageTopBar';
import { TourButton } from '../../tours/TourProvider';
import TaskRoleScopeSwitch from '../TaskRoleScopeSwitch';
import { getTaskUnreadFocusLabel } from '../../../lib/taskNavigation';
import { focusOptions } from '../../../pages/tasks/taskConstants';
import { TASK_MODE_OPTIONS } from '../../../pages/tasksViewModel';
import { getOfficePanelSx } from '../../../theme/officeUiTokens';

export default function TasksDesktopToolbar({
  ui,
  pageMode = 'list',
  onPageModeChange,
  isTaskDataMode = true,
  boardSummaryItems = [],
  canWriteTasks = false,
  canCreateTasks = false,
  onRefresh,
  onOpenTaxonomy,
  onOpenCreate,
  onPrefetchCreateMeta,
  onPrefetchAnalytics,
  viewMode = 'my',
  onPersonalRoleChange,
  personalRoleCounts = {},
  secondaryViewMode = '',
  onSecondaryViewModeChange,
  canManageAllTasks = false,
  canUseControllerTab = false,
  focusMode = '',
  focusCounts = {},
  taskDiscussionChatEnabled = false,
  onFocusModeChange,
  showFilters = false,
  onToggleFilters,
  activeFilterCount = 0,
  query = '',
  onQueryChange,
  searchInputRef,
  filtersPanel = null,
  quickFilters = null,
}) {
  const openCount = boardSummaryItems.find(item => item.key === 'open');
  const extraFilters = Math.max(0, activeFilterCount - Number(Boolean(query)) - Number(Boolean(focusMode && focusMode !== 'all')));
  const allowMotion = useMediaQuery('(prefers-reduced-motion: no-preference)');
  const tabIndicator = {
    borderRadius: '2px', height: 2,
    transition: allowMotion ? 'left 175ms cubic-bezier(.2,.8,.2,1), width 175ms ease-out' : 'none',
  };

  const topBarTabs = (
    <Box sx={{ minWidth: 0, maxWidth: '100%', flexShrink: 0,
      '@container task-tools (max-width: 1030px)': { order: 1, width: '100%' } }}>
      <Tabs
        data-tour="task-modes" aria-label="Вид задач"
        value={pageMode}
        onChange={(_, value) => onPageModeChange?.(value)}
        variant="scrollable"
        allowScrollButtonsMobile
        sx={{
          minHeight: 32,
          '& .MuiTab-root': { textTransform: 'none', fontWeight: 650, minHeight: 36, minWidth: 0, px: 1.2, fontSize: '0.8rem' },
          '& .MuiTabs-indicator': tabIndicator,
        }}
      >
        {TASK_MODE_OPTIONS.map((option) => (
          <Tab
            key={option.value}
            value={option.value}
            label={option.label}
            onMouseEnter={option.value === 'analytics' ? () => onPrefetchAnalytics?.() : undefined}
          />
        ))}
      </Tabs>
    </Box>
  );

  const topBarActions = (
    <Stack direction="row" spacing={0.45} alignItems="center" sx={{ flexShrink: 0 }}>
      <TourButton />
      <Tooltip title="Обновить">
        <span>
          <IconButton
            size="small"
            aria-label="Обновить"
            onClick={() => void onRefresh?.()}
            sx={{ width: 32, height: 32, borderRadius: '10px', border: '1px solid', borderColor: ui.actionBorder, bgcolor: ui.actionBg }}
          >
            <RefreshIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
      {canWriteTasks ? (
        <Tooltip title="Справочники">
          <span>
            <IconButton
              size="small"
              aria-label="Справочники"
              onClick={onOpenTaxonomy}
              sx={{ width: 32, height: 32, borderRadius: '10px', border: '1px solid', borderColor: ui.actionBorder, bgcolor: ui.actionBg }}
            >
              <AssignmentIcon sx={{ fontSize: 17 }} />
            </IconButton>
          </span>
        </Tooltip>
      ) : null}
      {canCreateTasks ? (
        <Button
          size="small"
          variant="contained"
          startIcon={<AddIcon />}
          onClick={onOpenCreate}
          data-tour="task-create"
          onMouseEnter={() => onPrefetchCreateMeta?.()}
          sx={{ minHeight: 32, textTransform: 'none', fontWeight: 850, borderRadius: '10px', boxShadow: 'none', px: 1.25 }}
        >
          Новая задача
        </Button>
      ) : null}
    </Stack>
  );

  return (
    <Box data-testid="tasks-desktop-toolbar" sx={{ flexShrink: 0, containerType: 'inline-size', containerName: 'task-tools' }}>
      <PageTopBar title="Задачи" tabs={topBarTabs} actions={topBarActions} sx={{ mb: 1, rowGap: 0.25 }}>
        {isTaskDataMode ? (
          <Stack direction="row" alignItems="center" spacing={1.5} sx={{ flex: 1, minWidth: 0, justifyContent: 'flex-end' }}>
            {openCount && <Typography variant="caption" color="text.secondary" noWrap
              sx={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
              {`${openCount.label}: ${openCount.value}`}
            </Typography>}
            <Stack data-tour="task-search" direction="row" alignItems="center" spacing={0.75} sx={{
              minWidth: 0, flex: '0 1 320px', bgcolor: ui.actionBg, border: '1px solid', borderColor: ui.actionBorder,
              px: 1, borderRadius: '10px', height: 36, '&:focus-within': { borderColor: 'primary.main' },
            }}>
              <SearchRounded fontSize="small" sx={{ color: ui.subtleText }} />
              <InputBase inputRef={searchInputRef} value={query} onChange={event => onQueryChange?.(event.target.value)}
                placeholder="Поиск по задачам" inputProps={{ 'aria-label': 'Поиск по задачам' }}
                sx={{ flex: 1, minWidth: 0, fontSize: '0.85rem' }} />
              {query && <IconButton size="small" aria-label="Очистить поиск" onClick={() => {
                onQueryChange?.('');
                searchInputRef?.current?.focus();
              }}><CloseRounded fontSize="small" /></IconButton>}
            </Stack>
          </Stack>
        ) : (
          <Typography variant="caption" sx={{ color: ui.subtleText, lineHeight: 1.1, minWidth: 0 }} noWrap>
            Сводка и контроль сроков
          </Typography>
        )}
      </PageTopBar>

      {isTaskDataMode ? (
        <Card sx={{ ...getOfficePanelSx(ui, { mb: 1, p: 0.85, borderRadius: '9px', flexShrink: 0 }) }}>
          <Stack spacing={0.55}>
            <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={0.8} useFlexGap flexWrap="wrap" sx={{ minHeight: 32 }}>
              <Stack direction="row" spacing={0.65} alignItems="center" sx={{ flex: '1 0 auto', maxWidth: '100%', minWidth: 0 }}>
                <TaskRoleScopeSwitch
                  value={viewMode}
                  onChange={onPersonalRoleChange}
                  counts={personalRoleCounts}
                  assigneeLabel={pageMode === 'list' ? 'Мои' : undefined}
                />
                <Box sx={{ minWidth: 0 }}>
                  <Tabs
                    aria-label="Область задач"
                    value={secondaryViewMode || false}
                    onChange={(_, value) => {
                      if (value) onSecondaryViewModeChange?.(value);
                    }}
                    variant="scrollable"
                    allowScrollButtonsMobile
                    sx={{
                      minHeight: 32,
                      '& .MuiTab-root': { textTransform: 'none', fontWeight: 650, minHeight: 34, minWidth: 0, px: 1.3, fontSize: '0.79rem' },
                      '& .MuiTabs-indicator': tabIndicator,
                    }}
                  >
                    {canManageAllTasks && <Tab value="all" label="Все задачи" />}
                    <Tab value="department" label="Отдел" />
                    {canUseControllerTab && <Tab value="controller" label="На контроле" />}
                  </Tabs>
                </Box>
              </Stack>

              <Stack direction="row" spacing={1} alignItems="center" sx={{ minWidth: 0, maxWidth: '100%',
                '@container task-tools (max-width: 1120px)': { width: '100%', justifyContent: 'space-between' } }}>
                {quickFilters || (
                  <Stack direction="row" spacing={0.5} role="group" aria-label="Быстрые фильтры задач"
                    sx={{ minWidth: 0, overflowX: 'auto' }}>
                    {focusOptions.map(option => {
                      const chosen = focusMode === option.value;
                      const count = focusCounts[option.value] || 0;
                      const urgent = option.value === 'overdue' && count > 0;
                      return <Button key={option.value} size="small" aria-pressed={chosen}
                        onClick={() => onFocusModeChange?.(option.value)}
                        sx={{
                          flexShrink: 0, gap: 0.75, minWidth: 0, minHeight: 32, px: 1, borderRadius: '8px',
                          fontSize: '0.8rem', textTransform: 'none', fontWeight: 600,
                          color: chosen ? 'text.primary' : 'text.secondary', bgcolor: chosen ? 'action.selected' : 'transparent',
                          '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
                        }}>
                        {option.value === 'comments' ? getTaskUnreadFocusLabel(taskDiscussionChatEnabled) : option.label}
                        <Box component="span" sx={{ px: 0.6, minWidth: 18, lineHeight: '19px', fontSize: '0.74rem',
                          fontVariantNumeric: 'tabular-nums', borderRadius: '6px', bgcolor: urgent ? 'rgba(230,70,75,.14)' : 'action.hover',
                          color: urgent ? theme => theme.palette.mode === 'dark' ? '#ffa6ab' : 'error.dark' : 'inherit' }}>
                          {count}
                        </Box>
                      </Button>;
                    })}
                  </Stack>
                )}
                <Button
                  size="small"
                  variant={showFilters ? 'contained' : 'outlined'}
                  aria-label={`${showFilters ? 'Свернуть' : 'Развернуть'} фильтры${extraFilters ? `, выбрано ${extraFilters}` : ''}`}
                  aria-expanded={showFilters}
                  startIcon={<FilterListIcon sx={{
                    transform: showFilters ? 'rotate(180deg)' : 'none',
                    transition: allowMotion ? 'transform 170ms ease-out' : 'none',
                  }} />}
                  onClick={onToggleFilters}
                  data-tour="task-filters"
                  sx={{
                    '&&': { minHeight: 34, flexShrink: 0 },
                    ...(!showFilters && { color: theme => theme.palette.mode === 'dark' ? 'primary.light' : 'primary.dark' }),
                    textTransform: 'none',
                    fontWeight: 850,
                    borderRadius: '9px',
                    px: 1,
                    py: 0.25,
                    whiteSpace: 'nowrap',
                    boxShadow: 'none',
                  }}
                >
                  Фильтры{extraFilters > 0 ? ` · ${extraFilters}` : ''}
                </Button>
              </Stack>
            </Stack>

            <Collapse in={showFilters} timeout={allowMotion ? { enter: 185, exit: 135 } : 0}
              unmountOnExit {...(!showFilters ? { inert: '' } : {})}>
              {filtersPanel}
            </Collapse>
          </Stack>
        </Card>
      ) : null}
    </Box>
  );
}
