import { useEffect, useRef, useState } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Avatar,
  Box,
  Button,
  Checkbox,
  Chip,
  Divider,
  Drawer,
  Grid,
  IconButton,
  List,
  ListItem,
  ListItemAvatar,
  ListItemText,
  Stack,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import AddIcon from '@mui/icons-material/Add';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import CalendarMonthOutlinedIcon from '@mui/icons-material/CalendarMonthOutlined';
import ChecklistOutlinedIcon from '@mui/icons-material/ChecklistOutlined';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DownloadIcon from '@mui/icons-material/Download';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import FlagIcon from '@mui/icons-material/Flag';
import ModeCommentOutlinedIcon from '@mui/icons-material/ModeCommentOutlined';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import ThumbUpOffAltIcon from '@mui/icons-material/ThumbUpOffAlt';
import MarkdownRenderer from '../../MarkdownRenderer';
import OverflowMenu from '../../../common/OverflowMenu';
import {
  TASK_DETAIL_TABS,
  getDefaultTaskDetailTab,
  getTaskCommentsTabLabel,
  getTaskUnreadBadgeLabel,
  normalizeTaskDetailTab,
} from '../../../../lib/taskNavigation';

export {
  TASK_DETAIL_TABS,
  getDefaultTaskDetailTab,
  normalizeTaskDetailTab,
} from '../../../../lib/taskNavigation';
import {
  clampTextSx,
  renderKvRows,
  renderObserverBlock,
  getTaskUserLabel,
  getChecklistStats,
  getTaskViewCount,
  getTaskLikeCount,
  formatMobileDueText,
  formatTaskAssigneesSummary,
  TaskMobilePersonRow,
  TaskMobileRailButton,
} from './taskDetailShared';
import { TaskParentLink } from '../TaskSubtasksSection';

function TaskSummaryLine({ task, ui, mobile = false }) {
  const name = formatTaskAssigneesSummary(task, { compact: true });
  const fullDate = formatMobileDueText(task.due_at);
  const date = task.due_at ? new Date(task.due_at) : null;
  const shortDate = mobile && date && Number.isFinite(date.getTime())
    ? date.toLocaleString('ru-RU', {
        day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
        ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: '2-digit' }),
      }).replace(',', '')
    : fullDate;
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', minWidth: 0, gap: 0.75, color: ui.mutedText, fontSize: mobile ? '0.78rem' : '0.8125rem', lineHeight: 1.45, ...(mobile && task.is_overdue ? { flexWrap: 'wrap' } : {}) }}>
      <Typography component="span" noWrap title={name} sx={{ minWidth: 0, font: 'inherit' }}>{name === '-' ? 'Не назначен' : name}</Typography>
      <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, gap: 0.35, color: task.is_overdue ? 'error.main' : 'inherit' }}>
        <CalendarMonthOutlinedIcon sx={{ fontSize: 15 }} />
        <span title={fullDate}>{task.is_overdue ? `Просрочено: ${shortDate}` : shortDate}</span>
      </Box>
    </Box>
  );
}

