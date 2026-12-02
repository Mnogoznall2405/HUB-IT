import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import MyFilesRetentionPicker, { formatRetentionDaysFull } from './MyFilesRetentionPicker';

describe('formatRetentionDaysFull', () => {
  it('uses correct russian plural forms', () => {
    expect(formatRetentionDaysFull(1)).toBe('1 день');
    expect(formatRetentionDaysFull(3)).toBe('3 дня');
    expect(formatRetentionDaysFull(7)).toBe('7 дней');
    expect(formatRetentionDaysFull(10)).toBe('10 дней');
    expect(formatRetentionDaysFull(30)).toBe('30 дней');
    expect(formatRetentionDaysFull(0)).toBe('Навсегда');
  });
});

describe('MyFilesRetentionPicker', () => {
  it('renders every retention option as a segmented choice', () => {
    render(<MyFilesRetentionPicker value={null} onChange={() => {}} />);

    expect(screen.getByTestId('my-files-retention-picker')).toBeInTheDocument();
    for (const days of [1, 3, 7, 10, 30, 0]) {
      expect(screen.getByTestId(`my-files-retention-option-${days}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId('my-files-retention-option-1')).toHaveTextContent('1 день');
    expect(screen.getByTestId('my-files-retention-option-3')).toHaveTextContent('3 дня');
    expect(screen.getByTestId('my-files-retention-option-7')).toHaveTextContent('7 дней');
    expect(screen.getByTestId('my-files-retention-option-0')).toHaveTextContent('Навсегда');
  });

  it('shows no expiry hint until a choice is made', () => {
    render(<MyFilesRetentionPicker value={null} onChange={() => {}} />);
    expect(screen.queryByTestId('my-files-expiry-date')).not.toBeInTheDocument();
  });

  it('reports the numeric choice through onChange', () => {
    const onChange = vi.fn();
    render(<MyFilesRetentionPicker value={null} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('my-files-retention-option-7'));
    expect(onChange).toHaveBeenCalledWith(7);

    fireEvent.click(screen.getByTestId('my-files-retention-option-0'));
    expect(onChange).toHaveBeenCalledWith(0);
  });

  it('never reports null when the selected option is clicked again', () => {
    const onChange = vi.fn();
    render(<MyFilesRetentionPicker value={7} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('my-files-retention-option-7'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows the computed expiry caption for a finite choice', () => {
    render(<MyFilesRetentionPicker value={3} onChange={() => {}} />);

    const hint = screen.getByTestId('my-files-expiry-date');
    expect(hint).toHaveTextContent('Файлы будут удалены');
    expect(hint).toHaveTextContent('Публичные ссылки перестанут работать');
  });

  it('explains the forever choice instead of an expiry date', () => {
    render(<MyFilesRetentionPicker value={0} onChange={() => {}} />);

    const hint = screen.getByTestId('my-files-expiry-date');
    expect(hint).toHaveTextContent('не будут удаляться автоматически');
  });
});
