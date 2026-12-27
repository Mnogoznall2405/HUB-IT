import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { initialWindowMetrics, SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import type { ChatMessage } from '../../api/types';
import {
  isUsableChatMenuAnchor,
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
  onReply: (message: ChatMessage) => void;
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
  renderBubble?: (message: ChatMessage) => ReactNode;
};

export function MessageActionsSheet({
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
  anchor = null,
  renderBubble,
}: Props) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  useUiOpenTiming('message-actions', Boolean(message));
  const { height: windowHeight } = useWindowDimensions();
  const insets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const reduceMotion = useReducedMotion();
  const opacity = useRef(new Animated.Value(1)).current;
  const keyboard = useKeyboardState();
  const [viewportHeight, setViewportHeight] = useState(windowHeight);
  useEffect(() => {
    if (!message || reduceMotion) { opacity.setValue(1); return; }
    opacity.setValue(0);
    const animation = Animated.timing(opacity, { toValue: 1, duration: 160, useNativeDriver: true });
    animation.start();
    return () => animation.stop();
  }, [message?.id, opacity, reduceMotion]);
  const [more, setMore] = useState(false);
  const scroll = useRef<ScrollView>(null);
  const [reactionsExpanded, setReactionsExpanded] = useState(false);
  const visibleReactions = reactionsExpanded
    ? ALL_MESSAGE_MENU_REACTIONS
    : MESSAGE_MENU_REACTIONS.slice(0, COLLAPSED_REACTION_COUNT);

  useEffect(() => {
    setReactionsExpanded(false);
    setMore(false);
  }, [message?.id]);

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
  const keyboardInset = keyboard.isVisible ? keyboard.height : 0;
  const bottom = Math.max(padding, insets?.bottom || 0, keyboardInset || 0);
  const availableHeight = Math.max(48, viewportHeight - padding - bottom);
  const hasMore = isAvailable && Boolean(onCopyLink || onPin || (isOwn ? onReads : onReport));
  const toggleMore = () => {
    setMore((value) => !value);
    scroll.current?.scrollTo({ y: 0, animated: false });
  };

  const close = () => {
    setReactionsExpanded(false);
    setMore(false);
    onClose();
  };

  const run = (action: (target: ChatMessage) => void) => {
    if (!message) return;
    action(message);
    close();
  };

  if (!message) return null;

  return (
    <View
      testID="chat-message-actions-viewport"
      style={styles.overlay}
      accessibilityViewIsModal
      onAccessibilityEscape={close}
      onLayout={({ nativeEvent }) => setViewportHeight(nativeEvent.layout.height)}
    >
      <Animated.View
        testID="chat-message-actions-card"
        style={[styles.stack, { top: padding, maxHeight: availableHeight, opacity }]}
      >
        <ScrollView
          ref={scroll}
          keyboardShouldPersistTaps="always"
          contentContainerStyle={[styles.content, { alignItems: isOwn ? 'flex-end' : 'flex-start' }]}
        >
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={close}
            accessibilityRole="button"
            accessibilityLabel="Закрыть действия с сообщением"
          />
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
          <View
            testID="chat-message-actions-lifted-bubble"
            style={styles.preview}
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            {renderBubble && anchor && isUsableChatMenuAnchor(anchor) && anchor.height <= availableHeight * 0.4 ? (
              renderBubble(message)
            ) : (
              <View style={[styles.excerpt, isOwn && styles.excerptOwn]}>
                <ChatMessageExcerpt message={message} own={isOwn} />
              </View>
            )}
          </View>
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
    </View>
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
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 40,
    elevation: 40,
    backgroundColor: 'rgba(0,0,0,0.42)',
  },
  stack: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  content: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: 16, gap: 6 },
  preview: { width: '100%' },
  excerpt: { alignSelf: 'flex-start', maxWidth: '92%', borderRadius: 16, backgroundColor: chatTokens.bubbleOtherBg },
  excerptOwn: { alignSelf: 'flex-end', backgroundColor: chatTokens.bubbleOwnBg },
  card: {
    width: 248,
    maxWidth: '100%',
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
