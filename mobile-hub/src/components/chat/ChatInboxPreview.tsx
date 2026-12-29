import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { getMessagesPage } from '../../api/chatApi';
import type { ChatConversationSummary, ChatMessage } from '../../api/types';
import { readNativeEntitySnapshot } from '../../cache/nativeSnapshotCache';
import type { NativeChatThreadSnapshot } from '../../chat/nativeChatThreadHistory';
import { stripChatMarkdownPreview } from '../../chat/chatMarkdown';
import { mergeMessages } from '../../chat/chatState';
import { type ChatTokens, useChatStyles } from '../../theme/chatTokens';
import { formatShortTime } from '../../utils/formatTime';
import { ChatBottomSheet } from './ChatBottomSheet';

const PAGE_SIZE = 20;

// A preview never enters the thread lifecycle (read acknowledgements,
// typing, subscriptions). Attachments stay as text until the thread opens.
export function ChatInboxPreview({ ownerId, item, offline, onOpen, onClose }: {
  ownerId: number;
  item: ChatConversationSummary;
  offline: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { styles, chatTokens } = useChatStyles(createStyles);
  const [rows, setRows] = useState<ChatMessage[]>([]);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [request, setRequest] = useState(0);
  const before = useRef<string | null>(null);
  useEffect(() => {
    let alive = true;
    const fetchPreview = async () => {
      const current = before.current;
      try {
        const page = offline ? null : await getMessagesPage(item.id,
          current ? { limit: PAGE_SIZE, beforeMessageId: current } : { limit: PAGE_SIZE });
        const messages = page ? page.items : (await readNativeEntitySnapshot<NativeChatThreadSnapshot>(
          'chat-thread-details', ownerId, item.id, Number.MAX_SAFE_INTEGER,
        ))?.data.messages?.slice(0, PAGE_SIZE) ?? [];
        if (!alive) return;
        const visible = messages.filter(message => message.conversation_id === item.id && !message.local_status);
        setRows(previous => mergeMessages(previous, visible, ownerId));
        const next = page?.has_older ? page.older_cursor_message_id : null;
        setCursor(next && next !== current && visible.length ? next : null);
      } catch {
        if (alive) setError(true);
      } finally {
        if (alive) setPending(false);
      }
    };
    void fetchPreview();
    return () => { alive = false; };
  }, [item.id, offline, ownerId, request]);

  return (
    <ChatBottomSheet visible onClose={onClose} dismissAccessibilityLabel="Закрыть предпросмотр"
      sheetStyle={styles.sheet} contentStyle={styles.content}>
      <Text style={styles.title} numberOfLines={1} accessibilityRole="header">{item.title || 'Диалог'}</Text>
      <Text style={styles.hint}>{offline ? 'Сохранённые сообщения' : 'Просмотр без отметки прочтения'}</Text>
      <FlatList
        style={styles.list}
        inverted
        data={rows}
        keyExtractor={message => message.id}
        initialNumToRender={8}
        windowSize={3}
        renderItem={({ item: message }) => {
          const own = message.sender_user_id === ownerId;
          const text = message.is_deleted ? 'Сообщение удалено' :
            stripChatMarkdownPreview(message.body_text?.slice(0, 800)) || (message.attachments?.length ? 'Вложение' : 'Сообщение');
          return (
            <View style={[styles.bubble, own && styles.own]}>
              {!own && item.kind !== 'direct' && message.sender?.full_name ? (
                <Text numberOfLines={1} style={styles.sender}>{message.sender.full_name}</Text>
              ) : null}
              <Text numberOfLines={8} style={{ color: own ? chatTokens.bubbleOwnText : chatTokens.bubbleOtherText }}>{text}</Text>
              <Text style={[styles.time, own && { color: chatTokens.bubbleOwnMetaText }]}>{formatShortTime(message.created_at)}</Text>
            </View>
          );
        }}
        ListEmptyComponent={!pending && !error ? (
          <Text style={styles.hint}>{offline ? 'Нет сохранённых сообщений' : 'Сообщений пока нет'}</Text>
        ) : null}
        ListFooterComponent={pending ? <ActivityIndicator color={chatTokens.accentText} /> : cursor || error ? (
          <Pressable accessibilityRole="button" style={styles.button} onPress={() => {
            before.current = cursor;
            setPending(true);
            setError(false);
            setRequest(value => value + 1);
          }}>
            <Text style={styles.sender}>{error ? 'Не удалось загрузить. Повторить' : 'Показать предыдущие'}</Text>
          </Pressable>
        ) : null}
      />
      <View style={styles.controls}>
        <Pressable accessibilityRole="button" onPress={onClose} style={styles.button}><Text style={styles.sender}>Закрыть</Text></Pressable>
        <Pressable accessibilityRole="button" onPress={onOpen} style={[styles.button, styles.open]}>
          <Text style={{ color: chatTokens.composerActionText, fontWeight: '700' }}>Открыть чат</Text>
        </Pressable>
      </View>
    </ChatBottomSheet>
  );
}

const createStyles = (tokens: ChatTokens) => StyleSheet.create({
  sheet: { height: '72%', paddingBottom: 10 },
  content: { flex: 1 },
  title: { color: tokens.textPrimary, textAlign: 'center', fontSize: 18, fontWeight: '700', paddingHorizontal: 16 },
  hint: { textAlign: 'center', color: tokens.textSecondary, marginVertical: 8 },
  list: { flex: 1, backgroundColor: tokens.threadBg },
  bubble: { maxWidth: '86%', alignSelf: 'flex-start', marginHorizontal: 12, marginVertical: 4, padding: 10, borderRadius: 16, backgroundColor: tokens.bubbleOtherBg },
  own: { alignSelf: 'flex-end', backgroundColor: tokens.bubbleOwnBg },
  sender: { color: tokens.accentText, fontWeight: '600' },
  time: { alignSelf: 'flex-end', color: tokens.bubbleOtherMetaText, fontSize: 12 },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around', marginTop: 10 },
  button: { minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  open: { borderRadius: 22, backgroundColor: tokens.composerActionBg },
});
