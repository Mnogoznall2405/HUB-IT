import { russianDateFormat } from '../../utils/formatTime';
import { identityColor } from '../../theme/workspaceTokens';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useMemo, type ReactNode } from 'react';
import Animated from 'react-native-reanimated';
import { useMotionActive } from '../ui/useMotionActive';
import { useDisclosureMotion } from '../ui/useDisclosureMotion';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { useWindowLayout } from '../layout/useWindowLayout';
import type { MailAttachment, MailMessageDetail } from '../../api/mailApi';
import { getNativeMailAttachmentImageSource, getNativeMailAttachmentVisual } from '../../mail/nativeMailAttachmentVisual';
import { getVisibleNativeMailAttachments } from '../../mail/nativeMailAttachments';
import { canPreviewMailAttachment } from '../../mail/nativeMailFiles';
import { mailByteLabel, mailDateLabel, mailPreviewSender, mailSubject, nativeMailRecipientSummary } from '../../mail/nativeMailModel';
import type { FluentTokens } from '../../theme/fluentTokens';
import { NativeMailHtmlBody } from './NativeMailHtmlBody';

type MailCardProps = {
  message: MailMessageDetail;
  tokens: FluentTokens;
  /** Адреса собственных ящиков пользователя — для «Кому: мне» в шапке читателя. */
  ownEmails?: string[];
  compact?: boolean;
  reader?: boolean;
  readerAccessory?: ReactNode;
  readerTextMode?: boolean;
  busyAttachment?: string;
  offline?: boolean;
  onOpenAttachment?: (attachment: MailAttachment) => void;
  onShareAttachment?: (attachment: MailAttachment) => void;
  onPreviewAttachment?: (attachment: MailAttachment) => void;
  onSaveAllAttachments?: (attachments: MailAttachment[]) => void;
  /** Ref attached to the attachments section wrapper (reader scroll-to anchor). */
  attachmentsAnchorRef?: { current: View | null };
};

export function NativeMailMessageCard(props: MailCardProps) {
  return <MailCardContent key={JSON.stringify([props.message.mailbox_id, props.message.id])} {...props} />;
}

