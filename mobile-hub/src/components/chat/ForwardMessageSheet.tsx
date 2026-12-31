import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { FlatList, Keyboard, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { initialWindowMetrics, SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { russianPlural } from '../../utils/russianPlural';
import type { ChatConversationSummary, ChatMessage } from '../../api/types';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { useUiOpenTiming } from '../../diagnostics/uiOpenTiming';
import { ChatInlineSheet } from './ChatInlineSheet';
import { ChatMessageExcerpt } from './ChatMessageExcerpt';
import { PresenceAvatar } from './PresenceAvatar';
import { useSheetDeviceLog } from './sheetDeviceLog';

export function ForwardMessageSheet({
  message,
  count = 1,
  conversations,
  busy,
  status = '',
  error = '',
  onClose,
  onForward,
}: {
  message: ChatMessage | null;
  count?: number;
  conversations: ChatConversationSummary[];
  busy: boolean;
  status?: string;
  error?: string;
  onClose: () => void;
  onForward: (conversation: ChatConversationSummary) => void;
}) {
  const { chatTokens, styles } = useChatStyles(createStyles);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const list = useRef<FlatList<ChatConversationSummary>>(null);
  const keyboard = useKeyboardState();
  const { height, fontScale } = useWindowDimensions();
  const space = height - (keyboard.isVisible ? keyboard.height : 0);
  const compact = space / fontScale < 540;
  const insets = useContext(SafeAreaInsetsContext) ?? initialWindowMetrics?.insets;
  const visible = Boolean(message);
  useUiOpenTiming('forward-sheet', visible);
  const markClose = useSheetDeviceLog('forward', visible);
  useEffect(() => {
    // A partial failure moves the source to the first unconfirmed message.
    if (!visible) {
      setQuery('');
      setSelectedId(null);
    }
  }, [visible]);
  useEffect(() => {
    if (error) list.current?.scrollToOffset({ offset: 0, animated: false });
  }, [error]);
  const search = (value: string) => {
    setSelectedId(null);
    setQuery(value);
  };
  const normalized = query.trim().toLowerCase();
  const searching = visible && Boolean(normalized);
  const names = useMemo(() => searching
    ? conversations.map(item => String(item.title || '').toLowerCase())
    : null, [conversations, searching]);
  const filtered = useMemo(() => names
    ? conversations.filter((_, index) => names[index].includes(normalized))
    : conversations, [conversations, names, normalized]);
  if (!visible) return null;
  const recipient = selectedId === null ? undefined : filtered.find((item) => item.id === selectedId);
  const confirmLabel = recipient ? `Переслать → ${recipient.title || 'Диалог'}` : 'Выберите получателя';

  return (
    // Inline (not a Modal window): a Modal sheet came out lifted above the
    // screen bottom on some Android builds, hiding the list tail and «Отмена».
    <ChatInlineSheet
      visible={Boolean(message)}
      onClose={() => {
        if (busy) return;
        markClose('gesture');
        onClose();
      }}
      dismissAccessibilityLabel="Закрыть пересылку"
      sheetStyle={[styles.sheet, {
        maxHeight: Math.max(160, Math.min(height * 0.8, space - (insets?.top || 0) - 8)),
        paddingBottom: Math.max(20, insets?.bottom || 0),
        paddingLeft: 12 + (insets?.left || 0), paddingRight: 12 + (insets?.right || 0),
      }]}
      sheetTestID="chat-forward-sheet"
      contentStyle={styles.content}
    >
        <View accessibilityViewIsModal style={styles.content}>
          <View style={styles.header}>
            <Text style={styles.title} accessibilityRole="header">
              {count > 1 ? `Переслать ${count} ${russianPlural(count, ['сообщение', 'сообщения', 'сообщений'])}` : 'Переслать сообщение'}
            </Text>
            <Pressable onPress={() => { markClose('button'); onClose(); }} accessibilityRole="button"
              accessibilityLabel="Отмена" disabled={busy} style={styles.close}>
              <MaterialCommunityIcons name="close" size={24} color={chatTokens.textSecondary} />
            </Pressable>
          </View>
          <FlatList
            ref={list}
            data={filtered}
            keyboardShouldPersistTaps="handled"
            style={styles.list}
            contentContainerStyle={styles.listContent}
            initialNumToRender={8}
            windowSize={5}
            ListHeaderComponent={(
              <>
                {message && !compact && !status ? (
                  <View style={styles.quote}>
                    <ChatMessageExcerpt message={message} title={count > 1 ? 'Первое из выбранных' : 'Сообщение'} />
                  </View>
                ) : null}
                {status ? <Text accessibilityLiveRegion="polite" style={styles.preview}>{status}</Text> : null}
                {error ? <Text accessibilityRole="alert" style={styles.notice}>{error}</Text> : null}
                {busy ? <Text accessibilityLiveRegion="polite" style={styles.preview}>Пересылаем…</Text> : null}
                {!status ? (
                  <TextInput
                    value={query}
                    editable={!busy}
                    onChangeText={search}
                    placeholder="Найти диалог"
                    placeholderTextColor={chatTokens.textSecondary}
                    style={styles.search}
                    accessibilityLabel="Поиск диалога для пересылки"
                  />
                ) : null}
                {query && !status ? <Pressable disabled={busy} accessibilityRole="button" accessibilityLabel="Очистить поиск диалога"
                  onPress={() => search('')} style={styles.cancel}><Text style={styles.cancelText}>Очистить поиск</Text></Pressable> : null}
              </>
            )}
            ListEmptyComponent={<Text style={styles.empty}>Диалоги не найдены</Text>}
            renderItem={({ item: conversation }) => (
              <Pressable
                onPress={() => {
                  Keyboard.dismiss();
                  setSelectedId(conversation.id);
                }}
                disabled={busy}
                style={({ pressed }) => [styles.row, (pressed || selectedId === conversation.id) && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel={`Переслать в ${conversation.title || 'диалог'}`}
                accessibilityState={{ disabled: busy, selected: selectedId === conversation.id }}
              >
                <PresenceAvatar label={conversation.title || 'Диалог'} avatarUrl={conversation.avatar_url} size={42} />
                <View style={styles.person}>
                  <Text style={styles.rowTitle} numberOfLines={1}>{conversation.title || 'Диалог'}</Text>
                  <Text style={styles.preview} numberOfLines={1}>{conversation.last_message_preview || 'Нет сообщений'}</Text>
                </View>
                {selectedId === conversation.id ? <MaterialCommunityIcons name="check-circle" size={24} color={chatTokens.accentText} /> : null}
              </Pressable>
            )}
          />
          <Pressable
            testID="chat-forward-confirm"
            accessibilityRole="button"
            accessibilityLabel={confirmLabel}
            accessibilityState={{ disabled: busy || !recipient, busy }}
            disabled={busy || !recipient}
            onPress={() => { if (recipient && !busy) onForward(recipient); }}
            style={[styles.confirm, !recipient && styles.disabled]}
          >
            <Text numberOfLines={2} style={[styles.confirmText, !recipient && styles.placeholder]}>{confirmLabel}</Text>
          </Pressable>
        </View>
    </ChatInlineSheet>
  );
}

const createStyles = (chatTokens: ChatTokens) => StyleSheet.create({
  sheet: {
    paddingHorizontal: 12,
    paddingBottom: 20,
  },
  content: { flexShrink: 1 },
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  title: { flex: 1, marginLeft: 6, color: chatTokens.textPrimary, fontSize: 18, fontWeight: '600' },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  quote: { marginBottom: 10 },
  search: {
    minHeight: 44,
    marginBottom: 8,
    paddingHorizontal: 12,
    borderRadius: 22,
    color: chatTokens.textPrimary,
    backgroundColor: chatTokens.sidebarSearchBg,
    fontSize: 15,
  },
  // flexGrow:0 — ScrollView's base style inflates the sheet to maxHeight,
  // leaving a dead zone under a short list (DEV-SHEET-1).
  list: { flexGrow: 0, flexShrink: 1 },
  // Last row must clear the sheet edge; backdrop taps there close the sheet
  // instead of selecting the conversation (DEV-FWD-1).
  listContent: { paddingBottom: 12, flexGrow: 0 },
  row: { minHeight: 62, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 8, paddingVertical: 7, borderRadius: 12 },
  person: { flex: 1, minWidth: 0 },
  pressed: { backgroundColor: chatTokens.sidebarRowSoftActive },
  rowTitle: { color: chatTokens.textPrimary, fontSize: 16, fontWeight: '600' },
  preview: { marginTop: 2, color: chatTokens.textSecondary, fontSize: 14 },
  notice: { marginVertical: 10, color: chatTokens.textPrimary, fontSize: 14, lineHeight: 20 },
  empty: { paddingVertical: 24, color: chatTokens.textSecondary, textAlign: 'center' },
  cancel: { minHeight: 48, alignItems: 'center', justifyContent: 'center', borderRadius: 12 },
  confirm: { minHeight: 48, paddingHorizontal: 12, paddingVertical: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: chatTokens.composerActionBg, borderRadius: 14 },
  disabled: { backgroundColor: chatTokens.sidebarSearchBg },
  confirmText: { fontSize: 16, fontWeight: '600', textAlign: 'center', color: chatTokens.composerActionText },
  placeholder: { color: chatTokens.textSecondary },
  cancelText: { color: chatTokens.accentText, fontSize: 16, fontWeight: '700' },
});
