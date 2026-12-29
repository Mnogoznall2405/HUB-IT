import { useLayoutEffect, useRef } from 'react';
import { Box, Button, ButtonBase, Stack, Typography } from '@mui/material';
import ChecklistRounded from '@mui/icons-material/ChecklistRounded';
import { taskPerspective } from '../../components/dashboard/taskPerspective';
import { useTasksListSlice } from './TasksPageContext';
import { hideMobileScrollbarSx } from './taskFormatters';

const compact = '@container task-desk (max-width: 1070px)';
const date = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });

function QueueItem({ item, viewer, active, onOpen, disabled }) {
  const role = taskPerspective(item, viewer);
  const closed = item.status === 'done';
  const late = !closed && item.is_overdue;
  const due = item.due_at && new Date(item.due_at);
  const person = role.group === 'mine' ? item.created_by_full_name : item.assignee_full_name;
  const when = due && Number.isFinite(due.getTime()) ? date.format(due) : 'Без срока';
  return (
    <ButtonBase aria-current={active ? 'page' : undefined} disabled={disabled}
      onClick={() => { if (!active) onOpen(item.id); }}
      sx={{
        width: '100%', display: 'block', textAlign: 'left', px: 1.5, py: 1.2, borderRadius: '9px',
        bgcolor: active ? 'action.selected' : 'transparent',
        borderLeft: '3px solid transparent',
        '&::before': {
          content: '""', position: 'absolute', left: -3, top: '12%', bottom: '12%', width: 3,
          bgcolor: 'primary.main', borderRadius: '0 3px 3px 0', opacity: active ? 1 : 0,
          transform: active ? 'scaleY(1)' : 'scaleY(.35)',
        },
        '@media (prefers-reduced-motion: no-preference)': {
          transition: 'background-color 150ms ease-out, transform 110ms ease-out',
          '&::before': { transition: 'opacity 120ms, transform 180ms cubic-bezier(.2,.8,.2,1)' },
          '&:active': { transform: 'scale(.985)' },
        },
        '&:hover': { bgcolor: active ? 'action.selected' : 'action.hover' }, '&.Mui-focusVisible': { outline: '2px solid currentColor', outlineOffset: -2 },
        [compact]: { width: 215, flex: '0 0 215px', py: 0.6, px: 1 },
      }}>
      <Stack direction="row" spacing={0.75} justifyContent="space-between" alignItems="center">
        <Typography variant="caption" fontWeight={650} color={active ? 'primary.main' : 'text.secondary'}>
          {closed ? 'Закрыта' : role.label}
        </Typography>
        <Typography variant="caption" color={late ? 'error.main' : 'text.secondary'}>{when}</Typography>
      </Stack>
      <Typography variant="body2" fontWeight={700} title={item.title}
        sx={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflowWrap: 'anywhere',
          overflow: 'hidden', my: 0.35, [compact]: { WebkitLineClamp: 1 } }}>{item.title}</Typography>
      <Typography variant="caption" noWrap color={late ? 'error.main' : 'text.secondary'}
        sx={{ display: 'block', [compact]: { display: 'none' } }}>
        {late ? 'Просрочено · ' : ''}{person || role.detail || item.project_name || ''}
      </Typography>
    </ButtonBase>
  );
}

export default function TaskQueue({ current, selected, viewer, onOpen, disabled }) {
  const { visibleTaskItems = [], loading, hasMoreTasks, loadMoreTasks } = useTasksListSlice();
  const list = useRef(null);
  const found = visibleTaskItems.some(item => String(item.id) === selected);
  const rows = !found && current ? [current, ...visibleTaskItems] : visibleTaskItems;
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, found, current?.id]);

  return <Box component="nav" aria-label="Очередь задач" sx={{
    width: 'clamp(214px, 19%, 290px)', flexShrink: 0, borderRadius: '11px', border: 1,
    borderColor: 'divider', bgcolor: 'background.paper', display: 'flex', flexDirection: 'column', minHeight: 0,
    [compact]: { width: '100%', flexDirection: 'row', alignItems: 'center', mb: 1 },
    '@container task-desk (max-width: 610px)': { display: 'none' },
  }}>
    <Stack direction="row" alignItems="center" spacing={1} sx={{ p: 1.5, pb: 1, [compact]: { p: 1 } }}>
      <ChecklistRounded fontSize="small" color="primary" />
      <Typography fontWeight={750} sx={{ whiteSpace: 'nowrap' }}>Мой день</Typography>
    </Stack>
    <Box ref={list} role="group" aria-label="Мой день" tabIndex={0}
      sx={{ minWidth: 0, overflow: 'auto', p: 0.65,
      '@container task-desk (width > 1070px)': hideMobileScrollbarSx,
      '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 },
      display: 'flex', flexDirection: 'column', gap: 0.4, '& > *': { flexShrink: 0 },
      [compact]: { flexDirection: 'row', flex: 1, p: 0.35, scrollbarWidth: 'thin',
        scrollbarColor: theme => theme.palette.text.disabled + ' transparent' } }}>
      {rows.map(item => {
        const active = String(item.id) === selected;
        return <QueueItem key={item.id} item={active && current ? current : item} active={active}
          viewer={viewer} disabled={disabled} onOpen={onOpen} />;
      })}
      {!rows.length && <Typography sx={{ p: 1 }} color="text.secondary" variant="body2">
        {loading ? 'Загрузка…' : 'Список пуст'}
      </Typography>}
      {hasMoreTasks && <Button disabled={loading} onClick={loadMoreTasks}>Показать ещё</Button>}
    </Box>
  </Box>;
}
