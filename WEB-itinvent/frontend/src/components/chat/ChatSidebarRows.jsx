import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import { useChatSidebarSizing } from './ChatSidebarSizingContext';
import { memo, useEffect, useRef } from 'react';
import { Checkbox, CircularProgress, Menu, MenuItem, Skeleton, Tooltip } from '@mui/material';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import DoneAllRoundedIcon from '@mui/icons-material/DoneAllRounded';
import DoneRoundedIcon from '@mui/icons-material/DoneRounded';
import DeleteOutlineOutlinedIcon from '@mui/icons-material/DeleteOutlineOutlined';
import ArchiveOutlinedIcon from '@mui/icons-material/ArchiveOutlined';
import ExitToAppRoundedIcon from '@mui/icons-material/ExitToAppRounded';
import KeyboardArrowDownRoundedIcon from '@mui/icons-material/KeyboardArrowDownRounded';
import MoreHorizRoundedIcon from '@mui/icons-material/MoreHorizRounded';
import NotificationsOffOutlinedIcon from '@mui/icons-material/NotificationsOffOutlined';
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined';
import SmartToyOutlinedIcon from '@mui/icons-material/SmartToyOutlined';
import SupportAgentRoundedIcon from '@mui/icons-material/SupportAgentRounded';
import { motion } from 'framer-motion';

import { AiConversationAvatar, ConversationAvatar, PresenceAvatar } from './ChatCommon';
import { renderChatEmojiText } from './ChatEmoji';
import { HighlightMatch, PersonStatusJobLine } from './ChatDialogsPrimitives';
import { getConversationFolderIds } from './chatFolderUtils';
import {
  formatShortTime,
  formatSidebarConversationTime,
  getConversationDisplayTitle,
  getConversationStatusLine,
  normalizeChatText,
  getStatusMeta,
  getTaskConversationMetaLine,
  isCompletedTaskConversation,
  isTaskConversation,
} from './chatHelpers';
import { stripMarkdownForPreview } from '../../pages/tasks/taskRichText';

const joinClasses = (...values) => values.filter(Boolean).join(' ');
const FALLBACK_DENSITY = {
  touchTarget: 44,
  // Д2 (Telegram Web A): строка 72px, аватар 54px, поиск 42px, бейдж 22px.
  sidebarAvatar: 54,
  sidebarAvatarMobile: 54,
  sidebarActionButton: 36,
  sidebarActionButtonMobile: 44,
  sidebarHeaderIcon: 42,
  sidebarSearchHeight: 42,
  sidebarSearchFontSize: '16px',
  sidebarRowMinHeight: 72,
  sidebarRowPx: 9,
  sidebarRowPy: 9,
  sidebarRowMx: 8,
  sidebarRowMy: 1,
  sidebarRowRadius: 10,
  sidebarResultRowPx: 9,
  sidebarResultRowPy: 9,
  sidebarTitleFontSize: '16px',
  sidebarResultTitleFontSize: '16px',
  sidebarPreviewFontSize: '15px',
  sidebarSectionFontSize: '11px',
  sidebarUnreadBadge: 22,
};
const getDensity = (ui) => ui?.density || FALLBACK_DENSITY;
const getSidebarAvatarSize = (density, compactMobile = false) => (
  compactMobile ? (density.sidebarAvatarMobile || 54) : (density.sidebarAvatar || 54)
);
const getSidebarUnreadBadgeSize = (density) => Number(density.sidebarUnreadBadge) || 22;
const getSidebarRowStyle = (density, compactMobile = false) => {
  if (compactMobile) return {};
  return {
    width: `calc(100% - ${2 * density.sidebarRowMx}px)`,
    minHeight: density.sidebarRowMinHeight,
    padding: `${density.sidebarRowPy}px ${density.sidebarRowPx}px`,
    margin: `${density.sidebarRowMy}px ${density.sidebarRowMx}px`,
    borderRadius: density.sidebarRowRadius,
  };
};

function SidebarSkeletonRow({ ui, compactMobile = false, align = 'left' }) {
  const density = getDensity(ui);
  const avatarSize = getSidebarAvatarSize(density, compactMobile);
  return (
    <div
      className={joinClasses(
        'flex items-center gap-2.5',
        compactMobile ? 'border-b px-3 py-2.5' : 'mx-1.5 my-0.5 rounded-[12px] px-3 py-2.5',
      )}
      style={{ borderColor: 'var(--chat-sidebar-divider)', ...getSidebarRowStyle(density, compactMobile) }}
    >
      <Skeleton
        variant="circular"
        width={avatarSize}
        height={avatarSize}
        animation="wave"
        sx={{
          bgcolor: 'var(--chat-skeleton-base)',
          '&::after': { background: 'linear-gradient(90deg, transparent, var(--chat-skeleton-wave), transparent)' },
        }}
      />
      <div className="min-w-0 flex-1">
        <div className="flex justify-between gap-3">
          <Skeleton
            variant="rounded"
            width={align === 'left' ? '58%' : '46%'}
            height={15}
            animation="wave"
            sx={{ borderRadius: 999, bgcolor: 'var(--chat-skeleton-base)' }}
          />
          <Skeleton
            variant="rounded"
            width={38}
            height={11}
            animation="wave"
            sx={{ borderRadius: 999, bgcolor: 'var(--chat-skeleton-base)' }}
          />
        </div>
        <Skeleton
          variant="rounded"
          width={align === 'left' ? '78%' : '64%'}
          height={12}
          animation="wave"
          sx={{ mt: 1.1, borderRadius: 999, bgcolor: 'var(--chat-skeleton-base)' }}
        />
      </div>
    </div>
  );
}

