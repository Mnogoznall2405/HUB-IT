import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import React from 'react';
import { Platform, Pressable, StyleSheet, Text, View, type GestureResponderEvent } from 'react-native';
import { readChatFrame } from '../../chat/chatPhotoOrigin';
import { useWindowLayout } from '../layout/useWindowLayout';
import type { ChatConversationSummary } from '../../api/types';
import { conversationKindLabel, isConversationEffectivelyMuted, shouldShowConversationKindChip } from '../../chat/chatFolders';
import { stripChatMarkdownPreview } from '../../chat/chatMarkdown';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { formatShortTime } from '../../utils/formatTime';
import { PresenceAvatar } from './PresenceAvatar';

function conversationKindIcon(kind?: string | null) {
  switch (String(kind || '').trim()) {
    case 'group':
      return 'account-group-outline';
    case 'task':
      return 'clipboard-check-outline';
    case 'notes':
      return 'note-text-outline';
    case 'ai':
      return 'robot-outline';
    case 'support':
      return 'face-agent';
    default:
      return null;
  }
}

export const ChatConversationRow = React.memo(function ChatConversationRow({
  item,
  active,
  onPress,
  onLongPress,
  onPreview,
  typingText,
  draftText,
}: {
  item: ChatConversationSummary;
  active?: boolean;
  onPress: (event: GestureResponderEvent, avatarY?: number) => void;
  onLongPress?: () => void;
  onPreview?: () => void;
  /** F-TYPING-INBOX: replaces the preview while someone is typing. */
  typingText?: string;
  /** F-DRAFT-INBOX: "Черновик: …" preview when a local draft exists. */
  draftText?: string;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const { width, fontScale } = useWindowLayout();
  const stacked = width / fontScale < 300;
  const avatar = React.useRef<View>(null);
  const open = (event: GestureResponderEvent) => {
    const rect = Platform.OS === 'ios' && event?.nativeEvent?.pageY ? readChatFrame(avatar.current) : null;
    onPress(event, rect?.height ? rect.y + rect.height / 2 : undefined);
  };
  const muted = isConversationEffectivelyMuted(item);
  const title = item.title || item.direct_peer?.full_name || item.direct_peer?.username || `Диалог ${item.id}`;
  const basePreview = stripChatMarkdownPreview(item.last_message_preview) || item.last_message_preview || 'Нет сообщений';
  const preview = typingText || (draftText ? `Черновик: ${draftText}` : basePreview);
  const unread = Number(item.unread_count || 0);
  const mentions = unread > 0 ? Math.max(0, Number(item.unread_mention_count || 0)) : 0;
  const time = formatShortTime(item.last_message_at);
  const kind = String(item.kind || '').trim();
  const kindLabel = shouldShowConversationKindChip(kind) ? conversationKindLabel(kind) : '';
  const kindIcon = conversationKindIcon(kind);
  const pinned = Boolean(item.is_pinned);
  const activeText = active ? '#fff' : chatTokens.textPrimary;
  const activeSecondary = active ? 'rgba(255,255,255,0.78)' : chatTokens.textSecondary;
  const accent = active ? '#fff' : chatTokens.accentText;
  const badgeBg = muted
    ? (active ? 'rgba(255,255,255,0.18)' : chatTokens.sidebarSearchBg)
    : chatTokens.composerActionBg;
  const badgeColor = muted ? activeSecondary : '#fff';
  const badges = (
    <>
      {mentions > 0 ? (
        <View style={[styles.mentionBadge, active && styles.mentionBadgeActive]} testID="chat-row-mention">
          <Text style={[styles.mentionText, { color: accent }]}>@{mentions > 99 ? ' 99+' : ` ${mentions}`}</Text>
        </View>
      ) : null}
      {unread > 0 ? (
        <View style={[styles.badge, { backgroundColor: badgeBg }]}>
          <Text style={[styles.badgeText, { color: badgeColor }]}>{unread > 99 ? '99+' : unread}</Text>
        </View>
      ) : null}
    </>
  );

  return (
    <View style={[styles.row, active && { backgroundColor: chatTokens.sidebarRowActive }]}>
      <Pressable
        onPress={open}
        onLongPress={onLongPress}
        delayLongPress={400}
        style={({ pressed }) => [styles.open, pressed && !active && { backgroundColor: chatTokens.sidebarRowSoftActive }]}
        accessibilityRole="button"
        accessibilityHint={onLongPress ? 'Удерживайте, чтобы открыть действия диалога' : undefined}
        accessibilityActions={[
          ...(onLongPress ? [{ name: 'longpress', label: 'Действия диалога' }] : []),
          ...(onPreview ? [{ name: 'preview', label: 'Предпросмотр без прочтения' }] : []),
        ]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === 'longpress') onLongPress?.();
          if (event.nativeEvent.actionName === 'preview') onPreview?.();
        }}
        accessibilityLabel={`${title}${kindLabel ? `. ${kindLabel}` : ''}. ${preview}${unread ? `. Непрочитанных: ${unread}` : ''}${mentions ? `. Упоминаний: ${mentions}` : ''}${pinned ? '. Закреплено' : ''}${muted ? '. Звук отключён' : ''}${time ? `. ${time}` : ''}`}
        accessibilityState={{ selected: Boolean(active) }}
      >
        {onPreview ? (
          <Pressable ref={avatar} onPress={open} onLongPress={onPreview} delayLongPress={380}
            accessibilityRole="button" accessibilityLabel={`Предпросмотр ${title}`}
            accessibilityHint="Удерживайте для просмотра без отметки прочтения">
            <PresenceAvatar label={title} avatarUrl={item.avatar_url} size={stacked ? 44 : 52} />
          </Pressable>
        ) : (
          <View>
            <PresenceAvatar label={title} avatarUrl={item.avatar_url} size={stacked ? 44 : 52} />
            {active ? <MaterialCommunityIcons name="check-circle" size={23} color={chatTokens.accentText}
              style={[styles.selection, { backgroundColor: chatTokens.panelBg }]} /> : null}
          </View>
        )}
        <View style={styles.body}>
          <View style={styles.top}>
            {kindIcon ? (
              <MaterialCommunityIcons
                testID={`chat-row-kind-${kind}`}
                name={kindIcon}
                size={16}
                color={activeSecondary}
              />
            ) : null}
            <Text
              style={[styles.title, { color: activeText }]}
              numberOfLines={stacked ? 2 : 1}
            >
              {title}
            </Text>
            {muted ? <MaterialCommunityIcons name="bell-off-outline" size={15} color={activeSecondary} /> : null}
            {time ? (
              <Text style={[styles.time, { color: unread && !muted ? accent : activeSecondary }]}>{time}</Text>
            ) : null}
          </View>
          <View style={styles.bottom}>
            <Text
              style={[
                styles.preview,
                { color: active ? activeSecondary : chatTokens.textSecondary },
                !active && typingText ? { color: chatTokens.accentText } : undefined,
                !active && !typingText && draftText ? { color: chatTokens.dangerText } : undefined,
              ]}
              numberOfLines={stacked ? 2 : 1}
            >
              {preview}
            </Text>
            {pinned && unread === 0 ? (
              <MaterialCommunityIcons testID="chat-row-pin" name="pin" size={15} color={activeSecondary} />
            ) : null}
            {badges}
          </View>
        </View>
      </Pressable>
      <View pointerEvents="none" style={styles.divider} />
    </View>
  );
});

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  selection: { position: 'absolute', right: -2, bottom: -1, borderRadius: 12 },
  row: {
    position: 'relative',
    minHeight: 70,
    flexDirection: 'row',
    alignItems: 'center',
  },
  open: {
    flex: 1,
    minWidth: 0,
    minHeight: 70,
    paddingLeft: 12,
    paddingRight: 12,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  body: { flex: 1, minWidth: 0 },
  divider: {
    position: 'absolute',
    left: 76,
    right: 0,
    bottom: 0,
    height: StyleSheet.hairlineWidth,
    backgroundColor: chatTokens.sidebarDivider,
  },
  top: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { flex: 1, minWidth: 0, fontSize: 16, lineHeight: 21, fontWeight: '600' },
  time: { fontSize: 12, lineHeight: 17, fontVariant: ['tabular-nums'], flexShrink: 0 },
  bottom: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 3 },
  preview: { flex: 1, minWidth: 0, fontSize: 15, lineHeight: 20 },
  badge: {
    minWidth: 22,
    minHeight: 22,
    paddingVertical: 2,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  badgeText: { color: '#fff', fontSize: 12, lineHeight: 16, fontWeight: '700', fontVariant: ['tabular-nums'] },
  mentionBadge: {
    minWidth: 22,
    minHeight: 22,
    borderRadius: 11,
    backgroundColor: chatTokens.sidebarSearchBg,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 5,
  },
  mentionBadgeActive: { backgroundColor: 'rgba(255,255,255,0.18)' },
  mentionText: { fontSize: 12, lineHeight: 16, fontWeight: '800', fontVariant: ['tabular-nums'] },
});
