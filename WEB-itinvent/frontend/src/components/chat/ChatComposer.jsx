import { Suspense, lazy, memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Avatar,
  Box,
  CircularProgress,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import ChatComposerRichInput from './ChatComposerRichInput';
import useAiAgentAccess from './useAiAgentAccess';
import { useChatEmojiUi } from './ChatEmojiUiContext';
import { ChatComposerScheduling, ScheduledMessagesBar } from './ChatScheduledMessages';
import ChatStickerSuggestions from './ChatStickerSuggestions';
import ChatEmojiSuggestions from './ChatEmojiSuggestions';
import { getSingleEmojiToken, getTrailingEmojiToken } from './stickerSearchIndex';
import {
  getComposerEmojiTrigger,
  prefetchEmojiKeywordIndex,
} from '../../lib/chat/emojiKeywordIndex';
import { alpha } from '@mui/material/styles';
import AttachFileRoundedIcon from '@mui/icons-material/AttachFileRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import InsertEmoticonRoundedIcon from '@mui/icons-material/InsertEmoticonRounded';
import KeyboardRoundedIcon from '@mui/icons-material/KeyboardRounded';
import MicRoundedIcon from '@mui/icons-material/MicRounded';
import SendRoundedIcon from '@mui/icons-material/SendRounded';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import StopRoundedIcon from '@mui/icons-material/StopRounded';
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded';

import {
  CHAT_DEFAULT_FONT_SIZES,
  CHAT_FONT_FAMILY,
  getChatComposerBodyFontSize,
  getChatComposerLineHeight,
} from './chatUiTokens';
import {
  CHAT_MESSAGE_BODY_MAX_LENGTH,
  CHAT_MESSAGE_COUNTER_THRESHOLD,
  formatFileSize,
  getPersonStatusLine,
  getSearchResultPreview,
} from './chatHelpers';
import { formatRuCount } from '../../lib/ruPlural';

const LazyChatEmojiPanel = lazy(() => import('./ChatEmojiPanel'));

const joinClasses = (...values) => values.filter(Boolean).join(' ');
const formatVoiceDuration = (seconds) => {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
};

const MENTION_QUERY_LIMIT = 32;
const MENTION_RESULT_LIMIT = 8;
const VOICE_RECORDING_WAVEFORM_BARS = 18;
const VOICE_RECORDING_BAR_PROFILE = [
  0.22, 0.52, 0.34, 0.78, 0.48, 0.92,
  0.58, 0.36, 0.72, 0.44, 0.84, 0.62,
  0.28, 0.68, 0.4, 0.76, 0.5, 0.3,
];

function clampRecordingLevel(value) {
  const numericValue = Number(value || 0);
  if (!Number.isFinite(numericValue)) return 0;
  return Math.max(0, Math.min(1, numericValue));
}

const VoiceRecordingActivity = memo(function VoiceRecordingActivity({
  theme,
  ui,
  compactMobile,
  voiceRecordingLevelRef,
}) {
  const rootRef = useRef(null);
  const initialLevel = clampRecordingLevel(voiceRecordingLevelRef?.current);
  const activeColor = ui.accentText || theme.palette.primary.main;
  const inactiveColor = theme.palette.mode === 'dark'
    ? alpha('#ffffff', 0.42)
    : alpha(theme.palette.text.primary, 0.32);
  const ringOpacity = 0.18 + initialLevel * 0.42;
  const ringScale = 1 + initialLevel * 0.52;

  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof window === 'undefined') return undefined;
    const bars = Array.from(root.querySelectorAll('[data-voice-wave-bar="true"]'));
    let frameId = null;

    const applyLevel = (value) => {
      const level = clampRecordingLevel(value);
      root.dataset.voiceActive = level > 0.12 ? 'true' : 'false';
      root.style.setProperty('--voice-level', level.toFixed(3));
      root.style.setProperty('--voice-ring-opacity', String((0.18 + level * 0.42).toFixed(3)));
      root.style.setProperty('--voice-ring-scale', String((1 + level * 0.52).toFixed(3)));
      bars.forEach((bar, index) => {
        const profile = VOICE_RECORDING_BAR_PROFILE[index % VOICE_RECORDING_BAR_PROFILE.length];
        const quietHeight = 3 + profile * 3.8;
        const activeHeight = compactMobile ? 22 : 24;
        const nextHeight = quietHeight + level * activeHeight * (0.42 + profile);
        bar.style.height = `${Math.min(compactMobile ? 24 : 26, nextHeight).toFixed(1)}px`;
        bar.style.opacity = String((0.42 + level * 0.5).toFixed(3));
      });
    };

    const tick = () => {
      applyLevel(voiceRecordingLevelRef?.current);
      frameId = window.requestAnimationFrame(tick);
    };

    applyLevel(voiceRecordingLevelRef?.current);
    frameId = window.requestAnimationFrame(tick);

    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [compactMobile, voiceRecordingLevelRef]);

  return (
    <Box
      ref={rootRef}
      data-testid="chat-voice-recording-activity"
      data-voice-active={initialLevel > 0.12 ? 'true' : 'false'}
      aria-hidden="true"
      sx={{
        '--voice-level': initialLevel.toFixed(3),
        '--voice-ring-opacity': ringOpacity.toFixed(3),
        '--voice-ring-scale': ringScale.toFixed(3),
        display: 'inline-flex',
        alignItems: 'center',
        gap: compactMobile ? 0.75 : 0.9,
        minWidth: compactMobile ? 110 : 122,
        height: compactMobile ? 28 : 30,
        flexShrink: 0,
      }}
    >
      <Box
        sx={{
          width: 18,
          height: 18,
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        <Box
          sx={{
            position: 'absolute',
            inset: 0,
            borderRadius: '50%',
            bgcolor: alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.24 : 0.18),
            opacity: 'var(--voice-ring-opacity)',
            transform: 'scale(var(--voice-ring-scale))',
            animation: 'voiceRecordingRing 1.2s ease-in-out infinite',
            '@keyframes voiceRecordingRing': {
              '0%, 100%': { opacity: 'var(--voice-ring-opacity)', transform: 'scale(var(--voice-ring-scale))' },
              '50%': { opacity: 0.1, transform: 'scale(1.45)' },
            },
            '@media (prefers-reduced-motion: reduce)': {
              animation: 'none',
            },
          }}
        />
        <Box
          sx={{
            width: 8,
            height: 8,
            borderRadius: '50%',
            bgcolor: theme.palette.error.main,
            boxShadow: `0 0 0 1px ${alpha(theme.palette.error.main, 0.18)}`,
            position: 'relative',
          }}
        />
      </Box>
      <Box
        data-testid="chat-voice-recording-waveform"
        sx={{
          width: compactMobile ? 84 : 94,
          height: compactMobile ? 26 : 28,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '2px',
          overflow: 'hidden',
        }}
      >
        {Array.from({ length: VOICE_RECORDING_WAVEFORM_BARS }).map((_, index) => {
          const profile = VOICE_RECORDING_BAR_PROFILE[index % VOICE_RECORDING_BAR_PROFILE.length];
          const initialHeight = 3 + profile * 3.8 + initialLevel * (compactMobile ? 22 : 24) * (0.42 + profile);
          return (
            <Box
              key={`voice-wave-${index}`}
              data-testid="chat-voice-recording-bar"
              data-voice-wave-bar="true"
              sx={{
                width: compactMobile ? 2.5 : 3,
                height: `${Math.min(compactMobile ? 24 : 26, initialHeight).toFixed(1)}px`,
                borderRadius: 999,
                bgcolor: activeColor,
                opacity: 0.42 + initialLevel * 0.5,
                transition: 'height 90ms linear, opacity 120ms ease, background-color 120ms ease',
                '@media (prefers-reduced-motion: reduce)': {
                  transition: 'none',
                },
                '[data-voice-active="false"] &': {
                  bgcolor: inactiveColor,
                },
              }}
            />
          );
        })}
      </Box>
    </Box>
  );
});

function getPersonDisplayName(person) {
  return String(person?.full_name || person?.name || person?.username || '').trim();
}

function getPersonMentionHandle(person) {
  const username = String(person?.username || '').trim().replace(/^@+/, '');
  if (username) return username;
  return getPersonDisplayName(person)
    .replace(/\s+/g, '_')
    .replace(/[^0-9A-Za-zА-Яа-яЁё_.-]+/g, '')
    .slice(0, 48);
}

