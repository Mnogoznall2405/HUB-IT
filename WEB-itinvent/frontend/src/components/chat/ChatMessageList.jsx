import { lazy, memo, Suspense, useCallback, useEffect, useRef, useMemo, useState } from 'react';
import {
  Avatar,
  Box,
  Button,
  CircularProgress,
  Collapse,
  Skeleton,
  Stack,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import ErrorOutlineRoundedIcon from '@mui/icons-material/ErrorOutlineRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';

import { motion } from 'framer-motion';

import { MemoChatBubble } from './ChatBubble';
import { ChatEmojiImage } from './ChatEmoji';
import { AiConversationAvatar } from './ChatCommon';
const MarkdownRenderer = lazy(() => import('../hub/MarkdownRenderer'));
import ChatStickerMedia from './ChatStickerMedia';
import ChatTypingIndicator from './ChatTypingIndicator';
import { AI_RUN_STALE_AFTER_MS, AI_STAGE_LABELS } from './ChatThreadHeader';
import { CHAT_FONT_FAMILY } from './chatUiTokens';
import {
  buildTimelineItems,
} from './chatHelpers';
import { sliceTimelineForRenderWindow } from '../../lib/chat/chatThreadRenderWindow';
import useChatThreadRenderWindow from './useChatThreadRenderWindow';
import { chatStickersAPI } from '../../api/chatStickers';

const GROUP_WINDOW_MS = 10 * 60 * 1000;

export function shouldGroupMessages(previousMessage, nextMessage) {
  if (!previousMessage || !nextMessage) return false;
  // Д2-2: серия определяется автором и временем, а не типом контента;
  // служебные system-сообщения серию не продолжают.
  if (String(previousMessage?.kind || '') === 'system' || String(nextMessage?.kind || '') === 'system') return false;
  if (Boolean(previousMessage?.is_own) !== Boolean(nextMessage?.is_own)) return false;
  const previousSenderId = String(previousMessage?.sender?.id || previousMessage?.sender_id || '').trim();
  const nextSenderId = String(nextMessage?.sender?.id || nextMessage?.sender_id || '').trim();
  if ((previousSenderId || nextSenderId) && previousSenderId !== nextSenderId) return false;
  const previousDate = new Date(previousMessage?.created_at || '');
  const nextDate = new Date(nextMessage?.created_at || '');
  if (Number.isNaN(previousDate.getTime()) || Number.isNaN(nextDate.getTime())) return false;
  if (previousDate.toDateString() !== nextDate.toDateString()) return false;
  return (nextDate.getTime() - previousDate.getTime()) <= GROUP_WINDOW_MS;
}

function ChatSkeleton({ width = '100%', height = 16, radius = 999, sx = {} }) {
  return (
    <Skeleton
      variant="rounded"
      animation="wave"
      width={width}
      height={height}
      sx={{
        borderRadius: radius,
        bgcolor: 'var(--chat-skeleton-base, rgba(148,163,184,0.16))',
        '&::after': {
          background: 'linear-gradient(90deg, transparent, var(--chat-skeleton-wave, rgba(255,255,255,0.36)), transparent)',
        },
        ...sx,
      }}
    />
  );
}

function ThreadLoadingSkeleton({ compactMobile = false }) {
  const rows = compactMobile
    ? [
      { side: 'left', width: '64%', lines: [0.72, 0.42] },
      { side: 'right', width: '74%', lines: [0.88, 0.58] },
      { side: 'left', width: '48%', lines: [0.56] },
      { side: 'right', width: '68%', lines: [0.78, 0.36] },
    ]
    : [
      { side: 'left', width: '42%', lines: [0.7, 0.54] },
      { side: 'right', width: '48%', lines: [0.92, 0.62] },
      { side: 'left', width: '35%', lines: [0.58] },
      { side: 'right', width: '44%', lines: [0.78, 0.4] },
    ];

  return (
    <Stack spacing={1.2} sx={{ px: { xs: 1, md: 3 }, py: 3 }}>
      <Stack alignItems="center" sx={{ py: 0.5 }}>
        <ChatSkeleton width={94} height={24} radius={999} />
      </Stack>
      {rows.map((row, index) => (
        <Stack key={`${row.side}-${index}`} alignItems={row.side === 'right' ? 'flex-end' : 'flex-start'}>
          <Box
            sx={{
              width: row.width,
              maxWidth: compactMobile ? '82vw' : 440,
              px: 1.4,
              py: 1.15,
              borderRadius: row.side === 'right' ? '18px 18px 5px 18px' : '18px 18px 18px 5px',
              bgcolor: row.side === 'right' ? 'var(--chat-skeleton-own-bg, rgba(217,253,211,0.54))' : 'var(--chat-skeleton-other-bg, rgba(255,255,255,0.62))',
              boxShadow: 'var(--chat-skeleton-shadow, none)',
            }}
          >
            <Stack spacing={0.8}>
              {row.lines.map((lineWidth, lineIndex) => (
                <ChatSkeleton
                  key={lineIndex}
                  width={`${Math.round(lineWidth * 100)}%`}
                  height={lineIndex === 0 ? 15 : 13}
                  radius={8}
                />
              ))}
              <Stack alignItems="flex-end">
                <ChatSkeleton width={42} height={10} radius={999} />
              </Stack>
            </Stack>
          </Box>
        </Stack>
      ))}
    </Stack>
  );
}

function TimelineMarker({ label, tone, dataTestId, isDateMarker = false }) {
  return (
    <div
      data-testid={dataTestId}
      data-date-marker={isDateMarker ? true : undefined}
      data-date-label={isDateMarker ? label : undefined}
      className="flex justify-center py-1.5"
    >
      {/* Д2-3: backdrop-blur на чипе даты заставляет пересчитывать размытие
          фона на каждом кадре скролла — убран, полупрозрачный фон остаётся. */}
      <div
        className="rounded-full border px-2 py-0.5 text-[11px] font-semibold"
        style={{
          backgroundColor: tone.bg,
          color: tone.text,
          boxShadow: tone.shadow,
          borderColor: tone.border || 'transparent',
          minWidth: '70px',
          textAlign: 'center',
        }}
      >
        {label}
      </div>
    </div>
  );
}

// Д3: маркер непрочитанных — полоса на всю ширину ленты (не «пилюля»).
function UnreadSeparator({ label, theme }) {
  return (
    <Box
      data-testid="chat-unread-separator"
      role="separator"
      sx={{
        my: 0.7,
        mx: { xs: -0.7, md: -3.5 },
        py: 0.55,
        px: 1.5,
        textAlign: 'center',
        bgcolor: alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.13 : 0.08),
        borderTop: `1px solid ${alpha(theme.palette.primary.main, 0.16)}`,
        borderBottom: `1px solid ${alpha(theme.palette.primary.main, 0.16)}`,
      }}
    >
      <Typography
        component="span"
        sx={{
          fontSize: 12.5,
          fontWeight: 700,
          letterSpacing: '0.01em',
          color: theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.dark,
          fontFamily: CHAT_FONT_FAMILY,
        }}
      >
        {label}
      </Typography>
    </Box>
  );
}

