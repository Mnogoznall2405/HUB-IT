import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AbsencesToday from '../components/dashboard/AbsencesToday';
import { taskPerspective } from '../components/dashboard/taskPerspective';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  ButtonBase,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  Paper,
  Skeleton,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import CampaignOutlinedIcon from '@mui/icons-material/CampaignOutlined';
import MailOutlineRoundedIcon from '@mui/icons-material/MailOutlineRounded';
import ForumOutlinedIcon from '@mui/icons-material/ForumOutlined';
import NotificationsNoneRoundedIcon from '@mui/icons-material/NotificationsNoneRounded';
import AddTaskRoundedIcon from '@mui/icons-material/AddTaskRounded';
import SendRoundedIcon from '@mui/icons-material/SendRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import KeyboardArrowUpRoundedIcon from '@mui/icons-material/KeyboardArrowUpRounded';
import KeyboardArrowDownRoundedIcon from '@mui/icons-material/KeyboardArrowDownRounded';
import VisibilityOffOutlinedIcon from '@mui/icons-material/VisibilityOffOutlined';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import RestartAltRoundedIcon from '@mui/icons-material/RestartAltRounded';
import AssignmentTurnedInOutlinedIcon from '@mui/icons-material/AssignmentTurnedInOutlined';
import LightbulbOutlinedIcon from '@mui/icons-material/LightbulbOutlined';
import MainLayout from '../components/layout/MainLayout';
import FeedbackDialog from '../components/feedback/FeedbackDialog';
import PageShell from '../components/layout/PageShell';
import PageTopBar from '../components/layout/PageTopBar';
import { TourButton } from '../components/tours/TourProvider';
import AboutHubPromoCard from '../components/about/AboutHubPromoCard';
import DayBrief from '../components/dashboard/DayBrief';
import { hubDashboardAPI } from '../api/hubDashboard';
import { hubNotificationsAPI } from '../api/hubNotifications';
import { chatNotificationsAPI } from '../api/chatNotifications';
import { mailNotificationsAPI } from '../api/mailNotifications';
import { docflowAPI } from '../api/docflow';
import { useAuth } from '../contexts/AuthContext';
import {
  DEFAULT_DASHBOARD_SECTIONS,
  normalizeDashboardSections,
  usePreferences,
} from '../contexts/PreferencesContext';

import { CHAT_SOCKET_UNREAD_SUMMARY_EVENT } from '../lib/chatSocket';
import {
  hubRealtimeSocket,
  HUB_REALTIME_CONNECTED_EVENT,
  HUB_REALTIME_DASHBOARD_EVENT,
  HUB_REALTIME_DOCFLOW_EVENT,
  HUB_REALTIME_MAIL_EVENT,
  HUB_REALTIME_NOTIFICATION_EVENT,
  HUB_REALTIME_TASK_EVENT,
} from '../lib/hubRealtimeSocket';
import {
  buildOfficeUiTokens,
  getOfficeEmptyStateSx,
  getOfficePanelSx,
} from '../theme/officeUiTokens';

const DASHBOARD_ANNOUNCEMENTS_LIMIT = 12;
const DASHBOARD_TASKS_LIMIT = 40;
const CONNECTED_REFRESH_RECENT_MS = 2_000;
const OPTIONAL_SECTION_KEYS = ['tasks', 'absences', 'communication', 'news'];
const normalizeDashboardLayoutSections = (value, legacyValue) => {
  const normalized = normalizeDashboardSections(value, legacyValue);
  return [
    'attention',
    ...(normalized.includes('tasks') ? ['tasks'] : []),
    ...normalized.filter((key) => ['absences', 'communication', 'news'].includes(key)),
  ];
};

const SECTION_META = {
  attention: {
    title: 'Требует внимания',
    description: 'То, где нужна ваша реакция сейчас.',
  },
  tasks: {
    title: 'Мой день',
    description: 'Задачи по приоритету, обязательные объявления и входящие.',
  },
  absences: {
    title: 'Отсутствуют сегодня',
    description: 'Кто в отпуске, на больничном или в командировке.',
  },
  communication: {
    title: 'Входящие',
    description: 'Непрочитанные сообщения и уведомления.',
  },
  news: {
    title: 'Последние новости',
    description: 'Новые и важные сообщения компании.',
  },
};

const EMPTY_DASHBOARD = {
  announcements: { items: [], total: 0 },
  my_tasks: { items: [], total: 0 },
  unread_counts: {},
  summary: {},
  absences_today: { count: 0, items: [] },
};

const formatShortDateTime = (value) => {
  const parsed = new Date(value || '');
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toLocaleString('ru-RU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const formatDueLabel = (value) => {
  const parsed = new Date(value || '');
  if (Number.isNaN(parsed.getTime())) return 'Без срока';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
  const diffDays = Math.round((target.getTime() - today.getTime()) / 86_400_000);
  const time = parsed.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (diffDays < 0) return `Просрочено · ${parsed.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' })}`;
  if (diffDays === 0) return `Сегодня · ${time}`;
  if (diffDays === 1) return `Завтра · ${time}`;
  return parsed.toLocaleString('ru-RU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
};

export const getGreeting = (date = new Date()) => {
  const hour = date.getHours();
  if (hour < 6) return 'Доброй ночи';
  if (hour < 12) return 'Доброе утро';
  if (hour < 18) return 'Добрый день';
  return 'Добрый вечер';
};

export const getFirstName = (user) => {
  const explicitFirstName = String(user?.first_name || '').trim();
  if (explicitFirstName) return explicitFirstName;
  const value = String(user?.full_name || user?.display_name || user?.username || '').trim();
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length >= 3) return parts[1];
  return parts[0] || 'коллега';
};

function SectionSurface({ sectionKey, children, action, emphasis = false }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const meta = SECTION_META[sectionKey];
  return (
    <Paper
      data-testid={`dashboard-section-${sectionKey}`}
      sx={getOfficePanelSx(ui, {
        position: 'relative',
        borderRadius: { xs: 0, sm: '18px' },
        borderWidth: { xs: 0, sm: 1 },
        bgcolor: { xs: 'transparent', sm: ui.panelSolid },
        boxShadow: 'none',
        overflow: 'hidden',
        minWidth: 0,
        ...(emphasis ? {
          '&::before': {
            content: '""',
            position: 'absolute',
            top: 0,
            left: { xs: 0, sm: 18 },
            right: { xs: 0, sm: 18 },
            height: 3,
            borderRadius: '0 0 999px 999px',
            bgcolor: 'primary.main',
          },
        } : {}),
      })}
    >
      <Stack
        direction="row"
        alignItems="center"
        justifyContent="space-between"
        spacing={1}
        sx={{
          minHeight: { xs: 44, sm: 56 },
          px: { xs: 0.25, sm: 1.6 },
          pt: emphasis ? { xs: 0.65, sm: 1.45 } : { xs: 0.4, sm: 1.25 },
          pb: { xs: 0.65, sm: 1 },
        }}
      >
        <Typography
          sx={{
            minWidth: 0,
            fontWeight: 900,
            lineHeight: 1.15,
            letterSpacing: '-0.015em',
            fontSize: emphasis ? { xs: '1.08rem', sm: '1.24rem' } : { xs: '1rem', sm: '1.08rem' },
          }}
        >
          {meta.title}
        </Typography>
        {action}
      </Stack>
      <Box sx={{ px: { xs: 0, sm: 1.25 }, pb: { xs: 0.35, sm: 1.2 } }}>{children}</Box>
    </Paper>
  );
}

function AttentionRow({
  icon,
  title,
  secondary,
  tone = 'default',
  onClick,
  returnFocusId = '',
}) {
  const theme = useTheme();
  const toneColor = tone === 'error'
    ? theme.palette.error.main
    : tone === 'warning'
      ? theme.palette.warning.main
      : theme.palette.primary.main;
  return (
    <ButtonBase
      data-testid="dashboard-task-row"
      data-task-return-focus={returnFocusId || undefined}
      onClick={onClick}
      sx={{
        width: '100%',
        minHeight: 58,
        px: 1,
        py: 0.75,
        borderRadius: '12px',
        justifyContent: 'flex-start',
        textAlign: 'left',
        bgcolor: alpha(toneColor, theme.palette.mode === 'dark' ? 0.09 : 0.045),
        border: '1px solid',
        borderColor: alpha(toneColor, theme.palette.mode === 'dark' ? 0.18 : 0.12),
        '&:hover': { bgcolor: alpha(toneColor, theme.palette.mode === 'dark' ? 0.14 : 0.08) },
      }}
    >
      <Stack direction="row" spacing={1} alignItems="center" sx={{ width: '100%', minWidth: 0 }}>
        <Box
          sx={{
            width: 34,
            height: 34,
            borderRadius: '50%',
            display: 'grid',
            placeItems: 'center',
            flexShrink: 0,
            color: toneColor,
            bgcolor: alpha(toneColor, theme.palette.mode === 'dark' ? 0.18 : 0.1),
            '& .MuiSvgIcon-root': { fontSize: 19 },
          }}
        >
          {icon}
        </Box>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography
            variant="body2"
            sx={{ fontWeight: 750, lineHeight: 1.25, overflow: 'hidden', textOverflow: 'ellipsis' }}
            noWrap
          >
            {title}
          </Typography>
          {secondary ? (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.15 }} noWrap>
              {secondary}
            </Typography>
          ) : null}
        </Box>
        <ChevronRightRoundedIcon sx={{ color: alpha(toneColor, 0.7), flexShrink: 0 }} />
      </Stack>
    </ButtonBase>
  );
}

