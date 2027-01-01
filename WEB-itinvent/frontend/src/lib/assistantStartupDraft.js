import { useCallback, useSyncExternalStore } from 'react';
import { OPENCODE_STARTUP_DRAFT_CHARS } from './opencodePromptLimits';

// The text typed into the HUB Assistant startup surface before the stock composer exists. It lives
// only in memory for this portal document, scoped to one HUB user, so leaving the page, a retry or a
// reconnect keeps it while a reload, a signed-out page or a different account never sees it. It is cleared only
// after the embedded composer has acknowledged taking it over.
let current = { userId: null, text: '' };
const listeners = new Set();

const emit = () => listeners.forEach((listener) => listener());

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const readAssistantStartupDraft = (userId) => (current.userId === userId ? current.text : '');

export const writeAssistantStartupDraft = (userId, text) => {
  const next = String(text ?? '').slice(0, OPENCODE_STARTUP_DRAFT_CHARS);
  if (current.userId === userId && current.text === next) return;
  current = { userId, text: next };
  emit();
};

// Clears only the exact text that was handed over, so input that arrived afterwards is never lost.
export const clearAssistantStartupDraft = (userId, handedOver) => {
  if (current.userId !== userId || current.text !== handedOver) return;
  current = { userId, text: '' };
  emit();
};

export const resetAssistantStartupDraft = () => {
  if (current.userId === null && !current.text) return;
  current = { userId: null, text: '' };
  emit();
};

export function useAssistantStartupDraft(userId) {
  const text = useSyncExternalStore(subscribe, () => readAssistantStartupDraft(userId), () => '');
  const setText = useCallback((value) => writeAssistantStartupDraft(userId, value), [userId]);
  return [text, setText];
}
