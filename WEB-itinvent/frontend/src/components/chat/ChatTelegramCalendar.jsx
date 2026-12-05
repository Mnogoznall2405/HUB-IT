import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, ButtonBase, IconButton, Stack, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import KeyboardArrowUpRoundedIcon from '@mui/icons-material/KeyboardArrowUpRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import ChevronDownRoundedIcon from '@mui/icons-material/KeyboardArrowDownRounded';

import { chatAPI } from '../../api/client';
import { buildAttachmentUrl } from './chatHelpers';

// Метрики и поведение повторяют Telegram Desktop (ui/boxes/calendar_box.cpp,
// boxes/boxes.style): ячейка 48x40, круг 34px, непрерывная прокрутка месяцев,
// круглые превью первого медиа за день, drum-picker месяца/года по заголовку.
const CELL_W = 48;
const CELL_H = 40;
const CELL_INNER = 34;
const PAD_X = 14;
const VISIBLE_ROWS = 6;
const OVERSCAN_ROWS = 8;
const SCROLL_H = VISIBLE_ROWS * CELL_H;
const WIDTH = PAD_X * 2 + CELL_W * 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const MONTH_FORMAT = new Intl.DateTimeFormat('ru', { month: 'long' });
const WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

function pad2(value) {
  return String(value).padStart(2, '0');
}

export function toIsoDay(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function parseIsoDay(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!match) return null;
  const parsed = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function addDays(date, count) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + count);
}

function monthStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function weekStartMonday(date) {
  const shift = (date.getDay() + 6) % 7;
  return addDays(date, -shift);
}

function monthKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
}

function capitalize(text) {
  const value = String(text || '');
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

export function monthTitle(date) {
  return `${capitalize(MONTH_FORMAT.format(date))} ${date.getFullYear()} г.`;
}

function pluralDays(count) {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) return 'дней';
  if (mod10 === 1) return 'день';
  if (mod10 >= 2 && mod10 <= 4) return 'дня';
  return 'дней';
}

