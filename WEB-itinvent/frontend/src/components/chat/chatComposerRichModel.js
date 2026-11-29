import { splitEmojiText } from '../../lib/chat/emojiImages';

export const COMPOSER_EMOJI_EMBED = 'chatComposerEmoji';

function opsList(delta) {
  return Array.isArray(delta) ? delta : (delta?.ops || []);
}

function insertOps(value, { trailingNewline = false } = {}) {
  const ops = [];
  let textBuffer = '';
  const flushText = () => {
    if (!textBuffer) return;
    ops.push({ insert: textBuffer });
    textBuffer = '';
  };
  splitEmojiText(String(value ?? '')).forEach((part) => {
    if (part.type === 'emoji') {
      flushText();
      ops.push({ insert: { [COMPOSER_EMOJI_EMBED]: part.value } });
    } else {
      textBuffer += part.value;
    }
  });
  flushText();
  if (trailingNewline) {
    const last = ops[ops.length - 1];
    if (last && typeof last.insert === 'string') last.insert += '\n';
    else ops.push({ insert: '\n' });
  }
  return ops;
}

export function composerContentsOps(value) {
  return insertOps(value, { trailingNewline: true });
}

export function composerInsertOps(value) {
  return insertOps(value);
}

export function composerOpsToPlainText(delta, { stripSentinel = true } = {}) {
  let result = '';
  opsList(delta).forEach((op) => {
    if (typeof op.insert === 'string') result += op.insert;
    else if (typeof op.insert?.[COMPOSER_EMOJI_EMBED] === 'string') result += op.insert[COMPOSER_EMOJI_EMBED];
  });
  return stripSentinel && result.endsWith('\n') ? result.slice(0, -1) : result;
}

function opQuillLength(op) {
  return typeof op.insert === 'string' ? op.insert.length : 1;
}

function opPlainLength(op) {
  if (typeof op.insert === 'string') return op.insert.length;
  const emoji = op.insert?.[COMPOSER_EMOJI_EMBED];
  return typeof emoji === 'string' ? emoji.length : 1;
}

export function composerQuillIndexToTextOffset(delta, quillIndex) {
  const target = Math.max(0, Number(quillIndex) || 0);
  let quillOffset = 0;
  let textOffset = 0;
  for (const op of opsList(delta)) {
    const qLength = opQuillLength(op);
    const plainLength = opPlainLength(op);
    if (target <= quillOffset + qLength) {
      const inside = target - quillOffset;
      return textOffset + (typeof op.insert === 'string' ? inside : (inside > 0 ? plainLength : 0));
    }
    quillOffset += qLength;
    textOffset += plainLength;
  }
  return textOffset;
}

export function composerTextOffsetToQuillIndex(delta, textTarget) {
  const target = Math.max(0, Number(textTarget) || 0);
  let quillOffset = 0;
  let textOffset = 0;
  for (const op of opsList(delta)) {
    const qLength = opQuillLength(op);
    const plainLength = opPlainLength(op);
    if (target <= textOffset + plainLength) {
      const inside = target - textOffset;
      if (typeof op.insert === 'string') return quillOffset + inside;
      return quillOffset + (inside > 0 ? 1 : 0);
    }
    quillOffset += qLength;
    textOffset += plainLength;
  }
  return quillOffset;
}

export function composerEmojiTextReplacements(delta) {
  const replacements = [];
  let quillOffset = 0;
  opsList(delta).forEach((op) => {
    if (typeof op.insert !== 'string') {
      quillOffset += 1;
      return;
    }
    let localOffset = 0;
    splitEmojiText(op.insert).forEach((part) => {
      if (part.type === 'emoji') {
        replacements.push({
          index: quillOffset + localOffset,
          length: part.value.length,
          emoji: part.value,
        });
      }
      localOffset += part.value.length;
    });
    quillOffset += op.insert.length;
  });
  return replacements;
}

export function composerPlainSlice(delta, index, length) {
  const ops = [];
  let remainingStart = Math.max(0, Number(index) || 0);
  let remainingLength = Math.max(0, Number(length) || 0);
  opsList(delta).forEach((op) => {
    if (!remainingLength) return;
    const qLength = opQuillLength(op);
    if (remainingStart >= qLength) {
      remainingStart -= qLength;
      return;
    }
    const take = Math.min(remainingLength, qLength - remainingStart);
    if (typeof op.insert === 'string') {
      ops.push({ insert: op.insert.slice(remainingStart, remainingStart + take) });
    } else if (take > 0) {
      ops.push({ insert: op.insert });
    }
    remainingLength -= take;
    remainingStart = 0;
  });
  return composerOpsToPlainText(ops, { stripSentinel: false });
}
