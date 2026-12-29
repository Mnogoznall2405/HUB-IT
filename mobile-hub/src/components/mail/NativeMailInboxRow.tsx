import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { memo, useRef } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type GestureResponderEvent } from 'react-native';
import { useWindowLayout } from '../layout/useWindowLayout';
import type { MailConversationPreview, MailMessagePreview } from '../../api/mailApi';
import { mailCorrespondent, mailDateLabel, mailPersonDisplay, mailSubject, type NativeMailSwipeAction, type NativeMailSwipeSetting } from '../../mail/nativeMailModel';
import { identityColor as senderColor, type FluentTokens } from '../../theme/workspaceTokens';
import { NativeMailSwipeRow } from './NativeMailSwipeRow';

type MessageRowProps = {
  item: MailMessagePreview;
  selected: boolean;
  selectionMode: boolean;
  tokens: FluentTokens;
  showPreview: boolean;
  compact: boolean;
  canDelete: boolean;
  canArchive: boolean;
  canDeleteForever: boolean;
  swipeRight?: NativeMailSwipeSetting;
  swipeLeft?: NativeMailSwipeSetting;
  actionsDisabled: boolean;
  /** Well-known folder key ('sent', 'drafts', 'trash', …) or raw folder id. */
  folder?: string;
  isSearch?: boolean;
  mailboxEmails?: string[];
  busy?: boolean;
  onOpen: (item: MailMessagePreview, pageY?: number) => void;
  onToggleSelected: (messageId: string) => void;
  onAction: (item: MailMessagePreview, action: Exclude<NativeMailSwipeAction, null>) => void | Promise<void>;
};


function MailRowHeading({
  sender,
  date,
  unread,
  tokens,
  count,
}: {
  sender: string;
  date: string;
  unread: boolean;
  tokens: FluentTokens;
  count?: number;
}) {
  const { width, fontScale } = useWindowLayout();
  const stacked = width / fontScale < 340 || (date.length > 10 && width / fontScale < 420);
  const countBadge = count && count > 1 ? (
    <View style={[styles.countBadge, { backgroundColor: unread ? tokens.accentSoft : tokens.panelInset }]}>
      <Text style={[styles.count, { color: unread ? tokens.accentText : tokens.textSecondary }]}>{count}</Text>
    </View>
  ) : null;
  const dateText = (
    <Text numberOfLines={stacked ? undefined : 1} style={[styles.date, { color: unread ? tokens.accentText : tokens.textSecondary, fontWeight: unread ? '600' : '400' }]}>{date}</Text>
  );
  const senderText = (
    <View style={[styles.senderLine, stacked && { flex: 0, alignSelf: 'stretch' }]}>
      <Text numberOfLines={stacked ? 2 : 1} maxFontSizeMultiplier={2} style={[styles.sender, { color: tokens.textPrimary, fontWeight: unread ? '700' : '400' }]}>{sender}</Text>
    </View>
  );
  if (stacked) {
    return (
      <View style={styles.headingStacked}>
        {senderText}
        <View style={[styles.dateRow, { flexWrap: 'wrap', justifyContent: 'flex-start' }]}>
          {countBadge}
          {dateText}
        </View>
      </View>
    );
  }
  return (
    <View style={styles.topLine}>
      {senderText}
      <View style={styles.dateRow}>
        {countBadge}
        {dateText}
      </View>
    </View>
  );
}

function RowStar({
  tokens,
  testID,
  flagged,
  disabled,
  onPress,
}: {
  tokens: FluentTokens;
  testID: string;
  flagged?: boolean | null;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      onPress={(event) => { event.stopPropagation(); onPress(); }}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={flagged ? 'Снять пометку со звёздочки' : 'Пометить звёздочкой'}
      accessibilityState={{ disabled, selected: Boolean(flagged) }}
      style={[styles.star, { opacity: disabled ? 0.45 : 1 }]}
    >
      <MaterialCommunityIcons name={flagged ? 'star' : 'star-outline'} size={20} color={flagged ? tokens.star : tokens.iconMuted} />
    </Pressable>
  );
}

