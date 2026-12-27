import { Text, View } from 'react-native';
import type { ChatMessage } from '../../api/types';
import { useChatTokens } from '../../theme/chatTokens';

export function ChatMessageExcerpt({ message, own, title }: {
  message: ChatMessage;
  own?: boolean;
  title?: string;
}) {
  const tokens = useChatTokens();
  const author = title || (own ? 'Ваше сообщение' : message.sender?.full_name || message.sender?.username || 'Сообщение');
  const preview = message.is_deleted ? 'Сообщение удалено' : message.body_text?.trim()
    || message.poll?.question || message.task_preview?.title || message.attachments?.[0]?.file_name || 'Вложение';
  return (
    <View style={{ borderLeftWidth: 3, borderLeftColor: tokens.accentText, paddingHorizontal: 10, paddingVertical: 6,
      backgroundColor: tokens.sidebarRowSoftActive, borderRadius: 10, gap: 2 }}>
      <Text numberOfLines={1} style={{ color: tokens.accentText, fontSize: 14, fontWeight: '600' }}>{author}</Text>
      <Text numberOfLines={2} style={{ color: tokens.textPrimary, fontSize: 14, lineHeight: 19 }}>{preview}</Text>
    </View>
  );
}
