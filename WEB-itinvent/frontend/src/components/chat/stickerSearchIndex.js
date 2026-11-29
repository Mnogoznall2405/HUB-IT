// Поиск и подсказки стикеров: локальный индекс по уже загруженным наборам,
// избранному и недавним. Объёмы малы (сотни стикеров), поэтому индекс строится
// в памяти за один проход без серверных запросов — как в Telegram Desktop.

import { containsEmoji, splitEmojiText } from '../../lib/chat/emojiImages';
import STICKER_EMOJI_KEYWORDS_RAW from '../../lib/chat/stickerEmojiSynonyms.json';
import {
  collectEmojiKeywordsInIndex,
  normalizeEmojiKey,
  peekEmojiKeywordIndex,
} from '../../lib/chat/emojiKeywordIndex';

export const RECENT_STICKERS_LIMIT = 20;

// Событие «недавние изменились» — подсказки над композером и возможные
// параллельно смонтированные вкладки стикеров (поповер + скрытый док)
// держат одинаковый список без повторного чтения.
export const CHAT_STICKER_RECENTS_EVENT = 'chat-sticker-recents-changed';

// Ключ «недавних» привязан к scope пользователя И выбранной БД — та же
// пара, что в scope-ключе store (`userId::dbId` в api/chatStickers):
// списки разных БД-контекстов одного пользователя не смешиваются. Формат
// v2 появился с db-частью; v1 см. миграцию ниже.
export const buildRecentStorageKey = (currentUserId, databaseId = '') => (
  `hubit.chat.recent-stickers.v2:${String(currentUserId || 'device')}:${String(databaseId || '').trim() || 'default'}`
);

export const buildLegacyRecentStorageKey = (currentUserId) => (
  `hubit.chat.recent-stickers.v1:${String(currentUserId || 'device')}`
);

// Одноразовая миграция v1 → v2: legacy-ключ не нёс БД-контекста, поэтому
// его содержимое нельзя достоверно отнести к конкретной БД. Принимаем его
// в ПЕРВЫЙ текущий scope, который его прочитал, и сразу удаляем — иначе
// тот же список мигрировал бы повторно в scope другой БД.
export const migrateRecentStickerIds = (fromStorageKey, toStorageKey) => {
  if (typeof window === 'undefined' || !fromStorageKey || fromStorageKey === toStorageKey) return;
  try {
    const legacyRaw = window.localStorage.getItem(fromStorageKey);
    if (legacyRaw === null) return;
    if (window.localStorage.getItem(toStorageKey) === null) {
      window.localStorage.setItem(toStorageKey, legacyRaw);
    }
    window.localStorage.removeItem(fromStorageKey);
  } catch {
    // Без хранилища миграция не нужна.
  }
};

export const readRecentStickerIds = (storageKey) => {
  if (typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(storageKey) || '[]');
    return Array.isArray(parsed)
      ? parsed.map((item) => String(item || '').trim()).filter(Boolean).slice(0, RECENT_STICKERS_LIMIT)
      : [];
  } catch {
    return [];
  }
};

export const writeRecentStickerIds = (storageKey, stickerIds) => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(stickerIds));
  } catch {
    // The picker still works when browser storage is unavailable.
  }
};

// Читает текущие «недавние», поднимает stickerId наверх и пишет обратно —
// общий шаг для всех поверхностей отправки (панель, подсказки).
export const rememberRecentStickerId = (storageKey, stickerId) => {
  const normalizedId = String(stickerId || '').trim();
  const current = readRecentStickerIds(storageKey);
  if (!normalizedId) return current;
  const next = [normalizedId, ...current.filter((item) => item !== normalizedId)]
    .slice(0, RECENT_STICKERS_LIMIT);
  writeRecentStickerIds(storageKey, next);
  return next;
};

export const notifyStickerRecentsChanged = (storageKey) => {
  try {
    window.dispatchEvent(new CustomEvent(CHAT_STICKER_RECENTS_EVENT, {
      detail: { storageKey: String(storageKey || '') },
    }));
  } catch {
    // CustomEvent может отсутствовать в очень старых оболочках.
  }
};

/* ─── Настройка «Предлагать стикеры при вводе эмодзи» ─── */

export const STICKER_SUGGESTIONS_STORAGE_KEY = 'hubit.chat.sticker-suggestions.v1';
export const STICKER_SUGGESTIONS_EVENT = 'hubit.chat.sticker-suggestions-changed';