function TaskQueueRow({ task, perspective, onClick, returnFocusId = '' }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const overdue = Boolean(task?.is_overdue);
  const inReview = String(task?.status || '').toLowerCase() === 'review';
  const hasDueDate = !Number.isNaN(Date.parse(task?.due_at || ''));
  const dueLabel = formatDueLabel(task?.due_at);
  const dueColor = overdue
    ? theme.palette.error.main
    : inReview
      ? theme.palette.warning.main
      : hasDueDate
        ? theme.palette.primary.main
        : ui.iconMuted;
  return (
    <ButtonBase
      data-testid="dashboard-task-row"
      data-task-return-focus={returnFocusId || undefined}
      onClick={onClick}
      sx={{
        width: '100%',
        minHeight: { xs: 64, sm: 72 },
        px: { xs: 0.25, sm: 0.65 },
        py: 0.65,
        borderRadius: '12px',
        justifyContent: 'flex-start',
        textAlign: 'left',
        '&:hover': { bgcolor: ui.actionHover },
      }}
    >
      <Stack direction="row" spacing={{ xs: 0.8, sm: 1 }} alignItems="center" sx={{ width: '100%', minWidth: 0 }}>
        <Box sx={{ width: 18, display: 'grid', placeItems: 'center', flexShrink: 0 }}>
          <Box
            data-testid="dashboard-task-status-dot"
            sx={{
              width: 9,
              height: 9,
              borderRadius: '50%',
              bgcolor: dueColor,
              boxShadow: `0 0 0 4px ${alpha(dueColor, theme.palette.mode === 'dark' ? 0.16 : 0.1)}`,
            }}
          />
        </Box>
        <Stack
          direction="row"
          spacing={1}
          justifyContent="space-between"
          alignItems="center"
          sx={{
            flex: 1, minWidth: 0,
            '@media (max-width: 700px)': { flexDirection: 'column', alignItems: 'flex-start', '& > :not(:first-of-type)': { ml: 0 } },
          }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography
              variant="body2"
              sx={{ fontWeight: 750, lineHeight: 1.35, overflowWrap: 'anywhere' }}
            >
              {task?.title || 'Задача'}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {[perspective.label, perspective.detail, task.has_unread_comments ? 'Есть новый комментарий' : ''].filter(Boolean).join(' · ')}
            </Typography>
          </Box>
          <Typography
            variant="caption"
            sx={{
              color: dueColor,
              fontWeight: 850,
              flexShrink: 0,
              px: { xs: 0.35, sm: 1 },
              py: { xs: 0.2, sm: 0.4 },
              borderRadius: '999px',
              bgcolor: alpha(dueColor, theme.palette.mode === 'dark' ? 0.12 : 0.07),
              whiteSpace: 'nowrap',
            }}
          >
            {overdue && !dueLabel.startsWith('Просрочено') ? 'Просрочено' : dueLabel}
          </Typography>
        </Stack>
      </Stack>
    </ButtonBase>
  );
}

function CommunicationRow({ icon, title, secondary, count, unavailable = false, onClick }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const pending = !unavailable && count == null;
  const hasUnread = !unavailable && Number(count || 0) > 0;
  return (
    <ButtonBase
      onClick={onClick}
      sx={{
        width: '100%',
        minHeight: 56,
        px: { xs: 0.35, sm: 0.65 },
        py: 0.55,
        borderRadius: '12px',
        justifyContent: 'flex-start',
        textAlign: 'left',
        '&:hover': { bgcolor: ui.actionHover },
      }}
    >
      <Stack direction="row" spacing={1} alignItems="center" sx={{ width: '100%', minWidth: 0 }}>
        <Box sx={{
          color: theme.palette.mode === 'dark' ? 'primary.light' : 'primary.main', display: 'grid', placeItems: 'center',
          width: 35, height: 35, borderRadius: '11px', bgcolor: alpha(theme.palette.primary.main, 0.1), flexShrink: 0,
        }}>
          {icon}
        </Box>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography variant="body2" sx={{ fontWeight: 800 }}>{title}</Typography>
          <Typography variant="caption" color="text.secondary" noWrap sx={{ display: 'block' }}>
            {pending ? 'Загрузка…' : secondary}
          </Typography>
        </Box>
        <Typography
          aria-label={`${title}: ${unavailable ? 'нет данных' : pending ? 'загрузка' : count}`}
          sx={{
            minWidth: 34,
            textAlign: 'right',
            fontWeight: 900,
            fontSize: hasUnread ? '1.15rem' : '0.9rem',
            color: hasUnread ? 'primary.main' : 'text.disabled',
          }}
        >
          {hasUnread ? count : '—'}
        </Typography>
      </Stack>
    </ButtonBase>
  );
}

function NewsRow({ item, onClick }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  return (
    <ButtonBase
      onClick={onClick}
      sx={{
        width: '100%',
        minHeight: 68,
        px: { xs: 0.35, sm: 0.65 },
        py: 0.75,
        borderRadius: '12px',
        justifyContent: 'flex-start',
        textAlign: 'left',
        '&:hover': { bgcolor: ui.actionHover },
      }}
    >
      <Box sx={{ width: '100%', minWidth: 0 }}>
        <Stack direction="row" spacing={0.75} alignItems="center" sx={{ mb: 0.25 }}>
          <Typography variant="caption" color="text.secondary" sx={{ flex: 1 }}>
            {formatShortDateTime(item?.updated_at || item?.published_at || item?.created_at)}
          </Typography>
          {item?.is_ack_pending ? (
            <Chip
              size="small"
              label="Важно"
              color="warning"
              variant="outlined"
              sx={{ height: 22, fontWeight: 800 }}
            />
          ) : null}
        </Stack>
        <Typography variant="body2" sx={{ fontWeight: 850, lineHeight: 1.25 }} noWrap>
          {item?.title || 'Объявление'}
        </Typography>
        {item?.preview ? (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{
              display: '-webkit-box',
              mt: 0.2,
              overflow: 'hidden',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              lineHeight: 1.35,
            }}
          >
            {item.preview}
          </Typography>
        ) : null}
      </Box>
    </ButtonBase>
  );
}

