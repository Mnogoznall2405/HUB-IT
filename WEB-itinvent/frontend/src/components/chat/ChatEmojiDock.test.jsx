import React from 'react';
import { render, screen } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ChatEmojiDock from './ChatEmojiDock';

const theme = createTheme();
const ui = { borderSoft: '#dbe3ec', textSecondary: '#64748b' };

const renderDock = (dockProps = {}) => {
  const wrap = document.createElement('div');
  document.body.appendChild(wrap);
  const utils = render(
    <ThemeProvider theme={theme}>
      <ChatEmojiDock
        theme={theme}
        ui={ui}
        currentUserId="user-1"
        onInsertEmoji={vi.fn()}
        onSendSticker={vi.fn()}
        onClose={vi.fn()}
        {...dockProps}
      />
    </ThemeProvider>,
    { container: wrap },
  );
  return { wrap, ...utils };
};

describe('ChatEmojiDock visibility', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  // Регрессия issue #88: скрытый keep-alive док обязан сохранять layout
  // поддерева. display:none обнуляет размеры — при unhide emoji-picker-react
  // заново прогонял каскад виртуализации (два рендера по ~1000 fibers,
  // ~20-50 мс до интерактивности). visibility:hidden прячет визуально и
  // убирает из hit-test/a11y-дерева, но сохраняет геометрию и скролл панели.
  it('hides with visibility, not display:none — layout is preserved while hidden', () => {
    renderDock({ hidden: true });
    const dock = screen.getByTestId('chat-emoji-dock');
    expect(getComputedStyle(dock).visibility).toBe('hidden');
    expect(getComputedStyle(dock).display).not.toBe('none');
  });

  it('stays visible in the flex flow when not hidden', () => {
    renderDock();
    const dock = screen.getByTestId('chat-emoji-dock');
    expect(getComputedStyle(dock).visibility).toBe('visible');
    expect(getComputedStyle(dock).position).not.toBe('absolute');
  });

  it('leaves the flex flow while hidden in column mode so the thread expands', () => {
    // Скрытая колонка выходит из потока (переписка занимает всю ширину),
    // но держит тот же прямоугольник у правого края — внутренний layout
    // панели не меняется между hidden/visible.
    renderDock({ hidden: true });
    const dock = screen.getByTestId('chat-emoji-dock');
    expect(dock).toHaveAttribute('data-layout', 'column');
    expect(getComputedStyle(dock).position).toBe('absolute');
  });
});