function getPersonInitials(person) {
  const name = getPersonDisplayName(person);
  if (!name) return '@';
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase();
}

function normalizeMentionSearch(value) {
  return String(value || '').trim().replace(/^@+/, '').toLowerCase();
}

function filterMentionCandidates(candidates, query, limit = MENTION_RESULT_LIMIT) {
  const normalizedQuery = normalizeMentionSearch(query);
  const seen = new Set();
  const result = [];
  (Array.isArray(candidates) ? candidates : []).forEach((candidate) => {
    const person = candidate?.user || candidate;
    const id = Number(person?.id || 0);
    const handle = getPersonMentionHandle(person);
    const displayName = getPersonDisplayName(person);
    if (!handle && !displayName) return;
    const key = id > 0 ? `id:${id}` : `handle:${handle.toLowerCase()}`;
    if (seen.has(key)) return;
    const haystack = `${handle} ${displayName}`.toLowerCase();
    if (normalizedQuery && !haystack.includes(normalizedQuery)) return;
    seen.add(key);
    result.push(person);
  });
  return result.slice(0, limit);
}

export function getComposerMentionTrigger(value, caretPosition) {
  const text = String(value || '');
  const caret = Math.max(0, Math.min(Number(caretPosition ?? text.length), text.length));
  const beforeCaret = text.slice(0, caret);
  const atIndex = beforeCaret.lastIndexOf('@');
  if (atIndex < 0) return null;
  const charBeforeAt = atIndex > 0 ? beforeCaret[atIndex - 1] : '';
  if (charBeforeAt && !/\s/.test(charBeforeAt)) return null;
  const query = beforeCaret.slice(atIndex + 1);
  if (query.length > MENTION_QUERY_LIMIT || /\s/.test(query)) return null;
  return {
    start: atIndex,
    end: caret,
    query,
  };
}