function SidebarLoadingSkeleton({ ui, compactMobile = false }) {
  return (
    <div className={compactMobile ? 'pt-1' : 'pt-2'}>
      {[0, 1, 2, 3, 4, 5].map((index) => (
        <SidebarSkeletonRow key={index} ui={ui} compactMobile={compactMobile} align={index % 2 ? 'right' : 'left'} />
      ))}
    </div>
  );
}

function SearchSectionHeader({ children, ui, compactMobile = false }) {
  const density = getDensity(ui);
  return (
    <div className={joinClasses(
      'px-3 font-semibold uppercase tracking-[0.12em] text-[color:var(--chat-sidebar-section-label)]',
      compactMobile ? 'pb-1 pt-3 text-[10px]' : 'pb-1.5 pt-4 text-[11px]',
    )}
    style={compactMobile ? undefined : { fontSize: density.sidebarSectionFontSize }}
    >
      {children}
    </div>
  );
}

function TaskSectionHeader({
  label,
  count,
  unreadCount,
  expanded = true,
  collapsible = false,
  onToggle,
  compactMobile = false,
}) {
  const content = (
    <>
      <span>{label}</span>
      <span className="ml-1 text-[color:var(--chat-text-secondary)]">{count}</span>
      {unreadCount > 0 ? (
        <span
          className="ml-1.5 inline-flex min-w-[18px] items-center justify-center rounded-full px-1.5 text-[10px] font-bold"
          style={{
            height: 18,
            backgroundColor: 'var(--chat-unread-bg)',
            color: 'var(--chat-unread-text)',
          }}
        >
          {unreadCount}
        </span>
      ) : null}
    </>
  );

  if (!collapsible) {
    return (
      <div
        data-testid={`task-section-${label === 'Активные' ? 'active' : 'completed'}`}
        className={joinClasses(
          'flex items-center px-3 font-semibold uppercase tracking-[0.1em] text-[color:var(--chat-sidebar-section-label)]',
          compactMobile ? 'pb-1 pt-3 text-[10px]' : 'pb-1 pt-3.5 text-[11px]',
        )}
      >
        {content}
      </div>
    );
  }

  return (
    <button
      type="button"
      data-testid="task-section-completed-toggle"
      aria-expanded={expanded}
      onClick={onToggle}
      className={joinClasses(
        'flex w-full items-center px-3 text-left font-semibold uppercase tracking-[0.1em] text-[color:var(--chat-sidebar-section-label)]',
        compactMobile ? 'pb-1 pt-3 text-[10px]' : 'pb-1 pt-3.5 text-[11px]',
      )}
    >
      {content}
      <KeyboardArrowDownRoundedIcon
        sx={{
          ml: 'auto',
          fontSize: 18,
          transform: expanded ? 'rotate(0deg)' : 'rotate(-90deg)',
          transition: 'transform 140ms ease',
        }}
      />
    </button>
  );
}

function SidebarActionButton({
  title,
  children,
  onClick,
  disabled = false,
  compactMobile = false,
  className = '',
  ui,
}) {
  const density = getDensity(ui);
  const size = compactMobile
    ? (density.sidebarActionButtonMobile || density.touchTarget || 44)
    : (density.sidebarActionButton || 36);
  return (
    <Tooltip title={title}>
      <span>
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          aria-label={title}
          className={joinClasses(
            'inline-flex items-center justify-center rounded-full text-[color:var(--chat-sidebar-action-text)] transition duration-100 active:scale-[0.96] active:opacity-60 disabled:cursor-not-allowed disabled:opacity-40',
            compactMobile ? 'h-10 w-10' : 'h-9 w-9',
            className,
          )}
          style={{ width: size, height: size, minWidth: size, backgroundColor: 'var(--chat-header-action-bg)' }}
        >
          {children}
        </button>
      </span>
    </Tooltip>
  );
}

