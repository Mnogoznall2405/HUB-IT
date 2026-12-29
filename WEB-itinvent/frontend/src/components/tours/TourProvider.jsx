import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, IconButton, Snackbar, Stack, Tooltip, Typography, useMediaQuery, useTheme } from '@mui/material';
import ArrowForwardRoundedIcon from '@mui/icons-material/ArrowForwardRounded';
import HelpOutlineRoundedIcon from '@mui/icons-material/HelpOutlineRounded';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { canAccessNavigationItem, navigationItems } from '../layout/navigationConfig';
import SchoolRoundedIcon from '@mui/icons-material/SchoolRounded';
import { canAccessAdminArea } from '../account/accountNavigationConfig';
import { sectionTours, contextualTours } from './sectionTours';
import { findTarget, tours } from './tours';
import { SectionWave } from './LessonArt';
import TourOverlay from './TourOverlay';

const nav = new Map(navigationItems.map(item => [item.path, item]));
const withIcon = tour => ({ ...tour, icon: nav.get(tour.path)?.icon?.type || SchoolRoundedIcon });
const catalog = [...tours, ...sectionTours.map(withIcon)];
const localGuides = new Map(contextualTours.map(tour => [tour.path, withIcon(tour)]));

function currentGuide(available, pathname, search) {
  const path = pathname.replace(/\/+$/, '');
  const owner = available.find(item => path === item.path || path.startsWith(item.path + '/')
    || (path === '/file-egress' && item.path === '/dlp'));
  if (!owner) return null;
  if (path === '/tasks' && new URLSearchParams(search).get('task')) return localGuides.get('/tasks/card');
  if (path.startsWith('/my-files/edit/')) return localGuides.get('/my-files/edit');
  return localGuides.get(path) || owner;
}

const TourContext = createContext(null);
export const useTours = () => useContext(TourContext);

function readProgress(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
  } catch {
    // Private browsing may disable storage.
  }
  return {};
}

export function TourProvider({ children }) {
  const { user, hasPermission } = useAuth();
  const available = useMemo(() => catalog.filter(tour => {
    if (['settings', 'profile', 'menu'].includes(tour.id)) return true;
    if (tour.id === 'admin') return canAccessAdminArea({ user, hasPermission });
    return canAccessNavigationItem(nav.get(tour.path), { user, hasPermission });
  }), [user, hasPermission]);
  if (user?.id == null) return children;
  return (
    <UserTours key={user.id} storageKey={`hubit.tours.v1.${user.id}`} available={available}>
      {children}
    </UserTours>
  );
}

