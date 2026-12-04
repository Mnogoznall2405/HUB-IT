import { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, CircularProgress, IconButton, InputBase, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import FavoriteBorderRoundedIcon from '@mui/icons-material/FavoriteBorderRounded';
import FavoriteRoundedIcon from '@mui/icons-material/FavoriteRounded';
import SearchRoundedIcon from '@mui/icons-material/SearchRounded';
import ThumbUpOutlinedIcon from '@mui/icons-material/ThumbUpOutlined';
import { ChatEmojiImage } from './ChatEmoji';
import { emojiToUnified, splitEmojiText } from '../../lib/chat/emojiImages';
import { ensureEmojiKeywordIndex, normalizeEmojiKey, peekEmojiKeywordIndex, searchEmojiKeywords } from '../../lib/chat/emojiKeywordIndex';
import { ensureEmojiSpriteStyles, getSpriteAwareEmojiUrl } from '../../lib/chat/emojiSpriteAtlas';
import EMOJI_ALIASES from '../../lib/chat/stickerEmojiSynonyms.json';

ensureEmojiSpriteStyles();

const EmojiPicker = memo(lazy(() => import('emoji-picker-react')));
const PREVIEW_CONFIG = { showPreview: false };
const FAVORITES_EVENT = 'chat-emoji-favorites-changed';
const EMOJI_SIZE = 24;
const EMOJI_PADDING = 6;
const EMOJI_CELL_WIDTH = EMOJI_SIZE + EMOJI_PADDING * 2;
const DOCK_GRID_GUTTER = 24;
const CATEGORIES = [
  { category: 'suggested', name: 'Недавние' },
  { category: 'smileys_people', name: 'Смайлы и люди' },
  { category: 'animals_nature', name: 'Животные' },
  { category: 'food_drink', name: 'Еда' },
  { category: 'travel_places', name: 'Путешествия' },
  { category: 'activities', name: 'Активности' },
  { category: 'objects', name: 'Объекты' },
  { category: 'symbols', name: 'Символы' },
  { category: 'flags', name: 'Флаги' },
];

function readFavorites(key) {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) || '[]');
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, 100) : [];
  } catch {
    return [];
  }
}

function searchPanelEmojis(index, query) {
  if (!query) return [];
  const parts = splitEmojiText(query, { acceptUnqualified: true });
  if (parts.every(({ type, value }) => type === 'emoji' || !value.trim())) {
    return [...new Map(parts.filter(({ type }) => type === 'emoji').map(({ value }) => {
      const emojiNorm = normalizeEmojiKey(value);
      return [emojiNorm, { emoji: value, emojiNorm, label: index?.entryByNorm.get(emojiNorm)?.label }];
    })).values()];
  }
  const normalized = query.toLowerCase().replaceAll('ё', 'е');
  const words = normalized.split(/[\s_]+/);
  const matches = searchEmojiKeywords(index, words.join('_'), 96);
  const matchesWords = (keywords) => {
    const tags = keywords.split(' ');
    return words.every((word) => tags.some((tag) => tag.startsWith(word)));
  };
  const aliases = Object.entries(EMOJI_ALIASES).flatMap(([emoji, keywords]) => {
    if (!matchesWords(keywords.replaceAll('ё', 'е'))) return [];
    const emojiNorm = normalizeEmojiKey(emoji);
    return [index?.entryByNorm.get(emojiNorm) || { emoji, emojiNorm }];
  });
  const phrases = words.length > 1 && index
    ? index.entries.filter(({ keywords }) => matchesWords(keywords))
    : [];
  const distinct = new Map();
  for (const entry of [...matches, ...aliases, ...phrases]) {
    if (!distinct.has(entry.emojiNorm)) distinct.set(entry.emojiNorm, entry);
    if (distinct.size === 96) break;
  }
  return [...distinct.values()];
}