const AI_RUN_FEED_STALE_TICK_MS = 15 * 1000;
const AI_PREVIEW_GRACE_MS = 5 * 1000;

const formatAiRunStageCount = (count) => {
  const safeCount = Math.max(1, Number(count || 0));
  if (safeCount % 10 === 1 && safeCount % 100 !== 11) return `${safeCount} шаг`;
  if ([2, 3, 4].includes(safeCount % 10) && ![12, 13, 14].includes(safeCount % 100)) return `${safeCount} шага`;
  return `${safeCount} шагов`;
};

const formatAiStepDuration = (value) => {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  return ms < 1000 ? `${Math.round(ms)} мс` : `${(ms / 1000).toFixed(1)} с`;
};

// Строки шагов блока «Думает»: инструменты (название, состояние, время) либо,
// если сервер шагов не прислал, — завершённые этапы.
function AiRunStepRows({ steps, stages, ui, theme }) {
  const successColor = ui.successText || theme.palette.success.main;
  const rowSx = { minHeight: 20 };
  const labelSx = { fontSize: 12, color: ui.textSecondary, fontFamily: CHAT_FONT_FAMILY, minWidth: 0 };
  if (steps.length) {
    return (
      <Stack spacing={0.35} data-testid="chat-ai-run-steps">
        {steps.map((step) => (
          <Stack
            key={step.id}
            component={motion.div}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22, ease: 'easeOut' }}
            direction="row"
            spacing={0.8}
            alignItems="center"
            sx={rowSx}
          >
            <Box sx={{ width: 14, height: 14, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              {step.state === 'running' ? (
                <CircularProgress size={11} thickness={5} sx={{ color: ui.accentText || theme.palette.primary.main }} />
              ) : step.state === 'error' ? (
                <ErrorOutlineRoundedIcon sx={{ fontSize: 13, color: theme.palette.error.main }} />
              ) : (
                <CheckRoundedIcon sx={{ fontSize: 13, color: successColor }} />
              )}
            </Box>
            <Typography noWrap sx={labelSx}>{step.label || 'Обработка запроса'}</Typography>
            {step.tool_id ? (
              <Typography
                noWrap
                sx={{ ...labelSx, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11, opacity: 0.7 }}
              >
                {step.tool_id}
              </Typography>
            ) : null}
            <Typography sx={{ ...labelSx, fontSize: 11, opacity: 0.7, ml: 'auto !important', flexShrink: 0 }}>
              {formatAiStepDuration(step.duration_ms)}
            </Typography>
          </Stack>
        ))}
      </Stack>
    );
  }
  return (
    <Stack spacing={0.35}>
      {stages.map((stage) => (
        <Stack key={stage} direction="row" spacing={0.8} alignItems="center" sx={rowSx}>
          <CheckRoundedIcon sx={{ fontSize: 13, color: successColor }} />
          <Typography sx={labelSx}>{AI_STAGE_LABELS[stage] || 'Обработка запроса'}</Typography>
        </Stack>
      ))}
    </Stack>
  );
}