function ConversationRowMeta({
  item,
  active,
  unread,
  compactMobile,
  ui,
  theme,
}) {
  const showReceipts = item?.kind === 'direct'
    && item?.last_message_is_own
    && item?.last_message_delivery_status;
  const deliveryStatus = String(item?.last_message_delivery_status || '').trim();
  const readColor = active
    ? 'var(--chat-row-active-subtle)'
    : (ui?.statusReadText || ui?.accentText || theme.palette.primary.light);
  const sentColor = active
    ? 'var(--chat-row-active-subtle)'
    : 'var(--chat-text-secondary)';
  const receiptColor = deliveryStatus === 'read' ? readColor : sentColor;
  const subtleIconColor = active ? 'var(--chat-row-active-subtle)' : 'var(--chat-text-secondary)';

  return (
    <div className="flex shrink-0 flex-col items-end gap-0.5 pt-0.5">
      <div className="flex items-center gap-0.5">
        {!compactMobile && item.is_archived ? <ArchiveOutlinedIcon sx={{ fontSize: 15, color: subtleIconColor }} /> : null}
        {!compactMobile && item.is_muted ? <NotificationsOffOutlinedIcon sx={{ fontSize: 15, color: subtleIconColor }} /> : null}
        {!compactMobile && item.is_pinned ? <PushPinOutlinedIcon sx={{ fontSize: 15, color: subtleIconColor }} /> : null}
        {showReceipts ? (
          deliveryStatus === 'read'
            ? <DoneAllRoundedIcon data-testid="sidebar-delivery-read" sx={{ fontSize: 15, color: receiptColor }} />
            : <DoneRoundedIcon data-testid="sidebar-delivery-sent" sx={{ fontSize: 15, color: receiptColor }} />
        ) : null}
        <span className={joinClasses(
          'text-right',
          compactMobile ? 'text-[12px]' : 'text-[12px]',
          active
            ? 'text-[color:var(--chat-row-active-subtle)]'
            : (unread
              ? 'font-semibold text-[color:var(--chat-sidebar-unread-text)]'
              : 'text-[color:var(--chat-text-secondary)]'),
        )}
        >
          {formatSidebarConversationTime(item.last_message_at || item.updated_at)}
        </span>
      </div>
    </div>
  );
}

function useRowPrefetch(conversationId, prefetch) {
  const timer = useRef(null);
  const cancel = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, [conversationId, prefetch]);
  const start = () => {
    cancel();
    if (conversationId) prefetch?.(conversationId);
  };
  const enter = (event) => {
    if (event.pointerType === 'touch' || !conversationId || !prefetch) return;
    cancel();
    // Only postpone speculative work. SWR may share a started request with the open thread.
    timer.current = window.setTimeout(start, 80);
  };
  return { start, enter, cancel };
}