export const NativeMailInboxMessageRow = memo(function NativeMailInboxMessageRow({
  item,
  selected,
  selectionMode,
  tokens,
  showPreview,
  compact,
  canDelete,
  canArchive,
  canDeleteForever,
  swipeRight,
  swipeLeft,
  actionsDisabled,
  folder,
  isSearch = false,
  mailboxEmails,
  busy = false,
  onOpen,
  onToggleSelected,
  onAction,
}: MessageRowProps) {
  const correspondent = mailCorrespondent(item, { folder, isSearch, mailboxEmails });
  const sender = correspondent.label;
  const subject = mailSubject(item);
  const unread = item.is_read === false;
  const date = mailDateLabel(item.received_at);
  const blockPressUntil = useRef(0);
  const allowTap = () => Date.now() >= blockPressUntil.current;
  const activate = (event: GestureResponderEvent) => {
    if (!allowTap()) return;
    if (selectionMode) onToggleSelected(item.id);
    else onOpen(item, event?.nativeEvent?.pageY);
  };
  const actionsUnavailable = busy || selectionMode || actionsDisabled;
  const starDisabled = Boolean(actionsDisabled || selectionMode || busy);
  return (
    <NativeMailSwipeRow
      blockPressUntil={blockPressUntil}
      isRead={!unread}
      canArchive={canArchive}
      canDelete={canDelete}
      canDeleteForever={canDeleteForever}
      swipeRight={swipeRight}
      swipeLeft={swipeLeft}
      disabled={actionsDisabled || selectionMode}
      tokens={tokens}
      onAction={(action) => onAction(item, action)}
    >
      <View style={[styles.row, compact && styles.rowCompact, { backgroundColor: tokens.panelSolid }]}>
        {selected ? (
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tokens.selected }]} />
        ) : null}
        <Pressable
          testID={`native-mail-avatar-${item.id}`}
          onPress={(event) => { event.stopPropagation(); if (allowTap()) onToggleSelected(item.id); }}
          disabled={busy}
          accessibilityRole="checkbox"
          accessibilityLabel={`Выбрать письмо: ${subject}`}
          accessibilityState={{ checked: selected, disabled: busy }}
          style={[styles.avatar, { backgroundColor: selected ? tokens.primary : senderColor(sender), opacity: busy ? 0.7 : 1 }]}
        >
          {busy ? <ActivityIndicator testID={`native-mail-busy-${item.id}`} color="#fff" /> : selected ? (
            <MaterialCommunityIcons name="check" size={21} color="#fff" />
          ) : (
            <Text maxFontSizeMultiplier={1.18} style={styles.avatarText}>
              {Array.from(mailPersonDisplay(correspondent.person) || sender)[0]?.toUpperCase() || 'П'}
            </Text>
          )}
        </Pressable>
        <Pressable
          testID={`native-mail-message-${item.id}`}
          onPress={activate}
          onLongPress={() => { if (allowTap()) onToggleSelected(item.id); }}
          delayLongPress={350}
          accessibilityRole="button"
          disabled={busy}
          accessibilityState={{ selected, busy }}
          accessibilityLabel={`${unread ? 'Непрочитанное. ' : ''}${item.importance === 'high' ? 'Важное письмо. ' : ''}${item.is_flagged ? 'Помечено звёздочкой. ' : ''}${item.has_attachments ? 'Есть вложения. ' : ''}${sender}. ${subject}. ${date}`}
          accessibilityHint={selectionMode ? 'Нажмите, чтобы изменить выбор' : 'Удерживайте, чтобы выбрать письмо'}
          accessibilityActions={actionsUnavailable ? undefined : [
            { name: 'longpress', label: selected ? 'Снять выбор письма' : 'Выбрать письмо' },
            { name: 'toggleRead', label: unread ? 'Отметить прочитанным' : 'Отметить непрочитанным' },
            ...(canArchive ? [{ name: 'archive', label: 'Переместить в архив' }] : []),
            ...(canDelete ? [{ name: 'delete', label: 'Удалить письмо' }] : []),
            ...(canDeleteForever ? [{ name: 'delete-forever', label: 'Удалить навсегда' }] : []),
          ]}
          onAccessibilityAction={(event) => {
            if (actionsUnavailable) return;
            if (event.nativeEvent.actionName === 'longpress') onToggleSelected(item.id);
            if (event.nativeEvent.actionName === 'toggleRead') onAction(item, 'toggle-read');
            if (event.nativeEvent.actionName === 'archive' && canArchive) onAction(item, 'archive');
            if (event.nativeEvent.actionName === 'delete' && canDelete) onAction(item, 'delete');
            if (event.nativeEvent.actionName === 'delete-forever' && canDeleteForever) onAction(item, 'delete-forever');
          }}
          android_ripple={{ color: tokens.actionHover }}
          style={styles.openRow}
        >
          <View style={styles.body}>
            <MailRowHeading sender={sender} date={date} unread={unread} tokens={tokens} />
            <View style={styles.subjectLine}>
              {item.importance === 'high' ? <MaterialCommunityIcons accessible={false} importantForAccessibility="no" name="alert-circle" size={14} color={tokens.error} /> : null}
              <Text numberOfLines={1} maxFontSizeMultiplier={2} style={[styles.subject, { color: tokens.textPrimary, fontWeight: unread ? '600' : '400' }]}>{subject}</Text>
            </View>
            <View style={styles.previewLine}>
              {busy ? (
                <Text accessibilityLiveRegion="polite" numberOfLines={1} style={[styles.preview, { color: tokens.textSecondary }]}>Изменяем письмо…</Text>
              ) : showPreview ? (
                <Text numberOfLines={1} maxFontSizeMultiplier={2} style={[styles.preview, { color: tokens.textSecondary }]}>{String(item.body_preview || 'Без текста')}</Text>
              ) : <View style={styles.previewSpacer} />}
              {item.has_attachments ? <MaterialCommunityIcons accessibilityLabel="Есть вложения" name="paperclip" size={16} color={tokens.iconMuted} /> : null}
              <RowStar
                tokens={tokens}
                testID={`native-mail-star-${item.id}`}
                flagged={item.is_flagged}
                disabled={starDisabled}
                onPress={() => { if (allowTap()) void onAction(item, 'toggle-flag'); }}
              />
              {unread ? <View accessibilityLabel="Непрочитанное" style={[styles.unreadDot, { backgroundColor: tokens.accentText }]} /> : null}
            </View>
          </View>
        </Pressable>
      </View>
    </NativeMailSwipeRow>
  );
});