const ChatComposer = memo(function ChatComposer({
  theme,
  ui,
  compactMobile,
  activeConversationId,
  selectedFiles,
  fileDialogOpen = false,
  fileCaption,
  onOpenFileDialog,
  onClearSelectedFiles,
  preparingFiles,
  sendingFiles,
  fileUploadProgress,
  selectedFilesSummary,
  replyMessage,
  onClearReply,
  editingMessage,
  onClearEditing,
  onOpenComposerMenu,
  composerRef,
  messageText,
  onMessageTextChange,
  onComposerKeyDown,
  onComposerSelectionSync,
  onOpenEmojiPicker: onOpenEmojiPickerProp,
  onCloseEmojiPicker: onCloseEmojiPickerProp,
  onEmojiHoverStart: onEmojiHoverStartProp,
  onEmojiHoverEnd: onEmojiHoverEndProp,
  onSendMessage,
  onComposerPaste,
  onComposerDrop,
  onComposerDragOver,
  onComposerDragLeave,
  onComposerFocusChange,
  mentionCandidates = [],
  onSearchMentionPeople,
  composerDockRef,
  keyboardInset = 0,
  mobileEmojiPickerOpen: mobileEmojiPickerOpenProp = false,
  emojiPickerOpen: emojiPickerOpenProp = false,
  emojiPanelMode: emojiPanelModeProp = 'popover',
  onInsertEmoji: onInsertEmojiProp,
  onSendSticker: onSendStickerProp,
  currentUserId = null,
  voiceRecording = false,
  voiceRecordingDuration = 0,
  voiceRecordingLevelRef = null,
  onStartVoiceRecording,
  onStopVoiceRecording,
  onCancelVoiceRecording,
  isAiConversation = false,
  isAiGenerating = false,
  onStopAiRun,
  scheduled = null,
}) {
  const agentAccess = useAiAgentAccess(activeConversationId, isAiConversation, currentUserId);
  // Phase 2: emoji-состояние приходит из ChatEmojiUiContext, чтобы его
  // переключение не перерисовывало ChatThread. Пропсы оставлены как fallback
  // для изолированного рендера композера (тесты, сторонние потребители).
  const emojiUi = useChatEmojiUi();
  const mobileEmojiPickerOpen = emojiUi?.mobileEmojiPickerOpen ?? mobileEmojiPickerOpenProp;
  const emojiPickerOpen = emojiUi?.emojiPickerOpen ?? emojiPickerOpenProp;
  const emojiPanelMode = emojiUi?.emojiPanelMode ?? emojiPanelModeProp;
  const onOpenEmojiPicker = emojiUi?.onOpenEmojiPicker ?? onOpenEmojiPickerProp;
  const onCloseEmojiPicker = emojiUi?.onCloseEmojiPicker ?? onCloseEmojiPickerProp;
  const onEmojiHoverStart = emojiUi?.onEmojiHoverStart ?? onEmojiHoverStartProp;
  const onEmojiHoverEnd = emojiUi?.onEmojiHoverEnd ?? onEmojiHoverEndProp;
  const onInsertEmoji = emojiUi?.onInsertEmoji ?? onInsertEmojiProp;
  const onSendSticker = emojiUi?.onSendSticker ?? onSendStickerProp;
  // "Send later": right click (desktop) or long press (touch) on the send button.
  const [scheduleMenuAnchor, setScheduleMenuAnchor] = useState(null);
  const [scheduledListOpen, setScheduledListOpen] = useState(false);
  const scheduleLongPressRef = useRef({ timer: null, fired: false });
  const clearScheduleLongPress = useCallback(() => {
    if (scheduleLongPressRef.current.timer) clearTimeout(scheduleLongPressRef.current.timer);
    scheduleLongPressRef.current.timer = null;
  }, []);
  const density = ui.density || {};
  const composerFontSize = getChatComposerBodyFontSize(ui, compactMobile);
  const composerLineHeight = getChatComposerLineHeight(ui, compactMobile);
  const composerAuxFontSize = density.composerAuxFontSize || CHAT_DEFAULT_FONT_SIZES.composerAux;
  const safeKeyboardInset = compactMobile ? Math.max(0, Math.round(Number(keyboardInset || 0))) : 0;
  const composerBg = ui.composerBg || (theme.palette.mode === 'dark' ? '#1c1c1e' : '#ffffff');
  // Д2-4 (раздел 29, п.3): полоса ввода плоская, во всю ширину ленты — фон полосы
  // и дока единый (composerDockBg/composerInputBg), без капсулы и хвостика.
  const composerDockBg = ui.composerDockBg || ui.composerBg || composerBg;
  const composerStripBg = ui.composerInputBg || ui.composerDockBg || composerBg;
  const composerAccentColor = ui.accentText || theme.palette.primary.main;
  const composerAuxColor = ui.textSecondary || theme.palette.text.secondary;
  const composerPrimaryText = ui.textPrimary || theme.palette.text.primary;
  const composerIconColor = theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.55)' : composerAuxColor;
  const composerDismissColor = theme.palette.mode === 'dark' ? alpha('#ffffff', 0.6) : composerAuxColor;
  // Д2-4: действия внутри полосы — иконка-кнопка ~40px без фона (как Telegram Desktop),
  // акцентного цвета для отправки/остановки, приглушённого для микрофона.
  const composerStripButtonSize = compactMobile ? 44 : 40;
  // R47: one-line text sits on the vertical centre of the strip, on one line with the icons.
  // The slot is padded so that padding*2 + line = strip height; when the text grows the strip
  // grows upwards with the same top/bottom padding, and icons stay at the bottom row's centre.
  const composerStripHeight = compactMobile ? 46 : (density.composerCapsuleMinHeight || 46);
  const composerLineCss = typeof composerLineHeight === 'number'
    ? `${typeof composerFontSize === 'number' ? `${composerFontSize}px` : composerFontSize} * ${composerLineHeight}`
    : String(composerLineHeight);
  const composerSlotPaddingY = `calc((${composerStripHeight}px - ${composerLineCss}) / 2)`;
  const canSendComposerMessage = Boolean(String(messageText || '').trim());
  const scheduleMenuAvailable = Boolean(
    scheduled?.enabled && !isAiConversation && !editingMessage && !voiceRecording
    && canSendComposerMessage && activeConversationId,
  );
  const messageLengthRemaining = CHAT_MESSAGE_BODY_MAX_LENGTH - String(messageText || '').length;
  const messageLengthOverLimit = messageLengthRemaining < 0;
  const showMessageCounter = messageLengthRemaining <= CHAT_MESSAGE_COUNTER_THRESHOLD;
  const filesBusy = preparingFiles || sendingFiles;
  const selectedFileList = useMemo(
    () => (Array.isArray(selectedFiles) ? selectedFiles : []),
    [selectedFiles],
  );
  const selectedFilePreviewItems = useMemo(
    () => selectedFileList.slice(0, 3),
    [selectedFileList],
  );
  const hiddenSelectedFileCount = Math.max(0, selectedFileList.length - selectedFilePreviewItems.length);
  const [mentionTrigger, setMentionTrigger] = useState(null);
  const mentionTriggerRef = useRef(null);
  const stickerSuggestionsRef = useRef(null);
  // Автоподсказка эмодзи по `:keyword` или одному слову: триггер считается из
  // тех же событий textarea, что и упоминания — состояния дизъюнктны
  // (символ триггера один, `@` и `:` не пересекаются в одной позиции).
  const [emojiTrigger, setEmojiTrigger] = useState(null);
  const emojiTriggerRef = useRef(null);
  const emojiSuggestionsRef = useRef(null);
  const emojiReplacementRef = useRef(null);
  const restoredEmojiDraftRef = useRef(null);
  const [emojiListState, setEmojiListState] = useState(null);
  const stickerEmojiToken = useMemo(() => (
    isAiConversation ? getTrailingEmojiToken(messageText) : getSingleEmojiToken(messageText)
  ), [isAiConversation, messageText]);
  const [stickerListState, setStickerListState] = useState(null);
  const stickerSuggestionListId = useId();
  const stickerDraftRef = useRef(null);
  stickerDraftRef.current = { activeConversationId, currentUserId, messageText };
  const [remoteMentionPeople, setRemoteMentionPeople] = useState([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);
  const mentionListId = useId();
  const emojiSuggestionListId = useId();
  const composerHintId = useId();
const composerPlaceholderText = editingMessage ? 'Измените сообщение…' : replyMessage ? 'Ваш ответ…' : isAiConversation ? 'Спросите ассистента…' : 'Напишите сообщение…';
    const selectedFilesTotalLabel = useMemo(() => {
    const finalBytes = Number(selectedFilesSummary?.finalTotalBytes || 0);
    const originalBytes = Number(selectedFilesSummary?.originalTotalBytes || finalBytes);
    if (originalBytes > finalBytes && finalBytes > 0) {
      return `${formatFileSize(originalBytes)} -> ${formatFileSize(finalBytes)}`;
    }
    return finalBytes > 0 ? formatFileSize(finalBytes) : '';
  }, [selectedFilesSummary]);

  const updateMentionTriggerFromTextarea = useCallback((node) => {
    if (!node) {
      mentionTriggerRef.current = null;
      setMentionTrigger(null);
      return;
    }
    const nextTrigger = getComposerMentionTrigger(node.value, node.selectionStart);
    const previousTrigger = mentionTriggerRef.current;
    const unchanged = Boolean(previousTrigger) === Boolean(nextTrigger)
      && String(previousTrigger?.query || '') === String(nextTrigger?.query || '')
      && Number(previousTrigger?.start ?? -1) === Number(nextTrigger?.start ?? -1)
      && Number(previousTrigger?.end ?? -1) === Number(nextTrigger?.end ?? -1);
    mentionTriggerRef.current = nextTrigger;
    if (!unchanged) {
      setMentionTrigger(nextTrigger);
      setActiveMentionIndex(0);
    }
  }, []);

  const updateEmojiTriggerFromTextarea = useCallback((node) => {
    if (!node) {
      emojiTriggerRef.current = null;
      setEmojiTrigger(null);
      return;
    }
    const candidate = node.value === restoredEmojiDraftRef.current
      ? null
      : getComposerEmojiTrigger(node.value, node.selectionStart);
    const nextTrigger = candidate?.exactOnly && (isAiConversation || node.selectionStart !== node.selectionEnd)
      ? null
      : candidate;
    const previousTrigger = emojiTriggerRef.current;
    const unchanged = Boolean(previousTrigger) === Boolean(nextTrigger)
      && String(previousTrigger?.query || '') === String(nextTrigger?.query || '')
      && Number(previousTrigger?.start ?? -1) === Number(nextTrigger?.start ?? -1)
      && Number(previousTrigger?.end ?? -1) === Number(nextTrigger?.end ?? -1);
    emojiTriggerRef.current = nextTrigger;
    if (!unchanged) setEmojiTrigger(nextTrigger);
  }, [isAiConversation]);

  // Оба триггера читают одну и ту же позицию caret — обновляются вместе
  // на каждом событии textarea, чтобы не расходиться при любом вводе.
  const updateComposerTriggersFromTextarea = useCallback((node) => {
    updateMentionTriggerFromTextarea(node);
    updateEmojiTriggerFromTextarea(node);
  }, [updateMentionTriggerFromTextarea, updateEmojiTriggerFromTextarea]);

  // Словарь эмодзи — lazy-чанк: греем в idle сразу после монтирования
  // композера, чтобы первый набранный `:keyword` встречал готовый индекс.
  useEffect(() => {
    prefetchEmojiKeywordIndex();
  }, []);

  const localMentionPeople = useMemo(
    () => filterMentionCandidates(mentionCandidates, mentionTrigger?.query, MENTION_RESULT_LIMIT),
    [mentionCandidates, mentionTrigger?.query],
  );

  useEffect(() => {
    const query = String(mentionTrigger?.query || '').trim();
    if (!mentionTrigger || query.length < 1 || typeof onSearchMentionPeople !== 'function') {
      setRemoteMentionPeople([]);
      setMentionLoading(false);
      return undefined;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timeoutId = window.setTimeout(async () => {
      try {
        const people = await onSearchMentionPeople(query);
        if (cancelled) return;
        setRemoteMentionPeople(Array.isArray(people) ? people : []);
      } catch {
        if (!cancelled) setRemoteMentionPeople([]);
      } finally {
        if (!cancelled) setMentionLoading(false);
      }
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [mentionTrigger, onSearchMentionPeople]);

  const mentionOptions = useMemo(
    () => filterMentionCandidates([...localMentionPeople, ...remoteMentionPeople], mentionTrigger?.query, MENTION_RESULT_LIMIT),
    [localMentionPeople, mentionTrigger?.query, remoteMentionPeople],
  );
  const mentionOpen = Boolean(mentionTrigger) && (mentionOptions.length > 0 || mentionLoading);
  // Д2-4 (раздел 29, п.3): служебной подсказки «Enter — отправить…» нет — строка
  // статуса появляется только с контекстной подсказкой или счётчиком лимита.
  const plainEmojiHint = emojiTrigger?.exactOnly && emojiListState?.visible;
  const composerHintText = messageLengthOverLimit
    ? 'Слишком длинное сообщение'
    : mentionOpen
    ? '↑↓ — выбор · Enter — упомянуть · Esc — закрыть'
    : emojiListState?.visible && !plainEmojiHint
    ? '↑↓ — выбор · Enter — вставить эмодзи · Esc — закрыть'
    : editingMessage ? 'Enter — сохранить · Esc — отменить' : '';

  const closeMentions = useCallback(() => {
    mentionTriggerRef.current = null;
    setMentionTrigger(null);
    setRemoteMentionPeople([]);
    setMentionLoading(false);
    setActiveMentionIndex(0);
  }, []);
  const closeEmojiSuggestions = useCallback(() => {
    emojiTriggerRef.current = null;
    setEmojiTrigger(null);
  }, []);
  useEffect(() => {
    emojiReplacementRef.current = null;
    restoredEmojiDraftRef.current = null;
    closeMentions();
    closeEmojiSuggestions();
  }, [activeConversationId, currentUserId, editingMessage?.id, isAiConversation, closeMentions, closeEmojiSuggestions]);
  useEffect(() => {
    if (emojiReplacementRef.current?.after !== messageText) emojiReplacementRef.current = null;
    if (restoredEmojiDraftRef.current !== messageText) restoredEmojiDraftRef.current = null;
    if (!messageText) {
      closeMentions();
      closeEmojiSuggestions();
    }
  }, [messageText, closeMentions, closeEmojiSuggestions]);

  const handleStickerSuggestionSent = useCallback(() => {
    const current = stickerDraftRef.current;
    // A slow send must not clear a draft typed while the request was pending.
    if (stickerEmojiToken && String(messageText || '').trim() === stickerEmojiToken
      && current.messageText === messageText && current.activeConversationId === activeConversationId
      && current.currentUserId === currentUserId) {
      onMessageTextChange?.('');
    }
  }, [activeConversationId, currentUserId, messageText, onMessageTextChange, stickerEmojiToken]);
  useEffect(() => {
    if (!mentionOpen) return;
    document.getElementById(`${mentionListId}-${activeMentionIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeMentionIndex, mentionListId, mentionOpen]);
  useEffect(() => {
    if (compactMobile || (!replyMessage?.id && !editingMessage?.id)) return undefined;
    const frame = window.requestAnimationFrame(() => composerRef?.current?.focus?.({ preventScroll: true }));
    return () => window.cancelAnimationFrame(frame);
  }, [compactMobile, composerRef, editingMessage?.id, replyMessage?.id]);
  useEffect(() => {
    if (!voiceRecording) return undefined;
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onCancelVoiceRecording?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [voiceRecording, onCancelVoiceRecording]);
  const wasVoiceRecordingRef = useRef(false);
  useEffect(() => {
    if (!compactMobile && wasVoiceRecordingRef.current && !voiceRecording) {
      composerRef?.current?.focus?.({ preventScroll: true });
    }
    wasVoiceRecordingRef.current = voiceRecording;
  }, [compactMobile, composerRef, voiceRecording]);

  const insertMention = useCallback((person) => {
    const trigger = mentionTriggerRef.current || mentionTrigger;
    const handle = getPersonMentionHandle(person);
    if (!trigger || !handle) return;
    const currentValue = String(messageText || '');
    const insertText = `@${handle} `;
    const nextValue = `${currentValue.slice(0, trigger.start)}${insertText}${currentValue.slice(trigger.end)}`;
    const nextCaret = trigger.start + insertText.length;
    onMessageTextChange?.(nextValue);
    closeMentions();
    window.requestAnimationFrame(() => {
      const node = composerRef?.current;
      node?.focus?.();
      node?.setSelectionRange?.(nextCaret, nextCaret);
      updateComposerTriggersFromTextarea(node);
    });
  }, [closeMentions, composerRef, mentionTrigger, messageText, onMessageTextChange, updateComposerTriggersFromTextarea]);

  // Вставка эмодзи из `:keyword`-подсказки: тот же контур, что у вставки
  // упоминания — диапазон триггера заменяется эмодзи + trailing-пробелом,
  // caret встаёт за ним, список закрывается вместе с триггером.
  const insertEmojiSuggestion = useCallback((entry) => {
    const trigger = emojiTriggerRef.current || emojiTrigger;
    const emoji = typeof entry === 'string' ? entry : entry?.emoji;
    if (!trigger || !emoji) return;
    const currentValue = String(messageText || '');
    const insertText = trigger.exactOnly ? emoji : `${emoji} `;
    const nextValue = `${currentValue.slice(0, trigger.start)}${insertText}${currentValue.slice(trigger.end)}`;
    const nextCaret = trigger.start + insertText.length;
    if (!isAiConversation) {
      emojiReplacementRef.current = { before: currentValue, after: nextValue, start: trigger.start, end: nextCaret, caret: trigger.end };
    }
    onMessageTextChange?.(nextValue);
    closeEmojiSuggestions();
    window.requestAnimationFrame(() => {
      const node = composerRef?.current;
      if (node?.value === nextValue) {
        node.focus();
        node.setSelectionRange(nextCaret, nextCaret);
        updateComposerTriggersFromTextarea(node);
      }
    });
  }, [closeEmojiSuggestions, composerRef, emojiTrigger, isAiConversation, messageText, onMessageTextChange, updateComposerTriggersFromTextarea]);

  const restoreEmojiReplacement = useCallback((node, replacement) => {
    emojiReplacementRef.current = null;
    restoredEmojiDraftRef.current = replacement.before;
    onMessageTextChange?.(replacement.before);
    closeEmojiSuggestions();
    window.requestAnimationFrame(() => {
      if (node === composerRef?.current && node.value === replacement.before) {
        node.setSelectionRange(replacement.caret, replacement.caret);
      }
    });
  }, [closeEmojiSuggestions, composerRef, onMessageTextChange]);

  // Стабильный приёмник aria-состояния списка эмодзи: примитивные поля,
  // bail-out на неизменных значениях — лишних перерисовок композера нет.
  const handleEmojiListStateChange = useCallback((next) => {
    setEmojiListState((current) => {
      if (!next) return current === null ? current : null;
      if (current && current.activeIndex === next.activeIndex && current.count === next.count) return current;
      return next;
    });
  }, []);

  const handleFocus = useCallback((event) => {
    onComposerFocusChange?.(true);
    onComposerSelectionSync?.(event);
    updateComposerTriggersFromTextarea(event.currentTarget);
  }, [onComposerFocusChange, onComposerSelectionSync, updateComposerTriggersFromTextarea]);

  const handleBlur = useCallback(() => {
    onComposerFocusChange?.(false);
  }, [onComposerFocusChange]);

  const handleComposerChange = useCallback((event) => {
    const replacement = emojiReplacementRef.current;
    const node = event.currentTarget;
    // Software keyboards can report the deletion only after updating the textarea.
    if (replacement?.after === messageText && !event.nativeEvent?.isComposing
      && event.nativeEvent?.inputType === 'deleteContentBackward') {
      const { after, start, end } = replacement;
      const caret = node.selectionStart;
      const deleted = after.length - node.value.length;
      if (deleted > 0 && caret >= start && caret + deleted === end
        && node.selectionEnd === caret && node.value === after.slice(0, caret) + after.slice(end)) {
        restoreEmojiReplacement(node, replacement);
        return;
      }
    }
    emojiReplacementRef.current = null;
    restoredEmojiDraftRef.current = null;
    onMessageTextChange?.(event.target.value);
    updateComposerTriggersFromTextarea(node);
  }, [messageText, onMessageTextChange, restoreEmojiReplacement, updateComposerTriggersFromTextarea]);

  const handleComposerSelection = useCallback((event) => {
    onComposerSelectionSync?.(event);
    updateComposerTriggersFromTextarea(event.currentTarget);
  }, [onComposerSelectionSync, updateComposerTriggersFromTextarea]);

  const handleComposerKeyDown = useCallback((event) => {
    if (event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229) return;
    const replacement = emojiReplacementRef.current;
    const node = event.currentTarget;
    if (event.key === 'Backspace' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
      && replacement?.after === node.value && node.selectionStart === replacement.end
      && node.selectionEnd === replacement.end) {
      event.preventDefault();
      restoreEmojiReplacement(node, replacement);
      return;
    }
    if (mentionOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveMentionIndex((current) => (mentionOptions.length > 0 ? (current + 1) % mentionOptions.length : 0));
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveMentionIndex((current) => (mentionOptions.length > 0 ? (current - 1 + mentionOptions.length) % mentionOptions.length : 0));
        return;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && mentionOptions.length > 0) {
        event.preventDefault();
        insertMention(mentionOptions[Math.max(0, Math.min(activeMentionIndex, mentionOptions.length - 1))]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMentions();
        return;
      }
    }
    // Автоподсказка эмодзи — после упоминаний (дизъюнктные триггеры,
    // порядок только про приоритет чтения), до полосы стикеров: её Enter
    // всегда означает выбор эмодзи, пока список виден. Esc гасится внутри
    // (скрывает только список) и не доходит до общей цепочки закрытия.
    if (emojiSuggestionsRef.current?.handleComposerKey?.(event)) return;
    // Полоса стикеров: Esc гасит только её (до общей цепочки закрытия),
    // стрелки/Enter — только когда выбор уже ушёл на полосу (↑).
    if (stickerSuggestionsRef.current?.handleComposerKey?.(event)) return;
    if (event.key === 'Escape') {
      const dismiss = mobileEmojiPickerOpen || emojiPickerOpen ? onCloseEmojiPicker
        : editingMessage ? onClearEditing : replyMessage ? onClearReply : null;
      if (dismiss) {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        return;
      }
    }
    if (compactMobile && event.key === 'Enter') {
      return;
    }
    onComposerKeyDown?.(event);
  }, [activeMentionIndex, closeMentions, compactMobile, insertMention, mentionOpen, mentionOptions, onComposerKeyDown, mobileEmojiPickerOpen, emojiPickerOpen, onCloseEmojiPicker, editingMessage, onClearEditing, replyMessage, onClearReply, restoreEmojiReplacement]);

  const preserveComposerKeyboard = useCallback((event) => {
    if (!compactMobile && event.type === 'pointerdown' && event.pointerType !== 'mouse') return;
    event.preventDefault();
  }, [compactMobile]);

  if (isAiConversation && !agentAccess.allowed) {
    return <Box ref={composerDockRef} sx={{ p: 2 }} role="status">
      <Typography color="text.secondary">
        {agentAccess.loading ? 'Проверяем доступ к агенту…' : agentAccess.error
          ? 'Не удалось проверить доступ к агенту. Повторим автоматически.'
          : 'Доступ к агенту не предоставлен. Обратитесь к администратору или управляющему ботами. История и полученные файлы доступны для просмотра.'}
      </Typography>
    </Box>;
  }

  return (
    <Box
      ref={composerDockRef}
      data-testid="chat-composer-dock"
      className="chat-safe-bottom chat-native-shell chat-no-select"
      sx={{
        // Desktop: the input floats over the wallpaper as a rounded pill in the message column
        // (like Telegram Web); on mobile the dock stays a flat full-width strip.
        px: compactMobile ? 0 : 'max(16px, calc((100% - 728px) / 2))',
        pt: 0,
        pb: compactMobile
          ? 'max(env(safe-area-inset-bottom, 0px), 0px)'
          : '14px',
        bgcolor: compactMobile ? composerDockBg : 'transparent',
        position: 'relative',
        bottom: 0,
        transform: safeKeyboardInset > 0 ? `translate3d(0, -${safeKeyboardInset}px, 0)` : 'none',
        transition: safeKeyboardInset > 0 ? 'transform 80ms ease-out' : 'transform 120ms ease-in',
        willChange: compactMobile ? 'transform' : 'auto',
        zIndex: 5,
        borderTop: 'none',
        boxShadow: 'none',
        fontFamily: CHAT_FONT_FAMILY,
      }}
    >
      <Box sx={{ width: '100%', px: { xs: compactMobile ? 0.6 : 0.75, md: 1 } }}>
        {selectedFileList.length > 0 && !fileDialogOpen ? (
          <Box
            data-testid="chat-selected-files-bar"
            sx={{
              mt: compactMobile ? 0.8 : 1,
              mb: compactMobile ? 0.8 : `${density.composerAttachmentMarginBottom || 10}px`,
              p: compactMobile ? '8px 10px' : (density.composerAttachmentPadding || '10px 12px'),
              borderRadius: compactMobile ? '18px' : '14px',
              border: `1px solid ${ui.borderSoft}`,
              backgroundColor: alpha(ui.composerDockBg, 0.94),
              boxShadow: ui.shadowSoft,
            }}
          >
            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={compactMobile ? 0.8 : 1}
              alignItems={{ xs: 'stretch', sm: 'center' }}
            >
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Stack direction="row" spacing={0.7} alignItems="center" sx={{ minWidth: 0, mb: 0.65 }}>
                  {filesBusy ? (
                    <CircularProgress size={compactMobile ? 15 : 14} thickness={5} sx={{ color: ui.accentText, flexShrink: 0 }} />
                  ) : (
                    <AttachFileRoundedIcon sx={{ fontSize: compactMobile ? 18 : 16, color: ui.accentText, flexShrink: 0 }} />
                  )}
                  <Typography
                    noWrap
                    sx={{
                      minWidth: 0,
                      fontFamily: CHAT_FONT_FAMILY,
                      fontSize: composerAuxFontSize,
                      fontWeight: 800,
                      color: composerPrimaryText,
                    }}
                  >
                    {formatRuCount(selectedFileList.length, 'файл', 'файла', 'файлов')}{selectedFilesTotalLabel ? ` · ${selectedFilesTotalLabel}` : ''}
                  </Typography>
                  {sendingFiles && fileUploadProgress > 0 ? (
                    <Typography
                      sx={{
                        flexShrink: 0,
                        fontFamily: CHAT_FONT_FAMILY,
                        fontSize: composerAuxFontSize,
                        fontWeight: 800,
                        color: ui.accentText,
                      }}
                    >
                      {Math.round(Number(fileUploadProgress || 0))}%
                    </Typography>
                  ) : null}
                </Stack>

                <Stack direction="row" spacing={0.65} useFlexGap flexWrap="wrap" sx={{ minWidth: 0 }}>
                  {selectedFilePreviewItems.map((file, index) => (
                    <Box
                      key={`${String(file?.name || 'file')}-${index}`}
                      sx={{
                        maxWidth: compactMobile ? '100%' : 190,
                        minHeight: compactMobile ? 30 : (density.composerAttachmentChipHeight || 28),
                        px: 1,
                        py: 0.35,
                        borderRadius: '999px',
                        bgcolor: alpha(ui.accentText || theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.16 : 0.1),
                        color: composerPrimaryText,
                        fontFamily: CHAT_FONT_FAMILY,
                        fontSize: composerAuxFontSize,
                        fontWeight: 700,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {String(file?.name || 'Файл')}
                    </Box>
                  ))}
                  {hiddenSelectedFileCount > 0 ? (
                    <Box
                      sx={{
                        minHeight: compactMobile ? 30 : (density.composerAttachmentChipHeight || 28),
                        px: 1,
                        py: 0.35,
                        borderRadius: '999px',
                        bgcolor: alpha(ui.accentText || theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.2 : 0.14),
                        color: ui.accentText,
                        fontFamily: CHAT_FONT_FAMILY,
                        fontSize: composerAuxFontSize,
                        fontWeight: 850,
                      }}
                    >
                      +{hiddenSelectedFileCount}
                    </Box>
                  ) : null}
                </Stack>

                {fileCaption ? (
                  <Typography
                    noWrap
                    sx={{
                      mt: 0.6,
                      fontFamily: CHAT_FONT_FAMILY,
                      fontSize: composerAuxFontSize,
                      color: composerAuxColor,
                    }}
                  >
                    {fileCaption}
                  </Typography>
                ) : null}
              </Box>

              <Stack direction="row" spacing={0.65} justifyContent={{ xs: 'flex-end', sm: 'center' }}>
                <Box
                  component="button"
                  type="button"
                  onClick={onOpenFileDialog}
                  disabled={filesBusy}
                  sx={{
                    minHeight: compactMobile ? 36 : (density.composerAttachmentActionHeight || 32),
                    px: compactMobile ? 1.3 : 1.1,
                    border: 'none',
                    borderRadius: '999px',
                    bgcolor: alpha(ui.accentText || theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.18 : 0.1),
                    color: ui.accentText,
                    fontFamily: CHAT_FONT_FAMILY,
                    fontSize: composerAuxFontSize,
                    fontWeight: 850,
                    cursor: filesBusy ? 'default' : 'pointer',
                    opacity: filesBusy ? 0.55 : 1,
                  }}
                >
                  Изменить
                </Box>
                <Box
                  component="button"
                  type="button"
                  onClick={onClearSelectedFiles}
                  disabled={filesBusy}
                  sx={{
                    minHeight: compactMobile ? 36 : (density.composerAttachmentActionHeight || 32),
                    px: compactMobile ? 1.3 : 1.1,
                    border: 'none',
                    borderRadius: '999px',
                    bgcolor: alpha(theme.palette.error.main, theme.palette.mode === 'dark' ? 0.18 : 0.1),
                    color: theme.palette.error.main,
                    fontFamily: CHAT_FONT_FAMILY,
                    fontSize: composerAuxFontSize,
                    fontWeight: 850,
                    cursor: filesBusy ? 'default' : 'pointer',
                    opacity: filesBusy ? 0.55 : 1,
                  }}
                >
                  Очистить
                </Box>
              </Stack>
            </Stack>
          </Box>
        ) : null}

        {editingMessage ? (
          <div
            className={joinClasses(
              'mb-3 flex items-start justify-between gap-3 border px-4 py-3',
              compactMobile ? 'rounded-[20px]' : 'rounded-[14px]',
            )}
            style={{
              marginTop: compactMobile ? undefined : 8,
              marginBottom: compactMobile ? undefined : 6,
              padding: compactMobile ? undefined : '8px 12px',
              backgroundColor: alpha(ui.composerDockBg, 0.94),
              borderColor: ui.borderSoft,
              borderLeft: `3px solid ${theme.palette.warning.main}`,
              boxShadow: ui.shadowSoft,
            }}
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-[12px] font-semibold" style={{ color: theme.palette.warning.main, fontFamily: CHAT_FONT_FAMILY, fontSize: composerAuxFontSize }}>
                Редактирование
              </p>
              <p className="truncate text-[12px]" style={{ color: ui.textSecondary, fontFamily: CHAT_FONT_FAMILY, fontSize: composerAuxFontSize }}>
                {getSearchResultPreview(editingMessage)}
              </p>
            </div>
            <button
              type="button"
              aria-label="Отменить редактирование"
              onClick={onClearEditing}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full transition duration-100 active:scale-[0.96] active:opacity-60"
              style={{
                width: compactMobile ? undefined : density.composerIconButton,
                height: compactMobile ? undefined : density.composerIconButton,
                color: composerDismissColor,
              }}
            >
              <CloseRoundedIcon sx={{ fontSize: 16 }} />
            </button>
          </div>
        ) : null}

        {scheduled?.enabled && !isAiConversation ? (
          <ScheduledMessagesBar items={scheduled.items} error={scheduled.error} onOpen={() => setScheduledListOpen(true)} />
        ) : null}

        {replyMessage && !editingMessage ? (
          <div
            className={joinClasses(
              'mb-3 flex items-start justify-between gap-3 border px-4 py-3',
              compactMobile ? 'rounded-[20px]' : 'rounded-[14px]',
            )}
            style={{
              marginTop: compactMobile ? undefined : 8,
              marginBottom: compactMobile ? undefined : 6,
              padding: compactMobile ? undefined : '8px 12px',
              backgroundColor: alpha(ui.composerDockBg, 0.94),
              borderColor: ui.borderSoft,
              borderLeft: `3px solid ${ui.accentText}`,
              boxShadow: ui.shadowSoft,
            }}
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-[12px] font-semibold" style={{ color: ui.accentText, fontFamily: CHAT_FONT_FAMILY, fontSize: composerAuxFontSize }}>
                {replyMessage?.sender?.full_name || replyMessage?.sender?.username || 'Сообщение'}
              </p>
              <p className="truncate text-[12px]" style={{ color: ui.textSecondary, fontFamily: CHAT_FONT_FAMILY, fontSize: composerAuxFontSize }}>
                {getSearchResultPreview(replyMessage)}
              </p>
            </div>
            <button
              type="button"
              aria-label="Отменить ответ"
              onClick={onClearReply}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full transition duration-100 active:scale-[0.96] active:opacity-60"
              style={{
                width: compactMobile ? undefined : density.composerIconButton,
                height: compactMobile ? undefined : density.composerIconButton,
                color: composerDismissColor,
              }}
            >
              <CloseRoundedIcon sx={{ fontSize: 16 }} />
            </button>
          </div>
        ) : null}

        {mentionOpen ? (
          <Box
            data-testid="chat-mention-suggestions"
            id={mentionListId}
            role="listbox"
            aria-label="Участники для упоминания"
            sx={{
              mt: compactMobile ? 0.8 : 1,
              mb: 0.75,
              overflowY: 'auto',
              maxHeight: 'min(240px, 30dvh)',
              overscrollBehavior: 'contain',
              borderRadius: compactMobile ? 3 : 2,
              border: '1px solid',
              borderColor: ui.borderSoft,
              bgcolor: alpha(ui.composerDockBg || composerBg, theme.palette.mode === 'dark' ? 0.98 : 0.96),
              boxShadow: theme.palette.mode === 'dark'
                ? '0 14px 32px rgba(0,0,0,0.28)'
                : '0 14px 32px rgba(15,23,42,0.14)',
            }}
          >
            {mentionOptions.map((person, index) => {
              const handle = getPersonMentionHandle(person);
              const displayName = getPersonDisplayName(person) || handle;
              const selected = index === activeMentionIndex;
              return (
                <Box
                  key={`${person?.id || handle}-${index}`}
                  component="button"
                  type="button"
                  data-testid={`chat-mention-option-${handle}`}
                  id={`${mentionListId}-${index}`}
                  role="option"
                  aria-selected={selected}
                  tabIndex={-1}
                  onMouseDown={(event) => event.preventDefault()}
                  onPointerDown={(event) => {
                    if (!compactMobile) return;
                    event.preventDefault();
                    insertMention(person);
                  }}
                  onClick={() => insertMention(person)}
                  sx={{
                    width: '100%',
                    minHeight: compactMobile ? 50 : (density.composerMentionMinHeight || 48),
                    px: 1.1,
                    py: 0.65,
                    border: 'none',
                    bgcolor: selected ? alpha(ui.accentText || theme.palette.primary.main, 0.13) : 'transparent',
                    color: composerPrimaryText,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 1,
                    textAlign: 'left',
                    cursor: 'pointer',
                    '&:hover': {
                      bgcolor: alpha(ui.accentText || theme.palette.primary.main, 0.1),
                    },
                  }}
                >
                  <Avatar
                    sx={{
                      width: compactMobile ? 34 : (density.composerMentionAvatar || 34),
                      height: compactMobile ? 34 : (density.composerMentionAvatar || 34),
                      fontSize: compactMobile ? 13 : 12,
                      fontWeight: 850,
                      bgcolor: alpha(ui.accentText || theme.palette.primary.main, 0.18),
                      color: ui.accentText || theme.palette.primary.main,
                    }}
                  >
                    {getPersonInitials(person)}
                  </Avatar>
                  <Box sx={{ minWidth: 0, flex: 1 }}>
                    <Typography noWrap sx={{ color: composerPrimaryText, fontSize: density.composerMentionTitleFontSize || 14.5, fontWeight: 800, lineHeight: 1.15 }}>
                      {displayName}
                    </Typography>
                    <Typography noWrap sx={{ color: composerAuxColor, fontSize: density.composerMentionMetaFontSize || 12.5, lineHeight: 1.25 }}>
                      @{handle}{person?.presence ? ` · ${getPersonStatusLine(person)}` : ''}
                    </Typography>
                  </Box>
                </Box>
              );
            })}
            {mentionLoading && mentionOptions.length === 0 ? (
              <Stack direction="row" spacing={1} alignItems="center" sx={{ px: 1.25, py: 1, color: composerAuxColor }}>
                <CircularProgress size={16} />
                <Typography sx={{ fontSize: composerAuxFontSize, color: composerAuxColor }}>Ищем людей…</Typography>
              </Stack>
            ) : null}
          </Box>
        ) : null}

        {isAiConversation && (
          <ChatStickerSuggestions
            key={activeConversationId || 'no-conversation'}
            ref={stickerSuggestionsRef}
            theme={theme}
            ui={ui}
            compactMobile={compactMobile}
            matchedEmoji={stickerEmojiToken}
            onSendSticker={onSendSticker}
            currentUserId={currentUserId}
            onStickerSent={handleStickerSuggestionSent}
            pickerOpen={emojiPickerOpen || mobileEmojiPickerOpen}
          />
        )}
      </Box>

      <Box sx={{ position: 'relative' }}>
        <ChatEmojiSuggestions
          key={`emoji-suggestions-${activeConversationId || 'no-conversation'}`}
          ref={emojiSuggestionsRef}
          theme={theme}
          ui={ui}
          compactMobile={compactMobile}
          emojiTrigger={emojiTrigger?.exactOnly && (voiceRecording || mobileEmojiPickerOpen || emojiPickerOpen)
            ? null
            : emojiTrigger}
          onPickEmoji={insertEmojiSuggestion}
          listId={emojiSuggestionListId}
          onStateChange={handleEmojiListStateChange}
        />
        {plainEmojiHint ? (
          <span className="visually-hidden" id={`${emojiSuggestionListId}-hint`}>
            Стрелки — выбор, Tab — вставить эмодзи, Esc — закрыть
          </span>
        ) : null}
        {stickerListState && (
          <span className="visually-hidden" id={stickerListState.hintId}>
            Стрелка вверх — выбрать стикер, стрелки — перемещение, Enter — отправить, Esc — закрыть
          </span>
        )}
        {!isAiConversation && (
          <ChatStickerSuggestions
            key={`stickers-${activeConversationId}-${currentUserId}`}
            ref={stickerSuggestionsRef}
            theme={theme}
            ui={ui}
            compactMobile={compactMobile}
            grid
            compactWithPicker={mobileEmojiPickerOpen}
            surfaceColor={composerStripBg}
            listId={stickerSuggestionListId}
            onStateChange={setStickerListState}
            matchedEmoji={editingMessage || voiceRecording ? '' : stickerEmojiToken}
            onSendSticker={onSendSticker}
            currentUserId={currentUserId}
            onStickerSent={handleStickerSuggestionSent}
          />
        )}

        <Box
          data-testid="chat-composer-capsule"
          onDrop={onComposerDrop}
          onDragOver={onComposerDragOver}
          onDragLeave={onComposerDragLeave}
          className="flex min-w-0 items-end"
          sx={{
            // Д2-4 (раздел 29, п.3): плоская полоса во всю ширину ленты — скрепка
            // слева, эмодзи и микрофон/отправить справа внутри полосы; без капсулы,
            // без рамки, без хвостика ::after.
            width: '100%',
            minHeight: composerStripHeight,
            px: compactMobile ? 0.5 : 0.75,
            gap: compactMobile ? 0.15 : 0.25,
            alignItems: 'flex-end',
            // Icon buttons are centred in a cell as tall as the strip and stay in the bottom row when
            // the text grows. The cell (not the button) carries the height: global touch-target CSS
            // may enlarge buttons beyond composerStripButtonSize on narrow screens.
            '& > span:not(.visually-hidden)': {
              display: 'flex',
              alignItems: 'center',
              alignSelf: 'flex-end',
              height: `${composerStripHeight}px`,
            },
            '& > button': { alignSelf: 'center' },
            border: 'none',
            borderRadius: compactMobile ? 0 : stickerListState ? '0 0 24px 24px' : '24px',
            position: 'relative',
            bgcolor: composerStripBg,
            boxShadow: compactMobile
              ? 'none'
              : theme.palette.mode === 'dark'
                ? '0 1px 3px rgba(0,0,0,0.35)'
                : '0 1px 3px rgba(16,35,47,0.18)',
          }}
        >
            {voiceRecording ? (
              <>
                <span className="visually-hidden" role="status">Идёт запись голосового сообщения</span>
                <button
                  type="button"
                  aria-label="Отменить запись"
                  onClick={onCancelVoiceRecording}
                  data-testid="chat-composer-cancel-voice-button"
                  className="inline-flex shrink-0 items-center justify-center rounded-full transition duration-100 active:scale-[0.96] active:opacity-60"
                  style={{
                    width: composerStripButtonSize,
                    height: composerStripButtonSize,
                    backgroundColor: 'transparent',
                    color: theme.palette.error.main,
                  }}
                >
                  <DeleteOutlineRoundedIcon sx={{ fontSize: 22 }} />
                </button>
                <Box
                  className="flex min-w-0 flex-1 items-center"
                  sx={{
                    minHeight: composerStripHeight,
                    gap: 1,
                    py: composerSlotPaddingY,
                  }}
                >
                  <VoiceRecordingActivity
                    theme={theme}
                    ui={ui}
                    compactMobile={compactMobile}
                    voiceRecordingLevelRef={voiceRecordingLevelRef}
                  />
                  <Typography
                    sx={{
                      fontFamily: CHAT_FONT_FAMILY,
                      fontSize: composerFontSize,
                      fontVariantNumeric: 'tabular-nums',
                      color: theme.palette.text.primary,
                      lineHeight: composerLineHeight,
                      userSelect: 'none',
                    }}
                  >
                    {formatVoiceDuration(voiceRecordingDuration)}
                  </Typography>
                </Box>
              </>
            ) : (
              <>
                {/* Д2-4: скрепка слева от поля, эмодзи справа рядом с действием. */}
                <Tooltip title="Меню вложений">
                  <span>
                    <button
                      type="button"
                      aria-label="Меню вложений"
                      data-testid="chat-composer-menu-button"
                      onClick={onOpenComposerMenu}
                      onMouseDown={preserveComposerKeyboard}
                      onPointerDown={preserveComposerKeyboard}
                      disabled={!activeConversationId}
                      className="inline-flex shrink-0 items-center justify-center rounded-full transition duration-100 active:scale-[0.96] active:opacity-60 disabled:opacity-40"
                      style={{
                        width: composerStripButtonSize,
                        height: composerStripButtonSize,
                        backgroundColor: 'transparent',
                        color: composerIconColor,
                      }}
                      onMouseEnter={(event) => {
                        if (!compactMobile) event.currentTarget.style.backgroundColor = alpha(composerAccentColor, 0.08);
                      }}
                      onMouseLeave={(event) => {
                        event.currentTarget.style.backgroundColor = 'transparent';
                      }}
                    >
                      <AttachFileRoundedIcon sx={{ fontSize: 22 }} />
                    </button>
                  </span>
                </Tooltip>

                <Box
                  data-testid="chat-composer-textarea-slot"
                  className="flex min-w-0 flex-1 items-center"
                  sx={{
                    alignItems: 'center',
                    minHeight: composerStripHeight,
                    py: composerSlotPaddingY,
                  }}
                >
                  <ChatComposerRichInput
                    ref={composerRef}
                    data-testid="chat-composer-textarea"
                    aria-label="Сообщение"
                    aria-autocomplete="list"
                    aria-expanded={mentionOpen || Boolean(emojiListState?.visible || stickerListState)}
                    aria-controls={mentionOpen
                      ? mentionListId
                      : emojiListState?.visible ? emojiSuggestionListId : stickerListState?.listId}
                    aria-activedescendant={mentionOpen && mentionOptions.length
                      ? `${mentionListId}-${Math.min(activeMentionIndex, mentionOptions.length - 1)}`
                      : emojiListState?.visible && emojiListState.activeIndex >= 0
                        ? `${emojiSuggestionListId}-${Math.min(emojiListState.activeIndex, emojiListState.count - 1)}`
                        : stickerListState?.activeId}
                    aria-describedby={plainEmojiHint
                      ? `${emojiSuggestionListId}-hint`
                      : stickerListState?.hintId
                        || (!compactMobile && !voiceRecording && composerHintText ? composerHintId : undefined)}
                    enterKeyHint={compactMobile ? 'enter' : 'send'}
                    aria-placeholder={composerPlaceholderText}
                    placeholder={composerPlaceholderText}
                    value={messageText}
                    onChange={handleComposerChange}
                    onKeyDown={handleComposerKeyDown}
                    onSelect={handleComposerSelection}
                    onClick={handleComposerSelection}
                    onKeyUp={handleComposerSelection}
                    onFocus={handleFocus}
                    onBlur={handleBlur}
                    onPaste={onComposerPaste}
                    style={{
                      width: '100%',
                      resize: 'none',
                      border: 'none',
                      outline: 'none',
                      background: 'transparent',
                      color: theme.palette.text.primary,
                      fontFamily: CHAT_FONT_FAMILY,
                      fontSize: composerFontSize,
                      lineHeight: composerLineHeight,
                      padding: 0,
                      margin: 0,
                      overflowY: 'auto',
                      overflowWrap: 'anywhere',
                      wordBreak: 'break-word',
                      // Д2-4: поле растёт при длинном тексте до ~40% высоты области.
                      maxHeight: compactMobile ? `${density.composerTextareaMaxHeight || 120}px` : 'min(320px, 40dvh)',
                      minHeight: `calc(${composerLineCss})`,
                    }}
                  />
                </Box>

                <Tooltip disableHoverListener={compactMobile} disableFocusListener={compactMobile} disableTouchListener={compactMobile} title="Эмодзи">
                  <span>
                    <button
                      type="button"
                      data-testid="chat-composer-emoji-button"
                      aria-label={mobileEmojiPickerOpen || emojiPickerOpen
                        ? (emojiPickerOpen && emojiPanelMode !== 'pinned' && !mobileEmojiPickerOpen ? 'Закрепить панель эмодзи' : 'Закрыть панель эмодзи')
                        : 'Открыть панель эмодзи'}
                      aria-haspopup="dialog"
                      aria-expanded={mobileEmojiPickerOpen || emojiPickerOpen}
                      onMouseDown={compactMobile ? undefined : preserveComposerKeyboard}
                      onClick={onOpenEmojiPicker}
                      disabled={!activeConversationId}
                      className="inline-flex shrink-0 items-center justify-center rounded-full transition duration-100 active:scale-[0.96] active:opacity-60 disabled:opacity-40"
                      style={{
                        width: composerStripButtonSize,
                        height: composerStripButtonSize,
                        backgroundColor: 'transparent',
                        color: composerIconColor,
                      }}
                      onMouseEnter={(event) => {
                        if (compactMobile) return;
                        event.currentTarget.style.backgroundColor = alpha(composerAccentColor, 0.08);
                        onEmojiHoverStart?.(event);
                      }}
                      onMouseLeave={(event) => {
                        event.currentTarget.style.backgroundColor = 'transparent';
                        if (!compactMobile) onEmojiHoverEnd?.();
                      }}
                    >
                      {mobileEmojiPickerOpen
                        ? <KeyboardRoundedIcon sx={{ fontSize: 21 }} />
                        : <InsertEmoticonRoundedIcon sx={{ fontSize: 21 }} />}
                    </button>
                  </span>
                </Tooltip>
              </>
            )}

            {/* Д2-4: микрофон/отправить — иконка-кнопка без круга внутри полосы,
                акцентный цвет для активного действия (как Telegram Desktop). */}
            {isAiGenerating ? (
              <Tooltip title="Остановить">
                <span>
                  <button
                    type="button"
                    aria-label="Остановить ответ агента"
                    onClick={() => void onStopAiRun?.()}
                    onMouseDown={preserveComposerKeyboard}
                    onPointerDown={preserveComposerKeyboard}
                    data-testid="chat-composer-stop-ai-button"
                    className="inline-flex shrink-0 items-center justify-center rounded-full transition duration-100 active:scale-[0.96] active:opacity-60"
                    style={{
                      width: composerStripButtonSize,
                      height: composerStripButtonSize,
                      backgroundColor: 'transparent',
                      color: composerAccentColor,
                    }}
                    onMouseEnter={(event) => {
                      if (!compactMobile) event.currentTarget.style.backgroundColor = alpha(composerAccentColor, 0.12);
                    }}
                    onMouseLeave={(event) => {
                      event.currentTarget.style.backgroundColor = 'transparent';
                    }}
                  >
                    <StopRoundedIcon sx={{ fontSize: 24 }} />
                  </button>
                </span>
              </Tooltip>
            ) : canSendComposerMessage || editingMessage || voiceRecording ? (
              <Tooltip title={voiceRecording ? 'Отправить' : (editingMessage ? 'Сохранить' : 'Отправить')}>
                <span>
                  <button
                    type="button"
                    aria-label={editingMessage ? 'Сохранить' : 'Отправить'}
                    disabled={!activeConversationId || (!voiceRecording && (!canSendComposerMessage || messageLengthOverLimit))}
                    onClick={voiceRecording ? onStopVoiceRecording : () => {
                      if (scheduleLongPressRef.current.fired) {
                        scheduleLongPressRef.current.fired = false;
                        return;
                      }
                      void onSendMessage();
                    }}
                    onContextMenu={scheduleMenuAvailable ? (event) => {
                      event.preventDefault();
                      setScheduleMenuAnchor(event.currentTarget);
                    } : undefined}
                    onTouchStart={scheduleMenuAvailable ? (event) => {
                      const target = event.currentTarget;
                      clearScheduleLongPress();
                      scheduleLongPressRef.current.fired = false;
                      scheduleLongPressRef.current.timer = setTimeout(() => {
                        scheduleLongPressRef.current.fired = true;
                        setScheduleMenuAnchor(target);
                      }, 500);
                    } : undefined}
                    onTouchEnd={scheduleMenuAvailable ? clearScheduleLongPress : undefined}
                    onTouchMove={scheduleMenuAvailable ? clearScheduleLongPress : undefined}
                    onMouseDown={preserveComposerKeyboard}
                    onPointerDown={preserveComposerKeyboard}
                    data-testid="chat-composer-send-button"
                    className="inline-flex shrink-0 items-center justify-center rounded-full transition duration-100 active:scale-[0.96] active:opacity-60 disabled:opacity-40"
                    style={{
                      width: composerStripButtonSize,
                      height: composerStripButtonSize,
                      backgroundColor: 'transparent',
                      color: composerAccentColor,
                    }}
                    onMouseEnter={(event) => {
                      if (!compactMobile) event.currentTarget.style.backgroundColor = alpha(composerAccentColor, 0.12);
                    }}
                    onMouseLeave={(event) => {
                      event.currentTarget.style.backgroundColor = 'transparent';
                    }}
                  >
                    {editingMessage ? <CheckRoundedIcon sx={{ fontSize: 24 }} /> : <SendRoundedIcon sx={{ fontSize: 24 }} />}
                  </button>
                </span>
              </Tooltip>
            ) : (
              <Tooltip title="Голосовое сообщение">
                <span>
                  <button
                    type="button"
                    aria-label="Голосовое сообщение"
                    onClick={onStartVoiceRecording}
                    disabled={!activeConversationId}
                    data-testid="chat-composer-voice-button"
                    className="inline-flex shrink-0 items-center justify-center rounded-full transition duration-100 active:scale-[0.96] active:opacity-60 disabled:opacity-40"
                    style={{
                      width: composerStripButtonSize,
                      height: composerStripButtonSize,
                      backgroundColor: 'transparent',
                      color: composerIconColor,
                    }}
                    onMouseEnter={(event) => {
                      if (!compactMobile) event.currentTarget.style.backgroundColor = alpha(composerAccentColor, 0.08);
                    }}
                    onMouseLeave={(event) => {
                      event.currentTarget.style.backgroundColor = 'transparent';
                    }}
                  >
                    <MicRoundedIcon sx={{ fontSize: 22 }} />
                  </button>
                </span>
              </Tooltip>
            )}
        </Box>

      </Box>

      <Box sx={{ width: '100%', px: { xs: compactMobile ? 0.6 : 0.75, md: 1 } }}>
        {!compactMobile && !voiceRecording && (composerHintText || showMessageCounter) ? (
          <Box sx={{ pt: 0.35, pb: 0.5, px: 1.5, display: 'flex', justifyContent: 'space-between', gap: 1 }}>
            <Typography id={composerHintId} sx={{ fontSize: '0.7rem', color: messageLengthOverLimit ? theme.palette.error.main : ui.textSecondary }}>
              {/* Д5/Д2-4: служебной подсказки про Enter/Shift+Enter под полем нет;
                  остаются только контекстные подсказки (упоминания, редактирование, лимит). */}
              {composerHintText}
            </Typography>
            {showMessageCounter ? (
              <Typography sx={{ fontSize: '0.7rem', color: messageLengthOverLimit ? theme.palette.error.main : ui.textSecondary, fontVariantNumeric: 'tabular-nums' }}>
                {messageLengthRemaining}
              </Typography>
            ) : null}
          </Box>
        ) : null}
        {compactMobile && !voiceRecording && showMessageCounter ? (
          <Typography sx={{ mt: 0.4, px: 1, fontSize: '0.7rem', textAlign: 'right', color: messageLengthOverLimit ? theme.palette.error.main : ui.textSecondary, fontVariantNumeric: 'tabular-nums' }}>
            {messageLengthRemaining}
          </Typography>
        ) : null}
      </Box>

      {scheduled?.enabled && !isAiConversation ? (
        <ChatComposerScheduling
          scheduled={scheduled}
          menuAnchor={scheduleMenuAnchor}
          onCloseMenu={() => setScheduleMenuAnchor(null)}
          listOpen={scheduledListOpen}
          onCloseList={() => setScheduledListOpen(false)}
          messageText={messageText}
          replyMessage={replyMessage}
          onMessageTextChange={onMessageTextChange}
          onClearReply={onClearReply}
        />
      ) : null}

      {mobileEmojiPickerOpen ? (
        <Suspense fallback={null}>
          <LazyChatEmojiPanel
            open
            theme={theme}
            ui={ui}
            onInsertEmoji={onInsertEmoji}
            onSendSticker={onSendSticker}
            currentUserId={currentUserId}
            onClose={onCloseEmojiPicker}
          />
        </Suspense>
      ) : null}
    </Box>
  );
});

export default ChatComposer;