// AI9: статус выполнения живёт внутри ленты под сообщениями — текущий этап с
// «печатающими» точками, набираемый partial_text, а после завершения —
// свёрнутая строка «Выполнено N шагов». Заменяет верхнюю плашку у шапки.
function AiRunFeedStatus({ aiStatus, messages = [], theme, ui, compactMobile, onRetry, onStop }) {
  const status = String(aiStatus?.status || '').trim();
  const [stepsOpen, setStepsOpen] = useState(false);
  // null — решает автомат: блок «Думает» раскрыт, пока ответ не начал печататься.
  const [thinkingOpen, setThinkingOpen] = useState(null);
  const [previewGraceOver, setPreviewGraceOver] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [actionBusy, setActionBusy] = useState(false);
  const runActive = status === 'queued' || status === 'running';
  // R36: «завис» считаем от серверного возраста (server_now − updated_at) +
  // прошедшее на клиенте время с момента получения — перекос часов клиента не
  // влияет. Без server_now — от последнего наблюдаемого изменения статуса.
  const progressAge = useMemo(() => {
    const updatedMs = Date.parse(String(aiStatus?.updated_at || ''));
    if (!Number.isFinite(updatedMs)) return null;
    const serverNowMs = Date.parse(String(aiStatus?.server_now || ''));
    return {
      receivedAt: Date.now(),
      ageMs: Number.isFinite(serverNowMs) ? Math.max(0, serverNowMs - updatedMs) : 0,
    };
  }, [aiStatus?.run_id, aiStatus?.updated_at]);
  useEffect(() => {
    if (!runActive) return undefined;
    const timerId = window.setInterval(() => setNowMs(Date.now()), AI_RUN_FEED_STALE_TICK_MS);
    return () => window.clearInterval(timerId);
  }, [runActive]);
  // Ручное раскрытие «Думает» относится к одному запуску.
  useEffect(() => { setThinkingOpen(null); setPreviewGraceOver(false); }, [aiStatus?.run_id]);
  useEffect(() => {
    if (status !== 'completed') return undefined;
    const timerId = window.setTimeout(() => setPreviewGraceOver(true), AI_PREVIEW_GRACE_MS);
    return () => window.clearTimeout(timerId);
  }, [status, aiStatus?.run_id]);
  if (!status) return null;

  const runAction = async (handler) => {
    if (typeof handler !== 'function' || actionBusy) return;
    setActionBusy(true);
    try {
      await handler();
    } finally {
      setActionBusy(false);
    }
  };

  const completedStages = (Array.isArray(aiStatus?.completed_stages) ? aiStatus.completed_stages : [])
    .filter((stage) => !runActive || stage !== aiStatus?.stage);
  const runStale = runActive
    && progressAge !== null
    && (progressAge.ageMs + (nowMs - progressAge.receivedAt)) > AI_RUN_STALE_AFTER_MS;
  const runSteps = Array.isArray(aiStatus?.steps) ? aiStatus.steps : [];
  const partialText = String(aiStatus?.partial_text || '').trim();
  const resultVisible = messages.some((message) => !message.is_deleted && !message.is_own && (
    (aiStatus?.result_message_id && message.id === aiStatus.result_message_id)
    || (aiStatus?.run_id && message.client_message_id === `ai-run:${aiStatus.run_id}`)
  ));
  // The old server preview is a complete generated answer. Hide that copy once
  // persisted; new servers correlate the result by ID rather than by body text.
  const previewPersisted = partialText && messages.some((message) => !message.is_own
    && !message.is_deleted && String(message.body || '').trim() === partialText
    && (!aiStatus?.updated_at || Date.parse(message.created_at || '') >= Date.parse(aiStatus.updated_at)));
  if (runActive && (resultVisible || previewPersisted)
    && ['generating_answer', 'result_ready'].includes(String(aiStatus?.stage || ''))) return null;
  const stageText = String(aiStatus?.status_text || '').trim()
    || AI_STAGE_LABELS[String(aiStatus?.stage || '').trim()]
    || (status === 'queued' ? 'Ставлю задачу в очередь' : 'Обрабатываю запрос');
  const accent = ui.accentText || theme.palette.primary.main;
  const hasThinkingBody = runSteps.length > 0 || completedStages.length > 0;
  const hasPartialPreview = Boolean(partialText) && !resultVisible && !previewPersisted;
  const showThinkingBody = hasThinkingBody && (thinkingOpen === null ? !hasPartialPreview : thinkingOpen);
  const partialBubble = (
    <Box
      data-testid="ai-partial-response"
      sx={{
        mt: 0.6,
        px: 1.3,
        py: 0.9,
        borderRadius: '14px',
        bgcolor: ui.bubbleOtherBg || alpha(accent, 0.08),
        color: ui.bubbleOtherText || 'text.primary',
        fontSize: compactMobile ? 13.5 : 14,
        lineHeight: 1.5,
        fontFamily: CHAT_FONT_FAMILY,
        wordBreak: 'break-word',
        overflowX: 'auto',
        '& .MuiBox-root': { color: ui.bubbleOtherText || 'text.primary', fontFamily: CHAT_FONT_FAMILY },
      }}
    >
      {/* Тот же рендер, что у итогового сообщения: без сырых **, ## и | во время набора. */}
      <Suspense fallback={<Box component="span" sx={{ whiteSpace: 'pre-wrap' }}>{partialText}</Box>}>
        <MarkdownRenderer value={partialText} variant="chat" linkColor={ui.bubbleOtherLinkText || accent} />
      </Suspense>
    </Box>
  );

  // Статус «completed» приходит чуть раньше итогового сообщения: пока его нет в ленте,
  // держим превью на месте, иначе лента проваливается и подпрыгивает (с отсечкой на случай потери).
  if (status === 'completed' && hasPartialPreview && !previewGraceOver) {
    return (
      <Box data-testid="chat-ai-run-status" sx={{ px: compactMobile ? 0.5 : 0, py: 0.8 }}>
        <Stack direction="row" spacing={1} alignItems="flex-start">
          <Box sx={{ width: compactMobile ? 28 : 30, flexShrink: 0 }} />
          <Box sx={{ minWidth: 0, flex: 1 }}>{partialBubble}</Box>
        </Stack>
      </Box>
    );
  }

  if (status === 'completed') {
    if (!completedStages.length && !runSteps.length) return null;
    return (
      <Box data-testid="chat-ai-run-completed" sx={{ px: compactMobile ? 0.5 : 0, py: 0.5 }}>
        <Button
          size="small"
          onClick={() => setStepsOpen((value) => !value)}
          aria-expanded={stepsOpen}
          sx={{
            minHeight: 28,
            px: 1.4,
            textTransform: 'none',
            fontSize: 12,
            fontWeight: 600,
            // Плашка, а не текст на обоях: как у разделителя даты.
            color: ui.servicePillText || ui.textSecondary,
            bgcolor: ui.servicePillBg || alpha(theme.palette.background.paper, 0.78),
            backdropFilter: 'blur(6px)',
            borderRadius: 999,
            fontFamily: CHAT_FONT_FAMILY,
            '&:hover': { bgcolor: ui.servicePillBg || alpha(theme.palette.background.paper, 0.9) },
          }}
        >
          {`Выполнено ${formatAiRunStageCount(runSteps.length || completedStages.length)}`}
        </Button>
        <Collapse in={stepsOpen} unmountOnExit>
          <Box
            sx={{
              mt: 0.5,
              px: 1.4,
              py: 0.9,
              borderRadius: '12px',
              bgcolor: ui.servicePillBg || alpha(theme.palette.background.paper, 0.78),
              backdropFilter: 'blur(6px)',
              display: 'inline-block',
              maxWidth: '100%',
            }}
          >
            <AiRunStepRows steps={runSteps} stages={completedStages} ui={ui} theme={theme} />
          </Box>
        </Collapse>
      </Box>
    );
  }

  if (status === 'cancelled') {
    return (
      <Typography
        data-testid="chat-ai-run-cancelled"
        sx={{ px: compactMobile ? 0.5 : 0, py: 0.6, fontSize: 12.5, color: ui.textSecondary, fontFamily: CHAT_FONT_FAMILY }}
      >
        Выполнение остановлено
      </Typography>
    );
  }

  if (status === 'failed' || runStale) {
    return (
      <Box
        role="status"
        aria-live="polite"
        data-testid="chat-ai-run-failed"
        sx={{
          px: compactMobile ? 1.2 : 1.4,
          py: 1,
          my: 0.5,
          borderRadius: 2,
          bgcolor: alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.14 : 0.08),
          border: `1px solid ${alpha(theme.palette.error.main, 0.2)}`,
        }}
      >
        <Typography sx={{ fontSize: 13.5, fontWeight: 700, color: theme.palette.error.main, fontFamily: CHAT_FONT_FAMILY }}>
          {runStale ? 'ИИ не отвечает' : 'AI не смог обработать запрос'}
        </Typography>
        <Typography sx={{ mt: 0.3, fontSize: 12.5, color: ui.textSecondary, fontFamily: CHAT_FONT_FAMILY }}>
          {runStale
            ? 'Ответ занимает больше времени, чем обычно — можно повторить запрос или остановить его.'
            : String(aiStatus?.error_text || aiStatus?.status_text || 'Попробуйте повторить запрос.').trim()}
        </Typography>
        <Stack direction="row" spacing={1} sx={{ mt: 0.6 }}>
          {typeof onRetry === 'function' ? (
            <Button
              size="small"
              disabled={actionBusy}
              onClick={() => { void runAction(onRetry); }}
              sx={{ minHeight: 32, textTransform: 'none', fontWeight: 700 }}
            >
              Повторить
            </Button>
          ) : null}
          {runStale && typeof onStop === 'function' ? (
            <Button
              size="small"
              disabled={actionBusy}
              onClick={() => { void runAction(onStop); }}
              sx={{ minHeight: 32, textTransform: 'none', fontWeight: 700, color: ui.textSecondary }}
            >
              Остановить
            </Button>
          ) : null}
        </Stack>
      </Box>
    );
  }

  // queued / running
  return (
    <Box
      role="status"
      aria-live="polite"
      data-testid="chat-ai-run-status"
      sx={{ px: compactMobile ? 0.5 : 0, py: 0.8, minHeight: 56 }}
    >
      <Stack direction="row" spacing={1} alignItems="flex-start">
        <AiConversationAvatar size={compactMobile ? 30 : 32} thinking />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Box
            component="button"
            type="button"
            data-testid="chat-ai-thinking-toggle"
            onClick={() => setThinkingOpen(!showThinkingBody)}
            aria-expanded={showThinkingBody}
            disabled={!hasThinkingBody}
            sx={{
              all: 'unset',
              boxSizing: 'border-box',
              display: 'flex',
              alignItems: 'center',
              gap: 0.9,
              minHeight: 28,
              maxWidth: '100%',
              cursor: hasThinkingBody ? 'pointer' : 'default',
              '&:focus-visible': { outline: `2px solid ${ui.focusRing || accent}`, borderRadius: 1 },
            }}
          >
            <Typography
              noWrap
              data-testid="chat-ai-thinking-title"
              sx={{
                fontSize: compactMobile ? 13 : 13.5,
                fontWeight: 600,
                fontFamily: CHAT_FONT_FAMILY,
                color: ui.textSecondary,
                // Мягкий «блик» по тексту, пока ассистент работает.
                backgroundImage: `linear-gradient(90deg, ${ui.textSecondary} 0%, ${ui.textSecondary} 38%, ${accent} 50%, ${ui.textSecondary} 62%, ${ui.textSecondary} 100%)`,
                backgroundSize: '250% 100%',
                WebkitBackgroundClip: 'text',
                backgroundClip: 'text',
                WebkitTextFillColor: 'transparent',
                '@keyframes hubAiShimmer': { from: { backgroundPosition: '125% 0' }, to: { backgroundPosition: '-125% 0' } },
                animation: 'hubAiShimmer 2.4s linear infinite',
                '@media (prefers-reduced-motion: reduce)': { animation: 'none', WebkitTextFillColor: 'currentColor' },
              }}
            >
              {stageText}
            </Typography>
            {hasThinkingBody ? (
              <ExpandMoreRoundedIcon
                sx={{
                  fontSize: 18,
                  color: ui.textSecondary,
                  transition: 'transform 160ms ease',
                  transform: showThinkingBody ? 'rotate(180deg)' : 'none',
                }}
              />
            ) : null}
          </Box>
          {hasThinkingBody ? (
            <Collapse in={showThinkingBody} timeout={160}>
              <Box
                sx={{
                  mt: 0.4,
                  ml: 0.4,
                  pl: 1.2,
                  borderLeft: `2px solid ${alpha(accent, 0.28)}`,
                }}
              >
                <AiRunStepRows steps={runSteps.slice(-8)} stages={completedStages.slice(-4)} ui={ui} theme={theme} />
              </Box>
            </Collapse>
          ) : null}
          {hasPartialPreview ? partialBubble : null}
        </Box>
      </Stack>
    </Box>
  );
}