function EmptySection({ title, text }) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  return (
    <Box sx={getOfficeEmptyStateSx(ui, {
      p: { xs: 1, sm: 1.25 },
      borderRadius: { xs: '10px', sm: '12px' },
      borderWidth: { xs: 0, sm: 1 },
      bgcolor: { xs: 'transparent', sm: ui.emptyStateBg },
    })}
    >
      <Typography variant="body2" sx={{ fontWeight: 750 }}>{title}</Typography>
      {text ? <Typography variant="caption" color="text.secondary">{text}</Typography> : null}
    </Box>
  );
}

function DashboardCustomizeDialog({ open, sections, saving, error, onClose, onSave }) {
  const [draft, setDraft] = useState(() => normalizeDashboardLayoutSections(sections));

  useEffect(() => {
    if (open) setDraft(normalizeDashboardLayoutSections(sections));
  }, [open, sections]);

  const tasksVisible = draft.includes('tasks');
  const visibleSecondary = draft.filter((item) => ['absences', 'communication', 'news'].includes(item));
  const hiddenOptional = OPTIONAL_SECTION_KEYS.filter((item) => !draft.includes(item));

  const move = (key, direction) => {
    setDraft((current) => {
      const next = [...current];
      const index = next.indexOf(key);
      const secondaryIndexes = next
        .map((item, itemIndex) => (['absences', 'communication', 'news'].includes(item) ? itemIndex : -1))
        .filter((itemIndex) => itemIndex >= 0);
      const secondaryPosition = secondaryIndexes.indexOf(index);
      const targetPosition = secondaryPosition + direction;
      if (secondaryPosition < 0 || targetPosition < 0 || targetPosition >= secondaryIndexes.length) return current;
      const target = secondaryIndexes[targetPosition];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const toggle = (key) => {
    setDraft((current) => {
      if (current.includes(key)) return current.filter((item) => item !== key);
      if (key === 'tasks') return ['attention', 'tasks', ...current.filter((item) => item !== 'attention')];
      return [...current, key];
    });
  };

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Настроить главную</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={1}>
          {error ? <Alert severity="error">{error}</Alert> : null}
          <Paper variant="outlined" sx={{ p: 1, borderRadius: '12px' }}>
            <Stack direction="row" justifyContent="space-between" alignItems="center">
              <Box>
                <Typography sx={{ fontWeight: 800 }}>Сводка дня</Typography>
                <Typography variant="caption" color="text.secondary">
                  Всегда показывается первым.
                </Typography>
              </Box>
              <Chip size="small" color="primary" label="Всегда" />
            </Stack>
          </Paper>

          {tasksVisible ? (
            <Paper variant="outlined" sx={{ p: 1, borderRadius: '12px' }}>
              <Stack direction="row" spacing={1} alignItems="center">
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography sx={{ fontWeight: 800 }}>{SECTION_META.tasks.title}</Typography>
                  <Typography variant="caption" color="text.secondary">
                    Основная рабочая область, всегда располагается первой.
                  </Typography>
                </Box>
                <Chip size="small" label="Основной" variant="outlined" />
                <IconButton aria-label={`Скрыть ${SECTION_META.tasks.title}`} onClick={() => toggle('tasks')}>
                  <VisibilityOffOutlinedIcon />
                </IconButton>
              </Stack>
            </Paper>
          ) : null}

          {visibleSecondary.map((key, index) => (
            <Paper key={key} variant="outlined" sx={{ p: 1, borderRadius: '12px' }}>
              <Stack direction="row" spacing={1} alignItems="center">
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography sx={{ fontWeight: 800 }}>{SECTION_META[key].title}</Typography>
                  <Typography variant="caption" color="text.secondary">
                    {SECTION_META[key].description}
                  </Typography>
                </Box>
                <IconButton
                  aria-label={`Поднять ${SECTION_META[key].title}`}
                  disabled={index === 0}
                  onClick={() => move(key, -1)}
                >
                  <KeyboardArrowUpRoundedIcon />
                </IconButton>
                <IconButton
                  aria-label={`Опустить ${SECTION_META[key].title}`}
                  disabled={index === visibleSecondary.length - 1}
                  onClick={() => move(key, 1)}
                >
                  <KeyboardArrowDownRoundedIcon />
                </IconButton>
                <IconButton aria-label={`Скрыть ${SECTION_META[key].title}`} onClick={() => toggle(key)}>
                  <VisibilityOffOutlinedIcon />
                </IconButton>
              </Stack>
            </Paper>
          ))}

          {hiddenOptional.length ? (
            <Box>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.5 }}>
                Скрытые блоки
              </Typography>
              <Stack direction="row" spacing={0.7} useFlexGap flexWrap="wrap">
                {hiddenOptional.map((key) => (
                  <Button
                    key={key}
                    size="small"
                    variant="outlined"
                    startIcon={<VisibilityOutlinedIcon />}
                    onClick={() => toggle(key)}
                  >
                    {SECTION_META[key].title}
                  </Button>
                ))}
              </Stack>
            </Box>
          ) : null}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 2, py: 1.2 }}>
        <Button
          startIcon={<RestartAltRoundedIcon />}
          onClick={() => setDraft([...DEFAULT_DASHBOARD_SECTIONS])}
        >
          По умолчанию
        </Button>
        <Box sx={{ flex: 1 }} />
        <Button onClick={onClose}>Отмена</Button>
        <Button
          data-testid="dashboard-customize-save"
          variant="contained"
          disabled={saving}
          onClick={() => onSave(normalizeDashboardLayoutSections(draft))}
        >
          {saving ? 'Сохраняю…' : 'Сохранить'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export default function Dashboard() {
  const { user, hasPermission } = useAuth();
  return user?.id ? <PersonalDashboard key={user.id} user={user} hasPermission={hasPermission} /> : null;
}

function PersonalDashboard({ user, hasPermission }) {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const navigate = useNavigate();
  const location = useLocation();
  const { preferences, savePreferences } = usePreferences();
  const [payload, setPayload] = useState(EMPTY_DASHBOARD);
  const [notificationCount, setNotificationCount] = useState(0);
  const [channels, setChannels] = useState({});
  const [docflowSummary, setDocflowSummary] = useState({ status: 'loading', count: null, truncated: false });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [customizeError, setCustomizeError] = useState('');
  const [customizeSaving, setCustomizeSaving] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [filter, setFilter] = useState('all');
  const [roleFilter, setRoleFilter] = useState('any');
  const [expanded, setExpanded] = useState(() => Boolean(location.state?.taskRestoreFocusId));
  const queueRef = useRef(null);

  const announcementId = useMemo(
    () => String(new URLSearchParams(location.search || '').get('announcement') || '').trim(),
    [location.search],
  );

  const canReadTasks = hasPermission('tasks.read');
  const canCreateTasks = hasPermission('tasks.create') || hasPermission('tasks.write');
  const canReadMail = hasPermission('mail.access');
  const canReadChat = hasPermission('chat.read');
  const canReadNotifications = hasPermission('notifications.read');
  const canReadNews = hasPermission('dashboard.read');
  const canReadDocflow = hasPermission('docflow.read');

  const sections = useMemo(() => {
    const normalized = normalizeDashboardLayoutSections(
      preferences?.dashboard_sections,
      preferences?.dashboard_mobile_sections,
    );
    return normalized.filter((key) => {
      if (key === 'tasks') return canReadTasks;
      if (key === 'absences') return canReadNews;
      if (key === 'communication') return canReadMail || canReadChat || hasPermission('notifications.read');
      if (key === 'news') return canReadNews;
      return true;
    });
  }, [
    canReadChat,
    canReadMail,
    canReadNews,
    canReadTasks,
    hasPermission,
    preferences?.dashboard_mobile_sections,
    preferences?.dashboard_sections,
  ]);

  const dashboardRequestRef = useRef(0);
  const hasDashboardRef = useRef(false);
  const docflowSummaryRequestRef = useRef(0);
  const dashboardInFlightRef = useRef(false);
  const docflowInFlightRef = useRef(false);
  const lastDashboardFinishedAtRef = useRef(0);
  const lastDocflowFinishedAtRef = useRef(0);

  const hasChannels = sections.includes('communication');
  const channelRequestsRef = useRef({});
  // Both the day and the smaller unread-counts response can update the bell.
  const bellRef = useRef({ sequence: 0, applied: 0, count: null, pending: 0 });
  const applyBell = useCallback((sequence, count) => {
    if (sequence < bellRef.current.applied || !Number.isSafeInteger(count) || count < 0) return;
    bellRef.current.applied = sequence;
    bellRef.current.count = count;
    if (!count || sequence > bellRef.current.pending) bellRef.current.pending = 0;
    setNotificationCount(count);
  }, []);
  const loadChannels = useCallback((silent = false, {
    chat = true, mail = true, onlyConnected = false, chatCount, mentions = false,
  } = {}) => {
    const bell = bellRef.current;
    if (mentions && bell.count !== 0) bell.pending = ++bell.sequence;
    if (!hasChannels) return;
    const owner = channelRequestsRef.current;
    if (bell.pending && bell.pending !== owner.mentions && bell.count > 0 && canReadChat && canReadNotifications) {
      // Only a successful snapshot clears the pending event. Hiding the inbox
      // replaces the owner, so reopening can retry an interrupted request.
      const eventId = bell.pending;
      owner.mentions = eventId;
      const sequence = ++bell.sequence;
      void hubNotificationsAPI.getUnreadCounts().then(counts => {
        if (owner === channelRequestsRef.current) applyBell(sequence, counts?.notifications_unread_total);
      }).catch(() => {
        if (owner.mentions === eventId) owner.mentions = 0;
      });
    }
    // A mail update must not discard a pending chat response, or vice versa.
    const loadCounter = async (key, readCount) => {
      const previous = channelRequestsRef.current[key];
      if (onlyConnected && previous && (previous.finishedAt == null
        || Date.now() - previous.finishedAt < CONNECTED_REFRESH_RECENT_MS)) return;
      if (key === 'mail' && previous?.finishedAt === null) {
        previous.repeat = true;
        return;
      }
      const request = { finishedAt: null, count: previous?.count };
      channelRequestsRef.current[key] = request;
      let next;
      do {
        request.repeat = false;
        try {
          next = await readCount();
        } catch {
          next = { unavailable: true };
        }
        if (request !== channelRequestsRef.current[key]) return;
      } while (request.repeat);
      request.finishedAt = Date.now();
      if (!next.unavailable) request.count = next.count;
      setChannels(current => {
        if (next.unavailable && current[key]?.count != null) {
          if (key === 'mail') return { ...current, mail: { ...current.mail, stale: true } };
          if (silent) return { ...current, [key]: { ...current[key], stale: true } };
        }
        return { ...current, [key]: next };
      });
    };
    if (canReadChat && chatCount != null) {
      // The socket delivers the full viewer total. Retire a slower initial GET.
      channelRequestsRef.current.chat = { finishedAt: Date.now(), count: chatCount };
      setChannels(current => current.chat?.count === chatCount && !current.chat.stale
        ? current : { ...current, chat: { count: chatCount } });
    } else if (chat && canReadChat) void loadCounter('chat', async () => {
      const result = await chatNotificationsAPI.getUnreadSummary();
      return { count: Number(result?.messages_unread_total ?? result?.unread_total ?? 0) };
    });
    if (mail && canReadMail) void loadCounter('mail', async () => {
      const result = await mailNotificationsAPI.getUnreadCount({ force: true });
      const missing = ['unknown', 'error'].includes(result?.state);
      const count = result?.unread_count ?? result?.total_unread;
      if ((missing && !result?.as_of) || count == null) return { unavailable: true };
      return { count: Number(count), stale: missing || result?.state === 'stale' };
    });
  }, [applyBell, canReadChat, canReadMail, canReadNotifications, hasChannels]);

  const loadDay = useCallback(async (silent = false) => {
    const requestId = ++dashboardRequestRef.current;
    const sequence = ++bellRef.current.sequence;
    dashboardInFlightRef.current = true;
    if (!silent) {
      setLoading(true);
      setError('');
    }

    try {
      const result = await hubDashboardAPI.getDashboard({
        announcements_limit: DASHBOARD_ANNOUNCEMENTS_LIMIT,
        tasks_limit: DASHBOARD_TASKS_LIMIT,
      });
      if (requestId !== dashboardRequestRef.current) return;
      hasDashboardRef.current = true;
      setPayload(result || EMPTY_DASHBOARD);
      applyBell(sequence, result?.unread_counts?.notifications_unread_total ?? 0);
      setError('');
    } catch (reason) {
      // A realtime refresh can supersede the first load before any cards are available.
      if (requestId === dashboardRequestRef.current && (!silent || !hasDashboardRef.current)) {
        setError(
          reason?.response || reason?.isAxiosError ? 'Не удалось обновить сводку.'
            : reason?.message || 'Не удалось загрузить главную страницу.',
        );
      }
    } finally {
      if (requestId === dashboardRequestRef.current) {
        dashboardInFlightRef.current = false;
        lastDashboardFinishedAtRef.current = Date.now();
        setLoading(false);
      }
    }
  }, [applyBell]);

  // Changing inbox visibility must not cancel an already queued realtime refresh.
  const loadChannelsRef = useRef(loadChannels);
  const loadDashboard = useCallback((silent = false) => {
    loadChannelsRef.current(silent);
    return loadDay(silent);
  }, [loadDay]);

  const loadDocflowSummary = useCallback(async (showLoading = false) => {
    if (!canReadDocflow) return;
    docflowInFlightRef.current = true;
    const requestId = docflowSummaryRequestRef.current + 1;
    docflowSummaryRequestRef.current = requestId;
    if (showLoading) setDocflowSummary({ status: 'loading', count: null, truncated: false });
    try {
      const result = await docflowAPI.getInboxSummary();
      if (requestId !== docflowSummaryRequestRef.current) return;
      setDocflowSummary(result || { status: 'unavailable', count: null, truncated: false });
    } catch {
      if (requestId !== docflowSummaryRequestRef.current) return;
      setDocflowSummary({ status: 'unavailable', count: null, truncated: false });
    } finally {
      docflowInFlightRef.current = false;
      lastDocflowFinishedAtRef.current = Date.now();
    }
  }, [canReadDocflow]);

  useEffect(() => {
    void loadDay();
    return () => { dashboardRequestRef.current += 1; };
  }, [loadDay]);

  useEffect(() => {
    loadChannelsRef.current = loadChannels;
    setChannels({});
    loadChannels();
    return () => { channelRequestsRef.current = {}; };
  }, [loadChannels]);

  useEffect(() => {
    // A socket event may arrive before the first day response. Only a
    // positive bell count then needs a follow-up read.
    if (notificationCount > 0 && bellRef.current.pending) {
      loadChannelsRef.current(true, { mail: false, chat: false });
    }
  }, [notificationCount]);

  useEffect(() => {
    let timer = null;
    // Events coalesced into one window must all be honoured, not just the first one.
    const pending = new Set();
    const refresh = (event) => {
      // SWR joins even forced mail requests. Invalidate the snapshot before
      // the debounce can let it paint and replay once the request settles.
      if (event.type === HUB_REALTIME_MAIL_EVENT && channelRequestsRef.current.mail?.finishedAt === null) {
        channelRequestsRef.current.mail.repeat = true;
        return;
      }
      pending.add(event.type);
      if (event.type === CHAT_SOCKET_UNREAD_SUMMARY_EVENT) {
        const chatCount = event.detail?.messages_unread_total;
        if (Number.isSafeInteger(chatCount) && chatCount >= 0) {
          // Reading a conversation on another device can also clear HUB mentions.
          const previous = channelRequestsRef.current.chat?.count;
          if (previous == null || chatCount < previous) pending.add('mentions');
          pending.delete(event.type);
          loadChannelsRef.current(true, { chatCount, mail: false });
          if (!pending.has('mentions')) return;
        }
      }
      if (timer) return;
      timer = window.setTimeout(() => {
        timer = null;
        const checkMentions = pending.delete('mentions');
        const connected = pending.has(HUB_REALTIME_CONNECTED_EVENT);
        const onlyConnected = pending.size === 1 && connected;
        const full = connected || pending.has(HUB_REALTIME_DASHBOARD_EVENT) || pending.has(HUB_REALTIME_NOTIFICATION_EVENT);
        const withDocflow = connected || pending.has(HUB_REALTIME_DOCFLOW_EVENT);
        const withDay = full || withDocflow || pending.has(HUB_REALTIME_TASK_EVENT);
        const mail = full || pending.has(HUB_REALTIME_MAIL_EVENT);
        const chat = full || pending.has(CHAT_SOCKET_UNREAD_SUMMARY_EVENT);
        pending.clear();
        const now = Date.now();
        // A socket connect landing while the mount load is still running or just
        // finished adds no new data — skipping it keeps a cold open at one request
        // set. A later reconnect still refreshes normally.
        const dashboardFresh = dashboardInFlightRef.current
          || (now - lastDashboardFinishedAtRef.current) < CONNECTED_REFRESH_RECENT_MS;
        const docflowFresh = docflowInFlightRef.current
          || (now - lastDocflowFinishedAtRef.current) < CONNECTED_REFRESH_RECENT_MS;
        const refreshDay = withDay && !(onlyConnected && dashboardFresh);
        const mentions = checkMentions && !refreshDay;
        if (mail || chat || mentions) loadChannelsRef.current(true, { mail, chat, onlyConnected, mentions });
        if (refreshDay) void loadDay(true);
        if (withDocflow && !(onlyConnected && docflowFresh)) void loadDocflowSummary(false);
      }, 180);
    };
    const eventNames = [
      HUB_REALTIME_CONNECTED_EVENT,
      HUB_REALTIME_DASHBOARD_EVENT,
      HUB_REALTIME_DOCFLOW_EVENT,
      HUB_REALTIME_MAIL_EVENT,
      HUB_REALTIME_NOTIFICATION_EVENT,
      HUB_REALTIME_TASK_EVENT,
      CHAT_SOCKET_UNREAD_SUMMARY_EVENT,
    ];
    eventNames.forEach((eventName) => window.addEventListener(eventName, refresh));
    const release = hubRealtimeSocket.retain();
    return () => {
      if (timer) window.clearTimeout(timer);
      eventNames.forEach((eventName) => window.removeEventListener(eventName, refresh));
      release();
    };
  }, [loadDay, loadDocflowSummary]);

  useEffect(() => {
    const focusId = String(location.state?.taskRestoreFocusId || '').trim();
    if (!focusId || loading || typeof window === 'undefined') return undefined;
    const frame = window.requestAnimationFrame(() => {
      const scrollY = Number(location.state?.taskRestoreScrollY || 0);
      if (Number.isFinite(scrollY) && scrollY >= 0) {
        window.scrollTo({ top: scrollY, behavior: 'auto' });
      }
      const taskKey = id => id.replace(/^dashboard-(attention|queue)-task-/, '');
      const focusTarget = Array.from(document.querySelectorAll('[data-task-return-focus]'))
        .find(element => taskKey(element.dataset.taskReturnFocus) === taskKey(focusId));
      focusTarget?.focus?.();
      const nextState = { ...(location.state || {}) };
      delete nextState.taskRestoreFocusId;
      delete nextState.taskRestoreScrollY;
      navigate(`${location.pathname}${location.search || ''}`, {
        replace: true,
        state: nextState,
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [loading, location.pathname, location.search, location.state, navigate]);

  useEffect(() => {
    if (!canReadDocflow) return undefined;
    void loadDocflowSummary(true);
    return undefined;
  }, [canReadDocflow, loadDocflowSummary]);

  const taskItems = useMemo(
    () => (canReadTasks && Array.isArray(payload?.my_tasks?.items) ? payload.my_tasks.items : [])
      .filter(task => task?.id != null && !['done', 'cancelled', 'canceled'].includes(String(task.status).toLowerCase()))
      .sort((a, b) => (Date.parse(a.due_at) || Infinity) - (Date.parse(b.due_at) || Infinity)),
    [canReadTasks, payload?.my_tasks?.items],
  );
  const announcementItems = useMemo(
    () => canReadNews && Array.isArray(payload?.announcements?.items) ? payload.announcements.items : [],
    [canReadNews, payload?.announcements?.items],
  );
  const unreadCounts = payload?.unread_counts || {};

  const perspectives = useMemo(() => new Map(taskItems.map(task => [task, taskPerspective(task, user)])), [taskItems, user]);
  const reviewTasks = useMemo(() => taskItems.filter(task => (
    perspectives.get(task).needsReview
  )), [taskItems, perspectives]);

  const queue = useMemo(() => {
    const result = [];
    const seen = new Set();
    const addTask = (task, kind) => {
      const id = String(task?.id || '');
      if (!id || seen.has(`task:${id}`)) return;
      seen.add(`task:${id}`);
      result.push({ type: 'task', kind, id, item: task, perspective: perspectives.get(task) });
    };
    taskItems.filter((task) => task?.is_overdue).forEach((task) => addTask(task, 'overdue'));
    reviewTasks.forEach((task) => addTask(task, 'review'));
    taskItems.filter((task) => task?.has_unread_comments).forEach((task) => addTask(task, 'comments'));
    announcementItems
      .filter((item) => item?.is_ack_pending)
      .forEach((item) => {
        const id = String(item?.id || '');
        if (!id || seen.has(`announcement:${id}`)) return;
        seen.add(`announcement:${id}`);
        result.push({ type: 'announcement', kind: 'ack', id, item });
      });
    taskItems.forEach(task => addTask(task, 'upcoming'));
    return result;
  }, [announcementItems, reviewTasks, taskItems, perspectives]);

  const latestNews = useMemo(() => (
    announcementItems.filter(item => !item?.is_ack_pending)
      .sort((left, right) => (
        (Date.parse(right?.updated_at || right?.published_at || right?.created_at || '') || 0)
        - (Date.parse(left?.updated_at || left?.published_at || left?.created_at || '') || 0)
      ))
      .slice(0, 3)
  ), [announcementItems]);

  const communicationRows = useMemo(() => {
    const rows = [];
    if (canReadMail) {
      rows.push({
        key: 'mail',
        title: 'Почта',
        secondary: channels.mail?.unavailable
          ? 'Нет данных'
          : channels.mail?.stale ? 'Данные устарели'
            : (channels.mail?.count > 0 ? 'Есть непрочитанные письма' : 'Новых писем нет'),
        count: channels.mail?.count,
        unavailable: channels.mail?.unavailable,
        icon: <MailOutlineRoundedIcon />,
        path: '/mail',
      });
    }
    if (canReadChat) {
      rows.push({
        key: 'chat',
        title: 'Чат',
        secondary: channels.chat?.unavailable
          ? 'Нет данных'
          : channels.chat?.stale ? 'Данные устарели'
            : (channels.chat?.count > 0 ? 'Есть новые сообщения' : 'Новых сообщений нет'),
        count: channels.chat?.count,
        unavailable: channels.chat?.unavailable,
        icon: <ForumOutlinedIcon />,
        path: '/chat',
      });
    }
    if (canReadNotifications) rows.push({
      key: 'notifications',
      title: 'Уведомления',
      secondary: notificationCount > 0
        ? 'Есть события, которые вы ещё не открыли'
        : 'Новых уведомлений нет',
      count: notificationCount,
      icon: <NotificationsNoneRoundedIcon />,
      onClick: () => window.dispatchEvent(new CustomEvent('hub-open-notifications')),
    });
    return rows;
  }, [canReadNotifications, canReadChat, canReadMail, channels, notificationCount]);

  const quickActions = useMemo(() => [
    canCreateTasks ? {
      key: 'task',
      label: 'Создать задачу',
      icon: <AddTaskRoundedIcon />,
      path: '/tasks?create=1',
    } : null,
    canReadChat ? {
      key: 'chat',
      label: 'Открыть чат',
      icon: <ForumOutlinedIcon />,
      path: '/chat',
    } : null,
    canReadMail ? {
      key: 'mail',
      label: 'Написать письмо',
      icon: <SendRoundedIcon />,
      path: '/mail?compose=new',
    } : null,
  ].filter(Boolean), [canCreateTasks, canReadChat, canReadMail]);
  const primaryQuickAction = quickActions.find((item) => item.key === 'task');
  const secondaryQuickActions = quickActions.filter((item) => item.key !== 'task');

  const handleSaveSections = async (nextSections) => {
    setCustomizeSaving(true);
    setCustomizeError('');
    try {
      await savePreferences({ dashboard_sections: nextSections });
      setCustomizeOpen(false);
    } catch (saveError) {
      // Ошибка показывается внутри открытого диалога — страничный Alert был бы скрыт.
      setCustomizeError(saveError?.message || 'Не удалось сохранить настройку главной страницы.');
    } finally {
      setCustomizeSaving(false);
    }
  };

  if (announcementId) {
    const params = new URLSearchParams(location.search || '');
    params.set('post', announcementId);
    params.delete('announcement');
    return <Navigate to={`/feed?${params.toString()}`} replace />;
  }

  const todayLabel = new Date().toLocaleDateString('ru-RU', {
    weekday: isMobile ? 'short' : 'long',
    day: 'numeric',
    month: isMobile ? 'short' : 'long',
  });

  const tasksVisible = sections.includes('tasks');
  // The dashboard response is paged. Totals can include work outside the loaded rows.
  const summary = payload?.summary || {};
  const taskTotal = key => canReadTasks ? Number(summary[key] ?? unreadCounts[key]) || 0 : 0;
  const overdueCount = Math.max(taskTotal('tasks_overdue'), taskItems.filter(item => item.is_overdue).length);
  const pendingInQueue = queue.filter(entry => entry.kind === 'ack').length;
  const pendingCount = canReadNews ? Math.max(pendingInQueue,
    Number(summary.announcements_ack_pending) || 0, Number(payload?.announcements?.ack_pending_total) || 0) : 0;
  // The aggregate includes controllers who also submitted the work. They
  // cannot review it themselves unless they are its creator.
  const selfReviews = taskItems.filter(item => perspectives.get(item).countedAsReviewer).length;
  const reviewsDue = Math.max(reviewTasks.length, taskTotal('tasks_review_required') - selfReviews);
  const moreTasks = taskTotal('tasks_open_total') > taskItems.length
    || overdueCount > taskItems.filter(item => item.is_overdue).length
    || reviewsDue > reviewTasks.length
    || taskTotal('tasks_with_unread_comments') > taskItems.filter(item => item.has_unread_comments).length;
  const priority = overdueCount ? { kind: 'overdue' }
    : reviewsDue ? { kind: 'review' }
      : taskTotal('tasks_with_unread_comments') || taskItems.some(item => item.has_unread_comments) ? { kind: 'comments' }
        : pendingCount ? { kind: 'ack' } : null;
  const today = new Date().toDateString();
  const options = [['all', 'Все'], ['today', 'Сегодня'], ['tasks', 'Задачи'], ['inbox', 'Входящие']];
  const activeColumn = options.findIndex(([id]) => id === filter);
  const roles = [['any', 'Все роли'], ['mine', 'Мне выполнить'], ['control', 'На контроле'], ['review', 'На проверке']];
  const filtered = queue.filter(entry => {
    if (!tasksVisible) return entry.kind !== 'upcoming';
    if (filter === 'tasks') return entry.type === 'task' && (roleFilter === 'any' || entry.perspective.group === roleFilter);
    if (filter === 'inbox') return entry.type === 'announcement';
    if (filter === 'today') return entry.kind !== 'upcoming' || new Date(entry.item.due_at || '').toDateString() === today;
    return true;
  });
  const visible = expanded ? filtered : filtered.slice(0, 6);
  const showQueue = (value, focus = false) => {
    setFilter(value);
    setRoleFilter('any');
    setExpanded(false);
    if (focus) {
      const button = queueRef.current?.querySelector(`[data-filter="${value}"]`);
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
  };
  const openEntry = (entry, focusId) => {
    if (entry.type === 'announcement') return navigate(`/feed?post=${encodeURIComponent(entry.id)}`);
    navigate(`/tasks?task=${encodeURIComponent(entry.id)}`, {
      state: {
        taskReturnTo: '/dashboard',
        taskReturnLabel: 'Назад на главную',
        taskReturnFocusId: focusId,
        taskReturnScrollY: window.scrollY,
      },
    });
  };
  const renderEntry = (entry) => {
    if (entry.type === 'announcement') {
      return (
        <AttentionRow
          key={`announcement-${entry.id}`}
          icon={<CampaignOutlinedIcon />}
          title={entry.item.title || 'Обязательное объявление'}
          secondary="Нужно прочитать и подтвердить"
          tone="warning"
          onClick={() => openEntry(entry)}
        />
      );
    }
    const focusId = `dashboard-${entry.kind === 'upcoming' ? 'queue' : 'attention'}-task-${entry.id}`;
    return (
      <TaskQueueRow
        key={`task-${entry.id}`}
        perspective={entry.perspective}
        task={entry.item}
        returnFocusId={focusId}
        onClick={() => openEntry(entry, focusId)}
      />
    );
  };
  const queueRows = (
    <Stack spacing={0.75}>
      {loading ? (
        <Stack spacing={0.5}>{[0, 1, 2].map(item => <Skeleton key={item} height={56} />)}</Stack>
      ) : visible.length ? (
        <Stack key={filter} divider={<Divider sx={{ ml: 3.2, borderColor: ui.borderSoft }} />} sx={{
          '@media (prefers-reduced-motion: no-preference)': {
            '@keyframes day-rows': { from: { opacity: 0, transform: 'translateY(4px)' }, to: { opacity: 1, transform: 'none' } },
            animation: 'day-rows 180ms ease-out',
          },
        }}>
          {visible.map(renderEntry)}
        </Stack>
      ) : !error && filter === 'tasks' && roleFilter !== 'any' ? (
        <EmptySection title="В сводке нет таких задач" text="Выберите другую роль или откройте полный список задач." />
      ) : error || moreTasks || filter === 'inbox' || !tasksVisible || (pendingCount && filter !== 'tasks') ? null : (
        <EmptySection title={filter === 'today' ? 'На сегодня срочных дел нет' : 'Открытых задач нет'}
          text={filter === 'today' ? 'Во вкладке «Все» видны и следующие сроки.' : 'Новые задачи появятся здесь автоматически.'} />
      )}
      {filtered.length > 6 && (
        <Button size="small" onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Свернуть' : `Показать ещё · ${filtered.length - 6}`}
        </Button>
      )}
      {!loading && moreTasks && (!tasksVisible || filter !== 'inbox') && (
        <Button size="small" onClick={() => navigate('/tasks')}>Есть другие задачи · Открыть список</Button>
      )}
      {!loading && pendingCount > pendingInQueue && (!tasksVisible || filter !== 'tasks') && (
        <Button size="small" onClick={() => navigate('/feed')}>Обязательные объявления в ленте</Button>
      )}
    </Stack>
  );

  const inboxOpen = tasksVisible && filter === 'inbox' && hasChannels;
  const channelList = (
    <Stack divider={<Divider sx={{ borderColor: ui.borderSoft }} />}>
      {communicationRows.map((item) => (
        <CommunicationRow
          key={item.key}
          icon={item.icon}
          title={item.title}
          secondary={item.secondary}
          count={item.count}
          unavailable={item.unavailable}
          onClick={item.onClick || (() => navigate(item.path))}
        />
      ))}
    </Stack>
  );
  const sectionNodes = {
    tasks: (
      <SectionSurface
        key="tasks"
        sectionKey="tasks"
        emphasis
        action={(
          <Button size="small" onClick={() => navigate('/tasks')} endIcon={<ChevronRightRoundedIcon />}>
            Все задачи
          </Button>
        )}
      >
        <Box sx={{ mb: 0.75, bgcolor: 'action.hover', borderRadius: '12px', p: 0.5, containerType: 'inline-size' }}>
          <Box ref={queueRef} role="group" aria-label="Фильтр очереди"
            sx={{ position: 'relative', display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
              gridAutoRows: '1fr', '@container (max-width: 22rem)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } }}>
            <Box component="span" aria-hidden="true" sx={{
              position: 'absolute', top: 0, left: 0, height: '100%', width: '25%', pointerEvents: 'none',
              bgcolor: theme.palette.mode === 'dark' ? alpha(theme.palette.primary.main, 0.26) : 'background.paper',
              boxShadow: `inset 0 0 0 1px ${alpha(theme.palette.primary.main, 0.45)}`, borderRadius: '9px',
              transform: `translateX(${activeColumn * 100}%)`,
              '@container (max-width: 22rem)': { width: '50%', height: '50%',
                transform: `translate(${activeColumn % 2 * 100}%, ${Math.floor(activeColumn / 2) * 100}%)` },
              '@media (prefers-reduced-motion: no-preference)': { transition: 'transform 215ms cubic-bezier(.2,.8,.2,1)' },
            }} />
            {options.map(([id, label]) => (
              <Button key={id} size="small" data-filter={id} aria-pressed={filter === id}
                color="inherit" onClick={() => showQueue(id)}
                sx={{
                  minWidth: 0, px: 0.8, minHeight: { xs: 40, sm: 34 }, fontWeight: 700, borderRadius: '9px',
                  color: filter !== id ? 'text.secondary' : theme.palette.mode === 'dark' ? '#b7ddff' : 'primary.dark',
                  '&.Mui-focusVisible': { outline: '2px solid currentColor', outlineOffset: -2 },
                }}>
                {label}
              </Button>
            ))}
          </Box>
        </Box>
        {filter === 'tasks' && (
          <Stack direction="row" gap={0.5} flexWrap="wrap" role="group" aria-label="Моя роль" sx={{ mb: 0.75 }}>
            {roles.map(([id, label]) => (
              <Button key={id} size="small" aria-pressed={id === roleFilter}
                onClick={() => { setRoleFilter(id); setExpanded(false); }}
                color={id === roleFilter ? 'primary' : 'inherit'}
                sx={{ borderRadius: '8px', bgcolor: id === roleFilter ? 'action.selected' : 'transparent' }}>
                {label}
              </Button>
            ))}
          </Stack>
        )}
        {inboxOpen && <Box data-testid="dashboard-section-communication">{channelList}</Box>}
        {queueRows}
        {filter === 'inbox' && !loading && !pendingCount && !error && (
          <Typography variant="body2" color="text.secondary" sx={{ px: 1, py: 1.5 }}>Нет объявлений для подтверждения</Typography>
        )}
        {canReadDocflow && (filter === 'all' || filter === 'inbox') ? (
          <>
            <Divider sx={{ my: 0.5, borderColor: ui.borderSoft }} />
            <ButtonBase
              onClick={() => navigate('/docflow')}
              sx={{
                width: '100%',
                minHeight: 54,
                px: 1,
                py: 0.75,
                borderRadius: 2,
                justifyContent: 'flex-start',
                textAlign: 'left',
              }}
            >
              <AssignmentTurnedInOutlinedIcon color="primary" sx={{ mr: 1.1 }} />
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="body2" fontWeight={800}>Задания 1С</Typography>
                <Typography variant="caption" color="text.secondary">
                  {docflowSummary.status === 'loading'
                    ? 'Подключаем документооборот…'
                    : docflowSummary.status === 'available'
                      ? 'Персональные согласования и поручения'
                      : docflowSummary.status === 'not_configured'
                        ? 'Требуется подключить учётную запись 1С'
                        : 'Данные 1С временно недоступны'}
                </Typography>
              </Box>
              {docflowSummary.status === 'loading' ? <CircularProgress size={20} /> : (
                <Chip
                  size="small"
                  color={docflowSummary.status === 'available' ? 'primary' : 'default'}
                  label={docflowSummary.status === 'available'
                    ? `${docflowSummary.truncated ? '100+' : Number(docflowSummary.count || 0)}`
                    : '—'}
                />
              )}
            </ButtonBase>
          </>
        ) : null}
      </SectionSurface>
    ),
    absences: (
      <SectionSurface key="absences" sectionKey="absences">
        {loading ? <Skeleton height={64} /> : <AbsencesToday key={user?.id} data={payload?.absences_today} />}
      </SectionSurface>
    ),
    communication: (
      <SectionSurface key="communication" sectionKey="communication">
        {channelList}
      </SectionSurface>
    ),
    news: (
      <SectionSurface
        key="news"
        sectionKey="news"
        action={(
          <Button size="small" onClick={() => navigate('/feed')} endIcon={<ChevronRightRoundedIcon />}>
            Открыть ленту
          </Button>
        )}
      >
        {loading ? (
          <Stack spacing={0.5}>{[0, 1, 2].map((item) => <Skeleton key={item} height={56} />)}</Stack>
        ) : latestNews.length ? (
          <Stack divider={<Divider sx={{ borderColor: ui.borderSoft }} />}>
            {latestNews.map((item) => (
              <NewsRow
                key={String(item.id)}
                item={item}
                onClick={() => navigate(`/feed?post=${encodeURIComponent(String(item.id))}`)}
              />
            ))}
          </Stack>
        ) : (
          <EmptySection title={pendingCount ? 'Обязательные объявления в очереди' : 'Новых объявлений нет'}
            text={pendingCount ? 'Откройте ленту, чтобы посмотреть все публикации.' : 'Последние сообщения компании появятся здесь.'} />
        )}
      </SectionSurface>
    ),
  };

  const secondarySectionKeys = sections.filter(key => ['absences', 'communication', 'news'].includes(key)
    && !(key === 'communication' && inboxOpen));
  const renderedSectionOrder = [
    'attention',
    ...(tasksVisible ? ['tasks'] : []),
    ...secondarySectionKeys,
  ];
  const hasSecondarySections = secondarySectionKeys.length > 0;

  return (
    <MainLayout headerMode="integrated">
      <PageShell sx={{ pb: isMobile ? 1 : undefined }}>
        <Stack spacing={{ xs: 1, sm: 1.25 }} sx={{ maxWidth: 1320, mx: 'auto', width: '100%' }}>
          <PageTopBar sx={{ mb: 0, minHeight: 0 }}>
            <Box data-testid="dashboard-today-header" sx={{
              width: '100%', minWidth: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
              gap: 1.25, py: { xs: 0.5, sm: 1 },
            }}>
              <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1}
                sx={{ flex: '1 1 345px', minWidth: 0, flexWrap: 'wrap' }}>
                <Box sx={{ minWidth: 0, flex: '1 1 145px' }}>
                  <Typography component="h1" sx={{
                    fontSize: { xs: '1.27rem', sm: '1.75rem' }, overflowWrap: 'anywhere',
                    lineHeight: 1.15, fontWeight: 850, letterSpacing: '-0.03em',
                  }}>
                    {getGreeting()}, {getFirstName(user)}
                  </Typography>
                  <Typography color="text.secondary" sx={{ mt: 0.45, fontSize: '0.95rem', '&::first-letter': { textTransform: 'uppercase' } }}>
                    {todayLabel}
                  </Typography>
                </Box>
                <Stack direction="row" alignItems="center" sx={{ '& button': { width: { xs: 40, sm: 38 }, height: { xs: 42, sm: 38 } } }}>
                  <Tooltip title="Предложить улучшение HUB">
                    <IconButton aria-label="Предложить улучшение HUB" onClick={() => setFeedbackOpen(true)}>
                      <LightbulbOutlinedIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                  <TourButton />
                  <IconButton aria-label="Обновить главную" onClick={() => void loadDashboard()} disabled={loading}>
                    {loading ? <CircularProgress size={18} /> : <RefreshRoundedIcon fontSize="small" />}
                  </IconButton>
                  <IconButton aria-label="Настроить главную" onClick={() => { setCustomizeError(''); setCustomizeOpen(true); }}>
                    <TuneRoundedIcon fontSize="small" />
                  </IconButton>
                </Stack>
              </Stack>
              {quickActions.length ? (
                <Stack direction="row" spacing={0.7} alignItems="center" sx={{ width: { xs: '100%', sm: 'auto' } }}>
                  {primaryQuickAction ? (
                    <Button
                      data-testid="dashboard-primary-action"
                      variant="contained"
                      startIcon={primaryQuickAction.icon}
                      onClick={() => navigate('/tasks?create=1', { state: { openCreate: true } })}
                      sx={{
                        minHeight: 42,
                        px: 1.5,
                        borderRadius: '12px',
                        fontWeight: 850,
                        flex: { xs: 1, sm: '0 0 auto' },
                        boxShadow: 'none',
                      }}
                    >
                      {primaryQuickAction.label}
                    </Button>
                  ) : null}
                  <Stack direction="row" spacing={0.6}>
                    {secondaryQuickActions.map((item) => (
                      <Tooltip key={item.key} title={item.label}>
                        <IconButton
                          aria-label={item.label}
                          onClick={() => navigate(item.path)}
                          sx={{
                            width: 42,
                            height: 42,
                            border: '1px solid',
                            borderColor: ui.actionBorder,
                            borderRadius: '12px',
                            color: 'primary.main',
                            bgcolor: alpha(ui.panelSolid, theme.palette.mode === 'dark' ? 0.45 : 0.7),
                            '&:hover': { bgcolor: ui.actionHover },
                          }}
                        >
                          {item.icon}
                        </IconButton>
                      </Tooltip>
                    ))}
                  </Stack>
                </Stack>
              ) : null}
            </Box>
          </PageTopBar>

          {error ? <Alert severity="error" action={<Button color="inherit" onClick={() => void loadDashboard()}>Повторить</Button>}>{error}</Alert> : null}

          <DayBrief
            loading={loading}
            error={error}
            priority={priority}
            first={queue.find(entry => entry.kind === (priority?.kind || 'upcoming') && (tasksVisible || priority))}
            onOpen={entry => openEntry(entry, 'dashboard-recommendation')}
            plan={queue.filter(entry => entry.type === 'task' && (tasksVisible || entry.kind !== 'upcoming')).slice(0, 4).map(({ item, kind, perspective }) => (
              [perspective.context, item.title, kind === 'overdue' ? 'просрочено' : '', item.due_at ? formatDueLabel(item.due_at) : ''].filter(Boolean).join(' · ')
            ))}
            overdueCount={overdueCount}
            pendingCount={pendingCount}
            nextDue={tasksVisible && taskItems[0]?.due_at ? formatDueLabel(taskItems[0].due_at) : ''}
            onPlan={tasksVisible ? () => showQueue('today', true) : undefined}
            onInbox={hasChannels || tasksVisible ? () => {
              if (tasksVisible) showQueue('inbox', true);
              else document.querySelector('[data-testid="dashboard-section-communication"] button')?.focus();
            } : undefined}
          />
          {!tasksVisible && priority && <Paper sx={{ p: 1.5, borderRadius: '16px' }}>{queueRows}</Paper>}

          <Box
            data-testid="dashboard-sections"
            data-dashboard-order={renderedSectionOrder.join(',')}
            data-layout={isMobile ? 'mobile-feed' : (tasksVisible && hasSecondarySections ? 'desktop-focus' : 'desktop-full')}
            sx={{
              display: 'grid',
              gridTemplateColumns: {
                xs: 'minmax(0, 1fr)',
                md: tasksVisible && hasSecondarySections
                  ? 'minmax(0, 7fr) minmax(320px, 5fr)'
                  : 'minmax(0, 1fr)',
              },
              gap: { xs: 1.4, sm: 2 },
              alignItems: 'start',
              '@media (prefers-reduced-motion: no-preference)': {
                '@keyframes day-enter': { from: { opacity: 0, transform: 'translateY(7px)' }, to: { opacity: 1, transform: 'none' } },
                '& > *': { animation: 'day-enter 240ms ease-out both' },
                '& > :nth-child(2)': { animationDelay: '55ms' },
              },
            }}
          >
            {tasksVisible ? sectionNodes.tasks : null}
            {hasSecondarySections ? (
              <Stack
                data-testid="dashboard-secondary-column"
                spacing={{ xs: 1.1, sm: 1.25 }}
                sx={{ minWidth: 0 }}
              >
                {secondarySectionKeys.map((key) => sectionNodes[key]).filter(Boolean)}
              </Stack>
            ) : null}
          </Box>
          <AboutHubPromoCard userId={user?.id} />
        </Stack>

        <DashboardCustomizeDialog
          open={customizeOpen}
          sections={normalizeDashboardLayoutSections(
            preferences?.dashboard_sections,
            preferences?.dashboard_mobile_sections,
          )}
          saving={customizeSaving}
          error={customizeError}
          onClose={() => { setCustomizeOpen(false); setCustomizeError(''); }}
          onSave={(next) => { void handleSaveSections(next); }}
        />
        <FeedbackDialog open={feedbackOpen} onClose={() => setFeedbackOpen(false)} />
      </PageShell>
    </MainLayout>
  );
}
