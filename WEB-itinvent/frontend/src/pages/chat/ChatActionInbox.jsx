import { Box, Button, CircularProgress, IconButton, Stack, Typography } from '@mui/material';
import ArrowBackRoundedIcon from '@mui/icons-material/ArrowBackRounded';

import { AiActionCard } from '../../components/chat/ChatBubble';
import { HUB_CONFIRMATIONS_TITLE } from '../../components/chat/chatHelpers';

// A card link can point to an older conversation, not the one /open returns
// today. Keep its original message IDs and handlers, without mounting chat
// history, the bot picker, composer or conversational follow-up prompts.
export default function ChatActionInbox({ shell, thread, requestedMessageId }) {
  const { theme, ui, isMobile, isPhone } = shell;
  const {
    messages, messagesLoading, threadLoadError, retryThreadLoad,
    threadScrollRef, threadContentRef, handleThreadScroll, bottomRef,
    openMobileInboxView, mobileBackLabel, highlightedMessageId, getReadTargetRef,
    showOlderHistoryControl, loadingOlder, loadOlderMessages, messagesHasNewer, showJumpToLatest, jumpToLatest,
    confirmAiAction, cancelAiAction, editAiAction,
  } = thread;
  const entries = (messages || []).filter((message) => (
    (!requestedMessageId || message?.id === requestedMessageId)
    && !message?.is_deleted && message?.action_card?.id && message.action_card.action_type !== 'ai.choice.reply'
  ));

  return (
    <Stack component="section" aria-label={HUB_CONFIRMATIONS_TITLE}
      sx={{ flex: 1, height: '100%', minWidth: 0, minHeight: 0, bgcolor: ui.threadBg }}>
      <Stack direction="row" alignItems="center" className="chat-safe-top"
        sx={{ px: isMobile ? 1 : 2, minHeight: 56, bgcolor: ui.panelBg, borderBottom: `1px solid ${ui.borderSoft}` }}>
        {isMobile && (
          <IconButton aria-label={mobileBackLabel || 'Назад'} onClick={openMobileInboxView}>
            <ArrowBackRoundedIcon />
          </IconButton>
        )}
        <Typography component="h2" variant="subtitle1" fontWeight={700}>{HUB_CONFIRMATIONS_TITLE}</Typography>
      </Stack>
      <Box ref={threadScrollRef} onScroll={handleThreadScroll} data-testid="chat-thread-scroll"
        sx={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
        <Stack ref={threadContentRef} sx={{ maxWidth: 768, mx: 'auto', p: isPhone ? 1 : 2, overflowWrap: 'anywhere' }}>
          {threadLoadError ? (
            <Button onClick={() => retryThreadLoad()}>Не удалось загрузить подтверждения. Повторить</Button>
          ) : messagesLoading ? (
            <CircularProgress aria-label="Загрузка подтверждений" sx={{ mx: 'auto' }} />
          ) : (
            <>
              {!requestedMessageId && showOlderHistoryControl && (
                <Button disabled={loadingOlder} onClick={() => loadOlderMessages()}>Загрузить предыдущие</Button>
              )}
              {!entries.length && (
                <Typography role="status" align="center" color="text.secondary">
                  {requestedMessageId ? 'Карточка по этой ссылке недоступна.' : 'Здесь пока нет карточек действий.'}
                </Typography>
              )}
              {entries.map((message) => (
                <Box key={message.id} ref={getReadTargetRef?.(message.id)}
                  data-message-id={message.id} data-chat-message-id={message.id}
                  sx={{ bgcolor: highlightedMessageId === message.id ? ui.accentSoft : undefined }}>
                  <AiActionCard actionCard={message.action_card} message={message}
                    theme={theme} ui={ui} compactMobile={isPhone}
                    onConfirmAction={confirmAiAction} onCancelAction={cancelAiAction} onEditAction={editAiAction} />
                </Box>
              ))}
            </>
          )}
          <div ref={bottomRef} />
        </Stack>
      </Box>
      {!requestedMessageId && (messagesHasNewer || showJumpToLatest) && (
        <Button onClick={() => jumpToLatest()}>К последним карточкам</Button>
      )}
    </Stack>
  );
}
