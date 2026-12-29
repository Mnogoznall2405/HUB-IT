import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import {
  ActivityIndicator,
  AppState,
  FlatList,
  Image,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { KeyboardStickyView, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { router, useFocusEffect } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import * as chatApi from '../../api/chatApi';
import { HUB_WEB_ORIGIN } from '../../api/config';
import { formatApiError } from '../../api/formatError';
import { recordDiagnosticEvent } from '../../diagnostics/diagnostics';
import { markChatSend } from '../../diagnostics/chatSendTiming';
import { noteThreadMounted } from '../../diagnostics/uiTiming';
import type {
  ChatAiBot,
  ChatAttachment,
  ChatConversationSummary,
  ChatMember,
  ChatMessage,
  ChatSticker,
  ChatStickerPack,
  ChatTaskPreview,
  ChatUserSummary,
} from '../../api/types';
import { isAiConversation, resolveAiBotForConversation } from '../../chat/chatAiWorkspace';
import { groupMentionAllCandidate, groupPostingBlockReason } from '../../chat/chatModels';
import { useAiAgentAccess } from '../../chat/useAiAgentAccess';
import type { ChatMenuAnchor } from '../../chat/chatMessageMenuLayout';
import { readChatFrame } from '../../chat/chatPhotoOrigin';
import { useAuth } from '../../auth/AuthContext';
import {
  applyReactionEnvelope,
  buildChatThreadRowDecorations,
  findLatestIncomingMessage,
  getUnreadBoundaryMessageId,
  mergeMessages,
  messageFromEnvelope,
  resolveChatMessageIsOwn,
  toggleReactionOptimistic,
} from '../../chat/chatState';
import {
  type ChatListAnchorReason,
  shouldAnimateBottomAnchor,
  shouldRequestBottomAnchor,
  shouldUseMaintainVisibleContentPosition,
} from '../../chat/chatListAnchor';
import { useChatKeyboardMotion } from '../../chat/useChatKeyboardMotion';
import {
  getActiveNativeChatConversationId,
  notifyNativeChatConversationRead,
  setActiveNativeChatConversationId,
  subscribeNativeChatConversationRead,
} from '../../chat/chatActiveConversation';
import { CHAT_BACK_RECOVERY_MS, nextChatThreadBackAction } from '../../chat/chatGestures';
import { noteThreadMessageCount } from '../../diagnostics/uiTiming';
import { useRenderTiming } from '../../diagnostics/perfProbes';
import { consumeIncomingShare } from '../../share/incomingShare';
import { dismissConversationNotifications } from '../../notifications/conversationNotifications';
import { findUnreadMentionMessageId } from '../../chat/chatMentions';
import { detectChatBodyFormat } from '../../chat/chatMarkdown';
import { shouldShowSenderAvatarsForKind } from '../../chat/chatBubbleLayout';
import { getRecentStickerIds, rememberRecentSticker } from '../../chat/chatStickers';
import { ChatAttachmentDraftSheet } from '../../components/chat/ChatAttachmentDraftSheet';
import type { ChatAttachmentTransfer } from '../../components/chat/ChatDocumentAttachment';
import {
  collectThreadMedia,
  isImageChatAttachment,
  isMediaChatAttachment,
  mediaItemFromConversationAttachment,
  mergeChatMediaItems,
  type ChatMediaItem,
} from '../../chat/chatMedia';
import {
  applyTypingParticipant,
  formatPresenceSubtitle,
  formatTypingStatus,
  parsePresenceEnvelope,
  parseTypingEnvelope,
} from '../../chat/chatTyping';
import {
  canDeleteSelectedMessages,
  canReplyToSelectedMessages,
  getSelectedMessagesCopyText,
  selectedMessagesFromIds,
  startMessageSelection,
  toggleSelectedMessageId,
} from '../../chat/chatMessageSelection';
import { useAndroidBackHandler } from '../../chat/useAndroidBackHandler';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import {
  clearNativeChatDraft,
  NativeChatDraftLimitError,
  getNativeChatDraftState,
} from '../../chat/chatDrafts';
import { useNativeChatDraftAutosave } from '../../chat/useNativeChatDraftAutosave';
import { createNativeChatOutbox, getNativeChatQueueState } from '../../chat/nativeChatOutbox';
import { useNativeChatOutboxMessages } from '../../chat/useNativeChatOutboxMessages';
import { setChatAttachmentTransfer, syncChatAttachmentTransfers } from '../../chat/nativeChatAttachmentTransfers';
import { useThreadSelection } from './useThreadSelection';
import { useThreadForward } from './useThreadForward';
import { useThreadComposerState } from './useThreadComposerState';
import { useThreadHistory } from './useThreadHistory';
import { useThreadSend } from './useThreadSend';
import { useThreadRealtime } from './useThreadRealtime';
import { useThreadSheets } from './useThreadSheets';
import { useThreadMessageActions } from './useThreadMessageActions';
import { useThreadAttachments } from './useThreadAttachments';
import { useThreadSearch } from './useThreadSearch';
import { useThreadScrollAnchor } from './useThreadScrollAnchor';
import { useThreadBack } from './useThreadBack';
import { useThreadRender } from './useThreadRender';
import { ChatThreadOverlays } from './ChatThreadOverlays';
import { NativeToastHost, showNativeToast } from '../../components/nativeToast';
import { ChatConfirmHost, confirmChatAction } from '../../components/chat/ChatConfirmDialog';
import { useUnsavedFormGuard } from '../../navigation/useUnsavedFormGuard';
import { getPinnedChatMessageId, setPinnedChatMessageId } from '../../chat/chatPinnedMessages';
import {
  buildPendingAttachmentMessage,
  isAttachmentTransferAbort,
  type PendingAttachmentMediaKind,
} from '../../chat/chatAttachmentTransfers';
import { chatSocket, shouldUseChatHttpFallback, type ChatSocketStatus } from '../../chat/chatSocket';
import { NativeChatComposerDock } from '../../components/chat/NativeChatComposerDock';
import { ChatComposerContext } from '../../components/chat/ChatComposerContext';
import {
  ChatMessageEnterMotion,
  chatMessageMotionKey,
  type ChatMessageEnterKind,
} from '../../components/chat/ChatMessageEnterMotion';
import { ChatConversationInfoSheet } from '../../components/chat/ChatConversationInfoSheet';
import { ChatParticipantProfileSheet } from '../../components/chat/ChatParticipantProfileSheet';
import { ChatMemberPickerSheet, ChatRenameSheet } from '../../components/chat/ChatGroupEditSheets';
import { ChatHeader } from '../../components/chat/ChatHeader';
import { TypingDots } from '../../components/chat/TypingDots';
import { ChatJumpButton } from '../../components/chat/ChatJumpToBottomButton';
import { ChatOptionsSheet } from '../../components/chat/ChatOptionsSheet';
import { ChatScrollDate } from '../../components/chat/ChatScrollDate';
import { ChatAppearanceContext, chatWallpapers, useThreadAppearance } from '../../chat/chatAppearance';
import { scheduleText, sendQuietText } from '../../api/chatDeliveryOptions';
import { ChatThreadSkeleton } from '../../components/chat/ChatListSkeleton';
import { ChatMediaViewer } from '../../components/chat/ChatMediaViewer';
import { ChatAttachmentActionsSheet } from '../../components/chat/ChatAttachmentActionsSheet';
import { ChatSelectionHeader } from '../../components/chat/ChatSelectionHeader';
import { ChatInteractiveBackGesture } from '../../components/chat/ChatInteractiveBackGesture';
import {
  ChatMentionSuggestions,
  getTrailingMentionQuery,
  replaceTrailingMention,
} from '../../components/chat/ChatMentionSuggestions';
import { ChatMessageSearch, ChatSearchNavigation } from '../../components/chat/ChatMessageSearch';
import { ChatImageEditorSheet } from '../../components/chat/ChatImageEditorSheet';
import { ChatTaskShareSheet } from '../../components/chat/ChatTaskShareSheet';
import { ForwardMessageSheet } from '../../components/chat/ForwardMessageSheet';
import { MessagePeopleSheet, type MessagePeopleTarget } from '../../components/chat/MessagePeopleSheet';
import { SwipeableChatBubble } from '../../components/chat/SwipeableChatBubble';
import {
  NativeFilePermissionError,
  openAppPermissionSettings,
  pickNativeAttachments,
  type NativeAttachmentSource,
  type NativePickedFile,
} from '../../files/nativeFilePicker';
import {
  downloadChatAttachment,
  openNativeFile,
  shareNativeFile,
} from '../../files/nativeAttachmentDownloads';
import { type ChatTokens, useChatStyles, useChatTokens } from '../../theme/chatTokens';
import {
  readNativeEntitySnapshot,
} from '../../cache/nativeSnapshotCache';
import {
  getNativeChatThreadHistoryGeneration,
  mergeNativeChatThreadHistory,
  scheduleNativeChatThreadSnapshotWrite,
  type NativeChatThreadSnapshot,
} from '../../chat/nativeChatThreadHistory';

function createClientMessageId(): string {
  return `mobile-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export type PendingAttachmentUpload = {
  files: NativePickedFile[];
  mediaKind?: PendingAttachmentMediaKind;
  durationSeconds?: number;
  body: string;
  replyToMessageId?: string;
  replyPreview?: ChatMessage['reply_preview'];
};

export type FailedAttachmentAction = {
  messageId: string;
  attachment: ChatAttachment;
  action: 'open' | 'share' | 'save';
  /** «save» retries must reuse the term the user picked in the retention sheet. */
  retentionDays?: number;
};

type ChatThreadSnapshot = NativeChatThreadSnapshot;

const CHAT_LIST_MAINTAIN_VISIBLE_POSITION = { minIndexForVisible: 0 };
const CHAT_LIST_VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 10 };
const CHAT_THREAD_PATTERN_SOURCE = {
  light: require('../../../assets/chat-doodle-light.png'),
  dark: require('../../../assets/chat-doodle-dark.png'),
} as const;
// The backend watch set is global: the newest focused thread owns it. A stale
// blur/unmount cleanup must not clear the watch a newer screen just set.
let presenceWatchToken = 0;

function chatMessageKey(message: ChatMessage): string {
  return chatMessageMotionKey(message);
}

function ChatEmptyState({ message }: { message: string }) {
  const { styles } = useChatStyles(createStyles);
  return (
    <Text
      testID="native-chat-empty-state"
      style={[
        styles.empty,
        // VirtualizedList inverts vertically with scale:-1 on Android and
        // scaleY:-1 elsewhere, so the counter-transform must match the platform.
        Platform.OS === 'android' ? { transform: [{ scale: -1 }] } : styles.invertedListEmpty,
      ]}
      accessibilityRole="text"
    >
      {message}
    </Text>
  );
}

export function NativeChatThreadScreen({
  onEmbeddedBack,
  conversationId,
  messageId,
  shareId,
}: {
  onEmbeddedBack?: () => void;
  conversationId: string;
  messageId?: string;
  shareId?: string;
}) {
  useRenderTiming('thread');
  const chatTokens = useChatTokens();
  const styles = useMemo(() => createStyles(chatTokens), [chatTokens]);
  const { user, hasPermission, offlineMode } = useAuth();
  const look = useThreadAppearance(user?.id || 0, conversationId);
  const { appearance, save: saveAppearance } = look;
  const wallpaper = chatWallpapers[appearance.wallpaper][chatTokens.scheme === 'dark' ? 2 : 1] || chatTokens.threadBg;
  const [options, setOptions] = useState<'appearance' | 'send' | null>(null);
  const historySessionGeneration = useMemo(() => getNativeChatThreadHistoryGeneration(), [user?.id]);

  const [conversation, setConversation] = useState<ChatConversationSummary | null>(null);
  const [aiBots, setAiBots] = useState<ChatAiBot[]>([]);
  const conversationReady = conversation?.id === conversationId;
  const isAi = conversationReady && isAiConversation(conversation);
  const aiAccess = useAiAgentAccess(conversationId, isAi, user?.id, offlineMode);
  // Access alone also covers legacy bots. Resolve the owner before enabling any send path.
  const readOnlyAi = isAi && resolveAiBotForConversation(aiBots, conversationId)?.slug !== 'corp-assistant';
  const groupPostingBlock = conversationReady ? groupPostingBlockReason(conversation) : '';
  const mentionAllCandidate = conversationReady ? groupMentionAllCandidate(conversation) : null;
  const canCompose = conversationReady && hasPermission('chat.write') && aiAccess.allowed && !readOnlyAi && !groupPostingBlock;
  const canWrite = canCompose && !offlineMode;
  const reduceMotion = useReducedMotion();
  const reduceMotionRef = useRef(reduceMotion);
  reduceMotionRef.current = reduceMotion;
  useChatKeyboardMotion();
  // Single keyboard mechanism (RV1-5): the window does not resize under
  // edge-to-edge, so the composer rides the keyboard via KeyboardStickyView
  // and the list is padded on the UI thread by the same animation.
  const { height: keyboardHeight } = useReanimatedKeyboardAnimation();
  const listKeyboardStyle = useAnimatedStyle(() => ({
    paddingBottom: -keyboardHeight.value,
  }));
  const mountedRef = useRef(true);
  const sendScope = useMemo(() => Symbol('chat-send-scope'), [conversationId, user?.id, canCompose]);
  const currentSendScopeRef = useRef(sendScope);
  useLayoutEffect(() => { currentSendScopeRef.current = sendScope; }, [sendScope]);
  const isCurrentSendScope = useCallback(() => mountedRef.current && canCompose && currentSendScopeRef.current === sendScope, [canCompose, sendScope]);
  // Completes the tap→mount leg of the conversation-open trace armed by the
  // inbox/outbox row press; a no-op when the screen was reached another way.
  useEffect(() => { noteThreadMounted(); }, [conversationId]);
  const serverPinKnownRef = useRef(false);
  const listRef = useRef<FlatList<ChatMessage>>(null);
  const listViewport = useRef<View>(null);

  const nearBottomRef = useRef(!messageId);
  const markedReadRef = useRef('');
  const knownMessageIdsRef = useRef(new Set<string>());
  const messageEnterMotionsRef = useRef(new Map<string, ChatMessageEnterKind>());
  const messageAnimationReadyRef = useRef(false);
  const outboxTitleRef = useRef('Диалог');
  const outbox = useMemo(() => createNativeChatOutbox(Number(user?.id || 0), conversationId, () => outboxTitleRef.current), [user?.id, conversationId]);
  const pendingBottomAnchorRef = useRef(false);
  const pendingAnchorAnimatedRef = useRef(false);
  const pendingAnchorGenerationRef = useRef(0);
  const pendingAnchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pendingAttachmentUploadsRef = useRef(new Map<string, PendingAttachmentUpload>());
  const uploadControllersRef = useRef(new Map<string, AbortController>());
  const downloadControllersRef = useRef(new Map<string, AbortController>());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const markReadRef = useRef<(latest?: ChatMessage | null) => void>(() => undefined);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [title, setTitle] = useState('Chat');
  outboxTitleRef.current = title === 'Chat' ? 'Диалог' : title;
  const composerState = useThreadComposerState({
    conversationId,
    userId: user?.id,
    canWrite,
    offlineMode,
    sendScope,
    messages,
  });
  const {
    draftReadComplete,
    draftHydrated,
    unconfirmed,
    setAttempt,
    draftError,
    setDraftError,
    text,
    setText,
    setTextState,
    textRevisionRef,
    beforeEdit,
    savedDelivery,
    composerMode,
    setComposerMode,
    pendingComposerSendRef,
    attachmentDraftSendRef,
    composerBusy,
    composerBusyRef,
    setComposerBusy,
    attachmentPickerVisible,
    setAttachmentPickerVisible,
    attachmentDraftFiles,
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
    startReply: beginReply,
    startEdit: beginEdit,
    cancelComposerMode,
    handleVoiceRecordingChange,
  } = composerState;
  const [people, setPeople] = useState<MessagePeopleTarget | null>(null);
  const [actionMessage, setActionMessage] = useState<ChatMessage | null>(null);
  const [actionAnchor, setActionAnchor] = useState<ChatMenuAnchor | null>(null);
  const measureBubble = actionAnchor?.measure;
  const checkMenuPosition = useCallback(() => {
    if (!measureBubble) return;
    const rect = measureBubble() ?? { x: 0, y: 0, width: 0, height: 0 };
    const list = readChatFrame(listViewport.current);
    const clip = list ? { top: list.y, bottom: list.y + list.height } : undefined;
    setActionAnchor(current => {
      if (current?.measure !== measureBubble) return current;
      if (rect.x === current.x && rect.y === current.y && rect.width === current.width
        && rect.height === current.height && clip?.top === current.clip?.top
        && clip?.bottom === current.clip?.bottom) return current;
      return { ...current, ...rect, clip };
    });
  }, [measureBubble]);
  // Measure only while the menu is open. The header, keyboard and list may
  // all move independently of the overlay, including during initial sync.
  useLayoutEffect(checkMenuPosition, [checkMenuPosition, messages]);
  useLayoutEffect(() => {
    if (!actionMessage) {
      setActionAnchor(null);
      return;
    }
    const live = messages.find(item => item.id === actionMessage.id && item.conversation_id === conversationId);
    if (!live || Boolean(live.is_deleted) !== Boolean(actionMessage.is_deleted)
      || (live.body_text ?? '') !== (actionMessage.body_text ?? '')) {
      setActionMessage(null);
      setActionAnchor(null);
      return;
    }
    if (live !== actionMessage) setActionMessage(live);
  }, [actionMessage, conversationId, messages]);
  useEffect(() => {
    setOptions(null);
  }, [sendScope]);
  const [attachmentTransfers, setAttachmentTransfers] = useState<Record<string, ChatAttachmentTransfer>>({});
  const attachmentTransfersRef = useRef<Record<string, ChatAttachmentTransfer>>({});
  attachmentTransfersRef.current = attachmentTransfers;
  // Coarse status transitions mirror into the per-attachment external store;
  // progress ticks bypass this state entirely and only rerender their row.
  useEffect(() => { syncChatAttachmentTransfers(attachmentTransfers); }, [attachmentTransfers]);
  const [unreadBoundaryId, setUnreadBoundaryId] = useState<string | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [newMessageCount, setNewMessageCount] = useState(0);
  const [focusAnchorId, setFocusAnchorId] = useState<string | null>(messageId || null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [pinnedMessageId, setPinnedMessageId] = useState<string | null>(null);
  const selection = useThreadSelection({
    conversationId,
    conversationKind: conversation?.kind,
    userId: user?.id,
    mountedRef,
    messages,
    setActionMessage,
    setMessages,
  });
  const {
    selectedMessageIds,
    selectedMessages,
    clearSelection,
    toggleSelection,
    copySelected,
    deleteSelected,
    setSelectedMessageIds,
  } = selection;
  const [holdVisiblePosition, setHoldVisiblePosition] = useState(false);

  const draftMessage = (message: ChatMessage) => ({
    id: message.id, conversation_id: conversationId, sender_user_id: message.sender_user_id,
    sender: message.sender, body_text: message.body_text, kind: message.kind, is_deleted: message.is_deleted,
  });
  const draftAutosave = useNativeChatDraftAutosave(
    Number(user?.id || 0), conversationId, text,
    draftHydrated,
    (error) => setDraftError(error === null ? '' : error instanceof NativeChatDraftLimitError
      ? error.message
      : 'Черновик не сохранён. Не закрывайте диалог до отправки или повторного сохранения.'),
    {
      mode: composerMode ? { type: composerMode.type, message: draftMessage(composerMode.message) } : undefined,
      beforeEditText: beforeEdit?.text,
      beforeEditReply: beforeEdit?.reply ? draftMessage(beforeEdit.reply) : undefined,
      unconfirmed: savedDelivery,
      files: attachmentDraftFiles.length ? attachmentDraftFiles : undefined,
    },
    textRevisionRef.current,
  );
  const { requestLeave } = useUnsavedFormGuard(
    Boolean(text.length || composerMode || attachmentDraftFiles.length) && !draftAutosave.saved,
    false,
    { rearmAfterMs: CHAT_BACK_RECOVERY_MS },
  );
  const leaveInFlightRef = useRef(false);
  useNativeChatOutboxMessages(outbox, Number(user?.id || 0), conversationId,
    setMessages, pendingAttachmentUploadsRef, setAttachmentTransfers, canWrite);

  const anchorToBottom = useCallback((animated = false, complete = false) => {
    listRef.current?.scrollToOffset({ offset: 0, animated });
    if (complete) pendingBottomAnchorRef.current = false;
  }, []);

  const requestBottomAnchor = useCallback((reason: ChatListAnchorReason = 'incoming') => {
    if (!shouldRequestBottomAnchor(reason, nearBottomRef.current)) return;
    pendingBottomAnchorRef.current = true;
    nearBottomRef.current = true;
    setShowJumpToBottom(false);
    setNewMessageCount(0);
    const animated = shouldAnimateBottomAnchor(reason, reduceMotionRef.current);
    pendingAnchorAnimatedRef.current = animated;
    const generation = ++pendingAnchorGenerationRef.current;
    if (pendingAnchorTimerRef.current) clearTimeout(pendingAnchorTimerRef.current);
    requestAnimationFrame(() => {
      if (pendingAnchorGenerationRef.current === generation) anchorToBottom(animated);
    });
    pendingAnchorTimerRef.current = setTimeout(() => {
      if (pendingAnchorGenerationRef.current !== generation) return;
      anchorToBottom(false, true);
      pendingAnchorTimerRef.current = null;
    }, 320);
  }, [anchorToBottom]);

  const forward = useThreadForward({
    conversationId,
    sendScope,
    isCurrentSendScope,
    userId: user?.id,
    requestBottomAnchor,
    setMessages,
    setSelectedMessageIds,
  });
  const {
    forwardSource,
    forwardQueue,
    forwardConversations,
    forwarding,
    forwardProgress,
    forwardError,
    forwardInFlightRef,
    openForward,
    forwardToConversation,
    setForwardSource,
    setForwardQueue,
    setForwardProgress,
    setForwardError,
  } = forward;

  useEffect(() => {
    let active = true;
    const userId = Number(user?.id || 0);
    if (!userId) return () => { active = false; };
    serverPinKnownRef.current = false;
    void getPinnedChatMessageId(userId, conversationId).then((value) => {
      if (active && !serverPinKnownRef.current) setPinnedMessageId(value);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [conversationId, user?.id]);

  const peerPresence = conversation?.direct_peer?.presence;
  const [, setPresenceMinute] = useState(0);
  useFocusEffect(useCallback(() => {
    if (!peerPresence?.last_seen_at || peerPresence.is_online) return undefined;
    const timer = setInterval(() => setPresenceMinute(value => value + 1), 30_000);
    return () => clearInterval(timer);
  }, [peerPresence?.last_seen_at, peerPresence?.is_online]));

  // Group members need explicit watches: the backend fans presence out only
  // to connections that registered the user via chat.watch_presence. Presence
  // frames rebuild `members` on every update, so the effect below keys on a
  // stable sorted id list instead of the array identity — otherwise each
  // frame would send an empty unwatch + resubscribe pair.
  const presenceWatchIdsKey = useMemo(() => {
    const ids = new Set<number>();
    const peerId = Number(conversation?.direct_peer?.id || conversation?.peer_user_id || 0);
    if (peerId > 0) ids.add(peerId);
    (conversation?.members || []).forEach((member) => {
      const memberId = Number(member?.user?.id || 0);
      if (memberId > 0) ids.add(memberId);
    });
    return [...ids].sort((left, right) => left - right).join(',');
  }, [conversation?.direct_peer?.id, conversation?.peer_user_id, conversation?.members]);

  // Focus-scoped, not mount-scoped: a stacked thread stays mounted while the
  // pushed-over screen owns the global watch set. Blur clears it; returning
  // focus re-arms it — a mount-only effect never re-ran and left watch [].
  useFocusEffect(useCallback(() => {
    if (offlineMode) return undefined;
    const watchToken = ++presenceWatchToken;
    const ids = presenceWatchIdsKey ? presenceWatchIdsKey.split(',').map(Number) : [];
    // Focus owns the set even with no ids: an older screen's watch must be
    // cleared, not left alive while this thread is visible.
    chatSocket.watchPresence(ids);
    // Losing focus clears the watch only while this effect still owns it, so a
    // late cleanup cannot wipe the watch a newer focused screen just set.
    return () => {
      if (presenceWatchToken === watchToken) chatSocket.watchPresence([]);
    };
  }, [conversationId, presenceWatchIdsKey, offlineMode]));



  const markRead = useCallback((latest?: ChatMessage | null) => {
    if (offlineMode || !latest?.id || resolveChatMessageIsOwn(latest, user?.id) === true || markedReadRef.current === latest.id) {
      return;
    }
    // M4: never mark read while the app is backgrounded — the message was not
    // actually seen. markedReadRef stays clear so the 'active' transition or
    // the next scroll re-issues the call.
    if (AppState.currentState !== 'active') return;
    // A stacked (pushed-over) thread screen stays mounted and receives realtime
    // events; marking its messages read would consume unread state the user has
    // not seen. Only the focused thread may issue receipts — this also covers
    // the AppState/history/scroll callers below.
    if (getActiveNativeChatConversationId() !== conversationId) return;
    markedReadRef.current = latest.id;
    void chatApi.markConversationRead(conversationId, latest.id).then(() => {
      notifyNativeChatConversationRead(conversationId);
    }).catch(() => {
      if (mountedRef.current && markedReadRef.current === latest.id) markedReadRef.current = '';
    });
  }, [conversationId, offlineMode, user?.id]);
  markReadRef.current = markRead;
  messagesRef.current = messages;
  useEffect(() => {
    noteThreadMessageCount(messages.length);
    return () => noteThreadMessageCount(0);
  }, [messages.length]);

  // M4: a queued realtime message can arrive while the app is backgrounded.
  // When it returns to the foreground at the bottom of the thread, retry the
  // read receipt that markRead skipped.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      if (getActiveNativeChatConversationId() === conversationId) {
        void dismissConversationNotifications(conversationId);
      }
      if (!nearBottomRef.current) return;
      markReadRef.current(findLatestIncomingMessage(messagesRef.current, user?.id));
    });
    return () => subscription.remove();
  }, [conversationId, user?.id]);

  // Focus-scoped, not mount-scoped: pushed-over thread screens stay mounted
  // and must not claim the "active" slot (the HTTP fallback polls only for it).
  useFocusEffect(useCallback(() => {
    setActiveNativeChatConversationId(conversationId);
    void dismissConversationNotifications(conversationId);
    return () => {
      if (getActiveNativeChatConversationId() === conversationId) {
        setActiveNativeChatConversationId(null);
      }
    };
  }, [conversationId]));

  const {
    loading,
    threadHydrated,
    historyUnavailableOffline,
    loadingOlder,
    hasNewer,
    newerCursor,
    hasOlder,
    olderCursor,
    loadGenerationRef,
    historyNavigationRef,
    accumulatedMessagesRef,
    historyMayHaveGapsRef,
    loadingOlderRef,
    loadingNewerRef,
    reconnectSyncRef,
    loadedThreadScopeRef,
    setLoadingOlder,
    setThreadHydrated,
    setHasNewer,
    setNewerCursor,
    setHasOlder,
    setOlderCursor,
    loadInitial,
    refreshConversation,
    loadOlder,
    loadNewer,
    syncLatestMessages,
    flushHistoryWrite,
    error,
    setError,
  } = useThreadHistory({
    conversationId,
    userId: user?.id,
    messageId,
    offlineMode,
    historySessionGeneration,
    mountedRef,
    nearBottomRef,
    knownMessageIdsRef,
    messageAnimationReadyRef,
    messageEnterMotionsRef,
    serverPinKnownRef,
    leaveInFlightRef,
    pendingAttachmentUploadsRef,
    messagesRef,
    outbox,
    markRead,
    requestBottomAnchor,
    conversation,
    title,
    messages,
    pinnedMessageId,
    focusAnchorId,
    unreadBoundaryId,
    setMessages,
    setConversation,
    setTitle,
    setUnreadBoundaryId,
    setFocusAnchorId,
    setPinnedMessageId,
    setShowJumpToBottom,
    setNewMessageCount,
    setHoldVisiblePosition,
    setAiBots,
    setDraftError,
  });


  const { status, typingParticipants, aiRunStatus } = useThreadRealtime({
    conversationId,
    acknowledge: outbox.acknowledge,
    userId: user?.id,
    offlineMode,
    hasNewer,
    mountedRef,
    markedReadRef,
    knownMessageIdsRef,
    messageAnimationReadyRef,
    messageEnterMotionsRef,
    nearBottomRef,
    loadGenerationRef,
    typingIdleRef,
    typingActiveRef,
    pendingAnchorTimerRef,
    highlightTimerRef,
    uploadControllersRef,
    downloadControllersRef,
    loadInitial,
    syncLatestMessages,
    markRead,
    requestBottomAnchor,
    setMessages,
    setConversation,
    setNewMessageCount,
    setShowJumpToBottom,
  });


  const sheets = useThreadSheets({
    conversationId,
    userId: user?.id,
    user,
    offlineMode,
    mountedRef,
    refreshConversation,
    isCurrentSendScope,
    conversation,
    mentionQuery,
    requestBottomAnchor,
    outbox,
    setMessages,
    setConversation,
    setTitle,
    composer: composerState,
  });
  const {
    infoVisible,
    setInfoVisible,
    profileMember,
    setProfileMember,
    conversationBusy,
    renameVisible,
    setRenameVisible,
    memberPickerVisible,
    setMemberPickerVisible,
    chatUsers,
    taskPickerVisible,
    setTaskPickerVisible,
    shareableTasks,
    taskPickerLoading,
    stickerPickerVisible,
    setStickerPickerVisible,
    stickerPacks,
    stickerPickerLoading,
    stickerImporting,
    recentStickerIds,
    emojiPickerVisible,
    setEmojiPickerVisible,
    setPollCreateVisible,
    openConversationInfo,
    updateConversationSetting,
    renameGroup,
    resetAiContext,
    deleteAiConversation,
    openMemberPicker,
    addMembers,
    updateMember,
    openPersonProfile,
    openMemberActions,
    requestLeaveGroup,
    openTask,
    loadShareableTasks,
    openTaskPicker,
    shareTask,
    openStickerPicker,
    importStickerPack,
    removeStickerPack,
    sendSticker,
  } = sheets;

  const send = useThreadSend({
    conversationId,
    user,
    canWrite,
    offlineMode,
    isCurrentSendScope,
    mountedRef,
    outbox,
    requestBottomAnchor,
    setMessages,
    messageEnterMotionsRef,
    knownMessageIdsRef,
    pendingAttachmentUploadsRef,
    uploadControllersRef,
    setAttachmentTransfers,
    holdDraftForSend: draftAutosave.holdForSend,
    composer: composerState,
  });
  const {
    sendMessage,
    sendPickedFiles,
    sendPickedFile,
    toggleReaction,
    requestDelete,
    discardPendingMessage,
    cancelPendingAttachmentUpload,
    retryPendingAttachmentUpload,
    retryPendingMessage,
    pickAndSendAttachment,
    sendAttachmentDraft,
    openSharedFiles,
    attachmentDraftClientMessageIdRef,
  } = send;

  // Consumption is destructive. The local draft can load before conversation
  // permissions, while openSharedFiles still rejects this send scope.
  useFocusEffect(useCallback(() => {
    if (!shareId || !draftHydrated || !isCurrentSendScope()) return;
    const share = consumeIncomingShare('chat', conversationId, shareId);
    if (!share) return;
    if (share.text.trim() && !text.trim()) setText(share.text);
    if (share.copiedFiles?.length) openSharedFiles(share.copiedFiles);
  }, [conversationId, shareId, draftHydrated, isCurrentSendScope, openSharedFiles, setText, text]));


  const searchState = useThreadSearch({
    conversationId,
    userId: user?.id,
    offlineMode,
    mountedRef,
    accumulatedMessagesRef,
    messages,
  });
  const {
    searchOpen,
    setSearchOpen,
    searchQuery,
    setSearchQuery,
    searchResults,
    searching,
    searchCompleted,
    runSearch,
    setSearchResults,
    setSearchCompleted,
    closeSearch,
  } = searchState;
  // Result navigation occupies the composer slot until the search closes.
  const startReply = useCallback((message: ChatMessage, quote?: string) => {
    const started = beginReply(message, quote);
    if (started && searchOpen) closeSearch();
    return started;
  }, [beginReply, closeSearch, searchOpen]);
  const startEdit = useCallback((message: ChatMessage) => {
    const started = beginEdit(message);
    if (started && searchOpen) closeSearch();
    return started;
  }, [beginEdit, closeSearch, searchOpen]);
  const {
    focusSearchResult,
    focusMessageById,
    jumpToBottom,
    returnDepth,
    returnToAnchor,
    handleViewableItemsChanged,
    dateBadge,
    handleMessageListEndReached,
    handleMessageListScroll,
    handleMessageScrollFailure,
    handleMessageListLayoutChange,
    handleMessageContentSizeChange,
  } = useThreadScrollAnchor({
    conversationId,
    userId: user?.id,
    offlineMode,
    reduceMotion,
    mountedRef,
    loading,
    messages,
    setMessages,
    listRef,
    nearBottomRef,
    knownMessageIdsRef,
    highlightTimerRef,
    pendingBottomAnchorRef,
    pendingAnchorAnimatedRef,
    pendingAnchorGenerationRef,
    pendingAnchorTimerRef,
    anchorToBottom,
    loadGenerationRef,
    historyNavigationRef,
    accumulatedMessagesRef,
    historyMayHaveGapsRef,
    loadingOlderRef,
    loadingNewerRef,
    setLoadingOlder,
    hasNewer,
    setHasOlder,
    setOlderCursor,
    setHasNewer,
    setNewerCursor,
    loadOlder,
    loadNewer,
    focusAnchorId,
    setFocusAnchorId,
    setHighlightedMessageId,
    setShowJumpToBottom,
    setNewMessageCount,
    markRead,
    search: searchState,
  });



  const messageActions = useThreadMessageActions({
    conversationId,
    userId: user?.id,
    mountedRef,
    pinnedMessageId,
    setPinnedMessageId,
    serverPinKnownRef,
    setMessages,
    loadInitial,
  });
  const {
    copyMessageText,
    copyMessageLink,
    prepareReport,
    togglePinnedMessage,
    unpinMessage,
    runAiAction,
  } = messageActions;


  const attachments = useThreadAttachments({
    conversationId,
    offlineMode,
    userId: user?.id,
    canRead: hasPermission('chat.read'),
    mountedRef,
    accumulatedMessagesRef,
    messagesRef,
    attachmentTransfersRef,
    downloadControllersRef,
    setAttachmentTransfers,
    selectedMessageIdsLength: selectedMessageIds.length,
    setSelectedMessageIds,
    cancelPendingAttachmentUpload,
    retryPendingAttachmentUpload,
  });
  const {
    mediaViewer,
    setMediaViewer,
    mediaViewerItems,
    attachmentActionTarget,
    setAttachmentActionTarget,
    setSaveToMyFilesTarget,
    runAttachmentAction,
    cancelAttachmentTransfer,
    retryAttachmentTransfer,
    loadMoreMediaManifest,
    openMediaViewer,
    closeMediaViewer,
    openAttachmentActions,
    openAttachment,
  } = attachments;
  const {
    leaveThread,
    closeThreadLayer,
    handleThreadBack,
  } = useThreadBack({
    onEmbeddedBack,
    conversationId,
    userId: user?.id,
    offlineMode,
    mountedRef,
    leaveInFlightRef,
    requestLeave,
    messagesRef,
    markReadRef,
    nearBottomRef,
    actionMessage,
    setActionMessage,
    voiceRecording,
    attachmentDraftClientMessageIdRef,
    sheets,
    composer: composerState,
    forward,
    selection,
    search: searchState,
    attachments,
  });

  const handleSwipeBack = useCallback(() => {
    handleThreadBack();
    return leaveInFlightRef.current;
  }, [handleThreadBack]);

  // The shell can reuse this screen instance for another conversation
  // (in-place conversationId switch). useThreadHistory owns messages/title;
  // the rest of the per-thread UI state lives here and must be cleared so
  // stale counters, selection and overlays never leak into the next thread.
  // Composer draft/context fields rehydrate from the per-conversation draft
  // in useThreadComposerState — bumping them here would cancel that restore.
  const threadResetScopeRef = useRef<string | null>(null);
  useEffect(() => {
    const scope = JSON.stringify([conversationId, Number(user?.id || 0)]);
    if (threadResetScopeRef.current === null) {
      threadResetScopeRef.current = scope;
      return;
    }
    if (threadResetScopeRef.current === scope) return;
    threadResetScopeRef.current = scope;
    setUnreadBoundaryId(null);
    setHasNewer(false);
    setNewerCursor(null);
    setHasOlder(false);
    setOlderCursor(null);
    setShowJumpToBottom(false);
    setNewMessageCount(0);
    setSelectedMessageIds([]);
    setAiBots([]);
    setActionMessage(null);
    setPeople(null);
    setActionAnchor(null);
    setHighlightedMessageId(null);
    setFocusAnchorId(null);
    setPinnedMessageId(null);
    setMediaViewer(null);
    setAttachmentActionTarget(null);
    setSaveToMyFilesTarget(null);
  }, [conversationId, user?.id, setAttachmentActionTarget, setSaveToMyFilesTarget, setHasNewer, setNewerCursor,
    setHasOlder, setOlderCursor, setMediaViewer, setSelectedMessageIds]);

  const reactorUsers = useMemo(() => {
    const map = new Map<number, ChatUserSummary>();
    chatUsers.forEach((entry) => map.set(entry.id, entry));
    conversation?.members?.forEach((member) => map.set(member.user.id, member.user));
    return map;
  }, [chatUsers, conversation?.members]);
  // F-MENTION-JUMP: "@" button → first (oldest) unread mention of me.
  const unreadMentionMessageId = useMemo(
    () => findUnreadMentionMessageId(
      messages,
      Number(user?.id || 0),
      Number(conversation?.viewer_last_read_seq || 0),
    ),
    [conversation?.viewer_last_read_seq, messages, user?.id],
  );

  const showReactionUsers = useCallback((message: ChatMessage, emoji: string) => {
    setPeople({ message, emoji });
  }, []);

  const { renderMessage } = useThreadRender({
    conversation,
    userId: user?.id,
    canWrite,
    canCompose,
    offlineMode,
    reduceMotion,
    messages,
    unreadBoundaryId,
    selectedMessageIds,
    highlightedMessageId,
    attachmentTransfersRef,
    messageEnterMotionsRef,
    setActionMessage,
    setActionAnchor,
    focusMessageById,
    openAttachment,
    openAttachmentActions,
    openForward,
    openPersonProfile,
    openTask,
    votePoll: send.votePoll,
    closePoll: send.closePoll,
    runAiAction,
    cancelAttachmentTransfer,
    retryAttachmentTransfer,
    startReply,
    toggleReaction,
    toggleSelection,
    showReactionUsers,
    styles,
  });
  const listEmptyMessage = historyUnavailableOffline
    ? 'Переписка не сохранена на устройстве'
    : 'Сообщений пока нет';
  const listEmptyComponent = useCallback(
    () => <ChatEmptyState message={listEmptyMessage} />,
    [listEmptyMessage],
  );


  const olderMessagesLoader = useMemo(() => loadingOlder ? (
    <ActivityIndicator style={styles.olderLoader} color={chatTokens.composerActionBg} />
  ) : null, [chatTokens, loadingOlder, styles]);
  const pinnedMessage = useMemo(
    () => messages.find((message) => message.id === pinnedMessageId) || null,
    [messages, pinnedMessageId],
  );
  const threadMedia = useMemo(() => collectThreadMedia(messages), [messages]);
  const viewerMediaItems = mediaViewerItems ?? threadMedia;
  const typingLine = formatTypingStatus(typingParticipants, conversation?.kind);
  const aiStatusLine = aiRunStatus
    ? (aiRunStatus.statusText || (aiRunStatus.botTitle ? `${aiRunStatus.botTitle}…` : ''))
    : '';
  const replyLabel = composerMode?.type === 'reply'
    ? `Ответ: ${composerMode.message.sender?.full_name || composerMode.message.sender?.username || 'сообщение'}`
    : undefined;
  const openComposerSource = composerMode ? () => { void focusMessageById(composerMode.message.id); } : undefined;
  const sendAfterUnconfirmed = async () => {
    const revision = textRevisionRef.current;
    const accepted = await confirmChatAction({
      title: 'Отправить ещё раз?',
      message: 'Сервер мог принять прошлый запрос. Проверьте переписку и отложенные сообщения. Повторная отправка будет обычной, с уведомлением.',
      confirmText: 'Отправить сейчас',
    });
    if (accepted && isCurrentSendScope() && revision === textRevisionRef.current) await sendMessage();
  };
  const deliverWithOptions = async (when: Date | null) => {
    if (!draftHydrated || !canWrite || isAi || !isCurrentSendScope() || composerBusyRef.current || pendingComposerSendRef.current
      || composerMode?.type === 'edit' || composerMode?.message.is_deleted || !text.trim() || attachmentDraftFiles.length) {
      throw new Error('Проверьте текст сообщения и подключение к сети.');
    }
    const revision = textRevisionRef.current;
    const replyId = composerMode?.message.id;
    const body = text.trim();
    if (unconfirmed && (Boolean(when) !== (unconfirmed.kind === 'schedule') || !unconfirmed.id)) {
      throw new Error('Проверьте очередь и историю чата перед новой отправкой.');
    }
    const id = unconfirmed?.id ?? createClientMessageId();
    const delivery = unconfirmed ?? (when
      ? { kind: 'schedule' as const, id, at: when.getTime() }
      : { kind: 'quiet' as const, id });
    setComposerBusy(true);
    stopOutgoingTyping();
    try {
      setAttempt({ body, replyId, delivery });
      try {
        await draftAutosave.persistDelivery(delivery);
      } catch {
        if (!unconfirmed && isCurrentSendScope()) setAttempt(null);
        throw new Error('Не удалось сохранить черновик. Сообщение не отправлено.');
      }
      if (!isCurrentSendScope() || textRevisionRef.current !== revision) return;
      let title = 'Сообщение отправлено';
      let detail = 'Без push-уведомления';
      let terminalError = '';
      try {
        if (delivery.kind === 'schedule') {
          const at = new Date(delivery.at);
          const { status, when: serverTime } = await scheduleText(conversationId, body, at, id, replyId);
          if (!isCurrentSendScope()) return;
          if (status === 'failed' || status === 'cancelled') {
            setAttempt(null);
            terminalError = status === 'failed' ? 'Не доставлено. Проверьте очередь отложенных сообщений.' : 'Отправка отменена.';
          }
          title = status === 'sent' ? 'Сообщение уже отправлено'
            : status === 'sending' ? 'Сообщение отправляется' : 'Отправка запланирована';
          detail = serverTime.toLocaleString('ru-RU');
        } else {
          const saved = await sendQuietText(conversationId, body, id, replyId);
          if (!isCurrentSendScope()) return;
          setMessages(current => mergeMessages(current, saved, user?.id));
          requestBottomAnchor('own-send');
        }
      } catch (error) {
        const status = (error as { response?: { status?: number } })?.response?.status;
        if (delivery.kind === 'schedule' && status === 409) {
          throw new Error('Время или содержимое сообщения изменилось на сервере. Проверьте очередь отложенных сообщений.');
        }
        // The schedule route checks saved attempts before validating the time.
        // A rejected date means no job was created for this request.
        if (delivery.kind === 'schedule' && status === 422) {
          if (isCurrentSendScope()) setAttempt(null);
          throw error;
        }
        if (!unconfirmed && status && status >= 400 && status < 500 && status !== 408 && status !== 409) {
          if (isCurrentSendScope()) setAttempt(null);
          throw error;
        }
        if (delivery.kind === 'schedule' && (!status || status === 408 || status >= 500)) {
          throw new Error('Нет подтверждения. Повторите запрос с тем же временем или проверьте очередь.');
        }
        throw error;
      }
      if (terminalError) throw new Error(terminalError);
      setAttempt(null);
      if (textRevisionRef.current === revision) {
        setText('');
        setComposerMode(null);
      }
      showNativeToast(title, detail);
    } finally {
      if (isCurrentSendScope()) setComposerBusy(false);
    }
  };
  const mentionSuggestions = canCompose && mentionQuery !== null && composerMode?.type !== 'edit' ? (
    <ChatMentionSuggestions
      users={mentionAllCandidate ? [mentionAllCandidate, ...chatUsers] : chatUsers}
      query={mentionQuery}
      onSelect={(selectedUser) => setText((current) => replaceTrailingMention(current, selectedUser.username))}
    />
  ) : null;
  const headerSubtitle = typingLine
    || aiStatusLine
    || (conversation?.kind === 'group'
      ? `${conversation.member_count || conversation.members?.length || 0} участников · ${conversation.online_member_count || 0} онлайн`
      : formatPresenceSubtitle(conversation?.direct_peer?.presence))
    || undefined;

  return (
    <ChatAppearanceContext.Provider value={appearance}>
    <SafeAreaView style={styles.safeArea} edges={onEmbeddedBack ? [] : ['top', 'left', 'right']}>
      <ChatInteractiveBackGesture
        enabled={!onEmbeddedBack && !selectedMessageIds.length && !mediaViewer && !voiceRecording}
        onBack={handleSwipeBack}
      >
      <View
        testID="native-chat-thread-keyboard"
        style={styles.container}
      >
        <View
          style={styles.container}
          importantForAccessibility={actionMessage ? 'no-hide-descendants' : 'auto'}
          accessibilityElementsHidden={Boolean(actionMessage)}
        >
        {selectedMessages.length ? (
          <ChatSelectionHeader
            // Count by ids that still resolve to the visible window — a
            // window jump or remote delete prunes the rest (T5).
            count={selectedMessages.length}
            canReply={canReplyToSelectedMessages(selectedMessages)}
            canDelete={canDeleteSelectedMessages(selectedMessages, {
              conversationKind: conversation?.kind,
              currentUserId: user?.id,
            })}
            onClose={clearSelection}
            onReply={() => {
              const [message] = selectedMessages;
              if (message) startReply(message);
              clearSelection();
            }}
            onForward={() => void openForward(selectedMessages)}
            onCopy={copySelected}
            onDelete={deleteSelected}
          />
        ) : searchOpen ? null : (
          <ChatHeader
            hideBack={Boolean(onEmbeddedBack)}
            title={title}
            subtitle={headerSubtitle}
            subtitleExtra={typingLine ? <TypingDots /> : undefined}
            avatarUrl={conversation?.avatar_url}
            muted={conversation?.is_muted}
            socketStatus={status}
            onBack={handleThreadBack}
            onSearch={() => {
              setSearchOpen((current) => !current);
              setSearchResults([]);
              setSearchCompleted(false);
            }}
            onOpenInfo={openConversationInfo}
            onOptions={() => {
              Keyboard.dismiss();
              if (look.failed) look.retry();
              setOptions('appearance');
            }}
          />
        )}
        {searchOpen ? (
          <ChatMessageSearch
            day={searchState.searchDay}
            onDay={(day) => void runSearch(day)}
            onClearDay={searchState.clearDay}
            focused={searchState.resultIndex !== null}
            query={searchQuery}
            onChangeQuery={(value) => {
              setSearchQuery(value);
              setSearchResults([]);
              setSearchCompleted(false);
            }}
            onSubmit={() => void runSearch()}
            onClose={() => {
              setSearchOpen(false);
              setSearchResults([]);
              setSearchCompleted(false);
            }}
            results={searchResults}
            onLoadMore={searchState.hasMore ? () => void searchState.loadMore() : undefined}
            loading={searching}
            searched={searchCompleted}
            onSelect={(message, index) => void focusSearchResult(message, index)}
          />
        ) : null}
        {conversationReady && conversation?.kind === 'task' && conversation.task_id && !conversation.task_missing
          && !searchOpen && !selectedMessageIds.length && hasPermission('tasks.read') ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Открыть карточку задачи"
            onPress={() => openTask(conversation.task_id!)}
            style={({ pressed }) => [styles.taskLink, pressed && { opacity: 0.75 }]}>
            <MaterialCommunityIcons name="clipboard-check-outline" size={20} color={chatTokens.accentText} />
            <Text style={[styles.pinnedLabel, { flex: 1, fontSize: 14 }]}>Открыть карточку задачи</Text>
            <MaterialCommunityIcons name="chevron-right" size={21} color={chatTokens.accentText} />
          </Pressable>
        ) : null}
        {pinnedMessageId ? (
          <View style={styles.pinnedBar}>
            <Pressable
              style={styles.pinnedBody}
              onPress={() => void focusMessageById(pinnedMessageId)}
              accessibilityRole="button"
              accessibilityLabel="Перейти к закреплённому сообщению"
            >
              <Text style={styles.pinnedLabel}>Закреплённое сообщение</Text>
              <Text style={styles.pinnedText} numberOfLines={1}>
                {pinnedMessage?.body_text || pinnedMessage?.task_preview?.title || 'Перейти к сообщению'}
              </Text>
            </Pressable>
            <Pressable
              onPress={unpinMessage}
              style={styles.pinnedClose}
              accessibilityRole="button"
              accessibilityLabel="Открепить сообщение"
            >
              <Text style={styles.pinnedCloseText}>×</Text>
            </Pressable>
          </View>
        ) : null}

        {loading ? (
          <View style={styles.center} accessibilityLiveRegion="polite">
            <ChatThreadSkeleton />
          </View>
        ) : error && messages.length === 0 ? (
          <View style={styles.center} accessibilityLiveRegion="assertive">
            <Text style={styles.errorTitle}>Не удалось открыть диалог</Text>
            <Text style={styles.stateText}>{error}</Text>
            <Pressable
              onPress={() => void loadInitial()}
              style={({ pressed }) => [styles.retryButton, pressed && styles.pressed]}
              accessibilityRole="button"
            >
              <Text style={styles.retryText}>Повторить</Text>
            </Pressable>
          </View>
        ) : (
          <Animated.View style={[styles.listWrap, listKeyboardStyle]}>
            {/* Keep jump actions inside the actual list viewport, above the keyboard and any composer height. */}
            <View ref={listViewport} style={[styles.listWrap, { backgroundColor: wallpaper }]}>
              {appearance.wallpaper !== 'plain' ? <Image
                source={CHAT_THREAD_PATTERN_SOURCE[chatTokens.scheme]}
                style={styles.pattern}
                resizeMode="repeat"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              /> : null}
              <FlatList
                ref={listRef}
                testID="native-chat-message-list"
                data={messages}
                keyExtractor={chatMessageKey}
                inverted
                contentContainerStyle={styles.list}
                renderItem={renderMessage}
                extraData={`${unreadBoundaryId}|${canWrite}|${offlineMode}`}
                onEndReached={handleMessageListEndReached}
                onEndReachedThreshold={0.35}
                onScroll={actionMessage ? event => {
                  handleMessageListScroll(event);
                  checkMenuPosition();
                } : handleMessageListScroll}
                onScrollBeginDrag={() => dateBadge.current?.start()}
                onScrollEndDrag={() => dateBadge.current?.stop()}
                onMomentumScrollBegin={() => dateBadge.current?.start()}
                onMomentumScrollEnd={() => dateBadge.current?.stop()}
                onViewableItemsChanged={handleViewableItemsChanged.current}
                viewabilityConfig={CHAT_LIST_VIEWABILITY_CONFIG}
                onLayout={actionMessage ? () => {
                  handleMessageListLayoutChange();
                  checkMenuPosition();
                } : handleMessageListLayoutChange}
                onContentSizeChange={actionMessage ? () => {
                  handleMessageContentSizeChange();
                  checkMenuPosition();
                } : handleMessageContentSizeChange}
                scrollEventThrottle={32}
                maintainVisibleContentPosition={
                  shouldUseMaintainVisibleContentPosition(holdVisiblePosition, !showJumpToBottom)
                    ? CHAT_LIST_MAINTAIN_VISIBLE_POSITION
                    : undefined
                }
                onScrollToIndexFailed={handleMessageScrollFailure}
                initialNumToRender={16}
                maxToRenderPerBatch={8}
                windowSize={7}
                updateCellsBatchingPeriod={50}
                // Android can detach the contents of variable-height inverted rows after
                // scrollToIndex/highlight updates, leaving an empty message bubble.
                removeClippedSubviews={false}
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
                keyboardShouldPersistTaps="handled"
                ListEmptyComponent={listEmptyComponent}
                ListFooterComponent={olderMessagesLoader}
              />
              <ChatScrollDate key={conversationId} ref={dateBadge} />
              <View pointerEvents="box-none" style={styles.jumpRow}>
                <ChatJumpButton
                  returning
                  visible={returnDepth > 0}
                  count={returnDepth}
                  onPress={() => void returnToAnchor()}
                />
                {unreadMentionMessageId ? (
                  <Pressable
                    style={styles.mentionJumpButton}
                    onPress={() => void focusMessageById(unreadMentionMessageId)}
                    accessibilityRole="button"
                    accessibilityLabel="Перейти к упоминанию"
                  >
                    <Text style={styles.mentionJumpText}>@</Text>
                  </Pressable>
                ) : null}
                <ChatJumpButton
                  visible={showJumpToBottom}
                  count={newMessageCount}
                  onPress={() => void jumpToBottom()}
                />
              </View>
            </View>
          </Animated.View>
        )}

        <KeyboardStickyView>
        {searchOpen && searchState.resultIndex !== null ? (
          <ChatSearchNavigation
            index={searchState.resultIndex}
            count={searchResults.length}
            totalCount={searchState.totalCount}
            hasMore={searchState.hasMore}
            busy={searching}
            onList={() => searchState.setResultIndex(null)}
            onJump={(index) => {
              if (index === searchResults.length) void searchState.loadMore(focusSearchResult);
              else void focusSearchResult(searchResults[index], index);
            }}
          />
        ) : canCompose && !threadHydrated && !draftReadComplete ? (
          <View style={styles.readOnly}>
            <Text style={styles.readOnlyText}>Загружаем черновик…</Text>
          </View>
        ) : canCompose ? (
          <>
          {offlineMode ? (
            <Text
              accessibilityLiveRegion="polite"
              style={styles.draftError}
              testID="native-chat-offline-composer-hint"
            >
              Нет сети: черновик и очередь доставки доступны локально
            </Text>
          ) : null}
          {draftError ? <View>
            <Text accessibilityRole="alert" style={styles.draftError}>{draftError}</Text>
            {draftHydrated ? <Pressable
              accessibilityRole="button"
              accessibilityLabel="Повторить сохранение черновика"
              onPress={() => { void draftAutosave.saveNow(); }}
              style={styles.draftRetry}
            ><Text style={styles.draftError}>Повторить сохранение</Text></Pressable> : null}
          </View> : null}
          {attachmentDraftFiles.length === 0 ? mentionSuggestions : null}
          {attachmentDraftFiles.length === 0 ? <NativeChatComposerDock
            onLayout={() => requestBottomAnchor('composer-layout')}
            value={text}
            onChangeText={handleComposerText}
            onSend={unconfirmed ? sendAfterUnconfirmed : sendMessage}
            onSendOptions={canCompose && !isAi && !attachmentDraftFiles.length
              ? () => { Keyboard.dismiss(); setOptions('send'); } : undefined}
            mode={composerMode?.type}
            onOpenContext={openComposerSource}
            contextLabel={replyLabel}
            contextPreview={composerMode?.message.body_text || undefined}
            onCancelMode={cancelComposerMode}
            busy={composerBusy}
            onAttachmentPress={composerMode?.type === 'edit'
              ? undefined
              : () => {
                // Picker panels are mutually exclusive (Telegram swaps them).
                setEmojiPickerVisible(false);
                setStickerPickerVisible(false);
                setPollCreateVisible(false);
                setTaskPickerVisible(false);
                setAttachmentPickerVisible(true);
              }}
            onEmojiPress={composerMode?.type === 'edit' ? undefined : () => {
              Keyboard.dismiss();
              setAttachmentPickerVisible(false);
              setStickerPickerVisible(false);
              setPollCreateVisible(false);
              setTaskPickerVisible(false);
              setEmojiPickerVisible(true);
            }}
            onInputFocus={() => {
              // The input takes the keyboard slot — open pickers close (Telegram swap).
              setAttachmentPickerVisible(false);
              setEmojiPickerVisible(false);
              setStickerPickerVisible(false);
              setPollCreateVisible(false);
              setTaskPickerVisible(false);
            }}
            canRecord={canCompose && composerMode?.type !== 'edit'}
            onSendVoiceFile={sendPickedFile}
            onRecordingChange={handleVoiceRecordingChange}
            cancelVoiceRef={cancelVoiceRef}
          /> : null}
          </>
        ) : (
          <View style={styles.readOnly} accessibilityLiveRegion="polite">
            <Text style={styles.readOnlyText}>{!conversationReady ? 'Отправка недоступна до загрузки диалога.'
              : isAi && offlineMode ? 'Нет сети: для отправки ИИ-агенту подключитесь к сети.'
              : aiAccess.loading ? 'Проверяем доступ к ИИ-агенту…'
              : aiAccess.error ? 'Не удалось проверить доступ к ИИ-агенту. Повторим автоматически.'
              : !aiAccess.allowed ? 'Доступ к ИИ-агенту не предоставлен или отозван. История доступна, черновик не удалён.'
              : readOnlyAi ? 'Этот диалог доступен только для просмотра.'
              : groupPostingBlock || 'У вас нет права отправлять сообщения'}</Text>
          </View>
        )}
        </KeyboardStickyView>
        </View>
        {people && people.message.conversation_id === conversationId ? (
          <MessagePeopleSheet
            key={`${people.message.id}:${people.emoji || 'reads'}`}
            target={people}
            userId={user?.id}
            users={reactorUsers}
            onClose={() => setPeople(null)}
          />
        ) : null}
        <ChatThreadOverlays
          offline={offlineMode}
          onSearch={() => setSearchOpen(true)}
          canEmail={hasPermission('mail.access')}
          onReads={(message) => setPeople({ message })}
          attachmentMentions={mentionSuggestions}
          attachmentContext={canCompose && composerMode ? (
            <ChatComposerContext
              mode={composerMode.type}
              label={replyLabel}
              preview={composerMode.message.body_text || undefined}
              onOpen={openComposerSource}
              onCancel={cancelComposerMode}
              busy={composerBusy}
            />
          ) : null}
          conversationId={conversationId}
          conversation={conversation}
          title={title}
          userId={user?.id}
          aiBots={aiBots}
          actionMessage={actionMessage}
          actionAnchor={actionAnchor}
          setActionMessage={setActionMessage}
          setActionAnchor={setActionAnchor}
          pinnedMessageId={pinnedMessageId}
          viewerMediaItems={viewerMediaItems}
          isCurrentSendScope={isCurrentSendScope}
          sheets={sheets}
          composer={{ ...composerState, startReply, startEdit }}
          forward={forward}
          attachments={attachments}
          messageActions={messageActions}
          send={send}
          selection={selection}
        />
      </View>
      </ChatInteractiveBackGesture>
      {options ? <ChatOptionsSheet
        unconfirmed={unconfirmed}
        loadingAppearance={!look.ready}
        retryAppearance={look.failed ? look.retry : undefined}
        key={'options:' + conversationId + ':' + user?.id}
        mode={options}
        conversationId={conversationId}
        canSend={canWrite && !isAi}
        appearance={appearance}
        onSave={saveAppearance}
        onDeliver={deliverWithOptions}
        onClose={() => setOptions(null)}
      /> : null}
      <NativeToastHost />
      <ChatConfirmHost key={`${conversationId}:${user?.id}`} />
    </SafeAreaView>
    </ChatAppearanceContext.Provider>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: chatTokens.threadBg },
  taskLink: { backgroundColor: chatTokens.panelBg, paddingHorizontal: 16, minHeight: 44, gap: 10, flexDirection: 'row', alignItems: 'center' },
  container: { flex: 1, backgroundColor: chatTokens.threadBg, overflow: 'visible' },
  listWrap: { flex: 1 },
  pattern: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    opacity: chatTokens.scheme === 'dark' ? 0.07 : 0.13,
  },
  list: { flexGrow: 1, justifyContent: 'flex-start', paddingHorizontal: 12, paddingVertical: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  errorTitle: { color: chatTokens.textPrimary, fontSize: 18, fontWeight: '700', textAlign: 'center' },
  draftError: { color: chatTokens.textPrimary, fontSize: 13, lineHeight: 18, paddingHorizontal: 14, paddingVertical: 8 },
  jumpRow: {
    position: 'absolute', right: 12, left: 12, bottom: 10,
    flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 8,
  },
  mentionJumpButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: chatTokens.panelBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: chatTokens.borderSoft,
    elevation: 8,
    shadowColor: '#000',
    shadowOpacity: 0.22,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
  },
  mentionJumpText: { color: chatTokens.accentText, fontSize: 20, fontWeight: '700' },
  draftRetry: { minHeight: 44, justifyContent: 'center' },
  stateText: { color: chatTokens.textSecondary, fontSize: 14, lineHeight: 20, textAlign: 'center' },
  retryButton: {
    minWidth: 120,
    minHeight: 44,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 18,
    backgroundColor: chatTokens.composerActionBg,
  },
  retryText: { color: chatTokens.composerActionText, fontSize: 15, fontWeight: '700' },
  pressed: { transform: [{ scale: 0.96 }], opacity: 0.9 },
  empty: { color: chatTokens.textSecondary, textAlign: 'center', marginVertical: 48 },
  invertedListEmpty: { transform: [{ scaleY: -1 }] },
  olderLoader: { marginVertical: 16 },
  dateSeparator: { alignItems: 'center', marginVertical: 10 },
  dateSeparatorText: {
    overflow: 'hidden',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 12,
    color: '#ffffff',
    backgroundColor: chatTokens.datePillBg,
    fontSize: 12,
    fontWeight: '700',
  },
  unreadSeparator: {
    marginHorizontal: -12,
    marginVertical: 8,
    paddingVertical: 5,
    backgroundColor: chatTokens.panelBg,
  },
  unreadText: {
    color: chatTokens.accentText,
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  pinnedBar: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 14,
    backgroundColor: chatTokens.threadTopbarBg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: chatTokens.borderSoft,
  },
  pinnedBody: {
    flex: 1,
    minWidth: 0,
    paddingLeft: 10,
    borderLeftWidth: 3,
    borderLeftColor: chatTokens.composerActionBg,
  },
  pinnedLabel: { color: chatTokens.accentText, fontSize: 12, fontWeight: '700' },
  pinnedText: { marginTop: 2, color: chatTokens.textPrimary, fontSize: 13 },
  pinnedClose: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  pinnedCloseText: { color: chatTokens.textSecondary, fontSize: 25 },
  readOnly: {
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    backgroundColor: chatTokens.composerDockBg,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: chatTokens.borderSoft,
  },
  readOnlyText: { color: chatTokens.textSecondary, fontSize: 14 },
});
