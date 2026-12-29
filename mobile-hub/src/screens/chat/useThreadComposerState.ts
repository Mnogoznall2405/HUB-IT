import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from '../../api/types';
import { chatSocket } from '../../chat/chatSocket';
import { getNativeChatDraftState, type UnconfirmedDelivery } from '../../chat/chatDrafts';
import { getTrailingMentionQuery } from '../../components/chat/ChatMentionSuggestions';
import { showNativeToast } from '../../components/nativeToast';
import type { NativePickedFile } from '../../files/nativeFilePicker';

export type ThreadComposerMode = { type: 'reply' | 'edit'; message: ChatMessage } | null;

/** Composer input, reply/edit mode, drafts and outgoing typing state. */
export function useThreadComposerState({
  conversationId,
  userId,
  canWrite,
  offlineMode,
  sendScope,
  messages,
}: {
  conversationId: string;
  userId?: number;
  canWrite: boolean;
  offlineMode: boolean;
  sendScope: symbol;
  messages: ChatMessage[];
}) {
  const [draftHydrated, setDraftHydrated] = useState(false);
  const scopeKey = JSON.stringify([userId, conversationId]);
  const draftScope = useRef(scopeKey);
  const sameDraft = draftScope.current === scopeKey;
  const [draftError, setDraftError] = useState('');
  const textRevisionRef = useRef(0);
  const [attempt, setAttempt] = useState<{
    body: string;
    replyId?: string;
    delivery: UnconfirmedDelivery;
  } | null>(null);
  const [unreadRevision, setUnreadRevision] = useState<number | null>(null);
  const draftBeforeEditRef = useRef<{ text: string; reply?: ChatMessage }>({ text: '' });
  const [text, setTextState] = useState('');
  const setText = useCallback((value: string | ((previous: string) => string)) => {
    textRevisionRef.current += 1;
    setTextState(value);
  }, []);
  const [composerMode, setComposerModeState] = useState<ThreadComposerMode>(null);
  const setComposerMode = useCallback((value: ThreadComposerMode) => {
    textRevisionRef.current += 1;
    setComposerModeState(value);
  }, []);
  useEffect(() => {
    if (!composerMode || composerMode.message.is_deleted) return;
    const source = messages.find((message) => message.id === composerMode.message.id);
    if (!source?.is_deleted) return;
    setComposerMode({ ...composerMode, message: { ...composerMode.message, is_deleted: true, body_text: 'Сообщение удалено' } });
  }, [composerMode, messages, setComposerMode]);
  const pendingComposerSendRef = useRef<symbol | null>(null);
  const attachmentDraftSendRef = useRef(false);
  const [composerBusy, updateComposerBusy] = useState(false);
  const composerBusyRef = useRef(false);
  const setComposerBusy = useCallback((value: boolean) => {
    composerBusyRef.current = value;
    updateComposerBusy(value);
  }, []);
  useEffect(() => { setComposerBusy(false); }, [sendScope, setComposerBusy]);
  const [attachmentPickerVisible, setAttachmentPickerVisible] = useState(false);
  const [attachmentDraftFiles, setAttachmentDraftFilesState] = useState<NativePickedFile[]>([]);
  const setAttachmentDraftFiles = useCallback((files: NativePickedFile[] | ((current: NativePickedFile[]) => NativePickedFile[])) => {
    textRevisionRef.current += 1;
    setAttachmentDraftFilesState(files);
  }, []);
  const [attachmentDraftError, setAttachmentDraftError] = useState('');
  const [imageEditorFile, setImageEditorFile] = useState<NativePickedFile | null>(null);
  const [voiceRecording, setVoiceRecording] = useState(false);
  const cancelVoiceRef = useRef<(() => void) | null>(null);
  const typingIdleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingActiveRef = useRef(false);
  const typingSentAtRef = useRef(0);

  useEffect(() => {
    setDraftHydrated(false);
    if (draftScope.current !== scopeKey) {
      draftScope.current = scopeKey;
      textRevisionRef.current += 1;
      draftBeforeEditRef.current = { text: '' };
      setTextState('');
      setAttempt(null);
      setComposerModeState(null);
      setAttachmentDraftFilesState([]);
      setAttachmentDraftError('');
      setImageEditorFile(null);
      setAttachmentPickerVisible(false);
    }
    setUnreadRevision(null);
    setDraftError('');
    const initialRevision = textRevisionRef.current;
    let active = true;
    const owner = Number(userId || 0);
    if (!owner) return () => { active = false; };
    void getNativeChatDraftState(owner, conversationId).then((draft) => {
      if (!active) return;
      if (textRevisionRef.current === initialRevision) {
        setTextState(draft?.text || '');
        setComposerMode(draft?.context?.mode || null);
        const editing = draft?.context?.mode?.type === 'edit';
        draftBeforeEditRef.current = {
          text: draft?.context?.beforeEditText || '',
          reply: draft?.context?.beforeEditReply,
        };
        setAttachmentDraftFiles(draft?.context?.files || []);
        const delivery = draft?.context?.unconfirmed;
        setAttempt(delivery && draft ? {
          body: (editing ? draftBeforeEditRef.current.text : draft.text).trim(),
          replyId: editing ? draftBeforeEditRef.current.reply?.id : draft.context?.mode?.message.id,
          delivery,
        } : null);
      }
      setDraftHydrated(true);
    }).catch(() => {
      if (!active) return;
      setDraftError('Не удалось прочитать черновик. Откройте диалог снова, чтобы повторить.');
      // A blank initial editor is not a request to delete an unreadable draft.
      // Resume autosave with the first real edit, including edits made during read.
      setUnreadRevision(initialRevision);
      setDraftHydrated(true);
    });
    return () => { active = false; };
  }, [conversationId, userId, scopeKey, setAttachmentDraftFiles, setComposerMode]);

  const stopOutgoingTyping = useCallback(() => {
    if (typingIdleRef.current) {
      clearTimeout(typingIdleRef.current);
      typingIdleRef.current = null;
    }
    if (typingActiveRef.current) {
      typingActiveRef.current = false;
      chatSocket.sendTyping(conversationId, false);
    }
  }, [conversationId]);

  const handleComposerText = useCallback((value: string) => {
    setText(value);
    if (!canWrite || composerMode?.type === 'edit') return;
    if (!value.trim()) {
      stopOutgoingTyping();
      return;
    }
    // The server-side typing lease is ~5s: a single `true` goes stale while
    // the user keeps typing, so refresh it before it expires.
    if (!typingActiveRef.current || Date.now() - typingSentAtRef.current >= 4_000) {
      typingActiveRef.current = true;
      typingSentAtRef.current = Date.now();
      chatSocket.sendTyping(conversationId, true);
    }
    if (typingIdleRef.current) clearTimeout(typingIdleRef.current);
    typingIdleRef.current = setTimeout(() => {
      typingActiveRef.current = false;
      chatSocket.sendTyping(conversationId, false);
      typingIdleRef.current = null;
    }, 2000);
  }, [canWrite, composerMode?.type, conversationId, setText, stopOutgoingTyping]);

  const mentionQuery = useMemo(() => getTrailingMentionQuery(text), [text]);

  const startReply = useCallback((message: ChatMessage, quoteText?: string) => {
    if (composerBusyRef.current) return false;
    if (composerMode?.type === 'edit') {
      setText(draftBeforeEditRef.current.text);
      draftBeforeEditRef.current = { text: '' };
    }
    // Keep an editable blockquote readable by all clients. Quoted mentions
    // must not notify people again.
    if (quoteText && message.body_text?.includes(quoteText) && [...quoteText].length <= 500) {
      const quote = quoteText.trim().replace(/@/g, '@\u200b').split(/\r?\n/).map(line => '> ' + line).join('\n');
      setText(current => quote + '\n\n' + current);
    }
    setComposerMode({ type: 'reply', message });
    return true;
  }, [composerMode?.type, setComposerMode, setText]);

  const startEdit = useCallback((message: ChatMessage) => {
    if (composerBusyRef.current) return false;
    if (offlineMode) {
      showNativeToast('Нет сети', 'Редактирование сообщения на сервере недоступно офлайн. Локальный черновик можно продолжить.');
      return false;
    }
    if (composerMode?.type !== 'edit') draftBeforeEditRef.current = { text, reply: composerMode?.message };
    setComposerMode({ type: 'edit', message });
    setText(message.body_text || '');
    return true;
  }, [composerMode, offlineMode, setComposerMode, setText, text]);

  const finishEdit = useCallback(() => {
    const { text: previous, reply } = draftBeforeEditRef.current;
    draftBeforeEditRef.current = { text: '' };
    setText(previous);
    setComposerMode(reply ? { type: 'reply', message: reply } : null);
  }, [setComposerMode, setText]);

  const cancelComposerMode = useCallback(() => {
    if (composerBusyRef.current) return;
    if (composerMode?.type === 'edit') return finishEdit();
    setComposerMode(null);
  }, [composerMode?.type, finishEdit, setComposerMode]);

  const handleVoiceRecordingChange = useCallback((recording: boolean) => {
    setVoiceRecording(recording);
  }, []);

  // Retries depend on the exact payload sent to the server. Keep revision
  // checks separate so late acknowledgements cannot erase a newer edit.
  const beforeEdit = sameDraft && composerMode?.type === 'edit' ? draftBeforeEditRef.current : undefined;
  const replyId = beforeEdit ? beforeEdit.reply?.id : composerMode?.message.id;
  const savedDelivery = sameDraft && attempt && !attachmentDraftFiles.length && attempt.replyId === replyId
    && attempt.body === (beforeEdit?.text ?? text).trim() ? attempt.delivery : undefined;

  return {
    // A failed read allows typing but must not autosave an empty editor.
    draftReadComplete: sameDraft && draftHydrated,
    draftHydrated: sameDraft && draftHydrated && unreadRevision !== textRevisionRef.current,
    unconfirmed: beforeEdit ? undefined : savedDelivery,
    savedDelivery,
    setAttempt,
    draftError,
    setDraftError,
    text: sameDraft ? text : '',
    setText,
    setTextState,
    textRevisionRef,
    beforeEdit,
    finishEdit,
    composerMode: sameDraft ? composerMode : null,
    setComposerMode,
    pendingComposerSendRef,
    attachmentDraftSendRef,
    composerBusy,
    composerBusyRef,
    setComposerBusy,
    attachmentPickerVisible,
    setAttachmentPickerVisible,
    attachmentDraftFiles: sameDraft ? attachmentDraftFiles : [],
    setAttachmentDraftFiles,
    attachmentDraftError,
    setAttachmentDraftError,
    imageEditorFile,
    setImageEditorFile,
    voiceRecording,
    cancelVoiceRef,
    typingIdleRef,
    typingActiveRef,
    stopOutgoingTyping,
    handleComposerText,
    mentionQuery,
    startReply,
    startEdit,
    cancelComposerMode,
    handleVoiceRecordingChange,
  };
}