const ChatUnicodeEmojiTab = memo(function ChatUnicodeEmojiTab({ theme, ui, currentUserId, onInsertEmoji, visible, desktopDocked }) {
  const storageKey = `hubit.chat.emoji-favorites.v1:${currentUserId ?? 'device'}`;
  const [favorites, setFavorites] = useState(() => readFavorites(storageKey));
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState('browse');
  const [index, setIndex] = useState(peekEmojiKeywordIndex);
  const [searchFailed, setSearchFailed] = useState(false);
  const searchRef = useRef(null);
  const resultsRef = useRef(null);
  const pickerRef = useRef(null);
  const [dockColumns, setDockColumns] = useState(0);
  const search = query.trim();
  const accent = ui.accentText || theme.palette.primary.main;
  const panelBg = ui.composerBg || ui.panelBg || theme.palette.background.paper;
  const favoriteKeys = useMemo(() => new Set(favorites.map(normalizeEmojiKey)), [favorites]);
  const edit = mode === 'edit';
  const favoriteSelector = useMemo(() => favorites.map((emoji) => (
    `.epr-emoji[data-unified="${emojiToUnified(emoji)}"]`
  )).join(', '), [favorites]);
  const showFavorites = mode === 'favorites';
  const showResults = showFavorites || Boolean(search);
  const matches = useMemo(() => searchPanelEmojis(index, search), [index, search]);
  const results = showFavorites ? favorites.map((emoji) => {
    const emojiNorm = normalizeEmojiKey(emoji);
    return { emoji, emojiNorm, label: index?.entryByNorm.get(emojiNorm)?.label };
  }) : matches;

  useLayoutEffect(() => {
    if (!desktopDocked || showResults || !pickerRef.current) return undefined;
    const picker = pickerRef.current;
    const measure = () => {
      if (picker.clientWidth > 0) {
        setDockColumns(Math.max(1, Math.floor((picker.clientWidth - DOCK_GRID_GUTTER) / EMOJI_CELL_WIDTH)));
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(picker);
    return () => observer.disconnect();
  }, [desktopDocked, showResults]);

  useEffect(() => {
    const syncFavorites = (event) => {
      if ((event.key ?? event.detail) === storageKey) setFavorites(readFavorites(storageKey));
    };
    window.addEventListener(FAVORITES_EVENT, syncFavorites);
    window.addEventListener('storage', syncFavorites);
    return () => {
      window.removeEventListener(FAVORITES_EVENT, syncFavorites);
      window.removeEventListener('storage', syncFavorites);
    };
  }, [storageKey]);

  useEffect(() => {
    if (!visible || index) return undefined;
    let disposed = false;
    setSearchFailed(false);
    ensureEmojiKeywordIndex().then((loaded) => {
      if (disposed) return;
      if (loaded) setIndex(loaded);
      else setSearchFailed(true);
    });
    return () => { disposed = true; };
  }, [index, search, visible]);

  const pickEmoji = useCallback((emoji) => {
    if (!emoji) return;
    if (!edit) {
      onInsertEmoji?.(emoji);
      return;
    }
    const key = normalizeEmojiKey(emoji);
    const remaining = favorites.filter((item) => normalizeEmojiKey(item) !== key);
    const next = (remaining.length === favorites.length ? [emoji, ...favorites] : remaining).slice(0, 100);
    setFavorites(next);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent(FAVORITES_EVENT, { detail: storageKey }));
    } catch {
      // Keep the in-memory selection when browser storage is unavailable.
    }
  }, [edit, favorites, onInsertEmoji, storageKey]);
  const handleEmojiClick = useCallback(({ emoji }) => pickEmoji(emoji), [pickEmoji]);

  return (
    <Box sx={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', flexShrink: 0, gap: 0.25, mx: 1.25, my: 1, px: 0.75,
        bgcolor: alpha(theme.palette.text.primary, 0.07), borderRadius: '10px' }}>
        <SearchRoundedIcon aria-hidden sx={{ fontSize: 18, mx: 0.4, color: 'text.secondary' }} />
        <InputBase
          inputRef={searchRef}
          placeholder="Поиск"
          value={query}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' || !search) return;
            const result = resultsRef.current?.querySelector('button');
            if (result) {
              event.preventDefault();
              result.focus();
            }
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            if (showFavorites) setMode('browse');
          }}
          inputProps={{ 'aria-label': 'Поиск эмодзи', 'data-testid': 'chat-emoji-search', maxLength: 80, autoComplete: 'off' }}
          sx={{ minWidth: 0, flex: 1, minHeight: 34, fontSize: { xs: 16, sm: 13 } }}
        />
        {query && (
          <IconButton size="small" aria-label="Очистить поиск эмодзи" onClick={() => { setQuery(''); searchRef.current?.focus(); }} sx={{ width: 32, height: 32 }}>
            <CloseRoundedIcon fontSize="small" />
          </IconButton>
        )}
        <IconButton
          size="small"
          aria-label="Избранные эмодзи"
          aria-pressed={showFavorites}
          onClick={() => { setQuery(''); setMode(showFavorites ? 'browse' : 'favorites'); }}
          sx={{ width: 34, height: 34, color: showFavorites ? accent : 'text.secondary' }}
        >
          {showFavorites ? <FavoriteRoundedIcon fontSize="small" /> : <FavoriteBorderRoundedIcon fontSize="small" />}
        </IconButton>
        {!query && !showFavorites && (
          <>
            <IconButton size="small" aria-label="Найти эмодзи «палец вверх»" onClick={() => setQuery('палец вверх')} sx={{ width: 32, height: 32 }}>
              <ThumbUpOutlinedIcon fontSize="small" />
            </IconButton>
            <IconButton size="small" aria-label="Найти эмодзи «праздник»" onClick={() => setQuery('праздник')} sx={{ width: 32, height: 32 }}>
              <ChatEmojiImage emoji={'\u{1F389}'} size={17} />
            </IconButton>
          </>
        )}
      </Box>
      {(showFavorites || edit) && (
        <Box sx={{ px: 1.5, pb: 0.5, display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <Typography variant="caption" color="text.secondary" sx={{ flex: 1 }}>
            {edit ? 'Выбирайте эмодзи, чтобы добавить или убрать' : 'Избранное'}
          </Typography>
          <Button size="small" onClick={() => { setMode(edit ? 'favorites' : 'edit'); setQuery(''); }}>
            {edit ? 'Готово' : 'Изменить'}
          </Button>
        </Box>
      )}
      <Box ref={pickerRef} sx={{
        flex: 1, minHeight: 0, display: showResults ? 'none' : 'block',
        '& .EmojiPickerReact': {
          '--epr-bg-color': panelBg,
          '--epr-category-label-bg-color': panelBg,
          '--epr-hover-bg-color': alpha(accent, 0.12),
          '--epr-text-color': ui.textPrimary || theme.palette.text.primary,
          '--epr-category-icon-active-color': accent,
          '--epr-highlight-color': accent,
          '--epr-header-padding': '3px 8px',
          '--epr-category-navigation-button-size': '28px',
          '--epr-emoji-size': `${EMOJI_SIZE}px`,
          '--epr-emoji-padding': `${EMOJI_PADDING}px`,
          '--epr-category-label-height': '28px',
          border: 'none',
          borderRadius: 0,
          '& .epr-header': { order: 1, borderTop: `1px solid ${ui.borderSoft || theme.palette.divider}` },
          '& .epr-emoji-category-label': { textTransform: 'none', fontSize: 13, fontWeight: 500 },
          '& .epr-skin-tones, & .epr-btn.epr-active': { display: 'none !important' },
          ...(desktopDocked && dockColumns ? {
            '--epr-category-padding': '0',
            '& .epr-emoji-list': { maxWidth: dockColumns * EMOJI_CELL_WIDTH, mx: 'auto' },
            '& .epr-category-nav': { overflowX: 'auto', '& > *': { flexShrink: 0 } },
          } : {}),
          ...(edit && favoriteSelector ? {
            [favoriteSelector]: { boxShadow: `inset 0 0 0 2px ${accent}` },
          } : {}),
        },
      }}>
        <Suspense fallback={<Box sx={{ height: '100%', display: 'grid', placeItems: 'center' }}><CircularProgress size={24} /></Box>}>
          <EmojiPicker
            // The library caches its virtual row width until the picker is mounted or transitions.
            key={dockColumns}
            onEmojiClick={handleEmojiClick}
            searchDisabled
            skinTonesDisabled
            previewConfig={PREVIEW_CONFIG}
            emojiStyle="apple"
            getEmojiUrl={getSpriteAwareEmojiUrl}
            suggestedEmojisMode="recent"
            lazyLoadEmojis
            width="100%"
            height="100%"
            theme={theme.palette.mode === 'dark' ? 'dark' : 'light'}
            categories={CATEGORIES}
          />
        </Suspense>
      </Box>
      {edit && !showResults && favorites.length > 0 && (
        <Typography variant="caption" role="status" color="text.secondary" sx={{ px: 1.5 }}>
          {`В избранном: ${favorites.length}`}
        </Typography>
      )}
      {showResults && (
        <Box ref={resultsRef} role="region" aria-label={showFavorites ? 'Избранное' : 'Результаты поиска эмодзи'}
          sx={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', px: 1 }}>
          {results.length === 0 ? (
            <Typography role="status" variant="body2" color="text.secondary" sx={{ p: 1 }}>
              {showFavorites ? 'Здесь будут любимые эмодзи'
                : searchFailed ? 'Словарь не загрузился. Измените запрос, чтобы повторить.'
                  : index ? 'Эмодзи не найдены' : 'Загружаем словарь…'}
            </Typography>
          ) : (
            <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(36px, 1fr))' }}>
              {results.map(({ emoji, emojiNorm, label }) => (
                <IconButton
                  key={emojiNorm}
                  aria-label={`${label || emoji}${label ? ` ${emoji}` : ''}`}
                  aria-pressed={edit ? favoriteKeys.has(emojiNorm) : undefined}
                  onClick={() => pickEmoji(emoji)}
                  sx={{ minWidth: 36, height: 36, borderRadius: 1.5, color: accent,
                    bgcolor: edit && favoriteKeys.has(emojiNorm) ? alpha(accent, 0.18) : 'transparent',
                    '&:focus-visible': { outline: `2px solid ${accent}`, outlineOffset: -2 } }}
                >
                  <ChatEmojiImage emoji={emoji} size={24} />
                </IconButton>
              ))}
            </Box>
          )}
        </Box>
      )}
    </Box>
  );
});

export default ChatUnicodeEmojiTab;
