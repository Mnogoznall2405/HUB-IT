import { useEffect, useRef, useState } from 'react';
import { Box, Button, ButtonBase, CircularProgress, Dialog, IconButton, InputBase, Stack, Typography } from '@mui/material';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import CalendarTodayOutlinedIcon from '@mui/icons-material/CalendarTodayOutlined';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import { ConversationAvatar } from './ChatCommon';
import { SearchResultCard } from './ChatDialogsPrimitives';
import ChatSearchFilters, { isMultiUserConversation } from './ChatSearchFilters';
import ChatTelegramCalendar from './ChatTelegramCalendar';
import { hasSearchFilters } from './useChatMessageSearch';

const MESSAGE_PLURALS = new Intl.PluralRules('ru');
const MESSAGE_COUNT = new Intl.NumberFormat('ru');
const MESSAGE_FORMS = { one: 'сообщение', few: 'сообщения', many: 'сообщений', other: 'сообщений' };

export default function ChatMessageSearchSidebar({
  conversation, ui, query, filters, results, total, loading, hasMore,
  onQuery, onFilters, onResult, onLoadMore, onClose,
}) {
  const [showFilters, setShowFilters] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const inputRef = useRef(null);
  const active = Boolean(query.trim()) || hasSearchFilters(filters);
  const countText = total != null && active
    ? `Найдено ${MESSAGE_COUNT.format(total)} ${MESSAGE_FORMS[MESSAGE_PLURALS.select(total)]}`
    : '';
  const isMultiUser = isMultiUserConversation(conversation);
  const conversationId = String(conversation?.id || '').trim();
  const filterProps = {
    'aria-expanded': showFilters,
    'aria-controls': showFilters ? 'chat-sidebar-search-filters' : undefined,
    onClick: () => setShowFilters((open) => !open),
  };

  const closeCalendar = () => setCalendarOpen(false);
  // После «Применить» чат переходит к сообщениям выбранного периода, как
  // jump-to-date в telegram: ждём свежие результаты и открываем самое раннее.
  const jumpBaselineRef = useRef(null);
  const [pendingJump, setPendingJump] = useState(false);
  const handlePickRange = (fromIso, toIso) => {
    jumpBaselineRef.current = results;
    setPendingJump(true);
    onFilters?.({ createdFrom: fromIso, createdTo: toIso });
    closeCalendar();
  };
  useEffect(() => {
    if (!pendingJump || results === jumpBaselineRef.current) return;
    setPendingJump(false);
    if (results?.length) onResult?.(results[results.length - 1]);
  }, [pendingJump, results, onResult]);

  return (
    <Stack
      component="aside"
      aria-label="Поиск по сообщениям"
      data-testid="chat-message-search-sidebar"
      sx={{ width: '100%', minWidth: 0, minHeight: 0, overflow: 'hidden', bgcolor: ui.panelBg, color: ui.textPrimary, borderRight: `1px solid ${ui.borderSoft}` }}
    >
      <Stack direction="row" alignItems="center" sx={{ mx: 1.75, my: 1.15, pl: 1.5, borderRadius: 999, bgcolor: ui.surfaceMuted || ui.composerInputBg }}>
        <InputBase
          autoFocus
          inputRef={inputRef}
          placeholder="Поиск"
          inputProps={{ 'aria-label': 'Текст сообщения' }}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          sx={{ flex: 1, minWidth: 0, color: 'inherit', fontSize: 14 }}
        />
        {query ? (
          <IconButton aria-label="Очистить поиск" onClick={() => { onQuery(''); inputRef.current?.focus(); }} sx={{ width: 36, height: 36, color: ui.textSecondary }}>
            <CloseRoundedIcon sx={{ fontSize: 18 }} />
          </IconButton>
        ) : (
          <IconButton
            aria-label="Календарь поиска"
            data-testid="chat-search-calendar-open"
            onClick={() => setCalendarOpen(true)}
            sx={{ width: 36, height: 36, color: hasSearchFilters(filters) ? ui.accentText : ui.textSecondary }}
          >
            <CalendarTodayOutlinedIcon sx={{ fontSize: 17 }} />
          </IconButton>
        )}
      </Stack>
      {/* Как в telegram desktop: календарь — модальный бокс по центру окна с затемнением, а не поповер у кнопки. */}
      <Dialog
        open={calendarOpen}
        onClose={closeCalendar}
        data-testid="chat-search-calendar-dialog"
        PaperProps={{
          sx: {
            m: 0,
            borderRadius: '12px',
            bgcolor: ui?.panelBg || undefined,
            border: `1px solid ${ui?.borderSoft || 'transparent'}`,
            boxShadow: ui?.shadowStrong || undefined,
            backgroundImage: 'none',
          },
        }}
      >
        {calendarOpen ? (
          <ChatTelegramCalendar
            ui={ui}
            selectedFrom={filters?.createdFrom || ''}
            selectedTo={filters?.createdTo || ''}
            conversationId={conversationId}
            onPickRange={handlePickRange}
            onClose={closeCalendar}
          />
        ) : null}
      </Dialog>
      <Typography sx={{ px: 1.5, py: 0.5, fontSize: 12, color: ui.textSecondary, bgcolor: ui.surfaceMuted }}>
        Область поиска
      </Typography>
      <Stack direction="row" alignItems="center" sx={{ minHeight: 38, borderBottom: `1px solid ${ui.borderSoft}` }}>
        {isMultiUser ? (
          <ButtonBase {...filterProps} aria-label="Этот чат — фильтры поиска" sx={{ flex: 1, minHeight: 38, justifyContent: 'flex-start', gap: 1, px: 1.5 }}>
            <Box aria-hidden="true"><ConversationAvatar conversation={conversation} size={28} /></Box>
            <Typography component="span" sx={{ fontSize: 13, fontWeight: 700 }} noWrap>Этот чат</Typography>
            <ExpandMoreRoundedIcon sx={{ fontSize: 16, color: hasSearchFilters(filters) ? ui.accentText : ui.textSecondary }} />
          </ButtonBase>
        ) : (
          <Stack direction="row" alignItems="center" spacing={1} sx={{ flex: 1, minHeight: 38, px: 1.5, minWidth: 0 }}>
            <Box aria-hidden="true"><ConversationAvatar conversation={conversation} size={28} /></Box>
            <Typography component="span" sx={{ fontSize: 13, fontWeight: 700 }} noWrap>Этот чат</Typography>
          </Stack>
        )}
        <IconButton aria-label="Закрыть поиск" onClick={onClose} sx={{ width: 38, height: 38, color: ui.textSecondary }}>
          <CloseRoundedIcon sx={{ fontSize: 19 }} />
        </IconButton>
      </Stack>
      {showFilters && isMultiUser ? (
        <Box id="chat-sidebar-search-filters" sx={{ px: 1.25, py: 1 }}>
          <ChatSearchFilters conversation={conversation} open ui={ui} filters={filters} onChange={onFilters} />
        </Box>
      ) : null}
      <Box role="status" sx={countText ? { px: 1.5, py: 0.5, fontSize: 12, color: ui.textSecondary, bgcolor: ui.surfaceMuted } : undefined}>
        {countText}
      </Box>
      <Stack sx={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
        {!results.length ? (
          <Stack role="status" alignItems="center" spacing={1.5} sx={{ pt: 7, color: ui.textSecondary, textAlign: 'center' }}>
            {loading ? <CircularProgress size={24} aria-label="Поиск сообщений" /> : <>
              <SearchRoundedIcon aria-hidden sx={{ fontSize: 58, opacity: 0.65 }} />
              <Typography variant="body2">{active ? 'Совпадения не найдены' : 'Поиск по сообщениям'}</Typography>
            </>}
          </Stack>
        ) : null}
        {results.map((item) => <SearchResultCard key={item.id} item={item} ui={ui} query={query} onOpen={onResult} compact />)}
        {hasMore ? <Button size="small" disabled={loading} onClick={onLoadMore}>Показать ещё</Button> : null}
      </Stack>
    </Stack>
  );
}
