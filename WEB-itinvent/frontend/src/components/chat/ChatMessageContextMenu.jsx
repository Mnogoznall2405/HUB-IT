import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Box, Popover } from '@mui/material';
import { alpha } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import AddTaskRoundedIcon from '@mui/icons-material/AddTaskRounded';
import CheckCircleOutlineRoundedIcon from '@mui/icons-material/CheckCircleOutlineRounded';
import ContentCopyOutlinedIcon from '@mui/icons-material/ContentCopyOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import DoneAllRoundedIcon from '@mui/icons-material/DoneAllRounded';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import FlagOutlinedIcon from '@mui/icons-material/FlagOutlined';
import ForwardRoundedIcon from '@mui/icons-material/ForwardRounded';
import KeyboardArrowDownRoundedIcon from '@mui/icons-material/KeyboardArrowDownRounded';
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined';
import ReplyRoundedIcon from '@mui/icons-material/ReplyRounded';
import StopCircleOutlinedIcon from '@mui/icons-material/StopCircleOutlined';
import UndoRoundedIcon from '@mui/icons-material/UndoRounded';

import { chatAPI } from '../../api/client';
import { useConfirmDialog } from '../feedback/ConfirmDialogProvider';
import {
  canDeleteChatMessage,
  isChatGroupManagerRole,
  canEditChatMessage,
  formatMessageTime,
  getDateDividerLabel,
  getMessagePreview,
} from './chatHelpers';
import { resolveChatMessagePoll } from './chatStructuredContent';
import { CHAT_FONT_FAMILY } from './chatUiTokens';

import { ChatEmojiImage } from './ChatEmoji';
import {
  TELEGRAM_CONTEXT_QUICK_REACTIONS,
  TELEGRAM_MESSAGE_MENU_REACTIONS,
  TELEGRAM_MESSAGE_MENU_REACTIONS_EXPANDED,
} from './chatReactions';

export { TELEGRAM_MESSAGE_MENU_REACTIONS, TELEGRAM_MESSAGE_MENU_REACTIONS_EXPANDED };

const ALL_MESSAGE_MENU_REACTIONS = [...new Set([
  ...TELEGRAM_CONTEXT_QUICK_REACTIONS,
  ...TELEGRAM_MESSAGE_MENU_REACTIONS,
  ...TELEGRAM_MESSAGE_MENU_REACTIONS_EXPANDED,
])];

const READS_PREVIEW_LIMIT = 6;

// Д2-6 (раздел 29, п.4): компактные пункты меню как в Telegram — ~36px,
// шрифт 14, иконки 20px.
function MessageMenuAction({
  icon: Icon,
  label,
  onClick,
  disabled = false,
  tone = 'default',
  dangerColor,
  textColor,
  hoverBg,
  activeBg,
  compact,
}) {
  return (
    <Box
      component="button"
      type="button"
      role="menuitem"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1.25,
        width: '100%',
        minHeight: compact ? 44 : 36,
        px: 1.5,
        py: 0,
        border: 'none',
        bgcolor: 'transparent',
        color: tone === 'danger' ? dangerColor : textColor,
        fontFamily: CHAT_FONT_FAMILY,
        fontSize: '14px',
        fontWeight: 400,
        lineHeight: 1.25,
        letterSpacing: '-0.01em',
        textAlign: 'left',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.42 : 1,
        transition: 'background-color 120ms ease, opacity 100ms ease',
        '&:hover': disabled ? undefined : { bgcolor: hoverBg },
        '&:active': disabled ? undefined : { bgcolor: activeBg },
        '& .MuiSvgIcon-root': {
          fontSize: 20,
          color: tone === 'danger' ? dangerColor : 'inherit',
          opacity: tone === 'danger' ? 1 : 0.92,
          flexShrink: 0,
        },
      }}
    >
      <Icon />
      <span>{label}</span>
    </Box>
  );
}

