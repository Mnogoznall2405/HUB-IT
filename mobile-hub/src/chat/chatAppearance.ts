import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import * as SecureStore from 'expo-secure-store';

export const chatReactions = ['👍', '❤️', '🔥', '👏', '😂', '🥰', '👎', '😁'] as const;
export const chatWallpapers = {
  default: ['Тема', '', ''],
  sea: ['Море', '#c5dfea', '#102536'],
  pine: ['Хвоя', '#cedfd0', '#10261e'],
  lavender: ['Сирень', '#e1d9ee', '#221c33'],
  plain: ['Без узора', '#e7ebf0', '#0a111a'],
};
export type ChatAppearance = { quickReaction: string; fontSize: number; wallpaper: keyof typeof chatWallpapers };
const defaults: ChatAppearance = { quickReaction: '👍', fontSize: 16, wallpaper: 'default' };
export const ChatAppearanceContext = createContext<ChatAppearance>(defaults);
export const useChatAppearance = () => useContext(ChatAppearanceContext);

function read(raw: string | null, wallpaper: string | null): ChatAppearance {
  let prefs;
  try { prefs = JSON.parse(raw || '{}'); } catch { prefs = {}; }
  return {
    quickReaction: chatReactions.some(item => item === prefs?.quickReaction) ? prefs.quickReaction : defaults.quickReaction,
    fontSize: [14, 16, 18, 20].includes(prefs?.fontSize) ? prefs.fontSize : defaults.fontSize,
    wallpaper: wallpaper && Object.prototype.hasOwnProperty.call(chatWallpapers, wallpaper)
      ? wallpaper as ChatAppearance['wallpaper'] : 'default',
  };
}

export function useThreadAppearance(owner: number, conversationId: string) {
  const account = 'chat.look.v1.' + owner;
  const key = account + '.' + Array.from(conversationId, ch => ch.codePointAt(0)!.toString(16)).join('-');
  const [stored, setStored] = useState<{ key: string; prefs: ChatAppearance } | null>(null);
  const [failedKey, setFailedKey] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!owner || !conversationId) return;
    let active = true;
    setFailedKey('');
    Promise.all([SecureStore.getItemAsync(account), SecureStore.getItemAsync(key)])
      .then(([raw, wallpaper]) => {
        if (active) setStored(current => current?.key === key ? current : { key, prefs: read(raw, wallpaper) });
      }).catch(() => { if (active) setFailedKey(key); });
    return () => { active = false; };
  }, [account, key, owner, conversationId, attempt]);
  const save = useCallback(async (prefs: ChatAppearance) => {
    if (!owner || !conversationId) throw new Error('Нет открытого диалога');
    const { quickReaction, fontSize, wallpaper } = prefs;
    await Promise.all([
      SecureStore.setItemAsync(account, JSON.stringify({ quickReaction, fontSize })),
      SecureStore.setItemAsync(key, wallpaper),
    ]);
    setStored(current => current?.key === key ? { key, prefs } : current);
  }, [account, key, owner, conversationId]);
  return {
    appearance: stored?.key === key ? stored.prefs : defaults, save,
    ready: stored?.key === key, failed: failedKey === key, retry: () => setAttempt(n => n + 1),
  };
}
