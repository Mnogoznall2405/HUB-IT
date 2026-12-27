import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import * as chatApi from '../../api/chatApi';
import { HUB_WEB_ORIGIN } from '../../api/config';
import { buildInviteLink, describeGroupActivity, type ChatGroupActivityItem } from '../../chat/chatGroupActivity';
import type { ChatAiBot, ChatConversationAttachment, ChatConversationSummary, ChatMember } from '../../api/types';
import { isAiConversation } from '../../chat/chatAiWorkspace';
import { groupSlowModeLabel } from '../../chat/chatModels';
import { isSandboxAiBot } from '../../chat/chatAiSandbox';
import { ChatOpenCodePanel } from './ChatOpenCodePanel';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import {
  CHAT_GALLERY_TABS,
  chatGalleryEmptyLabel,
  chatGalleryItemLabel,
  type ChatGalleryKind,
} from '../../chat/chatConversationGallery';
import { pickChatAttachmentPreviewUrl } from '../../chat/chatMedia';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { resolveAttachmentUrl } from '../../utils/attachmentUrl';
import { formatChatPresenceText, isChatPresenceOnline } from '../../chat/chatTyping';
import { ChatPersonProfileFields } from './ChatParticipantProfileSheet';
import { PresenceAvatar } from './PresenceAvatar';
import { ChatAuthenticatedImage } from './ChatAuthenticatedImage';
import { ChatBottomSheet } from './ChatBottomSheet';
import { formatChatFileSize } from './ChatDocumentAttachment';

type SettingKey = 'is_muted' | 'is_pinned' | 'is_archived';

