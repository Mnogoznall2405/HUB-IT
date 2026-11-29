import { describe, expect, it } from 'vitest';
import {
  COMPOSER_EMOJI_EMBED,
  composerContentsOps,
  composerEmojiTextReplacements,
  composerOpsToPlainText,
  composerPlainSlice,
  composerQuillIndexToTextOffset,
  composerTextOffsetToQuillIndex,
} from './chatComposerRichModel';

describe('chatComposerRichModel', () => {
  it('keeps the logical value as Unicode while converting emoji to embeds', () => {
    const ops = composerContentsOps('привет 😂👨‍💻!');
    expect(ops).toEqual([
      { insert: 'привет ' },
      { insert: { [COMPOSER_EMOJI_EMBED]: '😂' } },
      { insert: { [COMPOSER_EMOJI_EMBED]: '👨‍💻' } },
      { insert: '!\n' },
    ]);
    expect(composerOpsToPlainText(ops)).toBe('привет 😂👨‍💻!');
  });

  it('maps textarea UTF-16 offsets across atomically rendered emoji', () => {
    const ops = composerContentsOps('a😂b');
    expect(composerQuillIndexToTextOffset(ops, 0)).toBe(0);
    expect(composerQuillIndexToTextOffset(ops, 1)).toBe(1);
    expect(composerQuillIndexToTextOffset(ops, 2)).toBe(3);
    expect(composerQuillIndexToTextOffset(ops, 3)).toBe(4);
    expect(composerTextOffsetToQuillIndex(ops, 0)).toBe(0);
    expect(composerTextOffsetToQuillIndex(ops, 1)).toBe(1);
    expect(composerTextOffsetToQuillIndex(ops, 3)).toBe(2);
    expect(composerTextOffsetToQuillIndex(ops, 4)).toBe(3);
  });

  it('finds raw Unicode emoji inserted by keyboards or paste', () => {
    expect(composerEmojiTextReplacements([{ insert: 'x😂 y❤️\n' }])).toEqual([
      { index: 1, length: '😂'.length, emoji: '😂' },
      { index: 5, length: '❤️'.length, emoji: '❤️' },
    ]);
  });

  it('serializes a copied range without stripping intentional newlines', () => {
    const ops = composerContentsOps('a\n😂b');
    expect(composerPlainSlice(ops, 1, 2)).toBe('\n😂');
    expect(composerOpsToPlainText(ops)).toBe('a\n😂b');
  });
});
