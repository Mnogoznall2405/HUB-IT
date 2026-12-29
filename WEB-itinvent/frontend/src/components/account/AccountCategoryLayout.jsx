import { useLayoutEffect, useRef, useState } from 'react';
import { Box, ButtonBase, IconButton, InputAdornment, Paper, Stack, TextField, Typography, useMediaQuery } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import ArrowBackRoundedIcon from '@mui/icons-material/ArrowBackRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import { useNavigate } from 'react-router-dom';
import { usePanelReveal } from '../brand/FlowMotion';
import MainLayout from '../layout/MainLayout';
import PageShell from '../layout/PageShell';
import PageTopBar from '../layout/PageTopBar';
import { TourButton } from '../tours/TourProvider';
import { buildOfficeUiTokens } from '../../theme/officeUiTokens';

const adminGroups = {
  'Команда и доступ': ['users', 'departments', 'ad-users', 'sessions', 'work-schedules'],
  'Сервисы': ['references', 'ai-bots', 'my-files', 'chat-groups', 'feedback'],
  'Управление': ['hub-desktop', 'system'],
};

const normalize = text => text.trim().toLowerCase().replaceAll('ё', 'е');

function CategoryMenu({ title, categories, activeKey, personal, desktop, onOpen }) {
  const theme = useTheme();
  const ui = buildOfficeUiTokens(theme);
  const [query, setQuery] = useState('');
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const filtering = normalize(query);
  const found = categories.filter(item => normalize(item.label + ' ' + item.description).includes(filtering));
  const groups = {};
  for (const item of found) {
    const group = personal ? '' :
      Object.keys(adminGroups).find(name => adminGroups[name].includes(item.key)) || 'Другие разделы';
    (groups[group] ??= []).push(item);
  }
  const open = key => {
    setQuery('');
    onOpen(key);
  };

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!desktop || !list) return;
    const active = list.querySelector('[aria-current="page"]');
    if (filtering || !active) list.scrollTop = 0;
    else if (active.offsetTop < list.scrollTop || active.offsetTop + active.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = active.offsetTop - (list.clientHeight - active.offsetHeight) / 2;
    }
  }, [activeKey, desktop, filtering]);

  return (
    <Paper component="nav" aria-label={title} variant="outlined" sx={{
      position: desktop ? 'sticky' : 'static', top: 8, alignSelf: 'start',
      display: 'flex', flexDirection: 'column', minWidth: 0,
      maxHeight: desktop ? 'max(156px, calc(100dvh - var(--app-shell-top-offset, 0px) - 72px))' : undefined,
      p: 0.875, borderRadius: '14px', bgcolor: ui.panelSolid, borderColor: ui.borderSoft,
    }}>
      {!personal && (
        <TextField
          type="search" size="small" fullWidth inputRef={inputRef}
          inputProps={{ 'aria-label': 'Поиск по разделам' }}
          placeholder="Поиск по разделам"
          value={query} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && query) {
              event.stopPropagation();
              setQuery('');
            }
            if (event.key === 'Enter' && found.length === 1) open(found[0].key);
          }}
          InputProps={{
            startAdornment: <InputAdornment position="start"><SearchRoundedIcon fontSize="small" sx={{ color: 'text.secondary' }} /></InputAdornment>,
            endAdornment: query && <IconButton size="small" aria-label="Очистить поиск разделов" onClick={() => {
              setQuery('');
              inputRef.current?.focus();
            }}><CloseRoundedIcon fontSize="small" /></IconButton>,
          }}
          sx={{ mb: 0.75, '& input::-webkit-search-cancel-button': { display: 'none' }, '& .MuiInputBase-root': { minHeight: 38, pr: 0.5 } }}
        />
      )}
      <Box ref={listRef} sx={{ position: 'relative', minHeight: 0, overflowY: desktop ? 'auto' : 'visible', scrollbarWidth: 'thin' }}>
        {Object.entries(groups).map(([name, items]) => (
          <Stack key={name} spacing={0.25}>
            {name && !filtering && <Typography variant="caption" sx={{ px: 1, pt: 1.25, pb: 0.5, color: 'text.secondary', fontWeight: 700 }}>{name}</Typography>}
            {items.map(item => {
              const selected = item.key === activeKey;
              const detailed = !desktop || personal || Boolean(filtering);
              return (
                <ButtonBase
                  key={item.key}
                  className="hub-choice"
                  data-account-category={item.key}
                  data-testid={`account-category-${item.key}`}
                  aria-current={selected ? 'page' : undefined}
                  title={detailed ? undefined : item.description}
                  onClick={() => open(item.key)}
                  sx={{
                    gap: 1, minHeight: desktop ? 40 : 52, p: 1, borderRadius: '10px', textAlign: 'start',
                    color: selected ? 'primary.main' : ui.iconMuted,
                    bgcolor: selected ? alpha(theme.palette.primary.main, 0.14) : 'transparent',
                    '&:hover': { bgcolor: selected ? alpha(theme.palette.primary.main, 0.2) : ui.actionHover },
                    '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: '-2px', outlineColor: 'primary.main' },
                    '& .MuiSvgIcon-root': { fontSize: 20 },
                  }}
                >
                  {item.icon}
                  <Box sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                    <Typography variant="body2" sx={{ color: 'text.primary', fontWeight: 750, lineHeight: 1.35 }}>
                      {item.label}
                    </Typography>
                    {detailed && <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25, lineHeight: 1.35 }}>
                      {item.description}
                    </Typography>}
                  </Box>
                  {!desktop && <ChevronRightRoundedIcon />}
                </ButtonBase>
              );
            })}
          </Stack>
        ))}
        {!found.length && <Typography role="status" variant="body2" color="text.secondary" sx={{ p: 1 }}>Разделы не найдены</Typography>}
      </Box>
    </Paper>
  );
}

