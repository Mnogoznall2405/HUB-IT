import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatTelegramCalendar, { monthTitle, parseIsoDay, toIsoDay } from './ChatTelegramCalendar';
import { buildChatUiTokens } from './chatUiTokens';

const theme = createTheme({ palette: { mode: 'dark' } });
const ui = buildChatUiTokens(theme);

// Фиксируем «сегодня» на 30.11.2026: сетка открывается на ноябре, и дни
// вроде 2026-11-29 видимы независимо от реальной даты прогона тестов.
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 30, 12, 0, 0));
});

afterEach(() => {
  vi.useRealTimers();
});

function renderCalendar(props = {}) {
  return render(
    <ThemeProvider theme={theme}>
      <ChatTelegramCalendar ui={ui} {...props} />
    </ThemeProvider>,
  );
}

describe('day iso helpers', () => {
  it('round-trips local days without timezone drift', () => {
    const iso = toIsoDay(new Date(2026, 10, 5));
    expect(iso).toBe('2026-11-05');
    const parsed = parseIsoDay(iso);
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(10);
    expect(parsed.getDate()).toBe(5);
    expect(parseIsoDay('not-a-date')).toBeNull();
  });

  it('formats the Russian month title like Telegram', () => {
    expect(monthTitle(new Date(2026, 10, 1))).toBe('Ноябрь 2026 г.');
  });
});

describe('ChatTelegramCalendar', () => {
  it('renders weekday header, continuous grid and footer actions', () => {
    renderCalendar();
    expect(screen.getByText('Пн')).toBeTruthy();
    expect(screen.getByText('Вс')).toBeTruthy();
    expect(screen.getByTestId('chat-calendar-scroll')).toBeTruthy();
    expect(screen.getByTestId('chat-calendar-apply')).toBeTruthy();
    expect(screen.getByTestId('chat-calendar-close')).toBeTruthy();
    // Якорная дата — «сегодня»: конец ноября обязан быть в видимом окне.
    expect(screen.getByTestId('chat-calendar-day-2026-11-29')).toBeTruthy();
    expect(screen.getByTestId('chat-calendar-day-2026-11-30')).toBeTruthy();
  });

  it('highlights a clicked day without applying it and confirms with Применить', () => {
    const onPickRange = vi.fn();
    renderCalendar({ onPickRange });
    fireEvent.click(screen.getByTestId('chat-calendar-day-2026-11-29'));
    // Клик только показывает выбор: коллбэк не вызван, календарь считает дни.
    expect(onPickRange).not.toHaveBeenCalled();
    expect(screen.getByTestId('chat-calendar-title').textContent).toBe('1 день');
    fireEvent.click(screen.getByTestId('chat-calendar-apply'));
    // Одиночный день — диапазон из одного дня.
    expect(onPickRange).toHaveBeenCalledWith('2026-11-29', '2026-11-29');
  });

  it('ignores days outside the navigation bounds', () => {
    const onPickRange = vi.fn();
    renderCalendar({ onPickRange });
    // max_date по умолчанию — «сегодня» (30.11): декабрьские хвостовые дни вне границ.
    const future = screen.getByTestId('chat-calendar-day-2026-12-01');
    expect(future.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(future);
    expect(screen.getByTestId('chat-calendar-title').textContent).not.toBe('1 день');
    fireEvent.click(screen.getByTestId('chat-calendar-day-2026-11-10'));
    fireEvent.click(screen.getByTestId('chat-calendar-apply'));
    expect(onPickRange).toHaveBeenCalledWith('2026-11-10', '2026-11-10');
  });

  it('builds an ordered range from backwards clicks and applies it once', () => {
    const onPickRange = vi.fn();
    renderCalendar({ onPickRange });
    fireEvent.click(screen.getByTestId('chat-calendar-day-2026-11-20'));
    expect(onPickRange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('chat-calendar-day-2026-11-12'));
    // Диапазон показан (9 дней), но ещё не применён.
    expect(onPickRange).not.toHaveBeenCalled();
    expect(screen.getByTestId('chat-calendar-title').textContent).toBe('9 дней');
    fireEvent.click(screen.getByTestId('chat-calendar-apply'));
    expect(onPickRange).toHaveBeenCalledWith('2026-11-12', '2026-11-20');
    expect(onPickRange).toHaveBeenCalledTimes(1);
  });

  it('restarts the selection when a completed range gets another click', () => {
    renderCalendar();
    fireEvent.click(screen.getByTestId('chat-calendar-day-2026-11-12'));
    fireEvent.click(screen.getByTestId('chat-calendar-day-2026-11-20'));
    expect(screen.getByTestId('chat-calendar-title').textContent).toBe('9 дней');
    fireEvent.click(screen.getByTestId('chat-calendar-day-2026-11-25'));
    expect(screen.getByTestId('chat-calendar-title').textContent).toBe('1 день');
  });

  it('pre-fills the selection from the current filter', () => {
    renderCalendar({ selectedFrom: '2026-11-12', selectedTo: '2026-11-16' });
    expect(screen.getByTestId('chat-calendar-title').textContent).toBe('5 дней');
    expect(screen.getByTestId('chat-calendar-floating-date')).toBeTruthy();
  });

  it('opens the drum picker from the title and returns with Отмена', () => {
    renderCalendar();
    fireEvent.click(screen.getByTestId('chat-calendar-title'));
    expect(screen.getByTestId('chat-calendar-drum-months')).toBeTruthy();
    expect(screen.getByTestId('chat-calendar-drum-years')).toBeTruthy();
    expect(screen.getByTestId('chat-calendar-picker-apply')).toBeTruthy();
    fireEvent.click(screen.getByTestId('chat-calendar-picker-cancel'));
    expect(screen.queryByTestId('chat-calendar-drum-months')).toBeNull();
    expect(screen.getByTestId('chat-calendar-scroll')).toBeTruthy();
  });

  it('closes without applying from the Отмена button', () => {
    const onClose = vi.fn();
    const onPickRange = vi.fn();
    renderCalendar({ onClose, onPickRange });
    fireEvent.click(screen.getByTestId('chat-calendar-day-2026-11-29'));
    fireEvent.click(screen.getByTestId('chat-calendar-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onPickRange).not.toHaveBeenCalled();
  });
});