export const NativeMailInboxConversationRow = memo(function NativeMailInboxConversationRow({
  item,
  tokens,
  showPreview,
  compact,
  onOpen,
  onFlag,
  flagDisabled = false,
  selected = false, selectionMode = false, onToggleSelected,
}: {
  item: MailConversationPreview;
  tokens: FluentTokens;
  showPreview: boolean;
  compact: boolean;
  selected?: boolean; selectionMode?: boolean; onToggleSelected?: (id: string) => void;
  onOpen: (item: MailConversationPreview, pageY?: number) => void;
  onFlag?: (item: MailConversationPreview) => void;
  flagDisabled?: boolean;
}) {
  const unread = Number(item.unread_count || 0);
  const participants = (item.participant_people || []).map((person) => person.display || person.name || person.email).filter(Boolean);
  const people = [...new Set([...participants, ...(item.participants || []).filter(Boolean)])].slice(0, 3).join(', ') || 'Переписка';
  const subject = mailSubject(item);
  const count = Number(item.messages_count || 0);
  const date = mailDateLabel(item.last_received_at);
  const avatarStyle = [styles.avatar, { backgroundColor: selected ? tokens.primary : senderColor(people) }];
  const checkbox = selected ? (
    <MaterialCommunityIcons name="check" size={21} color="#fff" />
  ) : (
    <Text maxFontSizeMultiplier={1.18} style={styles.avatarText}>{Array.from(people)[0]?.toUpperCase()}</Text>
  );
  const starDisabled = Boolean(flagDisabled || selectionMode || !onFlag);
  return (
    <View style={[styles.row, compact && styles.rowCompact, { backgroundColor: tokens.panelSolid }]}>
      {selected ? (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tokens.selected }]} />
      ) : null}
      {onToggleSelected ? (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: selected }}
          accessibilityLabel={`Выбрать цепочку: ${subject}`}
          onPress={(event) => { event.stopPropagation(); onToggleSelected(item.conversation_id); }}
          style={avatarStyle}
        >
          {checkbox}
        </Pressable>
      ) : (
        <View testID={`native-mail-avatar-${item.conversation_id}`} style={avatarStyle}>{checkbox}</View>
      )}
      <Pressable
        testID={`native-mail-conversation-${item.conversation_id}`}
        onPress={(event) => selectionMode ? onToggleSelected?.(item.conversation_id) : onOpen(item, event?.nativeEvent?.pageY)}
        onLongPress={() => onToggleSelected?.(item.conversation_id)}
        accessibilityState={{ selected }}
        accessibilityRole="button"
        accessibilityLabel={`${unread ? `Непрочитанных: ${unread}. ` : ''}${item.is_flagged ? 'Помечено звёздочкой. ' : ''}${item.has_attachments ? 'Есть вложения. ' : ''}${people}. ${subject}. Сообщений: ${count}`}
        style={styles.openRow}
      >
        <View style={styles.body}>
          <MailRowHeading sender={people} date={date} unread={Boolean(unread)} tokens={tokens} count={count} />
          <View style={styles.subjectLine}>
            <Text numberOfLines={1} maxFontSizeMultiplier={2} style={[styles.subject, { color: tokens.textPrimary, fontWeight: unread ? '600' : '400' }]}>{subject}</Text>
          </View>
          <View style={styles.previewLine}>
            {showPreview ? (
              <Text numberOfLines={1} maxFontSizeMultiplier={2} style={[styles.preview, { color: tokens.textSecondary }]}>{String(item.preview || 'Без текста')}</Text>
            ) : <View style={styles.previewSpacer} />}
            {item.has_attachments ? <MaterialCommunityIcons accessibilityLabel="Есть вложения" name="paperclip" size={16} color={tokens.iconMuted} /> : null}
            <RowStar
              tokens={tokens}
              testID={`native-mail-star-${item.conversation_id}`}
              flagged={item.is_flagged}
              disabled={starDisabled}
              onPress={() => { onFlag?.(item); }}
            />
            {unread ? <View accessibilityLabel="Непрочитанное" style={[styles.unreadDot, { backgroundColor: tokens.accentText }]} /> : null}
          </View>
        </View>
      </Pressable>
    </View>
  );
});

