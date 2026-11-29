// Подсказки стикеров над композером: по эмодзи предлагает стикеры
// из «недавних», «избранных» и наборов. Данные и поисковый индекс —
// из единого scoped store (lib/chatStickerStore): каталог грузится
// лениво по первому эмодзи-токену и разделяется с вкладкой стикеров.
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Box } from '@mui/material';
import { alpha } from '@mui/material/styles';

import {
  ensureChatStickerData,
  getStickerSearchIndex,
  peekStickerScopeRecord,
  rememberRecentSticker,
  subscribeChatStickerStore,
} from '../../lib/chatStickerStore';
import {
  getEmojiKeywordIndexVersion,
  subscribeEmojiKeywordIndex,
} from '../../lib/chat/emojiKeywordIndex';
import ChatStickerThumbnail from './ChatStickerThumbnail';
import {
  collectStickerSuggestions,
  readStickerSuggestionsEnabled,
  STICKER_SUGGESTIONS_EVENT,
} from './stickerSearchIndex';

const SUGGESTION_LIMIT = 12;
const GRID_SUGGESTION_LIMIT = 72;
const THUMB_SIZE = 40;
const BUTTON_SIZE = 46;
const EMPTY_SEARCH_INDEX = [];

const ChatStickerSuggestions = memo(forwardRef(function ChatStickerSuggestions({
  theme,
  ui,
  compactMobile = false,
  grid = false,
  compactWithPicker = false,
  surfaceColor,
  listId,
  onStateChange,
  matchedEmoji: emojiToken = '',
  onSendSticker,
  currentUserId = null,
  onStickerSent,
  // The legacy inline strip stays hidden while its picker is open.
  pickerOpen = false,
}, ref) {
  const stickerScope = useMemo(() => ({ userId: currentUserId }), [currentUserId]);
  // Узкая подписка: dv растёт только при смене массивов данных — статусные
  // флипы загрузки (loading/error) полосу не перерендеривают.
  const stickerDataVersion = useSyncExternalStore(
    subscribeChatStickerStore,
    useCallback(() => peekStickerScopeRecord(stickerScope).dv, [stickerScope]),
  );
  const scopeKey = peekStickerScopeRecord(stickerScope).key;
  const [enabled, setEnabled] = useState(() => readStickerSuggestionsEnabled());
  // Dismissed-токен: Esc прячет полосу, пока токен не исчез/не сменился.
  const [dismissedToken, setDismissedToken] = useState('');
  // -1 — фокус в тексте; ↑ переносит выбор на полосу (как в TDesktop).
  const [activeIndex, setActiveIndex] = useState(-1);
  const listRef = useRef(null);
  const sendingRef = useRef(new Set());

  useEffect(() => {
    const syncSetting = () => setEnabled(readStickerSuggestionsEnabled());
    window.addEventListener(STICKER_SUGGESTIONS_EVENT, syncSetting);
    return () => window.removeEventListener(STICKER_SUGGESTIONS_EVENT, syncSetting);
  }, []);

  // Ленивая загрузка каталога: запрос идёт только при включённой
  // настройке и появившемся первом эмодзи-токене. Каталог привязан к
  // scope — смена аккаунта перечитывает его через новый ключ.
  useEffect(() => {
    if (!enabled || !emojiToken || pickerOpen || typeof onSendSticker !== 'function') return;
    ensureChatStickerData(stickerScope);
  }, [enabled, emojiToken, onSendSticker, pickerOpen, stickerScope]);

  useEffect(() => {
    setDismissedToken('');
    setActiveIndex(-1);
  }, [emojiToken]);

  // Версия CLDR-словаря — второй (после dv) триггер пересчёта: lazy-чанк
  // ключевых слов приезжает позже первой сборки индекса, и store
  // перестраивает его с полным словарём (issue #82). Без подписки
  // обновление доехало бы только со следующим keystroke пользователя.
  const emojiKeywordsVersion = useSyncExternalStore(
    subscribeEmojiKeywordIndex,
    getEmojiKeywordIndexVersion,
  );
  // Стабильный индекс из store: строится один раз на поколение данных и
  // разделяется с вкладкой. Работа на каждый токен — только дешёвый
  // lookup по готовому индексу. stickerDataVersion — триггер пересчёта
  // при смене данных scope.
  const searchIndex = useMemo(
    () => (emojiToken ? getStickerSearchIndex(scopeKey) : EMPTY_SEARCH_INDEX),
    [emojiToken, scopeKey, stickerDataVersion, emojiKeywordsVersion],
  );
  const suggestions = useMemo(
    () => collectStickerSuggestions(
      searchIndex, emojiToken, grid ? GRID_SUGGESTION_LIMIT : SUGGESTION_LIMIT, { wholeTags: grid },
    ),
    [grid, searchIndex, emojiToken],
  );

  const visible = enabled
    && !pickerOpen
    && Boolean(emojiToken)
    && typeof onSendSticker === 'function'
    && suggestions.length > 0
    && dismissedToken !== emojiToken;
  const selectedIndex = Math.min(activeIndex, suggestions.length - 1);
  const activeId = visible && listId && selectedIndex >= 0 ? `${listId}-${selectedIndex}` : undefined;
  const hintId = listId ? `${listId}-hint` : undefined;

  useEffect(() => {
    onStateChange?.(visible ? { listId, activeId, hintId } : null);
  }, [activeId, hintId, listId, onStateChange, visible]);

  useEffect(() => () => onStateChange?.(null), [onStateChange]);

  const sendSuggestion = useCallback(async (sticker) => {
    const stickerId = String(sticker?.id || '').trim();
    if (!stickerId || sendingRef.current.has(stickerId)) return;
    sendingRef.current.add(stickerId);
    try {
      const sent = await onSendSticker?.(sticker);
      if (sent === false) return;
      // «Недавние» — через store: вкладка стикеров (и поповер, и док)
      // видит обновление без событий и повторных чтений localStorage.
      rememberRecentSticker(scopeKey, stickerId);
      setActiveIndex(-1);
      onStickerSent?.();
    } finally {
      sendingRef.current.delete(stickerId);
    }
  }, [onSendSticker, scopeKey, onStickerSent]);

  // Focus stays in the textarea; arrows move the active sticker.
  useImperativeHandle(ref, () => ({
    handleComposerKey: (event) => {
      if (!visible) return false;
      if (grid && (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)) return false;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setDismissedToken(emojiToken);
        setActiveIndex(-1);
        return true;
      }
      if (activeIndex < 0) {
        if (event.key !== 'ArrowUp') return false;
        event.preventDefault();
        setActiveIndex(0);
        return true;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        setActiveIndex((current) => Math.min(suggestions.length - 1, current + 1));
        return true;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setActiveIndex((current) => Math.max(0, current - 1));
        return true;
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        if (!grid) {
          if (event.key === 'ArrowDown') setActiveIndex(-1);
          return true;
        }
        const tiles = listRef.current?.children;
        let columns = 1;
        while (tiles && columns < tiles.length && tiles[columns].offsetTop === tiles[0].offsetTop) columns += 1;
        if (event.key === 'ArrowUp') {
          if (selectedIndex >= columns) setActiveIndex(selectedIndex - columns);
        } else {
          const next = selectedIndex + columns;
          setActiveIndex(next < suggestions.length ? next : -1);
        }
        return true;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const sticker = suggestions[selectedIndex];
        if (sticker) void sendSuggestion(sticker);
        return true;
      }
      return false;
    },
  }), [visible, grid, emojiToken, activeIndex, selectedIndex, suggestions, sendSuggestion]);

  useEffect(() => {
    if (activeIndex < 0) return;
    listRef.current
      ?.querySelector('[data-suggestion-active="true"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeIndex, visible]);

  if (!visible) return null;

  const accent = ui.accentText || theme.palette.primary.main;

  return (
    <Box
      ref={listRef}
      id={listId}
      data-testid="chat-sticker-suggestions"
      role="listbox"
      aria-label="Подходящие стикеры"
      sx={{
        ...(grid ? {
          ...(compactMobile ? { position: 'absolute', bottom: '100%', insetInline: 0, zIndex: 1 } : {}),
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, 64px)',
          boxSizing: 'border-box',
          maxHeight: compactWithPicker ? 'min(142px, 19dvh)' : 'min(204px, 34dvh)',
          overflowX: 'hidden',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          scrollbarGutter: 'stable',
          px: compactMobile ? 0.75 : 1.5,
          py: 0.5,
        } : {
          mt: compactMobile ? 0.8 : 1,
          mb: 0.75,
          display: 'flex',
          alignItems: 'center',
          gap: 0.4,
          overflowX: 'auto',
          overscrollBehaviorInline: 'contain',
          scrollbarWidth: 'none',
          '&::-webkit-scrollbar': { display: 'none' },
          p: 0.4,
        }),
        borderRadius: grid ? '12px 12px 0 0' : compactMobile ? 3 : 2,
        border: grid ? 'none' : `1px solid ${ui.borderSoft || theme.palette.divider}`,
        bgcolor: grid && surfaceColor
          ? surfaceColor
          : alpha(ui.composerDockBg || ui.composerBg || theme.palette.background.paper, 0.96),
        boxShadow: grid && !compactMobile ? 'none' : theme.palette.mode === 'dark'
          ? '0 14px 32px rgba(0,0,0,0.28)'
          : '0 14px 32px rgba(15,23,42,0.14)',
      }}
    >
      {suggestions.map((sticker, index) => (
        <Box
          key={String(sticker.id)}
          component="button"
          type="button"
          role="option"
          id={listId ? `${listId}-${index}` : undefined}
          aria-selected={index === selectedIndex}
          data-suggestion-active={index === selectedIndex ? 'true' : undefined}
          aria-label={`Отправить стикер ${sticker.emoji || ''}`.trim() + (grid ? `, ${index + 1} из ${suggestions.length}` : '')}
          tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void sendSuggestion(sticker)}
          sx={{
            width: grid ? '100%' : BUTTON_SIZE,
            height: grid ? 64 : BUTTON_SIZE,
            flexShrink: 0,
            display: 'grid',
            placeItems: 'center',
            p: 0.2,
            border: 'none',
            borderRadius: 1.5,
            bgcolor: index === selectedIndex ? alpha(accent, 0.18) : 'transparent',
            cursor: 'pointer',
            '&:hover': { bgcolor: alpha(accent, 0.1) },
            '@media (prefers-reduced-motion: no-preference)': {
              transition: 'background-color 100ms ease, transform 100ms ease',
              '&:active': { transform: 'scale(0.94)' },
            },
          }}
        >
          <ChatStickerThumbnail sticker={sticker} size={grid ? 56 : THUMB_SIZE} staticOnly />
        </Box>
      ))}
    </Box>
  );
}));

export default ChatStickerSuggestions;
