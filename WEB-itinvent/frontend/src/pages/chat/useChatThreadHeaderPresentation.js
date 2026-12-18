import { useEffect, useMemo, useState } from 'react';

import { getConversationHeaderSubtitle } from '../../components/chat/chatHelpers';

export function resolveConversationHeaderSubtitle({
  typingUsers,
  activeConversation,
  aiStatus,
} = {}) {
  if (Array.isArray(typingUsers) && typingUsers.length > 0) {
    return `${typingUsers.join(', ')} печатает...`;
  }
  return getConversationHeaderSubtitle(activeConversation, aiStatus);
}

export function resolveAiAwareTypingLine({
  activeConversationKind,
  activeAiStatusDisplay,
  typingLine,
} = {}) {
  if (String(activeConversationKind || '').trim() === 'ai' && activeAiStatusDisplay?.visible) {
    return activeAiStatusDisplay.primaryText;
  }
  return typingLine;
}

export default function useChatThreadHeaderPresentation({
  activeConversation,
  activeAiStatus,
  activeAiStatusDisplay,
  typingLine,
  typingUsers,
}) {
  const lastSeen = activeConversation?.direct_peer?.presence?.last_seen_at;
  const online = activeConversation?.direct_peer?.presence?.is_online;
  const [, setMinute] = useState(0);
  useEffect(() => {
    if (!lastSeen || online) return undefined;
    const refresh = () => setMinute(value => value + 1);
    const timer = window.setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [lastSeen, online]);
  const conversationMetaSubtitle = getConversationHeaderSubtitle(activeConversation, activeAiStatus);
  const conversationHeaderSubtitle = resolveConversationHeaderSubtitle({
    typingUsers,
    activeConversation,
    aiStatus: activeAiStatus,
  });

  const aiAwareTypingLine = useMemo(
    () => resolveAiAwareTypingLine({
      activeConversationKind: activeConversation?.kind,
      activeAiStatusDisplay,
      typingLine,
    }),
    [activeAiStatusDisplay, activeConversation?.kind, typingLine],
  );

  return {
    aiAwareTypingLine,
    conversationHeaderSubtitle,
    conversationMetaSubtitle,
  };
}