export function NativeMailInboxDivider({ tokens }: { tokens: FluentTokens }) {
  return <View style={[styles.divider, { backgroundColor: tokens.borderSoft }]} />;
}

const styles = StyleSheet.create({
  row: { paddingVertical: 10, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  rowCompact: { paddingVertical: 6 },
  openRow: { flex: 1, minWidth: 0 },
  avatar: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  avatarText: { color: '#fff', fontFamily: 'Manrope', fontSize: 18, fontWeight: '800' },
  body: { flex: 1, minWidth: 0 },
  headingStacked: { gap: 1 },
  topLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dateRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexShrink: 0 },
  senderLine: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 },
  sender: { flex: 1, minWidth: 0, fontSize: 16, lineHeight: 21 },
  date: { flexShrink: 0, textAlign: 'right', fontSize: 12, lineHeight: 16, fontVariant: ['tabular-nums'] },
  countBadge: { minWidth: 22, minHeight: 20, borderRadius: 10, paddingHorizontal: 5, alignItems: 'center', justifyContent: 'center' },
  subjectLine: { marginTop: 1, flexDirection: 'row', alignItems: 'center', gap: 5 },
  subject: { flex: 1, minWidth: 0, fontSize: 14, lineHeight: 20 },
  previewLine: { marginTop: 2, flexDirection: 'row', alignItems: 'center', gap: 8 },
  preview: { flex: 1, minWidth: 0, fontSize: 14, lineHeight: 19 },
  previewSpacer: { flex: 1 },
  unreadDot: { width: 9, height: 9, borderRadius: 9, flexShrink: 0 },
  star: { width: 44, height: 44, margin: -10, alignItems: 'center', justifyContent: 'center', flexShrink: 0, borderRadius: 22 },
  count: { fontSize: 11, lineHeight: 16, fontWeight: '600', fontVariant: ['tabular-nums'] },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 70 },
});
