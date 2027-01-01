import { useLayoutEffect, useRef, useState } from 'react';
import { Box, Button, Collapse, Modal, Paper, Stack, Typography, useMediaQuery } from '@mui/material';
import ArrowForwardRoundedIcon from '@mui/icons-material/ArrowForwardRounded';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import LightbulbOutlinedIcon from '@mui/icons-material/LightbulbOutlined';
import LessonArt from './LessonArt';
import { findTarget } from './tours';
import { useTourLessons } from './useTourLessons';

const margin = 12;
const gap = 18;
const minPanelHeight = 240;
const scrim = 'rgba(5, 12, 24, .65)';
const accent = theme => theme.palette.mode === 'dark' ? 'primary.light' : 'primary.main';

function position(rect, card) {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const left = Math.max(4, rect.left);
  const right = Math.min(width - 4, rect.right);
  const top = Math.max(4, rect.top);
  const bottom = Math.min(height - 4, rect.bottom);
  const maxX = width - card.offsetWidth - margin;
  const maxY = height - card.offsetHeight - margin;
  const x = Math.max(margin, Math.min((left + right - card.offsetWidth) / 2, maxX));
  const y = Math.max(margin, Math.min((top + bottom - card.offsetHeight) / 2, maxY));
  const below = height - bottom - gap - margin;
  const above = top - gap - margin;
  // Keep the header and navigation visible, scrolling just the lesson when needed.
  const minHeight = Math.min(minPanelHeight, card.offsetHeight);
  let panel;
  if (width >= 600 && right + gap <= maxX) panel = { left: right + gap, top: y };
  else if (width >= 600 && left >= card.offsetWidth + gap + margin) panel = { left: left - card.offsetWidth - gap, top: y };
  else if (below >= minHeight && (below >= card.offsetHeight || below >= above)) {
    panel = { left: x, top: bottom + gap, maxHeight: below };
  } else if (above >= minHeight) {
    panel = { left: x, bottom: height - top + gap, maxHeight: above };
  } else {
    // On small screens a list may fill the page. Leave its leading rows visible.
    panel = { left: x, top: top > height - bottom && top > height / 3 ? margin : maxY };
  }
  return {
    panel,
    frame: { left: left - 4, top: top - 4, width: right - left + 8, height: bottom - top + 8 },
  };
}

function usePlacement(node, card) {
  const [layout, setLayout] = useState(null);
  useLayoutEffect(() => {
    if (!node) return;
    const initial = node.getBoundingClientRect();
    const needed = minPanelHeight + gap + margin;
    const narrow = window.innerWidth < 600;
    const crowded = narrow && !node.matches('[data-chat-message-id], [data-chat-active]') &&
      Math.max(initial.top, window.innerHeight - initial.bottom) < needed;
    if (crowded || initial.top < 4 || initial.bottom > window.innerHeight - 4 ||
      initial.left < 0 || initial.right > window.innerWidth) {
      node.scrollIntoView({ block: narrow ? 'start' : 'center', inline: 'nearest', behavior: 'instant' });
      // The final widgets can reach the end of the page before reaching its top.
      const aligned = node.getBoundingClientRect();
      if (narrow && aligned.top < needed && window.innerHeight - aligned.bottom < needed) {
        node.scrollIntoView({ block: 'end', inline: 'nearest', behavior: 'instant' });
      }
    }
    // A header or banner can shift the target without resizing it.
    let frame;
    let previous;
    const update = () => {
      if (!card.current || !node.isConnected) return;
      const rect = node.getBoundingClientRect();
      const geometry = [rect.x, rect.y, rect.width, rect.height, card.current.offsetWidth,
        card.current.offsetHeight, window.innerWidth, window.innerHeight];
      if (!previous || geometry.some((value, i) => value !== previous[i])) {
        previous = geometry;
        setLayout(position(rect, card.current));
      }
      frame = window.requestAnimationFrame(update);
    };
    update();
    return () => window.cancelAnimationFrame(frame);
  }, [node, card]);
  return node ? layout : null;
}

