import React, { useCallback, useId, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Divider,
  Drawer,
  IconButton,
  LinearProgress,
  Menu,
  MenuItem,
  Paper,
  Skeleton,
  Stack,
  Tab,
  Tabs,
  Typography,
} from '@mui/material';
import ArrowBackRoundedIcon from '@mui/icons-material/ArrowBackRounded';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import DesktopWindowsOutlinedIcon from '@mui/icons-material/DesktopWindowsOutlined';
import LanOutlinedIcon from '@mui/icons-material/LanOutlined';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import OpenInFullRoundedIcon from '@mui/icons-material/OpenInFullRounded';
import PersonOutlineIcon from '@mui/icons-material/PersonOutline';
import { alpha } from '@mui/material/styles';
import { useNavigate } from 'react-router-dom';

const DrawerNavigationContext = React.createContext(null);

export function DrawerSectionButton({ section, children, onClick, ...props }) {
  const setActive = React.useContext(DrawerNavigationContext);
  return (
    <Button
      {...props}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) setActive?.(section);
      }}
    >
      {children}
    </Button>
  );
}

export function DetailCard({ title, icon, aside, children, sx, ...props }) {
  return (
    <Paper component="section" aria-label={title} variant="outlined" {...props} sx={{ minWidth: 0, p: 2, boxShadow: 'none', ...sx }}>
      <Stack spacing={1.5}>
        <Stack direction="row" alignItems="center" useFlexGap flexWrap="wrap" gap={1}>
          {icon}
          <Typography component="h3" variant="subtitle1" fontWeight={700} sx={{ minWidth: 0 }}>
            {title}
          </Typography>
          {aside ? <Box sx={{ ml: 'auto', minWidth: 0 }}>{aside}</Box> : null}
        </Stack>
        {children}
      </Stack>
    </Paper>
  );
}

export function ListPager({ page, pages, onChange, label }) {
  if (!pages || pages <= 1) return null;
  const current = Math.min(Math.max(0, page), pages - 1);
  return (
    <Stack direction="row" spacing={0.5} alignItems="center" justifyContent="space-between" sx={{ flexWrap: 'nowrap' }}>
      <IconButton aria-label={`Назад: ${label}`} disabled={current === 0} onClick={() => onChange(current - 1)} sx={{ width: 44, height: 44 }}>
        <ChevronLeftIcon />
      </IconButton>
      <Typography variant="caption" color="text.secondary" sx={{ textAlign: 'center' }}>
        {current + 1} / {pages}
      </Typography>
      <IconButton aria-label={`Далее: ${label}`} disabled={current >= pages - 1} onClick={() => onChange(current + 1)} sx={{ width: 44, height: 44 }}>
        <ChevronRightIcon />
      </IconButton>
    </Stack>
  );
}

function PanelState({ loading, error, onRetry, children }) {
  if (loading) {
    return (
      <Stack spacing={1.2} aria-label="Загрузка карточки компьютера">
        <LinearProgress aria-label="Загрузка карточки компьютера" />
        <Skeleton variant="rounded" height={86} />
        <Skeleton variant="rounded" height={150} />
      </Stack>
    );
  }
  if (error) {
    return (
      <Alert
        severity="error"
        action={<Button color="inherit" size="small" onClick={onRetry} sx={{ minHeight: 36 }}>Повторить</Button>}
      >
        Не удалось загрузить карточку компьютера
      </Alert>
    );
  }
  return <React.Suspense fallback={<LinearProgress aria-label="Загрузка раздела" />}>{children}</React.Suspense>;
}