const ConversationRow = memo(function ConversationRow({
  item,
  theme,
  ui,
  active = false,
  onOpenConversation,
  onPrefetchConversation,
  onOpenFolderMenu,
  draftPreview,
  compactMobile = false,
  index = 0,
  reducedMotion = false,
  skipEnterAnimation = false,
}) {
  const density = getDensity(ui);
  const { collapsed, compact } = useChatSidebarSizing();
  const longPressTimerRef = useRef(null);
  const prefetch = useRowPrefetch(item.id, onPrefetchConversation);
  const unreadCount = Number(item?.unread_count || 0);
  const unread = unreadCount > 0;
  const highlightUnread = unread && !active;
  // Д2: «@» — бейдж непрочитанных упоминаний (поле появится в preview-данных).
  const mentionCount = Number(item?.unread_mention_count || item?.unread_mentions || 0);
  const badgeSize = getSidebarUnreadBadgeSize(density);
  const taskConversation = isTaskConversation(item);
  const taskTitle = getConversationDisplayTitle(item);
  const taskMetaLine = getTaskConversationMetaLine(item);
  const [taskStatusLabel, taskStatusColor, taskStatusBg] = getStatusMeta(item?.task_status);
  const previewText = draftPreview || (item?.kind === 'ai'
    ? `AI • ${stripMarkdownForPreview(item?.last_message_preview).replace(/[`#]/g, '').trim() || 'Готов к диалогу'}`
    : (compactMobile ? getConversationStatusLine(item) : normalizeChatText(item?.last_message_preview || '').trim() || 'Сообщений пока нет'));
  const taskPreviewText = draftPreview
    ? `Черновик: ${draftPreview}`
    : (String(item?.last_message_preview || '').trim() || 'Сообщений пока нет');

  const rowIndicators = (
    <>
      {mentionCount > 0 ? (
        <span
          data-testid={`chat-mention-badge-${item.id}`}
          aria-label={`Непрочитанных упоминаний: ${mentionCount}`}
          className="inline-flex items-center justify-center rounded-full text-[12px] font-bold"
          style={{
            minWidth: badgeSize,
            width: badgeSize,
            height: badgeSize,
            backgroundColor: active ? 'var(--chat-unread-active-bg)' : 'var(--chat-unread-bg)',
            color: active ? 'var(--chat-unread-active-text)' : 'var(--chat-unread-text)',
          }}
        >
          @
        </span>
      ) : null}
      {unreadCount > 0 ? (
        <span
          data-testid={`chat-unread-badge-${item.id}`}
          aria-label={`Непрочитанных сообщений: ${unreadCount}`}
          className="inline-flex items-center justify-center rounded-full px-1.5 text-[12px] font-bold"
          style={{
            backgroundColor: active
              ? 'var(--chat-unread-active-bg)'
              : (item?.is_muted ? 'var(--chat-unread-muted-bg)' : 'var(--chat-unread-bg)'),
            color: active
              ? 'var(--chat-unread-active-text)'
              : (item?.is_muted ? 'var(--chat-unread-muted-text)' : 'var(--chat-unread-text)'),
            minWidth: badgeSize,
            height: badgeSize,
          }}
        >
          {unreadCount}
        </span>
      ) : null}
    </>
  );

  const clearLongPress = () => {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleOpenFolderMenu = (event) => {
    event.preventDefault();
    event.stopPropagation();
    onOpenFolderMenu?.(item, event);
  };

  const rowButton = (
      <button
        type="button"
        onClick={() => onOpenConversation(item.id)}
        onContextMenu={handleOpenFolderMenu}
        onPointerEnter={prefetch.enter}
        onPointerLeave={prefetch.cancel}
        onPointerCancel={prefetch.cancel}
        onFocus={prefetch.start}
        onPointerDown={prefetch.start}
        onTouchStart={(event) => {
          prefetch.start();
          clearLongPress();
          const touch = event.touches?.[0];
          const menuPoint = {
            clientX: Number(touch?.clientX || 0),
            clientY: Number(touch?.clientY || 0),
          };
          longPressTimerRef.current = window.setTimeout(() => {
            onOpenFolderMenu?.(item, menuPoint);
          }, 520);
        }}
        onTouchEnd={clearLongPress}
        onTouchMove={clearLongPress}
        aria-current={active ? 'page' : undefined}
        aria-label={collapsed ? `${taskTitle || item.title}${unreadCount ? `, непрочитанных: ${unreadCount}` : ''}${draftPreview ? ', есть черновик' : ''}` : undefined}
        title={collapsed ? undefined : taskTitle || item.title}
        data-chat-active={active ? 'true' : 'false'}
        data-chat-unread={unread ? 'true' : 'false'}
        className={joinClasses(
          'relative w-full overflow-hidden text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--chat-focus-ring)] transition duration-100 active:scale-[0.995] active:opacity-90',
          compactMobile
            ? 'border-b px-3 py-2.5'
            : 'mx-1.5 my-0.5 rounded-[12px] border px-3 py-2.5',
          active
            ? ''
            : 'text-[color:var(--chat-text-primary)] hover:bg-[var(--chat-sidebar-row-hover)]',
        )}
        style={{
          ...getSidebarRowStyle(density, compactMobile),
          ...(collapsed || compact ? { width: 'calc(100% - 8px)', margin: '2px 4px', padding: '8px', minHeight: collapsed ? 60 : 56 } : {}),
          backgroundColor: active
            ? 'var(--chat-sidebar-row-active)'
            : (highlightUnread ? 'var(--chat-sidebar-row-unread)' : 'transparent'),
          color: active ? 'var(--chat-text-on-accent)' : 'var(--chat-text-primary)',
          // Д2: плоские строки как в Telegram Web A — без рамок и теней.
          borderColor: compactMobile ? 'var(--chat-sidebar-divider)' : 'transparent',
          boxShadow: 'none',
          outline: 'none',
        }}
      >
        <div className={collapsed ? "flex items-center justify-center" : "flex items-center gap-2.5"}>
          <ConversationAvatar
            conversation={item}
            online={Boolean(item?.kind === 'direct' && item?.direct_peer?.presence?.is_online)}
            size={collapsed ? 44 : compact ? 40 : getSidebarAvatarSize(density, compactMobile)}
          />

          <div className="min-w-0 flex-1" hidden={collapsed || compact}>
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-1.5">
                <p className={joinClasses(
                  'min-w-0 truncate leading-[1.15] tracking-[-0.01em]',
                  compactMobile ? 'text-[16px]' : 'text-[15px]',
                  highlightUnread
                    ? 'font-bold text-[color:var(--chat-text-strong)]'
                    : 'font-semibold',
                )}
                style={compactMobile ? undefined : { fontSize: density.sidebarTitleFontSize }}
                >
                  {taskConversation ? taskTitle : item.title}
                </p>
                {taskConversation ? (
                  <span
                    data-testid={`task-chat-status-${item.id}`}
                    className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none"
                    style={{
                      color: active ? '#ffffff' : taskStatusColor,
                      backgroundColor: active ? 'rgba(255,255,255,0.16)' : taskStatusBg,
                    }}
                  >
                    {taskStatusLabel}
                  </span>
                ) : null}
              </div>
              <ConversationRowMeta
                item={item}
                active={active}
                compactMobile={compactMobile}
                ui={ui}
                theme={theme}
                unread={highlightUnread}
              />
            </div>

            {taskConversation ? (
              <>
                <div className="mt-0.5 flex items-center gap-1.5">
                  <p
                    data-testid={`task-chat-meta-${item.id}`}
                    className={joinClasses(
                      'min-w-0 flex-1 truncate',
                      compactMobile ? 'text-[13px] leading-[1.3]' : 'text-[12px] leading-[1.3]',
                      active
                        ? 'text-[color:var(--chat-row-active-subtle)]'
                        : (highlightUnread
                          ? 'font-semibold text-[color:var(--chat-sidebar-unread-text)]'
                          : 'text-[color:var(--chat-text-secondary)]'),
                    )}
                  >
                    {taskMetaLine}{compactMobile && draftPreview ? ' • Черновик' : ''}
                  </p>
                  {rowIndicators}
                </div>
                {!compactMobile ? (
                  <p
                    data-testid={`task-chat-preview-${item.id}`}
                    className={joinClasses(
                      'mt-0.5 truncate text-[12px] leading-[1.25]',
                      draftPreview
                        ? (active ? 'font-semibold text-[color:var(--chat-row-active-subtle)]' : 'font-semibold text-[color:var(--chat-draft-text)]')
                        : (active
                          ? 'text-[color:var(--chat-row-active-subtle)]'
                          : (highlightUnread
                            ? 'font-semibold text-[color:var(--chat-sidebar-unread-text)]'
                            : 'text-[color:var(--chat-text-secondary)]')),
                    )}
                  >
                    {renderChatEmojiText(taskPreviewText)}
                  </p>
                ) : null}
              </>
            ) : (
              <div className="mt-0.5 flex items-center gap-1.5">
                <p className={joinClasses(
                  'min-w-0 flex-1 truncate',
                  compactMobile ? 'text-[13px] leading-[1.3]' : 'text-[12.5px] leading-[1.3]',
                  draftPreview
                    ? (active ? 'font-semibold text-[color:var(--chat-row-active-subtle)]' : 'font-semibold text-[color:var(--chat-draft-text)]')
                    : (active
                      ? 'text-[color:var(--chat-row-active-subtle)]'
                      : (highlightUnread
                        ? 'font-semibold text-[color:var(--chat-sidebar-unread-text)]'
                        : 'text-[color:var(--chat-text-secondary)]')),
                )}
                style={compactMobile ? undefined : { fontSize: density.sidebarPreviewFontSize }}
                >
                  {renderChatEmojiText(draftPreview ? `Черновик: ${draftPreview}` : previewText)}
                </p>
                {rowIndicators}
              </div>
            )}
          </div>
          {compact ? (
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center justify-between gap-1.5">
                <p className={joinClasses('min-w-0 truncate text-[14px] leading-[1.2]', highlightUnread && !active ? 'font-bold text-[color:var(--chat-text-strong)]' : 'font-semibold')}>{taskConversation ? taskTitle : item.title}</p>
                {unreadCount > 0 ? (
                  <span aria-hidden="true" className="shrink-0 min-w-5 rounded-full px-1 text-center text-[11px] font-bold leading-5" style={{ backgroundColor: active ? 'var(--chat-unread-active-bg)' : (item?.is_muted ? 'var(--chat-unread-muted-bg)' : 'var(--chat-unread-bg)'), color: active ? 'var(--chat-unread-active-text)' : (item?.is_muted ? 'var(--chat-unread-muted-text)' : 'var(--chat-unread-text)') }}>{unreadCount > 99 ? '99+' : unreadCount}</span>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        {collapsed && unreadCount > 0 ? <span aria-hidden="true" className="absolute right-0.5 top-0.5 min-w-5 rounded-full px-1 text-center text-[11px] font-bold" style={{ backgroundColor: item?.is_muted ? 'var(--chat-unread-muted-bg)' : 'var(--chat-unread-bg)', color: item?.is_muted ? 'var(--chat-unread-muted-text)' : 'var(--chat-unread-text)' }}>{unreadCount > 99 ? '99+' : unreadCount}</span> : null}
        {collapsed && draftPreview ? <span aria-hidden="true" className="absolute bottom-0.5 left-1 text-[10px]" style={{ color: 'var(--chat-draft-text)' }}><EditOutlinedIcon sx={{ fontSize: 12 }} /></span> : null}
      </button>
  );
  return (
    <motion.div
      initial={reducedMotion || skipEnterAnimation ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reducedMotion || skipEnterAnimation ? { duration: 0 } : { duration: 0.18, delay: Math.min(index, 7) * 0.02 }}
    >
      {collapsed ? (
        <Tooltip title={taskTitle || item.title} placement="right" enterDelay={350} arrow>
          {rowButton}
        </Tooltip>
      ) : rowButton}
    </motion.div>
  );
});

function PersonSearchRow({
  person,
  openingPeerId,
  onOpenPeer,
  onPrefetchPeerConversation,
  compactMobile = false,
  highlightQuery = '',
  ui,
}) {
  const opening = openingPeerId === String(person.id);
  const density = getDensity(ui);

  const handlePrefetch = () => {
    onPrefetchPeerConversation?.(person);
  };

  return (
    <button
      type="button"
      onClick={() => void onOpenPeer(person)}
      onPointerDown={handlePrefetch}
      onTouchStart={handlePrefetch}
      disabled={opening}
      className={joinClasses(
        'flex w-full items-center gap-3 text-left transition duration-100 active:opacity-90 disabled:opacity-60',
        compactMobile
          ? 'border-b border-[color:var(--chat-sidebar-divider)] px-3 py-3'
          : 'mx-2 my-1 rounded-[14px] border border-transparent px-3.5 py-3 hover:bg-[var(--chat-sidebar-row-hover)]',
      )}
      style={compactMobile ? undefined : {
        minHeight: density.sidebarRowMinHeight,
        padding: `${density.sidebarResultRowPy}px ${density.sidebarResultRowPx}px`,
      }}
    >
      <PresenceAvatar item={person} online={Boolean(person?.presence?.is_online)} size={density.sidebarAvatar} colorSeed={person?.id} />
      <div className="min-w-0 flex-1">
        <p
          className={joinClasses('truncate font-semibold tracking-[-0.01em] text-[color:var(--chat-text-primary)]', compactMobile ? 'text-[17px]' : 'text-[16px]')}
          style={compactMobile ? undefined : { fontSize: density.sidebarResultTitleFontSize }}
        >
          <HighlightMatch
            text={person.full_name || person.username}
            query={highlightQuery}
            accent={ui?.accentText || 'var(--chat-accent-text)'}
          />
        </p>
        <PersonStatusJobLine
          item={person}
          ui={ui}
          query={highlightQuery}
          component="p"
        />
      </div>
      {opening ? <CircularProgress size={18} /> : null}
    </button>
  );
}

// Закреплённая строка «Техподдержка HUB»: личный диалог создаётся только по клику.
function SupportEntryRow({ title, opening = false, onOpen, compactMobile = false, ui }) {
  const density = getDensity(ui);
  return (
    <button
      type="button"
      onClick={() => void onOpen?.()}
      disabled={opening}
      className={joinClasses(
        'flex w-full items-center gap-3 text-left transition duration-100 active:opacity-90 disabled:opacity-60',
        compactMobile
          ? 'border-b border-[color:var(--chat-sidebar-divider)] px-3 py-3'
          : 'mx-2 my-1 rounded-[14px] border border-transparent px-3.5 py-3 hover:bg-[var(--chat-sidebar-row-hover)]',
      )}
      style={compactMobile ? undefined : { minHeight: density.sidebarRowMinHeight }}
    >
      <span
        aria-hidden="true"
        className="flex shrink-0 items-center justify-center rounded-full"
        style={{
          width: density.sidebarAvatar,
          height: density.sidebarAvatar,
          backgroundColor: 'var(--chat-accent-text)',
          color: '#fff',
        }}
      >
        <SupportAgentRoundedIcon />
      </span>
      <div className="min-w-0 flex-1">
        <p className={joinClasses('truncate font-semibold tracking-[-0.01em] text-[color:var(--chat-text-primary)]', compactMobile ? 'text-[17px]' : 'text-[16px]')}>
          {title}
        </p>
        <p className="truncate text-[13px] text-[color:var(--chat-text-secondary)]">
          Задать вопрос специалисту поддержки
        </p>
      </div>
      {opening ? <CircularProgress size={18} /> : null}
    </button>
  );
}

function AiBotRow({
  bot,
  openingAiBotId,
  onOpenAiBot,
  onCreateAiBotConversation,
  compactMobile = false,
  ui,
}) {
  // AI8: never treat a blank key as "opening" — '' === '' disabled rows forever.
  const openingBotId = String(openingAiBotId || '').trim();
  const opening = Boolean(openingBotId) && openingBotId === String(bot?.id || '').trim();
  const density = getDensity(ui);
  const title = String(bot?.title || 'AI').trim() || 'AI';
  return (
    <div
      className={joinClasses(
        'flex w-full items-stretch text-left transition duration-100',
        compactMobile
          ? 'border-b border-[color:var(--chat-sidebar-divider)] px-2 py-1'
          : 'mx-2 my-1 rounded-[14px] border border-transparent hover:bg-[var(--chat-sidebar-row-hover)]',
      )}
      style={compactMobile ? undefined : {
        minHeight: density.sidebarRowMinHeight,
      }}
    >
      <button
        type="button"
        onClick={() => void onOpenAiBot?.(bot)}
        disabled={opening}
        aria-label={`${title}. Открыть последний чат`}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-[12px] px-2 py-2 text-left active:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--chat-focus-ring)] disabled:opacity-60"
      >
        <AiConversationAvatar size={compactMobile ? 44 : Math.min(46, density.sidebarAvatar)} />
        <span className="min-w-0 flex-1">
          <span
            className={joinClasses('block truncate font-semibold tracking-[-0.01em] text-[color:var(--chat-text-primary)]', compactMobile ? 'text-[15px]' : 'text-[15px]')}
            style={compactMobile ? undefined : { fontSize: density.sidebarTitleFontSize }}
          >
            {title}
          </span>
          <span
            className={joinClasses('block truncate text-[color:var(--chat-text-secondary)]', compactMobile ? 'text-[13px]' : 'text-[12px]')}
            style={compactMobile ? undefined : { fontSize: density.sidebarPreviewFontSize }}
          >
            {String(bot?.description || '').trim() || 'Корпоративный AI-ассистент'}
          </span>
        </span>
      </button>
      <button
        type="button"
        title={`Новый чат с ${title}`}
        aria-label={`Новый чат с ${title}`}
        onClick={() => void onCreateAiBotConversation?.(bot)}
        disabled={opening}
        className="my-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[color:var(--chat-text-secondary)] transition-colors hover:bg-[var(--chat-accent-soft)] hover:text-[color:var(--chat-accent-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--chat-focus-ring)] disabled:opacity-60"
      >
        {opening ? <CircularProgress size={18} /> : <AddRoundedIcon fontSize="small" />}
      </button>
    </div>
  );
}

const AiConversationRow = memo(function AiConversationRow({
  bot,
  theme,
  ui,
  active = false,
  onOpenConversation,
  onPrefetchConversation,
  openingAiBotId,
  onOpenAiBot,
  onOpenConversationMenu,
  compactMobile = false,
  index = 0,
  reducedMotion = false,
}) {
  const density = getDensity(ui);
  const { collapsed, compact } = useChatSidebarSizing();
  const conversationId = String(bot?.conversation_id || '').trim();
  const prefetch = useRowPrefetch(conversationId, onPrefetchConversation);
  // AI8: conversation rows track "opening" by conversation id; the bot id is
  // only a fallback for rows without a conversation. Blank keys never match.
  const openingKey = String(openingAiBotId || '').trim();
  const opening = Boolean(openingKey)
    && (openingKey === conversationId || openingKey === String(bot?.id || '').trim());
  const unreadCount = Number(bot?.unread_count || 0);
  const unread = unreadCount > 0;
  const highlightUnread = unread && !active;
  const badgeSize = getSidebarUnreadBadgeSize(density);
  const draftPreview = String(bot?.draft_preview || '').trim();
  const assistantTitle = String(bot?.assistant_title || '').trim() || 'HUB Ассистент';
  const previewText = draftPreview
    ? `Черновик: ${draftPreview}`
    : (String(bot?.last_message_preview || '').trim() || String(bot?.description || '').trim() || 'Корпоративный AI-ассистент');

  const rowButton = (
      <button
        type="button"
        onClick={() => {
          if (conversationId) {
            onOpenConversation?.(conversationId);
            return;
          }
          void onOpenAiBot?.(bot);
        }}
        onPointerDown={prefetch.start}
        onPointerEnter={prefetch.enter}
        onPointerLeave={prefetch.cancel}
        onPointerCancel={prefetch.cancel}
        onFocus={prefetch.start}
        onContextMenu={(event) => {
          if (!conversationId) return;
          event.preventDefault();
          event.stopPropagation();
          onOpenConversationMenu?.({
            ...bot,
            id: conversationId,
            kind: 'ai',
            title: bot?.title || 'AI',
          }, event);
        }}
        onTouchStart={prefetch.start}
        disabled={opening}
        aria-current={active ? 'page' : undefined}
        aria-label={collapsed ? `${bot?.title || 'ИИ'}${unreadCount ? `, непрочитанных: ${unreadCount}` : ''}${draftPreview ? ', есть черновик' : ''}` : undefined}
        title={collapsed ? undefined : bot?.title || 'ИИ'}
        data-chat-active={active ? 'true' : 'false'}
        data-chat-unread={unread ? 'true' : 'false'}
        className={joinClasses(
          'relative w-full overflow-hidden text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--chat-focus-ring)] transition duration-100 active:scale-[0.995] active:opacity-90 disabled:opacity-60',
          compactMobile
            ? 'border-b px-3 py-2.5'
            : 'mx-1.5 my-0.5 rounded-[12px] border px-3 py-2.5',
          active
            ? ''
            : 'text-[color:var(--chat-text-primary)] hover:bg-[var(--chat-sidebar-row-hover)]',
        )}
        style={{
          ...getSidebarRowStyle(density, compactMobile),
          ...(collapsed || compact ? { width: 'calc(100% - 8px)', margin: '2px 4px', padding: '8px', minHeight: collapsed ? 60 : 56 } : {}),
          backgroundColor: active
            ? 'var(--chat-sidebar-row-active)'
            : (highlightUnread ? 'var(--chat-sidebar-row-unread)' : 'transparent'),
          color: active ? 'var(--chat-text-on-accent)' : 'var(--chat-text-primary)',
          // Д2: плоские строки как в Telegram Web A — без рамок и теней.
          borderColor: compactMobile ? 'var(--chat-sidebar-divider)' : 'transparent',
          boxShadow: 'none',
        }}
      >
        <div className={collapsed ? "flex items-center justify-center" : "flex items-center gap-2.5"}>
          <AiConversationAvatar size={collapsed ? 44 : compact ? 40 : getSidebarAvatarSize(density, compactMobile)} />
          <div className="min-w-0 flex-1" hidden={collapsed || compact}>
            <div className="flex items-start justify-between gap-3">
              <p className={joinClasses(
                'truncate leading-[1.15] tracking-[-0.01em]',
                compactMobile ? 'text-[16px]' : 'text-[15px]',
                highlightUnread
                  ? 'font-bold text-[color:var(--chat-text-strong)]'
                  : 'font-semibold',
              )}
              style={compactMobile ? undefined : { fontSize: density.sidebarTitleFontSize }}
              >
                {bot?.title || 'AI'}
              </p>
              <span className={joinClasses(
                'shrink-0 pt-0.5 text-right',
                compactMobile ? 'text-[12px]' : 'text-[12px]',
                active
                  ? 'text-[color:var(--chat-row-active-subtle)]'
                  : (highlightUnread
                    ? 'font-semibold text-[color:var(--chat-sidebar-unread-text)]'
                    : 'text-[color:var(--chat-text-secondary)]'),
              )}
              >
                {formatShortTime(bot?.last_message_at || bot?.updated_at)}
              </span>
            </div>

            <div className="mt-0.5 flex items-center gap-1.5">
              <span
                data-testid={`ai-assistant-title-${conversationId}`}
                aria-label={`Помощник: ${assistantTitle}`}
                title={assistantTitle}
                className={joinClasses(
                  'max-w-[42%] shrink-0 truncate font-semibold',
                  compactMobile ? 'text-[12px] leading-[1.3]' : 'text-[11.5px] leading-[1.3]',
                  active ? 'text-[color:var(--chat-row-active-subtle)]' : 'text-[color:var(--chat-accent-text)]',
                )}
              >
                {assistantTitle}
              </span>
              <span aria-hidden="true" className={active ? 'text-[color:var(--chat-row-active-subtle)]' : 'text-[color:var(--chat-text-secondary)]'}>·</span>
              <p className={joinClasses(
                'min-w-0 flex-1 truncate',
                compactMobile ? 'text-[13px] leading-[1.3]' : 'text-[12.5px] leading-[1.3]',
                draftPreview
                  ? (active ? 'font-semibold text-[color:var(--chat-row-active-subtle)]' : 'font-semibold text-[color:var(--chat-draft-text)]')
                  : (active
                    ? 'text-[color:var(--chat-row-active-subtle)]'
                    : (highlightUnread
                      ? 'font-semibold text-[color:var(--chat-sidebar-unread-text)]'
                      : 'text-[color:var(--chat-text-secondary)]')),
              )}
              style={compactMobile ? undefined : { fontSize: density.sidebarPreviewFontSize }}
              >
                {renderChatEmojiText(previewText)}
              </p>

              {opening ? <CircularProgress size={16} /> : null}
              {!opening && !compactMobile && bot?.is_pinned ? <PushPinOutlinedIcon sx={{ fontSize: 15, color: active ? 'var(--chat-row-active-subtle)' : 'var(--chat-text-secondary)' }} /> : null}
              {!opening && !compactMobile && bot?.is_muted ? <NotificationsOffOutlinedIcon sx={{ fontSize: 15, color: active ? 'var(--chat-row-active-subtle)' : 'var(--chat-text-secondary)' }} /> : null}
              {!opening && unreadCount <= 0 && !conversationId ? <SmartToyOutlinedIcon sx={{ fontSize: 16, color: active ? 'var(--chat-row-active-subtle)' : 'var(--chat-text-secondary)' }} /> : null}
              {unreadCount > 0 ? (
                <span
                  data-testid={`chat-unread-badge-ai-${bot?.id}`}
                  aria-label={`Непрочитанных сообщений: ${unreadCount}`}
                  className="inline-flex items-center justify-center rounded-full px-1.5 text-[12px] font-bold"
                  style={{
                    backgroundColor: active
                      ? 'var(--chat-unread-active-bg)'
                      : (bot?.is_muted ? 'var(--chat-unread-muted-bg)' : 'var(--chat-unread-bg)'),
                    color: active
                      ? 'var(--chat-unread-active-text)'
                      : (bot?.is_muted ? 'var(--chat-unread-muted-text)' : 'var(--chat-unread-text)'),
                    minWidth: badgeSize,
                    height: badgeSize,
                  }}
                >
                  {unreadCount}
                </span>
              ) : null}
            </div>
          </div>
          {compact ? (
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center justify-between gap-1.5">
                <p className={joinClasses('min-w-0 truncate text-[14px] leading-[1.2]', highlightUnread && !active ? 'font-bold text-[color:var(--chat-text-strong)]' : 'font-semibold')}>{bot?.title || 'ИИ'}</p>
                {unreadCount > 0 ? (
                  <span aria-hidden="true" className="shrink-0 min-w-5 rounded-full px-1 text-center text-[11px] font-bold leading-5" style={{ backgroundColor: active ? 'var(--chat-unread-active-bg)' : (bot?.is_muted ? 'var(--chat-unread-muted-bg)' : 'var(--chat-unread-bg)'), color: active ? 'var(--chat-unread-active-text)' : (bot?.is_muted ? 'var(--chat-unread-muted-text)' : 'var(--chat-unread-text)') }}>{unreadCount > 99 ? '99+' : unreadCount}</span>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        {collapsed && unreadCount > 0 ? <span aria-hidden="true" className="absolute right-0.5 top-0.5 min-w-5 rounded-full px-1 text-center text-[11px] font-bold" style={{ backgroundColor: bot?.is_muted ? 'var(--chat-unread-muted-bg)' : 'var(--chat-unread-bg)', color: bot?.is_muted ? 'var(--chat-unread-muted-text)' : 'var(--chat-unread-text)' }}>{unreadCount > 99 ? '99+' : unreadCount}</span> : null}
        {collapsed && draftPreview ? <span aria-hidden="true" className="absolute bottom-0.5 left-1 text-[10px]" style={{ color: 'var(--chat-draft-text)' }}><EditOutlinedIcon sx={{ fontSize: 12 }} /></span> : null}
      </button>
  );
  return (
    <motion.div
      initial={reducedMotion ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reducedMotion ? { duration: 0 } : { duration: 0.18, delay: Math.min(index, 7) * 0.02 }}
    >
      {collapsed ? (
        <Tooltip title={bot?.title || 'ИИ'} placement="right" enterDelay={350} arrow>
          {rowButton}
        </Tooltip>
      ) : rowButton}
    </motion.div>
  );
});

function InfoCard({ children, compactMobile = false }) {
  return (
    <div
      className={joinClasses(
        'rounded-[14px] border text-[color:var(--chat-info-card-text)]',
        compactMobile ? 'mx-2 mt-2 px-3 py-3 text-[13px]' : 'mx-3 mt-3 px-4 py-3 text-[13px]',
      )}
      style={{
        borderColor: 'var(--chat-info-card-border)',
        backgroundColor: 'var(--chat-info-card-bg)',
      }}
    >
      {children}
    </div>
  );
}


export {
  SidebarSkeletonRow,
  SidebarLoadingSkeleton,
  SearchSectionHeader,
  TaskSectionHeader,
  SidebarActionButton,
  ConversationRow,
  PersonSearchRow,
  SupportEntryRow,
  AiBotRow,
  AiConversationRow,
  InfoCard,
};
