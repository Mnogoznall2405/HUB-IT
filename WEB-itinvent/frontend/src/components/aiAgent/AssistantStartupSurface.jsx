import { useEffect, useId, useRef, useState } from 'react';
import { Box, CircularProgress, LinearProgress, Skeleton, Stack, Typography } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import { keyframes } from '@mui/system';
import useMediaQuery from '@mui/material/useMediaQuery';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import ErrorOutlineRoundedIcon from '@mui/icons-material/ErrorOutlineRounded';
import { buildOfficeUiTokens } from '../../theme/officeUiTokens';
import { AssistantButton } from './AssistantControls';

const gather = keyframes`
  from { opacity: 0; transform: scale(1.13) rotate(-12deg); }
  to { opacity: 1; transform: scale(1) rotate(0); }
`;
// Upstream OpenCode home-session skeleton sweep (packages/app/src/home/sessions/view.css).
const skeletonSweep = keyframes`
  from { mask-position: 100% 0; }
  to { mask-position: 0% 0; }
`;

// Upstream shows placeholder rows only when a load outlasts a short delay, so fast starts never flash them.
const SKELETON_DELAY_MS = 400;
// Upstream startup overlay: opacity 300 ms ease-out (packages/desktop/src/renderer/startup/machine.ts).
export const STARTUP_FADE_MS = 300;

