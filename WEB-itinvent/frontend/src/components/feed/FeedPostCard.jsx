import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Avatar,
  Box,
  Button,
  Card,
  Dialog,
  IconButton,
  Menu,
  MenuItem,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import FavoriteBorderRoundedIcon from '@mui/icons-material/FavoriteBorderRounded';
import ChatBubbleOutlineRoundedIcon from '@mui/icons-material/ChatBubbleOutlineRounded';
import ReplyRoundedIcon from '@mui/icons-material/ReplyRounded';
import MoreHorizRoundedIcon from '@mui/icons-material/MoreHorizRounded';
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined';
import TaskAltOutlinedIcon from '@mui/icons-material/TaskAltOutlined';
import AttachFileOutlinedIcon from '@mui/icons-material/AttachFileOutlined';
import ChevronLeftRoundedIcon from '@mui/icons-material/ChevronLeftRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ZoomInRoundedIcon from '@mui/icons-material/ZoomInRounded';
import BookmarkBorderRoundedIcon from '@mui/icons-material/BookmarkBorderRounded';
import BookmarkRoundedIcon from '@mui/icons-material/BookmarkRounded';
import AddReactionOutlinedIcon from '@mui/icons-material/AddReactionOutlined';
import PeopleAltOutlinedIcon from '@mui/icons-material/PeopleAltOutlined';
import MarkdownRenderer from '../hub/MarkdownRenderer';
import FeedPoll from './FeedPoll';
import { FEED_REACTIONS, getFeedReaction, getFeedReactionGroups } from './feedReactions';
import { buildOfficeUiTokens } from '../../theme/officeUiTokens';
import { formatFeedDate, getFeedInitials, stripFeedMarkdown } from './feedUtils';

const priorityMeta = (priority) => {
  if (priority === 'high') return { label: 'Важное', tone: 'warning.main' };
  if (priority === 'low') return { label: 'Информация', tone: 'text.secondary' };
  return null;
};

const isImageAttachment = (attachment) => {
  const mime = String(attachment?.file_mime || '').trim().toLowerCase();
  if (mime.startsWith('image/')) return true;
  return /\.(avif|gif|jpe?g|png|webp)$/i.test(String(attachment?.file_name || '').trim());
};

const ATTACHMENT_PROBE_LIMIT = 12;

const MOBILE_VISIBLE_REACTIONS = 3;
const DESKTOP_VISIBLE_REACTIONS = 5;

