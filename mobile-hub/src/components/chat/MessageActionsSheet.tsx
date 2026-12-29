import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Animated, Easing, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { initialWindowMetrics, SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import type { ChatMessage } from '../../api/types';
import health from '../../../modules/hubit-device-health';
import { useChatAppearance } from '../../chat/chatAppearance';
import { shouldTreatAsDoubleTap } from '../../chat/chatVoice';
import { readChatFrame } from '../../chat/chatPhotoOrigin';
import {
  isUsableChatMenuAnchor,
  placeMessageActionMenu,
  resolveMenuAnchor,
  type ChatMenuAnchor,
} from '../../chat/chatMessageMenuLayout';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { ChatMessageExcerpt } from './ChatMessageExcerpt';
import { useUiOpenTiming } from '../../diagnostics/uiOpenTiming';

export const MESSAGE_MENU_REACTIONS = ['❤️', '👍', '🗿', '🔥', '👎', '🥰', '👏', '😁'] as const;
export const MESSAGE_MENU_REACTIONS_EXPANDED = ['🤔', '😂', '😮', '😢', '🎉', '💯', '👀', '⚡'] as const;

const ALL_MESSAGE_MENU_REACTIONS = [
  ...MESSAGE_MENU_REACTIONS,
  ...MESSAGE_MENU_REACTIONS_EXPANDED,
] as const;
const COLLAPSED_REACTION_COUNT = 5;

type Props = {
  message: ChatMessage | null;
  isOwn: boolean;
  onClose: () => void;
  onReply: (message: ChatMessage, quoteText?: string) => void;
  onEdit: (message: ChatMessage) => void;
  onDelete: (message: ChatMessage) => void;
  onForward: (message: ChatMessage) => void;
  onReaction: (message: ChatMessage, emoji: string) => void;
  onCopyText?: (message: ChatMessage) => void;
  onCopyLink?: (message: ChatMessage) => void;
  onPin?: (message: ChatMessage) => void;
  onReads?: (message: ChatMessage) => void;
  onOpenTask?: (message: ChatMessage) => void;
  onReport?: (message: ChatMessage) => void;
  onSelect?: (message: ChatMessage) => void;
  onRetry?: (message: ChatMessage) => void;
  onDiscardPending?: (message: ChatMessage) => void;
  pinnedMessageId?: string | null;
  anchor?: ChatMenuAnchor | null;
};

export function MessageActionsSheet(props: Props) {
  useUiOpenTiming('message-actions', Boolean(props.message));
  return props.message ? <OpenMessageActions key={props.message.id} {...props} message={props.message} /> : null;
}

function OpenMessageActions({
  message,
  isOwn,
  onClose,
  onReply,
  onEdit,
  onDelete,
  onForward,
  onReaction,
  onCopyText,
  onCopyLink,
  onPin,
  onReads,
  onOpenTask,
  onReport,
  onSelect,
  onRetry,
  onDiscardPending,
  pinnedMessageId,
  anchor: measuredAnchor = null,
}: Props & { message: ChatMessage }) {
  const anchor = resolveMenuAnchor(measuredAnchor);
  // Only consecutive taps belong together. Dismissal, Back and choosing
  // an action all end the gesture, even inside the double-tap window.
  useLayoutEffect(() => measuredAnchor?.endTap, [measuredAnchor?.endTap]);
  const { styles, chatTokens } = useChatStyles(createStyles);
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const insets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const reduceMotion = useReducedMotion() || Boolean(health?.lowRamDevice);
  const { quickReaction } = useChatAppearance();
  const [quoting, setQuoting] = useState(false);
  const opacity = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current;
  const keyboard = useKeyboardState();
  const root = useRef<View>(null);
  const [viewport, setViewport] = useState({ x: 0, y: 0, width: windowWidth, height: windowHeight });
  useEffect(() => {
    if (reduceMotion) { opacity.setValue(1); return; }
    opacity.setValue(0);
    const animation = Animated.timing(opacity, { toValue: 1, duration: 170, easing: Easing.out(Easing.cubic), isInteraction: false, useNativeDriver: true });
    animation.start();
    return () => animation.stop();
  }, [opacity, reduceMotion]);
  const [more, setMore] = useState(false);
  const scroll = useRef<ScrollView>(null);
  const [reactionsExpanded, setReactionsExpanded] = useState(false);
  const visibleReactions = reactionsExpanded
    ? ALL_MESSAGE_MENU_REACTIONS
    : MESSAGE_MENU_REACTIONS.slice(0, COLLAPSED_REACTION_COUNT);

  const isAvailable = Boolean(message && !message.is_deleted && !message.local_status);
  const canEdit = Boolean(
    isAvailable
    && isOwn
    && (message?.kind || 'text') === 'text'
    && message?.body_text,
  );
  const canDelete = Boolean(isAvailable && isOwn && message?.kind !== 'system');
  const canReply = Boolean(isAvailable && message?.kind !== 'system');
  const padding = 12;
  // Both refs report window coordinates. Embedded task chats and safe areas
  // shift the overlay, and resized windows may already exclude the keyboard.
  const keyboardTop = windowHeight - (keyboard.isVisible ? keyboard.height : 0);
  const height = Math.max(1, Math.min(viewport.height, keyboardTop - viewport.y,
    windowHeight - (insets?.bottom || 0) - viewport.y));
  const width = Math.max(1, Math.min(298, viewport.width - 2 * padding));
  const gap = 8;
  const bubble = isUsableChatMenuAnchor(anchor)
    ? { x: anchor.x - viewport.x, y: anchor.y - viewport.y, width: anchor.width, height: anchor.height }
    : null;
  const visible = bubble && bubble.y < height && bubble.y + bubble.height > 0 ? bubble : null;
  const spotlight = visible && !anchor?.pointOnly && visible.x < viewport.width
    && visible.x + visible.width > 0 ? visible : null;
  let target = visible;
  if (visible && visible.height > height * 0.5) {
    const line = anchor?.tapY != null && Number.isFinite(anchor.tapY)
      ? anchor.tapY - viewport.y : height / 2;
    target = { ...visible, y: Math.min(height, Math.max(0, line)) - 8, height: 16 };
  }
  // Even a small landscape viewport must keep the original touch outside
  // any action hit area. Scroll the commands instead of forcing a minimum.
  const available = Math.max(1, height - 2 * padding);
  const maxHeight = target
    ? Math.min(available, Math.max(1, Math.max(target.y, height - target.y - target.height) - gap - padding))
    : available;
  const position = placeMessageActionMenu({
    anchor: target, viewport: { width: viewport.width, height }, menu: { width, height: maxHeight },
    align: isOwn ? 'end' : 'start', padding, gap,
  });
  // Pin the nearest edge, so opening more reactions never moves the menu
  // across the message or requires a second content measurement.
  const edge = position.placement === 'above'
    ? { bottom: viewport.height - position.top - maxHeight }
    : { top: position.top };
  const hasMore = isAvailable && Boolean(onCopyLink || onPin || (isOwn ? onReads : onReport));
  const toggleMore = () => {
    setMore((value) => !value);
    scroll.current?.scrollTo({ y: 0, animated: false });
  };

  const close = onClose;
  const source = canReply && (message.kind || 'text') === 'text' ? message.body_text : null;
  const tapX = anchor?.tapX ?? 0;
  const pivot = Number.isFinite(tapX) && tapX
    ? Math.max(0, Math.min(width, tapX - viewport.x - position.left)) : width / 2;
  const opening = reduceMotion ? undefined : {
    transformOrigin: [pivot, position.placement === 'above' ? '100%' : '0%', 0],
    transform: [
      { translateY: opacity.interpolate({ inputRange: [0, 1], outputRange: [position.placement === 'above' ? 8 : -8, 0] }) },
      { scale: opacity.interpolate({ inputRange: [0, 1], outputRange: [0.86, 1] }) },
    ],
  };

  const run = (action: (target: ChatMessage) => void) => {
    action(message);
    close();
  };

  return (
    <View
      ref={root}
      testID="chat-message-actions-viewport"
      style={styles.overlay}
      accessibilityViewIsModal
      onAccessibilityEscape={close}
      onLayout={({ nativeEvent: { layout } }) => {
        const rect = readChatFrame(root.current);
        setViewport({ x: rect?.x ?? 0, y: rect?.y ?? 0, width: layout.width, height: layout.height });
      }}
    >
      {/* Keep the original bubble visible. Non-overlapping panes avoid double
          alpha at Android border corners and never re-mount media players. */}
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { opacity, overflow: 'hidden' }]}
      >
        {spotlight ? <>
          <View style={[styles.dim, { height: Math.max(0, spotlight.y) }]} />
          <View style={{ flexDirection: 'row' }}>
            <View style={[styles.dim, { width: Math.max(0, spotlight.x) }]} />
            <View testID="chat-message-spotlight" style={{
              width: Math.min(viewport.width, spotlight.x + spotlight.width) - Math.max(0, spotlight.x),
              height: Math.min(height, spotlight.y + spotlight.height) - Math.max(0, spotlight.y),
            }} />
            <View style={[styles.dim, { flex: 1 }]} />
          </View>
        </> : null}
        <View style={[styles.dim, { flex: 1 }]} />
      </Animated.View>
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={(event) => {
          // The first tap has already opened the menu. Only a second tap
          // inside the original bubble and near that point is a reaction.
          const tap = event?.nativeEvent;
          if (isAvailable && !more && !reactionsExpanded && tap && visible && anchor
            && anchor.tapX != null && anchor.tapY != null && anchor.tappedAt
            && shouldTreatAsDoubleTap(anchor.tappedAt, Date.now())
            && tap.pageX >= anchor.x && tap.pageX <= anchor.x + anchor.width
            && tap.pageY >= anchor.y && tap.pageY <= anchor.y + anchor.height
            && Math.hypot(tap.pageX - anchor.tapX, tap.pageY - anchor.tapY) <= 24) {
            run(target => onReaction(target, quickReaction));
            return;
          }
          close();
        }}
        accessibilityRole="button"
        accessibilityLabel="Закрыть действия с сообщением"
      />
      <Animated.View
        testID="chat-message-actions-card"
        style={[styles.stack, edge, opening, { left: position.left, width, maxHeight, opacity }]}
      >
        <ScrollView
          ref={scroll}
          keyboardShouldPersistTaps="always"
          contentContainerStyle={styles.content}
        >
          {isAvailable ? (
            <View
              style={styles.reactionRow}
              accessibilityRole="toolbar"
              accessibilityLabel="Реакции на сообщение"
            >
              {visibleReactions.map((emoji) => {
                const selected = Boolean(message?.reactions?.some(
                  (reaction) => reaction.emoji === emoji && reaction.reacted_by_me,
                ));
                return (
                  <Pressable
                    key={emoji}
                    onPress={() => run((target) => onReaction(target, emoji))}
                    style={({ pressed }) => [
                      styles.reactionButton,
                      selected && styles.reactionButtonSelected,
                      pressed && styles.pressed,
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel={`${selected ? 'Убрать' : 'Добавить'} реакцию ${emoji}`}
                    accessibilityState={{ selected }}
                  >
                    <Text style={styles.reactionEmoji}>{emoji}</Text>
                  </Pressable>
                );
              })}
              <Pressable
                onPress={() => setReactionsExpanded((current) => !current)}
                style={({ pressed }) => [
                  styles.reactionExpandButton,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="button"
                accessibilityLabel={reactionsExpanded ? 'Свернуть реакции' : 'Ещё реакции'}
                accessibilityState={{ expanded: reactionsExpanded }}
              >
                <MaterialCommunityIcons
                  name={reactionsExpanded ? 'chevron-up' : 'chevron-down'}
                  size={22}
                  color={chatTokens.textPrimary}
                />
              </Pressable>
            </View>
          ) : null}
          {!spotlight ? (
            <View style={[styles.excerpt, isOwn && styles.excerptOwn]}>
              <ChatMessageExcerpt message={message} own={isOwn} />
            </View>
          ) : null}
          <View style={styles.card}>
            {more && hasMore ? (
              <>
                {onCopyLink ? <ActionButton label="Копировать ссылку" icon="link-variant" onPress={() => run(onCopyLink)} /> : null}
                {onPin ? (
                  <ActionButton
                    label={pinnedMessageId === message.id ? 'Открепить' : 'Закрепить'}
                    icon={pinnedMessageId === message.id ? 'pin-off-outline' : 'pin-outline'}
                    onPress={() => run(onPin)}
                  />
                ) : null}
                {isOwn && onReads ? <ActionButton label="Кто прочитал" icon="check-all" onPress={() => run(onReads)} /> : null}
                {!isOwn && onReport ? <ActionButton label="Подготовить жалобу" icon="flag-outline" onPress={() => run(onReport)} /> : null}
                <View style={styles.divider} />
                <ActionButton label="Назад" icon="chevron-left" onPress={toggleMore} />
              </>
            ) : (
              <>
                {message.local_status && message.local_status !== 'sending' && onRetry ? (
                  <ActionButton label="Повторить" icon="refresh" onPress={() => run(onRetry)} />
                ) : null}
                {message.local_status && message.local_status !== 'sending' && onDiscardPending ? (
                  <ActionButton
                    label={onRetry ? 'Удалить' : 'Убрать из очереди'}
                    icon="delete-outline"
                    danger
                    onPress={() => run(onDiscardPending)}
                  />
                ) : null}
                {canReply ? (
                  <ActionButton label="Ответить" icon="reply-outline" onPress={() => run(onReply)} />
                ) : null}
                {source?.trim() ? (
                  <ActionButton label="Цитировать фрагмент" icon="format-quote-close" onPress={() => setQuoting(true)} />
                ) : null}
                {canEdit ? (
                  <ActionButton label="Изменить" icon="pencil-outline" onPress={() => run(onEdit)} />
                ) : null}
                {isAvailable && message.body_text && onCopyText ? (
                  <ActionButton label="Копировать" icon="content-copy" onPress={() => run(onCopyText)} />
                ) : null}
                {isAvailable ? (
                  <ActionButton label="Переслать" icon="share-outline" onPress={() => run(onForward)} />
                ) : null}
                {isAvailable && onSelect ? (
                  <ActionButton label="Выбрать" icon="check-circle-outline" onPress={() => run(onSelect)} />
                ) : null}
                {isAvailable && message?.kind === 'task_share' && message.task_preview?.id && onOpenTask ? (
                  <ActionButton label="Открыть задачу" icon="clipboard-check-outline" onPress={() => run(onOpenTask)} />
                ) : null}
                {hasMore ? <ActionButton label="Ещё" icon="dots-horizontal" onPress={toggleMore} /> : null}
                {canDelete ? <View style={styles.divider} /> : null}
                {canDelete ? (
                  <ActionButton
                    label="Удалить"
                    icon="delete-outline"
                    danger
                    onPress={() => run(onDelete)}
                  />
                ) : null}
                {!isAvailable && !message.local_status ? (
                  <Text style={styles.unavailable}>Для этого сообщения действия недоступны</Text>
                ) : null}
                {!isAvailable ? <ActionButton label="Отмена" onPress={close} /> : null}
              </>
            )}
          </View>
        </ScrollView>
      </Animated.View>
      {quoting && source ? (
        <QuotePicker
          text={source}
          cancel={() => setQuoting(false)}
          accept={quote => run(target => onReply(target, quote))}
        />
      ) : null}
    </View>
  );
}

function QuotePicker({ text, cancel, accept }: { text: string; cancel: () => void; accept: (quote: string) => void }) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  const { fontSize } = useChatAppearance();
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const selected = text.slice(selection.start, selection.end);
  const length = Array.from(selected).length;
  const valid = Boolean(selected.trim()) && length <= 500;
  return (
    <Modal transparent animationType="none" onRequestClose={cancel}>
      <View style={styles.quoteOverlay}>
        <Pressable style={StyleSheet.absoluteFill} onPress={cancel} accessibilityLabel="Закрыть выбор цитаты" />
        <View style={styles.quotePanel}>
          <Text style={[styles.actionText, { fontWeight: '700' }]}>Выберите фрагмент</Text>
          <Text accessibilityLiveRegion="polite" style={[styles.quoteHint, length > 500 && styles.danger]}>
            {length > 500 ? 'Выберите не более 500 символов' : valid
              ? `Выбрано ${length} из 500` : 'Удерживайте слово и перемещайте границы выделения'}
          </Text>
          {/* Android disables text selection on disabled inputs. Keep the
              source controlled and always slice the original message. */}
          <TextInput
            accessibilityLabel="Текст для цитирования"
            value={text}
            multiline
            autoCorrect={false}
            showSoftInputOnFocus={false}
            selectionColor={chatTokens.accentText}
            style={[styles.quoteText, { fontSize, lineHeight: Math.round(fontSize * 1.375) }]}
            onSelectionChange={event => setSelection(event.nativeEvent.selection)}
          />
          <View style={styles.quoteButtons}>
            <Pressable accessibilityRole="button" accessibilityLabel="Отмена" onPress={cancel} style={styles.quoteButton}>
              <Text style={styles.actionText}>Отмена</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button" accessibilityLabel="Ответить с цитатой"
              disabled={!valid} accessibilityState={{ disabled: !valid }}
              onPress={() => { if (valid) accept(selected); }}
              style={[styles.quoteButton, !valid && { opacity: 0.5 }]}
            >
              <Text style={[styles.actionText, { color: chatTokens.accentText }]}>Ответить с цитатой</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function ActionButton({
  label,
  icon,
  danger = false,
  onPress,
}: {
  label: string;
  icon?: React.ComponentProps<typeof MaterialCommunityIcons>['name'];
  danger?: boolean;
  onPress: () => void;
}) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.actionButton, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      {icon ? (
        <MaterialCommunityIcons
          name={icon}
          size={22}
          color={danger ? chatTokens.dangerText : chatTokens.textSecondary}
        />
      ) : null}
      <Text style={[styles.actionText, danger && styles.danger]}>{label}</Text>
    </Pressable>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  dim: { backgroundColor: 'rgba(5, 9, 17, 0.58)' },
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 40,
    elevation: 40,
  },
  stack: { position: 'absolute' },
  quoteOverlay: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16, backgroundColor: chatTokens.overlayBg },
  quotePanel: { width: '100%', maxWidth: 520, maxHeight: '94%', borderRadius: 20, backgroundColor: chatTokens.panelBg, padding: 16, gap: 10 },
  quoteHint: { fontSize: 14, color: chatTokens.textSecondary },
  quoteText: { flexShrink: 1, minHeight: 52, maxHeight: 360, borderRadius: 12, padding: 12, textAlignVertical: 'top',
    color: chatTokens.textPrimary, backgroundColor: chatTokens.sidebarSearchBg },
  quoteButtons: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  quoteButton: { flexShrink: 1, minHeight: 44, justifyContent: 'center' },
  content: { gap: 6 },
  excerpt: { alignSelf: 'flex-start', maxWidth: '92%', borderRadius: 16, backgroundColor: chatTokens.bubbleOtherBg },
  excerptOwn: { alignSelf: 'flex-end', backgroundColor: chatTokens.bubbleOwnBg },
  card: {
    width: '100%',
    borderRadius: 18,
    paddingVertical: 5,
    backgroundColor: chatTokens.panelBg,
    elevation: 6,
  },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: chatTokens.borderSoft, marginVertical: 4 },
  reactionRow: {
    maxWidth: '100%',
    width: 298,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-evenly',
    padding: 5,
    borderRadius: 28,
    backgroundColor: chatTokens.panelBg,
    elevation: 5,
  },
  reactionButton: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
  reactionButtonSelected: {
    borderWidth: 2,
    borderColor: chatTokens.composerActionBg,
    backgroundColor: chatTokens.sidebarRowSoftActive,
  },
  reactionEmoji: { fontSize: 24 },
  reactionExpandButton: {
    minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center',
    borderRadius: 22, backgroundColor: chatTokens.sidebarSearchBg,
  },
  actionButton: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 16,
    paddingVertical: 6,
    borderRadius: 12,
  },
  actionText: { flexShrink: 1, color: chatTokens.textPrimary, fontSize: 16, fontWeight: '500' },
  danger: { color: chatTokens.dangerText },
  unavailable: {
    paddingHorizontal: 12,
    paddingVertical: 14,
    color: chatTokens.textSecondary,
    fontSize: 14,
  },
  pressed: { transform: [{ scale: 0.96 }], opacity: 0.86 },
});
