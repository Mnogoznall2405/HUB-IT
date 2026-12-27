import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import * as Clipboard from 'expo-clipboard';
import { useContext } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { initialWindowMetrics, SafeAreaInsetsContext } from 'react-native-safe-area-context';
import type { ChatMember, ChatUserSummary } from '../../api/types';
import { useReducedMotion } from '../../accessibility/useReducedMotion';
import { formatChatPresenceText, isChatPresenceOnline } from '../../chat/chatTyping';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { PresenceAvatar } from './PresenceAvatar';
import { showNativeToast } from '../nativeToast';

function roleLabel(role?: string): string {
  if (role === 'owner') return 'Владелец';
  if (role === 'moderator') return 'Модератор';
  return 'Участник';
}

export function ChatPersonProfileFields({
  user,
  role,
  isGroup = false,
}: {
  user?: ChatUserSummary | null;
  role?: string;
  isGroup?: boolean;
}) {
  return (
    <View>
      <ProfileLine label="Должность" value={user?.job_title} empty="Не указана" />
      <ProfileLine label="Подразделение" value={user?.department} empty="Не указано" />
      <ProfileLine label="Город" value={user?.city} empty="Не указан" />
      <ProfileLine label="Корпоративная почта" value={user?.corporate_email} empty="Не указана" />
      <ProfileLine label="Корпоративный телефон" value={user?.corporate_phone} empty="Не указан" />
      {isGroup ? <ProfileLine label="Роль в группе" value={roleLabel(role)} /> : null}
    </View>
  );
}

export function ChatParticipantProfileSheet({
  visible,
  member,
  isGroup = false,
  onClose,
  onDirect,
  onMail,
  onMaterials,
}: {
  visible: boolean;
  member: ChatMember | null;
  isGroup?: boolean;
  onClose: () => void;
  onDirect?: () => void;
  onMail?: () => void;
  onMaterials?: () => void;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const reduceMotion = useReducedMotion();
  // AUD-8: keep the centered card inside the safe area on edge-to-edge
  // screens (landscape, tall nav bar).
  const insets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const user = member?.user;
  const title = user?.full_name || user?.username || 'Пользователь';

  return (
    <Modal
      visible={visible}
      animationType={reduceMotion ? 'none' : 'fade'}
      transparent
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View
        testID="participant-profile-backdrop"
        style={[styles.backdrop, {
          paddingTop: Math.max(18, insets?.top || 0),
          paddingBottom: Math.max(18, insets?.bottom || 0),
          paddingLeft: Math.max(18, insets?.left || 0),
          paddingRight: Math.max(18, insets?.right || 0),
        }]}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Закрыть карточку участника"
        />
        <View style={styles.sheet} accessibilityViewIsModal onAccessibilityEscape={onClose}>
          <View style={styles.header}>
            <Text style={styles.headerTitle} numberOfLines={1}>{title}</Text>
            <Pressable
              onPress={onClose}
              style={styles.close}
              accessibilityRole="button"
              accessibilityLabel="Закрыть профиль"
            >
              <MaterialCommunityIcons name="close" size={22} color={chatTokens.textPrimary} />
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={styles.content}>
            <View style={styles.hero}>
              <PresenceAvatar
                label={title}
                avatarUrl={user?.avatar_url}
                size={88}
                online={isChatPresenceOnline(user?.presence)}
              />
              <Text style={styles.name}>{title}</Text>
              {user?.username ? <Text style={styles.username}>@{user.username}</Text> : null}
              <Text style={styles.presence}>{formatChatPresenceText(user?.presence)}</Text>
            </View>
            <View style={styles.shortcuts}>
              {([
                ['message-outline', 'Написать', onDirect],
                ['email-outline', 'Почта', onMail],
                ['file-multiple-outline', 'Материалы', onMaterials],
              ] as const).map(([icon, label, action]) => action ? (
                <Pressable key={label} accessibilityRole="button" onPress={action} style={styles.shortcut}>
                  <MaterialCommunityIcons name={icon} size={24} color={chatTokens.accentText} />
                  <Text style={styles.shortcutLabel}>{label}</Text>
                </Pressable>
              ) : null)}
            </View>
            <View style={styles.card}>
              <ChatPersonProfileFields user={user} role={member?.member_role} isGroup={isGroup} />
            </View>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [styles.done, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel="Закрыть"
            >
              <Text style={styles.doneText}>Закрыть</Text>
            </Pressable>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function ProfileLine({ label, value, empty }: { label: string; value?: string | null; empty?: string }) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  const text = String(value || '').trim() || empty || '';
  if (!text) return null;
  return (
    <View style={[styles.line, { flexDirection: 'row', alignItems: 'center' }]}>
      <View style={{ flex: 1 }}>
      <Text style={styles.lineLabel}>{label}</Text>
      <Text style={styles.lineValue} selectable>{text}</Text>
      </View>
      {value && label.startsWith('Корпоративн') ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`Скопировать: ${label}`} style={styles.close}
          onPress={() => void Clipboard.setStringAsync(text).then(() => showNativeToast('Скопировано', label))
            .catch(() => showNativeToast('Не удалось скопировать', 'Повторите попытку'))}>
          <MaterialCommunityIcons name="content-copy" size={20} color={chatTokens.accentText} />
        </Pressable>
      ) : null}
    </View>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'center', paddingHorizontal: 18, backgroundColor: chatTokens.overlayBg },
  sheet: {
    maxHeight: '96%',
    overflow: 'hidden',
    borderRadius: 22,
    backgroundColor: chatTokens.panelBg,
  },
  shortcuts: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 14 },
  shortcut: { flex: 1, minWidth: 76, minHeight: 68, alignItems: 'center', justifyContent: 'center', gap: 5, borderRadius: 14, backgroundColor: chatTokens.sidebarSearchBg },
  shortcutLabel: { color: chatTokens.accentText, fontSize: 13, fontWeight: '600' },
  header: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 18,
    paddingRight: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: chatTokens.borderSoft,
  },
  headerTitle: { flex: 1, color: chatTokens.textPrimary, fontSize: 17, fontWeight: '800' },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  content: { paddingHorizontal: 18, paddingTop: 16, paddingBottom: 20 },
  hero: { alignItems: 'center', paddingBottom: 16 },
  name: { marginTop: 10, color: chatTokens.textPrimary, fontSize: 20, fontWeight: '800', textAlign: 'center' },
  username: { marginTop: 3, color: chatTokens.textSecondary, fontSize: 14 },
  presence: { marginTop: 4, color: chatTokens.textSecondary, fontSize: 14, textAlign: 'center' },
  card: { overflow: 'hidden', borderRadius: 16, backgroundColor: chatTokens.sidebarSearchBg },
  line: { paddingHorizontal: 14, paddingVertical: 11 },
  lineLabel: { color: chatTokens.textSecondary, fontSize: 12 },
  lineValue: { marginTop: 2, color: chatTokens.textPrimary, fontSize: 15, fontWeight: '600' },
  done: {
    marginTop: 14,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 14,
    backgroundColor: chatTokens.sidebarSearchBg,
  },
  doneText: { color: chatTokens.accentText, fontSize: 16, fontWeight: '700' },
  pressed: { opacity: 0.72 },
});