// Календарь выбора даты как в Telegram Desktop: непрерывный скролл месяцев,
// круглые миниатюры первого фото/видео за день, залитое акцентом «сегодня»,
// drum-picker месяца/года и режим диапазона через «Выбрать дни».
export default function ChatTelegramCalendar({
  ui,
  conversationId = '',
  selectedFrom = '',
  selectedTo = '',
  initialDate,
  onPickDay,
  onPickRange,
  onClose,
}) {
  const todayIso = toIsoDay(new Date());
  const anchorDate = parseIsoDay(selectedFrom) || parseIsoDay(selectedTo) || parseIsoDay(initialDate) || new Date();

  const accent = ui?.accentText || '#64b5ef';
  const textPrimary = ui?.textPrimary || 'rgba(255,255,255,0.92)';
  const textSecondary = ui?.textSecondary || 'rgba(255,255,255,0.56)';
  const hoverBg = ui?.surfaceHover || alpha('#ffffff', 0.06);
  const boxBg = ui?.surfaceRaised || '#17212b';

  // Границы навигации — первое/последнее сообщение диалога (viewer-local),
  // приходят от backend вместе с медиа-календарём. До первого ответа —
  // год назад/сегодня, как fallback из telegram (min = год, max = +год).
  const [minIso, setMinIso] = useState(() => {
    const yearAgo = new Date();
    yearAgo.setFullYear(yearAgo.getFullYear() - 1);
    return toIsoDay(yearAgo);
  });
  const [maxIso, setMaxIso] = useState(todayIso);
  // Выбор строится кликами и лишь показывается лентой; в фильтр он уходит
  // только по «Применить», как действие «Очистить историю» в telegram —
  // календарь никогда не закрывается сам по клику на день.
  const [selStart, setSelStart] = useState(() => String(selectedFrom || '').trim());
  const [selEnd, setSelEnd] = useState(() => String(selectedTo || '').trim());
  const [pickerOpen, setPickerOpen] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [hoverIso, setHoverIso] = useState('');
  const [mediaVersion, setMediaVersion] = useState(0);
  const [pickerMonth, setPickerMonth] = useState(anchorDate.getMonth());
  const [pickerYear, setPickerYear] = useState(anchorDate.getFullYear());

  const scrollRef = useRef(null);
  const mediaCacheRef = useRef(new Map()); // 'YYYY-MM' -> Map(isoDay -> {messageId, attachmentId, mediaKind})
  const pendingMonthsRef = useRef(new Set());
  const boundsReadyRef = useRef(false);
  const scrollFrameRef = useRef(0);

  // Сетка непрерывная: от понедельника недели 1-го числа минимального месяца
  // до конца недели последнего числа максимального месяца.
  const grid = useMemo(() => {
    const minDate = parseIsoDay(minIso) || new Date();
    const maxDate = parseIsoDay(maxIso) || new Date();
    const first = weekStartMonday(monthStart(minDate));
    const lastMonthEnd = new Date(maxDate.getFullYear(), maxDate.getMonth() + 1, 0);
    const last = weekStartMonday(lastMonthEnd);
    const rowsTotal = Math.max(1, Math.round((last.getTime() - first.getTime()) / (7 * DAY_MS)) + 1);
    return { first, rowsTotal };
  }, [minIso, maxIso]);

  const dateAtCell = useCallback((row, col) => {
    return addDays(grid.first, row * 7 + col);
  }, [grid]);

  // Текущий месяц — месяц в центре viewport (processScroll в telegram).
  const currentMonthDate = useMemo(() => {
    const centerRow = Math.floor((scrollTop + SCROLL_H / 2) / CELL_H);
    const date = dateAtCell(Math.max(0, centerRow), 3);
    return monthStart(date);
  }, [scrollTop, dateAtCell]);

  const initialRowFor = useCallback((date) => {
    const target = weekStartMonday(monthStart(date));
    return Math.max(0, Math.round((target.getTime() - grid.first.getTime()) / (7 * DAY_MS)));
  }, [grid]);

  // Первичное позиционирование: месяц якорной даты у верхней кромки,
  // как setExactScroll в telegram.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = initialRowFor(anchorDate) * CELL_H;
    setScrollTop(node.scrollTop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grid.first.getTime()]);

  const tzOffsetMinutes = -new Date().getTimezoneOffset();

  // Подгрузка медиа-календаря для видимого месяца и соседей (±1, как в telegram).
  useEffect(() => {
    if (!conversationId) return undefined;
    let cancelled = false;
    const months = [-1, 0, 1].map((shift) => {
      const date = new Date(currentMonthDate.getFullYear(), currentMonthDate.getMonth() + shift, 1);
      return monthKey(date);
    });
    months.forEach((key) => {
      if (mediaCacheRef.current.has(key) || pendingMonthsRef.current.has(key)) return;
      pendingMonthsRef.current.add(key);
      chatAPI.getMediaCalendar(conversationId, { month: key, tz_offset: tzOffsetMinutes })
        .then((payload) => {
          if (cancelled) return;
          const days = new Map();
          (Array.isArray(payload?.days) ? payload.days : []).forEach((item) => {
            if (item?.day) {
              days.set(String(item.day), {
                messageId: String(item.message_id || ''),
                attachmentId: String(item.attachment_id || ''),
                mediaKind: String(item.media_kind || ''),
              });
            }
          });
          mediaCacheRef.current.set(key, days);
          const nextMin = String(payload?.min_date || '').trim();
          const nextMax = String(payload?.max_date || '').trim();
          if (nextMin && nextMax && !boundsReadyRef.current) {
            boundsReadyRef.current = true;
            setMinIso(nextMin);
            setMaxIso(nextMax);
          }
          setMediaVersion((version) => version + 1);
        })
        .catch(() => {
          mediaCacheRef.current.set(key, new Map());
        })
        .finally(() => {
          pendingMonthsRef.current.delete(key);
        });
    });
    return () => { cancelled = true; };
  }, [conversationId, currentMonthDate, tzOffsetMinutes]);

  const mediaForDate = useCallback((iso) => {
    const date = parseIsoDay(iso);
    if (!date) return null;
    void mediaVersion; // перечитываем кэш после каждой загрузки
    const monthData = mediaCacheRef.current.get(monthKey(date));
    return monthData?.get(iso) || null;
  }, [mediaVersion]);

  const handleScroll = useCallback(() => {
    if (scrollFrameRef.current) return;
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = 0;
      setScrollTop(scrollRef.current?.scrollTop || 0);
    });
  }, []);

  useEffect(() => () => {
    if (scrollFrameRef.current) window.cancelAnimationFrame(scrollFrameRef.current);
  }, []);

  const scrollToMonth = useCallback((date, smooth = true) => {
    const node = scrollRef.current;
    if (!node) return;
    const top = initialRowFor(date) * CELL_H;
    if (typeof node.scrollTo === 'function') {
      node.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
    } else {
      node.scrollTop = top;
    }
  }, [initialRowFor]);

  const shiftMonth = useCallback((delta) => {
    const target = new Date(currentMonthDate.getFullYear(), currentMonthDate.getMonth() + delta, 1);
    scrollToMonth(target);
  }, [currentMonthDate, scrollToMonth]);

  // Одиночный клик — диапазон из одного дня: лента видна сразу.
  const rangeStart = selStart;
  const rangeEnd = selEnd || selStart;
  const isInRange = (iso) => Boolean(rangeStart && rangeEnd && iso >= rangeStart && iso <= rangeEnd);

  const commitDay = useCallback((iso) => {
    if (!iso || iso < minIso || iso > maxIso) return;
    if (!selStart || (selStart && selEnd)) {
      // Нет выбора или диапазон завершён — начинаем новый с этого дня.
      setSelStart(iso);
      setSelEnd('');
      return;
    }
    const [from, to] = selStart <= iso ? [selStart, iso] : [iso, selStart];
    setSelStart(from);
    setSelEnd(to);
  }, [maxIso, minIso, selEnd, selStart]);

  const applySelection = useCallback(() => {
    if (!selStart) return;
    onPickRange?.(selStart, selEnd || selStart);
  }, [onPickRange, selEnd, selStart]);

  const handleKeyDown = (event) => {
    if (event.key === 'Escape') {
      if (pickerOpen) {
        setPickerOpen(false);
        event.stopPropagation();
      }
      return;
    }
    if (pickerOpen) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp' || event.key === 'PageUp') {
      event.preventDefault();
      shiftMonth(-1);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'PageDown') {
      event.preventDefault();
      shiftMonth(1);
    }
  };

  const minMonthDate = monthStart(parseIsoDay(minIso) || new Date());
  const maxMonthDate = monthStart(parseIsoDay(maxIso) || new Date());
  const atMinMonth = currentMonthDate.getTime() <= minMonthDate.getTime();
  const atMaxMonth = currentMonthDate.getTime() >= maxMonthDate.getTime();

  // --- Рендер видимых строк непрерывной сетки ---
  const firstVisibleRow = Math.max(0, Math.floor(scrollTop / CELL_H) - OVERSCAN_ROWS);
  const lastVisibleRow = Math.min(
    grid.rowsTotal - 1,
    Math.ceil((scrollTop + SCROLL_H) / CELL_H) + OVERSCAN_ROWS,
  );
  const rows = [];
  for (let row = firstVisibleRow; row <= lastVisibleRow; row += 1) {
    rows.push(row);
  }

  const renderCell = (row, col) => {
    const date = dateAtCell(row, col);
    const iso = toIsoDay(date);
    const inCurrentMonth = date.getMonth() === currentMonthDate.getMonth()
      && date.getFullYear() === currentMonthDate.getFullYear();
    const outOfBounds = iso < minIso || iso > maxIso;
    const grayed = !inCurrentMonth;
    const media = mediaForDate(iso);
    const isToday = iso === todayIso && !selStart;
    const selected = isInRange(iso);
    const edge = Boolean(rangeStart) && (iso === rangeStart || (rangeEnd && iso === rangeEnd));
    const filled = isToday || edge;
    const thumbUrl = media
      ? buildAttachmentUrl(media.messageId, media.attachmentId, {
        inline: true,
        variant: media.mediaKind === 'video' ? 'poster' : 'thumb',
      })
      : '';

    return (
      <Box
        key={iso}
        data-testid={`chat-calendar-day-${iso}`}
        data-day={iso}
        role="button"
        aria-label={iso}
        aria-disabled={outOfBounds}
        aria-selected={selected || edge}
        onClick={() => { if (!outOfBounds) commitDay(iso); }}
        onMouseEnter={() => setHoverIso(iso)}
        onMouseLeave={() => setHoverIso((current) => (current === iso ? '' : current))}
        sx={{
          position: 'relative',
          width: CELL_W,
          height: CELL_H,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: outOfBounds ? 'default' : 'pointer',
          flexShrink: 0,
        }}
      >
        {media && !isToday ? (
          <Box
            aria-hidden
            sx={{
              position: 'absolute',
              width: CELL_INNER,
              height: CELL_INNER,
              borderRadius: '50%',
              overflow: 'hidden',
              opacity: grayed ? 0.5 : 1,
              bgcolor: alpha(boxBg, 0.6),
            }}
          >
            <Box
              component="img"
              src={thumbUrl}
              alt=""
              loading="lazy"
              sx={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
              onError={(event) => { event.currentTarget.style.display = 'none'; }}
            />
            <Box sx={{ position: 'absolute', inset: 0, bgcolor: 'rgba(0,0,0,0.32)' }} />
          </Box>
        ) : null}
        <Box
          aria-hidden
          sx={{
            position: 'absolute',
            width: CELL_INNER,
            height: CELL_INNER,
            borderRadius: '50%',
            bgcolor: filled
              ? accent
              : hoverIso === iso && !outOfBounds && !media
                ? hoverBg
                : 'transparent',
            transition: 'background-color 120ms ease',
          }}
        />
        <Typography
          component="span"
          sx={{
            position: 'relative',
            fontSize: 13.5,
            lineHeight: `${CELL_INNER}px`,
            fontWeight: media && !filled ? 600 : filled ? 600 : 400,
            color: filled
              ? '#ffffff'
              : selected
                ? '#ffffff'
                : media
                  ? '#ffffff'
                  : outOfBounds
                    ? textSecondary
                    : grayed
                      ? textSecondary
                      : textPrimary,
          }}
        >
          {date.getDate()}
        </Typography>
      </Box>
    );
  };

  const renderRow = (row) => {
    // Сплошная акцентная лента выделенного диапазона внутри строки:
    // скругленные концы (cellInner/2 + lineWidth), как drawRoundedRect в telegram.
    const rowCells = Array.from({ length: 7 }, (_, col) => toIsoDay(dateAtCell(row, col)));
    const selectedIndexes = rowCells
      .map((iso, index) => (isInRange(iso) ? index : -1))
      .filter((index) => index >= 0);
    let band = null;
    if (selectedIndexes.length > 0) {
      const firstIndex = selectedIndexes[0];
      const lastIndex = selectedIndexes[selectedIndexes.length - 1];
      const skip = (CELL_W - CELL_INNER) / 2;
      band = (
        <Box
          aria-hidden
          sx={{
            position: 'absolute',
            left: PAD_X + firstIndex * CELL_W + skip - 1,
            top: (CELL_H - CELL_INNER) / 2 - 1,
            width: (lastIndex - firstIndex) * CELL_W + CELL_INNER + 2,
            height: CELL_INNER + 2,
            borderRadius: CELL_INNER / 2 + 1,
            bgcolor: accent,
          }}
        />
      );
    }
    return (
      <Box
        key={row}
        sx={{
          position: 'absolute',
          top: row * CELL_H,
          left: 0,
          right: 0,
          height: CELL_H,
          display: 'flex',
          px: `${PAD_X}px`,
        }}
      >
        {band}
        {rowCells.map((_, col) => renderCell(row, col))}
      </Box>
    );
  };

  // --- Drum-picker месяца/года (VerticalDrumPicker в telegram) ---
  const pickerYears = useMemo(() => {
    const years = [];
    for (let year = minMonthDate.getFullYear(); year <= maxMonthDate.getFullYear(); year += 1) {
      years.push(year);
    }
    return years;
  }, [minMonthDate, maxMonthDate]);

  const pickerMonths = useMemo(() => {
    const result = [];
    for (let month = 0; month < 12; month += 1) {
      const tooEarly = pickerYear === minMonthDate.getFullYear() && month < minMonthDate.getMonth();
      const tooLate = pickerYear === maxMonthDate.getFullYear() && month > maxMonthDate.getMonth();
      result.push({ month, disabled: tooEarly || tooLate, name: capitalize(MONTH_FORMAT.format(new Date(2000, month, 1))) });
    }
    return result;
  }, [pickerYear, minMonthDate, maxMonthDate]);

  const drumColumn = ({ items, selectedIndex, onSelect, testId }) => (
    <Box
      data-testid={testId}
      ref={(node) => {
        // Стартовая позиция барабана — выбранный элемент по центру,
        // как startIndex у VerticalDrumPicker в telegram.
        if (node && !node._drumInit) {
          node._drumInit = true;
          node.scrollTop = Math.max(0, selectedIndex) * CELL_H;
        }
      }}
      sx={{
        flex: 1,
        height: SCROLL_H,
        overflowY: 'auto',
        scrollSnapType: 'y mandatory',
        scrollbarWidth: 'none',
        '&::-webkit-scrollbar': { display: 'none' },
        py: `${(SCROLL_H - CELL_H) / 2}px`,
      }}
      onScroll={(event) => {
        const node = event.currentTarget;
        window.clearTimeout(node._drumTimer);
        node._drumTimer = window.setTimeout(() => {
          const index = Math.round(node.scrollTop / CELL_H);
          const item = items[index];
          if (item && !item.disabled) onSelect(item);
        }, 90);
      }}
    >
      {items.map((item, index) => (
        <Box
          key={index}
          data-testid={`${testId}-item-${index}`}
          onClick={() => {
            if (item.disabled) return;
            const node = document.querySelector(`[data-testid="${testId}"]`);
            node?.scrollTo({ top: index * CELL_H, behavior: 'smooth' });
            onSelect(item);
          }}
          sx={{
            height: CELL_H,
            scrollSnapAlign: 'center',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 15,
            cursor: item.disabled ? 'default' : 'pointer',
            color: item.disabled
              ? alpha(textSecondary, 0.45)
              : index === selectedIndex
                ? textPrimary
                : textSecondary,
            fontWeight: index === selectedIndex ? 600 : 400,
          }}
        >
          {item.label}
        </Box>
      ))}
    </Box>
  );

  const picker = (
    <Box sx={{ position: 'relative', height: SCROLL_H, display: 'flex', mx: `${PAD_X}px` }}>
      <Box
        aria-hidden
        sx={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: (SCROLL_H - CELL_H) / 2 - 1,
          height: '1px',
          bgcolor: accent,
        }}
      />
      <Box
        aria-hidden
        sx={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: (SCROLL_H + CELL_H) / 2,
          height: '1px',
          bgcolor: accent,
        }}
      />
      {drumColumn({
        items: pickerMonths.map((item) => ({ ...item, label: item.name })),
        selectedIndex: pickerMonth,
        onSelect: (item) => { if (!item.disabled) setPickerMonth(item.month); },
        testId: 'chat-calendar-drum-months',
      })}
      {drumColumn({
        items: pickerYears.map((year) => ({ year, label: String(year), disabled: false })),
        selectedIndex: pickerYears.indexOf(pickerYear),
        onSelect: (item) => {
          setPickerYear(item.year);
          const minMonth = item.year === minMonthDate.getFullYear() ? minMonthDate.getMonth() : 0;
          const maxMonth = item.year === maxMonthDate.getFullYear() ? maxMonthDate.getMonth() : 11;
          setPickerMonth((current) => Math.min(maxMonth, Math.max(minMonth, current)));
        },
        testId: 'chat-calendar-drum-years',
      })}
    </Box>
  );

  const selectionCount = useMemo(() => {
    if (!rangeStart || !rangeEnd) return 0;
    const fromDate = parseIsoDay(rangeStart);
    const toDate = parseIsoDay(rangeEnd);
    if (!fromDate || !toDate) return 0;
    return Math.round((toDate.getTime() - fromDate.getTime()) / DAY_MS) + 1;
  }, [rangeStart, rangeEnd]);

  const titleText = selectionCount > 0
    ? `${selectionCount} ${pluralDays(selectionCount)}`
    : pickerOpen
      ? `${pickerYear} г.`
      : monthTitle(currentMonthDate);

  return (
    <Stack
      role="dialog"
      aria-label="Выбор даты"
      data-testid="chat-telegram-calendar"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      sx={{ width: WIDTH, userSelect: 'none', color: textPrimary, outline: 'none' }}
    >
      <Stack direction="row" alignItems="center" sx={{ position: 'relative', pl: '6px', pr: 0.5, pt: 0.25, minHeight: 44 }}>
        {selStart ? (
          <Box
            aria-hidden
            data-testid="chat-calendar-floating-date"
            sx={{
              position: 'absolute',
              left: '50%',
              top: '50%',
              transform: 'translate(-50%, -50%)',
              zIndex: 2,
              px: 1,
              py: 0.25,
              borderRadius: '10px',
              bgcolor: alpha('#000000', 0.45),
              color: '#ffffff',
              fontSize: 12,
              fontWeight: 600,
              pointerEvents: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            {monthTitle(currentMonthDate)}
          </Box>
        ) : null}
        <ButtonBase
          aria-label={pickerOpen ? 'Вернуться к дням' : 'Выбрать месяц и год'}
          data-testid="chat-calendar-title"
          onClick={() => {
            if (!selStart) {
              setPickerMonth(currentMonthDate.getMonth());
              setPickerYear(currentMonthDate.getFullYear());
              setPickerOpen((open) => !open);
            }
          }}
          sx={{
            gap: 0.25,
            px: 0.75,
            py: 0.5,
            borderRadius: '8px',
            color: textPrimary,
            fontSize: 15,
            fontWeight: 700,
            '&:hover': { bgcolor: selStart ? 'transparent' : hoverBg },
            '&:focus-visible': { outline: `2px solid ${alpha(accent, 0.8)}`, outlineOffset: 1 },
          }}
        >
          <PlayArrowRoundedIcon
            sx={{
              fontSize: 12,
              color: textSecondary,
              transform: pickerOpen ? 'rotate(90deg)' : 'none',
              transition: 'transform 140ms ease',
            }}
          />
          {titleText}
        </ButtonBase>
        <Box sx={{ flex: 1 }} />
        <Stack direction="row" sx={{ mr: 0.5 }}>
          <IconButton
            aria-label="Предыдущий месяц"
            data-testid="chat-calendar-prev"
            disabled={atMinMonth}
            onClick={() => shiftMonth(-1)}
            sx={{
              width: 34,
              height: 34,
              borderRadius: '50%',
              color: atMinMonth ? alpha(textSecondary, 0.4) : textPrimary,
              '&:hover': { bgcolor: hoverBg },
            }}
          >
            <KeyboardArrowUpRoundedIcon sx={{ fontSize: 21 }} />
          </IconButton>
          <IconButton
            aria-label="Следующий месяц"
            data-testid="chat-calendar-next"
            disabled={atMaxMonth}
            onClick={() => shiftMonth(1)}
            sx={{
              width: 34,
              height: 34,
              borderRadius: '50%',
              color: atMaxMonth ? alpha(textSecondary, 0.4) : textPrimary,
              '&:hover': { bgcolor: hoverBg },
            }}
          >
            <ChevronDownRoundedIcon sx={{ fontSize: 21 }} />
          </IconButton>
        </Stack>
      </Stack>
      <Box sx={{ display: 'grid', gridTemplateColumns: `repeat(7, ${CELL_W}px)`, px: `${PAD_X}px`, pb: 0.5 }}>
        {WEEKDAYS.map((weekday) => (
          <Typography
            key={weekday}
            component="div"
            align="center"
            sx={{ fontSize: 11.5, color: textSecondary, py: 0.25 }}
          >
            {weekday}
          </Typography>
        ))}
      </Box>
      {pickerOpen ? picker : (
        <Box sx={{ position: 'relative' }}>
          <Box
            ref={scrollRef}
            data-testid="chat-calendar-scroll"
            onScroll={handleScroll}
            sx={{
              height: SCROLL_H,
              overflowY: 'auto',
              position: 'relative',
              scrollbarWidth: 'thin',
              scrollbarColor: `${alpha(textPrimary, 0.25)} transparent`,
            }}
          >
            <Box sx={{ position: 'relative', height: grid.rowsTotal * CELL_H }}>
              {rows.map((row) => renderRow(row))}
            </Box>
          </Box>
        </Box>
      )}
      {pickerOpen ? (
        <Stack direction="row" alignItems="center" sx={{ px: 0.75, pb: 0.75, pt: 0.5, minHeight: 44 }}>
          <ButtonBase
            data-testid="chat-calendar-picker-apply"
            onClick={() => {
              setPickerOpen(false);
              scrollToMonth(new Date(pickerYear, pickerMonth, 1), false);
            }}
            sx={{
              px: 1.25,
              py: 0.75,
              borderRadius: '8px',
              color: accent,
              fontSize: 13.5,
              fontWeight: 600,
              '&:hover': { bgcolor: alpha(accent, 0.12) },
            }}
          >
            Выбрать
          </ButtonBase>
          <Box sx={{ flex: 1 }} />
          <ButtonBase
            data-testid="chat-calendar-picker-cancel"
            onClick={() => setPickerOpen(false)}
            sx={{
              px: 1.25,
              py: 0.75,
              borderRadius: '8px',
              color: accent,
              fontSize: 13.5,
              fontWeight: 600,
              '&:hover': { bgcolor: alpha(accent, 0.12) },
            }}
          >
            Отмена
          </ButtonBase>
        </Stack>
      ) : (
        <Stack direction="row" alignItems="center" sx={{ px: 0.75, pb: 0.75, pt: 0.5, minHeight: 44 }}>
          <ButtonBase
            data-testid="chat-calendar-apply"
            aria-disabled={!selStart}
            onClick={applySelection}
            sx={{
              px: 1.25,
              py: 0.75,
              borderRadius: '8px',
              color: selStart ? accent : alpha(textSecondary, 0.5),
              fontSize: 13.5,
              fontWeight: 600,
              '&:hover': { bgcolor: selStart ? alpha(accent, 0.12) : 'transparent' },
              '&:focus-visible': { outline: `2px solid ${alpha(accent, 0.8)}`, outlineOffset: 1 },
            }}
          >
            Применить
          </ButtonBase>
          <Box sx={{ flex: 1 }} />
          <ButtonBase
            data-testid="chat-calendar-close"
            onClick={() => onClose?.()}
            sx={{
              px: 1.25,
              py: 0.75,
              borderRadius: '8px',
              color: accent,
              fontSize: 13.5,
              fontWeight: 600,
              '&:hover': { bgcolor: alpha(accent, 0.12) },
              '&:focus-visible': { outline: `2px solid ${alpha(accent, 0.8)}`, outlineOffset: 1 },
            }}
          >
            Отмена
          </ButtonBase>
        </Stack>
      )}
    </Stack>
  );
}