export const readStickerSuggestionsEnabled = () => {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(STICKER_SUGGESTIONS_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
};

export const writeStickerSuggestionsEnabled = (enabled) => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STICKER_SUGGESTIONS_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Без хранилища настройка живёт до конца сессии в состоянии компонента.
  }
  try {
    window.dispatchEvent(new Event(STICKER_SUGGESTIONS_EVENT));
  } catch {
    // Нет подписчиков — не страшно.
  }
};

/* ─── Ключевые слова эмодзи (RU + EN) ─── */
// Локальный словарь синонимов для самых частых эмодзи — без внешних
// зависимостей. Ключи нормализуются (FE0F срезается), поэтому записаны
// в привычном «презентационном» виде.

// Единая нормализация с emojiKeywordIndex — обе стороны (эмодзи стикера
// и поисковый запрос) проходят одно правило срезки FE0F.
const normalizeEmojiValue = normalizeEmojiKey;
const SKIN_TONE = /[\u{1F3FB}-\u{1F3FF}]/gu;
const baseEmoji = (emoji) => emoji.replace(SKIN_TONE, '');

const STICKER_EMOJI_KEYWORDS = new Map(
  Object.entries(STICKER_EMOJI_KEYWORDS_RAW)
    .map(([emoji, keywords]) => [normalizeEmojiValue(emoji), keywords]),
);

export const normalizeStickerSearchQuery = (value) => (
  String(value || '').trim().toLowerCase()
);

// Все ключевые слова, относящиеся к эмодзи стикера. База — полный CLDR
// индекс (lazy-чанк lib/chat/emojiKeywordIndex): точные совпадения по
// графемам, составные теги вроде «🔥😂» разбираются сегментацией. Поверх
// него — ручной словарь синонимов с прежней подстроковой семантикой:
// curated-записи дополняют CLDR (русские разговорные синонимы) и ловят
// ключи внутри ZWJ-последовательностей, где точного совпадения нет.
// До загрузки чанка работает только ручной словарь — деградация к
// прежнему поведению, а не к пустому поиску.
const keywordsForEmoji = (emojiRaw, emojiNorm) => {
  if (!emojiNorm) return '';
  const collected = [];
  const cldrIndex = peekEmojiKeywordIndex();
  if (cldrIndex) {
    const cldrKeywords = collectEmojiKeywordsInIndex(cldrIndex, emojiRaw);
    if (cldrKeywords) collected.push(cldrKeywords);
  }
  STICKER_EMOJI_KEYWORDS.forEach((keywords, emojiKey) => {
    if (emojiNorm.includes(emojiKey)) collected.push(keywords);
  });
  return collected.join(' ');
};

/* ─── Индекс по секциям стикеров ─── */
// Секции — та же модель, что у вкладки: pseudo «Недавние»/«Избранные»,
// затем наборы. Индекс лишь предвычисляет нормализованные haystack-строки.
// Ключевые слова мemoized по строке эмодзи: в реальных наборах десятки
// стикеров делят один эмодзи-тег, повторный разбор не нужен.
export const buildStickerSearchIndex = (sections) => {
  const keywordCache = new Map();
  const keywordsForSticker = (sticker) => {
    const raw = String(sticker?.emoji || '');
    const cached = keywordCache.get(raw);
    if (cached !== undefined) return cached;
    const keywords = keywordsForEmoji(raw, normalizeEmojiValue(raw));
    keywordCache.set(raw, keywords);
    return keywords;
  };
  const tagCache = new Map();
  return (Array.isArray(sections) ? sections : []).map((section) => {
    const kind = section?.recent ? 'recent' : (section?.favorites ? 'favorites' : 'pack');
    return {
      id: String(section?.id || kind),
      title: String(section?.title || ''),
      kind,
      packNorm: kind === 'pack'
        ? normalizeStickerSearchQuery(`${section?.title || ''} ${section?.short_name || ''}`)
        : '',
      entries: (Array.isArray(section?.stickers) ? section.stickers : []).map((sticker) => {
        const raw = String(sticker?.emoji || '');
        const emojiNorm = normalizeEmojiValue(raw);
        if (!tagCache.has(raw)) {
          tagCache.set(raw, splitEmojiText(raw, { acceptUnqualified: true })
            .filter(({ type }) => type === 'emoji')
            .map(({ value }) => normalizeEmojiValue(value)));
        }
        return {
          sticker,
          emojiNorm,
          emojiTags: tagCache.get(raw),
          keywordNorm: keywordsForSticker(sticker),
        };
      }),
    };
  });
};

