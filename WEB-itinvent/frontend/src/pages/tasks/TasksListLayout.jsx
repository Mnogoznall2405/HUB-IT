import { useCallback, useLayoutEffect, useRef } from 'react';
import { Alert, Box, Button, Stack } from '@mui/material';
import TasksDataModeRouter from '../../components/hub/tasks/TasksDataModeRouter';
import TasksMobileHeader from '../../components/hub/tasks/TasksMobileHeader';
import TasksDesktopToolbar from '../../components/hub/tasks/TasksDesktopToolbar';
import TasksBoardFiltersContainer from '../../components/hub/tasks/containers/TasksBoardFiltersContainer';
import {
  useTasksAnalyticsSlice,
  useTasksCreateSlice,
  useTasksDetailSlice,
  useTasksFiltersSlice,
  useTasksListSlice,
  useTasksUiSlice,
} from './TasksPageContext';
import { useTasksAnalyticsViewProps } from './TasksAnalyticsPanel';
import { getTaskUnreadFocusLabel } from '../../lib/taskNavigation';

function TaskQuickFilters({ filters, mobile }) {
  const { dueState, statusFilter, focusMode, setDueState, setFocusMode, boardFiltersPanelProps } = filters;
  const toggleDue = (value) => {
    const active = dueState === value || (value === 'overdue' && focusMode === 'overdue');
    if (focusMode === 'overdue') setFocusMode('all');
    setDueState(active ? '' : value);
  };
  const review = statusFilter === 'review' || focusMode === 'review';
  const toggleReview = () => {
    if (focusMode === 'review') setFocusMode('all');
    boardFiltersPanelProps.onStatusFilterChange(review ? '' : 'review');
  };
  const options = [
    ['Сегодня', dueState === 'today', () => toggleDue('today')],
    ['Просрочены', dueState === 'overdue' || focusMode === 'overdue', () => toggleDue('overdue')],
    ['На проверке', review, toggleReview],
  ];
  if (!mobile) {
    const comments = focusMode === 'comments';
    options.push([getTaskUnreadFocusLabel(filters.taskDiscussionChatEnabled), comments, () => setFocusMode(comments ? 'all' : 'comments')]);
  }
  return (
    <Stack
      role="group"
      aria-label="Быстрые фильтры задач"
      direction="row"
      spacing={0.5}
      useFlexGap
      sx={{ minWidth: 0, flexWrap: 'wrap' }}
    >
      {options.map(([label, active, toggle]) => (
        <Button
          key={label}
          aria-pressed={active}
          title={label === 'Сегодня' ? 'Дата срока по серверу (UTC)' : undefined}
          onClick={() => {
            filters.commitSearch();
            toggle();
          }}
          variant={active ? 'contained' : 'outlined'}
          disableElevation
          sx={{
            flex: mobile ? '1 1 auto' : undefined,
            minWidth: 0,
            '&&': { minHeight: mobile ? 44 : 36 },
            px: mobile ? 0.5 : 1,
            borderRadius: '10px',
            fontSize: mobile ? '0.78rem' : '0.8rem',
            fontWeight: 750,
            lineHeight: 1.2,
            textTransform: 'none',
            whiteSpace: 'nowrap',
            ...(!active ? { borderColor: 'divider', color: 'text.primary' } : {}),
            '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'text.primary', outlineOffset: -3 },
          }}
        >
          {label}
        </Button>
      ))}
    </Stack>
  );
}