export default function ComputerDrawer({
  open,
  pc,
  status,
  ip,
  branch,
  inventoryNo,
  backTo,
  onClose,
  loading,
  error,
  onRetry,
  actions,
  active,
  onTabChange,
  overview,
  system,
  files,
  software,
  security,
  agent,
}) {
  const tabs = [
    ['overview', 'Обзор'],
    ['system', 'Оборудование'],
    ['software', 'ПО'],
    ['files', 'Файлы'],
    ['security', 'Защита'],
    ['agent', 'Агент'],
  ];
  const bodies = { overview, system, files, software, security, agent };
  const [expanded, setExpanded] = useState(false);
  const setActive = useCallback((section) => {
    onTabChange?.(section);
  }, [onTabChange]);
  const [anchor, setAnchor] = useState(null);
  const tabRefs = useRef({});
  const id = useId();
  const navigate = useNavigate();
  const activateSection = useCallback((section) => {
    setActive(section);
    window.setTimeout(() => tabRefs.current[section]?.focus(), 0);
  }, [setActive]);
  const userLine = pc?.user_full_name || pc?.user_login || pc?.current_user || '';
  const menuOpen = Boolean(anchor);
  const chooseAction = (handler) => {
    setAnchor(null);
    if (handler) void handler();
  };
  return (
    <DrawerNavigationContext.Provider value={activateSection}>
    <Drawer
      anchor="right"
      open={open}
      onClose={onClose}
      PaperProps={{
        role: 'dialog',
        'aria-modal': true,
        'aria-labelledby': `${id}-title`,
        'data-testid': 'computer-drawer',
        sx: {
          width: expanded ? '100%' : { xs: '100%', md: 'min(860px, 92vw)' },
          maxWidth: '100vw',
          display: 'flex',
          flexDirection: 'column',
          bgcolor: 'background.default',
          overscrollBehavior: 'contain',
          fontVariantNumeric: 'tabular-nums',
          overflowWrap: 'anywhere',
          overflow: 'hidden',
          '& .MuiButton-root': { minHeight: { xs: 44, sm: 36 } },
          '& .MuiButtonBase-root:focus-visible': {
            outline: '2px solid',
            outlineColor: (theme) => (theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark),
            outlineOffset: '-2px',
          },
          '& .MuiButton-textPrimary:not(.Mui-disabled), & .MuiButton-outlinedPrimary:not(.Mui-disabled):not([aria-disabled="true"])': {
            color: (theme) => (theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark),
          },
          '& .MuiButton-outlinedPrimary:not(.Mui-disabled):not([aria-disabled="true"])': {
            borderColor: (theme) => (theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark),
          },
        },
      }}
    >
      <Box component="header" sx={{ flexShrink: 0, maxHeight: '50%', overflowY: 'auto', bgcolor: 'background.paper', borderBottom: 1, borderColor: 'divider' }}>
        <Box sx={{ px: { xs: 1.5, sm: 2 }, pt: 1.2, pb: 0.8 }}>
          <Stack direction="row" spacing={1} alignItems="flex-start" sx={{ minWidth: 0 }}>
            <Box sx={{
              width: 34,
              height: 34,
              borderRadius: 1.5,
              flexShrink: 0,
              display: { xs: 'none', sm: 'grid' },
              placeItems: 'center',
              color: (theme) => (theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark),
              bgcolor: (theme) => alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.16 : 0.08),
            }}>
              <DesktopWindowsOutlinedIcon fontSize="small" />
            </Box>
            <Box sx={{ minWidth: 0, flex: 1 }}>
              <Stack direction="row" spacing={0.7} alignItems="center" useFlexGap flexWrap="wrap" sx={{ minWidth: 0 }}>
                <Typography
                  component="h2"
                  id={`${id}-title`}
                  variant="h6"
                  title={pc?.hostname || 'Неизвестный ПК'}
                  sx={{
                    minWidth: 0,
                    fontWeight: 700,
                    lineHeight: 1.2,
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical',
                    overflow: 'hidden',
                  }}
                >
                  {pc?.hostname || 'Неизвестный ПК'}
                </Typography>
                {status}
              </Stack>
              <Stack direction="row" spacing={1.2} useFlexGap flexWrap="wrap" sx={{ mt: 0.35, color: 'text.secondary' }}>
                {userLine ? (
                  <Stack direction="row" spacing={0.35} alignItems="center" sx={{ minWidth: 0 }}>
                    <PersonOutlineIcon sx={{ fontSize: 16, color: 'text.secondary', flexShrink: 0 }} />
                    <Typography variant="caption" color="text.secondary">{userLine}</Typography>
                  </Stack>
                ) : null}
                <Stack direction="row" spacing={0.35} alignItems="center" sx={{ minWidth: 0 }}>
                  <LanOutlinedIcon sx={{ fontSize: 16, color: 'text.secondary', flexShrink: 0 }} />
                  <Typography variant="caption" color="text.secondary">{ip || 'IP не определён'}</Typography>
                </Stack>
                {branch ? <Typography variant="caption" color="text.secondary">{branch}</Typography> : null}
                {inventoryNo ? <Typography variant="caption" color="text.secondary">Инв. № {inventoryNo}</Typography> : null}
              </Stack>
            </Box>
            {actions ? (
              <IconButton
                aria-label="Действия с компьютером"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                disabled={actions.busy || loading || error}
                onClick={(event) => setAnchor(event.currentTarget)}
                sx={{ width: 44, height: 44, flexShrink: 0, color: 'text.secondary' }}
              >
                <MoreHorizIcon />
              </IconButton>
            ) : null}
            <IconButton
              aria-label={expanded ? 'Свернуть ширину карточки' : 'Развернуть карточку на всю ширину'}
              aria-pressed={expanded}
              onClick={() => setExpanded((value) => !value)}
              sx={{ width: 44, height: 44, flexShrink: 0, color: 'text.secondary', display: { xs: 'none', md: 'inline-flex' } }}
            >
              <OpenInFullRoundedIcon fontSize="small" />
            </IconButton>
            <IconButton aria-label="Закрыть карточку" onClick={onClose} sx={{ width: 44, height: 44, flexShrink: 0, color: 'text.secondary' }}>
              <CloseRoundedIcon />
            </IconButton>
          </Stack>
          {backTo ? (
            <Box sx={{ mt: 0.2 }}>
              <Button size="small" startIcon={<ArrowBackRoundedIcon />} onClick={() => navigate(backTo)} sx={{ minHeight: 36, px: 0.5 }}>
                Назад
              </Button>
            </Box>
          ) : null}
        </Box>
        <Tabs
          value={active}
          onChange={(_event, value) => setActive(value)}
          aria-label="Разделы компьютера"
          variant="scrollable"
          scrollButtons="auto"
          allowScrollButtonsMobile
          sx={{
            minHeight: 44,
            '& .MuiTabs-indicator': {
              height: 3,
              borderRadius: '3px 3px 0 0',
              backgroundColor: (theme) => (theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark),
            },
            '& .MuiTabs-flexContainer': { width: '100%' },
          }}
        >
          {tabs.map(([key, label]) => (
            <Tab
              key={key}
              ref={(node) => { tabRefs.current[key] = node; }}
              label={label}
              value={key}
              id={`${id}-tab-${key}`}
              aria-controls={`${id}-${key}`}
              sx={{
                flex: { xs: '0 0 auto', sm: '1 1 auto' },
                minWidth: 44,
                whiteSpace: 'nowrap',
                minHeight: 44,
                px: { xs: 1.25, sm: 0.75 },
                textTransform: 'none',
                fontSize: 13,
                color: 'text.secondary',
                '&.Mui-selected': {
                  fontWeight: 700,
                  color: (theme) => (theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark),
                },
              }}
            />
          ))}
        </Tabs>
      </Box>
      {tabs.map(([key]) => (
        <Box
          key={key}
          role="tabpanel"
          id={`${id}-${key}`}
          aria-labelledby={`${id}-tab-${key}`}
          tabIndex={0}
          hidden={active !== key}
          sx={{ minHeight: 0, flex: 1, overflowY: 'auto', overscrollBehavior: 'contain', p: { xs: 1.5, sm: 2 } }}
        >
          <Stack spacing={1.5}>
            {active === key ? (
              <PanelState loading={loading} error={error} onRetry={onRetry}>
                {bodies[key]}
              </PanelState>
            ) : null}
          </Stack>
        </Box>
      ))}
      {actions ? (
        <Menu
          anchorEl={anchor}
          open={menuOpen}
          onClose={() => setAnchor(null)}
          MenuListProps={{ 'aria-label': 'Действия с компьютером' }}
        >
          <MenuItem onClick={() => chooseAction(actions.onArchive)} disabled={actions.busy}>
            {actions.archived ? 'Из архива' : 'В архив'}
          </MenuItem>
          <Divider />
          <MenuItem onClick={() => chooseAction(actions.onDelete)} disabled={actions.busy} sx={{ color: 'error.main' }}>
            Удалить
          </MenuItem>
        </Menu>
      ) : null}
    </Drawer>
    </DrawerNavigationContext.Provider>
  );
}