function Lesson({ step, reduced }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <Typography component="h2" variant="h6" fontWeight={800} lineHeight={1.25}>{step.title}</Typography>
      <Typography variant="body2" sx={{ mt: 1, lineHeight: 1.55 }}>{step.text}</Typography>
      <Box sx={{ mt: 1.5, borderRadius: '12px', bgcolor: 'action.hover' }}>
        <Button
          fullWidth
          color="inherit"
          aria-expanded={expanded}
          aria-controls="tour-example"
          onClick={() => setExpanded(!expanded)}
          startIcon={<LightbulbOutlinedIcon sx={{ color: accent }} />}
          endIcon={<ExpandMoreRoundedIcon sx={{ transform: expanded ? 'rotate(180deg)' : 'none', transition: reduced ? 'none' : 'transform 160ms' }} />}
          sx={{ justifyContent: 'flex-start', px: 1.5, minHeight: 42, '& .MuiButton-endIcon': { ml: 'auto' } }}
        >Пример</Button>
        <Collapse
          in={expanded}
          timeout={reduced ? 0 : 160}
          onEntered={node => node.scrollIntoView({ block: 'nearest', behavior: 'instant' })}
        >
          <Typography role="region" aria-label="Пример" id="tour-example" variant="body2" sx={{ px: 1.5, pb: 1.5 }}>
            {step.example}
          </Typography>
        </Collapse>
      </Box>
    </>
  );
}

function Practice({ practice }) {
  const [selected, setSelected] = useState(null);
  const correct = selected === practice.correct;
  return (
    <Stack spacing={1.25}>
      <Typography component="h2" variant="h6" fontWeight={800}>Проверьте себя</Typography>
      <Typography variant="body2">{practice.question}</Typography>
      {practice.answers.map((answer, i) => (
        <Button
          key={answer}
          aria-pressed={selected === i}
          onClick={() => setSelected(i)}
          variant="outlined"
          color="inherit"
          endIcon={selected === i && correct && <CheckCircleRoundedIcon color="success" />}
          sx={{
            minHeight: 44, justifyContent: 'space-between', textAlign: 'left',
            bgcolor: selected === i ? 'action.selected' : 'transparent',
            borderColor: selected !== i ? 'divider' : correct ? 'success.main' : 'warning.main',
          }}
        >{answer}</Button>
      ))}
      <Typography role="status" variant="body2" color="text.secondary">
        {selected === null ? 'Выберите ответ. Это учебная ситуация.' : correct ? `Верно. ${practice.explanation}` : practice.hint}
      </Typography>
    </Stack>
  );
}