function HubAiMark({ animate }) {
  const host = useRef(null);
  useEffect(() => {
    const node = host.current;
    if (!animate || !window.WebGL2RenderingContext || !window.ResizeObserver) return undefined;
    let cancelled = false;
    let dispose;
    // The draft and the static sphere paint first. Never delay the GUI handoff for WebGL.
    const frame = window.requestAnimationFrame(() => {
      import('./assistantStartupOrb').then(({ mountOrb }) => {
        if (!cancelled) dispose = mountOrb(node);
      }).catch(() => { /* Keep the static sphere on unsupported GPUs or a missing chunk. */ });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
      dispose?.();
    };
  }, [animate]);

  return (
    <Box ref={host} aria-hidden="true" sx={{
      position: 'relative', flexShrink: 0, width: { xs: 56, md: 'clamp(96px, 21vh, 204px)' }, aspectRatio: '1',
      '&::before, &::after': { content: '""', position: 'absolute', borderRadius: '50%', pointerEvents: 'none' },
      '&::before': { inset: '-32%', background: 'radial-gradient(circle, #28bfff38, transparent 70%)' },
      '&::after': {
        inset: '12%',
        background: 'radial-gradient(circle at 30% 20%, #e5ffff, transparent 25%), radial-gradient(ellipse at 75% 30%, #00ecff, #1171fa 48%, #2623ab 76%, #63eaff)',
        boxShadow: 'inset 0 0 6px #9dfaff, 0 0 14px #28afff44',
      },
      '& canvas': {
        position: 'absolute', inset: 0, zIndex: 1, width: '100%', height: '100%',
        pointerEvents: 'none', animation: `${gather} 450ms ease-out both`,
      },
    }} />
  );
}

function StepIcon({ state, animate }) {
  // The step text already carries the state; every icon here is decorative. CircularProgress would
  // otherwise announce an unnamed progressbar on top of the label.
  const hidden = { 'aria-hidden': true };
  if (state === 'done') return <CheckRoundedIcon {...hidden} sx={{ fontSize: 16, color: 'success.main' }} />;
  if (state === 'error') return <ErrorOutlineRoundedIcon {...hidden} sx={{ fontSize: 16, color: 'error.main' }} />;
  if (state === 'active' && animate) return <CircularProgress aria-hidden size={12} thickness={5} sx={{ m: '2px' }} />;
  return (
    <Box
      aria-hidden="true"
      sx={{
        width: 8,
        height: 8,
        m: '4px',
        borderRadius: '50%',
        bgcolor: state === 'active' ? 'primary.main' : 'action.disabled',
      }}
    />
  );
}

const sizeNumber = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const packageSize = (bytes) => {
  if (bytes >= 1024 ** 2) return `${sizeNumber.format(bytes / 1024 ** 2)} МБ`;
  if (bytes >= 1024) return `${sizeNumber.format(bytes / 1024)} КБ`;
  return `${bytes} Б`;
};

export function PackageDownloadButton({ component, bytes, onInstall }) {
  const agent = component === 'agent';
  return (
    <AssistantButton
      type="button"
      variant={agent ? 'contained' : 'outlined'}
      size="small"
      onClick={(event) => onInstall(event, component)}
      sx={{ maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
    >
      {agent ? 'Скачать ассистента' : 'Скачать OCR'} · {packageSize(bytes)}
    </AssistantButton>
  );
}

function PackageProgress({ progress, animate }) {
  const { receivedBytes, totalBytes, component } = progress;
  const percent = Math.floor((receivedBytes * 100) / totalBytes);
  const size = `${packageSize(receivedBytes)} из ${packageSize(totalBytes)}`;
  const label = component === 'ocr' ? 'Загрузка OCR' : component === 'agent' ? 'Загрузка ассистента' : 'Загрузка ассистента и OCR';
  return (
    <Stack spacing={1} sx={{ textAlign: 'center' }}>
      {!component && (
        <Typography variant="body2">
          Ассистент и модуль распознавания текста (OCR) загружаются один раз, при первом запуске.
        </Typography>
      )}
      <LinearProgress
        variant="determinate"
        aria-label={label}
        aria-valuetext={`${percent}%, ${size}`}
        value={percent}
        sx={{ borderRadius: 1, ...(!animate && { '& .MuiLinearProgress-bar': { transition: 'none' } }) }}
      />
      <Typography variant="caption" sx={{ fontVariantNumeric: 'tabular-nums' }}>{percent}% · {size}</Typography>
    </Stack>
  );
}

function HistorySkeleton({ ui, animate }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <Stack
      aria-hidden="true"
      data-testid="assistant-startup-history"
      spacing={1}
      sx={{
        opacity: visible ? 1 : 0,
        transition: 'opacity 200ms cubic-bezier(0.2, 0.8, 0.2, 1)',
        ...(animate ? {
          maskImage: 'linear-gradient(90deg, rgb(0 0 0 / 0.55) 35%, #000 50%, rgb(0 0 0 / 0.55) 65%)',
          maskSize: '300% 100%',
          animation: `${skeletonSweep} 1.8s cubic-bezier(0.45, 0, 0.55, 1) infinite`,
        } : {}),
      }}
    >
      {[['26%', '62%'], ['18%', '48%'], ['30%', '55%']].map(([title, line], index) => (
        <Stack key={index} direction="row" spacing={1.25} alignItems="center" sx={{ px: 1.5, py: 0.75 }}>
          <Skeleton animation={false} variant="circular" width={20} height={20} sx={{ bgcolor: ui.panelInset }} />
          <Skeleton animation={false} variant="rounded" width={title} height={10} sx={{ bgcolor: ui.panelInset }} />
          <Skeleton animation={false} variant="rounded" width={line} height={10} sx={{ bgcolor: ui.panelInset, opacity: 0.7 }} />
        </Stack>
      ))}
    </Stack>
  );
}

/**
 * The host-rendered HUB Assistant startup surface. It paints with the route, before the embedded
 * GUI bundle or the isolated runtime exist, shows only real lifecycle facts (no fabricated progress)
 * and lets the user start typing; the parent hands that draft to the stock composer once it exists.
 */
export default function AssistantStartupSurface({
  steps,
  statusText,
  packageProgress = null,
  draft,
  onDraftChange,
  draftReadOnly = false,
  draftHint,
  draftRef,
  onCompositionChange,
  error = null,
  actions = null,
  leaving = false,
  skipFade = false,
  onLeft,
}) {
  const theme = useTheme();
  const ui = buildOfficeUiTokens(theme);
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const reducedMotion = prefersReducedMotion || (leaving && skipFade);
  const animate = !reducedMotion && !error;
  const draftId = useId();
  const hintId = useId();

  const localDraftRef = useRef(null);
  const setDraftNode = (node) => {
    localDraftRef.current = node;
    if (typeof draftRef === 'function') draftRef(node);
    else if (draftRef) draftRef.current = node;
  };

  // The surface is re-mounted between startup stages; like the stock composer it owns focus on open,
  // unless the user is already typing in another field.
  useEffect(() => {
    const node = localDraftRef.current;
    const active = document.activeElement;
    if (!node || node.readOnly || (active && active !== document.body && active.matches?.('input, textarea, [contenteditable="true"]'))) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(node.value.length, node.value.length);
  }, []);

  useEffect(() => {
    if (leaving && reducedMotion) onLeft?.();
  }, [leaving, reducedMotion, onLeft]);

  // When a trigger disappears (cancel, install, retry), keep keyboard focus on the
  // replacement action without interrupting someone typing a draft.
  const actionsRef = useRef(null);
  const noticeTitle = error?.title;
  const packageChoice = Boolean(error && !steps.length);
  useEffect(() => {
    if (!noticeTitle || document.activeElement !== document.body) return;
    actionsRef.current?.querySelector('button')?.focus();
  }, [noticeTitle]);

  const notice = (
    <>
      {error ? (
        <Box role={error.tone === 'info' ? undefined : 'alert'} data-tone={error.tone || 'error'} sx={{ borderRadius: '12px', border: '1px solid', borderColor: error.tone === 'info' ? ui.border : alpha(theme.palette.error.main, 0.35), bgcolor: error.tone === 'info' ? ui.panelBg : alpha(theme.palette.error.main, ui.isDark ? 0.12 : 0.06), px: 2, py: 1.5 }}>
          <Typography sx={{ fontWeight: 650, fontSize: 14 }}>{error.title}</Typography>
          <Typography sx={{ fontSize: 13, color: ui.mutedText, mt: 0.5 }}>{error.description}</Typography>
        </Box>
      ) : null}
      {actions ? <Stack ref={actionsRef} direction="row" spacing={1} justifyContent="center" flexWrap="wrap" useFlexGap>{actions}</Stack> : null}
    </>
  );

  return (
    <Box
      data-testid="assistant-startup"
      data-state={error ? error.tone || 'error' : leaving ? 'leaving' : 'starting'}
      role="region"
      aria-label="Запуск HUB Assistant"
      aria-busy={!error && !packageProgress}
      onTransitionEnd={(event) => {
        if (leaving && event.target === event.currentTarget && event.propertyName === 'opacity') onLeft?.();
      }}
      sx={{
        position: 'absolute',
        inset: 0,
        zIndex: 1,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'auto',
        bgcolor: ui.pageBg,
        color: ui.textPrimary,
        opacity: leaving ? 0 : 1,
        pointerEvents: leaving ? 'none' : 'auto',
        transition: reducedMotion ? 'none' : `opacity ${STARTUP_FADE_MS}ms ease-out`,
      }}
    >
      <Stack aria-hidden="true" direction="row" spacing={1} alignItems="center" sx={{ display: packageChoice ? 'none' : 'flex', px: 1.5, py: 1, flexShrink: 0 }}>
        <Skeleton animation={false} variant="circular" width={22} height={22} sx={{ bgcolor: ui.panelInset }} />
        <Skeleton animation={false} variant="circular" width={22} height={22} sx={{ bgcolor: ui.panelInset }} />
        <Skeleton animation={false} variant="rounded" width={140} height={22} sx={{ bgcolor: ui.panelInset, borderRadius: '8px' }} />
      </Stack>
      <Box sx={{ flex: '1 0 auto', display: 'flex', justifyContent: 'center', px: { xs: 2, md: 3 }, pt: { xs: 2, md: 'clamp(12px, 10vh, 96px)' }, pb: 3 }}>
        <Stack spacing={packageChoice ? 1.5 : 2.5} sx={{ width: '100%', maxWidth: packageChoice ? 560 : 880, minWidth: 0 }}>
          <Stack direction={{ xs: 'row', md: 'column' }} spacing={1.5} alignItems="center" justifyContent="center">
            <HubAiMark animate={animate && !leaving} />
            <Typography component="h1" sx={{ fontSize: 'clamp(24px, 4vw, 32px)', fontWeight: 650, letterSpacing: '-0.02em', lineHeight: 1.2 }}>
              HUB Assistant
            </Typography>
          </Stack>

          {packageChoice ? notice : null}
          <Box
            sx={{
              borderRadius: '16px',
              border: '1px solid',
              borderColor: ui.border,
              bgcolor: ui.panelSolid,
              boxShadow: ui.shellShadow,
              px: 2,
              pt: 1.5,
              pb: 1,
              '&:focus-within': { outline: `2px solid ${alpha(theme.palette.primary.main, 0.6)}`, outlineOffset: 1 },
            }}
          >
            <Box component="label" htmlFor={draftId} sx={visuallyHidden}>Сообщение для HUB Assistant</Box>
            <Box
              component="textarea"
              id={draftId}
              ref={setDraftNode}
              rows={3}
              value={draft}
              readOnly={draftReadOnly}
              aria-describedby={hintId}
              placeholder="Напишите, чем помочь"
              onChange={(event) => onDraftChange(event.target.value)}
              onCompositionStart={() => onCompositionChange?.(true)}
              onCompositionEnd={() => onCompositionChange?.(false)}
              onKeyDown={(event) => {
                // Sending is the stock composer's job; Enter must never submit or lose the startup draft.
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) event.preventDefault();
              }}
              sx={{
                display: 'block',
                width: '100%',
                resize: 'none',
                border: 0,
                outline: 'none',
                bgcolor: 'transparent',
                color: 'inherit',
                font: 'inherit',
                fontSize: 15,
                lineHeight: 1.5,
                '&::placeholder': { color: ui.subtleText, opacity: 1 },
              }}
            />
            <Typography id={hintId} variant="caption" component="p" sx={{ m: 0, mt: 0.5, color: ui.mutedText }}>
              {draftHint}
            </Typography>
          </Box>

          <Box component="ul" aria-label="Состояние запуска" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexWrap: 'wrap', gap: { xs: 1, md: 2.5 }, justifyContent: 'center', '&:empty': { display: 'none' } }}>
            {steps.map((step) => (
              <Box component="li" key={step.id} data-step={step.id} data-state={step.state}
                sx={{ display: 'flex', minWidth: 0, overflowWrap: 'anywhere', alignItems: 'center', gap: 0.75, fontSize: 13, color: step.state === 'pending' ? ui.subtleText : ui.mutedText }}>
                <StepIcon state={step.state} animate={animate} />
                <span>{step.label}</span>
              </Box>
            ))}
          </Box>

          {packageProgress ? <PackageProgress progress={packageProgress} animate={animate} /> : null}

          {!packageChoice ? notice : null}

          {!error && !packageProgress ? <HistorySkeleton ui={ui} animate={animate} /> : null}
        </Stack>
      </Box>
      <Box role="status" aria-live="polite" sx={visuallyHidden}>{statusText}</Box>
    </Box>
  );
}

const visuallyHidden = {
  position: 'absolute',
  width: 1,
  height: 1,
  p: 0,
  m: -1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0,
};