export function ChatConversationInfoSheet({
  visible,
  conversation,
  currentUserId,
  busy = false,
  onClose,
  onToggleSetting,
  onRename,
  onResetAiContext,
  onDeleteAi,
  aiBot,
  onAddMembers,
  onMemberPress,
  onMemberManage,
  onLeave,
  onOpenAttachment,
  onSearch,
  showMaterials = false,
}: {
  visible: boolean;
  conversation: ChatConversationSummary | null;
  currentUserId?: number;
  busy?: boolean;
  onClose: () => void;
  onToggleSetting: (key: SettingKey, value: boolean) => void;
  onRename?: () => void;
  onResetAiContext?: () => void;
  onDeleteAi?: () => void;
  aiBot?: ChatAiBot | null;
  onAddMembers?: () => void;
  onMemberPress?: (member: ChatMember) => void;
  onMemberManage?: (member: ChatMember) => void;
  onLeave?: () => void;
  onOpenAttachment?: (attachment: ChatConversationAttachment, items: ChatConversationAttachment[]) => void;
  onSearch?: () => void;
  showMaterials?: boolean;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const reduceMotion = useReducedMotion();
  const [galleryKind, setGalleryKind] = useState<ChatGalleryKind>('image');
  const [materials, setMaterials] = useState(false);
  const [manage, setManage] = useState(false);
  const [fileQuery, setFileQuery] = useState('');
  const galleryRequest = useRef(0);
  const [gallery, setGallery] = useState<ChatConversationAttachment[]>([]);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [galleryLoadingMore, setGalleryLoadingMore] = useState(false);
  const [galleryHasMore, setGalleryHasMore] = useState(false);
  const [galleryCursor, setGalleryCursor] = useState<string | null>(null);
  const members = conversation?.members || conversation?.member_preview || [];
  const isGroup = conversation?.kind === 'group' || conversation?.is_group;
  const isAi = isAiConversation(conversation);
  const role = conversation?.viewer_member_role || members.find(
    (member) => member.user.id === currentUserId,
  )?.member_role;
  const canManage = role === 'owner' || role === 'moderator';
  const [activity, setActivity] = useState<ChatGroupActivityItem[] | null>(null);
  const [managerBusy, setManagerBusy] = useState(false);

  useEffect(() => {
    setActivity(null);
    setManage(false);
    setMaterials(showMaterials);
    setFileQuery('');
  }, [conversation?.id, visible, showMaterials]);

  const shareInviteLink = async () => {
    if (!conversation?.id || managerBusy) return;
    setManagerBusy(true);
    try {
      const invite = await chatApi.createGroupInvite(conversation.id);
      await Share.share({ message: buildInviteLink(HUB_WEB_ORIGIN, invite.token) });
    } catch {
      Alert.alert('Ссылка-приглашение', 'Не удалось создать ссылку. Попробуйте позже.');
    } finally {
      setManagerBusy(false);
    }
  };

  const toggleActivity = async () => {
    if (!conversation?.id || managerBusy) return;
    if (activity) {
      setActivity(null);
      return;
    }
    setManagerBusy(true);
    try {
      setActivity(await chatApi.getGroupActivity(conversation.id));
    } catch {
      Alert.alert('Журнал действий', 'Не удалось загрузить журнал.');
    } finally {
      setManagerBusy(false);
    }
  };

  const loadGallery = useCallback(async (
    conversationId: string,
    kind: ChatGalleryKind,
    beforeAttachmentId?: string | null,
  ) => {
    const page = await chatApi.getConversationAttachments(conversationId, {
      kind,
      limit: 24,
      beforeAttachmentId: beforeAttachmentId || undefined,
    });
    return page;
  }, []);

  useEffect(() => {
    galleryRequest.current += 1;
    setGalleryLoadingMore(false);
    if (!visible || !conversation?.id) {
      setGallery([]);
      setGalleryHasMore(false);
      setGalleryCursor(null);
      setGalleryKind('image');
      return undefined;
    }
    if (isGroup && !materials) return;
    let active = true;
    setGallery([]);
    setGalleryLoading(true);
    void loadGallery(conversation.id, galleryKind)
      .then((page) => {
        if (!active) return;
        setGallery(page.items);
        setGalleryHasMore(page.has_more);
        setGalleryCursor(page.next_before_attachment_id);
      })
      .catch(() => {
        if (!active) return;
        setGallery([]);
        setGalleryHasMore(false);
        setGalleryCursor(null);
      })
      .finally(() => {
        if (active) setGalleryLoading(false);
      });
    return () => {
      active = false;
    };
  }, [conversation?.id, galleryKind, loadGallery, visible, isGroup, materials]);

  const loadMoreGallery = async () => {
    if (!conversation?.id || !galleryHasMore || galleryLoadingMore) return;
    const request = galleryRequest.current;
    setGalleryLoadingMore(true);
    try {
      const page = await loadGallery(conversation.id, galleryKind, galleryCursor);
      if (request !== galleryRequest.current) return;
      setGallery((current) => [...current, ...page.items]);
      setGalleryHasMore(page.has_more);
      setGalleryCursor(page.next_before_attachment_id);
    } catch {
      if (request === galleryRequest.current) setGalleryHasMore(false);
    } finally {
      if (request === galleryRequest.current) setGalleryLoadingMore(false);
    }
  };

  const filter = fileQuery.trim().toLocaleLowerCase('ru-RU');
  const shown = galleryKind === 'file' && filter
    ? gallery.filter(item => item.file_name?.toLocaleLowerCase('ru-RU').includes(filter)) : gallery;
  const tabs = (
    <View style={styles.galleryTabs}>
      {isGroup ? <Pressable style={[styles.galleryTab, !materials && styles.galleryTabActive]}
        accessibilityRole="tab" accessibilityState={{ selected: !materials }} onPress={() => setMaterials(false)}>
        <Text style={[styles.galleryTabText, !materials && styles.galleryTabTextActive]}>Участники</Text>
      </Pressable> : null}
      {CHAT_GALLERY_TABS.map(tab => {
        const active = (!isGroup || materials) && galleryKind === tab.key;
        return <Pressable key={tab.key} onPress={() => { setMaterials(true); setGalleryKind(tab.key); }}
          accessibilityRole="tab" accessibilityLabel={`Галерея ${tab.label}`} accessibilityState={{ selected: active }}
          style={[styles.galleryTab, active && styles.galleryTabActive]}>
          <Text style={[styles.galleryTabText, active && styles.galleryTabTextActive]}>{tab.label}</Text>
        </Pressable>;
      })}
    </View>
  );
  return (
    <ChatBottomSheet
      visible={visible}
      onClose={onClose}
      dismissAccessibilityLabel="Закрыть информацию о чате"
      sheetStyle={styles.sheet}
      contentStyle={{ flex: 1 }}
      avoidKeyboard
    >
          <View style={styles.sectionHeader}>
            <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Назад в чат" style={styles.iconButton}>
              <MaterialCommunityIcons name="arrow-left" color={chatTokens.textPrimary} size={24} />
            </Pressable>
            <Text style={styles.sectionTitle} numberOfLines={1}>{isGroup ? 'О беседе' : conversation?.title}</Text>
            {isGroup ? <Pressable accessibilityRole="button" accessibilityLabel="Управление беседой" accessibilityState={{ expanded: manage }}
              style={styles.iconButton} onPress={() => setManage(value => !value)}>
              <MaterialCommunityIcons name={manage ? 'close' : 'dots-horizontal'} size={24} color={chatTokens.textPrimary} />
            </Pressable> : null}
          </View>
          <ScrollView key={manage ? 'manage' : 'profile'} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
            {!manage ? <>
            <View style={styles.profile}>
              <PresenceAvatar
                label={conversation?.title || 'Чат'}
                avatarUrl={conversation?.avatar_url || conversation?.direct_peer?.avatar_url}
                size={88}
                online={!isGroup && isChatPresenceOnline(conversation?.direct_peer?.presence)}
              />
              <Text style={styles.title}>{conversation?.title || 'Чат'}</Text>
              <Text style={styles.subtitle}>
                {isGroup
                  ? `${conversation?.member_count || members.length} участников · ${conversation?.online_member_count || 0} онлайн`
                  : formatChatPresenceText(conversation?.direct_peer?.presence)}
              </Text>
              {groupSlowModeLabel(conversation) ? (
                <Text style={styles.subtitle}>{groupSlowModeLabel(conversation)}</Text>
              ) : null}
              {conversation?.kind === 'group' && conversation.members_send_files === false ? (
                <Text style={styles.subtitle}>Файлы: только владелец и модераторы</Text>
              ) : null}
            </View>

            <View style={styles.shortcuts}>
              {onSearch ? <Pressable accessibilityRole="button" onPress={onSearch} style={styles.row}>
                <MaterialCommunityIcons name="magnify" size={23} color={chatTokens.accentText} />
                <Text style={styles.shortcutText}>Поиск</Text>
              </Pressable> : null}
              <SettingRow
                icon={conversation?.is_muted ? 'bell-off-outline' : 'bell-outline'}
                label="Уведомления"
                value={!conversation?.is_muted}
                disabled={busy}
                onPress={() => onToggleSetting('is_muted', !conversation?.is_muted)}
              />
              <SettingRow
                icon="pin-outline"
                label="Закрепить диалог"
                value={Boolean(conversation?.is_pinned)}
                disabled={busy}
                onPress={() => onToggleSetting('is_pinned', !conversation?.is_pinned)}
              />
              <SettingRow
                icon="archive-outline"
                label="Архивировать"
                value={Boolean(conversation?.is_archived)}
                disabled={busy}
                onPress={() => onToggleSetting('is_archived', !conversation?.is_archived)}
              />
            </View>

            {!isGroup && conversation?.direct_peer ? (
              <View style={styles.section}>
                <ChatPersonProfileFields user={conversation.direct_peer} />
              </View>
            ) : null}
            {tabs}
            {isGroup && !materials ? (
              <View style={styles.section}>
                <View style={styles.sectionHeader}>
                  <Text style={styles.sectionTitle}>В беседе: {conversation?.member_count || members.length}</Text>
                  {canManage && onAddMembers ? (
                    <Pressable
                      onPress={onAddMembers}
                      disabled={busy}
                      style={({ pressed }) => [styles.smallAction, pressed && styles.pressed]}
                      accessibilityRole="button"
                      accessibilityLabel="Добавить участников"
                    >
                      <MaterialCommunityIcons name="account-plus-outline" size={21} color={chatTokens.accentText} />
                      <Text style={styles.smallActionText}>Добавить</Text>
                    </Pressable>
                  ) : null}
                </View>
                {members.map((member) => {
                  const label = member.user.full_name || member.user.username;
                  const canOpenActions = Boolean(
                    canManage
                    && onMemberManage
                    && member.user.id !== currentUserId,
                  );
                  return (
                    <View key={member.user.id} style={styles.memberRow}>
                      <Pressable
                        onPress={() => onMemberPress?.(member)}
                        disabled={busy}
                        style={({ pressed }) => [styles.memberMain, pressed && styles.pressed]}
                        accessibilityRole="button"
                        accessibilityLabel={`Открыть карточку ${label}`}
                      >
                        <PresenceAvatar
                          label={label}
                          avatarUrl={member.user.avatar_url}
                          size={42}
                          online={isChatPresenceOnline(member.user.presence)}
                        />
                        <View style={styles.memberText}>
                          <Text style={styles.memberName} numberOfLines={1}>{label}</Text>
                          <Text style={styles.memberMeta} numberOfLines={1}>
                            {member.user.job_title || member.user.department
                              || (isChatPresenceOnline(member.user.presence) ? 'В сети' : `@${member.user.username}`)}
                          </Text>
                        </View>
                        <Text style={styles.memberRole}>{roleLabel(member.member_role)}</Text>
                      </Pressable>
                      {canOpenActions ? (
                        <Pressable
                          onPress={() => onMemberManage?.(member)}
                          disabled={busy}
                          style={({ pressed }) => [styles.memberMenu, pressed && styles.pressed]}
                          accessibilityRole="button"
                          accessibilityLabel={`Действия участника ${label}`}
                        >
                          <MaterialCommunityIcons name="dots-vertical" size={22} color={chatTokens.textSecondary} />
                        </Pressable>
                      ) : null}
                    </View>
                  );
                })}
                {!members.length ? <Text style={styles.empty}>Список участников недоступен</Text> : null}
              </View>
            ) : null}

            </> : null}
            {manage && isGroup && canManage ? (
              <View style={styles.section}>
                <ActionRow
                  icon="link-variant"
                  label="Ссылка-приглашение"
                  onPress={() => { void shareInviteLink(); }}
                  disabled={busy || managerBusy}
                />
                <ActionRow
                  icon="history"
                  label={activity ? 'Скрыть журнал действий' : 'Журнал действий'}
                  onPress={() => { void toggleActivity(); }}
                  disabled={busy || managerBusy}
                />
                {activity ? (
                  activity.length ? activity.map((item) => (
                    <Text key={item.id} style={styles.memberMeta}>
                      {`${item.actor_name || 'Участник'} ${describeGroupActivity(item)}`}
                    </Text>
                  )) : <Text style={styles.empty}>Записей пока нет</Text>
                ) : null}
              </View>
            ) : null}

            {isAi && onRename ? (
              <ActionRow icon="pencil-outline" label="Переименовать" onPress={onRename} disabled={busy} />
            ) : null}
            {isAi && onResetAiContext ? (
              <ActionRow icon="backup-restore" label="Сбросить контекст" onPress={onResetAiContext} disabled={busy} />
            ) : null}
            {isAi && onDeleteAi ? (
              <ActionRow icon="delete-outline" label="Удалить чат" onPress={onDeleteAi} disabled={busy} danger />
            ) : null}
            {isAi && isSandboxAiBot(aiBot) ? (
              <ChatOpenCodePanel conversationId={conversation?.id} visible={visible} />
            ) : null}
            {manage && isGroup && canManage && onRename ? (
              <ActionRow icon="pencil-outline" label="Изменить название" onPress={onRename} disabled={busy} />
            ) : null}
            {manage && isGroup && onLeave ? (
              <ActionRow icon="exit-to-app" label="Покинуть группу" onPress={onLeave} disabled={busy} danger />
            ) : null}

            {!manage && (!isGroup || materials) ? <View style={styles.section}>
              {galleryKind === 'file' ? <TextInput placeholder="Найти в загруженных файлах" accessibilityLabel="Поиск в загруженных файлах"
                placeholderTextColor={chatTokens.textSecondary} style={styles.filter} value={fileQuery} onChangeText={setFileQuery} /> : null}
              {galleryLoading ? (
                <ActivityIndicator style={styles.galleryLoader} color={chatTokens.composerActionBg} />
              ) : gallery.length ? (
                <>
                  <View style={styles.gallery}>
                    {!shown.length ? <Text style={styles.empty}>Среди загруженных файлов совпадений нет</Text> : null}
                    {shown.map((attachment, index) => {
                      const previewUrl = resolveAttachmentUrl(pickChatAttachmentPreviewUrl(attachment));
                      const isFile = galleryKind === 'file';
                      const date = new Date(attachment.created_at || '');
                      const valid = Number.isFinite(date.getTime());
                      const newDay = valid && date.toDateString() !== new Date(shown[index - 1]?.created_at || '').toDateString();
                      return (
                        <Fragment key={attachment.id}>
                        {newDay ? <Text style={styles.day}>{date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })}</Text> : null}
                        <Pressable
                          onPress={() => onOpenAttachment?.(attachment, gallery)}
                          style={isFile ? styles.galleryFile : styles.galleryItem}
                          accessibilityRole="button"
                          accessibilityLabel={chatGalleryItemLabel(attachment)}
                        >
                          {previewUrl && !isFile ? (
                            <ChatAuthenticatedImage
                              uri={previewUrl}
                              style={styles.galleryImage}
                              accessible={false}
                            />
                          ) : (
                            <View style={isFile ? styles.galleryFileInner : styles.galleryFallback}>
                              <Text style={styles.galleryFileName} numberOfLines={2}>
                                {attachment.file_name || 'Файл'}
                              </Text>
                              {isFile ? <Text style={styles.subtitle}>{[attachment.file_size ? formatChatFileSize(attachment.file_size) : '', valid ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : ''].filter(Boolean).join(' · ')}</Text> : null}
                            </View>
                          )}
                        </Pressable>
                        </Fragment>
                      );
                    })}
                  </View>
                  {galleryHasMore ? (
                    <Pressable
                      onPress={() => void loadMoreGallery()}
                      disabled={galleryLoadingMore}
                      style={({ pressed }) => [styles.galleryMore, pressed && styles.pressed]}
                      accessibilityRole="button"
                      accessibilityLabel="Загрузить ещё медиа"
                    >
                      {galleryLoadingMore ? (
                        <ActivityIndicator color={chatTokens.composerActionBg} />
                      ) : (
                        <Text style={styles.galleryMoreText}>Ещё</Text>
                      )}
                    </Pressable>
                  ) : null}
                </>
              ) : (
                <Text style={styles.empty}>{chatGalleryEmptyLabel(galleryKind)}</Text>
              )}
            </View> : null}
          </ScrollView>
    </ChatBottomSheet>
  );
}