function MailCardContent({
  message,
  tokens,
  compact = false,
  reader = false,
  readerAccessory,
  readerTextMode,
  busyAttachment,
  offline = false,
  ownEmails,
  onOpenAttachment,
  onShareAttachment,
  onPreviewAttachment,
  onSaveAllAttachments,
  attachmentsAnchorRef,
}: MailCardProps) {
  const active = useMotionActive();
  const { expanded: detailsExpanded, toggle, arrow, visible, clipProps, bodyProps } = useDisclosureMotion(active);
  const { width, fontScale } = useWindowLayout();
  const narrow = width / fontScale < 360;
  const ownFolder = ['sent', 'drafts'].includes(String(message.folder || '').trim().toLowerCase());
  const recipientGroups = useMemo(() => [
    { label: 'Кому', values: mergeRecipientLabels(message.to_people, message.to) },
    { label: 'Копия', values: mergeRecipientLabels(message.cc_people, message.cc) },
    ...(ownFolder ? [{ label: 'Скрытая копия', values: mergeRecipientLabels(message.bcc_people, message.bcc) }] : []),
  ].filter((group) => group.values.length), [ownFolder, message.bcc, message.bcc_people, message.cc, message.cc_people, message.to, message.to_people]);
  const recipients = recipientGroups.find((group) => group.label === 'Кому')?.values.slice(0, compact ? 2 : 3).join(', ') || '';
  const sender = mailPreviewSender(message);
  const senderEmail = String(message.sender_person?.email || message.sender_email || message.sender || '').trim();
  const knownOwnEmails = useMemo(() => [
    message.compose_context?.mailbox_email || '',
    ...(ownEmails || []),
  ], [message.compose_context?.mailbox_email, ownEmails]);
  const toValues = recipientGroups.find((group) => group.label === 'Кому')?.values || [];
  const toSummary = useMemo(() => nativeMailRecipientSummary(toValues, knownOwnEmails), [toValues, knownOwnEmails]);
  const ccValues = recipientGroups.find((group) => group.label === 'Копия')?.values || [];
  const ccSummary = useMemo(() => nativeMailRecipientSummary(ccValues, knownOwnEmails), [ccValues, knownOwnEmails]);
  const attachments = useMemo(() => getVisibleNativeMailAttachments(message), [message]);
  const hasRichBody = Boolean(String(message.body_html || '').trim());
  const showFlatReader = reader && !compact;
  return (
    <View
      testID={showFlatReader ? 'native-mail-reader-content' : undefined}
      style={showFlatReader
        ? styles.reader
        : [styles.card, { backgroundColor: tokens.panelSolid, borderColor: tokens.borderSoft }]}
    >
      <View style={[styles.header, showFlatReader ? [styles.readerHeader, { borderBottomColor: tokens.borderSoft }] : null]}>
        <View style={[styles.avatar, showFlatReader ? (narrow ? styles.readerAvatarCompact : styles.readerAvatar) : null, { backgroundColor: identityColor(sender) }]}>
          <Text maxFontSizeMultiplier={1.15} style={[styles.avatarText, showFlatReader && !narrow ? styles.readerAvatarText : null, { color: '#fff' }]}>
            {sender.slice(0, 1).toUpperCase() || 'П'}
          </Text>
        </View>
        <View style={styles.headerBody}>
          <View style={styles.senderRow}>
            <Text numberOfLines={2} style={[styles.sender, showFlatReader ? styles.readerSender : null, { color: tokens.textPrimary }]}>{sender}</Text>
            {!showFlatReader && !narrow ? <Text style={[styles.date, { color: tokens.textTertiary }]}>{mailDateLabel(message.received_at)}</Text> : null}
          </View>
          {!showFlatReader && narrow ? <Text style={[styles.date, { color: tokens.textTertiary }]}>{mailDateLabel(message.received_at)}</Text> : null}
          {!showFlatReader && senderEmail && senderEmail.toLocaleLowerCase() !== sender.toLocaleLowerCase() ? (
            <Text numberOfLines={1} style={[styles.senderEmail, { color: tokens.textSecondary }]}>{senderEmail}</Text>
          ) : null}
          <Pressable
            testID={showFlatReader ? 'native-mail-recipient-details' : undefined}
            accessibilityRole="button"
            accessibilityLabel={`Письмо от ${sender}${toSummary.text ? `, кому ${toSummary.text}` : ''}${ccSummary.text ? `, копия ${ccSummary.text}` : ''}. ${detailsExpanded ? 'Скрыть' : 'Показать'} сведения об адресатах`}
            accessibilityState={{ expanded: detailsExpanded }}
            onPress={toggle}
            style={[styles.recipientSummary, showFlatReader ? styles.readerRecipientSummary : null]}
          >
            {showFlatReader ? (
              <View style={styles.recipientSummaryBody}>
                <Text style={[styles.readerDate, { color: tokens.textSecondary }]}>{mailReaderDateLabel(message.received_at)}</Text>
                {toSummary.text ? (
                  <Text
                    numberOfLines={2}
                    testID="native-mail-recipient-summary"
                    style={[styles.readerParticipantCount, { color: tokens.textSecondary }]}
                  >
                    Кому: {toSummary.text}
                  </Text>
                ) : null}
                {ccSummary.text ? (
                  <Text
                    numberOfLines={2}
                    testID="native-mail-cc-summary"
                    style={[styles.readerParticipantCount, { color: tokens.textSecondary }]}
                  >
                    Копия: {ccSummary.text}
                  </Text>
                ) : null}
              </View>
            ) : (
              <View style={styles.recipientSummaryBody}>
                <Text numberOfLines={1} style={[styles.recipients, { color: tokens.textSecondary }]}> 
                  {recipients ? `Кому: ${recipients}` : 'Получатели не указаны'}
                </Text>
                {ccValues.length ? (
                  <Text numberOfLines={1} testID="native-mail-cc-summary" style={[styles.recipients, { color: tokens.textSecondary }]}>
                    Копия: {ccValues.slice(0, compact ? 2 : 3).join(', ')}
                  </Text>
                ) : null}
              </View>
            )}
            <Animated.View pointerEvents="none" style={arrow}>
              <MaterialCommunityIcons name="chevron-down" size={18} color={tokens.iconMuted} />
            </Animated.View>
          </Pressable>
        </View>
      </View>
      {visible ? (
        <Animated.View {...clipProps}>
          <View {...bodyProps}>
            <View testID="native-mail-recipient-details-expanded" style={[styles.recipientDetails, showFlatReader ? styles.readerRecipientDetails : null, { backgroundColor: tokens.panelInset }]}>
              {senderEmail ? <View style={styles.recipientDetailRow}>
                <Text style={[styles.recipientDetailLabel, { color: tokens.textTertiary }]}>От кого</Text>
                <Text selectable style={[styles.recipientDetailValue, { color: tokens.textPrimary }]}>{senderEmail}</Text>
              </View> : null}
              {recipientGroups.map((group) => (
                <View key={group.label} style={styles.recipientDetailRow}>
                  <Text style={[styles.recipientDetailLabel, { color: tokens.textTertiary }]}>{group.label}</Text>
                  <Text selectable style={[styles.recipientDetailValue, { color: tokens.textPrimary }]}>{group.values.join(', ')}</Text>
                </View>
              ))}
            </View>
          </View>
        </Animated.View>
      ) : null}
      {!compact && !reader ? <Text style={[styles.subject, { color: tokens.textPrimary }]}>{mailSubject(message)}</Text> : null}
      {readerAccessory}
      {hasRichBody ? (
        <NativeMailHtmlBody
          key={`${message.mailbox_id || ''}:${message.id}`}
          bodyHtml={String(message.body_html)}
          plainText={message.body_text || message.body_preview}
          attachments={message.attachments}
          compact={compact}
          flat={showFlatReader}
          readerTextMode={readerTextMode}
          tokens={tokens}
        />
      ) : (
        <Text testID="native-mail-plain-body" selectable style={[styles.body, showFlatReader ? styles.readerBody : null, { color: tokens.textPrimary }]}>
          {String(message.body_text || message.body_preview || '').trim() || 'В письме нет текстового содержимого.'}
        </Text>
      )}
      <View ref={attachmentsAnchorRef} collapsable={false}>
      <NativeMailAttachmentSection
        attachments={attachments}
        tokens={tokens}
        cardStyle={showFlatReader ? [styles.attachmentsCard, { backgroundColor: tokens.panelSolid }] : undefined}
        busyAttachment={busyAttachment}
        offline={offline}
        onOpenAttachment={onOpenAttachment}
        onShareAttachment={onShareAttachment}
        onPreviewAttachment={onPreviewAttachment}
        onSaveAllAttachments={onSaveAllAttachments}
      />
      </View>
    </View>
  );
}

