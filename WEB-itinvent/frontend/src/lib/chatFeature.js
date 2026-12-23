// Browsers without WebSocket use the existing HTTP transport and polling.
export const CHAT_WS_ENABLED = typeof window !== 'undefined' && typeof window.WebSocket === 'function';
