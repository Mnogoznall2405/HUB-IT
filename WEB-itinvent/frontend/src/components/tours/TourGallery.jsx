import { useState } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, LinearProgress, Stack, Switch, TextField, Typography } from '@mui/material';
import ArrowForwardRoundedIcon from '@mui/icons-material/ArrowForwardRounded';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import { Link } from 'react-router-dom';
import LessonArt from './LessonArt';
import { useTours } from './TourProvider';
import { useTourLessons } from './useTourLessons';

export default function TourGallery({ ProductShot }) {
  const context = useTours();
  const [expanded, setExpanded] = useState(false);
  const [reset, setReset] = useState(false);
  const [query, setQuery] = useState('');
  const { lessons, failed, retry } = useTourLessons(Boolean(context && query.trim()));
  if (!context) return null;
  const { available, progress, save, start, temporary } = context;
  const term = query.trim().toLowerCase().replaceAll('ё', 'е');
  const filtered = !term ? available : available.filter(tour =>
    [tour.title, tour.summary, ...(lessons?.[tour.id]?.steps || []).map(step => step.title)]
      .some(label => label.toLowerCase().replaceAll('ё', 'е').includes(term)));
  const visible = expanded || term ? filtered : filtered.slice(0, 8);
  const completed = available.filter(tour => progress[tour.id]?.done).length;
  return (
    <Box
      component="section"
      aria-label="Обучение в HUB-IT"
      className="about-shell"
      sx={{
        py: 1.25, color: 'text.primary', containerType: 'inline-size',
        colorScheme: theme => theme.palette.mode,
        '--about-muted': theme => theme.palette.text.secondary,
        '--about-border': theme => theme.palette.divider,
        '--about-surface': theme => theme.palette.background.paper,
        '--about-accent': theme => theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark,
        '&& .MuiButton-root': { fontSize: '0.9rem', fontWeight: 700, textTransform: 'none', color: 'var(--about-accent) !important' },
        '& .about-shot__open': { borderRadius: '12px', boxShadow: 'none' },
        '& .about-shot__open img': { aspectRatio: '16/10', objectFit: 'cover', objectPosition: 'top' },
      }}
    >
      <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" gap={1}>
        <Typography variant="h6" component="h2" fontWeight={800}>Обучение в HUB-IT</Typography>
        <Button component={Link} to="/help" endIcon={<ArrowForwardRoundedIcon />}>Открыть справку</Button>
      </Stack>
      <Typography variant="body2" sx={{ color: 'var(--about-muted)', mb: 2 }}>
        Выберите урок, чтобы пройти его прямо в нужном разделе.
      </Typography>
      <Stack direction="row" alignItems="center" gap={2} mb={1.5}>
        <LinearProgress
          aria-label="Прогресс обучения"
          variant="determinate"
          value={100 * completed / available.length}
          sx={{
            flex: 1, height: 6, borderRadius: 4, bgcolor: 'var(--about-border)',
            '& span': { bgcolor: 'var(--about-accent)', '@media (prefers-reduced-motion: reduce)': { transition: 'none' } },
          }}
        />
        <Typography variant="body2" fontWeight={700}>Пройдено {completed} из {available.length}</Typography>
      </Stack>
      <Stack direction="row" alignItems="center" gap={1} mb={1.5} flexWrap="wrap">
        <TextField size="small" label="Найти обучение" type="text"
          placeholder="Например, почта или батареи" value={query} onChange={event => setQuery(event.target.value)}
          sx={{ flex: '1 1 152px', maxWidth: 480 }} />
        {available.length > 8 && (
          <Button aria-expanded={term ? undefined : expanded} sx={{ minHeight: 40, bgcolor: 'action.hover' }}
            onClick={() => { setQuery(''); setExpanded(term ? true : !expanded); }}>
            {expanded && !term ? 'Свернуть' : `Все уроки (${available.length})`}
          </Button>
        )}
      </Stack>
      {term && !lessons && (
        <Typography role="status">
          {failed ? <>Поиск по шагам недоступен. <Button onClick={retry}>Повторить</Button></> : 'Ищем в шагах уроков…'}
        </Typography>
      )}
      {lessons && !filtered.length && <Typography role="status">Такого урока нет. Попробуйте другое название.</Typography>}
      <Box sx={{
        display: 'grid', gap: 1.25, gridTemplateColumns: 'minmax(0, 1fr)',
        '@container (min-width: 510px)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' },
        '@container (min-width: 760px)': { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' },
        '@container (min-width: 950px)': { gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' },
      }}>
        {visible.map(tour => {
          const status = progress[tour.id];
          const action = status?.done ? 'Пройти заново' : status?.step ? 'Продолжить' : 'Начать обучение';
          return (
            <Stack key={tour.id} component="article" spacing={1} sx={{
              minWidth: 0, border: '1px solid var(--about-border)', bgcolor: 'var(--about-surface)', borderRadius: '12px', p: 1.1,
              '&:focus-within': { borderColor: 'var(--about-accent)' },
              '@media (hover: hover) and (prefers-reduced-motion: no-preference)': {
                transition: 'border-color 180ms',
                '&:hover': { borderColor: 'var(--about-accent)' },
              },
            }}>
              {tour.image ? <ProductShot
                desktopSrc={tour.id === 'settings' ? '/about/settings-desktop-dark.png' : `/about/${tour.image}-desktop-dark@2x.png`}
                webp={tour.id !== 'settings'}
                caption={tour.title}
                alt={`Пример экрана «${tour.title}»`}
                showCaption={false}
              /> : <LessonArt tour={tour} preview />}
              <Stack direction="row" alignItems="center" justifyContent="space-between">
                <Typography variant="subtitle1" component="h3" fontWeight={750}>{tour.title}</Typography>
                {status?.done && <CheckCircleRoundedIcon titleAccess="Пройдено" sx={{ color: 'var(--about-accent)' }} />}
              </Stack>
              <Typography variant="body2" sx={{ flexGrow: 1, color: 'var(--about-muted)' }}>{tour.summary}</Typography>
              <Button
                aria-label={`${action} — ${tour.title}`}
                onClick={() => start(tour)}
                endIcon={<ArrowForwardRoundedIcon />}
                sx={{ alignSelf: 'flex-start', ml: -1, minHeight: 44 }}
              >{action}</Button>
            </Stack>
          );
        })}
      </Box>
      <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" gap={1} mt={1}>
        <FormControlLabel
          control={<Switch checked={!progress.muted} onChange={(_, enabled) => save(prev => ({ ...prev, muted: !enabled }))} />}
          label="Предлагать обучение при первом посещении"
          sx={{ '& .MuiSwitch-track': { bgcolor: 'var(--about-muted)' } }}
        />
        <Button onClick={() => setReset(true)}>Сбросить прогресс</Button>
      </Stack>
      <Typography variant="caption" sx={{ color: 'var(--about-muted)' }}>
        {temporary ? 'Хранилище недоступно. Прогресс сохранится только до перезагрузки.' : 'Прогресс сохраняется для вашей учётной записи в этом браузере.'}
      </Typography>
      <Dialog open={reset} onClose={() => setReset(false)} aria-labelledby="tour-reset">
        <DialogTitle id="tour-reset">Сбросить прогресс обучения?</DialogTitle>
        <DialogContent>Все разделы снова будут отмечены как непройденные в этом браузере.</DialogContent>
        <DialogActions>
          <Button onClick={() => setReset(false)}>Отмена</Button>
          <Button onClick={() => { save(prev => ({ muted: prev.muted })); setReset(false); }}>Сбросить</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