function LoadOlderSentinel({
  loadingOlder,
  onLoadOlder,
  historyAutoLoadEnabled = false,
  threadScrollRef,
  ui,
  servicePillBg,
}) {
  const sentinelRef = useRef(null);
  const onLoadOlderRef = useRef(onLoadOlder);
  const loadingOlderRef = useRef(loadingOlder);
  onLoadOlderRef.current = onLoadOlder;
  loadingOlderRef.current = loadingOlder;

  useEffect(() => {
    const node = sentinelRef.current;
    if (!historyAutoLoadEnabled || !node || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting || loadingOlderRef.current) return;
        const scrollNode = threadScrollRef?.current;
        if (scrollNode && Number(scrollNode.scrollHeight) <= Number(scrollNode.clientHeight) + 2) return;
        onLoadOlderRef.current?.();
      },
      { threshold: 0.1 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [historyAutoLoadEnabled, threadScrollRef]);

  return (
    <Stack ref={sentinelRef} alignItems="center" sx={{ pb: 0.8, pt: 0.5 }}>
      {loadingOlder ? (
        <Box
          className="rounded-full border px-3 py-0.5 text-[11px] font-semibold"
          style={{
            backgroundColor: servicePillBg,
            color: ui.textSecondary,
            borderColor: ui.borderSoft,
          }}
        >
          Загрузка истории...
        </Box>
      ) : (
        <Button
          variant="text"
          size="small"
          onClick={onLoadOlder}
          sx={{
            color: ui.accentText,
            textTransform: 'none',
            borderRadius: 999,
            px: 1.5,
            py: 0.4,
            bgcolor: alpha(servicePillBg, 0.96),
            border: '1px solid',
            borderColor: ui.borderSoft,
            fontSize: '11px',
            fontWeight: 600,
            minHeight: 0,
          }}
        >
          Показать ранние сообщения
        </Button>
      )}
    </Stack>
  );
}

function ThreadLoadErrorBlock({ theme, ui, compactMobile, onRetry }) {
  return (
    <Stack
      alignItems="center"
      justifyContent="center"
      spacing={1.5}
      data-testid="chat-thread-load-error"
      sx={{ minHeight: '100%', textAlign: 'center', px: 2 }}
    >
      <Avatar
        sx={{
          width: 64,
          height: 64,
          bgcolor: alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.24 : 0.12),
          color: theme.palette.error.main,
        }}
      >
        <ErrorOutlineRoundedIcon />
      </Avatar>
      <Typography variant="h6" sx={{ fontWeight: 800 }}>
        Не удалось загрузить сообщения
      </Typography>
      <Typography variant="body2" sx={{ maxWidth: 420, color: ui.textSecondary }}>
        Проверьте соединение и повторите попытку.
      </Typography>
      <Button
        variant="outlined"
        size="small"
        data-testid="chat-thread-load-retry"
        onClick={() => void onRetry?.()}
        sx={{
          mt: 0.5,
          minHeight: compactMobile ? 44 : 36,
          textTransform: 'none',
          borderRadius: 999,
          px: 2.5,
          fontWeight: 700,
        }}
      >
        Повторить
      </Button>
    </Stack>
  );
}

