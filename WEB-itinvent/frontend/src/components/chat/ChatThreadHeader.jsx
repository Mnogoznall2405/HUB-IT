import { memo, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TypingLine } from '../brand/FlowMotion';
import {
  Box,
  IconButton,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import ArrowBackRoundedIcon from '@mui/icons-material/ArrowBackRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import DeleteRoundedIcon from '@mui/icons-material/DeleteRounded';
import ForwardRoundedIcon from '@mui/icons-material/ForwardRounded';
import OpenInFull from '@mui/icons-material/OpenInFull';
import MoreVertRoundedIcon from '@mui/icons-material/MoreVertRounded';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';

import ConversationCallButtons from './calls/ConversationCallButtons';
import { ConversationAvatar } from './ChatCommon';
import { getConversationDisplayTitle } from './chatHelpers';
import { CHAT_DEFAULT_FONT_SIZES, CHAT_FONT_FAMILY } from './chatUiTokens';
import { TaskDiscussionInlineContext, TaskDiscussionToolbarContext } from './TaskDiscussionToolbarContext';

export const CHAT_CONNECTION_INDICATOR_DELAY_MS = 2_000;

const resolveChatConnectionLabel = (socketStatus, offline) => {
  const status = String(socketStatus || '').trim();
  if (status === 'unauthorized' || status === 'forbidden') return 'Сессия истекла';
  if (offline) return 'Нет сети';
  if (!status || status === 'connected') return '';
  return 'Соединение…';
};

function useChatConnectionLabel(socketStatus) {
  const [offline, setOffline] = useState(
    () => typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  const [label, setLabel] = useState('');
  // First moment the socket left 'connected' — switching between unhealthy
  // statuses must not restart the 2s countdown; 'connected' resets it at once.
  const unhealthySinceRef = useRef(0);

  useEffect(() => {
    const onOnline = () => setOffline(false);
    const onOffline = () => setOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    const next = resolveChatConnectionLabel(socketStatus, offline);
    if (!next) {
      unhealthySinceRef.current = 0;
      setLabel('');
      return undefined;
    }
    if (!unhealthySinceRef.current) unhealthySinceRef.current = Date.now();
    const elapsed = Date.now() - unhealthySinceRef.current;
    const delay = Math.max(0, CHAT_CONNECTION_INDICATOR_DELAY_MS - elapsed);
    const timerId = window.setTimeout(() => setLabel(next), delay);
    return () => window.clearTimeout(timerId);
  }, [socketStatus, offline]);

  return label;
}

export const AI_STAGE_LABELS = {
  analyzing_request: 'Определяю задачу',
  reading_files: 'Проверяю вложенные файлы',
  retrieving_kb: 'Ищу в базе знаний',
  checking_itinvent: 'Проверяю данные ITinvent',
  checking_ad: 'Проверяю данные сотрудников',
  checking_office: 'Проверяю почту и рабочие данные',
  result_ready: 'Ответ готов',
  searching_equipment: 'Ищу оборудование',
  opening_equipment_card: 'Открываю карточку HUB',
  generating_answer: 'Формирую ответ',
  generating_files: 'Подготавливаю файлы',
  converting_document: 'Преобразую документ',
};

function HeaderAction({ title, children, onClick, active = false, compactMobile = false, hidden = false, disabled = false, density }) {
  if (hidden) return null;
  const actionSize = compactMobile
    ? Math.max(density?.touchTarget || 44, density?.threadHeaderAction || 44)
    : (density?.threadHeaderAction || 34);
  return (
    <Tooltip title={title}>
      <span>
        <IconButton
          size="small"
          aria-label={title}
          onClick={onClick}
          disabled={disabled}
          sx={{
            width: actionSize,
            height: actionSize,
            borderRadius: 0,
            color: active ? 'var(--chat-action-active-text)' : 'inherit',
            bgcolor: 'transparent',
            transition: 'opacity 100ms ease, background-color 120ms ease, transform 120ms ease',
            ...(compactMobile ? {
              '&:active': {
                opacity: 0.62,
                transform: 'scale(0.96)',
              },
            } : {
              '&:hover': {
                bgcolor: active ? 'var(--chat-action-active-bg)' : 'var(--chat-action-hover-bg)',
              },
            }),
            '&.Mui-disabled': {
              opacity: 0.36,
              color: 'inherit',
            },
          }}
        >
          {children}
        </IconButton>
      </span>
    </Tooltip>
  );
}

// AI5: queued/running без обновления updated_at дольше этого порога —
// зависший запуск. Формат статуса теперь рендерит AiRunFeedStatus
// внутри ленты сообщений (ChatMessageList).
export const AI_RUN_STALE_AFTER_MS = 5 * 60 * 1000;

const ChatThreadHeader = memo(function ChatThreadHeader({
  theme,
  ui,
  isMobile,
  compactMobile,
  fullWidth = false,
  activeConversation,
  headerSubtitle,
  typingLine,
  socketStatus,
  contextPanelOpen,
  onBack,
  backLabel = 'Назад к чатам',
  onOpenDrawer,
  onOpenInfo,
  onOpenTask,
  onOpenSearch,
  onOpenMenu,
  selectionMode = false,
  selectedMessageCount = 0,
  canCopySelectedMessages = false,
  canDeleteSelectedMessages = false,
  onClearMessageSelection,
  onCopySelectedMessages,
  onForwardSelectedMessages,
  onDeleteSelectedMessages,
}) {
  const density = ui.density || {};
  const taskId = String(activeConversation?.task_id || '').trim();
  const isAi = activeConversation?.kind === 'ai';
  const headerTitle = isAi ? 'HUB Ассистент' : getConversationDisplayTitle(activeConversation);
  const taskToolbar = useContext(TaskDiscussionToolbarContext);
  const inline = useContext(TaskDiscussionInlineContext);
  const connectionLabel = useChatConnectionLabel(socketStatus);
  const notice = connectionLabel || (typingLine && !isAi ? <TypingLine text={typingLine} /> : typingLine);
  const resolvedSubtitle = notice || (inline && activeConversation?.member_count
    ? `Участники: ${activeConversation.member_count}` : headerSubtitle);
  const openHeaderPrimary = () => {
    if (taskId && typeof onOpenTask === 'function') {
      onOpenTask(taskId);
      return;
    }
    onOpenInfo?.();
  };
  const headerShellSx = {
    px: { xs: compactMobile ? 0.65 : 1.15, md: density.threadHeaderPx || 1.6 },
    pb: compactMobile ? 0.45 : (density.threadHeaderPb || 0.78),
    bgcolor: ui.threadTopbarBg,
    backdropFilter: 'blur(16px)',
    position: 'sticky',
    top: 0,
    zIndex: 5,
    boxShadow: theme.palette.mode === 'dark' ? 'none' : `0 1px 0 ${ui.borderSoft}, 0 6px 14px ${alpha('#000', 0.06)}`,
    borderBottom: theme.palette.mode === 'dark' ? `0.5px solid ${ui.borderSoft}` : 'none',
    ...(inline && { px: 1.25, py: 0.75, minHeight: 50, flexShrink: 0, display: 'flex', alignItems: 'center' }),
  };
  const headerContentSx = {
    maxWidth: compactMobile || fullWidth ? '100%' : `${Number(density.contentMaxWidth || ui.contentMaxWidth || 980) + 56}px`,
    mx: 'auto',
    width: '100%',
  };

  if (selectionMode && compactMobile) {
    const selectionIconButtonSx = {
      width: 38,
      height: 38,
      borderRadius: 0,
      color: theme.palette.text.primary,
      bgcolor: 'transparent',
      transition: 'opacity 120ms ease, transform 120ms ease',
      '&:active': {
        opacity: 0.62,
        transform: 'scale(0.96)',
      },
      '&:disabled': {
        opacity: 0.34,
      },
    };

    return (
      <Box
        className="chat-safe-top chat-no-select"
        data-testid="chat-selection-toolbar"
        sx={{
          ...headerShellSx,
          px: 0.65,
          pb: 0.3,
          bgcolor: alpha(ui.threadTopbarBg || theme.palette.background.paper, 0.98),
          backdropFilter: 'blur(18px) saturate(1.06)',
          borderBottom: `1px solid ${ui.borderSoft || alpha(theme.palette.divider, 0.14)}`,
          boxShadow: 'none',
        }}
      >
        <Stack
          direction="row"
          alignItems="center"
          justifyContent="space-between"
          sx={{
            ...headerContentSx,
            minHeight: 44,
          }}
        >
          <Stack direction="row" spacing={0.9} alignItems="center" sx={{ minWidth: 0 }}>
            <IconButton
              data-testid="chat-selection-clear"
              aria-label="Отменить выделение"
              onClick={onClearMessageSelection}
              sx={selectionIconButtonSx}
            >
              <CloseRoundedIcon sx={{ fontSize: 28 }} />
            </IconButton>
            <Typography
              data-testid="chat-selection-count-badge"
              sx={{
                color: theme.palette.text.primary,
                fontSize: 21,
                fontWeight: 700,
                lineHeight: 1,
                fontFamily: CHAT_FONT_FAMILY,
              }}
            >
              {selectedMessageCount}
            </Typography>
          </Stack>

          <Stack direction="row" spacing={0.65} alignItems="center">
            <IconButton
              data-testid="chat-selection-copy-action"
              aria-label="Копировать"
              disabled={!canCopySelectedMessages || selectedMessageCount <= 0 || typeof onCopySelectedMessages !== 'function'}
              onClick={onCopySelectedMessages}
              sx={selectionIconButtonSx}
            >
              <ContentCopyRoundedIcon sx={{ fontSize: 25 }} />
            </IconButton>
            <IconButton
              data-testid="chat-selection-header-forward-action"
              aria-label="Переслать"
              disabled={selectedMessageCount <= 0 || typeof onForwardSelectedMessages !== 'function'}
              onClick={onForwardSelectedMessages}
              sx={selectionIconButtonSx}
            >
              <ForwardRoundedIcon sx={{ fontSize: 27 }} />
            </IconButton>
            <IconButton
              data-testid="chat-selection-header-delete-action"
              aria-label="Удалить"
              disabled={!canDeleteSelectedMessages || selectedMessageCount <= 0 || typeof onDeleteSelectedMessages !== 'function'}
              onClick={onDeleteSelectedMessages}
              sx={{ ...selectionIconButtonSx, color: theme.palette.error.main }}
            >
              <DeleteRoundedIcon sx={{ fontSize: 25 }} />
            </IconButton>
          </Stack>
        </Stack>
      </Box>
    );
  }

  const headerIdentity = (
    <Box
      {...(isAi || inline ? {} : {
        component: 'button',
        type: 'button',
        onClick: openHeaderPrimary,
        'aria-label': taskId ? 'Открыть задачу' : 'Информация о чате',
      })}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: compactMobile ? '10px' : '12px',
        p: 0,
        border: 'none',
        bgcolor: 'transparent',
        color: theme.palette.text.primary,
        textAlign: 'left',
        cursor: isAi || inline ? 'default' : 'pointer',
        minWidth: 0,
        '&:active': compactMobile && !isAi ? {
          opacity: 0.72,
        } : undefined,
      }}
    >
      <ConversationAvatar
        conversation={activeConversation}
        online={Boolean(activeConversation?.kind === 'direct' && activeConversation?.direct_peer?.presence?.is_online)}
        size={inline ? 34 : compactMobile ? 40 : (density.threadHeaderAvatar || 42)}
      />
      <Box sx={{ minWidth: 0 }}>
        <Typography key={activeConversation?.id} className="hub-content-title" variant="subtitle2" sx={{ fontWeight: 700, lineHeight: 1.1, color: theme.palette.text.primary, fontSize: compactMobile ? CHAT_DEFAULT_FONT_SIZES.headerTitleMobile : (density.threadHeaderTitleFontSize || CHAT_DEFAULT_FONT_SIZES.desktopPrimary), letterSpacing: '-0.01em', fontFamily: CHAT_FONT_FAMILY }} noWrap>
          {headerTitle}
        </Typography>
        <Typography variant="caption" role={inline ? 'status' : undefined} noWrap sx={{
          color: ui.textSecondary, lineHeight: 1.12, fontFamily: CHAT_FONT_FAMILY,
          fontSize: compactMobile ? CHAT_DEFAULT_FONT_SIZES.headerSubtitleMobile : (density.threadHeaderSubtitleFontSize || '0.82rem'),
          ...(inline && { display: 'block', fontSize: 12, mt: 0.25 }),
        }}>
          {resolvedSubtitle}
        </Typography>
      </Box>
    </Box>
  );

  const chatActions = (
    <HeaderAction
      title="Действия чата"
      hidden={isAi}
      onClick={onOpenMenu}
      active={contextPanelOpen}
      compactMobile={compactMobile}
      density={density}
    >
      <MoreVertRoundedIcon fontSize="small" />
    </HeaderAction>
  );

  if (selectionMode && (isMobile || isAi)) {
    return (
      <Box className="chat-safe-top chat-no-select" data-testid="chat-selection-toolbar" sx={headerShellSx}>
        <Stack
          direction="row"
          spacing={compactMobile ? 0.85 : 1.05}
          alignItems="center"
          justifyContent="space-between"
          sx={headerContentSx}
        >
          <Stack direction="row" spacing={compactMobile ? 0.75 : 1} alignItems="center" sx={{ minWidth: 0 }}>
            {isMobile ? (
              <IconButton
                size="small"
                onClick={onBack}
                aria-label={backLabel}
                sx={{
                  ml: -0.2,
                  width: compactMobile ? 44 : 38,
                  height: compactMobile ? 44 : 38,
                  borderRadius: 0,
                  bgcolor: 'transparent',
                }}
              >
                <ArrowBackRoundedIcon />
              </IconButton>
            ) : null}
            <Box
              data-testid="chat-selection-count-badge"
              sx={{
                width: compactMobile ? 34 : 36,
                height: compactMobile ? 34 : 36,
                borderRadius: 999,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
                bgcolor: ui.accentText || theme.palette.primary.main,
                color: theme.palette.primary.contrastText,
                fontWeight: 850,
                fontSize: compactMobile ? 16 : 17,
                fontFamily: CHAT_FONT_FAMILY,
              }}
            >
              {selectedMessageCount}
            </Box>
            {headerIdentity}
          </Stack>

          {chatActions}
        </Stack>
      </Box>
    );
  }

  if (taskToolbar !== undefined) {
    if (!taskToolbar) return null;
    return (
      <>
        {createPortal(<>
          {!compactMobile && activeConversation?.member_count > 0 && <Typography variant="caption" noWrap sx={{ maxWidth: '20vw', color: ui.textSecondary, mr: 1 }}>Участники: {activeConversation.member_count}</Typography>}
          <HeaderAction title="Поиск по сообщениям" onClick={onOpenSearch} compactMobile={compactMobile} hidden={compactMobile} density={density}>
            <SearchRoundedIcon fontSize="small" />
          </HeaderAction>
          <HeaderAction title="Действия чата" onClick={onOpenMenu} compactMobile={compactMobile} density={density}>
            <MoreVertRoundedIcon fontSize="small" />
          </HeaderAction>
        </>, taskToolbar)}
        {notice && <Typography role="status" noWrap variant="caption" sx={{ px: 1.5, bgcolor: ui.threadTopbarBg, color: ui.textSecondary, flexShrink: 0 }}>{notice}</Typography>}
      </>
    );
  }

  return (
    <Box
      className="chat-safe-top chat-no-select"
      sx={headerShellSx}
    >
      <Stack
        direction="row"
        spacing={compactMobile ? 0.85 : 1.05}
        alignItems="center"
        justifyContent="space-between"
        sx={{
          ...headerContentSx,
        }}
      >
        <Stack direction="row" spacing={compactMobile ? 0.75 : 1} alignItems="center" sx={{ minWidth: 0 }}>
          {isMobile && !inline ? (
            <IconButton
              size="small"
              onClick={onBack}
              aria-label={backLabel}
              sx={{
                ml: -0.2,
                width: compactMobile ? 44 : 38,
                height: compactMobile ? 44 : 38,
                borderRadius: 0,
                bgcolor: 'transparent',
                '&:active': compactMobile ? {
                  opacity: 0.62,
                  transform: 'scale(0.96)',
                } : undefined,
              }}
            >
              <ArrowBackRoundedIcon />
            </IconButton>
          ) : null}

          {headerIdentity}
        </Stack>

        <Stack direction="row" spacing={0.1} alignItems="center" sx={inline ? { flexShrink: 0 } : undefined}>
          {!inline && <ConversationCallButtons
            conversation={activeConversation}
            ActionComponent={HeaderAction}
            compactMobile={compactMobile}
            density={density}
          />}
          {inline?.canWrite && (
            <HeaderAction title="Развернуть" disabled={!inline.onExpand} onClick={inline.onExpand} density={density}>
              <OpenInFull fontSize="small" />
            </HeaderAction>
          )}
          <HeaderAction title="Поиск по сообщениям" onClick={onOpenSearch} compactMobile={compactMobile} hidden={compactMobile && !isAi} density={density}>
            <SearchRoundedIcon fontSize="small" />
          </HeaderAction>
          {chatActions}
        </Stack>
      </Stack>
    </Box>
  );
});


export default ChatThreadHeader;