// Совпадение по названию/short_name набора показывает набор целиком;
// иначе группа собирается из точечных попаданий по эмодзи и ключевым словам.
export const searchStickerIndex = (index, rawQuery) => {
  const query = normalizeStickerSearchQuery(rawQuery);
  if (!query) return [];
  const emojiNormQuery = normalizeEmojiValue(query);
  const emojiTokens = splitEmojiText(query)
    .filter((part) => part.type === 'emoji')
    .map((part) => normalizeEmojiValue(part.value))
    .filter(Boolean);
  // Текстовая часть запроса без эмодзи-символов — для совпадений по словам.
  const textNeedle = emojiTokens
    .reduce((acc, token) => acc.split(token).join(' '), emojiNormQuery)
    .replace(/\s+/g, ' ')
    .trim();
  const words = textNeedle ? textNeedle.split(' ') : [];

  const results = [];
  (Array.isArray(index) ? index : []).forEach((group) => {
    if (
      group.kind === 'pack'
      && group.packNorm
      && (group.packNorm.includes(query) || (words.length > 0 && words.every((word) => group.packNorm.includes(word))))
    ) {
      results.push({
        id: group.id,
        title: group.title,
        stickers: group.entries.map((entry) => entry.sticker),
      });
      return;
    }
    const matched = group.entries.filter(({ emojiNorm, keywordNorm }) => {
      const emojiHit = emojiTokens.some((token) => emojiNorm.includes(token))
        || emojiNorm.includes(emojiNormQuery);
      const keywordHit = words.length > 0
        && words.every((word) => keywordNorm.includes(word));
      return emojiHit || keywordHit;
    });
    if (matched.length > 0) {
      results.push({
        id: group.id,
        title: group.title,
        stickers: matched.map((entry) => entry.sticker),
      });
    }
  });
  return results;
};

/* ─── Подсказки над композером ─── */

// Последний токен ввода, если он эмодзи. Сегментируется только хвост строки:
// крайняя графема короче окна, а обрезка посередине ZWJ-последовательности
// всё равно оставляет валидный конечный токен.
export const getTrailingEmojiToken = (text) => {
  const value = String(text || '');
  if (!value || !containsEmoji(value)) return '';
  const tail = value.slice(-64);
  const parts = splitEmojiText(tail);
  const last = parts[parts.length - 1];
  return last && last.type === 'emoji' ? last.value : '';
};

export const getSingleEmojiToken = (text) => {
  const value = String(text || '');
  if (value.length > 64 || !containsEmoji(value)) return '';
  const parts = splitEmojiText(value, { acceptUnqualified: true });
  return parts.length === 1 && parts[0].type === 'emoji' ? parts[0].value : '';
};

// Подбор стикеров под введённый эмодзи: «недавние» и «избранные» идут
// первыми (порядок групп в индексе), дубликаты по id отсекаются.
export const collectStickerSuggestions = (index, emojiToken, limit = 12, { wholeTags = false } = {}) => {
  const tokenNorm = normalizeEmojiValue(emojiToken);
  if (!tokenNorm) return [];
  const seen = new Set();
  const out = [];
  const variants = [];
  const variantIds = new Set();
  const tokenBase = baseEmoji(tokenNorm);
  for (const group of Array.isArray(index) ? index : []) {
    for (const { sticker, emojiNorm, emojiTags } of group.entries) {
      const stickerId = String(sticker?.id || '');
      if (!stickerId || seen.has(stickerId)) continue;
      const exact = wholeTags
        ? emojiNorm === tokenNorm || emojiTags.includes(tokenNorm)
        : emojiNorm && (emojiNorm.includes(tokenNorm) || tokenNorm.includes(emojiNorm));
      if (exact) {
        seen.add(stickerId);
        out.push(sticker);
        if (out.length >= limit) return out;
      } else if (wholeTags && variants.length < limit && !variantIds.has(stickerId)
        && (baseEmoji(emojiNorm) === tokenBase || emojiTags.some((tag) => baseEmoji(tag) === tokenBase))) {
        variantIds.add(stickerId);
        variants.push(sticker);
      }
    }
  }
  return out.concat(variants.filter((sticker) => !seen.has(String(sticker.id))).slice(0, limit - out.length));
};
