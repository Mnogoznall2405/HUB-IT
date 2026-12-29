import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { formatApiError } from '../../api/formatError';
import { openTaskDiscussion } from '../../api/taskApi';
import { taskDiscussionConversationId } from '../../tasks/taskFormat';
import type { FluentTokens } from '../../theme/fluentTokens';
import { AccountPrimaryButton } from '../account/AccountChrome';
import { NativeChatThreadScreen } from '../chat/NativeChatThreadScreen';

export function TaskDiscussion({ taskId, userId, offline, tokens, onBack }: {
  onBack: () => void;
  taskId: string; userId: number; offline: boolean; tokens: FluentTokens;
}) {
  const [conversation, setConversation] = useState('');
  const [failure, setFailure] = useState('');
  const [attempt, setAttempt] = useState(0);
  const request = useRef<Promise<string> | null>(null);
  useFocusEffect(useCallback(() => {
    if (offline || conversation) return;
    let active = true;
    setFailure('');
    request.current ??= openTaskDiscussion(taskId).then(payload => {
      const id = taskDiscussionConversationId(payload);
      if (!id) throw new Error('Сервер не вернул идентификатор чата задачи.');
      return id;
    });
    void request.current.then(id => {
      if (active) setConversation(id);
    }, cause => {
      request.current = null;
      if (active) setFailure(formatApiError(cause, 'Не удалось открыть обсуждение.'));
    });
    return () => { active = false; };
  }, [attempt, conversation, offline, taskId]));

  if (conversation) {
    return <NativeChatThreadScreen onEmbeddedBack={onBack} key={`${userId}:${conversation}`} conversationId={conversation} />;
  }
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 18, gap: 12 }}>
      {offline ? <Text style={{ color: tokens.textSecondary }}>Для открытия обсуждения нужна сеть.</Text> : failure ? (
        <>
          <Text accessibilityRole="alert" style={{ color: tokens.error }}>{failure}</Text>
          <AccountPrimaryButton label="Повторить" tokens={tokens} onPress={() => setAttempt(n => n + 1)} />
        </>
      ) : <ActivityIndicator accessibilityLabel="Открываем обсуждение" color={tokens.accentText} />}
    </View>
  );
}
