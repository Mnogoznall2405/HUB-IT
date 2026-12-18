import { forwardRef, useEffect, useRef } from 'react';
import { Box } from '@mui/material';
import Quill, { Delta } from 'quill/core.js';
import ImageBlot from 'quill/formats/image.js';
import { emojiImageCandidates, emojiImageUrl } from '../../lib/chat/emojiImages';
import {
  COMPOSER_EMOJI_EMBED,
  composerContentsOps,
  composerEmojiTextReplacements,
  composerInsertOps,
  composerOpsToPlainText,
  composerPlainSlice,
  composerQuillIndexToTextOffset,
  composerTextOffsetToQuillIndex,
} from './chatComposerRichModel';

class ComposerEmojiBlot extends ImageBlot {
  static blotName = COMPOSER_EMOJI_EMBED;
  static className = 'chat-composer-emoji-token';

  static create(value) {
    const emoji = String(value || '');
    const node = super.create('');
    const candidates = emojiImageCandidates(emoji);
    node.dataset.chatEmoji = emoji;
    node.alt = emoji;
    node.draggable = false;
    node.decoding = 'async';
    node.dataset.candidateIndex = '0';
    node.src = emojiImageUrl(candidates[0] || '');
    node.addEventListener('error', () => {
      const nextIndex = Number(node.dataset.candidateIndex || 0) + 1;
      const next = candidates[nextIndex];
      if (!next) return;
      node.dataset.candidateIndex = String(nextIndex);
      node.src = emojiImageUrl(next);
    });
    return node;
  }

  static value(node) {
    return node.dataset?.chatEmoji || node.alt || '';
  }
}

Quill.register(`formats/${COMPOSER_EMOJI_EMBED}`, ComposerEmojiBlot, true);

function assignRef(ref, value) {
  if (typeof ref === 'function') ref(value);
  else if (ref) ref.current = value;
}

function selectionToTextRange(quill, fallbackRange) {
  const contents = quill.getContents();
  const plainLength = composerOpsToPlainText(contents).length;
  const range = quill.getSelection() || fallbackRange || { index: plainLength, length: 0 };
  const start = Math.min(plainLength, composerQuillIndexToTextOffset(contents, range.index));
  const end = Math.min(plainLength, composerQuillIndexToTextOffset(contents, range.index + range.length));
  return { start, end };
}

function setTextSelection(quill, start, end) {
  const contents = quill.getContents();
  const qStart = composerTextOffsetToQuillIndex(contents, start);
  const qEnd = composerTextOffsetToQuillIndex(contents, end);
  quill.setSelection(qStart, Math.max(0, qEnd - qStart), 'silent');
  return { index: qStart, length: Math.max(0, qEnd - qStart) };
}

function quillInsertedLength(ops) {
  return ops.reduce((sum, op) => sum + (typeof op.insert === 'string' ? op.insert.length : 1), 0);
}

function insertPlainText(quill, text) {
  const range = quill.getSelection(true) || { index: Math.max(0, quill.getLength() - 1), length: 0 };
  const insertOps = composerInsertOps(text);
  const delta = new Delta();
  if (range.index > 0) delta.retain(range.index);
  if (range.length > 0) delta.delete(range.length);
  insertOps.forEach((op) => delta.push(op));
  quill.updateContents(delta, 'user');
  const nextIndex = range.index + quillInsertedLength(insertOps);
  quill.setSelection(nextIndex, 0, 'silent');
}

const ATTRIBUTE_PROPS = /^(aria-|data-|id$|role$|tabIndex$|enterKeyHint$)/;

