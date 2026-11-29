// Автоподсказка эмодзи по `:keyword` в композере (issue #82, Telegram
// Desktop parity). Тесты идут через реальный CLDR-индекс (чанк резолвится
// vitest напрямую) и реальный композер — без моков данных: проверяется
// вся цепочка «триггер → reverse-поиск → клавиатура → вставка».
// Сценарии, которые ловит только эта связка: регрессия charset-триггера,
// гонка «Enter отправляет сообщение вместо вставки», потеря caret после
// вставки, конфликт с потоком упоминаний.
import React, { useRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import ChatComposer from './ChatComposer';
import { buildChatUiTokens } from './chatUiTokens';
import {
  ensureEmojiKeywordIndex,
  resetEmojiKeywordIndexForTests,
} from '../../lib/chat/emojiKeywordIndex';

vi.mock('emoji-picker-react', () => ({ default: () => null }));
const agentAccessState = vi.hoisted(() => ({ current: { allowed: true, loading: false, error: false } }));
vi.mock('./useAiAgentAccess', () => ({ default: () => agentAccessState.current }));
vi.mock('../../api/chatStickers', async (importOriginal) => ({
  ...await importOriginal(),
  chatStickersAPI: {
    listPacks: async () => ({
      items: [{
        id: 'test-pack',
        short_name: 'TestPack',
        title: 'Test pack',
        stickers: [{ id: 'test-heart', emoji: '❤️', format: 'static' }],
      }],
    }),
    listFavorites: async () => ({ items: [] }),
    listRecentStickers: async () => ({ items: [], version: 0 }),
  },
}));

const theme = createTheme();
const candidates = [{ id: 1, full_name: 'Анна Иванова', username: 'anna' }, { id: 2, full_name: 'Борис Петров', username: 'boris' }];

function Fixture({ initialText = '', ui, ...props }) {
  const [text, setText] = useState(initialText);
  const ref = useRef(null);
  return <ThemeProvider theme={theme}><ChatComposer theme={theme} ui={ui || buildChatUiTokens(theme)} compactMobile={false}
    activeConversationId="chat" selectedFiles={[]} composerRef={ref} messageText={text} onMessageTextChange={setText}
    mentionCandidates={candidates} {...props} /></ThemeProvider>;
}

const input = () => screen.getByRole('textbox', { name: 'Сообщение' });
const typeQuery = (value) => fireEvent.change(input(), { target: { value } });
const emojiListbox = () => screen.queryByTestId('chat-emoji-suggestions');

beforeAll(async () => {
  // Реальный индекс один раз на файл: 1941 эмодзи, ~12k ключевых слов.
  await ensureEmojiKeywordIndex();
});

afterAll(() => {
  resetEmojiKeywordIndexForTests(null);
});

describe('composer emoji autocomplete on :keyword', () => {
  it('opens the vertical suggestion list for a cyrillic query', () => {
    render(<Fixture />);
    expect(emojiListbox()).not.toBeInTheDocument();
    typeQuery(':сов');
    expect(emojiListbox()).toBeInTheDocument();
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('сова');
    expect(input()).toHaveAttribute('aria-expanded', 'true');
    expect(input()).toHaveAttribute('aria-controls', emojiListbox().id);
  });

  it('opens for latin queries too (EN keywords)', () => {
    render(<Fixture />);
    typeQuery(':owl');
    expect(emojiListbox()).toBeInTheDocument();
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('owl');
  });

  it.each([':с', '12:30', 'abc:сов', 'привет:сов'])('does not open for %j', (value) => {
    render(<Fixture />);
    typeQuery(value);
    expect(emojiListbox()).not.toBeInTheDocument();
    expect(input()).toHaveAttribute('aria-expanded', 'false');
  });

  it('inserts the active emoji with Enter, replacing the :token', () => {
    const keyDown = vi.fn();
    render(<Fixture onComposerKeyDown={keyDown} />);
    typeQuery('привет :сов');
    expect(emojiListbox()).toBeInTheDocument();
    fireEvent.keyDown(input(), { key: 'Enter' });
    // Enter съедается списком — отправки сообщения не происходит.
    expect(keyDown).not.toHaveBeenCalled();
    expect(input()).toHaveValue('привет 🦉 ');
    expect(emojiListbox()).not.toBeInTheDocument();
    // Следующий Enter — уже обычная отправка.
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(keyDown).toHaveBeenCalledTimes(1);
  });

  it('navigates with arrows and inserts the chosen emoji with Tab', () => {
    render(<Fixture />);
    typeQuery(':умор');
    const first = screen.getByRole('option', { selected: true });
    expect(first).toHaveTextContent('умора');
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    const selected = screen.getByRole('option', { selected: true });
    expect(selected).not.toBe(first);
    expect(input()).toHaveAttribute('aria-activedescendant', selected.id);
    fireEvent.keyDown(input(), { key: 'Tab' });
    // 🤣 идёт первым в unicode-порядке, ↓ переносит выбор на 😂.
    expect(input()).toHaveValue('😂 ');
  });

  it('places the caret after the inserted emoji', async () => {
    render(<Fixture />);
    typeQuery(':сов');
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(input()).toHaveValue('🦉 ');
    await vi.waitFor(() => {
      expect(input().selectionStart).toBe('🦉 '.length);
    });
  });

  it('Escape hides only the list and re-arms when the query changes', () => {
    const keyDown = vi.fn();
    render(<Fixture onComposerKeyDown={keyDown} />);
    typeQuery(':сов');
    expect(emojiListbox()).toBeInTheDocument();
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(emojiListbox()).not.toBeInTheDocument();
    // Esc не ушёл ни в отмену ответа, ни в отправку.
    expect(keyDown).not.toHaveBeenCalled();
    // Тот же запрос — список всё ещё скрыт (поведение Telegram Desktop).
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(emojiListbox()).not.toBeInTheDocument();
    // Новая буква перевооружает подсказку.
    typeQuery(':сова');
    expect(emojiListbox()).toBeInTheDocument();
  });

  it('closes before the reply cancel in the Escape chain', () => {
    const cancel = vi.fn();
    render(<Fixture replyMessage={{ id: 'r' }} onClearReply={cancel} />);
    typeQuery(':сов');
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(cancel).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('inserts the emoji on mouse click', () => {
    render(<Fixture />);
    typeQuery(':owl');
    fireEvent.click(screen.getAllByRole('option')[0]);
    expect(input()).toHaveValue('🦉 ');
    expect(emojiListbox()).not.toBeInTheDocument();
  });

  it('does not turn Shift+Enter into emoji insertion', () => {
    const keyDown = vi.fn();
    render(<Fixture onComposerKeyDown={keyDown} />);
    typeQuery(':сов');
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true });
    expect(input()).toHaveValue(':сов');
    expect(keyDown).toHaveBeenCalledTimes(1);
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('does not insert during IME composition: %j', (event) => {
    const keyDown = vi.fn();
    render(<Fixture onComposerKeyDown={keyDown} />);
    typeQuery(':сов');
    fireEvent.keyDown(input(), { key: 'Enter', ...event });
    expect(input()).toHaveValue(':сов');
    expect(keyDown).not.toHaveBeenCalled();
  });

  it('keeps the mention flow working alongside (disjoint triggers)', () => {
    render(<Fixture />);
    typeQuery('@');
    expect(screen.getByTestId('chat-mention-suggestions')).toBeInTheDocument();
    expect(emojiListbox()).not.toBeInTheDocument();
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(input()).toHaveValue('@boris ');
    // После вставки упоминания emoji-подсказка не открывается сама.
    expect(emojiListbox()).not.toBeInTheDocument();
  });

  it('drops the trigger when a space is typed inside the query', () => {
    render(<Fixture />);
    typeQuery(':сов');
    expect(emojiListbox()).toBeInTheDocument();
    typeQuery(':сов ');
    expect(emojiListbox()).not.toBeInTheDocument();
    expect(input()).toHaveAttribute('aria-expanded', 'false');
  });

  it('clears suggestions when switching conversations', () => {
    const { rerender } = render(<Fixture />);
    typeQuery(':сов');
    expect(emojiListbox()).toBeInTheDocument();
    rerender(<Fixture activeConversationId="another-chat" />);
    expect(emojiListbox()).not.toBeInTheDocument();
  });
});

describe('composer emoji suggestions for a plain word', () => {
  it('restores the exact word with Backspace without reopening suggestions', () => {
    render(<Fixture />);
    typeQuery('Сердце');
    fireEvent.click(screen.getByRole('option', { name: 'алое сердце' }));
    input().setSelectionRange(2, 2);
    fireEvent.keyDown(input(), { key: 'Backspace' });
    expect(input()).toHaveValue('Сердце');
    fireEvent.keyUp(input(), { key: 'Backspace' });
    expect(emojiListbox()).not.toBeInTheDocument();
  });

  it('restores the word on a virtual keyboard backward deletion', () => {
    render(<Fixture compactMobile />);
    typeQuery('сердце');
    fireEvent.click(screen.getByRole('option', { name: 'алое сердце' }));
    fireEvent.input(input(), { target: { value: '' }, inputType: 'deleteContentBackward' });
    expect(input()).toHaveValue('сердце');
  });

  it('does not restore a word after editing the replacement or switching chat', () => {
    const { rerender } = render(<Fixture />);
    typeQuery('сердце');
    fireEvent.click(screen.getByRole('option', { name: 'алое сердце' }));
    typeQuery('❤️!');
    typeQuery('❤️');
    input().setSelectionRange(2, 2);
    expect(fireEvent.keyDown(input(), { key: 'Backspace' })).toBe(true);
    typeQuery('сердце');
    fireEvent.click(screen.getByRole('option', { name: 'алое сердце' }));
    rerender(<Fixture activeConversationId="another-chat" />);
    input().setSelectionRange(2, 2);
    expect(fireEvent.keyDown(input(), { key: 'Backspace' })).toBe(true);
  });

  it('suggests hearts for "сердце" and replaces the word when chosen', () => {
    render(<Fixture />);
    typeQuery('сердце');
    const heart = screen.getByRole('option', { name: 'алое сердце' });
    expect(emojiListbox()).toHaveAttribute('aria-orientation', 'horizontal');
    fireEvent.click(heart);
    expect(input()).toHaveValue('❤️');
    expect(emojiListbox()).not.toBeInTheDocument();
  });

  it('lets Enter send a plain word unless the user selects a suggestion', () => {
    const send = vi.fn();
    render(<Fixture onComposerKeyDown={send} />);
    typeQuery('heart');
    expect(emojiListbox()).toBeInTheDocument();
    expect(input()).not.toHaveAttribute('aria-activedescendant');
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(input()).toHaveValue('heart');
    fireEvent.keyDown(input(), { key: 'ArrowRight' });
    expect(screen.getByRole('option', { selected: true })).toBeInTheDocument();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(input()).not.toHaveValue('heart');
  });

  it.each(['сердц', 'моё сердце', 'сердце ', 'https://heart'])('does not suggest for %j', (value) => {
    render(<Fixture />);
    typeQuery(value);
    expect(emojiListbox()).not.toBeInTheDocument();
  });

  it('does not add plain-word suggestions to AI Chat', () => {
    render(<Fixture isAiConversation />);
    typeQuery('сердце');
    expect(emojiListbox()).not.toBeInTheDocument();
  });
});

describe('composer sticker suggestions', () => {
  it('offers a sticker after picking a heart, sends it, and clears the emoji', async () => {
    const send = vi.fn().mockResolvedValue(true);
    render(<Fixture currentUserId={836} onSendSticker={send} />);
    typeQuery('сердце');
    fireEvent.click(screen.getByRole('option', { name: 'алое сердце' }));
    const popup = await screen.findByRole('listbox', { name: 'Подходящие стикеры' });
    expect(input()).toHaveAttribute('aria-controls', popup.id);
    fireEvent.keyDown(input(), { key: 'ArrowUp' });
    const choice = screen.getByRole('option', { selected: true });
    expect(input()).toHaveAttribute('aria-activedescendant', choice.id);
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: 'test-heart' }));
    await waitFor(() => expect(input()).toHaveValue(''));
  });

  it('closes the suggestions when the draft stops being a single emoji', async () => {
    render(<Fixture currentUserId={837} onSendSticker={vi.fn()} />);
    typeQuery('❤️');
    await screen.findByRole('listbox', { name: 'Подходящие стикеры' });
    for (const text of ['спасибо ❤️', '❤️❤️', '❤️ ']) {
      typeQuery(text);
      expect(screen.queryByRole('listbox', { name: 'Подходящие стикеры' })).not.toBeInTheDocument();
    }
  });

  it('preserves text entered while the sticker is being sent', async () => {
    let finish;
    const send = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    render(<Fixture currentUserId={838} onSendSticker={send} />);
    typeQuery('❤️');
    await screen.findByRole('listbox', { name: 'Подходящие стикеры' });
    fireEvent.click(screen.getByRole('option'));
    typeQuery('новый черновик');
    await act(async () => finish(true));
    expect(input()).toHaveValue('новый черновик');
  });
});
