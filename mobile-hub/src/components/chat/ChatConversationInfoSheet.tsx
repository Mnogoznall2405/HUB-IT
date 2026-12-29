import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChatGalleryCalendar, galleryDate } from './ChatGalleryCalendar';
import { rememberPhotoOrigin } from '../../chat/chatPhotoOrigin';
import { useGalleryFileSearch } from '../../chat/useGalleryFileSearch';
import { ActivityIndicator, Alert, Keyboard, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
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
import { formatChatFileSize, getChatFileExtension } from './ChatDocumentAttachment';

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
  const [calendar, setCalendar] = useState(false);
  const [dateFilter, setDateFilter] = useState('');
  const [pageStart, setPageStart] = useState(0);
  const pageSize = 24;
  const pageLock = useRef(false);
  const seenCursors = useRef(new Set<string>());
  const seenItems = useRef(new Set<string>());
  const galleryRequest = useRef(0);
  const [gallery, setGallery] = useState<ChatConversationAttachment[]>([]);
  const [galleryLoading, setGalleryLoading] = useState(false);
  const [galleryLoadingMore, setGalleryLoadingMore] = useState(false);
  const [galleryError, setGalleryError] = useState(false);
  const [galleryAttempt, setGalleryAttempt] = useState(0);
  const [galleryHasMore, setGalleryHasMore] = useState(false);
  const [galleryCursor, setGalleryCursor] = useState<string | null>(null);
  const members = visible ? conversation?.members || conversation?.member_preview || [] : [];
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
      limit: beforeAttachmentId ? 100 : pageSize,
      beforeAttachmentId: beforeAttachmentId || undefined,
    });
    return page;
  }, []);

  useEffect(() => {
    if (visible) Keyboard.dismiss();
  }, [visible]);

  useEffect(() => {
    galleryRequest.current += 1;
    pageLock.current = false;
    seenCursors.current.clear();
    seenItems.current.clear();
    setPageStart(0);
    setCalendar(false);
    setDateFilter('');
    setGalleryHasMore(false);
    setGalleryCursor(null);
    setGalleryError(false);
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
        if (page.has_more && !page.next_before_attachment_id) throw new Error('Missing gallery cursor');
        page.items.forEach(item => seenItems.current.add(item.id));
        setGallery(page.items);
        setGalleryHasMore(page.has_more);
        setGalleryCursor(page.next_before_attachment_id);
      })
      .catch(() => {
        if (!active) return;
        setGalleryError(true);
        setGallery([]);
        setGalleryHasMore(false);
        setGalleryCursor(null);
      })
      .finally(() => {
        if (active) setGalleryLoading(false);
      });
    return () => {
      active = false;
      galleryRequest.current += 1;
    };
  }, [conversation?.id, galleryKind, loadGallery, visible, isGroup, materials, galleryAttempt]);

  const loadMoreGallery = useCallback(async () => {
    if (!conversation?.id || !galleryHasMore || !galleryCursor || pageLock.current) return;
    const request = galleryRequest.current;
    pageLock.current = true;
    setGalleryError(false);
    setGalleryLoadingMore(true);
    try {
      const page = await loadGallery(conversation.id, galleryKind, galleryCursor);
      if (request !== galleryRequest.current) return;
      const next = page.next_before_attachment_id;
      if (page.has_more && (!next || next === galleryCursor || seenCursors.current.has(next))) {
        throw new Error('Gallery cursor did not advance');
      }
      seenCursors.current.add(galleryCursor);
      const added = page.items.filter(item => {
        if (seenItems.current.has(item.id)) return false;
        seenItems.current.add(item.id);
        return true;
      });
      if (added.length) setGallery(current => current.concat(added));
      setGalleryHasMore(page.has_more);
      setGalleryCursor(page.next_before_attachment_id);
    } catch {
      if (request === galleryRequest.current) setGalleryError(true);
    } finally {
      if (request === galleryRequest.current) {
        pageLock.current = false;
        setGalleryLoadingMore(false);
      }
    }
  }, [conversation?.id, galleryCursor, galleryHasMore, galleryKind, loadGallery]);

  const filter = galleryKind === 'file' ? fileQuery.trim().toLocaleLowerCase('ru-RU') : '';
  const canSearch = Boolean(visible && !manage && (!isGroup || materials) && galleryHasMore && !galleryError);
  const { result, loadNext } = useGalleryFileSearch(conversation?.id, filter, canSearch);
  const fallback = result?.state === 'fallback';
  const oldestDate = galleryDate(gallery[gallery.length - 1]?.created_at);
  const partialDate = Boolean(dateFilter && oldestDate.startsWith(dateFilter));
  const indexing = galleryLoadingMore && (calendar || partialDate);
  const searching = filter && canSearch && (!result || result.state === 'searching');
  const results = useMemo(() => {
    if (!filter) return dateFilter ? gallery.filter(item => galleryDate(item.created_at).startsWith(dateFilter)) : gallery;
    const local = gallery.filter(item => item.file_name?.toLocaleLowerCase('ru-RU').includes(filter));
    if (!result?.files.length) return local;
    return [...new Map([...local, ...result.files].map(item => [item.id, item])).values()];
  }, [gallery, filter, dateFilter, result]);
  // Keep the gallery tab and cleanup effects, but don't build hidden member
  // rows on every incoming message or keystroke.
  if (!visible) return null;
  const shown = results.slice(pageStart, pageStart + pageSize);
  const moreLoaded = results.length > pageStart + pageSize;
  const tabs = (
    <View style={styles.galleryTabs} accessibilityRole="tablist">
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
          <ScrollView key={manage ? 'manage' : 'profile'} keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag" stickyHeaderIndices={manage ? undefined : [1]} contentContainerStyle={styles.content}>
            {!manage ? <View>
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
            </View> : null}
            {!manage ? <View style={styles.galleryHeader}>{tabs}</View> : null}
            {!manage && isGroup && !materials ? (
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

            {!manage && (!isGroup || materials) ? <View>
              {galleryKind === 'file' ? (
                <View style={styles.filterBar}>
                  <MaterialCommunityIcons name="magnify" size={21} color={chatTokens.textSecondary} />
                  <TextInput placeholder="Поиск по имени файла" accessibilityLabel="Поиск файлов по всей истории"
                    autoCapitalize="none" autoCorrect={false} returnKeyType="search"
                    placeholderTextColor={chatTokens.textSecondary} style={styles.filter} value={fileQuery}
                    onChangeText={value => { setPageStart(0); setFileQuery(value); }} />
                  {fileQuery ? <Pressable accessibilityRole="button" accessibilityLabel="Очистить поиск файлов"
                    style={styles.iconButton} onPress={() => { setPageStart(0); setFileQuery(''); }}>
                    <MaterialCommunityIcons name="close-circle" size={19} color={chatTokens.textSecondary} />
                  </Pressable> : null}
                </View>
              ) : <ChatGalleryCalendar items={gallery} selected={dateFilter} expanded={calendar}
                onToggle={() => {
                  // Warm a single older page. The cursor changing must never
                  // trigger an unbounded walk through the entire archive.
                  if (!calendar && canSearch && !seenCursors.current.size) void loadMoreGallery();
                  setCalendar(!calendar);
                }}
                onSelect={value => {
                  setPageStart(0);
                  setDateFilter(value);
                  setCalendar(value.length === 7);
                  if (value && canSearch && oldestDate.startsWith(value)) void loadMoreGallery();
                }} />}
              {calendar && canSearch && !galleryLoadingMore ? (
                <Pressable style={styles.galleryMore} accessibilityRole="button"
                  accessibilityLabel="Загрузить предыдущие даты" onPress={() => void loadMoreGallery()}>
                  <Text style={styles.galleryMoreText}>Загрузить предыдущие даты</Text>
                </Pressable>
              ) : null}
              {indexing || searching ? <View style={styles.indexProgress}>
                <ActivityIndicator size="small" color={chatTokens.accentText} />
                <Text style={styles.fileDetails}>{filter ? 'Ищем файлы · найдено ' + results.length : 'Загружаем даты · ' + gallery.length}</Text>
              </View> : null}
              {pageStart > 0 ? <Pressable style={styles.galleryMore} accessibilityRole="button"
                onPress={() => setPageStart(start => Math.max(0, start - pageSize))}>
                <Text style={styles.galleryMoreText}>Предыдущие {pageSize}</Text>
              </Pressable> : null}
              {galleryLoading ? (
                <ActivityIndicator style={styles.galleryLoader} color={chatTokens.composerActionBg} />
              ) : gallery.length ? (
                <>
                  <View style={galleryKind === 'file' ? styles.fileList : styles.gallery}>
                    {!shown.length && !galleryError && (!galleryHasMore || result?.state === 'done')
                      ? <Text style={styles.empty}>Файлы не найдены</Text> : null}
                    {shown.map((attachment, index) => {
                      const previewUrl = resolveAttachmentUrl(pickChatAttachmentPreviewUrl(attachment));
                      const isFile = galleryKind === 'file';
                      const ext = isFile ? getChatFileExtension(attachment.file_name, attachment.mime_type) : '';
                      const fileColor = ext === 'PDF' ? chatTokens.dangerText
                        : ['XLS', 'XLSX', 'CSV'].includes(ext) ? chatTokens.online : chatTokens.accentText;
                      const date = new Date(attachment.created_at || '');
                      const valid = Number.isFinite(date.getTime());
                      const newDay = valid && date.toDateString() !== new Date(shown[index - 1]?.created_at || '').toDateString();
                      return (
                        <Fragment key={attachment.id}>
                        {newDay ? <Text accessibilityRole="header" style={styles.day}>{date.toLocaleDateString('ru-RU', {
                          day: 'numeric', month: 'long', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
                        })}</Text> : null}
                        <Pressable
                          onPress={event => {
                            if (galleryKind === 'image') rememberPhotoOrigin(attachment, event?.currentTarget);
                            onOpenAttachment?.(attachment, results);
                          }}
                          style={({ pressed }) => [isFile ? styles.galleryFile : styles.galleryItem, pressed && styles.pressed]}
                          accessibilityRole="button"
                          accessibilityLabel={chatGalleryItemLabel(attachment)}
                        >
                          {isFile ? (
                            <>
                              <View style={[styles.fileBadge, { backgroundColor: fileColor + '20' }]}>
                                <MaterialCommunityIcons color={fileColor} size={24} name={ext === 'PDF' ? 'file-pdf-box'
                                  : ['XLS', 'XLSX', 'CSV'].includes(ext) ? 'file-excel-outline'
                                  : ['DOC', 'DOCX'].includes(ext) ? 'file-word-outline'
                                  : ['JPG', 'JPEG', 'PNG', 'WEBP'].includes(ext) ? 'file-image-outline' : 'file-document-outline'} />
                              </View>
                              <View style={styles.galleryFileInner}>
                                <Text style={styles.galleryFileName} numberOfLines={2}>{attachment.file_name || 'Файл'}</Text>
                                <Text style={styles.fileDetails}>{[ext, formatChatFileSize(attachment.file_size),
                                  valid ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '',
                                ].filter(Boolean).join(' · ')}</Text>
                              </View>
                              <MaterialCommunityIcons name="chevron-right" size={19} color={chatTokens.textSecondary} />
                            </>
                          ) : previewUrl ? (
                            <ChatAuthenticatedImage
                              uri={previewUrl}
                              style={styles.galleryImage}
                              accessible={false}
                            />
                          ) : (
                            <View style={styles.galleryFallback}>
                              <Text style={styles.galleryFileName} numberOfLines={2}>
                                {attachment.file_name || 'Файл'}
                              </Text>
                            </View>
                          )}
                        </Pressable>
                        </Fragment>
                      );
                    })}
                  </View>
                  {moreLoaded ? (
                    <Pressable accessibilityRole="button" style={styles.galleryMore}
                      onPress={() => setPageStart(start => start + pageSize)}>
                      <Text style={styles.galleryMoreText}>Дальше · {pageStart + pageSize} из {results.length}</Text>
                    </Pressable>
                  ) : result?.state === 'more' ? (
                    <Pressable accessibilityRole="button" style={styles.galleryMore} onPress={loadNext}>
                      <Text style={styles.galleryMoreText}>Продолжить поиск файлов</Text>
                    </Pressable>
                  ) : galleryHasMore && !galleryError && !calendar && (!dateFilter || partialDate) && (!filter || !result || fallback) ? (
                    <Pressable
                      onPress={() => void loadMoreGallery()}
                      disabled={galleryLoadingMore}
                      style={({ pressed }) => [styles.galleryMore, pressed && styles.pressed]}
                      accessibilityRole="button"
                      accessibilityLabel={galleryKind === 'file' ? 'Загрузить ещё файлы' : 'Загрузить ещё медиа'}
                    >
                      {galleryLoadingMore ? (
                        <ActivityIndicator color={chatTokens.composerActionBg} />
                      ) : (
                        <Text style={styles.galleryMoreText}>{galleryKind === 'file' ? 'Загрузить ещё файлы' : 'Ещё'}</Text>
                      )}
                    </Pressable>
                  ) : null}
                </>
              ) : galleryError ? null : (
                <Text style={styles.empty}>{chatGalleryEmptyLabel(galleryKind)}</Text>
              )}
              {result?.state === 'failed' ? <Pressable accessibilityRole="button" style={styles.galleryMore} onPress={loadNext}>
                <Text style={styles.galleryMoreText}>Повторить поиск по всей истории</Text>
              </Pressable> : null}
              {galleryError ? (
                <View>
                  <Text accessibilityRole="alert" style={styles.empty}>Не удалось загрузить вложения</Text>
                  <Pressable accessibilityRole="button" style={styles.galleryMore}
                    onPress={() => gallery.length ? void loadMoreGallery() : setGalleryAttempt(value => value + 1)}>
                    <Text style={styles.galleryMoreText}>Повторить загрузку</Text>
                  </Pressable>
                </View>
              ) : null}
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
  sheet: { flex: 1, backgroundColor: chatTokens.panelBg },
  iconButton: { height: 44, width: 44, justifyContent: 'center', alignItems: 'center' },
  filterBar: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 12, borderRadius: 14, backgroundColor: chatTokens.sidebarSearchBg },
  filter: { flex: 1, minWidth: 0, minHeight: 44, paddingVertical: 8, fontSize: 15, color: chatTokens.textPrimary },
  day: { width: '100%', paddingTop: 14, paddingBottom: 4, color: chatTokens.textSecondary, fontSize: 13, fontWeight: '600' },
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
  galleryHeader: { backgroundColor: chatTokens.panelBg, paddingVertical: 10 },
  galleryTabs: { flexDirection: 'row', flexWrap: 'wrap', borderRadius: 14, padding: 3, backgroundColor: chatTokens.sidebarSearchBg },
  galleryTab: {
    flexGrow: 1,
    minHeight: 44,
    paddingHorizontal: 6,
    minWidth: 52,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
  },
  galleryTabActive: { backgroundColor: chatTokens.panelBg },
  galleryTabText: { color: chatTokens.textSecondary, fontSize: 14, fontWeight: '600' },
  galleryTabTextActive: { color: chatTokens.accentText },
  galleryLoader: { marginVertical: 16 },
  indexProgress: { minHeight: 40, flexDirection: 'row', gap: 8, alignItems: 'center' },
  gallery: { flexDirection: 'row', flexWrap: 'wrap', paddingBottom: 10, gap: 6 },
  galleryItem: { width: '31%', aspectRatio: 1, borderRadius: 10, overflow: 'hidden', backgroundColor: chatTokens.borderSoft },
  galleryImage: { width: '100%', height: '100%' },
  galleryFallback: { flex: 1, backgroundColor: chatTokens.borderSoft },
  fileList: { paddingBottom: 8 },
  fileBadge: { width: 38, height: 38, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  galleryFile: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 56, paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: chatTokens.borderSoft },
  galleryFileInner: { flex: 1, minWidth: 0, gap: 3 },
  galleryFileName: { color: chatTokens.textPrimary, fontSize: 14, fontWeight: '600' },
  fileDetails: { color: chatTokens.textSecondary, fontSize: 12, lineHeight: 16 },
  galleryMore: { minHeight: 44, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  galleryMoreText: { color: chatTokens.accentText, fontSize: 15, fontWeight: '700' },
  pressed: { opacity: 0.72 },
});