function UserTours({ children, storageKey, available }) {
  const navigate = useNavigate();
  const { pathname, state, search, hash, key } = useLocation();
  const consumed = useRef(null);
  const desktop = useMediaQuery(useTheme().breakpoints.up('md'));
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const current = currentGuide(available, pathname, search);
  const [progress, setProgress] = useState(() => readProgress(storageKey));
  const [active, setActive] = useState(null);
  const [offer, setOffer] = useState(false);
  const [temporary, setTemporary] = useState(false);

  useEffect(() => {
    const sync = event => {
      if (event.key === storageKey || event.key === null) setProgress(readProgress(storageKey));
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [storageKey]);

  function save(update) {
    const next = update(temporary ? progress : readProgress(storageKey));
    setProgress(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      setTemporary(true);
    }
  }

  function record(tour, changes) {
    save(prev => ({ ...prev, [tour.id]: { ...prev[tour.id], seen: true, ...changes } }));
  }

  function start(tour) {
    setOffer(false);
    record(tour, {});
    // Opening help in a detail view must keep the selection and any unsent draft.
    const path = current === tour && (tour.illustrated || (tour.id === 'settings' && desktop)) ? pathname : tour.path;
    if (path !== pathname) {
      navigate(path, { state: { startTour: tour.id } });
    } else {
      setActive({ tour, path, resume: progress[tour.id]?.step });
    }
  }

  useEffect(() => {
    // Consume a cross-page request after the destination has mounted. The
    // router may defer navigation while the destination chunk is loading.
    if (current && state?.startTour === current.id && consumed.current !== key && active?.path !== pathname) {
      // Escape can close the lesson before the router has cleared location.state.
      consumed.current = key;
      setActive({ tour: current, path: pathname, resume: progress[current.id]?.step });
      navigate({ pathname, search, hash }, { replace: true, state: null });
    } else if (active && (pathname !== active.path || active.tour !== current)) {
      setActive(null);
    }
  }, [active, current, pathname, state, search, hash, key, navigate, progress]);

  useEffect(() => {
    setOffer(false);
    if (!current || current.illustrated || active || progress.muted || progress[current.id]?.seen || pathname === '/settings/about') return;
    const timer = window.setTimeout(() => {
      if (findTarget('[data-tour-launch]') && !document.querySelector('[role="dialog"], dialog[open]')) setOffer(true);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [current, active, progress, pathname]);

  function dismiss() {
    setOffer(false);
    if (current) record(current, {});
  }

  return (
    <TourContext.Provider value={{ available, current, progress, save, start, temporary }}>
      {children}
      {current && <SectionWave key={current.id} />}
      {current && offer && !active && (
        <Snackbar
          open
          anchorOrigin={desktop && current.id === 'tasks'
            ? { vertical: 'bottom', horizontal: 'right' }
            : { vertical: desktop ? 'top' : 'bottom', horizontal: 'center' }}
          autoHideDuration={14000}
          transitionDuration={reducedMotion ? 0 : { enter: 180, exit: 120 }}
          sx={desktop ? { mt: 'env(safe-area-inset-top, 0px)' } : { mb: 'calc(76px + env(safe-area-inset-bottom, 0px))' }}
          onClose={(_, reason) => { if (reason !== 'clickaway') dismiss(); }}
          ContentProps={{
            role: 'status',
            sx: {
              bgcolor: 'background.paper',
              color: 'text.primary',
              backgroundImage: 'none',
              border: '1px solid',
              borderColor: 'divider',
              borderRadius: '18px',
              p: 1.5,
              gap: 1.25,
              width: 'min(520px, calc(100vw - 24px))',
              maxWidth: 'calc(100vw - 24px)',
              flexWrap: { xs: 'wrap', sm: 'nowrap' },
              '& .MuiSnackbarContent-message': { p: 0, flex: '1 1 270px', minWidth: 0 },
              '& .MuiSnackbarContent-action': { gap: 1, mr: 0, pl: 0 },
              '& .MuiButton-root': { fontWeight: 700, minHeight: { xs: 44, sm: 36 }, px: 1.5 },
            },
          }}
          message={(
            <Stack direction="row" spacing={1.25} alignItems="center">
              <Box sx={{ display: 'grid', placeItems: 'center', width: 40, height: 40, flexShrink: 0,
                borderRadius: '12px', bgcolor: 'action.selected', color: theme => theme.palette.mode === 'dark' ? 'primary.light' : 'primary.main' }}>
                <current.icon />
              </Box>
              <Box>
                <Typography component="div" variant="subtitle2" fontWeight={800}>Как устроен раздел «{current.title}»?</Typography>
                <Typography variant="body2" color="text.secondary">{current.summary}</Typography>
              </Box>
            </Stack>
          )}
          action={<>
            <Button color="inherit" size="small" onClick={dismiss}>Позже</Button>
            <Button variant="contained" size="small" endIcon={<ArrowForwardRoundedIcon />} onClick={() => start(current)}>Показать</Button>
          </>}
        />
      )}
      {active && current === active.tour && active.path === pathname && (
        <TourOverlay
          tour={current}
          resume={active.resume}
          onClose={(step, done) => {
            if (done || !progress[current.id]?.done) record(current, { step, done });
            setActive(null);
          }}
        />
      )}
    </TourContext.Provider>
  );
}

export function TourButton({ placement } = {}) {
  const context = useTours();
  const drag = useRef(null);
  const [offset, setOffset] = useState(36);
  if (!context?.current) return null;
  const { current, start, progress } = context;
  if (Boolean(placement) !== Boolean(current.illustrated)) return null;
  // Keep the launcher clear of row actions on pages with a dedicated header slot.
  const inHeader = current.id === 'admin' || current.id === 'profile';
  if (inHeader !== (placement === 'header')) return null;
  const edge = placement === 'edge';
  const invite = current.illustrated && !progress.muted && !progress[current.id]?.seen;
  return (
    <Tooltip title={edge ? 'Обучение · переместите вверх или вниз' : 'Обучение'} disableTouchListener={edge} placement={edge ? 'left' : 'top'}>
      <IconButton
        data-tour-launch=""
        aria-label={`Обучение — ${current.title}`}
        onClick={event => {
          if (event.detail && drag.current?.moved) return;
          start(current);
        }}
        {...(edge && {
          style: { top: `clamp(60px, ${offset}dvh, 100dvh - 122px)` },
          onPointerDown: event => {
            if (event.button !== 0 || !event.isPrimary) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { y: event.clientY, top: event.currentTarget.getBoundingClientRect().top };
          },
          onPointerMove: event => {
            const origin = drag.current;
            if (!origin || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const delta = event.clientY - origin.y;
            if (!origin.moved && Math.abs(delta) < 6) return;
            origin.moved = true;
            setOffset(Math.max(0, Math.min(100, 100 * (origin.top + delta) / window.innerHeight)));
          },
          onKeyDown: event => {
            if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            setOffset(value => Math.max(0, Math.min(100, value + (event.key === 'ArrowUp' ? -10 : 10))));
          },
        })}
        className={invite ? 'hub-lesson-invite' : undefined}
        sx={{
          width: placement ? 42 : { xs: 40, md: 32 }, height: placement ? 42 : { xs: 40, md: 32 }, flexShrink: 0,
          ...(placement && { color: theme => theme.palette.mode === 'dark' ? 'primary.light' : 'primary.main', bgcolor: 'action.selected' }),
          ...(edge && {
            position: 'fixed', right: 'env(safe-area-inset-right, 0px)', touchAction: 'none', cursor: 'grab',
            borderRadius: '16px 0 0 16px', zIndex: theme => theme.zIndex.appBar - 1,
            bgcolor: 'background.paper', boxShadow: 3, '&:hover': { bgcolor: 'background.paper' },
          }),
        }}
      >
        {placement ? <SchoolRoundedIcon /> : <HelpOutlineRoundedIcon fontSize="small" />}
      </IconButton>
    </Tooltip>
  );
}
