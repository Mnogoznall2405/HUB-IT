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
      <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
        <MaterialCommunityIcons name={mode === 'edit' ? 'pencil-outline' : 'reply-outline'} size={16} color={tokens.accentText} />
        <Text numberOfLines={1} style={{ flex: 1, color: tokens.accentText, fontWeight: '700', fontSize: 14, lineHeight: 19 }}>{title}</Text>
      </View>
      <Text numberOfLines={2} style={{ color: tokens.textSecondary, fontSize: 14, lineHeight: 19 }}>{text}</Text>
    </>
  );
  const bodyStyle = {
    flex: 1,
    minWidth: 0,
    borderLeftWidth: 3,
    borderLeftColor: tokens.accentText,
    backgroundColor: tokens.sidebarRowSoftActive,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 2,
    minHeight: 48,
  } as const;
  return (
    <View
      testID="chat-composer-context"
      style={{ paddingHorizontal: 10, paddingVertical: 6, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: tokens.panelBg }}
    >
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
