export const isWebView2OpenCodeHostAvailable = (targetWindow) => {
  const candidate = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  try {
    return typeof candidate?.chrome?.webview?.postMessage === 'function';
  } catch {
    return false;
  }
};

export const isOpenCodePwa = () => (
  typeof window !== 'undefined' && !isWebView2OpenCodeHostAvailable()
  && (window.navigator?.standalone === true
    || Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches)
    || Boolean(window.matchMedia?.('(display-mode: window-controls-overlay)')?.matches))
);

export const canUseWebAssistant = (hasPermission) => (
  hasPermission('chat.read') && hasPermission('chat.ai.use')
);

export const canOpenAssistant = (hasPermission) => (
  hasPermission('chat.ai.sandbox') || canUseWebAssistant(hasPermission)
);

// Desktop-only users can still follow a saved browser link for the Desktop hint.
// Only advertise an assistant that can actually run in the current window.
export const canShowAssistantInNavigation = (hasPermission) => {
  if (isOpenCodePwa()) return hasPermission('chat.ai.sandbox');
  return canUseWebAssistant(hasPermission)
    || (hasPermission('chat.ai.sandbox') && isWebView2OpenCodeHostAvailable());
};