export default function AccountCategoryLayout({ title, description, categories, activeKey, basePath, children, blockingError }) {
  const theme = useTheme();
  const navigate = useNavigate();
  const isDesktop = useMediaQuery(theme.breakpoints.up('md'));
  const activeCategory = categories.find(item => item.key === activeKey);
  const index = !isDesktop && !activeCategory;
  const personal = basePath === '/settings';
  const contentRef = usePanelReveal(activeKey);
  const backRef = useRef(null);
  const previousKey = useRef(activeKey);
  useLayoutEffect(() => {
    const from = previousKey.current;
    previousKey.current = activeKey;
    if (isDesktop || from === activeKey) return;
    const next = index
      ? Array.from(contentRef.current?.querySelectorAll('[data-account-category]') || []).find(node => node.dataset.accountCategory === from)
      : backRef.current;
    next?.focus({ preventScroll: true });
    next?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
  }, [activeKey, contentRef, isDesktop, index]);

  const menu = <CategoryMenu title={title} categories={categories} activeKey={activeKey} personal={personal}
    desktop={isDesktop} onOpen={key => navigate(`${basePath}/${key}`)} />;
  return (
    <MainLayout headerMode="integrated">
      <PageShell sx={{ minHeight: 0, px: { xs: 1, sm: 1.5, lg: 2 }, gap: 1,
        pb: { xs: 'calc(var(--app-shell-mobile-bottom-nav-height, 64px) + 10px)', md: 2 } }}>
        <PageTopBar
          title={isDesktop || index ? title : ''}
          sx={{ mb: 0 }}
          actions={personal ? <TourButton /> : <TourButton placement="header" />}
        >
          {!isDesktop && !index ? (
            <Stack direction="row" spacing={1} alignItems="center" sx={{ minWidth: 0, flex: '1 1 0' }}>
              <IconButton ref={backRef} onClick={() => navigate(basePath)} aria-label="Все категории" title="Все категории"
                sx={{ width: 44, height: 44, bgcolor: 'action.hover', borderRadius: '12px' }}>
                <ArrowBackRoundedIcon fontSize="small" />
              </IconButton>
              <Typography component="h1" variant="h6" sx={{ lineHeight: 1.25, fontWeight: 800, overflowWrap: 'anywhere' }}>
                {activeCategory.label}
              </Typography>
            </Stack>
          ) : isDesktop && activeCategory && (
            <Stack direction="row" alignItems="center" spacing={1} sx={{ minWidth: 0, color: 'text.secondary', overflowWrap: 'anywhere' }}>
              <ChevronRightRoundedIcon fontSize="small" />
              <Typography key={activeKey} className="hub-content-title" variant="body1" sx={{ fontWeight: 700 }}>
                {activeCategory.label}
              </Typography>
            </Stack>
          )}
        </PageTopBar>
        {blockingError}
        {index && <Typography variant="body2" color="text.secondary">{description}</Typography>}
        <Box sx={{
          display: 'grid', alignItems: 'start', minWidth: 0,
          gridTemplateColumns: isDesktop ? 'clamp(222px, 19vw, 276px) minmax(0, 1fr)' : 'minmax(0, 1fr)',
          gap: 1.5,
        }}>
          {isDesktop && menu}
          <Box ref={contentRef} sx={{ minWidth: 0 }}>{index ? menu : children}</Box>
        </Box>
      </PageShell>
    </MainLayout>
  );
}