function roleLabel(role?: string): string {
  if (role === 'owner') return 'Владелец';
  if (role === 'moderator') return 'Администратор';
  return 'Участник';
}

function SettingRow({ icon, label, value, disabled, onPress }: {
  icon: React.ComponentProps<typeof MaterialCommunityIcons>['name'];
  label: string;
  value: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
    >
      <MaterialCommunityIcons name={icon} size={23} color={chatTokens.accentText} />
      <Text style={styles.shortcutText}>{label === 'Уведомления' ? value ? 'Звук' : 'Без звука' : label === 'Архивировать' ? value ? 'Из архива' : 'В архив' : value ? 'Открепить' : 'Закрепить'}</Text>
    </Pressable>
  );
}

function ActionRow({ icon, label, onPress, disabled, danger = false }: {
  icon: React.ComponentProps<typeof MaterialCommunityIcons>['name'];
  label: string;
  onPress: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [styles.actionRow, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
    >
      <MaterialCommunityIcons name={icon} size={23} color={danger ? chatTokens.dangerText : chatTokens.accentText} />
      <Text style={[styles.rowLabel, danger && styles.danger]}>{label}</Text>
    </Pressable>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  sheet: { height: '96%', maxHeight: '96%', backgroundColor: chatTokens.panelBg },
  iconButton: { height: 44, width: 44, justifyContent: 'center', alignItems: 'center' },
  filter: { minHeight: 46, margin: 8, paddingHorizontal: 12, borderRadius: 20, color: chatTokens.textPrimary, backgroundColor: chatTokens.panelBg },
  day: { width: '100%', paddingVertical: 8, color: chatTokens.accentText, fontSize: 14, fontWeight: '600' },
  shortcuts: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginVertical: 8 },
  shortcutText: { color: chatTokens.accentText, fontWeight: '600', textAlign: 'center', fontSize: 12 },
  content: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 28 },
  profile: { alignItems: 'center', paddingVertical: 10 },
  title: { marginTop: 10, color: chatTokens.textPrimary, fontSize: 21, fontWeight: '700', textAlign: 'center' },
  subtitle: { marginTop: 3, color: chatTokens.textSecondary, fontSize: 14 },
  section: { marginTop: 12, overflow: 'hidden', borderRadius: 16, backgroundColor: chatTokens.sidebarSearchBg },
  sectionHeader: { minHeight: 48, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14 },
  sectionTitle: { flex: 1, color: chatTokens.textPrimary, fontSize: 15, fontWeight: '700' },
  row: { minHeight: 68, minWidth: 68, flex: 1, alignItems: 'center', justifyContent: 'center', gap: 5, borderRadius: 14, backgroundColor: chatTokens.sidebarSearchBg },
  rowLabel: { flex: 1, color: chatTokens.textPrimary, fontSize: 16 },
  toggle: { width: 42, height: 24, padding: 2, borderRadius: 12, backgroundColor: chatTokens.borderSoft },
  toggleOn: { backgroundColor: chatTokens.composerActionBg },
  toggleThumb: { width: 20, height: 20, borderRadius: 10, backgroundColor: chatTokens.panelBg },
  toggleThumbOn: { alignSelf: 'flex-end' },
  memberRow: { flexDirection: 'row', alignItems: 'center' },
  memberMain: { flex: 1, minHeight: 58, flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 12 },
  memberMenu: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  memberText: { flex: 1, minWidth: 0 },
  memberName: { color: chatTokens.textPrimary, fontSize: 15, fontWeight: '600' },
  memberMeta: { marginTop: 2, color: chatTokens.textSecondary, fontSize: 12 },
  memberRole: { maxWidth: 104, color: chatTokens.accentText, fontSize: 12, textAlign: 'right' },
  smallAction: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 8 },
  smallActionText: { color: chatTokens.accentText, fontSize: 14, fontWeight: '600' },
  actionRow: { minHeight: 54, flexDirection: 'row', alignItems: 'center', gap: 13, marginTop: 8, paddingHorizontal: 14, borderRadius: 16, backgroundColor: chatTokens.sidebarSearchBg },
  danger: { color: chatTokens.dangerText },
  empty: { padding: 16, color: chatTokens.textSecondary, textAlign: 'center' },
  galleryTabs: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', marginTop: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: chatTokens.borderSoft },
  galleryTab: {
    minHeight: 44,
    paddingHorizontal: 5,
    minWidth: 44,
    justifyContent: 'center',
    backgroundColor: 'transparent',
  },
  galleryTabActive: { borderBottomWidth: 3, borderColor: chatTokens.accentText },
  galleryTabText: { color: chatTokens.textSecondary, fontSize: 14, fontWeight: '600' },
  galleryTabTextActive: { color: chatTokens.accentText },
  galleryLoader: { marginVertical: 16 },
  gallery: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 8, paddingBottom: 10, gap: 6 },
  galleryItem: { width: '31%', aspectRatio: 1, borderRadius: 10, overflow: 'hidden', backgroundColor: chatTokens.borderSoft },
  galleryImage: { width: '100%', height: '100%' },
  galleryFallback: { flex: 1, backgroundColor: chatTokens.borderSoft },
  galleryFile: {
    width: '100%',
    minHeight: 44,
    borderRadius: 10,
    justifyContent: 'center',
    paddingHorizontal: 12,
    backgroundColor: chatTokens.panelBg,
  },
  galleryFileInner: { flex: 1, justifyContent: 'center' },
  galleryFileName: { color: chatTokens.textPrimary, fontSize: 14 },
  galleryMore: { minHeight: 44, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  galleryMoreText: { color: chatTokens.accentText, fontSize: 15, fontWeight: '700' },
  pressed: { opacity: 0.72 },
});