function NativeMailAttachmentSection({
  attachments,
  tokens,
  cardStyle,
  busyAttachment,
  offline = false,
  onOpenAttachment,
  onShareAttachment,
  onPreviewAttachment,
  onSaveAllAttachments,
}: {
  attachments: MailAttachment[];
  tokens: FluentTokens;
  busyAttachment?: string;
  offline?: boolean;
  onOpenAttachment?: (attachment: MailAttachment) => void;
  onShareAttachment?: (attachment: MailAttachment) => void;
  onPreviewAttachment?: (attachment: MailAttachment) => void;
  onSaveAllAttachments?: (attachments: MailAttachment[]) => void;
  cardStyle?: object;
}) {
  if (!attachments.length) return null;
  const downloadable = attachments.filter((attachment) => attachment.downloadable !== false);
  const savingAll = busyAttachment === '__all__';
  const locked = Boolean(busyAttachment);
  const saveAllDisabled = locked || offline || !downloadable.length;
  const accent = tokens.accentText;
  return (
    <View testID="native-mail-attachments" style={[styles.attachments, cardStyle]}>
      <View style={styles.attachmentsHeader}>
        <Text style={[styles.attachmentsTitle, { color: tokens.textSecondary }]}>Вложения · {attachments.length}</Text>
        {onSaveAllAttachments ? (
          <Pressable
            testID="native-mail-save-all-attachments"
            accessibilityRole="button"
            accessibilityLabel="Сохранить все вложения"
            accessibilityState={{ disabled: saveAllDisabled, busy: savingAll }}
            disabled={saveAllDisabled}
            onPress={() => onSaveAllAttachments(downloadable)}
            style={({ pressed }) => [styles.saveAllAction, pressed ? styles.pressed : null, saveAllDisabled ? styles.disabled : null]}
          >
            <MaterialCommunityIcons name={savingAll ? 'progress-download' : 'download-multiple'} size={19} color={accent} />
            <Text style={[styles.saveAllText, { color: accent }]}>{savingAll ? 'Сохраняю…' : 'Сохранить все'}</Text>
          </Pressable>
        ) : null}
      </View>
      {offline ? <Text accessibilityLiveRegion="polite" style={[styles.offlineAttachments, { color: tokens.textSecondary }]}>Без сети доступны только сохранённые файлы.</Text> : null}
      {attachments.map((attachment, index) => {
        const ref = String(attachment.download_token || attachment.id || index);
        const unavailable = attachment.downloadable === false;
        const busy = savingAll || busyAttachment === String(attachment.download_token || attachment.id || 'file');
        const disabled = locked || unavailable;
        const visual = getNativeMailAttachmentVisual(attachment);
        const imageSource = getNativeMailAttachmentImageSource(attachment);
        const sizeLabel = mailByteLabel(attachment.size);
        const openDisabled = disabled || !onOpenAttachment;
        const previewDisabled = disabled || offline || !onPreviewAttachment;
        const shareDisabled = disabled || !onShareAttachment;
        return (
          <View key={ref} testID={`native-mail-attachment-${index}`} style={[styles.attachmentCard, { borderColor: tokens.borderSoft, backgroundColor: tokens.panelMuted }]}>
            {imageSource ? (
              <Pressable
                testID={`native-mail-attachment-image-${index}`}
                onPress={() => onOpenAttachment?.(attachment)}
                disabled={openDisabled}
                accessibilityRole="imagebutton"
                accessibilityLabel={`Просмотреть изображение ${attachment.name || 'без названия'}`}
                accessibilityState={{ disabled: openDisabled, busy }}
                style={({ pressed }) => [styles.imagePreviewButton, pressed ? styles.pressed : null, openDisabled ? styles.disabled : null]}
              >
                <Image source={{ uri: imageSource }} resizeMode="contain" style={[styles.imagePreview, { backgroundColor: tokens.panelSolid }]} />
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => onOpenAttachment?.(attachment)}
              disabled={openDisabled}
              accessibilityRole="button"
              accessibilityLabel={`Открыть ${visual.label.toLocaleLowerCase()} ${attachment.name || ''}`.trim()}
              accessibilityState={{ disabled: openDisabled, busy }}
              style={({ pressed }) => [styles.attachmentRow, pressed ? styles.pressed : null, openDisabled ? styles.disabled : null]}
            >
              <View style={[styles.attachmentIconTile, { backgroundColor: `${visual.color}18` }]}>
                <MaterialCommunityIcons name={busy ? 'progress-download' : visual.icon} size={24} color={visual.color} />
              </View>
              <View style={styles.attachmentText}>
                <Text numberOfLines={2} style={[styles.attachmentName, { color: tokens.textPrimary }]}>{attachment.name || 'Вложение'}</Text>
                <Text style={[styles.attachmentSize, { color: unavailable ? tokens.error : tokens.textTertiary }]}>{unavailable ? 'Недоступно для скачивания' : busy ? 'Обработка…' : sizeLabel ? `${visual.label} · ${sizeLabel}` : visual.label}</Text>
              </View>
              {canPreviewMailAttachment(attachment) && onPreviewAttachment ? (
                <Pressable
                  onPress={(event) => { event.stopPropagation(); onPreviewAttachment(attachment); }}
                  disabled={previewDisabled}
                  accessibilityRole="button"
                  accessibilityLabel={`Открыть PDF-предпросмотр ${attachment.name}`}
                  accessibilityState={{ disabled: previewDisabled, busy }}
                  style={({ pressed }) => [styles.attachmentAction, pressed ? styles.pressed : null, previewDisabled ? styles.disabled : null]}
                >
                  <MaterialCommunityIcons name="eye-outline" size={22} color={tokens.textSecondary} />
                </Pressable>
              ) : null}
              <Pressable
                onPress={(event) => { event.stopPropagation(); onShareAttachment?.(attachment); }}
                disabled={shareDisabled}
                accessibilityRole="button"
                accessibilityLabel={`Поделиться ${attachment.name}`}
                accessibilityState={{ disabled: shareDisabled, busy }}
                style={({ pressed }) => [styles.attachmentAction, pressed ? styles.pressed : null, shareDisabled ? styles.disabled : null]}
              >
                <MaterialCommunityIcons name="share-variant-outline" size={22} color={tokens.textSecondary} />
              </Pressable>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 16, padding: 14 },
  reader: { paddingHorizontal: 4 },
  header: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  readerHeader: { paddingBottom: 6, borderBottomWidth: StyleSheet.hairlineWidth, alignItems: 'center' },
  avatar: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  readerAvatar: { width: 48, height: 48, borderRadius: 24 },
  readerAvatarCompact: { width: 44, height: 44, borderRadius: 22 },
  avatarText: { fontSize: 16, fontWeight: '700' },
  readerAvatarText: { fontSize: 22 },
  headerBody: { flex: 1, minWidth: 0 },
  senderRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  sender: { flex: 1, minWidth: 0, fontSize: 15, lineHeight: 20, fontWeight: '700' },
  readerSender: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  date: { fontSize: 12, lineHeight: 18, fontWeight: '600' },
  senderEmail: { marginTop: 1, fontSize: 12, lineHeight: 17 },
  recipientSummary: { minHeight: 44, marginTop: 1, marginLeft: -6, paddingLeft: 6, flexDirection: 'row', alignItems: 'center' },
  recipientSummaryBody: { flex: 1, minWidth: 0 },
  readerRecipientSummary: { alignSelf: 'stretch', flexWrap: 'wrap', gap: 5, marginTop: 1, paddingRight: 6 },
  recipients: { flex: 1, minWidth: 0, fontSize: 12, lineHeight: 17 },
  readerDate: { fontSize: 13, lineHeight: 18 },
  readerMetaDot: { fontSize: 13 },
  readerParticipantCount: { fontSize: 14, lineHeight: 19 },
  recipientDetails: { marginTop: 10, marginLeft: 0, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, gap: 7 },
  readerRecipientDetails: { marginLeft: 0, marginTop: 12 },
  recipientDetailRow: { gap: 2 },
  recipientDetailLabel: { fontSize: 12, lineHeight: 18, fontWeight: '700' },
  recipientDetailValue: { minWidth: 0, fontSize: 12, lineHeight: 18 },
  subject: { marginTop: 15, fontSize: 20, lineHeight: 26, fontWeight: '700' },
  body: { marginTop: 18, fontSize: 16, lineHeight: 25 },
  readerBody: { marginTop: 10, lineHeight: 24 },
  attachments: { marginTop: 20, gap: 8 },
  attachmentsCard: { marginTop: 18, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 10 },
  attachmentsHeader: { minHeight: 44, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  attachmentsTitle: { fontSize: 13, lineHeight: 18, fontWeight: '700' },
  saveAllAction: { minHeight: 44, maxWidth: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, paddingHorizontal: 8 },
  saveAllText: { flexShrink: 1, fontSize: 12, lineHeight: 17, fontWeight: '700' },
  attachmentCard: { overflow: 'hidden', borderWidth: 1, borderRadius: 12 },
  imagePreviewButton: { width: '100%' },
  imagePreview: { width: '100%', height: 190 },
  attachmentRow: { minHeight: 58, paddingHorizontal: 10, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 8 },
  attachmentIconTile: { width: 38, height: 38, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  attachmentText: { flex: 1, minWidth: 0 },
  attachmentName: { fontSize: 13, fontWeight: '700' },
  attachmentSize: { marginTop: 2, fontSize: 11 },
  offlineAttachments: { fontSize: 13, lineHeight: 18 },
  attachmentActions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', paddingHorizontal: 6, paddingTop: 4, paddingBottom: 6, gap: 8 },
  openAttachmentAction: { minWidth: 44, minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, borderRadius: 10, paddingHorizontal: 10 },
  openAttachmentText: { flexShrink: 1, fontSize: 13, lineHeight: 18, fontWeight: '600' },
  secondaryAttachmentActions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 },
  attachmentAction: { width: 44, height: 44, marginVertical: -8, marginRight: -6, alignItems: 'center', justifyContent: 'center' },
  pressed: { transform: [{ scale: 0.96 }], opacity: 0.84 },
  disabled: { opacity: 0.48 },
});

function mailReaderDateLabel(value: unknown): string {
  const date = new Date(String(value || ''));
  if (Number.isNaN(date.getTime())) return '';
  return russianDateFormat({
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function mergeRecipientLabels(
  people: MailMessageDetail['to_people'] | MailMessageDetail['cc_people'] | MailMessageDetail['bcc_people'],
  fallback: string[] | undefined,
): string[] {
  const labels = new Map<string, string>();
  (people || []).forEach((person) => {
    const display = String(person.display || person.name || '').trim();
    const email = String(person.email || '').trim();
    const value = display && email && display.toLocaleLowerCase() !== email.toLocaleLowerCase()
      ? `${display} <${email}>`
      : display || email;
    if (value) labels.set(recipientIdentity(email || value), value);
  });
  (fallback || []).forEach((item) => {
    const value = String(item || '').trim();
    const identity = recipientIdentity(value);
    if (value && !labels.has(identity)) labels.set(identity, value);
  });
  return [...labels.values()];
}

function recipientIdentity(value: unknown): string {
  const text = String(value || '').trim();
  const email = text.match(/<([^<>]+)>/)?.[1] || text;
  return email.trim().toLocaleLowerCase();
}