export default function ChatMessageContextMenu({
  theme,
  ui,
  open,
  onClose,
  anchorEl,
  anchorPosition,
  usesPointerAnchor = false,
  message,
  activeConversation,
  messageMenuPinned = false,
  onToggleReactionFromMenu,
  onReplyFromMessageMenu,
  onCopyMessage,
  onTogglePinMessageFromMenu,
  onForwardMessageFromMenu,
  onCreateMessageTask,
  onSelectMessageFromMenu,
  onEditMessageFromMenu,
  onDeleteMessageFromMenu,
  onReportMessageFromMenu,
  onOpenReadsFromMessageMenu,
  onStopPollFromMessageMenu,
  onCancelPollVoteFromMessageMenu,
}) {
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const { confirm: confirmDialog } = useConfirmDialog();
  const [reactionsExpanded, setReactionsExpanded] = useState(false);
  const [readersPreviewOpen, setReadersPreviewOpen] = useState(false);
  const [readersState, setReadersState] = useState({ status: 'idle', items: [] });
  const readersMessageIdRef = useRef('');
  const reactionGridId = useId();
  const popoverActionsRef = useRef(null);

  const isDarkTheme = theme.palette.mode === 'dark';
  const popupSurface = ui.drawerBg || ui.panelBg || (isDarkTheme ? '#17212b' : '#ffffff');
  const popupTextColor = ui.textStrong || (isDarkTheme ? '#f5f7fa' : '#17212b');
  const popupMetaColor = ui.textSecondary || (isDarkTheme ? 'rgba(255,255,255,0.6)' : '#707579');
  const popupHoverBg = ui.drawerHover || ui.surfaceHover || (isDarkTheme ? alpha('#ffffff', 0.07) : alpha('#17212b', 0.06));
  const popupActiveBg = ui.sidebarRowPressed || (isDarkTheme ? alpha('#ffffff', 0.1) : alpha('#17212b', 0.1));
  const popupDangerColor = ui.dangerText || (isDarkTheme ? '#ff7b7b' : '#d94d4d');
  const popupDividerColor = ui.borderSoft || (isDarkTheme ? 'rgba(255,255,255,0.08)' : 'rgba(175,186,197,0.42)');
  const popupShadow = ui.shadowStrong || (isDarkTheme ? '0 16px 48px rgba(0, 0, 0, 0.44)' : '0 16px 40px rgba(15, 23, 42, 0.18)');

  const activeConversationKind = String(activeConversation?.kind || '').trim();
  const canCopyMessage = Boolean(String(getMessagePreview(message) || '').trim());
  const viewerMemberRole = String(activeConversation?.viewer_member_role || '').trim();
  // В группе закреплять могут только владелец и модераторы (сервер отвечает 403 остальным).
  const canTogglePinMessage = Boolean(message?.id)
    && (activeConversationKind !== 'group' || !viewerMemberRole || isChatGroupManagerRole(viewerMemberRole));
  const canForwardMessage = Boolean(message?.id);
  const canSelectMessage = Boolean(message?.id);
  const canEditMessage = canEditChatMessage(message);
  const canDeleteMessage = canDeleteChatMessage(message, { conversationKind: activeConversationKind, viewerMemberRole });
  // Д2-6: «Прочитали: N» остаётся внизу меню только для своих сообщений в группах.
  const readByCount = Math.max(0, Number(message?.read_by_count || 0));
  const canShowReadReceipts = activeConversationKind === 'group'
    && Boolean(message?.is_own)
    && readByCount > 0;
  // Пожаловаться можно на чужое живое сообщение; в личных чатах диалог объяснит, что жалобы принимают группы.
  const canReportMessage = typeof onReportMessageFromMenu === 'function'
    && Boolean(message?.id) && !message?.is_own && !message?.is_deleted
    && String(message?.kind || '').trim() !== 'system';
  const canToggleReactions = typeof onToggleReactionFromMenu === 'function';
  // R50: действия опроса — только здесь, не в карточке. Остановить может автор своего незакрытого опроса;
  // снять голос — тот, кто проголосовал, пока опрос не закрыт.
  const pollPayload = String(message?.kind || '').trim() === 'poll' ? resolveChatMessagePoll(message) : null;
  const pollOpen = Boolean(pollPayload) && !pollPayload.closed;
  const myPollOption = pollPayload?.my_option_index ?? null;
  const canStopPoll = pollOpen && Boolean(message?.is_own) && typeof onStopPollFromMessageMenu === 'function';
  const canCancelPollVote = pollOpen && myPollOption !== null && myPollOption >= 0
    && typeof onCancelPollVoteFromMessageMenu === 'function';

  const quickReactions = isMobile ? TELEGRAM_CONTEXT_QUICK_REACTIONS.slice(0, 6) : TELEGRAM_CONTEXT_QUICK_REACTIONS;
  const menuWidth = isMobile ? 232 : 216;
  const sentDay = getDateDividerLabel(message?.created_at);
  const sentTime = sentDay ? formatMessageTime(message.created_at) : '';
  const reactionButtonSx = {
    display: 'grid',
    placeItems: 'center',
    minWidth: 0,
    minHeight: isMobile ? 40 : 36,
    p: 0,
    border: 0,
    borderRadius: 1.25,
    bgcolor: 'transparent',
    color: popupTextColor,
    fontSize: 28,
    lineHeight: 1,
    cursor: 'pointer',
    '&:hover': { bgcolor: popupHoverBg },
    '&:active': { bgcolor: popupActiveBg },
    '&:focus-visible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: -2 },
  };

  const handleClose = () => {
    setReactionsExpanded(false);
    setReadersPreviewOpen(false);
    setReadersState({ status: 'idle', items: [] });
    onClose?.();
  };

  useEffect(() => {
    setReactionsExpanded(false);
    setReadersPreviewOpen(false);
    setReadersState({ status: 'idle', items: [] });
  }, [open, message?.id]);

  const loadReadersPreview = useCallback(async () => {
    const messageId = String(message?.id || '').trim();
    if (!messageId || typeof chatAPI.getMessageReads !== 'function') return;
    readersMessageIdRef.current = messageId;
    setReadersState((current) => (
      current.status === 'loading' || current.status === 'ready'
        ? current
        : { status: 'loading', items: [] }
    ));
    try {
      const data = await chatAPI.getMessageReads(messageId);
      if (readersMessageIdRef.current !== messageId) return;
      setReadersState({ status: 'ready', items: Array.isArray(data?.items) ? data.items : [] });
    } catch {
      if (readersMessageIdRef.current !== messageId) return;
      setReadersState({ status: 'error', items: [] });
    }
  }, [message?.id]);

  const handleReadsPreviewEnter = useCallback(() => {
    setReadersPreviewOpen(true);
    void loadReadersPreview();
  }, [loadReadersPreview]);

  const handleReaction = (emoji) => {
    onToggleReactionFromMenu?.(message, emoji);
    handleClose();
  };
  const renderReaction = (emoji) => (
    <Box
      key={emoji}
      component="button"
      type="button"
      aria-label={`Реакция ${emoji}`}
      onClick={() => handleReaction(emoji)}
      sx={reactionButtonSx}
    >
      <ChatEmojiImage emoji={emoji} size={28} style={{ margin: 0 }} />
    </Box>
  );
  const extraReactions = ALL_MESSAGE_MENU_REACTIONS.filter((emoji) => !quickReactions.includes(emoji));

  // role="menu" promises arrow-key navigation between menuitems — implement
  // roving focus over the action buttons (Escape is handled by Popover).
  const menuRef = useRef(null);
  const handleMenuKeyDown = (event) => {
    const { key } = event;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    const items = Array.from(
      menuRef.current?.querySelectorAll?.('[role="menuitem"]:not(:disabled)') || [],
    );
    if (items.length === 0) return;
    event.preventDefault();
    const currentIndex = items.indexOf(document.activeElement);
    let nextIndex = 0;
    if (key === 'Home') nextIndex = 0;
    else if (key === 'End') nextIndex = items.length - 1;
    else if (key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
    else nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
    items[nextIndex]?.focus?.();
  };

  return (
    <Popover
      action={popoverActionsRef}
      data-testid="chat-message-context-menu"
      open={open}
      onClose={handleClose}
      anchorReference={usesPointerAnchor ? 'anchorPosition' : 'anchorEl'}
      anchorEl={usesPointerAnchor ? undefined : anchorEl}
      anchorPosition={usesPointerAnchor ? anchorPosition : undefined}
      anchorOrigin={usesPointerAnchor ? undefined : { vertical: 'bottom', horizontal: 'center' }}
      transformOrigin={usesPointerAnchor ? { vertical: 'top', horizontal: 'left' } : { vertical: 'top', horizontal: 'center' }}
      disableScrollLock
      marginThreshold={12}
      slotProps={{
        paper: {
          elevation: 0,
          sx: {
            mt: usesPointerAnchor ? 0 : 0.75,
            bgcolor: 'transparent',
            boxShadow: 'none',
            overflowX: 'hidden',
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            scrollbarWidth: 'none',
            backgroundImage: 'none',
            maxWidth: 'none',
            maxHeight: 'calc(100dvh - 32px)',
          },
        },
      }}
    >
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 0.75,
          width: canToggleReactions ? 304 : menuWidth,
          maxWidth: 'calc(100vw - 24px)',
        }}
      >
        {canToggleReactions ? (
          <Box
            data-testid="chat-message-context-reactions"
            sx={{
              width: '100%',
              p: 0.5,
              borderRadius: reactionsExpanded ? '16px' : '24px',
              bgcolor: popupSurface,
              boxShadow: popupShadow,
            }}
          >
            <Box
              role="group"
              aria-label="Быстрые реакции"
              sx={{ display: 'grid', gridTemplateColumns: `repeat(${quickReactions.length + 1}, minmax(0, 1fr))` }}
            >
              {quickReactions.map(renderReaction)}
              <Box
                component="button"
                type="button"
                aria-label={reactionsExpanded ? 'Свернуть реакции' : 'Ещё реакции'}
                aria-expanded={reactionsExpanded}
                aria-controls={reactionGridId}
                onClick={() => {
                  setReactionsExpanded((current) => !current);
                  window.requestAnimationFrame(() => popoverActionsRef.current?.updatePosition?.());
                }}
                sx={{ ...reactionButtonSx, borderRadius: 999 }}
              >
                <KeyboardArrowDownRoundedIcon
                  sx={{
                    fontSize: 20,
                    borderRadius: '50%',
                    bgcolor: popupActiveBg,
                    transform: reactionsExpanded ? 'rotate(180deg)' : 'none',
                  }}
                />
              </Box>
            </Box>
            <Box
              id={reactionGridId}
              role="group"
              aria-label="Все остальные реакции"
              hidden={!reactionsExpanded}
              sx={{
                '&:not([hidden])': { display: 'grid' },
                gridTemplateColumns: 'repeat(auto-fill, minmax(36px, 1fr))',
                maxHeight: 'min(216px, 32dvh)',
                overflowY: 'auto',
                overscrollBehavior: 'contain',
                mt: 0.5,
                pt: 0.5,
                borderTop: `1px solid ${popupDividerColor}`,
              }}
            >
              {reactionsExpanded ? extraReactions.map(renderReaction) : null}
            </Box>
          </Box>
        ) : null}

        <Box
          role="menu"
          ref={menuRef}
          onKeyDown={handleMenuKeyDown}
          sx={{
            width: menuWidth,
            maxWidth: '100%',
            borderRadius: '8px',
            bgcolor: popupSurface,
            boxShadow: popupShadow,
            overflow: 'hidden',
            py: 0.5,
          }}
        >
          <MessageMenuAction
            icon={ReplyRoundedIcon}
            label="Ответить"
            onClick={() => { onReplyFromMessageMenu?.(message); handleClose(); }}
            disabled={!message}
            textColor={popupTextColor}
            hoverBg={popupHoverBg}
            activeBg={popupActiveBg}
            compact={isMobile}
          />
          {canCancelPollVote ? (
            <MessageMenuAction
              icon={UndoRoundedIcon}
              label="Отменить голос"
              onClick={() => { onCancelPollVoteFromMessageMenu?.(message, myPollOption); handleClose(); }}
              textColor={popupTextColor}
              hoverBg={popupHoverBg}
              activeBg={popupActiveBg}
              compact={isMobile}
            />
          ) : null}
          {canStopPoll ? (
            <MessageMenuAction
              icon={StopCircleOutlinedIcon}
              label="Остановить опрос"
              onClick={() => {
                const targetMessage = message;
                handleClose();
                void confirmDialog({
                  title: 'Остановить опрос?',
                  message: 'После этого голосовать будет нельзя.',
                  confirmLabel: 'Остановить',
                  destructive: true,
                }).then((confirmed) => {
                  if (confirmed) onStopPollFromMessageMenu?.(targetMessage);
                });
              }}
              textColor={popupTextColor}
              hoverBg={popupHoverBg}
              activeBg={popupActiveBg}
              compact={isMobile}
            />
          ) : null}
          {canEditMessage ? (
            <MessageMenuAction
              icon={EditOutlinedIcon}
              label="Изменить"
              onClick={() => { onEditMessageFromMenu?.(message); handleClose(); }}
              textColor={popupTextColor}
              hoverBg={popupHoverBg}
              activeBg={popupActiveBg}
              compact={isMobile}
            />
          ) : null}
          {canTogglePinMessage ? (
            <MessageMenuAction
              icon={PushPinOutlinedIcon}
              label={messageMenuPinned ? 'Открепить' : 'Закрепить'}
              onClick={() => { onTogglePinMessageFromMenu?.(message); handleClose(); }}
              disabled={!message}
              textColor={popupTextColor}
              hoverBg={popupHoverBg}
              activeBg={popupActiveBg}
              compact={isMobile}
            />
          ) : null}
          <MessageMenuAction
            icon={ContentCopyOutlinedIcon}
            label="Копировать текст"
            onClick={() => { onCopyMessage?.(message); handleClose(); }}
            disabled={!message || !canCopyMessage}
            textColor={popupTextColor}
            hoverBg={popupHoverBg}
            activeBg={popupActiveBg}
            compact={isMobile}
          />
          <MessageMenuAction
            icon={ForwardRoundedIcon}
            label="Переслать"
            onClick={() => { onForwardMessageFromMenu?.(message); handleClose(); }}
            disabled={!message || !canForwardMessage}
            textColor={popupTextColor}
            hoverBg={popupHoverBg}
            activeBg={popupActiveBg}
            compact={isMobile}
          />
          {canReportMessage ? (
            <MessageMenuAction
              icon={FlagOutlinedIcon}
              label="Пожаловаться"
              onClick={() => { onReportMessageFromMenu?.(message); handleClose(); }}
              textColor={popupTextColor}
              hoverBg={popupHoverBg}
              activeBg={popupActiveBg}
              compact={isMobile}
            />
          ) : null}
          {canDeleteMessage ? (
            <MessageMenuAction
              icon={DeleteOutlineIcon}
              label="Удалить сообщение"
              onClick={() => { onDeleteMessageFromMenu?.(message); handleClose(); }}
              tone="danger"
              dangerColor={popupDangerColor}
              textColor={popupTextColor}
              hoverBg={popupHoverBg}
              activeBg={popupActiveBg}
              compact={isMobile}
            />
          ) : null}
                    {onCreateMessageTask && message?.id && !message.is_deleted && !message.isOptimistic && ['direct', 'group', 'task'].includes(activeConversationKind) && ['text', 'file'].includes(message.kind) ? (
            <MessageMenuAction
              icon={AddTaskRoundedIcon}
              label="Создать задачу"
              onClick={() => { onCreateMessageTask(message); handleClose(); }}
              textColor={popupTextColor}
              hoverBg={popupHoverBg}
              activeBg={popupActiveBg}
              compact={isMobile}
            />
          ) : null}
<MessageMenuAction
            icon={CheckCircleOutlineRoundedIcon}
            label="Выделить"
            onClick={() => { onSelectMessageFromMenu?.(message); handleClose(); }}
            disabled={!message || !canSelectMessage}
            textColor={popupTextColor}
            hoverBg={popupHoverBg}
            activeBg={popupActiveBg}
            compact={isMobile}
          />

          {canShowReadReceipts ? (
            <Box
              sx={{ position: 'relative' }}
              onMouseEnter={handleReadsPreviewEnter}
              onMouseLeave={() => setReadersPreviewOpen(false)}
            >
              <Box sx={{ mx: 0.75, my: 0.35, borderTop: `1px solid ${popupDividerColor}` }} />
              <Box
                component="button"
                type="button"
                role="menuitem"
                aria-label={`Прочитали: ${readByCount}`}
                aria-expanded={readersPreviewOpen}
                data-testid="chat-message-menu-reads"
                onClick={() => { onOpenReadsFromMessageMenu?.(message); handleClose(); }}
                onFocus={handleReadsPreviewEnter}
                onBlur={() => setReadersPreviewOpen(false)}
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1.25,
                  width: '100%',
                  minHeight: isMobile ? 36 : 32,
                  px: 1.5,
                  py: 0,
                  border: 'none',
                  bgcolor: 'transparent',
                  color: popupMetaColor,
                  fontFamily: CHAT_FONT_FAMILY,
                  fontSize: '13px',
                  fontWeight: 400,
                  lineHeight: 1.25,
                  textAlign: 'left',
                  cursor: 'pointer',
                  transition: 'background-color 120ms ease',
                  '&:hover': { bgcolor: popupHoverBg },
                }}
              >
                <DoneAllRoundedIcon
                  sx={{ fontSize: 18, color: ui.statusReadText || popupMetaColor, flexShrink: 0 }}
                />
                <span style={{ flex: 1, minWidth: 0 }}>Прочитали: {readByCount}</span>
              </Box>
              {readersPreviewOpen ? (
                <Box
                  data-testid="chat-message-menu-reads-preview"
                  role="list"
                  aria-label="Список прочитавших"
                  sx={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    bottom: 'calc(100% - 4px)',
                    zIndex: 2,
                    maxHeight: 196,
                    overflowY: 'auto',
                    overscrollBehavior: 'contain',
                    borderRadius: '10px',
                    bgcolor: alpha(popupSurface, 0.98),
                    backdropFilter: 'blur(18px) saturate(1.12)',
                    boxShadow: popupShadow,
                    py: 0.5,
                  }}
                >
                  {readersState.status === 'error' ? (
                    <Box sx={{ px: 1.5, py: 0.75, fontSize: '13px', color: popupMetaColor }}>
                      Не удалось загрузить список
                    </Box>
                  ) : readersState.status !== 'ready' ? (
                    <Box sx={{ px: 1.5, py: 0.75, fontSize: '13px', color: popupMetaColor }}>
                      Загрузка…
                    </Box>
                  ) : readersState.items.length === 0 ? (
                    <Box sx={{ px: 1.5, py: 0.75, fontSize: '13px', color: popupMetaColor }}>
                      Пока никто не прочитал
                    </Box>
                  ) : (
                    <>
                      {readersState.items.slice(0, READS_PREVIEW_LIMIT).map((item) => {
                        const reader = item?.user || {};
                        const readerName = String(reader.full_name || reader.username || 'Участник').trim();
                        const readAt = formatMessageTime(item?.read_at);
                        const readerKey = String(reader.id || reader.username || readerName);
                        return (
                          <Box
                            key={`${readerKey}-${String(item?.read_at || '')}`}
                            sx={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 1,
                              px: 1.5,
                              minHeight: 30,
                              fontSize: '13px',
                              color: popupTextColor,
                            }}
                          >
                            <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {readerName}
                            </Box>
                            {readAt ? (
                              <Box component="span" sx={{ flexShrink: 0, fontSize: '12px', color: popupMetaColor, fontVariantNumeric: 'tabular-nums' }}>
                                {readAt}
                              </Box>
                            ) : null}
                          </Box>
                        );
                      })}
                      {readersState.items.length > READS_PREVIEW_LIMIT ? (
                        <Box sx={{ px: 1.5, py: 0.75, fontSize: '12px', color: popupMetaColor }}>
                          …и ещё {readersState.items.length - READS_PREVIEW_LIMIT}
                        </Box>
                      ) : null}
                    </>
                  )}
                </Box>
              ) : null}
            </Box>
          ) : sentTime ? (
            <Box
              component="time"
              dateTime={message.created_at}
              sx={{
                display: 'block',
                mt: 0.5,
                px: 1.5,
                py: 0.75,
                borderTop: `1px solid ${popupDividerColor}`,
                color: popupMetaColor,
                fontSize: 12,
              }}
            >
              {sentDay} в {sentTime}
            </Box>
          ) : null}
        </Box>
      </Box>
    </Popover>
  );
}
