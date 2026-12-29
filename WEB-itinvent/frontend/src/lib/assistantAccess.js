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

export const canOpenAssistant = (hasPermission) => hasPermission('chat.ai.sandbox');

export const canShowAssistantInNavigation = canOpenAssistant;