function StepDialog({ steps, index, go, tour, practice, onClose, skip }) {
  const card = useRef(null);
  const content = useRef(null);
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const step = steps[index];
  const layout = usePlacement(step?.node, card);
  const total = steps.length + 1;
  const motion = reduced ? 'none' : 'tour-enter 180ms ease-out both';
  useLayoutEffect(() => {
    content.current.scrollTop = 0;
    // The example or answer that had focus was replaced on navigation.
    if (document.activeElement === document.body) card.current.focus({ preventScroll: true });
  }, [step?.id]);
  return (
    <>
      <Box aria-hidden data-testid={layout ? 'tour-highlight' : undefined} style={layout?.frame} sx={{
        position: 'absolute', pointerEvents: 'none',
        ...(layout ? {
          borderRadius: '12px', border: '2px solid', borderColor: 'primary.light',
          boxShadow: `0 0 0 200vmax ${scrim}`,
          transition: reduced ? 'none' : 'top 180ms ease-out, left 180ms ease-out, width 180ms ease-out, height 180ms ease-out',
        } : { inset: 0, bgcolor: scrim }),
      }} />
      <Paper
        ref={card}
        className="hub-lesson-dialog"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Обучение — ${tour.title}`}
        aria-describedby="tour-content"
        elevation={12}
        style={layout?.panel}
        sx={{
          position: 'absolute', display: 'flex', flexDirection: 'column', width: 'min(442px, calc(100vw - 24px))',
          '@media (max-width: 340px)': { pt: 1.25, pb: 1, '& h2': { fontSize: '1.05rem' } },
          maxHeight: 'calc(100dvh - 24px)', borderRadius: '20px', bgcolor: 'background.paper', backgroundImage: 'none',
          border: '1px solid', borderColor: 'divider', px: { xs: 1.5, sm: 2.5 }, pt: 2, pb: 1.5,
          '@keyframes tour-enter': { from: { opacity: 0, transform: 'translateY(6px)' }, to: { opacity: 1, transform: 'translateY(0)' } },
          '& .MuiButton-root': { fontWeight: 700, textTransform: 'none' },
        }}
      >
        <Stack direction="row" alignItems="center" spacing={1}>
          <tour.icon fontSize="small" sx={{ color: accent }} />
          <Typography component="span" variant="subtitle2" sx={{ flex: 1, fontWeight: 750 }}>{tour.title}</Typography>
          <Typography variant="body2" color="text.secondary">Шаг {index + 1} из {total}</Typography>
        </Stack>
        <Stack direction="row" gap={0.5} mt={1.25} mb={2} aria-hidden>
          {Array.from({ length: total }, (_, i) => (
            <Box key={i} sx={{
              flex: 1, height: 4, borderRadius: 2, bgcolor: i <= index ? accent : 'action.disabledBackground',
              transition: reduced ? 'none' : 'background-color 180ms',
            }} />
          ))}
        </Stack>
        <Box ref={content} id="tour-content" aria-live="polite" sx={{ overflowY: 'auto', overscrollBehavior: 'contain', minHeight: 0 }}>
          <Box key={step?.id || 'practice'} sx={{ animation: motion }}>
            <LessonArt tour={tour} index={index} practice={!step} />
            {step ? <Lesson step={step} reduced={reduced} /> : <Practice practice={practice} />}
          </Box>
        </Box>
        <Stack direction="row" alignItems="center" gap={0.5} mt={1.5} sx={{
          '& .MuiButton-root': { minWidth: 0, minHeight: { xs: 44, sm: 38 }, px: { xs: 1, sm: 1.5 } },
        }}>
          <Button size="small" color="inherit" sx={{ mr: 'auto' }} onClick={skip}>Пропустить</Button>
          {index > 0 && <Button size="small" color="inherit" onClick={() => go(index - 1)}>Назад</Button>}
          <Button
            autoFocus size="small" variant="contained"
            endIcon={step && <ArrowForwardRoundedIcon />}
            onClick={() => step ? go(index + 1) : onClose(null, true)}
          >{step ? 'Далее' : 'Завершить'}</Button>
        </Stack>
      </Paper>
    </>
  );
}

export default function TourOverlay({ tour, resume, onClose }) {
  const { lessons, failed, retry } = useTourLessons();
  const content = lessons?.[tour.id];
  const [steps, setSteps] = useState([]);
  const [step, setStep] = useState(resume);
  const index = step === 'practice' ? steps.length : Math.max(0, steps.findIndex(item => item.id === step));
  const go = next => setStep(steps[next]?.id || 'practice');
  const skip = () => onClose(steps.length ? steps[index]?.id || 'practice' : resume, false);

  useLayoutEffect(() => {
    if (!content) return undefined;
    const refresh = () => {
      const visible = content.steps.map(item => ({
        ...item, node: item.selector ? findTarget(item.selector, item.standalone) : null,
      })).filter(item => item.standalone || item.node);
      setSteps(previous => previous.length === visible.length && previous.every((item, i) =>
        item.node === visible[i].node && item.id === visible[i].id) ? previous : visible);
    };
    refresh();
    // Lazy routes and responsive headers can mount or replace targets after navigation.
    const observer = new MutationObserver(refresh);
    observer.observe(document.getElementById('root') || document.body, { childList: true, subtree: true });
    window.addEventListener('resize', refresh);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', refresh);
    };
  }, [content]);

  return (
    <Modal open onClose={skip} hideBackdrop>
      <Box
        tabIndex={-1}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            skip();
            return;
          }
          if (event.altKey || event.metaKey || event.ctrlKey) return;
          if (event.key === 'ArrowRight' && index < steps.length) go(index + 1);
          if (event.key === 'ArrowLeft' && index > 0) go(index - 1);
        }}
        sx={{ position: 'fixed', inset: 0, outline: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      >
        {steps.length ? (
          <StepDialog steps={steps} index={index} go={go} tour={tour} practice={content.practice} onClose={onClose} skip={skip} />
        ) : (
          <Paper sx={{ maxWidth: 340, p: 2 }}>
            <Typography role="status">
              {failed ? 'Не удалось загрузить урок.' : lessons ? 'Для этого вида страницы пока нет подсказок.' : 'Загружаем урок…'}
            </Typography>
            {failed && <Button onClick={retry}>Повторить</Button>}
            <Button onClick={skip}>Закрыть</Button>
          </Paper>
        )}
      </Box>
    </Modal>
  );
}