const ChatComposerRichInput = forwardRef(function ChatComposerRichInput({
  value = '',
  placeholder = '',
  onChange,
  onKeyDown,
  onSelect,
  onClick,
  onKeyUp,
  onFocus,
  onBlur,
  onPaste,
  style,
  editorSx,
  ...domProps
}, ref) {
  const mountRef = useRef(null);
  const quillRef = useRef(null);
  const rootRef = useRef(null);
  const valueRef = useRef(value);
  const handlersRef = useRef({});
  const lastInputTypeRef = useRef('');
  const composingRef = useRef(false);
  const selectionFallbackRef = useRef(null);
  const appliedAttributesRef = useRef([]);
  const emittedValueVersionsRef = useRef(new Map());
  const emittedVersionRef = useRef(0);
  valueRef.current = value;
  handlersRef.current = { onChange, onKeyDown, onSelect, onClick, onKeyUp, onFocus, onBlur, onPaste };

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return undefined;
    const quill = new Quill(mount, { placeholder });
    quillRef.current = quill;
    const root = quill.root;
    rootRef.current = root;
    root.setAttribute('role', root.getAttribute('role') || 'textbox');
    root.setAttribute('aria-multiline', 'true');
    root.tabIndex = 0;

    const readValue = () => composerOpsToPlainText(quill.getContents());
    const readSelection = () => selectionToTextRange(quill, selectionFallbackRef.current);
    const normalizeEmojiBlots = () => {
      const replacements = composerEmojiTextReplacements(quill.getContents());
      if (!replacements.length) return;
      const selection = readSelection();
      replacements.slice().reverse().forEach((replacement) => {
        quill.deleteText(replacement.index, replacement.length, 'silent');
        quill.insertEmbed(replacement.index, COMPOSER_EMOJI_EMBED, replacement.emoji, 'silent');
      });
      selectionFallbackRef.current = setTextSelection(quill, selection.start, selection.end);
    };
    Object.defineProperties(root, {
      value: {
        configurable: true,
        get: readValue,
        set(nextValue) {
          const text = String(nextValue ?? '');
          quill.setContents(new Delta(composerContentsOps(text)), 'silent');
          normalizeEmojiBlots();
          selectionFallbackRef.current = setTextSelection(quill, text.length, text.length);
        },
      },
      selectionStart: {
        configurable: true,
        get: () => readSelection().start,
        set(nextStart) {
          const current = readSelection();
          const start = Math.max(0, Number(nextStart) || 0);
          selectionFallbackRef.current = setTextSelection(quill, start, Math.max(start, current.end));
        },
      },
      selectionEnd: {
        configurable: true,
        get: () => readSelection().end,
        set(nextEnd) {
          const current = readSelection();
          const end = Math.max(0, Number(nextEnd) || 0);
          selectionFallbackRef.current = setTextSelection(quill, Math.min(current.start, end), end);
        },
      },
    });
    root.setSelectionRange = (start, end) => {
      selectionFallbackRef.current = setTextSelection(quill, start, end);
    };

    const emitChange = () => {
      const inputType = lastInputTypeRef.current;
      const emittedValue = readValue();
      emittedVersionRef.current += 1;
      emittedValueVersionsRef.current.set(emittedValue, emittedVersionRef.current);
      if (emittedValueVersionsRef.current.size > 40) {
        emittedValueVersionsRef.current.delete(emittedValueVersionsRef.current.keys().next().value);
      }
      lastInputTypeRef.current = '';
      handlersRef.current.onChange?.({
        type: 'change',
        target: root,
        currentTarget: root,
        nativeEvent: {
          inputType,
          isComposing: composingRef.current,
        },
        preventDefault() {},
        stopPropagation() {},
      });
    };

    let normalizeTimer = 0;
    const scheduleNormalize = () => {
      if (normalizeTimer) clearTimeout(normalizeTimer);
      normalizeTimer = setTimeout(() => {
        normalizeTimer = 0;
        normalizeEmojiBlots();
      }, 120);
    };
    const handleTextChange = (_delta, _old, source) => {
      if (source === 'silent') return;
      emitChange();
      if (!composingRef.current && composerEmojiTextReplacements(quill.getContents()).length) scheduleNormalize();
    };
    const handleSelectionChange = (range) => {
      if (!range) return;
      selectionFallbackRef.current = range;
      const active = document.activeElement === root || root.contains(document.activeElement);
      if (active) {
        handlersRef.current.onSelect?.({
          type: 'select',
          target: root,
          currentTarget: root,
          nativeEvent: null,
        });
      }
    };
    const handleDocumentSelectionChange = () => {
      const selection = document.getSelection?.();
      if (!selection || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      if (!root.contains(range.startContainer) && range.startContainer !== root) return;
      handlersRef.current.onSelect?.({
        type: 'select',
        target: root,
        currentTarget: root,
        nativeEvent: null,
      });
    };
    const handleBeforeInput = (event) => {
      lastInputTypeRef.current = event.inputType || '';
    };
    const handleUntrustedInput = (event) => {
      if (event.isTrusted) return;
      emitChange();
    };
    const handleCompositionStart = () => { composingRef.current = true; };
    const handleCompositionEnd = () => {
      composingRef.current = false;
      scheduleNormalize();
    };
    const handlePaste = (event) => {
      handlersRef.current.onPaste?.(event);
      if (event.defaultPrevented) return;
      const text = event.clipboardData?.getData?.('text/plain');
      if (!text) return;
      event.preventDefault();
      insertPlainText(quill, text);
    };
    const handleCopyOrCut = (event) => {
      const range = quill.getSelection();
      if (!range || !range.length || !event.clipboardData) return;
      const text = composerPlainSlice(quill.getContents(), range.index, range.length);
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
      if (event.type === 'cut') quill.deleteText(range.index, range.length, 'user');
    };

    quill.on('text-change', handleTextChange);
    quill.on('selection-change', handleSelectionChange);
    root.addEventListener('beforeinput', handleBeforeInput, true);
    root.addEventListener('input', handleUntrustedInput, true);
    root.addEventListener('change', handleUntrustedInput, true);
    root.addEventListener('compositionstart', handleCompositionStart, true);
    root.addEventListener('compositionend', handleCompositionEnd, true);
    root.addEventListener('keydown', (event) => handlersRef.current.onKeyDown?.(event), true);
    root.addEventListener('keyup', (event) => handlersRef.current.onKeyUp?.(event));
    root.addEventListener('click', (event) => handlersRef.current.onClick?.(event));
    root.addEventListener('focus', (event) => handlersRef.current.onFocus?.(event));
    root.addEventListener('blur', (event) => handlersRef.current.onBlur?.(event));
    root.addEventListener('paste', handlePaste, true);
    root.addEventListener('copy', handleCopyOrCut, true);
    root.addEventListener('cut', handleCopyOrCut, true);
    document.addEventListener('selectionchange', handleDocumentSelectionChange);

    quill.setContents(new Delta(composerContentsOps(valueRef.current)), 'silent');
    normalizeEmojiBlots();
    selectionFallbackRef.current = setTextSelection(quill, readValue().length, readValue().length);
    assignRef(ref, root);

    return () => {
      assignRef(ref, null);
      if (normalizeTimer) clearTimeout(normalizeTimer);
      quill.off('text-change', handleTextChange);
      quill.off('selection-change', handleSelectionChange);
      document.removeEventListener('selectionchange', handleDocumentSelectionChange);
      quillRef.current = null;
      rootRef.current = null;
      mount.innerHTML = '';
    };
    // Quill owns its DOM after the first mount; changing props are synchronized below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const quill = quillRef.current;
    if (!quill) return;
    const nextValue = String(value ?? '');
    const currentValue = composerOpsToPlainText(quill.getContents());
    if (currentValue === nextValue) return;
    const currentVersion = emittedValueVersionsRef.current.get(currentValue) || 0;
    const nextVersion = emittedValueVersionsRef.current.get(nextValue) || 0;
    if (nextValue && currentVersion && nextVersion && nextVersion < currentVersion) return;
    const selection = selectionToTextRange(quill, selectionFallbackRef.current);
    quill.setContents(new Delta(composerContentsOps(nextValue)), 'silent');
    selectionFallbackRef.current = setTextSelection(
      quill,
      Math.min(selection.start, nextValue.length),
      Math.min(selection.end, nextValue.length),
    );
  });

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    root.dataset.placeholder = placeholder || '';
    Object.entries(style || {}).forEach(([key, val]) => {
      root.style[key] = val;
    });
    const nextKeys = [];
    Object.entries(domProps).forEach(([key, val]) => {
      if (!ATTRIBUTE_PROPS.test(key) || val === undefined || val === null) return;
      const attribute = key === 'enterKeyHint' ? 'enterkeyhint' : key;
      // ARIA attributes are not HTML boolean attributes: they require explicit
      // "true"/"false" values, so serialize booleans instead of collapsing
      // them to empty-string presence.
      root.setAttribute(attribute, String(val));
      nextKeys.push(attribute);
    });
    appliedAttributesRef.current.forEach((attribute) => {
      if (!nextKeys.includes(attribute)) root.removeAttribute(attribute);
    });
    appliedAttributesRef.current = nextKeys;
  });

  return (
    <Box
      ref={mountRef}
      className="chat-composer-rich-input"
      sx={{
        width: '100%',
        minWidth: 0,
        '&.ql-container': { border: 'none', font: 'inherit' },
        '& .ql-editor': {
          position: 'relative',
          outline: 'none',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
          wordBreak: 'break-word',
          overflowY: 'auto',
          cursor: 'text',
        },
        '& .ql-editor.ql-blank::before': {
          content: 'attr(data-placeholder)',
          position: 'absolute',
          pointerEvents: 'none',
          opacity: 0.58,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          maxWidth: '100%',
        },
        '& .ql-clipboard': {
          position: 'absolute',
          width: '1px',
          height: '1px',
          overflow: 'hidden',
          clipPath: 'inset(50%)',
        },
        '& .chat-composer-emoji-token': {
          display: 'inline-block',
          width: '1.22em',
          height: '1.22em',
          margin: '0 0.04em',
          verticalAlign: '-0.26em',
          objectFit: 'contain',
          pointerEvents: 'none',
        },
        ...editorSx,
      }}
    />
  );
});

export default ChatComposerRichInput;