export function TaskDetailHeader({
  task,
  statusMeta,
  priorityMeta,
  transferLabel,
  isTransferReminder,
  mobileTitle = 'Задача',
  onBack,
  backLabel = 'К списку',
  onCopyLink,
  mobile = false,
  compact = false,
  archiveComments = false,
  actionMenuItems = [],
  onActionMenuSelect,
  onOpenParent,
  ui,
  theme,
}) {
  const priority = priorityMeta;
  const chips = (
    <Stack direction="row" spacing={0.55} sx={{ flexWrap: 'wrap', gap: 0.55 }}>
      <Chip
        size="small"
        label={statusMeta.label}
        sx={{ fontWeight: 800, bgcolor: statusMeta.bg, color: statusMeta.color }}
      />
      {priority?.value !== 'normal' && (
        <Chip
          size="small"
          icon={<FlagIcon sx={{ fontSize: '12px !important', color: `${priority.dotColor} !important` }} />}
          label={priority.label}
          sx={{
            fontWeight: 800,
            bgcolor: alpha(priority.dotColor, 0.12),
            color: priority.dotColor,
            '& .MuiChip-icon': { ml: '2px' },
          }}
        />
      )}
      {isTransferReminder && (
        <Chip
          size="small"
          label={transferLabel}
          sx={{ fontWeight: 800, bgcolor: 'rgba(37,99,235,0.12)', color: '#2563eb' }}
        />
      )}
      {task?.is_overdue && (
        <Chip
          size="small"
          label="Просрочено"
          sx={{ fontWeight: 800, bgcolor: 'rgba(220,38,38,0.12)', color: '#dc2626' }}
        />
      )}
      {task?.is_observer && (
        <Chip
          size="small"
          icon={<VisibilityOutlinedIcon sx={{ fontSize: '12px !important' }} />}
          label="Наблюдатель"
          sx={{ fontWeight: 800, bgcolor: 'rgba(0,121,107,0.12)', color: '#00796b' }}
        />
      )}
      {task?.has_unread_comments && (
        <Chip
          size="small"
          label={getTaskUnreadBadgeLabel(archiveComments)}
          sx={{ fontWeight: 800, bgcolor: 'rgba(37,99,235,0.12)', color: '#2563eb' }}
        />
      )}
      {Number(task?.comments_count || 0) > 0 && (
        <Chip
          size="small"
          label={`${archiveComments ? 'Архив' : 'Комментарии'}: ${task.comments_count}`}
          sx={{ fontWeight: 700 }}
        />
      )}
      {Number(task?.attachments_count || 0) > 0 && (
        <Chip size="small" label={`${archiveComments ? 'В задаче' : 'Файлы'}: ${task.attachments_count}`} sx={{ fontWeight: 700 }} />
      )}
    </Stack>
  );

  const [expanded, setExpanded] = useState(false);
  useEffect(() => setExpanded(false), [task?.id]);

  if (mobile) {
    return (
      <Box
        data-testid="task-detail-mobile-header"
        sx={{
          position: 'sticky',
          top: 0,
          zIndex: 2,
          flexShrink: 0,
          px: 0.75,
          py: 0.55,
          borderBottom: '1px solid',
          borderColor: theme.palette.mode === 'dark' ? alpha('#fff', 0.08) : ui.borderSoft,
          bgcolor: alpha(ui.pageBg, 0.98),
          backdropFilter: 'blur(10px)',
        }}
      >
        <Stack direction="row" alignItems="center" spacing={0.5}>
          <IconButton aria-label={backLabel} onClick={onBack} sx={{ width: 44, height: 44, color: ui.textPrimary }}><ArrowBackIcon /></IconButton>
          <Box sx={{ minWidth: 0, flex: 1 }}>
            {compact && task ? (
              <Box component="button" type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
                sx={{ display: 'flex', alignItems: 'center', textAlign: 'left', width: '100%', minHeight: 44, border: 0, p: 0, color: ui.textPrimary, bgcolor: 'transparent', '&:focus-visible': { outline: '2px solid currentColor' } }}>
                <Typography data-testid="task-detail-mobile-title" component="span" sx={{ fontSize: '0.98rem', fontWeight: 850, lineHeight: 1.2, overflowWrap: 'anywhere', ...(expanded ? { maxHeight: '22dvh', overflowY: 'auto' } : clampTextSx(2)) }}>{task.title}</Typography>
                <ExpandMoreIcon sx={{ fontSize: 18, transform: expanded ? 'rotate(180deg)' : undefined }} />
              </Box>
            ) : (
              <Typography data-testid="task-detail-mobile-title" sx={{ fontSize: '1rem', fontWeight: 850 }}>{mobileTitle}</Typography>
            )}
          </Box>
          {priority && priority.value !== 'normal' && <FlagIcon titleAccess={priority.label} sx={{ color: priority.dotColor, fontSize: 19 }} />}
          {actionMenuItems.length > 0 && <Box data-testid="task-detail-mobile-actions" sx={{ '& .MuiIconButton-root': { width: 44, height: 44 } }}>
            <OverflowMenu label="Действия задачи" size="medium" items={actionMenuItems} onSelect={onActionMenuSelect} />
          </Box>}
        </Stack>
        {task && mobileTitle !== 'Чек-лист' && (
          <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap sx={{ px: 0.75, pb: 0.5 }}>
            <Chip size="small" label={statusMeta.label} sx={{ flexShrink: 0, fontWeight: 800, bgcolor: statusMeta.bg, color: statusMeta.color }} />
            <TaskSummaryLine task={task} ui={ui} mobile />
          </Stack>
        )}
      </Box>
    );
  }

  if (compact) {
    return (
      <Box
        data-testid="task-detail-compact-header"
        sx={{
          position: 'sticky',
          top: 0,
          zIndex: 2,
          px: { xs: 1, md: 1.25 },
          py: 0.5,
          borderBottom: '1px solid',
          borderColor: ui.borderSoft,
          bgcolor: alpha(ui.pageBg, 0.96),
          backdropFilter: 'blur(10px)',
        }}
      >
        <Stack direction="row" spacing={0.75} alignItems="center" sx={{ minHeight: 40 }}>
          <Button
            aria-label={backLabel}
            variant="outlined"
            size="small"
            startIcon={<ArrowBackIcon />}
            onClick={onBack}
            sx={{
              minHeight: 40,
              px: 1,
              textTransform: 'none',
              fontWeight: 700,
              borderRadius: '10px',
              flexShrink: 0,
            }}
          >
              {backLabel}
          </Button>

          <Stack direction="row" spacing={0.75} alignItems="center" sx={{ flex: 1, minWidth: 0 }}>
            <Box sx={{ minWidth: 0 }}>
              <Typography
                title={task?.title || 'Карточка задачи'}
                noWrap
                sx={{ minWidth: 0, fontWeight: 900, fontSize: '1.05rem', lineHeight: 1.2 }}
              >
                {task?.title || 'Карточка задачи'}
              </Typography>
              {task && <TaskSummaryLine task={task} ui={ui} />}
            </Box>
            <Chip
              size="small"
              label={statusMeta.label}
              sx={{ flexShrink: 0, fontWeight: 800, bgcolor: statusMeta.bg, color: statusMeta.color }}
            />
            <Chip
              size="small"
              icon={<FlagIcon sx={{ fontSize: '12px !important', color: `${priority?.dotColor || ui.mutedText} !important` }} />}
              label={priority?.label || 'Обычный'}
              sx={{
                flexShrink: 0,
                display: { xs: 'none', lg: 'inline-flex' },
                fontWeight: 800,
                bgcolor: alpha(priority?.dotColor || ui.mutedText, 0.12),
                color: priority?.dotColor || ui.mutedText,
              }}
            />
          </Stack>

          <Stack direction="row" spacing={0.5} alignItems="center" sx={{ flexShrink: 0 }}>
            <Tooltip title="Копировать ссылку">
              <IconButton
                aria-label="Копировать ссылку"
                onClick={onCopyLink}
                sx={{
                  width: 40,
                  height: 40,
                  border: '1px solid',
                  borderColor: ui.borderSoft,
                  borderRadius: '10px',
                  color: ui.textPrimary,
                }}
              >
                <ContentCopyIcon fontSize="small" />
              </IconButton>
            </Tooltip>
            {Array.isArray(actionMenuItems) && actionMenuItems.length > 0 ? (
              <OverflowMenu
                label="Действия задачи"
                size="medium"
                items={actionMenuItems}
                onSelect={onActionMenuSelect}
              />
            ) : null}
          </Stack>
        </Stack>
        {task?.parent ? (
          <Box sx={{ pb: 0.25, pl: 0.25 }}>
            <TaskParentLink parent={task.parent} onOpenParent={onOpenParent} ui={ui} dense />
          </Box>
        ) : null}
      </Box>
    );
  }

  return (
    <Box
      sx={{
        position: 'sticky',
        top: 0,
        zIndex: 2,
        px: { xs: 1.2, md: 1.5 },
        py: 1.25,
        borderBottom: '1px solid',
        borderColor: ui.borderSoft,
        bgcolor: alpha(ui.pageBg, 0.96),
        backdropFilter: 'blur(10px)',
      }}
    >
      <Stack spacing={1}>
        <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" spacing={1}>
          <Stack direction="row" spacing={1} alignItems="flex-start" sx={{ minWidth: 0 }}>
            <Button
              variant="outlined"
              startIcon={<ArrowBackIcon />}
              onClick={onBack}
              sx={{ textTransform: 'none', fontWeight: 700, borderRadius: '10px', flexShrink: 0 }}
            >
              {backLabel}
            </Button>
            <Box sx={{ minWidth: 0 }}>
              <Typography sx={{ fontWeight: 900, fontSize: { xs: '1.05rem', md: '1.3rem' }, lineHeight: 1.18 }}>
                {task?.title || 'Карточка задачи'}
              </Typography>
              {task?.parent ? (
                <Box sx={{ mt: 0.5 }}>
                  <TaskParentLink parent={task.parent} onOpenParent={onOpenParent} ui={ui} />
                </Box>
              ) : null}
            </Box>
          </Stack>
          <Stack direction="row" spacing={0.8} alignItems="center" sx={{ flexShrink: 0, flexWrap: 'wrap' }}>
            <Button
              variant="outlined"
              startIcon={<ContentCopyIcon />}
              onClick={onCopyLink}
              sx={{ textTransform: 'none', fontWeight: 700, borderRadius: '10px', minHeight: 44 }}
            >
              Копировать ссылку
            </Button>
          </Stack>
        </Stack>

        <Stack direction="row" spacing={0.55} sx={{ flexWrap: 'wrap', gap: 0.55 }}>
          <Chip
            size="small"
            label={statusMeta.label}
            sx={{ fontWeight: 800, bgcolor: statusMeta.bg, color: statusMeta.color }}
          />
          {priority?.value !== 'normal' && (
            <Chip
              size="small"
              icon={<FlagIcon sx={{ fontSize: '12px !important', color: `${priority.dotColor} !important` }} />}
              label={priority.label}
              sx={{
                fontWeight: 800,
                bgcolor: alpha(priority.dotColor, 0.12),
                color: priority.dotColor,
                '& .MuiChip-icon': { ml: '2px' },
              }}
            />
          )}
          {isTransferReminder && (
            <Chip
              size="small"
              label={transferLabel}
              sx={{ fontWeight: 800, bgcolor: 'rgba(37,99,235,0.12)', color: '#2563eb' }}
            />
          )}
          {task?.is_overdue && (
            <Chip
              size="small"
              label="Просрочено"
              sx={{ fontWeight: 800, bgcolor: 'rgba(220,38,38,0.12)', color: '#dc2626' }}
            />
          )}
          {task?.is_observer && (
            <Chip
              size="small"
              icon={<VisibilityOutlinedIcon sx={{ fontSize: '12px !important' }} />}
              label="Наблюдатель"
              sx={{ fontWeight: 800, bgcolor: 'rgba(0,121,107,0.12)', color: '#00796b' }}
            />
          )}
          {task?.has_unread_comments && (
            <Chip
              size="small"
              label={getTaskUnreadBadgeLabel(archiveComments)}
              sx={{ fontWeight: 800, bgcolor: 'rgba(37,99,235,0.12)', color: '#2563eb' }}
            />
          )}
          {Number(task?.comments_count || 0) > 0 && (
            <Chip
              size="small"
              label={`${archiveComments ? 'Архив' : 'Комментарии'}: ${task.comments_count}`}
              sx={{ fontWeight: 700 }}
            />
          )}
          {Number(task?.attachments_count || 0) > 0 && (
            <Chip size="small" label={`${archiveComments ? 'В задаче' : 'Файлы'}: ${task.attachments_count}`} sx={{ fontWeight: 700 }} />
          )}
          {task && <TaskSummaryLine task={task} ui={ui} />}
        </Stack>
      </Stack>
    </Box>
  );
}