export default function FeedPostCard({
  post,
  coverUrl = '',
  initialExpanded = false,
  detailView = false,
  onOpen,
  onExpanded,
  onLike,
  onReaction,
  onOpenReactions,
  onBookmark,
  onComments,
  onShare,
  onAcknowledge,
  onEdit,
  onArchive,
  onDelete,
  onAnalytics,
  onPollVote,
  buildAttachmentUrl,
}) {
  const theme = useTheme();
  const ui = useMemo(() => buildOfficeUiTokens(theme), [theme]);
  const [expanded, setExpanded] = useState(Boolean(initialExpanded));
  const [menuAnchor, setMenuAnchor] = useState(null);
  const [reactionAnchor, setReactionAnchor] = useState(null);
  const [failedMediaIds, setFailedMediaIds] = useState(() => new Set());
  const [failedAttachmentIds, setFailedAttachmentIds] = useState(() => new Set());
  const [activeMediaIndex, setActiveMediaIndex] = useState(0);
  const [viewerOpen, setViewerOpen] = useState(false);
  const initialExpansionReportedRef = useRef(false);
  const previewText = String(post?.preview || stripFeedMarkdown(post?.body) || '').trim();
  const hasFullBody = Boolean(String(post?.body || '').trim());
  const canExpand = hasFullBody || previewText.length > 180;
  const priority = priorityMeta(String(post?.priority || '').toLowerCase());
  const attachments = Array.isArray(post?.attachments) ? post.attachments : [];
  const coverId = String(post?.cover_attachment?.id || '');
  const otherAttachments = attachments.filter((item) => !isImageAttachment(item));
  const reactionGroups = getFeedReactionGroups(post?.reaction_counts);
  const viewerReaction = getFeedReaction(post?.viewer_reaction);
  const commentsCount = Math.max(0, Number(post?.comments_count || 0));
  const contentExpanded = detailView || expanded;
  const authorName = post?.author_full_name || post?.author_username || 'Автор публикации';
  const authorHandle = post?.author_username ? `@${String(post.author_username).replace(/^@/, '')}` : '';
  const publishedAt = formatFeedDate(post?.published_at || post?.updated_at);
  const galleryItems = useMemo(() => {
    const images = attachments.filter(isImageAttachment);
    const ordered = [
      ...images.filter((item) => String(item?.id || '') === coverId),
      ...images.filter((item) => String(item?.id || '') !== coverId),
    ];
    const resolved = ordered.map((item) => ({
      ...item,
      key: String(item?.id || item?.file_name || ''),
      url: buildAttachmentUrl?.(post?.id, item?.id) || '',
    })).filter((item) => item.key && item.url);

    if (coverUrl && !resolved.some((item) => item.key === coverId || item.url === coverUrl)) {
      resolved.unshift({
        ...(post?.cover_attachment || {}),
        key: coverId || `cover-${post?.id || ''}`,
        url: coverUrl,
      });
    }
    return resolved;
  }, [attachments, buildAttachmentUrl, coverId, coverUrl, post?.cover_attachment, post?.id]);
  const visibleGalleryItems = galleryItems.filter((item) => !failedMediaIds.has(item.key));
  const photoCount = visibleGalleryItems.length;
  const activeMedia = visibleGalleryItems[activeMediaIndex] || visibleGalleryItems[0];
  const hideFailedPhoto = (key) => setFailedMediaIds((current) => new Set([...current, key]));

  useEffect(() => {
    setFailedMediaIds(new Set());
    setFailedAttachmentIds(new Set());
    setActiveMediaIndex(0);
    setViewerOpen(false);
  }, [coverUrl, post?.id]);

  useEffect(() => {
    if (!contentExpanded || !post?.id || typeof buildAttachmentUrl !== 'function') return undefined;
    const probeTargets = otherAttachments
      .filter((attachment) => attachment?.id && !failedAttachmentIds.has(String(attachment.id)))
      .slice(0, ATTACHMENT_PROBE_LIMIT);
    if (!probeTargets.length) return undefined;
    const controller = new AbortController();
    probeTargets.forEach((attachment) => {
      const url = buildAttachmentUrl(post.id, attachment.id);
      if (!url) return;
      fetch(url, { method: 'HEAD', credentials: 'include', signal: controller.signal })
        .then((response) => {
          if (response.status === 404 || response.status === 410) {
            setFailedAttachmentIds((current) => new Set([...current, String(attachment.id)]));
          }
        })
        .catch(() => undefined);
    });
    return () => controller.abort();
  }, [buildAttachmentUrl, contentExpanded, failedAttachmentIds, otherAttachments, post?.id]);

  useEffect(() => {
    if (activeMediaIndex >= visibleGalleryItems.length) {
      setActiveMediaIndex(Math.max(0, visibleGalleryItems.length - 1));
    }
  }, [activeMediaIndex, visibleGalleryItems.length]);

  useEffect(() => {
    if (!initialExpanded) {
      initialExpansionReportedRef.current = false;
      return;
    }
    setExpanded(true);
    if (!initialExpansionReportedRef.current) {
      initialExpansionReportedRef.current = true;
      onExpanded?.(post);
    }
  }, [initialExpanded, onExpanded, post]);

  const toggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    if (next) onExpanded?.(post);
  };

  const menuAction = (callback) => {
    setMenuAnchor(null);
    callback?.(post);
  };

  const openPost = () => {
    if (!detailView) onOpen?.(post);
  };

  const handleCardClick = (event) => {
    if (detailView || !onOpen) return;
    const target = event.target;
    if (target instanceof Element && target.closest('button, a, input, textarea, select, [role="menuitem"]')) return;
    onOpen(post);
  };

  const actionButtonSx = {
    minWidth: 0,
    minHeight: { xs: 44, sm: 36 },
    px: { xs: 0.75, sm: 0.5 },
    borderRadius: '8px',
    color: 'text.secondary',
    fontSize: '0.84rem',
    fontWeight: 650,
    fontVariantNumeric: 'tabular-nums',
    textTransform: 'none',
    '& .MuiButton-startIcon': { m: 0, mr: 0.55 },
    '@media (prefers-reduced-motion: no-preference)': {
      transition: 'color 120ms ease-out, background-color 120ms ease-out, transform 120ms ease-out',
      '&:active': { transform: 'scale(0.96)' },
    },
  };

  const headerMeta = [
    publishedAt,
    post?.category?.name,
    authorHandle && authorHandle !== `@${authorName}` ? authorHandle : '',
    post?.is_unread ? 'Новое' : '',
    priority?.label || '',
    post?.is_pinned_active ? 'Закреплено' : '',
  ].filter(Boolean);

  const reactionPicker = onReaction ? (
    <Tooltip title="Добавить реакцию">
      <IconButton
        aria-label="Выбрать другую реакцию"
        aria-haspopup="menu"
        aria-expanded={Boolean(reactionAnchor)}
        onClick={(event) => setReactionAnchor(event.currentTarget)}
        sx={{ flex: '0 0 auto', width: { xs: 44, sm: 36 }, height: { xs: 44, sm: 36 }, color: 'text.secondary', bgcolor: alpha(theme.palette.text.primary, ui.isDark ? 0.07 : 0.05), '&:hover': { color: 'primary.main', bgcolor: alpha(theme.palette.primary.main, ui.isDark ? 0.2 : 0.11) } }}
      >
        <AddReactionOutlinedIcon aria-hidden="true" sx={{ fontSize: 19 }} />
      </IconButton>
    </Tooltip>
  ) : null;

  const showPreviousMedia = () => {
    setActiveMediaIndex((current) => (current - 1 + visibleGalleryItems.length) % visibleGalleryItems.length);
  };

  const showNextMedia = () => {
    setActiveMediaIndex((current) => (current + 1) % visibleGalleryItems.length);
  };

  return (
    <Card
      component="article"
      id={`feed-post-${post?.id}`}
      aria-labelledby={`feed-post-title-${post?.id}`}
      onClick={handleCardClick}
      elevation={0}
      sx={{
        borderRadius: '16px',
        border: `1px solid ${ui.borderSoft}`,
        bgcolor: ui.panelSolid,
        boxShadow: 'none',
        overflow: 'hidden',
        cursor: detailView || !onOpen ? 'default' : 'pointer',
        transition: 'background-color 140ms ease-out',
      }}
    >
      <Stack direction="row" alignItems="center" spacing={1.25} sx={{ px: { xs: 1.5, sm: 2 }, py: 1.5 }}>
        <Avatar
          sx={{
            width: 44,
            height: 44,
            bgcolor: alpha(theme.palette.primary.main, ui.isDark ? 0.24 : 0.12),
            color: 'primary.main',
            border: '2px solid',
            borderColor: alpha(theme.palette.primary.main, ui.isDark ? 0.48 : 0.26),
            boxShadow: `0 0 0 2px ${ui.panelSolid}`,
            fontSize: 13,
            fontWeight: 800,
            flexShrink: 0,
          }}
        >
          {getFeedInitials(authorName)}
        </Avatar>

        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Stack direction="row" alignItems="center" spacing={0.65}>
            <Typography noWrap sx={{ minWidth: 0, fontSize: '0.95rem', fontWeight: 800, lineHeight: 1.25 }}>
              {authorName}
            </Typography>
            {post?.is_unread ? (
              <Box
                component="span"
                role="img"
                aria-label="Новая публикация"
                title="Новая публикация"
                sx={{ width: 7, height: 7, flexShrink: 0, borderRadius: '50%', bgcolor: 'primary.main' }}
              />
            ) : null}
          </Stack>
          <Stack direction="row" spacing={0.55} alignItems="center" sx={{ minWidth: 0, mt: 0.2 }}>
            {post?.is_pinned_active ? <PushPinOutlinedIcon sx={{ flexShrink: 0, fontSize: 13, color: 'text.secondary' }} /> : null}
            <Typography
              noWrap
              color="text.secondary"
              sx={{ minWidth: 0, fontSize: '0.78rem', lineHeight: 1.3 }}
            >
              {headerMeta.length ? headerMeta.join(' · ') : 'Новости компании'}
            </Typography>
          </Stack>
        </Box>

        {post?.can_manage ? (
          <>
            <Tooltip title="Действия с публикацией">
              <IconButton
                aria-label="Действия с публикацией"
                onClick={(event) => setMenuAnchor(event.currentTarget)}
                size="small"
                sx={{ width: 40, height: 40, color: 'text.secondary', mr: -0.75 }}
              >
                <MoreHorizRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
            <Menu anchorEl={menuAnchor} open={Boolean(menuAnchor)} onClose={() => setMenuAnchor(null)}>
              {onEdit ? <MenuItem onClick={() => menuAction(onEdit)}>Редактировать</MenuItem> : null}
              {onAnalytics ? <MenuItem onClick={() => menuAction(onAnalytics)}>Статистика</MenuItem> : null}
              {onArchive ? <MenuItem onClick={() => menuAction(onArchive)}>Снять с публикации</MenuItem> : null}
              {onDelete ? <MenuItem onClick={() => menuAction(onDelete)} sx={{ color: 'error.main' }}>Удалить</MenuItem> : null}
            </Menu>
          </>
        ) : null}
      </Stack>

      <Box sx={{ px: { xs: 1.5, sm: 2 }, pt: 0.25, pb: 1.15 }}>
        <Typography
          component="h2"
          id={`feed-post-title-${post?.id}`}
          sx={{ m: 0, fontSize: { xs: '1.25rem', sm: '1.48rem' }, fontWeight: 750, lineHeight: 1.2, letterSpacing: '-0.025em', overflowWrap: 'anywhere', textWrap: 'pretty' }}
        >
          <Box
            component={detailView || !onOpen ? 'span' : 'button'}
            type={detailView || !onOpen ? undefined : 'button'}
            data-feed-post-open={detailView || !onOpen ? undefined : String(post?.id || '')}
            onClick={detailView || !onOpen ? undefined : openPost}
            sx={{
              display: 'inline',
              p: 0,
              border: 0,
              bgcolor: 'transparent',
              color: 'inherit',
              font: 'inherit',
              textAlign: 'inherit',
              cursor: detailView || !onOpen ? 'inherit' : 'pointer',
              '&:focus-visible': {
                outline: `2px solid ${theme.palette.primary.main}`,
                outlineOffset: '3px',
                borderRadius: '3px',
              },
            }}
          >
            {post?.title || 'Публикация'}
          </Box>
        </Typography>

        {contentExpanded && hasFullBody ? (
          <Box
            sx={{
              mt: 0.65,
              maxWidth: '70ch',
              fontSize: { xs: '0.95rem', sm: '0.97rem' },
              lineHeight: 1.5,
              overflowWrap: 'break-word',
              '& > :first-of-type': { mt: 0 },
              '& > :last-child': { mb: 0 },
              '& p': { my: 0.75 },
            }}
          >
            <MarkdownRenderer value={post.body} />
          </Box>
        ) : previewText ? (
          <Typography
            sx={{
              mt: 0.65,
              fontSize: { xs: '0.95rem', sm: '0.97rem' },
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'break-word',
              display: contentExpanded ? 'block' : '-webkit-box',
              WebkitLineClamp: contentExpanded ? 'unset' : 3,
              WebkitBoxOrient: contentExpanded ? 'unset' : 'vertical',
              overflow: contentExpanded ? 'visible' : 'hidden',
            }}
          >
            {previewText}
          </Typography>
        ) : null}

        {canExpand && !detailView ? (
          <Button
            onClick={toggleExpanded}
            size="small"
            color="inherit"
            sx={{
              mt: 0.15,
              p: 0,
              px: 1,
              ml: -1,
              minWidth: 0,
              minHeight: { xs: 44, sm: 32 },
              color: 'text.secondary',
              fontWeight: 600,
              fontSize: '0.9rem',
              textTransform: 'none',
              '&:hover': { bgcolor: 'transparent', color: 'primary.main' },
            }}
          >
            {expanded ? 'Свернуть' : 'Показать ещё'}
          </Button>
        ) : null}

        {contentExpanded && otherAttachments.length > 0 ? (
          <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap" sx={{ mt: 1 }}>
            {otherAttachments.map((attachment) => {
              const broken = failedAttachmentIds.has(String(attachment.id));
              return (
                <Button
                  key={attachment.id}
                  component={broken ? 'button' : 'a'}
                  href={broken ? undefined : buildAttachmentUrl?.(post.id, attachment.id)}
                  target={broken ? undefined : '_blank'}
                  rel={broken ? undefined : 'noreferrer'}
                  variant="outlined"
                  size="small"
                  disabled={broken}
                  startIcon={<AttachFileOutlinedIcon />}
                  sx={{ borderRadius: '10px', textTransform: 'none' }}
                >
                  {broken ? `${attachment.file_name || 'Файл'} — недоступен` : (attachment.file_name || 'Открыть файл')}
                </Button>
              );
            })}
          </Stack>
        ) : null}

        {!activeMedia && galleryItems.length > 0 ? (
          <Box
            role="img"
            aria-label={`Изображения к публикации «${post?.title || ''}» недоступны`}
            sx={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 0.75,
              py: 4,
              bgcolor: 'action.hover',
              color: 'text.secondary',
            }}
          >
            <AttachFileOutlinedIcon sx={{ fontSize: 28, opacity: 0.6 }} />
            <Typography variant="body2">Изображение недоступно</Typography>
          </Box>
        ) : null}

        {photoCount > 0 && (
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: photoCount === 1 ? '1fr' : photoCount === 2 ? '1fr 1fr' : '1.85fr 1fr',
              gridTemplateRows: photoCount > 2 ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)',
              gap: '4px',
              aspectRatio: { xs: '3 / 2', sm: '1.95 / 1' },
              mt: 1.25, mb: 1, overflow: 'hidden', borderRadius: '12px',
            }}
          >
            {visibleGalleryItems.slice(0, 3).map((photo, index) => (
              <Box
                key={photo.key}
                component="button"
                type="button"
                aria-haspopup="dialog"
                aria-label={`Увеличить фото ${index + 1} из ${photoCount}: ${post.title}`}
                onClick={() => {
                  setActiveMediaIndex(index);
                  setViewerOpen(true);
                }}
                sx={{
                  position: 'relative', p: 0, border: 0, minWidth: 0, overflow: 'hidden',
                  gridRow: !index && photoCount > 2 ? 'span 2' : 'auto',
                  bgcolor: ui.panelBg, color: '#fff', cursor: 'zoom-in',
                  '&:focus-visible::after': {
                    content: '""', position: 'absolute', inset: 3,
                    border: '2px solid white', boxShadow: '0 0 0 2px black',
                  },
                }}
              >
                <Box
                  component="img"
                  src={photo.url}
                  alt={`Иллюстрация к публикации «${post.title}»`}
                  loading="lazy"
                  onError={() => hideFailedPhoto(photo.key)}
                  sx={{ display: 'block', width: '100%', height: '100%', objectFit: photoCount === 1 ? 'contain' : 'cover' }}
                />
                {index === 2 && photoCount > 3 && (
                  <Typography component="span" sx={{
                    position: 'absolute', inset: 0, display: 'grid', placeItems: 'center',
                    bgcolor: 'rgba(7,25,46,0.58)', fontSize: '1.55rem', fontWeight: 700,
                  }}>
                    +{photoCount - 3}
                  </Typography>
                )}
                {photoCount === 1 && (
                  <ZoomInRoundedIcon sx={{ position: 'absolute', right: 10, top: 10, p: 0.5, boxSizing: 'content-box', bgcolor: 'rgba(15,17,20,0.72)', borderRadius: '50%' }} />
                )}
              </Box>
            ))}
          </Box>
        )}
        {viewerOpen && activeMedia && (
          <Dialog
            fullScreen
            open={viewerOpen}
            aria-label={`Фотографии: ${post.title}`}
            onClose={() => setViewerOpen(false)}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (visibleGalleryItems.length < 2 || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
              event.preventDefault();
              event.stopPropagation();
              if (event.key === 'ArrowLeft') showPreviousMedia();
              else showNextMedia();
            }}
            sx={{ '& .MuiDialog-paper': { bgcolor: '#101114', color: '#fff' } }}
          >
            <Stack direction="row" alignItems="center" spacing={1} sx={{ px: 1, py: 0.5 }}>
              <Typography noWrap sx={{ flex: 1 }}>{post.title}</Typography>
              {visibleGalleryItems.length > 1 && (
                <>
                  <IconButton color="inherit" aria-label="Предыдущее фото" onClick={showPreviousMedia}><ChevronLeftRoundedIcon /></IconButton>
                  <Typography aria-live="polite">{activeMediaIndex + 1}/{visibleGalleryItems.length}</Typography>
                  <IconButton color="inherit" aria-label="Следующее фото" onClick={showNextMedia}><ChevronRightRoundedIcon /></IconButton>
                </>
              )}
              <IconButton color="inherit" aria-label="Закрыть просмотр" onClick={() => setViewerOpen(false)}><CloseRoundedIcon /></IconButton>
            </Stack>
            <Box component="img" src={activeMedia.url} alt={`Фото ${activeMediaIndex + 1}: ${post.title}`}
              onError={() => hideFailedPhoto(activeMedia.key)}
              sx={{ flex: 1, minHeight: 0, width: '100%', objectFit: 'contain' }} />
          </Dialog>
        )}

        {post?.poll ? <FeedPoll poll={post.poll} preview={!onPollVote} onVote={(optionIds) => onPollVote?.(post, optionIds)} /> : null}

        {post?.is_ack_pending ? (
          <Button
            variant="outlined"
            color="success"
            startIcon={<TaskAltOutlinedIcon />}
            onClick={() => onAcknowledge?.(post)}
            sx={{ mt: 1, minHeight: 40, borderRadius: '10px', textTransform: 'none', fontWeight: 700 }}
          >
            Подтвердить ознакомление
          </Button>
        ) : null}

        {post?.tags?.length ? (
          <Stack direction="row" spacing={0.6} useFlexGap flexWrap="wrap" sx={{ mt: 1 }}>
            {(post?.tags || []).map((tag) => <Typography key={tag.id || tag.slug} component="span" color="text.secondary" sx={{ fontSize: '0.78rem' }}>#{tag.name}</Typography>)}
          </Stack>
        ) : null}

        {reactionGroups.length || onReaction ? (
          <>
            {reactionGroups.length > 0 && (
              <Stack
                direction="row"
                alignItems="center"
                spacing={0.5}
                useFlexGap
                flexWrap="nowrap"
                aria-label="Реакции на публикацию"
                sx={{ mt: 0.75, minWidth: 0, overflow: 'hidden' }}
              >
                {reactionGroups.map((reaction, index) => {
                  const selected = viewerReaction?.id === reaction.id;
                  const canReact = Boolean(onReaction);
                  const accessibleAction = canReact
                    ? `${selected ? 'Снять' : 'Поставить'} реакцию «${reaction.label}». Сейчас: ${reaction.count}`
                    : `${reaction.label}: ${reaction.count}. Показать сотрудников`;
                  return (
                    <Button
                      key={reaction.id}
                      color="inherit"
                      size="small"
                      aria-label={accessibleAction}
                      aria-pressed={canReact ? selected : undefined}
                      title={selected ? `${reaction.label} — ваша реакция` : reaction.label}
                      onClick={() => (canReact
                        ? onReaction(post, selected ? null : reaction.id)
                        : onOpenReactions?.(post, reaction.id))}
                      sx={{
                        display: {
                          xs: index < MOBILE_VISIBLE_REACTIONS ? 'inline-flex' : 'none',
                          sm: index < DESKTOP_VISIBLE_REACTIONS ? 'inline-flex' : 'none',
                        },
                        flex: '0 0 auto',
                        minWidth: { xs: 44, sm: 36 },
                        minHeight: { xs: 44, sm: 36 },
                        px: 0.8,
                        gap: 0.45,
                        borderRadius: '999px',
                        border: '1px solid',
                        borderColor: selected ? alpha(theme.palette.primary.main, 0.5) : 'transparent',
                        color: selected ? 'primary.main' : 'text.secondary',
                        bgcolor: selected
                          ? alpha(theme.palette.primary.main, ui.isDark ? 0.22 : 0.13)
                          : alpha(theme.palette.text.primary, ui.isDark ? 0.07 : 0.05),
                        fontSize: '0.8rem',
                        fontWeight: 700,
                        fontVariantNumeric: 'tabular-nums',
                        textTransform: 'none',
                        '&:hover': {
                          borderColor: alpha(theme.palette.primary.main, 0.42),
                          bgcolor: alpha(theme.palette.primary.main, ui.isDark ? 0.2 : 0.11),
                          color: 'primary.main',
                        },
                        '@media (prefers-reduced-motion: no-preference)': {
                          transition: 'color 120ms ease-out, background-color 120ms ease-out, border-color 120ms ease-out, transform 120ms ease-out',
                          '&:active': { transform: 'scale(0.96)' },
                        },
                      }}
                    >
                      <Box component="span" aria-hidden="true" sx={{ fontSize: 17, lineHeight: 1 }}>{reaction.emoji}</Box>
                      {reaction.count}
                    </Button>
                  );
                })}

                {reactionGroups.length > MOBILE_VISIBLE_REACTIONS && onOpenReactions ? (
                  <Button
                    color="inherit"
                    size="small"
                    aria-label={`Показать ещё ${reactionGroups.length - MOBILE_VISIBLE_REACTIONS} вида реакций`}
                    onClick={() => onOpenReactions(post, '')}
                    sx={{ display: { xs: 'inline-flex', sm: 'none' }, flex: '0 0 auto', minWidth: 44, minHeight: 44, px: 0.75, borderRadius: '999px', color: 'text.secondary', bgcolor: alpha(theme.palette.text.primary, ui.isDark ? 0.07 : 0.05), fontWeight: 700, textTransform: 'none' }}
                  >
                    +{reactionGroups.length - MOBILE_VISIBLE_REACTIONS}
                  </Button>
                ) : null}
                {reactionGroups.length > DESKTOP_VISIBLE_REACTIONS && onOpenReactions ? (
                  <Button
                    color="inherit"
                    size="small"
                    aria-label={`Показать ещё ${reactionGroups.length - DESKTOP_VISIBLE_REACTIONS} вид реакций`}
                    onClick={() => onOpenReactions(post, '')}
                    sx={{ display: { xs: 'none', sm: 'inline-flex' }, flex: '0 0 auto', minWidth: 36, minHeight: 36, px: 0.75, borderRadius: '999px', color: 'text.secondary', bgcolor: alpha(theme.palette.text.primary, ui.isDark ? 0.07 : 0.05), fontWeight: 700, textTransform: 'none' }}
                  >
                    +{reactionGroups.length - DESKTOP_VISIBLE_REACTIONS}
                  </Button>
                ) : null}

                {reactionPicker}

                {reactionGroups.length && onOpenReactions ? (
                  <Tooltip title="Кто отреагировал">
                    <IconButton
                      aria-label="Показать всех отреагировавших сотрудников"
                      onClick={() => onOpenReactions(post, '')}
                      sx={{ flex: '0 0 auto', width: { xs: 44, sm: 36 }, height: { xs: 44, sm: 36 }, color: 'text.secondary', '&:hover': { color: 'primary.main', bgcolor: alpha(theme.palette.primary.main, ui.isDark ? 0.16 : 0.08) } }}
                    >
                      <PeopleAltOutlinedIcon aria-hidden="true" sx={{ fontSize: 19 }} />
                    </IconButton>
                  </Tooltip>
                ) : null}
              </Stack>
            )}

            <Menu
              anchorEl={reactionAnchor}
              open={Boolean(reactionAnchor)}
              onClose={() => setReactionAnchor(null)}
              MenuListProps={{ 'aria-label': 'Выбор реакции на публикацию' }}
            >
              {FEED_REACTIONS.map((reaction) => (
                <MenuItem
                  key={reaction.id}
                  selected={post?.viewer_reaction === reaction.id}
                  onClick={() => {
                    setReactionAnchor(null);
                    onReaction?.(post, post?.viewer_reaction === reaction.id ? null : reaction.id);
                  }}
                >
                  <Box component="span" aria-hidden="true" sx={{ mr: 1, fontSize: 20 }}>{reaction.emoji}</Box>
                  {reaction.label}
                  {Number(post?.reaction_counts?.[reaction.id] || 0) ? ` · ${post.reaction_counts[reaction.id]}` : ''}
                </MenuItem>
              ))}
            </Menu>
          </>
        ) : null}

        <Stack
          direction="row"
          alignItems="center"
          spacing={{ xs: 1, sm: 1.5 }}
          sx={{ mt: 0.9, minHeight: 40 }}
        >
          {!reactionGroups.length && reactionPicker}
          {!onReaction && onLike ? (
            <Button
              aria-label={post?.viewer_has_liked ? 'Убрать отметку «Нравится»' : 'Поставить отметку «Нравится»'}
              aria-pressed={Boolean(post?.viewer_has_liked)}
              color="inherit"
              onClick={() => onLike(post)}
              sx={{
                ...actionButtonSx,
                color: post?.viewer_has_liked ? 'primary.main' : 'text.secondary',
                '&:hover': { color: 'error.main', bgcolor: alpha(theme.palette.error.main, ui.isDark ? 0.14 : 0.08) },
              }}
            >
              <FavoriteBorderRoundedIcon aria-hidden="true" sx={{ fontSize: '21px !important' }} />
            </Button>
          ) : null}
          <Button
            aria-label="Открыть комментарии"
            color="inherit"
            startIcon={<ChatBubbleOutlineRoundedIcon sx={{ fontSize: '20px !important' }} />}
            onClick={() => onComments?.(post)}
            sx={{
              ...actionButtonSx,
              '&:hover': { color: 'primary.main', bgcolor: alpha(theme.palette.primary.main, ui.isDark ? 0.14 : 0.08) },
            }}
          >
            {commentsCount > 0 ? commentsCount : null}
          </Button>
          <Tooltip title="Поделиться">
            <Button
              aria-label="Поделиться публикацией"
              color="inherit"
              startIcon={<ReplyRoundedIcon sx={{ fontSize: '22px !important', transform: 'scaleX(-1)' }} />}
              onClick={() => onShare?.(post)}
              sx={{
                ...actionButtonSx,
                '& .MuiButton-startIcon': { m: 0 },
                '&:hover': { color: 'primary.main', bgcolor: alpha(theme.palette.primary.main, ui.isDark ? 0.14 : 0.08) },
              }}
            />
          </Tooltip>
          {onBookmark ? <Tooltip title={post?.viewer_bookmarked ? 'Убрать из сохранённых' : 'Сохранить'}><IconButton aria-label={post?.viewer_bookmarked ? 'Убрать из сохранённых' : 'Сохранить публикацию'} aria-pressed={Boolean(post?.viewer_bookmarked)} onClick={() => onBookmark(post)} sx={{ width: 40, height: 40, color: post?.viewer_bookmarked ? 'primary.main' : 'text.secondary' }}>{post?.viewer_bookmarked ? <BookmarkRoundedIcon /> : <BookmarkBorderRoundedIcon />}</IconButton></Tooltip> : null}
        </Stack>
      </Box>
    </Card>
  );
}