export default function TasksListLayout() {
  const ui = useTasksUiSlice();
  const list = useTasksListSlice();
  const filters = useTasksFiltersSlice();
  const create = useTasksCreateSlice();
  const detail = useTasksDetailSlice();
  const analytics = useTasksAnalyticsSlice();
  const analyticsViewProps = useTasksAnalyticsViewProps();
  const listScrollRef = useRef(null);
  // Reset only for a new result set, not for paging or returning from a task.
  useLayoutEffect(() => {
    if (listScrollRef.current) listScrollRef.current.scrollTop = 0;
  }, [
    filters.debouncedQ, filters.viewMode, filters.statusFilter, filters.dueState,
    filters.focusMode, filters.hasAttachments, filters.unreadCommentsOnly,
    filters.controllerFilter, filters.departmentFilter, filters.dateSortDirection, list.assigneeFilter,
  ]);

  const handleToggleCompletedTasks = useCallback(
    () => filters.setCompletedTasksOpen((current) => !current),
    [filters.setCompletedTasksOpen],
  );

  const handleRefresh = useCallback(() => {
    if (filters.pageMode === 'analytics') {
      void analytics.loadTaskAnalytics({ force: true });
    } else {
      void list.loadTasks();
    }
  }, [analytics.loadTaskAnalytics, filters.pageMode, list.loadTasks]);

  const handleOpenNoDueTasks = useCallback(() => {
    filters.setPageMode('deadlines');
    filters.setDueState('none');
  }, [filters.setDueState, filters.setPageMode]);

  const handleCalendarGoToToday = useCallback(() => {
    list.setCalendarMonth(new Date());
  }, [list.setCalendarMonth]);

  return (
    <>
      {ui.isMobile ? (
        <Box sx={{ px: 1, pt: 0.75, pb: 0.35, flexShrink: 0 }}>
          <TasksMobileHeader
            ui={ui.ui}
            mobileTasksCopy={filters.mobileTasksCopy}
            modeLabel={filters.mobileModeLabel}
            itemCount={filters.pageMode === 'analytics'
              ? Number(analytics.analyticsPayload?.summary?.total || 0)
              : list.visibleTaskItems.length}
            subtitle={filters.mobileHeaderSubtitle}
            isTaskDataMode={list.isTaskDataMode}
            searchOpen={filters.mobileSearchOpen}
            onSearchOpenChange={filters.setMobileSearchOpen}
            q={filters.q}
            onQChange={filters.setQ}
            searchInputRef={filters.searchInputRef}
            activeFilterCount={filters.activeFilterCount}
            onOpenNavigation={() => filters.setMobileBoardFiltersOpen(true)}
            bottomMode={filters.mobileBottomMode}
            primaryModeOptions={filters.mobilePrimaryModeOptions}
            onPageModeChange={filters.setPageMode}
            viewMode={filters.viewMode}
            onPersonalRoleChange={filters.handlePersonalRoleChange}
            personalRoleCounts={filters.personalRoleCounts}
          />
          {filters.pageMode === 'list' && <TaskQuickFilters filters={filters} mobile />}
        </Box>
      ) : null}

      {!ui.isMobile ? (
        <TasksDesktopToolbar
          ui={ui.ui}
          pageMode={filters.pageMode}
          onPageModeChange={filters.setPageMode}
          isTaskDataMode={list.isTaskDataMode}
          boardSummaryItems={filters.boardSummaryItems}
          canWriteTasks={filters.canWriteTasks}
          canCreateTasks={filters.canCreateTasks}
          onRefresh={handleRefresh}
          onOpenTaxonomy={() => create.setTaxonomyOpen(true)}
          onOpenCreate={() => create.setCreateOpen(true)}
          onPrefetchCreateMeta={create.prefetchCreateMeta}
          onPrefetchAnalytics={analytics.prefetchAnalytics}
          viewMode={filters.viewMode}
          onPersonalRoleChange={filters.handlePersonalRoleChange}
          personalRoleCounts={filters.personalRoleCounts}
          secondaryViewMode={filters.secondaryViewMode}
          onSecondaryViewModeChange={filters.setViewMode}
          canManageAllTasks={filters.canManageAllTasks}
          canUseControllerTab={filters.canUseControllerTab}
          focusMode={filters.focusMode}
          focusCounts={list.focusCounts}
          taskDiscussionChatEnabled={filters.taskDiscussionChatEnabled}
          onFocusModeChange={filters.setFocusMode}
          showFilters={filters.showFilters}
          onToggleFilters={() => filters.setShowFilters((prev) => !prev)}
          activeFilterCount={filters.activeFilterCount}
          filtersPanel={<TasksBoardFiltersContainer {...filters.boardFiltersPanelProps} />}
          quickFilters={filters.pageMode === 'list' ? <TaskQuickFilters filters={filters} /> : null}
        />
      ) : null}

      <Box sx={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {list.listTruncated && filters.viewMode === 'department' ? (
          <Alert severity="warning" sx={{ mx: { xs: 1, md: 0 }, mb: 0.75, flexShrink: 0 }}>
            Показаны не все задачи отдела: достигнут лимит выборки 2000 записей. Сузьте фильтры для полного списка.
          </Alert>
        ) : null}
        <TasksDataModeRouter
          pageMode={filters.pageMode}
          isMobile={ui.isMobile}
          ui={ui.ui}
          theme={ui.theme}
          loading={list.loading}
          visibleTaskItems={list.visibleTaskItems}
          taskItems={list.taskItems}
          taskListSections={list.taskListSections}
          dateSortDirection={filters.dateSortDirection}
          onDateSortDirectionChange={filters.setDateSortDirection}
          completedTasksOpen={filters.completedTasksOpen}
          onToggleCompletedTasks={handleToggleCompletedTasks}
          taskDiscussionChatEnabled={filters.taskDiscussionChatEnabled}
          activeTaskProjects={list.activeTaskProjects}
          canDeleteTask={detail.canDeleteTask}
          getTaskActionMenuItems={detail.getTaskActionMenuItems}
          onOpenTask={detail.openTaskDetails}
          onDeleteTask={detail.handleDeleteTask}
          onTaskMenuSelect={detail.handleTaskMenuAction}
          deadlineBuckets={list.deadlineBuckets}
          canCreateTasks={filters.canCreateTasks}
          onCreateWithPreset={create.openCreateTaskWithPreset}
          renderTaskCard={list.renderTaskCard}
          calendarPayload={list.calendarPayload}
          onShiftMonth={list.shiftCalendarMonth}
          onCalendarGoToToday={handleCalendarGoToToday}
          onOpenNoDueTasks={handleOpenNoDueTasks}
          ganttPayload={list.ganttPayload}
          columnData={list.columnData}
          mobileBoardItems={list.mobileBoardItems}
          focusMode={filters.focusMode}
          analyticsViewProps={analyticsViewProps}
          hasMoreTasks={list.hasMoreTasks}
          onLoadMoreTasks={list.loadMoreTasks}
          tasksTotal={list.tasksTotal}
          listScrollRef={listScrollRef}
        />
      </Box>
    </>
  );
}