const EMPTY_STATE_GREETING_EMOJIS = ['👋', '🐷', '🐱', '😺', '❤️', '😀'];

function EmptyConversationGreeting({ currentUserId, onSendSticker }) {
  const [sticker, setSticker] = useState(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!currentUserId) return undefined;
    chatStickersAPI.listPacks({ userId: currentUserId })
      .then((payload) => {
        if (cancelled) return;
        const packs = Array.isArray(payload?.items) ? payload.items : [];
        const realPacks = packs.filter((pack) => !String(pack?.short_name || '').startsWith('e2e_'));
        const candidatePacks = realPacks.length ? realPacks : packs;
        let greeting = null;
        for (const emoji of EMPTY_STATE_GREETING_EMOJIS) {
          const candidates = candidatePacks.flatMap((pack) => (
            (pack?.stickers || []).filter((item) => item?.emoji === emoji && item?.file_url)
          ));
          if (candidates.length) {
            const previousId = window.sessionStorage?.getItem?.('chat-empty-greeting-sticker-id') || '';
            const pool = candidates.length > 1
              ? candidates.filter((item) => String(item.id) !== previousId)
              : candidates;
            greeting = pool[Math.floor(Math.random() * pool.length)] || candidates[0];
            window.sessionStorage?.setItem?.('chat-empty-greeting-sticker-id', String(greeting?.id || ''));
            break;
          }
        }
        setSticker(greeting);
      })
      .catch(() => {
        if (!cancelled) setSticker(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currentUserId]);

  const handleSend = useCallback(async () => {
    if (!sticker || sending || typeof onSendSticker !== 'function') return;
    setSending(true);
    try {
      const sent = await onSendSticker(sticker);
      if (sent === false) setSending(false);
    } catch {
      setSending(false);
    }
  }, [onSendSticker, sending, sticker]);

  if (!sticker) {
    return <ChatEmojiImage emoji="🐷" size={88} />;
  }

  return (
    <Box
      component="button"
      type="button"
      aria-label="Отправить приветственный стикер"
      disabled={sending}
      onClick={handleSend}
      sx={{
        display: 'grid',
        placeItems: 'center',
        width: 100,
        height: 100,
        p: 0,
        border: 0,
        borderRadius: '14px',
        bgcolor: 'transparent',
        cursor: sending ? 'default' : 'pointer',
        opacity: sending ? 0.68 : 1,
        transition: 'transform 150ms ease, background-color 150ms ease, opacity 150ms ease',
        '&:hover': {
          bgcolor: (theme) => alpha(theme.palette.common.white, theme.palette.mode === 'dark' ? 0.055 : 0.5),
          transform: sending ? 'none' : 'scale(1.035)',
        },
        '&:active': { transform: sending ? 'none' : 'scale(0.97)' },
        '&:focus-visible': {
          outline: '2px solid var(--chat-sheet-accent)',
          outlineOffset: 2,
        },
      }}
    >
      <ChatStickerMedia
        src={sticker.file_url}
        mimeType={sticker.mime_type}
        posterSrc={sticker.preview_url}
        emoji={sticker.emoji}
        decorative
        autoPlay
        forceAutoPlay
        eager
        size={92}
      />
    </Box>
  );
}

const ChatMessageList = memo(function ChatMessageList({
  theme,
  ui,
  isMobile = false,
  compactMobile,
  mobileInteractionsEnabled = false,
  activeConversation,
  navigate,
  messages,
  messagesLoading,
  threadLoadError,
  onRetryThreadLoad,
  effectiveLastReadMessageId,
  unreadAnchorId,
  messagesHasMore,
  loadingOlder,
  onLoadOlder,
  historyAutoLoadEnabled = false,
  threadScrollRef,
  threadContentRef,
  bottomRef,
  prependScrollRestoreRef,
  onRenderWindowCommit,
  onApplyRenderWindowScroll,
  onOpenReads,
  onOpenAttachmentPreview,
  onReplyMessage,
  onOpenMessageMenu,
  onConfirmAction,
  onCancelAction,
  onEditAction,
  selectedMessageIds = [],
  onToggleMessageSelection,
  onStartMessageSelection,
  highlightedMessageId,
  getReadTargetRef,
  onToggleReaction,
  onPollVote,
  onScrollToMessage,
  onRetryFailedMessage,
  onDiscardFailedMessage,
  currentUserId,
  onSendSticker,
  currentUserProfile,
  aiTypingStatus,
  aiStatus,
  onRetryAiRun,
  onStopAiRun,
}) {
  const normalizedMessages = Array.isArray(messages) ? messages : [];
  const { direct_peer: directPeer, member_preview: memberPreview, members } = activeConversation ?? {};
  const reactionUsers = useMemo(() => {
    const users = new Map();
    for (const entry of [currentUserProfile, directPeer, ...(Array.isArray(memberPreview) ? memberPreview : []), ...(Array.isArray(members) ? members : [])]) {
      const user = entry?.user ?? entry;
      if (user?.id != null) users.set(String(user.id), user);
    }
    return users;
  }, [currentUserProfile, directPeer, memberPreview, members]);
  const timelineItems = useMemo(
    // R21: `unreadAnchorId` is the divider position frozen when the thread
    // opened — it must not move when messages get marked as read.
    () => buildTimelineItems(normalizedMessages, effectiveLastReadMessageId, unreadAnchorId),
    [effectiveLastReadMessageId, normalizedMessages, unreadAnchorId],
  );
  // Окно рендера: в DOM только срез ленты (≤ CHAT_RENDER_WINDOW_MAX сообщений),
  // загруженная история остаётся в state целиком.
  const renderWindow = useChatThreadRenderWindow({
    messages: normalizedMessages,
    conversationId: activeConversation?.id,
    threadScrollRef,
    prependScrollRestoreRef,
    onRenderWindowCommit,
    onApplyRenderWindowScroll,
    onLoadOlder,
  });
  const renderRange = renderWindow.range;
  const visibleTimelineItems = useMemo(() => (
    renderRange.start <= 0 && renderRange.end >= normalizedMessages.length
      ? timelineItems
      : sliceTimelineForRenderWindow(timelineItems, renderRange)
  ), [normalizedMessages.length, renderRange, timelineItems]);
  const hiddenOlderCount = renderWindow.hiddenOlderCount;
  const servicePillBg = ui.servicePillBg || alpha(ui.composerDockBg || ui.panelBg || theme.palette.background.paper, 0.78);
  const servicePillText = ui.servicePillText || ui.textSecondary;
  const selectedMessageIdSet = useMemo(
    () => new Set((Array.isArray(selectedMessageIds) ? selectedMessageIds : []).map((value) => String(value || '').trim()).filter(Boolean)),
    [selectedMessageIds],
  );
  const selectionMode = selectedMessageIdSet.size > 0;
  const selectionAnchorId = selectedMessageIds[selectedMessageIds.length - 1];
  const toggleSelection = useCallback((message, options) => {
    if (options?.range && activeConversation?.kind !== 'ai' && selectionAnchorId) {
      const anchor = normalizedMessages.findIndex((item) => item.id === selectionAnchorId);
      const target = normalizedMessages.findIndex((item) => item.id === message.id);
      if (anchor >= 0 && target >= 0) {
        onToggleMessageSelection?.(message, {
          rangeIds: normalizedMessages.slice(Math.min(anchor, target), Math.max(anchor, target) + 1)
            .filter((item) => !item.is_deleted && item.kind !== 'system')
            .map((item) => item.id),
        });
        return;
      }
    }
    onToggleMessageSelection?.(message);
  }, [activeConversation?.kind, normalizedMessages, onToggleMessageSelection, selectionAnchorId]);

  // AI9: «Повторить ответ» показываем только под последним ответом ассистента.
  const latestAiReplyId = useMemo(() => {
    if (String(activeConversation?.kind || '').trim() !== 'ai') return '';
    for (let index = normalizedMessages.length - 1; index >= 0; index -= 1) {
      const candidate = normalizedMessages[index];
      if (!candidate?.is_own && !candidate?.is_deleted && String(candidate?.body || '').trim()) {
        return String(candidate?.id || '').trim();
      }
    }
    return '';
  }, [activeConversation?.kind, normalizedMessages]);

  // Серии считаются только для смонтированного окна (соседи — из полного
  // списка, чтобы граница окна не разрывала серию).
  const groupedMetaById = useMemo(() => {
    const entries = new Map();
    const end = Math.min(normalizedMessages.length, renderRange.end);
    for (let index = Math.max(0, renderRange.start); index < end; index += 1) {
      const message = normalizedMessages[index];
      entries.set(message?.id, {
        groupedWithPrevious: shouldGroupMessages(normalizedMessages[index - 1], message),
        groupedWithNext: shouldGroupMessages(message, normalizedMessages[index + 1]),
      });
    }
    return entries;
  }, [normalizedMessages, renderRange]);

  return (
    <>
      {threadLoadError ? (
        <ThreadLoadErrorBlock
          theme={theme}
          ui={ui}
          compactMobile={compactMobile}
          onRetry={onRetryThreadLoad}
        />
      ) : messagesLoading ? (
        <ThreadLoadingSkeleton compactMobile={compactMobile} />
      ) : normalizedMessages.length === 0 ? (
        String(activeConversation?.kind || '').trim() === 'ai' ? (
          // AI9: пустой AI-диалог — приветствие ассистента; подсказки-кнопки
          // отдельно закреплены над полем ввода в ChatThread.
          <Stack
            alignItems="center"
            justifyContent="center"
            data-testid="chat-ai-empty-state"
            sx={{ minHeight: '100%', textAlign: 'center', px: 2 }}
          >
            <Stack
              alignItems="center"
              component={motion.div}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.45, ease: 'easeOut' }}
            >
              <AiConversationAvatar size={72} sx={{ mb: 2.2 }} />
              <Typography sx={{ fontSize: 24, fontWeight: 700, letterSpacing: '-0.02em', fontFamily: CHAT_FONT_FAMILY }}>
                Чем могу помочь?
              </Typography>
              <Typography variant="body2" sx={{ mt: 1, maxWidth: 460, color: ui.textSecondary, lineHeight: 1.55 }}>
                {String(activeConversation?.title || '').trim() && String(activeConversation?.title || '').trim() !== 'HUB Ассистент'
                  ? `${String(activeConversation.title).trim()} · `
                  : ''}
                Спросите про оборудование, документы или задачи — отвечу в рамках ваших доступов.
              </Typography>
            </Stack>
            {aiStatus ? (
              <Box sx={{ mt: 2, width: '100%', maxWidth: 460 }}>
                <AiRunFeedStatus
                  aiStatus={aiStatus}
                  messages={normalizedMessages}
                  theme={theme}
                  ui={ui}
                  compactMobile={compactMobile}
                  onRetry={onRetryAiRun}
                  onStop={onStopAiRun}
                />
              </Box>
            ) : null}
          </Stack>
        ) : (
        <Stack alignItems="center" justifyContent="center" sx={{ flex: 1, minHeight: '100%', textAlign: 'center', px: 2 }}>
          <Box
            data-testid="chat-empty-conversation-card"
            sx={{
              width: 'min(232px, calc(100% - 32px))',
              px: 1.8,
              py: 2,
              borderRadius: '18px',
              bgcolor: alpha(theme.palette.common.white, theme.palette.mode === 'dark' ? 0.055 : 0.86),
              boxShadow: theme.palette.mode === 'dark'
                ? '0 12px 28px rgba(0,0,0,0.18)'
                : '0 12px 28px rgba(15,23,42,0.08)',
            }}
          >
            <Typography sx={{ fontSize: 14.5, fontWeight: 700, lineHeight: 1.35, color: ui.textPrimary }}>
              Здесь пока ничего нет...
            </Typography>
            <Typography sx={{ mt: 0.45, fontSize: 13.5, lineHeight: 1.35, color: ui.textPrimary }}>
              Отправьте сообщение или нажмите на приветствие ниже.
            </Typography>
            <Box sx={{ mt: 1.1, height: 104, display: 'grid', placeItems: 'center' }}>
              <EmptyConversationGreeting currentUserId={currentUserId} onSendSticker={onSendSticker} />
            </Box>
          </Box>
        </Stack>
        )
      ) : (
        <Stack
          ref={threadContentRef}
          data-testid="chat-thread-content"
          data-hidden-older={hiddenOlderCount}
          data-hidden-newer={renderWindow.hiddenNewerCount}
          spacing={0}
          sx={{ overflowAnchor: 'none' }}
        >
          {messagesHasMore || hiddenOlderCount > 0 ? (
            <LoadOlderSentinel
              loadingOlder={hiddenOlderCount > 0 ? false : loadingOlder}
              onLoadOlder={renderWindow.loadOlderFromSentinel}
              historyAutoLoadEnabled={hiddenOlderCount > 0 || historyAutoLoadEnabled}
              threadScrollRef={threadScrollRef}
              ui={ui}
              servicePillBg={servicePillBg}
            />
          ) : null}

          {visibleTimelineItems.map((item) => {
            if (item.type === 'date') {
              return (
                <TimelineMarker
                  key={item.key}
                  label={item.label}
                  isDateMarker
                  tone={{
                    bg: servicePillBg,
                    text: servicePillText,
                    border: ui.borderSoft,
                    shadow: 'none',
                  }}
                />
              );
            }

            if (item.type === 'unread') {
              return (
                <UnreadSeparator
                  key={item.key}
                  label={item.label}
                  theme={theme}
                />
              );
            }

            const groupedMeta = groupedMetaById.get(item.message?.id) || {};
            const messageId = String(item.message?.id || '').trim();
            const selected = Boolean(messageId && selectedMessageIdSet.has(messageId));
            return (
              <div
                key={item.key}
                data-message-id={item.message?.id}
                data-message-render-key={item.message?.renderKey || item.message?.render_key || item.message?.id}
              >
                <MemoChatBubble
                  conversationKind={activeConversation.kind}
                  message={item.message}
                  navigate={navigate}
                  theme={theme}
                  ui={ui}
                  onOpenReads={onOpenReads}
                  onOpenAttachmentPreview={onOpenAttachmentPreview}
                  onReplyMessage={onReplyMessage}
                  onOpenMessageMenu={onOpenMessageMenu}
                  onConfirmAction={onConfirmAction}
                  onCancelAction={onCancelAction}
                  onEditAction={onEditAction}
                  selectionMode={selectionMode}
                  selected={selected}
                  onToggleMessageSelection={selectionMode && onToggleMessageSelection ? toggleSelection : onToggleMessageSelection}
                  onStartMessageSelection={onStartMessageSelection}
                  highlighted={highlightedMessageId === item.message?.id}
                  groupedWithPrevious={Boolean(groupedMeta.groupedWithPrevious)}
                  groupedWithNext={Boolean(groupedMeta.groupedWithNext)}
                  compactMobile={compactMobile}
                  mobileInteractionsEnabled={mobileInteractionsEnabled}
                  readTargetRef={getReadTargetRef?.(item.message?.id)}
                  onToggleReactionRaw={onToggleReaction}
                  onPollVote={onPollVote}
                  onScrollToMessage={onScrollToMessage}
                  onRetryFailedMessage={onRetryFailedMessage}
                  onDiscardFailedMessage={onDiscardFailedMessage}
                  onRetryAiAnswer={latestAiReplyId && latestAiReplyId === messageId ? onRetryAiRun : undefined}
                  currentUserId={currentUserId}
                  reactionUsers={item.message?.reactions?.length ? reactionUsers : undefined}
                />
              </div>
            );
          })}
          {String(activeConversation?.kind || '').trim() === 'ai' ? (
            <AiRunFeedStatus
              aiStatus={aiStatus}
              messages={normalizedMessages}
              theme={theme}
              ui={ui}
              compactMobile={compactMobile}
              onRetry={onRetryAiRun}
              onStop={onStopAiRun}
            />
          ) : null}
          {aiTypingStatus?.visible && (
            <ChatTypingIndicator
              botName={aiTypingStatus.botName}
              theme={theme}
              ui={ui}
              compactMobile={compactMobile}
            />
          )}
          <Box ref={bottomRef} />
        </Stack>
      )}
    </>
  );
});

export default ChatMessageList;
