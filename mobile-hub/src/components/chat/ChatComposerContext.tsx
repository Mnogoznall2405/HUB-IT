import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Pressable, Text, View } from 'react-native';
import { useChatTokens } from '../../theme/chatTokens';

type Context = { mode: 'reply' | 'edit' | null; label?: string; preview?: string };

/** Reply/edit plate above the input. Appears and disappears instantly (Telegram
 * style): an animated height ran on the JS thread, right while the thread
 * re-rendered for the reply, and made the plate crawl in. */
export function ChatComposerContext({ mode, label, preview, onCancel, onOpen, busy = false }: Context & {
  onCancel?: () => void;
  onOpen?: () => void;
  busy?: boolean;
}) {
  const tokens = useChatTokens();
  if (!mode) return null;
  const title = mode === 'edit' ? 'Редактирование' : label || 'Ответ';
  const text = preview || 'Сообщение';
  const content = (
    <>
      <Text numberOfLines={1} style={{ color: tokens.accentText, fontWeight: '600', fontSize: 14, lineHeight: 19 }}>{title}</Text>
      <Text numberOfLines={1} style={{ color: tokens.textSecondary, fontSize: 14, lineHeight: 19 }}>{text}</Text>
    </>
  );
  const bodyStyle = {
    flex: 1,
    minWidth: 0,
    borderLeftWidth: 3,
    borderLeftColor: tokens.accentText,
    borderRadius: 3,
    paddingHorizontal: 10,
    paddingVertical: 2,
    gap: 2,
    minHeight: 44,
  } as const;
  return (
    <View
      testID="chat-composer-context"
      style={{ paddingLeft: 12, paddingTop: 7, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: tokens.composerInputBg }}
    >
      <MaterialCommunityIcons name={mode === 'edit' ? 'pencil-outline' : 'reply-outline'} size={22} color={tokens.accentText} />
      {onOpen ? (
        <Pressable
          onPress={onOpen}
          accessibilityRole="button"
          accessibilityLabel="Перейти к исходному сообщению"
          accessibilityHint={`${title}. ${text}`}
          style={bodyStyle}
        >
          {content}
        </Pressable>
      ) : (
        <View accessibilityLabel={`${title}. ${text}`} style={bodyStyle}>{content}</View>
      )}
      {onCancel ? (
        <Pressable
          onPress={onCancel}
          disabled={busy}
          accessibilityState={{ disabled: busy }}
          accessibilityRole="button"
          accessibilityLabel={mode === 'edit' ? 'Отменить редактирование' : 'Отменить ответ'}
          style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', opacity: busy ? 0.45 : 1 }}
        >
          <MaterialCommunityIcons name="close" size={23} color={tokens.textSecondary} />
        </Pressable>
      ) : null}
    </View>
  );
}
