import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import React from 'react';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import type { ChatConversationSummary } from '../../api/types';
import { conversationKindLabel, isConversationEffectivelyMuted, shouldShowConversationKindChip } from '../../chat/chatFolders';
import { stripChatMarkdownPreview } from '../../chat/chatMarkdown';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { formatShortTime } from '../../utils/formatTime';
import { PresenceAvatar } from './PresenceAvatar';

export const ChatConversationRow = React.memo(function ChatConversationRow({
  item,
  active,
  onPress,
  onLongPress,
  typingText,
  draftText,
}: {
  item: ChatConversationSummary;
  active?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  /** F-TYPING-INBOX: replaces the preview while someone is typing. */
  typingText?: string;
  /** F-DRAFT-INBOX: "Черновик: …" preview when a local draft exists. */
  draftText?: string;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const { width, fontScale } = useWindowDimensions();
  const stacked = width / fontScale < 300;
  const muted = isConversationEffectivelyMuted(item);
  const title = item.title || item.direct_peer?.full_name || item.direct_peer?.username || `Диалог ${item.id}`;
  const basePreview = stripChatMarkdownPreview(item.last_message_preview) || item.last_message_preview || 'Нет сообщений';
  const preview = typingText || (draftText ? `Черновик: ${draftText}` : basePreview);
  const unread = Number(item.unread_count || 0);
  const mentions = unread > 0 ? Math.max(0, Number(item.unread_mention_count || 0)) : 0;
  const time = formatShortTime(item.last_message_at);
  const kindLabel = shouldShowConversationKindChip(item.kind) ? conversationKindLabel(item.kind) : '';
  const pinned = Boolean(item.is_pinned);
  const hasMetadata = Boolean(kindLabel || (stacked && (time || mentions || unread || pinned || muted)));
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
        onPress={onPress}
        onLongPress={onLongPress}
        delayLongPress={400}
        style={({ pressed }) => [styles.open, pressed && !active && { backgroundColor: chatTokens.sidebarRowSoftActive }]}
        accessibilityRole="button"
        accessibilityHint={onLongPress ? 'Удерживайте, чтобы открыть действия диалога' : undefined}
        accessibilityActions={onLongPress ? [{ name: 'longpress', label: 'Действия диалога' }] : undefined}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === 'longpress') onLongPress?.();
        }}
        accessibilityLabel={`${title}${kindLabel ? `. ${kindLabel}` : ''}. ${preview}${unread ? `. Непрочитанных: ${unread}` : ''}${mentions ? `. Упоминаний: ${mentions}` : ''}${pinned ? '. Закреплено' : ''}${muted ? '. Звук отключён' : ''}${time ? `. ${time}` : ''}`}
        accessibilityState={{ selected: Boolean(active) }}
      >
        <PresenceAvatar label={title} avatarUrl={item.avatar_url} size={stacked ? 44 : 52} />
        <View style={styles.body}>
          <View style={styles.top}>
            <Text
              style={[styles.title, { color: activeText, fontWeight: unread ? '700' : '600' }]}
              numberOfLines={stacked ? 2 : 1}
            >
              {title}
            </Text>
            {!stacked && muted ? <MaterialCommunityIcons name="bell-off-outline" size={15} color={activeSecondary} /> : null}
            {!stacked && time ? (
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
            {!stacked && pinned ? <MaterialCommunityIcons name="pin" size={15} color={activeSecondary} /> : null}
            {!stacked ? badges : null}
          </View>
          {hasMetadata ? (
            <View style={styles.metadata}>
              {kindLabel ? (
                <View style={[styles.kind, active && styles.kindActive]}>
                  <Text style={[styles.kindText, active && styles.kindTextActive]}>{kindLabel}</Text>
                </View>
              ) : null}
              {stacked && pinned ? <MaterialCommunityIcons name="pin" size={15} color={activeSecondary} /> : null}
              {stacked && muted ? <MaterialCommunityIcons name="bell-off-outline" size={15} color={activeSecondary} /> : null}
              {stacked ? <View style={styles.metadataSpace} /> : null}
              {stacked && time ? (
                <Text style={[styles.time, { color: unread && !muted ? accent : activeSecondary }]}>{time}</Text>
              ) : null}
              {stacked ? badges : null}
            </View>
          ) : null}
        </View>
      </Pressable>
      {onLongPress ? (
        <Pressable
          onPress={(event) => { event.stopPropagation(); onLongPress(); }}
          accessibilityRole="button"
          accessibilityLabel={`Действия диалога ${title}`}
          style={({ pressed }) => [styles.actions, pressed && !active && { backgroundColor: chatTokens.sidebarRowSoftActive }]}
        >
          <MaterialCommunityIcons
            name="dots-vertical"
            size={22}
            color={active ? '#fff' : chatTokens.textSecondary}
          />
        </Pressable>
      ) : null}
    </View>
  );
});

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  row: {
    minHeight: 70,
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: chatTokens.sidebarDivider,
  },
  open: {
    flex: 1,
    minWidth: 0,
    minHeight: 70,
    paddingLeft: 12,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  body: { flex: 1, minWidth: 0 },
  actions: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
  top: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { flex: 1, minWidth: 0, fontSize: 16, lineHeight: 21 },
  kind: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 8,
    backgroundColor: chatTokens.sidebarSearchBg,
  },
  kindActive: { backgroundColor: 'rgba(255,255,255,0.18)' },
  kindText: { color: chatTokens.accentText, fontSize: 11, lineHeight: 15, fontWeight: '700' },
  kindTextActive: { color: '#fff' },
  time: { fontSize: 12, lineHeight: 17, fontVariant: ['tabular-nums'], flexShrink: 0 },
  bottom: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 3 },
  preview: { flex: 1, minWidth: 0, fontSize: 15, lineHeight: 20 },
  metadata: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  metadataSpace: { flex: 1 },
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
