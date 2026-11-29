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
const THUMB_SIZE = 40;
const BUTTON_SIZE = 46;
const EMPTY_SEARCH_INDEX = [];

const ChatStickerSuggestions = memo(forwardRef(function ChatStickerSuggestions({
  theme,
  ui,
  compactMobile = false,
  floating = false,
  listId,
  onStateChange,
  matchedEmoji: emojiToken = '',
  onSendSticker,
  currentUserId = null,
  onStickerSent,
  // Открытый поповер/док эмодзи — сам полная поверхность стикеров:
  // полоса подсказок тогда не показывается, каталог не грузится и Escape
  // не перехватывается (он закрывает панель).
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
  // scope — смена аккаунта перечитывает его через новый ключ. Открытая
  // панель эмодзи/стикеров подавляет и запрос, и полосу.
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
    () => collectStickerSuggestions(searchIndex, emojiToken, SUGGESTION_LIMIT),
    [searchIndex, emojiToken],
  );

  const visible = enabled
    && !pickerOpen
    && Boolean(emojiToken)
    && typeof onSendSticker === 'function'
    && suggestions.length > 0
    && dismissedToken !== emojiToken;
  const columns = Math.min(compactMobile ? 4 : 6, suggestions.length);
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
      if (floating && (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)) return false;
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
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (floating && selectedIndex >= columns) setActiveIndex(selectedIndex - columns);
        return true;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const next = selectedIndex + columns;
        setActiveIndex(floating && next < suggestions.length ? next : -1);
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
  }), [visible, floating, emojiToken, activeIndex, columns, selectedIndex, suggestions, sendSuggestion]);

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
        ...(floating ? {
          position: 'absolute',
          bottom: 'calc(100% + 4px)',
          insetInlineStart: '12px',
          zIndex: 1,
          display: 'grid',
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
          width: `min(calc(100% - 24px), ${columns * 64 + 10}px)`,
          boxSizing: 'border-box',
          maxHeight: 'min(216px, 40dvh)',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
          p: 0.5,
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
        borderRadius: compactMobile ? 3 : 2,
        border: `1px solid ${ui.borderSoft || theme.palette.divider}`,
        bgcolor: alpha(ui.composerDockBg || ui.composerBg || theme.palette.background.paper, 0.96),
        boxShadow: theme.palette.mode === 'dark'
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
          aria-label={`Отправить стикер ${sticker.emoji || ''}`.trim()}
          tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void sendSuggestion(sticker)}
          sx={{
            width: floating ? '100%' : BUTTON_SIZE,
            height: floating ? 64 : BUTTON_SIZE,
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
          <ChatStickerThumbnail sticker={sticker} size={floating ? 50 : THUMB_SIZE} staticOnly />
        </Box>
      ))}
    </Box>
  );
}));

export default ChatStickerSuggestions;
