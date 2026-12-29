import { memo } from 'react';
import { Avatar, Box, Chip, IconButton, Stack, TableCell, TableRow, Tooltip, Typography } from '@mui/material';
import DeleteOutlineOutlinedIcon from '@mui/icons-material/DeleteOutlineOutlined';
import { lighten } from '@mui/material/styles';
import { formatDateTime, formatShortDate, getInitials } from '../../../pages/tasks/taskFormatters';
import { stripMarkdownForPreview } from '../../../pages/tasks/taskRichText';
import { formatTaskAssigneesSummary } from '../../../pages/tasks/taskUserUtils';
import { buildTaskTagChips } from '../../../pages/tasks/taskTagModel';
import OverflowMenu from '../../common/OverflowMenu';

function TasksListTableRow({
  task,
  ui,
  alpha,
  taskDiscussionChatEnabled = false,
  projectLabel = '-',
  canDelete = false,
  menuItems = [],
  onOpen,
  onDelete,
  onMenuSelect,
}) {
  const descriptionPreview = stripMarkdownForPreview(task?.description_preview || task?.description);

  const [status, ...tags] = buildTaskTagChips(task, { ui, taskDiscussionChatEnabled, alpha });
  const details = tags.filter(tag => tag.key !== 'overdue');
  const person = formatTaskAssigneesSummary(task, { compact: true });
  const author = task?.created_by_full_name || task?.created_by_username;
  const changed = task?.updated_at || task?.created_at;
  const project = projectLabel && projectLabel !== '-' ? projectLabel : '';
  const expired = task?.is_overdue;
  const dueColor = theme => expired
    ? (theme.palette.mode === 'dark' ? '#ffa3aa' : 'error.dark')
    : (task?.due_at ? 'text.primary' : 'text.secondary');

  return (
    <TableRow
      key={task.id}
      hover
      data-testid={`tasks-list-row-${task.id}`}
      data-task-open-trigger={String(task.id)}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.currentTarget !== event.target) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onOpen?.();
      }}
      sx={{
        contentVisibility: 'auto', containIntrinsicSize: 'auto 66px',
        '& td': { borderColor: ui.borderSoft, py: 1.15 },
        cursor: 'pointer',
        '&:hover td, &:focus-visible td': { bgcolor: ui.actionHover },
        '&:hover td:first-of-type, &:focus-visible td:first-of-type': {
          boxShadow: theme => `inset 3px 0 ${theme.palette.primary.main}`,
        },
        '@media (prefers-reduced-motion: no-preference)': {
          '& td': { transition: 'background-color 135ms ease-out, box-shadow 135ms ease-out' },
        },
        '&:focus-visible': {
          outline: '2px solid',
          outlineColor: 'primary.main',
          outlineOffset: '-2px',
        },
      }}
    >
      <TableCell>
        <Typography title={task?.title} sx={{
          fontSize: '0.94rem', fontWeight: 650, lineHeight: 1.35, overflowWrap: 'anywhere',
          display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden',
        }}>{task?.title || 'Без названия'}</Typography>
        {(project || descriptionPreview || details.length > 0) && (
          <Stack direction="row" alignItems="center" useFlexGap flexWrap="wrap" gap={0.55} sx={{ mt: 0.4 }}>
            {(project || descriptionPreview) && (
              <Typography noWrap variant="caption" color="text.secondary" component="div"
                sx={{ minWidth: 0, maxWidth: '100%' }} title={[project, descriptionPreview].filter(Boolean).join(' · ')}>
                {project}{project && descriptionPreview && ' · '}
                {descriptionPreview && <span data-testid={`tasks-list-description-${task.id}`}>{descriptionPreview}</span>}
              </Typography>
            )}
            {details.map(tag => <Box component="span" key={tag.key} sx={{
              px: 0.7, py: 0.15, fontSize: '0.72rem', borderRadius: '5px', bgcolor: tag.bg,
              color: tag.key === 'priority' || (tag.key === 'comments' && task.has_unread_comments)
                ? 'text.primary' : 'text.secondary',
            }}>{tag.key === 'priority' ? `${tag.label} приоритет` : tag.label}</Box>)}
          </Stack>
        )}
      </TableCell>
      <TableCell>
        <Chip size="small" label={status.label} title={status.label} sx={{
          maxWidth: '100%', bgcolor: status.bg, fontSize: '0.76rem', fontWeight: 650, height: 25, borderRadius: '7px',
          color: theme => theme.palette.mode === 'dark' ? lighten(status.color, 0.52) : status.color,
          '& .MuiChip-label': { px: 1 },
        }} />
      </TableCell>
      <TableCell>
        <Stack direction="row" spacing={1} alignItems="center">
          {person !== '-' && <Avatar aria-hidden="true" sx={{
            bgcolor: 'action.selected', color: theme => theme.palette.mode === 'dark' ? 'primary.light' : 'primary.dark',
            fontWeight: 650, fontSize: '0.73rem', width: 30, height: 30,
            '@container task-list (max-width: 1030px)': { display: 'none' },
          }}>{getInitials(person)}</Avatar>}
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="body2" noWrap title={formatTaskAssigneesSummary(task)} sx={{ fontWeight: 600 }}>
              {person === '-' ? 'Не назначен' : person}
            </Typography>
            {author && <Typography component="div" variant="caption" noWrap color="text.secondary"
              title={`Постановщик — ${author}`}>Постановщик · {author}</Typography>}
          </Box>
        </Stack>
      </TableCell>
      <TableCell>
        <Typography variant="body2" sx={{ fontWeight: task?.due_at ? 600 : 400, color: dueColor, fontVariantNumeric: 'tabular-nums' }}>
          {task?.due_at ? formatDateTime(task.due_at) : 'Без срока'}
        </Typography>
        {expired && <Typography variant="caption" sx={{ color: dueColor }}>Просрочено</Typography>}
      </TableCell>
      <TableCell>
        <Typography variant="body2" title={formatDateTime(changed)} sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>
          {formatShortDate(changed) || '—'}
        </Typography>
      </TableCell>
      <TableCell>
        <Stack direction="row" alignItems="center" justifyContent="flex-end">
          {menuItems.length > 0 ? (
            <OverflowMenu
              label={`Действия задачи «${task?.title || 'Без названия'}»`}
              items={menuItems}
              onSelect={(key) => onMenuSelect?.(task, key)}
            />
          ) : null}
          {canDelete ? (
            <Tooltip title="Удалить задачу">
              <IconButton
                size="small"
                color="error"
                aria-label={`Удалить задачу «${task?.title || 'Без названия'}»`}
                onClick={(event) => {
                  event.stopPropagation();
                  onDelete?.(task);
                }}
                sx={{ flexShrink: 0 }}
              >
                <DeleteOutlineOutlinedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          ) : null}
        </Stack>
      </TableCell>
    </TableRow>
  );
}

export default memo(TasksListTableRow);
